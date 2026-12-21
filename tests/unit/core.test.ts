import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  RunError,
  VERSION,
  appendBoardMessage,
  assertModelAvailable,
  createRun,
  doneMessage,
  isValidRunId,
  listRuns,
  loadRun,
  messagesFor,
  projectKeyForProjectDir,
  readBoard,
  readBoardForMember,
  resolveRunDir,
  validatePlan,
  validateView,
  wakesMember,
  writePlan,
  writeView,
  type RunErrorCode,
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

function rec(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function items(value: unknown): Array<Record<string, unknown>> {
  return value as Array<Record<string, unknown>>;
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
    const loaded = loadRun(run.runDir);
    expect(loaded).toEqual(run);
  });

  test("createRun generates a valid run id by default", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg });
    expect(isValidRunId(run.runId)).toBe(true);
    expect(loadRun(run.runDir, { dataDir: xdg }).runId).toBe(run.runId);
  });

  test("createRun refuses a duplicate run id", () => {
    const { xdg, project } = makeTemp();
    createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(() => createRun(project, { dataDir: xdg, runId: "run-1" }), "already_exists");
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
    expectCode(() => loadRun(escape), "containment");
    const outside = join(root, "evil");
    mkdirSync(outside, { recursive: true });
    expectCode(() => loadRun(outside), "containment");
    expectCode(
      () => appendBoardMessage(outside, { from: "coordinator", text: "hi" }),
      "containment",
    );
    expectCode(() => loadRun(run.runDir, { dataDir: join(root, "other-xdg") }), "containment");
    expectCode(() => loadRun(join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project), "run-404")), "not_found");
  });

  test("symlinked run entries are refused and skipped, never followed", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const linkPath = join(dirname(run.runDir), "link-run");
    symlinkSync(run.runDir, linkPath, "dir");
    expectCode(() => loadRun(linkPath), "symlink");
    expectCode(
      () => appendBoardMessage(linkPath, { from: "coordinator", text: "@all hi" }),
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
    expectCode(() => readBoard(run.runDir), "symlink");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }),
      "symlink",
    );
    expect(readFileSync(outside, "utf8")).toBe("");
  });
});

