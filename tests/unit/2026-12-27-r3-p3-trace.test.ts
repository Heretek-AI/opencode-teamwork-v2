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
const TEAM_ID = "r3-p3-trace";
const LOCKED_MODEL = "gemini-helium-medium";

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  workspace: string;
  output_format_requested: string | null;
  attributed_conversation_ids?: string[];
  note: string;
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
    "  printf 'invoked\\n' > \"$STUB_INVOKED_MARKER\"",
    "fi",
    body,
    "exit 0",
    "",
  ].join("\n");
}

function createFixture(
  stubBody: string,
  options: { workspaceIsAuditedRoot?: boolean } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "tw-r3-p3-trace-"));
  const auditedRoot = join(root, "audited");
  const workspace = options.workspaceIsAuditedRoot === true ? auditedRoot : join(root, "workspace");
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
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function withFixture(
  stubBody: string,
  options: { workspaceIsAuditedRoot?: boolean },
  body: (fixture: Fixture) => void,
): void {
  const fixture = createFixture(stubBody, options);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function realToolPath(tool: string): string {
  const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  const candidate = (found.stdout ?? "").trim().split("\n")[0] ?? "";
  return candidate.startsWith("/") ? candidate : `/usr/bin/${tool}`;
}

function runHarness(fixture: Fixture, agyArgs: string[]): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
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

// #1159: standalone JSON-line model output in explicit text mode is prose,
// not a structured trace record, and must not attribute a foreign conversation.
describe("trace-agy 2026-12-27 R3 P3 trace (#1159 text-mode attribution)", () => {
  test("standalone conversation_id JSON line in --output-format text stdout/stderr does not attribute", () => {
    const uuid = "22222222-3333-4444-8555-666666666666";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/' + uuid + '"',
      `printf '{"foreign":"do-not-bundle-text"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      `printf 'foreign brain transcript do-not-bundle-text\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/transcript.md"`,
      `printf '{"conversation_id":"${uuid}"}\\n'`,
      `printf '{"conversation_id":"${uuid}"}\\n' >&2`,
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "text",
        "--print=reply",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).toBe("text");
      expect(result.command.attributed_conversation_ids).toEqual([]);
      const traces = join(result.bundle, "agent-traces");
      expect(
        existsSync(join(traces, "gemini-conversations", `${uuid}.jsonl`)),
      ).toBe(false);
      expect(existsSync(join(traces, "gemini-brain", uuid, "transcript.md"))).toBe(false);
      expect(result.skippedLog).toContain(`conversations/${uuid}.jsonl\tunattributed`);
      expect(result.skippedLog).toContain(`brain/${uuid}/transcript.md\tunattributed`);
      expect(result.skippedLog).toContain("# skipped count: 2");
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("control: structured stream-json conversation_id still attributes and copies", () => {
    const uuid = "33333333-4444-4555-8666-777777777777";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations"',
      `printf '{"real":"attributed-stream-ok"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      `printf '{"conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--print=structured",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).toBe("stream-json");
      expect(result.command.attributed_conversation_ids).toEqual([uuid]);
      expect(
        existsSync(
          join(result.bundle, "agent-traces", "gemini-conversations", `${uuid}.jsonl`),
        ),
      ).toBe(true);
      expect(result.skippedLog).not.toContain(`conversations/${uuid}.jsonl\tunattributed`);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1179: every newer uncopied file in snapshot-only antigravity-cli subdirs
// must be listed in skipped-files.log reason=snapshot-only.
describe("trace-agy 2026-12-27 R3 P3 trace (#1179 snapshot-only skipped log)", () => {
  test("newer files in non-copy antigravity-cli subdirectories are logged snapshot-only", () => {
    const antigravityFixtures = [
      "mcp/newserver/cache.json",
      "presence/new.lock",
      "updater/update_status.json",
      "plugin_data/newplug/data.json",
      "plugin_cli_shims/shim",
      "knowledge/knowledge.lock",
      "media_cas/cas/obj",
      "cache/entry.json",
      "builtin/new.txt",
      "daemon/new.json",
      "log/new.log",
    ];
    const lines: string[] = [];
    for (const rel of antigravityFixtures) {
      const dir = rel.includes("/") ? `$HOME/.gemini/antigravity-cli/${rel.slice(0, rel.lastIndexOf("/"))}` : "$HOME/.gemini/antigravity-cli";
      lines.push(`mkdir -p "${dir}"`);
      lines.push(`printf 'fixture-${rel}\\n' > "$HOME/.gemini/antigravity-cli/${rel}"`);
    }
    lines.push('mkdir -p "$HOME/.gemini/config"');
    lines.push('printf \'fixture-config\\n\' > "$HOME/.gemini/config/new.json"');
    withFixture(lines.join("\n"), {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=ping",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const entries = result.skippedLog
        .split("\n")
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      for (const rel of antigravityFixtures) {
        expect(result.skippedLog, rel).toContain(`${rel}\tsnapshot-only`);
        expect(entries, rel).toContain(`${rel}\tsnapshot-only`);
      }
      expect(result.skippedLog).toContain("config/new.json\tsnapshot-only");
      expect(result.skippedLog).toContain("# skipped count: 12");
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expect(result.skippedLog).not.toContain("# INCOMPLETE:");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1242: pruned workspace trees are logged with an explicit skipped reason
// instead of silently disappearing from agent-traces with zero skip entries.
describe("trace-agy 2026-12-27 R3 P3 trace (#1242 workspace prune logging)", () => {
  test("newer files under .git/, node_modules/ and .audit-traces/ are logged pruned", () => {
    const stubBody = [
      "mkdir -p .git node_modules/pkg .audit-traces",
      "printf 'gitcfg\\n' > .git/config",
      "printf 'module.exports=1\\n' > node_modules/pkg/index.js",
      "printf 'own\\n' > .audit-traces/own.txt",
      "printf 'normal\\n' > normal.txt",
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=ping",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const traces = join(result.bundle, "agent-traces");
      expect(readIfExists(join(traces, "normal.txt")).trim()).toBe("normal");
      expect(existsSync(join(traces, ".git", "config"))).toBe(false);
      expect(existsSync(join(traces, "node_modules", "pkg", "index.js"))).toBe(false);
      expect(existsSync(join(traces, ".audit-traces", "own.txt"))).toBe(false);
      for (const rel of [".git/config", "node_modules/pkg/index.js", ".audit-traces/own.txt"]) {
        expect(result.skippedLog, rel).toMatch(
          new RegExp(`^workspace/${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\tpruned(?:\\s|$)`, "m"),
        );
      }
      expect(result.skippedLog).toContain("# workspace skipped count: 3");
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expect(result.fsDiff).toMatch(/^\+\d+ \.\/\.git\/config$/m);
      expect(result.fsDiff).toMatch(/^\+\d+ \.\/node_modules\/pkg\/index\.js$/m);
      expect(result.fsDiff).toMatch(/^\+\d+ \.\/\.audit-traces\/own\.txt$/m);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1243: duplicate --output-format resolves last-wins, matching agy's actual
// behavior, and stream.jsonl/output_format_requested follow the effective value.
describe("trace-agy 2026-12-27 R3 P3 trace (#1243 duplicate output-format)", () => {
  test("stream-json then text keeps text, writes placeholder and does not copy plain stdout to stream.jsonl", () => {
    const plain = "PLAIN_DUP_OUTPUT_LINE";
    withFixture(`printf '${plain}\\n'`, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--output-format",
        "text",
        "--print=Reply OK",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).toBe("text");
      expect(result.stdoutLog).toContain(plain);
      expect(result.streamLog).toContain(
        "# stream-json not requested (actual --output-format: text)",
      );
      expect(result.streamLog).not.toContain(plain);
      expect(result.command.note).toContain("output_format_requested=text");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("text then stream-json keeps stream-json and records the stream", () => {
    const resultLine = '{"event":"result","result":"dup-order-ok"}';
    withFixture(`printf '%s\\n' '${resultLine}'`, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "text",
        "--output-format",
        "stream-json",
        "--print=Reply OK",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).toBe("stream-json");
      expect(result.streamLog).toContain(resultLine);
      expect(result.streamLog).not.toContain("stream-json not requested");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1244: per-file sha256sum/stat failures in the hashed swarm snapshot must
// leave an # INCOMPLETE marker instead of a blank digest that diffs clean.
describe("trace-agy 2026-12-27 R3 P3 trace (#1244 hashed snapshot failure)", () => {
  test("failing sha256sum on swarm.json marks the swarm hash snapshot incomplete", () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${uuid}/.system_generated/swarm"`,
      `printf '{"members":[]}\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/.system_generated/swarm/swarm.json"`,
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const shimPath = join(fixture.binDir, "sha256sum");
      writeFileSync(
        shimPath,
        [
          "#!/usr/bin/env bash",
          'for a in "$@"; do',
          '  case "$a" in *swarm.json*) echo "sha256sum: $a: Permission denied" >&2; exit 1 ;; esac',
          "done",
          `exec ${realToolPath("sha256sum")} "$@"`,
          "",
        ].join("\n"),
      );
      chmodSync(shimPath, 0o755);
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=ping",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const afterSwarm = readIfExists(
        join(result.bundle, "state-snapshot", "after-brain-swarm-sha256.txt"),
      );
      expect(afterSwarm).toMatch(/^# INCOMPLETE: swarm hash/m);
      expect(afterSwarm).not.toMatch(/^ \d+ /m);
      expect(result.fsDiff).toContain("# INCOMPLETE: swarm hash pipeline failed for brain scope");
      expect(result.fsDiff).toContain("# INCOMPLETE:");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #1245: when the workspace is the audited repo root, the harness's own
// .audit-traces/<team>/<run> bundle is excluded from workspace snapshots/fs-diff.
describe("trace-agy 2026-12-27 R3 P3 trace (#1245 self-bundle exclusion)", () => {
  test("workspace snapshot and fs-diff exclude the harness's own bundle", () => {
    withFixture(
      "printf 'C10_FAKE_AGY_OK\\n'",
      { workspaceIsAuditedRoot: true },
      (fixture) => {
        writeFileSync(join(fixture.workspace, "base.txt"), "base\n");
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          "--print=ping",
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        const before = readIfExists(
          join(result.bundle, "state-snapshot", "before-0.txt"),
        );
        const after = readIfExists(
          join(result.bundle, "state-snapshot", "after-0.txt"),
        );
        expect(after).toContain("./base.txt");
        expect(after).toContain("./.audit-traces/bin/trace-agy.sh");
        expect(after).not.toContain(`./.audit-traces/${TEAM_ID}/`);
        expect(before).not.toContain(`./.audit-traces/${TEAM_ID}/`);
        expect(result.fsDiff).not.toMatch(
          new RegExp(`^\\+.*\\.audit-traces/${TEAM_ID}/`, "m"),
        );
        expect(result.fsDiff).not.toContain("fs-diff.patch");
        expect(result.skippedLog).toContain("# workspace skipped count: 0");
        expectManifestStrict(result.bundle);
      },
    );
  }, 30_000);
});

// CodeRabbit #1283 review fixes: quoted bearer credential values must be
// fully redacted (including `Bearer ...` values), checksum parsing must
// handle GNU sha256sum escaped filenames, and redacted workspace paths must
// remain collision-safe.
describe("trace-agy PR #1283 review fixes", () => {
  test("quoted credential value starting with Bearer is fully redacted", () => {
    const stubBody = `printf '{"password":"Bearer SUPERSECRET123"}\\n' > leak.txt`;
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, ["--model", LOCKED_MODEL, "--print=ping"]);
      expect(result.status).toBe(0);
      const content = readIfExists(join(result.bundle, "agent-traces", "leak.txt"));
      expect(content).not.toContain("SUPERSECRET123");
      expect(content).toContain('"password":"[REDACTED]"');
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("escaped checksum filename still hashes without INCOMPLETE", () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${uuid}/.system_generated/swarm"`,
      `printf '{"members":[]}\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/.system_generated/swarm/back\\\\slash.json"`,
      "true",
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, ["--model", LOCKED_MODEL, "--print=ping"]);
      expect(result.status).toBe(0);
      const after = readIfExists(
        join(result.bundle, "state-snapshot", "after-brain-swarm-sha256.txt"),
      );
      expect(after).toMatch(/^[0-9a-f]{64} \d+ \./m);
      expect(after).not.toContain("# INCOMPLETE:");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("distinct credential-shaped workspace filenames keep distinct bundle destinations", () => {
    const stubBody = [
      "printf 'first-payload\\n' > sk-AAAAAAAAAA.txt",
      "printf 'second-payload\\n' > sk-BBBBBBBBBB.txt",
    ].join("\n");
    withFixture(stubBody, {}, (fixture) => {
      const result = runHarness(fixture, ["--model", LOCKED_MODEL, "--print=ping"]);
      expect(result.status).toBe(0);
      const traces = join(result.bundle, "agent-traces");
      const files = readdirSync(traces).filter((name) => name.includes("REDACTED"));
      expect(files.length).toBeGreaterThanOrEqual(2);
      const payloads = files.map((name) => readIfExists(join(traces, name)));
      expect(payloads.some((content) => content.includes("first-payload"))).toBe(true);
      expect(payloads.some((content) => content.includes("second-payload"))).toBe(true);
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});
