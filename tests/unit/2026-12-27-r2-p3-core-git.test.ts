import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  getMember,
  landMemberWorkspace,
  listRuns,
  refreshMemberWorkspace,
  removeMemberWorkspace,
  resolveRunDir,
  RunError,
  type RunErrorCode,
} from "../../src/core/index.ts";

// ---------------------------------------------------------------------------
// Remediation cycle 2026-12-27-r2, cluster P3 core-git:
// #1078 share refresh/land probes the member branch in the workspace dir
//       instead of the canonical project, so a replaced workspace clone
//       hides the unmerged project branch tip.
// #1079 surveyRunHeadInner dirty survey honors repo-local core.fileMode=false.
// #1080 share seed snapshot fails on an untracked nested git repo with no
//       commit instead of skipping nested repos / non-regular entries.
// #1081 repositoryLegacyV1Keys trusts forged .git/worktrees entries without
//       same-repo re-verification.
// #1082 pathless removeMemberWorkspace recursively deletes an unverified
//       directory at the expected workspace path.
// #1083 sparsePatternExcludes trims leading whitespace, laundering a tracked
//       file deletion git actually includes.
// #1084 globPathMatches exponential ** backtracking freezes refresh/land/kill.
// #1085 share removal deletes workspace contents before confirming git removal
//       (corrupt/moved .git) and leaves a stale record.
// #1086 locked share worktree removal reports success, clears the record and
//       leaves a stale locked admin entry that wedges recreation.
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
  const root = mkdtempSync(join(tmpdir(), `tw-r2-p3-core-git-${label}-`));
  tempRoots.push(root);
  return root;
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

interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
}

function makeGitRepo(
  label: string,
  files: Record<string, string> = { "seed.txt": "seed\n" },
): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  const names = Object.keys(files);
  for (const name of names) {
    writeFileSync(join(project, name), files[name] as string);
  }
  git(project, ["add", ...names]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  return { root, xdg, project };
}

function captureError(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectRunErrorCode(error: unknown, code: RunErrorCode): void {
  expect(error).toBeInstanceOf(RunError);
  if (error instanceof RunError) expect(error.code).toBe(code);
}

// ---------------------------------------------------------------------------
// #1078
// ---------------------------------------------------------------------------

describe("#1078 share refresh/land probes the member branch in the canonical project", () => {
  test("foreign clone replacing the share workspace dir cannot hide unmerged branch commits", { timeout: 30_000 }, () => {
    const { root, xdg, project } = makeGitRepo("1078");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "foreign-share", ...opts });
    addMember(rec.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    if (ws.path === undefined || ws.branch === undefined) throw new Error("share workspace missing path/branch");
    writeFileSync(join(ws.path, "w.txt"), "work\n");
    git(ws.path, ["add", "w.txt"]);
    git(ws.path, [...GIT_ID, "commit", "-qm", "w1"]);
    const branchTip = git(project, ["rev-parse", `refs/heads/${ws.branch}`]);
    rmSync(ws.path, { recursive: true, force: true });
    git(root, ["clone", "-q", "--no-local", "--no-hardlinks", project, ws.path]);

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(1);
    expect(refreshed.dirty).toBe(false);
    expect(refreshed.landed).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
      landed: false,
      commitsAhead: 1,
    });
    expect(git(project, ["rev-parse", `refs/heads/${ws.branch}`])).toBe(branchTip);
  });
});

// ---------------------------------------------------------------------------
// #1079
// ---------------------------------------------------------------------------

