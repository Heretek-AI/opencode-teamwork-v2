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
const TEAM_ID = "p3-trace-661";
const LOCKED_MODEL = "gemini-helium-medium";
const RESULT_LINE = '{"event":"result","status":"SUCCESS","result":"fake-pong"}';
const BRAIN_UUID = "11111111-2222-4333-8444-555555555555";

// #661 P3 (A)(B) + #655 P3 (C): driven only with a fake agy and a temp
// HOME/workspace. (A) A PATH-shadowed `sort` fails deterministically at
// one sibling site at a time (by argv, or by `sort -z` invocation count);
// the failure must become visible in-bundle instead of `|| true` silence.
// (B) A same-size in-place workspace edit during the run must be spelled
// out as invisible by an explicit fs-diff caveat for size-only scopes.
// (C) redact() leak shapes (separated-flag/bare secrets, URL-userinfo
// passwords, AKIA keys, PEM bodies) must be redacted in every synced
// pattern-list copy, with benign forms preserved.

interface StubOptions {
  stdoutLines?: string[];
  editVictimSameSize?: boolean;
  createConfigDuringRun?: boolean;
  createBinaryWorkspaceFile?: boolean;
  createNoPermWorkspaceFile?: boolean;
}

interface ShadowOptions {
  failZ?: string;
  failObserved?: boolean;
  failSkippedFiles?: boolean;
  failWorkspaceSkipped?: boolean;
  failFinalMissing?: boolean;
}

interface FixtureOptions {
  stub?: StubOptions;
  shadowSort?: ShadowOptions;
  quiesceSecs?: string;
  brainSwarmFiles?: boolean;
  victimFile?: boolean;
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
  zCounterPath: string;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  workspace: string;
  fsDiff: string;
  skippedLog: string;
  stdoutLog: string;
  subprocessesLog: string;
  commandJson: string;
  swarmBefore: string;
  swarmAfter: string;
}

function realToolPath(tool: string): string {
  const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  const candidate = (found.stdout ?? "").trim().split("\n")[0] ?? "";
  return candidate.startsWith("/") ? candidate : `/usr/bin/${tool}`;
}

function stubSource(options: StubOptions): string {
  const lines: string[] = [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p3-661\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
  ];
  if (options.editVictimSameSize === true) {
    lines.push("printf 'BBBB\\n' > victim.txt");
  }
  if (options.createConfigDuringRun === true) {
    lines.push(
      'mkdir -p "$HOME/.gemini/config"',
      "printf 'cfg\\n' > \"$HOME/.gemini/config/newcfg.txt\"",
    );
  }
  if (options.createBinaryWorkspaceFile === true) {
    lines.push("printf '\\000abc\\004' > wsbin.dat");
  }
  if (options.createNoPermWorkspaceFile === true) {
    lines.push("printf 'nope\\n' > noperm.txt", "chmod 000 noperm.txt");
  }
  if (options.stdoutLines !== undefined && options.stdoutLines.length > 0) {
    lines.push("cat <<'P3EOF'", ...options.stdoutLines, "P3EOF");
  } else {
    lines.push(`printf '${RESULT_LINE}\\n'`);
  }
  lines.push("exit 0", "");
  return lines.join("\n");
}

function shadowSortSource(realSort: string): string {
  return [
    "#!/usr/bin/env bash",
    '_args="$*"',
    "case \"$_args\" in",
    "*workspace-skipped.tmp*)",
    '  if [ "${P3_SORT_FAIL_WS:-0}" = "1" ]; then cat >/dev/null 2>/dev/null || true; exit 1; fi',
    "  ;;",
    "*final-missing.tmp*)",
    '  if [ "${P3_SORT_FAIL_FINAL:-0}" = "1" ]; then cat >/dev/null 2>/dev/null || true; exit 1; fi',
    "  ;;",
    "*/skipped.tmp*)",
    '  if [ "${P3_SORT_FAIL_SKIP:-0}" = "1" ]; then cat >/dev/null 2>/dev/null || true; exit 1; fi',
    "  ;;",
    "*observed-conversation-ids.txt*)",
    '  if [ "${P3_SORT_FAIL_OBSERVED:-0}" = "1" ]; then cat >/dev/null 2>/dev/null || true; exit 1; fi',
    "  ;;",
    '"-z")',
    "  _n=0",
    '  if [ -n "${P3_SORT_Z_COUNTER:-}" ] && [ -f "$P3_SORT_Z_COUNTER" ]; then _n=$(cat "$P3_SORT_Z_COUNTER" 2>/dev/null || echo 0); fi',
    "  case \"$_n\" in ''|*[!0-9]*) _n=0 ;; esac",
    "  _n=$((_n + 1))",
    '  if [ -n "${P3_SORT_Z_COUNTER:-}" ]; then printf \'%s\' "$_n" > "$P3_SORT_Z_COUNTER" || true; fi',
    '  case ",${P3_SORT_Z_FAIL:-}," in',
    '  *",${_n},"*) cat >/dev/null 2>/dev/null || true; exit 1 ;;',
    "  esac",
    "  ;;",
    "esac",
    `exec ${realSort} "$@"`,
    "",
  ].join("\n");
}

