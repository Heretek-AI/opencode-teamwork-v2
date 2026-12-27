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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p2-trace-1227";
const LOCKED_MODEL = "gemini-helium-medium";

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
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
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  bundle: string;
  command: CommandJson;
  commandRaw: string;
  stdoutLog: string;
  stderrLog: string;
  streamLog: string;
}

function stubSource(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf '1.9.9-fake\\n'",
    "  exit 0",
    "fi",
    body,
    "exit 0",
    "",
  ].join("\n");
}

function withFixture(stubBody: string, body: (fixture: Fixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), "p2-trace-1227-"));
  const auditedRoot = join(root, "audited");
  const workspace = join(root, "workspace");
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
    body({ root, auditedRoot, workspace, home, binDir, harness });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runHarness(fixture: Fixture, agyArgs: string[]): RunOutcome {
  const res = spawnSync(
    "bash",
    [fixture.harness, TEAM_ID, "--workspace", fixture.workspace, "--", ...agyArgs],
    {
      cwd: fixture.workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: fixture.home,
        PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
        QUIESCE_SECS: "0",
      },
    },
  );
  const teamDir = join(fixture.auditedRoot, ".audit-traces", TEAM_ID);
  if (!existsSync(teamDir)) {
    throw new Error(`no bundle dir created; stdout=${res.stdout} stderr=${res.stderr}`);
  }
  const runs = readdirSync(teamDir).sort();
  const lastRun = runs[runs.length - 1];
  if (lastRun === undefined) {
    throw new Error(`no run bundle dirs found in ${teamDir}`);
  }
  const bundle = join(teamDir, lastRun);
  const commandRaw = readFileSync(join(bundle, "command.json"), "utf8");
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    bundle,
    command: JSON.parse(commandRaw) as CommandJson,
    commandRaw,
    stdoutLog: readFileSync(join(bundle, "stdout.log"), "utf8"),
    stderrLog: readFileSync(join(bundle, "stderr.log"), "utf8"),
    streamLog: readFileSync(join(bundle, "stream.jsonl"), "utf8"),
  };
}

