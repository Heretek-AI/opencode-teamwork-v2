import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  refreshMemberWorkspace,
  setGitPathForTest,
} from "../../src/core/index.ts";

// ---------------------------------------------------------------------------
// Wave P1 core-git finding (2026-12-27):
// #926: Repo-local git filter neutralization (#708) is bypassed when the
//       filter subsection name contains `=`. `git -c filter.a=b.clean=`
//       splits at the first `=`, setting `filter.a` to `b.clean=` and leaving
//       `filter.a=b.clean` / `filter.a=b.smudge` active during
//       `createRun`, `createMemberWorkspace`, and `refreshMemberWorkspace`.
// ---------------------------------------------------------------------------

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

const GIT_ID = ["-c", "user.email=t@example.com", "-c", "user.name=Tester"];

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p1-core-git-${label}-`));
  tempRoots.push(root);
  return root;
}

function findRealGit(): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir.startsWith("/")) continue;
    const candidate = join(dir, "git");
    try {
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  throw new Error("no real git found on PATH");
}

function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

function git(cwd: string, args: readonly string[]): string {
  const result = rawGit(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${result.stderr}`,
    );
  }
  return result.stdout;
}

function initRepo(project: string): void {
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
}

interface FilterRepoFixture {
  root: string;
  xdg: string;
  project: string;
  cleanMarker: string;
  smudgeMarker: string;
}

function makeEqFilterRepo(label: string): FilterRepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  const cleanMarker = join(root, "clean-marker");
  const smudgeMarker = join(root, "smudge-marker");
  initRepo(project);
  const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  const cleanScript = `echo clean-ran >> ${shellQuote(cleanMarker)}; cat`;
  const smudgeScript = `echo smudge-ran >> ${shellQuote(smudgeMarker)}; cat`;
  git(project, [
    "config",
    "filter.a=b.clean",
    `sh -c ${shellQuote(cleanScript)}`,
  ]);
  git(project, [
    "config",
    "filter.a=b.smudge",
    `sh -c ${shellQuote(smudgeScript)}`,
  ]);
  git(project, ["config", "filter.a=b.required", "true"]);
  writeFileSync(join(project, ".gitattributes"), "*.txt filter=a=b\n");
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", ".gitattributes", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  // Fixture sanity: both filter legs must really have fired before we clear markers.
  if (!existsSync(cleanMarker)) throw new Error("fixture: filter.a=b.clean marker was not created");
  rmSync(join(project, "seed.txt"));
  git(project, ["checkout", "--", "seed.txt"]);
  if (!existsSync(smudgeMarker)) throw new Error("fixture: filter.a=b.smudge marker was not created");
  rmSync(cleanMarker, { force: true });
  rmSync(smudgeMarker, { force: true });
  // Dirty tracked file with filter=a=b so status/snapshot/seed would invoke clean/smudge.
  writeFileSync(join(project, "seed.txt"), "dirty\n");
  return { root, xdg, project, cleanMarker, smudgeMarker };
}

describe("#926 git filter neutralization when filter subsection name contains '='", () => {
  test(
    "share createMemberWorkspace and refreshMemberWorkspace do not execute filter.a=b.clean/smudge",
    { timeout: 30_000 },
    () => {
      const { xdg, project, cleanMarker, smudgeMarker } = makeEqFilterRepo("eq-share");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "eq-filter-share", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(ws.path).toBeString();
      if (ws.path === undefined) throw new Error("share workspace path missing");
      expect(readFileSync(join(ws.path, "seed.txt"), "utf8")).toBe("dirty\n");
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);

      // Modify tracked file inside the member workspace and refresh.
      writeFileSync(join(ws.path, "seed.txt"), "member-edit\n");
      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);
    },
  );

  test(
    "pre-2.31 Git fails closed when filter overrides need GIT_CONFIG_COUNT pairs",
    () => {
      const root = makeRoot("old-git");
      const project = join(root, "proj");
      const xdg = join(root, "xdg");
      const bin = join(root, "bin");
      mkdirSync(project, { recursive: true });
      mkdirSync(bin, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "seed.txt"), "seed\n");
      git(project, ["add", "seed.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "seed"]);
      git(project, ["config", "filter.a=b.clean", "cat"]);
      git(project, ["config", "filter.a=b.smudge", "cat"]);
      const realGit = findRealGit();
      const fakeGit = join(bin, "git");
      writeFileSync(
        fakeGit,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          "  printf 'git version 2.30.2\\n'",
          "  exit 0",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
      );
      chmodSync(fakeGit, 0o755);
      setGitPathForTest(fakeGit);
      try {
        expect(() =>
          createRun(project, { goal: "old-git-filter", xdgDataHome: xdg }),
        ).toThrow("git spawn failed (ENOTSUP)");
      } finally {
        setGitPathForTest(realGit);
      }
    },
    { timeout: 30_000 },
  );

  test(
    "branch createMemberWorkspace and refreshMemberWorkspace do not execute filter.a=b.clean/smudge",
    { timeout: 30_000 },
    () => {
      const { xdg, project, cleanMarker, smudgeMarker } = makeEqFilterRepo("eq-branch");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "eq-filter-branch", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
      expect(ws.path).toBeString();
      if (ws.path === undefined) throw new Error("branch workspace path missing");
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);

      writeFileSync(join(ws.path, "seed.txt"), "member-edit\n");
      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);
    },
  );
});
