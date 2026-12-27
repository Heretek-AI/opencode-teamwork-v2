import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  landMemberWorkspace,
  refreshMemberWorkspace,
  removeMemberWorkspace,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Remediation cycle 2026-12-27-r2, cluster P2 core-git:
// #1072 repo-local core.worktree redirects core git worktree ops outside the
//       project (seeding/surveys).
// #1073 repo-local core.bare=true spoofs bare detection and hides dirty WIP.
// #1074 branch-mode land guard ignores sole-copy commits on other local refs
//       and stash.
// #1075 diff.ignoreSubmodules=all / .gitmodules ignore=all hides dirty
//       submodule WIP.
// #1076 refs/replace or .git/info/grafts rewrites ancestry so unmerged member
//       commits appear contained and the share branch is deleted.
// #1077 repo-local core.symlinks=false hides tracked symlink type changes.
// #1023 skipWorktreeModified misses tracked mode 120000 symlink replaced by a
//       regular file with matching link-target bytes.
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
  const root = mkdtempSync(join(tmpdir(), `tw-r2-p2-core-git-${label}-`));
  tempRoots.push(root);
  return root;
}

function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(cwd: string, args: readonly string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(extraEnv),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

function git(cwd: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const result = rawGit(cwd, args, extraEnv);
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

function makeGitRepo(label: string, files: Record<string, string> = { "seed.txt": "seed\n" }): RepoFixture {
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

async function withXdg<T>(xdg: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = xdg;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = previous;
  }
}

function setupPlugin(projectDir: string): { tools: ToolDefinition[]; cleanup: () => void } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup: () => void cleanup() };
}

function toolText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

async function pluginKill(
  projectDir: string,
  xdg: string,
  runId: string,
  input: { name?: string; force?: boolean } = {},
): Promise<ToolResult> {
  return await withXdg(xdg, async () => {
    const { tools, cleanup } = setupPlugin(projectDir);
    try {
      const killTool = tools.find((tool) => tool.name === "swarm_kill");
      if (killTool === undefined) throw new Error("swarm_kill tool missing");
      return await killTool.execute(
        { runId, name: input.name ?? "alice", ...(input.force === undefined ? {} : { force: input.force }) },
        { agent: "coordinator", sessionID: "ses_r2_p2_core_git_coord" },
      );
    } finally {
      cleanup();
    }
  });
}

interface MemberWorkspaceFixture {
  rec: ReturnType<typeof createRun>;
  wsPath: string;
  branch: string | undefined;
  baseHead: string | undefined;
  opts: { xdgDataHome: string };
}

function createRunAndWorkspace(
  project: string,
  xdg: string,
  mode: "share" | "branch",
): MemberWorkspaceFixture {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p2-core-git", ...opts });
  addMember(
    rec.runDir,
    { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, "alice", mode, opts);
  if (ws.path === undefined) throw new Error("workspace path missing");
  return { rec, wsPath: ws.path, branch: ws.branch, baseHead: ws.baseHead, opts };
}

function expectKillRefused(text: string, pattern: RegExp): void {
  expect(text.startsWith("ERROR:")).toBe(true);
  expect(text).toMatch(pattern);
  expect(text).toContain("force:true");
}

// ---------------------------------------------------------------------------
// #1072: core.worktree redirect
// ---------------------------------------------------------------------------

describe("#1072 repo-local core.worktree redirect is neutralized", () => {
  test(
    "share workspace seeding snapshots the project worktree, never an external core.worktree directory",
    { timeout: 30_000 },
    () => {
      const root = makeRoot("coreworktree-seed");
      const xdg = join(root, "xdg");
      const project = join(root, "proj");
      const victim = join(root, "victim");
      mkdirSync(xdg, { recursive: true });
      mkdirSync(victim, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "a.txt"), "ok\n");
      git(project, ["add", "a.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "init"]);
      writeFileSync(join(project, "project-wip.txt"), "PROJECT-WIP\n");
      writeFileSync(join(victim, "secret.txt"), "OUTSIDE-REPO-SECRET\n");
      git(project, ["config", "core.worktree", resolve(victim)]);

      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "coreworktree", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      const wsPath = ws.path;
      if (wsPath === undefined) throw new Error("share workspace path missing");

      expect(existsSync(join(wsPath, "secret.txt"))).toBe(false);
      expect(existsSync(join(wsPath, "a.txt"))).toBe(true);
      expect(readFileSync(join(wsPath, "project-wip.txt"), "utf8")).toBe("PROJECT-WIP\n");
      expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(true);
    },
  );

  test(
    "createRun pin and inherit dirty survey see project WIP despite core.worktree pointing at a clean external tree",
    { timeout: 30_000 },
    () => {
      const root = makeRoot("coreworktree-survey");
      const xdg = join(root, "xdg");
      const project = join(root, "proj");
      const victim = join(root, "victim");
      mkdirSync(xdg, { recursive: true });
      mkdirSync(victim, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "a.txt"), "base\n");
      git(project, ["add", "a.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "init"]);
      // External worktree mirrors the committed base so a survey redirected
      // there sees a clean tree while the real project checkout is dirty.
      writeFileSync(join(victim, "a.txt"), "base\n");
      writeFileSync(join(project, "a.txt"), "dirty project\n");
      git(project, ["config", "core.worktree", resolve(victim)]);

      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "coreworktree-survey", ...opts });
      expect(rec.dirty).toBe(true);
      addMember(
        rec.runDir,
        { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
        opts,
      );
      const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
      expect(refreshed.dirty).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });
    },
  );
});

