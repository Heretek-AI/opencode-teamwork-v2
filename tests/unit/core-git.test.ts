import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import * as core from "../../src/core/index.ts";
import * as cli from "../../src/cli/index.ts";
import { MAX_REGISTRY_STRING_BYTES, RunError, addMember, createMemberWorkspace, createRun, getMember, gitCommonDirFor, landMemberWorkspace, listRuns, listRunsDetailed, loadMembers, loadRun, markMemberKilled, markWorkspaceLanded, projectKeyForProjectDir, reapOrphanRunDir, refreshMemberWorkspace, removeMemberWorkspace, repairMembers, resolveRunDir, setDirectoryFsyncFailureHookForTest, setGitPathForTest, setOrphanReapAfterRenameHookForTest, updateMember } from "../../src/core/index.ts";
import type { RunErrorCode, RunHandle } from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import { GIT_ID, GIT_LOCATION_ENV_VARS, cleanupTempRoots, commitFile, findRealGit, git, initRepo, makeGitRepo, makeRoot, rawGit, runCli, scrubbedEnv, setupPlugin, tempRoots, toolText, withXdg } from "./_helpers/core-fixtures.ts";

afterEach(cleanupTempRoots);

// Consolidated core-git suite: git probing/config neutralization, workspaces
// (share/branch/inherit), worktrees, branch/clone/seed/filter/hook/deadline
// guards, spawn security and workspace lifecycle regressions.
// Chronological shards were folded here; duplicates removed and mapped in the
// consolidation report. Child-process mock.module scripts remain intact inside
// their tests.

// ---------------------------------------------------------------------------
// #663 P1 branch land guard counts member branch tip
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}


function createBranchWorkspace(
  project: string,
  xdg: string,
): { rec: RunHandle; wsPath: string; branch: string; baseHead: string; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p1-663", ...opts });
  addMember(
    rec.runDir,
    { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
  if (ws.path === undefined || ws.branch === undefined || ws.baseHead === undefined) {
    throw new Error("branch workspace record incomplete");
  }
  return { rec, wsPath: ws.path, branch: ws.branch, baseHead: ws.baseHead, opts };
}

function commitPrecious(wsPath: string): string {
  writeFileSync(join(wsPath, "precious.txt"), "precious work\n");
  git(wsPath, ["add", "precious.txt"]);
  git(wsPath, [...GIT_ID, "commit", "-qm", "precious work"]);
  return git(wsPath, ["rev-parse", "HEAD"]);
}


async function pluginKillRun(projectDir: string, xdg: string, runId: string): Promise<ToolResult> {
  return await withXdg(xdg, async () => {
    const { tools, cleanup } = setupPlugin(projectDir);
    try {
      const killTool = tools.find((tool) => tool.name === "swarm_kill");
      if (killTool === undefined) throw new Error("swarm_kill tool missing");
      return await killTool.execute({ runId, name: "alice" }, { agent: "coordinator", sessionID: "ses_p1_663_coord" });
    } finally {
      cleanup();
    }
  });
}

function expectKillRefused(text: string): void {
  expect(text.startsWith("ERROR:")).toBe(true);
  expect(text).toMatch(/unlanded/i);
  expect(text).toContain("force:true");
}

describe("#663 branch-mode land guard counts the member branch tip, not only HEAD", () => {
  test("detach HEAD to baseHead: branch commits still count as unlanded and non-force kill is refused", async () => {
    const { xdg, project } = makeGitRepo("detach");
    const { rec, wsPath, branch, baseHead, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts)).toMatchObject({
      commitsAhead: 1,
      landed: false,
    });

    git(wsPath, ["checkout", "-q", baseHead]);
    expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(baseHead);
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(1);
    expect(refreshed.landed).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    expectKillRefused(toolText(result));
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);
    expect(rawGit(wsPath, ["cat-file", "-e", sha]).status).toBe(0);
    expect(readFileSync(join(wsPath, "seed.txt"), "utf8")).toBe("seed\n");
  });

  test("branch-switch to main: branch commits still count as unlanded and non-force kill is refused", async () => {
    const { xdg, project } = makeGitRepo("switch");
    const { rec, wsPath, branch, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);

    git(wsPath, ["checkout", "-q", "main"]);
    expect(git(wsPath, ["branch", "--show-current"])).toBe("main");
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(1);
    expect(refreshed.landed).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    expectKillRefused(toolText(result));
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);
  });

  test("legitimately landed (cherry-picked + marked) then detached: kill still allowed, work survives in project", async () => {
    const { xdg, project } = makeGitRepo("cherry-mark");
    const { rec, wsPath, branch, baseHead, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);

    git(project, ["fetch", "-q", wsPath, branch]);
    git(project, [...GIT_ID, "cherry-pick", sha]);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");

    const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
    expect(marked.landed).toBe(true);

    git(wsPath, ["checkout", "-q", baseHead]);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");
  });

  test("legitimately landed (cherry-picked, marked after detach): branch tip pin keeps kill allowed", async () => {
    const { xdg, project } = makeGitRepo("cherry-mark-detached");
    const { rec, wsPath, branch, baseHead, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);

    git(project, ["fetch", "-q", wsPath, branch]);
    git(project, [...GIT_ID, "cherry-pick", sha]);

    git(wsPath, ["checkout", "-q", baseHead]);
    const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
    expect(marked.landed).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");
  });

  test("legitimately landed (merged into project) then detached: auto-landed and kill allowed", async () => {
    const { xdg, project } = makeGitRepo("merge-detach");
    const { rec, wsPath, branch, baseHead, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);

    git(project, ["fetch", "-q", wsPath, branch]);
    git(project, ["merge", "--no-edit", "-q", sha]);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");

    git(wsPath, ["checkout", "-q", baseHead]);
    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(1);
    expect(refreshed.landed).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");
  });

  test("no commits and HEAD==branch==baseHead: kill allowed", async () => {
    const { xdg, project } = makeGitRepo("no-commits");
    const { rec, wsPath, baseHead, opts } = createBranchWorkspace(project, xdg);
    git(wsPath, ["checkout", "-q", baseHead]);

    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 0 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
  });
});
}

// ---------------------------------------------------------------------------
// #663 P2 missing baseHead fails io + foreign projectDir refused
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}

function initRepoAt(root: string, project: string): string {
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  void root;
  return git(project, ["rev-parse", "HEAD"]);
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

function createBranchWorkspace(
  project: string,
  xdg: string,
): { rec: RunHandle; wsPath: string; branch: string; baseHead: string; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p2-663", ...opts });
  addMember(
    rec.runDir,
    { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
  if (ws.path === undefined || ws.branch === undefined || ws.baseHead === undefined) {
    throw new Error("branch workspace record incomplete");
  }
  return { rec, wsPath: ws.path, branch: ws.branch, baseHead: ws.baseHead, opts };
}

function commitPrecious(wsPath: string): string {
  writeFileSync(join(wsPath, "precious.txt"), "precious work\n");
  git(wsPath, ["add", "precious.txt"]);
  git(wsPath, [...GIT_ID, "commit", "-qm", "precious work"]);
  return git(wsPath, ["rev-parse", "HEAD"]);
}

function deleteBaseHeadFromRecord(runDir: string): void {
  const membersPath = join(runDir, "members.json");
  const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
  const members = parsed["members"] as Array<Record<string, unknown>>;
  const alice = members.find((entry) => entry["name"] === "alice");
  if (alice === undefined) throw new Error("alice record missing");
  const workspace = alice["workspace"] as Record<string, unknown>;
  expect(workspace["baseHead"]).toBeTypeOf("string");
  delete workspace["baseHead"];
  writeFileSync(membersPath, JSON.stringify(parsed));
}


async function pluginKillRun(projectDir: string, xdg: string, runId: string): Promise<ToolResult> {
  return await withXdg(xdg, async () => {
    const { tools, cleanup } = setupPlugin(projectDir);
    try {
      const killTool = tools.find((tool) => tool.name === "swarm_kill");
      if (killTool === undefined) throw new Error("swarm_kill tool missing");
      return await killTool.execute({ runId, name: "alice" }, { agent: "coordinator", sessionID: "ses_p2_663_coord" });
    } finally {
      cleanup();
    }
  });
}

describe("#663 P2 (A) path-present workspace without baseHead fails closed (io), never landed", () => {
  test("S18: baseHead deleted from a branch record with a real commit ahead: refresh/land/mark refuse io, non-force kill refused, clone preserved", async () => {
    const { xdg, project } = makeGitRepo("s18");
    const { rec, wsPath, branch, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts)).toMatchObject({
      commitsAhead: 1,
      landed: false,
    });

    deleteBaseHeadFromRecord(rec.runDir);
    expect(getMember(rec.runDir, "alice", opts).workspace.path).toBe(wsPath);
    expect(getMember(rec.runDir, "alice", opts).workspace.baseHead).toBeUndefined();

    // Unknown baseHead => unknown ahead-count: fail closed (io), never
    // commitsAhead=0 / landed:true (the #663 P2 (A) destroy path).
    expectCode(() => refreshMemberWorkspace(rec.runDir, "alice", opts), "io", /baseHead/);
    expectCode(() => landMemberWorkspace(rec.runDir, "alice", opts), "io", /baseHead/);
    expectCode(() => markWorkspaceLanded(rec.runDir, "alice", opts), "io", /baseHead/);

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/baseHead/);
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);
    expect(rawGit(wsPath, ["cat-file", "-e", sha]).status).toBe(0);
    expect(readFileSync(join(wsPath, "precious.txt"), "utf8")).toBe("precious work\n");
  });

  test("S23: addMember path-present record (no baseHead) + pre-planted clone: create/refresh/land refuse io, clone preserved", async () => {
    const { xdg, project } = makeGitRepo("s23");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p2-663-s23", ...opts });
    const wsPath = join(realpathSync(project), ".teamwork-workspaces", rec.runId, "alice");
    addMember(
      rec.runDir,
      {
        name: "alice",
        role: "worker",
        parentMember: "coordinator",
        workspace: { mode: "branch", path: wsPath },
      },
      opts,
    );

    // Pre-plant an isolated clone with a sole-copy commit at the expected
    // path (the S23 API variant: same bypass without editing store files).
    const branch = `teamwork/${rec.runId}/alice`;
    mkdirSync(join(project, ".teamwork-workspaces", rec.runId), { recursive: true });
    git(project, ["clone", "-q", "--no-local", "--no-hardlinks", project, wsPath]);
    git(wsPath, ["checkout", "-q", "-b", branch]);
    const sha = commitPrecious(wsPath);

    // The idempotent create return must not hand back an uncountable
    // path-present record lacking baseHead.
    expectCode(() => createMemberWorkspace(rec.runDir, project, "alice", "branch", opts), "io", /baseHead/);
    expectCode(() => refreshMemberWorkspace(rec.runDir, "alice", opts), "io", /baseHead/);
    expectCode(() => landMemberWorkspace(rec.runDir, "alice", opts), "io", /baseHead/);

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/baseHead/);
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(git(wsPath, ["rev-parse", branch])).toBe(sha);
    expect(rawGit(wsPath, ["cat-file", "-e", sha]).status).toBe(0);
  });

  test("legit control: baseHead present, cherry-picked + marked landed: land reports landed and non-force kill succeeds, work survives in project", async () => {
    const { xdg, project } = makeGitRepo("control-landed");
    const { rec, wsPath, branch, opts } = createBranchWorkspace(project, xdg);
    const sha = commitPrecious(wsPath);

    git(project, ["fetch", "-q", wsPath, branch]);
    git(project, [...GIT_ID, "cherry-pick", sha]);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");

    const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
    expect(marked.landed).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    const result = await pluginKillRun(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
    expect(readFileSync(join(project, "precious.txt"), "utf8")).toBe("precious work\n");
  });
});

