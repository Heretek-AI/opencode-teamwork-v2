import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BoardMessage,
  MemberRecord,
  Plan,
  RunErrorCode,
  ViewArtifact,
} from "../../src/core/index.ts";
import type { CliIO } from "../../src/cli/index.ts";
import type {
  PluginContext,
  SetupCleanup,
  ToolDefinition,
  ToolEditor,
  ToolInputSchema,
  ToolResult,
} from "../../src/plugin/index.ts";

// Wave P3 core-store regression tests for #844, #845, #860, #870, #871,
// #872, #873, #874, #875 and #884.

const previousXdg = process.env["XDG_DATA_HOME"];
const isolatedXdg = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store-xdg-"));
process.env["XDG_DATA_HOME"] = isolatedXdg;

const core = await import("../../src/core/index.ts");
const cli = await import("../../src/cli/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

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

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(isolatedXdg, { recursive: true, force: true });
});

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
