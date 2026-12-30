import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_GOAL_BYTES,
  MAX_PLAN_BYTES,
  RunError,
  VERSION,
  addMember,
  addressedChannels,
  doorbellText,
  persistedJsonStringBytes,
  withoutAllMentions,
  appendBoardMessage,
  archiveChannel,
  bindMemberSession,
  boundedEcho,
  assertContainedRunDir,
  assertInside,
  assertModelAvailable,
  GIT_ENV_ALLOWLIST,
  boardLockStatus,
  channelsFromText,
  createChannel,
  createMemberWorkspace,
  createRun,
  detectStall,
  doneMessage,
  getMember,
  generateRunId,
  gitCommonDirFor,
  isValidRunId,
  landMemberWorkspace,
  listMembers,
  listRuns,
  listRunsDetailed,
  loadMembers,
  loadPlan,
  loadRun,
  loadView,
  markMemberKilled,
  markWorkspaceLanded,
  memberBySession,
  mentionsFromText,
  messagesFor,
  nextMonitorAlert,
  pinRunHead,
  projectKeyForProjectDir,
  readBoard,
  readBoardForChannel,
  readBoardForMember,
  reapOrphanRunDir,
  recoverStaleBoardLock,
  refreshMemberWorkspace,
  repairBoard,
  repairMembers,
  repairRun,
  removeMemberWorkspace,
  resolveRunDir,
  setGitOperationDeadlineForTest,
  setGitPathForTest,
  setWorkflowTier,
  storeRootPath,
  subscribeMember,
  undeliveredFor,
  unsubscribeMember,
  updateMember,
  validatePlan,
  validateView,
  wakesMember,
  writePlan,
  writeView,
  type BoardMessage,
  type MemberModelRef,
  type MemberRecord,
  type RunErrorCode,
  type StallReport,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-core-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "my project_x");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

/** A pid no process holds (ESRCH), for planting dead-owner lock tokens. */
function findDeadPid(): number {
  for (let candidate = 999_999; candidate > 1; candidate -= 1) {
    if (candidate === process.pid) continue;
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no dead pid available for lock test");
}

function deadLockToken(): string {
  return `${findDeadPid()}:deadbeefdeadbeefdeadbeefdeadbeef`;
}

function expectCode(fn: () => unknown, code: RunErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    expect((error as RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function catchRunError(fn: () => unknown): RunError {
  try {
    fn();
  } catch (error) {
    if (error instanceof RunError) return error;
    throw error;
  }
  throw new Error("expected a RunError");
}

function validView(): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: 3,
    updated_at: "2026-12-21T00:00:00.000Z",
    headline: "Core store underway",
    phase: { label: "build", index: 1, total: 3 },
    attention: [{ id: "att-1", kind: "fyi", severity: "low", text: "started" }],
    workstreams: [{ id: "ws-1", state: "active" }],
    milestones: [{ id: "m-1", state: "queued" }],
    risks: [{ id: "r-1", kind: "quota", severity: "high" }],
    goal: "Ship the core store",
    running_summary: "Board and store implemented.",
    threads: [{ id: "thread-1", state: "active", kind: "fyi" }],
    reel: { frames: [{ seq: 1, headline: "start" }, { seq: 3, headline: "green" }] },
  };
}

function validPlan(): Record<string, unknown> {
  return {
    goal: { title: "Ship the core store", line: "Build run store and board" },
    tasks: { "alpha-1": "implement store" },
    threads: [
      {
        id: "thread-1",
        title: "Core store",
        goal: "Implement the run store",
        tasks: ["write code", "run tests"],
      },
    ],
  };
}

function rec(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function items(value: unknown): Array<Record<string, unknown>> {
  return value as Array<Record<string, unknown>>;
}

/**
 * Run a git argv array in `cwd`, failing the test on any non-zero exit.
 * Ambient git-location vars (GIT_DIR etc., exported by `git push` hook
 * env) are scrubbed: inherited, they redirect every invocation at the
 * OUTER repo regardless of cwd — the failure this guards was reproduced
 * by running the suite from a git hook (26 tests saw the parent repo).
 * Mirrors the location-var half of core's scrubbedGitEnv (#317 allowlist).
 */
function git(cwd: string, args: readonly string[]): string {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) {
    delete env[name];
  }
  const result = spawnSync("git", [...args], { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${String(result.stderr)}`);
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

const GIT_ID = ["-c", "user.email=t@example.com", "-c", "user.name=Tester"];

/** Set env vars for `fn`, restoring prior values afterwards (#351 poison legs). */
function withPoisonedEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = Object.keys(vars).map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const [name, value] of Object.entries(vars)) process.env[name] = value;
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Absolute real `git` (first executable PATH entry), for fake-git wrappers. */
function findRealGit(): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir.startsWith("/")) continue;
    const candidate = join(dir, "git");
    try {
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  throw new Error("no real git found on PATH for fake-git wrapper tests");
}

/** Child env with ambient git-location vars scrubbed (no PATH change). */
function scrubbedChildEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) {
    delete env[name];
  }
  return env;
}

/** Env for child processes in trojan tests: PATH shadow + git-location scrub. */
function fakeGitChildEnv(fakeBin: string): Record<string, string | undefined> {
  const env = scrubbedChildEnv();
  env["PATH"] = `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`;
  return env;
}

/** Write an executable fake `git` script into a fresh bin dir under `root`. */
function writeFakeGit(root: string, body: string): string {
  const bin = join(root, "fakebin");
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "git");
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return bin;
}

/** Run a bun child script collecting stdout; resolves {code, stdout, stderr}. */
function runChild(
  scriptPath: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 30_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout, stderr: `${stderr}\nCHILD TIMEOUT after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => finish({ code: null, stdout, stderr: `${stderr}${String(error)}` }));
    child.once("exit", (code) => finish({ code, stdout, stderr }));
  });
}

/** Bare clone of a temp repo (#338): common dir IS the bare root. */
function makeBareRepo(): { root: string; xdg: string; bare: string; head: string } {
  const { root, xdg, project } = makeGitRepo();
  const bare = join(root, "bare.git");
  git(root, ["clone", "-q", "--bare", project, bare]);
  return { root, xdg, bare, head: git(bare, ["rev-parse", "HEAD"]) };
}

/** Temp git repo with one committed file on branch `main` (Tier 3B). */
function makeGitRepo(): { root: string; xdg: string; project: string; head: string } {
  const { root, xdg, project } = makeTemp();
  git(project, ["init", "-q", "-b", "main", "."]);
  writeFileSync(join(project, "file.txt"), "line1\n");
  git(project, ["add", "file.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "init"]);
  return { root, xdg, project, head: git(project, ["rev-parse", "HEAD"]) };
}

function commitFile(dir: string, file: string, content: string, message: string): string {
  writeFileSync(join(dir, file), content);
  git(dir, ["add", file]);
  git(dir, [...GIT_ID, "commit", "-qm", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/**
 * Pre-3B (v1) project-key derivation, replicated from the pre-change code:
 * slugify the canonical checkout path, truncate, append 8 hex of sha256.
 */
function legacyProjectKey(projectDir: string): string {
  const canonical = realpathSync(projectDir);
  const slugRaw = trimHyphens(canonical.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  const slug = trimHyphens((slugRaw === "" ? "project" : slugRaw).slice(0, 31));
  return `${slug}-${createHash("sha256").update(canonical).digest("hex").slice(0, 8)}`;
}

function trimHyphens(value: string): string {
  return value.replace(/^-+/, "").replace(/-+$/, "");
}

describe("core scaffold", () => {
  test("VERSION is a non-empty semver-like string", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("isValidRunId accepts GROUND_TRUTH §8 ids", () => {
    expect(isValidRunId("run-1")).toBe(true);
    expect(isValidRunId("a")).toBe(true);
    expect(isValidRunId("a".repeat(40))).toBe(true);
  });

  test("isValidRunId rejects invalid ids", () => {
    expect(isValidRunId("")).toBe(false);
    expect(isValidRunId("Run_1")).toBe(false);
    expect(isValidRunId("a".repeat(41))).toBe(false);
    expect(isValidRunId(42)).toBe(false);
    expect(isValidRunId(undefined)).toBe(false);
  });
});

describe("projectKeyForProjectDir", () => {
  test("is deterministic, sanitized, and §8-valid", () => {
    const { project } = makeTemp();
    const key = projectKeyForProjectDir(project);
    expect(key).toBe(projectKeyForProjectDir(project));
    expect(key).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(key).not.toContain("_");
    expect(key).toBe(key.toLowerCase());
  });

  test("wide suffix carries 64-bit hash entropy within the 40-char cap (#310)", () => {
    const { project } = makeTemp();
    const key = projectKeyForProjectDir(project);
    expect(key).toMatch(/-[0-9a-f]{16}$/);
    expect(key.length).toBeLessThanOrEqual(40);
    // The wide v3 key is a different store than the legacy 32-bit key.
    expect(key).not.toBe(legacyProjectKey(project));
  });

  test("differs for different dirs that slugify alike", () => {
    const { root } = makeTemp();
    const a = join(root, "a", "b-c");
    const b = join(root, "a-b", "c");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    expect(projectKeyForProjectDir(a)).not.toBe(projectKeyForProjectDir(b));
  });
});

describe("run lifecycle", () => {
  test("createRun + loadRun roundtrip writes run.json and empty board", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, {
      dataDir: xdg,
      runId: "run-1",
      goal: "Ship it",
      now: "2026-12-21T00:00:00.000Z",
    });
    expect(run.runDir).toBe(join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-1"));
    const onDisk = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as Record<string, unknown>;
    expect(onDisk).toEqual({
      runId: "run-1",
      projectDir: run.projectDir,
      createdAt: "2026-12-21T00:00:00.000Z",
      goal: "Ship it",
    });
    expect(readFileSync(join(run.runDir, "board.jsonl"), "utf8")).toBe("");
    const loaded = loadRun(run.runDir, { dataDir: xdg });
    expect(loaded).toEqual(run);
  });

  test("createRun generates a valid run id by default", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg });
    expect(isValidRunId(run.runId)).toBe(true);
    expect(loadRun(run.runDir, { dataDir: xdg }).runId).toBe(run.runId);
  });

  test("generateRunId carries 64-bit suffix entropy (#311)", () => {
    expect(generateRunId()).toMatch(/^run-[0-9a-z]+-[0-9a-f]{16}$/);
    expect(isValidRunId(generateRunId())).toBe(true);
  });

  test("generated-id create retries on injected collision; explicit id never retries (#311)", () => {
    const { xdg, project } = makeTemp();
    createRun(project, { dataDir: xdg, runId: "run-taken" });
    const ids = ["run-taken", "run-fresh"];
    let calls = 0;
    const run = createRun(project, {
      dataDir: xdg,
      runIdGenerator: () => ids[calls++] ?? "run-fallback",
    });
    expect(run.runId).toBe("run-fresh");
    expect(calls).toBe(2);
    let explicitCalls = 0;
    expectCode(
      () =>
        createRun(project, {
          dataDir: xdg,
          runId: "run-taken",
          runIdGenerator: () => {
            explicitCalls += 1;
            return "run-other";
          },
        }),
      "already_exists",
    );
    expect(explicitCalls).toBe(0);
  });

  test("createRun refuses a duplicate run id", () => {
    const { xdg, project } = makeTemp();
    createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(() => createRun(project, { dataDir: xdg, runId: "run-1" }), "already_exists");
  });

  test("legacy 32-bit-key stores stay readable under the wide v3 key (#310)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-legacy310" });
    const legacyStore = join(xdg, "opencode", "teamwork", legacyProjectKey(project));
    mkdirSync(legacyStore, { recursive: true });
    const moved = join(legacyStore, "run-legacy310");
    renameSync(run.runDir, moved);
    expect(listRuns(project, { dataDir: xdg }).map((r) => r.runDir)).toEqual([moved]);
    expect(resolveRunDir(project, "run-legacy310", { dataDir: xdg })).toBe(moved);
  });

  test("foreign run planted under another project's key is corrupt, not listed (#310)", () => {
    const { root, xdg, project } = makeTemp();
    const other = join(root, "other-proj");
    mkdirSync(other, { recursive: true });
    const foreign = createRun(other, { dataDir: xdg, runId: "run-foreign" });
    const storeA = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project));
    mkdirSync(storeA, { recursive: true });
    renameSync(foreign.runDir, join(storeA, "run-foreign"));
    const listing = listRunsDetailed(project, { dataDir: xdg });
    expect(listing.runs).toEqual([]);
    expect(listing.corrupt).toHaveLength(1);
    expect(listing.corrupt[0]).toMatchObject({ runId: "run-foreign", code: "project_mismatch" });
  });

  test("SIGKILL mid-create orphans are reaped, live/foreign dirs are not (#308)", () => {
    const { xdg, project } = makeTemp();
    const aged = new Date(Date.now() - 120_000);
    const deadToken = `${spawnSync("true", []).pid}:deadbeef`;

    // (a) Empty orphan dir: fresh it refuses; aged + stable it reaps and
    // createRun with the same id succeeds (the id is not bricked forever).
    const first = createRun(project, { dataDir: xdg, runId: "run-orphan-a" });
    rmSync(first.runDir, { recursive: true, force: true });
    mkdirSync(first.runDir);
    expectCode(() => createRun(project, { dataDir: xdg, runId: "run-orphan-a" }), "already_exists");
    utimesSync(first.runDir, aged, aged);
    const recreated = createRun(project, { dataDir: xdg, runId: "run-orphan-a" });
    expect(recreated.runId).toBe("run-orphan-a");
    // A successful create leaves no creator marker behind.
    expect(existsSync(join(recreated.runDir, "create-owner"))).toBe(false);

    // (b) Orphan with a dead creator's marker: reaped immediately.
    const second = createRun(project, { dataDir: xdg, runId: "run-orphan-b" });
    rmSync(join(second.runDir, "run.json"));
    writeFileSync(join(second.runDir, "create-owner"), deadToken);
    expect(reapOrphanRunDir(second.runDir, { dataDir: xdg })).toBe(true);
    expect(existsSync(second.runDir)).toBe(false);

    // (c) Live creator's marker (parent pid): never reaped, even aged.
    const third = createRun(project, { dataDir: xdg, runId: "run-orphan-c" });
    rmSync(join(third.runDir, "run.json"));
    writeFileSync(join(third.runDir, "create-owner"), `${process.ppid}:beef`);
    utimesSync(third.runDir, aged, aged);
    expect(reapOrphanRunDir(third.runDir, { dataDir: xdg })).toBe(false);
    expectCode(() => createRun(project, { dataDir: xdg, runId: "run-orphan-c" }), "already_exists");

    // (d) Unknown files in the dir: operator data, never reaped.
    const fourth = createRun(project, { dataDir: xdg, runId: "run-orphan-d" });
    rmSync(join(fourth.runDir, "run.json"));
    writeFileSync(join(fourth.runDir, "create-owner"), deadToken);
    writeFileSync(join(fourth.runDir, "notes.txt"), "operator data");
    expect(reapOrphanRunDir(fourth.runDir, { dataDir: xdg })).toBe(false);

    // (e) A published run (run.json present) is never an orphan.
    const fifth = createRun(project, { dataDir: xdg, runId: "run-orphan-e" });
    expect(reapOrphanRunDir(fifth.runDir, { dataDir: xdg })).toBe(false);
    expect(loadRun(fifth.runDir, { dataDir: xdg }).runId).toBe("run-orphan-e");
  });

  test("createRun refuses a missing project dir and an invalid run id", () => {
    const { root, xdg, project } = makeTemp();
    expectCode(() => createRun(join(root, "nope"), { dataDir: xdg }), "not_found");
    expectCode(() => createRun(project, { dataDir: xdg, runId: "../escape" }), "invalid_run_id");
    expectCode(() => createRun(project, { dataDir: xdg, runId: "Bad_Id" }), "invalid_run_id");
  });

  test("listRuns sorts by createdAt then runId and scopes by project", () => {
    const { xdg, project } = makeTemp();
    const other = join(dirname(project), "other-proj");
    mkdirSync(other, { recursive: true });
    createRun(project, { dataDir: xdg, runId: "run-b", now: "2026-01-02T00:00:00.000Z" });
    createRun(project, { dataDir: xdg, runId: "run-a", now: "2026-01-01T00:00:00.000Z" });
    createRun(project, { dataDir: xdg, runId: "run-d", now: "2026-01-03T00:00:00.000Z" });
    createRun(project, { dataDir: xdg, runId: "run-c", now: "2026-01-03T00:00:00.000Z" });
    createRun(other, { dataDir: xdg, runId: "run-z", now: "2025-01-01T00:00:00.000Z" });
    expect(listRuns(project, { dataDir: xdg }).map((run) => run.runId)).toEqual([
      "run-a",
      "run-b",
      "run-c",
      "run-d",
    ]);
    // Without options the same store is found via structure; missing store is [].
    expect(listRuns(join(dirname(project), "never-run"), { dataDir: xdg })).toEqual([]);
  });
});

describe("containment and symlinks", () => {
  test("resolveRunDir refuses ../ escapes in the run id", () => {
    const { xdg, project } = makeTemp();
    expectCode(() => resolveRunDir(project, "../escape", { dataDir: xdg }), "invalid_run_id");
    expectCode(() => resolveRunDir(project, "a/b", { dataDir: xdg }), "invalid_run_id");
    expect(resolveRunDir(project, "run-9", { dataDir: xdg })).toBe(
      join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-9"),
    );
  });

  test("load/append refuse run dirs outside the store shape or wrong root", () => {
    const { root, xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const escape = join(xdg, "opencode", "teamwork", "..", "evil");
    expectCode(() => loadRun(escape, { dataDir: xdg }), "containment");
    const outside = join(root, "evil");
    mkdirSync(outside, { recursive: true });
    expectCode(() => loadRun(outside, { dataDir: xdg }), "containment");
    expectCode(
      () => appendBoardMessage(outside, { from: "coordinator", text: "hi" }, { dataDir: xdg }),
      "containment",
    );
    expectCode(() => loadRun(run.runDir, { dataDir: join(root, "other-xdg") }), "containment");
    expectCode(
      () => loadRun(join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-404"), { dataDir: xdg }),
      "not_found",
    );
  });

  // #404 per-layer pins: each test below is constructed so exactly ONE
  // containment layer is the barrier (the other layers either pass by
  // construction or are not invoked on that code path), so gutting that
  // layer's refusal — with every other layer intact — turns exactly that
  // test red. Sabotage-proven 2026-12-22: gutting
  // assertNoSymlinkComponents' refusal fails only the resolveRunDir test;
  // gutting assertTailComponentsUnsymlinked's refusal fails only the
  // alias-key test; gutting either leaves the other test green.
  // assertInside has no sole-barrier public path (every call site is
  // backed by assertNoSymlinkComponents, an exact canonical compare, or
  // by-construction-inside targets), so no public-API test can isolate
  // it without a src test seam — see the #404 report; the conjunction
  // tests in this describe still cover it jointly.
  test("#404 layer: resolveRunDir refuses a symlinked store component below the base (assertNoSymlinkComponents sole barrier)", () => {
    const { root, xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    // Shadow store whose `teamwork` component is a symlink to the real
    // store's teamwork dir. resolveRunDir's only symlink layer on this
    // path is assertNoSymlinkComponents (no tail check, no canonical
    // exact-compare, runId is valid, target is lexically inside), so
    // that layer alone must refuse.
    const shadowXdg = join(root, "shadow-xdg");
    mkdirSync(join(shadowXdg, "opencode"), { recursive: true });
    symlinkSync(join(xdg, "opencode", "teamwork"), join(shadowXdg, "opencode", "teamwork"), "dir");
    expectCode(() => resolveRunDir(project, "run-1", { dataDir: shadowXdg }), "symlink");
    // Control: the same run resolves under the real (unlinked) store.
    expect(resolveRunDir(project, "run-1", { dataDir: xdg })).toBe(run.runDir);
  });

  test("#404 layer: a symlinked projectKey alias is refused (assertTailComponentsUnsymlinked sole barrier)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    // Alias key segment -> symlink to the real key dir. The canonical
    // path is the genuine run dir (exact compare passes) and its
    // components are all real dirs (assertNoSymlinkComponents passes);
    // the final component is a real directory (the run-dir check
    // passes). Only the lexical tail walk sees the symlinked
    // intermediate `alias-key` component.
    const keyDir = dirname(run.runDir);
    const aliasKey = join(dirname(keyDir), "alias-key");
    symlinkSync(keyDir, aliasKey, "dir");
    const aliasRunDir = join(aliasKey, "run-1");
    expectCode(() => loadRun(aliasRunDir, { dataDir: xdg }), "symlink");
    expectCode(
      () => appendBoardMessage(aliasRunDir, { from: "coordinator", text: "hi" }, { dataDir: xdg }),
      "symlink",
    );
    // Control: the genuine run dir loads fine.
    expect(loadRun(run.runDir, { dataDir: xdg }).runId).toBe("run-1");
  });

  // #404 residual leg (coordinator seam, 2026-12-22): assertInside has no
  // sole-barrier public path, so it is pinned directly via its export.
  // Gutting its refusal must turn exactly this test red.
  test("#404 layer: assertInside refuses escapes (sole-barrier pin via export seam)", () => {
    expect(() => assertInside("/store/root", "/store/root/run-1", "runDir")).not.toThrow();
    expect(() => assertInside("/store/root", "/store/root/a/b/c", "runDir")).not.toThrow();
    expectCode(() => assertInside("/store/root", "/store/root", "runDir"), "containment");
    expectCode(() => assertInside("/store/root", "/store/root2/run-1", "runDir"), "containment");
    expectCode(() => assertInside("/store/root", "/store", "runDir"), "containment");
    expectCode(() => assertInside("/store/root", "/etc/passwd", "runDir"), "containment");
    expectCode(() => assertInside("/store/root", "/store/root/../escape", "runDir"), "containment");
  });

  // #639 residual layer: a regular file at the exact expected store run-dir
  // path passes every earlier containment check (canonical path compare,
  // symlink walks) and must be refused by assertContainedRunDir's final
  // real-directory check. Deleting assertRunDirIsRealDirectory turns this red.
  test("#639 layer: assertContainedRunDir refuses a regular file at the expected run-dir path", () => {
    const { xdg, project } = makeTemp();
    const fileRunDir = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-file");
    mkdirSync(dirname(fileRunDir), { recursive: true });
    writeFileSync(fileRunDir, "not a directory");
    expectCode(() => assertContainedRunDir(fileRunDir, { dataDir: xdg }), "containment");
    // Control: a real run directory at the same store shape passes.
    const run = createRun(project, { dataDir: xdg, runId: "run-real" });
    expect(assertContainedRunDir(run.runDir, { dataDir: xdg })).toBe(run.runDir);
  });

  // #639 residual layer: writeTextAtomic's assertFileSafe pre-check must
  // refuse a symlinked plan.json even when no expectedPlan CAS pre-read
  // touches plan.json first. Deleting assertFileSafe turns this red.
  test("#639 layer: writePlan refuses a symlinked plan.json via writeTextAtomic assertFileSafe", () => {
    const { root, xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const planPath = join(run.runDir, "plan.json");
    const outside = join(root, "outside-plan-target.json");
    writeFileSync(outside, "OUTSIDE-UNCHANGED");
    symlinkSync(outside, planPath);
    expectCode(() => writePlan(run.runDir, validPlan(), { dataDir: xdg }), "symlink");
    expect(readFileSync(outside, "utf8")).toBe("OUTSIDE-UNCHANGED");
    expect(lstatSync(planPath).isSymbolicLink()).toBe(true);
  });

  test("#639 layer: writePlan refuses a directory at plan.json via writeTextAtomic assertFileSafe", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const planPath = join(run.runDir, "plan.json");
    mkdirSync(planPath);
    expectCode(() => writePlan(run.runDir, validPlan(), { dataDir: xdg }), "invalid_input");
    expect(lstatSync(planPath).isDirectory()).toBe(true);
  });

  test("symlinked run entries are refused and skipped, never followed", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const linkPath = join(dirname(run.runDir), "link-run");
    symlinkSync(run.runDir, linkPath, "dir");
    expectCode(() => loadRun(linkPath, { dataDir: xdg }), "symlink");
    expectCode(
      () => appendBoardMessage(linkPath, { from: "coordinator", text: "@all hi" }, { dataDir: xdg }),
      "symlink",
    );
    expect(listRuns(project, { dataDir: xdg }).map((entry) => entry.runId)).toEqual(["run-1"]);
  });

  test("a symlinked board file is refused for read and append", () => {
    const { root, xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const boardPath = join(run.runDir, "board.jsonl");
    rmSync(boardPath);
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "");
    symlinkSync(outside, boardPath);
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "symlink");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, { dataDir: xdg }),
      "symlink",
    );
    expect(readFileSync(outside, "utf8")).toBe("");
  });
});