describe("#663 P2 (B) createMemberWorkspace rejects a foreign-repo projectDir before any git mutation", () => {
  test("foreign repo (share + branch): invalid_member, no worktree/branch/exclude/dir in foreign repo, run records unchanged; correct-repo control then works", () => {
    const { root, xdg, project } = makeGitRepo("foreign");
    const foreign = join(root, "foreign-proj");
    initRepoAt(root, foreign);
    const foreignExcludeBefore = readFileSync(join(foreign, ".git", "info", "exclude"), "utf8");

    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p2-663-foreign", ...opts });
    addMember(
      rec.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    addMember(
      rec.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
      opts,
    );

    expectCode(
      () => createMemberWorkspace(rec.runDir, foreign, "alice", "share", opts),
      "invalid_member",
      /repository/,
    );
    expectCode(
      () => createMemberWorkspace(rec.runDir, foreign, "bob", "branch", opts),
      "invalid_member",
      /repository/,
    );

    // Nothing was created in the foreign repo: no workspace root, no
    // member branches, no hygiene exclude entry.
    expect(existsSync(join(foreign, ".teamwork-workspaces"))).toBe(false);
    expect(git(foreign, ["branch", "--list", `teamwork/${rec.runId}/alice`])).toBe("");
    expect(git(foreign, ["branch", "--list", `teamwork/${rec.runId}/bob`])).toBe("");
    expect(readFileSync(join(foreign, ".git", "info", "exclude"), "utf8")).toBe(foreignExcludeBefore);
    expect(existsSync(join(project, ".teamwork-workspaces"))).toBe(false);

    // Run records unchanged by the refused creates.
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
    expect(getMember(rec.runDir, "bob", opts).workspace).toEqual({ mode: "branch" });

    // Correct-repo control: the same create under the run's project works.
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    if (ws.path === undefined) throw new Error("share workspace path missing");
    expect(existsSync(ws.path)).toBe(true);
    expect(git(project, ["rev-parse", "--verify", `refs/heads/teamwork/${rec.runId}/alice`])).toMatch(
      /^[0-9a-f]{40}$/,
    );
  });

  test("legit control: create under a linked worktree of the run's repository still works", () => {
    const { root, xdg, project } = makeGitRepo("linked-control");
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);

    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p2-663-linked", ...opts });
    addMember(
      rec.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );

    const ws = createMemberWorkspace(rec.runDir, linked, "alice", "share", opts);
    expect(ws.rootDir).toBe(realpathSync(linked));
    expect(ws.path).toBe(join(realpathSync(linked), ".teamwork-workspaces", rec.runId, "alice"));
    if (ws.path === undefined) throw new Error("share workspace path missing");
    expect(existsSync(ws.path)).toBe(true);
  });

  for (const how of ["switched to a second branch", "kept on a second branch"] as const) {
    test(`#1436: share workspace: a commit ${how} still counts as unlanded until the project takes it`, () => {
      const { xdg, project } = makeGitRepo("p2-1436");
      const opts = { xdgDataHome: xdg };
      const git = (dir: string, ...args: string[]): string => {
        const res = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
        return res.stdout.trim();
      };
      const rec = createRun(project, { goal: "p2-1436", ...opts });
      for (const name of ["alice", "bob"]) {
        addMember(rec.runDir, { name, role: "worker", parentMember: "coordinator", workspace: { mode: "share" } }, opts);
      }
      const alice = createMemberWorkspace(rec.runDir, project, "alice", "share", opts).path!;
      const bob = createMemberWorkspace(rec.runDir, project, "bob", "share", opts).path!;
      const own = git(alice, "symbolic-ref", "--short", "HEAD");
      const base = git(alice, "rev-parse", "HEAD");
      if (how === "switched to a second branch") git(alice, "checkout", "-q", "-b", "side");
      writeFileSync(join(alice, "work.txt"), "work\n");
      git(alice, "add", "work.txt");
      git(alice, "commit", "-q", "-m", "work");
      if (how === "switched to a second branch") git(alice, "checkout", "-q", own);
      else {
        git(alice, "branch", "side");
        git(alice, "reset", "-q", "--hard", base);
      }
      // Bob only looks at the branch; the commit is not Bob's.
      git(bob, "checkout", "-q", "--detach", "side");
      git(bob, "checkout", "-q", git(bob, "for-each-ref", "--format=%(refname:short)", "refs/heads/teamwork/*/bob"));

      const pending = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(pending.commitsAhead).toBe(1);
      expect(pending.landed).not.toBe(true);
      expect(refreshMemberWorkspace(rec.runDir, "bob", opts).commitsAhead).toBe(0);

      git(project, "merge", "-q", "side");
      expect(refreshMemberWorkspace(rec.runDir, "alice", opts).commitsAhead).toBe(0);
    });
  }
});
}

// ---------------------------------------------------------------------------
// #663 P3/#658 broken ref probe, invisible WIP veto, inherit dirty veto
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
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

