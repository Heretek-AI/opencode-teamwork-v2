import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  MAX_REGISTRY_STRING_BYTES,
  RunError,
  addMember,
  createMemberWorkspace,
  createRun,
  getMember,
  listRuns,
  listRunsDetailed,
  loadMembers,
  loadRun,
  reapOrphanRunDir,
  repairMembers,
  resolveRunDir,
  setDirectoryFsyncFailureHookForTest,
  setOrphanReapAfterRenameHookForTest,
  updateMember,
} from "../../src/core/index.ts";

const TEMP_BASE = "/tmp/opencode/cr-fixes-core";
const tempRoots: string[] = [];

afterEach(() => {
  setDirectoryFsyncFailureHookForTest(null);
  setOrphanReapAfterRenameHookForTest(null);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(label: string): string {
  mkdirSync(TEMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TEMP_BASE, `${label}-`));
  tempRoots.push(root);
  return root;
}

function makeTemp(label = "case"): { root: string; xdg: string; project: string } {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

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

function scrubbedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(
  cwd: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(),
    encoding: "utf8",
    shell: false,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout.trim() : "",
    stderr: typeof result.stderr === "string" ? result.stderr.trim() : "",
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

function makeGitRepo(label: string): {
  root: string;
  xdg: string;
  project: string;
  head: string;
} {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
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

function commitFile(dir: string, file: string, content: string, message: string): string {
  writeFileSync(join(dir, file), content);
  git(dir, ["add", file]);
  git(dir, [...GIT_ID, "commit", "-qm", message]);
  return git(dir, ["rev-parse", "HEAD"]);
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

// ---------------------------------------------------------------------------
// Finding #7: post-publication directory-fsync failure vs pre-publication
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Finding #8: orphan restore failure deletes a mismatched moved dir
// ---------------------------------------------------------------------------

describe("CodeRabbit PR #488 #8: orphan restore failure preserves the moved dir", () => {
  test("mismatched moved orphan dir with a reoccupied runDir path throws io and deletes nothing", () => {
    const { xdg, project } = makeTemp("orphan-restore");
    const opts = { dataDir: xdg };
    const run = createRun(project, { dataDir: xdg, runId: "run-orphan-restore" });
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(join(run.runDir, "create-owner"), `${findDeadPid()}:deadbeef`);
    const membersBefore = readFileSync(join(run.runDir, "members.json"), "utf8");
    let trashPath: string | null = null;
    let error: RunError | undefined;
    setOrphanReapAfterRenameHookForTest((movedFrom, movedTo) => {
      trashPath = movedTo;
      writeFileSync(join(movedTo, "resumed.txt"), "creator resumed\n");
      mkdirSync(movedFrom);
      writeFileSync(join(movedFrom, "sentinel.txt"), "reoccupied\n");
    });
    try {
      error = captureRunError(() => reapOrphanRunDir(run.runDir, opts));
    } finally {
      setOrphanReapAfterRenameHookForTest(null);
    }
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("io");
    if (trashPath === null) throw new Error("orphan rename hook did not run");
    const projectStore = dirname(run.runDir);
    // Locate the preserved moved dir by scanning the store (excluding the
    // reoccupied runDir) for a directory holding our resumed marker.
    const preserved = readdirSync(projectStore)
      .map((name) => join(projectStore, name))
      .filter((candidate) => {
        if (candidate === run.runDir) return false;
        try {
          const stats = lstatSync(candidate);
          return (
            stats.isDirectory() &&
            !stats.isSymbolicLink() &&
            existsSync(join(candidate, "resumed.txt"))
          );
        } catch {
          return false;
        }
      });
    expect(preserved).toHaveLength(1);
    const preservedDir = preserved[0];
    if (preservedDir === undefined) throw new Error("preserved moved dir not found");
    expect(preservedDir).toBe(trashPath);
    expect(error?.message).toContain(preservedDir);
    expect(existsSync(preservedDir)).toBe(true);
    expect(readFileSync(join(preservedDir, "resumed.txt"), "utf8")).toBe("creator resumed\n");
    expect(readFileSync(join(preservedDir, "members.json"), "utf8")).toBe(membersBefore);
    expect(existsSync(join(run.runDir, "sentinel.txt"))).toBe(true);
    expect(readFileSync(join(run.runDir, "sentinel.txt"), "utf8")).toBe("reoccupied\n");

    // A later listing sweep must NOT auto-sweep the preserved `.orphan-`
    // moved dir: it is operator evidence of the failed restore, not trash.
    const listing = listRunsDetailed(project, opts);
    expect(listing.runs).toEqual([]);
    listRuns(project, opts);
    expect(existsSync(preservedDir)).toBe(true);
    expect(readdirSync(projectStore)).toContain(basename(preservedDir));
    expect(readFileSync(join(preservedDir, "resumed.txt"), "utf8")).toBe("creator resumed\n");
    expect(readFileSync(join(preservedDir, "members.json"), "utf8")).toBe(membersBefore);
    expect(existsSync(join(run.runDir, "sentinel.txt"))).toBe(true);
    expect(readFileSync(join(run.runDir, "sentinel.txt"), "utf8")).toBe("reoccupied\n");
  });
});

// ---------------------------------------------------------------------------
// Finding #9: removed linked checkout misclassified project_mismatch
// ---------------------------------------------------------------------------

describe("CodeRabbit PR #488 #9: removed linked checkout projectDir", () => {
  test("run created in a removed linked worktree stays listed; existing foreign records stay project_mismatch", () => {
    const { root, xdg, project } = makeGitRepo("linked-gone");
    const opts = { dataDir: xdg };
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", "-b", "feature-linked", linked, "HEAD"]);
    const run = createRun(linked, { dataDir: xdg, runId: "run-linked-gone", now: "2026-01-01T00:00:00.000Z" });
    rmSync(linked, { recursive: true, force: true });
    // Sanity: an existing foreign project's run planted in this store must
    // still be refused as project_mismatch, not listed.
    const other = join(root, "foreign-existing");
    mkdirSync(other, { recursive: true });
    const foreign = createRun(other, {
      dataDir: xdg,
      runId: "run-foreign-still-mismatch",
      now: "2026-01-02T00:00:00.000Z",
    });
    renameSync(foreign.runDir, join(dirname(run.runDir), foreign.runId));

    const listing = listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-linked-gone"]);
    expect(listing.corrupt.map((entry) => `${entry.runId}:${entry.code}`)).toEqual([
      "run-foreign-still-mismatch:project_mismatch",
    ]);
    expect(listRuns(project, opts).map((entry) => entry.runId)).toEqual(["run-linked-gone"]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Finding #10: resolveCreatedAt validation
// ---------------------------------------------------------------------------

describe("CodeRabbit PR #488 #10: clock string validation", () => {
  const badClockValues: readonly string[] = [
    "2026-01-01T00:00:00.000Z\n",
    "x".repeat(MAX_REGISTRY_STRING_BYTES + 1),
  ];

  test("createRun rejects invalid now values before persisting a run dir", () => {
    const { xdg, project } = makeTemp("bad-create-now");
    badClockValues.forEach((now, index) => {
      const runId = `run-bad-now-${index}`;
      const error = captureRunError(() => createRun(project, { dataDir: xdg, runId, now }));
      expect(error).toBeInstanceOf(RunError);
      expect(error?.code).toBe("invalid_input");
      const runDir = resolveRunDir(project, runId, { dataDir: xdg });
      expect(existsSync(runDir)).toBe(false);
      expect(existsSync(join(runDir, "members.json"))).toBe(false);
    });
  });

  test("addMember/updateMember reject invalid now values without changing the registry", () => {
    const { xdg, project } = makeTemp("bad-member-now");
    const opts = { dataDir: xdg };
    const run = createRun(project, {
      dataDir: xdg,
      runId: "run-bad-member-now",
      now: "2026-12-21T00:00:00.000Z",
    });
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    for (const now of badClockValues) {
      const addError = captureRunError(() => addMember(run.runDir, { name: "alice" }, { ...opts, now }));
      expect(addError).toBeInstanceOf(RunError);
      expect(addError?.code).toBe("invalid_input");
      expect(readFileSync(membersPath, "utf8")).toBe(before);
      expect(loadMembers(run.runDir, opts).members.map((member) => member.name)).toEqual(["coordinator"]);
      const updateError = captureRunError(() =>
        updateMember(run.runDir, "coordinator", { mentionsOnly: false }, { ...opts, now }),
      );
      expect(updateError).toBeInstanceOf(RunError);
      expect(updateError?.code).toBe("invalid_input");
      expect(readFileSync(membersPath, "utf8")).toBe(before);
    }
  });

  test("loadRun/repairMembers fail closed on invalid run.json createdAt; valid ISO clocks still work", () => {
    const { xdg, project } = makeTemp("bad-run-clock");
    const opts = { dataDir: xdg };
    badClockValues.forEach((badCreatedAt, index) => {
      const runId = `run-bad-clock-${index}`;
      const run = createRun(project, {
        dataDir: xdg,
        runId,
        now: "2026-12-21T00:00:00.000Z",
      });
      const membersPath = join(run.runDir, "members.json");
      writeFileSync(membersPath, "{not json");
      const runPath = join(run.runDir, "run.json");
      const record = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
      record["createdAt"] = badCreatedAt;
      writeFileSync(runPath, `${JSON.stringify(record, null, 2)}\n`);
      const loadError = captureRunError(() => loadRun(run.runDir, opts));
      expect(loadError).toBeInstanceOf(RunError);
      expect(loadError?.code).toBe("invalid_json");
      const repairError = captureRunError(() => repairMembers(run.runDir, opts));
      expect(repairError).toBeInstanceOf(RunError);
      expect(repairError?.code).toBe("invalid_json");
      expect(readFileSync(membersPath, "utf8")).toBe("{not json");
    });
    // Healthy control: a valid ISO clock still repairs the registry.
    const healthy = createRun(project, {
      dataDir: xdg,
      runId: "run-good-clock",
      now: "2026-12-21T00:00:00.000Z",
    });
    writeFileSync(join(healthy.runDir, "members.json"), "{not json");
    const repaired = repairMembers(healthy.runDir, opts);
    expect(repaired.restored).toBe(true);
    const coordinator = loadMembers(healthy.runDir, opts).members.find((member) => member.name === "coordinator");
    expect(coordinator?.createdAt).toBe("2026-12-21T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// Finding #11: workspace adoption repository identity/kind
// ---------------------------------------------------------------------------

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