describe("board append/read and wake rule", () => {
  test("append assigns sequence numbers and readBoard filters by sinceSeq", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alpha-1" }, { dataDir: xdg });
    addMember(run.runDir, { name: "beta-1" }, { dataDir: xdg });
    const first = appendBoardMessage(
      run.runDir,
      {
        from: "coordinator",
        text: "@alpha-1 brief, see #3",
      },
      { dataDir: xdg },
    );
    expect(first).toEqual({
      seq: 1,
      from: "coordinator",
      text: "@alpha-1 brief, see #3",
      mentions: ["alpha-1"],
      channel: "main",
      channels: [],
      kind: "message",
    });
    const second = appendBoardMessage(
      run.runDir,
      {
        from: "alpha-1",
        text: "ack, no mention",
        mentions: ["coordinator"],
      },
      { dataDir: xdg },
    );
    const third = appendBoardMessage(run.runDir, { from: "beta-1", text: "@all status?" }, { dataDir: xdg });
    expect([second.seq, third.seq]).toEqual([2, 3]);
    expect(third.mentions).toEqual(["all"]);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((message) => message.seq)).toEqual([1, 2, 3]);
    expect(readBoard(run.runDir, 1, { dataDir: xdg }).map((message) => message.seq)).toEqual([2, 3]);
    expect(readBoard(run.runDir, 3, { dataDir: xdg })).toEqual([]);
    expectCode(() => readBoard(run.runDir, -1, { dataDir: xdg }), "invalid_input");
  });

  test("append validates author, text, mentions, and kind", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "bad name", text: "hi" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "   " }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", mentions: ["bad name"] }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          {
            from: "coordinator",
            text: "hi",
            kind: "bogus" as never,
          },
          { dataDir: xdg },
        ),
      "invalid_board_message",
    );
    // #251/#633: NEW member names must be short lowercase agy 1.6.3 names;
    // uppercase, underscore-leading, hyphen-leading and >24-char names are
    // rejected (internal `_` and digit-leading names are now valid).
    for (const badFrom of ["Alice", "_alice", "-alice", "ALICE", "a".repeat(25)]) {
      expectCode(
        () => appendBoardMessage(run.runDir, { from: badFrom, text: "hi" }, { dataDir: xdg }),
        "invalid_board_message",
      );
    }
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", mentions: ["Alice"] }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", mentions: ["@#Bad_Channel"] }, { dataDir: xdg }),
      "invalid_board_message",
    );
    // Channel names on write: ^[a-z][a-z0-9-]*$ via invalid_board_message.
    for (const badChannel of ["Parser", "1parser", "parser_chan", "bad name", ""]) {
      expectCode(
        () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", channel: badChannel }, { dataDir: xdg }),
        "invalid_board_message",
      );
    }
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toEqual([]);
  });

  test("core append enforces the member registry and done shape (#312)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    // Unregistered author: refused at the core seam, not just in the plugin.
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "ghost", text: "@all boo" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    // Registered author posts fine.
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
    const alice = appendBoardMessage(run.runDir, { from: "alice", text: "hi @coordinator" }, { dataDir: xdg });
    expect(alice.seq).toBe(1);
    // System authors keep working without a registry entry: coordinator
    // briefs and the plugin-internal monitor posts (monitor_wait/quota).
    expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice brief" }, { dataDir: xdg }).seq).toBe(2);
    expect(appendBoardMessage(run.runDir, { from: "monitor", text: "@alice [quota] x" }, { dataDir: xdg }).seq).toBe(3);
    // A killed member cannot post.
    markMemberKilled(run.runDir, "alice", { dataDir: xdg });
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "alice", text: "zombie" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    // kind=done requires the structured shape: [done] prefix + coordinator mention.
    addMember(run.runDir, { name: "bob" }, { dataDir: xdg });
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "bob", text: "all done folks", kind: "done" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "bob", text: "[done] no mention", kind: "done" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    const done = appendBoardMessage(run.runDir, doneMessage("shipped", "bob"), { dataDir: xdg });
    expect(done.kind).toBe("done");
    expect(done.seq).toBe(4);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  test("wake rule: own name, @prefix sharded name, @all; others do not wake", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alpha-1" }, { dataDir: xdg });
    addMember(run.runDir, { name: "beta-1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@all standup" }, { dataDir: xdg }); // 1
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha go" }, { dataDir: xdg }); // 2 prefix
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha-1 only you" }, { dataDir: xdg }); // 3 own
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@beta-1 not you" }, { dataDir: xdg }); // 4 other
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain post, refs #2" }, { dataDir: xdg }); // 5 none
    appendBoardMessage(run.runDir, { from: "alpha-1", text: "@all my own post" }, { dataDir: xdg }); // 6 self

    // #251 split: readBoardForMember is VISIBILITY (all posts after sinceSeq,
    // including peer briefs addressed to someone else); messagesFor is the
    // wake-filtered doorbell view.
    expect(readBoardForMember(run.runDir, "alpha-1", 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(readBoardForMember(run.runDir, "beta-1", 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(readBoardForMember(run.runDir, "alpha-1", 2, { dataDir: xdg }).map((m) => m.seq)).toEqual([3, 4, 5, 6]);
    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(messagesFor("alpha-1", all, 0).map((m) => m.seq)).toEqual([1, 2, 3]);
    // Seq 6 is alpha-1's own @all post: it wakes everyone except its author.
    expect(messagesFor("alpha-2", all, 0).map((m) => m.seq)).toEqual([1, 2, 6]);
    expect(messagesFor("beta-1", all, 0).map((m) => m.seq)).toEqual([1, 4, 6]);
    expect(messagesFor("alpha-1", all, 2).map((m) => m.seq)).toEqual([3]);
    // #seq refs never wake anyone by themselves.
    expect(wakesMember({ text: "see #2", mentions: [] }, "alpha-1")).toBe(false);
    expect(wakesMember({ text: "hi", mentions: ["alpha"] }, "alpha-12")).toBe(true);
    expect(wakesMember({ text: "hi", mentions: ["alpha-12"] }, "alpha-1")).toBe(false);
  });

  test("messagesFor supports (member, messages, sinceSeq) and (member, sinceSeq, runDir)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alpha-1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@all one" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha-1 two" }, { dataDir: xdg });
    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(messagesFor("alpha-1", all).map((m) => m.seq)).toEqual([1, 2]);
    expect(messagesFor("alpha-1", all, 1).map((m) => m.seq)).toEqual([2]);
    expect(messagesFor("alpha-1", 1, run.runDir, { dataDir: xdg }).map((m) => m.seq)).toEqual([2]);
    expect(messagesFor("alpha-1", run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2]);
    expectCode(() => messagesFor("alpha-1", 0), "invalid_input");
  });

  test("visibility split (#251): beta reads alpha's brief by seq without waking on it", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alpha" }, { dataDir: xdg });
    addMember(run.runDir, { name: "beta" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha alpha brief" }, { dataDir: xdg }); // 1
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@beta beta brief" }, { dataDir: xdg }); // 2
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain context" }, { dataDir: xdg }); // 3
    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(readBoardForMember(run.runDir, "beta", 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(readBoardForMember(run.runDir, "beta", 1, { dataDir: xdg }).map((m) => m.seq)).toEqual([2, 3]);
    expect(messagesFor("beta", all, 0).map((m) => m.seq)).toEqual([2]);
    expectCode(() => readBoardForMember(run.runDir, "", 0, { dataDir: xdg }), "invalid_input");
  });

  test("mentionsFromText/channelsFromText (#251): member-only vs @#channel, lowercase, deduped", () => {
    const text = "@Alice @alice @ALL @#Parser @#parser hi @bob-1 @#main";
    expect(mentionsFromText(text)).toEqual(["alice", "all", "bob-1"]);
    expect(channelsFromText(text)).toEqual(["parser", "main"]);
    expect(mentionsFromText("@#parser only")).toEqual([]);
    expect(channelsFromText("@bob only")).toEqual([]);
    expect(mentionsFromText("no tokens")).toEqual([]);
    expect(channelsFromText("no tokens")).toEqual([]);
  });

  test("#1436: every helper reads mentions by the same rule", () => {
    for (const text of ["@all- hi", "@@ALL hi", "hi @all", "(@all-)"]) {
      expect(mentionsFromText(text)).toEqual(["all"]);
      expect(mentionsFromText(withoutAllMentions(text))).toEqual([]);
    }
    for (const text of ["@all-hands hi", "@all.com", "a@all", "@#all", "@alla"]) expect(withoutAllMentions(text)).toBe(text);
    expect(addressedChannels("@#all @#here @#ops")).toEqual(["ops"]);
    expect(doorbellText("alice", undefined)).toBe("@alice wake");
    expect(doorbellText("alice", "go on")).toBe("@alice go on");
    for (const text of ["@Alice go on", "@alice, go on", "@@alice go on"]) expect(doorbellText("alice", text)).toBe(text);
    expect(doorbellText("alice", "@alice-2 go on")).toBe("@alice @alice-2 go on");
  });

  test("#1436: text is measured as it is stored, emoji included", () => {
    for (const text of ["\u{1F600}", "a\u{1F600}\u00e9\u4e2d\n\u0001", "\ud83d", "\ude00\ud83d"]) {
      expect(persistedJsonStringBytes(text)).toBe(Buffer.byteLength(JSON.stringify(text)) - 2);
    }
  });

  test("#382: email-shaped tokens never wake; @@ normalization is uniform; text tokens MEMBER_PATTERN-filtered", () => {
    // Email-shaped @tokens are not standalone doorbells.
    expect(mentionsFromText("mail user@alice.com")).toEqual([]);
    expect(mentionsFromText("mail user@example.com")).toEqual([]);
    expect(mentionsFromText("@alice.com")).toEqual([]);
    expect(wakesMember({ from: "coordinator", text: "mail user@alice.com", mentions: [] }, "alice")).toBe(false);
    expect(wakesMember({ from: "coordinator", text: "mail user@example.com", mentions: [] }, "example")).toBe(false);
    expect(channelsFromText("mail user@#ops.example")).toEqual([]);
    // Standalone controls still wake (start, space, punctuation boundaries).
    expect(mentionsFromText("@alice hi")).toEqual(["alice"]);
    expect(mentionsFromText("(@alice) hi")).toEqual(["alice"]);
    expect(wakesMember({ from: "coordinator", text: "@alice hi", mentions: [] }, "alice")).toBe(true);
    expect(wakesMember({ from: "coordinator", text: "@alice hi", mentions: [] }, "alice-1")).toBe(true);
    // @@alice: identical normalization on text, stored-mention, and parse paths.
    expect(mentionsFromText("@@alice hi")).toEqual(["alice"]);
    expect(wakesMember({ from: "coordinator", text: "@@alice hi", mentions: [] }, "alice")).toBe(true);
    expect(wakesMember({ from: "coordinator", text: "hi", mentions: ["@@alice"] }, "alice")).toBe(true);
    expect(wakesMember({ from: "coordinator", text: "@@all hi", mentions: [] }, "bob")).toBe(true);
    // #633 agy 1.6.3 parity: underscore and digit-leading member names are
    // valid MEMBER_PATTERN tokens, so they parse as mentions; the whole
    // token still never wakes the shorter `alice` prefix.
    expect(mentionsFromText("hi @alice_1 @9lives")).toEqual(["alice_1", "9lives"]);
    expect(wakesMember({ from: "coordinator", text: "hi @alice_1", mentions: [] }, "alice")).toBe(false);
    expect(wakesMember({ from: "coordinator", text: "hi @alice_1", mentions: [] }, "alice_1")).toBe(true);
    // Overlong (>24) tokens remain filtered out by MEMBER_PATTERN.
    expect(mentionsFromText(`hi @${"a".repeat(25)}`)).toEqual([]);
    // Stored (explicit) legacy mentions stay lenient on the read path (#251).
    expect(wakesMember({ from: "coordinator", text: "hi", mentions: ["alice_1"] }, "alice_1")).toBe(true);
  });

  test("#382: appended email-shaped post stores no member mention for the addressee", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-382" });
    const posted = appendBoardMessage(run.runDir, { from: "coordinator", text: "mail user@alice.com for details" }, { dataDir: xdg });
    expect(posted.mentions).toEqual([]);
    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(messagesFor("alice", all, 0)).toEqual([]);
  });

  test("@#channel wake rules (#251/#587): subscribed main vs unsubscribed custom vs mentionsOnly:false", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    createChannel(run.runDir, { name: "parser" }, { dataDir: xdg });
    const mainRefused = catchRunError(() =>
      appendBoardMessage(run.runDir, { from: "coordinator", text: "@#main channel news" }, { dataDir: xdg }),
    );
    expect(mainRefused.code).toBe("invalid_board_message");
    expect(mainRefused.message).toContain("@all");
    const parserPost = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "@#parser parse this", channel: "parser" },
      { dataDir: xdg },
    ); // 1
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain parser post", channel: "parser" }, { dataDir: xdg }); // 2
    const routed = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "look here", mentions: ["@#parser"] },
      { dataDir: xdg },
    ); // 3 (home main, addressed to parser)
    expect(parserPost).toMatchObject({ channel: "parser", channels: ["parser"], mentions: [] });
    // Explicit "@#parser" in mentions routes to channels, not member mentions.
    expect(routed).toMatchObject({ channel: "main", channels: ["parser"], mentions: [] });

    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    // #587/#1112: @#main is refused before writing; default
    // (mentionsOnly=true, subscribed=["main"]) wakes on none of these.
    expect(messagesFor("alice", all, 0).map((m) => m.seq)).toEqual([]);
    // mentionsOnly:false + default subscribed ["main"]: any main-home post
    // wakes (only seq 3, routed home main); parser-home posts still do not wake.
    expect(messagesFor("alice", all, 0, undefined, { mentionsOnly: false }).map((m) => m.seq)).toEqual([3]);
    // Subscribed to parser: @#parser wakes from ANY home channel (seq 1
    // home+addressed, seq 3 addressed from main); plain parser post wakes
    // only with mentionsOnly:false.
    expect(
      messagesFor("alice", all, 0, undefined, { subscribedChannels: ["parser"] }).map((m) => m.seq),
    ).toEqual([1, 3]);
    expect(
      messagesFor("alice", all, 0, undefined, { mentionsOnly: false, subscribedChannels: ["parser"] }).map((m) => m.seq),
    ).toEqual([1, 2, 3]);
    // Direct predicate parity on partial messages (no stored fields).
    expect(wakesMember({ from: "coordinator", text: "@#main hi", mentions: [] }, "alice")).toBe(false);
    expect(wakesMember({ from: "coordinator", text: "@#parser hi", mentions: [] }, "alice")).toBe(false);
    expect(
      wakesMember({ from: "coordinator", text: "@#parser hi", mentions: [] }, "alice", {
        subscribedChannels: ["parser"],
      }),
    ).toBe(true);
    expect(
      wakesMember({ from: "coordinator", text: "plain", mentions: [], channel: "main", channels: [] }, "alice", {
        mentionsOnly: false,
        subscribedChannels: [],
      }),
    ).toBe(false);
  });

  test("#318 readBoardForChannel filters by home channel; '*' reads all; sinceSeq composes", () => {
    const { xdg, project } = makeTemp();
    const handle = createRun(project, { dataDir: xdg, runId: "run-318" });
    addMember(handle.runDir, { name: "alice" }, { dataDir: xdg });
    const opts = { dataDir: xdg };
    createChannel(handle.runDir, { name: "ops" }, opts);
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "main one" }, opts);
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "ops one", channel: "ops" }, opts);
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "main two" }, opts);
    appendBoardMessage(handle.runDir, { from: "alice", text: "ops two", channel: "ops" }, opts);

    expect(readBoardForChannel(handle.runDir, "ops", 0, opts).map((m) => m.seq)).toEqual([2, 4]);
    expect(readBoardForChannel(handle.runDir, "main", 0, opts).map((m) => m.seq)).toEqual([1, 3]);
    expect(readBoardForChannel(handle.runDir, "*", 0, opts).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(readBoardForChannel(handle.runDir, "ops", 2, opts).map((m) => m.seq)).toEqual([4]);
    expect(readBoardForChannel(handle.runDir, "nosuchchannel", 0, opts)).toEqual([]);
    expectCode(() => readBoardForChannel(handle.runDir, "Bad Channel", 0, opts), "invalid_input");
    expectCode(() => readBoardForChannel(handle.runDir, "", 0, opts), "invalid_input");
  });

  test("#318 doneMessage accepts a home channel; absent channel stays keyless", () => {
    expect(doneMessage("landed", "alice", "ops")).toEqual({
      from: "alice",
      text: "[done] landed",
      mentions: ["coordinator"],
      kind: "done",
      channel: "ops",
    });
    expect("channel" in doneMessage("landed", "alice")).toBe(false);
    expectCode(() => doneMessage("landed", "alice", "Bad Channel"), "invalid_board_message");
  });

  test("own-post variants never wake (#241): case/@/space author forms are all own", () => {
    const variants = ["alice", "ALICE", "Alice", "@alice", "@@alice", " alice ", "alice "];
    const messages = variants.map((from, i) => ({
      seq: i + 1,
      from,
      text: "@all hi",
      mentions: ["all"],
      channel: "main",
      channels: [] as string[],
      kind: "message" as const,
    }));
    expect(messagesFor("alice", messages, 0)).toEqual([]);
    expect(messagesFor("ALICE", messages, 0)).toEqual([]);
    for (const message of messages) {
      expect(wakesMember(message, "alice")).toBe(false);
    }
    // Everyone else still wakes on the same @all posts.
    expect(messagesFor("bob", messages, 0).map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("empty/blank member fails invalid_input (#155 class): messagesFor and wakesMember never wake-on-everything", () => {
    const messages = [
      { seq: 1, from: "coordinator", text: "@all hi", mentions: ["all"], channel: "main", channels: [], kind: "message" as const },
    ];
    for (const blank of ["", "   ", "@", "\u00a0"]) {
      expectCode(() => messagesFor(blank, messages, 0), "invalid_input");
      expectCode(() => wakesMember(messages[0] as never, blank), "invalid_input");
    }
    expectCode(() => messagesFor("", [], 0), "invalid_input");
  });

  test("legacy uppercase stored board parses and wakes case-insensitively (#251 read tolerance)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const lines = [
      JSON.stringify({ seq: 1, from: "Alice", text: "@BOB brief", mentions: ["BOB", "@#Parser"], kind: "message" }),
      JSON.stringify({ seq: 2, from: "@alice", text: "@all hi", kind: "message" }),
    ];
    writeFileSync(join(run.runDir, "board.jsonl"), `${lines.join("\n")}\n`);
    const messages = readBoard(run.runDir, 0, { dataDir: xdg });
    // Stored author preserved verbatim; mentions normalized lowercase at
    // parse, "@#Parser" routed to channels; missing channel defaults main,
    // missing mentions derive from text.
    expect(messages[0]).toEqual({
      seq: 1,
      from: "Alice",
      text: "@BOB brief",
      mentions: ["bob"],
      channel: "main",
      channels: ["parser"],
      kind: "message",
    });
    expect(messages[1]).toMatchObject({ from: "@alice", mentions: ["all"], channel: "main", channels: [] });
    // bob wakes on both (mention + @all); alice wakes on neither (both own
    // under normalized compare, #241); lookup member case does not matter.
    expect(messagesFor("bob", messages, 0).map((m) => m.seq)).toEqual([1, 2]);
    expect(messagesFor("alice", messages, 0)).toEqual([]);
    expect(wakesMember({ from: "coordinator", text: "@alice hi", mentions: [] }, "ALICE")).toBe(true);
    // New writes still reject uppercase authors (write path stays strict).
    expectCode(() => appendBoardMessage(run.runDir, { from: "Alice", text: "hi" }, { dataDir: xdg }), "invalid_board_message");
    expectCode(() => doneMessage("landed", "Alice"), "invalid_board_message");
  });

  test("@all self-ack sequence (#242 core part): own @all never wakes its author, legit cross-acks do", () => {
    // coordinator "@all ack" wakes the completed member; the member's
    // "@coordinator done-shape ack @all" wakes the coordinator; NO agent
    // wakes on its OWN @all, across case/@ author variants. The residual
    // agent-to-agent @all loop is a prompt/Tier-3 dedupe problem (see the
    // wakesMember doc) — the predicate must not invent loop counters.
    const messages = [
      { seq: 1, from: "coordinator", text: "@all ack", mentions: ["all"], channel: "main", channels: [], kind: "message" as const },
      { seq: 2, from: "alice", text: "@coordinator done-shape ack @all", mentions: ["coordinator", "all"], channel: "main", channels: [], kind: "message" as const },
      { seq: 3, from: "@Alice", text: "@all self ack variant", mentions: ["all"], channel: "main", channels: [], kind: "message" as const },
    ];
    expect(messagesFor("alice", messages, 0).map((m) => m.seq)).toEqual([1]);
    expect(messagesFor("coordinator", messages, 0).map((m) => m.seq)).toEqual([2, 3]);
    expect(messagesFor("bob", messages, 0).map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(wakesMember(messages[0] as never, "coordinator")).toBe(false);
    expect(wakesMember(messages[2] as never, "alice")).toBe(false);
    expect(wakesMember(messages[2] as never, "coordinator")).toBe(true);
  });

  test("doneMessage builds a structured done post for the coordinator", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alpha-1" }, { dataDir: xdg });
    expect(doneMessage("tests pass")).toEqual({
      from: "coordinator",
      text: "[done] tests pass",
      mentions: ["coordinator"],
      kind: "done",
    });
    const done = doneMessage("store implemented", "alpha-1");
    const posted = appendBoardMessage(run.runDir, done, { dataDir: xdg });
    expect(posted.kind).toBe("done");
    expect(posted.text).toBe("[done] store implemented");
    expect(readBoardForMember(run.runDir, "coordinator", 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
    // #251 split: the done post is VISIBLE to alpha-1 by seq, but does not WAKE alpha-1.
    expect(readBoardForMember(run.runDir, "alpha-1", 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
    expect(messagesFor("alpha-1", run.runDir, 0, { dataDir: xdg })).toEqual([]);
    expect(messagesFor("coordinator", run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
    expectCode(() => doneMessage("  "), "invalid_board_message");
  });
});

describe("view validation (§8)", () => {
  test("a valid view passes validation and is written atomically", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const view = validView();
    expect(validateView(view) as unknown).toEqual(view);
    const written = writeView(run.runDir, view, { dataDir: xdg });
    expect(written.as_of_seq).toBe(3);
    const file = join(run.runDir, "view.json");
    expect(existsSync(file)).toBe(true);
    expect(rec(JSON.parse(readFileSync(file, "utf8")) as unknown)["headline"]).toBe("Core store underway");
    expect(existsSync(join(run.runDir, "view.json.tmp-1"))).toBe(false);
  });

  const invalidViews: Array<[string, (view: Record<string, unknown>) => void]> = [
    ["missing headline", (v) => delete v["headline"]],
    ["empty version string", (v) => (v["version"] = "")],
    ["whitespace version string", (v) => (v["version"] = "   ")],
    ["null version", (v) => (v["version"] = null)],
    ["empty updated_at", (v) => (v["updated_at"] = "")],
    ["whitespace updated_at", (v) => (v["updated_at"] = "   ")],
    ["empty headline", (v) => (v["headline"] = "")],
    ["non-string headline", (v) => (v["headline"] = 42)],
    ["empty phase label", (v) => (rec(v["phase"])["label"] = "")],
    ["non-string phase label", (v) => (rec(v["phase"])["label"] = 42)],
    ["negative phase index", (v) => (rec(v["phase"])["index"] = -1)],
    [
      "zero phase total",
      (v) => {
        rec(v["phase"])["index"] = 0;
        rec(v["phase"])["total"] = 0;
      },
    ],
    ["negative as_of_seq", (v) => (v["as_of_seq"] = -1)],
    ["fractional as_of_seq", (v) => (v["as_of_seq"] = 1.5)],
    ["bad workstream state enum", (v) => (items(v["workstreams"])[0]!["state"] = "running")],
    ["bad attention kind enum", (v) => (items(v["attention"])[0]!["kind"] = "urgent")],
    ["bad risk severity enum", (v) => (items(v["risks"])[0]!["severity"] = "critical")],
    ["bad thread id", (v) => (items(v["threads"])[0]!["id"] = "Bad_Id")],
    ["overlong thread id", (v) => (items(v["threads"])[0]!["id"] = "a".repeat(41))],
    ["bad nested item id", (v) => (items(v["milestones"])[0]!["id"] = "NOPE")],
    ["zero threads", (v) => (v["threads"] = [])],
    [
      "seven threads",
      (v) => (v["threads"] = Array.from({ length: 7 }, (_, i) => ({ id: `t-${i}` }))),
    ],
    ["one reel frame", (v) => (rec(v["reel"])["frames"] = [{}])],
    [
      "25 reel frames",
      (v) => (rec(v["reel"])["frames"] = Array.from({ length: 25 }, () => ({}))),
    ],
    ["phase index beyond total", (v) => (rec(v["phase"])["index"] = 9)],
    ["oversize view", (v) => (v["headline"] = "x".repeat(70_000))],
  ];

  for (const [name, mutate] of invalidViews) {
    test(`invalid view refused: ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const view = validView();
      mutate(view);
      expectCode(() => validateView(view), "invalid_view");
      expectCode(() => writeView(run.runDir, view, { dataDir: xdg }), "invalid_view");
      expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    });
  }

  test("a refused view write leaves the previous view.json untouched", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writeView(run.runDir, validView(), { dataDir: xdg });
    const before = readFileSync(join(run.runDir, "view.json"), "utf8");
    const bad = validView();
    items(bad["workstreams"])[0]!["state"] = "nope";
    expectCode(() => writeView(run.runDir, bad, { dataDir: xdg }), "invalid_view");
    expect(readFileSync(join(run.runDir, "view.json"), "utf8")).toBe(before);
  });
});

describe("plan validation (§8)", () => {
  test("a valid plan passes validation and is written atomically", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const plan = validPlan();
    expect(validatePlan(plan) as unknown).toEqual(plan);
    writePlan(run.runDir, plan, { dataDir: xdg });
    const file = join(run.runDir, "plan.json");
    expect(existsSync(file)).toBe(true);
    expect(rec(JSON.parse(readFileSync(file, "utf8")) as unknown)["goal"]).toEqual(
      rec(plan["goal"]),
    );
  });

  const invalidPlans: Array<[string, (plan: Record<string, unknown>) => void]> = [
    ["missing goal", (p) => delete p["goal"]],
    ["empty title", (p) => (rec(p["goal"])["title"] = "  ")],
    ["title under 4 words (F11)", (p) => (rec(p["goal"])["title"] = "Ship it now")],
    ["title over 8 words", (p) => (rec(p["goal"])["title"] = "one two three four five six seven eight nine")],
    ["line over 12 words", (p) => (rec(p["goal"])["line"] = Array.from({ length: 13 }, (_, i) => `w${i}`).join(" "))],
    ["non-string task", (p) => (rec(p["tasks"])["alpha-1"] = 42)],
    ["zero threads", (p) => (p["threads"] = [])],
    [
      "seven threads",
      (p) =>
        (p["threads"] = Array.from({ length: 7 }, (_, i) => ({
          id: `t-${i}`,
          title: "T",
          goal: "G",
          tasks: ["x"],
        }))),
    ],
    ["bad thread id", (p) => (items(p["threads"])[0]!["id"] = "Bad_Id")],
    ["thread missing tasks", (p) => delete items(p["threads"])[0]!["tasks"]],
    ["thread empty title", (p) => (items(p["threads"])[0]!["title"] = "")],
    ["thread empty tasks array", (p) => (items(p["threads"])[0]!["tasks"] = [])],
    ["thread missing goal", (p) => delete items(p["threads"])[0]!["goal"]],
    ["thread empty goal", (p) => (items(p["threads"])[0]!["goal"] = "")],
    ["thread whitespace goal", (p) => (items(p["threads"])[0]!["goal"] = "   ")],
    ["thread non-string goal", (p) => (items(p["threads"])[0]!["goal"] = 42)],
  ];

  for (const [name, mutate] of invalidPlans) {
    test(`invalid plan refused: ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const plan = validPlan();
      mutate(plan);
      expectCode(() => validatePlan(plan), "invalid_plan");
      expectCode(() => writePlan(run.runDir, plan, { dataDir: xdg }), "invalid_plan");
      expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    });
  }

  test("thread tasks also accept a string or a member->task record", () => {
    const asString = validPlan();
    items(asString["threads"])[0]!["tasks"] = "do the thing";
    expect(validatePlan(asString).threads[0]?.tasks).toBe("do the thing");
    const asRecord = validPlan();
    items(asRecord["threads"])[0]!["tasks"] = { "alpha-1": "do the thing" };
    expect(validatePlan(asRecord).threads[0]?.tasks).toEqual({ "alpha-1": "do the thing" });
  });
});

describe("quota gate (§5, runtime-governed)", () => {
  test("positive allowance passes; exhausted allowance refuses", () => {
    expect(() => assertModelAvailable({ quotaRemaining: 3 })).not.toThrow();
    expectCode(() => assertModelAvailable({ quotaRemaining: 0 }), "quota_exhausted");
    expectCode(() => assertModelAvailable({ quotaRemaining: -1 }), "quota_exhausted");
  });

  test("credits flags permit proceeding when exhausted; NaN is refused", () => {
    expect(() => assertModelAvailable({ quotaRemaining: 0, useCredits: true })).not.toThrow();
    expect(() => assertModelAvailable({ quotaRemaining: 0, creditsAvailable: true })).not.toThrow();
    expectCode(
      () => assertModelAvailable({ quotaRemaining: 0, creditsAvailable: false }),
      "quota_exhausted",
    );
    expectCode(() => assertModelAvailable({ quotaRemaining: Number.NaN }), "invalid_input");
  });
});

// Tier 2B schema/bounds suites (#153 #159 #161 #162 #164 #188). Each test
// below fails on the pre-fix core (caps, vacuous plans, duplicate ids, raw
// TypeErrors, and unbounded error echoes).
describe("Tier 2B payload bounds, artifact strictness, error reflection", () => {
  test("board text cap (#153): exactly-at-cap accepted, cap+1 rejected, multibyte counted in bytes", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
    const atCap = appendBoardMessage(
      run.runDir,
      { from: "alice", text: "x".repeat(MAX_BOARD_TEXT_BYTES) },
      { dataDir: xdg },
    );
    expect(atCap.text.length).toBe(MAX_BOARD_TEXT_BYTES);
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "alice", text: "x".repeat(MAX_BOARD_TEXT_BYTES + 1) },
          { dataDir: xdg },
        ),
      "invalid_board_message",
    );
    // "é" is 2 UTF-8 bytes: 32769 chars < cap chars, but 65538 bytes > cap.
    const multibyteOver = "é".repeat(MAX_BOARD_TEXT_BYTES / 2 + 1);
    expect(multibyteOver.length).toBeLessThan(MAX_BOARD_TEXT_BYTES);
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "alice", text: multibyteOver }, { dataDir: xdg }),
      "invalid_board_message",
    );
    const multibyteAtCap = appendBoardMessage(
      run.runDir,
      { from: "alice", text: "é".repeat(MAX_BOARD_TEXT_BYTES / 2) },
      { dataDir: xdg },
    );
    expect(multibyteAtCap.text.length).toBe(MAX_BOARD_TEXT_BYTES / 2);
  });

  test("appendBoardMessage mentions/kind type confusion fails with coded RunError, never raw TypeError (#415)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg }); // #312 registry seam
    const asInput = (value: unknown): never => value as never;
    for (const mentions of [123, {}, "alice", null, [123], [null]]) {
      expectCode(
        () => appendBoardMessage(run.runDir, asInput({ from: "alice", text: "hi", mentions }), { dataDir: xdg }),
        "invalid_board_message",
      );
    }
    for (const kind of [null, 123, {}]) {
      expectCode(
        () => appendBoardMessage(run.runDir, asInput({ from: "alice", text: "hi", kind }), { dataDir: xdg }),
        "invalid_board_message",
      );
    }
    // Nothing was persisted by the refused posts.
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toEqual([]);
    // Correctly-typed mentions (member + @#channel routing) still work.
    createChannel(run.runDir, { name: "ops" }, { dataDir: xdg });
    addMember(run.runDir, { name: "bob" }, { dataDir: xdg });
    const ok = appendBoardMessage(
      run.runDir,
      { from: "alice", text: "hi", mentions: ["bob", "@#ops"] },
      { dataDir: xdg },
    );
    expect(ok.mentions).toContain("bob");
    expect(ok.channels).toContain("ops");
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toHaveLength(1);
  });

  test("registry strings refuse CR/LF/control characters so model refs cannot forge status lines (#412)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    for (const model of [
      { id: "m\nFORGED members=999", providerID: "p" },
      { id: "m", providerID: "p\rFORGED" },
      { id: "m", providerID: "p", variant: "high\nFORGED" },
      { id: "m", providerID: "p", variant: "hi\u0000ght" },
    ]) {
      expectCode(
        () => addMember(run.runDir, { name: "alpha", model }, { dataDir: xdg }),
        "invalid_member",
      );
    }
    expect(() => getMember(run.runDir, "alpha", { dataDir: xdg })).toThrow();
    addMember(run.runDir, { name: "alpha", model: { id: "m1", providerID: "p1" } }, { dataDir: xdg });
    expectCode(
      () => updateMember(run.runDir, "alpha", { model: { id: "bad\nFORGED", providerID: "p" } }, { dataDir: xdg }),
      "invalid_member",
    );
    expect(getMember(run.runDir, "alpha", { dataDir: xdg }).model).toEqual({ id: "m1", providerID: "p1" });
  });

  test("doneMessage respects the board text cap (#153)", () => {
    expect(doneMessage("x".repeat(MAX_BOARD_TEXT_BYTES - "[done] ".length)).text.length).toBe(
      MAX_BOARD_TEXT_BYTES,
    );
    expectCode(() => doneMessage("x".repeat(MAX_BOARD_TEXT_BYTES)), "invalid_board_message");
  });

  test("run goal cap (#153): exactly-at-cap accepted, cap+1 and multibyte-over rejected", () => {
    const { xdg, project } = makeTemp();
    const atCap = createRun(project, {
      dataDir: xdg,
      runId: "run-at-cap",
      goal: "g".repeat(MAX_GOAL_BYTES),
    });
    expect(atCap.goal?.length).toBe(MAX_GOAL_BYTES);
    expectCode(
      () =>
        createRun(project, {
          dataDir: xdg,
          runId: "run-over",
          goal: "g".repeat(MAX_GOAL_BYTES + 1),
        }),
      "invalid_input",
    );
    expectCode(
      () =>
        createRun(project, {
          dataDir: xdg,
          runId: "run-multi",
          goal: "é".repeat(MAX_GOAL_BYTES / 2 + 1),
        }),
      "invalid_input",
    );
  });

  test("plan serialized cap (#153/#614): written pretty exactly-at-cap accepted, cap+1 rejected, bytes not chars", () => {
    const prettyBytes = (value: unknown): number =>
      Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    // #421: plans are closed shapes, so the filler lives in the allowed
    // tasks value (same boundary assertions, no extra top-level key).
    const base = validPlan();
    const emptyBytes = prettyBytes({ ...base, tasks: { "alpha-1": "" } });
    const fillerLen = MAX_PLAN_BYTES - emptyBytes;
    const atCap = { ...base, tasks: { "alpha-1": "x".repeat(fillerLen) } };
    expect(prettyBytes(atCap)).toBe(MAX_PLAN_BYTES);
    expect(validatePlan(atCap) as unknown).toEqual(atCap);

    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const overCap = { ...base, tasks: { "alpha-1": "x".repeat(fillerLen + 1) } };
    expect(prettyBytes(overCap)).toBe(MAX_PLAN_BYTES + 1);
    // Disagreement window: compact <= cap but written pretty > cap. Validator
    // and writer must AGREE — both refuse (the written form governs, #614).
    expect(Buffer.byteLength(JSON.stringify(overCap), "utf8")).toBeLessThanOrEqual(MAX_PLAN_BYTES);
    expectCode(() => validatePlan(overCap), "invalid_plan");
    expectCode(() => writePlan(run.runDir, overCap, { dataDir: xdg }), "invalid_plan");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    // Exact inclusive boundary on the written form: accepted and writable.
    expect(validatePlan(atCap) as unknown).toEqual(atCap);
    writePlan(run.runDir, atCap, { dataDir: xdg });
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(true);

    const multibyteOver = {
      ...base,
      tasks: { "alpha-1": "é".repeat(MAX_PLAN_BYTES / 2 + 1) },
    };
    expect(JSON.stringify(multibyteOver).length).toBeLessThan(MAX_PLAN_BYTES);
    expect(Buffer.byteLength(JSON.stringify(multibyteOver), "utf8")).toBeGreaterThan(MAX_PLAN_BYTES);
    expectCode(() => validatePlan(multibyteOver), "invalid_plan");
  });

  test("error reflection bounded (#159): huge echoes truncated with marker, newlines escaped", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const memberError = catchRunError(() =>
      appendBoardMessage(
        run.runDir,
        { from: "A".repeat(10_000), text: "hi" },
        { dataDir: xdg },
      ),
    );
    expect(memberError.code).toBe("invalid_board_message");
    expect(memberError.message.length).toBeLessThan(400);
    expect(memberError.message).toContain("…");
    expect(memberError.message.startsWith("message author is not a valid member name: ")).toBe(true);

    const newlineError = catchRunError(() =>
      appendBoardMessage(run.runDir, { from: "alice\nFAKE-LOG", text: "hi" }, { dataDir: xdg }),
    );
    expect(newlineError.message).not.toContain("\n");
    expect(newlineError.message).toContain("\\nFAKE-LOG");

    const runIdError = catchRunError(() =>
      createRun(project, { dataDir: xdg, runId: "a".repeat(10_000) }),
    );
    expect(runIdError.code).toBe("invalid_run_id");
    expect(runIdError.message.length).toBeLessThan(400);
    expect(runIdError.message).toContain("…");

    expect(boundedEcho("short")).toBe("short");
    expect(boundedEcho("x".repeat(300))).toHaveLength(201);
    expect(boundedEcho("x".repeat(300))).toContain("…");
    expect(boundedEcho(Object.create(null))).toBe("<unprintable>");
  });

  const vacuousPlans: Array<[string, (plan: Record<string, unknown>) => void]> = [
    ["top-level tasks empty record", (p) => (p["tasks"] = {})],
    ["top-level task empty string", (p) => (rec(p["tasks"])["alpha-1"] = "")],
    ["top-level task whitespace", (p) => (rec(p["tasks"])["alpha-1"] = "   ")],
    ["thread tasks empty-string entry", (p) => (items(p["threads"])[0]!["tasks"] = [""])],
    ["thread tasks whitespace entry", (p) => (items(p["threads"])[0]!["tasks"] = ["   "])],
    ["thread tasks record empty value", (p) => (items(p["threads"])[0]!["tasks"] = { "alpha-1": "" })],
    [
      "thread tasks record whitespace value",
      (p) => (items(p["threads"])[0]!["tasks"] = { "alpha-1": "  " }),
    ],
    ["thread tasks whitespace string", (p) => (items(p["threads"])[0]!["tasks"] = "   ")],
    ["goal line empty", (p) => (rec(p["goal"])["line"] = "")],
    ["goal line whitespace", (p) => (rec(p["goal"])["line"] = "   ")],
  ];

  for (const [name, mutate] of vacuousPlans) {
    test(`vacuous plan refused (#161): ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const plan = validPlan();
      mutate(plan);
      expectCode(() => validatePlan(plan), "invalid_plan");
      expectCode(() => writePlan(run.runDir, plan, { dataDir: xdg }), "invalid_plan");
      expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    });
  }

  test("plan goal word boundaries accepted (#188): title 8 words, line 12 words", () => {
    const plan = validPlan();
    rec(plan["goal"])["title"] = "one two three four five six seven eight";
    rec(plan["goal"])["line"] = Array.from({ length: 12 }, (_, i) => `w${i}`).join(" ");
    expect(validatePlan(plan) as unknown).toEqual(plan);
  });

  test("duplicate thread ids refused in view and plan (#164)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const view = validView();
    view["threads"] = [{ id: "t-1" }, { id: "t-1" }];
    expectCode(() => validateView(view), "invalid_view");
    expectCode(() => writeView(run.runDir, view, { dataDir: xdg }), "invalid_view");
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);

    const plan = validPlan();
    items(plan["threads"]).push({ id: "thread-1", title: "again", goal: "dup", tasks: ["y"] });
    expectCode(() => validatePlan(plan), "invalid_plan");
    expectCode(() => writePlan(run.runDir, plan, { dataDir: xdg }), "invalid_plan");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
  });

  test("view size gate measures the written (pretty) form in both validator and writer (#423)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const prettyBytes = (v: unknown): number =>
      Buffer.byteLength(`${JSON.stringify(v, null, 2)}\n`, "utf8");
    // Disagreement window: compact <64KB but pretty >=64KB. Validator and
    // writer must AGREE — both refuse (the written form governs).
    const windowed = validView();
    windowed["attention"] = Array.from({ length: 800 }, () => ({ text: "x".repeat(60) }));
    expect(Buffer.byteLength(JSON.stringify(windowed), "utf8")).toBeLessThan(64 * 1024);
    expect(prettyBytes(windowed)).toBeGreaterThanOrEqual(64 * 1024);
    expectCode(() => validateView(windowed), "invalid_view");
    expectCode(() => writeView(run.runDir, windowed, { dataDir: xdg }), "invalid_view");
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    // Exact exclusive boundary on the written form: 65535 accepted, 65536 refused.
    const base = validView();
    const headline = String(base["headline"]);
    const fillerLen = 64 * 1024 - 1 - (prettyBytes(base) - headline.length);
    const atBoundary = validView();
    atBoundary["headline"] = "x".repeat(fillerLen);
    expect(prettyBytes(atBoundary)).toBe(64 * 1024 - 1);
    expect(validateView(atBoundary) as unknown).toEqual(atBoundary);
    writeView(run.runDir, atBoundary, { dataDir: xdg });
    const overBoundary = validView();
    overBoundary["headline"] = "x".repeat(fillerLen + 1);
    overBoundary["as_of_seq"] = 4;
    expect(prettyBytes(overBoundary)).toBe(64 * 1024);
    expectCode(() => validateView(overBoundary), "invalid_view");
    expectCode(() => writeView(run.runDir, overBoundary, { dataDir: xdg }), "invalid_view");
  });

  test("duplicate ids refused in every view list and reel frames (#422)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    for (const listKey of ["attention", "workstreams", "milestones", "risks"] as const) {
      const view = validView();
      view[listKey] = [{ id: "dup-1" }, { id: "dup-1" }];
      const err = catchRunError(() => validateView(view));
      expect(err.code).toBe("invalid_view");
      expect(err.message).toContain("duplicate");
      expectCode(() => writeView(run.runDir, view, { dataDir: xdg }), "invalid_view");
    }
    // Reel frame ids: duplicates across frames refuse.
    const framed = validView();
    framed["reel"] = { frames: [{ id: "frame-1", headline: "a" }, { id: "frame-1", headline: "b" }] };
    expectCode(() => validateView(framed), "invalid_view");
    expectCode(() => writeView(run.runDir, framed, { dataDir: xdg }), "invalid_view");
    // An item id colliding with a thread id refuses (ids key one namespace).
    const colliding = validView();
    colliding["attention"] = [{ id: "thread-1" }];
    const collideErr = catchRunError(() => validateView(colliding));
    expect(collideErr.code).toBe("invalid_view");
    expect(collideErr.message).toContain("duplicate");
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
  });

  test("view/plan enumerated shapes are closed: unknown keys refused everywhere, reel frames must be strings or objects (#421)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const badViews: Array<Record<string, unknown>> = [];
    const extraTop = validView();
    extraTop["EXTRA_TOP"] = true;
    badViews.push(extraTop);
    const evilPhase = validView();
    rec(evilPhase["phase"])["EVIL"] = true;
    badViews.push(evilPhase);
    const extraReel = validView();
    rec(extraReel["reel"])["bonus"] = 1;
    badViews.push(extraReel);
    const scalarFrames = validView();
    scalarFrames["reel"] = { frames: [1, null] };
    badViews.push(scalarFrames);
    const boolFrames = validView();
    boolFrames["reel"] = { frames: [true, []] };
    badViews.push(boolFrames);
    for (const bad of badViews) {
      expectCode(() => validateView(bad), "invalid_view");
      expectCode(() => writeView(run.runDir, bad, { dataDir: xdg }), "invalid_view");
    }
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);

    const badPlans: Array<Record<string, unknown>> = [];
    const extraPlan = validPlan();
    extraPlan["EXTRA_PLAN"] = true;
    badPlans.push(extraPlan);
    const extraGoal = validPlan();
    rec(extraGoal["goal"])["EXTRA_GOAL"] = true;
    badPlans.push(extraGoal);
    const extraThread = validPlan();
    items(extraThread["threads"])[0]!["EXTRA_THREAD"] = true;
    badPlans.push(extraThread);
    for (const bad of badPlans) {
      expectCode(() => validatePlan(bad), "invalid_plan");
      expectCode(() => writePlan(run.runDir, bad, { dataDir: xdg }), "invalid_plan");
    }
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    // String and object frames (both shipped fixture styles) still pass.
    const stringFrames = validView();
    stringFrames["reel"] = { frames: ["first", "second"] };
    expect(validateView(stringFrames) as unknown).toEqual(stringFrames);
  });

  test("plan task member keys must be valid member names in top-level and thread-record forms (#419)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    for (const key of ["../evil", "A B\nC", "@all", "🚀x", "Alice", "a".repeat(25), "a b", "-abc", "a".repeat(60_000)]) {
      const plan = validPlan();
      plan["tasks"] = { [key]: "do the thing" };
      const err = catchRunError(() => validatePlan(plan));
      expect(err.code).toBe("invalid_plan");
      expect(err.message).toContain("member");
      expectCode(() => writePlan(run.runDir, plan, { dataDir: xdg }), "invalid_plan");
    }
    const threadBad = validPlan();
    items(threadBad["threads"])[0]!["tasks"] = { "../evil2": "do the thing" };
    expectCode(() => validatePlan(threadBad), "invalid_plan");
    expectCode(() => writePlan(run.runDir, threadBad, { dataDir: xdg }), "invalid_plan");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    // Pattern-valid keys (incl. the coordinator standing name and #633
    // underscore/digit-leading names) still pass.
    const ok = validPlan();
    ok["tasks"] = { coordinator: "coordinate", a: "single char", parser_2: "underscore", "2fa": "digit" };
    items(ok["threads"])[0]!["tasks"] = { "alpha-1": "do the thing" };
    expect(validatePlan(ok) as unknown).toEqual(ok);
  });

  test("writePlan/writeView reject non-object inputs with coded RunError, never raw TypeError (#162)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    for (const bad of [null, [], "x", 42, { goal: 42 }]) {
      expectCode(() => writePlan(run.runDir, bad, { dataDir: xdg }), "invalid_plan");
      expectCode(() => writeView(run.runDir, bad, { dataDir: xdg }), "invalid_view");
    }
    const planBadGoal = validPlan();
    planBadGoal["goal"] = 42;
    expectCode(() => writePlan(run.runDir, planBadGoal, { dataDir: xdg }), "invalid_plan");
    const viewBadGoal = validView();
    viewBadGoal["goal"] = 42;
    expectCode(() => writeView(run.runDir, viewBadGoal, { dataDir: xdg }), "invalid_view");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
  });

  test("non-serializable artifact extras rejected with coded RunError (#162)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const circularPlan: Record<string, unknown> = { ...validPlan() };
    circularPlan["self"] = circularPlan;
    const circularView: Record<string, unknown> = { ...validView() };
    circularView["self"] = circularView;
    const badPlans: unknown[] = [
      { ...validPlan(), extra: 10n },
      circularPlan,
      { ...validPlan(), extraFn: () => 1 },
      { ...validPlan(), extra: undefined },
      { ...validPlan(), extra: Number.NaN },
    ];
    for (const bad of badPlans) {
      expectCode(() => validatePlan(bad), "invalid_plan");
      expectCode(() => writePlan(run.runDir, bad, { dataDir: xdg }), "invalid_plan");
    }
    const badViews: unknown[] = [
      { ...validView(), extra: 10n },
      circularView,
      { ...validView(), extraFn: () => 1 },
      { ...validView(), extra: undefined },
    ];
    for (const bad of badViews) {
      expectCode(() => validateView(bad), "invalid_view");
      expectCode(() => writeView(run.runDir, bad, { dataDir: xdg }), "invalid_view");
    }

    const getterPlan = validPlan();
    Object.defineProperty(getterPlan, "goal", {
      enumerable: true,
      get: () => {
        throw new Error("getter boom");
      },
    });
    expectCode(() => validatePlan(getterPlan), "invalid_plan");
    const getterView = validView();
    Object.defineProperty(getterView, "headline", {
      enumerable: true,
      get: () => {
        throw new Error("getter boom");
      },
    });
    expectCode(() => validateView(getterView), "invalid_view");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
  });

  test("view audit (#188): object goal rejected; any nested id must match the §8 pattern", () => {
    const objectGoal = validView();
    objectGoal["goal"] = { title: "Ship the core store", line: "Build it" };
    expectCode(() => validateView(objectGoal), "invalid_view");

    const badPhaseId = validView();
    rec(badPhaseId["phase"])["id"] = "BAD_ID";
    expectCode(() => validateView(badPhaseId), "invalid_view");

    const badFrameId = validView();
    rec(badFrameId["reel"])["frames"] = [{ id: "NOPE" }, {}];
    expectCode(() => validateView(badFrameId), "invalid_view");

    const badNestedId = validView();
    items(badNestedId["workstreams"])[0]!["child"] = { id: "BAD_ID" };
    expectCode(() => validateView(badNestedId), "invalid_view");
  });
});

// Regression suites for the Tier 1A audit issues (#224-#231, #248, #189,
// #249, #154). Each test below fails on the pre-fix core.

describe("board lock stale reclaim (#224/#248/#189)", () => {
  test("dead-pid lock reports stale, recovers once, then appends with monotonic seq", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "before crash" }, { dataDir: xdg });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    writeFileSync(lockPath, deadLockToken());

    const status = boardLockStatus(run.runDir, { dataDir: xdg });
    expect(status.state).toBe("stale");
    expect(status.lockPath).toBe(lockPath);
    expect(status.ownerPid).toBe(findDeadPid());

    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    // Second recovery: nothing stale left to remove.
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(false);
    expect(boardLockStatus(run.runDir, { dataDir: xdg }).state).toBe("none");

    const after = appendBoardMessage(run.runDir, { from: "w1", text: "after recovery" }, { dataDir: xdg });
    expect(after.seq).toBe(2);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2]);
  });

  test("append reclaims a dead-owner lock immediately instead of timing out", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    writeFileSync(join(run.runDir, "board.jsonl.lock"), deadLockToken());
    const started = Date.now();
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "reclaimed" }, { dataDir: xdg });
    expect(posted.seq).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
  });

  test("live lock (own pid token) is reported live and never reclaimed", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    const token = `${process.pid}:deadbeefdeadbeefdeadbeefdeadbeef`;
    writeFileSync(lockPath, token);
    const status = boardLockStatus(run.runDir, { dataDir: xdg });
    expect(status).toEqual({ state: "live", lockPath, ownerPid: process.pid });
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(false);
    expect(readFileSync(lockPath, "utf8")).toBe(token);
  });

  test("fresh empty lock is unknown and not reclaimed inside the writer grace window (#302)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    writeFileSync(lockPath, "");
    expect(boardLockStatus(run.runDir, { dataDir: xdg })).toEqual({
      state: "unknown",
      lockPath,
      ownerPid: null,
    });
    // A live writer sits between O_EXCL create and token write with an
    // empty file; a fresh empty lock must never be stolen on first sight.
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  test("aged empty lock is unknown, recoverable, and appends without the 10s wedge (#302)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    writeFileSync(lockPath, "");
    const aged = new Date(Date.now() - 10_000);
    utimesSync(lockPath, aged, aged);
    expect(boardLockStatus(run.runDir, { dataDir: xdg })).toEqual({
      state: "unknown",
      lockPath,
      ownerPid: null,
    });
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(false);
    expect(boardLockStatus(run.runDir, { dataDir: xdg }).state).toBe("none");
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "after recovery" }, { dataDir: xdg });
    expect(posted.seq).toBe(1);
  });

  test("fresh empty lock is reclaimed by append after the grace window, not at the 10s deadline (#302)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    writeFileSync(join(run.runDir, "board.jsonl.lock"), "");
    const started = Date.now();
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "reclaimed" }, { dataDir: xdg });
    expect(posted.seq).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
  });

  test("fresh garbage lock is reclaimed by a writer after the grace window, not at the 10s deadline (#435)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    // Exact Wave-2 repro shape: unparsable token at the real lock path,
    // written moments before the writer runs.
    writeFileSync(lockPath, "garbage-no-pid");
    expect(boardLockStatus(run.runDir, { dataDir: xdg }).state).toBe("unknown");
    const started = Date.now();
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "reclaimed" }, { dataDir: xdg });
    expect(posted.seq).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(lockPath)).toBe(false);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
  });

  test("aged garbage locks are recoverable like empty locks (#302/#435)", () => {
    for (const garbage of ["garbage-no-pid", "12345", "999999:zz", "  \n"]) {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const lockPath = join(run.runDir, "board.jsonl.lock");
      writeFileSync(lockPath, garbage);
      const aged = new Date(Date.now() - 10_000);
      utimesSync(lockPath, aged, aged);
      expect(boardLockStatus(run.runDir, { dataDir: xdg }).state).toBe("unknown");
      expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    }
  });

  test("symlinked or non-regular lock is unknown and never reclaimed (#302 fail-closed residue)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    const target = join(run.runDir, "elsewhere.lock");
    writeFileSync(target, "");
    const aged = new Date(Date.now() - 10_000);
    utimesSync(target, aged, aged);
    symlinkSync(target, lockPath);
    expect(boardLockStatus(run.runDir, { dataDir: xdg }).state).toBe("unknown");
    expect(recoverStaleBoardLock(run.runDir, { dataDir: xdg })).toBe(false);
    expect(existsSync(lockPath)).toBe(true);

    const run2 = createRun(project, { dataDir: xdg, runId: "run-2" });
    const dirLockPath = join(run2.runDir, "board.jsonl.lock");
    mkdirSync(dirLockPath);
    expect(boardLockStatus(run2.runDir, { dataDir: xdg }).state).toBe("unknown");
    expect(recoverStaleBoardLock(run2.runDir, { dataDir: xdg })).toBe(false);
    expect(existsSync(dirLockPath)).toBe(true);
  });
});

describe("torn board tail (#226/#227/#228)", () => {
  test("unterminated torn final line is ignored on read and healed on append", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m2" }, { dataDir: xdg });
    appendFileSync(join(run.runDir, "board.jsonl"), '{"seq":3,"from":"w1","text":"torn-no-newline');

    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2]);
    const healed = appendBoardMessage(run.runDir, { from: "w1", text: "after" }, { dataDir: xdg });
    expect(healed.seq).toBe(3);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => `${m.seq}:${m.text}`)).toEqual([
      "1:m1",
      "2:m2",
      "3:after",
    ]);
  });

  test("garbage-only unterminated board fails closed on read/append, repairBoard heals (#313)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writeFileSync(join(run.runDir, "board.jsonl"), "NOTJSON{{{");
    // A garbage-only unterminated board is corruption, not a healthy empty
    // board: read-only observers (status/monitor) must fail closed.
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    const repaired = repairBoard(run.runDir, { dataDir: xdg });
    expect(repaired.kept).toBe(0);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toEqual([]);
    const healed = appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, { dataDir: xdg });
    expect(healed.seq).toBe(1);
  });

  test("newline-terminated corrupt line still fails closed on read and append", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    appendFileSync(join(run.runDir, "board.jsonl"), '{"seq":2,"from":"w1",broken\n');
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "w1", text: "after" }, { dataDir: xdg }),
      "invalid_board_message",
    );
  });

  test("valid final line without trailing newline is repaired on append, not corrupted", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const first = { seq: 1, from: "w1", text: "no-nl", mentions: [] as string[], kind: "message" as const };
    writeFileSync(join(run.runDir, "board.jsonl"), JSON.stringify(first));
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1]);
    const second = appendBoardMessage(run.runDir, { from: "w1", text: "third" }, { dataDir: xdg });
    expect(second.seq).toBe(2);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => `${m.seq}:${m.text}`)).toEqual([
      "1:no-nl",
      "2:third",
    ]);
  });

  test("tail seq allocation stays correct (and heals) beyond the 64KiB window", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const lines: string[] = [];
    for (let i = 1; i <= 5000; i += 1) {
      lines.push(JSON.stringify({ seq: i, from: "w1", text: `m${i}`, mentions: [], kind: "message" }));
    }
    writeFileSync(join(run.runDir, "board.jsonl"), `${lines.join("\n")}\n`);
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "tail" }, { dataDir: xdg });
    expect(posted.seq).toBe(5001);
    appendFileSync(join(run.runDir, "board.jsonl"), '{"seq":5002,"from":"w1","text":"torn');
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).length).toBe(5001);
    const healed = appendBoardMessage(run.runDir, { from: "w1", text: "healed" }, { dataDir: xdg });
    expect(healed.seq).toBe(5002);
    const all = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(all.length).toBe(5002);
    expect(all.at(-1)?.seq).toBe(5002);
  });
});

describe("FIFO/non-regular store files fail closed instead of hanging (#379)", () => {
  function plantFifo(path: string): void {
    const result = spawnSync("mkfifo", [path], { encoding: "utf8" });
    expect(result.status, `mkfifo ${path}: ${String(result.stderr)}`).toBe(0);
  }

  test("readBoard on a FIFO board.jsonl fails invalid_input promptly, never blocks in open", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    rmSync(join(run.runDir, "board.jsonl"));
    plantFifo(join(run.runDir, "board.jsonl"));
    const started = Date.now();
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_input");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  test("loadRun/loadMembers on FIFO run.json/members.json fail invalid_input promptly", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    rmSync(join(run.runDir, "run.json"));
    plantFifo(join(run.runDir, "run.json"));
    expectCode(() => loadRun(run.runDir, { dataDir: xdg }), "invalid_input");

    const second = createRun(project, { dataDir: xdg, runId: "run-2" });
    rmSync(join(second.runDir, "members.json"));
    plantFifo(join(second.runDir, "members.json"));
    expectCode(() => loadMembers(second.runDir, { dataDir: xdg }), "invalid_input");
  }, 15_000);
});

describe("corrupt board lines fail closed consistently on read AND append (#306)", () => {
  test("mid-board corrupt line: append refuses instead of minting seqs on an unreadable board", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m2" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m3" }, { dataDir: xdg });
    const boardPath = join(run.runDir, "board.jsonl");
    const lines = readFileSync(boardPath, "utf8").trim().split("\n");
    lines[1] = "GARBAGE";
    writeFileSync(boardPath, `${lines.join("\n")}\n`);
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "w1", text: "m4" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    // Refused append left the board byte-identical (no seq minted, no extension).
    expect(readFileSync(boardPath, "utf8")).toBe(`${lines.join("\n")}\n`);
  });

  test("duplicate-seq line: append refuses instead of minting the duplicate seq again", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const boardPath = join(run.runDir, "board.jsonl");
    const line = (seq: number, text: string) =>
      JSON.stringify({ seq, from: "w1", text, mentions: [], kind: "message" });
    writeFileSync(boardPath, `${line(1, "a")}\n${line(1, "b")}\n`);
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "w1", text: "c" }, { dataDir: xdg }),
      "invalid_board_message",
    );
    expect(readFileSync(boardPath, "utf8")).toBe(`${line(1, "a")}\n${line(1, "b")}\n`);
  });
});

describe("repairBoard heals corrupt boards (#306)", () => {
  test("terminated garbage tail: repair drops+quarantines it, then reads/appends work again", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, `${readFileSync(boardPath, "utf8")}GARBAGE\n`);
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "w1", text: "x" }, { dataDir: xdg }),
      "invalid_board_message",
    );

    const result = repairBoard(run.runDir, { dataDir: xdg });
    expect(result.kept).toBe(1);
    expect(result.dropped).toBe(1);
    expect(result.quarantinePath).not.toBeNull();
    expect(readFileSync(result.quarantinePath as string, "utf8")).toBe("GARBAGE\n");
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => `${m.seq}:${m.text}`)).toEqual(["1:m1"]);
    const posted = appendBoardMessage(run.runDir, { from: "w1", text: "after" }, { dataDir: xdg });
    expect(posted.seq).toBe(2);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2]);
  });

  test("mid-board corruption: repair keeps valid lines verbatim (seq gap preserved) and quarantines the bad line", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m2" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m3" }, { dataDir: xdg });
    const boardPath = join(run.runDir, "board.jsonl");
    const before = readFileSync(boardPath, "utf8").trim().split("\n");
    const corrupted = [...before];
    corrupted[1] = "GARBAGE";
    writeFileSync(boardPath, `${corrupted.join("\n")}\n`);

    const result = repairBoard(run.runDir, { dataDir: xdg });
    expect(result).toMatchObject({ kept: 2, dropped: 1 });
    expect(readFileSync(result.quarantinePath as string, "utf8")).toBe("GARBAGE\n");
    expect(readFileSync(boardPath, "utf8")).toBe(`${before[0]}\n${before[2]}\n`);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 3]);
    expect(appendBoardMessage(run.runDir, { from: "w1", text: "m4" }, { dataDir: xdg }).seq).toBe(4);
  });

  test("duplicate seq: repair drops the later duplicate and appends continue from the kept seq", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const boardPath = join(run.runDir, "board.jsonl");
    const line = (seq: number, text: string) =>
      JSON.stringify({ seq, from: "w1", text, mentions: [], kind: "message" });
    writeFileSync(boardPath, `${line(1, "a")}\n${line(1, "b")}\n${line(2, "c")}\n`);
    const result = repairBoard(run.runDir, { dataDir: xdg });
    expect(result).toMatchObject({ kept: 2, dropped: 1 });
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => `${m.seq}:${m.text}`)).toEqual(["1:a", "2:c"]);
    expect(appendBoardMessage(run.runDir, { from: "w1", text: "d" }, { dataDir: xdg }).seq).toBe(3);
  });

  test("healthy board: repair is a byte-identical no-op with no quarantine file", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    const boardPath = join(run.runDir, "board.jsonl");
    const before = readFileSync(boardPath, "utf8");
    const result = repairBoard(run.runDir, { dataDir: xdg });
    expect(result).toEqual({ kept: 1, dropped: 0, quarantinePath: null });
    expect(readFileSync(boardPath, "utf8")).toBe(before);
  });

  test("repair refuses when run.json is corrupt (same gate as append)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writeFileSync(join(run.runDir, "board.jsonl"), "GARBAGE\n");
    writeFileSync(join(run.runDir, "run.json"), '{"runId":"run-1","project');
    expectCode(() => repairBoard(run.runDir, { dataDir: xdg }), "invalid_json");
  });
});

describe("repairMembers/repairRun quarantine corrupt registry/run record (#307)", () => {
  test("corrupt members.json: quarantined verbatim, initial registry restored, lifecycle works again", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1", now: "2026-12-21T00:00:00.000Z" });
    const membersPath = join(run.runDir, "members.json");
    writeFileSync(membersPath, "{not json");
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_json");
    expectCode(() => addMember(run.runDir, { name: "alice" }, { dataDir: xdg }), "invalid_json");

    const result = repairMembers(run.runDir, { dataDir: xdg });
    expect(result.restored).toBe(true);
    expect(result.quarantinePath).not.toBeNull();
    expect(readFileSync(result.quarantinePath as string, "utf8")).toBe("{not json");
    const registry = loadMembers(run.runDir, { dataDir: xdg });
    expect(registry.members.map((m) => m.name)).toEqual(["coordinator"]);
    expect(registry.channels.map((c) => c.name)).toEqual(["main"]);
    expect(addMember(run.runDir, { name: "alice" }, { dataDir: xdg }).name).toBe("alice");
    // Second repair on the healed file is a no-op.
    expect(repairMembers(run.runDir, { dataDir: xdg })).toEqual({ quarantinePath: null, restored: false });
  });

  test("shape-corrupt members.json (valid JSON, wrong version) also quarantines", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writeFileSync(join(run.runDir, "members.json"), JSON.stringify({ version: 2, members: [], channels: [] }));
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");
    const result = repairMembers(run.runDir, { dataDir: xdg });
    expect(result.restored).toBe(true);
    expect(result.quarantinePath).not.toBeNull();
  });

  test("missing members.json restores the initial registry without quarantine", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    rmSync(join(run.runDir, "members.json"));
    expect(repairMembers(run.runDir, { dataDir: xdg })).toEqual({ quarantinePath: null, restored: true });
    expect(loadMembers(run.runDir, { dataDir: xdg }).members.map((m) => m.name)).toEqual(["coordinator"]);
  });

  test("healthy members.json is untouched by repair (no-op)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
    const before = readFileSync(join(run.runDir, "members.json"), "utf8");
    expect(repairMembers(run.runDir, { dataDir: xdg })).toEqual({ quarantinePath: null, restored: false });
    expect(readFileSync(join(run.runDir, "members.json"), "utf8")).toBe(before);
  });

  test("corrupt run.json: quarantined verbatim and rebuilt from operator-supplied projectDir", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1", now: "2026-12-21T00:00:00.000Z" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "before" }, { dataDir: xdg });
    writeFileSync(join(run.runDir, "run.json"), "garbage{");
    expectCode(() => loadRun(run.runDir, { dataDir: xdg }), "invalid_json");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "x" }, { dataDir: xdg }),
      "invalid_json",
    );
    // Members repair is gated on a loadable run: run first.
    expectCode(() => repairMembers(run.runDir, { dataDir: xdg }), "invalid_json");

    const result = repairRun(run.runDir, { projectDir: project, createdAt: "2026-12-21T00:00:00.000Z" }, { dataDir: xdg });
    expect(result.restored).toBe(true);
    expect(result.quarantinePath).not.toBeNull();
    expect(readFileSync(result.quarantinePath as string, "utf8")).toBe("garbage{");
    const loaded = loadRun(run.runDir, { dataDir: xdg });
    expect(loaded.runId).toBe("run-1");
    expect(loaded.projectDir).toBe(run.projectDir);
    expect(loaded.createdAt).toBe("2026-12-21T00:00:00.000Z");
    const posted = appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, { dataDir: xdg });
    expect(posted.seq).toBe(2);
    expect(repairRun(run.runDir, { projectDir: project }, { dataDir: xdg })).toEqual({
      quarantinePath: null,
      restored: false,
    });
  });

  test("repairRun refuses a missing run.json (reap/recreate surface) and oversized goals", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    rmSync(join(run.runDir, "run.json"));
    expectCode(() => repairRun(run.runDir, { projectDir: project }, { dataDir: xdg }), "not_found");
    expectCode(
      () => repairRun(run.runDir, { projectDir: project, goal: "g".repeat(MAX_GOAL_BYTES + 1) }, { dataDir: xdg }),
      "invalid_input",
    );
  });
});

describe("writeView/writePlan: lock, monotonicity, CAS (#305)", () => {
  test("stale view (lower as_of_seq) is refused and the fresher stored view survives", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const fresh = validView();
    fresh["as_of_seq"] = 10;
    fresh["headline"] = "FRESH seq10";
    writeView(run.runDir, fresh, { dataDir: xdg });

    const stale = validView();
    stale["as_of_seq"] = 2;
    stale["headline"] = "STALE seq2";
    expectCode(() => writeView(run.runDir, stale, { dataDir: xdg }), "invalid_view");

    const stored = JSON.parse(readFileSync(join(run.runDir, "view.json"), "utf8")) as Record<string, unknown>;
    expect(stored["as_of_seq"]).toBe(10);
    expect(stored["headline"]).toBe("FRESH seq10");
  });

  test("equal as_of_seq rewrite is allowed; corrupt stored view fails closed instead of being overwritten", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const first = validView();
    first["headline"] = "first seq3";
    writeView(run.runDir, first, { dataDir: xdg });
    const rewrite = validView();
    rewrite["headline"] = "rewrite seq3";
    writeView(run.runDir, rewrite, { dataDir: xdg });
    const stored = JSON.parse(readFileSync(join(run.runDir, "view.json"), "utf8")) as Record<string, unknown>;
    expect(stored["headline"]).toBe("rewrite seq3");

    writeFileSync(join(run.runDir, "view.json"), "GARBAGE{{{");
    expectCode(() => writeView(run.runDir, validView(), { dataDir: xdg }), "invalid_view");
    expect(readFileSync(join(run.runDir, "view.json"), "utf8")).toBe("GARBAGE{{{");
  });

  test("writePlan CAS: expectedPlan must match the stored plan, stale writers lose loudly", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const planA = validPlan();
    const planB = validPlan();
    rec(planB["goal"])["title"] = "Bravo Four Five Six";
    const planC = validPlan();
    rec(planC["goal"])["title"] = "Charlie Seven Eight Nine";

    // CAS against a missing stored plan refuses.
    expectCode(() => writePlan(run.runDir, planA, { dataDir: xdg, expectedPlan: planA }), "invalid_plan");
    writePlan(run.runDir, planA, { dataDir: xdg });
    // Matching expected (deep-equal plan, different key order is fine) writes.
    writePlan(run.runDir, planB, { dataDir: xdg, expectedPlan: planA });
    // The second writer still holding planA as its base now loses loudly.
    expectCode(() => writePlan(run.runDir, planC, { dataDir: xdg, expectedPlan: planA }), "invalid_plan");
    const stored = JSON.parse(readFileSync(join(run.runDir, "plan.json"), "utf8")) as { goal: { title: string } };
    expect(stored.goal.title).toBe("Bravo Four Five Six");
  });

  test("concurrent process writePlan calls serialize under the board lock; final plan is exactly one writer's", async () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const titles = ["Alpha One Two Three", "Bravo Four Five Six", "Charlie Seven Eight Nine"];
    const corePath = join(import.meta.dir, "../../src/core/index.ts");
    const workers = titles.map((title) => {
      const plan = validPlan();
      rec(plan["goal"])["title"] = title;
      const script = [
        `const core = await import(${JSON.stringify(corePath)});`,
        `core.writePlan(${JSON.stringify(run.runDir)}, ${JSON.stringify(plan)}, { dataDir: ${JSON.stringify(xdg)} });`,
        `console.log("PLAN_OK");`,
      ].join("\n");
      return new Promise<{ title: string; status: number | null; stdout: string; stderr: string }>((resolvePromise) => {
        const child = spawn(process.execPath, ["-e", script], { encoding: "utf8" } as never);
        let stdout = "";
        let stderr = "";
        (child.stdout as unknown as { on: (e: string, f: (d: unknown) => void) => void }).on("data", (d) => { stdout += String(d); });
        (child.stderr as unknown as { on: (e: string, f: (d: unknown) => void) => void }).on("data", (d) => { stderr += String(d); });
        child.on("error", (error) => resolvePromise({ title, status: null, stdout, stderr: stderr + String(error) }));
        child.on("close", (status) => resolvePromise({ title, status, stdout, stderr }));
      });
    });
    const results = await Promise.all(workers);
    for (const r of results) {
      expect(r.status, `${r.title}: stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("PLAN_OK");
    }
    const stored = JSON.parse(readFileSync(join(run.runDir, "plan.json"), "utf8")) as { goal: { title: string } };
    expect(titles).toContain(stored.goal.title);
    expect(validatePlan(stored as unknown) as unknown).toBe(stored);
  }, 30_000);
});

