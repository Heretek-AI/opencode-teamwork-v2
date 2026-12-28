import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasEmptyCatch, hasFocusedOrSkippedTest } from "../../scripts/lint.mjs";
import { isDirectRunPath, normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";
import * as core from "../../src/core/index.ts";
import { MAX_BOARD_TEXT_BYTES, MAX_CHANNEL_TOPIC_BYTES, MAX_GOAL_BYTES, MAX_PLAN_BYTES, MAX_REGISTRY_STRING_BYTES, RunError, VIEW_MAX_BYTES, addMember, appendBoardMessage, archiveChannel, assertModelAvailable, bindMemberSession, boardLockStatus, createChannel, createMemberWorkspace, createRun, detectStall, doneMessage, getMember, landMemberWorkspace, listMembers, listRuns, listRunsDetailed, loadMembers, loadRun, loadView, markMemberKilled, memberBySession, mentionsFromText, messagesFor, persistedJsonStringBytes, projectKeyForProjectDir, readBoard, reapOrphanRunDir, recoverStaleBoardLock, removeMemberWorkspace, repairBoard, repairMembers, repairRun, resolveRunDir, setDirectoryFsyncFailureHookForTest, setGitPathForTest, setOrphanReapAfterRenameHookForTest, setRunTitle, subscribeMember, undeliveredFor, unsubscribeMember, updateMember, validatePlan, validateView, wakesMember, writePlan, writeView } from "../../src/core/index.ts";
import type { BoardMessage, MemberRecord, Plan, RunErrorCode, ViewArtifact } from "../../src/core/index.ts";
import * as cli from "../../src/cli/index.ts";
import { main } from "../../src/cli/index.ts";
import type { CliIO } from "../../src/cli/index.ts";
import plugin from "../../src/plugin/index.ts";
import type { PluginContext, SetupCleanup, ToolDefinition, ToolEditor, ToolInputSchema, ToolResult } from "../../src/plugin/index.ts";
import { GIT_ID, GIT_LOCATION_ENV_VARS, cleanupTempRoots, commitFile, findRealGit, git, initRepo, makeGitRepo, makeRoot, rawGit, runCli, scrubbedEnv, setupPlugin, tempRoots, toolText, withXdg } from "./_helpers/core-fixtures.ts";

afterEach(cleanupTempRoots);

// Consolidated core-store suite: board/locks/run lifecycle/registry/limits/
// validation/repair/projectKey/view-plan and store-facing regressions.
// Chronological shards were folded here; duplicates removed and mapped in the
// consolidation report. Child-process mock.module scripts remain intact inside
// their tests.

const isolatedStoreXdg = mkdtempSync(join(tmpdir(), "teamwork-core-store-test-xdg-"));
const previousStoreXdg = process.env["XDG_DATA_HOME"];
process.env["XDG_DATA_HOME"] = isolatedStoreXdg;
afterAll(() => {
  if (previousStoreXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousStoreXdg;
  rmSync(isolatedStoreXdg, { recursive: true, force: true });
});



// ---------------------------------------------------------------------------
// #654 view/plan size gate bounded before pretty serialization
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-validation-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "my project_x");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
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

/** Iteratively built depth-N nest: no recursion in the fixture itself. */
function deepNested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: "x" };
  for (let index = 0; index < depth; index += 1) {
    value = { a: value };
  }
  return value;
}

interface Observed<T> {
  value: T | undefined;
  error: unknown;
  maxPrettyLength: number;
}

/**
 * Run `fn` with `JSON.stringify` wrapped to record the largest string it
 * materializes for a spaced (pretty) call. Timing/RSS assertions for the
 * no-materialization property are load-dependent; the length crossing the
 * `JSON.stringify(value, null, 2)` boundary is exact and deterministic.
 * Pre-fix, depth 5000 produces one ~50MB string (bounded, not an OOM);
 * post-fix the call must never be made above the byte cap.
 */
function observePrettyStringify<T>(fn: () => T): Observed<T> {
  const original = JSON.stringify as (value: unknown, replacer?: unknown, space?: unknown) => string | undefined;
  let maxPrettyLength = 0;
  const recording = (value: unknown, replacer?: unknown, space?: unknown): string | undefined => {
    const result = original(value, replacer, space);
    if (space !== undefined && typeof result === "string" && result.length > maxPrettyLength) {
      maxPrettyLength = result.length;
    }
    return result;
  };
  JSON.stringify = recording as typeof JSON.stringify;
  try {
    return { value: fn(), error: undefined, maxPrettyLength };
  } catch (error) {
    return { value: undefined, error, maxPrettyLength };
  } finally {
    JSON.stringify = original as typeof JSON.stringify;
  }
}

function writtenBytesFromMessage(message: string): number {
  const match = /\((?:written|serialized) (\d+) bytes\)$/.exec(message);
  if (match === null) throw new Error(`expected byte count in message: ${message}`);
  return Number(match[1]);
}

describe("view/plan size gate is bounded before pretty serialization (#654)", () => {
  // Depth 5000: compact form is ~30KB (under the 64KB cap) while the pretty
  // form the gate used to materialize first is ~50MB. Refusal must keep the
  // exact pre-existing code/message shape, without that materialization.
  test("deep-nested view refused by size gate without materializing the pretty string", () => {
    const view = validView();
    view["attention"] = [
      { id: "att-1", kind: "fyi", severity: "low", text: "started", extra: deepNested(5000) },
    ];

    const observed = observePrettyStringify(() => validateView(view));

    expect(observed.error).toBeInstanceOf(RunError);
    const error = observed.error as RunError;
    expect(error.code).toBe("invalid_view");
    expect(error.message).toMatch(/^view must be <64KB \(written \d+ bytes\)$/);
    expect(writtenBytesFromMessage(error.message)).toBeGreaterThan(VIEW_MAX_BYTES);
    // The no-materialization assertion: no spaced stringify above the cap.
    expect(observed.maxPrettyLength).toBeLessThanOrEqual(VIEW_MAX_BYTES);
  });

  test("deep-nested plan refused by size gate without materializing the pretty string", () => {
    const plan = validPlan();
    const threads = plan["threads"] as Array<Record<string, unknown>>;
    threads[0]!["tasks"] = deepNested(5000);

    const observed = observePrettyStringify(() => validatePlan(plan));

    expect(observed.error).toBeInstanceOf(RunError);
    const error = observed.error as RunError;
    expect(error.code).toBe("invalid_plan");
    expect(error.message).toMatch(/^plan must be at most 65536 bytes \(serialized \d+ bytes\)$/);
    expect(writtenBytesFromMessage(error.message)).toBeGreaterThan(MAX_PLAN_BYTES);
    expect(observed.maxPrettyLength).toBeLessThanOrEqual(MAX_PLAN_BYTES);
  });

  test("legit small view still validates and writes identical pretty bytes", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const view = validView();
    // Multibyte characters and JSON escapes exercise the byte accounting far
    // from the cap; written bytes must stay byte-identical to the pretty form.
    view["headline"] = "Café 🚀 \"store\"\nnext\tline";
    expect(validateView(view) as unknown).toEqual(view);
    const written = writeView(run.runDir, view, { dataDir: xdg });
    expect(written as unknown).toEqual(view);
    const file = join(run.runDir, "view.json");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(view, null, 2)}\n`);
    expect(loadView(run.runDir, { dataDir: xdg }) as unknown).toEqual(view);
  });
});
}

// ---------------------------------------------------------------------------
// #656 receipt cursor monotonicity + trailing-hyphen mentions
// ---------------------------------------------------------------------------
{
function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
}

describe("P3 #656 (A): lastReadSeq receipt cursor never regresses", () => {
  test("legit advance works; regressing and stale-equal writes are no-ops for the cursor", () => {
    const { runDir, opts } = makeRun("receipt-monotonic");
    addMember(runDir, { name: "alice" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice one" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice two" }, opts);
    expect(undeliveredFor(runDir, "alice", opts).map((m) => m.seq)).toEqual([1, 2]);

    // Legit advance to the head.
    expect(updateMember(runDir, "alice", { lastReadSeq: 2 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);

    // Regression to 0 must not resurrect seqs 1-2 (redelivery).
    expect(updateMember(runDir, "alice", { lastReadSeq: 0 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);

    // Stale intermediate and equal writes also leave the cursor put.
    expect(updateMember(runDir, "alice", { lastReadSeq: 1 }, opts).lastReadSeq).toBe(2);
    expect(updateMember(runDir, "alice", { lastReadSeq: 2 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);
  });

  test("a clamped cursor does not block sibling receipt fields in the same patch", () => {
    const { runDir, opts } = makeRun("receipt-clamp-siblings");
    addMember(runDir, { name: "alice" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice one" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice two" }, opts);
    updateMember(runDir, "alice", { lastReadSeq: 2 }, opts);

    // Plugin board_wait shape: cursor + parkedSinceSeq + state in one patch.
    // A stale cursor loses; parkedSinceSeq/state still apply.
    const parked = updateMember(
      runDir,
      "alice",
      { lastReadSeq: 0, parkedSinceSeq: 2, state: "working" },
      opts,
    );
    expect(parked.lastReadSeq).toBe(2);
    expect(parked.parkedSinceSeq).toBe(2);
    expect(parked.state).toBe("working");

    // parkedSinceSeq keeps its own set/clear semantics alongside a stale cursor.
    const cleared = updateMember(runDir, "alice", { lastReadSeq: 1, parkedSinceSeq: null }, opts);
    expect(cleared.lastReadSeq).toBe(2);
    expect(cleared.parkedSinceSeq).toBeNull();
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
  });
});

describe("P3 #656 (B): trailing-hyphen mentions are addressable", () => {
  test("mentionsFromText normalizes trailing hyphens; intact shard names unchanged", () => {
    expect(mentionsFromText("@alice- please check")).toEqual(["alice"]);
    expect(mentionsFromText("@alice-- please check")).toEqual(["alice"]);
    expect(mentionsFromText("@alice-1 please check")).toEqual(["alice-1"]);
    expect(mentionsFromText("@alice please check")).toEqual(["alice"]);
  });

  test("stored-mention path: a raw alice- candidate wakes alice and her shards, not alice2", () => {
    const stored = { from: "coordinator", text: "hi", mentions: ["alice-"] };
    expect(wakesMember(stored, "alice")).toBe(true);
    expect(wakesMember(stored, "alice-1")).toBe(true);
    expect(wakesMember(stored, "alice2")).toBe(false);
  });

  test("appended @alice- post persists an addressable mention and wakes the alice family", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-mention");
    addMember(runDir, { name: "alice" }, opts);
    addMember(runDir, { name: "alice-1" }, opts);
    addMember(runDir, { name: "alice2" }, opts);

    const posted = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@alice- please check" },
      opts,
    );
    expect(posted.mentions).toEqual(["alice"]);
    expect(messagesFor("alice", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice-1", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice2", runDir, 0, opts)).toEqual([]);
  });

  test("explicit alice- mention at write is normalized the same way", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-explicit");
    addMember(runDir, { name: "alice" }, opts);
    addMember(runDir, { name: "alice-1" }, opts);

    const posted = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "please check", mentions: ["alice-"] },
      opts,
    );
    expect(posted.mentions).toEqual(["alice"]);
    expect(messagesFor("alice", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice-1", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
  });

  test("a member literally named alice- stays registrable and still wakes", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-literal");
    expect(addMember(runDir, { name: "alice-" }, opts).name).toBe("alice-");
    // Wave 2 qualifier: @alice- woke a literal alice- member pre-fix; the
    // normalized alice candidate still reaches it via the prefix rule.
    expect(wakesMember({ from: "coordinator", text: "@alice- hi", mentions: [] }, "alice-")).toBe(true);
  });
});
}

// ---------------------------------------------------------------------------
// #516 view validator host SKILL contract
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-view-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "my project_x");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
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

describe("view validator host SKILL contract (#516)", () => {
  const acceptedVariants: Array<[string, (view: Record<string, unknown>) => void]> = [
    ["feedback_ack", (view) => (view["feedback_ack"] = { through_seq: 3, text: "Ack" })],
    [
      "now",
      (view) =>
        (view["now"] = { coordinator: "Reviewing work", "alpha-1": "Building store" }),
    ],
    ["missing reel", (view) => delete view["reel"]],
    [
      "canonical host SKILL shape (feedback_ack, no reel)",
      (view) => {
        delete view["reel"];
        view["feedback_ack"] = { through_seq: 3, text: "Switched to a kanban, as you asked." };
      },
    ],
    ["string reel frames", (view) => (view["reel"] = { frames: ["first", { seq: 3 }] })],
  ];

  for (const [name, mutate] of acceptedVariants) {
    test(`accepts host SKILL shape: ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const view = validView();
      mutate(view);
      expect(validateView(view) as unknown).toEqual(view);
      const written = writeView(run.runDir, view, { dataDir: xdg });
      expect(written as unknown).toEqual(view);
      const file = join(run.runDir, "view.json");
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toEqual(view);
      expect(existsSync(join(run.runDir, "view.json.tmp-1"))).toBe(false);
    });
  }

  const invalidFeedbackAcks: Array<[string, unknown]> = [
    ["non-object null", null],
    ["non-object array", []],
    ["non-object string", "ack"],
    ["missing through_seq", { text: "Ack" }],
    ["missing text", { through_seq: 3 }],
    ["extra key", { through_seq: 3, text: "Ack", extra: true }],
    ["negative through_seq", { through_seq: -1, text: "Ack" }],
    ["fractional through_seq", { through_seq: 1.5, text: "Ack" }],
    ["non-number through_seq", { through_seq: "3", text: "Ack" }],
    ["empty text", { through_seq: 3, text: "" }],
    ["whitespace text", { through_seq: 3, text: "   " }],
    ["non-string text", { through_seq: 3, text: 42 }],
  ];

  for (const [name, value] of invalidFeedbackAcks) {
    test(`invalid view refused: feedback_ack ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const view = validView();
      view["feedback_ack"] = value;
      expectCode(() => validateView(view), "invalid_view");
      expectCode(() => writeView(run.runDir, view, { dataDir: xdg }), "invalid_view");
      expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    });
  }

  const invalidNows: Array<[string, unknown]> = [
    ["non-object null", null],
    ["non-object array", []],
    ["non-object string", "ready"],
    ["empty object", {}],
    ["invalid member key with space", { "Bad Key": "Working" }],
    ["invalid member key traversal", { "../escape": "Working" }],
    ["invalid member key uppercase", { Coordinator: "Working" }],
    ["overlong member key", { ["a".repeat(33)]: "Working" }],
    ["non-string value", { coordinator: 42 }],
    ["empty value", { coordinator: "" }],
    ["whitespace value", { coordinator: "   " }],
  ];

  for (const [name, value] of invalidNows) {
    test(`invalid view refused: now ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const view = validView();
      view["now"] = value;
      expectCode(() => validateView(view), "invalid_view");
      expectCode(() => writeView(run.runDir, view, { dataDir: xdg }), "invalid_view");
      expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    });
  }

  const invalidReelMutations: Array<[string, (view: Record<string, unknown>) => void]> = [
    ["reel is not an object", (view) => (view["reel"] = ["frames"])],
    ["reel missing frames", (view) => (view["reel"] = {})],
    ["reel extra key", (view) => (view["reel"] = { frames: ["a", "b"], extra: true })],
    ["reel scalar frame", (view) => (view["reel"] = { frames: ["a", 42] })],
  ];

  for (const [name, mutate] of invalidReelMutations) {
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
});
}

// ---------------------------------------------------------------------------
// #720/#743/#768/#793 run publish, marker reap, symlink guard, lock ownership
// ---------------------------------------------------------------------------
{
const coreEntryPath = fileURLToPath(new URL("../../src/core/index.ts", import.meta.url));


function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-red-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function makeDeadPid(): number {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const pid = result.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ESRCH") return pid;
    }
  }
  throw new Error("could not obtain a proven-dead pid for create-owner marker");
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        out[`dir:${relPath}`] = "";
        walk(full, relPath);
      } else if (entry.isSymbolicLink()) {
        out[`link:${relPath}`] = readlinkSync(full);
      } else {
        out[`file:${relPath}`] = readFileSync(full, "utf8");
      }
    }
  };
  walk(root, "");
  return out;
}

describe("p2-core-store RED regression tests", () => {
  test(
    "cross-process saveWorkflowSessionDepth writers retain all 200 entries (#720)",
    async () => {
      const { root, xdg, project } = makeTemp();
      const workerPath = join(root, "depth-race-worker.ts");
      writeFileSync(
        workerPath,
        [
          "const [corePath, projectDir, prefix, countRaw, startAtRaw] = process.argv.slice(2);",
          "const core = await import(corePath);",
          "const count = Number(countRaw);",
          "const startAt = Number(startAtRaw);",
          "while (Date.now() < startAt) {}",
          "for (let i = 0; i < count; i += 1) {",
          "  core.saveWorkflowSessionDepth(projectDir, `${prefix}-${i}`, 1);",
          "}",
          "",
        ].join("\n"),
      );
      const count = 100;
      const startAt = Date.now() + 1000;
      const runWorker = (prefix: string) =>
        new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
          const child = spawn(
            process.execPath,
            [workerPath, coreEntryPath, project, prefix, String(count), String(startAt)],
            {
              env: { ...process.env, XDG_DATA_HOME: xdg },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          let stderr = "";
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderr += String(chunk);
          });
          child.once("error", (error) => {
            resolvePromise({ code: null, stderr: `${stderr}${String(error)}` });
          });
          child.once("close", (code) => {
            resolvePromise({ code, stderr });
          });
        });

      const results = await Promise.all([runWorker("w0"), runWorker("w1")]);
      for (const [index, result] of results.entries()) {
        expect(result.code, `worker ${index} stderr: ${result.stderr}`).toBe(0);
      }
      const loaded = core.loadWorkflowSessionDepths(project, { xdgDataHome: xdg });
      const keys = Object.keys(loaded);
      expect(keys.length).toBe(count * 2);
      for (let i = 0; i < count; i += 1) {
        expect(loaded[`w0-${i}`]).toBe(1);
        expect(loaded[`w1-${i}`]).toBe(1);
      }
    },
    60_000,
  );

  test("SIGKILL after run.json publish leaves no create-owner marker and reap preserves the run (#743)", () => {
    const { root, xdg, project } = makeTemp();
    const runId = "run-marker";
    const childPath = join(root, "child-crash.ts");
    writeFileSync(
      childPath,
      [
        'import { existsSync } from "node:fs";',
        'import { join } from "node:path";',
        `import { createRun, setDirectoryFsyncFailureHookForTest } from ${JSON.stringify(coreEntryPath)};`,
        "const [projectDir, dataDir, runId] = process.argv.slice(2);",
        "setDirectoryFsyncFailureHookForTest((dir) => {",
        '  if (existsSync(join(dir, "run.json"))) process.kill(process.pid, "SIGKILL");',
        "  return false;",
        "});",
        'createRun(projectDir, { dataDir, runId, goal: "g" });',
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath, project, xdg, runId], {
      encoding: "utf8",
    });
    expect(res.signal, `child stderr: ${res.stderr}`).toBe("SIGKILL");

    const storeRoot = join(xdg, "opencode", "teamwork");
    const keys = readdirSync(storeRoot);
    expect(keys.length).toBe(1);
    const runDir = join(storeRoot, keys[0]!, runId);
    const runJsonPath = join(runDir, "run.json");
    const boardPath = join(runDir, "board.jsonl");
    const membersPath = join(runDir, "members.json");
    expect(existsSync(runJsonPath)).toBe(true);
    expect(existsSync(boardPath)).toBe(true);
    expect(existsSync(membersPath)).toBe(true);
    // Once run.json is published the creator marker must already be gone:
    // a SIGKILL in the publish -> marker-unlink window otherwise leaves a
    // dead-pid marker on a published run (#743).
    expect(existsSync(join(runDir, "create-owner"))).toBe(false);

    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(runJsonPath);
    const reaped = core.reapOrphanRunDir(runDir, { dataDir: xdg });
    expect(reaped).toBe(false);
    expect(existsSync(runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("dead create-owner marker cannot reap published board and member history (#743)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "published-history", goal: "h", ...opts });
    core.addMember(run.runDir, { name: "alice" }, opts);
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice keep" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    expect(core.readBoard(run.runDir, 0, opts).length).toBe(1);
    expect(core.listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(
      join(run.runDir, "create-owner"),
      `${makeDeadPid()}:${"a".repeat(32)}`,
      { mode: 0o600 },
    );
    const reaped = core.reapOrphanRunDir(run.runDir, opts);
    expect(reaped).toBe(false);
    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("dead create-owner marker cannot reap members-only history beyond the coordinator (#743)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "published-members", goal: "m", ...opts });
    core.addMember(run.runDir, { name: "bob" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    expect(membersBefore).toContain('"bob"');
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(
      join(run.runDir, "create-owner"),
      `${makeDeadPid()}:${"b".repeat(32)}`,
      { mode: 0o600 },
    );
    const reaped = core.reapOrphanRunDir(run.runDir, opts);
    expect(reaped).toBe(false);
    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("symlinked opencode component fails closed before any workflow-depth read or write (#768)", () => {
    const { root, project } = makeTemp();
    const xdg = join(root, "xdg");
    mkdirSync(xdg, { recursive: true });
    const key = core.projectKeyForProjectDir(project);
    const targetRoot = join(xdg, "real-opencode");
    const keyDir = join(targetRoot, "teamwork", key);
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(
      join(keyDir, "workflow-depths.json"),
      `${JSON.stringify({ decoy: 1 }, null, 2)}\n`,
    );
    writeFileSync(
      join(keyDir, "workflow-depth-active.json"),
      `${JSON.stringify({ version: 1, active: ["decoy"] }, null, 2)}\n`,
    );
    symlinkSync("real-opencode", join(xdg, "opencode"), "dir");

    const before = snapshotTree(targetRoot);
    const opts = { xdgDataHome: xdg };
    const calls: Array<[string, () => unknown]> = [
      ["loadWorkflowSessionDepths", () => core.loadWorkflowSessionDepths(project, opts)],
      [
        "setWorkflowSessionDepthActive",
        () => core.setWorkflowSessionDepthActive(project, "sess-a", true, opts),
      ],
      [
        "saveWorkflowSessionDepths",
        () => core.saveWorkflowSessionDepths(project, { "sess-b": 2 }, opts),
      ],
      [
        "saveWorkflowSessionDepth",
        () => core.saveWorkflowSessionDepth(project, "sess-c", 3, opts),
      ],
    ];
    for (const [name, call] of calls) {
      const error = captureError(call);
      expect(error instanceof core.RunError, `${name}: expected RunError symlink`).toBe(true);
      expect((error as core.RunError).code, `${name}: expected code symlink`).toBe("symlink");
    }
    expect(snapshotTree(targetRoot)).toEqual(before);
  });

  test("symlinked teamwork component fails closed before any workflow-depth read or write (#768)", () => {
    const { root, project } = makeTemp();
    const xdg = join(root, "xdg");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const key = core.projectKeyForProjectDir(project);
    const targetRoot = join(xdg, "real-teamwork");
    const keyDir = join(targetRoot, key);
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(
      join(keyDir, "workflow-depths.json"),
      `${JSON.stringify({ decoy: 1 }, null, 2)}\n`,
    );
    writeFileSync(
      join(keyDir, "workflow-depth-active.json"),
      `${JSON.stringify({ version: 1, active: ["decoy"] }, null, 2)}\n`,
    );
    symlinkSync("../real-teamwork", join(xdg, "opencode", "teamwork"), "dir");

    const before = snapshotTree(targetRoot);
    const opts = { xdgDataHome: xdg };
    const calls: Array<[string, () => unknown]> = [
      ["loadWorkflowSessionDepths", () => core.loadWorkflowSessionDepths(project, opts)],
      [
        "setWorkflowSessionDepthActive",
        () => core.setWorkflowSessionDepthActive(project, "sess-a", true, opts),
      ],
      [
        "saveWorkflowSessionDepths",
        () => core.saveWorkflowSessionDepths(project, { "sess-b": 2 }, opts),
      ],
      [
        "saveWorkflowSessionDepth",
        () => core.saveWorkflowSessionDepth(project, "sess-c", 3, opts),
      ],
    ];
    for (const [name, call] of calls) {
      const error = captureError(call);
      expect(error instanceof core.RunError, `${name}: expected RunError symlink`).toBe(true);
      expect((error as core.RunError).code, `${name}: expected code symlink`).toBe("symlink");
    }
    expect(snapshotTree(targetRoot)).toEqual(before);
  });

  type BoardLockOwnershipHook = (
    lockPath: string,
    stage: "before-seq" | "before-write",
  ) => void;

  function runBoardLockReplacementTest(targetStage: "before-seq" | "before-write"): void {
    const setter = (core as unknown as Record<string, unknown>)[
      "setBoardLockOwnershipCheckHookForTest"
    ] as ((hook: BoardLockOwnershipHook | null) => void) | undefined;
    expect(typeof setter).toBe("function");
    if (typeof setter !== "function") return;

    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, {
      runId: `lock-replacement-${targetStage}`,
      goal: "lock ownership",
      ...opts,
    });
    const initial = core.appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "initial" },
      opts,
    );
    expect(initial.seq).toBe(1);

    const lockPath = join(run.runDir, "board.jsonl.lock");
    const asidePath = `${lockPath}.old`;
    const seenStages: Array<"before-seq" | "before-write"> = [];
    let replacements = 0;
    const hook: BoardLockOwnershipHook = (hookLockPath, stage) => {
      seenStages.push(stage);
      if (stage !== targetStage) return;
      replacements += 1;
      const existingToken = readFileSync(hookLockPath, "utf8");
      const hex = existingToken.endsWith("a".repeat(32)) ? "b".repeat(32) : "a".repeat(32);
      // Keep the old inode allocated via rename-aside and create a fresh
      // lock inode carrying a different valid token.
      renameSync(hookLockPath, asidePath);
      writeFileSync(hookLockPath, `${process.pid}:${hex}`, { mode: 0o600 });
    };

    try {
      setter(hook);
      const error = captureError(() =>
        core.appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "after lock replacement" },
          opts,
        ),
      );
      expect(replacements).toBe(1);
      expect(seenStages).toEqual(
        targetStage === "before-seq" ? ["before-seq"] : ["before-seq", "before-write"],
      );
      expect(error).toBeInstanceOf(core.RunError);
      expect((error as core.RunError).code).toBe("io");
      expect((error as core.RunError).message).toContain("board lock ownership lost");
      expect(core.readBoard(run.runDir, 0, opts).map((message) => message.seq)).toEqual([1]);
    } finally {
      setter(null);
      rmSync(lockPath, { force: true });
      rmSync(asidePath, { force: true });
    }
  }

  test("replaced board lock before seq allocation fails closed with io (#793)", () => {
    runBoardLockReplacementTest("before-seq");
  });

  test("replaced board lock before board write fails closed with io (#793)", () => {
    runBoardLockReplacementTest("before-write");
  });
});
}

// ---------------------------------------------------------------------------
// #744/#746/#747/#748/#750/#752/#753 store mutation gate, stall, UTF-8, caps
// ---------------------------------------------------------------------------
{
function makeTemp(): {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
} {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store-1-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): RunError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    const runError = error as RunError;
    expect(runError.code).toBe(code);
    return runError;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function attemptCode(fn: () => unknown): string {
  try {
    fn();
    return "ok";
  } catch (error) {
    if (error instanceof RunError) return error.code;
    return `unexpected:${String(error)}`;
  }
}

function legacyProjectKeyFromCanonical(canonical: string): string {
  const slugRaw = canonical
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const slug = (slugRaw === "" ? "project" : slugRaw).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${suffix}`;
}


function detectStallWithChannels(input: {
  members: MemberRecord[];
  board: BoardMessage[];
  doneSeq: number | null;
  channels?: readonly { name: string; archived?: boolean }[];
}) {
  return detectStall(input);
}

function seedRegistryForMutationGate(runDir: string, opts: { dataDir: string }): void {
  createChannel(runDir, { name: "ops" }, opts);
  createChannel(runDir, { name: "extra" }, opts);
  addMember(runDir, { name: "bob", channels: ["ops"] }, opts);
  addMember(runDir, { name: "victim" }, opts);
}

function mutateAttempts(runDir: string, opts: { dataDir: string }): Array<[string, string]> {
  const attempts: Array<[string, () => unknown]> = [
    ["addMember", () => addMember(runDir, { name: "carol" }, opts)],
    ["createChannel", () => createChannel(runDir, { name: "new-chan" }, opts)],
    ["bindMemberSession", () => bindMemberSession(runDir, "bob", "sess-1", undefined, opts)],
    ["updateMember", () => updateMember(runDir, "bob", { mentionsOnly: false }, opts)],
    ["markMemberKilled", () => markMemberKilled(runDir, "victim", opts)],
    ["subscribeMember", () => subscribeMember(runDir, "bob", "extra", opts)],
    ["unsubscribeMember", () => unsubscribeMember(runDir, "bob", "ops", opts)],
    ["archiveChannel", () => archiveChannel(runDir, "extra", opts)],
  ];
  return attempts.map(([name, call]) => [name, attemptCode(call)]);
}

describe("P3 core-store-1 regressions", () => {
  test("#744 member/channel mutators fail closed before mutating a corrupt run.json", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-corrupt-gate", ...opts });
    seedRegistryForMutationGate(run.runDir, opts);
    const membersPath = join(run.runDir, "members.json");
    const membersBefore = readFileSync(membersPath, "utf8");
    writeFileSync(join(run.runDir, "run.json"), "{broken");

    const outcomes = mutateAttempts(run.runDir, opts);
    expect(outcomes).toEqual([
      ["addMember", "invalid_json"],
      ["createChannel", "invalid_json"],
      ["bindMemberSession", "invalid_json"],
      ["updateMember", "invalid_json"],
      ["markMemberKilled", "invalid_json"],
      ["subscribeMember", "invalid_json"],
      ["unsubscribeMember", "invalid_json"],
      ["archiveChannel", "invalid_json"],
    ]);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    expectCode(() => loadRun(run.runDir, opts), "invalid_json");
    expectCode(() => readBoard(run.runDir, 0, opts), "invalid_json");
  });

  test("#744 member/channel mutators fail closed before mutating a missing-run.json run", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-missing-gate", ...opts });
    seedRegistryForMutationGate(run.runDir, opts);
    const membersPath = join(run.runDir, "members.json");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));

    const outcomes = mutateAttempts(run.runDir, opts);
    expect(outcomes).toEqual([
      ["addMember", "not_found"],
      ["createChannel", "not_found"],
      ["bindMemberSession", "not_found"],
      ["updateMember", "not_found"],
      ["markMemberKilled", "not_found"],
      ["subscribeMember", "not_found"],
      ["unsubscribeMember", "not_found"],
      ["archiveChannel", "not_found"],
    ]);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    expectCode(() => loadRun(run.runDir, opts), "not_found");
    expectCode(() => readBoard(run.runDir, 0, opts), "not_found");
  });

  test("#746 stray non-directory write-key entry is corrupt and does not hide a valid legacy run", () => {
    const { xdg, project, opts } = makeTemp();
    const canonical = realpathSync.native(project);
    const legacyKey = legacyProjectKeyFromCanonical(canonical);
    const legacyRunDir = join(xdg, "opencode", "teamwork", legacyKey, "run-legacy");
    mkdirSync(legacyRunDir, { recursive: true });
    writeFileSync(
      join(legacyRunDir, "run.json"),
      JSON.stringify({
        runId: "run-legacy",
        projectDir: canonical,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const writeKeyStore = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(canonical));
    mkdirSync(writeKeyStore, { recursive: true });
    const strayPath = join(writeKeyStore, "run-legacy");
    writeFileSync(strayPath, "stray file\n");

    const listing = listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-legacy"]);
    expect(listing.runs[0]?.runDir).toBe(legacyRunDir);
    const strayEntries = listing.corrupt.filter((entry) => entry.runDir === strayPath);
    expect(strayEntries).toHaveLength(1);
    expect(strayEntries[0]?.runId).toBe("run-legacy");
    expect(strayEntries[0]?.code).not.toBe("duplicate_store");
    expect(
      listing.corrupt.some((entry) => entry.runId === "run-legacy" && entry.code === "duplicate_store"),
    ).toBe(false);

    // The valid legacy run remains loadable and resolvable despite the stray file.
    expect(loadRun(legacyRunDir, opts).runId).toBe("run-legacy");
    expect(resolveRunDir(project, "run-legacy", opts)).toBe(legacyRunDir);
  });

  test("#747 detectStall does not report unknown @#channel post as unanswered-mention", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-ghost", ...opts });
    addMember(run.runDir, { name: "bob" }, opts);
    // Legacy board line (unknown @#channel posts are refused on the current
    // write path by #1112; detectStall still has to tolerate stored history).
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, from: "bob", text: "@#ghost anyone?" })}\n`,
    );
    expect(messagesFor("coordinator", run.runDir, 0, opts)).toEqual([]);

    const report = detectStall({
      members: listMembers(run.runDir, opts),
      board: readBoard(run.runDir, 0, opts),
      doneSeq: null,
    });
    const misclassified =
      report.cause === "unanswered-mention" && (report.waitingOn ?? []).includes("coordinator");
    expect(misclassified).toBe(false);
  });

  test("#747 detectStall does not treat archived @#channel posts as unanswered-mention", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-archived", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob", channels: ["ops"] }, opts);
    archiveChannel(run.runDir, "ops", opts);
    // Legacy stored line (archived @#channel posts are refused on write by #1112).
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, from: "bob", text: "@#ops anyone?", channel: "main" })}\n`,
    );
    expect(messagesFor("coordinator", run.runDir, 0, opts)).toEqual([]);
    expect(messagesFor("bob", run.runDir, 0, opts)).toEqual([]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const withoutChannels = detectStall({ members, board, doneSeq: null });
    const withChannels = detectStallWithChannels({ members, board, doneSeq: null, channels });
    const misclassified = [withoutChannels, withChannels].map(
      (report) =>
        report.cause === "unanswered-mention" &&
        (report.waitingOn ?? []).some((name) => name === "coordinator" || name === "bob"),
    );
    expect(misclassified).toEqual([false, false]);
  });

  test("#747 detectStall keeps valid open @#channel wake semantics for subscribed member", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-open-member", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob", channels: ["ops"] }, opts);
    const post = appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ops hi" }, opts);
    expect(messagesFor("bob", run.runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const report = detectStallWithChannels({ members, board, doneSeq: null, channels });
    expect(report.cause).toBe("unanswered-mention");
    expect(report.waitingOn ?? []).toContain("bob");
    expect(report.citeSeqs).toContain(post.seq);
  });

  test("#747 detectStall keeps standing-role all-channel wake semantics for coordinator", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-open-standing", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob" }, opts);
    const post = appendBoardMessage(run.runDir, { from: "bob", text: "@#ops all hands" }, opts);
    expect(messagesFor("coordinator", run.runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const report = detectStallWithChannels({ members, board, doneSeq: null, channels });
    expect(report.cause).toBe("unanswered-mention");
    expect(report.waitingOn ?? []).toContain("coordinator");
    expect(report.citeSeqs).toContain(post.seq);
  });

  test("#748 invalid UTF-8 board line fails closed and repairBoard quarantines byte-verbatim", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-utf8-board", ...opts });
    const raw = Buffer.concat([
      Buffer.from('{"seq":1,"from":"coordinator","text":"bad', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('","mentions":[],"channel":"main","channels":[],"kind":"message"}\n', "utf8"),
    ]);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, raw);

    expectCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "blocked by corrupt board" }, opts),
      "invalid_board_message",
    );

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(0);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairBoard did not quarantine the invalid board line");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(raw.toString("hex"));
    const boardAfter = readFileSync(boardPath);
    expect(boardAfter.includes(0xff)).toBe(false);
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);
  });

  test("#748 invalid UTF-8 inside run.json fails closed as invalid_json and repairRun quarantines byte-verbatim", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-utf8-json", ...opts });
    const runJsonPath = join(run.runDir, "run.json");
    const raw = Buffer.concat([
      Buffer.from('{"runId":"run-utf8-json","projectDir":', "utf8"),
      Buffer.from(JSON.stringify(realpathSync.native(project)), "utf8"),
      Buffer.from(',"createdAt":"2026-01-01T00:00:00.000Z","goal":"bad', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}\n', "utf8"),
    ]);
    writeFileSync(runJsonPath, raw);

    expectCode(() => loadRun(run.runDir, opts), "invalid_json");
    const repaired = repairRun(run.runDir, { projectDir: project }, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairRun did not quarantine invalid run.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(raw.toString("hex"));
    const reloaded = loadRun(run.runDir, opts);
    expect(reloaded.runId).toBe("run-utf8-json");
    expect(reloaded.projectDir).toBe(realpathSync.native(project));
    expect(reloaded.goal).toBeUndefined();
  });

  test(
    "#750 legacy v1 store from a linked worktree is visible from main and cannot be shadowed",
    () => {
      const { root, project, opts } = makeTemp();
      git(project, ["init", "-q", "-b", "main"]);
      git(project, ["config", "user.email", "t@example.com"]);
      git(project, ["config", "user.name", "T"]);
      writeFileSync(join(project, "a"), "a\n");
      git(project, ["add", "a"]);
      git(project, ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"]);
      const linked = join(root, "linked");
      git(project, ["worktree", "add", "-q", linked, "HEAD"]);

      const run = createRun(linked, { runId: "run-v1wt", ...opts });
      const canonicalLinked = realpathSync.native(linked);
      const legacyKey = legacyProjectKeyFromCanonical(canonicalLinked);
      const v1Store = join(opts.dataDir, "opencode", "teamwork", legacyKey);
      mkdirSync(v1Store, { recursive: true });
      const moved = join(v1Store, "run-v1wt");
      renameSync(run.runDir, moved);

      const fromMain = listRunsDetailed(project, opts);
      expect(fromMain.runs.map((entry) => entry.runId)).toContain("run-v1wt");
      expect(fromMain.runs.find((entry) => entry.runId === "run-v1wt")?.runDir).toBe(moved);
      expect(fromMain.corrupt).toEqual([]);
      expect(resolveRunDir(project, "run-v1wt", opts)).toBe(moved);
      expectCode(() => createRun(project, { runId: "run-v1wt", ...opts }), "already_exists");
      const writeRunDir = join(
        opts.dataDir,
        "opencode",
        "teamwork",
        projectKeyForProjectDir(realpathSync.native(project)),
        "run-v1wt",
      );
      expect(existsSync(writeRunDir)).toBe(false);

      const fromLinked = listRunsDetailed(linked, opts);
      expect(fromLinked.runs.map((entry) => entry.runId)).toContain("run-v1wt");
      expect(fromLinked.runs.find((entry) => entry.runId === "run-v1wt")?.runDir).toBe(moved);
    },
    30_000,
  );

  test("#752 board text cap measures persisted JSON-escaped bytes", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-board-escaped-cap", ...opts });
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "\u0001".repeat(MAX_BOARD_TEXT_BYTES) },
          opts,
        ),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: '"'.repeat(40000) }, opts),
      "invalid_board_message",
    );
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "\u0001".repeat(10923) },
          opts,
        ),
      "invalid_board_message",
    );
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    const plainAtCap = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "x".repeat(MAX_BOARD_TEXT_BYTES) },
      opts,
    );
    expect(plainAtCap.text.length).toBe(MAX_BOARD_TEXT_BYTES);
    const multibyteAtCap = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "é".repeat(MAX_BOARD_TEXT_BYTES / 2) },
      opts,
    );
    expect(multibyteAtCap.text.length).toBe(MAX_BOARD_TEXT_BYTES / 2);
    const boundary = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "\u0001".repeat(10922) },
      opts,
    );
    expect(boundary.text.length).toBe(10922);
    expect(readBoard(run.runDir, 0, opts).map((message) => message.seq)).toEqual([
      plainAtCap.seq,
      multibyteAtCap.seq,
      boundary.seq,
    ]);
  });

  test("#752 doneMessage cap measures persisted JSON-escaped bytes", () => {
    expectCode(
      () => doneMessage("\u0001".repeat(MAX_BOARD_TEXT_BYTES)),
      "invalid_board_message",
    );
    expectCode(
      () => doneMessage("\u0001".repeat(MAX_BOARD_TEXT_BYTES - "[done] ".length)),
      "invalid_board_message",
    );
    const plain = doneMessage("x".repeat(MAX_BOARD_TEXT_BYTES - "[done] ".length));
    expect(plain.text.length).toBe(MAX_BOARD_TEXT_BYTES);
    expect(plain.text.startsWith("[done] ")).toBe(true);
  });

  test("#752 run goal cap measures persisted JSON-escaped bytes in createRun and repairRun", () => {
    const { project, opts } = makeTemp();
    expectCode(
      () =>
        createRun(project, {
          runId: "run-goal-escaped",
          goal: "\u0001".repeat(MAX_GOAL_BYTES),
          ...opts,
        }),
      "invalid_input",
    );
    const plain = createRun(project, {
      runId: "run-goal-plain",
      goal: "g".repeat(MAX_GOAL_BYTES),
      ...opts,
    });
    expect(plain.goal?.length).toBe(MAX_GOAL_BYTES);

    const repairTarget = createRun(project, { runId: "run-goal-repair", ...opts });
    const runJsonPath = join(repairTarget.runDir, "run.json");
    writeFileSync(runJsonPath, "{broken");
    const brokenBytes = readFileSync(runJsonPath);
    expectCode(
      () =>
        repairRun(
          repairTarget.runDir,
          { projectDir: project, goal: "\u0001".repeat(MAX_GOAL_BYTES) },
          opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(runJsonPath).toString("hex")).toBe(brokenBytes.toString("hex"));
  });

  test("#752 member agent cap measures persisted JSON-escaped bytes on write and stored read", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-registry-agent", ...opts });
    expectCode(
      () => addMember(run.runDir, { name: "alice", agent: '"'.repeat(513) }, opts),
      "invalid_member",
    );
    expectCode(
      () =>
        addMember(
          run.runDir,
          { name: "control-agent", agent: "\u0001".repeat(MAX_REGISTRY_STRING_BYTES) },
          opts,
        ),
      "invalid_member",
    );
    const valid = addMember(run.runDir, { name: "alice", agent: '"'.repeat(512) }, opts);
    expect(valid.agent).toBe('"'.repeat(512));

    const membersPath = join(run.runDir, "members.json");
    const file = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<{ name: string; agent: string | null }>;
    };
    const alice = file.members.find((member) => member.name === "alice");
    if (alice === undefined) throw new Error("alice missing from members.json");
    alice.agent = '"'.repeat(513);
    const corruptedBytes = Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8");
    writeFileSync(membersPath, corruptedBytes);

    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
    const repaired = repairMembers(run.runDir, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairMembers did not quarantine corrupt members.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(corruptedBytes.toString("hex"));
    const healed = loadMembers(run.runDir, opts);
    expect(healed.members.map((member) => member.name)).toContain("coordinator");
    expect(healed.members.some((member) => member.name === "alice")).toBe(false);
  });

  test("#752 channel topic cap measures persisted JSON-escaped bytes on write and raw UTF-8 legacy read tolerance (#1118)", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-channel-topic-cap", ...opts });
    expectCode(
      () => createChannel(run.runDir, { name: "ops", topic: '"'.repeat(513) }, opts),
      "invalid_member",
    );
    expectCode(
      () =>
        createChannel(
          run.runDir,
          { name: "ops", topic: "\u0001".repeat(MAX_CHANNEL_TOPIC_BYTES) },
          opts,
        ),
      "invalid_member",
    );
    const valid = createChannel(run.runDir, { name: "ops", topic: '"'.repeat(512) }, opts);
    expect(valid.topic).toBe('"'.repeat(512));

    const membersPath = join(run.runDir, "members.json");
    const file = JSON.parse(readFileSync(membersPath, "utf8")) as {
      channels: Array<{ name: string; topic: string }>;
    };
    const ops = file.channels.find((channel) => channel.name === "ops");
    if (ops === undefined) throw new Error("ops channel missing from members.json");
    // #1118: legacy pre-#752 stored topics are bounded by raw UTF-8 bytes;
    // escaped payloads whose raw length fits the cap remain readable.
    const legacyTopic = '"'.repeat(513);
    expect(Buffer.byteLength(legacyTopic, "utf8")).toBeLessThanOrEqual(MAX_CHANNEL_TOPIC_BYTES);
    expect(persistedJsonStringBytes(legacyTopic)).toBeGreaterThan(MAX_CHANNEL_TOPIC_BYTES);
    ops.topic = legacyTopic;
    writeFileSync(membersPath, `${JSON.stringify(file, null, 2)}\n`);
    expect(
      loadMembers(run.runDir, opts).channels.find((channel) => channel.name === "ops")?.topic,
    ).toBe(legacyTopic);

    // Stored raw-oversized topics still fail closed and repair quarantines them.
    ops.topic = '"'.repeat(MAX_CHANNEL_TOPIC_BYTES + 1);
    const corruptedBytes = Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8");
    writeFileSync(membersPath, corruptedBytes);

    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
    const repaired = repairMembers(run.runDir, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairMembers did not quarantine corrupt members.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(corruptedBytes.toString("hex"));
    const healed = loadMembers(run.runDir, opts);
    expect(healed.channels.map((channel) => channel.name)).toContain("main");
    expect(healed.channels.some((channel) => channel.name === "ops")).toBe(false);
  });

  test("#753 repairRun heals a valid-JSON project_mismatch record with verbatim quarantine", () => {
    const { root, project, opts } = makeTemp();
    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    const canonicalOther = realpathSync.native(other);
    const canonicalProject = realpathSync.native(project);
    const run = createRun(project, { runId: "mismatch", ...opts });
    const runJsonPath = join(run.runDir, "run.json");
    const record = JSON.parse(readFileSync(runJsonPath, "utf8")) as Record<string, unknown>;
    record["projectDir"] = canonicalOther;
    const preRepairBytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    writeFileSync(runJsonPath, preRepairBytes);

    const before = listRunsDetailed(project, opts);
    expect(before.runs).toEqual([]);
    expect(before.corrupt.map((entry) => `${entry.runId}:${entry.code}`)).toEqual([
      "mismatch:project_mismatch",
    ]);

    const repaired = repairRun(run.runDir, { projectDir: project }, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairRun did not quarantine mismatched run.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(preRepairBytes.toString("hex"));

    const after = listRunsDetailed(project, opts);
    expect(after.corrupt).toEqual([]);
    expect(after.runs.map((entry) => entry.runId)).toEqual(["mismatch"]);
    expect(loadRun(run.runDir, opts).projectDir).toBe(canonicalProject);
    expect(repairRun(run.runDir, { projectDir: project }, opts)).toEqual({
      restored: false,
      quarantinePath: null,
    });

    const healthy = createRun(project, { runId: "healthy", ...opts });
    expect(repairRun(healthy.runDir, { projectDir: project }, opts)).toEqual({
      restored: false,
      quarantinePath: null,
    });
  });
});
}

// ---------------------------------------------------------------------------
// #707/#751/#755/#756/#757/#758/#794/#796 creator, whitespace, clocks, channels, fsync, view ints
// ---------------------------------------------------------------------------
{
const tempDirs: string[] = [];
const {
  RunError,
  addMember,
  appendBoardMessage,
  archiveChannel,
  createChannel,
  createRun,
  getMember,
  listMembers,
  loadMembers,
  loadRun,
  loadView,
  readBoard,
  repairBoard,
  repairRun,
  resolveRunDir,
  setDirectoryFsyncFailureHookForTest,
  updateMember,
  validateView,
  writeView,
} = core;

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface TestBase {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
}

function freshBase(label: string): TestBase {
  const root = mkdtempSync(join(tmpdir(), `teamwork-p3-core-store2-${label}-`));
  tempDirs.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function catchThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

function expectRunError(fn: () => unknown, code: RunErrorCode): InstanceType<typeof RunError> {
  const error = catchThrown(fn);
  expect(error).toBeInstanceOf(RunError);
  expect(error).not.toBeInstanceOf(RangeError);
  if (!(error instanceof RunError)) throw new Error("expected a RunError");
  expect(error.code).toBe(code);
  return error;
}

interface MembersDoc {
  version: number;
  members: Array<Record<string, unknown>>;
  channels: Array<Record<string, unknown>>;
}

function readMembersDoc(runDir: string): MembersDoc {
  const raw = JSON.parse(readFileSync(join(runDir, "members.json"), "utf8")) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("members.json is not an object");
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record["members"]) || !Array.isArray(record["channels"])) {
    throw new Error("members.json has an unexpected shape");
  }
  return {
    version: record["version"] as number,
    members: record["members"] as Array<Record<string, unknown>>,
    channels: record["channels"] as Array<Record<string, unknown>>,
  };
}

function writeMembersDoc(runDir: string, doc: MembersDoc): void {
  writeFileSync(join(runDir, "members.json"), `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

function cloneRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function channelNames(runDir: string, opts: { dataDir: string }): string[] {
  return loadMembers(runDir, opts).channels.map((channel) => channel.name);
}

function fakeContext(projectDir: string): { ctx: PluginContext; tools: ToolDefinition[] } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      hook: () => {},
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools };
}

function setupPluginTools(projectDir: string): ToolDefinition[] {
  const captured = fakeContext(projectDir);
  plugin.setup(captured.ctx);
  return captured.tools;
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

describe("#751 channel creator validation", () => {
  test("createChannel accepts registered member names with underscore and digit-leading creators and persists them", () => {
    const base = freshBase("751-valid-creators");
    const run = createRun(base.project, { runId: "run-creators", ...base.opts });
    addMember(run.runDir, { name: "parser_2" }, base.opts);
    addMember(run.runDir, { name: "2fa" }, base.opts);

    const ops = createChannel(run.runDir, { name: "ops", creator: "parser_2" }, base.opts);
    expect(ops.creator).toBe("parser_2");
    const qa = createChannel(run.runDir, { name: "qa", creator: "2fa" }, base.opts);
    expect(qa.creator).toBe("2fa");

    const loaded = loadMembers(run.runDir, base.opts);
    expect(loaded.channels.find((channel) => channel.name === "ops")?.creator).toBe("parser_2");
    expect(loaded.channels.find((channel) => channel.name === "qa")?.creator).toBe("2fa");
  });

  test("createChannel rejects non-member channel-shaped creator without persisting the channel", () => {
    const base = freshBase("751-nonmember-creator");
    const run = createRun(base.project, { runId: "run-ghost-creator", ...base.opts });
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    expectRunError(
      () => createChannel(run.runDir, { name: "qa", creator: "ghost-not-member" }, base.opts),
      "invalid_member",
    );
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
    expect(readFileSync(membersPath, "utf8")).toBe(before);
  });

  test("stored channel creator uses member-name rules: valid member loads and invalid name fails closed", () => {
    const base = freshBase("751-stored-creator");
    const validRun = createRun(base.project, { runId: "run-stored-valid", ...base.opts });
    addMember(validRun.runDir, { name: "parser_2" }, base.opts);
    const validDoc = readMembersDoc(validRun.runDir);
    validDoc.channels.push({ name: "ops", topic: "", creator: "parser_2", archived: false });
    writeMembersDoc(validRun.runDir, validDoc);
    expect(channelNames(validRun.runDir, base.opts)).toContain("ops");

    const invalidRun = createRun(base.project, { runId: "run-stored-invalid", ...base.opts });
    const invalidDoc = readMembersDoc(invalidRun.runDir);
    invalidDoc.channels.push({ name: "qa", topic: "", creator: "Bad Creator", archived: false });
    writeMembersDoc(invalidRun.runDir, invalidDoc);
    expectRunError(() => loadMembers(invalidRun.runDir, base.opts), "invalid_member");
  });
});

const boardLineOne = JSON.stringify({
  seq: 1,
  from: "coordinator",
  text: "one",
  mentions: [],
  channel: "main",
  channels: [],
  kind: "message",
});

describe("#755 trailing Unicode-whitespace board line", () => {
  test("trailing NBSP board line stays readable after appendBoardMessage without repair drops", () => {
    const base = freshBase("755-nbsp");
    const run = createRun(base.project, { runId: "run-nbsp", ...base.opts });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, `${boardLineOne}\n\u00a0`, "utf8");

    expect(readBoard(run.runDir, 0, base.opts).length).toBe(1);
    const appended = appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts);
    expect(appended.seq).toBe(2);
    expect(readBoard(run.runDir, 0, base.opts).length).toBe(2);
    const repaired = repairBoard(run.runDir, base.opts);
    expect(repaired.dropped).toBe(0);
    expect(repaired.quarantinePath).toBeNull();
  });

  test("other trailing Unicode whitespace lines remain appendable and readable", () => {
    for (const [index, suffix] of ["\u00a0", "\u2028", "\ufeff"].entries()) {
      const base = freshBase(`755-unicode-${index}`);
      const run = createRun(base.project, { runId: `run-unicode-${index}`, ...base.opts });
      const boardPath = join(run.runDir, "board.jsonl");
      writeFileSync(boardPath, `${boardLineOne}\n${suffix}`, "utf8");

      expect(readBoard(run.runDir, 0, base.opts).length).toBe(1);
      expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts).seq).toBe(2);
      expect(readBoard(run.runDir, 0, base.opts).length).toBe(2);
      expect(repairBoard(run.runDir, base.opts).dropped).toBe(0);
      expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "three" }, base.opts).seq).toBe(3);
      expect(readBoard(run.runDir, 0, base.opts).length).toBe(3);
    }
  });
});

