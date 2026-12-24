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
  refreshMemberWorkspace,
  removeMemberWorkspace,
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
// #663 (P3) + #658 (P3):
// (A) Tri-state branch probes must fail closed on a BROKEN ref (rev-parse
//     exit 1 with a "warning: ignoring broken ref" on stderr), never
//     collapse it to "absent" — only a clean, silent exit 1 is absent.
// (B) The dirty-work guard (refresh -> land -> plugin kill) must veto for
//     sole-copy WIP that plain porcelain hides in a fresh member
//     workspace: ignored files (branch clone, S10) and skip-worktree
//     modifications (share worktree, S11 — invisible to `git status`).
// (C) "Dirty edits still veto a non-force kill" must hold for inherit
//     (default) members: refresh surveys the project tree (porcelain +
//     skip-worktree; ignored excluded — inherit kill deletes nothing and
//     project build outputs are ubiquitous), so land/CLI kill refuse
//     while the project tree is dirty.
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
const CLI_PATH = join(import.meta.dir, "../../src/cli/index.ts");

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-663-${label}-`));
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

function makeGitRepo(label: string, files: Record<string, string> = { "seed.txt": "seed\n" }): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
  const names = Object.keys(files);
  for (const name of names) {
    writeFileSync(join(project, name), files[name] as string);
  }
  git(project, ["add", ...names]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  return { root, xdg, project, head: git(project, ["rev-parse", "HEAD"]) };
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

function runCli(
  args: readonly string[],
  options: { cwd: string; xdg: string },
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: scrubbedEnv({ XDG_DATA_HOME: options.xdg, XDG_CONFIG_HOME: options.xdg }),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

// ---------------------------------------------------------------------------
// (A) Broken refs are probe failures (failed), never "absent"
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// (B) Porcelain-invisible sole-copy WIP vetoes land / non-force kill
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// (C) #658: dirty edits veto a non-force kill for inherit members too
// ---------------------------------------------------------------------------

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
