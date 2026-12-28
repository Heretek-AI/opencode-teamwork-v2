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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  landMemberWorkspace,
  markWorkspaceLanded,
  refreshMemberWorkspace,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Remediation cycle 2026-12-27-r3, cluster P2 core-git:
// #1246 core.ignoreCase=true hides case-colliding untracked WIP from survey.
// #1247 explicit-land pin skips branch-clone extra-local-ref containment.
// #1248 fresh branch workspace counts unmerged project tags as unlanded.
// #1249 core.fileMode=false share seeding drops executable bits.
// #1251 ignored sole-copy files inside initialized submodules invisible.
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
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p2-core-git-${label}-`));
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

// ---------------------------------------------------------------------------
// #1246: core.ignoreCase=true hides case-colliding untracked WIP
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1247: explicit-land pin skips branch-clone extra-local-ref containment
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1248: fresh branch workspace counts unmerged project tags as unlanded
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1249: core.fileMode=false share seeding drops executable bits
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1251: ignored sole-copy files inside initialized submodules invisible
// ---------------------------------------------------------------------------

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