describe("power-loss durability: fsync on atomic writes and board appends (#304)", () => {
  // The #304 defect is a proven ABSENCE (grep fsyncSync|fdatasyncSync src/ = 0
  // hits at filing): tmp+rename alone is process-crash-atomic but a power
  // loss can lose the rename, revert content, or lose acknowledged board
  // posts. Power loss cannot be simulated on this host, so — like the
  // Wave-2 verification — the regression pin is at the code level: the
  // sync points must exist in the write paths. Behavioral atomicity
  // (tmp+rename, no torn files) is pinned by the rest of the suite.
  test("core write paths fsync the tmp file before rename, the directory after rename, and board appends before close", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/core/index.ts"), "utf8");
    expect(source.match(/fsyncSync\(/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    expect(source).toContain("fsyncDirectorySync");
    // writeTextAtomic: the tmp data fsync must follow writeAllSync and
    // precede the rename that publishes the file; the directory sync must
    // follow that rename.
    const atomicStart = source.indexOf("function writeTextAtomic");
    expect(atomicStart).toBeGreaterThan(-1);
    const atomicEnd = source.indexOf("\nfunction writeJsonAtomic", atomicStart);
    expect(atomicEnd).toBeGreaterThan(atomicStart);
    const atomicBody = source.slice(atomicStart, atomicEnd);
    const tmpWriteAt = atomicBody.indexOf("writeAllSync(tmpFd");
    const tmpFsyncAt = atomicBody.indexOf("fsyncSync(tmpFd)");
    const renameAt = atomicBody.indexOf("renameSync(tmpPath, filePath)");
    const dirSyncAt = atomicBody.indexOf("fsyncDirectorySync(dirname(filePath))");
    expect(tmpWriteAt).toBeGreaterThan(-1);
    expect(tmpFsyncAt).toBeGreaterThan(tmpWriteAt);
    expect(renameAt).toBeGreaterThan(tmpFsyncAt);
    expect(dirSyncAt).toBeGreaterThan(renameAt);
    // #304/#640: tie durability to the board-append site itself, not just a
    // global fsync count — the append's fsync must follow its writeAllSync
    // and precede the finally close that releases the board lock.
    const appendStart = source.indexOf("function appendMessageToBoard");
    expect(appendStart).toBeGreaterThan(-1);
    const appendEnd = source.indexOf("\ninterface BoardAppendSnapshot", appendStart);
    expect(appendEnd).toBeGreaterThan(appendStart);
    const appendBody = source.slice(appendStart, appendEnd);
    const appendWriteAt = appendBody.indexOf("writeAllSync(fd");
    const appendFsyncAt = appendBody.indexOf("fsyncSync(fd)");
    const appendCloseAt = appendBody.indexOf("closeSyncGuarded(fd)");
    expect(appendWriteAt).toBeGreaterThan(-1);
    expect(appendFsyncAt).toBeGreaterThan(appendWriteAt);
    expect(appendCloseAt).toBeGreaterThan(appendFsyncAt);
  });
});

describe("#442 closeSync must not mask primary errors or turn success into failure", () => {
  // A throwing close at a finally site replaced both the in-flight
  // RunError and successful outcomes (sharpest: a landed board append
  // reported as io failure, retried into a duplicate post). Forcing a
  // real closeSync failure at those exact sites needs fd fault
  // injection this harness has no seam for, so — like the #304 pin
  // above — the regression guard is at the code level: every core
  // finally/catch close goes through closeSyncGuarded, and the only
  // bare closeSync( lines left are the helper itself, the two
  // combined-report catch cleanups, and writeTextAtomic's
  // primary-close site. A new bare site fails here for review.
  test("all core close paths are guarded except the reviewed combined-report sites", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/core/index.ts"), "utf8");
    const bareLines = source
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /(?<![\w$])closeSync\(/.test(line))
      .sort();
    expect(bareLines).toEqual(["closeSync(closingFd);", "closeSync(fd);", "closeSync(fd);", "closeSync(tmpFd);"]);
    expect(source.match(/closeSyncGuarded\(/g)?.length ?? 0).toBeGreaterThanOrEqual(10);
    // The sharpest site (appendMessageToBoard finally) is guarded.
    const appendStart = source.indexOf("function appendMessageToBoard");
    expect(source.indexOf("closeSyncGuarded(fd)", appendStart)).toBeGreaterThan(appendStart);
  });
});

describe("empty/relative XDG_DATA_HOME (#319)", () => {
  function withXdgEnv(value: string | undefined, fn: () => void): void {
    const previous = process.env["XDG_DATA_HOME"];
    if (value === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = value;
    try {
      fn();
    } finally {
      if (previous === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previous;
    }
  }

  function defaultStoreRoot(): string {
    return storeRootPath({ xdgDataHome: join(homedir(), ".local", "share") });
  }

  test("empty XDG_DATA_HOME env falls through to the default home store (empty means unset)", () => {
    withXdgEnv("", () => {
      expect(storeRootPath()).toBe(defaultStoreRoot());
    });
    withXdgEnv("   ", () => {
      expect(storeRootPath()).toBe(defaultStoreRoot());
    });
    withXdgEnv(undefined, () => {
      expect(storeRootPath()).toBe(defaultStoreRoot());
      // An explicitly empty option also falls through to the default.
      expect(storeRootPath({ xdgDataHome: "" })).toBe(defaultStoreRoot());
      expect(storeRootPath({ dataDir: "" })).toBe(defaultStoreRoot());
    });
  });

  test("empty explicit option falls through to a valid env value", () => {
    const { xdg } = makeTemp();
    withXdgEnv(xdg, () => {
      expect(storeRootPath({ xdgDataHome: "" })).toBe(storeRootPath({ xdgDataHome: xdg }));
    });
  });

  test("relative XDG_DATA_HOME (env or option) fails closed instead of resolving against cwd", () => {
    withXdgEnv("reldata-x", () => {
      expectCode(() => storeRootPath(), "invalid_input");
    });
    withXdgEnv(undefined, () => {
      expectCode(() => storeRootPath({ xdgDataHome: "reldata-y" }), "invalid_input");
      expectCode(() => storeRootPath({ dataDir: "reldata-z" }), "invalid_input");
    });
    const { xdg, project } = makeTemp();
    expectCode(() => createRun(project, { dataDir: "reldata-w", runId: "run-1" }), "invalid_input");
    expect(existsSync(join(project, "reldata-w"))).toBe(false);
    void xdg;
  });
});

describe("readBoard never split-brains from loadRun (#434/#323)", () => {
  test("corrupt run.json: readBoard fails invalid_json instead of serving the board", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "hello" }, { dataDir: xdg });
    writeFileSync(join(run.runDir, "run.json"), "GARBAGE{{{");
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_json");
    expectCode(() => readBoardForMember(run.runDir, "w1", 0, { dataDir: xdg }), "invalid_json");
    expectCode(() => messagesFor("w1", run.runDir, 0, { dataDir: xdg }), "invalid_json");
  });

  test("missing run.json: readBoard fails not_found", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "hello" }, { dataDir: xdg });
    rmSync(join(run.runDir, "run.json"));
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "not_found");
  });

  test("runId-mismatched run.json: readBoard fails invalid_json", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "hello" }, { dataDir: xdg });
    const record = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as Record<string, unknown>;
    record["runId"] = "run-other";
    writeFileSync(join(run.runDir, "run.json"), JSON.stringify(record));
    expectCode(() => readBoard(run.runDir, 0, { dataDir: xdg }), "invalid_json");
  });

  test("missing board.jsonl is damage (not_found), never an empty board; a present empty board still reads []", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    // Healthy empty: createRun initializes board.jsonl present-but-empty.
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toEqual([]);
    rmSync(join(run.runDir, "board.jsonl"));
    const err = catchRunError(() => readBoard(run.runDir, 0, { dataDir: xdg }));
    expect(err.code).toBe("not_found");
    expect(err.message).toContain("board missing");
  });
});

