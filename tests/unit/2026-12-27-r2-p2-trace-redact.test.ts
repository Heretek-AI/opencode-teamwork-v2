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
const TEAM_ID = "p2-trace-redact-1227";
const LOCKED_MODEL = "gemini-helium-medium";

interface PatternCase {
  name: string;
  input: string;
}

function runPythonRedact(cases: PatternCase[]): {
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

interface CommandJson {
  agy_argv: string[];
  exit_code: number | string;
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
}

function withFixture(stubBody: string, body: (fixture: Fixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), "r2-trace-redact-"));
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
    writeFileSync(
      stubPath,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "--version" ]; then',
        "  printf '1.9.9-fake\\n'",
        "  exit 0",
        "fi",
        stubBody,
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(stubPath, 0o755);
    body({ root, auditedRoot, workspace, home, binDir, harness });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const cases: PatternCase[] = [
  // #966: non-cookie arrays, object cookie, escaped/nested arrays, quoted
  // multi-pair cookie=, folded Digest, newline-continued cookie=.
  {
    name: "authorization_array_basic",
    input: '{"authorization": ["Basic SYNTH_BASIC_ARRAY"]}',
  },
  {
    name: "api_key_array",
    input: '{"api_key": ["SYNTH_API_KEY_ARRAY"]}',
  },
  {
    name: "token_array",
    input: '{"token": ["SYNTH_TOKEN_ARRAY"]}',
  },
  {
    name: "cookie_object",
    input: '{"cookie": {"session": "SYNTH_COOKIE_OBJ"}}',
  },
  {
    name: "escaped_set_cookie_array",
    input: String.raw`{\"set-cookie\": [\"a=SYNTH_ESC1; Path=/\", \"b=SYNTH_ESC2; HttpOnly\"]}`,
  },
  {
    name: "nested_set_cookie_array",
    input: '{"set-cookie": [["a=SYNTH_NESTED1"]]}',
  },
  {
    name: "quoted_cookie_multipair",
    input: 'cookie="sid=SYNTH_QUOTED1"; next=SYNTH_QUOTED2',
  },
  {
    name: "digest_fold_before_comma",
    input:
      'Authorization: Digest username="u"\r\n , nonce="SYNTH_NONCE123", response="SYNTH_RESP456"',
  },
  {
    name: "digest_fold_after_scheme",
    input:
      'Authorization: Digest\r\n username="u", nonce="SYNTH_NONCE123", response="SYNTH_RESP456"',
  },
  {
    name: "cookie_eq_newline",
    input: "cookie=sid=SYNTH_NL1;\n csrf=SYNTH_NL2",
  },
  // #1002: cookie= regression shapes.
  {
    name: "cookie_eq_quoted_tail",
    input: 'cookie=session="SYNTH_QUOTED_A"',
  },
  {
    name: "cookie_eq_json_tail",
    input: 'cookie=prefs={"theme":"SYNTH_JSON_B"}',
  },
  {
    name: "cookie_eq_quoted_second_pair",
    input: 'cookie=sid=1; token="SYNTH_TOKEN_C"',
  },
  {
    name: "cookie_eq_basic_after",
    input: "cookie=sid=1; Authorization: Basic SYNTH_BASIC_D",
  },
  {
    name: "cookie_eq_digest_after",
    input: 'cookie=sid=1; Authorization: Digest username="u", nonce="SYNTH_DIGEST_E"',
  },
  {
    name: "cookie_eq_bearer_after",
    input: "cookie=sid=1; Bearer SYNTH_BEARER_F",
  },
  // #1029: colon/JSON/YAML forms of AWS_SECRET_ACCESS_KEY, credentials, access keys.
  {
    name: "aws_json_keys",
    input:
      '{"AWS_SECRET_ACCESS_KEY": "SYNTH_AWS_SECRET_VALUE_123", "credentials": "SYNTH_CRED_VALUE_456"}',
  },
  {
    name: "aws_yaml_key",
    input: "aws_secret_access_key: SYNTH_AWS_SECRET_VALUE_456",
  },
  {
    name: "access_key_id_json",
    input: '{"AWS_ACCESS_KEY_ID": "SYNTH_ACCESS_KEY_ID_789"}',
  },
  // #1054: object-valued non-cookie credential JSON fields.
  {
    name: "api_key_object",
    input: '{"api_key": {"value": "SYNTH_KEY_VALUE"}}',
  },
  {
    name: "token_object",
    input: '{"token": {"access": "SYNTH_TOKEN_VALUE"}}',
  },
  {
    name: "password_object",
    input: '{"password": {"value": "SYNTH_PASSWORD_VALUE"}}',
  },
  // #1059: non-Digest multi-parameter Authorization schemes.
  {
    name: "auth_sigv4",
    input:
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261227/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=SYNTH_SIG_DEADBEEF",
  },
  {
    name: "auth_oauth",
    input:
      'Authorization: OAuth oauth_consumer_key="ck", oauth_token="tok", oauth_signature="SYNTH_OAUTH_SIG"',
  },
  // #984 seam: env-assignment credential suffix _KEY.
  {
    name: "env_magpie_key",
    input: "AGY_SANDBOX_MAGPIE_KEY=SYNTH_MAGPIE_KEY",
  },
  {
    name: "env_magpie_key_quoted",
    input: 'AGY_SANDBOX_MAGPIE_KEY="SYNTH_MAGPIE_KEY_QUOTED"',
  },
  {
    name: "env_magpie_key_json_record",
    input: '{"text":"AGY_SANDBOX_MAGPIE_KEY=SYNTH_JSON_MAGPIE","type":"text"}',
  },
  {
    name: "env_key_json_later_fields",
    input: '{"prompt":"AGY_SANDBOX_MAGPIE_KEY=SYNTH_KEY_A","model":"keep-me"}',
  },
  // Non-regression of prior redaction and benign shapes.
  {
    name: "digest_single",
    input:
      'Authorization: Digest username="alice", realm="api", nonce="SYNTH_NONCE", response="SYNTH_RESP", opaque="SYNTH_OPQ"',
  },
  {
    name: "digest_multiline",
    input:
      'Authorization: Digest username="alice",\n  nonce="SYNTH_NONCE",\n  response="SYNTH_RESP"\nX-After: ok',
  },
  {
    name: "set_cookie_json_array",
    input: '{"set-cookie": ["a=SYNTH_SC1; Path=/", "b=SYNTH_SC2; HttpOnly"], "ok": true}',
  },
  {
    name: "set_cookie_folded",
    input: "Set-Cookie: sid=SYNTH_SID;\n  csrf=SYNTH_CSRF\nX-Next: visible",
  },
  {
    name: "cookie_eq_multipair",
    input: "cookie=sid=SYNTH_M1; csrf=SYNTH_M2",
  },
  {
    name: "cookie_apostrophe",
    input: "cookie=sid=SYNTH_A1&caret=O'Brien; next=SYNTH_A2",
  },
  {
    name: "cookie_single_quoted_record",
    input: "record: 'cookie=sid=SYNTH_R1&caret='Brien; next=SYNTH_R2'",
  },
  {
    name: "cookie_json_record",
    input: '{"text":"cookie=sid=SYNTH_J1&caret=SYNTH_J2","type":"text"}',
  },
  {
    name: "basic_and_bearer_two_headers",
    input:
      'note: "Authorization: Basic SYNTH_BASIC" Authorization: Bearer SYNTH_BEARER987654321',
  },
  {
    name: "escaped_json_password",
    input: '{"\\"password\\": \\"SYNTH_ESC_PASSWORD\\"}',
  },
  {
    name: "benign_json_controls",
    input: '{"max_tokens":4096,"token_count":17,"password_policy":"strict"}',
  },
];