describe("board append/read and wake rule", () => {
  test("append assigns sequence numbers and readBoard filters by sinceSeq", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const first = appendBoardMessage(run.runDir, {
      from: "coordinator",
      text: "@alpha-1 brief, see #3",
    });
    expect(first).toEqual({
      seq: 1,
      from: "coordinator",
      text: "@alpha-1 brief, see #3",
      mentions: ["alpha-1"],
      kind: "message",
    });
    const second = appendBoardMessage(run.runDir, {
      from: "alpha-1",
      text: "ack, no mention",
      mentions: ["coordinator"],
    });
    const third = appendBoardMessage(run.runDir, { from: "beta-1", text: "@all status?" });
    expect([second.seq, third.seq]).toEqual([2, 3]);
    expect(third.mentions).toEqual(["all"]);
    expect(readBoard(run.runDir).map((message) => message.seq)).toEqual([1, 2, 3]);
    expect(readBoard(run.runDir, 1).map((message) => message.seq)).toEqual([2, 3]);
    expect(readBoard(run.runDir, 3)).toEqual([]);
    expectCode(() => readBoard(run.runDir, -1), "invalid_input");
  });

  test("append validates author, text, mentions, and kind", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "bad name", text: "hi" }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "   " }),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "hi", mentions: ["bad name"] }),
      "invalid_board_message",
    );
    expectCode(
      () =>
        appendBoardMessage(run.runDir, {
          from: "coordinator",
          text: "hi",
          kind: "bogus" as never,
        }),
      "invalid_board_message",
    );
    expect(readBoard(run.runDir)).toEqual([]);
  });

  test("wake rule: own name, @prefix sharded name, @all; others do not wake", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@all standup" }); // 1
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha go" }); // 2 prefix
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha-1 only you" }); // 3 own
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@beta-1 not you" }); // 4 other
    appendBoardMessage(run.runDir, { from: "coordinator", text: "plain post, refs #2" }); // 5 none
    appendBoardMessage(run.runDir, { from: "alpha-1", text: "@all my own post" }); // 6 self

    expect(readBoardForMember(run.runDir, "alpha-1").map((m) => m.seq)).toEqual([1, 2, 3]);
    // Seq 6 is alpha-1's own @all post: it wakes everyone except its author.
    expect(readBoardForMember(run.runDir, "alpha-2").map((m) => m.seq)).toEqual([1, 2, 6]);
    expect(readBoardForMember(run.runDir, "beta-1").map((m) => m.seq)).toEqual([1, 4, 6]);
    expect(readBoardForMember(run.runDir, "alpha-1", 2).map((m) => m.seq)).toEqual([3]);
    // #seq refs never wake anyone by themselves.
    expect(wakesMember({ text: "see #2", mentions: [] }, "alpha-1")).toBe(false);
    expect(wakesMember({ text: "hi", mentions: ["alpha"] }, "alpha-12")).toBe(true);
    expect(wakesMember({ text: "hi", mentions: ["alpha-12"] }, "alpha-1")).toBe(false);
  });

  test("messagesFor supports (member, messages, sinceSeq) and (member, sinceSeq, runDir)", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@all one" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha-1 two" });
    const all = readBoard(run.runDir);
    expect(messagesFor("alpha-1", all).map((m) => m.seq)).toEqual([1, 2]);
    expect(messagesFor("alpha-1", all, 1).map((m) => m.seq)).toEqual([2]);
    expect(messagesFor("alpha-1", 1, run.runDir).map((m) => m.seq)).toEqual([2]);
    expect(messagesFor("alpha-1", run.runDir).map((m) => m.seq)).toEqual([1, 2]);
    expectCode(() => messagesFor("alpha-1", 0), "invalid_input");
  });

  test("doneMessage builds a structured done post for the coordinator", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    expect(doneMessage("tests pass")).toEqual({
      from: "coordinator",
      text: "[done] tests pass",
      mentions: ["coordinator"],
      kind: "done",
    });
    const done = doneMessage("store implemented", "alpha-1");
    const posted = appendBoardMessage(run.runDir, done);
    expect(posted.kind).toBe("done");
    expect(posted.text).toBe("[done] store implemented");
    expect(readBoardForMember(run.runDir, "coordinator").map((m) => m.seq)).toEqual([1]);
    expect(readBoardForMember(run.runDir, "alpha-1")).toEqual([]);
    expectCode(() => doneMessage("  "), "invalid_board_message");
  });
});

describe("view validation (§8)", () => {
  test("a valid view passes validation and is written atomically", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const view = validView();
    expect(validateView(view) as unknown).toEqual(view);
    const written = writeView(run.runDir, view);
    expect(written.as_of_seq).toBe(3);
    const file = join(run.runDir, "view.json");
    expect(existsSync(file)).toBe(true);
    expect(rec(JSON.parse(readFileSync(file, "utf8")) as unknown)["headline"]).toBe("Core store underway");
    expect(existsSync(join(run.runDir, "view.json.tmp-1"))).toBe(false);
  });

  const invalidViews: Array<[string, (view: Record<string, unknown>) => void]> = [
    ["missing headline", (v) => delete v["headline"]],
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
      expectCode(() => writeView(run.runDir, view), "invalid_view");
      expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    });
  }

  test("a refused view write leaves the previous view.json untouched", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    writeView(run.runDir, validView());
    const before = readFileSync(join(run.runDir, "view.json"), "utf8");
    const bad = validView();
    items(bad["workstreams"])[0]!["state"] = "nope";
    expectCode(() => writeView(run.runDir, bad), "invalid_view");
    expect(readFileSync(join(run.runDir, "view.json"), "utf8")).toBe(before);
  });
});

describe("plan validation (§8)", () => {
  test("a valid plan passes validation and is written atomically", () => {
    const { xdg, project } = makeTemp();
    const run = createRun(project, { dataDir: xdg, runId: "run-1" });
    const plan = validPlan();
    expect(validatePlan(plan) as unknown).toEqual(plan);
    writePlan(run.runDir, plan);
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
  ];

  for (const [name, mutate] of invalidPlans) {
    test(`invalid plan refused: ${name}`, () => {
      const { xdg, project } = makeTemp();
      const run = createRun(project, { dataDir: xdg, runId: "run-1" });
      const plan = validPlan();
      mutate(plan);
      expectCode(() => validatePlan(plan), "invalid_plan");
      expectCode(() => writePlan(run.runDir, plan), "invalid_plan");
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