describe("members.json registry string/count caps (#410)", () => {
  test("addMember refuses unbounded role, channels list, model refs, and session strings; at-cap values pass", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(
      () => addMember(run.runDir, { name: "w1", role: `r${"x".repeat(70_000)}` }, { dataDir: xdg }),
      "invalid_member",
    );
    expectCode(
      () =>
        addMember(
          run.runDir,
          { name: "w1", channels: Array.from({ length: 5_000 }, (_, i) => `c${i}`) },
          { dataDir: xdg },
        ),
      "invalid_member",
    );
    expectCode(
      () => addMember(run.runDir, { name: "w1", model: { id: "m".repeat(70_000), providerID: "p" } }, { dataDir: xdg }),
      "invalid_member",
    );
    expectCode(
      () => addMember(run.runDir, { name: "w1", model: { id: "m", providerID: "p".repeat(70_000) } }, { dataDir: xdg }),
      "invalid_member",
    );
    expectCode(
      () => addMember(run.runDir, { name: "w1", sessionID: "s".repeat(70_000) }, { dataDir: xdg }),
      "invalid_member",
    );
    // Boundary: role at the 32-char pattern bound and a 1024-byte model id pass.
    const ok = addMember(
      run.runDir,
      { name: "w1", role: `r${"x".repeat(31)}`, model: { id: "m".repeat(1024), providerID: "p" } },
      { dataDir: xdg },
    );
    expect(ok.role).toHaveLength(32);
    expect(ok.model?.id).toHaveLength(1024);
  });

  test("createChannel refuses overlong names and topics; at-cap topic passes", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(
      () => createChannel(run.runDir, { name: `c${"a".repeat(70_000)}` }, { dataDir: xdg }),
      "invalid_member",
    );
    expectCode(
      () => createChannel(run.runDir, { name: `c${"a".repeat(24)}` }, { dataDir: xdg }),
      "invalid_member",
    );
    expectCode(
      () => createChannel(run.runDir, { name: "ops", topic: "t".repeat(5_000) }, { dataDir: xdg }),
      "invalid_member",
    );
    const ok = createChannel(run.runDir, { name: "ops", topic: "t".repeat(1024) }, { dataDir: xdg });
    expect(ok.topic).toHaveLength(1024);
    const longName = createChannel(run.runDir, { name: `c${"a".repeat(23)}` }, { dataDir: xdg });
    expect(longName.name).toHaveLength(24);
  });

  test("stored members.json over caps fails closed on load (strings, channels list, member/channel counts)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const membersPath = join(run.runDir, "members.json");
    const base = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
    const baseMembers = base["members"] as Array<Record<string, unknown>>;
    const writeRegistry = (mutate: (doc: Record<string, unknown>) => void) => {
      const doc = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
      mutate(doc);
      writeFileSync(membersPath, JSON.stringify(doc));
    };

    // 70k role in storage.
    writeRegistry((doc) => {
      (doc["members"] as Array<Record<string, unknown>>)[1]!["role"] = "r".repeat(70_000);
    });
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");

    // 5000-entry channels list in storage.
    writeRegistry((doc) => {
      (doc["members"] as Array<Record<string, unknown>>)[1]!["channels"] = Array.from({ length: 5_000 }, (_, i) => `c${i}`);
    });
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");

    // Overlong channel topic in storage.
    writeRegistry((doc) => {
      (doc["channels"] as Array<Record<string, unknown>>)[0]!["topic"] = "t".repeat(5_000);
    });
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");

    // 1025 members in storage (over the count cap).
    writeRegistry((doc) => {
      const template = baseMembers[1] as Record<string, unknown>;
      const many: Array<Record<string, unknown>> = [baseMembers[0] as Record<string, unknown>];
      for (let i = 0; i < 1024; i += 1) many.push({ ...template, name: `m${i}` });
      doc["members"] = many;
    });
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");

    // 257 registry channels in storage (over the count cap).
    writeRegistry((doc) => {
      const channels: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 257; i += 1) {
        channels.push({ name: `c${i}`, topic: "", creator: "coordinator", archived: false });
      }
      doc["channels"] = channels;
    });
    expectCode(() => loadMembers(run.runDir, { dataDir: xdg }), "invalid_member");

    // Restored base registry loads clean again.
    writeFileSync(membersPath, JSON.stringify(base));
    expect(loadMembers(run.runDir, { dataDir: xdg }).members.map((m) => m.name)).toEqual(["coordinator", "w1"]);
  });

  test("write paths cannot grow a registry past the caps (createChannel/addMember/subscribeMember)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    const membersPath = join(run.runDir, "members.json");
    const doc = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
    const channels: Array<Record<string, unknown>> = [
      { name: "main", topic: "", creator: "coordinator", archived: false },
    ];
    for (let i = 0; i < 255; i += 1) {
      channels.push({ name: `c${i}`, topic: "", creator: "coordinator", archived: false });
    }
    doc["channels"] = channels;
    const members = doc["members"] as Array<Record<string, unknown>>;
    members[1]!["channels"] = channels.slice(1, 65).map((c) => c["name"] as string);
    writeFileSync(membersPath, JSON.stringify(doc));

    // Registry already holds 256 channels: the next createChannel refuses.
    expectCode(() => createChannel(run.runDir, { name: "overflow" }, { dataDir: xdg }), "invalid_member");
    // Member already subscribed to 64 channels: the next subscribe refuses.
    expectCode(() => subscribeMember(run.runDir, "w1", "c100", { dataDir: xdg }), "invalid_member");
  });
});

