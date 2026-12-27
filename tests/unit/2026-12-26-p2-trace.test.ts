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
const TEAM_ID = "p2-trace-1226";
const LOCKED_MODEL = "gemini-helium-medium";

interface ModelLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  attributed_conversation_ids: string[];
  model_lock: ModelLock;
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
  skippedLog: string;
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

function createFixture(stubBody: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p2-trace-1226-"));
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
    const markerPath = join(root, "agy-invoked.marker");
    return {
      root,
      auditedRoot,
      workspace,
      home,
      binDir,
      harness,
      markerPath,
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function withFixture(stubBody: string, body: (fixture: Fixture) => void): void {
  const fixture = createFixture(stubBody);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function bundlesUnder(repoRoot: string, teamId: string): string[] {
  const teamDir = join(repoRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

function runHarness(fixture: Fixture, agyArgs: string[]): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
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
      cwd: fixture.root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const newBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
    (bundle) => !before.has(bundle),
  );
  const bundle = newBundles.at(-1) ?? "";
  if (bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(res.status)}, stderr=${res.stderr.trim()})`,
    );
  }
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(
      `trace-agy.sh bundle missing command.json (status=${String(res.status)})`,
    );
  }
  const commandRaw = readFileSync(commandPath, "utf8");
  const command = JSON.parse(commandRaw) as CommandJson;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    commandRaw,
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    stderrLog: readIfExists(join(bundle, "stderr.log")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
  };
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

const PRINT_ARGS_STUB = `printf 'FAKEAGY_ARGS: %s\\n' "$*"`;

// #832: meta commands take no model and must not accept trailing --model or
// --print/-p/prompt flags (fail-closed) before spawning agy.
describe("trace-agy 2026-12-26 P2 (832) meta-no-model lock trailing flags", () => {
  test("trailing --model/--print after meta subcommands or --version reject before spawn", () => {
    const rejectedCases: string[][] = [
      ["models", "--model", "gemini-pro-high"],
      ["agent", "--model", "gemini-4-neon-high", "--print=hi"],
      ["conversations", "--model", "gemini-4-neon-high", "list"],
      ["plugin", "install", "foo", "--model", "gemini-pro-high"],
      ["install", "--model", "gemini-4-neon-high"],
      ["help", "--model", "gemini-pro-high"],
      ["--version", "--output-format", "stream-json", "--print=hi"],
      ["--version", "--model", LOCKED_MODEL],
      ["models", "--model=" + LOCKED_MODEL],
      ["plugin", "install", "foo", "--print=hi"],
      ["help", "--prompt", "hi"],
      ["models", "-i", "hi"],
      ["--version", "--prompt-interactive", "hi"],
      ["help", "--prompt-interactive=hi"],
      ["agent", "-ihi"],
    ];
    for (const agyArgs of rejectedCases) {
      withFixture(PRINT_ARGS_STUB, (fixture) => {
        const result = runHarness(fixture, agyArgs);
        const label = agyArgs.join(" ");
        expect(result.status, label).toBe(2);
        expect(result.spawned, `${label} must not spawn agy`).toBe(false);
        expect(result.command.model_lock.decision, label).toBe("reject");
        expect(result.command.model_lock.mode, label).toBe("locked");
        expect(result.command.model_lock.reason, label).toContain("meta command");
        expect(result.stderr, label).toContain("TRACE-AGY REJECTED (model lock):");
        expect(result.stdoutLog, label).not.toContain("FAKEAGY_ARGS");
      });
    }
  }, 60_000);

  test("valid meta commands stay accepted with meta-no-model and still spawn agy", () => {
    const validMetaCases: string[][] = [
      ["--help"],
      ["models"],
      ["agent"],
      ["agents"],
      ["changelog"],
      ["usage"],
      ["help"],
      ["conversations", "list"],
      ["plugin", "install", "foo"],
      ["install"],
    ];
    for (const agyArgs of validMetaCases) {
      withFixture(PRINT_ARGS_STUB, (fixture) => {
        const result = runHarness(fixture, agyArgs);
        const label = agyArgs.join(" ");
        expect(result.status, label).toBe(0);
        expect(result.spawned, `${label} must spawn agy`).toBe(true);
        expect(result.command.model_lock.decision, label).toBe("accept");
        expect(result.command.model_lock.mode, label).toBe("meta-no-model");
        expect(result.stdoutLog, label).toContain("FAKEAGY_ARGS:");
        expectManifestStrict(result.bundle);
      });
    }
    withFixture(PRINT_ARGS_STUB, (fixture) => {
      const result = runHarness(fixture, ["--version"]);
      expect(result.status).toBe(0);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.mode).toBe("meta-no-model");
      expect(result.stdoutLog).toContain("1.9.9-fake");
      expectManifestStrict(result.bundle);
    });
  }, 60_000);

  test("allowed model-locked forms still spawn with locked mode", () => {
    withFixture(PRINT_ARGS_STUB, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=allowed-control",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.mode).toBe("locked");
      expect(result.command.model_lock.reason).toBe(`exact ${LOCKED_MODEL}`);
      expect(result.stdoutLog).toContain("FAKEAGY_ARGS:");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

const COOKIE_FIRST = "FAKE_COOKIE_FIRST";
const COOKIE_SECOND = "FAKE_SECOND_COOKIE";
const COOKIE_THIRD = "FAKE_THIRD";
const SET_FIRST = "FAKE_SET_FIRST";
const SET_SECOND = "FAKE_SESS_VAL";
const SET_THIRD = "FAKE_SECOND_SESS";
const CSRF_CANARY = "FAKE_CSRF_789";
const DIGEST_CANARY = "DIGEST_SECRET_999";
const OAUTH_CANARY = "FAKE_OAUTH_TOKEN_1234567890123456";
const SLACK_CANARY = "FAKE_SLACK_TOKEN";
const NPM_CANARY = "FAKE_NPM_TOKEN_12345678901234567890";
const GITLAB_CANARY = "FAKE_GITLAB_TOKEN_12345678901234";
const OAUTH_TOKEN = ["ya29.", OAUTH_CANARY].join("");
const SLACK_TOKEN = ["xoxb-", "1234567890-", SLACK_CANARY].join("");
const NPM_TOKEN = ["npm_", NPM_CANARY].join("");
const GITLAB_TOKEN = ["glpat-", GITLAB_CANARY].join("");

// #836: multi-value Cookie/Set-Cookie headers, multi-parameter Authorization
// Digest headers, unkeyed ya29/xox/glpat/npm token prefixes, and bare-token
// newline crossing must all be redacted across every synced pattern list.
describe("trace-agy 2026-12-26 P2 (836) redaction leaks", () => {
  test("harness logs redact live synthetic header/token shapes and preserve following lines", () => {
    const stubLines = [
      `Cookie: token=${COOKIE_FIRST}; session_id=${COOKIE_SECOND}; other=${COOKIE_THIRD}`,
      `cookie-hdr: 'Cookie: token=${COOKIE_FIRST}; csrf=${CSRF_CANARY}'`,
      `Set-Cookie: token=${SET_FIRST}; a=${SET_SECOND}; b=${SET_THIRD}; HttpOnly`,
      `set-hdr: 'Set-Cookie: token=${SET_FIRST}; HttpOnly'`,
      `Authorization: Digest username="alice", response="${DIGEST_CANARY}"`,
      OAUTH_TOKEN,
      "plain-a",
      SLACK_TOKEN,
      "plain-b",
      NPM_TOKEN,
      "plain-c",
      GITLAB_TOKEN,
      "plain-d",
      "line token",
      "NEXT_LINE_SHOULD_STAY",
    ];
    const stubBody = [
      "cat <<'LINES'",
      ...stubLines,
      "LINES",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=redact test",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const canaries = [
        COOKIE_FIRST,
        COOKIE_SECOND,
        COOKIE_THIRD,
        CSRF_CANARY,
        SET_FIRST,
        SET_SECOND,
        SET_THIRD,
        DIGEST_CANARY,
        OAUTH_CANARY,
        OAUTH_TOKEN,
        SLACK_CANARY,
        SLACK_TOKEN,
        NPM_CANARY,
        NPM_TOKEN,
        GITLAB_CANARY,
        GITLAB_TOKEN,
      ];
      for (const canary of canaries) {
        expect(
          result.stdoutLog,
          `stdout.log must not contain ${canary}`,
        ).not.toContain(canary);
      }
      expect(result.stdoutLog).toContain("Cookie: [REDACTED]");
      expect(result.stdoutLog).toContain("Set-Cookie: [REDACTED]");
      expect(result.stdoutLog).toContain("Authorization: [REDACTED]");
      for (const benign of [
        "plain-a",
        "plain-b",
        "plain-c",
        "plain-d",
        "line token",
        "NEXT_LINE_SHOULD_STAY",
      ]) {
        expect(result.stdoutLog, `stdout.log must preserve ${benign}`).toContain(
          benign,
        );
      }
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("stream-json Cookie redaction preserves valid JSON records", () => {
    const lineFromText = `{"text":"Cookie: token=${COOKIE_FIRST}; session_id=${COOKIE_SECOND}","type":"text"}`;
    const lineFromKey = `{"Cookie":"a=${COOKIE_FIRST}; b=${COOKIE_SECOND}","type":"cookie"}`;
    const lineEmptyCookie = `{"text":"Cookie: ","type":"text"}`;
    const lineEmptySetCookie = `{"text":"Set-Cookie: ","type":"cookie"}`;
    const lineTrailingBackslash = String.raw`{"text": "Cookie: \"token=${COOKIE_FIRST}\"; path=C:\\", "type": "text"}`;
    const stubBody = `printf '%s\\n' '${lineFromText}' '${lineFromKey}' '${lineEmptyCookie}' '${lineEmptySetCookie}' '${lineTrailingBackslash}'`;
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--print=stream json cookie redaction test",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const stream = readIfExists(join(result.bundle, "stream.jsonl"));
      const lines = stream.trim().split("\n");
      expect(lines).toHaveLength(5);
      const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records[0]?.["type"]).toBe("text");
      expect(records[0]?.["text"]).toBe("Cookie: [REDACTED]");
      expect(records[1]?.["type"]).toBe("cookie");
      expect(records[1]?.["Cookie"]).toBe("[REDACTED]");
      expect(records[2]?.["type"]).toBe("text");
      expect(records[2]?.["text"]).toBe("Cookie: [REDACTED]");
      expect(records[3]?.["type"]).toBe("cookie");
      expect(records[3]?.["text"]).toBe("Set-Cookie: [REDACTED]");
      expect(records[4]?.["type"]).toBe("text");
      expect(records[4]?.["text"]).toBe("Cookie: [REDACTED]");
      expect(stream).not.toContain(COOKIE_FIRST);
      expect(stream).not.toContain(COOKIE_SECOND);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("all three synced pattern lists are tuple-identical and redact every shape", () => {
    const source = readFileSync(HARNESS, "utf8");
    const blockRe = /(patterns|_argv_patterns|_redact_patterns) = \[([\s\S]*?)\n\]/g;
    const blocks = new Map<string, string>();
    for (const match of source.matchAll(blockRe)) {
      blocks.set(match[1] ?? "", match[2] ?? "");
    }
    expect([...blocks.keys()].sort()).toEqual([
      "_argv_patterns",
      "_redact_patterns",
      "patterns",
    ]);
    const tuplesOf = (block: string): string[] =>
      block
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith('(r"') || line.startsWith("(r'"));
    const blockNames = ["patterns", "_argv_patterns", "_redact_patterns"];
    const tuples = blockNames.map((name) => tuplesOf(blocks.get(name) ?? ""));
    expect(tuples[0]?.length ?? 0).toBeGreaterThanOrEqual(23);
    expect(tuples[1]).toEqual(tuples[0]);
    expect(tuples[2]).toEqual(tuples[0]);

    interface PatternCase {
      name: string;
      input: string;
      absent: string[];
      present: string[];
      occurrences?: Array<[string, number]>;
    }
    const cases: PatternCase[] = [
      {
        name: "cookie-multi-value",
        input: `Cookie: token=${COOKIE_FIRST}; session_id=${COOKIE_SECOND}; other=${COOKIE_THIRD}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND, COOKIE_THIRD],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-quoted-header",
        input: `cookie-hdr: 'Cookie: token=${COOKIE_FIRST}; csrf=${CSRF_CANARY}'`,
        absent: [COOKIE_FIRST, CSRF_CANARY],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-json-text-record-boundary",
        input: `{"text":"Cookie: token=${COOKIE_FIRST}; session_id=${COOKIE_SECOND}","type":"text"}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND],
        present: ['"Cookie: [REDACTED]"', '"type":"text"'],
      },
      {
        name: "cookie-empty-json-boundary",
        input: `{"text":"Cookie: ","type":"text"}`,
        absent: [],
        present: ['"Cookie: [REDACTED]"', '"type":"text"'],
      },
      {
        name: "set-cookie-empty-json-boundary",
        input: `{"text":"Set-Cookie: ","type":"text"}`,
        absent: [],
        present: ['"Set-Cookie: [REDACTED]"', '"type":"text"'],
      },
      {
        name: "cookie-quoted-value-fully-redacted",
        input: `Cookie: "token=${COOKIE_FIRST}; session_id=${COOKIE_SECOND}"; trailing=${CSRF_CANARY}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND, CSRF_CANARY],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-quoted-trailing-pair",
        input: `Cookie: "token=${COOKIE_FIRST}"; session_id=${COOKIE_SECOND}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-single-quoted-trailing-pair",
        input: `Cookie: 'token=${COOKIE_FIRST}'; session_id=${COOKIE_SECOND}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-quoted-delimiter-leading-secret",
        input: `Cookie: ",token=${COOKIE_FIRST}"`,
        absent: [COOKIE_FIRST],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-quoted-close-brace-leading-secret",
        input: `Cookie: "}token=${COOKIE_FIRST}"`,
        absent: [COOKIE_FIRST],
        present: ["Cookie: [REDACTED]"],
      },
      {
        name: "cookie-escaped-quoted-trailing-json",
        input: String.raw`{"text":"Cookie: \"token=${COOKIE_FIRST}\"; session_id=${COOKIE_SECOND}","type":"text"}`,
        absent: [COOKIE_FIRST, COOKIE_SECOND],
        present: ['"Cookie: [REDACTED]"', '"type":"text"'],
      },
      {
        name: "cookie-json-escaped-trailing-backslash",
        input: String.raw`{"text": "Cookie: \"token=${COOKIE_FIRST}\"; path=C:\\", "type": "text"}`,
        absent: [COOKIE_FIRST],
        present: ['"Cookie: [REDACTED]"', '"type": "text"'],
      },
      {
        name: "cookie-escaped-json-boundary",
        input: String.raw`{"text":"Cookie: token=${COOKIE_FIRST}\",\"next\":2"}`,
        absent: [COOKIE_FIRST],
        present: ['"Cookie: [REDACTED]"'],
      },
      {
        name: "flag-password-newline",
        input: "run --password\nFAKE_NEWLINE_CANARY end",
        absent: ["FAKE_NEWLINE_CANARY"],
        present: ["--password\n[REDACTED]"],
      },
      {
        name: "set-cookie-multi-value",
        input: `Set-Cookie: token=${SET_FIRST}; a=${SET_SECOND}; b=${SET_THIRD}; HttpOnly`,
        absent: [SET_FIRST, SET_SECOND, SET_THIRD],
        present: ["Set-Cookie: [REDACTED]"],
      },
      {
        name: "auth-digest-multi-param",
        input: `Authorization: Digest username="alice", response="${DIGEST_CANARY}"`,
        absent: [DIGEST_CANARY, 'username="alice"'],
        present: ["Authorization: [REDACTED]"],
      },
      {
        name: "oauth-ya29",
        input: `value ${OAUTH_TOKEN} end`,
        absent: [OAUTH_CANARY, OAUTH_TOKEN],
        present: ["[REDACTED]"],
      },
      {
        name: "slack-xoxb",
        input: `value ${SLACK_TOKEN} end`,
        absent: [SLACK_CANARY, SLACK_TOKEN],
        present: ["[REDACTED]"],
      },
      {
        name: "gitlab-glpat",
        input: `value ${GITLAB_TOKEN} end`,
        absent: [GITLAB_CANARY, GITLAB_TOKEN],
        present: ["[REDACTED]"],
      },
      {
        name: "npm-token",
        input: `value ${NPM_TOKEN} end`,
        absent: [NPM_CANARY, NPM_TOKEN],
        present: ["[REDACTED]"],
      },
      {
        name: "bare-token-newline",
        input: "line token\nNEXT_LINE_SHOULD_STAY",
        absent: [],
        present: ["line token", "NEXT_LINE_SHOULD_STAY"],
      },
      {
        name: "flag-password-benign-control",
        input: "run --password hunter2synthetic end",
        absent: ["hunter2synthetic"],
        present: ["--password [REDACTED]"],
      },
      {
        name: "benign-json-controls",
        input: '{"max_tokens":4096,"token_count":17,"password_policy":"strict"}',
        absent: [],
        present: [
          '"max_tokens":4096',
          '"token_count":17',
          '"password_policy":"strict"',
        ],
      },
      {
        name: "basic-and-bearer-two-headers",
        input:
          'note: "Authorization: Basic ZmFrZTpmYWtl" Authorization: Bearer fakeBearerControl987654321',
        absent: ["ZmFrZTpmYWtl", "fakeBearerControl987654321"],
        present: ["Authorization: [REDACTED]"],
        occurrences: [["Authorization: [REDACTED]", 2]],
      },
    ];

    const dir = mkdtempSync(join(tmpdir(), "p2-trace-836-patterns-"));
    try {
      const corpusPath = join(dir, "corpus.json");
      writeFileSync(corpusPath, JSON.stringify(cases));
      const blockPaths: string[] = [];
      for (const [i, name] of blockNames.entries()) {
        const blockPath = join(dir, `block-${i}.txt`);
        writeFileSync(
          blockPath,
          `${name} = [${blocks.get(name) ?? ""}\n]`,
        );
        blockPaths.push(blockPath);
      }
      const runnerPath = join(dir, "runner.py");
      writeFileSync(
        runnerPath,
        [
          "import json, re, sys",
          "corpus = json.load(open(sys.argv[1]))",
          "out = {}",
          "for bi, bp in enumerate(sys.argv[2:]):",
          "    ns = {}",
          "    exec(open(bp).read(), ns)",
          "    pats = next(v for v in ns.values() if isinstance(v, list))",
          "    for case in corpus:",
          "        text = case['input']",
          "        for pat, repl in pats:",
          "            text = re.sub(pat, repl, text)",
          "        out.setdefault(str(bi), {})[case['name']] = text",
          "print(json.dumps(out))",
          "",
        ].join("\n"),
      );
      const res = spawnSync("python3", [runnerPath, corpusPath, ...blockPaths], {
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(res.status, res.stderr).toBe(0);
      const results = JSON.parse(res.stdout) as Record<string, Record<string, string>>;
      const blockLabels = [
        "patterns (redact)",
        "_argv_patterns (capture_proc_tree)",
        "_redact_patterns (command_json)",
      ];
      for (const [i, blockLabel] of blockLabels.entries()) {
        for (const shape of cases) {
          const output = results[String(i)]?.[shape.name] ?? "";
          for (const bad of shape.absent) {
            expect(
              output,
              `${blockLabel} / ${shape.name} must not contain ${bad}`,
            ).not.toContain(bad);
          }
          for (const good of shape.present) {
            expect(
              output,
              `${blockLabel} / ${shape.name} must contain ${good}`,
            ).toContain(good);
          }
          for (const [needle, count] of shape.occurrences ?? []) {
            expect(
              output.split(needle).length - 1,
              `${blockLabel} / ${shape.name} must contain ${needle} ${count} times`,
            ).toBe(count);
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const OWN_CONVERSATION = "11111111-1111-1111-1111-111111111111";
const FOREIGN_CONVERSATION = "22222222-2222-2222-2222-222222222222";

// #837: attribution closure must not follow symlinked swarm JSON into
// foreign conversation ids, while regular swarm JSON still closes attribution.
describe("trace-agy 2026-12-26 P2 (837) attribution symlink boundary", () => {
  test("symlinked swarm members JSON is refused and foreign conversation stays unbundled", () => {
    const brainDir = `$HOME/.gemini/antigravity-cli/brain/${OWN_CONVERSATION}`;
    const stubBody = [
      `mkdir -p "${brainDir}/.system_generated/swarm" "$HOME/.gemini/antigravity-cli/conversations" "$HOME/../outside"`,
      `printf '{"conversation_id":"${OWN_CONVERSATION}"}\\n'`,
      `printf '{"conversation_id":"${FOREIGN_CONVERSATION}"}\\n' > "$HOME/../outside/members-link.json"`,
      `ln -sf "$HOME/../outside/members-link.json" "${brainDir}/.system_generated/swarm/members.json"`,
      `printf '{"conversation_id":"${FOREIGN_CONVERSATION}"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${FOREIGN_CONVERSATION}.jsonl"`,
      `touch "$HOME/../outside/members-link.json"`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=attribution test",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).toEqual([
        OWN_CONVERSATION,
      ]);
      const conversationsDir = join(
        result.bundle,
        "agent-traces",
        "gemini-conversations",
      );
      expect(
        existsSync(join(conversationsDir, `${FOREIGN_CONVERSATION}.jsonl`)),
        "foreign conversation must not be bundled",
      ).toBe(false);
      expect(
        existsSync(
          join(
            result.bundle,
            "agent-traces",
            "gemini-brain",
            OWN_CONVERSATION,
            ".system_generated",
            "swarm",
            "members.json",
          ),
        ),
        "symlinked swarm JSON must not be copied",
      ).toBe(false);
      expect(result.skippedLog).toContain(
        `conversations/${FOREIGN_CONVERSATION}.jsonl\tunattributed`,
      );
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("control: regular swarm JSON still closes attribution and bundles the named conversation", () => {
    const brainDir = `$HOME/.gemini/antigravity-cli/brain/${OWN_CONVERSATION}`;
    const stubBody = [
      `mkdir -p "${brainDir}/.system_generated/swarm" "$HOME/.gemini/antigravity-cli/conversations"`,
      `printf '{"conversation_id":"${OWN_CONVERSATION}"}\\n'`,
      `printf '{"conversation_id":"${FOREIGN_CONVERSATION}"}\\n' > "${brainDir}/.system_generated/swarm/members.json"`,
      `printf '{"conversation_id":"${FOREIGN_CONVERSATION}","kind":"worker"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${FOREIGN_CONVERSATION}.jsonl"`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=attribution control",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).toEqual([
        OWN_CONVERSATION,
        FOREIGN_CONVERSATION,
      ]);
      const copied = join(
        result.bundle,
        "agent-traces",
        "gemini-conversations",
        `${FOREIGN_CONVERSATION}.jsonl`,
      );
      expect(existsSync(copied)).toBe(true);
      expect(readIfExists(copied)).toContain(FOREIGN_CONVERSATION);
      expect(result.skippedLog).not.toContain(
        `conversations/${FOREIGN_CONVERSATION}.jsonl\tunattributed`,
      );
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});
