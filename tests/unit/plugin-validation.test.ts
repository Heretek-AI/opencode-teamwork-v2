// Consolidated plugin domain suite generated from chronological test shards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHANNEL_PATTERN, MAX_BOARD_TEXT_BYTES, MAX_CHANNEL_TOPIC_BYTES, MAX_GOAL_BYTES, MAX_REGISTRY_STRING_BYTES, MEMBER_PATTERN, RunError, addMember, appendBoardMessage, archiveChannel, bindMemberSession, channelsFromText, createChannel, createRun, getMember, listMembers, loadMembers, loadPlan, loadRun, loadView, markMemberKilled, mentionsFromText, messagesFor, readBoard, readBoardForChannel, setRunTitle, setWorkflowTier, subscribeMember, updateMember, validatePlan, validateView, wakesMember, writePlan, writeView, type RunErrorCode } from "../../src/core/index.ts";
import { type PluginContext, type SetupCleanup, type ToolCallContext, type ToolDefinition, type ToolEditor, type ToolResult } from "../../src/plugin/index.ts";

const __ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "TEAMWORK_HOST_TIMEOUT_MS", "TEAMWORK_TRANSFORM_WATCHDOG_MS", "HOME"] as const;
type __EnvKey = (typeof __ENV_KEYS)[number];
type __EnvSnapshot = Record<__EnvKey, string | undefined>;
function __snapshotEnv(): __EnvSnapshot {
  const snapshot = {} as __EnvSnapshot;
  for (const key of __ENV_KEYS) snapshot[key] = process.env[key];
  return snapshot;
}
function __applyEnv(snapshot: __EnvSnapshot): void {
  for (const key of __ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const __originalEnv = __snapshotEnv();
const __sharedRoot = mkdtempSync(join(tmpdir(), "teamwork-plugin-validation-"));
const __sharedXdg = join(__sharedRoot, "xdg-data");
const __sharedConfig = join(__sharedRoot, "xdg-config");
mkdirSync(__sharedXdg, { recursive: true });
mkdirSync(__sharedConfig, { recursive: true });
process.env["XDG_DATA_HOME"] = __sharedXdg;
process.env["XDG_CONFIG_HOME"] = __sharedConfig;
const __sharedEnv = __snapshotEnv();

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const core = await import("../../src/core/index.ts");

// Shared helpers used across suites in this domain file.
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

describe("view/plan and workflow arg validation (#654)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store and project dir in temp directories BEFORE loading
// the plugin (mirrors tests/unit/p3-plugin-validation-a.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3pv-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3pv-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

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
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("model refs, schema keywords, prototype-pollution invalidations (#841)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE loading core and the plugin
// (mirrors tests/unit/2026-12-23-p3-plugin-validation.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2pv-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2pv-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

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

interface HostOptions {
  assistantReply?: string;
  variants?: string[];
  defaultModel?: { id: string; providerID: string };
}

interface Captured {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
  calls: HostCall[];
  options: HostOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Session IDs are unique across the whole file/project: a host session may
// bind only one member record project-wide (#986).
let sessionCounter = 0;

function setupPlugin(options: HostOptions = {}): Captured {
  const tools: ToolDefinition[] = [];
  const calls: HostCall[] = [];
  const record = (api: "session" | "model", method: string, arg?: unknown): void => {
    calls.push({ api, method, arg });
  };
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async (arg?: unknown) => {
      record("session", "create", arg);
      sessionCounter += 1;
      return { id: `ses_p2pv_${sessionCounter}` };
    },
    prompt: async (arg?: unknown) => {
      record("session", "prompt", arg);
      return { id: "msg_p2pv" };
    },
    wait: async (arg?: unknown) => {
      record("session", "wait", arg);
      return {};
    },
    get: async (arg?: unknown) => {
      record("session", "get", arg);
      const input = isRecord(arg) ? arg : {};
      const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : "";
      return {
        id: sessionID,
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
  const defaultModel = options.defaultModel ?? { id: "m", providerID: "p" };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: [{ id: "m", providerID: "p", variants: options.variants ?? [] }] };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: defaultModel };
    },
  };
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
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup, calls, options };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonResult(result: ToolResult): Record<string, unknown> {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) throw new Error(`expected JSON object: ${text.slice(0, 120)}`);
  return parsed;
}

function switchCalls(captured: Captured): unknown[] {
  return captured.calls
    .filter((call) => call.api === "session" && call.method === "switchModel")
    .map((call) => call.arg);
}

let runCounter = 0;
function freshRun(label: string): { runId: string; runDir: string } {
  runCounter += 1;
  return core.createRun(projectDir, { goal: `p2pv-${label}`, runId: `p2pv-${runCounter}-${label}` });
}

async function withPrototypePollution<T>(key: string, value: unknown, body: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key);
  Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true, enumerable: false });
  try {
    return await body();
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, descriptor);
  }
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2pv_coord" };

function agentStepScript(schema: Record<string, unknown>): string {
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt: "p",
          schema,
          opts: { model: { id: "m", providerID: "p" } },
        },
      },
    ],
  });
}

function workflowOutcome(result: ToolResult): { status: unknown; name: unknown; message: string } {
  const payload = parseJsonResult(result);
  const error = isRecord(payload["error"]) ? payload["error"] : undefined;
  return {
    status: payload["status"],
    name: error?.["name"],
    message: typeof error?.["message"] === "string" ? error["message"] : "",
  };
}

// ---------------------------------------------------------------------------
// #839 validateModelRef measures persisted JSON string bytes (core parity).
// ---------------------------------------------------------------------------

describe("#839 validateModelRef uses persisted JSON string bytes before host/registry mutation", () => {
  const quotes = '"'.repeat(600);
  const loneSurrogates = "\ud800".repeat(200);

  test("bound swarm_model rejects over-cap escaped id/providerID/variant before host switchModel and leaves registry unchanged", async () => {
    const captured = setupPlugin();
    const run = freshRun("bound-overcap");
    core.addMember(run.runDir, { name: "alice" });
    core.bindMemberSession(run.runDir, "alice", "ses_bound_overcap", "worker");
    try {
      const cases: Array<{ field: "id" | "providerID" | "variant"; value: string; expectedBytes: number }> = [
        { field: "id", value: quotes, expectedBytes: 1200 },
        { field: "providerID", value: quotes, expectedBytes: 1200 },
        { field: "variant", value: quotes, expectedBytes: 1200 },
        { field: "id", value: loneSurrogates, expectedBytes: 1200 },
      ];
      for (const entry of cases) {
        const model: Record<string, unknown> = { id: "m", providerID: "p" };
        model[entry.field] = entry.value;
        captured.calls.length = 0;
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, name: "alice", model },
          { agent: "coordinator", sessionID: "ses_coord_overcap" },
        );
        const text = textOf(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain(
          `model.${entry.field} must be at most 1024 bytes (persisted JSON string bytes, got ${entry.expectedBytes})`,
        );
        expect(switchCalls(captured)).toEqual([]);
        expect(core.getMember(run.runDir, "alice").model).toBeNull();
      }
    } finally {
      captured.cleanup();
    }
  });

  test("coordinator-self swarm_model rejects over-cap escaped refs with zero host switchModel calls", async () => {
    const captured = setupPlugin();
    const run = freshRun("self-overcap");
    try {
      const cases: Array<Record<string, unknown>> = [
        { id: quotes, providerID: "p" },
        { id: "m", providerID: quotes },
        { id: "m", providerID: "p", variant: quotes },
        { id: loneSurrogates, providerID: "p" },
      ];
      for (const model of cases) {
        captured.calls.length = 0;
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model },
          { agent: "coordinator", sessionID: "ses_coord_self_overcap" },
        );
        const text = textOf(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("persisted JSON string bytes, got 1200");
        expect(switchCalls(captured)).toEqual([]);
      }
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_add rejects over-cap escaped optional model refs at preflight before addMember/session side effects", async () => {
    const captured = setupPlugin();
    const run = freshRun("add-overcap");
    try {
      const cases: Array<{ field: "id" | "providerID" | "variant"; model: Record<string, unknown> }> = [
        { field: "id", model: { id: quotes, providerID: "p" } },
        { field: "providerID", model: { id: "m", providerID: quotes } },
        { field: "variant", model: { id: "m", providerID: "p", variant: quotes } },
        { field: "id", model: { id: loneSurrogates, providerID: "p" } },
      ];
      for (const entry of cases) {
        captured.calls.length = 0;
        const result = await toolByName(captured.tools, "swarm_add").execute(
          { runId: run.runId, name: "qmodel", brief: "t", model: entry.model },
          { agent: "coordinator", sessionID: "ses_coord_add_overcap" },
        );
        const text = textOf(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain(
          `model.${entry.field} must be at most 1024 bytes (persisted JSON string bytes, got 1200)`,
        );
        expect(text).not.toContain("addMember step failed");
        expect(captured.calls.filter((call) => call.api === "session" && call.method === "create")).toEqual([]);
        expect(core.loadMembers(run.runDir).members.some((member) => member.name === "qmodel")).toBe(false);
      }
    } finally {
      captured.cleanup();
    }
  });

  test("positive control: persisted-byte cap boundary is inclusive and accepted refs keep host/registry consistent", async () => {
    const captured = setupPlugin();
    const run = freshRun("cap-boundary");
    core.addMember(run.runDir, { name: "alice" });
    core.bindMemberSession(run.runDir, "alice", "ses_bound_boundary", "worker");
    try {
      // 512 quotes = 1024 persisted JSON string bytes (the exact inclusive cap).
      const boundary = '"'.repeat(512);
      expect(core.persistedJsonStringBytes(boundary)).toBe(1024);
      const ok = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, name: "alice", model: { id: boundary, providerID: "p" } },
        { agent: "coordinator", sessionID: "ses_coord_boundary" },
      );
      const payload = parseJsonResult(ok);
      const expectedModel = { id: boundary, providerID: "p" };
      expect(payload["switched"]).toBe("alice");
      expect(payload["model"]).toEqual(expectedModel);
      expect(switchCalls(captured)).toEqual([{ sessionID: "ses_bound_boundary", model: expectedModel }]);
      expect(core.getMember(run.runDir, "alice").model).toEqual(expectedModel);

      // 513 quotes = 1026 persisted bytes: refused, registry/host unchanged.
      captured.calls.length = 0;
      const over = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, name: "alice", model: { id: '"'.repeat(513), providerID: "p" } },
        { agent: "coordinator", sessionID: "ses_coord_boundary" },
      );
      const overText = textOf(over);
      expect(overText.startsWith("ERROR:")).toBe(true);
      expect(overText).toContain("model.id must be at most 1024 bytes (persisted JSON string bytes, got 1026)");
      expect(switchCalls(captured)).toEqual([]);
      expect(core.getMember(run.runDir, "alice").model).toEqual(expectedModel);

      // Plain 1024-char ASCII ref still accepted by self-switch (persisted bytes == UTF-8 bytes).
      const ascii = "x".repeat(1024);
      const asciiResult = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: { id: ascii, providerID: "p" } },
        { agent: "coordinator", sessionID: "ses_coord_boundary" },
      );
      const asciiPayload = parseJsonResult(asciiResult);
      expect(asciiPayload["model"]).toEqual({ id: ascii, providerID: "p" });
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #841 finish-gate shape walk rejects unsupported JSON Schema keywords.
// ---------------------------------------------------------------------------