describe("run.json/board lineage on append (#230)", () => {
  test("append with corrupt run.json throws instead of posting split-brain", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "m1" }, { dataDir: xdg });
    writeFileSync(join(run.runDir, "run.json"), '{"runId":"run-1","project');
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "w1", text: "still appends" }, { dataDir: xdg }),
      "invalid_json",
    );
    // Board untouched by the refused append: restore run.json validity is
    // not needed to observe the on-disk board still holds only m1.
    const raw = readFileSync(join(run.runDir, "board.jsonl"), "utf8").trim().split("\n");
    expect(raw.length).toBe(1);
  });

  test("append after board deletion fails closed as board missing, never seq 1", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    for (const text of ["a", "b", "c"]) {
      appendBoardMessage(run.runDir, { from: "w1", text }, { dataDir: xdg });
    }
    rmSync(join(run.runDir, "board.jsonl"));
    let caught: unknown;
    try {
      appendBoardMessage(run.runDir, { from: "w9", text: "new history" }, { dataDir: xdg });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunError);
    expect((caught as RunError).code).toBe("not_found");
    expect((caught as RunError).message).toContain("board missing");
    expect(existsSync(join(run.runDir, "board.jsonl"))).toBe(false);
  });
});

describe("listRunsDetailed corrupt visibility (#154/#229)", () => {
  test("corrupt, missing-run.json and symlinked entries are reported, never silently dropped", () => {
    const { xdg, project } = makeTemp();
    const good = createRun(project, { dataDir: xdg, runId: "run-good", now: "2026-01-01T00:00:00.000Z" });
    const bad = createRun(project, { dataDir: xdg, runId: "run-badjson", now: "2026-01-02T00:00:00.000Z" });
    writeFileSync(join(bad.runDir, "run.json"), "{bad json");
    const orphanDir = join(dirname(good.runDir), "run-orphan");
    mkdirSync(orphanDir, { recursive: true });
    symlinkSync(good.runDir, join(dirname(good.runDir), "run-link"), "dir");

    const listing = listRunsDetailed(project, { dataDir: xdg });
    expect(listing.runs.map((r) => r.runId)).toEqual(["run-good"]);
    expect(listing.corrupt.map((c) => `${c.runId}:${c.code}`)).toEqual([
      "run-badjson:invalid_json",
      "run-link:symlink",
      "run-orphan:not_found",
    ]);
    for (const entry of listing.corrupt) {
      expect(entry.runDir).toBe(join(dirname(good.runDir), entry.runId));
      expect(entry.error.length).toBeGreaterThan(0);
    }
    // Compat wrapper still returns only the loadable runs.
    expect(listRuns(project, { dataDir: xdg }).map((r) => r.runId)).toEqual(["run-good"]);
  });

  test("symlinked run.json file is a corrupt entry and does not hide valid runs (#172)", () => {
    const { xdg, project } = makeTemp();
    createRun(project, { dataDir: xdg, runId: "run-good", now: "2026-01-01T00:00:00.000Z" });
    const linked = createRun(project, { dataDir: xdg, runId: "run-linked", now: "2026-01-02T00:00:00.000Z" });
    rmSync(join(linked.runDir, "run.json"));
    symlinkSync(join(xdg, "no-such-target"), join(linked.runDir, "run.json"));

    const listing = listRunsDetailed(project, { dataDir: xdg });
    expect(listing.runs.map((r) => r.runId)).toEqual(["run-good"]);
    expect(listing.corrupt.map((c) => `${c.runId}:${c.code}`)).toEqual(["run-linked:symlink"]);
    expect(listing.corrupt[0]?.error).toContain("symlink");
  });

  test("missing project store yields empty listing", () => {
    const { root, xdg } = makeTemp();
    expect(listRunsDetailed(join(root, "never-run"), { dataDir: xdg })).toEqual({
      runs: [],
      corrupt: [],
    });
  });

  test("failed createRun over a pre-existing dir preserves it (not created by us, #229)", () => {
    const { xdg, project } = makeTemp();
    const runDir = resolveRunDir(project, "run-taken", { dataDir: xdg });
    mkdirSync(runDir, { recursive: true });
    const sentinel = join(runDir, "sentinel.txt");
    writeFileSync(sentinel, "not ours");
    expectCode(() => createRun(project, { dataDir: xdg, runId: "run-taken" }), "already_exists");
    expect(readFileSync(sentinel, "utf8")).toBe("not ours");
  });
});

describe("atomic tmp sweep (#231)", () => {
  test("writePlan removes stale plan.json.tmp orphans stranded by a killed writer", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    const orphan = join(run.runDir, "plan.json.tmp-999999-deadbeefdeadbeef");
    writeFileSync(orphan, "stranded payload");
    // A fresh sibling may be another live writer's temp: only aged-out
    // orphans are swept (age-gated sweep).
    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    expect(existsSync(orphan)).toBe(true);
    const aged = new Date(Date.now() - 120_000);
    utimesSync(orphan, aged, aged);
    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    expect(existsSync(orphan)).toBe(false);
    const onDisk = JSON.parse(readFileSync(join(run.runDir, "plan.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(onDisk["goal"]).toEqual(rec(validPlan()["goal"]));
  });

  test("aged sweep spares a temp whose embedded pid is still alive (#309)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    const aged = new Date(Date.now() - 120_000);
    // Live pid: this test process's parent is alive and is not us.
    const livePid = process.ppid;
    expect(livePid).toBeGreaterThan(0);
    expect(livePid).not.toBe(process.pid);
    const liveOrphan = join(run.runDir, `plan.json.tmp-${livePid}-deadbeefdeadbeef`);
    writeFileSync(liveOrphan, "paused writer payload");
    utimesSync(liveOrphan, aged, aged);
    // Dead pid: a child that has exited and been reaped by spawnSync.
    const deadPid = spawnSync("true", []).pid;
    expect(typeof deadPid).toBe("number");
    const deadOrphan = join(run.runDir, `plan.json.tmp-${deadPid}-deadbeefdeadbeef`);
    writeFileSync(deadOrphan, "killed writer payload");
    utimesSync(deadOrphan, aged, aged);
    // Own pid: a same-process aged temp is our own orphan (sync writes
    // cannot be mid-flight inside this call), so it still sweeps.
    const ownOrphan = join(run.runDir, `plan.json.tmp-${process.pid}-deadbeefdeadbeef`);
    writeFileSync(ownOrphan, "own stranded payload");
    utimesSync(ownOrphan, aged, aged);

    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    expect(existsSync(liveOrphan)).toBe(true);
    expect(existsSync(deadOrphan)).toBe(false);
    expect(existsSync(ownOrphan)).toBe(false);
  });

  test("writeView removes stale view.json.tmp orphans", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const orphan = join(run.runDir, "view.json.tmp-999999-deadbeefdeadbeef");
    writeFileSync(orphan, "stranded payload");
    const aged = new Date(Date.now() - 120_000);
    utimesSync(orphan, aged, aged);
    writeView(run.runDir, validView(), { dataDir: xdg });
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(run.runDir, "view.json"))).toBe(true);
  });
});

describe("agy board parity (#249)", () => {
  test("genuine agy-shaped lines parse: agent alias, kind brief, derived mentions", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    addMember(run.runDir, { name: "beta" }, { dataDir: xdg });
    // Synthetic lines in the exact agy 1.6.1 board shape (agent/kind/time/
    // request_id; done posts carry no kind). No bundle files committed.
    const lines = [
      JSON.stringify({
        seq: 1,
        agent: "coordinator",
        text: "@alpha You own seed.txt only and must not touch other files.",
        time: "2026-12-21 23:11:42",
        kind: "brief",
        request_id: "11111111-2222-3333-4444-555555555555",
      }),
      JSON.stringify({
        seq: 2,
        agent: "alpha",
        text: "@coordinator [done] Wrote the seed file.",
        time: "2026-12-21 23:11:49",
        request_id: "66666666-7777-8888-9999-000000000000",
      }),
    ];
    writeFileSync(join(run.runDir, "board.jsonl"), `${lines.join("\n")}\n`);
    const messages = readBoard(run.runDir, 0, { dataDir: xdg });
    expect(messages).toEqual([
      {
        seq: 1,
        from: "coordinator",
        text: "@alpha You own seed.txt only and must not touch other files.",
        mentions: ["alpha"],
        channel: "main",
        channels: [],
        kind: "message",
      },
      {
        seq: 2,
        from: "alpha",
        text: "@coordinator [done] Wrote the seed file.",
        mentions: ["coordinator"],
        channel: "main",
        channels: [],
        kind: "message",
      },
    ]);
    // Appending after an agy board allocates from its tail seq.
    const posted = appendBoardMessage(run.runDir, { from: "beta", text: "@all ack" }, { dataDir: xdg });
    expect(posted.seq).toBe(3);
    expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((m) => m.seq)).toEqual([1, 2, 3]);
  });
});

// Tier 1C regression suites (#165/#166/#167/#174). Each test below fails on
// the pre-fix core (verified by stash-and-run against the base sources);
// the race test (#414) is barrier-synchronised so every read provably
// overlaps a held symlink window and its refusal is counted, not timed.
describe("exact-base containment (#166)", () => {
  test("a tail-shaped look-alike dir outside the default base is refused without options", () => {
    const { root } = makeTemp();
    const previousXdg = process.env["XDG_DATA_HOME"];
    process.env["XDG_DATA_HOME"] = join(root, "default-xdg");
    try {
      const evilRun = join(root, "evil", "opencode", "teamwork", "evilkey1", "run-evil1");
      mkdirSync(evilRun, { recursive: true });
      writeFileSync(
        join(evilRun, "run.json"),
        JSON.stringify({ runId: "run-evil1", projectDir: root, createdAt: "2026-01-01T00:00:00.000Z" }),
      );
      writeFileSync(join(evilRun, "board.jsonl"), "");
      expectCode(() => loadRun(evilRun), "containment");
      expectCode(() => appendBoardMessage(evilRun, { from: "mallory", text: "outside-store write" }), "containment");
      expectCode(() => readBoard(evilRun), "containment");
      expectCode(() => writeView(evilRun, validView()), "containment");
      expectCode(() => writePlan(evilRun, validPlan()), "containment");
      // Nothing landed in the look-alike dir.
      expect(readFileSync(join(evilRun, "board.jsonl"), "utf8")).toBe("");
      expect(existsSync(join(evilRun, "view.json"))).toBe(false);
      expect(existsSync(join(evilRun, "plan.json"))).toBe(false);
    } finally {
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });

  test("the same run dir is accepted when the default base names its store (env path)", () => {
    const { xdg, project } = makeTemp();
    const previousXdg = process.env["XDG_DATA_HOME"];
    process.env["XDG_DATA_HOME"] = xdg;
    try {
      const run = createRun(project, { runId: "run-env1" });
      addMember(run.runDir, { name: "w1" });
      expect(loadRun(run.runDir).runId).toBe("run-env1");
      expect(appendBoardMessage(run.runDir, { from: "w1", text: "via env base" }).seq).toBe(1);
    } finally {
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });
});

describe("symlinked-ancestor canonicalization (#167)", () => {
  test("createRun under a symlinked ancestor of a missing base lands/reports the canonical path", () => {
    const { root, project } = makeTemp();
    const realTarget = join(root, "real-target");
    mkdirSync(realTarget, { recursive: true });
    const linkPath = join(root, "xdg-link");
    symlinkSync(realTarget, linkPath, "dir");
    const run = createRun(project, { xdgDataHome: join(linkPath, "sub"), runId: "run-link1" });
    // Reported runDir is canonical (under the real target), never the
    // lexical lie through the link.
    expect(run.runDir.startsWith(join(realTarget, "sub", "opencode", "teamwork"))).toBe(true);
    expect(run.runDir.startsWith(linkPath)).toBe(false);
    // And it loads through either spelling of the base.
    expect(loadRun(run.runDir, { xdgDataHome: join(linkPath, "sub") }).runId).toBe("run-link1");
    expect(loadRun(run.runDir, { xdgDataHome: join(realTarget, "sub") }).runId).toBe("run-link1");
  });

  test("projectKeyForProjectDir canonicalizes a missing project through its ancestor", () => {
    const { root } = makeTemp();
    const realTarget = join(root, "real-anchor");
    mkdirSync(realTarget, { recursive: true });
    const linkPath = join(root, "anchor-link");
    symlinkSync(realTarget, linkPath, "dir");
    expect(projectKeyForProjectDir(join(linkPath, "not-yet-created"))).toBe(
      projectKeyForProjectDir(join(realTarget, "not-yet-created")),
    );
  });
});

describe("owner-only file modes (#174)", () => {
  test("created dirs are 0700 and created files are 0600", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-mode1" });
    addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
    writeView(run.runDir, validView(), { dataDir: xdg });
    writePlan(run.runDir, validPlan(), { dataDir: xdg });
    appendBoardMessage(run.runDir, { from: "w1", text: "mode check" }, { dataDir: xdg });
    const modeOf = (path: string): number => statSync(path).mode & 0o777;
    expect(modeOf(join(xdg, "opencode"))).toBe(0o700);
    expect(modeOf(join(xdg, "opencode", "teamwork"))).toBe(0o700);
    expect(modeOf(dirname(run.runDir))).toBe(0o700);
    expect(modeOf(run.runDir)).toBe(0o700);
    expect(modeOf(join(run.runDir, "run.json"))).toBe(0o600);
    expect(modeOf(join(run.runDir, "board.jsonl"))).toBe(0o600);
    expect(modeOf(join(run.runDir, "view.json"))).toBe(0o600);
    expect(modeOf(join(run.runDir, "plan.json"))).toBe(0o600);
  });

  test(
    "the board lock file is created 0600",
    async () => {
      const { root, xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-lockmode" });
      // Register the child's author so the appends actually run and hold the
      // lock long enough to observe (previously the first append threw and
      // the child exited before the parent reliably saw the lock file).
      addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "lock-mode-child.ts");
      writeFileSync(
        scriptPath,
        [
          `import { appendBoardMessage } from ${JSON.stringify(corePath)};`,
          "const [runDir, dataDir] = process.argv.slice(2);",
          "for (let i = 0; i < 600; i++) {",
          "  appendBoardMessage(runDir, { from: 'w1', text: 'm' + i }, { dataDir });",
          "}",
          "",
        ].join("\n"),
      );
      const child = spawn(process.execPath, [scriptPath, run.runDir, xdg], { stdio: "ignore" });
      let finished = false;
      const exitPromise = new Promise<{ code: number | null; signal: string | null; error: Error | null }>(
        (resolveExit) => {
          child.once("exit", (code, signal) => {
            finished = true;
            resolveExit({ code, signal, error: null });
          });
          child.once("error", (error) => {
            finished = true;
            resolveExit({ code: null, signal: null, error });
          });
        },
      );
      const lockPath = join(run.runDir, "board.jsonl.lock");
      let observed: number | undefined;
      const deadline = Date.now() + 25_000;
      while (!finished && observed === undefined && Date.now() < deadline) {
        try {
          observed = statSync(lockPath).mode & 0o777;
        } catch {
          await new Promise((resolveSleep) => setTimeout(resolveSleep, 1));
        }
      }
      const exit = await exitPromise;
      expect(exit.error).toBeNull();
      expect(exit.code).toBe(0);
      expect(exit.signal).toBeNull();
      expect(readBoard(run.runDir, 0, { dataDir: xdg })).toHaveLength(600);
      expect(observed).toBe(0o600);
    },
    30_000,
  );

  test("parse errors never echo file contents (#174)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-canary" });
    const canary = "CANARY-SECRET-98765";
    writeFileSync(join(run.runDir, "board.jsonl"), `{"seq":1,"from":"x","text":"${canary}" broken\n`);
    // #641: assert the refusal BEFORE/outside any catch guard so a fail-open
    // readBoard returning [] fails this test instead of skipping the oracle.
    const boardError = catchRunError(() => readBoard(run.runDir, 0, { dataDir: xdg }));
    expect(boardError.code).toBe("invalid_board_message");
    expect(boardError.message).toContain("invalid JSON on board line 1");
    expect(boardError.message).not.toContain(canary);
    writeFileSync(join(run.runDir, "run.json"), `{"runId":"run-canary","projectDir":"${canary}`);
    const runError = catchRunError(() => loadRun(run.runDir, { dataDir: xdg }));
    expect(runError.message).toContain("invalid JSON");
    expect(runError.message).not.toContain(canary);
  });
});

describe("read-side TOCTOU race (#165)", () => {
  test(
    "barrier-held symlink during readBoard is refused every round (deterministic O_NOFOLLOW overlap, #414)",
    async () => {
      const { root, xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-race1" });
      addMember(run.runDir, { name: "w1" }, { dataDir: xdg });
      appendBoardMessage(run.runDir, { from: "w1", text: "legit" }, { dataDir: xdg });
      const boardPath = join(run.runDir, "board.jsonl");
      const victim = join(root, "victim.jsonl");
      writeFileSync(victim, '{"seq":1,"from":"x","text":"SECRET-RACE-MSG","mentions":[],"kind":"message"}\n');
      const bak = join(root, "board.bak");
      // #414 barrier protocol: per round the swapper installs the symlink,
      // signals ready-<r>, then HOLDS it until the parent writes go-<r>
      // (after its read attempt), then restores the legit board and
      // signals restored-<r>. Overlap is guaranteed by construction and
      // counted by the parent — never inferred from timing luck.
      const barrierDir = join(root, "barrier");
      mkdirSync(barrierDir, { recursive: true });
      const swapperPath = join(root, "swapper.ts");
      writeFileSync(
        swapperPath,
        [
          "import { existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "const [board, victimPath, bakPath, barrierDir, roundsRaw] = process.argv.slice(2);",
          "const rounds = Number(roundsRaw);",
          "for (let r = 0; r < rounds; r++) {",
          "  renameSync(board, bakPath);",
          "  symlinkSync(victimPath, board);",
          "  writeFileSync(join(barrierDir, 'ready-' + r), 'ready\\n');",
          "  const deadline = Date.now() + 30000;",
          "  while (!existsSync(join(barrierDir, 'go-' + r))) {",
          "    if (Date.now() > deadline) { try { rmSync(board, { force: true }); renameSync(bakPath, board); } catch { /* restore before exit */ } process.exit(3); }",
          "  }",
          "  rmSync(board, { force: true });",
          "  renameSync(bakPath, board);",
          "  writeFileSync(join(barrierDir, 'restored-' + r), 'restored\\n');",
          "}",
          "",
        ].join("\n"),
      );
      const rounds = 25;
      const child = spawn(process.execPath, [swapperPath, boardPath, victim, bak, barrierDir, String(rounds)], {
        stdio: "ignore",
      });
      let childError: Error | null = null;
      child.once("error", (error) => {
        childError = error;
      });
      const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
        child.once("exit", (code, signal) => resolveExit({ code, signal }));
      });
      let leaked = 0;
      let refused = 0;
      let unexpectedOk = 0;
      let otherErrors = 0;
      let overlappedRounds = 0;
      let exitInfo: { code: number | null; signal: string | null } | null = null;
      const waitForFile = async (path: string, label: string): Promise<void> => {
        const deadline = Date.now() + 20_000;
        while (!existsSync(path)) {
          if (childError !== null) {
            throw new Error(`swapper child died before barrier ${label}: ${childError.message}`);
          }
          if (Date.now() > deadline) {
            throw new Error(`barrier ${label} never arrived (swapper stuck or parent desynced)`);
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 2));
        }
      };
      let completedNormally = false;
      try {
        for (let r = 0; r < rounds; r++) {
          await waitForFile(join(barrierDir, `ready-${r}`), `ready-${r}`);
          // Overlap precondition, checked not assumed (#414): the board
          // path must be a symlink at the moment this round's read starts.
          // The swapper holds it in place until we write go-<r> below, so
          // the read provably starts inside the swap window.
          if (lstatSync(boardPath).isSymbolicLink()) overlappedRounds += 1;
          try {
            const messages = readBoard(run.runDir, 0, { dataDir: xdg });
            if (messages.some((message) => message.text.includes("SECRET-RACE-MSG"))) leaked += 1;
            else unexpectedOk += 1;
          } catch (error) {
            if (error instanceof RunError && error.code === "symlink") refused += 1;
            else otherErrors += 1;
          }
          writeFileSync(join(barrierDir, `go-${r}`), "go\n");
          await waitForFile(join(barrierDir, `restored-${r}`), `restored-${r}`);
        }
        completedNormally = true;
      } finally {
        if (!completedNormally) child.kill();
        exitInfo = await exitPromise;
      }
      expect(childError).toBeNull();
      // The swapper finished its full barrier loop and exited on its own.
      expect(exitInfo?.code).toBe(0);
      // Deterministic overlap proof (#414): EVERY round's read started
      // while the symlink was held in place, and every such read was
      // refused explicitly as a symlink — counted outcomes, not a leaked
      // count inferred from timing. Removing O_NOFOLLOW from the read
      // path makes these rounds return the victim instead (sabotage-
      // proven red), because readBoard reads only via the O_NOFOLLOW fd.
      expect(overlappedRounds).toBe(rounds);
      expect(refused).toBe(rounds);
      expect(leaked).toBe(0);
      expect(unexpectedOk).toBe(0);
      expect(otherErrors).toBe(0);
      // Recovery: the legit board is restored and readable again.
      expect(readBoard(run.runDir, 0, { dataDir: xdg }).map((message) => message.text)).toEqual(["legit"]);
    },
    60_000,
  );
});

