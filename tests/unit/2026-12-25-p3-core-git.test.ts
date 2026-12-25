import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  getMember,
  landMemberWorkspace,
  refreshMemberWorkspace,
  RunError,
  type RunErrorCode,
  type RunHandle,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Team 11 P3 core-git findings (2026-12-25):
// (A) #711: share-mode refresh/land count only baseHead..HEAD, not the share
//     member branch tip; detaching HEAD to baseHead launders unlanded commits
//     so land says landed:true and a non-force plugin kill deletes the worktree.
// (B) #712: idempotent createMemberWorkspace returns an existing recorded
//     path without validatedWorkspaceRoot/storedWorkspacePath checks, so a
//     symlinked or tampered foreign workspace path is returned as success.
// (C) #713: core.fileMode=false hides chmod-only WIP from porcelain and
//     skipWorktreeModified (content-hash only), so a non-force kill removes
//     the workspace. Safety config does not neutralize core.fileMode.
// (D) #749: sparse-checkout survey misclassifies skip-worktree omissions:
//     --no-cone positive include /dir/ and !/[ab].txt char-class exclusion
//     report clean omissions dirty; cone mode !/*/ treats a missing root file
//     as excluded (dirty:false / landed:true) instead of a deletion.
// (E) #771: a forged .git/worktrees/<id>/gitdir entry pointing at a foreign
//     repo makes repositoryWorktreeRoots trust that foreign repo, so
//     createMemberWorkspace accepts a foreign projectDir and mutates it.
// Harness mirrors tests/unit/2026-12-25-p2-core-git.test.ts.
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
  const root = mkdtempSync(join(tmpdir(), `tw-p3-core-git-${label}-`));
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
    throw new Error(`git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${result.stderr}`);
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
  configureBeforeCommit?: (project: string) => void,
): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  const names = Object.keys(files);
  for (const name of names) {
    const full = join(project, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, files[name] as string);
  }
  configureBeforeCommit?.(project);
  git(project, ["add", ...names]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  return { root, xdg, project };
}

function expectCode(fn: () => unknown, code: RunErrorCode, pattern?: RegExp): RunError {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof RunError)) throw error;
    expect(error.code).toBe(code);
    if (pattern !== undefined) expect(error.message).toMatch(pattern);
    return error;
  }
  throw new Error(`expected RunError(${code}) but the call succeeded`);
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
        { agent: "coordinator", sessionID: "ses_p3_core_git_coord" },
      );
    } finally {
      cleanup();
    }
  });
}

interface MemberWorkspaceFixture {
  rec: RunHandle;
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
  const rec = createRun(project, { goal: "p3-core-git", ...opts });
  addMember(
    rec.runDir,
    { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, "alice", mode, opts);
  if (ws.path === undefined) throw new Error("workspace path missing");
  return { rec, wsPath: ws.path, branch: ws.branch, baseHead: ws.baseHead, opts };
}

function createInheritMember(
  project: string,
  xdg: string,
  goal: string,
): { rec: RunHandle; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal, ...opts });
  addMember(
    rec.runDir,
    { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
    opts,
  );
  return { rec, opts };
}

// ---------------------------------------------------------------------------
// #711: share-mode land guard ignores the member branch tip
// ---------------------------------------------------------------------------

describe("#711 share-mode land guard counts the member branch tip, not only HEAD", () => {
  test(
    "detached HEAD at baseHead does not launder an unlanded share branch commit (refresh/land/plugin kill)",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("share-detach");
      const { rec, wsPath, branch, baseHead, opts } = createRunAndWorkspace(project, xdg, "share");
      if (branch === undefined || baseHead === undefined) {
        throw new Error("share workspace branch/baseHead missing");
      }

      writeFileSync(join(wsPath, "wip.txt"), "sole copy share commit\n");
      git(wsPath, ["add", "wip.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "sole"]);
      const tip = git(project, ["rev-parse", `refs/heads/${branch}`]);
      expect(tip).not.toBe(baseHead);

      git(wsPath, ["checkout", "-q", "--detach", baseHead]);
      expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(baseHead);
      // Setup sanity: clean worktree, HEAD at baseHead, sole commit on branch tip.
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.commitsAhead).toBeGreaterThanOrEqual(1);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.landed).not.toBe(true);

      const land = landMemberWorkspace(rec.runDir, "alice", opts);
      expect(land.commitsAhead).toBeGreaterThanOrEqual(1);
      expect(land.landed).toBe(false);

      const result = await pluginKill(project, xdg, rec.runId);
      const text = toolText(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toMatch(/unlanded|commitsAhead/i);
      expect(text).toContain("force:true");
      expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
      expect(existsSync(wsPath)).toBe(true);
      expect(git(project, ["rev-parse", `refs/heads/${branch}`])).toBe(tip);
      expect(git(project, ["show", `${tip}:wip.txt`])).toBe("sole copy share commit");
    },
  );
});

