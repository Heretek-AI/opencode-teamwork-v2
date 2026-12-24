import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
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
  markWorkspaceLanded,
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
// #663 (P2 x2):
// (A) A path-present share/branch workspace record without `baseHead` must
//     fail closed (io), never report commitsAhead=0 / landed:true — unknown
//     ahead-count must not launder sole-copy branch commits into a kill
//     (cf. #525 landedHead-missing fails closed). Without baseHead the
//     ahead-count is unknowable (branch tip alone cannot count ahead), so
//     refresh/land/mark/kill-guard refuse with io and the clone survives.
// (B) createMemberWorkspace must reject a foreign-repo projectDir BEFORE any
//     git worktree/branch/exclude mutation (#534: caller checkout must be
//     the run's project or a worktree of the same repository).
// Harness mirrors tests/unit/2026-12-23-p1-git-workspaces.test.ts.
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
  const root = mkdtempSync(join(tmpdir(), `tw-p2-663-${label}-`));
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

function makeGitRepo(label: string): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  const head = initRepoAt(root, project);
  return { root, xdg, project, head };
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
});
