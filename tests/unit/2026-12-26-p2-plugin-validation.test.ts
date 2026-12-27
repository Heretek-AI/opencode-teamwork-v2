import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE loading core and the plugin
// (mirrors tests/unit/2026-12-23-p3-plugin-validation.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2pv-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2pv-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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
