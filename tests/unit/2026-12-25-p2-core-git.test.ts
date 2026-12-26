import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  refreshMemberWorkspace,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Team 11 P2 core-git findings (2026-12-25):
// (A) #708: repo-local `filter.*.clean` / `filter.*.smudge` commands execute
//     arbitrary code during createRun's pin survey and during share workspace
//     seeding (temp-index `git add -A` + `read-tree -u`). Routine pin/survey/
//     workspace ops must never execute commands from the project's own
//     `.git/config` + `.gitattributes`.
// (B) #709: `git update-index --assume-unchanged` (lowercase `h `) and the
//     combined assume-unchanged + skip-worktree tag (lowercase `s `) hide
//     sole-copy WIP from the dirty survey, so refresh reports clean, land
//     reports landed, and a non-force plugin kill deletes the workspace.
// (C) #710: `shareBranchSafeToDelete` passes the unqualified branch name to
//     `git merge-base --is-ancestor`; a lightweight tag with the member
//     branch's name at baseHead (an ancestor of project HEAD) makes the
//     ambiguous ref resolve to the tag, so force kill deletes the unmerged
//     `refs/heads/<branch>` and strands the sole-copy commit.
// Harness mirrors tests/unit/2026-12-23-p2-git-workspaces.test.ts.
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
  const root = mkdtempSync(join(tmpdir(), `tw-p2-core-git-${label}-`));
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

// ---------------------------------------------------------------------------
// #708: repo-local clean/smudge filters must not execute
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #709: assume-unchanged / combined skip-worktree index flags hide WIP
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #710: ambiguous ref in share branch ancestor check deletes unlanded branch
// ---------------------------------------------------------------------------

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