describe("#756 resolveCreatedAt Invalid Date", () => {
  test("createRun, addMember, updateMember, and repairRun reject Invalid Date with invalid_input and no mutation", () => {
    const base = freshBase("756-invalid-date");
    const invalidRunId = "run-invalid-date";
    const invalidRunDir = resolveRunDir(base.project, invalidRunId, base.opts);
    expectRunError(
      () => createRun(base.project, { runId: invalidRunId, ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    expect(existsSync(invalidRunDir)).toBe(false);

    const run = createRun(base.project, { runId: "run-valid-date", ...base.opts });
    addMember(run.runDir, { name: "alice" }, base.opts);
    const membersPath = join(run.runDir, "members.json");
    const beforeAdd = readFileSync(membersPath, "utf8");
    expectRunError(
      () => addMember(run.runDir, { name: "bob" }, { ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    expect(listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const aliceBefore = getMember(run.runDir, "alice", base.opts);
    expectRunError(
      () => updateMember(run.runDir, "alice", { state: "working" }, { ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    const aliceAfter = getMember(run.runDir, "alice", base.opts);
    expect(aliceAfter.state).toBe(aliceBefore.state);
    expect(aliceAfter.updatedAt).toBe(aliceBefore.updatedAt);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const runJsonPath = join(run.runDir, "run.json");
    const beforeRepair = readFileSync(runJsonPath, "utf8");
    expectRunError(
      () =>
        repairRun(
          run.runDir,
          { projectDir: base.project, createdAt: new Date(NaN) },
          base.opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(runJsonPath, "utf8")).toBe(beforeRepair);
  });
});

describe("#757 stored channel validation", () => {
  test("createChannel rejects newline and C0 control characters in topic and does not persist", () => {
    const base = freshBase("757-topic-create");
    const run = createRun(base.project, { runId: "run-topic-create", ...base.opts });
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    const badTopics = ["line1\nline2", "line1\rline2", "line1\u0000line2", "line1\u007fline2"];
    for (const [index, topic] of badTopics.entries()) {
      expectRunError(
        () => createChannel(run.runDir, { name: `ops-topic-${index}`, topic }, base.opts),
        "invalid_member",
      );
    }
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
    expect(readFileSync(membersPath, "utf8")).toBe(before);
  });

  test("stored channel topic with newline or control characters fails loadMembers", () => {
    const base = freshBase("757-topic-stored");
    const run = createRun(base.project, { runId: "run-topic-stored", ...base.opts });
    const badTopics = ["line1\nline2", "line1\rline2", "line1\u0000line2", "line1\u007fline2"];
    for (const [index, topic] of badTopics.entries()) {
      const fresh = createRun(base.project, { runId: `run-topic-stored-${index}`, ...base.opts });
      const doc = readMembersDoc(fresh.runDir);
      doc.channels.push({
        name: `ops-stored-${index}`,
        topic,
        creator: "coordinator",
        archived: false,
      });
      writeMembersDoc(fresh.runDir, doc);
      expectRunError(() => loadMembers(fresh.runDir, base.opts), "invalid_member");
    }
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
  });

  test("stored reserved channels all/here fail loadMembers while default main remains accepted", () => {
    const base = freshBase("757-reserved-stored");
    const fresh = createRun(base.project, { runId: "run-default-main", ...base.opts });
    const loaded = loadMembers(fresh.runDir, base.opts);
    expect(loaded.channels.map((channel) => channel.name)).toEqual(["main"]);

    for (const reserved of ["all", "here"]) {
      const run = createRun(base.project, { runId: `run-reserved-${reserved}`, ...base.opts });
      const doc = readMembersDoc(run.runDir);
      doc.channels.push({ name: reserved, topic: "", creator: "coordinator", archived: false });
      writeMembersDoc(run.runDir, doc);
      expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
    }

    expect(loadMembers(fresh.runDir, base.opts).channels.map((channel) => channel.name)).toEqual(["main"]);
  });
});

describe("#758 RunError.published on createRun rollback", () => {
  test("intermediate directory fsync failure after rollback reports published=false and removes the run dir", () => {
    const base = freshBase("758-rollback");
    const runId = "run-pub";
    const runDir = resolveRunDir(base.project, runId, base.opts);
    try {
      setDirectoryFsyncFailureHookForTest(
        (dir) => dir === runDir && existsSync(join(dir, "board.jsonl")) && !existsSync(join(dir, "run.json")),
      );
      const error = expectRunError(
        () => createRun(base.project, { runId, ...base.opts }),
        "io",
      );
      expect(error.published).toBe(false);
      expect(existsSync(runDir)).toBe(false);
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
  });

  test("final run.json directory fsync failure reports published=true and preserves the run", () => {
    const base = freshBase("758-published");
    const runId = "run-published";
    const runDir = resolveRunDir(base.project, runId, base.opts);
    try {
      setDirectoryFsyncFailureHookForTest(
        (dir) => dir === runDir && existsSync(join(dir, "run.json")),
      );
      const error = expectRunError(
        () => createRun(base.project, { runId, ...base.opts }),
        "io",
      );
      expect(error.published).toBe(true);
      expect(existsSync(runDir)).toBe(true);
      expect(existsSync(join(runDir, "run.json"))).toBe(true);
      expect(loadRun(runDir, base.opts).runId).toBe(runId);
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
  });
});

function baseView(asOfSeq: number): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: asOfSeq,
    updated_at: "2026-12-25T00:00:00.000Z",
    headline: "headline",
    phase: { label: "phase", index: 0, total: 1 },
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    goal: "goal",
    running_summary: "summary",
    threads: [{ id: "t1" }],
  };
}

describe("#707 view safe integers", () => {
  test("validateView and writeView reject unsafe-integer as_of_seq and through_seq without writing view.json", () => {
    const base = freshBase("707-invalid-fresh");
    const run = createRun(base.project, { runId: "run-view-invalid", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    const unsafeAsOf = { ...baseView(1), as_of_seq: 1e100 };
    const unsafeAck = {
      ...baseView(1),
      feedback_ack: { through_seq: 1e100, text: "ack" },
    };

    expectRunError(() => validateView(unsafeAsOf), "invalid_view");
    expectRunError(() => writeView(run.runDir, unsafeAsOf, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);
    expectRunError(() => validateView(unsafeAck), "invalid_view");
    expectRunError(() => writeView(run.runDir, unsafeAck, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);
    expect(loadView(run.runDir, base.opts)).toBeUndefined();

    expect(writeView(run.runDir, baseView(5), base.opts).as_of_seq).toBe(5);
    expect(loadView(run.runDir, base.opts)?.as_of_seq).toBe(5);
    expect(writeView(run.runDir, baseView(6), base.opts).as_of_seq).toBe(6);
  });

  test("rejected unsafe view does not overwrite a stored normal view or wedge it", () => {
    const base = freshBase("707-no-overwrite");
    const run = createRun(base.project, { runId: "run-view-stored", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    writeView(run.runDir, baseView(5), base.opts);
    const storedBytes = readFileSync(viewPath, "utf8");

    expectRunError(
      () => writeView(run.runDir, { ...baseView(1), as_of_seq: 1e100 }, base.opts),
      "invalid_view",
    );
    expect(readFileSync(viewPath, "utf8")).toBe(storedBytes);
    expect(loadView(run.runDir, base.opts)?.as_of_seq).toBe(5);

    expectRunError(
      () =>
        writeView(
          run.runDir,
          { ...baseView(1), feedback_ack: { through_seq: 1e100, text: "ack" } },
          base.opts,
        ),
      "invalid_view",
    );
    expect(readFileSync(viewPath, "utf8")).toBe(storedBytes);
    expect(writeView(run.runDir, baseView(6), base.opts).as_of_seq).toBe(6);
  });

  test("plugin view_write schema bounds as_of_seq and feedback_ack.through_seq to MAX_SAFE_INTEGER", () => {
    const base = freshBase("707-schema");
    const tools = setupPluginTools(base.project);
    const viewWrite = toolByName(tools, "view_write");
    const viewSchema = viewWrite.input.properties["view"];
    expect(viewSchema).toBeDefined();
    if (!viewSchema) throw new Error("view schema missing");
    const viewProperties = viewSchema.properties;
    expect(viewProperties).toBeDefined();
    if (!viewProperties) throw new Error("view schema properties missing");
    expect(viewProperties["as_of_seq"]?.maximum).toBe(9007199254740991);
    const feedbackSchema = viewProperties["feedback_ack"] as ToolInputSchema | undefined;
    expect(feedbackSchema?.properties?.["through_seq"]?.maximum).toBe(9007199254740991);
  });

  test("plugin view_write execute rejects unsafe as_of_seq with ERROR content and writes no view.json", async () => {
    const base = freshBase("707-plugin-execute");
    const tools = setupPluginTools(base.project);
    const createdResult = await toolByName(tools, "run_create").execute({ goal: "view guard" });
    const createdText = resultText(createdResult);
    expect(createdText.startsWith("ERROR:")).toBe(false);
    const created = JSON.parse(createdText) as Record<string, unknown>;
    if (typeof created["runId"] !== "string" || typeof created["path"] !== "string") {
      throw new Error("run_create response missing runId/path");
    }
    const runId = created["runId"];
    const runDir = created["path"];
    const viewPath = join(runDir, "view.json");

    const result = await toolByName(tools, "view_write").execute(
      { runId, view: { ...baseView(1), as_of_seq: 1e100 } },
      { agent: "narrator" },
    );
    const text = resultText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text.includes("invalid_view") || text.includes("as_of_seq")).toBe(true);
    expect(existsSync(viewPath)).toBe(false);
  });
});

describe("#794 members.json parser guards", () => {
  test("stored reserved member name all with worker role fails closed", () => {
    const base = freshBase("794-reserved-all");
    const run = createRun(base.project, { runId: "run-reserved-all", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const coordinator = doc.members.find((member) => member["name"] === "coordinator");
    if (!coordinator) throw new Error("default coordinator member missing");
    const reserved = cloneRecord(coordinator);
    reserved["name"] = "all";
    reserved["role"] = "worker";
    doc.members.push(reserved);
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("stored coordinator with worker role fails closed while trusted coordinator/role coordinator loads", () => {
    const base = freshBase("794-reserved-coordinator");
    const trustedRun = createRun(base.project, { runId: "run-trusted-coordinator", ...base.opts });
    const trusted = loadMembers(trustedRun.runDir, base.opts).members.find(
      (member) => member.name === "coordinator",
    );
    expect(trusted?.role).toBe("coordinator");

    const run = createRun(base.project, { runId: "run-coordinator-worker", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const coordinator = doc.members.find((member) => member["name"] === "coordinator");
    if (!coordinator) throw new Error("default coordinator member missing");
    coordinator["role"] = "worker";
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("duplicate stored member names fail closed", () => {
    const base = freshBase("794-duplicate-member");
    const run = createRun(base.project, { runId: "run-dup-member", ...base.opts });
    addMember(run.runDir, { name: "alice" }, base.opts);
    const doc = readMembersDoc(run.runDir);
    const alice = doc.members.find((member) => member["name"] === "alice");
    if (!alice) throw new Error("alice member missing");
    doc.members.push(cloneRecord(alice));
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("duplicate stored channel names fail closed", () => {
    const base = freshBase("794-duplicate-channel");
    const run = createRun(base.project, { runId: "run-dup-channel", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const main = doc.channels.find((channel) => channel["name"] === "main");
    if (!main) throw new Error("default main channel missing");
    doc.channels.push(cloneRecord(main));
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });
});

describe("#796 archived-channel refusal on addMember/updateMember", () => {
  test("addMember and updateMember refuse archived channels without partial mutation", () => {
    const base = freshBase("796-archived");
    const run = createRun(base.project, { runId: "run-archived", ...base.opts });
    createChannel(run.runDir, { name: "ops" }, base.opts);
    addMember(run.runDir, { name: "alice" }, base.opts);
    archiveChannel(run.runDir, "ops", base.opts);
    const membersPath = join(run.runDir, "members.json");

    const beforeAdd = readFileSync(membersPath, "utf8");
    expectRunError(
      () => addMember(run.runDir, { name: "bob", channels: ["ops"] }, base.opts),
      "invalid_member",
    );
    expect(listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const aliceBefore = getMember(run.runDir, "alice", base.opts);
    const beforeUpdate = readFileSync(membersPath, "utf8");
    expectRunError(
      () => updateMember(run.runDir, "alice", { channels: ["ops"] }, base.opts),
      "invalid_member",
    );
    const aliceAfter = getMember(run.runDir, "alice", base.opts);
    expect(aliceAfter.channels).toEqual([]);
    expect(aliceAfter.channels).toEqual(aliceBefore.channels);
    expect(aliceAfter.updatedAt).toBe(aliceBefore.updatedAt);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeUpdate);
  });
});
}

// ---------------------------------------------------------------------------
// #840/#864/#865/#866/#867/#868/#869 title cap, symlink probe, orphan guard, locks, stall, UTF-8 tail
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-wave2-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function expectCode(fn: () => unknown, code: core.RunErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(core.RunError);
    expect((error as core.RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function makeDeadPid(): number {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const pid = result.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ESRCH") return pid;
    }
  }
  throw new Error("could not obtain a proven-dead pid");
}

function legacyProjectKey(projectDir: string): string {
  const canonical = realpathSync.native(projectDir);
  const slug = canonical
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const base = (slug === "" ? "project" : slug).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${base}-${suffix}`;
}

describe("Wave P2 core-store regressions", () => {
  test("#840 setRunTitle caps persisted JSON-escaped title bytes at MAX_GOAL_BYTES", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "run-title-cap", ...opts });

    const quoted = '"'.repeat(40_000);
    expect(core.persistedJsonStringBytes(quoted)).toBeGreaterThan(core.MAX_GOAL_BYTES);
    expectCode(() => core.setRunTitle(run.runDir, quoted, opts), "invalid_input");
    expect(core.loadRun(run.runDir, opts).title).toBeUndefined();

    const atCap = "t".repeat(core.MAX_GOAL_BYTES);
    expect(core.setRunTitle(run.runDir, atCap, opts)).toBe(atCap);
    expect(core.loadRun(run.runDir, opts).title).toBe(atCap);

    const escapedAtCap = '"'.repeat(core.MAX_GOAL_BYTES / 2);
    expect(core.persistedJsonStringBytes(escapedAtCap)).toBe(core.MAX_GOAL_BYTES);
    expect(core.setRunTitle(run.runDir, escapedAtCap, opts)).toBe(escapedAtCap);

    const overCap = "t".repeat(core.MAX_GOAL_BYTES + 1);
    expectCode(() => core.setRunTitle(run.runDir, overCap, opts), "invalid_input");
    const escapedOverCap = '"'.repeat(core.MAX_GOAL_BYTES / 2 + 1);
    expectCode(() => core.setRunTitle(run.runDir, escapedOverCap, opts), "invalid_input");
    expect(core.loadRun(run.runDir, opts).title).toBe(escapedAtCap);
  });

  test("#864 resolveRunDir refuses symlinked legacy store keys before existence probes", () => {
    const { root, xdg, project } = makeTemp();
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(xdg, "opencode", "teamwork"), { recursive: true });
    symlinkSync(outside, join(xdg, "opencode", "teamwork", legacyProjectKey(project)));

    expectCode(() => core.resolveRunDir(project, "nonexistent-run", { dataDir: xdg }), "symlink");
    mkdirSync(join(outside, "existing-run"));
    expectCode(() => core.resolveRunDir(project, "existing-run", { dataDir: xdg }), "symlink");
  });

  test("#865 orphan history guard preserves quarantine files, custom channels, and mutated coordinator state", () => {
    const { root, xdg } = makeTemp();
    const opts = { dataDir: xdg };
    const deadPid = makeDeadPid();

    const p1 = join(root, "p1");
    mkdirSync(p1);
    const r1 = core.createRun(p1, { runId: "r-q", ...opts });
    const quarantineName = "board.jsonl.quarantine-123-abcdef012345.log";
    writeFileSync(join(r1.runDir, quarantineName), '{"seq":1}\n');
    rmSync(join(r1.runDir, "run.json"));
    writeFileSync(join(r1.runDir, "create-owner"), `${deadPid}:${"a".repeat(32)}`);
    expect(core.reapOrphanRunDir(r1.runDir, opts)).toBe(false);
    expect(existsSync(r1.runDir)).toBe(true);
    expect(readFileSync(join(r1.runDir, quarantineName), "utf8")).toBe('{"seq":1}\n');

    const p2 = join(root, "p2");
    mkdirSync(p2);
    const r2 = core.createRun(p2, { runId: "r-ch", ...opts });
    core.createChannel(r2.runDir, { name: "design", topic: "arch" }, opts);
    const membersBefore2 = readFileSync(join(r2.runDir, "members.json"), "utf8");
    rmSync(join(r2.runDir, "run.json"));
    writeFileSync(join(r2.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
    expect(core.reapOrphanRunDir(r2.runDir, opts)).toBe(false);
    expect(existsSync(r2.runDir)).toBe(true);
    expect(readFileSync(join(r2.runDir, "members.json"), "utf8")).toBe(membersBefore2);

    const p3 = join(root, "p3");
    mkdirSync(p3);
    const r3 = core.createRun(p3, { runId: "r-co", ...opts });
    core.updateMember(r3.runDir, "coordinator", { state: "working", lastReadSeq: 5 }, opts);
    const membersBefore3 = readFileSync(join(r3.runDir, "members.json"), "utf8");
    rmSync(join(r3.runDir, "run.json"));
    writeFileSync(join(r3.runDir, "create-owner"), `${deadPid}:${"c".repeat(32)}`);
    expect(core.reapOrphanRunDir(r3.runDir, opts)).toBe(false);
    expect(existsSync(r3.runDir)).toBe(true);
    expect(readFileSync(join(r3.runDir, "members.json"), "utf8")).toBe(membersBefore3);

    const p4 = join(root, "p4");
    mkdirSync(p4);
    const r4 = core.createRun(p4, { runId: "r-fresh", ...opts });
    rmSync(join(r4.runDir, "run.json"));
    writeFileSync(join(r4.runDir, "create-owner"), `${deadPid}:${"d".repeat(32)}`);
    expect(core.reapOrphanRunDir(r4.runDir, opts)).toBe(true);
    expect(existsSync(r4.runDir)).toBe(false);
  });

  test(
    "#866 orphan reap refuses live or unproven board locks and still reaps a stale lock",
    async () => {
      const { xdg, project } = makeTemp();
      const opts = { dataDir: xdg };
      const deadPid = makeDeadPid();

      const child = Bun.spawn(["sleep", "5"]);
      try {
        const rLive = core.createRun(project, { runId: "r-live-lock", ...opts });
        rmSync(join(rLive.runDir, "run.json"));
        writeFileSync(join(rLive.runDir, "create-owner"), `${deadPid}:${"a".repeat(32)}`);
        writeFileSync(
          join(rLive.runDir, "board.jsonl.lock"),
          `${child.pid}:0123456789abcdef0123456789abcdef`,
        );
        expect(core.boardLockStatus(rLive.runDir, opts).state).toBe("live");
        expect(core.reapOrphanRunDir(rLive.runDir, opts)).toBe(false);
        expect(lstatSync(rLive.runDir).isDirectory()).toBe(true);
      } finally {
        child.kill();
        await child.exited;
      }

      const rUnknown = core.createRun(project, { runId: "r-unknown-lock", ...opts });
      rmSync(join(rUnknown.runDir, "run.json"));
      writeFileSync(join(rUnknown.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
      writeFileSync(join(rUnknown.runDir, "board.jsonl.lock"), "not-a-lock-token");
      expect(core.boardLockStatus(rUnknown.runDir, opts).state).toBe("unknown");
      expect(core.reapOrphanRunDir(rUnknown.runDir, opts)).toBe(false);
      expect(lstatSync(rUnknown.runDir).isDirectory()).toBe(true);

      const rOversized = core.createRun(project, { runId: "r-oversized-lock", ...opts });
      rmSync(join(rOversized.runDir, "run.json"));
      writeFileSync(join(rOversized.runDir, "create-owner"), `${deadPid}:${"c".repeat(32)}`);
      writeFileSync(join(rOversized.runDir, "board.jsonl.lock"), `999999:${"a".repeat(100_000)}`);
      expect(core.boardLockStatus(rOversized.runDir, opts).state).toBe("unknown");
      expect(core.reapOrphanRunDir(rOversized.runDir, opts)).toBe(false);
      expect(lstatSync(rOversized.runDir).isDirectory()).toBe(true);

      const rStale = core.createRun(project, { runId: "r-stale-lock", ...opts });
      rmSync(join(rStale.runDir, "run.json"));
      writeFileSync(join(rStale.runDir, "create-owner"), `${deadPid}:${"d".repeat(32)}`);
      writeFileSync(
        join(rStale.runDir, "board.jsonl.lock"),
        `${deadPid}:0123456789abcdef0123456789abcdef`,
      );
      expect(core.boardLockStatus(rStale.runDir, opts).state).toBe("stale");
      expect(core.reapOrphanRunDir(rStale.runDir, opts)).toBe(true);
      expect(existsSync(rStale.runDir)).toBe(false);
    },
    15_000,
  );

  test("#867 readBoard tolerates an invalid-UTF-8 torn tail after valid messages and agrees with append", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-utf8-tail", ...opts });
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "hello" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, Buffer.concat([readFileSync(boardPath), Buffer.from([0xff, 0xfe])]));

    expect(core.readBoard(run.runDir, 0, opts).map((message) => message.text)).toEqual(["hello"]);
    const appended = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts);
    expect(appended.seq).toBe(2);
    expect(core.readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:hello",
      "2:after",
    ]);

    const garbage = core.createRun(project, { runId: "r-utf8-garbage", ...opts });
    writeFileSync(join(garbage.runDir, "board.jsonl"), Buffer.from([0xff, 0xfe]));
    expectCode(() => core.readBoard(garbage.runDir, 0, opts), "invalid_board_message");
  });

  test("#868 detectStall ignores trailing monitor posts for [done] detection and idle citation", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-done-monitor", ...opts });
    const members = core.listMembers(run.runDir, opts);
    const report = core.detectStall({
      members,
      board: [
        {
          seq: 1,
          from: "coordinator",
          text: "[done] ok",
          mentions: ["coordinator"],
          channel: "main",
          channels: [],
          kind: "done",
        },
        {
          seq: 2,
          from: "monitor",
          text: "[stall] alert",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        },
      ],
      doneSeq: 1,
    });
    expect(report.stalled).toBe(false);
    expect(report.cause).toBeUndefined();
    expect(report.citeSeqs).toEqual([]);
    expect(report.summary).toContain("finished at #1");

    const monitorOnly = core.detectStall({
      members,
      board: [
        {
          seq: 2,
          from: "monitor",
          text: "[stall] alert",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        },
      ],
      doneSeq: null,
    });
    expect(monitorOnly.stalled).toBe(true);
    expect(monitorOnly.cause).toBe("idle");
    expect(monitorOnly.citeSeqs).toEqual([0]);
  });

  test("#869 readLockSnapshot bounds lock-file size so oversized locks report unknown", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-lock-cap", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    writeFileSync(lockPath, `999999:${"a".repeat(100_000)}`);
    const status = core.boardLockStatus(run.runDir, opts);
    expect(status.state).toBe("unknown");
    expect(status.ownerPid).toBeNull();

    const deadPid = makeDeadPid();
    writeFileSync(lockPath, `${deadPid}:deadbeef`);
    const valid = core.boardLockStatus(run.runDir, opts);
    expect(valid.state).toBe("stale");
    expect(valid.ownerPid).toBe(deadPid);
  });
});
}

// ---------------------------------------------------------------------------
// #844/#845/#860/#870/#871/#872/#873/#874/#875/#884/#888 safe ints, C1, artifact codes, run record, post-publish, stall
// ---------------------------------------------------------------------------
{
const {
  MAX_GOAL_BYTES,
  RunError,
  addMember,
  bindMemberSession,
  channelsFromText,
  createChannel,
  createRun,
  detectStall,
  getMember,
  isAllChannelMember,
  listMembers,
  loadMembers,
  loadPlan,
  loadRun,
  loadView,
  markMemberKilled,
  readBoard,
  setRunTitle,
  setWorkflowTier,
  updateMember,
  validateView,
  wakesMember,
  writePlan,
  writeView,
} = core;


interface TestBase {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
}

function makeBase(label: string): TestBase {
  const root = mkdtempSync(join(tmpdir(), `teamwork-p3-core-store-${label}-`));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function expectCode(
  fn: () => unknown,
  code: RunErrorCode,
): InstanceType<typeof RunError> {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    if (!(error instanceof RunError)) throw new Error("expected RunError");
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function baseView(asOfSeq = 0): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: asOfSeq,
    updated_at: "2026-12-26T00:00:00.000Z",
    headline: "headline",
    phase: { label: "build", index: 1, total: 3 },
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    goal: "goal",
    running_summary: "summary",
    threads: [{ id: "thread-1" }],
  };
}

function basePlan(): Record<string, unknown> {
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

function pluginTools(projectDir: string): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      hook: () => {},
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  plugin.setup(ctx);
  return tools;
}

interface PluginHostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface PluginRuntimeFixture {
  tools: ToolDefinition[];
  calls: PluginHostCall[];
  cleanup: SetupCleanup;
}

let pluginSessionSeq = 0;

function pluginRuntime(
  projectDir: string,
  options: {
    assistantReply?: string;
    defaultModel?: { id: string; providerID: string };
    variants?: string[];
  } = {},
): PluginRuntimeFixture {
  const tools: ToolDefinition[] = [];
  const calls: PluginHostCall[] = [];
  const record = (api: "session" | "model", method: string, arg: unknown): void => {
    calls.push({ api, method, arg });
  };
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async (arg?: unknown) => {
      record("session", "create", arg);
      pluginSessionSeq += 1;
      return { id: `ses_p3cs_${pluginSessionSeq}` };
    },
    prompt: async (arg?: unknown) => {
      record("session", "prompt", arg);
      return { id: "msg_p3cs" };
    },
    wait: async (arg?: unknown) => {
      record("session", "wait", arg);
      return {};
    },
    get: async (arg?: unknown) => {
      record("session", "get", arg);
      const input = typeof arg === "object" && arg !== null ? (arg as Record<string, unknown>) : {};
      return {
        id: typeof input["sessionID"] === "string" ? input["sessionID"] : "",
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      record("session", "context", arg);
      return [{ role: "assistant", content: options.assistantReply ?? "{}" }];
    },
    interrupt: async (arg?: unknown) => {
      record("session", "interrupt", arg);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      record("session", "remove", arg);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("session", "switchModel", arg);
      return {};
    },
  };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return {
        data: [
          {
            id: "m",
            providerID: "p",
            variants: options.variants ?? ["fast", "high"],
          },
        ],
      };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: options.defaultModel ?? { id: "m", providerID: "p" } };
    },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      hook: () => {},
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, calls, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function captureIO(extra: CliIO): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra },
    out,
    err,
  };
}

function readRecord(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not an object`);
  }
  return parsed as Record<string, unknown>;
}

function writeRecord(path: string, record: Record<string, unknown>): void {
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

describe("#844 view phase safe integers and schema bounds", () => {
  test("validateView/writeView reject unsafe phase index/total and accept safe boundary", () => {
    const base = makeBase("844-core");
    const run = createRun(base.project, { runId: "run-844", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    const unsafe = Number.MAX_SAFE_INTEGER + 1;

    const unsafeBoth = {
      ...baseView(1),
      phase: { label: "build", index: unsafe, total: unsafe },
    };
    expectCode(() => validateView(unsafeBoth), "invalid_view");
    expectCode(() => writeView(run.runDir, unsafeBoth, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);

    const unsafeTotal = {
      ...baseView(1),
      phase: { label: "build", index: 1, total: 1e100 },
    };
    expectCode(() => validateView(unsafeTotal), "invalid_view");
    expectCode(() => writeView(run.runDir, unsafeTotal, base.opts), "invalid_view");

    const unsafeIndex = {
      ...baseView(1),
      phase: { label: "build", index: 1e100, total: 1e100 },
    };
    expectCode(() => validateView(unsafeIndex), "invalid_view");
    expectCode(() => writeView(run.runDir, unsafeIndex, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);

    const atBoundary = {
      ...baseView(2),
      phase: { label: "build", index: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER },
    };
    const written = writeView(run.runDir, atBoundary, base.opts);
    expect(written.phase).toEqual({
      label: "build",
      index: Number.MAX_SAFE_INTEGER,
      total: Number.MAX_SAFE_INTEGER,
    });
    expect(loadView(run.runDir, base.opts)?.phase).toEqual(written.phase);

    const indexBeyondTotal = {
      ...baseView(3),
      phase: { label: "build", index: 4, total: 3 },
    };
    expectCode(() => validateView(indexBeyondTotal), "invalid_view");
  });

  test("plugin view_write schema bounds phase.index and phase.total to MAX_SAFE_INTEGER", () => {
    const base = makeBase("844-schema");
    const tools = pluginTools(base.project);
    const viewWrite = tools.find((tool) => tool.name === "view_write");
    if (!viewWrite) throw new Error("view_write tool missing");
    const viewSchema = viewWrite.input.properties["view"];
    if (!viewSchema) throw new Error("view schema missing");
    const phaseSchema = viewSchema.properties?.["phase"] as ToolInputSchema | undefined;
    expect(phaseSchema?.properties?.["index"]?.maximum).toBe(9007199254740991);
    expect(phaseSchema?.properties?.["total"]?.maximum).toBe(9007199254740991);
  });
});

describe("#845 member seq/counter safe integers", () => {
  test("addMember/updateMember reject unsafe counters; safe boundary accepted", () => {
    const base = makeBase("845-write");
    const run = createRun(base.project, { runId: "run-845", ...base.opts });
    const membersPath = join(run.runDir, "members.json");
    const beforeAdd = readFileSync(membersPath, "utf8");
    const unsafe = Number.MAX_SAFE_INTEGER + 1;

    expectCode(
      () => addMember(run.runDir, { name: "seqbob", createdSeq: unsafe }, base.opts),
      "invalid_member",
    );
    expectCode(
      () => addMember(run.runDir, { name: "seqbob", createdSeq: 1e20 }, base.opts),
      "invalid_member",
    );
    expect(listMembers(run.runDir, base.opts).some((member) => member.name === "seqbob")).toBe(false);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const bob = addMember(
      run.runDir,
      { name: "seqbob", createdSeq: Number.MAX_SAFE_INTEGER },
      base.opts,
    );
    expect(bob.createdSeq).toBe(Number.MAX_SAFE_INTEGER);
    expect(getMember(run.runDir, "seqbob", base.opts).createdSeq).toBe(Number.MAX_SAFE_INTEGER);

    const beforeUpdate = readFileSync(membersPath, "utf8");
    for (const patch of [
      { lastReadSeq: unsafe },
      { lastPostSeq: 1e20 },
      { parkedSinceSeq: unsafe },
    ]) {
      expectCode(
        () => updateMember(run.runDir, "seqbob", patch, base.opts),
        "invalid_member",
      );
    }
    expect(getMember(run.runDir, "seqbob", base.opts).lastReadSeq).toBe(0);
    expect(getMember(run.runDir, "seqbob", base.opts).lastPostSeq).toBeNull();
    expect(getMember(run.runDir, "seqbob", base.opts).parkedSinceSeq).toBeNull();
    expect(readFileSync(membersPath, "utf8")).toBe(beforeUpdate);

    const updated = updateMember(
      run.runDir,
      "seqbob",
      {
        lastReadSeq: Number.MAX_SAFE_INTEGER,
        lastPostSeq: Number.MAX_SAFE_INTEGER,
        parkedSinceSeq: Number.MAX_SAFE_INTEGER,
      },
      base.opts,
    );
    expect(updated.lastReadSeq).toBe(Number.MAX_SAFE_INTEGER);
    expect(updated.lastPostSeq).toBe(Number.MAX_SAFE_INTEGER);
    expect(updated.parkedSinceSeq).toBe(Number.MAX_SAFE_INTEGER);
  });

  test("stored members.json unsafe createdSeq/commitsAhead fails loadMembers", () => {
    const base = makeBase("845-stored");
    const unsafe = Number.MAX_SAFE_INTEGER + 1;

    const seqRun = createRun(base.project, { runId: "run-845-seq", ...base.opts });
    addMember(seqRun.runDir, { name: "seqbob" }, base.opts);
    const seqDoc = readRecord(join(seqRun.runDir, "members.json"));
    const seqMembers = seqDoc["members"] as Array<Record<string, unknown>>;
    const seqBob = seqMembers.find((member) => member["name"] === "seqbob");
    if (!seqBob) throw new Error("seqbob missing");
    seqBob["createdSeq"] = unsafe;
    writeRecord(join(seqRun.runDir, "members.json"), seqDoc);
    expectCode(() => loadMembers(seqRun.runDir, base.opts), "invalid_member");

    const commitRun = createRun(base.project, { runId: "run-845-commit", ...base.opts });
    addMember(commitRun.runDir, { name: "commitbob" }, base.opts);
    const commitDoc = readRecord(join(commitRun.runDir, "members.json"));
    const commitMembers = commitDoc["members"] as Array<Record<string, unknown>>;
    const commitBob = commitMembers.find((member) => member["name"] === "commitbob");
    if (!commitBob) throw new Error("commitbob missing");
    commitBob["workspace"] = { mode: "inherit", commitsAhead: 1e20 };
    writeRecord(join(commitRun.runDir, "members.json"), commitDoc);
    expectCode(() => loadMembers(commitRun.runDir, base.opts), "invalid_member");
  });
});

describe("#860 C1 control characters in persisted model specs", () => {
  test("parseTierModelSpec rejects C1 NEL/CSI in every model field while valid refs pass", () => {
    const { parseTierModelSpec } = cli;
    expect(parseTierModelSpec("prov/model\u0085").ok).toBe(false);
    expect(parseTierModelSpec("prov/model\u009b").ok).toBe(false);
    expect(parseTierModelSpec("pr\u0085ov/model").ok).toBe(false);
    expect(parseTierModelSpec("prov/model#var\u009b").ok).toBe(false);
    expect(parseTierModelSpec("prov/model\u007f").ok).toBe(false);
    expect(parseTierModelSpec("prov/model\u0000").ok).toBe(false);

    expect(parseTierModelSpec("prov/model")).toEqual({
      ok: true,
      ref: { id: "model", providerID: "prov" },
    });
    expect(parseTierModelSpec("magpie/group/muse-ember#high")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" },
    });
  });

  test("CLI tiers and core model refs reject C1 characters without persisting; valid refs persist", async () => {
    const base = makeBase("860-persist");
    const run = createRun(base.project, { runId: "run-860", ...base.opts });
    const runPath = join(run.runDir, "run.json");
    const membersPath = join(run.runDir, "members.json");
    const runBefore = readFileSync(runPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    const env = { ...process.env, XDG_DATA_HOME: base.xdg };

    for (const spec of ["prov/model\u009bx", "prov/model\u0085x"]) {
      const captured = captureIO({ env, projectDir: base.project });
      const code = await cli.main(
        ["tiers", run.runId, "t1", spec],
        captured.io,
      );
      expect(code).toBe(2);
      expect(captured.out).toEqual([]);
      expect(captured.err[0]).toStartWith("ERROR:");
      expect(captured.err.join("\n")).toContain("control characters");
    }
    expect(readFileSync(runPath, "utf8")).toBe(runBefore);

    for (const ref of [
      { id: "model\u0085", providerID: "prov" },
      { id: "model\u009b", providerID: "prov" },
      { id: "model", providerID: "pro\u0085v" },
    ]) {
      expectCode(
        () => setWorkflowTier(run.runDir, "t1", ref, base.opts),
        "invalid_member",
      );
    }
    expect(readFileSync(runPath, "utf8")).toBe(runBefore);

    for (const model of [
      { id: "model\u0085", providerID: "prov" },
      { id: "model", providerID: "prov", variant: "high\u009b" },
    ]) {
      expectCode(
        () => addMember(run.runDir, { name: "c1member", model }, base.opts),
        "invalid_member",
      );
    }
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);

    const storedTierRun = createRun(base.project, { runId: "run-860-stored-tier", ...base.opts });
    const storedTierDoc = readRecord(join(storedTierRun.runDir, "run.json"));
    storedTierDoc["workflowTiers"] = { t1: { id: "model\u0085", providerID: "prov" } };
    writeRecord(join(storedTierRun.runDir, "run.json"), storedTierDoc);
    expectCode(() => loadRun(storedTierRun.runDir, base.opts), "invalid_json");

    const storedMemberRun = createRun(base.project, { runId: "run-860-stored-member", ...base.opts });
    addMember(storedMemberRun.runDir, { name: "c1stored" }, base.opts);
    const storedMemberDoc = readRecord(join(storedMemberRun.runDir, "members.json"));
    const storedMembers = storedMemberDoc["members"] as Array<Record<string, unknown>>;
    const storedMember = storedMembers.find((member) => member["name"] === "c1stored");
    if (!storedMember) throw new Error("c1stored missing");
    storedMember["model"] = { id: "model\u009b", providerID: "prov" };
    writeRecord(join(storedMemberRun.runDir, "members.json"), storedMemberDoc);
    expectCode(() => loadMembers(storedMemberRun.runDir, base.opts), "invalid_member");

    const okCaptured = captureIO({ env, projectDir: base.project });
    expect(
      await cli.main(["tiers", run.runId, "t2", "prov/model#fast"], okCaptured.io),
    ).toBe(0);
    expect(okCaptured.out).toEqual(["t2=prov/model#fast"]);
    expect(loadRun(run.runDir, base.opts).workflowTiers?.["t2"]).toEqual({
      id: "model",
      providerID: "prov",
      variant: "fast",
    });
    expect(setWorkflowTier(run.runDir, "t3", { id: "model", providerID: "prov" }, base.opts)).toEqual({
      id: "model",
      providerID: "prov",
    });
    const added = addMember(
      run.runDir,
      { name: "validmember", model: { id: "model", providerID: "prov" } },
      base.opts,
    );
    expect(added.model).toEqual({ id: "model", providerID: "prov" });
  });
});

describe("#860 plugin C1 control-character rejection", () => {
  test("swarm_model rejects C1 id/providerID/variant for coordinator-self and bound targets with zero host calls", async () => {
    const base = makeBase("860-plugin-model");
    const run = createRun(base.project, { runId: "run-860-plugin-model", goal: "c1" });
    addMember(run.runDir, { name: "alice" });
    bindMemberSession(run.runDir, "alice", "ses_bound_860", "worker");
    const runtime = pluginRuntime(base.project);
    try {
      const cases: Array<{ label: string; target?: string; model: Record<string, unknown> }> = [
        { label: "self id", model: { id: "model\u009b", providerID: "prov" } },
        { label: "self providerID", model: { id: "model", providerID: "pr\u0085ov" } },
        { label: "self variant", model: { id: "model", providerID: "prov", variant: "var\u009b" } },
        { label: "bound id", target: "alice", model: { id: "model\u0085", providerID: "prov" } },
        { label: "bound providerID", target: "alice", model: { id: "model", providerID: "prov\u009b" } },
        { label: "bound variant", target: "alice", model: { id: "model", providerID: "prov", variant: "fast\u0085" } },
      ];
      for (const entry of cases) {
        runtime.calls.length = 0;
        const result = await toolByName(runtime.tools, "swarm_model").execute(
          {
            runId: run.runId,
            ...(entry.target !== undefined ? { name: entry.target } : {}),
            model: entry.model,
          },
          { agent: "coordinator", sessionID: "ses_coord_860_model" },
        );
        const text = resultText(result);
        expect(text, entry.label).toStartWith("ERROR:");
        expect(text, entry.label).toContain("must not contain control characters");
        expect(runtime.calls, entry.label).toEqual([]);
      }
      expect(getMember(run.runDir, "alice").model).toBeNull();

      runtime.calls.length = 0;
      const benignModel = { id: "modèle-λ", providerID: "pröv", variant: "fast" };
      const benign = await toolByName(runtime.tools, "swarm_model").execute(
        { runId: run.runId, model: benignModel },
        { agent: "coordinator", sessionID: "ses_coord_860_model" },
      );
      const benignText = resultText(benign);
      expect(benignText.startsWith("ERROR:")).toBe(false);
      expect(JSON.parse(benignText)).toEqual({
        switched: "coordinator-self",
        model: benignModel,
      });
      expect(
        runtime.calls
          .filter((call) => call.api === "session" && call.method === "switchModel")
          .map((call) => call.arg),
      ).toEqual([{ sessionID: "ses_coord_860_model", model: benignModel }]);
    } finally {
      runtime.cleanup();
    }
  });

  test("swarm_add rejects C1 model refs at preflight with no session.create or core mutation", async () => {
    const base = makeBase("860-plugin-add");
    const run = createRun(base.project, { runId: "run-860-plugin-add", goal: "c1" });
    const runtime = pluginRuntime(base.project);
    try {
      const cases: Array<{ label: string; memberName: string; field: string; model: Record<string, unknown> }> = [
        { label: "id", memberName: "c1id", field: "id", model: { id: "model\u009b", providerID: "prov" } },
        { label: "providerID", memberName: "c1prov", field: "providerID", model: { id: "model", providerID: "pr\u0085ov" } },
        { label: "variant", memberName: "c1var", field: "variant", model: { id: "model", providerID: "prov", variant: "hi\u009b" } },
      ];
      for (const entry of cases) {
        runtime.calls.length = 0;
        const result = await toolByName(runtime.tools, "swarm_add").execute(
          {
            runId: run.runId,
            name: entry.memberName,
            brief: "do the task",
            model: entry.model,
          },
          { agent: "coordinator", sessionID: "ses_coord_860_add" },
        );
        const text = resultText(result);
        expect(text, entry.label).toStartWith("ERROR: model.");
        expect(text, entry.label).toContain(`model.${entry.field} must not contain control characters`);
        expect(text, entry.label).not.toContain("addMember step failed");
        expect(runtime.calls, entry.label).toEqual([]);
        expect(
          loadMembers(run.runDir).members.some((member) => member.name === entry.memberName),
        ).toBe(false);
      }

      runtime.calls.length = 0;
      const benignModel = { id: "modèle-λ", providerID: "pröv" };
      const benign = await toolByName(runtime.tools, "swarm_add").execute(
        {
          runId: run.runId,
          name: "unicode-worker",
          brief: "do the task",
          model: benignModel,
        },
        { agent: "coordinator", sessionID: "ses_coord_860_add" },
      );
      expect(resultText(benign).startsWith("ERROR:")).toBe(false);
      const createCall = runtime.calls.find(
        (call) => call.api === "session" && call.method === "create",
      );
      expect(createCall).toBeDefined();
      expect(createCall?.arg).toMatchObject({ model: benignModel });
      expect(getMember(run.runDir, "unicode-worker").model).toEqual(benignModel);
    } finally {
      runtime.cleanup();
    }
  });

  test("workflow_run rejects C1 model refs and stored C1 tiers before session.create; benign Unicode model accepted", async () => {
    const base = makeBase("860-plugin-workflow");
    const run = createRun(base.project, { runId: "run-860-plugin-workflow", goal: "c1" });
    const runtime = pluginRuntime(base.project, { assistantReply: "{}" });
    try {
      const cases: Array<{ label: string; model: Record<string, unknown> }> = [
        { label: "id", model: { id: "model\u009b", providerID: "prov" } },
        { label: "providerID", model: { id: "model", providerID: "pr\u0085ov" } },
        { label: "variant", model: { id: "model", providerID: "prov", variant: "fast\u009b" } },
      ];
      for (const entry of cases) {
        runtime.calls.length = 0;
        const script = JSON.stringify({
          steps: [
            {
              agent: {
                prompt: "p",
                schema: { type: "object" },
                opts: { model: entry.model },
              },
            },
          ],
        });
        const result = await toolByName(runtime.tools, "workflow_run").execute(
          { description: `c1-${entry.label}`, script, runId: run.runId },
          { agent: "coordinator", sessionID: "ses_coord_860_wf" },
        );
        const parsed = JSON.parse(resultText(result)) as Record<string, unknown>;
        expect(parsed["status"], entry.label).toBe("failed");
        const error = parsed["error"] as Record<string, unknown> | undefined;
        expect(error?.["name"], entry.label).toBe("WorkflowError");
        expect(String(error?.["message"]), entry.label).toContain("control characters");
        expect(
          runtime.calls.filter((call) => call.api === "session" && call.method === "create"),
          entry.label,
        ).toEqual([]);
      }

      const tierNameScript = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "p",
              schema: { type: "object" },
              opts: { model: "fast\u009b" },
            },
          },
        ],
      });
      runtime.calls.length = 0;
      const tierNameResult = await toolByName(runtime.tools, "workflow_run").execute(
        { description: "c1-tier-name", script: tierNameScript, runId: run.runId },
        { agent: "coordinator", sessionID: "ses_coord_860_wf" },
      );
      const tierNameParsed = JSON.parse(resultText(tierNameResult)) as Record<string, unknown>;
      expect(tierNameParsed["status"]).toBe("failed");
      const tierNameError = tierNameParsed["error"] as Record<string, unknown> | undefined;
      expect(tierNameError?.["name"]).toBe("WorkflowError");
      expect(String(tierNameError?.["message"])).toContain("control characters");
      expect(
        runtime.calls.filter((call) => call.api === "session" && call.method === "create"),
      ).toEqual([]);

      const tierRun = createRun(base.project, { runId: "run-860-plugin-tier", goal: "c1-tier" });
      const tierDoc = readRecord(join(tierRun.runDir, "run.json"));
      tierDoc["workflowTiers"] = { fast: { id: "model\u009b", providerID: "prov" } };
      writeRecord(join(tierRun.runDir, "run.json"), tierDoc);
      runtime.calls.length = 0;
      const tierScript = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "p",
              schema: { type: "object" },
              opts: { model: "fast" },
            },
          },
        ],
      });
      const tierResult = await toolByName(runtime.tools, "workflow_run").execute(
        { description: "c1-tier", script: tierScript, runId: tierRun.runId },
        { agent: "coordinator", sessionID: "ses_coord_860_wf" },
      );
      const tierText = resultText(tierResult);
      expect(tierText).toContain("control characters");
      if (!tierText.startsWith("ERROR:")) {
        const tierParsed = JSON.parse(tierText) as Record<string, unknown>;
        expect(tierParsed["status"]).toBe("failed");
        const tierError = tierParsed["error"] as Record<string, unknown> | undefined;
        expect(tierError?.["name"]).toBe("WorkflowError");
        expect(String(tierError?.["message"])).toContain("control characters");
      }
      expect(
        runtime.calls.filter((call) => call.api === "session" && call.method === "create"),
      ).toEqual([]);

      runtime.calls.length = 0;
      const benignModel = { id: "modèle-λ", providerID: "pröv", variant: "fast" };
      const benignScript = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "p",
              schema: { type: "object" },
              opts: { model: benignModel },
            },
          },
        ],
      });
      const benignResult = await toolByName(runtime.tools, "workflow_run").execute(
        { description: "benign-unicode", script: benignScript, runId: run.runId },
        { agent: "coordinator", sessionID: "ses_coord_860_wf" },
      );
      const benignParsed = JSON.parse(resultText(benignResult)) as Record<string, unknown>;
      expect(benignParsed["status"]).toBe("completed");
      const createCall = runtime.calls.find(
        (call) => call.api === "session" && call.method === "create",
      );
      expect(createCall).toBeDefined();
      expect(createCall?.arg).toMatchObject({ model: benignModel });
    } finally {
      runtime.cleanup();
    }
  });
});

describe("#870 invalid UTF-8 artifact error codes", () => {
  test("loadView/writeView fail invalid_view and loadPlan/writePlan CAS fail invalid_plan", () => {
    const base = makeBase("870-codes");
    const run = createRun(base.project, { runId: "run-870", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    const planPath = join(run.runDir, "plan.json");
    const bad = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
    writeFileSync(viewPath, bad);
    writeFileSync(planPath, bad);

    expectCode(() => loadView(run.runDir, base.opts), "invalid_view");
    expectCode(() => writeView(run.runDir, baseView(1), base.opts), "invalid_view");
    expectCode(() => loadPlan(run.runDir, base.opts), "invalid_plan");
    expectCode(
      () => writePlan(run.runDir, basePlan(), { ...base.opts, expectedPlan: basePlan() }),
      "invalid_plan",
    );
    expect(readFileSync(viewPath).equals(bad)).toBe(true);
    expect(readFileSync(planPath).equals(bad)).toBe(true);
  });

  test("positive: valid view/plan still load/write and other artifact codes stay unchanged", () => {
    const base = makeBase("870-positive");
    const run = createRun(base.project, { runId: "run-870-ok", ...base.opts });
    const view = baseView(2);
    const plan = basePlan();
    writeView(run.runDir, view, base.opts);
    writePlan(run.runDir, plan, base.opts);
    expect(loadView(run.runDir, base.opts) as unknown).toEqual(view as unknown as ViewArtifact);
    expect(loadPlan(run.runDir, base.opts) as unknown).toEqual(plan as unknown as Plan);
    expect(writePlan(run.runDir, basePlan(), { ...base.opts, expectedPlan: basePlan() }) as unknown).toEqual(
      plan as unknown as Plan,
    );

    const fresh = createRun(base.project, { runId: "run-870-absent", ...base.opts });
    expect(loadView(fresh.runDir, base.opts)).toBeUndefined();
    expect(loadPlan(fresh.runDir, base.opts)).toBeUndefined();

    const corrupt = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
    writeFileSync(join(fresh.runDir, "run.json"), corrupt);
    expectCode(() => loadRun(fresh.runDir, base.opts), "invalid_json");
  });
});

describe("#871 createChannel creator must be live", () => {
  test("killed member cannot create a channel; live member and coordinator still can", () => {
    const base = makeBase("871-killed");
    const run = createRun(base.project, { runId: "run-871", ...base.opts });
    addMember(run.runDir, { name: "bob" }, base.opts);
    const live = createChannel(run.runDir, { name: "live", creator: "bob" }, base.opts);
    expect(live.creator).toBe("bob");

    markMemberKilled(run.runDir, "bob", base.opts);
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    expectCode(
      () => createChannel(run.runDir, { name: "after-kill", creator: "bob" }, base.opts),
      "invalid_member",
    );
    expect(readFileSync(membersPath, "utf8")).toBe(before);
    expect(loadMembers(run.runDir, base.opts).channels.map((channel) => channel.name)).toEqual([
      "main",
      "live",
    ]);

    const coordinator = createChannel(run.runDir, { name: "coordinator-chan" }, base.opts);
    expect(coordinator.creator).toBe("coordinator");
    expect(loadMembers(run.runDir, base.opts).channels.map((channel) => channel.name)).toEqual([
      "main",
      "live",
      "coordinator-chan",
    ]);
  });
});

describe("#872 parseRunRecord read-path validation", () => {
  test("loadRun rejects control chars in title and raw-oversized titles/goals; legacy escaped titles and boundary values still load", () => {
    const base = makeBase("872-read");
    const run = createRun(base.project, { runId: "run-872", ...base.opts });
    const runPath = join(run.runDir, "run.json");
    const original = readRecord(runPath);

    writeRecord(runPath, { ...original, title: "ok\nforged-line" });
    expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");
    expectCode(() => setRunTitle(run.runDir, "ok\nforged", base.opts), "invalid_input");

    writeRecord(runPath, { ...original, title: "ok\u009bforged" });
    expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");

    writeRecord(runPath, {
      ...original,
      goal: "g".repeat(MAX_GOAL_BYTES + 1),
    });
    expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");

    writeRecord(runPath, {
      ...original,
      title: "t".repeat(MAX_GOAL_BYTES + 1),
    });
    expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");

    // Legacy pre-#840 writer allowed raw UTF-8 bytes <= cap; escaped quotes
    // can exceed persistedJsonStringBytes(MAX_GOAL_BYTES) while remaining
    // readable and clearable.
    const legacyEscapedTitle = '"'.repeat(32_769);
    writeRecord(runPath, { ...original, title: legacyEscapedTitle });
    const loadedLegacyTitle = loadRun(run.runDir, base.opts);
    expect(loadedLegacyTitle.title).toBe(legacyEscapedTitle);
    expectCode(() => setRunTitle(run.runDir, legacyEscapedTitle, base.opts), "invalid_input");
    setRunTitle(run.runDir, null, base.opts);
    expect(loadRun(run.runDir, base.opts).title).toBeUndefined();
    writeRecord(runPath, original);

    const atCap = {
      ...original,
      goal: "g".repeat(MAX_GOAL_BYTES),
      title: "t".repeat(MAX_GOAL_BYTES),
    };
    writeRecord(runPath, atCap);
    const loaded = loadRun(run.runDir, base.opts);
    expect(loaded.goal?.length).toBe(MAX_GOAL_BYTES);
    expect(loaded.title?.length).toBe(MAX_GOAL_BYTES);

    writeRecord(runPath, {
      ...original,
      goal: "line one\nline two",
      title: "Normal Title",
    });
    const normal = loadRun(run.runDir, base.opts);
    expect(normal.goal).toBe("line one\nline two");
    expect(normal.title).toBe("Normal Title");
  });
});

describe("#873 writeBytesAtomicExclusive post-publish failure metadata", () => {
  test("temp removal failure after linkSync reports published=true and preserves the run", () => {
    const corePath = join(import.meta.dir, "../../src/core/index.ts");
    const childScript = [
      'import * as fs from "node:fs";',
      'import { mock } from "bun:test";',
      'import { tmpdir } from "node:os";',
      'import { join } from "node:path";',
      `const corePath = ${JSON.stringify(corePath)};`,
      'const realRm = fs.rmSync;',
      'let armed = false;',
      'mock.module("node:fs", () => ({',
      '  ...fs,',
      '  rmSync: (p, o) => {',
      '    if (armed && /run\\.json\\.tmp-/.test(String(p))) {',
      '      const error = new Error("injected EACCES");',
      '      error.code = "EACCES";',
      '      throw error;',
      '    }',
      '    return realRm(p, o);',
      '  },',
      '}));',
      'const core = await import(corePath);',
      'const root = fs.mkdtempSync(join(tmpdir(), "teamwork-873-child-"));',
      'try {',
      '  const proj = join(root, "project");',
      '  const xdg = join(root, "xdg");',
      '  fs.mkdirSync(proj);',
      '  fs.mkdirSync(xdg);',
      '  armed = true;',
      '  let caught = null;',
      '  try {',
      '    core.createRun(proj, { runId: "run-873", dataDir: xdg });',
      '  } catch (error) {',
      '    caught = error;',
      '  }',
      '  const runDir = join(xdg, "opencode", "teamwork", core.projectKeyForProjectDir(proj), "run-873");',
      '  armed = false;',
      '  const normal = core.createRun(proj, { runId: "run-873-normal", dataDir: xdg });',
      '  const normalLoaded = core.loadRun(normal.runDir, { dataDir: xdg });',
      '  const result = {',
      '    code: caught && typeof caught.code === "string" ? caught.code : null,',
      '    published: caught && typeof caught.published === "boolean" ? caught.published : null,',
      '    messageHasCannotRemovePublishedTemp:',
      '      caught !== null && String(caught.message).includes("cannot remove published temp"),',
      '    runJsonExists: fs.existsSync(join(runDir, "run.json")),',
      '    runDirExists: fs.existsSync(runDir),',
      '    normalRunId: normalLoaded.runId,',
      '  };',
      '  console.log(JSON.stringify(result));',
      '} finally {',
      '  fs.rmSync(root, { recursive: true, force: true });',
      '}',
    ].join("\n");

    const child = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(child.status, `stdout=${child.stdout} stderr=${child.stderr}`).toBe(0);
    const result = JSON.parse(child.stdout.trim()) as {
      code: string | null;
      published: boolean | null;
      messageHasCannotRemovePublishedTemp: boolean;
      runJsonExists: boolean;
      runDirExists: boolean;
      normalRunId: string;
    };
    expect(result).toEqual({
      code: "io",
      published: true,
      messageHasCannotRemovePublishedTemp: true,
      runJsonExists: true,
      runDirExists: true,
      normalRunId: "run-873-normal",
    });

    const base = makeBase("873-positive");
    const run = createRun(base.project, { runId: "run-873-parent", ...base.opts });
    expect(loadRun(run.runDir, base.opts).runId).toBe("run-873-parent");
    expect(existsSync(join(run.runDir, "run.json"))).toBe(true);
  }, 30_000);
});

describe("#874 stored board channels drop empty normalized entries", () => {
  test("readBoard skips empty/blank/@# stored channels and keeps valid normalized channels", () => {
    const base = makeBase("874-channels");
    const run = createRun(base.project, { runId: "run-874", ...base.opts });
    const boardPath = join(run.runDir, "board.jsonl");
    const lines = [
      JSON.stringify({
        seq: 1,
        from: "coordinator",
        text: "hi",
        mentions: [],
        channel: "main",
        channels: ["", "   ", "@#", "ops", "OPS", "@#qa"],
        kind: "message",
      }),
      JSON.stringify({
        seq: 2,
        from: "coordinator",
        text: "only empties",
        mentions: [],
        channel: "main",
        channels: ["", "   ", "@#"],
        kind: "message",
      }),
    ].join("\n");
    writeFileSync(boardPath, `${lines}\n`, "utf8");

    const messages = readBoard(run.runDir, 0, base.opts);
    expect(messages.map((message) => message.channels)).toEqual([["ops", "qa"], []]);
    expect(messages[0]?.channels.includes("")).toBe(false);
  });
});

describe("#875 multi-@ @@#channel stored mentions", () => {
  test("parseBoardMessage and wakesMember route @@#channel mentions like channelsFromText", () => {
    const base = makeBase("875-mentions");
    const run = createRun(base.project, { runId: "run-875", ...base.opts });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(
      boardPath,
      `${JSON.stringify({
        seq: 1,
        from: "bob",
        text: "hi",
        mentions: ["@@#ops", "@@alice", "ALICE", "@#qa", "@@@#dev"],
        channel: "main",
        channels: [],
        kind: "message",
      })}\n`,
      "utf8",
    );
    const messages = readBoard(run.runDir, 0, base.opts);
    expect(messages[0]?.mentions).toEqual(["alice"]);
    expect(messages[0]?.channels).toEqual(["ops", "qa", "dev"]);

    expect(channelsFromText("hi @@#ops")).toEqual(["ops"]);
    expect(
      wakesMember(
        { from: "bob", text: "hi", mentions: ["@@#ops"] },
        "alice",
        { subscribedChannels: ["main", "ops"] },
      ),
    ).toBe(true);
    expect(
      wakesMember(
        { from: "bob", text: "hi", mentions: ["@@#ops"] },
        "alice",
        { subscribedChannels: ["main"] },
      ),
    ).toBe(false);
    expect(
      wakesMember({ from: "bob", text: "hi", mentions: ["@@alice"] }, "alice"),
    ).toBe(true);
    expect(
      wakesMember(
        { from: "bob", text: "hi", mentions: ["@#ops"] },
        "alice",
        { subscribedChannels: ["main", "ops"] },
      ),
    ).toBe(true);
  });
});

describe("#884 detectStall monitor shard-name parity", () => {
  const now = "2026-12-26T00:00:00.000Z";

  function stallMember(
    name: string,
    role: string,
    patch: Partial<MemberRecord> = {},
  ): MemberRecord {
    return {
      name,
      role,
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
      createdAt: now,
      updatedAt: now,
      ...patch,
    };
  }

  test("monitor-N name is excluded as watcher and its posts are not stall evidence", () => {
    const members = [
      stallMember("monitor-1", "worker"),
      stallMember("coordinator", "coordinator"),
    ];
    const board: BoardMessage[] = [
      {
        seq: 1,
        from: "monitor-1",
        text: "@coordinator [stall] fake",
        channel: "main",
        mentions: ["coordinator"],
        channels: [],
        kind: "message",
      },
    ];
    const report = detectStall({ members, board, doneSeq: null }, { now });
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("idle");
    expect(report.waitingOn).toEqual(["coordinator"]);
    expect(report.citeSeqs).toEqual([0]);
    expect(isAllChannelMember({ name: "monitor-1", role: "worker" })).toBe(true);

    const normal = detectStall(
      {
        members: [
          stallMember("coordinator", "coordinator"),
          stallMember("alice", "worker"),
          stallMember("mon", "monitor", { state: "working" }),
        ],
        board: [
          {
            seq: 1,
            from: "coordinator",
            text: "@alice do the task",
            channel: "main",
            mentions: ["alice"],
            channels: [],
            kind: "message",
          },
        ],
        doneSeq: null,
      },
      { now },
    );
    expect(normal.stalled).toBe(true);
    expect(normal.cause).toBe("unanswered-mention");
    expect(normal.waitingOn).toEqual(["alice"]);
    expect(normal.citeSeqs).toEqual([1]);
  });
});

describe("PR #888 legacy padded session depth protection", () => {
  test("legacy padded bound session protects both raw and trimmed depth keys at the cap", () => {
    const base = makeBase("888-depth-protect");
    const run = createRun(base.project, { runId: "run-888-depth", ...base.opts });
    core.addMember(
      run.runDir,
      { name: "legacy", role: "worker", workspace: { mode: "inherit" } },
      base.opts,
    );
    const rawID = " ses_legacy_depth ";
    const trimmedID = "ses_legacy_depth";
    const membersPath = join(run.runDir, "members.json");
    const registry = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<{ name: string; sessionID: string | null }>;
    };
    const legacy = registry.members.find((member) => member.name === "legacy");
    if (!legacy) throw new Error("legacy member missing");
    legacy.sessionID = rawID;
    writeFileSync(membersPath, `${JSON.stringify(registry, null, 2)}\n`);

    const seeded: Record<string, number> = { [rawID]: 1, [trimmedID]: 1 };
    for (let i = 0; i < 4094; i += 1) seeded[`ses_legacy_dead_${i}`] = 1;
    expect(Object.keys(seeded)).toHaveLength(4096);
    core.saveWorkflowSessionDepths(base.project, seeded, base.opts);
    core.saveWorkflowSessionDepth(base.project, "ses_legacy_new", 1, base.opts);
    const depths = core.loadWorkflowSessionDepths(base.project, base.opts);
    expect(depths[rawID]).toBe(1);
    expect(depths[trimmedID]).toBe(1);
    expect(depths["ses_legacy_new"]).toBe(1);
  });
});
}

// ---------------------------------------------------------------------------
// #935 released-tombstone reclaim does not resurrect live lock
// ---------------------------------------------------------------------------
{
const corePath = join(import.meta.dir, "../../src/core/index.ts");

function runReclaimRaceChild(mode: "stale" | "malformed" | "link-race-stale" | "link-race-malformed"): {
  status: number | null;
  stdout: string;
  stderr: string;
  result: Record<string, unknown>;
} {
  const childScript = [
    'import * as fs from "node:fs";',
    'import { mock } from "bun:test";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realRenameSync = fs.renameSync;",
    "const realLinkSync = fs.linkSync;",
    "let armed = false;",
    "let swapped = false;",
    "let movedAside = false;",
    "let linkCalled = false;",
    "let runDir = '';",
    "let xdg = '';",
    "let lockPath = '';",
    "let trashPathSaved = '';",
    "let deferredRelease = null;",
    "const realOpenSync = fs.openSync;",
    "const realCloseSync = fs.closeSync;",
    "const realWriteSync = fs.writeSync;",
    'mock.module("node:fs", () => ({',
    "  ...fs,",
    "  renameSync: (src, dst) => {",
    '    const s = String(src);',
    '    const d = String(dst);',
    "    if (armed && !swapped && s === lockPath && /\\.stale-/.test(d)) {",
    "      swapped = true;",
    "      trashPathSaved = d;",
    "      // Window A: remove the stale/malformed lock and let a real live owner acquire lockPath.",
    "      fs.rmSync(lockPath, { force: true });",
    "      if (mode === 'stale' || mode === 'malformed') {",
    "        // Owner acquires, runs critical section, renameSync moves its live lock aside,",
    "        // then owner executes real releaseBoardLock() seeing ENOENT on lockPath.",
    "        const core = globalThis.__core;",
    "        core.appendBoardMessage(runDir, { from: 'w1', text: 'live-owner-msg' }, { dataDir: xdg });",
    "        return;",
    "      }",
    "      // link-race-*: owner acquires and writes lock token; release runs inside linkSync hook below.",
    "      const ownerToken = `${process.pid}:` + 'a'.repeat(32);",
    "      const ownerFd = realOpenSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);",
    "      realWriteSync(ownerFd, Buffer.from(ownerToken, 'utf8'));",
    "      realRenameSync(lockPath, trashPathSaved);",
    "      movedAside = true;",
    "      deferredRelease = () => {",
    "        // Simulate owner's releaseBoardLock() running after reclaimer read trashPath but before linkSync.",
    "        try {",
    "          const buf = Buffer.from('released:' + ownerToken, 'utf8');",
    "          realWriteSync(ownerFd, buf, 0, buf.length, 0);",
    "        } finally {",
    "          realCloseSync(ownerFd);",
    "        }",
    "      };",
    "      return;",
    "    }",
    "    return realRenameSync(src, dst);",
    "  },",
    "  writeSync: (fd, buffer, offset, length, position) => {",
    "    const res = realWriteSync(fd, buffer, offset, length, position);",
    "    // Inside owner's appendBoardMessage, right after writing the board message (before releaseBoardLock),",
    "    // move the live lock to trashPath so the real releaseBoardLock() sees ENOENT.",
    "    if (swapped && !movedAside && (mode === 'stale' || mode === 'malformed')) {",
    "      const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);",
    "      if (text.includes('live-owner-msg')) {",
    "        movedAside = true;",
    "        realRenameSync(lockPath, trashPathSaved);",
    "      }",
    "    }",
    "    return res;",
    "  },",
    "  linkSync: (existingPath, newPath) => {",
    "    if (swapped && String(newPath) === lockPath) {",
    "      linkCalled = true;",
    "      if (deferredRelease !== null) {",
    "        const fn = deferredRelease;",
    "        deferredRelease = null;",
    "        fn();",
    "      }",
    "    }",
    "    return realLinkSync(existingPath, newPath);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    "globalThis.__core = core;",
    'const root = fs.mkdtempSync(join(tmpdir(), "teamwork-935-child-"));',
    "try {",
    '  const proj = join(root, "project");',
    '  xdg = join(root, "xdg");',
    "  fs.mkdirSync(proj);",
    "  fs.mkdirSync(xdg);",
    '  const run = core.createRun(proj, { runId: "run-935", dataDir: xdg });',
    "  runDir = run.runDir;",
    '  core.addMember(runDir, { name: "w1" }, { dataDir: xdg });',
    '  lockPath = join(runDir, "board.jsonl.lock");',
    "  if (mode === 'stale' || mode === 'link-race-stale') {",
    "    // Find a provably dead PID (ESRCH).",
    "    let deadPid = 2_000_000;",
    "    for (let p = 2_000_000; p < 2_050_000; p++) {",
    "      try { process.kill(p, 0); } catch (e) { if (e && e.code === 'ESRCH') { deadPid = p; break; } }",
    "    }",
    "    fs.writeFileSync(lockPath, `${deadPid}:` + '0'.repeat(32));",
    "  } else {",
    "    fs.writeFileSync(lockPath, '');",
    "    const aged = new Date(Date.now() - 10_000);",
    "    fs.utimesSync(lockPath, aged, aged);",
    "  }",
    "  armed = true;",
    "  const recovered = core.recoverStaleBoardLock(runDir, { dataDir: xdg });",
    "  armed = false;",
    "  if (deferredRelease !== null) { deferredRelease(); deferredRelease = null; }",
    "  const statusAfter = core.boardLockStatus(runDir, { dataDir: xdg });",
    "  const lockExistsAfter = fs.existsSync(lockPath);",
    "  const lockContentAfter = lockExistsAfter ? fs.readFileSync(lockPath, 'utf8') : null;",
    "  const t0 = Date.now();",
    "  let nextAppendOk = false;",
    "  let nextAppendError = null;",
    "  try {",
    "    // If resurrected as a live-PID lock, this would block for the full 10s acquire timeout.",
    "    core.appendBoardMessage(runDir, { from: 'w1', text: 'after-race' }, { dataDir: xdg });",
    "    nextAppendOk = true;",
    "  } catch (e) {",
    "    nextAppendError = e instanceof Error ? e.message : String(e);",
    "  }",
    "  const elapsedMs = Date.now() - t0;",
    "  console.log(JSON.stringify({",
    "    mode,",
    "    swapped,",
    "    movedAside,",
    "    linkCalled,",
    "    recovered,",
    "    statusAfter,",
    "    lockExistsAfter,",
    "    lockContentAfter,",
    "    nextAppendOk,",
    "    nextAppendError,",
    "    elapsedMs,",
    "  }));",
    "} finally {",
    "  fs.rmSync(root, { recursive: true, force: true });",
    "}",
  ].join("\n");

  const proc = spawnSync(process.execPath, ["-e", childScript], {
    encoding: "utf8",
    timeout: 25_000,
  });
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "{}";
  return {
    status: proc.status,
    stdout: proc.stdout,
    stderr: proc.stderr,
    result: JSON.parse(lastLine) as Record<string, unknown>,
  };
}

describe("#935 stale/malformed lock reclaim must not resurrect a released live-PID lock", () => {
  test("stale reclaim does not resurrect live lock released while moved aside", () => {
    const out = runReclaimRaceChild("stale");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.linkCalled).toBe(false);
    expect(out.result.lockExistsAfter).toBe(false);
    expect(out.result.statusAfter).toMatchObject({ state: "none", ownerPid: null });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(2000);
  }, 25_000);

  test("malformed reclaim does not resurrect live lock released while moved aside", () => {
    const out = runReclaimRaceChild("malformed");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.linkCalled).toBe(false);
    expect(out.result.lockExistsAfter).toBe(false);
    expect(out.result.statusAfter).toMatchObject({ state: "none", ownerPid: null });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(2000);
  }, 25_000);

  test("stale reclaim linkSync race leaves a released tombstone (not live lock) that next writer clears immediately", () => {
    const out = runReclaimRaceChild("link-race-stale");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.statusAfter).not.toMatchObject({ state: "live" });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(500);
  }, 25_000);

  test("malformed reclaim linkSync race leaves a released tombstone (not live lock) that next writer clears immediately", () => {
    const out = runReclaimRaceChild("link-race-malformed");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.statusAfter).not.toMatchObject({ state: "live" });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(500);
  }, 25_000);
});
}

// ---------------------------------------------------------------------------
// #936/#909/#927 lock symlink fail-fast, board tails, executable symlink
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-p2-core-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}


function catchRunError(fn: () => unknown): { error: RunError; elapsedMs: number } {
  const t0 = Date.now();
  try {
    fn();
  } catch (error) {
    const elapsedMs = Date.now() - t0;
    expect(error).toBeInstanceOf(RunError);
    return { error: error as RunError, elapsedMs };
  }
  throw new Error("expected RunError to be thrown");
}


describe("#936 acquireBoardLock fails fast on symlink and non-regular lock files", () => {
  test(
    "symlinked board.jsonl.lock fails fast with code=symlink and preserves victim",
    () => {
      const { root, project, opts } = makeTemp();
      const run = createRun(project, { goal: "symlink lock", ...opts });
      const victim = join(root, "victim.txt");
      writeFileSync(victim, "KEEP_ME");
      symlinkSync(victim, join(run.runDir, "board.jsonl.lock"));

      expect(boardLockStatus(run.runDir, opts).state).toBe("unknown");
      expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("symlink");
      expect(elapsedMs).toBeLessThan(2000);
      expect(readFileSync(victim, "utf8")).toBe("KEEP_ME");
    },
    { timeout: 15_000 },
  );

  test(
    "dangling symlink board.jsonl.lock fails fast with code=symlink",
    () => {
      const { root, project, opts } = makeTemp();
      const run = createRun(project, { goal: "dangling symlink lock", ...opts });
      symlinkSync(join(root, "does-not-exist"), join(run.runDir, "board.jsonl.lock"));

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("symlink");
      expect(elapsedMs).toBeLessThan(2000);
    },
    { timeout: 15_000 },
  );

  test(
    "directory board.jsonl.lock fails fast with code=invalid_input",
    () => {
      const { project, opts } = makeTemp();
      const run = createRun(project, { goal: "dir lock", ...opts });
      mkdirSync(join(run.runDir, "board.jsonl.lock"));

      expect(boardLockStatus(run.runDir, opts).state).toBe("unknown");
      expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("invalid_input");
      expect(elapsedMs).toBeLessThan(2000);
    },
    { timeout: 15_000 },
  );
});

describe("#909 readBoard/scanBoardContent agree with readBoardTail on unterminated valid-JSON invalid-message tails", () => {
  const cases: Array<{ label: string; tail: string }> = [
    {
      label: "dup-seq",
      tail: JSON.stringify({
        seq: 1,
        from: "coordinator",
        text: "dup",
        mentions: [],
        channel: "main",
        channels: [],
        kind: "message",
      }),
    },
    {
      label: "non-object",
      tail: "123",
    },
    {
      label: "missing-from",
      tail: '{"seq":2,"text":"no-from"}',
    },
  ];

  for (const { label, tail } of cases) {
    test(`unterminated valid-JSON invalid tail (${label}) fails closed on both read and append`, () => {
      const { project, opts } = makeTemp();
      const run = createRun(project, { ...opts, runId: `torn-${label}` });
      appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
      const boardPath = join(run.runDir, "board.jsonl");
      const orig = readFileSync(boardPath);
      writeFileSync(boardPath, Buffer.concat([orig, Buffer.from(tail)]));

      const readErr = catchRunError(() => readBoard(run.runDir, 0, opts));
      expect(readErr.error.code).toBe("invalid_board_message");

      const appendErr = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts),
      );
      expect(appendErr.error.code).toBe("invalid_board_message");

      const repaired = repairBoard(run.runDir, opts);
      expect(repaired.kept).toBe(1);
      expect(repaired.dropped).toBe(1);
      expect(readBoard(run.runDir, 0, opts).map((m) => m.text)).toEqual(["first"]);
    });
  }

  test("unterminated invalid-JSON torn tail after valid messages is still tolerated and healed", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { ...opts, runId: "torn-invalid-json" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const orig = readFileSync(boardPath);
    writeFileSync(boardPath, Buffer.concat([orig, Buffer.from('{"seq":2,"from":"coordinator","text":"torn')]));

    expect(readBoard(run.runDir, 0, opts).map((m) => m.text)).toEqual(["first"]);
    expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts).seq).toBe(2);
    expect(readBoard(run.runDir, 0, opts).map((m) => `${m.seq}:${m.text}`)).toEqual(["1:first", "2:after"]);
  });
});

describe("#927 skipWorktreeModified detects tracked 100755 executable replaced by symlink to identical content", () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"] as const) {
    test(`${flag} 100755 replaced by symlink to identical content reports landed=false`, () => {
      const { project, opts } = makeTemp();
      git(project, ["init", "-b", "main"]);
      git(project, ["config", "user.email", "t@example.com"]);
      git(project, ["config", "user.name", "Test"]);
      writeFileSync(join(project, "exec.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(project, "exec.sh"), 0o755);
      writeFileSync(join(project, "copy.sh"), "#!/bin/sh\necho hi\n");
      git(project, ["add", "exec.sh", "copy.sh"]);
      git(project, ["commit", "-m", "add exec"]);
      git(project, ["update-index", flag, "exec.sh"]);
      rmSync(join(project, "exec.sh"));
      symlinkSync("copy.sh", join(project, "exec.sh"));

      const run = createRun(project, opts);
      addMember(run.runDir, { name: "w1", role: "worker", workspace: { mode: "inherit" } }, opts);
      expect(landMemberWorkspace(run.runDir, "w1", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });
    });
  }
});
}

// ---------------------------------------------------------------------------
// #910 parseRunRecord title non-empty parity
// ---------------------------------------------------------------------------
{
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeBase(label: string) {
  const root = mkdtempSync(join(tmpdir(), `teamwork-20261227-p3-core-${label}-`));
  tempDirs.push(root);
  const project = join(root, "proj");
  const xdgDataHome = join(root, "xdg");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  return { root, project, opts: { xdgDataHome } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RunError);
    expect((err as RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError(${code}), but call succeeded`);
}

describe("#910 parseRunRecord title non-empty parity with setRunTitle", () => {
  test("loadRun rejects empty and whitespace-only titles with invalid_json", () => {
    const base = makeBase("910-title");
    const run = createRun(base.project, { runId: "title-empty-repro", ...base.opts });
    const runPath = join(run.runDir, "run.json");
    const original = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    for (const bad of ["", " ", "   ", "\u00a0"]) {
      writeFileSync(runPath, JSON.stringify({ ...original, title: bad }));
      expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");
      expectCode(() => setRunTitle(run.runDir, bad, base.opts), "invalid_input");
    }

    // Absent title and valid non-empty title remain readable.
    writeFileSync(runPath, JSON.stringify(original));
    expect(loadRun(run.runDir, base.opts).title).toBeUndefined();

    writeFileSync(runPath, JSON.stringify({ ...original, title: "Valid title" }));
    expect(loadRun(run.runDir, base.opts).title).toBe("Valid title");
  });
});
}

// ---------------------------------------------------------------------------
// #968/#1055/#980 lock successor safety + own-property parsers
// ---------------------------------------------------------------------------
{
const corePath = join(import.meta.dir, "../../src/core/index.ts");

function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-r2-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}


function expectRunErrorCode(fn: () => unknown, code: RunErrorCode): RunError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  const runError = caught as RunError;
  expect(runError.code).toBe(code);
  return runError;
}

function withPrototype<T>(props: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) {
        delete (Object.prototype as Record<string, unknown>)[key];
      } else {
        Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
  }
}

type LockRaceMode =
  | "release-968"
  | "stale-1055"
  | "stale-token-1055"
  | "malformed-1055"
  | "released-1055";

function runLockRaceChild(mode: LockRaceMode): {
  status: number | null;
  stdout: string;
  stderr: string;
  result: Record<string, unknown>;
} {
  const childScript = [
    'import * as realFs from "node:fs";',
    'import * as realCrypto from "node:crypto";',
    'import { mock } from "bun:test";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realRmSync = realFs.rmSync;",
    "const realOpenSync = realFs.openSync;",
    "const realWriteSync = realFs.writeSync;",
    "const realCloseSync = realFs.closeSync;",
    "const realLstatSync = realFs.lstatSync;",
    "const realRenameSync = realFs.renameSync;",
    "const realRandomBytes = realCrypto.randomBytes;",
    "const constants = realFs.constants;",
    'let lockPath = "";',
    "let armed = false;",
    "let swapped = false;",
    "let successorInode = null;",
    'let successorToken = "";',
    "let movedSuccessor = false;",
    "let renameCalls = 0;",
    "function swapToSuccessor() {",
    "  if (swapped) return;",
    "  swapped = true;",
    "  realRmSync(lockPath, { force: true });",
    '  successorToken = `${process.pid}:${"d".repeat(32)}`;',
    "  const fd = realOpenSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);",
    '  realWriteSync(fd, Buffer.from(successorToken, "utf8"));',
    "  realCloseSync(fd);",
    "  successorInode = realLstatSync(lockPath).ino;",
    "}",
    "function rewriteTokenInPlace() {",
    "  if (swapped) return;",
    "  swapped = true;",
    '  successorToken = `${process.pid}:${"e".repeat(32)}`;',
    '  realFs.writeFileSync(lockPath, successorToken);',
    "  successorInode = realLstatSync(lockPath).ino;",
    "}",
    'mock.module("node:crypto", () => ({',
    "  ...realCrypto,",
    "  randomBytes: (size, ...rest) => {",
    "    const out = realRandomBytes(size, ...rest);",
    "    if (armed && size === 6) {",
    '      if (mode === "stale-token-1055") rewriteTokenInPlace();',
    "      else swapToSuccessor();",
    "    }",
    "    return out;",
    "  },",
    "}));",
    'mock.module("node:fs", () => ({',
    "  ...realFs,",
    "  renameSync: (src, dst) => {",
    '    if (armed && String(src) === lockPath && /\\.stale-/.test(String(dst))) {',
    "      renameCalls += 1;",
    "      if (successorInode !== null && realLstatSync(String(src)).ino === successorInode) movedSuccessor = true;",
    "    }",
    "    return realRenameSync(src, dst);",
    "  },",
    "  rmSync: (target, options) => {",
    '    if (mode === "release-968" && armed && String(target) === lockPath) {',
    "      swapToSuccessor();",
    "    }",
    "    return realRmSync(target, options);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    'const root = realFs.mkdtempSync(join(tmpdir(), "teamwork-r2-p2-lock-child-"));',
    "try {",
    '  const proj = join(root, "p"); const xdg = join(root, "xdg");',
    "  realFs.mkdirSync(proj); realFs.mkdirSync(xdg);",
    "  let deadPid = 2000000;",
    "  for (let p = 2000000; p < 2050000; p += 1) {",
    "    try { process.kill(p, 0); } catch (e) { if (e && e.code === 'ESRCH') { deadPid = p; break; } }",
    "  }",
    '  const run = core.createRun(proj, { runId: "run-race", xdgDataHome: xdg });',
    '  lockPath = join(run.runDir, "board.jsonl.lock");',
    "  let recovered = null;",
    '  if (mode === "release-968") {',
    "    armed = true;",
    '    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "owner-msg" }, { xdgDataHome: xdg });',
    "    armed = false;",
    '  } else if (mode === "stale-1055" || mode === "stale-token-1055") {',
    '    realFs.writeFileSync(lockPath, `${deadPid}:${"0".repeat(32)}`);',
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    '  } else if (mode === "malformed-1055") {',
    '    realFs.writeFileSync(lockPath, "");',
    "    const aged = new Date(Date.now() - 10000);",
    "    realFs.utimesSync(lockPath, aged, aged);",
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    '  } else if (mode === "released-1055") {',
    '    realFs.writeFileSync(lockPath, `released:${deadPid}:${"a".repeat(32)}`);',
    "    const aged = new Date(Date.now() - 10000);",
    "    realFs.utimesSync(lockPath, aged, aged);",
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    "  }",
    "  const existsAfter = realFs.existsSync(lockPath);",
    "  const inodeAfter = existsAfter ? realLstatSync(lockPath).ino : null;",
    '  const contentAfter = existsAfter ? realFs.readFileSync(lockPath, "utf8") : null;',
    "  console.log(JSON.stringify({",
    "    mode, deadPid, recovered, swapped, successorInode, successorToken,",
    "    movedSuccessor, renameCalls, existsAfter, inodeAfter, contentAfter,",
    "    successorDeleted: existsAfter ? inodeAfter !== successorInode : true,",
    "  }));",
    "} finally {",
    "  realFs.rmSync(root, { recursive: true, force: true });",
    "}",
  ].join("\n");

  const proc = spawnSync(process.execPath, ["-e", childScript], {
    encoding: "utf8",
    timeout: 25_000,
  });
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "{}";
  return {
    status: proc.status,
    stdout: proc.stdout,
    stderr: proc.stderr,
    result: JSON.parse(lastLine) as Record<string, unknown>,
  };
}

describe("#968 releaseBoardLock must never unlink a successor's live lock", () => {
  test("paused owner after released-tombstone reclaim cannot delete successor lock", () => {
    const out = runLockRaceChild("release-968");
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.successorInode).not.toBeNull();
    expect(out.result.existsAfter).toBe(true);
    expect(out.result.inodeAfter).toBe(out.result.successorInode);
    expect(out.result.contentAfter).toBe(out.result.successorToken);
    expect(out.result.successorDeleted).toBe(false);
  }, 25_000);
});

describe("#1055 stale/malformed/released reclaim must not move a fresh live successor lock", () => {
  for (const mode of [
    "stale-1055",
    "stale-token-1055",
    "malformed-1055",
    "released-1055",
  ] as const) {
    test(`${mode}: successor acquired after snapshot is neither moved nor damaged`, () => {
      const out = runLockRaceChild(mode);
      expect(out.stderr).toBe("");
      expect(out.status).toBe(0);
      expect(out.result.swapped).toBe(true);
      expect(out.result.successorInode).not.toBeNull();
      expect(out.result.movedSuccessor).toBe(false);
      expect(out.result.renameCalls).toBe(0);
      expect(out.result.existsAfter).toBe(true);
      expect(out.result.inodeAfter).toBe(out.result.successorInode);
      expect(out.result.contentAfter).toBe(out.result.successorToken);
      expect(out.result.successorDeleted).toBe(false);
    }, 25_000);
  }
});

describe("#980 core persisted/board parsers read own properties only", () => {
  test("loadRun ignores prototype-inherited title/workflowTiers/pins and stays own-keyed", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-optional", ...opts });
    withPrototype(
      {
        title: "FORGED-TITLE",
        workflowTiers: { forged: { id: "evil-model", providerID: "evil-prov" } },
        headSha: "deadbeefdeadbeef",
        branch: "forged-branch",
        dirty: true,
      },
      () => {
        const loaded = loadRun(run.runDir, opts);
        expect(Object.hasOwn(loaded, "title")).toBe(false);
        expect(loaded.title).toBeUndefined();
        expect(Object.hasOwn(loaded, "workflowTiers")).toBe(false);
        expect(loaded.workflowTiers).toBeUndefined();
        expect(Object.hasOwn(loaded, "headSha")).toBe(false);
        expect(loaded.headSha).toBeUndefined();
        expect(Object.hasOwn(loaded, "branch")).toBe(false);
        expect(loaded.branch).toBeUndefined();
        expect(Object.hasOwn(loaded, "dirty")).toBe(false);
        expect(loaded.dirty).toBeUndefined();
      },
    );
  });

  test("empty run.json relying on prototype runId/projectDir/createdAt is rejected", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-empty", ...opts });
    writeFileSync(join(run.runDir, "run.json"), "{}");
    withPrototype(
      {
        runId: "run-proto-empty",
        projectDir: project,
        createdAt: "2026-12-27T00:00:00.000Z",
        goal: "FORGED-GOAL",
      },
      () => {
        expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
      },
    );
  });

  test("workflowTiers nested model refs reject prototype-inherited id/providerID", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-tier-ref", ...opts });
    const runJson = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as Record<
      string,
      unknown
    >;
    runJson["workflowTiers"] = { forged: {} };
    writeFileSync(join(run.runDir, "run.json"), JSON.stringify(runJson));
    withPrototype({ id: "evil-model", providerID: "evil-prov" }, () => {
      expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
    });
  });

  test("parseBoardMessage ignores prototype-inherited seq/from/text/mentions/channels/channel/kind", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-board", ...opts });
    const boardPath = join(run.runDir, "board.jsonl");
    appendFileSync(boardPath, JSON.stringify({ seq: 1 }) + "\n");
    withPrototype({ from: "worker", text: "INHERITED-TEXT" }, () => {
      expectRunErrorCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    });

    writeFileSync(boardPath, JSON.stringify({ from: "worker", text: "missing-seq" }) + "\n");
    withPrototype({ seq: 1 }, () => {
      expectRunErrorCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    });

    writeFileSync(boardPath, JSON.stringify({ seq: 1, from: "worker", text: "hello" }) + "\n");
    withPrototype(
      {
        kind: "done",
        channel: "polluted",
        channels: ["bad"],
        mentions: ["evil"],
      },
      () => {
        const messages = readBoard(run.runDir, 0, opts);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          seq: 1,
          from: "worker",
          text: "hello",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        });
      },
    );
  });

  test("validateBoardInput rejects prototype-inherited from/text and ignores inherited kind/channel/mentions", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-board-input", ...opts });

    withPrototype({ from: "worker" }, () => {
      expectRunErrorCode(
        () => appendBoardMessage(run.runDir, { text: "hi" } as never, opts),
        "invalid_board_message",
      );
    });
    withPrototype({ text: "INHERITED-TEXT" }, () => {
      expectRunErrorCode(
        () => appendBoardMessage(run.runDir, { from: "coordinator" } as never, opts),
        "invalid_board_message",
      );
    });
    withPrototype(
      { kind: "done", channel: "polluted", mentions: ["evil"] },
      () => {
        const posted = appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "plain message" },
          opts,
        );
        expect(posted.seq).toBe(1);
        expect(posted.kind).toBe("message");
        expect(posted.channel).toBe("main");
        expect(posted.mentions).toEqual([]);
      },
    );
  });

  test("validateViewThreads rejects a thread missing its own id under prototype pollution", () => {
    const validView = (): Record<string, unknown> => ({
      version: "1",
      as_of_seq: 0,
      updated_at: "2026-12-27T00:00:00.000Z",
      headline: "Headline",
      phase: { label: "Phase", index: 0, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "Goal",
      running_summary: "Summary",
      threads: [{ id: "thread-1" }],
    });
    expect(() => validateView(validView())).not.toThrow();

    withPrototype({ id: "thread-x" }, () => {
      const polluted = validView();
      polluted["threads"] = [{}];
      expectRunErrorCode(() => validateView(polluted), "invalid_view");
    });
  });
});

describe("#980 readBoard still works on clean boards after own-key hardening", () => {
  test("valid message round-trips with all own fields", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-clean-board", ...opts });
    const posted = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "clean hello @coordinator" },
      opts,
    );
    const board = readBoard(run.runDir, 0, opts);
    expect(board).toEqual([posted]);
    expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);
  });
});
}

// ---------------------------------------------------------------------------
// #969/#970/#971/#972/#973/#995/#1026/#1048/#1049/#1051/#1070 coordinator bind, version probe, append tail, run fields, tombstone, view ids, tiers, HOME, lock cleanup, status, sessions
// ---------------------------------------------------------------------------
{
const corePath = join(import.meta.dir, "../../src/core/index.ts");
const cliPath = join(import.meta.dir, "../../src/cli/index.ts");

function makeTemp(label = "core-store"): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), `teamwork-r2-p3-${label}-`));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}


function expectRunErrorCode(fn: () => unknown, code: RunErrorCode): RunError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  const runError = caught as RunError;
  expect(runError.code).toBe(code);
  return runError;
}

function findDeadPid(): number {
  for (let pid = 2_000_000; pid < 2_050_000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return pid;
    }
  }
  throw new Error("no dead pid found");
}

describe("#969 bindMemberSession refuses coordinator role mutation", () => {
  test("coordinator role mutation fails closed and valid coordinator binding stays loadable", () => {
    const { project, opts } = makeTemp("969");
    const run = createRun(project, { runId: "coord-bind", ...opts });

    expectRunErrorCode(
      () =>
        bindMemberSession(run.runDir, "coordinator", "sess-x", "coordinator", {
          ...opts,
          role: "narrator",
        }),
      "invalid_member",
    );

    const unchanged = loadMembers(run.runDir, opts);
    const before = unchanged.members.find((member) => member.name === "coordinator");
    expect(before?.role).toBe("coordinator");
    expect(before?.sessionID).toBeNull();

    const bound = bindMemberSession(run.runDir, "coordinator", "sess-y", "coordinator", {
      ...opts,
      role: "coordinator",
    });
    expect(bound.role).toBe("coordinator");
    expect(bound.sessionID).toBe("sess-y");
    const loaded = loadMembers(run.runDir, opts);
    expect(loaded.members.find((member) => member.name === "coordinator")?.role).toBe(
      "coordinator",
    );
  });
});

type GitProbeMode = "deadline" | "transient-cache";

function runGitProbeChild(mode: GitProbeMode): Record<string, unknown> {
  const childScript = [
    'import * as realFs from "node:fs";',
    'import * as realCp from "node:child_process";',
    'import { mock } from "bun:test";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realSpawnSync = realCp.spawnSync;",
    "const realNow = Date.now;",
    "let offset = 0;",
    "let versionCalls = 0;",
    "Date.now = () => realNow() + offset;",
    "const isConfigSurvey = (a) => a.includes('config') && a.includes('--list') && a.includes('--show-scope');",
    'mock.module("node:child_process", () => ({',
    "  ...realCp,",
    "  spawnSync: (cmd, args, opts) => {",
    "    const a = Array.isArray(args) ? args.map(String) : [];",
    "    if (isConfigSurvey(a)) {",
    "      const r = realSpawnSync(cmd, args, opts);",
    "      if (mode === 'deadline' && String(r.stdout ?? '').includes('filter.a=b.clean')) offset += 31_000;",
    "      return r;",
    "    }",
    "    if (a.includes('--version')) {",
    "      versionCalls += 1;",
    "      if (mode === 'transient-cache' && versionCalls === 1) {",
    "        return { status: null, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('transient probe failure'), { code: 'EIO' }) };",
    "      }",
    "      return { status: 0, stdout: 'git version 2.31.0\\n', stderr: '', signal: null };",
    "    }",
    "    return realSpawnSync(cmd, args, opts);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    "const realGit = Bun.which('git');",
    "if (!realGit) throw new Error('git not found');",
    "const root = realFs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'teamwork-r2-p3-970-'));",
    "try {",
    "  const proj = join(root, 'proj'); const xdg = join(root, 'xdg');",
    "  realFs.mkdirSync(proj, { recursive: true }); realFs.mkdirSync(xdg, { recursive: true });",
    "  const git = (args) => { const r = realSpawnSync(realGit, ['-C', proj, ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(String(r.stderr)); };",
    "  git(['init', '-q', '-b', 'main']);",
    "  git(['config', 'user.email', 't@example.com']); git(['config', 'user.name', 'Tester']);",
    "  git(['config', 'filter.a=b.clean', 'cat']); git(['config', 'filter.a=b.smudge', 'cat']);",
    "  realFs.writeFileSync(join(proj, '.gitattributes'), '*.txt filter=a=b\\n');",
    "  realFs.writeFileSync(join(proj, 'seed.txt'), 'seed\\n');",
    "  git(['add', '.gitattributes', 'seed.txt']); git(['commit', '-qm', 'seed']);",
    "  core.setGitPathForTest(realGit);",
    "  if (mode === 'deadline') {",
    "    let error = null;",
    "    try { core.createRun(proj, { goal: 'deadline-probe', xdgDataHome: xdg }); }",
    "    catch (e) { error = { code: e?.code, message: e?.message }; }",
    "    console.log(JSON.stringify({ versionCalls, error }));",
    "  } else {",
    "    let firstCode = null;",
    "    try { core.gitCommonDirFor(proj); } catch (e) { firstCode = e?.code; }",
    "    let secondOk = false; let secondPath = null;",
    "    try { secondPath = core.gitCommonDirFor(proj); secondOk = typeof secondPath === 'string' && secondPath.endsWith('.git'); }",
    "    catch (e) { secondOk = false; }",
    "    const beforeThird = versionCalls;",
    "    let thirdOk = false;",
    "    try { thirdOk = typeof core.gitCommonDirFor(proj) === 'string'; } catch (e) { thirdOk = false; }",
    "    console.log(JSON.stringify({ firstCode, secondOk, secondPath, beforeThird, thirdOk, versionCalls }));",
    "  }",
    "} finally {",
    "  realFs.rmSync(root, { recursive: true, force: true });",
    "}",
  ].join("\n");
  const proc = spawnSync(process.execPath, ["-e", childScript], {
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}

describe("#970 git version probe honors compound deadline and does not cache transient failures", () => {
  test("spent compound budget skips the --version probe", () => {
    const out = runGitProbeChild("deadline");
    expect(out.versionCalls).toBe(0);
    expect((out.error as { code?: unknown }).code).toBe("io");
    expect(String((out.error as { message?: unknown }).message)).toContain("timed out");
  }, 25_000);

  test("transient --version failure is retried instead of cached as unsupported", () => {
    const out = runGitProbeChild("transient-cache");
    expect(out.firstCode).toBe("io");
    expect(out.secondOk).toBe(true);
    expect(out.beforeThird).toBe(2);
    expect(out.thirdOk).toBe(true);
    expect(out.versionCalls).toBe(2);
  }, 25_000);
});

describe("#971 concurrent append accepts extension after trailing JSON-whitespace blank line", () => {
  test("two concurrent writers both succeed with sequential seqs after a whitespace tail", async () => {
    const { project, root, opts } = makeTemp("971");
    const run = createRun(project, { runId: "run-ws", ...opts });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, readFileSync(boardPath, "utf8") + "   ");

    const holder = Bun.spawn(["sleep", "5"]);
    const lockPath = `${boardPath}.lock`;
    try {
      writeFileSync(lockPath, `${holder.pid}:${"a".repeat(32)}`);
      const childScript = join(root, "writer.ts");
      writeFileSync(
        childScript,
        `import * as core from ${JSON.stringify(corePath)};\nconst [runDir, xdg, text] = process.argv.slice(2);\ntry { const m = core.appendBoardMessage(runDir, { from: "coordinator", text }, { xdgDataHome: xdg }); console.log(JSON.stringify({ ok: true, seq: m.seq, text })); } catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, msg: e.message, text })); }\n`,
      );
      const w1 = Bun.spawn([process.execPath, childScript, run.runDir, opts.xdgDataHome, "afterA"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const w2 = Bun.spawn([process.execPath, childScript, run.runDir, opts.xdgDataHome, "afterB"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      await Bun.sleep(700);
      holder.kill();
      await holder.exited;
      const out = (await Promise.all([new Response(w1.stdout).text(), new Response(w2.stdout).text()])).map(
        (line) => JSON.parse(line.trim()) as { ok: boolean; seq?: number; text?: string },
      );
      expect(out.every((entry) => entry.ok)).toBe(true);
      expect(out.map((entry) => entry.seq).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([2, 3]);
    } finally {
      holder.kill();
      await holder.exited;
    }
  }, 20_000);
});

describe("#972 parseRunRecord validates branch/headSha/projectDir strings", () => {
  test("control characters and oversized values fail closed invalid_json", () => {
    const { project, opts } = makeTemp("972");
    const run = createRun(project, { runId: "run-fields", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    const cases: Array<[string, Record<string, unknown>]> = [
      ["branch-control", { ...rec, branch: "main\nEVIL" }],
      ["branch-oversized", { ...rec, branch: "x".repeat(300_000) }],
      ["headSha-control", { ...rec, headSha: "abc\nEVIL" }],
      ["headSha-oversized", { ...rec, headSha: "a".repeat(300_000) }],
      ["projectDir-control", { ...rec, projectDir: `${String(rec.projectDir)}\nEVIL` }],
      ["projectDir-oversized", { ...rec, projectDir: `/${"x".repeat(70_000)}` }],
      ["createdAt-control", { ...rec, createdAt: "2026\nEVIL" }],
    ];
    for (const [label, value] of cases) {
      writeFileSync(runPath, JSON.stringify(value));
      const error = expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
      expect(error.message, label).toContain("run.json");
    }
    writeFileSync(runPath, JSON.stringify(rec));
    expect(loadRun(run.runDir, opts).runId).toBe("run-fields");
  });

  test("long valid branch and projectDir values remain loadable and createRun long paths round-trip", () => {
    const { root, project, opts } = makeTemp("972-compat");
    const run = createRun(project, { runId: "run-long-fields", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    const longBranch = `feature/${"b".repeat(1200)}`;
    const longProject = `/${"d".repeat(1200)}`;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, branch: longBranch, projectDir: longProject }),
    );
    const loaded = loadRun(run.runDir, opts);
    expect(loaded.branch).toBe(longBranch);
    expect(loaded.projectDir).toBe(longProject);

    const longDir = join(root, ...Array.from({ length: 6 }, (_, i) => `p${i}${"q".repeat(188)}`));
    mkdirSync(longDir, { recursive: true });
    expect(longDir.length).toBeGreaterThan(1024);
    const created = createRun(longDir, { runId: "run-long-path", ...opts });
    const reread = loadRun(created.runDir, opts);
    expect(reread.projectDir.length).toBeGreaterThan(1024);
    expect(reread.projectDir.endsWith(`p5${"q".repeat(188)}`)).toBe(true);
  });

  test("normal branch/headSha strings still load", () => {
    const { project, opts } = makeTemp("972-ok");
    const run = createRun(project, { runId: "run-fields-ok", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, branch: "feature/ok-branch", headSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" }),
    );
    const loaded = loadRun(run.runDir, opts);
    expect(loaded.branch).toBe("feature/ok-branch");
    expect(loaded.headSha).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });
});

describe("#973 partial released-tombstone write still unlinks the owner's lock", () => {
  test("short tombstone write + ENOSPC removes the leaked lock and keeps the next append fast", () => {
    const childScript = [
      'import * as fs from "node:fs";',
      'import { mock } from "bun:test";',
      'import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync } from "node:fs";',
      'import { join } from "node:path";',
      `const corePath = ${JSON.stringify(corePath)};`,
      "const realWriteSync = fs.writeSync;",
      "let armed = true;",
      'mock.module("node:fs", () => ({ ...fs, writeSync: (fd, buffer, offset, length, position) => {',
      '  if (armed && Buffer.isBuffer(buffer) && buffer.subarray(0, 9).toString("utf8") === "released:") {',
      "    armed = false;",
      "    realWriteSync(fd, buffer, offset ?? 0, 9, position);",
      '    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });',
      "  }",
      "  return realWriteSync(fd, buffer, offset, length, position);",
      "} }));",
      "const core = await import(corePath);",
      'const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "teamwork-r2-p3-973-"));',
      "try {",
      "  const proj = join(root, 'proj'); const xdg = join(root, 'xdg');",
      "  mkdirSync(proj, { recursive: true });",
      "  const opts = { xdgDataHome: xdg };",
      "  const run = core.createRun(proj, { goal: 'partial-tombstone', ...opts });",
      "  const lockPath = join(run.runDir, 'board.jsonl.lock');",
      "  const first = core.appendBoardMessage(run.runDir, { from: 'coordinator', text: 'one' }, opts);",
      "  const leaked = existsSync(lockPath);",
      "  const leakedContent = leaked ? readFileSync(lockPath, 'utf8') : null;",
      "  const t0 = Date.now();",
      "  let secondSeq = null; let secondError = null;",
      "  try { secondSeq = core.appendBoardMessage(run.runDir, { from: 'coordinator', text: 'two' }, opts).seq; }",
      "  catch (e) { secondError = e.code; }",
      "  console.log(JSON.stringify({ firstSeq: first.seq, lockLeakedAfterRelease: leaked, leakedStartsWithReleasedPrefix: leakedContent?.startsWith('released:') ?? null, secondSeq, secondError, secondElapsedMs: Date.now() - t0 }));",
      "} finally { rmSync(root, { recursive: true, force: true }); }",
    ].join("\n");
    const proc = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(proc.status).toBe(0);
    const result = JSON.parse(proc.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(result.firstSeq).toBe(1);
    expect(result.lockLeakedAfterRelease).toBe(false);
    expect(result.secondSeq).toBe(2);
    expect(result.secondError).toBeNull();
    expect(Number(result.secondElapsedMs)).toBeLessThan(500);
  }, 25_000);
});

describe("#995 validateViewAllIds ignores now member-map key id", () => {
  test("now{id:...} is status text, not an artifact id, and artifact uniqueness stays enforced", () => {
    const base = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-27T00:00:00Z",
      headline: "h",
      phase: { label: "p", index: 0, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "g",
      running_summary: "s",
      threads: [{ id: "th-1" }],
    };
    expect(() => validateView({ ...base, now: { id: "Working" } })).not.toThrow();
    expect(() =>
      validateView({ ...base, now: { id: "working" }, attention: [{ id: "working" }] }),
    ).not.toThrow();
    expect(() => validateView({ ...base, now: { alice: "ok" } })).not.toThrow();
    expectRunErrorCode(
      () =>
        validateView({
          ...base,
          attention: [{ id: "same" }],
          risks: [{ id: "same" }],
        }),
      "invalid_view",
    );
  });
});

describe("#1026 workflowTiers.inherit rejected on run.json read path", () => {
  test("loadRun fails invalid_json and tiers --list does not print inherit", async () => {
    const { project, xdg, opts } = makeTemp("1026");
    const run = createRun(project, { goal: "g", runId: "tiers-inherit", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, workflowTiers: { inherit: { id: "m", providerID: "p" } } }),
    );
    expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");

    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["tiers", run.runId, "--list", "--project", project], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      env,
      projectDir: project,
    });
    expect(code).not.toBe(0);
    expect(out.join("\n")).not.toContain("inherit=");
    expect(err.join("\n")).toContain("inherit");

    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, workflowTiers: { flash_lite: { id: "m", providerID: "p" } } }),
    );
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({
      flash_lite: { id: "m", providerID: "p" },
    });
  });
});

describe("#1048 relative HOME fails closed for the core store root", () => {
  test("storeRootPath throws invalid_input instead of resolving against cwd", () => {
    const { root } = makeTemp("1048");
    const childScript = [
      `const core = await import(${JSON.stringify(corePath)});`,
      "try {",
      "  const p = core.storeRootPath();",
      "  console.log(JSON.stringify({ ok: true, path: p }));",
      "} catch (e) {",
      "  console.log(JSON.stringify({ ok: false, code: e?.code, message: e?.message }));",
      "}",
    ].join("\n");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env["XDG_DATA_HOME"];
    delete env["XDG_CONFIG_HOME"];
    env["HOME"] = "relative-home";
    const proc = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      cwd: root,
      env,
      timeout: 15_000,
    });
    expect(proc.status).toBe(0);
    const result = JSON.parse(proc.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(result.ok).toBe(false);
    expect(result.code).toBe("invalid_input");
    expect(String(result.message)).toContain("absolute path");
  }, 20_000);
});

describe("#1049 acquireBoardLock write-failure cleanup never deletes a successor lock", () => {
  test("stalled failed token write leaves a reclaimed successor live and successful", async () => {
    const { root, project, opts } = makeTemp("1049");
    const run = createRun(project, { runId: "lock-race", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");

    const aScript = join(root, "a.ts");
    writeFileSync(
      aScript,
      [
        'import * as fs from "node:fs";',
        'import { mock } from "bun:test";',
        `const corePath = ${JSON.stringify(corePath)};`,
        "const realWriteSync = fs.writeSync;",
        "let armed = true;",
        "const waitCell = new Int32Array(new SharedArrayBuffer(4));",
        'mock.module("node:fs", () => ({',
        "  ...fs,",
        "  writeSync: (fd, buffer, offset, length, position) => {",
        "    if (armed && Buffer.isBuffer(buffer) && position === undefined) {",
        "      armed = false;",
        "      Atomics.wait(waitCell, 0, 0, 1300);",
        '      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });',
        "    }",
        "    return realWriteSync(fd, buffer, offset, length, position);",
        "  },",
        "}));",
        "const core = await import(corePath);",
        "const [runDir, xdg] = process.argv.slice(2);",
        "try {",
        "  core.appendBoardMessage(runDir, { from: 'coordinator', text: 'A' }, { xdgDataHome: xdg });",
        "  console.log('A_UNEXPECTED_OK');",
        "} catch (e) {",
        "  console.log('A_ERR:', e.code, e.message);",
        "}",
      ].join("\n"),
    );
    const bScript = join(root, "b.ts");
    writeFileSync(
      bScript,
      [
        `const core = await import(${JSON.stringify(corePath)});`,
        "const [runDir, xdg] = process.argv.slice(2);",
        "const waitCell = new Int32Array(new SharedArrayBuffer(4));",
        "let hooked = false;",
        "core.setBoardLockOwnershipCheckHookForTest((_lockPath, stage) => {",
        "  if (!hooked && stage === 'before-seq') {",
        "    hooked = true;",
        "    console.log('B_ACQUIRED_HOOK');",
        "    Atomics.wait(waitCell, 0, 0, 700);",
        "  }",
        "});",
        "try {",
        "  const m = core.appendBoardMessage(runDir, { from: 'coordinator', text: 'B' }, { xdgDataHome: xdg });",
        "  console.log('B_OK:', m.seq, m.text);",
        "} catch (e) {",
        "  console.log('B_ERR:', e.code, e.message);",
        "}",
      ].join("\n"),
    );

    const a = Bun.spawn([process.execPath, aScript, run.runDir, opts.xdgDataHome], {
      stdout: "pipe",
      stderr: "pipe",
    });
    for (let i = 0; i < 100 && !existsSync(lockPath); i += 1) {
      await Bun.sleep(10);
    }
    expect(existsSync(lockPath)).toBe(true);
    await Bun.sleep(150);
    const b = Bun.spawn([process.execPath, bScript, run.runDir, opts.xdgDataHome], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.all([a.exited, b.exited]);
    const aOut = await new Response(a.stdout).text();
    const bOut = await new Response(b.stdout).text();
    expect(aOut).toContain("A_ERR:");
    expect(bOut).toContain("B_ACQUIRED_HOOK");
    expect(bOut).toContain("B_OK:");
    expect(bOut).not.toContain("B_ERR:");
  }, 20_000);
});

describe("#1051 released tombstone is not unknown and does not block orphan reap", () => {
  test("boardLockStatus is healthy none and orphan reap succeeds for an aged released tombstone", () => {
    const { project, opts } = makeTemp("1051");
    const deadPid = findDeadPid();
    const run = createRun(project, { runId: "orphan-tombstone", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(join(run.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
    writeFileSync(lockPath, `released:${deadPid}:${"c".repeat(32)}`);
    const aged = new Date(Date.now() - 5000);
    utimesSync(lockPath, aged, aged);

    expect(boardLockStatus(run.runDir, opts)).toEqual({
      state: "none",
      lockPath,
      ownerPid: null,
    });
    expect(reapOrphanRunDir(run.runDir, opts)).toBe(true);
  });

  test("CLI status exits 0 for a leftover released tombstone", () => {
    const { project, xdg, opts } = makeTemp("1051-cli");
    const deadPid = findDeadPid();
    const run = createRun(project, { runId: "status-tombstone", ...opts });
    writeFileSync(
      join(run.runDir, "board.jsonl.lock"),
      `released:${deadPid}:${"d".repeat(32)}`,
    );
    const proc = spawnSync(process.execPath, [cliPath, "status", "--project", project], {
      encoding: "utf8",
      env: { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg },
      timeout: 15_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stdout).not.toContain("board lock unknown");
    expect(proc.stderr).not.toContain("WARN: unknown board lock");
  }, 20_000);
});

describe("#1070 addMember enforces killed-tombstone session uniqueness", () => {
  test("sessionID of a killed member cannot be bound by a new addMember", () => {
    const { project, opts } = makeTemp("1070");
    const run = createRun(project, { goal: "killed session reuse", ...opts });
    addMember(
      run.runDir,
      { name: "verifier-1", role: "verifier", sessionID: "sess-killed", workspace: { mode: "inherit" } },
      opts,
    );
    markMemberKilled(run.runDir, "verifier-1", opts);
    addMember(
      run.runDir,
      { name: "verifier-2", role: "verifier", workspace: { mode: "inherit" } },
      opts,
    );
    expectRunErrorCode(
      () => bindMemberSession(run.runDir, "verifier-2", "sess-killed", "verifier", opts),
      "invalid_member",
    );
    expectRunErrorCode(
      () =>
        addMember(
          run.runDir,
          { name: "verifier-3", role: "verifier", sessionID: "sess-killed", workspace: { mode: "inherit" } },
          opts,
        ),
      "invalid_member",
    );
    const bySession = memberBySession(run.runDir, "sess-killed", opts);
    expect(bySession?.name).toBe("verifier-1");
    expect(bySession?.state).toBe("killed");
    expect(getMember(run.runDir, "verifier-1", opts).state).toBe("killed");
    expectRunErrorCode(() => getMember(run.runDir, "verifier-3", opts), "invalid_member");
  });
});
}

// ---------------------------------------------------------------------------
// #1111/#1112/#1113/#1143 session uniqueness, append targets, own-property inputs
// ---------------------------------------------------------------------------
{
const corePath = join(import.meta.dir, "../../src/core/index.ts");


function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-r3-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): RunError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  const runError = caught as RunError;
  expect(runError.code).toBe(code);
  return runError;
}

function withPrototype<T>(props: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) {
        delete (Object.prototype as Record<string, unknown>)[key];
      } else {
        Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
  }
}

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function spawnBinder(scriptPath: string, input: Record<string, string>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, BIND_INPUT: JSON.stringify(input) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function waitForPath(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Wave P2 core-store regressions", () => {
  test("#1111 concurrent bindMemberSession across two runs allows only one binding", async () => {
    const { root, xdg, project, opts } = makeTemp();
    for (let i = 0; i < 100; i += 1) {
      const filler = createRun(project, {
        runId: `filler-${String(i).padStart(3, "0")}`,
        now: "2030-01-01T00:00:00.000Z",
        ...opts,
      });
      addMember(filler.runDir, { name: "filler-member" }, opts);
    }
    const pairs: Array<{ a: string; b: string }> = [];
    for (let t = 0; t < 5; t += 1) {
      const a = createRun(project, { runId: `run-a-${t}`, now: "2000-01-01T00:00:00.000Z", ...opts });
      const b = createRun(project, { runId: `run-b-${t}`, now: "2000-01-01T00:00:00.000Z", ...opts });
      addMember(a.runDir, { name: "alice" }, opts);
      addMember(b.runDir, { name: "bob", role: "monitor" }, opts);
      pairs.push({ a: a.runDir, b: b.runDir });
    }
    const scriptPath = join(root, "binder.ts");
    writeFileSync(
      scriptPath,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        `const core = await import(${JSON.stringify(corePath)});`,
        "const input = JSON.parse(process.env.BIND_INPUT ?? '{}');",
        "writeFileSync(input.ready, String(process.pid));",
        "while (!existsSync(input.go)) { await new Promise((resolve) => setTimeout(resolve, 1)); }",
        "try {",
        "  const member = core.bindMemberSession(input.runDir, input.member, input.sid, null, { xdgDataHome: input.xdg });",
        "  console.log(JSON.stringify({ ok: true, name: member.name, sessionID: member.sessionID, role: member.role }));",
        "} catch (error) {",
        "  console.log(JSON.stringify({ ok: false, code: error?.code, message: error?.message }));",
        "}",
      ].join("\n"),
    );

    for (let t = 0; t < 5; t += 1) {
      const sid = `ses_R3_RACE_${t}`;
      const go = join(root, `go-${t}`);
      const readyA = join(root, `ready-a-${t}`);
      const readyB = join(root, `ready-b-${t}`);
      const pair = pairs[t] as { a: string; b: string };
      const childA = spawnBinder(scriptPath, {
        runDir: pair.a,
        member: "alice",
        sid,
        xdg,
        go,
        ready: readyA,
      });
      const childB = spawnBinder(scriptPath, {
        runDir: pair.b,
        member: "bob",
        sid,
        xdg,
        go,
        ready: readyB,
      });
      await Promise.all([waitForPath(readyA), waitForPath(readyB)]);
      writeFileSync(go, "");
      const [resultA, resultB] = await Promise.all([childA, childB]);
      expect(resultA.status, resultA.stderr).toBe(0);
      expect(resultB.status, resultB.stderr).toBe(0);
      const parsedA = JSON.parse(resultA.stdout.trim()) as {
        ok: boolean;
        name?: string;
        sessionID?: string;
        code?: string;
        message?: string;
      };
      const parsedB = JSON.parse(resultB.stdout.trim()) as {
        ok: boolean;
        name?: string;
        sessionID?: string;
        code?: string;
        message?: string;
      };
      const successes = [parsedA, parsedB].filter((entry) => entry.ok);
      const failures = [parsedA, parsedB].filter((entry) => !entry.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.code).toBe("invalid_member");
      expect(failures[0]?.message).toContain(`session ${sid} is already bound to another member`);

      const boundA = memberBySession(pair.a, sid, opts);
      const boundB = memberBySession(pair.b, sid, opts);
      expect([boundA, boundB].filter((member) => member !== null)).toHaveLength(1);
      const winner = successes[0]?.name;
      expect(boundA?.name ?? null).toBe(winner === "alice" ? "alice" : null);
      expect(boundB?.name ?? null).toBe(winner === "bob" ? "bob" : null);
    }
  }, 60_000);

  test("#1112 appendBoardMessage refuses @#main, unknown and archived channel addresses before writing", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-channel-targets", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    archiveChannel(run.runDir, "ops", opts);

    const mainError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#main status" }, opts),
      "invalid_board_message",
    );
    expect(mainError.message).toContain("@#main");
    expect(mainError.message).toContain("@all");

    const unknownError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ghost ping" }, opts),
      "invalid_board_message",
    );
    expect(unknownError.message).toContain("unknown channel");

    const archivedError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ops ping" }, opts),
      "invalid_board_message",
    );
    expect(archivedError.message).toContain("archived channel");

    const explicitMain = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "status", mentions: ["@#main"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitMain.message).toContain("@all");

    const explicitGhost = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "ping", mentions: ["@#ghost"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitGhost.message).toContain("unknown channel");

    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    const reserved = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "@#all standup @#here roll call" },
      opts,
    );
    expect(reserved.channels).toEqual([]);
    expect(reserved.mentions).toEqual([]);
  });

  test("#1113 appendBoardMessage refuses unknown, killed and inactive member mentions before writing", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-member-mentions", ...opts });
    addMember(run.runDir, { name: "bob" }, opts);
    markMemberKilled(run.runDir, "bob", opts);
    addMember(run.runDir, { name: "carol" }, opts);
    updateMember(run.runDir, "carol", { state: "stopped" }, opts);

    const unknownError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@ghost hello" }, opts),
      "invalid_board_message",
    );
    expect(unknownError.message).toContain("unknown member");

    const killedError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@bob hello" }, opts),
      "invalid_board_message",
    );
    expect(killedError.message).toContain("killed member");

    const inactiveError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@carol hello" }, opts),
      "invalid_board_message",
    );
    expect(inactiveError.message).toContain("inactive member");

    const explicitUnknown = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "hello", mentions: ["ghost"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitUnknown.message).toContain("unknown member");

    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    addMember(run.runDir, { name: "alpha-1" }, opts);
    const live = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "@alpha brief @all notice" },
      opts,
    );
    expect(live.mentions).toEqual(["alpha", "all"]);
    expect(live.seq).toBe(1);
  });

  test("#1143 exported core inputs read only own properties", () => {
    const { project, opts } = makeTemp();
    const run1 = createRun(project, { runId: "own-r1", ...opts });

    const inheritedChannel = expectCode(
      () =>
        createChannel(
          run1.runDir,
          Object.create({ name: "shadowchan", topic: "inherited-topic", creator: "coordinator" }) as {
            name: string;
          },
          opts,
        ),
      "invalid_member",
    );
    expect(inheritedChannel.message).toContain("channel name");
    const ownChannel = createChannel(
      run1.runDir,
      Object.assign(
        Object.create({ topic: "inherited-topic", creator: "ghost" }),
        { name: "ownchan" },
      ) as { name: string },
      opts,
    );
    expect(ownChannel).toMatchObject({ name: "ownchan", topic: "", creator: "coordinator" });
    const channelsAfter = loadMembers(run1.runDir, opts).channels;
    expect(channelsAfter.some((channel) => channel.name === "shadowchan")).toBe(false);
    expect(channelsAfter.filter((channel) => channel.name === "ownchan")).toHaveLength(1);

    expectCode(() => assertModelAvailable(Object.create({ quotaRemaining: 5 })), "invalid_input");
    expectCode(() => assertModelAvailable({ quotaRemaining: 0 }), "quota_exhausted");
    const inheritedCredits = Object.create({ useCredits: true, creditsAvailable: true });
    inheritedCredits.quotaRemaining = 0;
    expectCode(() => assertModelAvailable(inheritedCredits), "quota_exhausted");
    expect(() => assertModelAvailable({ quotaRemaining: 0, useCredits: true })).not.toThrow();
    expect(() => assertModelAvailable({ quotaRemaining: 0, creditsAvailable: true })).not.toThrow();
    expect(() => assertModelAvailable({ quotaRemaining: 5 })).not.toThrow();

    const run2 = createRun(project, { runId: "own-r2", ...opts });
    writeFileSync(join(run2.runDir, "run.json"), "not-json");
    expectCode(
      () =>
        repairRun(
          run2.runDir,
          Object.create({ projectDir: project, goal: "inherited-goal" }) as { projectDir: string },
          opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(join(run2.runDir, "run.json"), "utf8")).toBe("not-json");
    const repaired = repairRun(
      run2.runDir,
      Object.assign(
        Object.create({ goal: "inherited-goal", createdAt: "2020-01-01T00:00:00.000Z" }),
        { projectDir: project },
      ) as { projectDir: string },
      opts,
    );
    expect(repaired.restored).toBe(true);
    const rebuilt = JSON.parse(readFileSync(join(run2.runDir, "run.json"), "utf8")) as {
      goal?: string;
      createdAt?: string;
    };
    expect(rebuilt.goal).toBeUndefined();
    expect(rebuilt.createdAt).not.toBe("2020-01-01T00:00:00.000Z");

    const run3 = createRun(project, { runId: "own-r3", ...opts });
    addMember(run3.runDir, { name: "alice", role: "worker" }, opts);
    const alice = loadMembers(run3.runDir, opts).members.find((member) => member.name === "alice");
    expect(alice).toBeDefined();
    const inheritedStall = detectStall(
      Object.create({
        members: [alice],
        board: [{ seq: 1, from: "coordinator", text: "hi", mentions: [], channel: "main", channels: [], kind: "message" }],
        channels: [],
        doneSeq: null,
      }),
    );
    expect(inheritedStall.stalled).toBe(false);
    expect(inheritedStall.summary).toBe("not stalled: no live non-monitor members");
  });

  test("#1143 exported core inputs ignore in-process Object.prototype properties", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "own-proto-r1", ...opts });
    const corruptRun = createRun(project, { runId: "own-proto-r2", ...opts });
    writeFileSync(join(corruptRun.runDir, "run.json"), "not-json");
    addMember(run.runDir, { name: "alice", role: "worker" }, opts);
    const alice = loadMembers(run.runDir, opts).members.find((member) => member.name === "alice");

    const results = withPrototype(
      {
        name: "protoshadow",
        topic: "proto-topic",
        creator: "ghost",
        quotaRemaining: 5,
        useCredits: true,
        creditsAvailable: true,
        projectDir: project,
        goal: "proto-goal",
        createdAt: "2020-01-01T00:00:00.000Z",
        members: [alice],
        board: [],
        channels: [],
        doneSeq: null,
      },
      () => {
        const channelError = expectCode(
          () => createChannel(run.runDir, {} as { name: string }, opts),
          "invalid_member",
        );
        const availabilityError = expectCode(
          () => assertModelAvailable({} as { quotaRemaining: number }),
          "invalid_input",
        );
        const exhaustedError = expectCode(
          () => assertModelAvailable({ quotaRemaining: 0 }),
          "quota_exhausted",
        );
        const repairError = expectCode(
          () => repairRun(corruptRun.runDir, {} as { projectDir: string }, opts),
          "invalid_input",
        );
        const stall = detectStall(Object.create(Object.prototype));
        return { channelError, availabilityError, exhaustedError, repairError, stall };
      },
    );
    expect(results.channelError.message).toContain("channel name");
    expect(results.availabilityError.message).toContain("quotaRemaining");
    expect(results.exhaustedError.message).toContain("quota exhausted");
    expect(results.repairError.message).toContain("projectDir");
    expect(results.stall.stalled).toBe(false);
    expect(results.stall.summary).toBe("not stalled: no live non-monitor members");
    expect(loadMembers(run.runDir, opts).channels.some((channel) => channel.name === "protoshadow")).toBe(false);
    expect(readFileSync(join(corruptRun.runDir, "run.json"), "utf8")).toBe("not-json");
  });
});
}

// ---------------------------------------------------------------------------
// #1114-#1123/#1144/#1150/#1161/#1175/#1272 waves: publish crash, cross-run session, depth lock, long paths, own inputs, repair, workflow depth, artifacts, containment
// ---------------------------------------------------------------------------
{
const corePath = fileURLToPath(new URL("../../src/core/index.ts", import.meta.url));


interface Fixture {
  root: string;
  xdg: string;
  project: string;
}

function makeFixture(label: string): Fixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectCode(fn: () => unknown, code: core.RunErrorCode): void {
  const error = captureError(fn);
  expect(error).toBeInstanceOf(core.RunError);
  expect((error as InstanceType<typeof core.RunError>).code).toBe(code);
}

const VALID_VIEW = (): Record<string, unknown> => ({
  version: 1,
  as_of_seq: 0,
  updated_at: "2026-12-27T00:00:00Z",
  headline: "ORIGINAL",
  phase: { label: "P", index: 0, total: 1 },
  attention: [],
  workstreams: [],
  milestones: [],
  risks: [],
  goal: "g",
  running_summary: "s",
  threads: [{ id: "t1" }],
});

const VALID_PLAN = (): Record<string, unknown> => ({
  goal: { title: "one two three four", line: "line one" },
  tasks: { coordinator: "do work" },
  threads: [{ id: "t1", title: "T", goal: "G", tasks: "do work" }],
});

describe("Wave P3 core-store remediation", () => {
  test("#1114 SIGKILL during run.json link leaves a marker-backed reapable orphan", () => {
    const { root, xdg, project } = makeFixture("1114");
    const childPath = join(root, "child.ts");
    writeFileSync(
      childPath,
      [
        'import * as fs from "node:fs";',
        'import { mock } from "bun:test";',
        "const realLinkSync = fs.linkSync;",
        "mock.module(\"node:fs\", () => ({",
        "  ...fs,",
        "  linkSync(src: unknown, dst: unknown, ...rest: unknown[]) {",
        '    if (String(dst).endsWith("/run.json")) process.kill(process.pid, "SIGKILL");',
        "    return (realLinkSync as (...args: unknown[]) => unknown)(src, dst, ...rest);",
        "  },",
        "}));",
        `const core = await import(${JSON.stringify(corePath)});`,
        "core.createRun(process.env.TW_PROJECT, {",
        '  runId: "run-crash",',
        "  xdgDataHome: process.env.TW_XDG,",
        '  now: "2026-01-01T00:00:00.000Z",',
        "});",
        'console.log("UNEXPECTED_SUCCESS");',
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath], {
      env: { ...process.env, TW_PROJECT: project, TW_XDG: xdg },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.signal, `child stderr: ${res.stderr}`).toBe("SIGKILL");
    const runDir = join(
      xdg,
      "opencode",
      "teamwork",
      core.projectKeyForProjectDir(project),
      "run-crash",
    );
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(join(runDir, "run.json"))).toBe(false);
    expect(existsSync(join(runDir, "create-owner"))).toBe(true);
    expect(core.reapOrphanRunDir(runDir, { xdgDataHome: xdg })).toBe(true);
    const recreated = core.createRun(project, { runId: "run-crash", xdgDataHome: xdg });
    expect(recreated.runId).toBe("run-crash");
    expect(recreated.goal).toBeUndefined();
    expect(existsSync(join(recreated.runDir, "create-owner"))).toBe(false);
  });

  test("#1115 addMember refuses a sessionID bound in another run", () => {
    const { xdg, project } = makeFixture("1115");
    const opts = { xdgDataHome: xdg };
    const sid = "ses_crossrun_shared";
    const runA = core.createRun(project, { runId: "run-a", ...opts });
    const runB = core.createRun(project, { runId: "run-b", ...opts });
    const runC = core.createRun(project, { runId: "run-c", ...opts });
    core.addMember(runA.runDir, { name: "alice" }, opts);
    core.addMember(runB.runDir, { name: "bob" }, opts);
    core.bindMemberSession(runA.runDir, "alice", sid, null, opts);
    expectCode(() => core.bindMemberSession(runB.runDir, "bob", sid, null, opts), "invalid_member");
    expectCode(
      () => core.addMember(runC.runDir, { name: "carol", sessionID: sid }, opts),
      "invalid_member",
    );
    expect(core.memberBySession(runC.runDir, sid, opts)).toBeNull();
    expect(core.listMembers(runC.runDir, opts).some((member) => member.name === "carol")).toBe(false);
    // An unshared session ID still binds normally.
    const fresh = core.addMember(runC.runDir, { name: "dave", sessionID: "ses_fresh" }, opts);
    expect(fresh.sessionID).toBe("ses_fresh");
  });

  test(
    "#1116 workflow-depth lock fails closed after malformed-lock reclaim instead of losing updates",
    async () => {
      const { root, xdg, project } = makeFixture("1116");
      const p1Done = join(root, "p1.done");
      const p2Waiting = join(root, "p2.waiting");
      const p1Path = join(root, "p1.ts");
      const p2Path = join(root, "p2.ts");
      writeFileSync(
        p1Path,
        [
          'import * as fs from "node:fs";',
          'import { mock } from "bun:test";',
          "const realWriteSync = fs.writeSync;",
          "const sleeper = new Int32Array(new SharedArrayBuffer(4));",
          "let armed = true;",
          "mock.module(\"node:fs\", () => ({",
          "  ...fs,",
          "  writeSync(fd: unknown, buffer: unknown, ...rest: unknown[]) {",
          '    if (armed && Buffer.isBuffer(buffer) && buffer.toString("utf8").startsWith(process.pid + ":")) {',
          "      armed = false;",
          "      const until = Date.now() + 2200;",
          "      while (Date.now() < until) Atomics.wait(sleeper, 0, 0, 20);",
          "    }",
          "    return (realWriteSync as (...args: unknown[]) => unknown)(fd, buffer, ...rest);",
          "  },",
          "}));",
          `const core = await import(${JSON.stringify(corePath)});`,
          "const [proj, xdgData] = process.argv.slice(2);",
          'const fs2 = require("node:fs") as typeof import("node:fs");',
          "try {",
          '  core.saveWorkflowSessionDepth(proj, "p1-session", 1, { xdgDataHome: xdgData });',
          '  fs2.writeFileSync(process.env.TW_P1_DONE!, "done");',
          '  console.log("P1=OK");',
          "} catch (e) {",
          '  fs2.writeFileSync(process.env.TW_P1_DONE!, "done");',
          '  console.log("P1=ERR code=" + String((e as { code?: unknown }).code));',
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        p2Path,
        [
          'import * as fs from "node:fs";',
          'import { mock } from "bun:test";',
          "const realOpenSync = fs.openSync;",
          "const sleeper = new Int32Array(new SharedArrayBuffer(4));",
          "let paused = false;",
          "mock.module(\"node:fs\", () => ({",
          "  ...fs,",
          "  openSync(p: unknown, flags: unknown, mode?: unknown) {",
          '    if (!paused && String(p).includes("workflow-depths.json.tmp-")) {',
          "      paused = true;",
          '      fs.writeFileSync(process.env.TW_P2_WAITING!, "waiting");',
          "      while (!fs.existsSync(process.env.TW_P1_DONE!)) Atomics.wait(sleeper, 0, 0, 20);",
          "    }",
          "    return (realOpenSync as (...args: unknown[]) => unknown)(p, flags, mode);",
          "  },",
          "}));",
          `const core = await import(${JSON.stringify(corePath)});`,
          "const [proj, xdgData] = process.argv.slice(2);",
          "try {",
          '  core.saveWorkflowSessionDepth(proj, "p2-session", 2, { xdgDataHome: xdgData });',
          '  console.log("P2=OK");',
          "} catch (e) {",
          '  console.log("P2=ERR code=" + String((e as { code?: unknown }).code));',
          "}",
          "",
        ].join("\n"),
      );
      const env = { ...process.env, TW_P1_DONE: p1Done, TW_P2_WAITING: p2Waiting };
      const p1 = Bun.spawn([process.execPath, p1Path, project, xdg], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const storeDir = join(xdg, "opencode", "teamwork");
      let lockPath = "";
      for (let i = 0; i < 2000 && lockPath === ""; i += 1) {
        try {
          for (const key of readdirSync(storeDir)) {
            const candidate = join(storeDir, key, "workflow-depths.json.lock");
            if (existsSync(candidate)) {
              lockPath = candidate;
              break;
            }
          }
        } catch {
          // store dir not created yet
        }
        if (lockPath === "") await Bun.sleep(2);
      }
      expect(lockPath).not.toBe("");
      const p2 = Bun.spawn([process.execPath, p2Path, project, xdg], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out1, out2] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p2.stdout).text(),
      ]);
      await Promise.all([p1.exited, p2.exited]);
      expect(out1.trim()).toBe("P1=ERR code=io");
      expect(out2.trim()).toBe("P2=OK");
      const depths = core.loadWorkflowSessionDepths(project, { xdgDataHome: xdg });
      expect(depths["p2-session"]).toBe(2);
      expect(depths["p1-session"]).toBeUndefined();
    },
    30_000,
  );

  test("#1117 createMemberWorkspace accepts long project paths up to the run-record cap", () => {
    const root = makeRoot("1117");
    const xdg = join(root, "xdg");
    const segments = Array.from({ length: 6 }, (_, i) => `seg${i}-${"x".repeat(190)}`);
    const deep = join(root, ...segments);
    mkdirSync(deep, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(deep, { runId: "run-longpath", ...opts });
    expect(run.projectDir).toBe(deep);
    core.addMember(run.runDir, { name: "alice" }, opts);
    const ws = core.createMemberWorkspace(run.runDir, deep, "alice", "inherit", opts);
    expect(ws).toEqual({ mode: "inherit", path: deep, rootDir: deep });
    const reloaded = core.getMember(run.runDir, "alice", opts);
    expect(reloaded.workspace.path).toBe(deep);
    expect(reloaded.workspace.rootDir).toBe(deep);
  });

  test("#1118 legacy raw-byte goal payloads remain loadable while raw-oversized goals still fail", () => {
    const { xdg, project } = makeFixture("1118");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-legacy", goal: "seed", ...opts });
    const runPath = join(run.runDir, "run.json");
    const record = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    const legacyGoal = "\n".repeat(40_000);
    expect(Buffer.byteLength(legacyGoal)).toBeLessThanOrEqual(core.MAX_GOAL_BYTES);
    expect(core.persistedJsonStringBytes(legacyGoal)).toBeGreaterThan(core.MAX_GOAL_BYTES);
    writeFileSync(runPath, `${JSON.stringify({ ...record, goal: legacyGoal }, null, 2)}\n`);
    const loaded = core.loadRun(run.runDir, opts);
    expect(loaded.goal).toBe(legacyGoal);
    const listing = core.listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-legacy"]);
    expect(listing.corrupt).toEqual([]);

    writeFileSync(
      runPath,
      `${JSON.stringify({ ...record, goal: "g".repeat(core.MAX_GOAL_BYTES + 1) }, null, 2)}\n`,
    );
    expectCode(() => core.loadRun(run.runDir, opts), "invalid_json");
  });

  test("#1120 listRunsDetailed/listRuns validate projectDir instead of resolving cwd or throwing TypeError", () => {
    const { xdg, project } = makeFixture("1120");
    const opts = { xdgDataHome: xdg };
    core.createRun(project, { runId: "cwd-only-run", ...opts });
    const savedCwd = process.cwd();
    try {
      process.chdir(project);
      expectCode(() => core.listRunsDetailed("", opts), "invalid_project_dir");
      expectCode(() => core.listRuns("", opts), "invalid_project_dir");
      expectCode(() => core.listRunsDetailed("   ", opts), "invalid_project_dir");
      for (const bad of [null, 123, undefined]) {
        expectCode(() => core.listRunsDetailed(bad as unknown as string, opts), "invalid_project_dir");
      }
    } finally {
      process.chdir(savedCwd);
    }
  });

  test("#1121 workflow active/pending parsers ignore inherited prototype fields", () => {
    const { xdg, project } = makeFixture("1121");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-proto", ...opts });
    const pendingPath = join(run.runDir, "pending-session-removals.json");
    const key = core.projectKeyForProjectDir(project);
    const activePath = join(xdg, "opencode", "teamwork", key, "workflow-depth-active.json");
    mkdirSync(join(xdg, "opencode", "teamwork", key), { recursive: true });
    writeFileSync(pendingPath, "{}\n");
    writeFileSync(activePath, "{}\n");
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
    expectCode(() => core.setWorkflowSessionDepthActive(project, "new-session", true, opts), "invalid_json");

    const proto = Object.prototype as unknown as Record<string, unknown>;
    writeFileSync(pendingPath, "{}\n");
    writeFileSync(activePath, "{}\n");
    proto["version"] = 1;
    proto["pending"] = ["polluted-pending-id"];
    proto["active"] = ["polluted-active-id"];
    try {
      expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
      expectCode(
        () => core.setWorkflowSessionDepthActive(project, "new-session", true, opts),
        "invalid_json",
      );
      expect(readFileSync(activePath, "utf8")).toBe("{}\n");
    } finally {
      delete proto["version"];
      delete proto["pending"];
      delete proto["active"];
    }
  });

  test("#1122 resolveRunDir and repairRun run projectStoreKeys under the compound git deadline", () => {
    const { root } = makeFixture("1122");
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (args: string[], cwd = repo): void => {
      const r = spawnSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr)}`);
    };
    git(["init", "-q"]);
    git(["config", "user.email", "a@b.c"]);
    git(["config", "user.name", "a"]);
    writeFileSync(join(repo, "f"), "x\n");
    git(["add", "f"]);
    git(["commit", "-qm", "init"]);
    const wt = join(root, "wt1");
    git(["worktree", "add", "-q", "-b", "w1", wt]);
    git(["config", "filter.a=b.clean", "cat"]);
    const childPath = join(root, "deadline-child.ts");
    writeFileSync(
      childPath,
      [
        'import * as realFs from "node:fs";',
        'import * as realCp from "node:child_process";',
        'import { mock } from "bun:test";',
        `import { join } from "node:path";`,
        "const realSpawnSync = realCp.spawnSync;",
        "const realNow = Date.now;",
        "let offset = 0;",
        "let trigger = false;",
        "Date.now = () => realNow() + offset;",
        "const isConfigSurvey = (a: string[]) => a.includes('config') && a.includes('--list') && a.includes('--show-scope');",
        'mock.module("node:child_process", () => ({',
        "  ...realCp,",
        "  spawnSync: (cmd: unknown, args: unknown, opts: unknown) => {",
        "    const a = Array.isArray(args) ? args.map(String) : [];",
        "    if (isConfigSurvey(a)) {",
        "      const r = (realSpawnSync as (...x: unknown[]) => unknown)(cmd, args, opts) as { stdout?: unknown };",
        "      if (trigger && String(r.stdout ?? '').includes('filter.a=b.clean')) offset += 31_000;",
        "      return r;",
        "    }",
        "    return (realSpawnSync as (...x: unknown[]) => unknown)(cmd, args, opts);",
        "  },",
        "}));",
        "const core = await import(process.env.TW_CORE!);",
        "const repoDir = process.env.TW_REPO!;",
        "const xdg = process.env.TW_XDG!;",
        "const realGit = Bun.which('git');",
        "if (!realGit) throw new Error('git not found');",
        "core.setGitPathForTest(realGit);",
        "const run = core.createRun(repoDir, { runId: 'run-deadline', xdgDataHome: xdg });",
        "realFs.rmSync(join(run.runDir, 'run.json'));",
        "const out: Record<string, unknown> = {};",
        "trigger = true;",
        "try {",
        "  core.resolveRunDir(repoDir, 'run-none', { xdgDataHome: xdg });",
        "  out.resolve = 'OK';",
        "} catch (e) {",
        "  out.resolve = { code: (e as { code?: unknown }).code, message: String((e as { message?: unknown }).message) };",
        "}",
        "offset = 0;",
        "try {",
        "  core.repairRun(run.runDir, { projectDir: repoDir }, { xdgDataHome: xdg });",
        "  out.repair = 'OK';",
        "} catch (e) {",
        "  out.repair = { code: (e as { code?: unknown }).code, message: String((e as { message?: unknown }).message) };",
        "}",
        "console.log(JSON.stringify(out));",
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath], {
      env: { ...process.env, TW_CORE: corePath, TW_REPO: repo, TW_XDG: join(root, "xdg") },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const lines = res.stdout.trim().split("\n").filter(Boolean);
    const out = JSON.parse(lines[lines.length - 1] ?? "{}") as Record<
      string,
      unknown
    >;
    for (const field of ["resolve", "repair"]) {
      const value = out[field] as { code?: unknown; message?: unknown };
      expect(value.code, `${field}: ${JSON.stringify(value)}`).toBe("io");
      expect(String(value.message)).toContain("timed out");
    }
  });

  test("#1123 members.json requires unarchived main channel and repairMembers restores malformed registries", () => {
    const { xdg, project } = makeFixture("1123");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-main", ...opts });
    const membersPath = join(run.runDir, "members.json");
    const base = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
    const variants: ReadonlyArray<readonly [string, unknown[]]> = [
      ["missing-main", []],
      ["archived-main", [{ name: "main", topic: "", creator: "coordinator", archived: true }]],
    ];
    for (const [label, channels] of variants) {
      writeFileSync(
        membersPath,
        `${JSON.stringify({ ...base, channels }, null, 2)}\n`,
      );
      expectCode(() => core.loadMembers(run.runDir, opts), "invalid_member");
      expectCode(
        () => core.appendBoardMessage(run.runDir, { from: "coordinator", text: label }, opts),
        "invalid_member",
      );
      const repaired = core.repairMembers(run.runDir, opts);
      expect(repaired.restored).toBe(true);
      expect(repaired.quarantinePath).not.toBeNull();
      const healed = core.loadMembers(run.runDir, opts);
      expect(healed.channels.map((channel) => channel.name)).toContain("main");
      expect(healed.channels.find((channel) => channel.name === "main")?.archived).toBe(false);
    }
  });

  test("#1144 workflow depth keys reject C1 controls and enforce persisted JSON byte cap", () => {
    const { xdg, project } = makeFixture("1144");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-c1", ...opts });
    const key = core.projectKeyForProjectDir(project);
    const dir = join(xdg, "opencode", "teamwork", key);
    mkdirSync(dir, { recursive: true });
    const c1 = "ses\u0085C1";
    expectCode(() => core.saveWorkflowSessionDepth(project, c1, 2, opts), "invalid_input");
    expectCode(() => core.recordPendingSessionRemoval(run.runDir, c1, opts), "invalid_input");
    expectCode(() => core.setWorkflowSessionDepthActive(project, c1, true, opts), "invalid_input");

    const quoted = '"'.repeat(1024);
    expect(Buffer.byteLength(quoted)).toBeLessThanOrEqual(1024);
    expect(core.persistedJsonStringBytes(quoted)).toBe(2048);
    expectCode(() => core.saveWorkflowSessionDepth(project, quoted, 3, opts), "invalid_input");

    const atCap = '"'.repeat(512);
    expect(core.persistedJsonStringBytes(atCap)).toBe(1024);
    core.saveWorkflowSessionDepth(project, atCap, 1, opts);
    expect(core.loadWorkflowSessionDepths(project, opts)[atCap]).toBe(1);

    const depthsPath = join(dir, "workflow-depths.json");
    writeFileSync(depthsPath, `${JSON.stringify({ "ses\u0085stored": 1 })}\n`);
    expectCode(() => core.loadWorkflowSessionDepths(project, opts), "invalid_json");
    writeFileSync(depthsPath, `${JSON.stringify({ [quoted]: 1 })}\n`);
    expectCode(() => core.loadWorkflowSessionDepths(project, opts), "invalid_json");
    writeFileSync(depthsPath, "{}\n");

    const pendingPath = join(run.runDir, "pending-session-removals.json");
    writeFileSync(pendingPath, `${JSON.stringify({ version: 1, pending: [c1] })}\n`);
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
    writeFileSync(pendingPath, `${JSON.stringify({ version: 1, pending: [quoted] })}\n`);
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");

    const activePath = join(dir, "workflow-depth-active.json");
    writeFileSync(activePath, `${JSON.stringify({ version: 1, active: [c1] })}\n`);
    expectCode(() => core.setWorkflowSessionDepthActive(project, "ok", true, opts), "invalid_json");
  });

  test("#1150 artifact validators reject non-enumerable own properties and hidden toJSON", () => {
    const { xdg, project } = makeFixture("1150");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "r1", ...opts });
    expect(() => core.validateView(VALID_VIEW())).not.toThrow();
    expect(() => core.validatePlan(VALID_PLAN())).not.toThrow();
    const baseView = core.writeView(run.runDir, VALID_VIEW(), opts);

    const withHiddenToJson = VALID_VIEW();
    Object.defineProperty(withHiddenToJson, "toJSON", {
      enumerable: false,
      configurable: true,
      value: () => ({ ...VALID_VIEW(), headline: "REWRITTEN" }),
    });
    expectCode(() => core.validateView(withHiddenToJson), "invalid_view");
    expectCode(() => core.writeView(run.runDir, withHiddenToJson, opts), "invalid_view");
    expect(core.loadView(run.runDir, opts)?.headline).toBe(baseView.headline);

    const withHiddenField = VALID_PLAN();
    Object.defineProperty(withHiddenField, "hidden", {
      enumerable: false,
      configurable: true,
      value: "SECRET",
    });
    expectCode(() => core.validatePlan(withHiddenField), "invalid_plan");
    expectCode(() => core.writePlan(run.runDir, withHiddenField, opts), "invalid_plan");

    const hiddenRequiredView = VALID_VIEW();
    delete hiddenRequiredView["headline"];
    Object.defineProperty(hiddenRequiredView, "headline", {
      enumerable: false,
      configurable: true,
      value: "HIDDEN_REQUIRED",
    });
    expectCode(() => core.validateView(hiddenRequiredView), "invalid_view");

    const hiddenRequiredPlan = VALID_PLAN();
    delete hiddenRequiredPlan["goal"];
    Object.defineProperty(hiddenRequiredPlan, "goal", {
      enumerable: false,
      configurable: true,
      value: VALID_PLAN()["goal"],
    });
    expectCode(() => core.validatePlan(hiddenRequiredPlan), "invalid_plan");

    const nestedHidden = VALID_VIEW();
    const phase = nestedHidden["phase"] as Record<string, unknown>;
    Object.defineProperty(phase, "hidden", { enumerable: false, configurable: true, value: 1 });
    expectCode(() => core.validateView(nestedHidden), "invalid_view");

    const arrayNamedProp: unknown[] = [];
    Object.defineProperty(arrayNamedProp, "named", { enumerable: false, configurable: true, value: 1 });
    const viewWithArrayProp = VALID_VIEW();
    viewWithArrayProp["attention"] = arrayNamedProp;
    expectCode(() => core.validateView(viewWithArrayProp), "invalid_view");
  });

  test("#1161 assertContainedRunDir refuses a symlinked alias component between XDG base and tail", () => {
    const { xdg, project } = makeFixture("1161");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-alias", ...opts });
    const key = core.projectKeyForProjectDir(project);
    symlinkSync(xdg, join(xdg, "alias"), "dir");
    const aliasPath = join(xdg, "alias", "opencode", "teamwork", key, run.runId);
    expectCode(() => core.loadRun(aliasPath, opts), "symlink");
    expectCode(
      () => core.appendBoardMessage(aliasPath, { from: "coordinator", text: "hi" }, opts),
      "symlink",
    );
    expect(core.loadRun(run.runDir, opts).runId).toBe(run.runId);
  });

  test("#1175 legacy whitespace-padded workflow depth keys match trimmed lookups", () => {
    const { xdg, project } = makeFixture("1175");
    const opts = { xdgDataHome: xdg };
    const clipped = "ses_legacy";
    core.saveWorkflowSessionDepths(project, { " ses_legacy ": 2, ses_control: 2 }, opts);
    const depths = core.loadWorkflowSessionDepths(project, opts);
    expect(depths[clipped]).toBe(2);
    expect(depths["ses_control"]).toBe(2);
    expect(depths[" ses_legacy "]).toBe(2);
  });

  test("#1272 createRun reads only own option properties", () => {
    const { xdg, project } = makeFixture("1272");
    const keys = ["goal", "runId", "now"] as const;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    try {
      Object.defineProperty(Object.prototype, "goal", {
        value: "inherited-goal",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(Object.prototype, "runId", {
        value: "inheritedid",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(Object.prototype, "now", {
        value: "2020-01-01T00:00:00.000Z",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      const clean = core.createRun(project, { xdgDataHome: xdg });
      expect(clean.runId).toMatch(/^run-/);
      expect(clean.runId).not.toBe("inheritedid");
      expect(Object.hasOwn(clean, "goal")).toBe(false);
      const record = JSON.parse(readFileSync(join(clean.runDir, "run.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(Object.hasOwn(record, "goal")).toBe(false);
      expect(record["createdAt"]).not.toBe("2020-01-01T00:00:00.000Z");
      expect(readFileSync(join(clean.runDir, "run.json"), "utf8")).not.toContain('"goal"');

      const explicit = core.createRun(project, {
        runId: "own-run",
        goal: "own-goal",
        now: "2026-01-01T00:00:00.000Z",
        xdgDataHome: xdg,
      });
      expect(explicit.runId).toBe("own-run");
      expect(explicit.goal).toBe("own-goal");
      expect(explicit.createdAt).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete (Object.prototype as unknown as Record<string, unknown>)[key];
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
    const protoOptions = Object.create({ goal: "proto-goal", runId: "proto-run", now: "2021-01-01T00:00:00.000Z" }) as Record<
      string,
      unknown
    >;
    protoOptions["xdgDataHome"] = xdg;
    const fromProto = core.createRun(project, protoOptions);
    expect(fromProto.runId).toMatch(/^run-/);
    expect(fromProto.goal).toBeUndefined();
    expect(fromProto.createdAt).not.toBe("2021-01-01T00:00:00.000Z");
  });
});
}

// ---------------------------------------------------------------------------
// #572/#573/#574 lock fairness, published no-record reap guard, legacy symlink store
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Legacy v1/v2 project key formula (31-char slug + 8-hex suffix). */
function legacyProjectKey(projectDir: string): string {
  const canonical = realpathSync.native(projectDir);
  const slug = canonical.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  const base = (slug === "" ? "project" : slug).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${base}-${suffix}`;
}

describe("core-store P2 regressions", () => {
  test("createRun refuses a symlinked legacy store component and leaves the out-of-store directory untouched (#574)", () => {
    const { root, xdg, project } = makeTemp();
    const victimRoot = join(root, "victim");
    const victimRun = join(victimRoot, "run-victim");
    mkdirSync(victimRun, { recursive: true });
    const victimBoard = '{"seq":1,"text":"outside-store data"}\n';
    const victimMembers = '{"version":1,"members":[],"channels":[]}\n';
    writeFileSync(join(victimRun, "board.jsonl"), victimBoard);
    writeFileSync(join(victimRun, "members.json"), victimMembers);
    // Orphan-shaped (only init files, no run.json), aged past the 60s
    // orphan grace period so a symlink-following sweep would reap it.
    const aged = new Date(Date.now() - 10 * 60_000);
    utimesSync(victimRun, aged, aged);

    const storeDir = join(xdg, "opencode", "teamwork");
    mkdirSync(storeDir, { recursive: true });
    symlinkSync(victimRoot, join(storeDir, legacyProjectKey(project)));

    const error = captureError(() => createRun(project, { dataDir: xdg, runId: "run-victim" }));
    expect(error).toBeInstanceOf(RunError);
    expect(["symlink", "containment"]).toContain((error as RunError).code);
    expect(existsSync(victimRun)).toBe(true);
    expect(readFileSync(join(victimRun, "board.jsonl"), "utf8")).toBe(victimBoard);
    expect(readFileSync(join(victimRun, "members.json"), "utf8")).toBe(victimMembers);
  });

  test("createRun never reaps away a published run whose run.json went missing (#573)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const runId = "precious-run";
    const run = createRun(project, { runId, goal: "history", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice critical instructions" }, opts);
    appendBoardMessage(run.runDir, { from: "alice", text: "result of work" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    const aged = new Date(Date.now() - 5 * 60_000);
    utimesSync(run.runDir, aged, aged);

    // A published run missing run.json is not a proven mid-create orphan.
    // Reaping it would destroy board history and members; refusing or
    // healing must preserve the original files.
    const error = captureError(() => createRun(project, { runId, goal: "new", ...opts }));

    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    if (error !== undefined) {
      expect(error).toBeInstanceOf(RunError);
    } else {
      // If creation healed/adopted the run instead of refusing, the run
      // must remain loadable with its original history and members.
      expect(loadRun(run.runDir, opts).runId).toBe(runId);
      expect(readBoard(run.runDir, 0, opts).length).toBe(2);
      expect(listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
    }
  });

  test("reapOrphanRunDir refuses a published run missing run.json (#573)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = createRun(project, { runId: "published-no-record", goal: "history", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "alice", text: "keep me" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    const aged = new Date(Date.now() - 5 * 60_000);
    utimesSync(run.runDir, aged, aged);
    expect(reapOrphanRunDir(run.runDir, opts)).toBe(false);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
  });

  test(
    "40 concurrent writers on a 400k-line board all acquire the lock and append within a short deadline (#572)",
    async () => {
      const { root, xdg, project } = makeTemp();
      const opts = { dataDir: xdg };
      const run = createRun(project, { runId: "starve", ...opts });
      const boardPath = join(run.runDir, "board.jsonl");
      const seededLines = 400_000;
      const writerCount = 40;
      const waitDeadlineMs = 4000;

      // Seed a large valid board so whole-board validation under the board
      // lock (the pre-#572 bug) would serialize ~40 * O(board size) and
      // starve later writers past the shortened test deadline, while the
      // fixed tail-only lock hold stays far below it. 40 processes keep CI
      // contention bounded versus the old 100-process stress shape.
      // CodeQL js/file-system-race: ONE descriptor for the whole test —
      // seed through it, keep it open across the writers, verify through
      // it (absolute-position reads). No second name-based open of
      // boardPath after the seed check/open.
      const fd = openSync(boardPath, "w+");
      try {
        let chunk: string[] = [];
        for (let i = 1; i <= seededLines; i += 1) {
          chunk.push(
            JSON.stringify({
              seq: i,
              from: "coordinator",
              text: "m",
              mentions: [],
              channel: "main",
              channels: [],
              kind: "message",
            }),
          );
          if (chunk.length === 5_000 || i === seededLines) {
            writeSync(fd, `${chunk.join("\n")}\n`);
            chunk = [];
          }
        }
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      // CR #488: the seed descriptor stays open across writer execution
      // (verification reads through it), so wrap everything after seeding
      // in try/finally — a writer spawn/validation failure must not leak
      // the descriptor until process exit. The verify block below closes
      // it on the success path; this outer finally is the failure path
      // (closeSync on an already-closed fd throws EBADF — guard via the
      // flag so success doesn't double-close).
      let fdClosed = false;
      const closeFdOnce = (): void => {
        if (fdClosed) return;
        fdClosed = true;
        closeSync(fd);
      };
      try {
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "writer.ts");
      writeFileSync(
        scriptPath,
        [
          `import { appendBoardMessage, setBoardLockWaitDeadlineForTest } from ${JSON.stringify(corePath)};`,
          "const [runDir, dataDir, id] = process.argv.slice(2);",
          `setBoardLockWaitDeadlineForTest(${waitDeadlineMs});`,
          "try {",
          "  const message = appendBoardMessage(runDir, { from: 'coordinator', text: `w${id}` }, { dataDir });",
          "  console.log(`OK ${id} ${message.seq}`);",
          "} catch (error) {",
          "  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';",
          "  const message = error instanceof Error ? error.message : String(error);",
          "  console.log(`THROW ${id} ${code} ${message}`);",
          "  process.exitCode = 1;",
          "}",
          "",
        ].join("\n"),
      );

      interface WriterResult {
        id: number;
        status: number | null;
        stdout: string;
        stderr: string;
      }
      const runWriter = (id: number) =>
        new Promise<WriterResult>((resolvePromise) => {
          const child = spawn(process.execPath, [scriptPath, run.runDir, xdg, String(id)], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer | string) => {
            stdout += String(chunk);
          });
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderr += String(chunk);
          });
          child.once("error", (error) => {
            resolvePromise({ id, status: null, stdout, stderr: `${stderr}${String(error)}` });
          });
          child.once("close", (status) => {
            resolvePromise({ id, status, stdout, stderr });
          });
        });

      const results = await Promise.all(
        Array.from({ length: writerCount }, (_, index) => runWriter(index + 1)),
      );

      for (const result of results) {
        expect(
          result.status === 0 && result.stdout.startsWith("OK "),
          `writer ${result.id} failed: status=${String(result.status)} stdout=${result.stdout.trim()} stderr=${result.stderr.trim().slice(0, 300)}`,
        ).toBe(true);
      }

      const seqs = results.map((result) => Number(result.stdout.trim().split(" ")[2]));
      expect(new Set(seqs).size).toBe(writerCount);
      for (const seq of seqs) {
        expect(seq).toBeGreaterThanOrEqual(seededLines + 1);
        expect(seq).toBeLessThanOrEqual(seededLines + writerCount);
      }

      // Verify through the seed descriptor (absolute-position reads see
      // the writers' appends on the same inode), then close it.
      let content = "";
      try {
        const chunks: Buffer[] = [];
        const buf = Buffer.alloc(1 << 20);
        let position = 0;
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, position);
          if (n === 0) break;
          chunks.push(Buffer.from(buf.subarray(0, n)));
          position += n;
        }
        content = Buffer.concat(chunks).toString("utf8");
      } finally {
        closeFdOnce();
      }
      let newlineCount = 0;
      for (let index = 0; index < content.length; index += 1) {
        if (content.charCodeAt(index) === 10) newlineCount += 1;
      }
      expect(newlineCount).toBe(seededLines + writerCount);
      } finally {
        closeFdOnce();
      }
    },
    120_000,
  );
});
}

// ---------------------------------------------------------------------------
// #575-#584 repair/board/lock/integrity regressions
// ---------------------------------------------------------------------------
{
const CORE_PATH = join(import.meta.dir, "../../src/core/index.ts");


function makeTemp(): { root: string; xdg: string; project: string } {
  const root = makeRoot("case");
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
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

/** A pid no process holds (ESRCH), for planted dead-owner trash names/tokens. */
function findDeadPid(): number {
  for (let candidate = 999_999; candidate > 1; candidate -= 1) {
    if (candidate === process.pid) continue;
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no dead pid available for trash fixture");
}

function agedDate(): Date {
  return new Date(Date.now() - 5 * 60_000);
}

function boardLine(seq: number, text: string): string {
  return JSON.stringify({
    seq,
    from: "coordinator",
    text,
    mentions: [],
    channel: "main",
    channels: [],
    kind: "message",
  });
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


interface GitRepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}


async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

describe("P3 #584 repairRun projectDir must key to the run store segment", () => {
  test("repairRun rejects a foreign projectDir fail-closed and heals only with the owning project (#584)", () => {
    const { root, xdg, project } = makeTemp();
    const otherProject = join(root, "other-project");
    mkdirSync(otherProject, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-584", ...opts });
    const runPath = join(run.runDir, "run.json");
    const corrupt = 'garbage{"runId":"run-584"';
    writeFileSync(runPath, corrupt);

    const wrong = captureRunError(() => repairRun(run.runDir, { projectDir: otherProject }, opts));
    expect(wrong).toBeInstanceOf(RunError);
    expect(wrong?.code === "invalid_input" || wrong?.code === "containment").toBe(true);
    expect(readFileSync(runPath, "utf8")).toBe(corrupt);
    expect(captureRunError(() => loadRun(run.runDir, opts))?.code).toBe("invalid_json");
    expect(listRunsDetailed(project, opts).runs).toEqual([]);

    const healed = repairRun(run.runDir, { projectDir: project }, opts);
    expect(healed.restored).toBe(true);
    expect(healed.quarantinePath).not.toBeNull();
    expect(readFileSync(healed.quarantinePath as string, "utf8")).toBe(corrupt);
    const listing = listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-584"]);
    expect(listing.corrupt).toEqual([]);
    expect(loadRun(run.runDir, opts).projectDir).toBe(run.projectDir);
  });
});

describe("P3 #583 members.json rejects duplicate live sessionID bindings", () => {
  test("loadMembers and memberBySession fail closed on duplicate live sessionID bindings (#583)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-583-dup", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    addMember(run.runDir, { name: "bob" }, opts);
    const membersPath = join(run.runDir, "members.json");
    const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<Record<string, unknown>>;
    };
    for (const member of parsed.members) {
      if (member["name"] === "alice" || member["name"] === "bob") {
        member["sessionID"] = "sess-shared";
      }
    }
    writeFileSync(membersPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const loadError = captureRunError(() => loadMembers(run.runDir, opts));
    expect(loadError).toBeInstanceOf(RunError);
    expect(loadError?.code).toBe("invalid_member");
    const lookupError = captureRunError(() => memberBySession(run.runDir, "sess-shared", opts));
    expect(lookupError).toBeInstanceOf(RunError);
    expect(lookupError?.code).toBe("invalid_member");
    expect(
      captureRunError(() =>
        addMember(run.runDir, { name: "carol", sessionID: "sess-shared" }, opts),
      )?.code,
    ).toBe("invalid_member");
  });

  test("loadMembers still accepts unique, detached-null, and killed-member sessionID bindings (#583)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-583-ok", ...opts });
    addMember(run.runDir, { name: "alice", sessionID: "sess-a" }, opts);
    addMember(run.runDir, { name: "bob", sessionID: "sess-b" }, opts);
    addMember(run.runDir, { name: "carol" }, opts);
    addMember(run.runDir, { name: "dave" }, opts);

    let registry = loadMembers(run.runDir, opts);
    expect(
      registry.members.filter((member) => member.sessionID === "sess-a").map((member) => member.name),
    ).toEqual(["alice"]);
    expect(memberBySession(run.runDir, "sess-a", opts)?.name).toBe("alice");
    expect(memberBySession(run.runDir, "", opts)).toBeNull();

    markMemberKilled(run.runDir, "bob", opts);
    // #1070: addMember refuses reusing a killed tombstone's sessionID, matching
    // bindMemberSession's #831 uniqueness rule.
    expect(
      captureRunError(() => addMember(run.runDir, { name: "eve", sessionID: "sess-b" }, opts))
        ?.code,
    ).toBe("invalid_member");
    // #583 parser compatibility remains: a legacy registry where a killed
    // tombstone shares its sessionID with one live member still loads.
    addMember(run.runDir, { name: "eve" }, opts);
    const membersPath = join(run.runDir, "members.json");
    const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<Record<string, unknown>>;
    };
    const eveRecord = parsed.members.find((member) => member["name"] === "eve");
    expect(eveRecord).toBeDefined();
    if (eveRecord !== undefined) eveRecord["sessionID"] = "sess-b";
    writeFileSync(membersPath, `${JSON.stringify(parsed, null, 2)}\n`);
    registry = loadMembers(run.runDir, opts);
    expect(
      registry.members
        .filter((member) => member.sessionID === "sess-b")
        .map((member) => `${member.name}:${member.state}`),
    ).toEqual(["bob:killed", "eve:waiting"]);
    expect(memberBySession(run.runDir, "sess-b", opts)?.name).toBe("eve");
  });
});

describe("P3 #582 writePlan expectedPlan CAS is canonical (key-order insensitive)", () => {
  test("expectedPlan CAS accepts a deep-equal plan with different key insertion order and rejects a different plan (#582)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-582", ...opts });
    const storedPlan = {
      goal: { title: "Alpha One Two Three", line: "Short line" },
      tasks: { alice: "do", bob: "check" },
      threads: [{ id: "t1", title: "T", goal: "G", tasks: "x" }],
    };
    writePlan(run.runDir, storedPlan, opts);
    const expectedReordered = {
      threads: [{ tasks: "x", goal: "G", title: "T", id: "t1" }],
      tasks: { bob: "check", alice: "do" },
      goal: { line: "Short line", title: "Alpha One Two Three" },
    };
    const next = {
      goal: { title: "Bravo One Two Three", line: "Short line" },
      tasks: { alice: "do" },
      threads: [{ id: "t1", title: "T", goal: "G", tasks: "x" }],
    };

    const casError = captureRunError(() =>
      writePlan(run.runDir, next, { ...opts, expectedPlan: expectedReordered }),
    );
    expect(casError).toBeUndefined();
    const planPath = join(run.runDir, "plan.json");
    const stored = JSON.parse(readFileSync(planPath, "utf8")) as { goal: { title: string } };
    expect(stored.goal.title).toBe("Bravo One Two Three");

    const storedBytes = readFileSync(planPath, "utf8");
    const mismatch = captureRunError(() =>
      writePlan(run.runDir, storedPlan, { ...opts, expectedPlan: storedPlan }),
    );
    expect(mismatch).toBeInstanceOf(RunError);
    expect(mismatch?.code).toBe("invalid_plan");
    expect(readFileSync(planPath, "utf8")).toBe(storedBytes);
  });
});

describe("P3 #581 crash-interrupted branch workspace creation", () => {
  test("createMemberWorkspace retry adopts or cleans a crash-orphaned clone on the default branch (#581)", () => {
    const repo = makeGitRepo("581");
    const opts = { xdgDataHome: repo.xdg };
    const run = createRun(repo.project, { runId: "run-581", ...opts });
    addMember(run.runDir, { name: "alice", workspace: { mode: "branch" } }, opts);
    const canonicalProject = realpathSync.native(repo.project);
    const wsDir = join(canonicalProject, ".teamwork-workspaces", "run-581", "alice");
    mkdirSync(dirname(wsDir), { recursive: true });
    git(repo.root, ["clone", "-q", "--shared", canonicalProject, wsDir]);
    expect(git(wsDir, ["branch", "--show-current"])).toBe("main");
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBeUndefined();

    const retry = createMemberWorkspace(run.runDir, repo.project, "alice", "branch", opts);
    expect(retry.mode).toBe("branch");
    expect(retry.path).toBe(wsDir);
    expect(retry.branch).toBe("teamwork/run-581/alice");
    expect(git(wsDir, ["branch", "--show-current"])).toBe("teamwork/run-581/alice");
    expect(retry.baseHead).toBe(repo.head);
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBe(wsDir);
    expect(readFileSync(join(wsDir, "seed.txt"), "utf8")).toBe("seed\n");
  }, 30_000);

  test("pathless removeMemberWorkspace removes a crash-orphaned branch clone (#581)", () => {
    const repo = makeGitRepo("581rm");
    const opts = { xdgDataHome: repo.xdg };
    const run = createRun(repo.project, { runId: "run-581rm", ...opts });
    addMember(run.runDir, { name: "alice", workspace: { mode: "branch" } }, opts);
    const canonicalProject = realpathSync.native(repo.project);
    const wsDir = join(canonicalProject, ".teamwork-workspaces", "run-581rm", "alice");
    mkdirSync(dirname(wsDir), { recursive: true });
    git(repo.root, ["clone", "-q", "--shared", canonicalProject, wsDir]);
    expect(git(wsDir, ["branch", "--show-current"])).toBe("main");

    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(wsDir)).toBe(false);
    expect(getMember(run.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
  }, 30_000);
});

describe("P3 #580 paused createRun creator must not overwrite a published successor", () => {
  test("a paused creator resuming after a successor published fails closed and preserves the successor run (#580)", async () => {
    const { root, xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const runId = "run-race";
    const runDir = resolveRunDir(project, runId, opts);
    const readyPath = join(root, "ready");
    const goPath = join(root, "go");
    const resultPath = join(root, "a-result.json");
    const preloadPath = join(root, "preload.cjs");
    const childAPath = join(root, "childA.ts");
    const childBPath = join(root, "childB.ts");

    writeFileSync(
      preloadPath,
      [
        'const fs = require("node:fs");',
        "const origMkdir = fs.mkdirSync;",
        "const target = process.env.TW_PAUSE_TARGET;",
        "if (target) {",
        "  fs.mkdirSync = function (p) {",
        "    const r = origMkdir.apply(fs, arguments);",
        '    if (typeof p === "string" && p === target && !globalThis.__twPaused) {',
        "      globalThis.__twPaused = true;",
        "      fs.writeFileSync(process.env.TW_READY, String(process.pid));",
        "      const cell = new Int32Array(new SharedArrayBuffer(4));",
        "      const deadline = Date.now() + 25000;",
        "      while (!fs.existsSync(process.env.TW_GO) && Date.now() < deadline) {",
        "        Atomics.wait(cell, 0, 0, 25);",
        "      }",
        "    }",
        "    return r;",
        "  };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childAPath,
      [
        'const fs = await import("node:fs");',
        "const core = await import(process.env.TW_CORE_PATH);",
        "try {",
        "  const run = core.createRun(process.env.TW_PROJECT, {",
        "    xdgDataHome: process.env.TW_XDG,",
        '    runId: "run-race",',
        '    goal: "A-goal",',
        "  });",
        "  fs.writeFileSync(process.env.TW_RESULT, JSON.stringify({ ok: true, goal: run.goal }));",
        '  console.log("A OK goal=" + run.goal);',
        "} catch (error) {",
        "  fs.writeFileSync(",
        "    process.env.TW_RESULT,",
        "    JSON.stringify({",
        "      ok: false,",
        "      code: error && error.code !== undefined ? String(error.code) : null,",
        "      message: error instanceof Error ? error.message : String(error),",
        "    }),",
        "  );",
        '  console.log("A THREW code=" + (error && error.code) + " msg=" + (error instanceof Error ? error.message : String(error)));',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childBPath,
      [
        "const core = await import(process.env.TW_CORE_PATH);",
        "const opts = { xdgDataHome: process.env.TW_XDG };",
        'const run = core.createRun(process.env.TW_PROJECT, { ...opts, runId: "run-race", goal: "B-goal" });',
        'core.appendBoardMessage(run.runDir, { from: "coordinator", text: "B-post-survives" }, opts);',
        'core.addMember(run.runDir, { name: "bob" }, opts);',
        "console.log(",
        '  "B OK goal=" + run.goal +',
        '  " board=" + core.readBoard(run.runDir, 0, opts).length +',
        '  " members=" + core.loadMembers(run.runDir, opts).members.map((m) => m.name).join(","),',
        ");",
        "",
      ].join("\n"),
    );

    const child = spawn(
      process.execPath,
      ["--preload", preloadPath, childAPath],
      {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
          TW_PAUSE_TARGET: runDir,
          TW_READY: readyPath,
          TW_GO: goPath,
          TW_RESULT: resultPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let aStdout = "";
    let aStderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      aStdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      aStderr += String(chunk);
    });
    const closePromise = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });
    const releaseChild = (): void => {
      try {
        writeFileSync(goPath, "go");
      } catch {
        // Temp root may already be removed on hard teardown; nothing to release.
      }
    };

    try {
      const paused = await waitFor(
        () => existsSync(readyPath) || child.exitCode !== null,
        15_000,
      );
      if (!existsSync(readyPath)) {
        releaseChild();
        child.kill("SIGKILL");
        throw new Error(
          `paused creator never reached mkdir pause: paused=${String(paused)} exit=${String(child.exitCode)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 500)}`,
        );
      }
      expect(readdirSync(runDir)).toEqual([]);

      const aged = new Date(Date.now() - 5 * 60_000);
      utimesSync(runDir, aged, aged);
      const b = spawnSync(process.execPath, [childBPath], {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(
        b.status,
        `successor createRun must publish: stdout=${String(b.stdout).trim()} stderr=${String(b.stderr).trim().slice(0, 500)}`,
      ).toBe(0);
      expect(String(b.stdout)).toContain("B OK goal=B-goal board=1 members=coordinator,bob");
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
      expect(
        loadMembers(runDir, opts).members.map((member) => member.name).sort(),
      ).toEqual(["bob", "coordinator"]);

      const beforeResume = {
        runJson: readFileSync(join(runDir, "run.json")),
        board: readFileSync(join(runDir, "board.jsonl")),
        members: readFileSync(join(runDir, "members.json")),
      };
      expect(existsSync(join(runDir, "create-owner"))).toBe(false);

      releaseChild();
      const aExit = await Promise.race([
        closePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
      if (aExit === null) {
        child.kill("SIGKILL");
        throw new Error(`paused creator did not exit after release; stdout=${aStdout.trim()}`);
      }

      expect(existsSync(resultPath)).toBe(true);
      const aResult = JSON.parse(readFileSync(resultPath, "utf8")) as {
        ok: boolean;
        code?: string | null;
      };
      expect(
        aResult.ok,
        `resumed creator must fail closed after successor published: ${JSON.stringify(aResult)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 300)}`,
      ).toBe(false);

      expect(readFileSync(join(runDir, "run.json")).equals(beforeResume.runJson)).toBe(true);
      expect(readFileSync(join(runDir, "board.jsonl")).equals(beforeResume.board)).toBe(true);
      expect(readFileSync(join(runDir, "members.json")).equals(beforeResume.members)).toBe(true);
      expect(existsSync(join(runDir, "create-owner"))).toBe(false);
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
    } finally {
      releaseChild();
      if (child.exitCode === null) {
        const exited = await waitFor(() => child.exitCode !== null, 1_000);
        if (!exited) child.kill("SIGKILL");
      }
    }
  }, 40_000);

  test("a creator paused after claimFreshRunDir before create-owner fails closed without overwriting successor (#580)", async () => {
    const { root, xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const runId = "run-race-marker";
    const runDir = resolveRunDir(project, runId, opts);
    const markerPath = join(runDir, "create-owner");
    const readyPath = join(root, "ready");
    const goPath = join(root, "go");
    const resultPath = join(root, "a-result.json");
    const preloadPath = join(root, "preload.cjs");
    const childAPath = join(root, "childA.ts");
    const childBPath = join(root, "childB.ts");

    writeFileSync(
      preloadPath,
      [
        'const fs = require("node:fs");',
        "const origOpenSync = fs.openSync;",
        "const target = process.env.TW_PAUSE_OPEN_TARGET;",
        "if (target) {",
        "  fs.openSync = function (p) {",
        '    if (typeof p === "string" && p === target && !globalThis.__twPausedOpen) {',
        "      globalThis.__twPausedOpen = true;",
        "      fs.writeFileSync(process.env.TW_READY, String(process.pid));",
        "      const cell = new Int32Array(new SharedArrayBuffer(4));",
        "      const deadline = Date.now() + 25000;",
        "      while (!fs.existsSync(process.env.TW_GO) && Date.now() < deadline) {",
        "        Atomics.wait(cell, 0, 0, 25);",
        "      }",
        "    }",
        "    return origOpenSync.apply(fs, arguments);",
        "  };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childAPath,
      [
        'const fs = await import("node:fs");',
        "const core = await import(process.env.TW_CORE_PATH);",
        "try {",
        "  const run = core.createRun(process.env.TW_PROJECT, {",
        "    xdgDataHome: process.env.TW_XDG,",
        '    runId: "run-race-marker",',
        '    goal: "A-goal",',
        "  });",
        "  fs.writeFileSync(process.env.TW_RESULT, JSON.stringify({ ok: true, goal: run.goal }));",
        '  console.log("A OK goal=" + run.goal);',
        "} catch (error) {",
        "  fs.writeFileSync(",
        "    process.env.TW_RESULT,",
        "    JSON.stringify({",
        "      ok: false,",
        "      code: error && error.code !== undefined ? String(error.code) : null,",
        "      message: error instanceof Error ? error.message : String(error),",
        "    }),",
        "  );",
        '  console.log("A THREW code=" + (error && error.code) + " msg=" + (error instanceof Error ? error.message : String(error)));',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childBPath,
      [
        "const core = await import(process.env.TW_CORE_PATH);",
        "const opts = { xdgDataHome: process.env.TW_XDG };",
        'const run = core.createRun(process.env.TW_PROJECT, { ...opts, runId: "run-race-marker", goal: "B-goal" });',
        'core.appendBoardMessage(run.runDir, { from: "coordinator", text: "B-post-survives" }, opts);',
        'core.addMember(run.runDir, { name: "bob" }, opts);',
        "console.log(",
        '  "B OK goal=" + run.goal +',
        '  " board=" + core.readBoard(run.runDir, 0, opts).length +',
        '  " members=" + core.loadMembers(run.runDir, opts).members.map((m) => m.name).join(","),',
        ");",
        "",
      ].join("\n"),
    );

    const child = spawn(
      process.execPath,
      ["--preload", preloadPath, childAPath],
      {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
          TW_PAUSE_OPEN_TARGET: markerPath,
          TW_READY: readyPath,
          TW_GO: goPath,
          TW_RESULT: resultPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let aStdout = "";
    let aStderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      aStdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      aStderr += String(chunk);
    });
    const closePromise = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });
    const releaseChild = (): void => {
      try {
        writeFileSync(goPath, "go");
      } catch {
        // Temp root may already be removed on hard teardown; nothing to release.
      }
    };

    try {
      const paused = await waitFor(
        () => existsSync(readyPath) || child.exitCode !== null,
        15_000,
      );
      if (!existsSync(readyPath)) {
        releaseChild();
        child.kill("SIGKILL");
        throw new Error(
          `paused creator never reached marker open pause: paused=${String(paused)} exit=${String(child.exitCode)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 500)}`,
        );
      }
      expect(readdirSync(runDir)).toEqual([]);

      const aged = new Date(Date.now() - 5 * 60_000);
      utimesSync(runDir, aged, aged);
      const b = spawnSync(process.execPath, [childBPath], {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(
        b.status,
        `successor createRun must publish: stdout=${String(b.stdout).trim()} stderr=${String(b.stderr).trim().slice(0, 500)}`,
      ).toBe(0);
      expect(String(b.stdout)).toContain("B OK goal=B-goal board=1 members=coordinator,bob");
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
      expect(
        loadMembers(runDir, opts).members.map((member) => member.name).sort(),
      ).toEqual(["bob", "coordinator"]);

      const beforeResume = {
        runJson: readFileSync(join(runDir, "run.json")),
        board: readFileSync(join(runDir, "board.jsonl")),
        members: readFileSync(join(runDir, "members.json")),
      };
      expect(existsSync(markerPath)).toBe(false);

      releaseChild();
      const aExit = await Promise.race([
        closePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
      if (aExit === null) {
        child.kill("SIGKILL");
        throw new Error(`paused creator did not exit after release; stdout=${aStdout.trim()}`);
      }

      expect(existsSync(resultPath)).toBe(true);
      const aResult = JSON.parse(readFileSync(resultPath, "utf8")) as {
        ok: boolean;
        code?: string | null;
      };
      expect(
        aResult.ok,
        `resumed creator must fail closed after successor published: ${JSON.stringify(aResult)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 300)}`,
      ).toBe(false);

      expect(readFileSync(join(runDir, "run.json")).equals(beforeResume.runJson)).toBe(true);
      expect(readFileSync(join(runDir, "board.jsonl")).equals(beforeResume.board)).toBe(true);
      expect(readFileSync(join(runDir, "members.json")).equals(beforeResume.members)).toBe(true);
      expect(existsSync(markerPath)).toBe(false);
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
    } finally {
      releaseChild();
      if (child.exitCode === null) {
        const exited = await waitFor(() => child.exitCode !== null, 1_000);
        if (!exited) child.kill("SIGKILL");
      }
    }
  }, 40_000);
});

describe("P3 #579 board parser and validateSinceSeq reject unsafe integers", () => {
  const UNSAFE_SEQ = 2 ** 53;

  test("readBoard rejects a stored board line with an unsafe-integer seq (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-read", ...opts });
    writeFileSync(join(run.runDir, "board.jsonl"), `${boardLine(UNSAFE_SEQ, "seed")}\n`);
    const error = captureRunError(() => readBoard(run.runDir, 0, opts));
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_board_message");
  });

  test("readBoard rejects an unsafe-integer sinceSeq before parsing the board (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-since", ...opts });
    const error = captureRunError(() => readBoard(run.runDir, UNSAFE_SEQ, opts));
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);
  });

  test("appendBoardMessage refuses an unsafe-seq board without writing; repair heals and seq restarts at 1 (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-append", ...opts });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, `${boardLine(UNSAFE_SEQ, "seed")}\n`);
    const before = readFileSync(boardPath);

    const appendError = captureRunError(() =>
      appendBoardMessage(run.runDir, { from: "coordinator", text: "next" }, opts),
    );
    expect(appendError).toBeInstanceOf(RunError);
    expect(appendError?.code).toBe("invalid_board_message");
    expect(readFileSync(boardPath).equals(before)).toBe(true);

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(0);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    const appended = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "restarted" },
      opts,
    );
    expect(appended.seq).toBe(1);
    expect(readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:restarted",
    ]);
  });
});

describe("P3 #578 crash-window rename-aside trash is swept or surfaced", () => {
  test("residual .orphan-<pid>-<hex> dir trash is swept by a later operation or surfaced by listRunsDetailed (#578)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const healthy = createRun(project, { runId: "healthy", ...opts });
    const deadPid = findDeadPid();
    const storeDir = dirname(healthy.runDir);
    const orphanTrash = join(storeDir, `trashleak.orphan-${deadPid}-a1b2c3d4e5f6`);
    mkdirSync(orphanTrash, { recursive: true });
    writeFileSync(join(orphanTrash, "board.jsonl"), "reaped payload\n");
    writeFileSync(join(orphanTrash, "run.json"), "{}");
    const aged = agedDate();
    utimesSync(join(orphanTrash, "board.jsonl"), aged, aged);
    utimesSync(join(orphanTrash, "run.json"), aged, aged);
    utimesSync(orphanTrash, aged, aged);

    let listing = listRunsDetailed(project, opts);
    let resolved = !existsSync(orphanTrash) || listing.corrupt.length > 0;
    if (!resolved) {
      createRun(project, { runId: "later-op", ...opts });
      reapOrphanRunDir(healthy.runDir, opts);
      listing = listRunsDetailed(project, opts);
      resolved = !existsSync(orphanTrash) || listing.corrupt.length > 0;
    }
    expect(listing.runs.map((run) => run.runId)).toContain("healthy");
    expect(resolved).toBe(true);
  });

  test("residual .stale-<pid>-<hex> lock trash is swept by later activity or surfaced by listRunsDetailed (#578)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "staleplant", ...opts });
    const deadPid = findDeadPid();
    const staleLockTrash = join(run.runDir, `board.jsonl.lock.stale-${deadPid}-abcdef012345`);
    writeFileSync(staleLockTrash, `${deadPid}:deadbeefdeadbeefdeadbeefdeadbeef`);
    const aged = agedDate();
    utimesSync(staleLockTrash, aged, aged);

    let listing = listRunsDetailed(project, opts);
    let resolved = !existsSync(staleLockTrash) || listing.corrupt.length > 0;
    if (!resolved) {
      const posted = appendBoardMessage(
        run.runDir,
        { from: "coordinator", text: "later-activity" },
        opts,
      );
      expect(posted.seq).toBe(1);
      listing = listRunsDetailed(project, opts);
      resolved = !existsSync(staleLockTrash) || listing.corrupt.length > 0;
    }
    if (!existsSync(staleLockTrash)) {
      expect(listing.runs.map((entry) => entry.runId)).toContain("staleplant");
      expect(listing.corrupt).toEqual([]);
    }
    expect(resolved).toBe(true);
  });
});

describe("P3 #577 unswept quarantine atomic temp files", () => {
  test("stale board.jsonl.quarantine-*.log.tmp-* is swept by a later repairBoard (#577)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-577-board", ...opts });
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${boardLine(1, "ok")}\nnot-json\n`,
    );
    const deadPid = findDeadPid();
    const staleTmp = join(
      run.runDir,
      `board.jsonl.quarantine-${deadPid}-a1b2c3d4e5f6.log.tmp-${deadPid}-0123456789ab`,
    );
    writeFileSync(staleTmp, "stranded quarantine bytes");
    const aged = agedDate();
    utimesSync(staleTmp, aged, aged);

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(1);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    expect(existsSync(staleTmp)).toBe(false);
  });

  test("stale run.json/members.json quarantine temp files are swept by later repairs (#577)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-577-records", ...opts });
    const deadPid = findDeadPid();
    const aged = agedDate();

    writeFileSync(join(run.runDir, "run.json"), "garbage{");
    const staleRunTmp = join(
      run.runDir,
      `run.json.quarantine-${deadPid}-a1b2c3d4e5f6.log.tmp-${deadPid}-0123456789ab`,
    );
    writeFileSync(staleRunTmp, "stranded quarantine bytes");
    utimesSync(staleRunTmp, aged, aged);
    const runRepair = repairRun(run.runDir, { projectDir: project }, opts);
    expect(runRepair.restored).toBe(true);
    expect(existsSync(staleRunTmp)).toBe(false);

    writeFileSync(join(run.runDir, "members.json"), "{not json");
    const staleMembersTmp = join(
      run.runDir,
      `members.json.quarantine-${deadPid}-b1c2d3e4f5a6.log.tmp-${deadPid}-abcdef012345`,
    );
    writeFileSync(staleMembersTmp, "stranded quarantine bytes");
    utimesSync(staleMembersTmp, aged, aged);
    const membersRepair = repairMembers(run.runDir, opts);
    expect(membersRepair.restored).toBe(true);
    expect(existsSync(staleMembersTmp)).toBe(false);
  });
});

