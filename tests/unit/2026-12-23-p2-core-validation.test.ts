import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_PLAN_BYTES,
  RunError,
  VIEW_MAX_BYTES,
  createRun,
  loadView,
  validatePlan,
  validateView,
  writeView,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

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