const leakChecks: Array<{ name: string; canaries: string[] }> = [
  { name: "authorization_array_basic", canaries: ["SYNTH_BASIC_ARRAY"] },
  { name: "api_key_array", canaries: ["SYNTH_API_KEY_ARRAY"] },
  { name: "token_array", canaries: ["SYNTH_TOKEN_ARRAY"] },
  { name: "cookie_object", canaries: ["SYNTH_COOKIE_OBJ"] },
  { name: "escaped_set_cookie_array", canaries: ["SYNTH_ESC1", "SYNTH_ESC2"] },
  { name: "nested_set_cookie_array", canaries: ["SYNTH_NESTED1"] },
  { name: "quoted_cookie_multipair", canaries: ["SYNTH_QUOTED1", "SYNTH_QUOTED2"] },
  { name: "digest_fold_before_comma", canaries: ["SYNTH_NONCE123", "SYNTH_RESP456"] },
  { name: "digest_fold_after_scheme", canaries: ["SYNTH_NONCE123", "SYNTH_RESP456"] },
  { name: "cookie_eq_newline", canaries: ["SYNTH_NL1", "SYNTH_NL2"] },
  { name: "cookie_eq_quoted_tail", canaries: ["SYNTH_QUOTED_A"] },
  { name: "cookie_eq_json_tail", canaries: ["SYNTH_JSON_B"] },
  { name: "cookie_eq_quoted_second_pair", canaries: ["SYNTH_TOKEN_C"] },
  { name: "cookie_eq_basic_after", canaries: ["SYNTH_BASIC_D"] },
  { name: "cookie_eq_digest_after", canaries: ["SYNTH_DIGEST_E"] },
  { name: "cookie_eq_bearer_after", canaries: ["SYNTH_BEARER_F"] },
  { name: "aws_json_keys", canaries: ["SYNTH_AWS_SECRET_VALUE_123", "SYNTH_CRED_VALUE_456"] },
  { name: "aws_yaml_key", canaries: ["SYNTH_AWS_SECRET_VALUE_456"] },
  { name: "access_key_id_json", canaries: ["SYNTH_ACCESS_KEY_ID_789"] },
  { name: "api_key_object", canaries: ["SYNTH_KEY_VALUE"] },
  { name: "token_object", canaries: ["SYNTH_TOKEN_VALUE"] },
  { name: "password_object", canaries: ["SYNTH_PASSWORD_VALUE"] },
  { name: "auth_sigv4", canaries: ["SYNTH_SIG_DEADBEEF"] },
  { name: "auth_oauth", canaries: ["SYNTH_OAUTH_SIG"] },
  { name: "env_magpie_key", canaries: ["SYNTH_MAGPIE_KEY"] },
  { name: "env_magpie_key_quoted", canaries: ["SYNTH_MAGPIE_KEY_QUOTED"] },
  { name: "env_magpie_key_json_record", canaries: ["SYNTH_JSON_MAGPIE"] },
  { name: "env_key_json_later_fields", canaries: ["SYNTH_KEY_A"] },
  { name: "digest_single", canaries: ["SYNTH_NONCE", "SYNTH_RESP", "SYNTH_OPQ"] },
  { name: "digest_multiline", canaries: ["SYNTH_NONCE", "SYNTH_RESP"] },
  { name: "set_cookie_json_array", canaries: ["SYNTH_SC1", "SYNTH_SC2"] },
  { name: "set_cookie_folded", canaries: ["SYNTH_SID", "SYNTH_CSRF"] },
  { name: "cookie_eq_multipair", canaries: ["SYNTH_M1", "SYNTH_M2"] },
  { name: "cookie_apostrophe", canaries: ["SYNTH_A1", "SYNTH_A2"] },
  { name: "cookie_single_quoted_record", canaries: ["SYNTH_R1", "SYNTH_R2"] },
  { name: "cookie_json_record", canaries: ["SYNTH_J1", "SYNTH_J2"] },
  { name: "basic_and_bearer_two_headers", canaries: ["SYNTH_BASIC", "SYNTH_BEARER987654321"] },
  { name: "escaped_json_password", canaries: ["SYNTH_ESC_PASSWORD"] },
];