// ---------------------------------------------------------------------------
// #1073: core.bare=true spoof
// ---------------------------------------------------------------------------

describe("#1073 repo-local core.bare=true spoof cannot hide dirty WIP", () => {
  test(
    "branch clone core.bare=true still surveys dirty, refuses land and non-force plugin kill",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("corebare-branch");
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      writeFileSync(join(wsPath, "wip.txt"), "sole copy WIP\n");
      expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(true);

      git(wsPath, ["config", "core.bare", "true"]);
      expect(git(wsPath, ["rev-parse", "--is-bare-repository"])).toBe("true");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /uncommitted|dirty/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(readFileSync(join(wsPath, "wip.txt"), "utf8")).toBe("sole copy WIP\n");
    },
  );

  test(
    "project-level core.bare=true before createRun does not hide pin dirt, skip share seeding, or launder inherit land",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeGitRepo("corebare-project");
      writeFileSync(join(project, "wip.txt"), "project sole copy\n");
      git(project, ["config", "core.bare", "true"]);

      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "corebare-project", ...opts });
      expect(rec.dirty).toBe(true);
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      const wsPath = ws.path;
      if (wsPath === undefined) throw new Error("share workspace path missing");
      expect(readFileSync(join(wsPath, "wip.txt"), "utf8")).toBe("project sole copy\n");

      addMember(
        rec.runDir,
        { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
        opts,
      );
      expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });
    },
  );
});

// ---------------------------------------------------------------------------
// #1074: sole-copy commits on other local refs and stash in branch clones
// ---------------------------------------------------------------------------

