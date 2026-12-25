import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  addMember,
  appendBoardMessage,
  bindMemberSession,
  createRun,
  doneMessage,
  getMember,
  readBoard,
} from "../../src/core/index.ts";

// 2026-12-25 P3 plugin workflow/schema findings:
// #699 object-literal __proto__ injection into tool inputs/env/agent opts
// #700 finish gate silently ignores malformed JSON-Schema keyword values
// #701 finish gate accepts non-finite JSON-parsed numbers (1e309 -> Infinity)
// #714 agent/agentMany/$agent silently ignore unknown fields
// #721 finish gate minLength/maxLength count UTF-16 code units
// #723 finish gate validates stale earlier assistant reply in reused session
// #737 workflow cancel waits out pending call_tool board_wait before cleanup
// #739 monitor_wait posts stale [stall] after [done] lands during quota scan
// #798 scriptPath O_NOFOLLOW symlink + non-regular refusal regression pin
//
// Fake-host patterns mirror tests/unit/2026-12-23-p2-plugin-workflow.test.ts,
// tests/unit/p2-plugin-workflow-lifecycle.test.ts and tests/unit/p2-plugin-monitor.test.ts.

// Isolate the XDG store/config BEFORE importing the plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1225-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1225-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1225-proj-"));
const externalDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1225-ext-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = emptyConfigDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(emptyConfigDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(externalDir, { recursive: true, force: true });
});

interface CapturedCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostControl {
  calls: CapturedCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removedSessions: Set<string>;
  interruptedSessions: Set<string>;
  promptTexts: Map<string, string>;
  createdIDs: string[];
  reply: string | undefined;
  contextForSession: ((sessionID: string) => unknown) | undefined;
  onGet: ((input: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removedSessions: new Set(),
    interruptedSessions: new Set(),
    promptTexts: new Map(),
    createdIDs: [],
    reply: undefined,
    contextForSession: undefined,
    onGet: undefined,
  };
}

let fakeSessionCounter = 0;

function argRecord(arg: unknown): Record<string, unknown> {
  return arg !== null && typeof arg === "object" && !Array.isArray(arg)
    ? (arg as Record<string, unknown>)
    : {};
}

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return argRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      fakeSessionCounter += 1;
      const id = `ses_p3_1225_${fakeSessionCounter}`;
      host.createdIDs.push(id);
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
      if (host.contextForSession === undefined && host.reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: host.reply }]);
      }
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.onGet !== undefined) return host.onGet(input);
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.contextForSession !== undefined) return host.contextForSession(sessionID);
      if (host.contexts.has(sessionID)) return host.contexts.get(sessionID);
      return [{ role: "user", content: `context-${sessionID}` }];
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
      return {};
    },
    interrupt: async (arg?: unknown) => {
      const input = record("interrupt", arg);
      host.interruptedSessions.add(String(input["sessionID"] ?? ""));
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removedSessions.add(sessionID);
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

function fakeModelApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return {
        data: [{ id: "m", providerID: "p", variants: [] }],
      };
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return { data: { id: "m", providerID: "p" } };
    },
  };
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: HostControl;
  cleanup: () => string[];
}

function fakeContext(project: string, host: HostControl): { ctx: PluginContext; tools: ToolDefinition[] } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: project },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: (_ns: { name: string; description: string }) => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session: fakeSessionApi(host),
    model: fakeModelApi(host),
  };
  return { ctx, tools };
}