describe("#841 workflow finish-gate rejects unsupported JSON Schema keywords in unexercised subschemas", () => {
  const unsupported: Array<{ keyword: string; value: unknown }> = [
    { keyword: "$ref", value: "#/d" },
    { keyword: "dependencies", value: { a: ["b"] } },
    { keyword: "dependentRequired", value: { x: ["y"] } },
    { keyword: "dependentSchemas", value: { a: true } },
    { keyword: "unevaluatedItems", value: false },
    { keyword: "unevaluatedProperties", value: false },
  ];

  for (const entry of unsupported) {
    test(`#841 unexercised property subschema rejects ${entry.keyword} loudly`, async () => {
      const options: HostOptions = { assistantReply: "{}" };
      const captured = setupPlugin(options);
      try {
        const schema: Record<string, unknown> = { properties: { a: { [entry.keyword]: entry.value } } };
        const result = await toolByName(captured.tools, "workflow_run").execute(
          { description: `p2-841-prop-${entry.keyword}`, script: agentStepScript(schema) },
          coordCtx,
        );
        const outcome = workflowOutcome(result);
        expect(outcome.status).toBe("failed");
        expect(outcome.name).toBe("WorkflowError");
        expect(outcome.message).toContain("unsupported JSON Schema keyword");
        expect(outcome.message).toContain(entry.keyword);
      } finally {
        captured.cleanup();
      }
    });
  }

  test("#841 unsupported keywords fail in every walked unexercised subschema position", async () => {
    const cases: Array<{ label: string; schema: Record<string, unknown>; reply: string; keyword: string }> = [
      { label: "anyOf-branch", schema: { anyOf: [true, { $ref: "#/d" }] }, reply: "{}", keyword: "$ref" },
      { label: "oneOf-branch", schema: { oneOf: [true, { dependentRequired: { x: ["y"] } }] }, reply: "{}", keyword: "dependentRequired" },
      { label: "properties-absent", schema: { properties: { a: { $ref: "#/d" } } }, reply: "{}", keyword: "$ref" },
      { label: "items-empty", schema: { items: { $ref: "#/d" } }, reply: "[]", keyword: "$ref" },
      { label: "prefixItems-empty", schema: { prefixItems: [{ $ref: "#/d" }] }, reply: "[]", keyword: "$ref" },
      {
        label: "if-short-circuited",
        schema: { if: { type: "string" }, then: { $ref: "#/d" } },
        reply: "2",
        keyword: "$ref",
      },
      {
        label: "else-short-circuited",
        schema: { if: { type: "number" }, else: { unevaluatedProperties: false } },
        reply: "2",
        keyword: "unevaluatedProperties",
      },
      {
        label: "additionalProperties-none",
        schema: { additionalProperties: { $ref: "#/d" } },
        reply: "{}",
        keyword: "$ref",
      },
      {
        label: "patternProperties-unmatched",
        schema: { patternProperties: { "^x": { $ref: "#/d" } } },
        reply: '{"y":1}',
        keyword: "$ref",
      },
      { label: "not-subschema", schema: { not: { dependencies: { a: ["b"] } } }, reply: "5", keyword: "dependencies" },
      { label: "propertyNames", schema: { propertyNames: { $ref: "#/d" } }, reply: "{}", keyword: "$ref" },
      {
        label: "contains-unexercised",
        schema: { type: "array", contains: { $ref: "#/d" } },
        reply: "[]",
        keyword: "$ref",
      },
    ];
    for (const entry of cases) {
      const options: HostOptions = { assistantReply: entry.reply };
      const captured = setupPlugin(options);
      try {
        const result = await toolByName(captured.tools, "workflow_run").execute(
          { description: `p2-841-${entry.label}`, script: agentStepScript(entry.schema) },
          coordCtx,
        );
        const outcome = workflowOutcome(result);
        expect(outcome.status, `${entry.label} should fail: ${outcome.message}`).toBe("failed");
        expect(outcome.name, entry.label).toBe("WorkflowError");
        expect(outcome.message, entry.label).toContain("unsupported JSON Schema keyword");
        expect(outcome.message, entry.label).toContain(entry.keyword);
      } finally {
        captured.cleanup();
      }
    }
  });

  test("#841 positive controls: supported schemas and annotation keywords still complete; root $ref still fails loudly", async () => {
    const options: HostOptions = { assistantReply: "{}" };
    const captured = setupPlugin(options);
    try {
      const supported = await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "p2-841-supported",
          script: agentStepScript({ type: "object", title: "t", description: "d", format: "custom" }),
        },
        coordCtx,
      );
      expect(workflowOutcome(supported).status).toBe("completed");

      const anyOf = await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "p2-841-anyof-supported",
          script: agentStepScript({ anyOf: [true, { type: "string" }] }),
        },
        coordCtx,
      );
      expect(workflowOutcome(anyOf).status).toBe("completed");

      const rootRef = await toolByName(captured.tools, "workflow_run").execute(
        { description: "p2-841-root-ref", script: agentStepScript({ $ref: "#/d" }) },
        coordCtx,
      );
      const rootOutcome = workflowOutcome(rootRef);
      expect(rootOutcome.status).toBe("failed");
      expect(rootOutcome.message).toContain("unsupported JSON Schema keyword");
      expect(rootOutcome.message).toContain("$ref");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #842 nested plain-object discipline for workspace mode and model refs.
// ---------------------------------------------------------------------------

describe("#842 nested input objects reject non-plain prototypes and inherited mode", () => {
  test("swarm_add rejects prototype-inherited workspace mode before member/workspace/session side effects", async () => {
    const captured = setupPlugin();
    const run = freshRun("ws-proto");
    try {
      const workspace = Object.create({ mode: "branch" }) as Record<string, unknown>;
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId: run.runId, name: "wsproto", brief: "t", workspace, model: { id: "m", providerID: "p" } },
        coordCtx,
      );
      const text = textOf(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toContain("workspace must be a plain object");
      expect(core.loadMembers(run.runDir).members.some((member) => member.name === "wsproto")).toBe(false);
      expect(captured.calls.filter((call) => call.api === "session" && call.method === "create")).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_add ignores inherited Object.prototype.mode on a plain workspace object and accepts null-prototype objects", async () => {
    const captured = setupPlugin();
    const run = freshRun("ws-inherited-mode");
    try {
      await withPrototypePollution("mode", "branch", async () => {
        const result = await toolByName(captured.tools, "swarm_add").execute(
          { runId: run.runId, name: "wsproto", brief: "t", workspace: {}, model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        const payload = parseJsonResult(result);
        expect(payload["members"]).toBeDefined();
        expect(core.getMember(run.runDir, "wsproto").workspace.mode).toBe("inherit");
      });

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto["mode"] = "inherit";
      const nullResult = await toolByName(captured.tools, "swarm_add").execute(
        { runId: run.runId, name: "wsnull", brief: "t", workspace: nullProto },
        coordCtx,
      );
      parseJsonResult(nullResult);
      expect(core.getMember(run.runDir, "wsnull").workspace.mode).toBe("inherit");

      const bareResult = await toolByName(captured.tools, "swarm_add").execute(
        { runId: run.runId, name: "wsinherit", brief: "t", workspace: "inherit" },
        coordCtx,
      );
      parseJsonResult(bareResult);
      expect(core.getMember(run.runDir, "wsinherit").workspace.mode).toBe("inherit");
    } finally {
      captured.cleanup();
    }
  });

  test("validateModelRef rejects non-plain model objects with no host switchModel, while plain/null-proto objects stay accepted", async () => {
    const captured = setupPlugin();
    const run = freshRun("model-proto");
    try {
      const inheritedVariant = Object.assign(Object.create({ variant: "from-proto" }) as Record<string, unknown>, {
        id: "m",
        providerID: "p",
      });
      const variantResult = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: inheritedVariant },
        coordCtx,
      );
      const variantText = textOf(variantResult);
      expect(variantText.startsWith("ERROR:")).toBe(true);
      expect(variantText).toContain("model must be a plain object");
      expect(switchCalls(captured)).toEqual([]);

      const inheritedFields = Object.create({ id: "m", providerID: "p" }) as Record<string, unknown>;
      const fieldsResult = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: inheritedFields },
        coordCtx,
      );
      const fieldsText = textOf(fieldsResult);
      expect(fieldsText.startsWith("ERROR:")).toBe(true);
      expect(fieldsText).toContain("model must be a plain object");
      expect(switchCalls(captured)).toEqual([]);

      const plainResult = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: { id: "m", providerID: "p" } },
        coordCtx,
      );
      expect(parseJsonResult(plainResult)["switched"]).toBe("coordinator-self");
      expect(switchCalls(captured).length).toBe(1);

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto["id"] = "m2";
      nullProto["providerID"] = "p";
      const nullResult = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: nullProto },
        coordCtx,
      );
      expect(parseJsonResult(nullResult)["switched"]).toBe("coordinator-self");
      expect(switchCalls(captured).length).toBe(2);
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #843 Object.hasOwn discipline for swarm_channel and plugin input readers.
// ---------------------------------------------------------------------------