describe("#1074 branch-mode land guard counts sole-copy commits in other local refs and stash", () => {
  test(
    "feature-branch commit and stash in a branch clone make land false and non-force plugin kill refuse",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("otherrefs");
      const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "branch");
      if (branch === undefined) throw new Error("branch workspace branch missing");

      git(wsPath, ["checkout", "-q", "-b", "feature"]);
      writeFileSync(join(wsPath, "feature.txt"), "sole-copy feature work\n");
      git(wsPath, ["add", "feature.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "feature work"]);
      const featureSha = git(wsPath, ["rev-parse", "HEAD"]);
      git(wsPath, ["checkout", "-q", branch]);
      writeFileSync(join(wsPath, "seed.txt"), "stashed sole copy\n");
      git(wsPath, [...GIT_ID, "stash", "push", "-q", "-m", "wip"]);
      const stashSha = git(wsPath, ["rev-parse", "refs/stash"]);

      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.commitsAhead).toBeGreaterThan(0);
      expect(refreshed.landed).toBe(false);
      const land = landMemberWorkspace(rec.runDir, "alice", opts);
      expect(land.landed).toBe(false);
      expect(land.commitsAhead).toBeGreaterThan(0);

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /unlanded/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(git(wsPath, ["rev-parse", "refs/heads/feature"])).toBe(featureSha);
      expect(git(wsPath, ["rev-parse", "refs/stash"])).toBe(stashSha);
      expect(git(wsPath, ["cat-file", "-e", `${featureSha}^{commit}`])).toBe("");
    },
  );

  test(
    "stash-only sole-copy commit in a branch clone is counted and prevents landing",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeGitRepo("stash-only");
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      writeFileSync(join(wsPath, "seed.txt"), "stashed sole copy\n");
      git(wsPath, [...GIT_ID, "stash", "push", "-q", "-m", "wip"]);
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
      expect(rawGit(wsPath, ["rev-parse", "--verify", "--quiet", "refs/stash"]).status).toBe(0);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.commitsAhead).toBeGreaterThan(0);
      expect(refreshed.landed).toBe(false);
      expect(landMemberWorkspace(rec.runDir, "alice", opts).landed).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// #1075: submodule ignore config must not hide submodule WIP
// ---------------------------------------------------------------------------

describe("#1075 submodule ignore config cannot hide dirty submodule WIP", () => {
  function makeSubmoduleRepo(label: string): { root: string; xdg: string; project: string } {
    const root = makeRoot(label);
    const xdg = join(root, "xdg");
    const sub = join(root, "sub");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    initRepo(sub);
    writeFileSync(join(sub, "s.txt"), "s0\n");
    git(sub, ["add", "s.txt"]);
    git(sub, [...GIT_ID, "commit", "-qm", "sub"]);
    initRepo(project);
    writeFileSync(join(project, "r.txt"), "r\n");
    git(project, ["add", "r.txt"]);
    git(project, [...GIT_ID, "commit", "-qm", "root"]);
    git(project, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      sub,
      "sub",
    ]);
    git(project, ["config", "-f", ".gitmodules", "submodule.sub.ignore", "all"]);
    git(project, ["add", ".gitmodules"]);
    git(project, [...GIT_ID, "commit", "-qm", "addsub"]);
    return { root, xdg, project };
  }

  test(
    "tracked .gitmodules ignore=all does not hide modified submodule WIP in a share workspace",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeSubmoduleRepo("subkill-gitmodules");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "subkill", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      const wsPath = ws.path;
      if (wsPath === undefined) throw new Error("share workspace path missing");
      git(wsPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
      writeFileSync(join(wsPath, "sub", "s.txt"), "SOLE-COPY-SUB-WIP\n");
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /uncommitted|dirty/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(readFileSync(join(wsPath, "sub", "s.txt"), "utf8")).toBe("SOLE-COPY-SUB-WIP\n");
    },
  );

  test(
    "repo-local diff.ignoreSubmodules=all does not hide modified submodule WIP in a branch clone",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeSubmoduleRepo("subkill-config");
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      git(wsPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
      writeFileSync(join(wsPath, "sub", "s.txt"), "SOLE-COPY-BRANCH-SUB-WIP\n");
      git(wsPath, ["config", "diff.ignoreSubmodules", "all"]);
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /uncommitted|dirty/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(readFileSync(join(wsPath, "sub", "s.txt"), "utf8")).toBe("SOLE-COPY-BRANCH-SUB-WIP\n");
    },
  );
});

// ---------------------------------------------------------------------------
// #1076: replace refs and grafts rewrite ancestry
// ---------------------------------------------------------------------------