describe("P3 #576 quarantine bytes are byte-verbatim", () => {
  test("repairRun quarantines invalid-UTF-8 run.json bytes verbatim (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-run", ...opts });
    const original = Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from("GARBAGE{{{", "utf8"),
    ]);
    writeFileSync(join(run.runDir, "run.json"), original);
    const res = repairRun(run.runDir, { projectDir: project }, opts);
    expect(res.restored).toBe(true);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(original.toString("hex"));
  });

  test("repairMembers quarantines invalid-UTF-8 members.json bytes verbatim (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-members", ...opts });
    const original = Buffer.from([0xff, 0xc3, 0x28, 0x7b, 0x7b]);
    writeFileSync(join(run.runDir, "members.json"), original);
    const res = repairMembers(run.runDir, opts);
    expect(res.restored).toBe(true);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(original.toString("hex"));
  });

  test("repairBoard quarantines an unterminated invalid-UTF-8 dropped line verbatim without adding a newline (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-board", ...opts });
    const good = boardLine(1, "ok");
    const bad = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{broken"', "utf8")]);
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      Buffer.concat([Buffer.from(`${good}\n`, "utf8"), bad]),
    );
    const res = repairBoard(run.runDir, opts);
    expect(res.kept).toBe(1);
    expect(res.dropped).toBe(1);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(bad.toString("hex"));
    expect(readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:ok",
    ]);
  });

  test("repairBoard preserves invalid UTF-8 bytes of a terminated dropped line (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-board-term", ...opts });
    const good = boardLine(1, "ok");
    const bad = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{broken"', "utf8")]);
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      Buffer.concat([Buffer.from(`${good}\n`, "utf8"), bad, Buffer.from("\n", "utf8")]),
    );
    const res = repairBoard(run.runDir, opts);
    expect(res.kept).toBe(1);
    expect(res.dropped).toBe(1);
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.includes(bad)).toBe(true);
    expect(quarantined.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });
});