function createFixture(options: FixtureOptions): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p3-trace-661-"));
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
    writeFileSync(stubPath, stubSource(options.stub ?? {}));
    chmodSync(stubPath, 0o755);
    if (options.shadowSort !== undefined) {
      const shadowPath = join(binDir, "sort");
      writeFileSync(shadowPath, shadowSortSource(realToolPath("sort")));
      chmodSync(shadowPath, 0o755);
    }
    if (options.victimFile === true) {
      writeFileSync(join(workspace, "victim.txt"), "AAAA\n");
    }
    if (options.brainSwarmFiles === true) {
      const swarmDir = join(
        home,
        ".gemini",
        "antigravity-cli",
        "brain",
        BRAIN_UUID,
        ".system_generated",
        "swarm",
      );
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(join(swarmDir, "members.json"), '{"members":[]}\n');
      writeFileSync(join(swarmDir, "swarm.json"), '{"swarm_id":"s1"}\n');
    }
    const markerPath = join(root, "agy-invoked.marker");
    const zCounterPath = join(root, "sort-z-counter.txt");
    writeFileSync(zCounterPath, "0");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath, zCounterPath };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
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

function shadowEnv(fixture: Fixture, shadow: ShadowOptions): Record<string, string> {
  return {
    P3_SORT_Z_COUNTER: fixture.zCounterPath,
    P3_SORT_Z_FAIL: shadow.failZ ?? "",
    P3_SORT_FAIL_OBSERVED: shadow.failObserved === true ? "1" : "0",
    P3_SORT_FAIL_SKIP: shadow.failSkippedFiles === true ? "1" : "0",
    P3_SORT_FAIL_WS: shadow.failWorkspaceSkipped === true ? "1" : "0",
    P3_SORT_FAIL_FINAL: shadow.failFinalMissing === true ? "1" : "0",
  };
}

