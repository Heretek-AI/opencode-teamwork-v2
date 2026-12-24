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
const TEAM_ID = "p1-trace-661";
const LOCKED_MODEL = "gemini-helium-medium";
const RESULT_LINE = '{"event":"result","status":"SUCCESS","result":"fake-pong"}';

// #661 P1: snapshot() must fail closed when its `find | sort` pipeline
// dies. The harness is driven with a fake agy (never a live one) and a
// PATH-shadowed `sort` that dies only on the snapshot invocation
// (`sort -k2`); every other sort call site passes through to the real
// sort so the rest of the bundle stays well-formed.

type SortMode = "real" | "fail" | "partial" | "findfail";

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
  workspace: string;
  before0: string;
  after0: string;
  fsDiff: string;
}

function stubSource(): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p1-661\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    `printf '${RESULT_LINE}\\n'`,
    "exit 0",
    "",
  ].join("\n");
}

function realSortPath(): string {
  const found = spawnSync("sh", ["-c", "command -v sort"], { encoding: "utf8" });
  const candidate = (found.stdout ?? "").trim().split("\n")[0] ?? "";
  return candidate.startsWith("/") ? candidate : "/usr/bin/sort";
}

function shadowSortSource(mode: Exclude<SortMode, "real">): string {
  const passthrough = `exec ${realSortPath()} "$@"`;
  const failBody =
    mode === "fail"
      ? "cat >/dev/null; exit 1"
      : "IFS= read -r _line || exit 1; printf '%s' \"$_line\"; exit 1";
  return [
    "#!/usr/bin/env bash",
    "for _a in \"$@\"; do",
    '  if [ "$_a" = "-k2" ]; then',
    `    ${failBody}`,
    "  fi",
    "done",
    passthrough,
    "",
  ].join("\n");
}

function realFindPath(): string {
  const found = spawnSync("sh", ["-c", "command -v find"], { encoding: "utf8" });
  const candidate = (found.stdout ?? "").trim().split("\n")[0] ?? "";
  return candidate.startsWith("/") ? candidate : "/usr/bin/find";
}

// Find-death shadow (sabotage pin): only the snapshot() invocation
// (distinctive -samefile prune args) dies mid-stream after one partial
// line; every other find call in the harness passes through. Unlike a
// sort death (last pipeline stage, rc propagates unaided), a find death
// is only visible via the subshell-scoped pipefail — removing that
// pipefail must turn the findfail test below red.
function shadowFindSource(): string {
  return [
    "#!/usr/bin/env bash",
    "for _a in \"$@\"; do",
    '  if [ "$_a" = "-samefile" ]; then',
    "    printf '4096 ./pre-existing.txt\\n'; exit 1",
    "  fi",
    "done",
    `exec ${realFindPath()} "$@"`,
    "",
  ].join("\n");
}

function createFixture(sortMode: SortMode): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p1-trace-661-"));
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
    writeFileSync(stubPath, stubSource());
    chmodSync(stubPath, 0o755);
    if (sortMode === "findfail") {
      const shadowPath = join(binDir, "find");
      writeFileSync(shadowPath, shadowFindSource());
      chmodSync(shadowPath, 0o755);
    } else if (sortMode !== "real") {
      const shadowPath = join(binDir, "sort");
      writeFileSync(shadowPath, shadowSortSource(sortMode));
      chmodSync(shadowPath, 0o755);
    }
    // One pre-existing workspace file: the workspace snapshot scope is
    // non-empty, so an empty before-0/after-0 can only mean truncation.
    writeFileSync(join(workspace, "pre-existing.txt"), "pre-existing\n");
    const markerPath = join(root, "agy-invoked.marker");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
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

function runHarness(fixture: Fixture): RunOutcome {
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
      "--model",
      LOCKED_MODEL,
      "--print=ping",
    ],
    {
      cwd: fixture.root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    },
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
    before0: readIfExists(join(snapshotDir, "before-0.txt")),
    after0: readIfExists(join(snapshotDir, "after-0.txt")),
    fsDiff: readIfExists(join(bundle, "fs-diff.patch")),
  };
}

function withRun(sortMode: SortMode, body: (result: RunOutcome) => void): void {
  const fixture = createFixture(sortMode);
  try {
    body(runHarness(fixture));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

const INCOMPLETE_MARKER = /^# INCOMPLETE: snapshot pipeline failed rc=\d+ scope=.+$/m;

function incompleteFsDiffLines(fsDiff: string): string[] {
  return fsDiff.split("\n").filter((line) => line.startsWith("# INCOMPLETE:"));
}

describe("trace-agy #661 P1 snapshot completeness signalling", () => {
  test("sort death leaving a 0-byte snapshot is marked in-bundle and fs-diff is flagged incomplete", () => {
    withRun("fail", (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      // The pipeline really died: no manifest entry survived. Without
      // the marker this 0-byte shape is indistinguishable from an
      // empty workspace (the #661 false-clean).
      expect(result.before0).not.toContain("./pre-existing.txt");
      expect(result.after0).not.toContain("./pre-existing.txt");
      expect(result.before0).toMatch(INCOMPLETE_MARKER);
      expect(result.after0).toMatch(INCOMPLETE_MARKER);
      const caveats = incompleteFsDiffLines(result.fsDiff);
      expect(caveats.length).toBeGreaterThan(0);
      expect(caveats.some((line) => line.includes(result.workspace))).toBe(true);
      // The marker lives inside the hashed snapshot file, so the
      // bundle MANIFEST still verifies end-to-end.
      const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
        cwd: result.bundle,
        encoding: "utf8",
      });
      expect(manifest.status).toBe(0);
    });
  });

  test("prefix-truncated snapshot (partial line, no trailing newline) still carries the marker on its own line", () => {
    withRun("partial", (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      // Partial output survived (mid-line truncation), yet the scope
      // is incomplete and must say so in-bundle.
      expect(result.before0).toContain("./pre-existing.txt");
      expect(result.after0).toContain("./pre-existing.txt");
      expect(result.before0).toMatch(INCOMPLETE_MARKER);
      expect(result.after0).toMatch(INCOMPLETE_MARKER);
      const caveats = incompleteFsDiffLines(result.fsDiff);
      expect(caveats.length).toBeGreaterThan(0);
      expect(caveats.some((line) => line.includes(result.workspace))).toBe(true);
    });
  });

  test("find death mid-stream is marked in-bundle (pipefail leg)", () => {
    withRun("findfail", (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.before0).toMatch(INCOMPLETE_MARKER);
      expect(result.after0).toMatch(INCOMPLETE_MARKER);
      const caveats = incompleteFsDiffLines(result.fsDiff);
      expect(caveats.length).toBeGreaterThan(0);
      expect(caveats.some((line) => line.includes(result.workspace))).toBe(true);
    });
  });

  test("control: healthy sort produces a normal snapshot with no incomplete marker anywhere", () => {
    withRun("real", (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.before0).toContain("./pre-existing.txt");
      expect(result.after0).toContain("./pre-existing.txt");
      expect(result.before0).not.toContain("# INCOMPLETE:");
      expect(result.after0).not.toContain("# INCOMPLETE:");
      expect(result.fsDiff).not.toContain("# INCOMPLETE:");
    });
  });
});
