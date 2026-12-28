import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "r3-p2-trace";
const LOCKED_MODEL = "gemini-helium-medium";
const OTHER_MODEL = "gemini-helium-low";
const ROOT_UUID = "11111111-2222-4333-8444-555555555555";
const SUB_UUID = "22222222-3333-4444-8555-666666666666";
const RESULT_LINE = '{"event":"result","result":{"status":"SUCCESS","response":"fake"}}';
const RESULT_STUB = `printf '%s\\n' '${RESULT_LINE}'`;

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  workspace: string;
  cwd: string;
  output_format_requested: string | null;
  attributed_conversation_ids?: string[];
  model_lock: {
    decision: string;
    locked_model: string;
    mode: string;
    reason: string;
  };
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  command: CommandJson;
  commandRaw: string;
  stdoutLog: string;
  stderrLog: string;
  streamLog: string;
  skippedLog: string;
  fsDiff: string;
}

function stubSource(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf '1.9.9-fake\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    body,
    "exit 0",
    "",
  ].join("\n");
}

function withFixture(
  stubBody: string,
  body: (fixture: Fixture) => void,
  options: { workspaceName?: string } = {},
): void {
  const root = mkdtempSync(join(tmpdir(), "tw-r3-p2-trace-"));
  const auditedRoot = join(root, "audited");
  const workspace = join(root, options.workspaceName ?? "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  try {
    const init = spawnSync("git", ["init", "-q"], {
      cwd: auditedRoot,
      encoding: "utf8",
    });
    if (init.status !== 0) {
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(stubPath, stubSource(stubBody));
    chmodSync(stubPath, 0o755);
    const markerPath = join(root, "agy-invoked.marker");
    body({ root, auditedRoot, workspace, home, binDir, harness, markerPath });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function runHarness(
  fixture: Fixture,
  agyArgs: string[],
  extraEnv: Record<string, string> = {},
): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
    ...extraEnv,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  rmSync(fixture.markerPath, { force: true });
  const teamDir = join(fixture.auditedRoot, ".audit-traces", TEAM_ID);
  const priorRuns = new Set(existsSync(teamDir) ? readdirSync(teamDir) : []);
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      "--timeout",
      "20",
      "--",
      ...agyArgs,
    ],
    {
      cwd: fixture.workspace,
      encoding: "utf8",
      env,
      timeout: 30_000,
    },
  );
  if (!existsSync(teamDir)) {
    throw new Error(`no bundle dir created; stdout=${res.stdout} stderr=${res.stderr}`);
  }
  const runs = readdirSync(teamDir).filter((name) => !priorRuns.has(name)).sort();
  const lastRun = runs[runs.length - 1];
  if (lastRun === undefined) {
    throw new Error(`no new run bundle dirs found in ${teamDir}`);
  }
  const bundle = join(teamDir, lastRun);
  const commandRaw = readFileSync(join(bundle, "command.json"), "utf8");
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command: JSON.parse(commandRaw) as CommandJson,
    commandRaw,
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    stderrLog: readIfExists(join(bundle, "stderr.log")),
    streamLog: readIfExists(join(bundle, "stream.jsonl")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
    fsDiff: readIfExists(join(bundle, "fs-diff.patch")),
  };
}

function expectManifestStrict(bundle: string): void {
  const res = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(res.status, res.stderr).toBe(0);
}

function allFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...allFiles(full, base));
    } else if (st.isFile()) {
      out.push(full.slice(base.length + 1));
    }
  }
  return out;
}