function runHarness(
  fixture: Fixture,
  options: { extraEnv?: Record<string, string>; agyArgs?: string[] },
): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
    ...(options.extraEnv ?? {}),
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  const args = options.agyArgs ?? ["--model", LOCKED_MODEL, "--print=ping"];
  const res = spawnSync(
    "bash",
    [fixture.harness, TEAM_ID, "--workspace", fixture.workspace, "--timeout", "20", "--", ...args],
    { cwd: fixture.root, env, encoding: "utf8", timeout: 30_000 },
  );
  const bundles = bundlesUnder(fixture.auditedRoot, TEAM_ID);
  const bundle = bundles.at(-1) ?? "";
  if (bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(res.status)}, stderr=${res.stderr.trim()})`,
    );
  }
  if (!existsSync(join(bundle, "command.json"))) {
    throw new Error(
      `trace-agy.sh bundle missing command.json (status=${String(res.status)})`,
    );
  }
  const snapshotDir = join(bundle, "state-snapshot");
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    workspace: fixture.workspace,
    fsDiff: readIfExists(join(bundle, "fs-diff.patch")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    subprocessesLog: readIfExists(join(bundle, "subprocesses.log")),
    commandJson: readIfExists(join(bundle, "command.json")),
    swarmBefore: readIfExists(join(snapshotDir, "before-brain-swarm-sha256.txt")),
    swarmAfter: readIfExists(join(snapshotDir, "after-brain-swarm-sha256.txt")),
  };
}

function withFixture(options: FixtureOptions, body: (fixture: Fixture) => void): void {
  const fixture = createFixture(options);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function scopeIndex(bundle: string, dir: string): number {
  const directories = readIfExists(join(bundle, "state-snapshot", "directories.txt"))
    .split("\n")
    .filter((line) => line.length > 0);
  const index = directories.indexOf(dir);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

// #655 P3 leak shapes (synthetic values only, per the filed repro) and
// the benign forms that must survive redaction.
const LEAK_SECRET_VALUES = [
  "hunter2synthetic",
  "abcDEF123synthetic",
  "abcDEF123syntheticValue",
  "syntheticValue",
];
const PEM_BODY = "MIIBSYNTHETICKEYMATERIALabcdef1234567890";
// Assembled from fragments so no secret-shaped literal is committed
// (gitleaks flags the contiguous forms); runtime values are exact.
const PEM_BEGIN = "-----BEGIN PRIVATE " + "KEY-----";
const PEM_END = "-----END PRIVATE " + "KEY-----";
const PEM_BLOCK_LINES = [PEM_BEGIN, PEM_BODY, PEM_END];
const AKIA_LEAK_FILED = "AKIA" + "IOSFODNN7SYNTHETIC";
const AKIA_LEAK_CANONICAL = "AKIA" + "IOSFODNN7EX4MPLE";
const AKIA_LEAKS = [AKIA_LEAK_FILED, AKIA_LEAK_CANONICAL];
const BENIGN_URL = "https://git.example.com/repo.git";
const BENIGN_URL_USER_ONLY = "https://user@git.example.com/repo.git";
const BENIGN_URL_PORT = "https://git.example.com:8443/repo.git";
const BENIGN_AKIA_SHORT = "AKIAIOSFODNN7";
const BENIGN_MAX_TOKENS = "max_tokens=4096";
const BENIGN_PASSWORD_POLICY_FLAG = "--password-policy strict";
const BENIGN_LINES = [
  BENIGN_URL,
  BENIGN_URL_PORT,
  BENIGN_AKIA_SHORT,
  BENIGN_MAX_TOKENS,
  BENIGN_PASSWORD_POLICY_FLAG,
];
const LEAK_LINES = [
  "--password hunter2synthetic",
  "--api-key abcDEF123synthetic",
  "token abcDEF123syntheticValue",
  "https://user:hunter2synthetic@git.example.com/repo.git",
  ...AKIA_LEAKS,
  ...PEM_BLOCK_LINES,
];

function expectSecretsRedacted(text: string): void {
  for (const secret of [...LEAK_SECRET_VALUES, ...AKIA_LEAKS, PEM_BODY]) {
    expect(text).not.toContain(secret);
  }
  expect(text).not.toContain(PEM_BEGIN);
  expect(text).not.toContain(PEM_END);
  expect(text).toContain("[REDACTED]@git.example.com/repo.git");
}

function expectBenignPreserved(text: string): void {
  for (const line of BENIGN_LINES) {
    expect(text).toContain(line);
  }
}

describe("trace-agy #661 P3 (A) sibling sort failures are visible in-bundle", () => {
  test("swarm hash sort death marks both swarm manifests and flags the fs-diff brain-swarm section", () => {
    withFixture(
      {
        brainSwarmFiles: true,
        // QUIESCE_SECS=0: `sort -z` invocations are #1 before-swarm,
        // #2 after-swarm, #3+ finish_manifest (must stay healthy).
        shadowSort: { failZ: "1,2" },
      },
      (fixture) => {
        const result = runHarness(fixture, {
          extraEnv: shadowEnv(fixture, { failZ: "1,2" }),
        });
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        const marker = /^# INCOMPLETE: swarm hash pipeline failed rc=\d+ scope=.+$/m;
        expect(result.swarmBefore).toMatch(marker);
        expect(result.swarmAfter).toMatch(marker);
        expect(result.fsDiff).toContain("# INCOMPLETE: swarm hash pipeline failed for brain scope");
        // The marker lives inside the hashed manifest itself.
        expectManifestStrict(result.bundle);
      },
    );
  });

  test("brain signature sort death is logged as INCOMPLETE and never read as a stable quiesce", () => {
    withFixture(
      {
        brainSwarmFiles: true,
        quiesceSecs: "2",
        // `sort -z` #1 is the before-swarm snapshot (healthy); #2 is the
        // first brain_signature poll.
        shadowSort: { failZ: "2" },
      },
      (fixture) => {
        const result = runHarness(fixture, {
          extraEnv: { ...shadowEnv(fixture, { failZ: "2" }), QUIESCE_SECS: "2" },
        });
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.subprocessesLog).toContain("# INCOMPLETE: brain signature pipeline failed");
        expect(result.subprocessesLog).not.toContain("quiesce: brain stable for");
      },
    );
  });

  test("control: healthy brain signature still quiesces as stable with no INCOMPLETE line", () => {
    withFixture({ brainSwarmFiles: true, quiesceSecs: "1" }, (fixture) => {
      const result = runHarness(fixture, { extraEnv: { QUIESCE_SECS: "1" } });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.subprocessesLog).not.toContain("# INCOMPLETE: brain signature");
      expect(result.subprocessesLog).toContain("quiesce: brain stable for 1s");
    });
  });

  test("completeness-log sort deaths (observed-ids, skipped-files, workspace-skipped, final-missing) each leave an in-bundle marker", () => {
    const shadow: ShadowOptions = {
      failObserved: true,
      failSkippedFiles: true,
      failWorkspaceSkipped: true,
      failFinalMissing: true,
    };
    withFixture(
      {
        shadowSort: shadow,
        stub: {
          createConfigDuringRun: true,
          createBinaryWorkspaceFile: true,
          createNoPermWorkspaceFile: true,
        },
      },
      (fixture) => {
        const result = runHarness(fixture, { extraEnv: shadowEnv(fixture, shadow) });
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        // Each site recorded its own failure in skipped-files.log.
        for (const site of [
          "observed-ids-pre",
          "observed-ids-post",
          "skipped-files",
          "workspace-skipped",
          "final-missing",
        ]) {
          expect(result.skippedLog, site).toMatch(
            new RegExp(`^# INCOMPLETE: sort failed rc=\\d+ site=${site}$`, "m"),
          );
        }
        // The failures really dropped their sorted appends: the entries
        // those sorts would have written are absent, not silently lost.
        expect(result.skippedLog).not.toContain("config/newcfg.txt\tsnapshot-only");
        expect(result.skippedLog).not.toContain("workspace/noperm.txt\tcopy-missing");
      },
    );
  });
});