function setupHost(project: string = projectDir, host: HostControl = newHostControl()): Captured {
  const { ctx, tools } = fakeContext(project, host);
  const cleanup = plugin.setup(ctx);
  return { ctx, tools, host, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

function workflowErrorOf(payload: Record<string, unknown>): { name?: unknown; message?: unknown } {
  const error = payload["error"];
  if (error !== null && typeof error === "object") {
    return error as { name?: unknown; message?: unknown };
  }
  return {};
}

function sessionCreateCount(host: HostControl): number {
  return host.calls.filter((call) => call.api === "session" && call.method === "create").length;
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_1225_coord" };

function agentStepScript(
  prompt: string,
  schema: Record<string, unknown>,
  opts?: Record<string, unknown>,
): string {
  const agentBody: Record<string, unknown> = { prompt, schema };
  agentBody["opts"] = opts ?? { model: { id: "m", providerID: "p" } };
  return JSON.stringify({ steps: [{ agent: agentBody }] });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(10);
  }
  return condition();
}

describe("#699 workflow expression objects cannot inject inherited fields via __proto__", () => {
  test("#699 ping call args __proto__ does not deliver an inherited message field", async () => {
    const captured = setupHost();
    try {
      // Raw JSON spec keeps "__proto__" as an object-literal key in the spec.
      const raw =
        '{"steps":[{"call":["ping",{"__proto__":{"message":"from-json-proto"}}]}]}';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          { description: "p3-699-ping-proto", script: raw },
          coordCtx,
        ),
      );
      expect(JSON.stringify(out)).not.toContain("from-json-proto");
      if (out["status"] === "completed") {
        expect(out["result"]).toBe("pong");
      } else {
        expect(out["status"]).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
      }
    } finally {
      captured.cleanup();
    }
  });

  test("#699 workflow agent opts __proto__ does not inject an inherited workspace", async () => {
    const captured = setupHost();
    try {
      captured.host.reply = '"ok"';
      const run = createRun(projectDir, { goal: "p3-699-proto-opts" });
      // Raw JSON keeps "__proto__" as an own literal key inside the opts
      // object; the inherited workspace points at a real existing directory
      // so reading it changes session.create's resolved location.
      const raw =
        '{"steps":[{"agent":{"prompt":"proto-opts",' +
        '"schema":{"type":"string"},' +
        `"opts":{"model":{"id":"m","providerID":"p"},"__proto__":{"workspace":${JSON.stringify(externalDir)}}}}}]}`;
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          { description: "p3-699-opts-proto", runId: run.runId, script: raw },
          coordCtx,
        ),
      );
      if (out["status"] === "completed") {
        expect(out["result"]).toBe("ok");
        const workspaces = out["workspaces"];
        expect(Array.isArray(workspaces) ? workspaces.length : 0).toBe(0);
        const createdLocations = captured.host.calls
          .filter((call) => call.api === "session" && call.method === "create")
          .map((call) => {
            const location = argRecord(argRecord(call.arg)["location"]);
            return location["directory"];
          });
        expect(createdLocations.length).toBeGreaterThan(0);
        expect(createdLocations).not.toContain(externalDir);
      } else {
        expect(out["status"]).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
      }
    } finally {
      captured.cleanup();
    }
  });

  test("#699 bindings __proto__ does not pollute env for $template", async () => {
    const captured = setupHost();
    try {
      const marker = "proto-env-template-polluted";
      const raw =
        `{"steps":[{"bindings":{"__proto__":{"polluted":"${marker}"}}},` +
        '{"log":{"$template":"T={{polluted}}"}}],' +
        '"result":{"$template":"R={{polluted}}"}}';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          { description: "p3-699-bindings-template-proto", script: raw },
          coordCtx,
        ),
      );
      expect(JSON.stringify(out["result"] ?? null)).not.toContain(marker);
      expect(JSON.stringify(out["logs"] ?? [])).not.toContain(marker);
      if (out["status"] !== "completed") {
        expect(out["status"]).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
      }
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    } finally {
      captured.cleanup();
    }
  });

  test("#699 bindings __proto__ does not pollute env for $var", async () => {
    const captured = setupHost();
    try {
      const marker = "proto-env-var-polluted";
      const raw =
        `{"steps":[{"bindings":{"__proto__":{"polluted":"${marker}"}}}],` +
        '"result":{"$var":"polluted"}}';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          { description: "p3-699-bindings-var-proto", script: raw },
          coordCtx,
        ),
      );
      expect(JSON.stringify(out["result"] ?? null)).not.toContain(marker);
      if (out["status"] === "completed") {
        expect(out["result"] ?? null).toBeNull();
      } else {
        expect(out["status"]).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
      }
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#700 workflow finish gate rejects malformed JSON-Schema keyword values loudly", () => {
  const malformedCases: Array<{
    label: string;
    schema: Record<string, unknown>;
    reply: string;
    keyword: string;
  }> = [
    { label: "required-string", schema: { type: "object", required: "n" }, reply: "{}", keyword: "required" },
    {
      label: "required-nonstring-entry",
      schema: { type: "object", required: [42] },
      reply: "{}",
      keyword: "required",
    },
    { label: "enum-string", schema: { enum: "x" }, reply: "5", keyword: "enum" },
    { label: "type-number", schema: { type: 5 }, reply: "5", keyword: "type" },
    { label: "type-nonstring-array-entry", schema: { type: ["string", 5] }, reply: '"ok"', keyword: "type" },
    { label: "allOf-string", schema: { allOf: "x" }, reply: "5", keyword: "allOf" },
    { label: "allOf-empty", schema: { allOf: [] }, reply: "5", keyword: "allOf" },
    { label: "anyOf-string", schema: { anyOf: "x" }, reply: "5", keyword: "anyOf" },
    { label: "anyOf-empty", schema: { anyOf: [] }, reply: "1", keyword: "anyOf" },
    { label: "oneOf-object", schema: { oneOf: { type: "string" } }, reply: "5", keyword: "oneOf" },
    { label: "oneOf-empty", schema: { oneOf: [] }, reply: "5", keyword: "oneOf" },
    { label: "minLength-string", schema: { type: "string", minLength: "3" }, reply: '"a"', keyword: "minLength" },
    { label: "maxLength-string", schema: { type: "string", maxLength: "3" }, reply: '"a"', keyword: "maxLength" },
    {
      label: "minLength-string-nonstring-reply",
      schema: { minLength: "3" },
      reply: "5",
      keyword: "minLength",
    },
    { label: "minItems-string", schema: { type: "array", minItems: "2" }, reply: "[1]", keyword: "minItems" },
    {
      label: "maxItems-string",
      schema: { type: "array", maxItems: "2" },
      reply: "[1,2,3]",
      keyword: "maxItems",
    },
    { label: "minimum-string", schema: { type: "number", minimum: "1" }, reply: "5", keyword: "minimum" },
    { label: "maximum-string", schema: { type: "number", maximum: "1" }, reply: "5", keyword: "maximum" },
    { label: "items-number-nonarray-value", schema: { items: 7 }, reply: "5", keyword: "items" },
  ];

  for (const malformedCase of malformedCases) {
    test(`#700 ${malformedCase.label}: malformed ${malformedCase.keyword} fails coded WorkflowError naming keyword`, async () => {
      const captured = setupHost();
      try {
        captured.host.reply = malformedCase.reply;
        const out = parseJson(
          await toolByName(captured.tools, "workflow_run").execute(
            {
              description: `p3-700-${malformedCase.label}`,
              script: agentStepScript(malformedCase.label, malformedCase.schema),
            },
            coordCtx,
          ),
        );
        expect(out["status"], `${malformedCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name, `${malformedCase.label} error name`).toBe("WorkflowError");
        expect(
          String(error.message ?? "").toLowerCase(),
          `${malformedCase.label} error message should name ${malformedCase.keyword}`,
        ).toContain(malformedCase.keyword.toLowerCase());
      } finally {
        captured.cleanup();
      }
    });
  }

  test("#700 control: invalid pattern regex still fails loudly", async () => {
    const captured = setupHost();
    try {
      captured.host.reply = '"a"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3-700-control-invalid-pattern",
            script: agentStepScript("control-invalid-pattern", { pattern: "[" }),
          },
          coordCtx,
        ),
      );
      expect(out["status"]).toBe("failed");
      const error = workflowErrorOf(out);
      expect(error.name).toBe("WorkflowError");
      expect(String(error.message ?? "").toLowerCase()).toContain("pattern");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#701 workflow finish gate rejects non-finite JSON numbers from JSON.parse", () => {
  const cases: Array<{ label: string; schema: Record<string, unknown>; reply: string }> = [
    {
      label: "object-property-overflow",
      schema: {
        type: "object",
        required: ["n"],
        properties: { n: { type: "number" } },
      },
      reply: '{"n":1e309}',
    },
    {
      label: "root-overflow",
      schema: { type: "number" },
      reply: "1e309",
    },
    {
      label: "root-negative-overflow",
      schema: { type: "number" },
      reply: "-1e309",
    },
  ];

  for (const overflowCase of cases) {
    test(`#701 ${overflowCase.label}: reply Infinity is refused, never completed with null`, async () => {
      const captured = setupHost();
      try {
        captured.host.reply = overflowCase.reply;
        const out = parseJson(
          await toolByName(captured.tools, "workflow_run").execute(
            {
              description: `p3-701-${overflowCase.label}`,
              script: agentStepScript(overflowCase.label, overflowCase.schema),
            },
            coordCtx,
          ),
        );
        expect(out["status"], `${overflowCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
        expect(String(error.message ?? "").length).toBeGreaterThan(0);
        expect(out["result"]).toBeUndefined();
        expect(JSON.stringify(out)).not.toContain('"n":null');
      } finally {
        captured.cleanup();
      }
    });
  }
});

describe("#714 workflow agent/agentMany/$agent reject unknown body fields", () => {
  const unknownFieldCases: Array<{
    label: string;
    field: string;
    script: string;
  }> = [
    {
      label: "agent-step-opt",
      field: "opt",
      script: JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "x",
              schema: { type: "string" },
              opt: { role: "worker" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
        ],
      }),
    },
    {
      label: "agent-step-typo",
      field: "typo",
      script: JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "x",
              schema: { type: "string" },
              typo: 1,
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
        ],
      }),
    },
    {
      label: "agentMany-step-modes",
      field: "modes",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: [1],
              prompt: "x",
              schema: { type: "string" },
              modes: "pipeline",
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
        ],
      }),
    },
    {
      label: "agentMany-step-typo",
      field: "typo",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: [1],
              prompt: "x",
              schema: { type: "string" },
              typo: true,
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
        ],
      }),
    },
    {
      label: "dollar-agent-expression-typo",
      field: "typo",
      script: JSON.stringify({
        steps: [
          {
            log: {
              $agent: {
                prompt: "x",
                schema: { type: "string" },
                typo: true,
                opts: { model: { id: "m", providerID: "p" } },
              },
            },
          },
        ],
      }),
    },
  ];

  for (const unknownCase of unknownFieldCases) {
    test(`#714 ${unknownCase.label}: unknown ${unknownCase.field} fails before session.create`, async () => {
      const captured = setupHost();
      try {
        captured.host.reply = '"ok"';
        const out = parseJson(
          await toolByName(captured.tools, "workflow_run").execute(
            { description: `p3-714-${unknownCase.label}`, script: unknownCase.script },
            coordCtx,
          ),
        );
        expect(out["status"], `${unknownCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
        const message = String(error.message ?? "");
        expect(message.toLowerCase()).toContain("unknown field");
        expect(message).toContain(unknownCase.field);
        expect(sessionCreateCount(captured.host)).toBe(0);
      } finally {
        captured.cleanup();
      }
    });
  }
});

describe("#721 workflow finish gate minLength/maxLength count Unicode code points", () => {
  test("#721 minLength:2 rejects the single code point emoji", async () => {
    const captured = setupHost();
    try {
      captured.host.reply = '"😀"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3-721-minlength-emoji",
            script: agentStepScript("minlength-emoji", { type: "string", minLength: 2 }),
          },
          coordCtx,
        ),
      );
      expect(out["status"], `expected failure: ${JSON.stringify(out)}`).toBe("failed");
      const error = workflowErrorOf(out);
      expect(error.name).toBe("WorkflowError");
      expect(String(error.message ?? "")).toContain("minLength");
    } finally {
      captured.cleanup();
    }
  });

  test("#721 maxLength:1 accepts the single code point emoji", async () => {
    const captured = setupHost();
    try {
      captured.host.reply = '"😀"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3-721-maxlength-emoji",
            script: agentStepScript("maxlength-emoji", { type: "string", maxLength: 1 }),
          },
          coordCtx,
        ),
      );
      expect(out["status"], `expected completion: ${JSON.stringify(out)}`).toBe("completed");
      expect(out["result"]).toBe("😀");
    } finally {
      captured.cleanup();
    }
  });

  test("#721 maxLength:2 accepts two emoji code points", async () => {
    const captured = setupHost();
    try {
      captured.host.reply = '"😀😀"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3-721-maxlength-two-emoji",
            script: agentStepScript("maxlength-two-emoji", { type: "string", maxLength: 2 }),
          },
          coordCtx,
        ),
      );
      expect(out["status"], `expected completion: ${JSON.stringify(out)}`).toBe("completed");
      expect(out["result"]).toBe("😀😀");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#723 workflow finish gate validates the current turn in a reused session, not a stale assistant reply", () => {
  const schema = {
    type: "object",
    required: ["n"],
    properties: { n: { type: "integer" } },
  };

  const staleCases: Array<{ label: string; emptyContent: unknown }> = [
    { label: "empty-array-content", emptyContent: [] },
    { label: "empty-string-content", emptyContent: "" },
  ];

  for (const staleCase of staleCases) {
    test(`#723 ${staleCase.label}: empty current assistant text fails instead of validating earlier {"n":42}`, async () => {
      const captured = setupHost();
      try {
        captured.host.contextForSession = () => [
          { role: "assistant", type: "assistant", content: '{"n":42}' },
          { role: "assistant", type: "assistant", content: staleCase.emptyContent },
        ];
        const out = parseJson(
          await toolByName(captured.tools, "workflow_run").execute(
            {
              description: `p3-723-${staleCase.label}`,
              script: agentStepScript("new turn", schema, {
                model: { id: "m", providerID: "p" },
                sessionID: "ses_caller",
              }),
            },
            { agent: "coordinator", sessionID: "ses_caller" },
          ),
        );
        expect(out["status"], `${staleCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error.name).toBe("WorkflowError");
        expect(String(error.message ?? "")).toMatch(/no assistant text|empty context|finish gate/i);
        expect(out["result"]).toBeUndefined();
        expect(JSON.stringify(out)).not.toContain('"n":42');
      } finally {
        captured.cleanup();
      }
    });
  }

  test("#723 control: reused session with a valid current assistant reply completes with the current reply", async () => {
    const captured = setupHost();
    try {
      captured.host.contextForSession = () => [
        { role: "assistant", type: "assistant", content: '{"n":42}' },
        { role: "assistant", type: "assistant", content: '{"n":7}' },
      ];
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3-723-control-current-reply",
            script: agentStepScript("new turn", schema, {
              model: { id: "m", providerID: "p" },
              sessionID: "ses_caller",
            }),
          },
          { agent: "coordinator", sessionID: "ses_caller" },
        ),
      );
      expect(out["status"], `expected completion: ${JSON.stringify(out)}`).toBe("completed");
      expect(out["result"]).toEqual({ n: 7 });
    } finally {
      captured.cleanup();
    }
  });
});

describe("#737 workflow cancel wakes pending call_tool board_wait and removes tracked sessions promptly", () => {
  test("#737 cancel during parked call_tool board_wait removes child within ~1200ms", async () => {
    const captured = setupHost();
    try {
      const run = createRun(projectDir, { goal: "p3-737-cancel-boardwait" });
      captured.host.reply = '"ok"';
      const script = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "first",
              schema: { type: "string" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
          {
            call: [
              "board_wait",
              { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 4000 },
            ],
          },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          { description: "p3-737-cancel-pending-calltool", waitMsBeforeAsync: 10, script },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const workflowId = String(first["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => captured.host.createdIDs.length === 1, 1500)).toBe(true);
      const child = captured.host.createdIDs[0];
      if (child === undefined) throw new Error("workflow child session was never created");
      // Let the script advance from the agent step into the board_wait park.
      await sleep(150);
      const cancelAt = Date.now();
      const cancelled = parseJson(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      expect(captured.host.interruptedSessions.has(child)).toBe(true);
      const removedPromptly = await waitFor(
        () => captured.host.removedSessions.has(child) && !captured.host.sessions.has(child),
        1500,
      );
      expect(
        removedPromptly,
        `child ${child} was not removed within 1500ms of cancel (elapsed ${Date.now() - cancelAt}ms; board_wait parks for 4000ms)`,
      ).toBe(true);
      const later = parseJson(await statusTool({ workflowId }, coordCtx));
      expect(later["status"]).toBe("cancelled");
    } finally {
      captured.cleanup();
    }
  }, 10_000);

  test("#737 control: in-workflow call_tool board_wait still wakes normally on a board mention", async () => {
    const captured = setupHost();
    try {
      const run = createRun(projectDir, { goal: "p3-737-boardwait-wake-control" });
      addMember(run.runDir, { name: "worker", role: "worker" });
      captured.host.reply = '"ok"';
      const script = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "first",
              schema: { type: "string" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
          {
            call: [
              "board_wait",
              { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 2500 },
            ],
          },
        ],
      });
      const timer = setTimeout(() => {
        appendBoardMessage(run.runDir, {
          from: "worker",
          text: "@coordinator wake-marker-737",
        });
      }, 120);
      try {
        const out = parseJson(
          await toolByName(captured.tools, "workflow_run").execute(
            { description: "p3-737-boardwait-wake-control", script },
            coordCtx,
          ),
        );
        expect(out["status"], `expected completion: ${JSON.stringify(out)}`).toBe("completed");
        const resultTextValue = String(out["result"] ?? "");
        expect(resultTextValue).toContain("wake");
        expect(resultTextValue).toContain("wake-marker-737");
      } finally {
        clearTimeout(timer);
      }
    } finally {
      captured.cleanup();
    }
  }, 10_000);
});

describe("#739 monitor_wait does not post a stale [stall] after coordinator [done] lands during quota scan", () => {
  test("#739 done landing during session.get scan keeps board head at done and next slices dormant(done)", async () => {
    const host = newHostControl();
    const captured = setupHost(projectDir, host);
    try {
      const run = createRun(projectDir, { goal: "p3-739-monitor-done-race" });
      addMember(run.runDir, { name: "alice", quotaRemaining: 1_000_000 });
      bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      let appendedDuringGet = false;
      host.onGet = async (input: Record<string, unknown>) => {
        if (!appendedDuringGet) {
          appendedDuringGet = true;
          appendBoardMessage(run.runDir, doneMessage("shipped"));
        }
        await sleep(20);
        return {
          id: String(input["sessionID"] ?? ""),
          tokens: { input: 1, output: 1 },
          outcome: "succeeded",
          time: { idle: 1 },
        };
      };
      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const monCtx: ToolCallContext = { agent: "monitor", sessionID: "ses_p3_739_mon" };

      const first = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(appendedDuringGet).toBe(true);
      expect(first["outcome"], `first slice must not alert: ${JSON.stringify(first)}`).not.toBe(
        "alerted",
      );
      if (first["outcome"] === "dormant") expect(first["reason"]).toBe("done");
      const boardAfterFirst = readBoard(run.runDir, 0);
      expect(boardAfterFirst).toHaveLength(1);
      expect(boardAfterFirst[0]?.from).toBe("coordinator");
      expect(boardAfterFirst[0]?.kind).toBe("done");
      expect(boardAfterFirst[0]?.seq).toBe(1);

      const second = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(second["outcome"], `second slice should be dormant done: ${JSON.stringify(second)}`).toBe(
        "dormant",
      );
      expect(second["reason"]).toBe("done");
      const third = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(third["outcome"], `third slice should be dormant done: ${JSON.stringify(third)}`).toBe(
        "dormant",
      );
      expect(third["reason"]).toBe("done");
      const boardAfter = readBoard(run.runDir, 0);
      expect(boardAfter.map((message) => message.text)).toEqual(["[done] shipped"]);
      expect(boardAfter.map((message) => message.seq)).toEqual([1]);
    } finally {
      captured.cleanup();
    }
  }, 10_000);

  test("#739 quota notice is not posted after [done] lands during the awaited session.get scan", async () => {
    const host = newHostControl();
    const captured = setupHost(projectDir, host);
    try {
      const run = createRun(projectDir, { goal: "p3-739-quota-notice-after-done" });
      addMember(run.runDir, { name: "alice", role: "worker", quotaRemaining: 5 });
      bindMemberSession(run.runDir, "alice", "ses_alice_quota_739", "worker");
      let appendedDuringGet = false;
      host.onGet = async (input: Record<string, unknown>) => {
        if (!appendedDuringGet) {
          appendedDuringGet = true;
          appendBoardMessage(run.runDir, doneMessage("shipped"));
        }
        await sleep(20);
        return {
          id: String(input["sessionID"] ?? ""),
          agent: "worker",
          tokens: { input: 10, output: 0 },
          outcome: "succeeded",
          time: { idle: 1 },
        };
      };
      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const monCtx: ToolCallContext = { agent: "monitor", sessionID: "ses_p3_739_quota_mon" };

      const first = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(appendedDuringGet).toBe(true);
      expect(first["outcome"], `first slice must not alert: ${JSON.stringify(first)}`).not.toBe(
        "alerted",
      );
      if (first["outcome"] === "dormant") expect(first["reason"]).toBe("done");
      const boardAfterFirst = readBoard(run.runDir, 0);
      expect(
        boardAfterFirst.map((message) => ({ seq: message.seq, from: message.from, kind: message.kind })),
        `board after first slice must stay at done seq 1: ${JSON.stringify(boardAfterFirst.map((message) => ({ seq: message.seq, from: message.from, kind: message.kind, text: message.text })))}`,
      ).toEqual([{ seq: 1, from: "coordinator", kind: "done" }]);
      expect(boardAfterFirst.some((message) => message.seq > 1 && message.from === "monitor")).toBe(
        false,
      );
      expect(boardAfterFirst.some((message) => message.text.includes("[quota]"))).toBe(false);

      const second = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(second["outcome"], `second slice should be dormant done: ${JSON.stringify(second)}`).toBe(
        "dormant",
      );
      expect(second["reason"]).toBe("done");
      const third = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(third["outcome"], `third slice should be dormant done: ${JSON.stringify(third)}`).toBe(
        "dormant",
      );
      expect(third["reason"]).toBe("done");
      const boardAfter = readBoard(run.runDir, 0);
      expect(boardAfter.map((message) => message.seq)).toEqual([1]);
      expect(boardAfter.map((message) => message.kind)).toEqual(["done"]);
    } finally {
      captured.cleanup();
    }
  }, 10_000);

  test("#739 error notice and member error state are not applied after [done] lands during the awaited session.get scan", async () => {
    const host = newHostControl();
    const captured = setupHost(projectDir, host);
    try {
      const run = createRun(projectDir, { goal: "p3-739-error-notice-after-done" });
      addMember(run.runDir, { name: "alice", role: "worker" });
      bindMemberSession(run.runDir, "alice", "ses_alice_error_739", "worker");
      const memberStateBefore = getMember(run.runDir, "alice").state;
      let appendedDuringGet = false;
      host.onGet = async (input: Record<string, unknown>) => {
        if (!appendedDuringGet) {
          appendedDuringGet = true;
          appendBoardMessage(run.runDir, doneMessage("shipped"));
        }
        await sleep(20);
        return {
          id: String(input["sessionID"] ?? ""),
          agent: "worker",
          tokens: { input: 1, output: 1 },
          outcome: "error",
          time: { idle: 1 },
        };
      };
      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const monCtx: ToolCallContext = { agent: "monitor", sessionID: "ses_p3_739_error_mon" };

      const first = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(appendedDuringGet).toBe(true);
      expect(first["outcome"], `first slice must not alert: ${JSON.stringify(first)}`).not.toBe(
        "alerted",
      );
      if (first["outcome"] === "dormant") expect(first["reason"]).toBe("done");
      const boardAfterFirst = readBoard(run.runDir, 0);
      expect(
        boardAfterFirst.map((message) => ({ seq: message.seq, from: message.from, kind: message.kind })),
        `board after first slice must stay at done seq 1: ${JSON.stringify(boardAfterFirst.map((message) => ({ seq: message.seq, from: message.from, kind: message.kind, text: message.text })))}`,
      ).toEqual([{ seq: 1, from: "coordinator", kind: "done" }]);
      expect(boardAfterFirst.some((message) => message.seq > 1 && message.from === "monitor")).toBe(
        false,
      );
      expect(boardAfterFirst.some((message) => message.text.includes("[error]"))).toBe(false);
      expect(getMember(run.runDir, "alice").state).toBe(memberStateBefore);

      const second = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(second["outcome"], `second slice should be dormant done: ${JSON.stringify(second)}`).toBe(
        "dormant",
      );
      expect(second["reason"]).toBe("done");
      const third = parseJson(await monitorWait({ runId: run.runId, timeoutMs: 0 }, monCtx));
      expect(third["outcome"], `third slice should be dormant done: ${JSON.stringify(third)}`).toBe(
        "dormant",
      );
      expect(third["reason"]).toBe("done");
      const boardAfter = readBoard(run.runDir, 0);
      expect(boardAfter.map((message) => message.seq)).toEqual([1]);
      expect(boardAfter.map((message) => message.kind)).toEqual(["done"]);
      expect(getMember(run.runDir, "alice").state).toBe(memberStateBefore);
    } finally {
      captured.cleanup();
    }
  }, 10_000);
});

describe("#798 workflow scriptPath symlink and non-regular rejection pinned", () => {
  test("#798 scriptPath symlink to a valid external workflow JSON is refused and target does not execute", async () => {
    const captured = setupHost();
    try {
      const targetPath = join(externalDir, "p3-798-target-workflow.json");
      writeFileSync(
        targetPath,
        JSON.stringify({ steps: [{ return: { from: "symlink-target" } }] }),
        "utf8",
      );
      const linkName = "p3-798-wf-link.json";
      symlinkSync(targetPath, join(projectDir, linkName));
      const res = await toolByName(captured.tools, "workflow_run").execute(
        { description: "p3-798-scriptpath-symlink", scriptPath: linkName },
        coordCtx,
      );
      const text = resultText(res);
      expect(text.startsWith("ERROR:"), `symlink scriptPath must be refused: ${text}`).toBe(true);
      expect(text).not.toContain("symlink-target");
      expect(sessionCreateCount(captured.host)).toBe(0);
    } finally {
      captured.cleanup();
    }
  });

  test("#798 scriptPath directory (non-regular file) is refused mentioning regular file", async () => {
    const captured = setupHost();
    try {
      const dirName = "p3-798-wf-dir";
      mkdirSync(join(projectDir, dirName));
      const res = await toolByName(captured.tools, "workflow_run").execute(
        { description: "p3-798-scriptpath-dir", scriptPath: dirName },
        coordCtx,
      );
      const text = resultText(res);
      expect(text.startsWith("ERROR:"), `directory scriptPath must be refused: ${text}`).toBe(true);
      expect(text.toLowerCase()).toContain("regular file");
      expect(sessionCreateCount(captured.host)).toBe(0);
    } finally {
      captured.cleanup();
    }
  });

  test("#798 control: regular workflow scriptPath still executes", async () => {
    const captured = setupHost();
    try {
      const fileName = "p3-798-wf-regular.json";
      writeFileSync(
        join(projectDir, fileName),
        JSON.stringify({ steps: [{ return: { from: "regular-file" } }] }),
        "utf8",
      );
      const res = await toolByName(captured.tools, "workflow_run").execute(
        { description: "p3-798-scriptpath-regular", scriptPath: fileName },
        coordCtx,
      );
      const out = parseJson(res);
      expect(out["status"]).toBe("completed");
      expect(out["result"]).toEqual({ from: "regular-file" });
    } finally {
      captured.cleanup();
    }
  });
});