// ---------------------------------------------------------------------------
// #712: idempotent createMemberWorkspace skips stored-path validation
// ---------------------------------------------------------------------------

describe("#712 idempotent createMemberWorkspace validates the stored workspace path and root", () => {
  test("rejects a stored share workspace path replaced by a symlink to a foreign directory", () => {
    const { root, xdg, project } = makeGitRepo("idem-symlink");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    const foreign = join(root, "foreign");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "keep.txt"), "foreign\n");

    rmSync(wsPath, { recursive: true, force: true });
    symlinkSync(foreign, wsPath);
    expect(existsSync(join(wsPath, "keep.txt"))).toBe(true);

    // Refresh/remove already reject the symlinked stored path; idempotent
    // create must enforce the same fail-closed shape checks.
    expectCode(
      () => refreshMemberWorkspace(rec.runDir, "alice", opts),
      "invalid_member",
      /symlink|escapes/i,
    );
    expectCode(
      () => createMemberWorkspace(rec.runDir, project, "alice", "share", opts),
      "invalid_member",
      /symlink|escapes/i,
    );
  });

  test("rejects a tampered inherit record whose workspace path and rootDir point at a foreign directory", () => {
    const { root, xdg, project } = makeGitRepo("idem-inherit");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-712-inherit", ...opts });
    addMember(
      rec.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      opts,
    );
    const foreign = join(root, "foreign");
    mkdirSync(foreign, { recursive: true });

    const membersPath = join(rec.runDir, "members.json");
    const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<{ name: string; workspace: unknown }>;
    };
    const bob = parsed.members.find((member) => member.name === "bob");
    if (bob === undefined) throw new Error("bob record missing");
    bob.workspace = { mode: "inherit", path: foreign, rootDir: foreign };
    writeFileSync(membersPath, JSON.stringify(parsed, null, 2));
    expect(getMember(rec.runDir, "bob", opts).workspace).toEqual({
      mode: "inherit",
      path: foreign,
      rootDir: foreign,
    });

    expectCode(
      () => createMemberWorkspace(rec.runDir, project, "bob", "inherit", opts),
      "invalid_member",
      /escapes|repository|root/i,
    );
  });
});

// ---------------------------------------------------------------------------
// #713: core.fileMode=false hides chmod-only WIP from the dirty survey
// ---------------------------------------------------------------------------

describe("#713 core.fileMode=false does not hide chmod-only WIP from land/kill guards", () => {
  test(
    "chmod +x on a tracked share workspace file is dirty, land false, and non-force plugin kill refuses",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo(
        "filemode",
        { "tool.sh": "#!/bin/sh\necho hi\n", "seed.txt": "seed\n" },
        (dir) => {
          chmodSync(join(dir, "tool.sh"), 0o644);
          chmodSync(join(dir, "seed.txt"), 0o644);
        },
      );
      expect(git(project, ["ls-files", "-s", "tool.sh"]).startsWith("100644 ")).toBe(true);
      git(project, ["config", "core.fileMode", "false"]);

      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
      const toolPath = join(wsPath, "tool.sh");
      expect(git(wsPath, ["config", "--get", "core.fileMode"])).toBe("false");

      chmodSync(toolPath, 0o755);
      expect(statSync(toolPath).mode & 0o111).toBeGreaterThan(0);
      // Setup sanity: with core.fileMode=false porcelain hides the chmod.
      expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(refreshed.commitsAhead).toBe(0);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 0 });

      const result = await pluginKill(project, xdg, rec.runId);
      const text = toolText(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toMatch(/uncommitted|dirty/i);
      expect(text).toContain("force:true");
      expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
      expect(existsSync(wsPath)).toBe(true);
      expect(statSync(toolPath).mode & 0o777).toBe(0o755);
    },
  );
});