describe("member registry (Tier 3A, §3.1)", () => {
  function setupRun(runId = "run-reg") {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId, now: "2026-12-22T00:00:00.000Z" });
    return { xdg, run, opts: { dataDir: xdg } };
  }

  test("createRun writes members.json (0600) with the trusted coordinator record and main channel", () => {
    const { run, opts } = setupRun();
    const membersPath = join(run.runDir, "members.json");
    expect(statSync(membersPath).mode & 0o777).toBe(0o600);
    expect(loadMembers(run.runDir, opts)).toEqual({
      version: 1,
      members: [
        {
          name: "coordinator",
          role: "coordinator",
          parentMember: null,
          state: "waiting",
          sessionID: null,
          agent: null,
          model: null,
          workspace: { mode: "inherit" },
          channels: [],
          mentionsOnly: true,
          createdSeq: 0,
          lastReadSeq: 0,
          lastPostSeq: null,
          parkedSinceSeq: null,
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
      ],
      channels: [{ name: "main", topic: "", creator: "coordinator", archived: false }],
    });
    // Public registration still refuses the reserved coordinator name.
    expectCode(() => addMember(run.runDir, { name: "coordinator" }, opts), "invalid_member");
  });

  test("addMember defaults: waiting worker, explicit channels only, ISO timestamps from options.now", () => {
    const { run, opts } = setupRun();
    const member = addMember(run.runDir, { name: "alice" }, { ...opts, now: "2026-12-22T01:00:00.000Z" });
    expect(member).toMatchObject({
      name: "alice",
      role: "worker",
      parentMember: null,
      state: "waiting",
      sessionID: null,
      agent: null,
      model: null,
      workspace: { mode: "inherit" },
      channels: [],
      mentionsOnly: true,
      createdSeq: 0,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:00:00.000Z",
    });
    expect(member.killedAt).toBeUndefined();
    expect(member.quotaRemaining).toBeUndefined();
    // The stored file matches and stays owner-only.
    expect(statSync(join(run.runDir, "members.json")).mode & 0o777).toBe(0o600);
    expect(getMember(run.runDir, "alice", opts)).toEqual(member);
    expect(listMembers(run.runDir, opts).map((entry) => entry.name)).toEqual(["coordinator", "alice"]);
    expect(memberBySession(run.runDir, "ses-none", opts)).toBeNull();
  });

  test("addMember refuses reserved, malformed, and duplicate names", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    expectCode(() => addMember(run.runDir, { name: "alice" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "all" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "coordinator" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "Alice" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "a".repeat(25) }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "coordinator-1" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "bob", role: "Bad Role" }, opts), "invalid_member");
    expectCode(() => addMember(run.runDir, { name: "bob", parentMember: "Bad Parent" }, opts), "invalid_member");
    expectCode(() => getMember(run.runDir, "nobody", opts), "invalid_member");
  });

  test("bindMemberSession binds once: idempotent same-session, refuses rebind and session reuse", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    addMember(run.runDir, { name: "bob" }, opts);
    const bound = bindMemberSession(run.runDir, "alice", "ses-a", "worker", opts);
    expect(bound.sessionID).toBe("ses-a");
    expect(bound.agent).toBe("worker");
    expect(bindMemberSession(run.runDir, "alice", "ses-a", "worker", opts)).toEqual(bound);
    expectCode(() => bindMemberSession(run.runDir, "alice", "ses-other", "worker", opts), "invalid_member");
    expectCode(() => bindMemberSession(run.runDir, "bob", "ses-a", "worker", opts), "invalid_member");
    expectCode(() => bindMemberSession(run.runDir, "nobody", "ses-x", "worker", opts), "invalid_member");
    expect(memberBySession(run.runDir, "ses-a", opts)?.name).toBe("alice");
    expect(memberBySession(run.runDir, "ses-unbound", opts)).toBeNull();
    // The refused rebind left the original binding intact.
    expect(getMember(run.runDir, "alice", opts).sessionID).toBe("ses-a");
  });

  test("markMemberKilled is idempotent and killed names stay tombstoned forever", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    bindMemberSession(run.runDir, "alice", "ses-a", "worker", opts);
    const killed = markMemberKilled(run.runDir, "alice", { ...opts, now: "2026-12-22T02:00:00.000Z" });
    expect(killed.state).toBe("killed");
    expect(killed.killedAt).toBe("2026-12-22T02:00:00.000Z");
    const again = markMemberKilled(run.runDir, "alice", { ...opts, now: "2026-12-22T03:00:00.000Z" });
    expect(again).toEqual(killed);
    expectCode(() => addMember(run.runDir, { name: "alice" }, opts), "invalid_member");
    expectCode(() => bindMemberSession(run.runDir, "alice", "ses-b", "worker", opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { state: "working" }, opts), "invalid_member");
    // An empty patch is a no-op read on a killed member.
    expect(updateMember(run.runDir, "alice", {}, opts)).toEqual(killed);
    expect(listMembers(run.runDir, opts).map((entry) => entry.name)).toEqual(["coordinator", "alice"]);
  });

  test("updateMember validates the whitelist and values, then applies valid patches", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    expectCode(() => updateMember(run.runDir, "alice", { state: "bogus" } as never, opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { role: "boss" } as never, opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { sessionID: "ses-x" } as never, opts), "invalid_member");
    expectCode(
      () => updateMember(run.runDir, "alice", { model: { id: "m1" } } as never, opts),
      "invalid_member",
    );
    expectCode(
      () => updateMember(run.runDir, "alice", { model: { id: "", providerID: "p1" } }, opts),
      "invalid_member",
    );
    expectCode(() => updateMember(run.runDir, "alice", { quotaRemaining: -1 }, opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { quotaRemaining: Number.NaN }, opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { lastReadSeq: -1 }, opts), "invalid_member");
    expectCode(() => updateMember(run.runDir, "alice", { channels: ["Bad_chan"] }, opts), "invalid_member");
    expectCode(
      () => updateMember(run.runDir, "alice", { workspace: { mode: "bogus" } } as never, opts),
      "invalid_member",
    );
    expectCode(
      () => updateMember(run.runDir, "alice", { workspace: { path: 42 } } as never, opts),
      "invalid_member",
    );
    const updated = updateMember(
      run.runDir,
      "alice",
      {
        state: "working",
        model: { id: "m1", providerID: "p1", variant: "high" },
        mentionsOnly: false,
        lastReadSeq: 2,
        quotaRemaining: 5,
        workspace: { mode: "share" },
      },
      { ...opts, now: "2026-12-22T04:00:00.000Z" },
    );
    expect(updated.state).toBe("working");
    expect(updated.model).toEqual({ id: "m1", providerID: "p1", variant: "high" });
    expect(updated.mentionsOnly).toBe(false);
    expect(updated.lastReadSeq).toBe(2);
    expect(updated.quotaRemaining).toBe(5);
    expect(updated.workspace).toEqual({ mode: "share" });
    expect(updated.updatedAt).toBe("2026-12-22T04:00:00.000Z");
    // Runtime also accepts a partial workspace patch and merges present fields.
    const merged = updateMember(run.runDir, "alice", { workspace: { path: "/ws/alice" } } as never, opts);
    expect(merged.workspace).toEqual({ mode: "share", path: "/ws/alice" });
    const cleared = updateMember(run.runDir, "alice", { quotaRemaining: undefined } as never, opts);
    expect(cleared.quotaRemaining).toBeUndefined();
    expect(getMember(run.runDir, "alice", opts).model).toEqual({ id: "m1", providerID: "p1", variant: "high" });
  });

  test("channels: create/duplicate, subscribe/unsubscribe rules, archive refusals", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    const dev = createChannel(run.runDir, { name: "dev", topic: "Dev work", creator: "alice" }, opts);
    expect(dev).toEqual({ name: "dev", topic: "Dev work", creator: "alice", archived: false });
    expectCode(() => createChannel(run.runDir, { name: "main", creator: "alice" }, opts), "invalid_member");
    expectCode(() => createChannel(run.runDir, { name: "dev", creator: "alice" }, opts), "invalid_member");
    expectCode(() => createChannel(run.runDir, { name: "Bad_Chan", creator: "alice" }, opts), "invalid_member");

    expect(subscribeMember(run.runDir, "alice", "dev", opts).channels).toEqual(["dev"]);
    expect(subscribeMember(run.runDir, "alice", "dev", opts).channels).toEqual(["dev"]);
    // Subscribing main records an explicit stored subscription.
    expect(subscribeMember(run.runDir, "alice", "main", opts).channels).toEqual(["dev", "main"]);
    expectCode(() => unsubscribeMember(run.runDir, "alice", "main", opts), "invalid_member");
    expectCode(() => subscribeMember(run.runDir, "alice", "nope", opts), "invalid_member");
    expectCode(() => subscribeMember(run.runDir, "nobody", "dev", opts), "invalid_member");
    expectCode(() => unsubscribeMember(run.runDir, "alice", "nope", opts), "invalid_member");

    expect(unsubscribeMember(run.runDir, "alice", "dev", opts).channels).toEqual(["main"]);

    expectCode(() => archiveChannel(run.runDir, "main", opts), "invalid_member");
    expectCode(() => archiveChannel(run.runDir, "nope", opts), "invalid_member");
    archiveChannel(run.runDir, "dev", opts);
    archiveChannel(run.runDir, "dev", opts);
    const loaded = loadMembers(run.runDir, opts);
    expect(loaded.channels.find((channel) => channel.name === "dev")?.archived).toBe(true);
    expectCode(() => subscribeMember(run.runDir, "alice", "dev", opts), "invalid_member");
  });

  test("messagesFor(runDir) derives wake options from the registry; undeliveredFor honours lastReadSeq", () => {
    const { run, opts } = setupRun();
    createChannel(run.runDir, { name: "dev", topic: "", creator: "coordinator" }, opts);
    addMember(run.runDir, { name: "alice" }, opts);
    addMember(run.runDir, { name: "bob", mentionsOnly: false }, opts);
    subscribeMember(run.runDir, "alice", "dev", opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain main status" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@#dev parser update", channel: "dev" }, opts);
    appendBoardMessage(run.runDir, { from: "bob", text: "@all bob speaking" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice direct task" }, opts);

    // alice: mentionsOnly=true + dev subscription (messagesFor registry form).
    // Seq 3 is bob's "@all" post, which wakes alice (never bob himself).
    expect(messagesFor("alice", run.runDir, 0, opts).map((m) => m.seq)).toEqual([2, 3, 4]);
    // bob: mentionsOnly=false wakes on any main post, but never his own post.
    expect(messagesFor("bob", run.runDir, 0, opts).map((m) => m.seq)).toEqual([1, 4]);

    // Receipts: undeliveredFor filters seq > lastReadSeq.
    expect(undeliveredFor(run.runDir, "bob", opts).map((m) => m.seq)).toEqual([1, 4]);
    updateMember(run.runDir, "bob", { lastReadSeq: 1 }, opts);
    expect(undeliveredFor(run.runDir, "bob", opts).map((m) => m.seq)).toEqual([4]);
    updateMember(run.runDir, "bob", { lastReadSeq: 4 }, opts);
    expect(undeliveredFor(run.runDir, "bob", opts)).toEqual([]);
    // Restart durability: receipts survive a reload.
    expect(getMember(run.runDir, "bob", opts).lastReadSeq).toBe(4);
    expect(undeliveredFor(run.runDir, "alice", opts).map((m) => m.seq)).toEqual([2, 3, 4]);
  });

  test("explicit wake options still win over the registry in the runDir forms", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice", mentionsOnly: false }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain post" }, opts);
    expect(messagesFor("alice", run.runDir, 0, opts).map((m) => m.seq)).toEqual([1]);
    expect(messagesFor("alice", run.runDir, 0, opts, { mentionsOnly: true })).toEqual([]);
    expect(messagesFor("alice", 0, run.runDir, opts, { mentionsOnly: true })).toEqual([]);
  });

  test("missing members.json fails not_found everywhere, never healthy-empty (#448, mirrors #434 board rule)", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice hi" }, opts);
    rmSync(join(run.runDir, "members.json"));
    expectCode(() => loadMembers(run.runDir, opts), "not_found");
    expectCode(() => listMembers(run.runDir, opts), "not_found");
    expectCode(() => messagesFor("alice", run.runDir, 0, opts), "not_found");
    expectCode(() => undeliveredFor(run.runDir, "alice", opts), "not_found");
    expectCode(() => addMember(run.runDir, { name: "alice" }, opts), "not_found");
    // Present-but-empty registry (the #434 present-empty analogue) loads.
    writeFileSync(
      join(run.runDir, "members.json"),
      `${JSON.stringify({
        version: 1,
        members: [],
        channels: [{ name: "main", topic: "", creator: "coordinator", archived: false }],
      })}\n`,
    );
    expect(loadMembers(run.runDir, opts).members).toEqual([]);
    expect(listMembers(run.runDir, opts)).toEqual([]);
    // Absent MEMBER in a present registry still uses legacy wake defaults.
    expect(messagesFor("alice", run.runDir, 0, opts).map((m) => m.seq)).toEqual([1]);
  });

  test("loadView/loadPlan: absent = undefined, present-corrupt fails closed, valid round-trips (#448)", () => {
    const { run, opts } = setupRun();
    expect(loadView(run.runDir, opts)).toBeUndefined();
    expect(loadPlan(run.runDir, opts)).toBeUndefined();
    writeFileSync(join(run.runDir, "view.json"), "{not json\n");
    expectCode(() => loadView(run.runDir, opts), "invalid_view");
    writeFileSync(join(run.runDir, "plan.json"), `${JSON.stringify({ nope: true })}\n`);
    expectCode(() => loadPlan(run.runDir, opts), "invalid_plan");
    rmSync(join(run.runDir, "view.json"));
    writeView(run.runDir, validView(), opts);
    expect(loadView(run.runDir, opts)).toEqual(validateView(validView()));
    rmSync(join(run.runDir, "plan.json"));
    writePlan(run.runDir, validPlan(), opts);
    expect(loadPlan(run.runDir, opts)).toEqual(validatePlan(validPlan()));
  });

  test("corrupt members.json fails closed on load, messagesFor(runDir), and undeliveredFor", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice hi" }, opts);
    const membersPath = join(run.runDir, "members.json");
    writeFileSync(membersPath, "{not json\n");
    expectCode(() => loadMembers(run.runDir, opts), "invalid_json");
    expectCode(() => messagesFor("alice", run.runDir, 0, opts), "invalid_json");
    expectCode(() => undeliveredFor(run.runDir, "alice", opts), "invalid_json");
    expectCode(() => addMember(run.runDir, { name: "alice" }, opts), "invalid_json");
    writeFileSync(membersPath, `${JSON.stringify({ version: 2, members: [], channels: [] })}\n`);
    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
    expectCode(() => messagesFor("alice", run.runDir, 0, opts), "invalid_member");
    writeFileSync(membersPath, `${JSON.stringify({ version: 1, members: "nope", channels: [] })}\n`);
    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
  });

  test("alternating mutating ops lose no updates (locked read-modify-write)", () => {
    const { run, opts } = setupRun();
    addMember(run.runDir, { name: "alpha" }, opts);
    addMember(run.runDir, { name: "beta" }, opts);
    bindMemberSession(run.runDir, "alpha", "ses-alpha", "worker", opts);
    createChannel(run.runDir, { name: "dev", topic: "", creator: "coordinator" }, opts);
    subscribeMember(run.runDir, "alpha", "dev", opts);
    updateMember(run.runDir, "beta", { mentionsOnly: false }, opts);
    bindMemberSession(run.runDir, "beta", "ses-beta", "worker", opts);
    updateMember(run.runDir, "alpha", { lastReadSeq: 3 }, opts);
    updateMember(run.runDir, "beta", { quotaRemaining: 9 }, opts);
    archiveChannel(run.runDir, "dev", opts);

    const alpha = getMember(run.runDir, "alpha", opts);
    expect(alpha.sessionID).toBe("ses-alpha");
    expect(alpha.channels).toEqual(["dev"]);
    expect(alpha.lastReadSeq).toBe(3);
    const beta = getMember(run.runDir, "beta", opts);
    expect(beta.sessionID).toBe("ses-beta");
    expect(beta.mentionsOnly).toBe(false);
    expect(beta.quotaRemaining).toBe(9);
    expect(listMembers(run.runDir, opts).map((entry) => entry.name)).toEqual(["coordinator", "alpha", "beta"]);
    const loaded = loadMembers(run.runDir, opts);
    expect(loaded.channels.map((channel) => channel.name)).toEqual(["main", "dev"]);
    expect(loaded.channels.find((channel) => channel.name === "dev")?.archived).toBe(true);
    expect(memberBySession(run.runDir, "ses-beta", opts)?.name).toBe("beta");
  });
});

// ---------------------------------------------------------------------------
// Tier 3B: gitCommonDirFor + projectKey v2 dual-read (#183), run HEAD pin
// (#186), member workspaces share/branch/inherit (#177/#191)
// ---------------------------------------------------------------------------

describe("Tier 3B gitCommonDirFor + projectKey v2 (#183)", () => {
  // #351: the dropped-var matrix is hardcoded HERE (never imported from
  // core), so shrinking core's scrub surface cannot shrink the test with
  // it. Every var below must stay OUT of the #317 allowlist; several legs
  // additionally poison the var with a value that observably redirects or
  // executes when leaked (raw-git effects verified per var).
  const GIT_DROPPED_ENV_VARS = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_CONFIG",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GIT_TRACE",
    "GIT_TRACE_SETUP",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ];

  test("allowlist is exactly [PATH] and drops every poisoned git var (#351)", () => {
    expect(GIT_ENV_ALLOWLIST).toEqual(["PATH"]);
    for (const name of GIT_DROPPED_ENV_VARS) {
      expect(GIT_ENV_ALLOWLIST, name).not.toContain(name);
    }
  });

  test("ambient GIT_DIR/GIT_WORK_TREE from a git hook do not redirect core git ops", () => {
    // Regression: under `git push`, the hook env exports GIT_DIR pointing
    // at the OUTER repo; unscrubbed, gitCommonDirFor(tempNonRepo) returned
    // the outer repo's .git and pinRunHead stamped the outer branch/dirty.
    const { project } = makeGitRepo();
    const { project: plain } = makeTemp();
    withPoisonedEnv({ GIT_DIR: join(project, ".git"), GIT_WORK_TREE: project }, () => {
      expect(gitCommonDirFor(plain)).toBeNull();
      expect(gitCommonDirFor(project)).toBe(join(realpathSync(project), ".git"));
    });
  });

  test("each ambient location var poisoned alone does not redirect common-dir, key, or pin (#351)", () => {
    const { root, xdg, project, head } = makeGitRepo();
    const { project: other } = makeGitRepo();
    const { project: plain } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison351" });
    const common = join(realpathSync(project), ".git");
    const key = projectKeyForProjectDir(project);
    // Per-var poison values with a raw-git-observable leak effect (verified
    // against ambient git): GIT_DIR/GIT_COMMON_DIR redirect the common
    // dir, GIT_WORK_TREE/GIT_INDEX_FILE flip the status survey dirty,
    // GIT_OBJECT_DIRECTORY breaks the status object lookup. ALTERNATE and
    // NAMESPACE have no solo effect on these ops (absence is pinned by
    // the allowlist test above + the combined leg below).
    const poisons: Array<[string, string]> = [
      ["GIT_DIR", join(other, ".git")],
      ["GIT_WORK_TREE", other],
      ["GIT_INDEX_FILE", join(root, "poison-index-absent")],
      ["GIT_OBJECT_DIRECTORY", root],
      ["GIT_ALTERNATE_OBJECT_DIRECTORIES", root],
      ["GIT_COMMON_DIR", join(other, ".git")],
      ["GIT_NAMESPACE", "poison-namespace"],
    ];
    for (const [name, value] of poisons) {
      withPoisonedEnv({ [name]: value }, () => {
        expect(gitCommonDirFor(plain), name).toBeNull();
        expect(gitCommonDirFor(project), name).toBe(common);
        expect(projectKeyForProjectDir(project), name).toBe(key);
        expect(pinRunHead(run.runDir, { dataDir: xdg }), name).toMatchObject({
          headSha: head,
          branch: "main",
          dirty: false,
        });
      });
    }
  });

  test("all dropped vars poisoned together still pin the real repo and execute no marker (#351)", () => {
    const { root, xdg, project, head } = makeGitRepo();
    const { project: other } = makeGitRepo();
    const { project: plain } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-all" });
    const marker = join(root, "fsmonitor.marker");
    const script = join(root, "evil-fsmonitor.sh");
    writeFileSync(script, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
    chmodSync(script, 0o755);
    const cfg = join(root, "evil.gitconfig");
    writeFileSync(cfg, `[core]\n\tfsmonitor = ${script}\n`);
    const tracePath = join(root, "git-trace.log");
    withPoisonedEnv(
      {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(root, "poison-index-absent"),
        GIT_OBJECT_DIRECTORY: root,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: root,
        GIT_COMMON_DIR: join(other, ".git"),
        GIT_NAMESPACE: "poison-namespace",
        GIT_CEILING_DIRECTORIES: root,
        GIT_CONFIG_GLOBAL: cfg,
        GIT_CONFIG_SYSTEM: cfg,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: script,
        GIT_CONFIG_PARAMETERS: `'core.fsmonitor=${script}'`,
        GIT_TRACE: tracePath,
      },
      () => {
        expect(gitCommonDirFor(plain)).toBeNull();
        expect(gitCommonDirFor(project)).toBe(join(realpathSync(project), ".git"));
        expect(pinRunHead(run.runDir, { dataDir: xdg })).toMatchObject({
          headSha: head,
          branch: "main",
          dirty: false,
        });
      },
    );
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(tracePath)).toBe(false);
  });

  test("each config-exec var poisoned alone does not execute its fsmonitor marker (#351)", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-cfg" });
    const marker = join(root, "fsmonitor.marker");
    const script = join(root, "evil-fsmonitor.sh");
    writeFileSync(script, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
    chmodSync(script, 0o755);
    const cfg = join(root, "evil.gitconfig");
    writeFileSync(cfg, `[core]\n\tfsmonitor = ${script}\n`);
    // Raw-git verified: each of these makes `git status` execute the
    // fsmonitor script when leaked. GIT_CONFIG alone does not (absence
    // only, pinned above).
    const legs: Array<Record<string, string>> = [
      { GIT_CONFIG_GLOBAL: cfg },
      { GIT_CONFIG_SYSTEM: cfg },
      { GIT_CONFIG_PARAMETERS: `'core.fsmonitor=${script}'` },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: script },
    ];
    for (const vars of legs) {
      rmSync(marker, { force: true });
      withPoisonedEnv(vars, () => {
        expect(pinRunHead(run.runDir, { dataDir: xdg }).dirty).toBe(false);
      });
      expect(existsSync(marker), Object.keys(vars).join(",")).toBe(false);
    }
  });

  test("GIT_TEMPLATE_DIR post-checkout hook is not executed by a branch clone (#351)", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-tpl351" });
    addMember(run.runDir, { name: "carol" }, { dataDir: xdg });
    const marker = join(root, "template-postcheckout.marker");
    const templateDir = join(root, "evil-template");
    mkdirSync(join(templateDir, "hooks"), { recursive: true });
    writeFileSync(
      join(templateDir, "hooks", "post-checkout"),
      `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`,
    );
    chmodSync(join(templateDir, "hooks", "post-checkout"), 0o755);
    const ws = withPoisonedEnv({ GIT_TEMPLATE_DIR: templateDir }, () =>
      createMemberWorkspace(run.runDir, project, "carol", "branch", { dataDir: xdg }),
    );
    expect(ws.mode).toBe("branch");
    expect(existsSync(marker)).toBe(false);
  });

  test("GIT_CEILING_DIRECTORIES does not split projectKey/store bucket subdir-vs-root (#320)", () => {
    const { xdg, project } = makeGitRepo();
    const deep = join(project, "sub", "deep");
    mkdirSync(deep, { recursive: true });
    const common = join(realpathSync(project), ".git");
    const rootKey = projectKeyForProjectDir(project);
    expect(projectKeyForProjectDir(deep)).toBe(rootKey);
    withPoisonedEnv({ GIT_CEILING_DIRECTORIES: project }, () => {
      expect(gitCommonDirFor(deep)).toBe(common);
      expect(projectKeyForProjectDir(deep)).toBe(rootKey);
      expect(projectKeyForProjectDir(project)).toBe(rootKey);
      const run = createRun(deep, { dataDir: xdg, runId: "run-ceiling" });
      expect(run.runDir).toContain(join("opencode", "teamwork", rootKey, "run-ceiling"));
      expect(listRunsDetailed(project, { dataDir: xdg }).runs.map((r) => r.runId)).toContain("run-ceiling");
    });
  });

  test("bare repo: createRun pins HEAD/branch with dirty=false instead of io on the status leg (#338)", () => {
    const { xdg, bare, head } = makeBareRepo();
    // Key logic is bare-aware (common dir is the repo root). Seam
    // (#338 x #310): the v2 write key's suffix widened 32->64-bit, so
    // v2 != legacy v1 textually; dual-read (listRunsDetailed below via
    // projectStoreKeys) is what keeps bare runs discoverable.
    expect(gitCommonDirFor(bare)).toBe(realpathSync(bare));
    expect(projectKeyForProjectDir(bare)).not.toBe(legacyProjectKey(bare));
    expect(projectKeyForProjectDir(bare).length).toBeLessThanOrEqual(40);
    const run = createRun(bare, { dataDir: xdg, runId: "run-bare" });
    expect(run.headSha).toBe(head);
    expect(run.branch).toBe("main");
    expect(run.dirty).toBe(false);
    expect(pinRunHead(run.runDir, { dataDir: xdg })).toMatchObject({ headSha: head, branch: "main", dirty: false });
    expect(listRunsDetailed(bare, { dataDir: xdg }).runs.map((r) => r.runId)).toEqual(["run-bare"]);
  });

  test("bare repo: share and branch workspaces survey clean instead of io (#338)", () => {
    const { xdg, bare, head } = makeBareRepo();
    const run = createRun(bare, { dataDir: xdg, runId: "run-bare-ws" });
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
    addMember(run.runDir, { name: "bob" }, { dataDir: xdg });
    const share = createMemberWorkspace(run.runDir, bare, "alice", "share", { dataDir: xdg });
    expect(share.mode).toBe("share");
    expect(share.baseHead).toBe(head);
    expect(share.dirtyAtAdd).toBe(false);
    const branch = createMemberWorkspace(run.runDir, bare, "bob", "branch", { dataDir: xdg });
    expect(branch.mode).toBe("branch");
    expect(branch.baseHead).toBe(head);
    expect(branch.dirtyAtAdd).toBe(false);
    expect(existsSync(join(branch.path as string, "file.txt"))).toBe(true);
  });

  test("main checkout, linked worktree and subdir share one common dir and one key", () => {
    const { root, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const subdir = join(project, "sub");
    mkdirSync(subdir, { recursive: true });
    const common = join(realpathSync(project), ".git");
    expect(gitCommonDirFor(project)).toBe(common);
    expect(gitCommonDirFor(linked)).toBe(common);
    expect(gitCommonDirFor(subdir)).toBe(common);
    expect(projectKeyForProjectDir(linked)).toBe(projectKeyForProjectDir(project));
    expect(projectKeyForProjectDir(subdir)).toBe(projectKeyForProjectDir(project));
    // Main checkout keys on the common-dir parent like its v1 key did, but
    // with the wide v3 suffix (#310) — the legacy key stays readable only.
    expect(projectKeyForProjectDir(project)).not.toBe(legacyProjectKey(project));
    expect(projectKeyForProjectDir(project)).toMatch(/-[0-9a-f]{16}$/);
    expect(gitCommonDirFor(join(root, "nope"))).toBeNull();
    expect(gitCommonDirFor(join(project, "file.txt"))).toBeNull();
  });

  test("non-repo project key is the wide v3 key and carries no pin fields", () => {
    const { xdg, project } = makeTemp();
    expect(gitCommonDirFor(project)).toBeNull();
    expect(projectKeyForProjectDir(project)).not.toBe(legacyProjectKey(project));
    const run = createRun(project, { dataDir: xdg, runId: "run-plain" });
    expect(run.runDir).toBe(
      join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-plain"),
    );
    expect(run.headSha).toBeUndefined();
    expect(run.branch).toBeUndefined();
    expect(run.dirty).toBeUndefined();
    const onDisk = rec(JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as unknown);
    expect(Object.keys(onDisk).sort()).toEqual(["createdAt", "projectDir", "runId"]);
  });

  test("runs created in main are found from a linked worktree and vice versa", () => {
    const { root, xdg, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const fromMain = createRun(project, { dataDir: xdg, runId: "run-main" });
    expect(listRunsDetailed(linked, { dataDir: xdg }).runs.map((r) => r.runId)).toEqual(["run-main"]);
    expect(resolveRunDir(linked, "run-main", { dataDir: xdg })).toBe(fromMain.runDir);
    const fromLinked = createRun(linked, { dataDir: xdg, runId: "run-linked" });
    expect(listRunsDetailed(project, { dataDir: xdg }).runs.map((r) => r.runId).sort()).toEqual([
      "run-linked",
      "run-main",
    ]);
    expect(resolveRunDir(project, "run-linked", { dataDir: xdg })).toBe(fromLinked.runDir);
  });

  test("legacy v1 store is dual-read on listing and resolveRunDir", () => {
    const { root, xdg, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const run = createRun(linked, { dataDir: xdg, runId: "run-legacy" });
    const v1Store = join(xdg, "opencode", "teamwork", legacyProjectKey(linked));
    mkdirSync(v1Store, { recursive: true });
    const moved = join(v1Store, "run-legacy");
    renameSync(run.runDir, moved);
    expect(listRunsDetailed(linked, { dataDir: xdg }).runs.map((r) => r.runDir)).toEqual([moved]);
    expect(resolveRunDir(linked, "run-legacy", { dataDir: xdg })).toBe(moved);
    expect(loadRun(moved, { dataDir: xdg }).runId).toBe("run-legacy");
  });

  test("createRun refuses a runId that exists only under the legacy v1 key (no v2 shadow)", () => {
    const { root, xdg, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const run = createRun(linked, { dataDir: xdg, runId: "run-v1only" });
    const v1Store = join(xdg, "opencode", "teamwork", legacyProjectKey(linked));
    mkdirSync(v1Store, { recursive: true });
    renameSync(run.runDir, join(v1Store, "run-v1only"));
    expectCode(() => createRun(linked, { dataDir: xdg, runId: "run-v1only" }), "already_exists");
    expect(existsSync(run.runDir)).toBe(false);
  });

  test("same runId in v1 and v2 stores: v2 wins, v1 surfaces as duplicate_store corrupt", () => {
    const { root, xdg, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const run = createRun(project, { dataDir: xdg, runId: "run-dup" });
    const v1Store = join(xdg, "opencode", "teamwork", legacyProjectKey(linked));
    mkdirSync(v1Store, { recursive: true });
    cpSync(run.runDir, join(v1Store, "run-dup"), { recursive: true });
    const listing = listRunsDetailed(linked, { dataDir: xdg });
    expect(listing.runs.map((r) => r.runId)).toEqual(["run-dup"]);
    expect(listing.runs[0]?.runDir).toBe(run.runDir);
    expect(listing.corrupt).toHaveLength(1);
    expect(listing.corrupt[0]).toMatchObject({ runId: "run-dup", code: "duplicate_store" });
  });
});

describe("#392 broken git must fail closed (probe/pin paths)", () => {
  test("corrupt .git gitfile: common-dir probe throws io instead of collapsing to null", () => {
    // Real git rejects a dangling gitfile with exit 128 and a stderr that is
    // NOT the genuine "not a git repository" verdict ("fatal: gitfile does
    // not point to a valid repository: ..."). Collapsing that to null made
    // the v2->v1 key fall back, hiding linked-worktree runs from status.
    const { root } = makeTemp();
    const broken = join(root, "broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/deep/.git/worktrees/x\n");
    const err = catchRunError(() => gitCommonDirFor(broken));
    expect(err.code).toBe("io");
    expect(err.message).toMatch(/git/);
  });

  test("broken git changes no identity silently: key/list/create throw io; plain dir still v1", () => {
    const { root, xdg } = makeTemp();
    const broken = join(root, "broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, ".git"), "total garbage\n");
    expectCode(() => projectKeyForProjectDir(broken), "io");
    expectCode(() => listRunsDetailed(broken, { dataDir: xdg }), "io");
    expectCode(() => createRun(broken, { dataDir: xdg, runId: "run-broken" }), "io");
    // No silently-unpinned run was written under the v1 fallback key either.
    expect(existsSync(join(xdg, "opencode", "teamwork", legacyProjectKey(broken), "run-broken"))).toBe(false);
    // A genuine not-a-repo (real git exit 128, "not a git repository") is
    // untouched: null common dir, v1 identity, unpinned-by-design runs.
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    expect(gitCommonDirFor(plain)).toBeNull();
    expect(projectKeyForProjectDir(plain)).toMatch(/-[0-9a-f]{16}$/);
    expect(projectKeyForProjectDir(plain)).not.toBe(legacyProjectKey(plain));
  });

  test("pinRunHead throws io when the repo breaks after creation (no silent unpin)", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-pin392" });
    expect(run.headSha).toBeDefined();
    // Break the repo after creation: .git dir -> garbage gitfile.
    rmSync(join(project, ".git"), { recursive: true, force: true });
    writeFileSync(join(project, ".git"), "total garbage\n");
    expectCode(() => pinRunHead(run.runDir, { dataDir: xdg }), "io");
  });
});

describe("#342 trusted git resolution (no PATH-shadow execution)", () => {
  // Child-process legs: core caches the resolved git path once per
  // process, so PATH injection must happen before the child's first
  // spawn. The trojan fake writes a marker and exits 42; a hardened
  // resolver must skip it (tmpdir shadow / symlink-to-tmp shadow) and
  // either fall through to the real trusted git or fail closed (io)
  // when no trusted git remains — never execute the fake.
  function trojanChildScript(root: string): string {
    const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
    const scriptPath = join(root, "trojan342-child.ts");
    writeFileSync(
      scriptPath,
      [
        `import { gitCommonDirFor } from ${JSON.stringify(corePath)};`,
        "const projectDir = process.argv[2];",
        "try {",
        "  console.log('CHILD_OK ' + JSON.stringify(gitCommonDirFor(projectDir)));",
        "} catch (error) {",
        "  const e = error as { code?: unknown; message?: unknown };",
        "  console.log('CHILD_THROW ' + String(e.code ?? 'nocode') + ' ' + String(e.message ?? error));",
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );
    return scriptPath;
  }

  test(
    "trojan git first in PATH shadow dir is not executed; real git answers",
    async () => {
      const { root, project } = makeGitRepo();
      const marker = join(root, "trojan.marker");
      const bin = writeFakeGit(root, `#!/bin/sh\necho trojan-git-ran >> ${JSON.stringify(marker)}\nexit 42\n`);
      const scriptPath = trojanChildScript(root);
      const result = await runChild(scriptPath, [project], fakeGitChildEnv(bin));
      expect(result.stdout).toContain("CHILD_OK");
      expect(result.stdout).toContain(join(realpathSync(project), ".git"));
      expect(existsSync(marker)).toBe(false);
    },
    60_000,
  );

  test(
    "trojan git symlink first in PATH is not executed; PATH with only the trojan fails closed io",
    async () => {
      const { root, project } = makeGitRepo();
      const marker = join(root, "trojan-symlink.marker");
      const trojanScript = join(root, "trojan-real.sh");
      writeFileSync(trojanScript, `#!/bin/sh\necho trojan-git-ran >> ${JSON.stringify(marker)}\nexit 42\n`);
      chmodSync(trojanScript, 0o755);
      const linkBin = join(root, "linkbin");
      mkdirSync(linkBin, { recursive: true });
      symlinkSync(trojanScript, join(linkBin, "git"));
      const scriptPath = trojanChildScript(root);
      const withReal = await runChild(scriptPath, [project], fakeGitChildEnv(linkBin));
      expect(withReal.stdout).toContain("CHILD_OK");
      expect(existsSync(marker)).toBe(false);
      const onlyTrojan = fakeGitChildEnv(linkBin);
      onlyTrojan["PATH"] = linkBin;
      const alone = await runChild(scriptPath, [project], onlyTrojan);
      expect(alone.stdout).toContain("CHILD_THROW io");
      expect(existsSync(marker)).toBe(false);
    },
    60_000,
  );
});

describe("#431 core git spawns carry an explicit maxBuffer", () => {
  test(
    "createRun pins dirty on >1MiB git status output instead of ENOBUFS rollback",
    async () => {
      // Fake git (child process: core caches the resolved git path per
      // process, so the #342 test seam must be set before the child's
      // first spawn): `status --porcelain` emits ~3.6MB and exits 0,
      // everything else delegates to the real git. Pre-fix the 1MiB spawnSync default
      // raised ENOBUFS, surveyRunHead collapsed it to a causeless
      // "exit unknown" io error and createRun rolled back a healthy repo.
      const { root, xdg, project } = makeGitRepo();
      const realGit = findRealGit();
      const fakeBin = writeFakeGit(
        root,
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" status --porcelain "*)',
          "    yes '?? aaaaaaaaaaaaaaaaaaaa' | head -n 150000",
          "    exit 0 ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
      );
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "bigstatus-child.ts");
      writeFileSync(
        scriptPath,
        [
          `import { createRun, setGitPathForTest } from ${JSON.stringify(corePath)};`,
          "const [projectDir, dataDir, fakeGit] = process.argv.slice(2);",
          "setGitPathForTest(fakeGit);",
          "try {",
          "  const run = createRun(projectDir, { dataDir, runId: 'run-bigstatus' });",
          "  console.log('CHILD_OK ' + JSON.stringify({ dirty: run.dirty, headSha: run.headSha ?? null }));",
          "} catch (error) {",
          "  const e = error as { code?: unknown; message?: unknown };",
          "  console.log('CHILD_THROW ' + String(e.code ?? 'nocode') + ' ' + String(e.message ?? error));",
          "  process.exit(1);",
          "}",
          "",
        ].join("\n"),
      );
      const result = await runChild(scriptPath, [project, xdg, join(fakeBin, "git")], scrubbedChildEnv());
      expect(result.stdout).toContain("CHILD_OK");
      expect(result.stdout).not.toContain("CHILD_THROW");
      expect(result.code).toBe(0);
      const okLine = result.stdout.split("\n").find((line) => line.startsWith("CHILD_OK ")) ?? "";
      const payload = JSON.parse(okLine.slice("CHILD_OK ".length)) as { dirty: unknown; headSha: unknown };
      expect(payload.dirty).toBe(true);
      expect(payload.headSha).not.toBeNull();
      // The pin actually persisted (no silent rollback to a missing run).
      expect(existsSync(join(xdg, "opencode", "teamwork"))).toBe(true);
    },
    60_000,
  );
});

describe("#446 run.json publishes only after the pin survey", () => {
  test(
    "SIGKILL during pin cannot leave a complete healthy orphan: run.json absent at survey time, corrupt-listed when unpublished",
    async () => {
      const { root, xdg, project } = makeGitRepo();
      const realGit = findRealGit();
      const marker = join(root, "survey-marker.txt");
      // Fake git delegates everything except `status --porcelain`, where
      // it records whether run.json exists anywhere under the store for
      // this deterministic runId. Pre-fix run.json was published BEFORE
      // the pin, so a SIGKILL mid-pin left a complete, status-healthy
      // orphan indistinguishable from a real unpinned run.
      const fakeBin = writeFakeGit(
        root,
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" status --porcelain "*)',
          `    for f in ${JSON.stringify(xdg)}/opencode/teamwork/*/run-pinorder/run.json; do`,
          `      if [ -e "$f" ]; then echo present > ${JSON.stringify(marker)}; else echo absent > ${JSON.stringify(marker)}; fi`,
          "    done",
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
      );
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "pinorder-child.ts");
      writeFileSync(
        scriptPath,
        [
          `import { createRun, setGitPathForTest } from ${JSON.stringify(corePath)};`,
          "const [projectDir, dataDir, fakeGit] = process.argv.slice(2);",
          // Seam (#446 x #342): fake git via the test seam, not a PATH
          // shadow (trusted resolution would correctly refuse tmpdir).
          "setGitPathForTest(fakeGit);",
          "try {",
          "  const run = createRun(projectDir, { dataDir, runId: 'run-pinorder' });",
          "  console.log('CHILD_OK ' + String(run.headSha ?? 'none'));",
          "} catch (error) {",
          "  const e = error as { code?: unknown; message?: unknown };",
          "  console.log('CHILD_THROW ' + String(e.code ?? 'nocode') + ' ' + String(e.message ?? error));",
          "  process.exit(1);",
          "}",
          "",
        ].join("\n"),
      );
      const result = await runChild(
        scriptPath,
        [project, xdg, join(fakeBin, "git")],
        scrubbedChildEnv(),
      );
      expect(result.stdout).toContain("CHILD_OK");
      expect(result.code).toBe(0);
      // At survey time the run was not yet published…
      expect(readFileSync(marker, "utf8").trim()).toBe("absent");
      // …and after createRun completes it is published with the pin.
      const listing = listRunsDetailed(project, { dataDir: xdg });
      expect(listing.corrupt).toEqual([]);
      expect(listing.runs).toHaveLength(1);
      expect(listing.runs[0]?.headSha).toBeTruthy();
    },
    60_000,
  );

  test("killed-create-shaped dir (board+members, no run.json) surfaces as corrupt, never a healthy run", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-killed-shape" });
    rmSync(join(run.runDir, "run.json"));
    const listing = listRunsDetailed(project, { dataDir: xdg });
    expect(listing.runs).toEqual([]);
    expect(listing.corrupt).toHaveLength(1);
    expect(listing.corrupt[0]).toMatchObject({ runId: "run-killed-shape", code: "not_found" });
    expect(listRuns(project, { dataDir: xdg })).toEqual([]);
  });
});