describe("#843 Object.prototype pollution does not leak into tool input readers", () => {
  test("swarm_channel list ignores inherited name/topic/member and never throws raw TypeErrors", async () => {
    const captured = setupPlugin();
    const run = freshRun("channel-pollution");
    const channelInput = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      runId: run.runId,
      op: "list",
      ...extra,
    });
    try {
      const baseline = parseJsonResult(
        await toolByName(captured.tools, "swarm_channel").execute(channelInput(), coordCtx),
      );
      for (const [key, value] of [
        ["topic", "x"],
        ["name", "INVALID"],
        ["member", "INVALID"],
      ] as const) {
        await withPrototypePollution(key, value, async () => {
          const result = await toolByName(captured.tools, "swarm_channel").execute(channelInput(), coordCtx);
          const text = textOf(result);
          expect(text.startsWith("ERROR:")).toBe(false);
          expect(text).not.toContain("TypeError");
          expect(parseJsonResult(result)).toEqual(baseline);
        });
      }

      // Positive controls: own invalid fields are still validated loudly.
      const ownName = await toolByName(captured.tools, "swarm_channel").execute(
        channelInput({ name: "INVALID" }),
        coordCtx,
      );
      expect(textOf(ownName)).toContain("name is not a valid channel name");
      const ownMember = await toolByName(captured.tools, "swarm_channel").execute(
        channelInput({ member: "INVALID" }),
        coordCtx,
      );
      expect(textOf(ownMember)).toContain("member is not a valid member name");
      const ownTopic = await toolByName(captured.tools, "swarm_channel").execute(
        channelInput({ topic: '"'.repeat(600) }),
        coordCtx,
      );
      expect(textOf(ownTopic)).toContain("persisted JSON string bytes");

      const created = await toolByName(captured.tools, "swarm_channel").execute(
        { runId: run.runId, op: "create", name: "ops", topic: "ok" },
        coordCtx,
      );
      const createdPayload = parseJsonResult(created);
      expect(createdPayload["channel"]).toBe("ops");
      expect(createdPayload["record"]).toMatchObject({ name: "ops", topic: "ok" });
    } finally {
      captured.cleanup();
    }
  });

  test("requireRunId ignores inherited runId on swarm_status while own runId still works", async () => {
    const captured = setupPlugin();
    const run = freshRun("runid-pollution");
    try {
      await withPrototypePollution("runId", run.runId, async () => {
        const result = await toolByName(captured.tools, "swarm_status").execute({}, coordCtx);
        const text = textOf(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("invalid runId");
      });
      const own = await toolByName(captured.tools, "swarm_status").execute({ runId: run.runId }, coordCtx);
      expect(textOf(own)).toContain(`runId=${run.runId}`);
    } finally {
      captured.cleanup();
    }
  });

  test("optionalTimeoutMs ignores inherited timeoutMs on board_wait and still validates own timeoutMs", async () => {
    const captured = setupPlugin();
    const run = freshRun("timeout-pollution");
    core.addMember(run.runDir, { name: "alice" });
    core.markMemberKilled(run.runDir, "alice");
    try {
      await withPrototypePollution("timeoutMs", "not-a-number", async () => {
        const result = await toolByName(captured.tools, "board_wait").execute(
          { runId: run.runId, member: "alice", sinceSeq: 0 },
          { agent: "worker", sessionID: "ses_alice_timeout" },
        );
        const payload = parseJsonResult(result);
        expect(payload["outcome"]).toBe("killed");
      });

      const ownZero = await toolByName(captured.tools, "board_wait").execute(
        { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 },
        coordCtx,
      );
      expect(parseJsonResult(ownZero)["outcome"]).toBe("timeout");

      const ownInvalid = await toolByName(captured.tools, "board_wait").execute(
        { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: -1 },
        coordCtx,
      );
      expect(textOf(ownInvalid)).toContain("timeoutMs must be an integer between");
    } finally {
      captured.cleanup();
    }
  });

  test("board_wait ignores inherited mentionsOnly and still validates/honors own mentionsOnly", async () => {
    const captured = setupPlugin();
    const run = freshRun("mentions-pollution");
    core.addMember(run.runDir, { name: "alice" });
    core.markMemberKilled(run.runDir, "alice");
    const callCtx: ToolCallContext = { agent: "worker", sessionID: "ses_alice_mentions" };
    try {
      await withPrototypePollution("mentionsOnly", "not-a-boolean", async () => {
        const result = await toolByName(captured.tools, "board_wait").execute(
          { runId: run.runId, member: "alice", sinceSeq: 0 },
          callCtx,
        );
        expect(parseJsonResult(result)["outcome"]).toBe("killed");
      });
      const ownFalse = await toolByName(captured.tools, "board_wait").execute(
        { runId: run.runId, member: "alice", sinceSeq: 0, mentionsOnly: false },
        callCtx,
      );
      expect(parseJsonResult(ownFalse)["outcome"]).toBe("killed");
      const ownInvalid = await toolByName(captured.tools, "board_wait").execute(
        { runId: run.runId, member: "alice", sinceSeq: 0, mentionsOnly: "bad" },
        callCtx,
      );
      expect(textOf(ownInvalid)).toContain("mentionsOnly must be a boolean");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_kill ignores inherited force and still validates/honors own force", async () => {
    const captured = setupPlugin();
    const run = freshRun("kill-force-pollution");
    core.addMember(run.runDir, { name: "killme" });
    core.addMember(run.runDir, { name: "killown" });
    try {
      await withPrototypePollution("force", "not-a-boolean", async () => {
        const result = await toolByName(captured.tools, "swarm_kill").execute(
          { runId: run.runId, name: "killme" },
          coordCtx,
        );
        expect(textOf(result).startsWith("ERROR:")).toBe(false);
        expect(core.getMember(run.runDir, "killme").state).toBe("killed");
      });
      const ownInvalid = await toolByName(captured.tools, "swarm_kill").execute(
        { runId: run.runId, name: "killown", force: "bad" },
        coordCtx,
      );
      expect(textOf(ownInvalid)).toContain("force must be a boolean");
      const ownTrue = await toolByName(captured.tools, "swarm_kill").execute(
        { runId: run.runId, name: "killown", force: true },
        coordCtx,
      );
      expect(textOf(ownTrue).startsWith("ERROR:")).toBe(false);
      expect(core.getMember(run.runDir, "killown").state).toBe("killed");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_model ignores inherited effort/variant/model and keeps own-key validation", async () => {
    const options: HostOptions = { variants: ["low"], defaultModel: { id: "m", providerID: "p" } };
    const captured = setupPlugin(options);
    const run = freshRun("model-pollution");
    try {
      await withPrototypePollution("effort", 123, async () => {
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        const payload = parseJsonResult(result);
        expect(payload["switched"]).toBe("coordinator-self");
        expect(payload["model"]).toEqual({ id: "m", providerID: "p" });
      });
      expect(switchCalls(captured).at(-1)).toEqual({
        sessionID: coordCtx["sessionID"],
        model: { id: "m", providerID: "p" },
      });

      await withPrototypePollution("variant", "from-proto", async () => {
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        const payload = parseJsonResult(result);
        expect(payload["model"]).toEqual({ id: "m", providerID: "p" });
        const parsedModel = payload["model"];
        expect(isRecord(parsedModel) && Object.hasOwn(parsedModel, "variant")).toBe(false);
      });

      await withPrototypePollution("model", { id: "polluted", providerID: "p" }, async () => {
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, effort: "low" },
          coordCtx,
        );
        const payload = parseJsonResult(result);
        expect(payload["model"]).toEqual({ id: "m", providerID: "p", variant: "low" });
      });
      expect(switchCalls(captured).at(-1)).toEqual({
        sessionID: coordCtx["sessionID"],
        model: { id: "m", providerID: "p", variant: "low" },
      });

      await withPrototypePollution("quotaRemaining", "not-a-number", async () => {
        captured.calls.length = 0;
        const result = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        const payload = parseJsonResult(result);
        expect(payload["switched"]).toBe("coordinator-self");
        expect(payload["model"]).toEqual({ id: "m", providerID: "p" });
        expect(switchCalls(captured)).toEqual([
          { sessionID: coordCtx["sessionID"], model: { id: "m", providerID: "p" } },
        ]);
        // Explicit own quota-gate options are still honored under pollution.
        const ownDenied = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" }, quotaRemaining: 0 },
          coordCtx,
        );
        expect(textOf(ownDenied)).toContain("model quota exhausted");
        const ownCredit = await toolByName(captured.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" }, quotaRemaining: 0, useCredits: true },
          coordCtx,
        );
        expect(parseJsonResult(ownCredit)["switched"]).toBe("coordinator-self");
      });

      for (const key of ["useCredits", "creditsAvailable"] as const) {
        await withPrototypePollution(key, true, async () => {
          const result = await toolByName(captured.tools, "swarm_model").execute(
            { runId: run.runId, model: { id: "m", providerID: "p" }, quotaRemaining: 0 },
            coordCtx,
          );
          expect(textOf(result)).toContain("model quota exhausted");
        });
      }

      // Positive controls: own effort and own variant still resolve/validate.
      const ownEffort = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: { id: "m", providerID: "p" }, effort: "low" },
        coordCtx,
      );
      expect(parseJsonResult(ownEffort)["model"]).toEqual({ id: "m", providerID: "p", variant: "low" });
      const ownVariant = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: { id: "m", providerID: "p", variant: "custom" } },
        coordCtx,
      );
      expect(parseJsonResult(ownVariant)["model"]).toEqual({ id: "m", providerID: "p", variant: "custom" });
      const ownInvalidVariant = await toolByName(captured.tools, "swarm_model").execute(
        { runId: run.runId, model: { id: "m", providerID: "p", variant: 123 } },
        coordCtx,
      );
      expect(textOf(ownInvalidVariant)).toContain("variant must be a non-empty string");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_add ignores inherited model/workspace/quotaRemaining/useCredits/fork (own keys only)", async () => {
    const captured = setupPlugin();
    const run = freshRun("add-pollution");
    let nameCounter = 0;
    const add = async (extra: Record<string, unknown> = {}) => {
      nameCounter += 1;
      const name = `poll${nameCounter}`;
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId: run.runId, name, brief: "t", ...extra },
        coordCtx,
      );
      return { name, result };
    };
    const firstMember = (payload: Record<string, unknown>): Record<string, unknown> => {
      const members = payload["members"];
      if (!Array.isArray(members) || !isRecord(members[0])) throw new Error("expected members array");
      return members[0];
    };
    try {
      await withPrototypePollution("model", { id: "polluted", providerID: "p" }, async () => {
        const { name, result } = await add();
        const payload = parseJsonResult(result);
        expect(firstMember(payload)["model"]).toEqual({ id: "m", providerID: "p" });
        const raw = readFileSync(join(run.runDir, "members.json"), "utf8");
        expect(raw).not.toContain("polluted");
        expect(core.getMember(run.runDir, name).model).toEqual({ id: "m", providerID: "p" });
      });

      await withPrototypePollution("variant", "from-proto", async () => {
        const { name, result } = await add({ model: { id: "m", providerID: "p" } });
        const payload = parseJsonResult(result);
        const member = firstMember(payload);
        expect(member["model"]).toEqual({ id: "m", providerID: "p" });
        const persisted = core.getMember(run.runDir, name);
        expect(persisted.model).toEqual({ id: "m", providerID: "p" });
        expect(isRecord(persisted.model) && Object.hasOwn(persisted.model, "variant")).toBe(false);
      });

      let workspaceName = "";
      await withPrototypePollution("workspace", "branch", async () => {
        const { name, result } = await add();
        workspaceName = name;
        const payload = parseJsonResult(result);
        expect(firstMember(payload)["workspaceMode"]).toBe("inherit");
        const persisted = core.getMember(run.runDir, name);
        expect(persisted.workspace.mode).toBe("inherit");
        expect(persisted.workspace.path).toBe(persisted.workspace.rootDir);
      });
      expect(core.getMember(run.runDir, workspaceName).workspace.mode).toBe("inherit");

      await withPrototypePollution("quotaRemaining", "not-a-number", async () => {
        const { name, result } = await add();
        const payload = parseJsonResult(result);
        expect(firstMember(payload)["name"]).toBe(name);
        const raw = readFileSync(join(run.runDir, "members.json"), "utf8");
        expect(raw).not.toContain("not-a-number");
        expect(core.getMember(run.runDir, name).quotaRemaining).toBeUndefined();
      });

      for (const key of ["useCredits", "creditsAvailable"] as const) {
        await withPrototypePollution(key, "yes", async () => {
          const { result } = await add();
          parseJsonResult(result);
        });
      }

      await withPrototypePollution("channels", ["bogus"], async () => {
        const { name, result } = await add();
        const payload = parseJsonResult(result);
        expect(firstMember(payload)["name"]).toBe(name);
        const raw = readFileSync(join(run.runDir, "members.json"), "utf8");
        expect(raw).not.toContain("bogus");
        expect(core.getMember(run.runDir, name).channels).toEqual([]);
      });

      let forkName = "";
      await withPrototypePollution("fork", 123, async () => {
        const { name, result } = await add();
        forkName = name;
        parseJsonResult(result);
      });
      expect(core.getMember(run.runDir, forkName).name).toBe(forkName);

      // Positive control: own quotaRemaining/workspace/channels/fork validation remains active.
      const ownQuota = await add({ quotaRemaining: -1 });
      expect(textOf(ownQuota.result)).toContain("quotaRemaining must be a finite number >= 0");
      const ownWorkspace = await add({ workspace: Object.create({ mode: "branch" }) as Record<string, unknown> });
      expect(textOf(ownWorkspace.result)).toContain("workspace must be a plain object");
      const createdChannel = await toolByName(captured.tools, "swarm_channel").execute(
        { runId: run.runId, op: "create", name: "ops", topic: "ok" },
        coordCtx,
      );
      parseJsonResult(createdChannel);
      const ownChannels = await add({ channels: ["ops"] });
      parseJsonResult(ownChannels.result);
      expect(core.getMember(run.runDir, ownChannels.name).channels).toEqual(["ops"]);
      const invalidChannels = await add({ channels: ["BAD"] });
      expect(textOf(invalidChannels.result)).toContain("channels entries must match");
      const ownFork = await add({ fork: 123 });
      expect(textOf(ownFork.result)).toContain("fork must be a roster name string or an object");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_add ignores inherited tasks/n fanout aliases and still honors own values", async () => {
    const captured = setupPlugin();
    const run = freshRun("fanout-pollution");
    let nameCounter = 0;
    const add = async (extra: Record<string, unknown> = {}) => {
      nameCounter += 1;
      const name = `fan${nameCounter}`;
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId: run.runId, name, brief: "t", ...extra },
        coordCtx,
      );
      return { name, result };
    };
    const memberNames = (payload: Record<string, unknown>): string[] => {
      const members = payload["members"];
      if (!Array.isArray(members)) throw new Error("expected members array");
      return members.map((member) => (isRecord(member) && typeof member["name"] === "string" ? member["name"] : ""));
    };
    try {
      await withPrototypePollution("tasks", "not-a-number", async () => {
        const { name, result } = await add();
        expect(memberNames(parseJsonResult(result))).toEqual([name]);
      });
      await withPrototypePollution("n", "not-a-number", async () => {
        const { name, result } = await add();
        expect(memberNames(parseJsonResult(result))).toEqual([name]);
      });

      // Own values are still honored: n:2 fans out; invalid own values fail.
      const ownN = await add({ n: 2 });
      expect(memberNames(parseJsonResult(ownN.result))).toEqual([`${ownN.name}-1`, `${ownN.name}-2`]);
      const ownTasks = await add({ tasks: ["first slice", "second slice"] });
      expect(memberNames(parseJsonResult(ownTasks.result))).toEqual([
        `${ownTasks.name}-1`,
        `${ownTasks.name}-2`,
      ]);
      const ownInvalid = await add({ tasks: 99 });
      expect(textOf(ownInvalid.result)).toContain("tasks must be an integer between 1 and 16");
    } finally {
      captured.cleanup();
    }
  });

  test("workflow_run ignores inherited allowCode/script/scriptPath/waitMsBeforeAsync/runId", async () => {
    const captured = setupPlugin();
    const run = freshRun("wf-runid-pollution");
    const script = JSON.stringify({ steps: [] });
    const runWorkflow = async (description: string, extra: Record<string, unknown> = {}) =>
      toolByName(captured.tools, "workflow_run").execute(
        { description, script, ...extra },
        { agent: "coordinator", sessionID: "ses_coord_wf_run" },
      );
    try {
      for (const allowCode of [true, "true"] as const) {
        await withPrototypePollution("allowCode", allowCode, async () => {
          const result = await runWorkflow(`p2-843-allowcode-${String(allowCode)}`);
          expect(workflowOutcome(result).status).toBe("completed");
        });
      }

      await withPrototypePollution("scriptPath", "/nonexistent/script.json", async () => {
        const result = await runWorkflow("p2-843-scriptpath-polluted");
        expect(workflowOutcome(result).status).toBe("completed");
      });

      await withPrototypePollution("waitMsBeforeAsync", "bad", async () => {
        const result = await runWorkflow("p2-843-wait-polluted");
        expect(workflowOutcome(result).status).toBe("completed");
      });

      await withPrototypePollution("script", script, async () => {
        const result = await toolByName(captured.tools, "workflow_run").execute(
          { description: "p2-843-script-polluted" },
          { agent: "coordinator", sessionID: "ses_coord_wf_run" },
        );
        const text = textOf(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("requires exactly one of script or scriptPath");
      });

      await withPrototypePollution("runId", "not-a-run-id", async () => {
        const result = await runWorkflow("p2-843-runid-polluted");
        expect(workflowOutcome(result).status).toBe("completed");
      });

      // Own runId still wins over ambient pollution (valid accepted, invalid rejected).
      await withPrototypePollution("runId", run.runId, async () => {
        const ownInvalid = await runWorkflow("p2-843-runid-own-invalid", { runId: "BAD" });
        expect(textOf(ownInvalid)).toContain("invalid runId");
        const ownValid = await runWorkflow("p2-843-runid-own-valid", { runId: run.runId });
        expect(workflowOutcome(ownValid).status).toBe("completed");
      });

      // Positive controls: own allowCode:true is still refused; script-only works.
      const ownAllow = await runWorkflow("p2-843-allowcode-own", { allowCode: true });
      expect(textOf(ownAllow)).toContain("allowCode:true is no longer supported");
      const ownScript = await runWorkflow("p2-843-script-own");
      expect(workflowOutcome(ownScript).status).toBe("completed");
    } finally {
      captured.cleanup();
    }
  });

  test("workflow_status ignores inherited cancel while own cancel validation remains", async () => {
    const captured = setupPlugin();
    try {
      const started = await toolByName(captured.tools, "workflow_run").execute(
        { description: "p2-843-wfstatus", script: JSON.stringify({ steps: [] }) },
        { agent: "coordinator", sessionID: "ses_coord_wf_status" },
      );
      const startedPayload = parseJsonResult(started);
      const workflowId = startedPayload["workflowId"];
      expect(typeof workflowId).toBe("string");

      await withPrototypePollution("cancel", "yes", async () => {
        const result = await toolByName(captured.tools, "workflow_status").execute(
          { workflowId },
          { agent: "coordinator", sessionID: "ses_coord_wf_status" },
        );
        const payload = parseJsonResult(result);
        expect(payload["workflowId"]).toBe(workflowId);
        expect(payload["status"]).toBe("completed");
      });

      const ownInvalid = await toolByName(captured.tools, "workflow_status").execute(
        { workflowId, cancel: "yes" },
        { agent: "coordinator", sessionID: "ses_coord_wf_status" },
      );
      expect(textOf(ownInvalid)).toContain("cancel must be a boolean");
      const ownFalse = await toolByName(captured.tools, "workflow_status").execute(
        { workflowId, cancel: false },
        { agent: "coordinator", sessionID: "ses_coord_wf_status" },
      );
      expect(parseJsonResult(ownFalse)["status"]).toBe("completed");
    } finally {
      captured.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("member/channel names and pattern parity (#633)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// P2 Wave cluster channels-board: #633 agy 1.6.3 name/pattern parity.
// These tests assert the EXPECTED agy 1.6.3 behavior (red on base af21a2a).

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { xdg: string; runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-names-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { xdg, runDir: run.runDir, opts: { dataDir: xdg } };
}

describe("P2 #633: agy 1.6.3 member/channel name parity", () => {
  test("MEMBER_PATTERN allows lowercase letter-or-digit start, underscore, and max 24 chars", () => {
    expect(MEMBER_PATTERN.test("parser_2")).toBe(true);
    expect(MEMBER_PATTERN.test("2fa")).toBe(true);
    expect(MEMBER_PATTERN.test("a")).toBe(true);
    expect(MEMBER_PATTERN.test("a".repeat(24))).toBe(true);
    expect(MEMBER_PATTERN.test("a".repeat(25))).toBe(false);
    expect(MEMBER_PATTERN.test("_parser")).toBe(false);
    expect(MEMBER_PATTERN.test("-parser")).toBe(false);
    expect(MEMBER_PATTERN.test("Parser")).toBe(false);
  });

  test("CHANNEL_PATTERN requires a lowercase letter start, no underscore, and max 24 chars", () => {
    expect(CHANNEL_PATTERN.test("ops")).toBe(true);
    expect(CHANNEL_PATTERN.test("ops-1")).toBe(true);
    expect(CHANNEL_PATTERN.test("a".repeat(24))).toBe(true);
    expect(CHANNEL_PATTERN.test("a".repeat(25))).toBe(false);
    expect(CHANNEL_PATTERN.test("ops_1")).toBe(false);
    expect(CHANNEL_PATTERN.test("2fa")).toBe(false);
    expect(CHANNEL_PATTERN.test("Parser")).toBe(false);
  });

  test("mentionsFromText parses agy-valid @parser_2/@2fa names; channelsFromText caps channels at 24", () => {
    expect(mentionsFromText("@parser_2 hi")).toEqual(["parser_2"]);
    expect(mentionsFromText("@2fa hi")).toEqual(["2fa"]);
    expect(mentionsFromText("@@parser_2 hi")).toEqual(["parser_2"]);
    const ch24 = "a".repeat(24);
    const ch25 = "a".repeat(25);
    expect(channelsFromText(`@#${ch24} hi`)).toEqual([ch24]);
    expect(channelsFromText(`@#${ch25} hi`)).toEqual([]);
    expect(channelsFromText("@#ops_1 hi")).toEqual([]);
  });

  test("addMember accepts parser_2, 2fa, and 24-char names and they resolve mentions/wakes", () => {
    const { runDir, opts } = makeRun("names-valid-members");
    expect(addMember(runDir, { name: "parser_2" }, opts).name).toBe("parser_2");
    expect(addMember(runDir, { name: "2fa" }, opts).name).toBe("2fa");
    const longName = "a".repeat(24);
    expect(addMember(runDir, { name: longName }, opts).name).toBe(longName);

    const posted = appendBoardMessage(runDir, { from: "coordinator", text: "@parser_2 @2fa hi" }, opts);
    expect(posted.mentions).toEqual(["parser_2", "2fa"]);
    expect(messagesFor("parser_2", runDir, 0, opts).map((message) => message.seq)).toEqual([posted.seq]);
    expect(messagesFor("2fa", runDir, 0, opts).map((message) => message.seq)).toEqual([posted.seq]);
  });

  test("addMember rejects over-24-char names and reserved coordinator-* names", () => {
    const { runDir, opts } = makeRun("names-invalid-members");
    expectCode(() => addMember(runDir, { name: "a".repeat(25) }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator-1" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator-2" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "all" }, opts), "invalid_member");
  });

  test("createChannel accepts 24-char names and rejects 25-char names", () => {
    const { runDir, opts } = makeRun("names-valid-channels");
    const ch24 = "a".repeat(24);
    expect(createChannel(runDir, { name: ch24 }, opts).name).toBe(ch24);
    expectCode(() => createChannel(runDir, { name: "a".repeat(25) }, opts), "invalid_member");
  });

  test("createChannel rejects reserved all/here and invalid underscore/digit starts", () => {
    const { runDir, opts } = makeRun("names-invalid-channels");
    for (const name of ["all", "here", "main", "ops_1", "2fa", "_ops"]) {
      expectCode(() => createChannel(runDir, { name }, opts), "invalid_member");
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("channel registry existence and archive enforcement (#634)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// P2 Wave cluster channels-board: #634 channel registry existence/archive
// enforcement. Expected behavior: unknown channels can be neither subscribed
// nor posted to; archived channels refuse new posts/wakes/subscriptions while
// their existing history stays readable.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-registry-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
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

describe("P2 #634: channel registry existence and archive enforcement", () => {
  test("addMember refuses unknown channels and leaves no partial member record", () => {
    const { runDir, opts } = makeRun("registry-add-unknown");
    expectCode(() => addMember(runDir, { name: "alice", channels: ["ghost"] }, opts), "invalid_member");
    expectCode(
      () => addMember(runDir, { name: "carol", channels: ["ops", "ghost"] }, opts),
      "invalid_member",
    );
    expect(listMembers(runDir, opts).some((member) => member.name === "alice")).toBe(false);
    expect(listMembers(runDir, opts).some((member) => member.name === "carol")).toBe(false);

    createChannel(runDir, { name: "ops" }, opts);
    expect(addMember(runDir, { name: "bob", channels: ["ops"] }, opts).channels).toEqual(["ops"]);
    expect(addMember(runDir, { name: "mainsub", channels: ["main"] }, opts).channels).toEqual(["main"]);
  });

  test("updateMember channels requires registered channels", () => {
    const { runDir, opts } = makeRun("registry-update-unknown");
    addMember(runDir, { name: "alice" }, opts);
    expectCode(() => updateMember(runDir, "alice", { channels: ["ghost"] }, opts), "invalid_member");
    createChannel(runDir, { name: "ops" }, opts);
    expect(updateMember(runDir, "alice", { channels: ["ops"] }, opts).channels).toEqual(["ops"]);
  });

  test("posting to an unknown channel is refused and never reaches the board", () => {
    const { runDir, opts } = makeRun("registry-post-unknown");
    const error = catchRunError(() =>
      appendBoardMessage(runDir, { from: "coordinator", text: "hello ghost2", channel: "ghost2" }, opts),
    );
    expect(error.message.length).toBeGreaterThan(0);
    expect(readBoard(runDir, 0, opts)).toEqual([]);
  });

  test("posting to an archived channel is refused, wakes nobody, and keeps history readable", () => {
    const { runDir, opts } = makeRun("registry-post-archived");
    createChannel(runDir, { name: "ops" }, opts);
    addMember(runDir, { name: "bob", channels: ["ops"] }, opts);
    const live = appendBoardMessage(runDir, { from: "coordinator", text: "@bob ops live", channel: "ops" }, opts);
    expect(live.seq).toBe(1);
    archiveChannel(runDir, "ops", opts);

    const error = catchRunError(() =>
      appendBoardMessage(runDir, { from: "coordinator", text: "@#ops ping", channel: "ops" }, opts),
    );
    expect(error.message.length).toBeGreaterThan(0);

    // No new post landed: archived history is unchanged and still readable.
    expect(readBoard(runDir, 0, opts).map((message) => message.seq)).toEqual([1]);
    expect(readBoardForChannel(runDir, "ops", 0, opts).map((message) => message.seq)).toEqual([1]);
    expect(readBoardForChannel(runDir, "ops", 1, opts)).toEqual([]);
  });

  test("archived channels refuse new subscriptions while unknown channels stay refused", () => {
    const { runDir, opts } = makeRun("registry-subscribe-archived");
    createChannel(runDir, { name: "ops" }, opts);
    addMember(runDir, { name: "bob" }, opts);
    addMember(runDir, { name: "carol" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "archived history", channel: "ops" }, opts);
    archiveChannel(runDir, "ops", opts);

    expectCode(() => subscribeMember(runDir, "bob", "ops", opts), "invalid_member");
    expectCode(() => subscribeMember(runDir, "carol", "ghost", opts), "invalid_member");
    // Prior history remains readable after archive.
    expect(readBoardForChannel(runDir, "ops", 0, opts).map((message) => message.text)).toEqual([
      "archived history",
    ]);
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("channel wake semantics (#587)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// P2 Wave cluster channels-board: #587 @#channel wake routing parity with agy
// 1.6.3. Expected: @#channel wakes subscribed members from ANY home channel;
// @#main is refused like a channel address; standing roles (coordinator,
// narrator, monitor) receive all-channel wakes; unknown/archived channels call
// nobody.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-wakes-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
}

describe("P2 #587: @#channel wake semantics", () => {
  test("@#channel wakes subscribed members from any home channel", () => {
    const { runDir, opts } = makeRun("wakes-cross-channel");
    createChannel(runDir, { name: "parser" }, opts);
    createChannel(runDir, { name: "extra" }, opts);
    addMember(runDir, { name: "worker-1", role: "worker", channels: ["parser"] }, opts);
    addMember(runDir, { name: "bob", role: "worker" }, opts);

    const fromExtra = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser status?", channel: "extra" },
      opts,
    );
    const sameChannel = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser same channel", channel: "parser" },
      opts,
    );
    const fromMain = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser from main", channel: "main" },
      opts,
    );

    expect(
      wakesMember(fromExtra, "worker-1", {
        subscribedChannels: ["main", "parser"],
        mentionsOnly: true,
      }),
    ).toBe(true);
    expect(messagesFor("worker-1", runDir, 0, opts).map((message) => message.seq)).toEqual([
      fromExtra.seq,
      sameChannel.seq,
      fromMain.seq,
    ]);
    // A non-subscriber is not woken by the channel address.
    expect(messagesFor("bob", runDir, 0, opts)).toEqual([]);
  });

  test("@#main is refused as a channel address even from main", () => {
    const { runDir, opts } = makeRun("wakes-main-refused");
    addMember(runDir, { name: "worker-1", role: "worker" }, opts);

    expect(
      wakesMember(
        { from: "coordinator", text: "@#main status?", channel: "main" },
        "worker-1",
        { subscribedChannels: ["main"], mentionsOnly: true },
      ),
    ).toBe(false);
    expect(
      wakesMember(
        { from: "coordinator", text: "@#main status?", channel: "extra" },
        "worker-1",
        { subscribedChannels: ["main", "extra"], mentionsOnly: true },
      ),
    ).toBe(false);

    expect(
      () =>
        appendBoardMessage(
          runDir,
          { from: "coordinator", text: "@#main broadcast", channel: "main" },
          opts,
        ),
    ).toThrow("@#main is everyone; write @all");
    expect(readBoard(runDir, 0, opts)).toEqual([]);
    expect(messagesFor("worker-1", runDir, 0, opts)).toEqual([]);
  });

  test("standing roles coordinator/narrator/monitor receive all-channel @#channel wakes", () => {
    const { runDir, opts } = makeRun("wakes-standing-roles");
    createChannel(runDir, { name: "parser" }, opts);
    createChannel(runDir, { name: "extra" }, opts);
    addMember(runDir, { name: "worker-1", role: "worker", channels: ["parser"] }, opts);
    addMember(runDir, { name: "bob", role: "worker" }, opts);
    addMember(runDir, { name: "monitor", role: "monitor" }, opts);
    addMember(runDir, { name: "narrator-1", role: "narrator" }, opts);

    // Author is a non-subscriber (bob), not a standing role: own-post
    // exclusion must still hold for the coordinator/monitor/narrator targets.
    const post = appendBoardMessage(
      runDir,
      { from: "bob", text: "@#parser all hands", channel: "extra" },
      opts,
    );
    for (const name of ["worker-1", "monitor", "narrator-1", "coordinator"]) {
      expect(messagesFor(name, runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);
    }
    // An unsubscribed ordinary member still does not receive the channel wake.
    expect(messagesFor("bob", runDir, 0, opts)).toEqual([]);
  });

  test("unknown or archived @#channel addresses call nobody", () => {
    const { runDir, opts } = makeRun("wakes-unknown-archived");
    createChannel(runDir, { name: "archived-ch" }, opts);
    addMember(runDir, { name: "bob", role: "worker", channels: ["archived-ch"] }, opts);
    addMember(runDir, { name: "monitor", role: "monitor" }, opts);
    addMember(runDir, { name: "narrator-1", role: "narrator" }, opts);
    const history = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "archived history", channel: "archived-ch" },
      opts,
    );
    expect(history.seq).toBe(1);
    archiveChannel(runDir, "archived-ch", opts);

    expect(
      () => appendBoardMessage(runDir, { from: "coordinator", text: "@#ghost call", channel: "main" }, opts),
    ).toThrow("unknown channel");
    expect(
      () =>
        appendBoardMessage(
          runDir,
          { from: "coordinator", text: "@#archived-ch ping", channel: "main" },
          opts,
        ),
    ).toThrow("archived channel");
    // Both refused before writing: only the archived history line exists.
    expect(readBoard(runDir, 0, opts).map((message) => message.seq)).toEqual([1]);

    for (const name of ["bob", "monitor", "narrator-1", "coordinator"]) {
      const wokenSeqs = messagesFor(name, runDir, 0, opts).map((message) => message.seq);
      expect(wokenSeqs).not.toContain(2);
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("schema patterns, editor.add, finish gate, title/tier validation", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store and project dir in temp directories BEFORE loading
// the plugin (mirrors tests/unit/p2-plugin-calltool-alias.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-validation-a-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-validation-a-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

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
  replyForPrompt?: (promptText: string) => string | undefined;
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
  const host: FakeHost = {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
  };
  const record = (api: "session" | "model", method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api, method, arg });
    return isRecord(arg) ? arg : {};
  };
  const session = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      hostSessionCounter += 1;
      const id = `ses_p3_${hostSessionCounter}`;
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("session", "prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const text = typeof input["text"] === "string" ? input["text"] : "";
      const reply = host.replyForPrompt?.(text);
      if (reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: reply }]);
      }
      return { id: `msg_${sessionID}`, sessionID };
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
      const input = record("session", "remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.sessions.delete(sessionID);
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
  warnings: string[];
  tool: (name: string) => ToolDefinition;
  run: (
    name: string,
    input: Record<string, unknown>,
    callCtx?: ToolCallContext,
  ) => Promise<ToolResult>;
  text: (result: ToolResult) => string;
  runWorkflow: (
    input: Record<string, unknown>,
    callCtx?: ToolCallContext,
  ) => Promise<Record<string, unknown>>;
}

function createFixture(options?: {
  rejectTool?: string;
  replyForPrompt?: (promptText: string) => string | undefined;
}): Fixture {
  const tools: ToolDefinition[] = [];
  const warnings: string[] = [];
  const { host, session, model } = createFakeHost();
  if (options?.replyForPrompt !== undefined) host.replyForPrompt = options.replyForPrompt;
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
            if (options?.rejectTool !== undefined && tool.name === options.rejectTool) {
              return false as unknown as void;
            }
            return undefined;
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: {
      info: () => {},
      debug: () => {},
      warn: (message: unknown) => {
        warnings.push(String(message));
      },
      error: (message: unknown) => {
        warnings.push(String(message));
      },
    },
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
  const defaultCallCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_coord" };
  const run = async (
    name: string,
    input: Record<string, unknown>,
    callCtx: ToolCallContext = defaultCallCtx,
  ): Promise<ToolResult> => tool(name).execute(input, callCtx);
  const runWorkflow = async (
    input: Record<string, unknown>,
    callCtx: ToolCallContext = defaultCallCtx,
  ): Promise<Record<string, unknown>> => {
    const raw = text(await run("workflow_run", input, callCtx));
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`workflow_run returned non-JSON: ${raw.slice(0, 300)}`);
    }
    if (!isRecord(parsed)) throw new Error(`workflow_run returned non-object JSON: ${raw.slice(0, 300)}`);
    return parsed;
  };
  return { tools, host, warnings, tool, run, text, runWorkflow };
}

function errorOf(out: Record<string, unknown>): Record<string, unknown> {
  return isRecord(out["error"]) ? out["error"] : {};
}

test("#601 workflow_run agent schema with an invalid regex pattern fails loudly", async () => {
  const fixture = createFixture({ replyForPrompt: () => '{"x":"anything"}' });
  const out = await fixture.runWorkflow({
    description: "p601-invalid-pattern",
    script: JSON.stringify({
      steps: [
        {
          agent: {
            prompt: "give x",
            schema: {
              type: "object",
              required: ["x"],
              properties: { x: { type: "string", pattern: "[" } },
            },
          },
        },
      ],
    }),
  });
  const error = errorOf(out);
  expect({
    status: out["status"],
    errorName: String(error["name"] ?? ""),
    mentionsPattern: /pattern/i.test(String(error["message"] ?? "")),
  }).toEqual({ status: "failed", errorName: "WorkflowError", mentionsPattern: true });
});

test("#598 editor.add returning false rejects the tool, warns degraded, and keeps other tools usable", async () => {
  const fixture = createFixture({ rejectTool: "ping" });

  // The capture array still shows every attempted definition.
  expect(fixture.tools.map((tool) => tool.name)).toContain("ping");
  expect(fixture.tools.map((tool) => tool.name)).toContain("workflow_run");

  const rejected = await fixture.runWorkflow({
    description: "p598-rejected-ping",
    script: JSON.stringify({ steps: [{ call: ["ping", { message: "x" }] }] }),
  });
  const rejectedError = errorOf(rejected);

  const other = await fixture.runWorkflow({
    description: "p598-other-tool",
    script: JSON.stringify({
      steps: [{ call: ["workflow_status", { workflowId: "wf-missing" }] }],
    }),
  });
  const otherError = errorOf(other);

  expect({
    pingStatus: rejected["status"],
    pingErrorName: String(rejectedError["name"] ?? ""),
    pingErrorMentionsUnknownTool: /unknown tool/i.test(String(rejectedError["message"] ?? "")),
    pingResult: rejected["result"] ?? null,
    otherErrorMentionsWorkflowId: /unknown workflowId/i.test(String(otherError["message"] ?? "")),
    otherErrorMentionsUnknownTool: /unknown tool/i.test(String(otherError["message"] ?? "")),
    degradedWarn: fixture.warnings.some(
      (line) => /degraded/i.test(line) && line.includes("ping"),
    ),
  }).toEqual({
    pingStatus: "failed",
    pingErrorName: "WorkflowError",
    pingErrorMentionsUnknownTool: true,
    pingResult: null,
    otherErrorMentionsWorkflowId: true,
    otherErrorMentionsUnknownTool: false,
    degradedWarn: true,
  });
});

test("#600 call_tool classifies EACCES as WorkflowError while keeping explicit denials typed", async () => {
  const fixture = createFixture();
  const script = JSON.stringify({
    steps: [{ call: ["board_post", { runId: "run-x", from: "coordinator", text: "hi" }] }],
  });
  const runWithHost = async (
    hostCall: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  ): Promise<{ status: unknown; errorName: string; denied: boolean }> => {
    const callCtx: ToolCallContext = {
      agent: "coordinator",
      sessionID: "ses_p3_coord",
      tool: { call: hostCall },
    };
    const out = await fixture.runWorkflow({ description: "p600-classify", script }, callCtx);
    const error = errorOf(out);
    return {
      status: out["status"],
      errorName: String(error["name"] ?? ""),
      denied: error["denied"] === true,
    };
  };

  const eaccesText = await runWithHost(async () => ({
    content: [{ type: "text", text: "ERROR: cannot read board: EACCES: permission denied" }],
  }));
  const deniedText = await runWithHost(async () => ({
    content: [{ type: "text", text: "ERROR: board_post denied: coordinator only" }],
  }));
  const deniedHostText = await runWithHost(async () => ({
    content: [{ type: "text", text: "ERROR: denied-host" }],
  }));
  const eaccesThrow = await runWithHost(async () => {
    throw new Error("EACCES: permission denied");
  });

  expect({ eaccesText, deniedText, deniedHostText, eaccesThrow }).toEqual({
    eaccesText: { status: "failed", errorName: "WorkflowError", denied: false },
    deniedText: { status: "failed", errorName: "ToolDeniedError", denied: true },
    deniedHostText: { status: "failed", errorName: "ToolDeniedError", denied: true },
    eaccesThrow: { status: "failed", errorName: "WorkflowError", denied: false },
  });
});

test("#616 workflow_run finish gate uses own-property membership for schema lookups", async () => {
  const cases: Array<{
    label: string;
    schema: Record<string, unknown>;
    reply: string;
    expected: "completed" | "failed";
  }> = [
    {
      label: "required-constructor",
      schema: { type: "object", required: ["constructor"] },
      reply: "{}",
      expected: "failed",
    },
    {
      label: "required-tostring",
      schema: { type: "object", required: ["toString"] },
      reply: "{}",
      expected: "failed",
    },
    {
      label: "addl-constructor",
      schema: { type: "object", properties: {}, additionalProperties: false },
      reply: '{"constructor":1}',
      expected: "failed",
    },
    {
      label: "addl-tostring",
      schema: { type: "object", properties: {}, additionalProperties: false },
      reply: '{"toString":1}',
      expected: "failed",
    },
    {
      label: "addl-proto",
      schema: { type: "object", properties: {}, additionalProperties: false },
      reply: '{"__proto__":1}',
      expected: "failed",
    },
    {
      label: "control-missing-required",
      schema: { type: "object", required: ["n"] },
      reply: "{}",
      expected: "failed",
    },
    {
      label: "control-valid",
      schema: {
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer" } },
        additionalProperties: false,
      },
      reply: '{"n":1}',
      expected: "completed",
    },
  ];
  const replies = new Map(cases.map((entry) => [entry.label, entry.reply]));
  const fixture = createFixture({
    replyForPrompt: (promptText) => {
      const match = /CASE:([a-z0-9-]+)/.exec(promptText);
      return match === null ? undefined : replies.get(match[1] as string);
    },
  });
  const results: Array<{ label: string; status: unknown }> = [];
  for (const entry of cases) {
    const out = await fixture.runWorkflow({
      description: `p616-${entry.label}`,
      script: JSON.stringify({
        steps: [{ agent: { prompt: `CASE:${entry.label}`, schema: entry.schema } }],
      }),
    });
    results.push({ label: entry.label, status: out["status"] });
  }
  expect(results).toEqual(cases.map((entry) => ({ label: entry.label, status: entry.expected })));
});

test("#615 workflow_run finish gate honors boolean subschemas, conditionals, and uniqueItems", async () => {
  const cases: Array<{
    label: string;
    schema: Record<string, unknown>;
    reply: string;
    expected: "completed" | "failed";
  }> = [
    {
      label: "props-false-sub",
      schema: { type: "object", properties: { a: false } },
      reply: '{"a":1}',
      expected: "failed",
    },
    {
      label: "props-false-top",
      schema: { type: "object", properties: false },
      reply: '{"x":1}',
      expected: "failed",
    },
    {
      label: "contains-true-empty",
      schema: { type: "array", contains: true },
      reply: "[]",
      expected: "failed",
    },
    {
      label: "contains-false-nonempty",
      schema: { type: "array", contains: false },
      reply: "[1]",
      expected: "failed",
    },
    {
      label: "propnames-false",
      schema: { type: "object", propertyNames: false },
      reply: '{"a":1}',
      expected: "failed",
    },
    {
      label: "allof-false",
      schema: { allOf: [false] },
      reply: "5",
      expected: "failed",
    },
    {
      label: "if-true-then",
      schema: { if: true, then: { type: "string" } },
      reply: "5",
      expected: "failed",
    },
    {
      label: "if-false-else",
      schema: { if: false, else: { type: "string" } },
      reply: "5",
      expected: "failed",
    },
    {
      label: "unique-items",
      schema: { type: "array", uniqueItems: true },
      reply: "[1,1]",
      expected: "failed",
    },
    {
      label: "control-violation",
      schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
      reply: '{"n":"x"}',
      expected: "failed",
    },
    {
      label: "control-valid",
      schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
      reply: '{"n":1}',
      expected: "completed",
    },
  ];
  const replies = new Map(cases.map((entry) => [entry.label, entry.reply]));
  const fixture = createFixture({
    replyForPrompt: (promptText) => {
      const match = /CASE:([a-z0-9-]+)/.exec(promptText);
      return match === null ? undefined : replies.get(match[1] as string);
    },
  });
  const results: Array<{ label: string; status: unknown }> = [];
  for (const entry of cases) {
    const out = await fixture.runWorkflow({
      description: `p615-${entry.label}`,
      script: JSON.stringify({
        steps: [{ agent: { prompt: `CASE:${entry.label}`, schema: entry.schema } }],
      }),
    });
    results.push({ label: entry.label, status: out["status"] });
  }
  expect(results).toEqual(cases.map((entry) => ({ label: entry.label, status: entry.expected })));
});

test("#619 resolveTier refuses prototype-named tiers without creating sessions", async () => {
  const handle = createRun(projectDir, { goal: "p619-tier-prototype" });
  setWorkflowTier(handle.runDir, "flash", { id: "m", providerID: "p" });
  const fixture = createFixture({ replyForPrompt: () => '"ok"' });
  const tiers = ["constructor", "toString", "__proto__", "missing-tier", "flash"];
  const rows: Array<Record<string, unknown>> = [];
  for (const tier of tiers) {
    const createCallsBefore = fixture.host.calls.filter(
      (call) => call.api === "session" && call.method === "create",
    ).length;
    const out = await fixture.runWorkflow({
      description: `p619-${tier}`,
      runId: handle.runId,
      script: JSON.stringify({
        steps: [
          {
            agent: {
              prompt: `tier ${tier}`,
              schema: { type: "string" },
              opts: { model: tier },
            },
          },
        ],
      }),
    });
    const createCalls = fixture.host.calls.filter(
      (call) => call.api === "session" && call.method === "create",
    );
    const newCreates = createCalls.slice(createCallsBefore);
    const firstCreateArg = newCreates[0]?.arg;
    const error = errorOf(out);
    rows.push({
      tier,
      status: out["status"],
      errorName: String(error["name"] ?? ""),
      mentionsWorkflowTiers: /workflowTiers/.test(String(error["message"] ?? "")),
      creates: newCreates.length,
      model: isRecord(firstCreateArg) ? (firstCreateArg["model"] ?? null) : null,
    });
  }
  expect(rows).toEqual([
    {
      tier: "constructor",
      status: "failed",
      errorName: "WorkflowError",
      mentionsWorkflowTiers: true,
      creates: 0,
      model: null,
    },
    {
      tier: "toString",
      status: "failed",
      errorName: "WorkflowError",
      mentionsWorkflowTiers: true,
      creates: 0,
      model: null,
    },
    {
      tier: "__proto__",
      status: "failed",
      errorName: "WorkflowError",
      mentionsWorkflowTiers: true,
      creates: 0,
      model: null,
    },
    {
      tier: "missing-tier",
      status: "failed",
      errorName: "WorkflowError",
      mentionsWorkflowTiers: true,
      creates: 0,
      model: null,
    },
    {
      tier: "flash",
      status: "completed",
      errorName: "",
      mentionsWorkflowTiers: false,
      creates: 1,
      model: { id: "m", providerID: "p" },
    },
  ]);
});

test("#613 swarm_title rejects control characters and core setRunTitle refuses them", async () => {
  const fixture = createFixture();
  const handle = createRun(projectDir, { goal: "p613-control-title" });
  const title = "safe-title\nFORGED members=999 killed=888\nmore";
  const attempt = await fixture.run("swarm_title", { runId: handle.runId, title });
  const titleAfterAttempt = loadRun(handle.runDir).title;
  const boardAfterAttempt = readBoard(handle.runDir, 0).length;
  const status = await fixture.run("swarm_status", { runId: handle.runId });
  const forgedLine =
    fixture
      .text(status)
      .split("\n")
      .find((line) => line.startsWith("FORGED members=")) ?? "";

  let coreError: unknown;
  try {
    setRunTitle(handle.runDir, "a\nb");
  } catch (error) {
    coreError = error;
  }
  const titleAfterCoreAttempt = loadRun(handle.runDir).title;

  const positiveHandle = createRun(projectDir, { goal: "p613-positive-title" });
  const positive = await fixture.run("swarm_title", {
    runId: positiveHandle.runId,
    title: "Normal Title",
  });
  const positiveBoard = readBoard(positiveHandle.runDir, 0);

  expect({
    titleAttemptStartsError: fixture.text(attempt).startsWith("ERROR:"),
    titleAfterAttempt,
    boardAfterAttempt,
    forgedLine,
    coreSetRunTitleThrewRunError: coreError instanceof RunError,
    titleAfterCoreAttempt,
    positiveError: fixture.text(positive).startsWith("ERROR:"),
    positiveTitle: loadRun(positiveHandle.runDir).title,
    positivePosts: positiveBoard.map((message) => ({
      from: message.from,
      text: message.text,
    })),
  }).toEqual({
    titleAttemptStartsError: true,
    titleAfterAttempt: undefined,
    boardAfterAttempt: 0,
    forgedLine: "",
    coreSetRunTitleThrewRunError: true,
    titleAfterCoreAttempt: undefined,
    positiveError: false,
    positiveTitle: "Normal Title",
    positivePosts: [{ from: "coordinator", text: "[title] Normal Title" }],
  });
});

test("#591 oversized swarm_title fails before mutating run.json", async () => {
  const fixture = createFixture();
  const handle = createRun(projectDir, { goal: "p591-oversized-title" });
  const result = await fixture.run("swarm_title", {
    runId: handle.runId,
    title: "B".repeat(65536),
  });
  const storedTitle = loadRun(handle.runDir).title;
  const oversizedState = {
    startsError: fixture.text(result).startsWith("ERROR:"),
    storedTitleState: storedTitle === undefined ? "absent" : `present:${storedTitle.length}`,
    boardCount: readBoard(handle.runDir, 0).length,
  };

  const boundaryHandle = createRun(projectDir, { goal: "p591-boundary-title" });
  const boundary = await fixture.run("swarm_title", {
    runId: boundaryHandle.runId,
    title: "B".repeat(65528),
  });
  const boundaryBoard = readBoard(boundaryHandle.runDir, 0);
  const boundaryState = {
    startsError: fixture.text(boundary).startsWith("ERROR:"),
    storedTitleLength: loadRun(boundaryHandle.runDir).title?.length ?? null,
    boardCount: boundaryBoard.length,
    boardTextLength: boundaryBoard[0]?.text.length ?? null,
  };

  expect({ oversizedState, boundaryState }).toEqual({
    oversizedState: { startsError: true, storedTitleState: "absent", boardCount: 0 },
    boundaryState: {
      startsError: false,
      storedTitleLength: 65528,
      boardCount: 1,
      boardTextLength: 65536,
    },
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("hook rejection probes, monitor abort, invalid member refs, budget", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store and config BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts / p2-plugin-* setup).
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const plugin = pluginModule.default;
const worktreeRoot = fileURLToPath(new URL("../..", import.meta.url));
const pluginUrl = pathToFileURL(join(worktreeRoot, "src/plugin/index.ts")).href;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

type HostCall = { api: "session" | "model"; method: string; arg: unknown };
type AsyncHostFn = (arg?: unknown) => Promise<unknown>;

interface HostState {
  calls: HostCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removed: Set<string>;
  interrupted: string[];
  promptTexts: Map<string, string>;
  created: string[];
  onCreate: ((arg?: unknown) => void) | undefined;
}

function newHostState(): HostState {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removed: new Set(),
    interrupted: [],
    promptTexts: new Map(),
    created: [],
    onCreate: undefined,
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostState): Record<string, AsyncHostFn> {
  const argRecord = (arg: unknown): Record<string, unknown> =>
    arg !== null && typeof arg === "object" && !Array.isArray(arg)
      ? (arg as Record<string, unknown>)
      : {};
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return argRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      host.onCreate?.(arg);
      fakeSessionCounter += 1;
      const id = `ses_p3fake_${fakeSessionCounter}`;
      host.created.push(id);
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const text = typeof input["text"] === "string" ? input["text"] : "";
      host.promptTexts.set(sessionID, text);
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.contexts.has(sessionID)) return host.contexts.get(sessionID);
      return [{ role: "user", content: `context-${sessionID}` }];
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
      return {};
    },
    interrupt: async (arg?: unknown) => {
      const input = record("interrupt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.interrupted.push(sessionID);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removed.add(sessionID);
      host.sessions.delete(sessionID);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      const input = record("switchModel", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      if (existing !== undefined) existing["model"] = input["model"];
      else host.sessions.set(sessionID, { id: sessionID, model: input["model"] });
      return {};
    },
  };
}

function fakeModelApi(host: HostState): Record<string, AsyncHostFn> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return { data: [{ id: "m", providerID: "p", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return { data: { id: "m", providerID: "p" } };
    },
  };
}

interface Fixture {
  tools: ToolDefinition[];
  host: HostState;
  ctx: PluginContext;
  session: Record<string, AsyncHostFn>;
  model: Record<string, AsyncHostFn>;
  cleanup: () => string[];
}

function createFixture(): Fixture {
  const tools: ToolDefinition[] = [];
  const host = newHostState();
  const session = fakeSessionApi(host);
  const model = fakeModelApi(host);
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
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, host, ctx, session, model, cleanup };
}

function toolByName(fixture: Fixture, name: string): ToolDefinition {
  const tool = fixture.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsedJson(result: ToolResult): Record<string, unknown> {
  return asRecord(JSON.parse(resultText(result)));
}

async function withHostTimeoutEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  process.env["TEAMWORK_HOST_TIMEOUT_MS"] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previous;
  }
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_valb_coord" };

test("#626 hook registrar Promise rejections are caught with WARN and never noted registered", () => {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-626-"));
  try {
    const probePath = join(root, "probe.ts");
    const probeSource = `
const warnings = [];
const infos = [];
const unhandled = [];
const originalWarn = console.warn;
const originalInfo = console.info;
console.warn = (...args) => { warnings.push(args.map((arg) => String(arg)).join(" ")); };
console.info = (...args) => { infos.push(args.map((arg) => String(arg)).join(" ")); };
process.on("unhandledRejection", (reason) => { unhandled.push(String(reason)); });
const { default: plugin } = await import(${JSON.stringify(pluginUrl)});
const tools = [];
const cleanup = plugin.setup({
  location: { directory: process.env["PROBE_PROJECT"] ?? "" },
  tool: {
    transform(fn) {
      fn({ namespace() {}, add(tool) { tools.push(tool); } });
    },
    hook(name) {
      return Promise.reject(new Error("host registrar rejected: " + name));
    },
  },
  permission: {
    hook(name) {
      return Promise.reject(new Error("host registrar rejected: " + name));
    },
  },
});
const setupReturned = typeof cleanup === "function";
await new Promise((resolve) => setTimeout(resolve, 120));
const notes = cleanup().filter((note) => !note.startsWith("cleanup:"));
console.warn = originalWarn;
console.info = originalInfo;
process.stdout.write("PROBE_RESULT:" + JSON.stringify({ setupReturned, tools: tools.length, warnings, infos, unhandled, notes }) + "\\n");
`;
    writeFileSync(probePath, probeSource, "utf8");
    const result = spawnSync(process.execPath, [probePath], {
      cwd: worktreeRoot,
      env: {
        ...process.env,
        XDG_DATA_HOME: join(root, "xdg"),
        XDG_CONFIG_HOME: join(root, "config"),
        PROBE_PROJECT: projectDir,
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    if (result.error !== undefined) throw result.error;
    expect(result.status, `hook probe failed: ${result.stderr}`).toBe(0);
    const line = result.stdout
      .split("\n")
      .reverse()
      .find((entry) => entry.startsWith("PROBE_RESULT:"));
    if (line === undefined) {
      throw new Error(`missing PROBE_RESULT: stdout=${result.stdout} stderr=${result.stderr}`);
    }
    const payload = JSON.parse(line.slice("PROBE_RESULT:".length)) as Record<string, unknown>;
    expect(payload["setupReturned"]).toBe(true);
    expect(Number(payload["tools"])).toBeGreaterThan(0);
    const unhandled = Array.isArray(payload["unhandled"])
      ? (payload["unhandled"] as unknown[]).map(String)
      : ["<missing unhandled field>"];
    expect(unhandled).toEqual([]);
    const notes = Array.isArray(payload["notes"])
      ? (payload["notes"] as unknown[]).map(String)
      : [];
    expect(notes.filter((note) => note.startsWith("registered:"))).toEqual([]);
    const warnings = Array.isArray(payload["warnings"])
      ? (payload["warnings"] as unknown[]).map(String)
      : [];
    const warnLines = warnings.filter((warning) => warning.includes("WARN"));
    expect(
      warnLines.some(
        (warning) =>
          /hook registration failed/i.test(warning) && warning.includes("permission hook (evaluate)"),
      ),
    ).toBe(true);
    expect(
      warnLines.some(
        (warning) =>
          /hook registration failed/i.test(warning) &&
          warning.includes("tool hook (execute.before)"),
      ),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#565 monitor_wait pre-aborted timeoutMs:0 returns aborted without posting [stall]", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-565-pre-aborted" });
    addMember(run.runDir, { name: "alpha", workspace: { mode: "inherit" } });
    const wait = toolByName(fixture, "monitor_wait").execute;
    const abortedCtx: ToolCallContext = {
      agent: "monitor",
      sessionID: "ses_p3_565_monitor_pre",
      signal: { aborted: true },
    };
    const outcome = parsedJson(await wait({ runId: run.runId, timeoutMs: 0 }, abortedCtx));
    expect(outcome["outcome"]).toBe("aborted");
    expect(outcome["report"]).toBeDefined();
    const board = readBoard(run.runDir, 0);
    expect(board.filter((message) => message.text.includes("[stall]"))).toHaveLength(0);
    expect(board).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#565 monitor_wait abort mid-quota-scan returns aborted without posting [stall]", async () => {
  const fixture = createFixture();
  const signal = { aborted: false };
  try {
    const run = createRun(projectDir, { goal: "p3-565-mid-scan-abort" });
    addMember(run.runDir, {
      name: "alpha",
      sessionID: "ses_p3_565_alpha_scan",
      agent: "worker",
      quotaRemaining: 100,
      workspace: { mode: "inherit" },
    });
    // session.get hangs until the bounded host-call timeout; abort flips while pending.
    fixture.session["get"] = async (arg?: unknown) => {
      fixture.host.calls.push({ api: "session", method: "get", arg });
      return await new Promise<never>(() => {});
    };
    const wait = toolByName(fixture, "monitor_wait").execute;
    const callCtx: ToolCallContext = {
      agent: "monitor",
      sessionID: "ses_p3_565_monitor_scan",
      signal,
    };
    const outcome = await withHostTimeoutEnv("100", async () => {
      const abortTimer = setTimeout(() => {
        signal.aborted = true;
      }, 10);
      try {
        return parsedJson(await wait({ runId: run.runId, timeoutMs: 5000 }, callCtx));
      } finally {
        clearTimeout(abortTimer);
      }
    });
    expect(outcome["outcome"]).toBe("aborted");
    expect(outcome["report"]).toBeDefined();
    const board = readBoard(run.runDir, 0);
    expect(board.filter((message) => message.text.includes("[stall]"))).toHaveLength(0);
    expect(board).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#622 board_post oversized UTF-8 text is rejected before first-touch member binding", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-622-board-post-bind" });
    addMember(run.runDir, { name: "alice", workspace: { mode: "inherit" } });
    const boardPost = toolByName(fixture, "board_post").execute;
    const text = "😀".repeat(17000);
    expect(text.length).toBe(34000);
    expect(new TextEncoder().encode(text).length).toBe(68000);
    const result = await boardPost(
      { runId: run.runId, from: "alice", text },
      { agent: "worker", sessionID: "ses_p3_622_worker" },
    );
    const errorText = expectError(result);
    expect(errorText).toMatch(/65536|bytes/i);
    expect(getMember(run.runDir, "alice").sessionID).toBeNull();
    expect(readBoard(run.runDir, 0)).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#621 swarm_model rejects oversized model ref before host session.switchModel", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-621-oversize-model-ref" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    const aliceSession = "ses_p3_621_alice";
    const bobSession = "ses_p3_621_bob";
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    bindMemberSession(run.runDir, "alice", aliceSession, "worker");
    addMember(run.runDir, { name: "bob", model: oldModel, workspace: { mode: "inherit" } });
    bindMemberSession(run.runDir, "bob", bobSession, "worker");
    fixture.host.sessions.set(aliceSession, { id: aliceSession, agent: "worker", model: { ...oldModel } });
    fixture.host.sessions.set(bobSession, { id: bobSession, agent: "worker", model: { ...oldModel } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const hugeId = "m".repeat(1025);
    const hugeProvider = "p".repeat(1025);
    const idResult = await swarmModel(
      { runId: run.runId, name: "alice", model: { id: hugeId, providerID: "p" } },
      coordCtx,
    );
    const providerResult = await swarmModel(
      { runId: run.runId, name: "bob", model: { id: "m", providerID: hugeProvider } },
      coordCtx,
    );
    expectError(idResult);
    expectError(providerResult);
    const switches = fixture.host.calls.filter(
      (call) => call.api === "session" && call.method === "switchModel",
    );
    expect(switches).toHaveLength(0);
    expect(asRecord(fixture.host.sessions.get(aliceSession)?.["model"])).toEqual(oldModel);
    expect(asRecord(fixture.host.sessions.get(bobSession)?.["model"])).toEqual(oldModel);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
    expect(getMember(run.runDir, "bob").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_model rejects schema-invalid member name (ALICE) before switching", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-model-name" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const result = await swarmModel(
      { runId: run.runId, name: "ALICE", model: { id: "new-model", providerID: "new-prov" } },
      coordCtx,
    );
    expectError(result);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_prompt rejects schema-invalid member name (@bob) before prompting", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-prompt-name" });
    const bobSession = "ses_p3_618_bob";
    addMember(run.runDir, {
      name: "bob",
      sessionID: bobSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    const prompt = toolByName(fixture, "swarm_prompt").execute;
    const result = await prompt({ runId: run.runId, name: "@bob", text: "hello bob" }, coordCtx);
    expectError(result);
    expect(fixture.host.promptTexts.has(bobSession)).toBe(false);
    expect(getMember(run.runDir, "bob").state).toBe("waiting");
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_kill rejects schema-invalid member name (' carol ') before killing", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-kill-name" });
    const carolSession = "ses_p3_618_carol";
    addMember(run.runDir, {
      name: "carol",
      sessionID: carolSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    fixture.host.sessions.set(carolSession, { id: carolSession, agent: "worker" });
    const kill = toolByName(fixture, "swarm_kill").execute;
    const result = await kill({ runId: run.runId, name: " carol ", force: true }, coordCtx);
    expectError(result);
    expect(getMember(run.runDir, "carol").state).toBe("waiting");
    expect(fixture.host.interrupted).toHaveLength(0);
    expect(fixture.host.removed.size).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_add fork.fromMember rejects schema-invalid member name (@DAVE) before creating", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-fork-name" });
    const daveSession = "ses_p3_618_dave";
    addMember(run.runDir, {
      name: "dave",
      sessionID: daveSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    fixture.host.contexts.set(daveSession, [{ role: "assistant", content: '"dave context"' }]);
    const add = toolByName(fixture, "swarm_add").execute;
    const result = await add(
      {
        runId: run.runId,
        name: "erin",
        brief: "fork work",
        model: { id: "m", providerID: "p" },
        fork: { fromMember: "@DAVE" },
      },
      coordCtx,
    );
    expectError(result);
    expect(listMembers(run.runDir).some((member) => member.name === "erin")).toBe(false);
    expect(fixture.host.created).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#617 swarm_model rejects negative quotaRemaining with useCredits true", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-617-negative-quota" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const result = await swarmModel(
      {
        runId: run.runId,
        name: "alice",
        model: { id: "m-neg", providerID: "p" },
        quotaRemaining: -5,
        useCredits: true,
      },
      coordCtx,
    );
    expectError(result);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#562 swarm_add bind-step failure cleans up the already-created host session", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-562-bind-fail-leak" });
    fixture.host.onCreate = () => {
      markMemberKilled(run.runDir, "leaky");
    };
    const add = toolByName(fixture, "swarm_add").execute;
    const result = await add(
      { runId: run.runId, name: "leaky", brief: "leaky brief", model: { id: "m", providerID: "p" } },
      { agent: "coordinator", sessionID: "ses_p3_562_root" },
    );
    expectError(result);
    expect(fixture.host.created).toHaveLength(1);
    const createdID = fixture.host.created[0];
    if (createdID === undefined) throw new Error("swarm_add did not create a session");
    const member = getMember(run.runDir, "leaky");
    expect(member.state).toBe("killed");
    expect(fixture.host.removed.has(createdID)).toBe(true);
    expect(fixture.host.sessions.has(createdID)).toBe(false);
    expect(fixture.host.promptTexts.has(createdID)).toBe(false);
    expect(member.sessionID).not.toBe(createdID);
  } finally {
    fixture.cleanup();
  }
});

test("#561 with_budget huge max_seconds does not overflow into an immediate deadline failure", async () => {
  const fixture = createFixture();
  try {
    const workflowRun = toolByName(fixture, "workflow_run").execute;
    const longScript = JSON.stringify({
      steps: [{ budget: { limits: { max_seconds: 3000000 }, steps: [{ sleep: 20 }] } }],
    });
    const started = Date.now();
    const result = await workflowRun({ description: "p3-561-long-budget", script: longScript }, coordCtx);
    const elapsedMs = Date.now() - started;
    const text = resultText(result);
    let status: string;
    let errorMessage = "";
    if (text.startsWith("ERROR:")) {
      status = "error";
      errorMessage = text;
    } else {
      const out = asRecord(JSON.parse(text));
      status = String(out["status"] ?? "");
      errorMessage = String(asRecord(out["error"])["message"] ?? "");
    }
    // Pre-fix: setTimeout clamps ~3e9ms to 1ms, so the workflow fails in
    // milliseconds with BudgetExceeded "deadline passed". Accept either a
    // long wait (completed after the 20ms sleep) or a loud upfront refusal,
    // never the immediate deadline-passed failure.
    expect(
      /deadline passed/i.test(errorMessage),
      `max_seconds=3000000 failed as deadline passed (status=${status}, error=${errorMessage}, elapsed=${elapsedMs}ms)`,
    ).toBe(false);
    const controlScript = JSON.stringify({
      steps: [{ budget: { limits: { max_seconds: 0.5 }, steps: [{ sleep: 20 }] } }],
    });
    const control = parsedJson(
      await workflowRun({ description: "p3-561-small-budget-control", script: controlScript }, coordCtx),
    );
    expect(control["status"]).toBe("completed");
  } finally {
    fixture.cleanup();
  }
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

afterAll(() => {
  __applyEnv(__originalEnv);
  rmSync(__sharedRoot, { recursive: true, force: true });
});
