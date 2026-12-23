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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p2-trace-661";
const LOCKED_MODEL = "gemini-helium-medium";
const RESULT_LINE = '{"event":"result","status":"SUCCESS","result":"fake-pong"}';
// #661 P2 (A): snapshot entry cap / find timeout are env-bounded so the
// farm test is deterministic at small scale (no real /proc explosion).
const FARM_CAP = "200";

// #661 P2 (A)/(B) + #665 (C): the harness is driven only with a fake agy
// and a temp HOME. Completeness is pinned by exact line-set equality
// against an independent `find`, the symlink farm must terminate
// promptly with an in-bundle INCOMPLETE marker at the entry cap, and a
// truncated MANIFEST generation must be detected in-bundle.

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
  configDir: string;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  elapsedMs: number;
}

interface RunOptions {
  extraEnv?: Record<string, string>;
  spawnTimeoutMs?: number;
}

function stubSource(): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p2-661\\n'",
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

function realToolPath(tool: string): string {
  const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  const candidate = (found.stdout ?? "").trim().split("\n")[0] ?? "";
  return candidate.startsWith("/") ? candidate : `/usr/bin/${tool}`;
}

function createFixture(options: { truncateManifest?: boolean }): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p2-trace-661-"));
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
    if (options.truncateManifest === true) {
      // Shadow xargs (finish_manifest's only xargs call site) so the
      // MANIFEST generation pipeline emits exactly one line while
      // exiting 0 — the silent-truncation shape from #661.
      const shadowPath = join(binDir, "xargs");
      writeFileSync(
        shadowPath,
        [
          "#!/usr/bin/env bash",
          `${realToolPath("xargs")} "$@" | head -n 1`,
          "",
        ].join("\n"),
      );
      chmodSync(shadowPath, 0o755);
    }
    const markerPath = join(root, "agy-invoked.marker");
    const configDir = join(home, ".gemini", "config");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath, configDir };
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

function runHarness(fixture: Fixture, options: RunOptions): RunOutcome {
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
  const started = Date.now();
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
      timeout: options.spawnTimeoutMs ?? 30_000,
    },
  );
  const elapsedMs = Date.now() - started;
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
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    elapsedMs,
  };
}

function withFixture(
  options: { truncateManifest?: boolean },
  body: (fixture: Fixture) => void,
): void {
  const fixture = createFixture(options);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function snapshotEntries(content: string): string[] {
  return content
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function independentFindLines(dir: string): string[] {
  const res = spawnSync(
    "find",
    [".", "-follow", "-type", "f", "-printf", "%s %p\n"],
    { cwd: dir, encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`independent find failed in ${dir}: ${res.stderr}`);
  }
  return (res.stdout ?? "").split("\n").filter((line) => line.length > 0);
}

function sorted(lines: readonly string[]): string[] {
  return [...lines].sort();
}

function scopeIndex(bundle: string, dir: string): number {
  const directories = readIfExists(join(bundle, "state-snapshot", "directories.txt"))
    .split("\n")
    .filter((line) => line.length > 0);
  const index = directories.indexOf(dir);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

function bundleFilesExcludingManifest(bundle: string): number {
  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name !== "MANIFEST.sha256") {
        count += 1;
      }
    }
  };
  walk(bundle);
  return count;
}

function manifestLineCount(bundle: string): number {
  return readIfExists(join(bundle, "MANIFEST.sha256"))
    .split("\n")
    .filter((line) => line.length > 0).length;
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

function writeManyFiles(dir: string, count: number, prefix: string): void {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i += 1) {
    writeFileSync(
      join(dir, `${prefix}-${String(i).padStart(2, "0")}.txt`),
      "x".repeat(i + 1) + "\n",
    );
  }
}

