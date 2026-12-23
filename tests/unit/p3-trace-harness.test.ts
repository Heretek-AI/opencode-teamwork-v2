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
const TEAM_ID = "p3-trace-harness";
const LOCKED_MODEL = "gemini-helium-medium";
const CONVERSATION_ID = "00000000-0000-4000-8000-000000000000";
const NDJSON_LINES = [
  `{"event":"init","conversation_id":"${CONVERSATION_ID}"}`,
  '{"event":"result","status":"SUCCESS","result":"fake-pong"}',
] as const;

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface FixtureOptions {
  workspaceGit?: boolean;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  auditedBundles: string[];
  workspaceBundles: string[];
}

function stubSource(bodyLines: readonly string[]): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p3\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    ...bodyLines,
    "exit 0",
    "",
  ].join("\n");
}

function gitInit(dir: string): void {
  const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  if (init.status !== 0) {
    throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
  }
}

function createFixture(bodyLines: readonly string[], options: FixtureOptions): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p3-trace-harness-"));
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
    gitInit(auditedRoot);
    if (options.workspaceGit === true) gitInit(workspace);
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(stubPath, stubSource(bodyLines));
    chmodSync(stubPath, 0o755);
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

function runHarness(fixture: Fixture, args: string[]): RunOutcome {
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
      ...args,
    ],
    {
      cwd: fixture.root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const auditedBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID);
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle: auditedBundles.at(-1) ?? "",
    auditedBundles,
    workspaceBundles: bundlesUnder(fixture.workspace, TEAM_ID),
  };
}