describe("P3 #575 writeView/writePlan require a published, loadable run", () => {
  test("writeView/writePlan fail closed on a corrupt run.json without writing artifacts (#575)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-575-corrupt", ...opts });
    const runPath = join(run.runDir, "run.json");
    writeFileSync(runPath, "NOTJSON{{{");

    const viewError = captureRunError(() => writeView(run.runDir, validView(), opts));
    expect(viewError).toBeInstanceOf(RunError);
    expect(viewError?.code).toBe("invalid_json");
    const planError = captureRunError(() => writePlan(run.runDir, validPlan(), opts));
    expect(planError).toBeInstanceOf(RunError);
    expect(planError?.code).toBe("invalid_json");
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    expect(readFileSync(runPath, "utf8")).toBe("NOTJSON{{{");
    expect(captureRunError(() => loadRun(run.runDir, opts))?.code).toBe("invalid_json");
  });

  test("writeView/writePlan fail closed on an unpublished orphan and leave it reapable (#575)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const storeDir = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project));
    const orphanDir = join(storeDir, "run-575-orphan");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, "board.jsonl"), "");
    const deadPid = findDeadPid();
    writeFileSync(
      join(orphanDir, "create-owner"),
      `${deadPid}:deadbeefdeadbeefdeadbeefdeadbeef`,
    );

    const viewError = captureRunError(() => writeView(orphanDir, validView(), opts));
    expect(viewError).toBeInstanceOf(RunError);
    expect(viewError?.code).toBe("not_found");
    const planError = captureRunError(() => writePlan(orphanDir, validPlan(), opts));
    expect(planError).toBeInstanceOf(RunError);
    expect(planError?.code).toBe("not_found");
    expect(existsSync(join(orphanDir, "view.json"))).toBe(false);
    expect(existsSync(join(orphanDir, "plan.json"))).toBe(false);

    expect(reapOrphanRunDir(orphanDir, opts)).toBe(true);
    expect(existsSync(orphanDir)).toBe(false);
    const reused = createRun(project, { runId: "run-575-orphan", ...opts });
    expect(reused.runId).toBe("run-575-orphan");
  });
});
}