// #1145: workspace git snapshots must not run untrusted repo-local
// core.fsmonitor/filter config as the operator.
describe("trace-agy 2026-12-27 R3 P2 trace (#1145 hardened workspace git snapshots)", () => {
  test("workspace snapshot does not execute repo-local core.fsmonitor or filter commands", () => {
    withFixture("", (fixture) => {
      const fsmonitorMarker = join(fixture.root, "fsmonitor.marker");
      const filterMarker = join(fixture.root, "filter.marker");
      const git = (args: string[]): string => {
        const res = spawnSync("git", args, { cwd: fixture.workspace, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout;
      };
      git(["init", "-q"]);
      git(["config", "user.email", "a@b.c"]);
      git(["config", "user.name", "a"]);
      writeFileSync(join(fixture.workspace, "README.md"), "hello\n");
      git(["add", "README.md"]);
      git(["commit", "-q", "-m", "init"]);

      const hook = join(fixture.root, "fsmonitor-hook.sh");
      writeFileSync(
        hook,
        [
          "#!/bin/sh",
          'echo FSMONITOR_EXECUTED >> "$FSMONITOR_MARKER"',
          "echo 'version 1'",
          "",
        ].join("\n"),
      );
      chmodSync(hook, 0o755);
      git(["config", "core.fsmonitor", hook]);

      const filter = join(fixture.root, "filter-hook.sh");
      writeFileSync(
        filter,
        ["#!/bin/sh", 'echo FILTER_EXECUTED >> "$FILTER_MARKER"', "cat", ""].join("\n"),
      );
      chmodSync(filter, 0o755);
      writeFileSync(join(fixture.workspace, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(fixture.workspace, "notes.txt"), "content\n");
      git(["add", ".gitattributes", "notes.txt"]);
      git(["commit", "-q", "-m", "filters"]);
      git(["config", "filter.evil.clean", filter]);
      git(["config", "filter.evil.required", "true"]);
      writeFileSync(join(fixture.workspace, "notes.txt"), "content changed\n");

      const result = runHarness(
        fixture,
        ["--version"],
        { FSMONITOR_MARKER: fsmonitorMarker, FILTER_MARKER: filterMarker },
      );
      expect(existsSync(fsmonitorMarker), "core.fsmonitor executed").toBe(false);
      expect(existsSync(filterMarker), "filter.evil.clean executed").toBe(false);
      expect(result.fsDiff).toContain("# git status (workspace)");
      expect(result.fsDiff).not.toContain("# not a git workspace");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1153: YAML block-scalar credential continuations must be redacted.
describe("trace-agy 2026-12-27 R3 P2 trace (#1153 YAML block scalar redaction)", () => {
  test("YAML block scalar credential values are redacted in workspace traces", () => {
    withFixture("", (fixture) => {
      writeFileSync(
        join(fixture.workspace, "handoff-v5.md"),
        [
          "V5_BLOCK_LITERAL password: |",
          "  CANARY_V5_BLOCK_1",
          "V5_BLOCK_FOLDED api_key: >-",
          "  CANARY_V5_BLOCK_2",
          "V5_CONTROL_COLON password: CANARY_V5_CONTROL_3",
          'V5_CONTROL_JSON {"password":"CANARY_V5_CONTROL_4"}',
          "",
        ].join("\n"),
      );
      const result = runHarness(fixture, ["--version"]);
      const trace = readIfExists(join(result.bundle, "agent-traces", "handoff-v5.md"));
      for (const canary of [
        "CANARY_V5_BLOCK_1",
        "CANARY_V5_BLOCK_2",
        "CANARY_V5_CONTROL_3",
        "CANARY_V5_CONTROL_4",
      ]) {
        expect(trace, canary).not.toContain(canary);
      }
      expect(trace).toContain("V5_BLOCK_LITERAL password: [REDACTED]");
      expect(trace).toContain("V5_BLOCK_FOLDED api_key: [REDACTED]");
      expect(trace).toContain("V5_CONTROL_COLON password: [REDACTED]");
      expect(trace).toContain('V5_CONTROL_JSON {"password":"[REDACTED]"}');
      expect(trace).not.toContain("CANARY_V5_");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1163: _KEY-suffixed credential keys in JSON/colon/flag forms.
describe("trace-agy 2026-12-27 R3 P2 trace (#1163 _KEY structured forms)", () => {
  test("_KEY-suffixed credentials are redacted in env, JSON, colon, and flag forms", () => {
    withFixture("", (fixture) => {
      writeFileSync(
        join(fixture.workspace, "handoff-v12.md"),
        [
          "V12_CONTROL_ENV AGY_SANDBOX_MAGPIE_KEY=CANARY_V12_ENV_1",
          'V12_JSON {"AGY_SANDBOX_MAGPIE_KEY":"CANARY_V12_JSON_2"}',
          "V12_COLON AGY_SANDBOX_MAGPIE_KEY: CANARY_V12_COLON_3",
          "V12_FLAG --AGY_SANDBOX_MAGPIE_KEY CANARY_V12_FLAG_4",
          "",
        ].join("\n"),
      );
      const result = runHarness(fixture, ["--version"]);
      const trace = readIfExists(join(result.bundle, "agent-traces", "handoff-v12.md"));
      expect(trace).not.toContain("CANARY_V12_");
      expect(trace).toContain("V12_CONTROL_ENV AGY_SANDBOX_MAGPIE_KEY=[REDACTED]");
      expect(trace).toContain('V12_JSON {"AGY_SANDBOX_MAGPIE_KEY":"[REDACTED]"}');
      expect(trace).toContain("V12_COLON AGY_SANDBOX_MAGPIE_KEY: [REDACTED]");
      expect(trace).toContain("V12_FLAG --AGY_SANDBOX_MAGPIE_KEY [REDACTED]");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1168: plain `auth` credential key forms.
describe("trace-agy 2026-12-27 R3 P2 trace (#1168 plain auth key)", () => {
  test("plain auth credential values are redacted in JSON/YAML/env/query/header/flag forms", () => {
    withFixture("", (fixture) => {
      writeFileSync(
        join(fixture.workspace, "handoff-v17.md"),
        [
          'V17_JSON {"auth":"CANARY_V17_JSON_1"}',
          "V17_JSON_SQ {'auth':'CANARY_V17_SQ_2'}",
          "V17_YAML auth: CANARY_V17_YAML_3",
          "V17_ENV auth=CANARY_V17_ENV_4",
          "V17_QUERY https://x.test/cb?auth=CANARY_V17_QUERY_5",
          ["V17_HEADER", "X-Auth:", ["CANARY", "V17", "HEADER", "6"].join("_")].join(" "),
          "V17_FLAG --auth CANARY_V17_FLAG_7",
          "V17_CONTROL_ENV AUTH_TOKEN=CANARY_V17_CONTROL_ENV_8",
          'V17_CONTROL_ESCAPED {\\"auth\\":\\"CANARY_V17_ESC_CONTROL_9\\"}',
          "",
        ].join("\n"),
      );
      const result = runHarness(fixture, ["--version"]);
      const trace = readIfExists(join(result.bundle, "agent-traces", "handoff-v17.md"));
      expect(trace).not.toContain("CANARY_V17_");
      expect(trace).toContain('V17_JSON {"auth":"[REDACTED]"}');
      expect(trace).toContain("V17_YAML auth: [REDACTED]");
      expect(trace).toContain("V17_ENV auth=[REDACTED]");
      expect(trace).toContain("V17_QUERY https://x.test/cb?auth=[REDACTED]");
      expect(trace).toContain("V17_HEADER X-Auth: [REDACTED]");
      expect(trace).toContain("V17_FLAG --auth [REDACTED]");
      expect(trace).toContain("V17_CONTROL_ENV AUTH_TOKEN=[REDACTED]");
      expect(trace).toContain('V17_CONTROL_ESCAPED {\\"auth\\":\\"[REDACTED]\\"}');
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1204: credential-shaped tokens in workspace paths/filenames must not leak
// into any bundle metadata artifact or copied destination filename.
describe("trace-agy 2026-12-27 R3 P2 trace (#1204 workspace path/filename redaction)", () => {
  test("workspace path and filename secrets are scrubbed from all bundle artifacts", () => {
    const workspaceName = "ws-sk-PATHSECRET1234567890";
    const stubBody = [
      "printf 'hello\\n' > \"OPENAI_API_KEY=sk-FILESECRET1234567890.txt\"",
      "printf '\\000binary' > \"sk-BINSECRET1234567890.bin\"",
      "printf 'plain\\n' > normal.txt",
    ].join("\n");
    withFixture(
      stubBody,
      (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          "--print=hi",
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.workspace).toContain("[REDACTED]");
        expect(result.command.cwd).toContain("[REDACTED]");
        for (const token of ["PATHSECRET", "FILESECRET", "BINSECRET"]) {
          expect(result.commandRaw, token).not.toContain(token);
          for (const rel of allFiles(result.bundle)) {
            expect(rel, `bundle path leaks ${token}`).not.toContain(token);
            const content = readFileSync(join(result.bundle, rel), "utf8");
            expect(content, `bundle file ${rel} leaks ${token}`).not.toContain(token);
          }
        }
        const traces = allFiles(join(result.bundle, "agent-traces"));
        expect(traces.length).toBeGreaterThan(0);
        expect(
          traces.some((rel) => readIfExists(join(result.bundle, "agent-traces", rel)).includes("hello")),
        ).toBe(true);
        expect(result.skippedLog).toContain("workspace/");
        expect(result.skippedLog).toContain("binary (omitted; not safely text-redactable)");
        expect(result.skippedLog).not.toContain("BINSECRET");
        expect(result.fsDiff).not.toContain("PATHSECRET");
        expect(result.fsDiff).not.toContain("FILESECRET");
        expect(result.fsDiff).not.toContain("BINSECRET");
        expect(readIfExists(join(result.bundle, "state-snapshot", "directories.txt"))).not.toContain(
          "PATHSECRET",
        );
        expectManifestStrict(result.bundle);
      },
      { workspaceName },
    );
  }, 30_000);
});

// #1205: URL query key/sig credentials must match sandbox redaction.
describe("trace-agy 2026-12-27 R3 P2 trace (#1205 query key/sig redaction)", () => {
  test("URL query key and sig values are redacted like sandbox redaction", () => {
    const stubBody = [
      "cat > notes.md <<'EOF'",
      "Q_KEY GET /v1beta/models/m:generateContent?key=SECRET123 HTTP/1.1",
      "Q_SIG https://gw.example/x?alt=sse&sig=SECRET456",
      "C_API_KEY api_key=CTRL1",
      "C_XGOOG x-goog-api-key: CTRL2",
      "C_AUTH_TOKEN auth_token=CTRL3",
      "EOF",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, ["--model", LOCKED_MODEL, "--print=hi"]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const trace = readIfExists(join(result.bundle, "agent-traces", "notes.md"));
      expect(trace).not.toContain("SECRET123");
      expect(trace).not.toContain("SECRET456");
      expect(trace).not.toContain("CTRL");
      expect(trace).toContain(
        "Q_KEY GET /v1beta/models/m:generateContent?key=[REDACTED] HTTP/1.1",
      );
      expect(trace).toContain("Q_SIG https://gw.example/x?alt=sse&sig=[REDACTED]");
      expect(trace).toContain("C_API_KEY [REDACTED]");
      expect(trace).toContain("C_XGOOG x-goog-api-key=[REDACTED]");
      expect(trace).toContain("C_AUTH_TOKEN [REDACTED]");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1220: bare key/KEY credential names in env/JSON/YAML/flag forms (and query).
describe("trace-agy 2026-12-27 R3 P2 trace (#1220 bare key redaction)", () => {
  test("bare key credential values are redacted in query/env/JSON/YAML/flag forms", () => {
    withFixture("", (fixture) => {
      writeFileSync(
        join(fixture.workspace, "handoff.md"),
        [
          "QUERY https://x.test/cb?key=CANARY_PLAIN_KEY_1&alt=json",
          "ENV key=CANARY_KEY_ENV_2",
          'JSON {"key":"CANARY_KEY_JSON_3"}',
          "YAML key: CANARY_KEY_YAML_4",
          "FLAG --key CANARY_KEY_FLAG_5",
          "CTRL api_key=CANARY_API_KEY_6",
          "",
        ].join("\n"),
      );
      const result = runHarness(fixture, ["--version"]);
      const trace = readIfExists(join(result.bundle, "agent-traces", "handoff.md"));
      expect(trace).not.toContain("CANARY_PLAIN_KEY_1");
      expect(trace).not.toContain("CANARY_KEY_ENV_2");
      expect(trace).not.toContain("CANARY_KEY_JSON_3");
      expect(trace).not.toContain("CANARY_KEY_YAML_4");
      expect(trace).not.toContain("CANARY_KEY_FLAG_5");
      expect(trace).not.toContain("CANARY_API_KEY_6");
      expect(trace).toContain("QUERY https://x.test/cb?key=[REDACTED]&alt=json");
      expect(trace).toContain("ENV key=[REDACTED]");
      expect(trace).toContain('JSON {"key":"[REDACTED]"}');
      expect(trace).toContain("YAML key: [REDACTED]");
      expect(trace).toContain("FLAG --key [REDACTED]");
      expect(trace).toContain("CTRL api_key=[REDACTED]");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1218: single-dash Go root flag spellings in model/stream scanners.
describe("trace-agy 2026-12-27 R3 P2 trace (#1218 single-dash Go flags)", () => {
  test("single-dash model duplicates and value flags cannot bypass the model lock", () => {
    withFixture(RESULT_STUB, (fixture) => {
      const dup = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "-model=gemini-helium-low",
        "--print=hi",
      ]);
      expect(dup.status).toBe(2);
      expect(dup.spawned).toBe(false);
      expect(dup.command.model_lock.decision).toBe("reject");
      expect(dup.command.model_lock.reason).toContain("duplicate --model");

      const hiddenDup = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "-log-file",
        join(fixture.root, "a5-log"),
        "--model",
        OTHER_MODEL,
        "--print=hi",
      ]);
      expect(hiddenDup.status).toBe(2);
      expect(hiddenDup.spawned).toBe(false);
      expect(hiddenDup.command.model_lock.decision).toBe("reject");
      expect(hiddenDup.command.model_lock.reason).toContain("duplicate --model");
    });
  }, 30_000);

  test("single-dash wrong model rejects and single-dash output-format is detected", () => {
    withFixture(RESULT_STUB, (fixture) => {
      const wrong = runHarness(fixture, [
        "-model=gemini-helium-low",
        "--print=hi",
      ]);
      expect(wrong.status).toBe(2);
      expect(wrong.spawned).toBe(false);
      expect(wrong.command.model_lock.decision).toBe("reject");

      const accepted = runHarness(fixture, [
        "-model",
        LOCKED_MODEL,
        "-output-format",
        "stream-json",
        "--print=hi",
      ]);
      expect(accepted.status).toBe(0);
      expect(accepted.spawned).toBe(true);
      expect(accepted.command.model_lock.decision).toBe("accept");
      expect(accepted.command.output_format_requested).toBe("stream-json");
      expect(accepted.streamLog).toContain(RESULT_LINE);
      expect(accepted.streamLog).not.toContain("stream-json not requested");
      expectManifestStrict(accepted.bundle);
    });
  }, 30_000);
});

// #1219: hidden value flags --cdp_port / --local_chrome_user_data_dir.
describe("trace-agy 2026-12-27 R3 P2 trace (#1219 hidden value flags)", () => {
  test("cdp_port and local_chrome_user_data_dir values do not hide duplicate model or output-format", () => {
    const flags: Array<{ flag: string; root: (f: Fixture) => string }> = [
      { flag: "--cdp_port", root: () => "1234" },
      {
        flag: "--local_chrome_user_data_dir",
        root: (f) => join(f.root, "chrome-dir"),
      },
    ];
    withFixture(RESULT_STUB, (fixture) => {
      for (const { flag, root } of flags) {
        const value = root(fixture);
        const dup = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          value,
          "--model",
          OTHER_MODEL,
          "--print=hi",
        ]);
        expect(dup.status, flag).toBe(2);
        expect(dup.spawned, flag).toBe(false);
        expect(dup.command.model_lock.decision, flag).toBe("reject");
        expect(dup.command.model_lock.reason, flag).toContain("duplicate --model");

        const stream = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          value,
          "--output-format",
          "stream-json",
          "--print=hi",
        ]);
        expect(stream.status, flag).toBe(0);
        expect(stream.spawned, flag).toBe(true);
        expect(stream.command.output_format_requested, flag).toBe("stream-json");
        expect(stream.streamLog, flag).toContain(RESULT_LINE);
        expect(stream.streamLog, flag).not.toContain("stream-json not requested");
        expectManifestStrict(stream.bundle);
      }
    });
  }, 60_000);
});

// #1221: newline in workspace path must not forge skipped-files entries or
// suppress a real copy-missing record.
describe("trace-agy 2026-12-27 R3 P2 trace (#1221 skipped-files path escaping)", () => {
  test("workspace path with newline is escaped and unreadable file is recorded copy-missing", () => {
    const stubBody = [
      'mkdir -p "$PWD/evil',
      'workspace"',
      'printf \'abc\\0def\' > "$PWD/evil',
      'workspace/innocent.txt"',
      "printf 'real unreadable text\\n' > \"$PWD/innocent.txt\"",
      'chmod 000 "$PWD/innocent.txt"',
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.skippedLog).toContain(
        "workspace/evil\\nworkspace/innocent.txt\tbinary (omitted; not safely text-redactable)",
      );
      expect(result.skippedLog).toContain("workspace/innocent.txt\tcopy-missing");
      expect(result.skippedLog).toContain("# final copy-missing count: 1");
      expect(result.skippedLog).toContain("# workspace skipped count: 2");
      expect(result.skippedLog.split("\n").some((line) => line === "workspace/evil")).toBe(false);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1208: nested invoke_subagent conversation ids must be observed.
describe("trace-agy 2026-12-27 R3 P2 trace (#1208 nested subagent conversation ids)", () => {
  test("nested subagent conversation_id is attributed and its DB/brain are copied", () => {
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/ROOT_UUID" "$HOME/.gemini/antigravity-cli/brain/SUB_UUID"',
      'printf \'root-db\\n\' > "$HOME/.gemini/antigravity-cli/conversations/ROOT_UUID.db"',
      'printf \'sub-db\\n\' > "$HOME/.gemini/antigravity-cli/conversations/SUB_UUID.db"',
      'printf \'root-brain\\n\' > "$HOME/.gemini/antigravity-cli/brain/ROOT_UUID/transcript.jsonl"',
      'printf \'sub-brain\\n\' > "$HOME/.gemini/antigravity-cli/brain/SUB_UUID/transcript.jsonl"',
      `printf '{"event":"conversation_start","conversation_id":"ROOT_UUID"}\\n'`,
      `printf '{"event":"step_update","step_update":{"conversation_id":"ROOT_UUID","step_type":"subagent","tool_name":"invoke_subagent","subagent_info":{"subagents":[{"type_name":"teamwork","conversation_id":"SUB_UUID"}]}}}\\n'`,
    ]
      .join("\n")
      .replaceAll("ROOT_UUID", ROOT_UUID)
      .replaceAll("SUB_UUID", SUB_UUID);
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).toEqual(
        [ROOT_UUID, SUB_UUID].sort(),
      );
      const traces = join(result.bundle, "agent-traces");
      expect(readIfExists(join(traces, "gemini-conversations", `${ROOT_UUID}.db`))).toContain(
        "root-db",
      );
      expect(readIfExists(join(traces, "gemini-conversations", `${SUB_UUID}.db`))).toContain(
        "sub-db",
      );
      expect(
        readIfExists(join(traces, "gemini-brain", SUB_UUID, "transcript.jsonl")),
      ).toContain("sub-brain");
      expect(result.skippedLog).not.toContain(`brain/${SUB_UUID}`);
      expect(result.skippedLog).not.toContain(`conversations/${SUB_UUID}`);
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});
