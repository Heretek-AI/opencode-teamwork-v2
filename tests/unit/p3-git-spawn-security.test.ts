import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import {
  RunError,
  addMember,
  createMemberWorkspace,
  createRun,
  getMember,
  gitCommonDirFor,
  landMemberWorkspace,
  listRuns,
  markWorkspaceLanded,
  projectKeyForProjectDir,
  refreshMemberWorkspace,
  removeMemberWorkspace,
  type RunErrorCode,
  type RunHandle,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// Shared helpers. Every test owns fresh temp roots and cleans them up in
// afterEach; the XDG store is unique per test.
// ---------------------------------------------------------------------------

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const CLI_PATH = join(import.meta.dir, "../../src/cli/index.ts");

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
  const root = mkdtempSync(join(tmpdir(), `tw-p3-${label}-`));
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

function commitFile(cwd: string, name: string, content: string, message: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, [...GIT_ID, "commit", "-qm", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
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

// ---------------------------------------------------------------------------
// #536 unreadable .git misclassified as non-repo
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #535 failed share create with pre-existing wsDir leaks created branch
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #534 stored workspace path/root tamper check ignores root
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #533 CLI kill non-force fails on pathless share/branch member
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #532 plugin swarm_kill force:true fails when workspace dir is missing
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #531 ambient HOME relocates trusted-PATH anchor
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// #525 landed=true is never revalidated after new unmerged commits
// ---------------------------------------------------------------------------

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