// ---------------------------------------------------------------------------
// #566/#595/#599/#614/#623 validation, hostile proxies, git probe, plan cap, mentions cap
// ---------------------------------------------------------------------------
{
function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-core-integrity-b-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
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

/** Absolute real `git` (first executable PATH entry), for fake-git wrappers. */

describe("P3 core integrity B regressions", () => {
  test("appendBoardMessage rejects aggregate mentions over the 64KB board cap (#623)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-mentions-cap" });
    // MEMBER_PATTERN caps names at 24 chars; 6,000 distinct valid names
    // serialize well past MAX_BOARD_TEXT_BYTES (64KB).
    const mentions = Array.from({ length: 6000 }, (_, index) => `m${String(index).padStart(23, "0")}`);
    expect(new Set(mentions).size).toBe(6000);
    expect(mentions.every((name) => name.length === 24)).toBe(true);

    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", mentions }, { dataDir: xdg }),
      "invalid_board_message",
    );

    const boardPath = join(run.runDir, "board.jsonl");
    const lines = readFileSync(boardPath, "utf8").split("\n").filter((line) => line.length > 0);
    expect(lines.filter((line) => Buffer.byteLength(line, "utf8") > MAX_BOARD_TEXT_BYTES)).toEqual([]);
    expect(lines).toEqual([]);
    expect(readBoard(run.runDir, 0, { dataDir: xdg })).toEqual([]);

    // A small mention list still appends normally.
    const ok = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "hi", mentions: ["coordinator"] },
      { dataDir: xdg },
    );
    expect(ok.mentions).toEqual(["coordinator"]);
  });

  test("validatePlan measures the written pretty form so an accepted compact plan is not unwritable (#614)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-plan-pretty-cap" });
    const compactBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
    const prettyBytes = (value: unknown): number =>
      Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    const planWithFiller = (fillerLen: number): Record<string, unknown> => {
      const plan = validPlan();
      const threads = plan["threads"] as Array<Record<string, unknown>>;
      const thread = threads[0]!;
      const tasks = Array.from({ length: 800 }, (_, index) => `task-${index}-${"x".repeat(20)}`);
      tasks[0] = `task-0-${"x".repeat(20 + fillerLen)}`;
      thread["tasks"] = tasks;
      return plan;
    };

    const base = planWithFiller(0);
    const basePretty = prettyBytes(base);
    const baseCompact = compactBytes(base);
    const overFiller = MAX_PLAN_BYTES + 1 - basePretty;
    const over = planWithFiller(overFiller);
    expect(compactBytes(over)).toBe(baseCompact + overFiller);
    expect(compactBytes(over)).toBeLessThanOrEqual(MAX_PLAN_BYTES);
    expect(prettyBytes(over)).toBe(MAX_PLAN_BYTES + 1);

    // Compact form fits the cap, written pretty form does not: validator
    // and writer must agree (both refuse).
    expectCode(() => validatePlan(over), "invalid_plan");
    expectCode(() => writePlan(run.runDir, over, { dataDir: xdg }), "invalid_plan");
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);

    // Exact inclusive boundary on the written form: accepted and writable.
    const atCapFiller = MAX_PLAN_BYTES - basePretty;
    const atCap = planWithFiller(atCapFiller);
    expect(prettyBytes(atCap)).toBe(MAX_PLAN_BYTES);
    expect(validatePlan(atCap) as unknown).toEqual(atCap);
    writePlan(run.runDir, atCap, { dataDir: xdg });
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(true);
  });

  test("listRunsDetailed performs one git common-dir probe for a single-run project (#599)", () => {
    const { root, xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-single-probe" });
    expect(run.runId).toBe("run-single-probe");

    const realGit = findRealGit();
    const counterPath = join(root, "git-probes.log");
    const fakeBin = join(root, "fakebin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(counterPath)}`,
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);

    setGitPathForTest(fakeGit);
    try {
      const listing = listRunsDetailed(project, { dataDir: xdg });
      expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-single-probe"]);
      expect(listing.corrupt).toEqual([]);
    } finally {
      setGitPathForTest(realGit);
    }

    const probes = readFileSync(counterPath, "utf8")
      .split("\n")
      .filter((line) => line.includes("--git-common-dir"));
    expect(probes).toHaveLength(1);
  });

  test("validateView converts a hostile null-prototype throw into coded invalid_view RunError (#595)", () => {
    const view = validView();
    Object.defineProperty(view, "version", {
      enumerable: true,
      get: () => {
        throw Object.create(null) as unknown;
      },
    });

    let caught: unknown;
    try {
      validateView(view);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunError);
    expect((caught as RunError).code).toBe("invalid_view");
  });

  test("validateView/validatePlan classify revoked-Proxy and hostile-Proxy throws as coded RunErrors (#595)", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const throwRevoked = (): never => {
      throw revoked.proxy;
    };
    // The thrown value itself is a Proxy whose getPrototypeOf trap throws a
    // null-prototype object: `error instanceof RunError` during catch
    // classification throws unless the classifier is hardened.
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw Object.create(null) as unknown;
        },
      },
    );
    const throwHostileProxy = (): never => {
      throw hostile;
    };

    const viewRevoked = validView();
    Object.defineProperty(viewRevoked, "version", { enumerable: true, get: throwRevoked });
    expectCode(() => validateView(viewRevoked), "invalid_view");

    const viewHostile = validView();
    Object.defineProperty(viewHostile, "headline", { enumerable: true, get: throwHostileProxy });
    expectCode(() => validateView(viewHostile), "invalid_view");

    const planRevoked = validPlan();
    Object.defineProperty(planRevoked, "goal", { enumerable: true, get: throwRevoked });
    expectCode(() => validatePlan(planRevoked), "invalid_plan");

    const planHostile = validPlan();
    Object.defineProperty(planHostile, "tasks", { enumerable: true, get: throwHostileProxy });
    expectCode(() => validatePlan(planHostile), "invalid_plan");
  });

  test("loadRun fails closed on workflowTiers that setWorkflowTier rejects (#566)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-tier-invariant" });
    const runJsonPath = join(run.runDir, "run.json");
    const base = JSON.parse(readFileSync(runJsonPath, "utf8")) as Record<string, unknown>;
    const writeTiers = (tiers: unknown): void => {
      writeFileSync(runJsonPath, `${JSON.stringify({ ...base, workflowTiers: tiers })}\n`);
    };

    const validTiers = {
      flash_lite: { id: "m-lite", providerID: "p1" },
      pro: { id: "m-pro", providerID: "p2", variant: "high" },
    };
    writeTiers(validTiers);
    expect(loadRun(run.runDir, { dataDir: xdg }).workflowTiers).toEqual(validTiers);

    const malformed: Array<[string, unknown]> = [
      ["id with newline", { flash: { id: "model\nFORGED LINE", providerID: "prov" } }],
      ["tier name with newline", { "bad\nTIER": { id: "m2", providerID: "p2" } }],
      ["variant with CRLF", { v: { id: "m", providerID: "p", variant: "v\r\nINJ" } }],
      ["empty variant", { v: { id: "m", providerID: "p", variant: "" } }],
      ["invalid tier name shape", { "Bad Tier": { id: "m", providerID: "p" } }],
      ["providerID with control char", { flash: { id: "m", providerID: "p\u0000x" } }],
    ];
    for (const [label, tiers] of malformed) {
      writeTiers(tiers);
      try {
        expectCode(() => loadRun(run.runDir, { dataDir: xdg }), "invalid_json");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`loadRun accepted malformed workflowTiers (${label}): ${detail}`);
      }
    }
  });
});
}