// ---------------------------------------------------------------------------
// #749: sparse-checkout survey misclassifies skip-worktree files both ways
// ---------------------------------------------------------------------------

describe("#749 sparse-checkout survey classifies skip-worktree omissions correctly in both directions", () => {
  test("Leg A: --no-cone positive include /dir/ treats omitted root skip-worktree file as clean", () => {
    const { xdg, project } = makeGitRepo("sparse-a", {
      "seed.txt": "seed\n",
      "dir/keep.txt": "keep\n",
    });
    const { rec, opts } = createInheritMember(project, xdg, "p3-749-a");
    git(project, ["sparse-checkout", "set", "--no-cone", "/dir/"]);
    expect(existsSync(join(project, "seed.txt"))).toBe(false);
    expect(existsSync(join(project, "dir", "keep.txt"))).toBe(true);
    expect(git(project, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });
  });

  test("Leg B: --no-cone glob character class exclusion !/[ab].txt treats omitted files as clean", () => {
    const { xdg, project } = makeGitRepo("sparse-b", {
      "a.txt": "a\n",
      "b.txt": "b\n",
      "c.txt": "c\n",
    });
    const { rec, opts } = createInheritMember(project, xdg, "p3-749-b");
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", "!/[ab].txt"]);
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    expect(existsSync(join(project, "b.txt"))).toBe(false);
    expect(existsSync(join(project, "c.txt"))).toBe(true);
    expect(git(project, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });
  });

  test("Leg C: cone mode unexpected deletion of an included root skip-worktree file stays dirty", () => {
    const { xdg, project } = makeGitRepo("sparse-c", {
      "seed.txt": "seed\n",
      "dir/keep.txt": "keep\n",
    });
    const { rec, opts } = createInheritMember(project, xdg, "p3-749-c");
    git(project, ["sparse-checkout", "set", "dir"]);
    const seedPath = join(project, "seed.txt");
    expect(existsSync(seedPath)).toBe(true);
    expect(existsSync(join(project, "dir", "keep.txt"))).toBe(true);

    rmSync(seedPath);
    git(project, ["update-index", "--skip-worktree", "seed.txt"]);
    expect(existsSync(seedPath)).toBe(false);
    expect(git(project, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: false, commitsAhead: 0 });
  });
});

// ---------------------------------------------------------------------------
// #771: forged .git/worktrees entry widens validatedWorkspaceRoot
// ---------------------------------------------------------------------------

describe("#771 forged .git/worktrees entry cannot widen allowed workspace roots to a foreign repository", () => {
  test("foreign projectDir is refused invalid_member before git mutation even with a forged worktree entry", () => {
    const root = makeRoot("forged-worktree");
    const xdg = join(root, "xdg");
    mkdirSync(xdg, { recursive: true });
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    initRepo(repoA);
    writeFileSync(join(repoA, "a.txt"), "a\n");
    git(repoA, ["add", "a.txt"]);
    git(repoA, [...GIT_ID, "commit", "-qm", "seed"]);
    initRepo(repoB);
    writeFileSync(join(repoB, "b.txt"), "b\n");
    git(repoB, ["add", "b.txt"]);
    git(repoB, [...GIT_ID, "commit", "-qm", "seed"]);

    mkdirSync(join(repoA, ".git", "worktrees", "evil"), { recursive: true });
    writeFileSync(join(repoA, ".git", "worktrees", "evil", "gitdir"), `${repoB}\n`);
    // Setup sanity: the forged entry is presented as a worktree of repoA.
    expect(git(repoA, ["worktree", "list", "--porcelain"])).toContain(`worktree ${repoB}`);

    const opts = { xdgDataHome: xdg };
    const rec = createRun(repoA, { goal: "p3-771", ...opts });
    addMember(
      rec.runDir,
      { name: "w1", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
      opts,
    );

    expectCode(
      () => createMemberWorkspace(rec.runDir, repoB, "w1", "branch", opts),
      "invalid_member",
      /escapes the run project's repository/,
    );
    expect(existsSync(join(repoB, ".teamwork-workspaces"))).toBe(false);
    expect(rawGit(repoB, ["for-each-ref", "--format=%(refname)", "refs/heads/teamwork"]).stdout).toBe("");
  });
});
