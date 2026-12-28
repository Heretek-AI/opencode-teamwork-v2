import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  truncateSync,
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
  removeMemberWorkspace,
  RunError,
  type RunErrorCode,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Remediation cycle 2026-12-27-r3, cluster P3 core-git:
// #1250 branch workspace clone from a project subdirectory uses raw subdir.
// #1252 sparse `**` trailing `/**` matches base file and launders deletion.
// #1253 skip-worktree/assume-unchanged symlink hashed by target content.
// #1254 nested foreign repository passes lexical containment and is mutated.
// #1255 pathless branch recovery deletes unrelated repo whose origin names project.
// #1256 forged .git file + admin gitdir bypasses worktree verification.
// #1257 branch land guard ignores nested linked-worktree HEAD pseudo-refs.
// #1258 GIT_GRAFT_FILE=/dev/null deprecation hints truncate real git error.
// #1259 ensureWorkspaceExclude treats leading-space exclude line as present.
// #1261 non-VCS branch workspace unsupported; dir copy parity.
// #1262 share seeding omits real-index copy, leaking skip-worktree/assume WIP.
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

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-core-git-${label}-`));
  tempRoots.push(root);
  return root;
}

function scrubbedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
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
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
}

function makeGitRepo(label: string, files: Record<string, string> = { "seed.txt": "seed\n" }) {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  const names = Object.keys(files);
  for (const name of names) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), files[name] as string);
  }
  git(project, ["add", ...names]);
  git(project, ["commit", "-qm", "seed"]);
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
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

function expectRunErrorCode(error: RunError | undefined, code: RunErrorCode): void {
  expect(error).toBeInstanceOf(RunError);
  expect(error?.code).toBe(code);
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

// ---------------------------------------------------------------------------
// #1250
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1252
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1253
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1254
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1255
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1256
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1257
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1258
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1259
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1261
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #1262
// ---------------------------------------------------------------------------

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