describe("trace-agy 2026-12-27 r2 P2 redaction cluster (#966, #1002, #1029, #1054, #1059, #984)", () => {
  test("all three synced pattern lists redact every leak shape, preserve prior redactions and benign controls", () => {
    const { parityOk, results } = runPythonRedact(cases);
    expect(parityOk).toBe(true);

    for (const label of ["redact", "argv", "command"] as const) {
      const r = results[label];
      expect(r).toBeDefined();
      if (r === undefined) throw new Error(`missing results for ${label}`);

      for (const check of leakChecks) {
        const output = r[check.name];
        expect(output, `${label}/${check.name} missing output`).toBeDefined();
        if (output === undefined) continue;
        for (const canary of check.canaries) {
          expect(output, `${label}/${check.name} leaked ${canary}`).not.toContain(canary);
        }
      }

      // #966 structured JSON values remain valid JSON.
      for (const name of ["authorization_array_basic", "api_key_array", "token_array"]) {
        const output = r[name];
        expect(output).toBeDefined();
        if (output === undefined) continue;
        const parsed = JSON.parse(output) as Record<string, unknown>;
        const value = Object.values(parsed)[0];
        expect(Array.isArray(value)).toBe(true);
        expect(value).toEqual(["[REDACTED]"]);
      }
      const cookieObj = r.cookie_object;
      expect(cookieObj).toBeDefined();
      if (cookieObj !== undefined) {
        const parsed = JSON.parse(cookieObj) as { cookie: unknown };
        expect(parsed.cookie).toBe("[REDACTED]");
      }
      const nested = r.nested_set_cookie_array;
      expect(nested).toBeDefined();
      if (nested !== undefined) {
        const parsed = JSON.parse(nested) as { "set-cookie": unknown };
        expect(parsed["set-cookie"]).toEqual(["[REDACTED]"]);
      }
      expect(r.escaped_set_cookie_array).toBe(
        String.raw`{\"set-cookie\": [\"[REDACTED]\"]}`,
      );

      // #1029 structured values remain valid JSON and keep their markers.
      const awsJson = r.aws_json_keys;
      expect(awsJson).toBeDefined();
      if (awsJson !== undefined) {
        const parsed = JSON.parse(awsJson) as Record<string, unknown>;
        expect(parsed["AWS_SECRET_ACCESS_KEY"]).toBe("[REDACTED]");
        expect(parsed["credentials"]).toBe("[REDACTED]");
      }
      expect(r.aws_yaml_key).toBe("aws_secret_access_key: [REDACTED]");
      for (const name of ["api_key_object", "token_object", "password_object"]) {
        const output = r[name];
        expect(output).toBeDefined();
        if (output === undefined) continue;
        const parsed = JSON.parse(output) as Record<string, unknown>;
        expect(Object.values(parsed)[0]).toBe("[REDACTED]");
      }

      // #1002 regression shapes keep their redaction anchors and delimiters.
      expect(r.cookie_eq_quoted_tail).toBe("cookie=[REDACTED]");
      expect(r.cookie_eq_json_tail).toBe("cookie=[REDACTED]");
      expect(r.cookie_eq_quoted_second_pair).toBe(
        "cookie=[REDACTED] token=[REDACTED]",
      );
      expect(r.cookie_eq_basic_after).toBe(
        "cookie=[REDACTED] Authorization: [REDACTED]",
      );
      expect(r.cookie_eq_digest_after).toBe(
        "cookie=[REDACTED] Authorization: [REDACTED]",
      );
      expect(r.cookie_eq_digest_after).not.toContain("]]");
      expect(r.cookie_eq_bearer_after).toBe("cookie=[REDACTED] Bearer [REDACTED]");

      // #1059 multi-parameter Authorization schemes scrub all parameters.
      expect(r.auth_sigv4).toBe("Authorization: [REDACTED]");
      expect(r.auth_oauth).toBe("Authorization: [REDACTED]");

      // Prior shapes keep their established output.
      expect(r.cookie_eq_multipair).toBe("cookie=[REDACTED]");
      expect(r.cookie_apostrophe).toBe("cookie=[REDACTED]");
      expect(r.cookie_single_quoted_record).toBe("record: 'cookie=[REDACTED]'");
      expect(r.cookie_json_record).toBe(
        '{"text":"cookie=[REDACTED]","type":"text"}',
      );
      expect(r.set_cookie_folded).toBe("Set-Cookie: [REDACTED]\nX-Next: visible");
      expect(r.digest_multiline).toContain("X-After: ok");
      expect(r.digest_multiline).not.toContain("alice");
      expect(r.basic_and_bearer_two_headers).toBe(
        'note: "Authorization: [REDACTED]" Authorization: [REDACTED]',
      );

      // #984 seam and benign controls.
      expect(r.env_magpie_key).toBe("AGY_SANDBOX_MAGPIE_KEY=[REDACTED]");
      expect(r.env_magpie_key_quoted).toBe("AGY_SANDBOX_MAGPIE_KEY=[REDACTED]");
      expect(r.env_magpie_key_json_record).toBe(
        '{"text":"AGY_SANDBOX_MAGPIE_KEY=[REDACTED]","type":"text"}',
      );
      expect(JSON.parse(r.env_magpie_key_json_record ?? "")).toEqual({
        text: "AGY_SANDBOX_MAGPIE_KEY=[REDACTED]",
        type: "text",
      });
      expect(r.env_key_json_later_fields).toBe(
        '{"prompt":"AGY_SANDBOX_MAGPIE_KEY=[REDACTED]","model":"keep-me"}',
      );
      expect(r.benign_json_controls).toBe(
        '{"max_tokens":4096,"token_count":17,"password_policy":"strict"}',
      );
    }
  });

  test("escaped structured credential patterns complete linearly on unterminated backslash runs", () => {
    const py = `
import ast, json, re, sys
src = open(sys.argv[1], "r", encoding="utf-8").read()
def extract(marker, var):
    idx = src.index(marker)
    m = re.search(r"<<'PYEOF'[^\\n]*\\n(.*?)\\nPYEOF", src[idx:], re.S)
    tree = ast.parse(m.group(1))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == var:
                    return ast.literal_eval(node.value)
    raise KeyError(var)
lists = [
    extract("redact() {", "patterns"),
    extract("capture_proc_tree() {", "_argv_patterns"),
    extract("write_command_json() {", "_redact_patterns"),
]
assert lists[0] == lists[1] == lists[2]
text = json.dumps({"text": '{"credentials": [' + chr(92) * 24 + "x"})
for pats in lists:
    out = text
    for pat, repl in pats:
        out = re.sub(pat, repl, out)
    assert len(out) < 4096
print("ok")
`;
    const res = spawnSync("python3", ["-c", py, HARNESS], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("ok");
  });

  test("fake agy end-to-end bundle redacts all cluster shapes in stdout.log and command.json argv", () => {
    const stubBody = [
      "cat <<'EOF'",
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261227/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=SYNTH_E2E_SIG",
      'Authorization: OAuth oauth_consumer_key="ck", oauth_token="tok", oauth_signature="SYNTH_E2E_OAUTH"',
      '{"authorization": ["Basic SYNTH_E2E_AUTH_ARRAY"]}',
      '{"api_key": {"value": "SYNTH_E2E_KEY_OBJ"}}',
      '{"cookie": {"session": "SYNTH_E2E_COOKIE_OBJ"}}',
      String.raw`{\"set-cookie\": [\"a=SYNTH_E2E_ESC1; Path=/\"]}`,
      'cookie="sid=SYNTH_E2E_QUOTED1"; next=SYNTH_E2E_QUOTED2',
      "cookie=sid=SYNTH_E2E_NL1;",
      " csrf=SYNTH_E2E_NL2",
      '{"AWS_SECRET_ACCESS_KEY": "SYNTH_E2E_AWS", "credentials": "SYNTH_E2E_CRED"}',
      "aws_secret_access_key: SYNTH_E2E_YAML",
      "AFTER_MARKER=keep-me",
      "EOF",
    ].join("\n");

    withFixture(stubBody, (fixture) => {
      // Split synthetic assignment fragments so staged gitleaks scanning
      // does not flag the fixture source itself.
      const prompt = [
        ["AGY_SANDBOX_MAGPIE_", "KEY=", "SYNTH_E2E_MAGPIE"].join(""),
        ' {"AWS_SECRET_ACCESS_',
        'KEY": "',
        'SYNTH_E2E_PROMPT_AWS"}',
      ].join("");
      const res = spawnSync(
        "bash",
        [
          fixture.harness,
          TEAM_ID,
          "--workspace",
          fixture.workspace,
          "--",
          "--model",
          LOCKED_MODEL,
          `--print=${prompt}`,
        ],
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
      expect(res.status).toBe(0);
      const teamDir = join(fixture.auditedRoot, ".audit-traces", TEAM_ID);
      expect(existsSync(teamDir)).toBe(true);
      const runs = readdirSync(teamDir).sort();
      const lastRun = runs[runs.length - 1];
      expect(lastRun).toBeDefined();
      if (lastRun === undefined) return;
      const bundle = join(teamDir, lastRun);
      const stdoutLog = readFileSync(join(bundle, "stdout.log"), "utf8");
      const commandRaw = readFileSync(join(bundle, "command.json"), "utf8");
      const command = JSON.parse(commandRaw) as CommandJson;

      for (const canary of [
        "SYNTH_E2E_SIG",
        "SYNTH_E2E_OAUTH",
        "SYNTH_E2E_AUTH_ARRAY",
        "SYNTH_E2E_KEY_OBJ",
        "SYNTH_E2E_COOKIE_OBJ",
        "SYNTH_E2E_ESC1",
        "SYNTH_E2E_QUOTED1",
        "SYNTH_E2E_QUOTED2",
        "SYNTH_E2E_NL1",
        "SYNTH_E2E_NL2",
        "SYNTH_E2E_AWS",
        "SYNTH_E2E_CRED",
        "SYNTH_E2E_YAML",
      ]) {
        expect(stdoutLog, `stdout.log leaked ${canary}`).not.toContain(canary);
      }
      expect(stdoutLog).toContain("AFTER_MARKER=keep-me");
      for (const canary of ["SYNTH_E2E_MAGPIE", "SYNTH_E2E_PROMPT_AWS"]) {
        expect(commandRaw, `command.json leaked ${canary}`).not.toContain(canary);
      }
      expect(command.exit_code).toBe(0);
      expect(Array.isArray(command.agy_argv)).toBe(true);
      expect(command.agy_argv.join(" ")).toContain("[REDACTED]");
    });
  }, 30_000);
});