describe("#1079 surveyRunHeadInner pin dirty honors repo-local core.fileMode=false", () => {
  test("chmod-only WIP is pinned dirty despite core.fileMode=false", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1079");
    const toolPath = join(project, "tool.sh");
    writeFileSync(toolPath, "#!/bin/sh\necho hi\n");
    chmodSync(toolPath, 0o644);
    git(project, ["add", "tool.sh"]);
    git(project, [...GIT_ID, "commit", "-qm", "tool"]);
    git(project, ["config", "core.fileMode", "false"]);
    chmodSync(toolPath, 0o755);
    expect(rawGit(project, ["status", "--porcelain", "--untracked-files=all"]).stdout).toBe("");
    expect(
      rawGit(project, ["-c", "core.fileMode=true", "status", "--porcelain", "--untracked-files=all"]).stdout,
    ).toBe("M tool.sh");
    const run = createRun(project, { goal: "filemode-pin", xdgDataHome: xdg });
    expect(run.dirty).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #1080
// ---------------------------------------------------------------------------

describe("#1080 share seed skips untracked nested git repos while keeping other WIP", () => {
  test("untracked nested repo with no commit is skipped; untracked file, modification and symlink seeded", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1080");
    const opts = { xdgDataHome: xdg };
    mkdirSync(join(project, "nested"));
    git(join(project, "nested"), ["init", "-q"]);
    writeFileSync(join(project, "seed.txt"), "modified\n");
    writeFileSync(join(project, "untracked.txt"), "untracked\n");
    symlinkSync("seed.txt", join(project, "link.txt"));
    const rec = createRun(project, { goal: "nested-seed", ...opts });
    addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(rec.runDir, project, "w1", "share", opts);
    if (ws.path === undefined) throw new Error("share workspace missing path");
    expect(readFileSync(join(ws.path, "seed.txt"), "utf8")).toBe("modified\n");
    expect(readFileSync(join(ws.path, "untracked.txt"), "utf8")).toBe("untracked\n");
    expect(lstatSync(join(ws.path, "link.txt")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(ws.path, "nested"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #1081
// ---------------------------------------------------------------------------

describe("#1081 repositoryLegacyV1Keys re-verifies listed worktrees against the same repo", () => {
  test("forged .git/worktrees entry pointing at a foreign repo does not expose its legacy v1 run", { timeout: 30_000 }, () => {
    const root = makeRoot("1081");
    const xdg = join(root, "xdg");
    const victim = join(root, "victim");
    const foreign = join(root, "foreign");
    mkdirSync(xdg, { recursive: true });
    for (const dir of [victim, foreign]) {
      initRepo(dir);
      writeFileSync(join(dir, "f.txt"), "x\n");
      git(dir, ["add", "f.txt"]);
      git(dir, [...GIT_ID, "commit", "-qm", "seed"]);
    }
    const opts = { xdgDataHome: xdg };
    const foreignRun = createRun(foreign, { goal: "foreign-legacy", ...opts });
    const legacyV1Key = (canonicalPath: string): string => {
      const raw = canonicalPath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      const slug = (raw === "" ? "project" : raw).slice(0, 31).replace(/-+$/g, "");
      return `${slug}-${createHash("sha256").update(canonicalPath).digest("hex").slice(0, 8)}`;
    };
    const foreignKey = legacyV1Key(foreign);
    mkdirSync(join(xdg, "opencode", "teamwork", foreignKey), { recursive: true });
    cpSync(foreignRun.runDir, join(xdg, "opencode", "teamwork", foreignKey, foreignRun.runId), {
      recursive: true,
    });
    mkdirSync(join(victim, ".git", "worktrees", "evil"), { recursive: true });
    writeFileSync(join(victim, ".git", "worktrees", "evil", "gitdir"), `${join(foreign, ".git")}\n`);

    expect(listRuns(victim, opts)).toEqual([]);
    const resolved = resolveRunDir(victim, foreignRun.runId, opts);
    expect(resolved).not.toContain(foreignKey);
  });
});

// ---------------------------------------------------------------------------
// #1082
// ---------------------------------------------------------------------------

describe("#1082 pathless removeMemberWorkspace refuses to delete an unverified directory", () => {
  for (const mode of ["branch", "share"] as const) {
    test(`pathless ${mode} removal preserves arbitrary directory contents and fails closed`, { timeout: 30_000 }, () => {
      const { xdg, project } = makeGitRepo(`1082-${mode}`);
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "pathless", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode } },
        opts,
      );
      const aliceDir = join(project, ".teamwork-workspaces", rec.runId, "alice");
      mkdirSync(aliceDir, { recursive: true });
      const precious = join(aliceDir, "user-notes.txt");
      writeFileSync(precious, "not a workspace\n");

      const error = captureError(() => removeMemberWorkspace(rec.runDir, "alice", opts));
      expectRunErrorCode(error, "invalid_input");
      expect(existsSync(precious)).toBe(true);
      expect(readFileSync(precious, "utf8")).toBe("not a workspace\n");
      expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode });
    });
  }
});

// ---------------------------------------------------------------------------
// #1083
// ---------------------------------------------------------------------------

describe("#1083 sparsePatternExcludes keeps leading whitespace literal", () => {
  test("leading-space pattern is not an exclusion; included tracked deletion is dirty", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1083", { "seed.txt": "seed\n", "sparse.txt": "sparse\n" });
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "sparse-space", ...opts });
    addMember(rec.runDir, { name: "carol", role: "worker", workspace: { mode: "inherit" } }, opts);
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", " !/sparse.txt"]);
    expect(existsSync(join(project, "sparse.txt"))).toBe(true);
    rmSync(join(project, "sparse.txt"));
    git(project, ["update-index", "--skip-worktree", "sparse.txt"]);

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(true);
    expect(refreshed.landed).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({
      landed: false,
      commitsAhead: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// #1084
// ---------------------------------------------------------------------------

describe("#1084 globPathMatches is polynomial on repeated ** segments", () => {
  test("repeated ** pattern completes without exponential backtracking", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1084");
    const opts = { xdgDataHome: xdg };
    const target = [...Array.from({ length: 15 }, (_, i) => `d${i}`), "file.txt"].join("/");
    mkdirSync(join(project, ...Array.from({ length: 15 }, (_, i) => `d${i}`)), { recursive: true });
    writeFileSync(join(project, target), "deep\n");
    git(project, ["add", "--", target]);
    git(project, [...GIT_ID, "commit", "-qm", "deep"]);
    const rec = createRun(project, { goal: "glob-dos", ...opts });
    addMember(rec.runDir, { name: "carol", role: "worker", workspace: { mode: "inherit" } }, opts);
    git(project, ["config", "core.sparseCheckout", "true"]);
    writeFileSync(
      join(project, ".git", "info", "sparse-checkout"),
      `/*\n!${Array(13).fill("**").join("/")}/nomatch\n`,
    );
    rmSync(join(project, target));
    git(project, ["update-index", "--skip-worktree", "--", target]);

    const started = performance.now();
    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    const elapsed = performance.now() - started;
    expect(refreshed.mode).toBe("inherit");
    expect(elapsed).toBeLessThan(1500);
  });
});

// ---------------------------------------------------------------------------
// #1085
// ---------------------------------------------------------------------------

describe("#1085 share removal preserves workspace contents when git removal fails", () => {
  test("corrupt/moved project .git fails io before any recursive deletion and keeps the record path", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1085");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "corrupt-remove", ...opts });
    addMember(rec.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    if (ws.path === undefined) throw new Error("share workspace missing path");
    const wipPath = join(ws.path, "wip.txt");
    writeFileSync(wipPath, "sole copy\n");
    renameSync(join(project, ".git"), join(project, ".git-moved"));

    const error = captureError(() => removeMemberWorkspace(rec.runDir, "alice", opts));
    expectRunErrorCode(error, "io");
    expect(existsSync(ws.path)).toBe(true);
    expect(readFileSync(wipPath, "utf8")).toBe("sole copy\n");
    expect(getMember(rec.runDir, "alice", opts).workspace.path).toBe(ws.path);
  });
});

// ---------------------------------------------------------------------------
// #1086
// ---------------------------------------------------------------------------

describe("#1086 locked share worktree removal fails closed and preserves state for retry", () => {
  test("locked worktree removal keeps dir, record and admin entry; retry after unlock succeeds", { timeout: 30_000 }, () => {
    const { xdg, project } = makeGitRepo("1086");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "locked-remove", ...opts });
    addMember(rec.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    if (ws.path === undefined) throw new Error("share workspace missing path");
    writeFileSync(join(ws.path, "wip.txt"), "sole copy\n");
    git(project, ["worktree", "lock", ws.path]);

    const error = captureError(() => removeMemberWorkspace(rec.runDir, "alice", opts));
    expectRunErrorCode(error, "io");
    expect(existsSync(ws.path)).toBe(true);
    expect(readFileSync(join(ws.path, "wip.txt"), "utf8")).toBe("sole copy\n");
    expect(getMember(rec.runDir, "alice", opts).workspace.path).toBe(ws.path);
    expect(git(project, ["worktree", "list", "--porcelain"])).toContain("locked");

    git(project, ["worktree", "unlock", ws.path]);
    removeMemberWorkspace(rec.runDir, "alice", opts);
    expect(existsSync(ws.path)).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
    expect(git(project, ["worktree", "list", "--porcelain"])).not.toContain(ws.path);
  });
});

// ---------------------------------------------------------------------------
// #1072/#1073 follow-up: pin the verified checkout root for subdirectory callers
// ---------------------------------------------------------------------------

describe("worktree operations resolve the checkout root for project subdirectories", () => {
  test("createRun and share seeding from a project subdirectory cover the whole repo and ignore core.worktree redirection", { timeout: 30_000 }, () => {
    const root = makeRoot("subdir-root");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    const sub = join(project, "sub");
    const victim = join(root, "victim");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(sub, { recursive: true });
    mkdirSync(victim, { recursive: true });
    initRepo(project);
    writeFileSync(join(project, "root.txt"), "root-base\n");
    writeFileSync(join(sub, "a.txt"), "sub-base\n");
    git(project, ["add", "root.txt", "sub/a.txt"]);
    git(project, [...GIT_ID, "commit", "-qm", "seed"]);
    writeFileSync(join(project, "root.txt"), "root-modified\n");
    writeFileSync(join(project, "new-root.txt"), "new-root\n");
    writeFileSync(join(sub, "a.txt"), "sub-modified\n");
    writeFileSync(join(victim, "secret.txt"), "OUTSIDE-SECRET\n");
    git(project, ["config", "core.worktree", victim]);

    const opts = { xdgDataHome: xdg };
    const rec = createRun(sub, { goal: "subdir-root", ...opts });
    expect(rec.branch).toBe("main");
    expect(rec.dirty).toBe(true);
    addMember(rec.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(rec.runDir, sub, "alice", "share", opts);
    if (ws.path === undefined) throw new Error("share workspace missing path");
    expect(readFileSync(join(ws.path, "root.txt"), "utf8")).toBe("root-modified\n");
    expect(readFileSync(join(ws.path, "new-root.txt"), "utf8")).toBe("new-root\n");
    expect(readFileSync(join(ws.path, "sub", "a.txt"), "utf8")).toBe("sub-modified\n");
    expect(existsSync(join(ws.path, "secret.txt"))).toBe(false);
    expect(existsSync(join(ws.path, ".teamwork-workspaces"))).toBe(false);
  });
});