describe("trace-agy #661 P3 (B) size-only fs-diff caveat", () => {
  test("same-size workspace edit is invisible in the size manifest but every size-only section header carries the caveat", () => {
    withFixture({ victimFile: true, stub: { editVictimSameSize: true } }, (fixture) => {
      const result = runHarness(fixture, {});
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const index = scopeIndex(result.bundle, result.workspace);
      const before = readIfExists(join(result.bundle, "state-snapshot", `before-${index}.txt`));
      const after = readIfExists(join(result.bundle, "state-snapshot", `after-${index}.txt`));
      // Same size both sides: the size-only manifest cannot see the edit…
      expect(before).toContain("5 ./victim.txt");
      expect(after).toContain("5 ./victim.txt");
      expect(result.fsDiff).not.toContain("-5 ./victim.txt");
      expect(result.fsDiff).not.toContain("+5 ./victim.txt");
      // …so each size-only section header must say so explicitly.
      const caveat =
        "# NOTE: size-only manifest (size+path) for this scope; same-size content edits are NOT visible in this diff (content hashes cover only the brain-swarm section below)";
      const stateSections = result.fsDiff
        .split("\n")
        .filter((line) => line.startsWith("# state dir:")).length;
      const caveats = result.fsDiff.split(caveat).length - 1;
      expect(stateSections).toBeGreaterThan(0);
      expect(caveats).toBe(stateSections);
      // The hashed brain-swarm section keeps its positive labeling.
      expect(result.fsDiff).toContain("same-size edits visible");
    });
  });
});