describe("trace-agy #661/#665 P2 snapshot + manifest completeness", () => {
  test("#665 completeness: snapshot entries equal independent find for many-file workspace and config scopes", () => {
    withFixture({}, (fixture) => {
      // Many files per scope, with tail names a `head -n 3` sabotage
      // would drop silently under the old presence-only assertion.
      writeManyFiles(join(fixture.workspace, "a"), 13, "ws-a");
      writeManyFiles(join(fixture.workspace, "b"), 12, "ws-b");
      writeFileSync(join(fixture.workspace, "zz-tail-a.txt"), "tail-a\n");
      writeFileSync(join(fixture.workspace, "zz-tail-b.txt"), "tail-b-long\n");
      writeManyFiles(fixture.configDir, 15, "cfg");
      const expectedWorkspace = independentFindLines(fixture.workspace);
      const expectedConfig = independentFindLines(fixture.configDir);
      expect(expectedWorkspace.length).toBe(27);
      expect(expectedConfig.length).toBe(15);

      const result = runHarness(fixture, {});
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const bundle = result.bundle;

      for (const [dir, expected, label] of [
        [fixture.workspace, expectedWorkspace, "workspace"],
        [fixture.configDir, expectedConfig, "config"],
      ] as const) {
        const index = scopeIndex(bundle, dir);
        const before = readIfExists(
          join(bundle, "state-snapshot", `before-${index}.txt`),
        );
        const after = readIfExists(
          join(bundle, "state-snapshot", `after-${index}.txt`),
        );
        expect(after, label).not.toContain("# INCOMPLETE:");
        expect(snapshotEntries(after).length, label).toBe(expected.length);
        expect(sorted(snapshotEntries(after)), label).toEqual(sorted(expected));
        expect(sorted(snapshotEntries(before)), label).toEqual(sorted(expected));
      }
      const workspaceAfter = readIfExists(
        join(
          bundle,
          "state-snapshot",
          `after-${scopeIndex(bundle, fixture.workspace)}.txt`,
        ),
      );
      expect(workspaceAfter).toContain("./zz-tail-a.txt");
      expect(workspaceAfter).toContain("./zz-tail-b.txt");

      // Healthy bundle: MANIFEST completeness cross-check holds and no
      // in-bundle manifest-incomplete marker is recorded.
      expectManifestStrict(bundle);
      expect(manifestLineCount(bundle)).toBe(bundleFilesExcludingManifest(bundle));
      expect(existsSync(join(bundle, "MANIFEST-INCOMPLETE.txt"))).toBe(false);
    });
  });

  test("#661 farm bounded: dense symlink DAG hits the entry cap promptly with INCOMPLETE, legit symlink-to-real-dir still captured", () => {
    withFixture({}, (fixture) => {
      // Fake proc-like farm: six levels, each holding 8 symlinks to the
      // next level (8^6 = 262144 leaf paths under -follow) rooted at a
      // temp dir — deterministic, no reliance on the real /proc.
      const farmRoot = join(fixture.root, "fakeproc");
      const leafDir = join(farmRoot, "l6");
      mkdirSync(leafDir, { recursive: true });
      writeFileSync(join(leafDir, "leaf.txt"), "leaf\n");
      for (let level = 5; level >= 0; level -= 1) {
        const dir = join(farmRoot, `l${level}`);
        mkdirSync(dir, { recursive: true });
        for (let i = 0; i < 8; i += 1) {
          symlinkSync(join(farmRoot, `l${level + 1}`), join(dir, `s${i}`));
        }
      }
      symlinkSync(join(farmRoot, "l0"), join(fixture.workspace, "farmlink"));
      writeFileSync(join(fixture.workspace, "ws-normal.txt"), "normal\n");

      // Legitimate control in a separate scope: a symlink to a real
      // dir outside the config dir must still be captured fully.
      const realDir = join(fixture.root, "realdir");
      mkdirSync(join(realDir, "sub"), { recursive: true });
      writeFileSync(join(realDir, "real-a.txt"), "a\n");
      writeFileSync(join(realDir, "real-b.txt"), "bb\n");
      writeFileSync(join(realDir, "sub", "real-c.txt"), "ccc\n");
      mkdirSync(fixture.configDir, { recursive: true });
      symlinkSync(realDir, join(fixture.configDir, "legitlink"));
      writeFileSync(join(fixture.configDir, "plain.txt"), "plain\n");
      const expectedConfig = independentFindLines(fixture.configDir);
      expect(expectedConfig.length).toBe(4);

      const result = runHarness(fixture, {
        extraEnv: {
          TRACE_SNAPSHOT_MAX_ENTRIES: FARM_CAP,
          TRACE_SNAPSHOT_TIMEOUT_SECS: "20",
        },
        spawnTimeoutMs: 60_000,
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.elapsedMs).toBeLessThan(20_000);
      const bundle = result.bundle;

      const workspaceIndex = scopeIndex(bundle, fixture.workspace);
      const workspaceAfter = readIfExists(
        join(bundle, "state-snapshot", `after-${workspaceIndex}.txt`),
      );
      const cap = Number(FARM_CAP);
      expect(snapshotEntries(workspaceAfter).length).toBeLessThanOrEqual(cap + 1);
      expect(workspaceAfter).toContain("# INCOMPLETE:");

      const configIndex = scopeIndex(bundle, fixture.configDir);
      const configAfter = readIfExists(
        join(bundle, "state-snapshot", `after-${configIndex}.txt`),
      );
      expect(configAfter).not.toContain("# INCOMPLETE:");
      expect(sorted(snapshotEntries(configAfter))).toEqual(sorted(expectedConfig));
      expect(configAfter).toContain("./legitlink/real-a.txt");
      expect(configAfter).toContain("./legitlink/sub/real-c.txt");

      // The INCOMPLETE cap marker lives inside the hashed snapshot, so
      // the bundle MANIFEST still verifies end-to-end and completely.
      expectManifestStrict(bundle);
      expect(manifestLineCount(bundle)).toBe(bundleFilesExcludingManifest(bundle));
    });
  }, 60_000);

  test("#661 manifest truncation: truncated MANIFEST generation is recorded in-bundle and finish fails non-zero", () => {
    withFixture({ truncateManifest: true }, (fixture) => {
      writeFileSync(join(fixture.workspace, "seed.txt"), "seed\n");
      const result = runHarness(fixture, {});
      expect(result.spawned).toBe(true);
      const bundle = result.bundle;
      expect(bundle).not.toBe("");
      // Silent truncation must not pass as a successful finish.
      expect(result.status).not.toBe(0);
      const marker = readIfExists(join(bundle, "MANIFEST-INCOMPLETE.txt"));
      expect(marker).toContain("# MANIFEST INCOMPLETE:");
      expect(marker).toMatch(/manifest_lines=\d+/);
      expect(marker).toMatch(/bundle_files=\d+/);
      // The truncation really happened: the manifest lists far fewer
      // files than the bundle holds, yet the marker (itself a bundle
      // file) makes the incompleteness self-evident in-bundle.
      expect(manifestLineCount(bundle)).toBeLessThan(
        bundleFilesExcludingManifest(bundle),
      );
    });
  });
});