function withFixture(
  bodyLines: readonly string[],
  options: FixtureOptions,
  body: (fixture: Fixture) => void,
): void {
  const fixture = createFixture(bodyLines, options);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

describe("trace-agy P3 regressions (#631/#630/#612/#611)", () => {
  test("#631 snapshots state dirs created during the run and diffs their files", () => {
    const bodyLines = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/config"',
      'printf \'log line\\n\' > "$HOME/.gemini/antigravity-cli/log/cli-test.log"',
      `printf '{"step":1}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${CONVERSATION_ID}.jsonl"`,
      'printf \'config: yes\\n\' > "$HOME/.gemini/config/config.json"',
      `printf '${NDJSON_LINES[0]}\\n'`,
      `printf '${NDJSON_LINES[1]}\\n'`,
    ];
    withFixture(bodyLines, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=probe-h4",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.bundle).not.toBe("");
      const bundle = result.bundle;
      expectManifestStrict(bundle);

      const directories = readIfExists(
        join(bundle, "state-snapshot", "directories.txt"),
      )
        .split("\n")
        .filter((line) => line.length > 0);
      const expectedDirs = [
        {
          dir: join(fixture.home, ".gemini", "antigravity-cli"),
          afterNeedle: "./log/cli-test.log",
        },
        {
          dir: join(fixture.home, ".gemini", "antigravity-cli", "conversations"),
          afterNeedle: `./${CONVERSATION_ID}.jsonl`,
        },
        {
          dir: join(fixture.home, ".gemini", "config"),
          afterNeedle: "./config.json",
        },
      ];
      const fsDiff = readIfExists(join(bundle, "fs-diff.patch"));
      for (const { dir, afterNeedle } of expectedDirs) {
        const index = directories.indexOf(dir);
        expect(index).toBeGreaterThanOrEqual(0);
        const before = readIfExists(
          join(bundle, "state-snapshot", `before-${index}.txt`),
        );
        const after = readIfExists(
          join(bundle, "state-snapshot", `after-${index}.txt`),
        );
        expect(before).toContain(`# absent: ${dir}`);
        expect(after).toContain(afterNeedle);
        expect(fsDiff).toContain(`# state dir: ${dir}`);
      }
      expect(fsDiff).toMatch(/^\+\d+ \.\/log\/cli-test\.log$/m);
      expect(fsDiff).toMatch(/^\+\d+ \.\/config\.json$/m);

      const skippedLines = readIfExists(join(bundle, "skipped-files.log")).split(
        "\n",
      );
      expect(skippedLines).toContain("log/cli-test.log\tsnapshot-only");
      expect(skippedLines).toContain("config/config.json\tsnapshot-only");

      const conversationCopy = join(
        bundle,
        "agent-traces",
        "gemini-conversations",
        `${CONVERSATION_ID}.jsonl`,
      );
      expect(existsSync(conversationCopy)).toBe(true);
    });
  });

  test("#630 skipped-files.log has no stray bare 0 line with zero workspace skips", () => {
    withFixture(["printf 'fake-ok\\n'"], {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=probe-h3",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.bundle).not.toBe("");
      const bundle = result.bundle;
      expectManifestStrict(bundle);

      const skipped = readIfExists(join(bundle, "skipped-files.log"));
      expect(skipped).toContain("# workspace skipped count: 0\n");
      const lines = skipped.split("\n").filter((line) => line.length > 0);
      expect(lines.filter((line) => line === "0")).toEqual([]);
      expect(
        lines.filter((line) => line.startsWith("# workspace skipped count:")),
      ).toEqual(["# workspace skipped count: 0"]);
      const countIndex = lines.indexOf("# workspace skipped count: 0");
      expect(lines[countIndex + 1]).not.toBe("0");
      for (const line of lines.filter((entry) => !entry.startsWith("#"))) {
        expect(line).toMatch(
          /^[^\t]+\t(size|filter|binary|unattributed|snapshot-only|copy-missing)(?:\b|$)/,
        );
      }
    });
  });

  test("#612 bundle lands under the audited repo root, not a workspace git repo", () => {
    withFixture(["printf 'fake-ok\\n'"], { workspaceGit: true }, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=probe-repo-root",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.workspaceBundles).toEqual([]);
      expect(existsSync(join(fixture.workspace, ".audit-traces"))).toBe(false);
      expect(result.auditedBundles.length).toBe(1);
      const bundle = result.bundle;
      expect(bundle).not.toBe("");
      expect(bundle.startsWith(join(fixture.auditedRoot, ".audit-traces"))).toBe(
        true,
      );
      expect(existsSync(join(bundle, "command.json"))).toBe(true);
      expectManifestStrict(bundle);
    });
  });

  test("#611 redacts env-prefixed credentials from command, subprocess, and stdout logs", () => {
    const openaiCanary = "FAKE_ENV_CANARY_OPENAI_7890";
    const githubCanary = "FAKE_ENV_CANARY_GITHUB_7891";
    const awsCanary = "FAKE_ENV_CANARY_AWS_7892";
    const prompt =
      `OPENAI_API_KEY=${openaiCanary}` +
      ` GITHUB_TOKEN=${githubCanary}` +
      ` AWS_SECRET_ACCESS_KEY=${awsCanary}` +
      ` Reply with exactly: OPEN`;
    const bodyLines = [
      "sleep 1",
      "printf 'FAKEAGY_ARGV:'",
      'printf \' [%s]\' "$@"',
      "printf '\\n'",
      `printf '${NDJSON_LINES[0]}\\n'`,
      `printf '${NDJSON_LINES[1]}\\n'`,
    ];
    withFixture(bodyLines, {}, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        `--print=${prompt}`,
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.bundle).not.toBe("");
      const bundle = result.bundle;
      expectManifestStrict(bundle);

      const canaries = [openaiCanary, githubCanary, awsCanary];
      for (const file of ["command.json", "subprocesses.log", "stdout.log"]) {
        const content = readIfExists(join(bundle, file));
        expect(content.length).toBeGreaterThan(0);
        for (const canary of canaries) expect(content).not.toContain(canary);
        expect(content).toContain("[REDACTED]");
      }
    });
  });
});