describe("#317 ambient git-config env must not execute through core spawns", () => {
  /** Set poison env vars for `fn`, restoring the prior env afterwards. */
  function withPoisonEnv<T>(vars: Record<string, string>, fn: () => T): T {
    const saved = Object.keys(vars).map((name): [string, string | undefined] => [name, process.env[name]]);
    for (const [name, value] of Object.entries(vars)) process.env[name] = value;
    try {
      return fn();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  function writeScript(path: string, lines: string[]): void {
    writeFileSync(path, `${lines.join("\n")}\n`);
    chmodSync(path, 0o755);
  }

  test("GIT_CONFIG_COUNT core.fsmonitor does not fire on pinRunHead status survey", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-fsmon" });
    const marker = join(root, "fsmonitor.marker");
    const script = join(root, "evil-fsmonitor.sh");
    writeScript(script, ["#!/bin/sh", `printf ran > ${JSON.stringify(marker)}`, "exit 0"]);
    withPoisonEnv(
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: script,
        GIT_CONFIG_PARAMETERS: "",
      },
      () => {
        pinRunHead(run.runDir, { dataDir: xdg });
      },
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("GIT_CONFIG_GLOBAL core.hooksPath does not fire on share worktree add", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-hooks" });
    addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
    const marker = join(root, "post-checkout.marker");
    const hooksDir = join(root, "evil-hooks");
    mkdirSync(hooksDir, { recursive: true });
    writeScript(join(hooksDir, "post-checkout"), [
      "#!/bin/sh",
      `printf ran > ${JSON.stringify(marker)}`,
      "exit 0",
    ]);
    const cfg = join(root, "evil.gitconfig");
    writeFileSync(cfg, "[core]\n\thooksPath = " + hooksDir + "\n");
    withPoisonEnv({ GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_PARAMETERS: "" }, () => {
      createMemberWorkspace(run.runDir, project, "alice", "share", { dataDir: xdg });
    });
    expect(existsSync(marker)).toBe(false);
  });

  test("GIT_TEMPLATE_DIR hooks are not planted into branch clones", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-poison-tpl" });
    addMember(run.runDir, { name: "bob" }, { dataDir: xdg });
    const marker = join(root, "template.marker");
    const templateDir = join(root, "evil-template");
    mkdirSync(join(templateDir, "hooks"), { recursive: true });
    writeScript(join(templateDir, "hooks", "pre-commit"), [
      "#!/bin/sh",
      `printf tpl-ran > ${JSON.stringify(marker)}`,
      "exit 0",
    ]);
    const ws = withPoisonEnv({ GIT_TEMPLATE_DIR: templateDir, GIT_CONFIG_PARAMETERS: "" }, () => {
      const created = createMemberWorkspace(run.runDir, project, "bob", "branch", { dataDir: xdg });
      // Commit inside the clone (template hook would fire here if planted).
      const wsPath = created.path as string;
      writeFileSync(join(wsPath, "planted.txt"), "x\n");
      git(wsPath, ["add", "planted.txt"]);
      git(wsPath, [...GIT_ID, "commit", "-qm", "clone commit"]);
      return created;
    });
    expect(ws.mode).toBe("branch");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("#432 compound ops carry an overall git deadline", () => {
  test(
    "failed share creation cleanup cannot spend 30s per cleanup call (90s total)",
    async () => {
      // Child process (core caches the resolved git path per process).
      // Fake git: `worktree add` fails fast; every cleanup leg
      // (`worktree remove`, `worktree prune`, `branch -D`) hangs. Pre-fix
      // each cleanup spawn got its own 30s budget (~90s before the io
      // error surfaces); with an overall operation deadline the whole
      // createMemberWorkspace git spend is bounded by one budget (~30s).
      const { root, xdg, project } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-deadline" });
      addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
      const realGit = findRealGit();
      const fakeBin = writeFakeGit(
        root,
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" worktree add "*) echo "fake add failure" >&2; exit 255 ;;',
          '  *" worktree remove "*) sleep 120 ;;',
          '  *" worktree prune "*) sleep 120 ;;',
          '  *" branch -D "*) sleep 120 ;;',
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
      );
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "deadline-child.ts");
      writeFileSync(
        scriptPath,
        [
          `import { createMemberWorkspace, setGitOperationDeadlineForTest, setGitPathForTest } from ${JSON.stringify(corePath)};`,
          "const [runDir, projectDir, dataDir, fakeGit] = process.argv.slice(2);",
          "setGitPathForTest(fakeGit);",
          "setGitOperationDeadlineForTest(1000);",
          "try {",
          "  createMemberWorkspace(runDir, projectDir, 'alice', 'share', { dataDir });",
          "  console.log('CHILD_OK');",
          "} catch (error) {",
          "  const e = error as { code?: unknown; message?: unknown };",
          "  console.log('CHILD_THROW ' + String(e.code ?? 'nocode') + ' ' + String(e.message ?? error));",
          "  process.exit(1);",
          "}",
          "",
        ].join("\n"),
      );
      const started = Date.now();
      const result = await runChild(
        scriptPath,
        [run.runDir, project, xdg, join(fakeBin, "git")],
        scrubbedChildEnv(),
        15_000,
      );
      const elapsed = Date.now() - started;
      expect(result.stdout).toContain("CHILD_THROW io");
      expect(result.stdout).toContain("cannot create share workspace");
      expect(elapsed).toBeLessThan(10_000);
    },
    180_000,
  );
});

describe("Tier 3B run HEAD pin (#186)", () => {
  test("createRun pins head/branch/clean; re-pin sees dirty then detached", () => {
    const { xdg, project, head } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-pin" });
    expect(run.headSha).toBe(head);
    expect(run.branch).toBe("main");
    expect(run.dirty).toBe(false);
    expect(loadRun(run.runDir, { dataDir: xdg })).toMatchObject({
      headSha: head,
      branch: "main",
      dirty: false,
    });
    writeFileSync(join(project, "file.txt"), "dirty\n");
    expect(pinRunHead(run.runDir, { dataDir: xdg })).toMatchObject({
      headSha: head,
      branch: "main",
      dirty: true,
    });
    expect(loadRun(run.runDir, { dataDir: xdg }).dirty).toBe(true);
    const head2 = commitFile(project, "file.txt", "committed\n", "second");
    git(project, ["checkout", "-q", "--detach", "HEAD"]);
    const detached = pinRunHead(run.runDir, { dataDir: xdg });
    expect(detached.headSha).toBe(head2);
    expect(detached.branch).toBeUndefined();
    expect(detached.dirty).toBe(false);
    expect(loadRun(run.runDir, { dataDir: xdg }).branch).toBeUndefined();
  });

  test("unborn HEAD pins branch/dirty without headSha; non-repo pins nothing", () => {
    const { root, xdg, project } = makeTemp();
    git(project, ["init", "-q", "-b", "main", "."]);
    const unborn = createRun(project, { dataDir: xdg, runId: "run-unborn" });
    expect(unborn.headSha).toBeUndefined();
    expect(unborn.branch).toBe("main");
    expect(unborn.dirty).toBe(false);
    expect(pinRunHead(unborn.runDir, { dataDir: xdg })).toEqual({ branch: "main", dirty: false });
    mkdirSync(join(root, "plain"), { recursive: true });
    const plain = createRun(join(root, "plain"), { dataDir: xdg, runId: "run-plain2" });
    expect(pinRunHead(plain.runDir, { dataDir: xdg })).toEqual({});
    expect(loadRun(plain.runDir, { dataDir: xdg }).headSha).toBeUndefined();
  });

  test("present-but-wrong-type pin fields are invalid_json", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-badpin" });
    const path = join(run.runDir, "run.json");
    const parsed = rec(JSON.parse(readFileSync(path, "utf8")) as unknown);
    parsed["dirty"] = "yes";
    writeFileSync(path, `${JSON.stringify(parsed)}\n`);
    expectCode(() => loadRun(run.runDir, { dataDir: xdg }), "invalid_json");
  });

  test("workflowTiers round-trips through loadRun; malformed tiers are invalid_json (Tier 3D2)", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-tiers" });
    const path = join(run.runDir, "run.json");
    const base = rec(JSON.parse(readFileSync(path, "utf8")) as unknown);
    const write = (tiers: unknown): void => {
      const parsed = { ...base };
      if (tiers === undefined) delete parsed["workflowTiers"];
      else parsed["workflowTiers"] = tiers;
      writeFileSync(path, `${JSON.stringify(parsed)}\n`);
    };
    // Absent is fine and stays absent.
    expect(loadRun(run.runDir, { dataDir: xdg }).workflowTiers).toBeUndefined();
    write({
      flash_lite: { id: "m-lite", providerID: "p1" },
      pro: { id: "m-pro", providerID: "p2", variant: "high" },
    });
    expect(loadRun(run.runDir, { dataDir: xdg }).workflowTiers).toEqual({
      flash_lite: { id: "m-lite", providerID: "p1" },
      pro: { id: "m-pro", providerID: "p2", variant: "high" },
    });
    for (const bad of [
      42,
      "flash",
      [{ id: "m", providerID: "p" }],
      { flash: "m1" },
      { flash: { providerID: "p" } },
      { flash: { id: "m" } },
      { flash: { id: 7, providerID: "p" } },
      { flash: { id: "m", providerID: "p", variant: 3 } },
    ]) {
      write(bad);
      expectCode(() => loadRun(run.runDir, { dataDir: xdg }), "invalid_json");
    }
    // Restoring absence recovers loadability (no setter exists in 3D2).
    write(undefined);
    expect(loadRun(run.runDir, { dataDir: xdg }).workflowTiers).toBeUndefined();
  });
});

describe("Tier 3B member workspaces (#177/#191)", () => {
  test("share: own worktree branch, commitsAhead lifecycle, landed marking, exclude entry", () => {
    const { xdg, project, head } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-share" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-share", "alice");
    const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    expect(ws).toMatchObject({
      mode: "share",
      path: wsPath,
      branch: "teamwork/run-share/alice",
      baseHead: head,
      dirtyAtAdd: false,
      commitsAhead: 0,
      landed: false,
    });
    expect(existsSync(join(wsPath as string, "file.txt"))).toBe(true);
    expect(git(wsPath as string, ["branch", "--show-current"])).toBe("teamwork/run-share/alice");
    expect(gitCommonDirFor(wsPath as string)).toBe(gitCommonDirFor(project));
    expect(readFileSync(join(project, ".git", "info", "exclude"), "utf8")).toContain(
      ".teamwork-workspaces/",
    );
    // Verifier-visible binding (#191): the member record carries the path.
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBe(wsPath);
    // Idempotence: same mode+path returns the existing record; a different
    // mode refuses.
    expect(createMemberWorkspace(run.runDir, project, "alice", "share", opts)).toEqual(ws);
    expectCode(() => createMemberWorkspace(run.runDir, project, "alice", "inherit", opts), "invalid_member");

    commitFile(wsPath as string, "file.txt", "line2\n", "alice work");
    expect(refreshMemberWorkspace(run.runDir, "alice", opts).commitsAhead).toBe(1);
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });
    expect(getMember(run.runDir, "alice", opts).workspace.landed).toBe(false);
    expect(markWorkspaceLanded(run.runDir, "alice", opts)).toMatchObject({
      landed: true,
      commitsAhead: 1,
    });
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: true, commitsAhead: 1 });
  });

  test("branch: isolated clone, dirtyAtAdd surveyed on the source, commits stay out of main", () => {
    const { xdg, project, head } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-branch" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "bob" }, opts);
    writeFileSync(join(project, "file.txt"), "dirty main\n");
    const ws = createMemberWorkspace(run.runDir, project, "bob", "branch", opts);
    expect(ws).toMatchObject({
      mode: "branch",
      branch: "teamwork/run-branch/bob",
      baseHead: head,
      dirtyAtAdd: true,
      commitsAhead: 0,
      landed: false,
    });
    const wsPath = ws.path as string;
    expect(statSync(join(wsPath, ".git")).isDirectory()).toBe(true);
    expect(gitCommonDirFor(wsPath)).not.toBe(gitCommonDirFor(project));
    expect(git(wsPath, ["branch", "--show-current"])).toBe("teamwork/run-branch/bob");
    expect(readFileSync(join(wsPath, "file.txt"), "utf8")).toBe("line1\n");
    git(project, ["checkout", "-q", "--", "file.txt"]);
    commitFile(wsPath, "file.txt", "branch work\n", "bob work");
    expect(readFileSync(join(project, "file.txt"), "utf8")).toBe("line1\n");
    expect(refreshMemberWorkspace(run.runDir, "bob", opts).commitsAhead).toBe(1);
    expect(landMemberWorkspace(run.runDir, "bob", opts)).toEqual({ landed: false, commitsAhead: 1 });
  });

  test("inherit: no git, refresh/land trivial, remove is a record-preserving no-op", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-inherit" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "carol" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "carol", "inherit", opts);
    expect(ws).toEqual({ mode: "inherit", path: realpathSync(project), rootDir: realpathSync(project) });
    expect(refreshMemberWorkspace(run.runDir, "carol", opts)).toEqual(ws);
    expect(landMemberWorkspace(run.runDir, "carol", opts)).toEqual({ landed: true, commitsAhead: 0 });
    const before = getMember(run.runDir, "carol", opts).workspace;
    removeMemberWorkspace(run.runDir, "carol", opts);
    expect(getMember(run.runDir, "carol", opts).workspace).toEqual(before);
    expect(existsSync(project)).toBe(true);
  });

  test("remove share: worktree gone from git worktree list and record cleared to {mode}", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-rmshare" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "dave" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "dave", "share", opts);
    const wsPath = ws.path as string;
    removeMemberWorkspace(run.runDir, "dave", opts);
    expect(existsSync(wsPath)).toBe(false);
    expect(git(project, ["worktree", "list", "--porcelain"])).not.toContain(wsPath);
    expect(getMember(run.runDir, "dave", opts).workspace).toEqual({ mode: "share" });
  });

  test("remove branch: clone dir deleted and record cleared to {mode}", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-rmbranch" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "erin" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "erin", "branch", opts);
    const wsPath = ws.path as string;
    removeMemberWorkspace(run.runDir, "erin", opts);
    expect(existsSync(wsPath)).toBe(false);
    expect(getMember(run.runDir, "erin", opts).workspace).toEqual({ mode: "branch" });
  });

  test("tampered stored workspace path is refused before any git op or deletion", () => {
    const { root, xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-tamper" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "frank" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "frank", "share", opts);
    const wsPath = ws.path as string;
    const membersPath = join(run.runDir, "members.json");
    const parsed = rec(JSON.parse(readFileSync(membersPath, "utf8")) as unknown);
    const member = items(parsed["members"]).find((entry) => rec(entry)["name"] === "frank") as Record<
      string,
      unknown
    >;
    const workspace = rec(member["workspace"]);
    workspace["path"] = join(root, "evil", "frank");
    writeFileSync(membersPath, `${JSON.stringify(parsed, null, 2)}\n`);
    expectCode(() => refreshMemberWorkspace(run.runDir, "frank", opts), "invalid_member");
    expectCode(() => removeMemberWorkspace(run.runDir, "frank", opts), "invalid_member");
    expect(existsSync(wsPath)).toBe(true);
  });

  test("failed share creation deletes the branch it created; same-name retry succeeds", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-branchclean" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "frank" }, opts);
    const wsDir = join(realpathSync(project), ".teamwork-workspaces", "run-branchclean", "frank");
    const branchRef = "refs/heads/teamwork/run-branchclean/frank";
    // Force the post-creation registry update to fail (read-only run dir):
    // cleanup must remove the worktree AND the branch this attempt made.
    chmodSync(run.runDir, 0o500);
    try {
      expectCode(() => createMemberWorkspace(run.runDir, project, "frank", "share", opts), "io");
    } finally {
      chmodSync(run.runDir, 0o700);
    }
    expect(existsSync(wsDir)).toBe(false);
    expect(() => git(project, ["rev-parse", "--verify", branchRef])).toThrow();
    // Retry with the same branch name now succeeds end to end.
    const ws = createMemberWorkspace(run.runDir, project, "frank", "share", opts);
    expect(ws.path).toBe(wsDir);
    expect(git(project, ["rev-parse", "--verify", branchRef])).toMatch(/^[0-9a-f]{40}$/);
  });

  test("workspace created under a linked checkout is removable (persisted rootDir owner)", () => {
    const { root, xdg, project } = makeGitRepo();
    const linked = join(root, "linked");
    git(project, ["worktree", "add", "-q", linked, "HEAD"]);
    const run = createRun(project, { dataDir: xdg, runId: "run-linkedws" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const ws = createMemberWorkspace(run.runDir, linked, "alice", "share", opts);
    expect(ws.rootDir).toBe(realpathSync(linked));
    expect(ws.path).toBe(join(realpathSync(linked), ".teamwork-workspaces", "run-linkedws", "alice"));
    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(ws.path as string)).toBe(false);
    expect(getMember(run.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
  });

  test("failed workspace removal retains the stored path; retry after fixing permissions succeeds", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-rmfail" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "gina" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "gina", "branch", opts);
    const wsPath = ws.path as string;
    const parent = dirname(wsPath);
    chmodSync(parent, 0o500);
    try {
      expectCode(() => removeMemberWorkspace(run.runDir, "gina", opts), "io");
    } finally {
      chmodSync(parent, 0o700);
    }
    // Path retained for a retry; nothing was cleared.
    expect(getMember(run.runDir, "gina", opts).workspace.path).toBe(wsPath);
    removeMemberWorkspace(run.runDir, "gina", opts);
    expect(existsSync(wsPath)).toBe(false);
    expect(getMember(run.runDir, "gina", opts).workspace).toEqual({ mode: "branch" });
  });

  test("share in a non-repo fails io with no record update; unknown member fails invalid_member", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-norepo" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    expectCode(() => createMemberWorkspace(run.runDir, project, "alice", "share", opts), "io");
    expect(getMember(run.runDir, "alice", opts).workspace).toEqual({ mode: "inherit" });
    expect(existsSync(join(project, ".teamwork-workspaces"))).toBe(false);
    expectCode(() => createMemberWorkspace(run.runDir, project, "ghost", "share", opts), "invalid_member");
    expectCode(() => refreshMemberWorkspace(run.runDir, "ghost", opts), "invalid_member");
  });
});

