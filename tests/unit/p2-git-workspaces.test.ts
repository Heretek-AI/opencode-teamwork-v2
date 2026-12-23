import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  getMember,
  landMemberWorkspace,
  markMemberKilled,
  refreshMemberWorkspace,
  type RunHandle,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Shared helpers. Every test owns fresh temp roots under the OS temp dir and
// cleans them up in afterEach; the XDG store is unique per test (explicit
// `xdgDataHome` for core calls, scoped process.env for plugin calls, explicit
// env for CLI subprocesses) so the file is safe to run in the full suite.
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
  const root = mkdtempSync(join(tmpdir(), `tw-p2-${label}-`));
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
// #530 status.showUntrackedFiles=no hides untracked WIP
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #529 PATH-shadowed filter/helper executable executes through core status
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #528 repo-local core.fsmonitor / core.hooksPath execute through core git
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #527 branch workspace uses clone --shared (alternates corrupt on source gc)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #526 share workspace omits parent uncommitted/untracked work
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #524 no shipped surface can set workspace.landed
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #523 CLI kill bypasses dirty-workspace veto / already-killed dirty cleanup
// ---------------------------------------------------------------------------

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