function runPythonRedact(cases: Array<{ name: string; input: string }>): {
  parityOk: boolean;
  results: Record<string, Record<string, string>>;
} {
  const py = `
import ast, json, re, sys

src = open(sys.argv[1], "r", encoding="utf-8").read()
cases = json.loads(sys.argv[2])

def extract_heredoc_list(func_marker, var_name):
    idx = src.index(func_marker)
    sub = src[idx:]
    m = re.search(r"<<'PYEOF'[^\\n]*\\n(.*?)\\nPYEOF", sub, re.S)
    tree = ast.parse(m.group(1))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == var_name:
                    return ast.literal_eval(node.value)
    raise KeyError(f"{var_name} not found in {func_marker}")

p_redact = extract_heredoc_list("redact() {", "patterns")
p_argv = extract_heredoc_list("capture_proc_tree() {", "_argv_patterns")
p_cmd = extract_heredoc_list("write_command_json() {", "_redact_patterns")

def apply_patterns(pats, text):
    out = re.sub(pats[0][0], pats[0][1], text)
    m = re.search(r"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----", out)
    if m is not None:
        out = out[:m.start()] + "[REDACTED]"
    for pat, repl in pats[1:]:
        out = re.sub(pat, repl, out)
    return out

results = {}
for label, pats in [("redact", p_redact), ("argv", p_argv), ("command", p_cmd)]:
    results[label] = {c["name"]: apply_patterns(pats, c["input"]) for c in cases}

print(json.dumps({"parityOk": p_redact == p_argv == p_cmd, "results": results}))
`;
  const res = spawnSync("python3", ["-c", py, HARNESS, JSON.stringify(cases)], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`python3 failed (rc=${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout) as {
    parityOk: boolean;
    results: Record<string, Record<string, string>>;
  };
}

describe("trace-agy 2026-12-27 P2 (#912) redaction leaks", () => {
  test("all three synced pattern lists redact Digest, JSON set-cookie arrays, folded Set-Cookie, and multi-pair cookie=", () => {
    const cases = [
      {
        name: "digest_single",
        input:
          'Authorization: Digest username="alice", realm="api", nonce="NONCE123", response="RESP456", opaque="OPQ789"',
      },
      {
        name: "digest_multiline",
        input:
          'Authorization: Digest username="alice",\n  nonce="NONCE123",\n  response="RESP456"\nX-After: ok',
      },
      {
        name: "set_cookie_json_array",
        input: '{"set-cookie": ["a=SECRET1; Path=/", "b=SECRET2; HttpOnly"], "ok": true}',
      },
      {
        name: "set_cookie_folded",
        input: "Set-Cookie: sid=SECRET123;\n  csrf=SECRET456\nX-Next: visible",
      },
      {
        name: "cookie_eq_multipair",
        input: "cookie=sid=SECRET123; csrf=SECRET456",
      },
    ];
    const { parityOk, results } = runPythonRedact(cases);
    expect(parityOk).toBe(true);

    for (const label of ["redact", "argv", "command"] as const) {
      const r = results[label];
      expect(r).toBeDefined();
      if (r === undefined) throw new Error(`missing results for ${label}`);

      // 1. Authorization Digest single line: no secrets, no stray extra ']'
      expect(r.digest_single).toBe("Authorization: [REDACTED]");
      expect(r.digest_single).not.toContain("]]");
      expect(r.digest_single).not.toContain("NONCE123");
      expect(r.digest_single).not.toContain("RESP456");
      expect(r.digest_single).not.toContain("OPQ789");

      // 2. Authorization Digest multiline: continuation lines redacted, next header kept
      expect(r.digest_multiline).not.toContain("]]");
      expect(r.digest_multiline).not.toContain("alice");
      expect(r.digest_multiline).not.toContain("NONCE123");
      expect(r.digest_multiline).not.toContain("RESP456");
      expect(r.digest_multiline).toContain("X-After: ok");

      // 3. JSON set-cookie array: valid JSON, all elements redacted
      const setCookieJsonArray = r.set_cookie_json_array;
      expect(setCookieJsonArray).toBeDefined();
      if (setCookieJsonArray === undefined) throw new Error("missing set_cookie_json_array");
      expect(setCookieJsonArray).not.toContain("SECRET1");
      expect(setCookieJsonArray).not.toContain("SECRET2");
      const parsed = JSON.parse(setCookieJsonArray) as {
        "set-cookie": string[];
        ok: boolean;
      };
      expect(parsed.ok).toBe(true);
      expect(Array.isArray(parsed["set-cookie"])).toBe(true);
      expect(parsed["set-cookie"].length).toBeGreaterThanOrEqual(1);
      for (const el of parsed["set-cookie"]) {
        expect(el).toBe("[REDACTED]");
      }

      // 4. Folded multiline Set-Cookie: continuation line redacted, next header kept
      expect(r.set_cookie_folded).not.toContain("SECRET123");
      expect(r.set_cookie_folded).not.toContain("SECRET456");
      expect(r.set_cookie_folded).not.toContain("csrf=");
      expect(r.set_cookie_folded).toContain("X-Next: visible");

      // 5. Multi-pair cookie=: both pairs redacted
      expect(r.cookie_eq_multipair).not.toContain("SECRET123");
      expect(r.cookie_eq_multipair).not.toContain("SECRET456");
      expect(r.cookie_eq_multipair).not.toContain("csrf=");
    }
  });

  test("cookie= consumes ampersands/apostrophes while preserving delimiters and folded redaction", () => {
    const cases = [
      {
        name: "amp_apostrophe",
        input: "cookie=sid=SECRET1&caret=O'Brien; next=SECRET2",
      },
      {
        name: "single_quoted_record",
        input: "record: 'cookie=sid=SECRET1&caret='Brien; next=SECRET2'",
      },
      {
        name: "json_record",
        input: '{"text":"cookie=sid=SECRET1&caret=SECRET2","type":"text"}',
      },
      {
        name: "folded_header",
        input: "Set-Cookie: sid=SECRET1;\n  csrf=SECRET2\nX-Next: visible",
      },
    ];
    const { parityOk, results } = runPythonRedact(cases);
    expect(parityOk).toBe(true);
    for (const label of ["redact", "argv", "command"] as const) {
      const r = results[label];
      expect(r).toBeDefined();
      if (r === undefined) throw new Error(`missing results for ${label}`);
      expect(r.amp_apostrophe).toBe("cookie=[REDACTED]");
      expect(r.single_quoted_record).toBe("record: 'cookie=[REDACTED]'");
      expect(r.json_record).toBe('{"text":"cookie=[REDACTED]","type":"text"}');
      expect(r.folded_header).toBe("Set-Cookie: [REDACTED]\nX-Next: visible");
    }
  });

  test("harness stdout.log, stderr.log, stream.jsonl, and command.json redact all #912 shapes end-to-end", () => {
    const secretLines = [
      'Authorization: Digest username="alice",',
      '  nonce="NONCE123",',
      '  response="RESP456"',
      '{"set-cookie": ["a=SECRET1; Path=/", "b=SECRET2; HttpOnly"], "ok": true}',
      "Set-Cookie: sid=SECRET123;",
      "  csrf=SECRET456",
      "cookie=sid=SECRET123; csrf=SECRET456",
      "AFTER_MARKER=keep-me",
    ];
    const stubBody = [
      "cat <<'EOF'",
      ...secretLines,
      "EOF",
      "cat <<'EOF' >&2",
      ...secretLines,
      "EOF",
    ].join("\n");
    const prompt =
      'cookie=sid=ARG_SECRET1; csrf=ARG_SECRET2 {"set-cookie": ["x=ARG_SC1", "y=ARG_SC2"]}';
    withFixture(stubBody, (fixture) => {
      const outcome = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        `--print=${prompt}`,
      ]);
      expect(outcome.status).toBe(0);
      const secrets = [
        "NONCE123",
        "RESP456",
        "SECRET1",
        "SECRET2",
        "SECRET123",
        "SECRET456",
      ];
      const artifacts: Array<[string, string]> = [
        ["stdout.log", outcome.stdoutLog],
        ["stderr.log", outcome.stderrLog],
        ["stream.jsonl", outcome.streamLog],
      ];
      for (const [label, text] of artifacts) {
        for (const secret of secrets) {
          expect(text, `${label} must not contain ${secret}`).not.toContain(secret);
        }
        expect(text, `${label} must not contain stray ]]`).not.toContain("]]");
        expect(text, `${label} must preserve AFTER_MARKER`).toContain(
          "AFTER_MARKER=keep-me",
        );
      }
      for (const secret of ["ARG_SECRET1", "ARG_SECRET2", "ARG_SC1", "ARG_SC2"]) {
        expect(outcome.commandRaw).not.toContain(secret);
      }
    });
  });
});
