import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_PLAN_BYTES,
  RunError,
  appendBoardMessage,
  createRun,
  listRunsDetailed,
  loadRun,
  readBoard,
  setGitPathForTest,
  validatePlan,
  validateView,
  writePlan,
  type RunErrorCode,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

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
