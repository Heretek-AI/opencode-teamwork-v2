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
const TEAM_ID = "p2-trace-harness-1227";
const LOCKED_MODEL = "gemini-helium-medium";
const OTHER_MODEL = "gemini-helium-low";
const BRAIN_UUID = "11111111-2222-4333-8444-555555555555";
const RESULT_LINE = '{"event":"result","result":{"status":"SUCCESS","response":"fake"}}';
const RESULT_STUB = `printf '%s\\n' '${RESULT_LINE}'`;
const FIXTURE_TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  output_format_requested: string | null;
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
  stdoutLog: string;
  stderrLog: string;
  streamLog: string;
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

function withFixture(stubBody: string, body: (fixture: Fixture) => void): void {
  const root = mkdtempSync(join(FIXTURE_TMP_ROOT, "p2-trace-harness-1227-"));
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
    body({ root, auditedRoot, workspace, home, binDir, harness, markerPath });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function runHarness(fixture: Fixture, agyArgs: string[]): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
    AUDITED_ROOT: fixture.auditedRoot,
    TRACE_TEAM_ID: TEAM_ID,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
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
    spawned: existsSync(fixture.markerPath),
    bundle,
    command: JSON.parse(commandRaw) as CommandJson,
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    stderrLog: readIfExists(join(bundle, "stderr.log")),
    streamLog: readIfExists(join(bundle, "stream.jsonl")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
  };
}

function expectManifestStrict(bundle: string): void {
  const res = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(res.status, res.stderr).toBe(0);
}

// #1056: hidden root flags documented in GROUND_TRUTH §2 take separated
// values; when the scanner omitted them, the value token was mistaken for a
// positional argument and later duplicate --model / --output-format flags
// were never inspected (residual bypass of #735).
describe("trace-agy 2026-12-27 R2 P2 (1056) hidden root value flags", () => {
  const hiddenValueFlags: Array<{ flag: string; value: string }> = [
    { flag: "--app_data_dir", value: "/tmp/opencode/appdata" },
    { flag: "--gemini_dir", value: "/tmp/opencode/gemini-dir" },
    { flag: "--release_base_url", value: "https://releases.example.invalid/base" },
    { flag: "--csrf_token", value: "csrf-token-opaque-value" },
    { flag: "--host_bridge_url", value: "http://127.0.0.1:47654" },
    { flag: "--remote-control-name", value: "audit-remote-control" },
  ];
  const hiddenBoolFlags = [
    "--disable-memory",
    "--bg-updater",
    "--use_local_chrome",
    "--read_host_bridge_token_from_stdin",
    "--use_host_auth",
    "--enable_product_api",
  ];

  test("hidden value flags before duplicate --model reject fail-closed before spawn", () => {
    for (const { flag, value } of hiddenValueFlags) {
      withFixture(RESULT_STUB, (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          value,
          "--model",
          OTHER_MODEL,
          "--output-format",
          "stream-json",
          "--print=ping",
        ]);
        expect(result.status, flag).toBe(2);
        expect(result.spawned, flag).toBe(false);
        expect(result.command.exit_code, flag).toBe(2);
        expect(result.command.model_lock.decision, flag).toBe("reject");
        expect(result.command.model_lock.reason, flag).toContain("duplicate --model");
        expect(result.stderr, flag).toContain("TRACE-AGY REJECTED (model lock):");
        expectManifestStrict(result.bundle);
      });
    }
  }, 30_000);

  test("hidden value flags before --output-format stream-json are detected by the stream detector", () => {
    for (const { flag, value } of hiddenValueFlags) {
      withFixture(RESULT_STUB, (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          value,
          "--output-format",
          "stream-json",
          "--print=ping",
        ]);
        expect(result.status, flag).toBe(0);
        expect(result.spawned, flag).toBe(true);
        expect(result.command.model_lock.decision, flag).toBe("accept");
        expect(result.command.model_lock.locked_model, flag).toBe(LOCKED_MODEL);
        expect(result.command.output_format_requested, flag).toBe("stream-json");
        expect(result.streamLog, flag).toContain(RESULT_LINE);
        expect(result.streamLog, flag).not.toContain("stream-json not requested");
        expectManifestStrict(result.bundle);
      });
    }
  }, 30_000);

  test("hidden bool flags do not hide a trailing duplicate --model or --output-format", () => {
    for (const flag of hiddenBoolFlags) {
      withFixture(RESULT_STUB, (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ]);
        expect(result.status, flag).toBe(2);
        expect(result.spawned, flag).toBe(false);
        expect(result.command.model_lock.decision, flag).toBe("reject");
        expect(result.command.model_lock.reason, flag).toContain("duplicate --model");
      });
      withFixture(RESULT_STUB, (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          flag,
          "--output-format",
          "stream-json",
          "--print=ping",
        ]);
        expect(result.status, flag).toBe(0);
        expect(result.spawned, flag).toBe(true);
        expect(result.command.model_lock.decision, flag).toBe("accept");
        expect(result.command.output_format_requested, flag).toBe("stream-json");
        expect(result.streamLog, flag).toContain(RESULT_LINE);
        expectManifestStrict(result.bundle);
      });
    }
  }, 60_000);
});

