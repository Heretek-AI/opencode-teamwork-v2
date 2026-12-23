import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  createRun,
  validateView,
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
