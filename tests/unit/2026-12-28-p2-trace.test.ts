import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  LOCKED_MODEL,
  readIfExists,
  runHarness,
  withTraceFixture,
} from "./_helpers/trace-fixture.ts";

// #1322: presigned-URL/header signatures and singular credential values must
// be scrubbed from stdout.log, workspace traces, and command.json argv,
// while non-credential controls survive.

const CANARIES = [
  "SYNTH_WS_SIG",
  "SYNTH_AWS_SIG_DEADBEEF",
  "SYNTH_GOOG_SIG_CAFE",
  "SYNTH_HEADER_SIG",
  "SYNTH_CRED_SINGULAR",
  "SYNTH_JSON_SIG",
  "SYNTH_QUERY_SIG",
  "SYNTH_CRED_ENV",
  "SYNTH_JSON_CRED",
  "SYNTH_GOOG_QSIG",
  "SYNTH_AMZ_CRED_Q",
  "SYNTH_FLAG_SIG",
  "SYNTH_FLAG_CRED",
  "SYNTH_ARGV_SIG",
  "SYNTH_ARGV_FLAG_SIG",
];

describe("#1322 trace-agy presigned-URL/header signature redaction", () => {
  test("stdout.log, workspace trace, and command.json argv scrub signature/credential canaries; controls survive", () => {
    const stubBody = [
      "printf '%s\\n' 'X-Amz-Signature=SYNTH_WS_SIG' > trace-note.txt",
      "cat <<'EOF'",
      "GET https://storage.example/obj?X-Amz-Credential=AKIAEXAMPLE1234567890%2F20261228%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=SYNTH_AWS_SIG_DEADBEEF",
      "X-Goog-Signature: SYNTH_GOOG_SIG_CAFE",
      "Signature: SYNTH_HEADER_SIG",
      "X-Amz-Credential: SYNTH_CRED_SINGULAR",
      '{"signature": "SYNTH_JSON_SIG"}',
      "signature=SYNTH_QUERY_SIG",
      "credential=SYNTH_CRED_ENV",
      '{"credential": "SYNTH_JSON_CRED"}',
      "https://x.test/cb?X-Goog-Signature=SYNTH_GOOG_QSIG&ok=1",
      "https://x.test/cb?X-Amz-Credential=SYNTH_AMZ_CRED_Q&ok=1",
      "--signature SYNTH_FLAG_SIG",
      "--credential SYNTH_FLAG_CRED",
      "AFTER_MARKER=keep-me",
      "signature_policy=strict",
      "EOF",
    ].join("\n");

    withTraceFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: [
          "--model",
          LOCKED_MODEL,
          "--signature",
          "SYNTH_ARGV_FLAG_SIG",
          "--print=https://example.test/x?X-Amz-Signature=SYNTH_ARGV_SIG",
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.spawned).toBe(true);

      const workspaceTrace = readIfExists(
        join(result.bundle, "agent-traces", "trace-note.txt"),
      );
      expect(workspaceTrace.length).toBeGreaterThan(0);

      for (const canary of CANARIES) {
        expect(result.stdoutLog, `stdout.log leaked ${canary}`).not.toContain(canary);
        expect(workspaceTrace, `workspace trace leaked ${canary}`).not.toContain(canary);
        expect(result.commandRaw, `command.json leaked ${canary}`).not.toContain(canary);
      }
      // Non-credential controls are not over-redacted.
      expect(result.stdoutLog).toContain("AFTER_MARKER=keep-me");
      expect(result.stdoutLog).toContain("signature_policy=strict");
      expect(result.stdoutLog).toContain("[REDACTED]");
      expect(workspaceTrace).toContain("[REDACTED]");
      expect(result.commandRaw).toContain("[REDACTED]");
      // Surviving query params after a scrubbed signature stay intact.
      expect(result.stdoutLog).toContain("ok=1");
    });
  }, 30_000);

  test("contrib/agy-sandbox redaction.py scrubs signature/credential query params, preserves controls", () => {
    const sandboxDir = resolve(import.meta.dir, "../../contrib/agy-sandbox");
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
from redaction import REDACTED_QUERY_PARAMS, redact_log_line, redact_path_query

urls = [
    "https://h.test/x?X-Amz-Signature=SYNTH_PY_AWS&ok=1",
    "https://h.test/x?x-goog-signature=SYNTH_PY_GOOG&ok=1",
    "https://h.test/x?signature=SYNTH_PY_SIG&ok=1",
    "https://h.test/x?credential=SYNTH_PY_CRED&ok=1",
    "https://h.test/x?X-Amz-Credential=SYNTH_PY_AMZCRED&ok=1",
    "https://h.test/x?ok=keep-me&signature_policy=strict",
]
out = {
    "params": sorted(REDACTED_QUERY_PARAMS),
    "paths": [redact_path_query(u) for u in urls],
    "line": redact_log_line('GET /x?X-Amz-Signature=SYNTH_PY_LINE&ok=1 HTTP/1.1'),
}
print(json.dumps(out))
`;
    const res = spawnSync("python3", ["-c", py], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, SANDBOX_DIR: sandboxDir },
    });
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      params: string[];
      paths: string[];
      line: string;
    };
    for (const name of [
      "signature",
      "credential",
      "credentials",
      "x-amz-signature",
      "x-goog-signature",
      "x-amz-credential",
    ]) {
      expect(data.params, `REDACTED_QUERY_PARAMS missing ${name}`).toContain(name);
    }
    for (const canary of [
      "SYNTH_PY_AWS",
      "SYNTH_PY_GOOG",
      "SYNTH_PY_SIG",
      "SYNTH_PY_CRED",
      "SYNTH_PY_AMZCRED",
      "SYNTH_PY_LINE",
    ]) {
      expect(data.paths.join(" "), `redact_path_query leaked ${canary}`).not.toContain(canary);
      expect(data.line, `redact_log_line leaked ${canary}`).not.toContain(canary);
    }
    expect(data.paths[0]).toContain("ok=1");
    expect(data.paths.at(-1)).toContain("ok=keep-me");
    expect(data.paths.at(-1)).toContain("signature_policy=strict");
    expect(data.line).toContain("ok=1");
  });

  // CR (PR #1325): numeric/bool/null credential scalars must redact to a
  // quoted "[REDACTED]" (valid JSON), and multi-pair cookie values must
  // stay fully masked past signature/credential pairs.
  test("JSON scalar credentials stay valid JSON; cookie tails stay masked (CR)", () => {
    const stubBody = [
      "cat <<'EOF'",
      '{"credential":123,"signature":true,"ok":1}',
      '{"token": 42, "ok": 1}',
      "cookie=sid=HEAD; signature=SIG; session=SYNTH_COOKIE_TAIL_CR",
      "EOF",
    ].join("\n");
    withTraceFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=cr-scalars"],
      });
      expect(result.status).toBe(0);
      const stdout = readIfExists(join(result.bundle, "stdout.log")) ?? "";
      expect(stdout).not.toContain("SYNTH_COOKIE_TAIL_CR");
      expect(stdout).not.toContain("signature=SIG");
      const credLine = stdout.split("\n").find((l) => l.includes("credential")) ?? "";
      expect(credLine).toContain('"credential":"[REDACTED]"');
      expect(credLine).toContain('"signature":"[REDACTED]"');
      expect(() => JSON.parse(credLine)).not.toThrow();
      const tokenLine = stdout.split("\n").find((l) => l.includes("token")) ?? "";
      expect(tokenLine).toContain('"token": "[REDACTED]"');
      expect(() => JSON.parse(tokenLine)).not.toThrow();
    });
  });
});