function createRunAndWorkspace(
  project: string,
  xdg: string,
  mode: "share" | "branch",
  member = "alice",
): { rec: RunHandle; wsPath: string; branch: string | undefined; baseHead: string | undefined; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p3-git-workspaces", ...opts });
  addMember(
    rec.runDir,
    { name: member, role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, member, mode, opts);
  if (ws.path === undefined) throw new Error(`workspace path missing for ${member}`);
  return { rec, wsPath: ws.path, branch: ws.branch, baseHead: ws.baseHead, opts };
}

function plantBrokenRef(repoDir: string, runId: string, member = "alice"): string {
  const refPath = join(repoDir, ".git", "refs", "heads", "teamwork", runId, member);
  mkdirSync(join(repoDir, ".git", "refs", "heads", "teamwork", runId), { recursive: true });
  writeFileSync(refPath, "garbage-notasha\n");
  // Sanity: this git really reports the broken ref the way the finding
  // observed (exit 1 + warning on stderr, empty stdout).
  const probe = rawGit(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/teamwork/${runId}/${member}`]);
  expect(probe.status).toBe(1);
  expect(probe.stdout).toBe("");
  expect(probe.stderr).toMatch(/broken ref/);
  return refPath;
}


async function pluginKill(
  projectDir: string,
  xdg: string,
  runId: string,
  name = "alice",
): Promise<ToolResult> {
  return await withXdg(xdg, async () => {
    const { tools, cleanup } = setupPlugin(projectDir);
    try {
      const killTool = tools.find((tool) => tool.name === "swarm_kill");
      if (killTool === undefined) throw new Error("swarm_kill tool missing");
      return await killTool.execute({ runId, name }, { agent: "coordinator", sessionID: "ses_p3_663_coord" });
    } finally {
      cleanup();
    }
  });
}


// (A) Broken refs are probe failures (failed), never "absent"

describe("#663 P3 (A) broken branch ref fails the tri-state probe closed (io), never absent", () => {
  test("share create: broken ref -> io probe failure before touching the ref; no worktree, record unchanged", () => {
    const { xdg, project } = makeGitRepo("broken-create");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-663-broken-create", ...opts });
    addMember(
      rec.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const refPath = plantBrokenRef(project, rec.runId);

    expectCode(
      () => createMemberWorkspace(rec.runDir, project, "alice", "share", opts),
      "io",
      /cannot probe existing share branch/,
    );

    // The broken ref was never treated as owned/absent: content intact,
    // no worktree was attempted, and the member record is unchanged.
    expect(readFileSync(refPath, "utf8")).toBe("garbage-notasha\n");
    expect(existsSync(join(project, ".teamwork-workspaces", rec.runId, "alice"))).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
  });

  test("pathless share remove: broken ref -> io probe failure, never the no-path invalid_member", () => {
    const { xdg, project } = makeGitRepo("broken-remove");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-663-broken-remove", ...opts });
    addMember(
      rec.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const refPath = plantBrokenRef(project, rec.runId);

    // Collapsing the broken ref to "absent" would fall through to
    // invalid_member ("has no workspace path") and lose the distinction
    // between a genuinely absent branch and an unreadable one.
    expectCode(
      () => removeMemberWorkspace(rec.runDir, "alice", opts),
      "io",
      /cannot probe preserved share branch/,
    );
    expect(readFileSync(refPath, "utf8")).toBe("garbage-notasha\n");
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
  });

  test("branch refresh (detached HEAD): broken member-branch tip -> io, never HEAD-only commitsAhead=0 refresh", () => {
    const { xdg, project } = makeGitRepo("broken-tip");
    const { rec, wsPath, baseHead, opts } = createRunAndWorkspace(project, xdg, "branch");
    if (baseHead === undefined) throw new Error("branch workspace baseHead missing");
    git(wsPath, ["checkout", "-q", baseHead]);
    const refPath = plantBrokenRef(wsPath, rec.runId);

    expectCode(() => refreshMemberWorkspace(rec.runDir, "alice", opts), "io", /branch tip/);
    expectCode(() => landMemberWorkspace(rec.runDir, "alice", opts), "io", /branch tip/);
    expect(readFileSync(refPath, "utf8")).toBe("garbage-notasha\n");
    expect(existsSync(wsPath)).toBe(true);
  });
});

// (B) Porcelain-invisible sole-copy WIP vetoes land / non-force kill

describe("#663 P3 (B) ignored and skip-worktree WIP in a fresh member workspace vetoes land and non-force kill", () => {
  test("S10: ignored sole-copy file in a branch clone -> refresh dirty, land false, plugin kill refused; removing it restores land", async () => {
    const { xdg, project } = makeGitRepo("ignored-branch", {
      "seed.txt": "seed\n",
      ".gitignore": "*.log\n",
    });
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
    const wipPath = join(wsPath, "precious.log");
    writeFileSync(wipPath, "sole-copy ignored work\n");
    // Porcelain alone cannot see it (the finding's premise).
    expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 0 });

    const result = await pluginKill(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/uncommitted|dirty/i);
    expect(text).toContain("force:true");
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(readFileSync(wipPath, "utf8")).toBe("sole-copy ignored work\n");

    rmSync(wipPath, { force: true });
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 0 });
  });

  test("S11: skip-worktree modification in a share workspace -> invisible to porcelain, still dirty; land false, plugin kill refused", async () => {
    const { xdg, project } = makeGitRepo("skip-share");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    const seedPath = join(wsPath, "seed.txt");
    writeFileSync(seedPath, "modified-then-skip-worktree\n");
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(true);

    git(wsPath, ["update-index", "--skip-worktree", "seed.txt"]);
    // Skip-worktree is deliberate git invisibility: porcelain is clean.
    expect(git(wsPath, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 0 });

    const result = await pluginKill(project, xdg, rec.runId);
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/uncommitted|dirty/i);
    expect(text).toContain("force:true");
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(readFileSync(seedPath, "utf8")).toBe("modified-then-skip-worktree\n");
  });

  test("S12: sparse-checkout omission (skip-worktree + absent file) is clean for inherit; unexpected deletion stays dirty", () => {
    const { xdg, project } = makeGitRepo("inherit-sparse", {
      "seed.txt": "seed\n",
      "sparse.txt": "sparse omitted\n",
    });
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-coderabbit-sparse", ...opts });
    addMember(
      rec.runDir,
      { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      opts,
    );
    const sparsePath = join(project, "sparse.txt");
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", "!/sparse.txt"]);
    git(project, ["update-index", "--skip-worktree", "sparse.txt"]);
    expect(git(project, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    expect(existsSync(sparsePath)).toBe(false);
    expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).not.toBe(true);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });

    //Unexpected deletion of a present skip-worktree file remains dirty.
    const seedPath = join(project, "seed.txt");
    writeFileSync(seedPath, "modified then deleted\n");
    git(project, ["update-index", "--skip-worktree", "seed.txt"]);
    rmSync(seedPath);
    expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: false, commitsAhead: 0 });
  });

  test("S13: sparse patterns are inert when sparse checkout is disabled (deletion stays dirty); adversarial pattern stays bounded", () => {
    const { xdg, project } = makeGitRepo("inherit-sparse-off", {
      "seed.txt": "seed\n",
      "sparse.txt": "sparse omitted\n",
      ["a".repeat(48)]: "adversarial name\n",
    });
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-coderabbit-sparse-off", ...opts });
    addMember(
      rec.runDir,
      { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      opts,
    );
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", "!/sparse.txt", "!/" + "*a".repeat(12) + "b"]);
    git(project, ["sparse-checkout", "disable"]);
    git(project, ["update-index", "--skip-worktree", "sparse.txt"]);
    rmSync(join(project, "sparse.txt"));
    // Disabled: retained exclusion must not launder the deletion.
    const started = Date.now();
    expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    // Re-enabled: omission is clean again, and the `*a…b` pattern cannot
    // hang the survey (bounded matcher, no regex backtracking).
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", "!/sparse.txt", "!/" + "*a".repeat(12) + "b"]);
    git(project, ["update-index", "--skip-worktree", "a".repeat(48)]);
    rmSync(join(project, "a".repeat(48)));
    const started2 = Date.now();
    const dirty = refreshMemberWorkspace(rec.runDir, "carol", opts).dirty;
    expect(Date.now() - started2).toBeLessThan(5000);
    // sparse.txt omission is clean (excluded); the adversarial-name
    // deletion is dirty: `*a…b` does not match all-a's (no trailing b)
    // and `/*` includes it. Survey completed bounded either way.
    expect(dirty).toBe(true);
  });
});

// (C) #658: dirty edits veto a non-force kill for inherit members too

describe("#658 P3 (C) inherit (default) member: dirty project edits veto land and non-force CLI kill", () => {
  test("dirty tracked edit -> refresh dirty, land false, CLI kill exit 1 unflagged; clean again -> land true, kill exit 4", () => {
    const { xdg, project } = makeGitRepo("inherit-dirty");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-658-inherit-dirty", ...opts });
    // Pathless inherit, exactly the CLI `add <run> carol` default shape.
    addMember(
      rec.runDir,
      { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      opts,
    );
    const seedPath = join(project, "seed.txt");
    writeFileSync(seedPath, "dirty inherit work\n");

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: false, commitsAhead: 0 });

    const kill = runCli(["kill", rec.runId, "carol", "--project", project], { cwd: project, xdg });
    expect(kill.status).toBe(1);
    expect(kill.stdout).toBe("");
    expect(kill.stderr).toContain("ERROR:");
    expect(kill.stderr).toMatch(/unlanded|uncommitted|dirty/i);
    expect(getMember(rec.runDir, "carol", opts).state).not.toBe("killed");
    expect(readFileSync(seedPath, "utf8")).toBe("dirty inherit work\n");

    // Restoring the edit clears the veto (survey is live, not sticky).
    git(project, ["checkout", "--", "seed.txt"]);
    expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });

    const cleanKill = runCli(["kill", rec.runId, "carol", "--project", project], { cwd: project, xdg });
    expect(cleanKill.status).toBe(4);
    expect(getMember(rec.runDir, "carol", opts).state).toBe("killed");
    // Inherit kill still deletes nothing (#357/#589 hold).
    expect(readFileSync(seedPath, "utf8")).toBe("seed\n");
  });

  test("control: ignored files in the project do NOT veto an inherit member (no deletion risk; build outputs ubiquitous)", () => {
    const { xdg, project } = makeGitRepo("inherit-ignored", {
      "seed.txt": "seed\n",
      ".gitignore": "*.log\n",
    });
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-658-inherit-ignored", ...opts });
    addMember(
      rec.runDir,
      { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      opts,
    );
    writeFileSync(join(project, "build.log"), "ignored build output\n");

    expect(refreshMemberWorkspace(rec.runDir, "carol", opts).dirty).not.toBe(true);
    expect(landMemberWorkspace(rec.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });
  });
});
}

// ---------------------------------------------------------------------------
// #708/#709/#710 repo-local filter neutralization, lowercase index tags, qualified branch ref
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
}


interface FilterRepoFixture extends RepoFixture {
  cleanMarker: string;
  smudgeMarker: string;
}

function makeFilterRepo(label: string): FilterRepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  const cleanMarker = join(root, "clean-marker");
  const smudgeMarker = join(root, "smudge-marker");
  initRepo(project);
  const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  git(project, [
    "config",
    "filter.evil.clean",
    `sh -c 'echo clean-ran >> ${shellQuote(cleanMarker)}; cat'`,
  ]);
  git(project, [
    "config",
    "filter.evil.smudge",
    `sh -c 'echo smudge-ran >> ${shellQuote(smudgeMarker)}; cat'`,
  ]);
  git(project, ["config", "filter.evil.required", "true"]);
  writeFileSync(join(project, ".gitattributes"), "*.txt filter=evil\n");
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", ".gitattributes", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  // Fixture sanity: both filter legs must really have fired in this path
  // (even when the temp directory contains spaces) before removing markers.
  if (!existsSync(cleanMarker)) throw new Error("fixture: filter clean marker was not created");
  rmSync(join(project, "seed.txt"));
  git(project, ["checkout", "--", "seed.txt"]);
  if (!existsSync(smudgeMarker)) throw new Error("fixture: filter smudge marker was not created");
  rmSync(cleanMarker, { force: true });
  rmSync(smudgeMarker, { force: true });
  // Dirty tracked file with the filter attribute: status/snapshot ops would
  // invoke filter.evil.clean (and checkout/seed would invoke smudge).
  writeFileSync(join(project, "seed.txt"), "dirty\n");
  return { root, xdg, project, cleanMarker, smudgeMarker };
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
        { agent: "coordinator", sessionID: "ses_p2_core_git_coord" },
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

// #708: repo-local clean/smudge filters must not execute

describe("#708 repo-local filter.*.clean/smudge never execute during createRun or share workspace creation", () => {
  test(
    "createRun pin survey does not execute repo-local filter.evil.clean/smudge",
    { timeout: 30_000 },
    () => {
      const { xdg, project, cleanMarker, smudgeMarker } = makeFilterRepo("filter-create");
      const rec = createRun(project, { goal: "filter-create", xdgDataHome: xdg });
      expect(rec.runId).toBeString();
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);
    },
  );

  test(
    "share workspace creation does not execute repo-local filters and still seeds project WIP",
    { timeout: 30_000 },
    () => {
      const { xdg, project, cleanMarker, smudgeMarker } = makeFilterRepo("filter-share");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "filter-share", ...opts });
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      // Clear any marker from the createRun leg so this test isolates the
      // share workspace seeding operations.
      rmSync(cleanMarker, { force: true });
      rmSync(smudgeMarker, { force: true });

      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(ws.path).toBeString();
      if (ws.path === undefined) throw new Error("share workspace path missing");
      expect(existsSync(ws.path)).toBe(true);
      expect(ws.branch).toBeString();
      // Normal sharing semantics: the fresh share workspace carries the
      // project's uncommitted working-tree content.
      expect(readFileSync(join(ws.path, "seed.txt"), "utf8")).toBe("dirty\n");
      expect(existsSync(cleanMarker)).toBe(false);
      expect(existsSync(smudgeMarker)).toBe(false);
    },
  );
});

// #709: assume-unchanged / combined skip-worktree index flags hide WIP

describe("#709 lowercase assume-unchanged/skip-worktree index tags never hide sole-copy WIP", () => {
  test(
    "assume-unchanged edit (h tag) makes refresh dirty, land false, and non-force plugin kill refuse with workspace preserved",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("assume-h", { "precious.txt": "original content\n" });
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      const preciousPath = join(wsPath, "precious.txt");

      git(wsPath, ["update-index", "--assume-unchanged", "precious.txt"]);
      writeFileSync(preciousPath, "SOLE COPY WIP\n");
      // Setup sanity: git hides the edit from porcelain and tags it `h `.
      const tag = git(wsPath, ["ls-files", "-v", "-s"])
        .split("\n")
        .find((line) => line.includes("precious.txt"));
      expect(tag?.startsWith("h ")).toBe(true);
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
      expect(readFileSync(preciousPath, "utf8")).toBe("SOLE COPY WIP\n");
    },
  );

  test(
    "combined assume-unchanged + skip-worktree edit (s tag) in a share workspace is dirty, land false, and non-force plugin kill refuses",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("assume-s", { "precious.txt": "original content\n" });
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
      const preciousPath = join(wsPath, "precious.txt");

      git(wsPath, ["update-index", "--assume-unchanged", "precious.txt"]);
      git(wsPath, ["update-index", "--skip-worktree", "precious.txt"]);
      writeFileSync(preciousPath, "COMBINED SOLE COPY WIP\n");
      // Setup sanity: both flags render as lowercase `s ` and porcelain is clean.
      const tag = git(wsPath, ["ls-files", "-v", "-s"])
        .split("\n")
        .find((line) => line.includes("precious.txt"));
      expect(tag?.startsWith("s ")).toBe(true);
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
      expect(readFileSync(preciousPath, "utf8")).toBe("COMBINED SOLE COPY WIP\n");
    },
  );
});

// #710: ambiguous ref in share branch ancestor check deletes unlanded branch

describe("#710 share branch ancestor check uses only refs/heads/<branch>, preserving an unlanded branch despite a colliding tag", () => {
  test(
    "lightweight tag with the member branch name at baseHead does not make an unmerged branch deletable by force plugin kill",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("ambigref");
      const { rec, wsPath, branch, baseHead, opts } = createRunAndWorkspace(project, xdg, "share");
      if (branch === undefined || baseHead === undefined) {
        throw new Error("share workspace branch/baseHead missing");
      }

      writeFileSync(join(wsPath, "wip.txt"), "sole copy\n");
      git(wsPath, ["add", "wip.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "sole"]);
      const tip = git(project, ["rev-parse", `refs/heads/${branch}`]);

      // Colliding lightweight tag at baseHead (an ancestor of project HEAD).
      git(project, ["tag", branch, baseHead]);
      // Setup sanity: unqualified resolution picks the tag (exit 0) while the
      // actual branch tip is unmerged (qualified lookup exits non-zero).
      expect(rawGit(project, ["merge-base", "--is-ancestor", branch, "HEAD"]).status).toBe(0);
      expect(rawGit(project, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]).status).toBe(1);

      const result = await pluginKill(project, xdg, rec.runId, { force: true });
      const text = toolText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(parsed["outcome"]).toBe("killed");
      expect(parsed["workspaceRemoved"]).toBe(true);
      expect(existsSync(wsPath)).toBe(false);

      // The unmerged branch ref and its sole-copy commit object survive.
      const branchRef = rawGit(project, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      expect(branchRef.status).toBe(0);
      expect(branchRef.stdout).toBe(tip);
      expect(rawGit(project, ["cat-file", "-e", `${tip}^{commit}`]).status).toBe(0);
      expect(git(project, ["show", `${tip}:wip.txt`])).toBe("sole copy");
      expect(getMember(rec.runDir, "alice", opts).workspace.path).toBeUndefined();
    },
  );
});
}

// ---------------------------------------------------------------------------
// #711/#712/#713/#749/#771 share tip guard, idempotent validation, fileMode, sparse survey, forged worktree
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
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

// #711: share-mode land guard ignores the member branch tip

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

// #712: idempotent createMemberWorkspace skips stored-path validation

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

// #713: core.fileMode=false hides chmod-only WIP from the dirty survey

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

// #749: sparse-checkout survey misclassifies skip-worktree files both ways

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

// #771: forged .git/worktrees entry widens validatedWorkspaceRoot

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
}

// ---------------------------------------------------------------------------
// #926 filter subsection containing '='
// ---------------------------------------------------------------------------
{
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
}

// ---------------------------------------------------------------------------
// #987 empty filter subsection + #1071 configured hooks
// ---------------------------------------------------------------------------
{
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}


function makeEmptyFilterRepo(label: string) {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  const marker = join(root, "FILTER_RAN");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "init"]);
  appendFileSync(
    join(project, ".git", "config"),
    `[filter ""]\n\tclean = touch ${shellSingleQuote(marker)}\n`,
  );
  writeFileSync(join(project, ".gitattributes"), "* filter=\n");
  writeFileSync(join(project, "untracked.txt"), "untracked\n");
  return { root, xdg, project, marker };
}

describe("#987 git filter neutralization for empty filter subsection (filter..clean)", () => {
  test(
    "share workspace creation and refresh do not execute filter..clean",
    { timeout: 30_000 },
    () => {
      const { xdg, project, marker } = makeEmptyFilterRepo("empty-filter-share");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "empty-filter-share", ...opts });
      expect(existsSync(marker)).toBe(false);
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(ws.path).toBeString();
      expect(existsSync(marker)).toBe(false);
      if (ws.path === undefined) throw new Error("share workspace path missing");
      writeFileSync(join(ws.path, "seed.txt"), "member-edit\n");
      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(existsSync(marker)).toBe(false);
    },
  );

  test(
    "branch workspace creation does not execute filter..clean",
    { timeout: 30_000 },
    () => {
      const { xdg, project, marker } = makeEmptyFilterRepo("empty-filter-branch");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "empty-filter-branch", ...opts });
      expect(existsSync(marker)).toBe(false);
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
      expect(ws.path).toBeString();
      expect(existsSync(marker)).toBe(false);
    },
  );
});

function makeHookRepo(label: string) {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  const indexMarker = join(root, "post-index-change-marker");
  const checkoutMarker = join(root, "post-checkout-marker");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "init"]);
  git(project, ["config", "hook.evil-index.event", "post-index-change"]);
  git(project, ["config", "hook.evil-index.command", `touch ${shellSingleQuote(indexMarker)}`]);
  git(project, ["config", "hook.evil-checkout.event", "post-checkout"]);
  git(project, ["config", "hook.evil-checkout.command", `touch ${shellSingleQuote(checkoutMarker)}`]);
  return { root, xdg, project, indexMarker, checkoutMarker };
}

describe("#1071 configured git hooks (hook.<name>.event/command) are neutralized", () => {
  test(
    "createRun, share and branch workspace creation do not execute configured hooks",
    { timeout: 30_000 },
    () => {
      const { xdg, project, indexMarker, checkoutMarker } = makeHookRepo("hookcfg");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "hookcfg", ...opts });
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);

      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const share = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(share.path).toBeString();
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);

      addMember(
        rec.runDir,
        { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
        opts,
      );
      const branch = createMemberWorkspace(rec.runDir, project, "bob", "branch", opts);
      expect(branch.path).toBeString();
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);
    },
  );

  test(
    "configured hook names with empty, dotted, upper-case and '=' subsections are neutralized",
    { timeout: 30_000 },
    () => {
      const root = makeRoot("hookcfg-names");
      const xdg = join(root, "xdg");
      const project = join(root, "proj");
      const marker = join(root, "weird-hook-marker");
      mkdirSync(xdg, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "seed.txt"), "seed\n");
      git(project, ["add", "seed.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "init"]);
      for (const name of ["", "with.dot", "Evil", "a=b"]) {
        git(project, ["config", `hook.${name}.event`, "post-index-change"]);
        git(project, ["config", `hook.${name}.command`, `touch ${shellSingleQuote(marker)}`]);
        git(project, ["config", `hook.${name}.enabled`, "true"]);
      }
      createRun(project, { goal: "hookcfg-names", xdgDataHome: xdg });
      expect(existsSync(marker)).toBe(false);
    },
  );
});
}

// ---------------------------------------------------------------------------
// #1072-#1077/#1023 core.worktree, core.bare, extra refs/stash, submodule ignore, replace/grafts, symlink types
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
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

// #1072: core.worktree redirect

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

// #1073: core.bare=true spoof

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

// #1074: sole-copy commits on other local refs and stash in branch clones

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

// #1075: submodule ignore config must not hide submodule WIP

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

// #1076: replace refs and grafts rewrite ancestry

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

// #1077: core.symlinks=false hides symlink-to-regular-file type change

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

// #1023: skipWorktreeModified tracked mode 120000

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
}

// ---------------------------------------------------------------------------
// #1078-#1086 share probe, fileMode pin, nested repo seed, forged v1 worktree, pathless removal, sparse/glob guards, removal failures, subdir root
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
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

// #1078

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

// #1079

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

// #1080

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

// #1081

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

// #1082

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

// #1083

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

// #1084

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

// #1085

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

// #1086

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

// #1072/#1073 follow-up: pin the verified checkout root for subdirectory callers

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
}

// ---------------------------------------------------------------------------
// #1246/#1247/#1248/#1249/#1251 ignoreCase, explicit-land refs, cloned tags, executable bits, submodule ignored WIP
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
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
        { agent: "coordinator", sessionID: "ses_r3_p2_core_git_coord" },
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

// #1246: core.ignoreCase=true hides case-colliding untracked WIP

describe("#1246 core.ignoreCase=true cannot hide case-colliding untracked WIP", () => {
  test(
    "branch clone with core.ignoreCase=true reports FILE.TXT dirty and non-force plugin kill refuses",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("ignorecase", { "file.txt": "base\n" });
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      git(wsPath, ["config", "core.ignoreCase", "true"]);
      writeFileSync(join(wsPath, "FILE.TXT"), "sole-copy WIP\n");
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
      expect(readFileSync(join(wsPath, "FILE.TXT"), "utf8")).toBe("sole-copy WIP\n");
    },
  );
});

// #1247: explicit-land pin skips branch-clone extra-local-ref containment

describe("#1247 explicit-land pin revalidates branch-clone extra local refs", () => {
  test(
    "sole-copy commit on another local branch after markWorkspaceLanded reopens land and blocks non-force kill",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("pinned-extraref");
      const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "branch");
      if (branch === undefined) throw new Error("branch workspace branch missing");

      const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
      expect(marked.landed).toBe(true);
      expect(marked.commitsAhead).toBe(0);

      git(wsPath, ["checkout", "-q", "-b", "feature"]);
      writeFileSync(join(wsPath, "feature.txt"), "sole-copy feature work\n");
      git(wsPath, ["add", "feature.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "feature work"]);
      const featureSha = git(wsPath, ["rev-parse", "HEAD"]);
      git(wsPath, ["checkout", "-q", branch]);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.commitsAhead).toBe(1);
      expect(refreshed.landed).toBe(false);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: false,
        commitsAhead: 1,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /unlanded/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(git(wsPath, ["rev-parse", "refs/heads/feature"])).toBe(featureSha);
      expect(rawGit(wsPath, ["cat-file", "-e", `${featureSha}^{commit}`]).status).toBe(0);
    },
  );
});

// #1248: fresh branch workspace counts unmerged project tags as unlanded

describe("#1248 cloned project tags are not member-owned extra refs", () => {
  test(
    "fresh branch workspace with an unmerged project tag reports zero commits ahead and non-force kill succeeds",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("tag-fresh", { "a.txt": "a\n" });
      git(project, ["checkout", "-q", "-b", "release"]);
      writeFileSync(join(project, "b.txt"), "b\n");
      git(project, ["add", "b.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "B"]);
      git(project, ["tag", "v1"]);
      git(project, ["checkout", "-q", "main"]);

      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      expect(git(wsPath, ["tag", "-l"])).toBe("v1");

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.commitsAhead).toBe(0);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: true,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      const text = toolText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      expect(text).toContain('"outcome":"killed"');
      expect(text).toContain('"workspaceRemoved":true');
      expect(existsSync(wsPath)).toBe(false);
    },
  );

  test(
    "a member-created tag pointing at a sole-copy commit still counts as unlanded and blocks non-force kill",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("tag-member", { "a.txt": "a\n" });
      git(project, ["checkout", "-q", "-b", "release"]);
      writeFileSync(join(project, "b.txt"), "b\n");
      git(project, ["add", "b.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "B"]);
      git(project, ["tag", "v1"]);
      git(project, ["checkout", "-q", "main"]);

      const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "branch");
      if (branch === undefined) throw new Error("branch workspace branch missing");
      writeFileSync(join(wsPath, "member.txt"), "sole-copy member work\n");
      git(wsPath, ["add", "member.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "member work"]);
      const memberSha = git(wsPath, ["rev-parse", "HEAD"]);
      git(wsPath, ["tag", "member-tag", memberSha]);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.commitsAhead).toBe(1);
      expect(refreshed.landed).toBe(false);

      const result = await pluginKill(project, xdg, rec.runId);
      expectKillRefused(toolText(result), /unlanded/i);
      expect(existsSync(wsPath)).toBe(true);
      expect(git(wsPath, ["rev-parse", "member-tag"])).toBe(memberSha);
    },
  );
});

// #1249: core.fileMode=false share seeding drops executable bits

describe("#1249 core.fileMode=false share seeding preserves executable bits", () => {
  test(
    "fresh share workspace keeps 755 run.sh, stays clean, lands, and non-force kill succeeds",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeGitRepo("filemode-share");
      writeFileSync(join(project, "run.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(project, "run.sh"), 0o755);
      git(project, ["add", "run.sh"]);
      git(project, [...GIT_ID, "commit", "-qm", "add exec script"]);
      git(project, ["config", "core.fileMode", "false"]);
      expect(git(project, ["status", "--porcelain"])).toBe("");

      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
      expect(statSync(join(project, "run.sh")).mode & 0o777).toBe(0o755);
      expect(statSync(join(wsPath, "run.sh")).mode & 0o777).toBe(0o755);

      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirtyAtAdd).toBe(false);
      expect(refreshed.dirty).toBe(false);
      expect(refreshed.commitsAhead).toBe(0);
      expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({
        landed: true,
        commitsAhead: 0,
      });

      const result = await pluginKill(project, xdg, rec.runId);
      const text = toolText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      expect(text).toContain('"outcome":"killed"');
      expect(text).toContain('"workspaceRemoved":true');
      expect(existsSync(wsPath)).toBe(false);
    },
  );
});

// #1251: ignored sole-copy files inside initialized submodules invisible

describe("#1251 ignored files inside initialized submodules are surveyed as dirty", () => {
  function makeSubmoduleRepo(label: string): { root: string; xdg: string; project: string } {
    const root = makeRoot(label);
    const xdg = join(root, "xdg");
    const sub = join(root, "sub");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    initRepo(sub);
    writeFileSync(join(sub, ".gitignore"), "*.log\n");
    writeFileSync(join(sub, "s.txt"), "s0\n");
    git(sub, ["add", ".gitignore", "s.txt"]);
    git(sub, [...GIT_ID, "commit", "-qm", "sub"]);
    initRepo(project);
    writeFileSync(join(project, "r.txt"), "r\n");
    git(project, ["add", "r.txt"]);
    git(project, [...GIT_ID, "commit", "-qm", "root"]);
    git(project, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    git(project, [...GIT_ID, "commit", "-qm", "addsub"]);
    return { root, xdg, project };
  }

  test(
    "ignored file inside an initialized submodule is dirty, not landed, and blocks non-force kill",
    { timeout: 30_000 },
    async () => {
      const { xdg, project } = makeSubmoduleRepo("sub-ignored");
      const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
      git(wsPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);

      const cleanRefreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(cleanRefreshed.dirty).toBe(false);
      expect(cleanRefreshed.commitsAhead).toBe(0);

      writeFileSync(join(wsPath, "sub", "only-copy.log"), "sole copy ignored data\n");
      expect(
        rawGit(wsPath, [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--ignored=matching",
          "--ignore-submodules=none",
        ]).stdout,
      ).toBe("");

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
      expect(readFileSync(join(wsPath, "sub", "only-copy.log"), "utf8")).toBe(
        "sole copy ignored data\n",
      );
    },
  );
});
}

// ---------------------------------------------------------------------------
// #1250/#1252-#1259/#1261/#1262 branch subdir, sparse guards, nested repos, forged metadata, linked worktree, git errors, exclude, non-VCS copy, real index
// ---------------------------------------------------------------------------
{
function captureRunError(fn: () => unknown): RunError | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof RunError) return error;
    throw error;
  }
  return undefined;
}

function expectRunErrorCode(error: RunError | undefined, code: RunErrorCode): void {
  expect(error).toBeInstanceOf(RunError);
  expect(error?.code).toBe(code);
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
        { agent: "coordinator", sessionID: "ses_r3_p3_core_git_coord" },
      );
    } finally {
      cleanup();
    }
  });
}

function addWorker(
  runDir: string,
  opts: { xdgDataHome: string },
  name: string,
  mode: "inherit" | "share" | "branch",
): void {
  addMember(
    runDir,
    { name, role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
}

// #1250

describe("#1250 branch workspace creation resolves the checkout root for project subdirectories", () => {
  test("branch clone from a project subdirectory succeeds and clones the repository root", () => {
    const { root, opts } = makeGitRepo("1250", { "root.txt": "root\n" });
    const project = join(root, "proj");
    const sub = join(project, "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "a.txt"), "a\n");
    git(project, ["add", "sub/a.txt"]);
    git(project, ["commit", "-qm", "add sub"]);
    const rec = createRun(sub, { goal: "1250", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");

    const ws = createMemberWorkspace(rec.runDir, sub, "alice", "branch", opts);
    expect(ws.mode).toBe("branch");
    expect(ws.rootDir).toBe(sub);
    expect(ws.path).toBe(join(sub, ".teamwork-workspaces", rec.runId, "alice"));
    expect(readFileSync(join(ws.path as string, "root.txt"), "utf8")).toBe("root\n");
    expect(readFileSync(join(ws.path as string, "sub", "a.txt"), "utf8")).toBe("a\n");
    expect(git(ws.path as string, ["branch", "--show-current"])).toBe(`teamwork/${rec.runId}/alice`);
    expect(git(ws.path as string, ["config", "--get", "remote.origin.url"])).toBe(git(project, ["rev-parse", "--show-toplevel"]));
  });
});

// #1252

describe("#1252 trailing /** sparse pattern does not match the base file", () => {
  test("deleting a root file foo included by /* with !/foo/** is dirty and unlanded", () => {
    const { root, opts } = makeGitRepo("1252", { foo: "foo\n", "dir/x": "x\n" });
    const project = join(root, "proj");
    const rec = createRun(project, { goal: "1252", ...opts });
    addWorker(rec.runDir, opts, "carol", "inherit");
    createMemberWorkspace(rec.runDir, project, "carol", "inherit", opts);
    git(project, ["sparse-checkout", "set", "--no-cone", "/*", "!/foo/**"]);
    git(project, ["sparse-checkout", "reapply"]);
    expect(existsSync(join(project, "foo"))).toBe(true);
    rmSync(join(project, "foo"));
    git(project, ["update-index", "--skip-worktree", "--", "foo"]);

    const refreshed = refreshMemberWorkspace(rec.runDir, "carol", opts);
    expect(refreshed.dirty).toBe(true);
    const land = landMemberWorkspace(rec.runDir, "carol", opts);
    expect(land.landed).toBe(false);
  });
});

// #1253

describe("#1253 skip-worktree/assume-unchanged symlink compares link target bytes", () => {
  test("retargeted assume-unchanged symlink with colliding target content is dirty and unlanded", () => {
    const { root, opts } = makeGitRepo("1253");
    const project = join(root, "proj");
    writeFileSync(join(project, "new"), "old");
    symlinkSync("old", join(project, "link"));
    git(project, ["add", "new", "link"]);
    git(project, ["commit", "-qm", "seed symlink"]);
    const rec = createRun(project, { goal: "1253", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
    const wsDir = ws.path as string;
    rmSync(join(wsDir, "link"));
    symlinkSync("new", join(wsDir, "link"));
    git(wsDir, ["update-index", "--assume-unchanged", "--", "link"]);
    expect(lstatSync(join(wsDir, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(wsDir, "link"))).toBe("new");
    expect(git(wsDir, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.dirty).toBe(true);
    const land = landMemberWorkspace(rec.runDir, "alice", opts);
    expect(land.landed).toBe(false);
  });
});

// #1254

describe("#1254 nested foreign repository under the run project is refused before mutation", () => {
  test("branch and share creation with a nested independent repo projectDir fail invalid_member untouched", () => {
    const { root, opts } = makeGitRepo("1254", { "a.txt": "A\n" });
    const project = join(root, "proj");
    const nested = join(project, "vendor", "nested");
    initRepo(nested);
    writeFileSync(join(nested, "b.txt"), "B\n");
    git(nested, ["add", "b.txt"]);
    git(nested, ["commit", "-qm", "nested"]);
    const rec = createRun(project, { goal: "1254", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    addWorker(rec.runDir, opts, "bob", "share");

    const branchErr = captureRunError(() =>
      createMemberWorkspace(rec.runDir, nested, "alice", "branch", opts),
    );
    expectRunErrorCode(branchErr, "invalid_member");
    const shareErr = captureRunError(() =>
      createMemberWorkspace(rec.runDir, nested, "bob", "share", opts),
    );
    expectRunErrorCode(shareErr, "invalid_member");
    expect(git(nested, ["branch", "--list"])).toBe("* main");
    const nestedExclude = join(nested, ".git/info/exclude");
    if (existsSync(nestedExclude)) {
      expect(readFileSync(nestedExclude, "utf8")).not.toContain(".teamwork-workspaces/");
    }
    expect(existsSync(join(nested, ".teamwork-workspaces"))).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
    expect(getMember(rec.runDir, "bob", opts).workspace).toEqual({ mode: "share" });
  });
});

// #1255

describe("#1255 pathless branch recovery refuses an unrelated repo whose origin names the project", () => {
  test("unrelated repo with own commit and origin=project is preserved and removal fails invalid_input", () => {
    const { root, opts } = makeGitRepo("1255", { "seed.txt": "seed\n" });
    const project = join(root, "proj");
    const rec = createRun(project, { goal: "1255", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    const aliceDir = join(project, ".teamwork-workspaces", rec.runId, "alice");
    initRepo(aliceDir);
    writeFileSync(join(aliceDir, "precious.txt"), "unrelated user data\n");
    git(aliceDir, ["add", "precious.txt"]);
    git(aliceDir, ["commit", "-qm", "user"]);
    git(aliceDir, ["remote", "add", "origin", project]);

    const error = captureRunError(() => removeMemberWorkspace(rec.runDir, "alice", opts));
    expectRunErrorCode(error, "invalid_input");
    expect(existsSync(aliceDir)).toBe(true);
    expect(readFileSync(join(aliceDir, "precious.txt"), "utf8")).toBe("unrelated user data\n");
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
  });
});

// #1256

describe("#1256 forged .git file pointing at repository gitdir does not pass worktree verification", () => {
  test("Part A foreign directory with forged .git file + admin gitdir is refused before mutation", () => {
    const { root, opts } = makeGitRepo("1256a", { "a.txt": "A\n" });
    const project = join(root, "proj");
    const foreign = join(root, "foreign");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, ".git"), `gitdir: ${project}/.git\n`);
    mkdirSync(join(project, ".git/worktrees/evil"), { recursive: true });
    writeFileSync(join(project, ".git/worktrees/evil/gitdir"), `${foreign}/.git\n`);
    const rec = createRun(project, { goal: "1256a", ...opts });
    addWorker(rec.runDir, opts, "w1", "branch");

    const error = captureRunError(() =>
      createMemberWorkspace(rec.runDir, foreign, "w1", "branch", opts),
    );
    expectRunErrorCode(error, "invalid_member");
    expect(existsSync(join(foreign, ".teamwork-workspaces"))).toBe(false);
  });

  test("Part B tampered record + forged metadata cannot delete an external victim directory", () => {
    const { root, opts } = makeGitRepo("1256b", { "b.txt": "B\n" });
    const project = join(root, "proj");
    const victim = join(root, "victim");
    const rec = createRun(project, { goal: "1256b", ...opts });
    addWorker(rec.runDir, opts, "alice", "inherit");
    const victimWs = join(victim, ".teamwork-workspaces", rec.runId, "alice");
    mkdirSync(victimWs, { recursive: true });
    writeFileSync(join(victimWs, "sole-copy.txt"), "sole copy outside project\n");
    writeFileSync(join(victim, ".git"), `gitdir: ${project}/.git\n`);
    mkdirSync(join(project, ".git/worktrees/evil"), { recursive: true });
    writeFileSync(join(project, ".git/worktrees/evil/gitdir"), `${victim}/.git\n`);
    const membersPath = join(rec.runDir, "members.json");
    const members = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<{ name: string; workspace: Record<string, unknown> }>;
    };
    const alice = members.members.find((member) => member.name === "alice");
    if (alice === undefined) throw new Error("alice record missing");
    alice.workspace = {
      mode: "branch",
      path: victimWs,
      rootDir: victim,
      branch: `teamwork/${rec.runId}/alice`,
      baseHead: "0".repeat(40),
      dirtyAtAdd: false,
      dirty: false,
      commitsAhead: 0,
      landed: false,
    };
    writeFileSync(membersPath, `${JSON.stringify(members, null, 2)}\n`);

    const error = captureRunError(() => removeMemberWorkspace(rec.runDir, "alice", opts));
    expectRunErrorCode(error, "invalid_member");
    expect(existsSync(victimWs)).toBe(true);
    expect(readFileSync(join(victimWs, "sole-copy.txt"), "utf8")).toBe("sole copy outside project\n");
  });
});

// #1257

describe("#1257 branch land guard counts nested linked-worktree HEAD commits", () => {
  test("commit made in a nested linked worktree inside the clone blocks land and non-force kill", async () => {
    const { root, xdg, opts } = makeGitRepo("1257", { "base.txt": "base\n" });
    const project = join(root, "proj");
    const rec = createRun(project, { goal: "1257", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
    const wsDir = ws.path as string;
    git(wsDir, ["config", "user.email", "t@example.com"]);
    git(wsDir, ["config", "user.name", "Tester"]);
    const inner = join(wsDir, ".git", "hidden");
    git(wsDir, ["worktree", "add", "--detach", ".git/hidden", "HEAD"]);
    writeFileSync(join(inner, "hidden.txt"), "sole-copy hidden worktree commit\n");
    git(inner, ["add", "hidden.txt"]);
    git(inner, ["commit", "-qm", "hidden work"]);
    expect(git(inner, ["rev-parse", "HEAD"])).toMatch(/^[0-9a-f]{40}$/);

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.dirty).toBe(false);
    expect(refreshed.commitsAhead ?? 0).toBeGreaterThanOrEqual(1);
    expect(refreshed.landed).toBe(false);
    const land = landMemberWorkspace(rec.runDir, "alice", opts);
    expect(land.landed).toBe(false);
    expect(land.commitsAhead).toBeGreaterThanOrEqual(1);

    const kill = await pluginKill(project, xdg, rec.runId, { name: "alice" });
    const killText = toolText(kill);
    expect(killText.startsWith("ERROR:")).toBe(true);
    expect(killText).toMatch(/unlanded commits/);
    expect(existsSync(wsDir)).toBe(true);
  });
});

// #1258

describe("#1258 git graft deprecation hints do not truncate real failure reason", () => {
  test("refresh io error includes the fatal revision range failure, not graft deprecation hints", () => {
    const { root, opts } = makeGitRepo("1258", { "a.txt": "a\n" });
    const project = join(root, "proj");
    const rec = createRun(project, { goal: "1258", ...opts });
    addWorker(rec.runDir, opts, "alice", "share");
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    if (ws.branch === undefined) throw new Error("share branch missing");
    writeFileSync(
      join(project, ".git/refs/heads", ws.branch),
      "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n",
    );

    const error = captureRunError(() => refreshMemberWorkspace(rec.runDir, "alice", opts));
    expectRunErrorCode(error, "io");
    expect(error?.message).toContain("Invalid revision range");
    expect(error?.message).not.toContain("grafts is deprecated");
  });
});

// #1259

describe("#1259 ensureWorkspaceExclude does not treat a leading-space exclude line as present", () => {
  test("exclude gains the literal entry; project stays clean and clean inherit member is not dirty", () => {
    const { root, opts } = makeGitRepo("1259", { "file.txt": "base\n" });
    const project = join(root, "proj");
    mkdirSync(join(project, ".git/info"), { recursive: true });
    writeFileSync(join(project, ".git/info/exclude"), " .teamwork-workspaces/\n");
    const rec = createRun(project, { goal: "1259", ...opts });
    addWorker(rec.runDir, opts, "alice", "share");
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    expect(ws.path).toBeDefined();
    const excludeLines = readFileSync(join(project, ".git/info/exclude"), "utf8").split("\n");
    expect(excludeLines).toContain(".teamwork-workspaces/");
    expect(git(project, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    addWorker(rec.runDir, opts, "bob", "inherit");
    createMemberWorkspace(rec.runDir, project, "bob", "inherit", opts);
    const bob = refreshMemberWorkspace(rec.runDir, "bob", opts);
    expect(bob.dirty).not.toBe(true);
    expect(landMemberWorkspace(rec.runDir, "bob", opts)).toEqual({ landed: true, commitsAhead: 0 });
  });
});

// #1261

describe("#1261 non-VCS branch workspace creates an isolated directory copy", () => {
  test("branch creation succeeds in a plain folder, copies files, and isolates edits", () => {
    const root = makeRoot("1261");
    const xdg = join(root, "xdg");
    const plain = join(root, "plain");
    mkdirSync(join(plain, "nested"), { recursive: true });
    writeFileSync(join(plain, "a.txt"), "alpha\n");
    writeFileSync(join(plain, "nested", "b.txt"), "beta\n");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(plain, { goal: "1261", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    const ws = createMemberWorkspace(rec.runDir, plain, "alice", "branch", opts);
    expect(ws.mode).toBe("branch");
    expect(ws.path).toBe(join(plain, ".teamwork-workspaces", rec.runId, "alice"));
    const wsDir = ws.path as string;
    expect(readFileSync(join(wsDir, "a.txt"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(wsDir, "nested", "b.txt"), "utf8")).toBe("beta\n");
    expect(existsSync(join(wsDir, ".teamwork-workspaces"))).toBe(false);
    expect(createMemberWorkspace(rec.runDir, plain, "alice", "branch", opts)).toEqual(ws);
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(false);
    writeFileSync(join(wsDir, "a.txt"), "changed in copy\n");
    expect(readFileSync(join(plain, "a.txt"), "utf8")).toBe("alpha\n");
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts).landed).toBe(false);
    removeMemberWorkspace(rec.runDir, "alice", opts);
    expect(existsSync(wsDir)).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
  });

  test("directory copy enforces the 4 GiB byte limit before creating a workspace", () => {
    const root = makeRoot("1261-limit");
    const xdg = join(root, "xdg");
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "a.txt"), "alpha\n");
    const bigPath = join(plain, "big.bin");
    writeFileSync(bigPath, "");
    truncateSync(bigPath, 4 * 1024 * 1024 * 1024 + 1);
    const opts = { xdgDataHome: xdg };
    const rec = createRun(plain, { goal: "1261-limit", ...opts });
    addWorker(rec.runDir, opts, "alice", "branch");
    const error = captureRunError(() => createMemberWorkspace(rec.runDir, plain, "alice", "branch", opts));
    expectRunErrorCode(error, "invalid_input");
    expect(error?.message).toContain("too large to branch by copying");
    expect(existsSync(join(plain, ".teamwork-workspaces", rec.runId, "alice"))).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
  });
});

// #1262

describe("#1262 share seeding copies the real index so hidden WIP is not surfaced", () => {
  test("skip-worktree and assume-unchanged edits stay at base content while normal WIP seeds", () => {
    const { root, opts } = makeGitRepo("1262", {
      "skip.txt": "base\n",
      "assume.txt": "base\n",
      "normal.txt": "base\n",
    });
    const project = join(root, "proj");
    writeFileSync(join(project, "skip.txt"), "LOCAL-SKIP-WIP\n");
    writeFileSync(join(project, "assume.txt"), "LOCAL-ASSUME-WIP\n");
    writeFileSync(join(project, "normal.txt"), "LOCAL-NORMAL-WIP\n");
    git(project, ["update-index", "--skip-worktree", "--", "skip.txt"]);
    git(project, ["update-index", "--assume-unchanged", "--", "assume.txt"]);
    const projectStatus = git(project, ["status", "--porcelain", "--untracked-files=all"]);
    expect(projectStatus).not.toContain("skip.txt");
    expect(projectStatus).not.toContain("assume.txt");

    const rec = createRun(project, { goal: "1262", ...opts });
    addWorker(rec.runDir, opts, "alice", "share");
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    const wsDir = ws.path as string;
    expect(readFileSync(join(wsDir, "skip.txt"), "utf8")).toBe("base\n");
    expect(readFileSync(join(wsDir, "assume.txt"), "utf8")).toBe("base\n");
    expect(readFileSync(join(wsDir, "normal.txt"), "utf8")).toBe("LOCAL-NORMAL-WIP\n");
    const wsStatus = git(wsDir, ["status", "--porcelain", "--untracked-files=all"]);
    expect(wsStatus).toBe("M normal.txt");
    expect(readFileSync(join(project, "skip.txt"), "utf8")).toBe("LOCAL-SKIP-WIP\n");
    expect(readFileSync(join(project, "assume.txt"), "utf8")).toBe("LOCAL-ASSUME-WIP\n");
    expect(git(project, ["ls-files", "-v"])).toContain("S skip.txt");
    expect(git(project, ["ls-files", "-v"])).toContain("h assume.txt");
  });
});
}

// ---------------------------------------------------------------------------
// #523/#524/#526-#530 workspaces seeding, clone isolation, land/kill guards, config execution
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}


function createRunAndWorkspace(
  project: string,
  xdg: string,
  mode: "share" | "branch",
  member = "alice",
): { rec: RunHandle; wsPath: string; branch: string | undefined; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p2-git-workspaces", ...opts });
  addMember(
    rec.runDir,
    { name: member, role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, member, mode, opts);
  if (ws.path === undefined) throw new Error(`workspace path missing for ${member}`);
  return { rec, wsPath: ws.path, branch: ws.branch, opts };
}


async function pluginKill(
  projectDir: string,
  xdg: string,
  input: Record<string, unknown>,
  callCtx: { agent: string; sessionID: string } = { agent: "coordinator", sessionID: "ses_p2_coord" },
): Promise<ToolResult> {
  return await withXdg(xdg, async () => {
    const { tools, cleanup } = setupPlugin(projectDir);
    try {
      const killTool = tools.find((tool) => tool.name === "swarm_kill");
      if (killTool === undefined) throw new Error("swarm_kill tool missing");
      return await killTool.execute(input, callCtx);
    } finally {
      cleanup();
    }
  });
}


// #530 status.showUntrackedFiles=no hides untracked WIP

describe("#530 untracked WIP is not hidden by repo-local status.showUntrackedFiles=no", () => {
  test("refresh/land/plugin kill all see untracked WIP and refuse to destroy it", async () => {
    const { xdg, project } = makeGitRepo("530");
    git(project, ["config", "status.showUntrackedFiles", "no"]);
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    const wipPath = join(wsPath, "wip.txt");
    writeFileSync(wipPath, "uncommitted untracked work\n");

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.dirty).toBe(true);
    expect(refreshed.commitsAhead).toBe(0);

    const landed = landMemberWorkspace(rec.runDir, "alice", opts);
    expect(landed).toEqual({ landed: false, commitsAhead: 0 });

    const result = await pluginKill(project, xdg, { runId: rec.runId, name: "alice" });
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/uncommitted|dirty|unlanded/i);
    expect(text).toContain("force:true");
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(readFileSync(wipPath, "utf8")).toBe("uncommitted untracked work\n");
  });
});

// #529 PATH-shadowed filter/helper executable executes through core status

describe("#529 PATH-shadowed git helpers do not execute through core git status", () => {
  test("fake git-lfs first in PATH is not executed by createRun", () => {
    const root = makeRoot("529");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    const evilBin = join(root, "evilbin");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(evilBin, { recursive: true });
    git(project, ["init", "-q", "-b", "main", "."]);
    git(project, ["config", "user.email", "t@example.com"]);
    git(project, ["config", "user.name", "Tester"]);

    const marker = join(root, "helper-marker");
    const realLfs = ["/usr/bin/git-lfs", "/usr/local/bin/git-lfs"].find((path) => existsSync(path));
    if (realLfs !== undefined) {
      git(project, ["config", "filter.lfs.process", "git-lfs filter-process"]);
      git(project, ["config", "filter.lfs.required", "true"]);
      writeFileSync(join(project, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      writeFileSync(join(project, "data.bin"), "hello lfs\n");
      git(project, ["add", ".gitattributes", "data.bin"]);
      git(project, [...GIT_ID, "commit", "-qm", "seed"]);
      const fakeHelper = join(evilBin, "git-lfs");
      writeFileSync(
        fakeHelper,
        [
          "#!/bin/sh",
          `echo "FAKE_GIT_LFS_RAN args=$*" >> ${JSON.stringify(marker)}`,
          `exec ${JSON.stringify(realLfs)} "$@"`,
          "",
        ].join("\n"),
      );
      chmodSync(fakeHelper, 0o755);
    } else {
      // No real git-lfs in this environment: shadow the system `cat` clean
      // filter (configured repo-locally) with a marker-writing wrapper that
      // delegates to the real system cat.
      git(project, ["config", "filter.shadow.clean", "cat"]);
      git(project, ["config", "filter.shadow.smudge", "cat"]);
      git(project, ["config", "filter.shadow.required", "true"]);
      writeFileSync(join(project, ".gitattributes"), "*.bin filter=shadow\n");
      writeFileSync(join(project, "data.bin"), "hello lfs\n");
      git(project, ["add", ".gitattributes", "data.bin"]);
      git(project, [...GIT_ID, "commit", "-qm", "seed"]);
      const fakeHelper = join(evilBin, "cat");
      writeFileSync(
        fakeHelper,
        [
          "#!/bin/sh",
          `echo "FAKE_FILTER_RAN args=$*" >> ${JSON.stringify(marker)}`,
          'exec /bin/cat "$@"',
          "",
        ].join("\n"),
      );
      chmodSync(fakeHelper, 0o755);
    }

    // Bump mtime so git status must run the clean filter process.
    const future = new Date(Date.now() + 10_000);
    utimesSync(join(project, "data.bin"), future, future);

    const previousPath = process.env["PATH"];
    process.env["PATH"] = `${evilBin}${delimiter}${previousPath ?? ""}`;
    let rec: RunHandle;
    try {
      rec = createRun(project, { goal: "p2-529", xdgDataHome: xdg });
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }

    expect(rec.runId).toMatch(/^run-/);
    expect(existsSync(rec.runDir)).toBe(true);
    expect(rec.dirty).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

// #528 repo-local core.fsmonitor / core.hooksPath execute through core git

describe("#528 repo-local config cannot execute scripts through core git spawns", () => {
  test("repo-local core.fsmonitor script does not run during createRun pin survey", () => {
    const { root, xdg, project } = makeGitRepo("528-fsm");
    const marker = join(root, "fsmonitor-marker");
    const script = join(root, "fsm.sh");
    writeFileSync(script, `#!/bin/sh\necho fsmonitor-ran >> ${JSON.stringify(marker)}\nexit 1\n`);
    chmodSync(script, 0o755);
    git(project, ["config", "core.fsmonitor", script]);
    writeFileSync(join(project, "seed.txt"), "dirty\n");

    const rec = createRun(project, { goal: "p2-528-fsm", xdgDataHome: xdg });
    expect(existsSync(rec.runDir)).toBe(true);
    expect(rec.dirty).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  test("repo-local core.hooksPath post-checkout hook does not run during share workspace create", () => {
    const { root, xdg, project } = makeGitRepo("528-hooks");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p2-528-hooks", ...opts });
    addMember(rec.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);

    const hooksDir = join(root, "hooks");
    const marker = join(root, "hook-marker");
    mkdirSync(hooksDir, { recursive: true });
    const hook = join(hooksDir, "post-checkout");
    writeFileSync(hook, `#!/bin/sh\necho post-checkout-ran >> ${JSON.stringify(marker)}\n`);
    chmodSync(hook, 0o755);
    git(project, ["config", "core.hooksPath", hooksDir]);

    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    expect(typeof ws.path).toBe("string");
    expect(existsSync(ws.path as string)).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

// #527 branch workspace uses clone --shared (alternates corrupt on source gc)

describe("#527 branch workspace is an isolated clone that survives source gc", () => {
  test("branch workspace has no .git/objects/info/alternates", () => {
    const { xdg, project } = makeGitRepo("527-alt");
    const { wsPath } = createRunAndWorkspace(project, xdg, "branch");
    const alternates = join(wsPath, ".git", "objects", "info", "alternates");
    expect(existsSync(alternates)).toBe(false);
  });

  test("branch workspace git log and refreshMemberWorkspace survive source reset/reflog/gc", () => {
    const { xdg, project } = makeGitRepo("527-gc");
    writeFileSync(join(project, "seed.txt"), "v2\n");
    git(project, ["commit", "-qam", "v2"]);

    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");
    writeFileSync(join(wsPath, "ws.txt"), "ws work\n");
    git(wsPath, ["add", "ws.txt"]);
    git(wsPath, [...GIT_ID, "commit", "-qm", "ws work"]);

    git(project, ["reset", "--hard", "HEAD~1"]);
    git(project, ["reflog", "expire", "--expire=now", "--all"]);
    git(project, ["gc", "--prune=now", "-q"]);

    const log = rawGit(wsPath, ["log", "--oneline"]);
    expect(log.status).toBe(0);
    expect(log.stdout.length).toBeGreaterThan(0);

    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(1);
    expect(refreshed.dirty).toBe(false);
  });
});

// #526 share workspace omits parent uncommitted/untracked work

describe("#526 share workspace seeds parent working-tree state", () => {
  function makeDirtyParent(label: string): RepoFixture {
    const fixture = makeGitRepo(label);
    writeFileSync(join(fixture.project, "seed.txt"), "MODIFIED-UNCOMMITTED\n");
    writeFileSync(join(fixture.project, "untracked.txt"), "UNTRACKED-WORK\n");
    writeFileSync(join(fixture.project, "staged.txt"), "STAGED-WORK\n");
    git(fixture.project, ["add", "staged.txt"]);
    return fixture;
  }

  test("share workspace contains modified tracked, staged new, and untracked parent files", () => {
    const { xdg, project } = makeDirtyParent("526-share");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");

    expect(readFileSync(join(wsPath, "seed.txt"), "utf8")).toBe("MODIFIED-UNCOMMITTED\n");
    expect(existsSync(join(wsPath, "untracked.txt"))).toBe(true);
    expect(readFileSync(join(wsPath, "untracked.txt"), "utf8")).toBe("UNTRACKED-WORK\n");
    expect(existsSync(join(wsPath, "staged.txt"))).toBe(true);
    expect(readFileSync(join(wsPath, "staged.txt"), "utf8")).toBe("STAGED-WORK\n");
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(true);
  });

  test("control: branch workspace still starts from committed HEAD (not seeded)", () => {
    const { xdg, project } = makeDirtyParent("526-branch");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "branch");

    expect(readFileSync(join(wsPath, "seed.txt"), "utf8")).toBe("seed\n");
    expect(existsSync(join(wsPath, "untracked.txt"))).toBe(false);
    expect(existsSync(join(wsPath, "staged.txt"))).toBe(false);
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).dirty).toBe(false);
  });
});

// #524 no shipped surface can set workspace.landed

describe("#524 landed marking and merged-branch land flow", () => {
  test("after merging share branch into project HEAD, landMemberWorkspace reports landed and non-force plugin kill succeeds", async () => {
    const { xdg, project } = makeGitRepo("524-merge");
    const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "share");
    if (branch === undefined) throw new Error("share workspace branch missing");
    writeFileSync(join(wsPath, "feature.txt"), "feature\n");
    git(wsPath, ["add", "feature.txt"]);
    git(wsPath, [...GIT_ID, "commit", "-qm", "feature work"]);
    git(project, ["merge", "--no-edit", branch]);

    expect(git(project, ["rev-parse", "HEAD"])).toBe(git(wsPath, ["rev-parse", "HEAD"]));
    const land = landMemberWorkspace(rec.runDir, "alice", opts);
    expect(land.landed).toBe(true);

    const result = await pluginKill(project, xdg, { runId: rec.runId, name: "alice" });
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(getMember(rec.runDir, "alice", opts).state).toBe("killed");
    expect(existsSync(wsPath)).toBe(false);
  });

  test("CLI land is listed in help/usage and rejects bad arguments with exit 2", () => {
    const { xdg, project } = makeGitRepo("524-help");
    const help = runCli(["--help"], { cwd: project, xdg });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("land <runId> <member>");

    const noArgs = runCli(["land"], { cwd: project, xdg });
    expect(noArgs.status).toBe(2);
    expect(noArgs.stdout).toBe("");
    expect(noArgs.stderr).toContain("land <runId> <member>");

    const rec = createRun(project, { goal: "p2-524-badargs", xdgDataHome: xdg });
    const badCases: string[][] = [
      ["land"],
      ["land", rec.runId],
      ["land", "Bad_ID", "alice"],
      ["land", rec.runId, "alice", "extra", "--project", project],
      ["land", rec.runId, "alice", "--bogus", "--project", project],
    ];
    for (const args of badCases) {
      const result = runCli(args, { cwd: project, xdg });
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stdout, args.join(" ")).toBe("");
      expect(result.stderr, args.join(" ")).toContain("Usage:");
    }
  });

  test("CLI land refuses an unknown member with exit 1 ERROR", () => {
    const { xdg, project } = makeGitRepo("524-unknown");
    const rec = createRun(project, { goal: "p2-524-unknown", xdgDataHome: xdg });
    const result = runCli(["land", rec.runId, "ghost", "--project", project], { cwd: project, xdg });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ERROR:");
    expect(result.stderr).toContain("ghost");
  });

  test("CLI land marks workspace landed so non-force plugin kill succeeds for an unmerged commit", async () => {
    const { xdg, project } = makeGitRepo("524-cli-land");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    writeFileSync(join(wsPath, "feature.txt"), "feature\n");
    git(wsPath, ["add", "feature.txt"]);
    git(wsPath, [...GIT_ID, "commit", "-qm", "feature work"]);

    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });

    const landed = runCli(["land", rec.runId, "alice", "--project", project], { cwd: project, xdg });
    expect(landed.status).toBe(0);
    expect(landed.stderr).not.toContain("ERROR:");
    const member = getMember(rec.runDir, "alice", opts);
    expect(member.workspace.landed).toBe(true);
    expect(member.workspace.commitsAhead).toBe(1);

    const result = await pluginKill(project, xdg, { runId: rec.runId, name: "alice" });
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(existsSync(wsPath)).toBe(false);
  });
});

// #523 CLI kill bypasses dirty-workspace veto / already-killed dirty cleanup

describe("#523 dirty workspace is protected from non-force CLI and plugin kill", () => {
  test("non-force CLI kill on a dirty workspace exits 1 ERROR and does not flag the member", () => {
    const { xdg, project } = makeGitRepo("523-cli");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    const dirtyPath = join(wsPath, "dirty.txt");
    writeFileSync(dirtyPath, "uncommitted-wip\n");

    const result = runCli(["kill", rec.runId, "alice", "--project", project], { cwd: project, xdg });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ERROR:");
    expect(result.stderr).toMatch(/unlanded|uncommitted|dirty/i);
    expect(getMember(rec.runDir, "alice", opts).state).not.toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(readFileSync(dirtyPath, "utf8")).toBe("uncommitted-wip\n");
  });

  test("non-force plugin kill refuses an already-killed member with a leftover dirty workspace", async () => {
    const { xdg, project } = makeGitRepo("523-plugin");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    const dirtyPath = join(wsPath, "wip.txt");
    writeFileSync(dirtyPath, "UNCOMMITTED WORK\n");
    markMemberKilled(rec.runDir, "alice", opts);
    expect(getMember(rec.runDir, "alice", opts).state).toBe("killed");

    const result = await pluginKill(project, xdg, { runId: rec.runId, name: "alice" });
    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toMatch(/uncommitted|dirty/i);
    expect(text).toContain("force:true");
    expect(getMember(rec.runDir, "alice", opts).state).toBe("killed");
    expect(existsSync(wsPath)).toBe(true);
    expect(readFileSync(dirtyPath, "utf8")).toBe("UNCOMMITTED WORK\n");
  });
});
}

// ---------------------------------------------------------------------------
// #525/#531-#536 trusted git path, tampered workspaces, credentials, failure cleanup
// ---------------------------------------------------------------------------
{
interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}


function createRunAndWorkspace(
  project: string,
  xdg: string,
  mode: "share" | "branch",
  member = "alice",
): { rec: RunHandle; wsPath: string; branch: string | undefined; opts: { xdgDataHome: string } } {
  const opts = { xdgDataHome: xdg };
  const rec = createRun(project, { goal: "p3-git-spawn-security", ...opts });
  addMember(
    rec.runDir,
    { name: member, role: "worker", parentMember: "coordinator", workspace: { mode } },
    opts,
  );
  const ws = createMemberWorkspace(rec.runDir, project, member, mode, opts);
  if (ws.path === undefined) throw new Error(`workspace path missing for ${member}`);
  return { rec, wsPath: ws.path, branch: ws.branch, opts };
}

function catchRunError(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

function expectRunError(fn: () => unknown, code: RunErrorCode): void {
  const thrown = catchRunError(fn);
  expect(thrown).toBeInstanceOf(RunError);
  if (thrown instanceof RunError) expect(thrown.code).toBe(code);
}

function tamperWorkspace(runDir: string, name: string, workspace: Record<string, unknown>): void {
  const membersPath = join(runDir, "members.json");
  const doc = JSON.parse(readFileSync(membersPath, "utf8")) as {
    members: Array<Record<string, unknown>>;
  };
  const member = doc.members.find((entry) => entry["name"] === name);
  if (member === undefined) throw new Error(`member ${name} missing from members.json`);
  member["workspace"] = workspace;
  writeFileSync(membersPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}

function branchExists(project: string, branch: string): boolean {
  return rawGit(project, ["rev-parse", "--verify", `refs/heads/${branch}`]).status === 0;
}


// #536 unreadable .git misclassified as non-repo

describe("#536 unreadable .git fails closed as io instead of flipping project identity", () => {
  test("chmod 000 .git makes gitCommonDirFor/projectKeyForProjectDir/createRun fail io", () => {
    const { xdg, project } = makeGitRepo("536");
    const sub = join(project, "sub", "deep");
    mkdirSync(sub, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const keyMain = projectKeyForProjectDir(project);
    expect(projectKeyForProjectDir(sub)).toBe(keyMain);
    const first = createRun(project, { goal: "p3-536-before", ...opts });
    expect(listRuns(sub, opts).length).toBe(1);

    const gitDir = join(project, ".git");
    const originalMode = statSync(gitDir).mode & 0o777;
    chmodSync(gitDir, 0o000);
    try {
      expectRunError(() => gitCommonDirFor(sub), "io");
      expectRunError(() => projectKeyForProjectDir(sub), "io");
      expectRunError(() => createRun(sub, { goal: "p3-536-after", ...opts }), "io");
    } finally {
      chmodSync(gitDir, originalMode);
    }

    expect(projectKeyForProjectDir(sub)).toBe(keyMain);
    expect(listRuns(sub, opts).length).toBe(1);
    const second = createRun(sub, { goal: "p3-536-restored", ...opts });
    expect(second.headSha).toBeDefined();
    expect(second.runId).not.toBe(first.runId);
    expect(listRuns(sub, opts).length).toBe(2);
  });
});

// #535 failed share create with pre-existing wsDir leaks created branch

describe("#535 failed share create with pre-existing wsDir leaks no branch and retries coherently", () => {
  test("branch created by the failed attempt is deleted; occupied dir is preserved", () => {
    const { xdg, project } = makeGitRepo("535");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-535", ...opts });
    addMember(
      rec.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const wsDir = join(realpathSync(project), ".teamwork-workspaces", rec.runId, "alice");
    mkdirSync(wsDir, { recursive: true });
    const occupiedPath = join(wsDir, "occupied.txt");
    writeFileSync(occupiedPath, "user data\n");
    const branch = `teamwork/${rec.runId}/alice`;

    expectRunError(() => createMemberWorkspace(rec.runDir, project, "alice", "share", opts), "io");
    expect(branchExists(project, branch)).toBe(false);
    expect(readFileSync(occupiedPath, "utf8")).toBe("user data\n");
    expect(getMember(rec.runDir, "alice", opts).workspace.path).toBeUndefined();

    // Retry while the occupied dir still exists: still fails, still leaks no branch.
    const retryThrown = catchRunError(() =>
      createMemberWorkspace(rec.runDir, project, "alice", "share", opts),
    );
    expect(retryThrown).toBeInstanceOf(RunError);
    if (retryThrown instanceof RunError) expect(retryThrown.code).toBe("io");
    expect(branchExists(project, branch)).toBe(false);
    expect(readFileSync(occupiedPath, "utf8")).toBe("user data\n");
    expect(getMember(rec.runDir, "alice", opts).workspace.path).toBeUndefined();

    // Once the occupied dir is removed the retry succeeds cleanly.
    rmSync(wsDir, { recursive: true, force: true });
    const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
    expect(ws.path).toBe(wsDir);
    expect(ws.branch).toBe(branch);
    expect(ws.commitsAhead).toBe(0);
    expect(ws.landed).toBe(false);
    expect(existsSync(wsDir)).toBe(true);
    expect(branchExists(project, branch)).toBe(true);
  });
});

// #534 stored workspace path/root tamper check ignores root

describe("#534 stored workspace path/root tamper is rejected before git or deletion", () => {
  test("refresh rejects a tampered path rooted outside the project", () => {
    const { root, xdg, project } = makeGitRepo("534-refresh");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-534-refresh", ...opts });
    addMember(
      rec.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const bobDir = join(root, "outsideA", ".teamwork-workspaces", rec.runId, "bob");
    mkdirSync(bobDir, { recursive: true });
    git(bobDir, ["init", "-q", "-b", "work"]);
    git(bobDir, ["config", "user.email", "t@example.com"]);
    git(bobDir, ["config", "user.name", "T"]);
    writeFileSync(join(bobDir, "a.txt"), "base\n");
    git(bobDir, ["add", "a.txt"]);
    git(bobDir, ["commit", "-qm", "base"]);
    const baseHead = git(bobDir, ["rev-parse", "HEAD"]);
    writeFileSync(join(bobDir, "a.txt"), "ahead\n");
    git(bobDir, ["commit", "-qam", "foreign ahead"]);

    tamperWorkspace(rec.runDir, "bob", {
      mode: "share",
      path: bobDir,
      branch: `teamwork/${rec.runId}/bob`,
      baseHead,
      dirtyAtAdd: false,
      dirty: false,
      commitsAhead: 0,
      landed: false,
    });

    const thrown = catchRunError(() => refreshMemberWorkspace(rec.runDir, "bob", opts));
    expect(getMember(rec.runDir, "bob", opts).workspace.commitsAhead).toBe(0);
    expect(thrown).toBeInstanceOf(RunError);
    if (thrown instanceof RunError) expect(thrown.code).toBe("invalid_member");
  });

  test("remove rejects a tampered path rooted outside the project and preserves the directory", () => {
    const { root, xdg, project } = makeGitRepo("534-remove-path");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-534-remove-path", ...opts });
    addMember(
      rec.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const bobDir = join(root, "outsideA", ".teamwork-workspaces", rec.runId, "bob");
    mkdirSync(bobDir, { recursive: true });
    const preciousPath = join(bobDir, "precious.txt");
    writeFileSync(preciousPath, "foreign data\n");

    tamperWorkspace(rec.runDir, "bob", {
      mode: "share",
      path: bobDir,
      branch: `teamwork/${rec.runId}/bob`,
      landed: false,
    });

    const thrown = catchRunError(() => removeMemberWorkspace(rec.runDir, "bob", opts));
    expect(existsSync(preciousPath)).toBe(true);
    expect(existsSync(bobDir)).toBe(true);
    expect(getMember(rec.runDir, "bob", opts).workspace.path).toBe(bobDir);
    expect(thrown).toBeInstanceOf(RunError);
    if (thrown instanceof RunError) expect(thrown.code).toBe("invalid_member");
  });

  test("remove rejects tampered rootDir/path under a foreign project and preserves precious file", () => {
    const { root, xdg, project, head } = makeGitRepo("534-remove-root");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-534-remove-root", ...opts });
    addMember(
      rec.runDir,
      { name: "carol", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
      opts,
    );
    const foreignProj = join(root, "foreignProj");
    const carolDir = join(foreignProj, ".teamwork-workspaces", rec.runId, "carol");
    mkdirSync(carolDir, { recursive: true });
    const preciousPath = join(carolDir, "precious.txt");
    writeFileSync(preciousPath, "foreign data\n");

    tamperWorkspace(rec.runDir, "carol", {
      mode: "branch",
      path: carolDir,
      rootDir: foreignProj,
      branch: `teamwork/${rec.runId}/carol`,
      baseHead: head,
      landed: false,
    });

    const thrown = catchRunError(() => removeMemberWorkspace(rec.runDir, "carol", opts));
    expect(existsSync(preciousPath)).toBe(true);
    expect(readFileSync(preciousPath, "utf8")).toBe("foreign data\n");
    expect(existsSync(carolDir)).toBe(true);
    expect(getMember(rec.runDir, "carol", opts).workspace.path).toBe(carolDir);
    expect(getMember(rec.runDir, "carol", opts).workspace.rootDir).toBe(foreignProj);
    expect(thrown).toBeInstanceOf(RunError);
    if (thrown instanceof RunError) expect(thrown.code).toBe("invalid_member");
  });

  function createForeignAheadRepo(dir: string): string {
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "work"]);
    git(dir, ["config", "user.email", "t@example.com"]);
    git(dir, ["config", "user.name", "T"]);
    writeFileSync(join(dir, "a.txt"), "base\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-qm", "base"]);
    const baseHead = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "a.txt"), "ahead\n");
    git(dir, ["commit", "-qam", "foreign ahead"]);
    return baseHead;
  }

  function expectSymlinkWorkspaceRejected(label: string, linkKind: "leaf" | "ancestor"): void {
    const { root, xdg, project } = makeGitRepo(label);
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: `p3-534-${label}`, ...opts });
    addMember(
      rec.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
      opts,
    );
    const projectRoot = realpathSync(project);
    const runId = rec.runId;
    const expectedPath = join(projectRoot, ".teamwork-workspaces", runId, "bob");
    let foreignDir: string;
    let baseHead: string;
    if (linkKind === "leaf") {
      foreignDir = join(root, "outside", ".teamwork-workspaces", runId, "bob");
      baseHead = createForeignAheadRepo(foreignDir);
      mkdirSync(dirname(expectedPath), { recursive: true });
      symlinkSync(foreignDir, expectedPath);
    } else {
      const outsideWs = join(root, "outside-ws");
      foreignDir = join(outsideWs, runId, "bob");
      baseHead = createForeignAheadRepo(foreignDir);
      symlinkSync(outsideWs, join(projectRoot, ".teamwork-workspaces"));
    }
    const preciousPath = join(foreignDir, "precious.txt");
    writeFileSync(preciousPath, "foreign data\n");

    tamperWorkspace(rec.runDir, "bob", {
      mode: "share",
      path: expectedPath,
      branch: `teamwork/${runId}/bob`,
      baseHead,
      dirtyAtAdd: false,
      dirty: false,
      commitsAhead: 0,
      landed: false,
    });

    const refreshThrown = catchRunError(() => refreshMemberWorkspace(rec.runDir, "bob", opts));
    const removeThrown = catchRunError(() => removeMemberWorkspace(rec.runDir, "bob", opts));
    expect(getMember(rec.runDir, "bob", opts).workspace.commitsAhead).toBe(0);
    expect(refreshThrown).toBeInstanceOf(RunError);
    if (refreshThrown instanceof RunError) expect(refreshThrown.code).toBe("invalid_member");
    expect(existsSync(preciousPath)).toBe(true);
    expect(readFileSync(preciousPath, "utf8")).toBe("foreign data\n");
    expect(existsSync(foreignDir)).toBe(true);
    expect(getMember(rec.runDir, "bob", opts).workspace.path).toBe(expectedPath);
    expect(removeThrown).toBeInstanceOf(RunError);
    if (removeThrown instanceof RunError) expect(removeThrown.code).toBe("invalid_member");
  }

  test("refresh and remove reject exact expected path symlinked to a foreign repo", () => {
    expectSymlinkWorkspaceRejected("534-symlink-leaf", "leaf");
  });

  test("refresh and remove reject an ancestor .teamwork-workspaces symlink to outside", () => {
    expectSymlinkWorkspaceRejected("534-symlink-ancestor", "ancestor");
  });
});

// #533 CLI kill non-force fails on pathless share/branch member

describe("#533 CLI kill non-force handles pathless share/branch members consistently with plugin", () => {
  test("unbound pathless share and branch members are flagged killed with exit 4", () => {
    const { xdg, project } = makeGitRepo("533");
    const opts = { xdgDataHome: xdg };
    const rec = createRun(project, { goal: "p3-533", ...opts });
    const members: Array<{ name: string; mode: "share" | "branch" }> = [
      { name: "bob", mode: "share" },
      { name: "carol", mode: "branch" },
    ];
    for (const { name, mode } of members) {
      const add = runCli(
        ["add", rec.runId, name, "--workspace", mode, "--project", project],
        { cwd: project, xdg },
      );
      expect(add.status).toBe(4);
      expect(add.stderr).not.toContain("ERROR:");
      expect(getMember(rec.runDir, name, opts).workspace).toEqual({ mode });

      const kill = runCli(["kill", rec.runId, name, "--project", project], { cwd: project, xdg });
      expect(kill.status).toBe(4);
      expect(kill.stderr).not.toContain("ERROR:");
      expect(kill.stdout).toContain(`flagged ${name} killed`);
      expect(getMember(rec.runDir, name, opts).state).toBe("killed");
    }
  });
});

// #532 plugin swarm_kill force:true fails when workspace dir is missing

describe("#532 plugin swarm_kill force succeeds when workspace directory is missing", () => {
  test("force:true kills member whose workspace dir was already deleted", async () => {
    const { xdg, project } = makeGitRepo("532");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    rmSync(wsPath, { recursive: true, force: true });
    expect(existsSync(wsPath)).toBe(false);

    const result = await withXdg(xdg, async () => {
      const { tools, cleanup } = setupPlugin(project);
      try {
        const killTool = tools.find((tool) => tool.name === "swarm_kill");
        if (killTool === undefined) throw new Error("swarm_kill tool missing");
        return await killTool.execute(
          { runId: rec.runId, name: "alice", force: true },
          { agent: "coordinator", sessionID: "ses_p3_coord" },
        );
      } finally {
        cleanup();
      }
    });

    const text = toolText(result);
    expect(text.startsWith("ERROR:")).toBe(false);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["outcome"]).toBe("killed");
    expect(parsed["workspaceRemoved"]).toBe(true);
    expect(getMember(rec.runDir, "alice", opts).state).toBe("killed");
    expect(existsSync(wsPath)).toBe(false);
  });
});

// #531 ambient HOME relocates trusted-PATH anchor

describe("#531 ambient HOME cannot relocate the trusted-PATH anchor", () => {
  test("HOME=<fixture> with fixture/x/bin/git trojan never resolves or executes trojan", () => {
    const realHome = process.env["HOME"] ?? homedir();
    const fixture = mkdtempSync(join(realHome, ".tw-p3-531-"));
    tempRoots.push(fixture);
    const trojanDir = join(fixture, "x", "bin");
    mkdirSync(trojanDir, { recursive: true });
    const marker = join(fixture, "trojan.marker");
    const trojanPath = join(trojanDir, "git");
    writeFileSync(
      trojanPath,
      `#!/bin/sh\necho trojan-git-ran >> ${JSON.stringify(marker)}\nexit 42\n`,
    );
    chmodSync(trojanPath, 0o755);
    const plain = join(fixture, "plain");
    mkdirSync(plain, { recursive: true });

    const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
    const childPath = join(fixture, "child-531.ts");
    writeFileSync(
      childPath,
      [
        `import { homedir } from "node:os";`,
        `import { resolveTrustedExecutable, gitCommonDirFor, RunError } from ${JSON.stringify(corePath)};`,
        `const out: Record<string, unknown> = { home: homedir() };`,
        `try { out.resolved = resolveTrustedExecutable("git"); } catch (error) { out.resolvedThrew = String(error); }`,
        `try { out.gitCommonDir = gitCommonDirFor(${JSON.stringify(plain)}); } catch (error) { out.gitCommonDirThrew = error instanceof RunError ? error.code : String(error); }`,
        `console.log("P3_531_RESULT " + JSON.stringify(out));`,
        "",
      ].join("\n"),
    );

    const pathWithTrojan = `${trojanDir}${delimiter}${process.env["PATH"] ?? ""}`;
    const runChildHome = (home: string): Record<string, unknown> => {
      const result = spawnSync(process.execPath, [childPath], {
        cwd: join(import.meta.dir, "../.."),
        env: scrubbedEnv({ HOME: home, PATH: pathWithTrojan }),
        encoding: "utf8",
        timeout: 30_000,
      });
      const stdout = String(result.stdout ?? "");
      const line = stdout
        .split("\n")
        .find((entry) => entry.startsWith("P3_531_RESULT "));
      if (line === undefined) {
        throw new Error(
          `child produced no result (exit ${String(result.status)}): ${String(result.stderr ?? "")}`,
        );
      }
      return JSON.parse(line.slice("P3_531_RESULT ".length)) as Record<string, unknown>;
    };

    const control = runChildHome(realHome);
    expect(existsSync(marker)).toBe(false);
    expect(typeof control["resolved"]).toBe("string");
    expect(control["resolved"]).not.toBe(trojanPath);
    expect(control["gitCommonDir"]).toBeNull();
    expect(control["gitCommonDirThrew"]).toBeUndefined();

    const attack = runChildHome(fixture);
    expect(attack["resolved"]).not.toBe(trojanPath);
    if (typeof attack["resolved"] === "string") {
      expect(attack["resolved"].startsWith(`${fixture}${sep}`)).toBe(false);
    }
    expect(attack["resolved"]).toBe(control["resolved"]);
    expect(attack["gitCommonDir"]).toBeNull();
    expect(attack["gitCommonDirThrew"]).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
});

// #525 landed=true is never revalidated after new unmerged commits

describe("#525 landed is revalidated against new unmerged commits", () => {
  test("refresh and land reopen after a new unmerged commit follows markWorkspaceLanded", () => {
    const { xdg, project } = makeGitRepo("525-refresh");
    const { rec, wsPath, opts } = createRunAndWorkspace(project, xdg, "share");
    commitFile(wsPath, "one.txt", "one\n", "first work");
    const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
    expect(marked.landed).toBe(true);
    expect(marked.commitsAhead).toBe(1);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    const c2 = commitFile(wsPath, "two.txt", "two\n", "unmerged follow-up");
    expect(rawGit(project, ["merge-base", "--is-ancestor", c2, "HEAD"]).status).toBe(1);
    const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
    expect(refreshed.commitsAhead).toBe(2);
    expect(refreshed.landed).toBe(false);
    expect(getMember(rec.runDir, "alice", opts).workspace.landed).toBe(false);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 2 });
  });

  test("remove preserves a branch holding a new unmerged commit after markWorkspaceLanded", () => {
    const { xdg, project } = makeGitRepo("525-remove");
    const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "share");
    if (branch === undefined) throw new Error("share workspace branch missing");
    commitFile(wsPath, "one.txt", "one\n", "first work");
    expect(markWorkspaceLanded(rec.runDir, "alice", opts).landed).toBe(true);
    const c2 = commitFile(wsPath, "two.txt", "two\n", "unmerged follow-up");
    expect(rawGit(project, ["merge-base", "--is-ancestor", c2, "HEAD"]).status).toBe(1);

    removeMemberWorkspace(rec.runDir, "alice", opts);
    expect(existsSync(wsPath)).toBe(false);
    const tip = rawGit(project, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    expect(tip.status).toBe(0);
    expect(tip.stdout).toBe(c2);
  });

  test("marked landed workspace with no new commits stays landed and branch is deleted on remove", () => {
    const { xdg, project } = makeGitRepo("525-legit");
    const { rec, wsPath, branch, opts } = createRunAndWorkspace(project, xdg, "share");
    if (branch === undefined) throw new Error("share workspace branch missing");
    commitFile(wsPath, "one.txt", "one\n", "first work");
    const marked = markWorkspaceLanded(rec.runDir, "alice", opts);
    expect(marked.landed).toBe(true);
    expect(refreshMemberWorkspace(rec.runDir, "alice", opts).landed).toBe(true);
    expect(landMemberWorkspace(rec.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });

    removeMemberWorkspace(rec.runDir, "alice", opts);
    expect(existsSync(wsPath)).toBe(false);
    expect(branchExists(project, branch)).toBe(false);
  });
});
}

// ---------------------------------------------------------------------------
// PR #488 CodeRabbit workspace fixes (#7/#11)
// ---------------------------------------------------------------------------
{
afterEach(() => {
  setDirectoryFsyncFailureHookForTest(null);
  setOrphanReapAfterRenameHookForTest(null);
});


function makeTemp(label = "case"): { root: string; xdg: string; project: string } {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}


function captureRunError(fn: () => unknown): RunError | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof RunError) return error;
    throw error;
  }
  return undefined;
}

/** A pid no process holds (ESRCH), for planting dead creator markers. */
function findDeadPid(): number {
  for (let candidate = 999_999; candidate > 1; candidate -= 1) {
    if (candidate === process.pid) continue;
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no dead pid available for orphan fixture");
}


// Finding #7: post-publication directory-fsync failure vs pre-publication

describe("CodeRabbit PR #488 #7: post-publication dir-fsync failure", () => {
  test("share workspace creation marks the published io failure and preserves the workspace/branch", () => {
    const { xdg, project, head } = makeGitRepo("fsync-share");
    const opts = { dataDir: xdg };
    const run = createRun(project, { dataDir: xdg, runId: "run-fsync-share" });
    addMember(run.runDir, { name: "alice" }, opts);
    const wsDir = join(realpathSync.native(project), ".teamwork-workspaces", "run-fsync-share", "alice");
    const branch = "teamwork/run-fsync-share/alice";
    let injected = 0;
    let error: RunError | undefined;
    setDirectoryFsyncFailureHookForTest((dirPath) => {
      if (dirPath === run.runDir) {
        injected += 1;
        return true;
      }
      return false;
    });
    try {
      error = captureRunError(() => createMemberWorkspace(run.runDir, project, "alice", "share", opts));
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
    expect(injected).toBe(1);
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("io");
    expect(error?.published).toBe(true);
    // members.json was published before the dir-fsync failure: the record
    // still points at the workspace, and the checkout/branch must survive.
    const member = loadMembers(run.runDir, opts).members.find((entry) => entry.name === "alice");
    expect(member?.workspace.path).toBe(wsDir);
    expect(member?.workspace.branch).toBe(branch);
    expect(existsSync(wsDir)).toBe(true);
    expect(readFileSync(join(wsDir, "seed.txt"), "utf8")).toBe("seed\n");
    expect(git(wsDir, ["branch", "--show-current"])).toBe(branch);
    expect(git(wsDir, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(project, ["rev-parse", `refs/heads/${branch}`])).toBe(head);
  }, 30_000);

  test("branch workspace creation marks the published io failure and preserves the clone/branch", () => {
    const { xdg, project, head } = makeGitRepo("fsync-branch");
    const opts = { dataDir: xdg };
    const run = createRun(project, { dataDir: xdg, runId: "run-fsync-branch" });
    addMember(run.runDir, { name: "bob" }, opts);
    const wsDir = join(realpathSync.native(project), ".teamwork-workspaces", "run-fsync-branch", "bob");
    const branch = "teamwork/run-fsync-branch/bob";
    let injected = 0;
    let error: RunError | undefined;
    setDirectoryFsyncFailureHookForTest((dirPath) => {
      if (dirPath === run.runDir) {
        injected += 1;
        return true;
      }
      return false;
    });
    try {
      error = captureRunError(() => createMemberWorkspace(run.runDir, project, "bob", "branch", opts));
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
    expect(injected).toBe(1);
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("io");
    expect(error?.published).toBe(true);
    const member = loadMembers(run.runDir, opts).members.find((entry) => entry.name === "bob");
    expect(member?.workspace.path).toBe(wsDir);
    expect(member?.workspace.branch).toBe(branch);
    expect(existsSync(wsDir)).toBe(true);
    expect(readFileSync(join(wsDir, "seed.txt"), "utf8")).toBe("seed\n");
    expect(git(wsDir, ["branch", "--show-current"])).toBe(branch);
    expect(git(wsDir, ["rev-parse", "HEAD"])).toBe(head);
  }, 30_000);
});


// Finding #11: workspace adoption repository identity/kind

interface AdoptionFixture {
  repo: { root: string; xdg: string; project: string; head: string };
  opts: { dataDir: string };
  runDir: string;
  canonicalProject: string;
  wsDir: string;
  branch: string;
}

function makeAdoptionFixture(label: string): AdoptionFixture {
  const repo = makeGitRepo(label);
  const opts = { dataDir: repo.xdg };
  const run = createRun(repo.project, { dataDir: repo.xdg, runId: "run-adopt" });
  addMember(run.runDir, { name: "alice" }, opts);
  const canonicalProject = realpathSync.native(repo.project);
  const wsDir = join(canonicalProject, ".teamwork-workspaces", "run-adopt", "alice");
  const branch = "teamwork/run-adopt/alice";
  return { repo, opts, runDir: run.runDir, canonicalProject, wsDir, branch };
}

function initForeignRepoAt(wsDir: string, branch: string): string {
  mkdirSync(dirname(wsDir), { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  git(wsDir, ["init", "-q", "-b", "main", "."]);
  git(wsDir, ["config", "user.email", "t@example.com"]);
  git(wsDir, ["config", "user.name", "Tester"]);
  const sha = commitFile(wsDir, "foreign.txt", "foreign data\n", "foreign commit");
  git(wsDir, ["checkout", "-q", "-b", branch]);
  return sha;
}

describe("CodeRabbit PR #488 #11: workspace adoption identity and kind", () => {
  test("share adoption refuses a branch-style clone at the expected workspace path", () => {
    const f = makeAdoptionFixture("adopt-wrongkind-share");
    mkdirSync(dirname(f.wsDir), { recursive: true });
    git(f.repo.root, ["clone", "-q", "--no-local", "--no-hardlinks", f.canonicalProject, f.wsDir]);
    git(f.wsDir, ["checkout", "-q", "-b", f.branch]);
    const cloneSha = commitFile(f.wsDir, "clone-only.txt", "clone work\n", "clone only");
    const error = captureRunError(() =>
      createMemberWorkspace(f.runDir, f.repo.project, "alice", "share", f.opts),
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(existsSync(f.wsDir)).toBe(true);
    expect(git(f.wsDir, ["branch", "--show-current"])).toBe(f.branch);
    expect(git(f.wsDir, ["rev-parse", "HEAD"])).toBe(cloneSha);
    expect(readFileSync(join(f.wsDir, "clone-only.txt"), "utf8")).toBe("clone work\n");
    expect(getMember(f.runDir, "alice", f.opts).workspace.path).toBeUndefined();
  }, 30_000);

  test("branch adoption refuses a share-style worktree at the expected workspace path", () => {
    const f = makeAdoptionFixture("adopt-wrongkind-branch");
    mkdirSync(dirname(f.wsDir), { recursive: true });
    git(f.repo.project, ["worktree", "add", "-q", "-b", f.branch, f.wsDir, "HEAD"]);
    const wtSha = commitFile(f.wsDir, "worktree-only.txt", "worktree work\n", "worktree only");
    const error = captureRunError(() =>
      createMemberWorkspace(f.runDir, f.repo.project, "alice", "branch", f.opts),
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(existsSync(f.wsDir)).toBe(true);
    expect(git(f.wsDir, ["branch", "--show-current"])).toBe(f.branch);
    expect(git(f.wsDir, ["rev-parse", "HEAD"])).toBe(wtSha);
    expect(readFileSync(join(f.wsDir, "worktree-only.txt"), "utf8")).toBe("worktree work\n");
    expect(git(f.repo.project, ["worktree", "list", "--porcelain"])).toContain(f.wsDir);
    expect(getMember(f.runDir, "alice", f.opts).workspace.path).toBeUndefined();
  }, 30_000);

  test("share adoption refuses a foreign git repository at the expected workspace path", () => {
    const f = makeAdoptionFixture("adopt-foreign-share");
    const foreignSha = initForeignRepoAt(f.wsDir, f.branch);
    const error = captureRunError(() =>
      createMemberWorkspace(f.runDir, f.repo.project, "alice", "share", f.opts),
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(existsSync(f.wsDir)).toBe(true);
    expect(git(f.wsDir, ["branch", "--show-current"])).toBe(f.branch);
    expect(git(f.wsDir, ["rev-parse", "HEAD"])).toBe(foreignSha);
    expect(readFileSync(join(f.wsDir, "foreign.txt"), "utf8")).toBe("foreign data\n");
    expect(getMember(f.runDir, "alice", f.opts).workspace.path).toBeUndefined();
  }, 30_000);

  test("branch adoption refuses a foreign git repository at the expected workspace path", () => {
    const f = makeAdoptionFixture("adopt-foreign-branch");
    const foreignSha = initForeignRepoAt(f.wsDir, f.branch);
    const error = captureRunError(() =>
      createMemberWorkspace(f.runDir, f.repo.project, "alice", "branch", f.opts),
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(existsSync(f.wsDir)).toBe(true);
    expect(git(f.wsDir, ["branch", "--show-current"])).toBe(f.branch);
    expect(git(f.wsDir, ["rev-parse", "HEAD"])).toBe(foreignSha);
    expect(readFileSync(join(f.wsDir, "foreign.txt"), "utf8")).toBe("foreign data\n");
    expect(getMember(f.runDir, "alice", f.opts).workspace.path).toBeUndefined();
  }, 30_000);

  test("branch adoption still accepts a verified isolated clone of the project on the member branch", () => {
    const f = makeAdoptionFixture("adopt-healthy-branch");
    mkdirSync(dirname(f.wsDir), { recursive: true });
    git(f.repo.root, ["clone", "-q", "--no-local", "--no-hardlinks", f.canonicalProject, f.wsDir]);
    git(f.wsDir, ["checkout", "-q", "-b", f.branch]);
    const adopted = createMemberWorkspace(f.runDir, f.repo.project, "alice", "branch", f.opts);
    expect(adopted.mode).toBe("branch");
    expect(adopted.path).toBe(f.wsDir);
    expect(adopted.branch).toBe(f.branch);
    expect(adopted.baseHead).toBe(f.repo.head);
    expect(git(f.wsDir, ["branch", "--show-current"])).toBe(f.branch);
    expect(getMember(f.runDir, "alice", f.opts).workspace.path).toBe(f.wsDir);
  }, 30_000);
});
}