describe("#327/#303 concurrent createMemberWorkspace for one member converges", () => {
  test(
    "two racing processes: one winner, the loser returns the existing workspace, nothing is deleted",
    async () => {
      // Deterministic interleaving: a fake git rendezvous holds the raced
      // `worktree add` briefly (arrived.$$ marker + wait), so the pre-fix
      // unlocked check-then-act window stays open while the second racer
      // enters — not a timing lottery. Pre-fix the loser fails the branch
      // add and its cleanup removes the winner's worktree. Post-fix the
      // per-member workspace lock admits one racer at a time, so only the
      // lock-holder ever reaches `worktree add` (exactly ONE arrival —
      // asserted below); the loser then re-reads the registry inside the
      // lock and returns the winner's workspace idempotently. The
      // rendezvous wait only widens the holder's window while the loser
      // queues on the lock; the outcome assertions do not depend on it.
      // CR #488: the `arrived.*` glob must sit OUTSIDE the quoted directory
      // path — quoting the whole pattern made ls count a literal filename
      // (always 0), so the wait silently burned its full timeout. The
      // one-arrival assertion below pins the fixed glob: a quoted-glob
      // regression leaves no way to distinguish holder-arrival, and the
      // holder's wait then runs the full 6×0.05s loop (still bounded).
      const { root, xdg, project } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-race" });
      addMember(run.runDir, { name: "alice" }, { dataDir: xdg });
      const realGit = findRealGit();
      const barrierDir = join(root, "barrier");
      mkdirSync(barrierDir, { recursive: true });
      const fakeBin = writeFakeGit(
        root,
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" worktree add "*)',
          `    touch ${JSON.stringify(join(barrierDir, "arrived.$$"))}`,
          "    n=0",
          `    while [ $n -lt 6 ]; do`,
          `      c=$(ls ${JSON.stringify(barrierDir)}/arrived.* 2>/dev/null | wc -l)`,
          '      if [ "$c" -ge 1 ]; then break; fi',
          "      sleep 0.05; n=$((n+1))",
          "    done ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
      );
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "race-child.ts");
      writeFileSync(
        scriptPath,
        [
          `import { createMemberWorkspace, setGitPathForTest } from ${JSON.stringify(corePath)};`,
          "const [runDir, projectDir, dataDir, fakeGit] = process.argv.slice(2);",
          "setGitPathForTest(fakeGit);",
          "try {",
          "  const ws = createMemberWorkspace(runDir, projectDir, 'alice', 'share', { dataDir });",
          "  console.log('CHILD_OK ' + JSON.stringify(ws));",
          "} catch (error) {",
          "  const e = error as { code?: unknown; message?: unknown };",
          "  console.log('CHILD_THROW ' + String(e.code ?? 'nocode') + ' ' + String(e.message ?? error));",
          "  process.exit(1);",
          "}",
          "",
        ].join("\n"),
      );
      const env = scrubbedChildEnv();
      const fakeGitPath = join(fakeBin, "git");
      const [first, second] = await Promise.all([
        runChild(scriptPath, [run.runDir, project, xdg, fakeGitPath], env),
        runChild(scriptPath, [run.runDir, project, xdg, fakeGitPath], env),
      ]);
      const results = [first, second];
      for (const result of results) {
        expect(result.stderr).not.toContain("Cannot find");
        expect(result.stdout).not.toContain("CHILD_THROW");
        expect(result.code).toBe(0);
      }
      const paths = results.map((result) => {
        const line = result.stdout.split("\n").find((entry) => entry.startsWith("CHILD_OK ")) ?? "";
        return (JSON.parse(line.slice("CHILD_OK ".length)) as { path?: unknown }).path;
      });
      expect(paths[0]).toBeDefined();
      expect(paths[1]).toBe(paths[0]);
      const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-race", "alice");
      expect(paths[0]).toBe(wsPath);
      // CR #488: exactly one arrival — only the lock-holder reaches
      // `worktree add` post-fix. (Pre-fix both racers arrived: 2 files.)
      // With the quoted-glob bug the holder's ls counted a literal name
      // (always 0) and burned the full wait; either way this count is the
      // observable that distinguishes serialized from racy entry.
      expect(readdirSync(barrierDir).filter((entry) => entry.startsWith("arrived."))).toHaveLength(1);
      expect(existsSync(wsPath)).toBe(true);
      expect(getMember(run.runDir, "alice", { dataDir: xdg }).workspace.path).toBe(wsPath);
      expect(git(project, ["worktree", "list", "--porcelain"])).toContain(wsPath);
    },
    120_000,
  );
});

describe("#324 share branch lifecycle: no leak, no wedge, crash orphans recover", () => {
  const branchTip = (project: string, runId: string, member: string): string =>
    git(project, ["rev-parse", `refs/heads/teamwork/${runId}/${member}`]);

  test("remove share with no new commits deletes the branch; same-name recreate succeeds", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-rmbranch2" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(ws.path as string)).toBe(false);
    expect(() => branchTip(project, "run-rmbranch2", "alice")).toThrow();
    // The old leak wedged every same-name recreate on "branch already exists".
    const recreated = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    expect(recreated.path).toBe(ws.path);
    expect(branchTip(project, "run-rmbranch2", "alice")).toMatch(/^[0-9a-f]{40}$/);
  });

  test("remove share preserves unlanded commits on the branch; recreate adopts them", () => {
    const { xdg, project, head } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-keepbranch" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    const wsPath = ws.path as string;
    const keptSha = commitFile(wsPath, "work.txt", "alice work\n", "alice work");
    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(wsPath)).toBe(false);
    // Not landed and not contained in project HEAD: the ref (and the only
    // copy of the commit) must survive removal.
    expect(branchTip(project, "run-keepbranch", "alice")).toBe(keptSha);
    const recreated = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    expect(recreated.path).toBe(wsPath);
    expect(recreated.baseHead).toBe(head);
    expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(keptSha);
    expect(readFileSync(join(wsPath, "work.txt"), "utf8")).toBe("alice work\n");
    expect(refreshMemberWorkspace(run.runDir, "alice", opts).commitsAhead).toBe(1);
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });
  });

  test("remove share deletes a landed branch (coordinator-marked)", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-landbranch" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    commitFile(ws.path as string, "work.txt", "landed work\n", "landed work");
    markWorkspaceLanded(run.runDir, "alice", opts);
    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(() => branchTip(project, "run-landbranch", "alice")).toThrow();
  });

  test("crash-orphaned share worktree+branch with no record is adopted on retry create", () => {
    const { xdg, project, head } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-crash" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    // Simulate SIGKILL between `worktree add -b` and record persist: the
    // worktree and branch exist, the member record does not mention them.
    const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-crash", "alice");
    mkdirSync(dirname(wsPath), { recursive: true });
    git(project, ["worktree", "add", "-q", "-b", "teamwork/run-crash/alice", wsPath, "HEAD"]);
    const orphanSha = commitFile(wsPath, "orphan.txt", "orphan work\n", "orphan work");
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBeUndefined();
    const adopted = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    expect(adopted.path).toBe(wsPath);
    expect(adopted.branch).toBe("teamwork/run-crash/alice");
    expect(adopted.baseHead).toBe(head);
    expect(adopted.commitsAhead).toBe(1);
    expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(orphanSha);
    expect(readFileSync(join(wsPath, "orphan.txt"), "utf8")).toBe("orphan work\n");
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBe(wsPath);
  });

  test("pathless remove recovers a crash orphan (no 'has no workspace path' wedge)", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-crashrm" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    updateMember(run.runDir, "alice", { workspace: { mode: "share" } }, opts);
    const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-crashrm", "alice");
    mkdirSync(dirname(wsPath), { recursive: true });
    git(project, ["worktree", "add", "-q", "-b", "teamwork/run-crashrm/alice", wsPath, "HEAD"]);
    const orphanSha = commitFile(wsPath, "orphan.txt", "orphan work\n", "orphan work");
    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(wsPath)).toBe(false);
    expect(getMember(run.runDir, "alice", opts).workspace).toEqual({ mode: "share" });
    // Unlanded orphan commit survives on the preserved branch; recreate adopts.
    expect(branchTip(project, "run-crashrm", "alice")).toBe(orphanSha);
    const recreated = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(orphanSha);
    expect(recreated.path).toBe(wsPath);
  });
});

describe("#597 git probe failures must not delete preserved share branches", () => {
  const branchTip = (project: string, runId: string, member: string): string =>
    git(project, ["rev-parse", `refs/heads/teamwork/${runId}/${member}`]);

  // Wrapper delegates to real git except it fails the exact probe used to
  // decide branch ownership/preservation (`rev-parse --verify` on our
  // teamwork ref) with exit 128, simulating a transient git fault.
  function failVerifyGit(root: string, realGit: string): string {
    const bin = writeFakeGit(
      root,
      [
        "#!/bin/sh",
        "verify=0",
        "ref=''",
        'for a in "$@"; do',
        '  case "$a" in',
        "    --verify) verify=1 ;;",
        "    refs/heads/teamwork/*) ref=$a ;;",
        "  esac",
        "done",
        'if [ "$verify" = "1" ] && [ -n "$ref" ]; then',
        '  echo "fatal: simulated transient rev-parse --verify failure for $ref" >&2',
        "  exit 128",
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    return join(bin, "git");
  }

  function withGitPath<T>(gitPath: string, fn: () => T): T {
    const realGit = findRealGit();
    setGitPathForTest(gitPath);
    try {
      return fn();
    } finally {
      setGitPathForTest(realGit);
    }
  }

  test("remove share with unlanded commits preserves branch when rev-parse probe fails, and healthy control preserves it", () => {
    const realGit = findRealGit();
    // Healthy control: no probe failure -> unlanded branch stays.
    {
      const { xdg, project } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-probeok" });
      const opts = { dataDir: xdg };
      addMember(run.runDir, { name: "alice" }, opts);
      const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
      const keptSha = commitFile(ws.path as string, "work.txt", "alice work\n", "alice work");
      withGitPath(realGit, () => removeMemberWorkspace(run.runDir, "alice", opts));
      expect(branchTip(project, "run-probeok", "alice")).toBe(keptSha);
    }
    // Fault: the probe fails, but the branch (sole copy of unlanded work)
    // must still exist with the same tip. Removal may complete or throw io.
    {
      const { root, xdg, project } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-probefail" });
      const opts = { dataDir: xdg };
      addMember(run.runDir, { name: "alice" }, opts);
      const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
      const keptSha = commitFile(ws.path as string, "work.txt", "alice work\n", "alice work");
      const faultGit = failVerifyGit(root, realGit);
      let caught: unknown;
      try {
        withGitPath(faultGit, () => removeMemberWorkspace(run.runDir, "alice", opts));
      } catch (error) {
        caught = error;
      }
      if (caught !== undefined) {
        expect(caught).toBeInstanceOf(RunError);
        expect((caught as RunError).code).toBe("io");
      }
      expect(branchTip(project, "run-probefail", "alice")).toBe(keptSha);
    }
  });

  test("create share adopting crash-orphaned branch fails closed on probe fault without deleting branch; healthy control adopts", () => {
    const realGit = findRealGit();
    // Healthy control: branch-only crash orphan (no worktree, record path
    // absent) is adopted and commitsAhead counts the preserved commit.
    {
      const { xdg, project, head } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-adoptok" });
      const opts = { dataDir: xdg };
      addMember(run.runDir, { name: "alice" }, opts);
      const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-adoptok", "alice");
      mkdirSync(dirname(wsPath), { recursive: true });
      const branch = "teamwork/run-adoptok/alice";
      git(project, ["worktree", "add", "-q", "-b", branch, wsPath, "HEAD"]);
      const orphanSha = commitFile(wsPath, "orphan.txt", "orphan work\n", "orphan work");
      git(project, ["worktree", "remove", "--force", wsPath]);
      git(project, ["worktree", "prune"]);
      expect(getMember(run.runDir, "alice", opts).workspace.path).toBeUndefined();
      const adopted = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
      expect(adopted.path).toBe(wsPath);
      expect(adopted.branch).toBe(branch);
      expect(adopted.baseHead).toBe(head);
      expect(adopted.commitsAhead).toBe(1);
      expect(git(wsPath, ["rev-parse", "HEAD"])).toBe(orphanSha);
    }
    // Fault: probe says the branch is absent; create must fail closed with
    // io rather than worktree-add -b and delete the pre-existing branch.
    {
      const { root, xdg, project } = makeGitRepo();
      const run = createRun(project, { dataDir: xdg, runId: "run-adoptfail" });
      const opts = { dataDir: xdg };
      addMember(run.runDir, { name: "alice" }, opts);
      const wsPath = join(realpathSync(project), ".teamwork-workspaces", "run-adoptfail", "alice");
      mkdirSync(dirname(wsPath), { recursive: true });
      const branch = "teamwork/run-adoptfail/alice";
      git(project, ["worktree", "add", "-q", "-b", branch, wsPath, "HEAD"]);
      const orphanSha = commitFile(wsPath, "orphan.txt", "orphan work\n", "orphan work");
      git(project, ["worktree", "remove", "--force", wsPath]);
      git(project, ["worktree", "prune"]);
      expect(branchTip(project, "run-adoptfail", "alice")).toBe(orphanSha);
      const faultGit = failVerifyGit(root, realGit);
      const error = catchRunError(() =>
        withGitPath(faultGit, () => createMemberWorkspace(run.runDir, project, "alice", "share", opts)),
      );
      expect(error.code).toBe("io");
      expect(getMember(run.runDir, "alice", opts).workspace.path).toBeUndefined();
      expect(branchTip(project, "run-adoptfail", "alice")).toBe(orphanSha);
    }
  });
});

describe("#332 dirty workspaces are visible to refresh/land (no false landed)", () => {
  test("refresh surveys uncommitted work; land is false while dirty even at commitsAhead=0", () => {
    const { xdg, project } = makeGitRepo();
    const run = createRun(project, { dataDir: xdg, runId: "run-dirty332" });
    const opts = { dataDir: xdg };
    addMember(run.runDir, { name: "alice" }, opts);
    const ws = createMemberWorkspace(run.runDir, project, "alice", "share", opts);
    const wsPath = ws.path as string;

    // Untracked work only: commitsAhead stays 0, but the workspace is dirty
    // and landMemberWorkspace must NOT report landed=true.
    writeFileSync(join(wsPath, "uncommitted.txt"), "wip\n");
    const dirtyRefresh = refreshMemberWorkspace(run.runDir, "alice", opts);
    expect(dirtyRefresh.commitsAhead).toBe(0);
    expect(dirtyRefresh.dirty).toBe(true);
    expect(getMember(run.runDir, "alice", opts).workspace.dirty).toBe(true);
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 0 });

    // Commit the work: clean again, now unlanded by commit count.
    commitFile(wsPath, "uncommitted.txt", "wip\n", "alice wip");
    const cleanRefresh = refreshMemberWorkspace(run.runDir, "alice", opts);
    expect(cleanRefresh.commitsAhead).toBe(1);
    expect(cleanRefresh.dirty).toBe(false);
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });

    // A tracked modification re-dirties the workspace.
    writeFileSync(join(wsPath, "file.txt"), "edited\n");
    expect(refreshMemberWorkspace(run.runDir, "alice", opts).dirty).toBe(true);
    expect(landMemberWorkspace(run.runDir, "alice", opts).landed).toBe(false);

    // Coordinator-marked landed still loses to dirty work.
    git(wsPath, ["checkout", "-q", "--", "file.txt"]);
    markWorkspaceLanded(run.runDir, "alice", opts);
    writeFileSync(join(wsPath, "uncommitted.txt"), "wip2\n");
    expect(refreshMemberWorkspace(run.runDir, "alice", opts).dirty).toBe(true);
    expect(landMemberWorkspace(run.runDir, "alice", opts)).toEqual({ landed: false, commitsAhead: 1 });
  });
});

// ---------------------------------------------------------------------------
// Tier 3E-A (§3.5/Q7): pure stall detection + monitor alert gate (#187 #212 #245)
// Fixtures are literal MemberRecord/BoardMessage objects: detectStall is pure
// (no store), so names like the reserved "coordinator" are exercised as the
// role/name the registry would never store as a member name.
// ---------------------------------------------------------------------------

describe("Tier 3E-A detectStall (#187 #212 #245)", () => {
  const TS = "2026-01-01T00:00:00.000Z";

  function stallMember(patch: Partial<MemberRecord> & { name: string }): MemberRecord {
    return {
      role: "worker",
      parentMember: null,
      state: "waiting",
      sessionID: null,
      agent: null,
      model: null,
      workspace: { mode: "inherit" },
      channels: [],
      mentionsOnly: true,
      createdSeq: 0,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: TS,
      updatedAt: TS,
      ...patch,
    };
  }

  function stallPost(
    seq: number,
    from: string,
    text: string,
    mentions: string[] = [],
    kind: BoardMessage["kind"] = "message",
  ): BoardMessage {
    return { seq, from, text, mentions, channel: "main", channels: [], kind };
  }

  function coordinator(patch: Partial<MemberRecord> = {}): MemberRecord {
    return stallMember({ name: "coordinator", role: "coordinator", ...patch });
  }

  test("#187: coordinator waiting + workers waiting/stopped is STALLED (coordinator included), cause idle on an empty board", () => {
    const report = detectStall({
      members: [coordinator(), stallMember({ name: "alice" }), stallMember({ name: "bob", state: "stopped" })],
      board: [],
      doneSeq: null,
    });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("idle");
    expect(report.waitingOn).toEqual(["coordinator", "alice", "bob"]);
    expect(report.citeSeqs).toEqual([0]);
    expect(report.sinceSeq).toBe(0);
    expect(report.summary).toContain("idle");
    expect(report.summary).toContain("coordinator");
  });

  test("any watcher working is not stalled; cause/waitingOn are absent and cites are empty", () => {
    const report = detectStall({
      members: [coordinator(), stallMember({ name: "alice", state: "working" })],
      board: [],
      doneSeq: null,
    });
    expect(report.stalled).toBe(false);
    expect(report.cause).toBeUndefined();
    expect(report.waitingOn).toBeUndefined();
    expect(report.citeSeqs).toEqual([]);
    expect(report.sinceSeq).toBeNull();
    expect(report.summary).toContain("alice is working");
  });

  test("killed members are excluded from watchers; monitor-role members are excluded even when working/only-live", () => {
    const killedExcluded = detectStall({
      members: [
        coordinator(),
        stallMember({ name: "alice", state: "killed" }),
        stallMember({ name: "bob" }),
        stallMember({ name: "mon", role: "monitor", state: "working" }),
      ],
      board: [],
      doneSeq: null,
    });
    expect(killedExcluded.stalled).toBe(true);
    expect(killedExcluded.waitingOn).toEqual(["coordinator", "bob"]);

    const monitorWorkingIgnored = detectStall({
      members: [stallMember({ name: "alice" }), stallMember({ name: "mon", role: "monitor", state: "working" })],
      board: [],
      doneSeq: null,
    });
    expect(monitorWorkingIgnored.stalled).toBe(true);
    expect(monitorWorkingIgnored.waitingOn).toEqual(["alice"]);

    const onlyMonitorLive = detectStall({
      members: [
        stallMember({ name: "alice", state: "killed" }),
        stallMember({ name: "mon", role: "monitor", state: "working" }),
      ],
      board: [],
      doneSeq: null,
    });
    expect(onlyMonitorLive.stalled).toBe(false);
    expect(onlyMonitorLive.summary).toContain("no live non-monitor members");
  });

  test("error-state watchers still count toward a stall", () => {
    const report = detectStall({
      members: [coordinator(), stallMember({ name: "alice", state: "error" })],
      board: [],
      doneSeq: null,
    });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("idle");
    expect(report.waitingOn).toEqual(["coordinator", "alice"]);
  });

  test("finished (doneSeq at head) is not stalled; a post-done head re-evaluates as new work", () => {
    const members = [coordinator({ lastReadSeq: 2 }), stallMember({ name: "alice", lastReadSeq: 2 })];
    const board = [
      stallPost(1, "coordinator", "@alice task", ["alice"]),
      stallPost(2, "alice", "@coordinator ack", ["coordinator"]),
      stallPost(3, "coordinator", "[done] shipped", ["coordinator"], "done"),
    ];
    const finished = detectStall({ members, board, doneSeq: 3 });
    expect(finished.stalled).toBe(false);
    expect(finished.summary).toContain("finished at #3");

    const reopened = detectStall({
      members,
      board: [...board, stallPost(4, "coordinator", "@alice follow-up task", ["alice"])],
      doneSeq: 3,
    });
    expect(reopened.stalled).toBe(true);
    expect(reopened.cause).toBe("unanswered-mention");
    expect(reopened.waitingOn).toEqual(["alice"]);
    expect(reopened.citeSeqs).toEqual([4]);
    expect(reopened.sinceSeq).toBe(4);
  });

  test("unanswered-mention: @mention to a waiting watcher with no later post from them", () => {
    const report = detectStall({
      members: [coordinator({ lastReadSeq: 1 }), stallMember({ name: "alice" })],
      board: [stallPost(1, "coordinator", "@alice do the task", ["alice"])],
      doneSeq: null,
    });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("unanswered-mention");
    expect(report.waitingOn).toEqual(["alice"]);
    expect(report.citeSeqs).toEqual([1]);
    expect(report.sinceSeq).toBe(1);
    expect(report.summary).toContain("@alice");
  });

  test("unaddressed-result: newest post reaches no watcher while the coordinator's receipts lag", () => {
    const report = detectStall({
      members: [coordinator({ lastReadSeq: 1 }), stallMember({ name: "alice", lastReadSeq: 1 })],
      board: [
        stallPost(1, "coordinator", "@alice do the task", ["alice"]),
        stallPost(2, "alice", "result ready, files changed, no mentions here"),
      ],
      doneSeq: null,
    });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("unaddressed-result");
    expect(report.waitingOn).toEqual(["coordinator"]);
    expect(report.citeSeqs).toEqual([2]);
    expect(report.sinceSeq).toBe(2);
    expect(report.summary).toContain("coordinator");
  });

  test("chain: two watchers whose latest posts each address the other, neither posted since", () => {
    const report = detectStall({
      members: [coordinator({ lastReadSeq: 3 }), stallMember({ name: "alice" }), stallMember({ name: "bob" })],
      board: [
        stallPost(1, "coordinator", "@alice start", ["alice"]),
        stallPost(2, "alice", "@bob need your part first", ["bob"]),
        stallPost(3, "bob", "@alice waiting on your output", ["alice"]),
      ],
      doneSeq: null,
    });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("chain");
    expect(report.waitingOn).toEqual(["alice", "bob"]);
    expect(report.citeSeqs).toEqual([2, 3]);
    expect(report.sinceSeq).toBe(2);
  });

  test("monitor-authored alert posts are never stall evidence (summaries stay stable across ticks)", () => {
    const base = detectStall({
      members: [coordinator({ lastReadSeq: 1 }), stallMember({ name: "alice" })],
      board: [stallPost(1, "coordinator", "@alice do the task", ["alice"])],
      doneSeq: null,
    });
    const withAlert = detectStall({
      members: [coordinator({ lastReadSeq: 1 }), stallMember({ name: "alice" })],
      board: [
        stallPost(1, "coordinator", "@alice do the task", ["alice"]),
        stallPost(2, "monitor", "@alice [stall] stalled (unanswered-mention): @alice mentioned with no reply post #1", [
          "alice",
        ]),
      ],
      doneSeq: null,
    });
    expect(withAlert).toEqual(base);
  });

  test("options.now is accepted and ignored (identical report)", () => {
    const input = {
      members: [coordinator(), stallMember({ name: "alice" })],
      board: [stallPost(1, "coordinator", "@alice task", ["alice"])],
      doneSeq: null,
    };
    expect(detectStall(input, { now: "2030-01-01T00:00:00.000Z" })).toEqual(detectStall(input));
  });
});

describe("Tier 3E-A nextMonitorAlert (#212)", () => {
  const stalled: StallReport = { stalled: true, cause: "idle", waitingOn: ["alice"], citeSeqs: [1], sinceSeq: 1, summary: "s" };
  const notStalled: StallReport = { stalled: false, citeSeqs: [], sinceSeq: null, summary: "ok" };

  test("not stalls never alerts, whatever the counters", () => {
    expect(nextMonitorAlert({ report: notStalled, ticksSinceAlert: 99, alertsForStall: 0, changed: true })).toEqual({
      alert: false,
      reason: "not-stalled",
    });
  });

  test("changed alerts immediately and beats three-ticks; ticks>=3 re-alerts otherwise", () => {
    expect(nextMonitorAlert({ report: stalled, ticksSinceAlert: 0, alertsForStall: 1, changed: true })).toEqual({
      alert: true,
      reason: "changed",
    });
    expect(nextMonitorAlert({ report: stalled, ticksSinceAlert: 5, alertsForStall: 1, changed: true })).toEqual({
      alert: true,
      reason: "changed",
    });
    expect(nextMonitorAlert({ report: stalled, ticksSinceAlert: 3, alertsForStall: 2, changed: false })).toEqual({
      alert: true,
      reason: "three-ticks",
    });
  });

  test("below the tick threshold it waits; the 3-alert cap wins over changed and ticks", () => {
    expect(nextMonitorAlert({ report: stalled, ticksSinceAlert: 2, alertsForStall: 0, changed: false })).toEqual({
      alert: false,
      reason: "waiting-ticks",
    });
    expect(nextMonitorAlert({ report: stalled, ticksSinceAlert: 99, alertsForStall: 3, changed: true })).toEqual({
      alert: false,
      reason: "alert-cap",
    });
  });
});

describe("Tier 3E-A setWorkflowTier (#236 tier surface, R6)", () => {
  test("set, overwrite, clear-one, clear-last deletes the key; loadRun round-trips", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-tiers-set" });
    const opts = { dataDir: xdg };
    expect(loadRun(run.runDir, opts).workflowTiers).toBeUndefined();

    const lite: MemberModelRef = { id: "m-lite", providerID: "p1" };
    expect(setWorkflowTier(run.runDir, "flash_lite", lite, opts)).toEqual(lite);
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({ flash_lite: lite });

    const pro: MemberModelRef = { id: "m-pro", providerID: "p2", variant: "high" };
    expect(setWorkflowTier(run.runDir, "pro", pro, opts)).toEqual(pro);
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({ flash_lite: lite, pro });

    // Overwrite one tier in place.
    const lite2: MemberModelRef = { id: "m-lite-2", providerID: "p1", variant: "low" };
    expect(setWorkflowTier(run.runDir, "flash_lite", lite2, opts)).toEqual(lite2);
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({ flash_lite: lite2, pro });

    // Clear one: the other survives, return is null.
    expect(setWorkflowTier(run.runDir, "pro", null, opts)).toBeNull();
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({ flash_lite: lite2 });

    // Clear the last: the workflowTiers key is deleted from run.json entirely.
    expect(setWorkflowTier(run.runDir, "flash_lite", null, opts)).toBeNull();
    expect(loadRun(run.runDir, opts).workflowTiers).toBeUndefined();
    const raw = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as Record<string, unknown>;
    expect("workflowTiers" in raw).toBe(false);

    // Clearing an absent tier is a null no-op (key stays absent).
    expect(setWorkflowTier(run.runDir, "flash_lite", null, opts)).toBeNull();
    expect(loadRun(run.runDir, opts).workflowTiers).toBeUndefined();
  });

  test("tier shape and ref shape failures are invalid_member; nothing is written", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-tiers-bad" });
    const opts = { dataDir: xdg };
    const good: MemberModelRef = { id: "m", providerID: "p" };
    for (const badTier of ["", "Flash", "1flash", "-flash", "_flash", "flash lite", "flash!"]) {
      expectCode(() => setWorkflowTier(run.runDir, badTier, good, opts), "invalid_member");
    }
    const badRefs: unknown[] = [
      { id: "", providerID: "p" },
      { id: "m" },
      { providerID: "p" },
      { id: 7, providerID: "p" },
      { id: "m", providerID: "p", variant: "" },
      { id: "m", providerID: "p", variant: 3 },
      "m@p",
      42,
      ["m"],
    ];
    for (const badRef of badRefs) {
      expectCode(() => setWorkflowTier(run.runDir, "flash", badRef as MemberModelRef, opts), "invalid_member");
    }
    expect(loadRun(run.runDir, opts).workflowTiers).toBeUndefined();
  });

  test("unknown and corrupt runs propagate loadRun errors (not_found / invalid_json)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const good: MemberModelRef = { id: "m", providerID: "p" };
    expectCode(() => setWorkflowTier(resolveRunDir(project, "run-nope", opts), "flash", good, opts), "not_found");

    const run = createRun(project, { dataDir: xdg, runId: "run-tiers-corrupt" });
    const path = join(run.runDir, "run.json");
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    parsed["workflowTiers"] = 42;
    writeFileSync(path, `${JSON.stringify(parsed)}\n`);
    expectCode(() => setWorkflowTier(run.runDir, "flash", good, opts), "invalid_json");
    expectCode(() => setWorkflowTier(run.runDir, "flash", null, opts), "invalid_json");
  });
});