// ---------------------------------------------------------------------------
// PR #488 CodeRabbit core-store fixes (#8/#9/#10)
// ---------------------------------------------------------------------------
{
afterEach(() => {
  setDirectoryFsyncFailureHookForTest(null);
  setOrphanReapAfterRenameHookForTest(null);
});


function makeTemp(label = "case"): { root: string; xdg: string; project: string } {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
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


// Finding #8: orphan restore failure deletes a mismatched moved dir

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

// Finding #9: removed linked checkout misclassified project_mismatch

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

// Finding #10: resolveCreatedAt validation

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
}

// ---------------------------------------------------------------------------
// PR #801 review regressions (build/lint scanners, redaction, core integrity, plugin preflight)
// ---------------------------------------------------------------------------
{
const repoRoot = resolve(import.meta.dir, "..", "..");

function mkTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-pr801-review-${label}-`));
  tempRoots.push(root);
  return root;
}

function cleanTempRoots(): void {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}

afterAll(cleanTempRoots);


interface GitBase {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
}

function gitBase(label: string): GitBase {
  const root = mkTemp("core-" + label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "T"]);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "seed"]);
  return { root, xdg, project, opts: { dataDir: xdg } };
}


function pluginTools(project: string): {
  tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
  cleanup: () => void;
  createdSessions: string[];
} {
  const tools: Array<{
    name: string;
    execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }>;
  }> = [];
  const createdSessions: string[] = [];
  let sequence = 0;
  let created = 0;
  const host = {
    location: { directory: project },
    tool: {
      transform: (
        fn: (editor: { namespace: () => void; add: (tool: unknown) => void }) => void,
      ) => fn({ namespace: () => {}, add: (tool: unknown) => tools.push(tool as (typeof tools)[number]) }),
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session: {
      create: async () => {
        created += 1;
        sequence += 1;
        const id = `ses_review_${sequence}`;
        createdSessions.push(id);
        return { id, agent: "worker" };
      },
      prompt: async () => ({}),
      get: async (arg: { sessionID?: string }) => ({
        id: arg.sessionID ?? "ses",
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: {},
        outcome: "succeeded",
        time: { idle: 1 },
      }),
      context: async () => [],
      wait: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
      switchModel: async () => ({}),
    },
    model: {
      list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
  };
  const cleanup = plugin.setup(host);
  return { tools, cleanup: () => void cleanup(), createdSessions };
}

describe("PR #801 review — build/lint scanner fixes", () => {
  test("build scanner treats `of` as keyword only in for headers and preserves regex context through call fast paths and object braces", () => {
    expect(
      normalizeBuiltinSpecifierText('const of = 1; const q = of / require("fs") / 2;'),
    ).toBe('const of = 1; const q = of / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText('if (require("fs")) /require?.("os")/.test(x);'),
    ).toBe('if (require("node:fs")) /require?.("os")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('const q = {} / require("fs") / 2;'),
    ).toBe('const q = {} / require("node:fs") / 2;');
  });

  test("build direct-run guard resolves a symlinked entry path", () => {
    const root = mkTemp("build-link");
    const real = join(repoRoot, "scripts", "build.mjs");
    const link = join(root, "build-link.mjs");
    symlinkSync(real, link);
    expect(isDirectRunPath(link, pathToFileURL(real).href)).toBe(true);
    expect(isDirectRunPath(join(root, "other.mjs"), pathToFileURL(real).href)).toBe(false);
  });

  test("lint noop handler alias keeps source-binding checks through grouping parens", () => {
    expect(
      hasEmptyCatch(
        "function noop() {}\nfunction attach(noop, p) { const handler = (noop); p.catch(handler); }",
      ),
    ).toBe(false);
    expect(hasEmptyCatch("function noop() {}\nconst handler = (noop); p.catch(handler);")).toBe(true);
  });

  test("lint testish alias tracking preserves TypeScript assertion suffixes", () => {
    expect(
      hasFocusedOrSkippedTest(
        'import { test } from "bun:test";\nconst t = test as typeof test;\nconst focused = t.only;\nfocused("focused", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import { test } from "bun:test";\nconst { only: focused } = test as typeof test;\nfocused("focused", () => {});',
      ),
    ).toBe(true);
  });

  test("lint skipped-callable aliases ignore property names but still catch direct calls", () => {
    expect(
      hasFocusedOrSkippedTest('import { xtest as run } from "bun:test";\nworker.run();'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import { xtest as run } from "bun:test";\nrun("skipped", () => {});'),
    ).toBe(true);
  });
});

describe("PR #801 review — trace redaction performance", () => {
  test("pattern lists stay linear on hyphen-heavy non-credential input", () => {
    const script = join(repoRoot, ".audit-traces", "bin", "trace-agy.sh");
    const probe = [
      "import re, time",
      `s = open(${JSON.stringify(script)}).read()`,
      "blocks = re.findall(r'(patterns|_argv_patterns|_redact_patterns) = \\[(.*?)\\n\\]', s, re.S)",
      "assert len(blocks) == 3, len(blocks)",
      "total = 0.0",
      "for name, body in blocks:",
      "    ns = {}",
      "    exec(f'{name}=[{body}\\n]', ns)",
      "    text = '1-' * 1200",
      "    start = time.perf_counter()",
      "    for pat, repl in ns[name]:",
      "        text = re.sub(pat, repl, text)",
      "    total += time.perf_counter() - start",
      "print(total)",
    ].join("\n");
    const r = spawnSync("python3", ["-c", probe], { encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const elapsed = Number(String(r.stdout).trim());
    expect(Number.isFinite(elapsed)).toBe(true);
    expect(elapsed).toBeLessThan(1.0);
  });
});

describe("PR #801 review — core integrity fixes", () => {
  test("whole-board prevalidation lets an invalid unterminated UTF-8 tail reach torn-tail truncation recovery", () => {
    const base = gitBase("torn-tail");
    const run = core.createRun(base.project, { goal: "torn tail", ...base.opts });
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "one" }, base.opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(
      boardPath,
      Buffer.concat([readFileSync(boardPath), Buffer.from("{bad"), Buffer.from([0xc3])]),
    );
    const next = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts);
    expect(next.seq).toBe(2);
    expect(core.readBoard(run.runDir, 0, base.opts).map((m) => m.text)).toEqual(["one", "two"]);
  });

  test("git config safety survey accepts valueless records (implicit booleans) and still surveys filters", () => {
    const base = gitBase("valueless-config");
    appendFileSync(
      join(base.project, ".git", "config"),
      "[fetch]\n\tprune\n[filter \"evil\"]\n\trequired\n",
    );
    const run = core.createRun(base.project, { goal: "valueless config", ...base.opts });
    expect(run.runId).toMatch(/^run-/);
  });

  test("unclosed sparse glob character classes stay linear on large patterns", () => {
    const base = gitBase("sparse-class");
    git(base.project, ["config", "core.sparseCheckout", "true"]);
    writeFileSync(
      join(base.project, ".git", "info", "sparse-checkout"),
      `${"[".repeat(100_000)}\n`,
    );
    rmSync(join(base.project, "seed.txt"));
    git(base.project, ["update-index", "--skip-worktree", "seed.txt"]);
    const run = core.createRun(base.project, { goal: "sparse class", ...base.opts });
    core.addMember(
      run.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    const refreshed = core.refreshMemberWorkspace(run.runDir, "alice", base.opts);
    expect(refreshed.dirty).toBe(false);
  }, 30_000);

  test("removeAddedMember rolls back only the unchanged created record and preserves concurrent registry changes", () => {
    const base = gitBase("rollback");
    const run = core.createRun(base.project, { goal: "rollback", ...base.opts });
    const alice = core.addMember(
      run.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    core.addMember(
      run.runDir,
      { name: "other", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    expect(core.removeAddedMember(run.runDir, alice, base.opts)).toBe(true);
    const names = core.listMembers(run.runDir, base.opts).map((member) => member.name);
    expect(names).toContain("other");
    expect(names).not.toContain("alice");

    const bob = core.addMember(
      run.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    core.updateMember(run.runDir, "bob", { state: "working" }, base.opts);
    expect(() => core.removeAddedMember(run.runDir, bob, base.opts)).toThrow(/registry record changed/);
    expect(core.listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(true);
  });
});

describe("PR #801 review — plugin persisted-byte preflights and target-run binding", () => {
  test("board_post/swarm_title/swarm_add/swarm_channel reject persisted-JSON byte overflow before side effects", async () => {
    const previousXdg = process.env["XDG_DATA_HOME"];
    const base = gitBase("plugin-preflight");
    process.env["XDG_DATA_HOME"] = base.xdg;
    const fx = pluginTools(base.project);
    try {
      const run = core.createRun(base.project, { goal: "preflight", ...base.opts });
      core.addMember(
        run.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
        base.opts,
      );
      const tool = (name: string) => {
        const found = fx.tools.find((entry) => entry.name === name);
        if (found === undefined) throw new Error(`missing tool ${name}`);
        return found;
      };
      const quotes = '"'.repeat(40_000);

      const post = await tool("board_post").execute(
        { runId: run.runId, from: "alice", text: quotes },
        { agent: "worker", sessionID: "ses_alice_first" },
      );
      expect(toolText(post)).toContain("persisted JSON string bytes");
      const alice = core.getMember(run.runDir, "alice", base.opts);
      expect(alice.sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0, base.opts)).toEqual([]);

      const title = await tool("swarm_title").execute(
        { runId: run.runId, title: quotes },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(title)).toContain("persisted JSON string bytes");
      expect(core.loadRun(run.runDir, base.opts).title).toBeUndefined();

      const added = await tool("swarm_add").execute(
        { runId: run.runId, name: "bob", brief: quotes },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(added)).toContain("persisted JSON string bytes");
      expect(fx.createdSessions).toEqual([]);
      expect(core.listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);

      const channel = await tool("swarm_channel").execute(
        { runId: run.runId, op: "create", name: "ops", topic: '"'.repeat(600) },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(channel)).toContain("persisted JSON string bytes");
      expect(core.loadMembers(run.runDir, base.opts).channels.map((c) => c.name)).toEqual(["main"]);
    } finally {
      fx.cleanup();
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });

  test("swarm_channel unsubscribe/subscribe uses target-run binding, not a same-named member bound in another run", async () => {
    const previousXdg = process.env["XDG_DATA_HOME"];
    const base = gitBase("plugin-bindings");
    process.env["XDG_DATA_HOME"] = base.xdg;
    const fx = pluginTools(base.project);
    try {
      const runA = core.createRun(base.project, { goal: "A", ...base.opts });
      const runB = core.createRun(base.project, { goal: "B", ...base.opts });
      for (const run of [runA, runB]) {
        core.addMember(
          run.runDir,
          { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
          base.opts,
        );
        core.createChannel(run.runDir, { name: "ops", creator: "coordinator" }, base.opts);
      }
      core.bindMemberSession(runA.runDir, "alice", "ses_alice_A", "worker", base.opts);
      core.bindMemberSession(runB.runDir, "alice", "ses_alice_B", "worker", base.opts);
      core.subscribeMember(runB.runDir, "alice", "ops", base.opts);

      const channelTool = fx.tools.find((entry) => entry.name === "swarm_channel");
      if (channelTool === undefined) throw new Error("missing swarm_channel");
      const crossRun = await channelTool.execute(
        { runId: runB.runId, op: "unsubscribe", name: "ops", member: "alice" },
        { agent: "worker", sessionID: "ses_alice_A" },
      );
      expect(toolText(crossRun)).toContain("ERROR: swarm_channel unsubscribe denied");
      const stillSubscribed = core
        .getMember(runB.runDir, "alice", base.opts)
        .channels.includes("ops");
      expect(stillSubscribed).toBe(true);

      const ownRun = await channelTool.execute(
        { runId: runB.runId, op: "unsubscribe", name: "ops", member: "alice" },
        { agent: "worker", sessionID: "ses_alice_B" },
      );
      expect(toolText(ownRun)).toContain('"op":"unsubscribe"');
      expect(core.getMember(runB.runDir, "alice", base.opts).channels).toEqual([]);
    } finally {
      fx.cleanup();
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });
});
}