describe("#1076 replace refs and grafts cannot rewrite member-commit ancestry", () => {
  test(
    "refs/replace making the base commit depend on unmerged member commit does not launder land or delete the share branch",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeGitRepo("replace");
      const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "share");
      if (branch === undefined) throw new Error("share workspace branch missing");

      writeFileSync(join(wsPath, "feat.txt"), "SOLE-COPY-COMMIT\n");
      git(wsPath, ["add", "feat.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "member feat"]);
      const memberSha = git(wsPath, ["rev-parse", "HEAD"]);
      const baseSha = git(project, ["rev-parse", "HEAD"]);
      const tree = git(project, ["rev-parse", "HEAD^{tree}"]);
      const replacement = git(project, [
        ...GIT_ID,
        "commit-tree",
        tree,
        "-p",
        memberSha,
        "-m",
        "replacement",
      ]);
      git(project, ["replace", baseSha, replacement]);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.commitsAhead).toBe(1);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.landed).toBe(false);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 1,
      });

      removeMemberWorkspace(rec.runDir, "alice", opts);
      const branchRef = rawGit(project, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      expect(branchRef.status).toBe(0);
      expect(branchRef.stdout).toBe(memberSha);
      expect(existsSync(wsPath)).toBe(false);
    },
  );

  test(
    ".git/info/grafts rewriting the base commit cannot launder land or delete the share branch",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeGitRepo("grafts");
      const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "share");
      if (branch === undefined) throw new Error("share workspace branch missing");

      writeFileSync(join(wsPath, "feat.txt"), "GRAFT-SOLE-COPY-COMMIT\n");
      git(wsPath, ["add", "feat.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "member feat"]);
      const memberSha = git(wsPath, ["rev-parse", "HEAD"]);
      const baseSha = git(project, ["rev-parse", "HEAD"]);
      writeFileSync(join(project, ".git", "info", "grafts"), `${baseSha} ${memberSha}\n`);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.commitsAhead).toBe(1);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.landed).toBe(false);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 1,
      });

      removeMemberWorkspace(rec.runDir, "alice", opts);
      const branchRef = rawGit(project, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      expect(branchRef.status).toBe(0);
      expect(branchRef.stdout).toBe(memberSha);
      expect(existsSync(wsPath)).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// #1077: core.symlinks=false hides symlink-to-regular-file type change
// ---------------------------------------------------------------------------

describe("#1077 repo-local core.symlinks=false cannot hide tracked symlink type change", () => {
  test(
    "symlink replaced by regular file with matching bytes is dirty, not landed, and non-force kill refuses",
    { timeout: 30_000 },
    async () => {
      const root = makeRoot("symlinkscfg");
      const xdg = join(root, "xdg");
      const project = join(root, "proj");
      mkdirSync(xdg, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "target.txt"), "payload\n");
      symlinkSync("target.txt", join(project, "link"));
      git(project, ["add", "target.txt", "link"]);
      git(project, [...GIT_ID, "commit", "-qm", "add symlink"]);

      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      unlinkSync(join(wsPath, "link"));
      writeFileSync(join(wsPath, "link"), "target.txt");
      git(wsPath, ["config", "core.symlinks", "false"]);
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(refreshed.commitsAhead).toBe(0);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /uncommitted|dirty/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(lstatSync(join(wsPath, "link")).isFile()).toBe(true);
    },
  );
});

// ---------------------------------------------------------------------------
// #1023: skipWorktreeModified tracked mode 120000
// ---------------------------------------------------------------------------

describe("#1023 skipWorktreeModified detects tracked symlink (mode 120000) replaced by regular file", () => {
  test(
    "skip-worktree tracked symlink replaced by regular file containing link-target bytes is dirty and not landed",
    { timeout: 30_000 },
    () => {
      const root = makeRoot("sym120000");
      const xdg = join(root, "xdg");
      const repo = join(root, "repo");
      mkdirSync(xdg, { recursive: true });
      initRepo(repo);
      writeFileSync(join(repo, "target.txt"), "hello\n");
      symlinkSync("target.txt", join(repo, "link"));
      git(repo, ["add", "target.txt", "link"]);
      git(repo, [...GIT_ID, "commit", "-qm", "add symlink"]);
      git(repo, ["update-index", "--skip-worktree", "link"]);
      rmSync(join(repo, "link"));
      writeFileSync(join(repo, "link"), "target.txt");
      expect(git(repo, ["status", "--porcelain"])).toBe("");

      const opts = { xdgDataHome: xdg };
      const run = createRun(repo, opts);
      addMember(
        run.runDir,
        { name: "w1", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
        opts,
      );
      expect(refreshMemberWorkspace(run.runDir, "w1", opts).dirty).toBe(true);
      expect(landMemberWorkspace(run.runDir, "w1", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });
    },
  );
});