describe("trace-agy #655 P3 (C) redact leak shapes", () => {
  test("stdout.log (redact copy) strips separated-flag/bare secrets, URL-userinfo passwords, AKIA keys and PEM bodies; benign forms preserved", () => {
    withFixture({ stub: { stdoutLines: [...LEAK_LINES, ...BENIGN_LINES] } }, (fixture) => {
      const result = runHarness(fixture, {});
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expectSecretsRedacted(result.stdoutLog);
      expectBenignPreserved(result.stdoutLog);
    });
  });

  test("command.json argv (write_command_json copy) strips the same shapes from the prompt argv", () => {
    const payload = [
      "ping",
      ...LEAK_LINES,
      ...BENIGN_LINES,
    ].join(" ");
    withFixture({}, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, `--print=${payload}`],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expectSecretsRedacted(result.commandJson);
      expectBenignPreserved(result.commandJson);
    });
  });

  test("all three synced pattern lists are tuple-identical and redact every shape (extracted-function check covers the capture_proc_tree copy)", () => {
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
    // Synced-copies invariant: the tuple lines must be identical in all
    // three lists (comments may differ, tuples may not).
    const tuplesOf = (block: string): string[] =>
      block
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith('(r"') || line.startsWith("(r'"));
    const [redactTuples, argvTuples, jsonTuples] = [
      tuplesOf(blocks.get("patterns") ?? ""),
      tuplesOf(blocks.get("_argv_patterns") ?? ""),
      tuplesOf(blocks.get("_redact_patterns") ?? ""),
    ];
    expect(redactTuples.length).toBeGreaterThan(0);
    expect(argvTuples).toEqual(redactTuples);
    expect(jsonTuples).toEqual(redactTuples);

    interface ShapeCase {
      name: string;
      input: string;
      absent: string[];
      present: string[];
    }
    const cases: ShapeCase[] = [
      {
        name: "flag-password",
        input: "run --password hunter2synthetic end",
        absent: ["hunter2synthetic"],
        present: ["--password [REDACTED]"],
      },
      {
        name: "flag-api-key",
        input: "run --api-key abcDEF123synthetic end",
        absent: ["abcDEF123synthetic"],
        present: ["--api-key [REDACTED]"],
      },
      {
        name: "bare-token",
        input: "token abcDEF123syntheticValue",
        absent: ["abcDEF123syntheticValue"],
        present: ["token [REDACTED]"],
      },
      {
        name: "url-userinfo",
        input: "clone https://user:hunter2synthetic@git.example.com/repo.git done",
        absent: ["hunter2synthetic"],
        present: ["https://user:[REDACTED]@git.example.com/repo.git"],
      },
      {
        name: "url-benign",
        input: BENIGN_URL,
        absent: [],
        present: [BENIGN_URL],
      },
      {
        name: "url-token-userinfo-redacted",
        input: BENIGN_URL_USER_ONLY,
        absent: [BENIGN_URL_USER_ONLY],
        present: ["https://[REDACTED]@git.example.com/repo.git"],
      },
      {
        name: "url-port-benign",
        input: BENIGN_URL_PORT,
        absent: [],
        present: [BENIGN_URL_PORT],
      },
      {
        name: "akia-filed-string",
        input: `key ${AKIA_LEAK_FILED} end`,
        absent: [AKIA_LEAK_FILED],
        present: ["key [REDACTED] end"],
      },
      {
        name: "akia-canonical",
        input: AKIA_LEAK_CANONICAL,
        absent: [AKIA_LEAK_CANONICAL],
        present: ["[REDACTED]"],
      },
      {
        name: "akia-short-benign",
        input: BENIGN_AKIA_SHORT,
        absent: [],
        present: [BENIGN_AKIA_SHORT],
      },
      {
        name: "pem-private-key",
        input: `before\n${PEM_BLOCK_LINES.join("\n")}\nafter`,
        absent: [PEM_BODY, "BEGIN PRIVATE KEY", "END PRIVATE KEY"],
        present: ["before", "[REDACTED]", "after"],
      },
      {
        name: "pem-rsa-private-key",
        input: [
          "-----BEGIN RSA PRIVATE " + "KEY-----",
          "MIIBSYNTHETICKEYMATERIALrsa9876543210",
          "-----END RSA PRIVATE " + "KEY-----",
        ].join("\n"),
        absent: ["MIIBSYNTHETICKEYMATERIALrsa9876543210", "BEGIN RSA PRIVATE KEY"],
        present: ["[REDACTED]"],
      },
      {
        name: "max-tokens-benign",
        input: BENIGN_MAX_TOKENS,
        absent: [],
        present: [BENIGN_MAX_TOKENS],
      },
      {
        name: "password-policy-flag-benign",
        input: BENIGN_PASSWORD_POLICY_FLAG,
        absent: [],
        present: [BENIGN_PASSWORD_POLICY_FLAG],
      },
    ];

    const dir = mkdtempSync(join(tmpdir(), "p3-redact-extract-"));
    try {
      const corpusPath = join(dir, "corpus.json");
      writeFileSync(corpusPath, JSON.stringify(cases));
      const blockPaths: string[] = [];
      for (const [i, name] of ["patterns", "_argv_patterns", "_redact_patterns"].entries()) {
        const blockPath = join(dir, `block-${i}.txt`);
        writeFileSync(blockPath, `${name} = [${blocks.get(name) ?? ""}\n]`);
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
      const blockNames = ["patterns (redact)", "_argv_patterns (capture_proc_tree)", "_redact_patterns (command_json)"];
      for (const [i, blockName] of blockNames.entries()) {
        for (const shape of cases) {
          const output = results[String(i)]?.[shape.name] ?? "";
          for (const bad of shape.absent) {
            expect(output, `${blockName} / ${shape.name} must not contain ${bad}`).not.toContain(bad);
          }
          for (const good of shape.present) {
            expect(output, `${blockName} / ${shape.name} must contain ${good}`).toContain(good);
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