// #1028: workspace capture used agent-traces/<rel> directly, so a workspace
// path under gemini-brain/ (etc.) collided with attributed gemini evidence
// and one silently overwrote the other while every completeness log stayed
// clean. Colliding workspace paths now route through agent-traces/workspace/.
describe("trace-agy 2026-12-27 R2 P2 (1028) workspace capture collision", () => {
  test("workspace gemini-brain path does not overwrite attributed brain evidence", () => {
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}" "$PWD/gemini-brain/${BRAIN_UUID}"`,
      `printf 'brain-content\\n' > "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}/note.txt"`,
      `printf 'workspace-original-content\\n' > "$PWD/gemini-brain/${BRAIN_UUID}/note.txt"`,
      `printf '{"conversation_id":"${BRAIN_UUID}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(
        readIfExists(join(fixture.workspace, "gemini-brain", BRAIN_UUID, "note.txt")).trim(),
      ).toBe("workspace-original-content");
      expect(
        readIfExists(
          join(result.bundle, "agent-traces", "gemini-brain", BRAIN_UUID, "note.txt"),
        ).trim(),
      ).toBe("brain-content");
      expect(
        readIfExists(
          join(
            result.bundle,
            "agent-traces",
            "workspace",
            "gemini-brain",
            BRAIN_UUID,
            "note.txt",
          ),
        ).trim(),
      ).toBe("workspace-original-content");
      expect(result.skippedLog).toContain("# skipped count: 0");
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expect(result.skippedLog).toContain("# workspace skipped count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("workspace paths across all gemini-* namespaces stay separate from gemini evidence", () => {
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}" "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/implicit" "$HOME/.gemini/antigravity-cli/annotations"`,
      `printf 'brain-gemini\\n' > "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}/trace.md"`,
      `printf '{"conversation_id":"${BRAIN_UUID}"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${BRAIN_UUID}.jsonl"`,
      "printf 'root-gemini\\n' > \"$HOME/.gemini/antigravity-cli/root-store.pbtxt\"",
      "printf 'implicit-gemini\\n' > \"$HOME/.gemini/antigravity-cli/implicit/ctx.pbtxt\"",
      "printf 'annotations-gemini\\n' > \"$HOME/.gemini/antigravity-cli/annotations/ann.pbtxt\"",
      `mkdir -p "$PWD/gemini-brain/${BRAIN_UUID}" "$PWD/gemini-conversations" "$PWD/gemini-root" "$PWD/gemini-implicit" "$PWD/gemini-annotations"`,
      `printf 'brain-workspace\\n' > "$PWD/gemini-brain/${BRAIN_UUID}/trace.md"`,
      `printf 'conversations-workspace\\n' > "$PWD/gemini-conversations/${BRAIN_UUID}.jsonl"`,
      "printf 'root-workspace\\n' > \"$PWD/gemini-root/root-store.pbtxt\"",
      "printf 'implicit-workspace\\n' > \"$PWD/gemini-implicit/ctx.pbtxt\"",
      "printf 'annotations-workspace\\n' > \"$PWD/gemini-annotations/ann.pbtxt\"",
      `printf '{"conversation_id":"${BRAIN_UUID}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const traces = join(result.bundle, "agent-traces");
      const expectations: Array<{ gemini: string; geminiContent: string; workspace: string; workspaceContent: string }> = [
        {
          gemini: join(traces, "gemini-brain", BRAIN_UUID, "trace.md"),
          geminiContent: "brain-gemini",
          workspace: join(traces, "workspace", "gemini-brain", BRAIN_UUID, "trace.md"),
          workspaceContent: "brain-workspace",
        },
        {
          gemini: join(traces, "gemini-conversations", `${BRAIN_UUID}.jsonl`),
          geminiContent: BRAIN_UUID,
          workspace: join(traces, "workspace", "gemini-conversations", `${BRAIN_UUID}.jsonl`),
          workspaceContent: "conversations-workspace",
        },
        {
          gemini: join(traces, "gemini-root", "root-store.pbtxt"),
          geminiContent: "root-gemini",
          workspace: join(traces, "workspace", "gemini-root", "root-store.pbtxt"),
          workspaceContent: "root-workspace",
        },
        {
          gemini: join(traces, "gemini-implicit", "ctx.pbtxt"),
          geminiContent: "implicit-gemini",
          workspace: join(traces, "workspace", "gemini-implicit", "ctx.pbtxt"),
          workspaceContent: "implicit-workspace",
        },
        {
          gemini: join(traces, "gemini-annotations", "ann.pbtxt"),
          geminiContent: "annotations-gemini",
          workspace: join(traces, "workspace", "gemini-annotations", "ann.pbtxt"),
          workspaceContent: "annotations-workspace",
        },
      ];
      for (const item of expectations) {
        expect(readIfExists(item.gemini), item.gemini).toContain(item.geminiContent);
        expect(readIfExists(item.workspace), item.workspace).toContain(item.workspaceContent);
      }
      expect(result.skippedLog).toContain("# skipped count: 0");
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expect(result.skippedLog).toContain("# workspace skipped count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("workspace paths under the escape namespace do not collide with routed workspace paths", () => {
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}"`,
      `printf 'brain-evidence\\n' > "$HOME/.gemini/antigravity-cli/brain/${BRAIN_UUID}/note.txt"`,
      `mkdir -p "$PWD/gemini-brain/${BRAIN_UUID}" "$PWD/workspace/gemini-brain/${BRAIN_UUID}"`,
      `printf 'ws-colliding\\n' > "$PWD/gemini-brain/${BRAIN_UUID}/note.txt"`,
      `printf 'ws-literal-workspace-dir\\n' > "$PWD/workspace/gemini-brain/${BRAIN_UUID}/note.txt"`,
      `printf '{"conversation_id":"${BRAIN_UUID}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const traces = join(result.bundle, "agent-traces");
      expect(readIfExists(join(traces, "gemini-brain", BRAIN_UUID, "note.txt")).trim()).toBe(
        "brain-evidence",
      );
      expect(
        readIfExists(join(traces, "workspace", "gemini-brain", BRAIN_UUID, "note.txt")).trim(),
      ).toBe("ws-colliding");
      expect(
        readIfExists(
          join(traces, "workspace", "workspace", "gemini-brain", BRAIN_UUID, "note.txt"),
        ).trim(),
      ).toBe("ws-literal-workspace-dir");
      expect(result.skippedLog).toContain("# skipped count: 0");
      expect(result.skippedLog).toContain("# workspace skipped count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("copy-missing completeness pass checks the routed colliding workspace destination", () => {
    const stubBody = [
      'mkdir -p "$PWD/gemini-brain"',
      "printf 'workspace-obstructed\\n' > \"$PWD/gemini-brain/missing.txt\"",
      'B=$(find "$AUDITED_ROOT/.audit-traces/$TRACE_TEAM_ID" -mindepth 1 -maxdepth 1 -type d | head -1)',
      'mkdir -p "$B/agent-traces/workspace/gemini-brain/missing.txt"',
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.skippedLog).toContain("workspace/gemini-brain/missing.txt\tcopy-missing");
      expect(result.skippedLog).toContain("# final copy-missing count: 1");
      const workspaceLines = result.skippedLog
        .split("\n")
        .filter((line) => line.startsWith("workspace/"));
      const countMatch = result.skippedLog.match(/^# workspace skipped count: (\d+)$/m);
      expect(countMatch).not.toBeNull();
      expect(Number(countMatch?.[1] ?? "-1")).toBe(workspaceLines.length);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});
