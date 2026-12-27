import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_CHANNEL_TOPIC_BYTES,
  MAX_GOAL_BYTES,
  MAX_REGISTRY_STRING_BYTES,
  RunError,
  createRun,
  loadMembers,
  loadPlan,
  loadRun,
  loadView,
  validatePlan,
  validateView,
  writePlan,
  writeView,
} from "../../src/core/index.ts";

// Isolate the XDG store and project dir in temp directories BEFORE loading
// the plugin (mirrors tests/unit/p3-plugin-validation-a.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3pv-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3pv-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface HostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface FakeHost {
  calls: HostCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
}

let hostSessionCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createFakeHost(): {
  host: FakeHost;
  session: Record<string, (arg?: unknown) => Promise<unknown>>;
  model: Record<string, (arg?: unknown) => Promise<unknown>>;
} {
  const host: FakeHost = { calls: [], sessions: new Map(), contexts: new Map() };
  const record = (api: "session" | "model", method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api, method, arg });
    return isRecord(arg) ? arg : {};
  };
  const session = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      hostSessionCounter += 1;
      const id = `ses_p3pv_${hostSessionCounter}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"], location: input["location"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("session", "prompt", arg);
      return { id: `msg_${String(input["sessionID"] ?? "")}`, sessionID: input["sessionID"] };
    },
    wait: async (arg?: unknown) => {
      record("session", "wait", arg);
      return {};
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("session", "context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      return host.contexts.get(sessionID) ?? [{ role: "user", content: "context" }];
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
  const model = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: [{ id: "m", providerID: "p", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: { id: "m", providerID: "p" } };
    },
  };
  return { host, session, model };
}

interface Fixture {
  tools: ToolDefinition[];
  host: FakeHost;
  tool: (name: string) => ToolDefinition;
  run: (name: string, input: Record<string, unknown>, callCtx?: ToolCallContext) => Promise<ToolResult>;
  text: (result: ToolResult) => string;
  sessionCreates: () => number;
}

function createFixture(): Fixture {
  const tools: ToolDefinition[] = [];
  const { host, session, model } = createFakeHost();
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
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session,
    model,
  };
  plugin.setup(ctx);
  const tool = (name: string): ToolDefinition => {
    const found = tools.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`tool missing: ${name}`);
    return found;
  };
  const text = (result: ToolResult): string => result.content.map((item) => item.text).join("\n");
  const defaultCallCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3pv_coord" };
  const run = async (
    name: string,
    input: Record<string, unknown>,
    callCtx: ToolCallContext = defaultCallCtx,
  ): Promise<ToolResult> => tool(name).execute(input, callCtx);
  const sessionCreates = (): number =>
    host.calls.filter((call) => call.api === "session" && call.method === "create").length;
  return { tools, host, tool, run, text, sessionCreates };
}

let runCounter = 0;
function freshRun(goal: string): { runId: string; runDir: string } {
  runCounter += 1;
  return createRun(projectDir, { goal, runId: `p3pv-${goal}-${runCounter}` });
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
    goal: { title: "Ship the core store now", line: "Build run store and board" },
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

type PersistedState = "absent" | "valid" | "invalid";

function persistedViewState(runDir: string): PersistedState {
  const file = join(runDir, "view.json");
  if (!existsSync(file)) return "absent";
  try {
    validateView(JSON.parse(readFileSync(file, "utf8")) as unknown);
    return "valid";
  } catch {
    return "invalid";
  }
}

function persistedPlanState(runDir: string): PersistedState {
  const file = join(runDir, "plan.json");
  if (!existsSync(file)) return "absent";
  try {
    validatePlan(JSON.parse(readFileSync(file, "utf8")) as unknown);
    return "valid";
  } catch {
    return "invalid";
  }
}

// ---------------------------------------------------------------------------
// (A) workflow_run `args` gate: strict JSON, up front, naming the arg path.
// ---------------------------------------------------------------------------

test("#654 workflow_run args: non-JSON values refused up front with the arg path, no workflow side effects", async () => {
    const fixture = createFixture();
    const script = JSON.stringify({ steps: [{ return: { $args: true } }] });
    const circular: Record<string, unknown> = { a: 1 };
    circular["self"] = circular;
    const sparse: unknown[] = [1];
    sparse.length = 3;
    const symbolKeyed: Record<PropertyKey, unknown> = {};
    symbolKeyed[Symbol("k")] = 1;
    const cases: Array<{ label: string; args: unknown; path: string }> = [
      { label: "top-function", args: () => 1, path: "args" },
      { label: "nested-undefined", args: { a: undefined }, path: "args.a" },
      { label: "nested-function", args: { nested: { fn: () => 1 } }, path: "args.nested.fn" },
      { label: "array-undefined", args: [1, undefined], path: "args[1]" },
      { label: "bigint", args: { n: 10n }, path: "args.n" },
      { label: "nan", args: { v: Number.NaN }, path: "args.v" },
      { label: "infinity", args: Number.POSITIVE_INFINITY, path: "args" },
      { label: "symbol", args: { s: Symbol("s") }, path: "args.s" },
      { label: "circular", args: circular, path: "args.self" },
      { label: "nonplain-date", args: { when: new Date(0) }, path: "args.when" },
      { label: "sparse-array", args: sparse, path: "args[1]" },
      { label: "symbol-keyed", args: symbolKeyed, path: "args" },
    ];
    const rows: Array<Record<string, unknown>> = [];
    for (const entry of cases) {
      const recordsBefore = workflowRecordCountForTest();
      const createsBefore = fixture.sessionCreates();
      const out = fixture.text(
        await fixture.run("workflow_run", {
          description: `p3pv-args-${entry.label}`,
          script,
          args: entry.args,
        }),
      );
      rows.push({
        label: entry.label,
        startsError: out.startsWith("ERROR:"),
        namesGate: out.includes("args must be a JSON-serializable value"),
        namesPath: out.includes(entry.path),
        noSyntaxError: !out.includes("SyntaxError"),
        recordsDelta: workflowRecordCountForTest() - recordsBefore,
        createsDelta: fixture.sessionCreates() - createsBefore,
      });
    }
    // Explicit top-level `args: undefined` is present-but-non-JSON, not absent.
    const recordsBefore = workflowRecordCountForTest();
    const explicitUndefined = fixture.text(
      await fixture.run("workflow_run", {
        description: "p3pv-args-explicit-undefined",
        script,
        args: undefined,
      }),
    );
    rows.push({
      label: "explicit-undefined",
      startsError: explicitUndefined.startsWith("ERROR:"),
      namesGate: explicitUndefined.includes("args must be a JSON-serializable value"),
      namesPath: /at args\b/.test(explicitUndefined),
      noSyntaxError: !explicitUndefined.includes("SyntaxError"),
      recordsDelta: workflowRecordCountForTest() - recordsBefore,
      createsDelta: 0,
    });
    expect(rows).toEqual(
      cases.concat([{ label: "explicit-undefined", args: undefined, path: "args" }]).map((entry) => ({
        label: entry.label,
        startsError: true,
        namesGate: true,
        namesPath: true,
        noSyntaxError: true,
        recordsDelta: 0,
        createsDelta: 0,
      })),
    );
  });

  test("#654 workflow_run args: legit JSON values run unchanged (control)", async () => {
    const fixture = createFixture();
    const script = JSON.stringify({ steps: [{ return: { $args: true } }] });
    const objectArgs = { a: 1, b: [true, null, "x"], c: { d: 2.5 } };
    const objectOut = fixture.text(
      await fixture.run("workflow_run", { description: "p3pv-args-control-object", script, args: objectArgs }),
    );
    const nullOut = fixture.text(
      await fixture.run("workflow_run", { description: "p3pv-args-control-null", script, args: null }),
    );
    const omittedOut = fixture.text(
      await fixture.run("workflow_run", { description: "p3pv-args-control-omitted", script }),
    );
    const stringOut = fixture.text(
      await fixture.run("workflow_run", { description: "p3pv-args-control-string", script, args: "hello" }),
    );
    const parse = (raw: string): Record<string, unknown> => {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed)) throw new Error(`expected object JSON: ${raw.slice(0, 200)}`);
      return parsed;
    };
    expect({
      objectStatus: parse(objectOut)["status"],
      objectResult: parse(objectOut)["result"],
      nullStatus: parse(nullOut)["status"],
      nullResult: parse(nullOut)["result"] ?? null,
      omittedStatus: parse(omittedOut)["status"],
      omittedResult: parse(omittedOut)["result"] ?? null,
      stringStatus: parse(stringOut)["status"],
      stringResult: parse(stringOut)["result"],
    }).toEqual({
      objectStatus: "completed",
      objectResult: objectArgs,
      nullStatus: "completed",
      nullResult: null,
      omittedStatus: "completed",
      omittedResult: null,
      stringStatus: "completed",
      stringResult: "hello",
    });
  });

// ---------------------------------------------------------------------------
// (B) writeView/writePlan single-snapshot writes (mutating getter TOCTOU).
// ---------------------------------------------------------------------------

test("#654 writeView/writePlan: honest inputs write byte-identical pretty artifacts", () => {
  const viewRun = freshRun("honest-view");
  const view = validView();
  view["headline"] = "Café \"store\"\nnext";
  const writtenView = writeView(viewRun.runDir, view);
  const viewFile = readFileSync(join(viewRun.runDir, "view.json"), "utf8");
  expect(writtenView as unknown).toEqual(view);
  expect(viewFile).toBe(`${JSON.stringify(view, null, 2)}\n`);
  expect(loadView(viewRun.runDir) as unknown).toEqual(view);

  const planRun = freshRun("honest-plan");
  const plan = validPlan();
  const writtenPlan = writePlan(planRun.runDir, plan);
  const planFile = readFileSync(join(planRun.runDir, "plan.json"), "utf8");
  expect(writtenPlan as unknown).toEqual(plan);
  expect(planFile).toBe(`${JSON.stringify(plan, null, 2)}\n`);
  expect(loadPlan(planRun.runDir) as unknown).toEqual(plan);
});

test("#654 writeView: headline valid on validation reads, invalid on stringify read is refused coded and never persists invalid", () => {
  const run = freshRun("getter-view");
  const view = validView();
  let reads = 0;
  // Pre-fix read order: assert/exact/stringify-in-gate/scalars/all-ids read
  // headline 5 times, then the write stringify reads it a 6th time. A
  // threshold of 4 lets validation pass and the write stringify see 12345.
  Object.defineProperty(view, "headline", {
    enumerable: true,
    get: () => {
      reads += 1;
      return reads <= 4 ? "ok headline" : 12345;
    },
  });
  let error: unknown;
  try {
    writeView(run.runDir, view);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(RunError);
  expect((error as RunError).code).toBe("invalid_view");
  expect((error as RunError).message).toContain("view.headline must be a non-empty string");
  expect(persistedViewState(run.runDir)).not.toBe("invalid");
  expect(persistedViewState(run.runDir)).toBe("absent");
});

test("#654 writePlan: goal.title valid on validation reads, invalid on stringify read is refused coded and never persists invalid", () => {
  const run = freshRun("getter-plan");
  const plan = validPlan();
  const goal = plan["goal"] as Record<string, unknown>;
  let reads = 0;
  Object.defineProperty(goal, "title", {
    enumerable: true,
    get: () => {
      reads += 1;
      return reads <= 4 ? "Ship the core store now" : 12345;
    },
  });
  let error: unknown;
  try {
    writePlan(run.runDir, plan);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(RunError);
  expect((error as RunError).code).toBe("invalid_plan");
  expect(persistedPlanState(run.runDir)).not.toBe("invalid");
  expect(persistedPlanState(run.runDir)).toBe("absent");
});

test("#654 writeView: valid value-swap on the stringify read persists only valid content (or is refused coded)", () => {
  const run = freshRun("swap-view");
  const view = validView();
  let reads = 0;
  Object.defineProperty(view, "headline", {
    enumerable: true,
    get: () => {
      reads += 1;
      return reads <= 5 ? "first headline" : "swapped valid headline";
    },
  });
  let error: unknown;
  try {
    writeView(run.runDir, view);
  } catch (caught) {
    error = caught;
  }
  if (error !== undefined) {
    expect(error).toBeInstanceOf(RunError);
    expect(persistedViewState(run.runDir)).toBe("absent");
  } else {
    expect(persistedViewState(run.runDir)).toBe("valid");
    const stored = loadView(run.runDir);
    expect(["first headline", "swapped valid headline"]).toContain(stored?.headline ?? "");
  }
});

test("#654 writeView: throwing getter on the stringify read fails coded and persists nothing", () => {
  const run = freshRun("throw-view");
  const view = validView();
  let reads = 0;
  Object.defineProperty(view, "headline", {
    enumerable: true,
    get: () => {
      reads += 1;
      if (reads <= 5) return "ok headline";
      throw new Error("getter boom");
    },
  });
  let error: unknown;
  try {
    writeView(run.runDir, view);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(RunError);
  expect((error as RunError).code).toBe("invalid_view");
  expect(persistedViewState(run.runDir)).toBe("absent");
});

// ---------------------------------------------------------------------------
// (C) Host-schema bounds parity with runtime bounds.
// ---------------------------------------------------------------------------

test("#654 host schemas: declared bounds match runtime maxima (role 32, view.now 24, topic/title caps, byte-semantics notes)", () => {
  const fixture = createFixture();
  const props = (name: string): Record<string, NonNullable<ToolDefinition["input"]["properties"]>[string]> =>
    fixture.tool(name).input.properties ?? {};

  const role = props("swarm_add")["role"];
  expect(role?.maxLength).toBe(32);
  expect(role?.pattern).toBeDefined();

  const model = props("swarm_add")["model"]?.properties ?? {};
  for (const field of ["id", "providerID", "variant"]) {
    expect(model[field]?.maxLength).toBe(MAX_REGISTRY_STRING_BYTES);
    expect(model[field]?.description ?? "").toMatch(/persisted JSON string bytes/);
  }

  const goal = props("run_create")["goal"];
  expect(goal?.maxLength).toBe(MAX_GOAL_BYTES);
  expect(goal?.description ?? "").toMatch(/persisted JSON string bytes/);
  expect(goal?.description ?? "").toMatch(/characters/);

  const script = props("workflow_run")["script"];
  expect(script?.maxLength).toBe(256 * 1024);
  expect(script?.description ?? "").toMatch(/UTF-8 bytes/);
  expect(script?.description ?? "").toMatch(/characters/);
  expect(script?.description ?? "").not.toMatch(/persisted JSON string bytes/);

  const title = props("swarm_title")["title"];
  // Runtime: the `[title] ` board post (8 bytes) must fit MAX_BOARD_TEXT_BYTES.
  expect(title?.maxLength).toBe(MAX_BOARD_TEXT_BYTES - "[title] ".length);
  expect(title?.description ?? "").toMatch(/prefix/);
  expect(title?.description ?? "").toMatch(/persisted JSON string bytes/);

  const topic = props("swarm_channel")["topic"];
  expect(topic?.maxLength).toBe(MAX_CHANNEL_TOPIC_BYTES);
  expect(topic?.description ?? "").toMatch(/persisted JSON string bytes/);

  const now = props("view_write")["view"]?.properties?.["now"];
  const nowPropNames = now?.propertyNames as { maxLength?: number } | undefined;
  expect(nowPropNames?.maxLength).toBe(24);
});

test("#654 runtime still refuses over-bound executes (role, model bytes, goal bytes, script bytes, title, topic)", async () => {
  const fixture = createFixture();
  const text = fixture.text;

  const roleRun = freshRun("runtime-role");
  const roleOut = text(
    await fixture.run("swarm_add", {
      runId: roleRun.runId,
      name: "worker1",
      brief: "do the thing",
      role: "a".repeat(33),
    }),
  );
  expect(roleOut.startsWith("ERROR:")).toBe(true);
  expect(roleOut).toMatch(/role/);

  const modelRun = freshRun("runtime-model");
  const modelOut = text(
    await fixture.run("swarm_add", {
      runId: modelRun.runId,
      name: "worker1",
      brief: "do the thing",
      model: { id: "é".repeat(600), providerID: "p" },
    }),
  );
  expect(modelOut.startsWith("ERROR:")).toBe(true);
  expect(modelOut).toMatch(/model\.id must be at most 1024 bytes/);

  const goalOut = text(await fixture.run("run_create", { goal: "é".repeat(40000) }));
  expect(goalOut.startsWith("ERROR:")).toBe(true);
  expect(goalOut).toMatch(/goal must be at most 65536 bytes/);

  const scriptOut = text(
    await fixture.run("workflow_run", {
      description: "p3pv-runtime-script",
      script: "é".repeat(200000),
    }),
  );
  expect(scriptOut.startsWith("ERROR:")).toBe(true);
  expect(scriptOut).toMatch(/script exceeds the 262144-byte cap/);

  const titleRun = freshRun("runtime-title");
  const titleOut = text(
    await fixture.run("swarm_title", { runId: titleRun.runId, title: "B".repeat(65536) }),
  );
  expect(titleOut.startsWith("ERROR:")).toBe(true);
  expect(loadRun(titleRun.runDir).title).toBeUndefined();

  const topicRun = freshRun("runtime-topic");
  const topicOut = text(
    await fixture.run("swarm_channel", {
      runId: topicRun.runId,
      op: "create",
      name: "chan1",
      topic: "x".repeat(2000),
    }),
  );
  expect(topicOut.startsWith("ERROR:")).toBe(true);
  expect(topicOut).toMatch(/topic/);
  // The default "main" channel pre-exists; the refused create must not add chan1.
  expect(loadMembers(topicRun.runDir).channels.map((channel) => channel.name)).toEqual(["main"]);
});
