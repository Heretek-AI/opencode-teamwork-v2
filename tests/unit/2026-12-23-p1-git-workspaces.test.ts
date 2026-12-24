import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  type RunHandle,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// #663 (P1): branch-mode land guard counts only HEAD — detach/branch-switch
// hides sole-copy member-branch commits from refresh/land and the plugin
// kill guard. Harness mirrors tests/unit/p2-git-workspaces.test.ts.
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
  const root = mkdtempSync(join(tmpdir(), `tw-p1-663-${label}-`));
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

function makeGitRepo(label: string): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  return { root, xdg, project, head: git(project, ["rev-parse", "HEAD"]) };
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
