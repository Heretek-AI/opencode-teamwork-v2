import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

// 2026-12-27 R2 cluster P3 plugin-workflow (batch A):
// #959  monitor_wait live/working/dormant checks ignore monitor-N shard names
// #960  monitorQuotaScan done-aware guard compares raw headSeq past monitor posts
// #962  call_tool park >30s host tool.call bound + post-failure receipt mutation
// #963  workflow spec/step/with_budget reads inherited Object.prototype fields
// #964  budget step accepts missing limits and ignores unknown fields
// #965  snapshotWorkflowArgs array branch drops non-enumerable own properties
// #974  createdSessionID whitespace padding bypasses workflow-depth budget
// #993  workflow schema shape validation deferred until after session.create/prompt
// #1050 concurrent monitor_wait duplicates [quota]/[error] posts
//
// Isolate XDG store/config BEFORE dynamically importing core/plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const previousHostTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-wf-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-wf-config-"));
const tempDirs: string[] = [xdgDir, configDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;
delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const {
  addMember,
  appendBoardMessage,
  createRun,
  detectStall,
  getMember,
  loadMembers,
  loadWorkflowSessionDepths,
  markMemberKilled,
  readBoard,
  updateMember,
} = core;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  if (previousHostTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousHostTimeout;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p3-wf-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonResult(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function workflowErrorOf(out: Record<string, unknown>): Record<string, unknown> {
  return asRecord(out["error"]);
}

type HostFn = (arg?: unknown) => Promise<unknown> | unknown;

interface CapturedPlugin {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
}

function setupPlugin(
  projectDir: string,
  opts: { session?: Record<string, HostFn>; model?: Record<string, HostFn> } = {},
): CapturedPlugin {
  const tools = new Map<string, ToolDefinition>();
  const session: Record<string, HostFn> = {
    create: async () => ({ id: "ses_default" }),
    prompt: async () => ({}),
    wait: async () => ({}),
    get: async (arg?: unknown) => ({
      id: String(asRecord(arg)["sessionID"] ?? ""),
      agent: "worker",
      model: { id: "m", providerID: "p" },
      outcome: "succeeded",
      tokens: { input: 1, output: 1, reasoning: 0 },
      time: {},
    }),
    context: async () => [{ role: "assistant", text: '{"ok":true}' }],
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
  };
  for (const [name, fn] of Object.entries(opts.session ?? {})) session[name] = fn;
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  for (const [name, fn] of Object.entries(opts.model ?? {})) model[name] = fn;
  const ctx = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.set(tool.name, tool);
          },
        });
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { evaluate: () => {}, hook: () => ({ dispose: () => {} }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx as unknown as PluginContext);
  return { tools, cleanup };
}

function tool(captured: CapturedPlugin, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withProto<T>(entries: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  for (const [key, value] of Object.entries(entries)) proto[key] = value;
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(entries)) delete proto[key];
  }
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

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
const monitorCtx: ToolCallContext = { agent: "monitor", sessionID: "ses_mon" };

describe("#959 monitor_wait excludes monitor-N shard names from live/working predicates", () => {
  test("monitor-1 worker shard is not a live non-monitor member (dormant no-live-members)", async () => {
    const projectDir = freshProjectDir("959-dormant");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "959 dormant" });
      addMember(run.runDir, {
        name: "monitor-1",
        role: "worker",
        sessionID: "ses_m1",
        workspace: { mode: "inherit" },
      });
      updateMember(run.runDir, "monitor-1", { state: "working" });
      markMemberKilled(run.runDir, "coordinator");

      const reg = loadMembers(run.runDir);
      const stall = detectStall(
        { members: reg.members, board: readBoard(run.runDir, 0), doneSeq: null, channels: reg.channels },
        { now: new Date().toISOString() },
      );
      expect(stall.stalled).toBe(false);
      expect(stall.summary).toContain("no live non-monitor members");

      const res = parseJsonResult(
        await tool(captured, "monitor_wait").execute({ runId: run.runId, timeoutMs: 0 }, monitorCtx),
      );
      expect(res).toEqual({ outcome: "dormant", reason: "no-live-members" });
    } finally {
      captured.cleanup();
    }
  });

  test("fresh post-scan live check excludes monitor-1 when the real worker is killed mid-scan", async () => {
    const projectDir = freshProjectDir("959-fresh");
    let runDir = "";
    let killed = false;
    const captured = setupPlugin(projectDir, {
      session: {
        get: async (arg?: unknown) => {
          if (!killed && runDir !== "") {
            killed = true;
            markMemberKilled(runDir, "worker-1");
          }
          return {
            id: String(asRecord(arg)["sessionID"] ?? ""),
            agent: "worker",
            model: { id: "m", providerID: "p" },
            outcome: "succeeded",
            tokens: { input: 1, output: 1, reasoning: 0 },
            time: {},
          };
        },
      },
    });
    try {
      const run = createRun(projectDir, { goal: "959 fresh" });
      runDir = run.runDir;
      addMember(run.runDir, {
        name: "monitor-1",
        role: "worker",
        sessionID: "ses_m1",
        workspace: { mode: "inherit" },
      });
      updateMember(run.runDir, "monitor-1", { state: "working" });
      addMember(run.runDir, {
        name: "worker-1",
        role: "worker",
        sessionID: "ses_w1",
        workspace: { mode: "inherit" },
      });
      updateMember(run.runDir, "worker-1", { state: "waiting" });
      markMemberKilled(run.runDir, "coordinator");

      const res = parseJsonResult(
        await tool(captured, "monitor_wait").execute({ runId: run.runId, timeoutMs: 0 }, monitorCtx),
      );
      expect(killed).toBe(true);
      expect(res).toEqual({ outcome: "dormant", reason: "no-live-members" });
    } finally {
      captured.cleanup();
    }
  });
});

describe("#960 monitorQuotaScan done-aware guard ignores monitor posts after [done]", () => {
  test("monitor/monitor-role posts during scan do not re-enable post-done quota/error writes", async () => {
    const projectDir = freshProjectDir("960");
    let runDir = "";
    let injected = false;
    const captured = setupPlugin(projectDir, {
      session: {
        get: async (arg?: unknown) => {
          if (!injected && runDir !== "") {
            injected = true;
            appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
            appendBoardMessage(runDir, { from: "monitor", text: "@coordinator [stall] prior alert" });
            appendBoardMessage(runDir, {
              from: "watchdog",
              text: "@coordinator [stall] role monitor shard",
            });
          }
          return {
            id: String(asRecord(arg)["sessionID"] ?? ""),
            outcome: "error",
            tokens: { input: 100, output: 0, total: 100 },
          };
        },
      },
    });
    try {
      const run = createRun(projectDir, { goal: "960 done guard" });
      runDir = run.runDir;
      addMember(run.runDir, {
        name: "worker-1",
        role: "worker",
        sessionID: "ses_w1",
        quotaRemaining: 50,
        workspace: { mode: "inherit" },
      });
      addMember(run.runDir, {
        name: "watchdog",
        role: "monitor",
        sessionID: "ses_watch",
        workspace: { mode: "inherit" },
      });

      const res = parseJsonResult(
        await tool(captured, "monitor_wait").execute({ runId: run.runId, timeoutMs: 0 }, monitorCtx),
      );
      expect(injected).toBe(true);
      expect(res).toEqual({ outcome: "dormant", reason: "done" });
      const board = readBoard(run.runDir, 0).map((message) => ({
        seq: message.seq,
        from: message.from,
        text: message.text,
      }));
      expect(board).toEqual([
        { seq: 1, from: "coordinator", text: "[done] @coordinator" },
        { seq: 2, from: "monitor", text: "@coordinator [stall] prior alert" },
        { seq: 3, from: "watchdog", text: "@coordinator [stall] role monitor shard" },
      ]);
      expect(getMember(run.runDir, "worker-1").state).not.toBe("error");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#962 call_tool park host timeout and post-settle receipt mutation", () => {
  test("valid park longer than TEAMWORK_HOST_TIMEOUT_MS completes and never mutates after settle", async () => {
    const projectDir = freshProjectDir("962-park");
    const captured = setupPlugin(projectDir);
    try {
      await withHostTimeoutEnv("100", async () => {
        const run = createRun(projectDir, { goal: "962 park" });
        const callCtx = {
          agent: "coordinator",
          sessionID: "ses_coord",
          tool: {
            call: async (toolName: string, toolArgs: Record<string, unknown>) => {
              const bare = toolName.replace(/^teamwork_/, "");
              return tool(captured, bare).execute(toolArgs, callCtx as ToolCallContext);
            },
          },
        };
        const spec = {
          steps: [{ call: ["board_wait", { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 300 }] }],
        };
        const started = Date.now();
        const out = parseJsonResult(
          await tool(captured, "workflow_run").execute(
            { description: "962 park", runId: run.runId, script: JSON.stringify(spec) },
            callCtx as unknown as ToolCallContext,
          ),
        );
        const elapsed = Date.now() - started;
        expect(out["status"]).toBe("completed");
        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(getMember(run.runDir, "coordinator").state).toBe("waiting");
        expect(getMember(run.runDir, "coordinator").lastReadSeq).toBe(0);

        appendBoardMessage(run.runDir, { from: "monitor", text: "@coordinator follow-up mention" });
        await sleep(350);
        const after = getMember(run.runDir, "coordinator");
        expect(after.state).toBe("waiting");
        expect(after.lastReadSeq).toBe(0);
      });
    } finally {
      captured.cleanup();
    }
  }, 10_000);

  test("tool call abandoned by host timeout aborts its inner park without mutating receipts after settle", async () => {
    const projectDir = freshProjectDir("962-abandon");
    const captured = setupPlugin(projectDir);
    let innerPromise: Promise<ToolResult> | undefined;
    try {
      await withHostTimeoutEnv("100", async () => {
        const run = createRun(projectDir, { goal: "962 abandoned" });
        const callCtx = {
          agent: "coordinator",
          sessionID: "ses_coord",
          tool: {
            call: async (toolName: string, toolArgs: Record<string, unknown>) => {
              const bare = toolName.replace(/^teamwork_/, "");
              // Host-side latency overrun: the inner park keeps its own 1500ms
              // deadline even though callArgs requested timeoutMs 0.
              innerPromise = tool(captured, bare).execute(
                { ...toolArgs, timeoutMs: 1500 },
                callCtx as ToolCallContext,
              ) as Promise<ToolResult>;
              return innerPromise;
            },
          },
        };
        const spec = { steps: [{ call: ["board_wait", { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 }] }] };
        const started = Date.now();
        const out = parseJsonResult(
          await tool(captured, "workflow_run").execute(
            { description: "962 abandoned", runId: run.runId, script: JSON.stringify(spec) },
            callCtx as unknown as ToolCallContext,
          ),
        );
        const elapsed = Date.now() - started;
        expect(out["status"]).toBe("failed");
        expect(String(workflowErrorOf(out)["message"] ?? "")).toContain("timed out");
        // Park-aware bound covers the requested 0ms park plus grace (1000ms),
        // not the 100ms control-plane env override.
        expect(elapsed).toBeGreaterThanOrEqual(900);

        appendBoardMessage(run.runDir, { from: "monitor", text: "@coordinator follow-up after failure" });
        await sleep(400);
        const coord = getMember(run.runDir, "coordinator");
        expect(coord.state).toBe("waiting");
        expect(coord.lastReadSeq).toBe(0);
      });
    } finally {
      if (innerPromise !== undefined) await Promise.race([innerPromise.catch(() => undefined), sleep(1800)]);
      captured.cleanup();
    }
  }, 10_000);
});

describe("#963 workflow spec/step/with_budget ignore inherited Object.prototype fields", () => {
  test("spec.steps reads own property only", async () => {
    const projectDir = freshProjectDir("963-steps");
    const captured = setupPlugin(projectDir);
    try {
      const out = await withProto({ steps: [{ phase: "inherited-phase" }] }, async () =>
        parseJsonResult(
          await tool(captured, "workflow_run").execute(
            { description: "963 proto steps", script: "{}" },
            coordCtx,
          ),
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(workflowErrorOf(out)["name"]).toBe("WorkflowError");
      expect(String(workflowErrorOf(out)["message"] ?? "")).toContain("steps must be an array");
      expect(out["phases"]).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("agentMany items/prompt ignore inherited properties and create no session", async () => {
    const projectDir = freshProjectDir("963-agentmany");
    const created: string[] = [];
    const prompts: string[] = [];
    const captured = setupPlugin(projectDir, {
      session: {
        create: async () => {
          const id = `ses_${created.length + 1}`;
          created.push(id);
          return { id };
        },
        prompt: async (arg?: unknown) => {
          prompts.push(String(asRecord(arg)["text"] ?? ""));
          return {};
        },
        context: async () => [{ role: "assistant", text: '{"ok":true}' }],
      },
    });
    try {
      const out = await withProto({ items: [1], prompt: "INHERITED_PROMPT" }, async () =>
        parseJsonResult(
          await tool(captured, "workflow_run").execute(
            {
              description: "963 proto agentMany",
              script: JSON.stringify({ steps: [{ agentMany: { schema: { type: "object" } } }] }),
            },
            coordCtx,
          ),
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(workflowErrorOf(out)["name"]).toBe("WorkflowError");
      expect(String(workflowErrorOf(out)["message"] ?? "")).toContain("agentMany.items");
      expect(created).toEqual([]);
      expect(prompts).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("with_budget limits ignore inherited Object.prototype limit keys", async () => {
    const projectDir = freshProjectDir("963-budget");
    const captured = setupPlugin(projectDir);
    try {
      const missingLimits = await withProto({ max_tokens: -1, max_agents: -1 }, async () =>
        parseJsonResult(
          await tool(captured, "workflow_run").execute(
            {
              description: "963 proto budget missing limits",
              script: JSON.stringify({ steps: [{ budget: { steps: [{ return: "ok" }] } }] }),
            },
            coordCtx,
          ),
        ),
      );
      expect(missingLimits["status"]).toBe("failed");
      expect(workflowErrorOf(missingLimits)["name"]).toBe("WorkflowError");
      const message = String(workflowErrorOf(missingLimits)["message"] ?? "");
      expect(message.toLowerCase()).toContain("limits");
      expect(message).not.toContain("max_tokens");

      const undefinedLimits = await withProto({ max_tokens: -1, max_agents: -1 }, async () =>
        parseJsonResult(
          await tool(captured, "workflow_run").execute(
            {
              description: "963 proto budget undefined limits",
              script: JSON.stringify({
                steps: [{ budget: { limits: { $var: "missing" }, steps: [{ return: "ok" }] } }],
              }),
            },
            coordCtx,
          ),
        ),
      );
      expect(undefinedLimits["status"]).toBe("failed");
      expect(workflowErrorOf(undefinedLimits)["name"]).toBe("WorkflowError");
      const undefinedMessage = String(workflowErrorOf(undefinedLimits)["message"] ?? "");
      expect(undefinedMessage.toLowerCase()).toContain("limits must be an object");
      expect(undefinedMessage).not.toContain("must be a non-negative finite number");

      const valid = await withProto({ max_tokens: -1, max_agents: -1 }, async () =>
        parseJsonResult(
          await tool(captured, "workflow_run").execute(
            {
              description: "963 proto budget valid limits",
              script: JSON.stringify({ steps: [{ budget: { limits: {}, steps: [{ return: "ok" }] } }] }),
            },
            coordCtx,
          ),
        ),
      );
      expect(valid["status"]).toBe("completed");
      expect(valid["result"]).toBe("ok");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#964 budget step closed shape and required limits", () => {
  test("budget step missing limits fails validation before running inner steps", async () => {
    const projectDir = freshProjectDir("964-missing");
    const captured = setupPlugin(projectDir);
    try {
      const out = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          {
            description: "964 missing limits",
            script: JSON.stringify({ steps: [{ budget: { steps: [{ log: "ran-without-limits" }] } }] }),
          },
          coordCtx,
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(workflowErrorOf(out)["name"]).toBe("WorkflowError");
      expect(String(workflowErrorOf(out)["message"] ?? "").toLowerCase()).toContain("limits");
      expect(JSON.stringify(out["logs"] ?? [])).not.toContain("ran-without-limits");
    } finally {
      captured.cleanup();
    }
  });

  test("budget step rejects unknown fields", async () => {
    const projectDir = freshProjectDir("964-unknown");
    const captured = setupPlugin(projectDir);
    try {
      const out = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          {
            description: "964 unknown field",
            script: JSON.stringify({
              steps: [{ budget: { limits: { max_tokens: 10 }, steps: [{ log: "ok" }], bogus: true } }],
            }),
          },
          coordCtx,
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(workflowErrorOf(out)["name"]).toBe("WorkflowError");
      expect(String(workflowErrorOf(out)["message"] ?? "")).toContain("unknown field");
      expect(String(workflowErrorOf(out)["message"] ?? "")).toContain("bogus");
      expect(JSON.stringify(out["logs"] ?? [])).not.toContain("ok");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#965 snapshotWorkflowArgs refuses non-enumerable own properties on arrays", () => {
  test("named and indexed non-enumerable array properties are rejected; plain arrays stay valid", async () => {
    const projectDir = freshProjectDir("965");
    const captured = setupPlugin(projectDir);
    try {
      const hiddenNamed = [1];
      Object.defineProperty(hiddenNamed, "hidden", { value: 2, enumerable: false });
      const namedResult = await tool(captured, "workflow_run").execute(
        { description: "965 named", script: JSON.stringify({ steps: [{ log: { $args: true } }] }), args: hiddenNamed },
        coordCtx,
      );
      const namedText = resultText(namedResult);
      expect(namedText.startsWith("ERROR:")).toBe(true);
      expect(namedText).toContain("args must be a JSON-serializable value at args");
      expect(namedText).toContain("non-enumerable");

      const hiddenIndexed = [1];
      Object.defineProperty(hiddenIndexed, "0", { value: 1, enumerable: false });
      const indexedResult = await tool(captured, "workflow_run").execute(
        {
          description: "965 indexed",
          script: JSON.stringify({ steps: [{ log: { $args: true } }] }),
          args: hiddenIndexed,
        },
        coordCtx,
      );
      const indexedText = resultText(indexedResult);
      expect(indexedText.startsWith("ERROR:")).toBe(true);
      expect(indexedText).toContain("args must be a JSON-serializable value at args");

      const plain = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          { description: "965 plain", script: JSON.stringify({ steps: [{ log: { $args: true } }] }), args: [1] },
          coordCtx,
        ),
      );
      expect(plain["status"]).toBe("completed");
      expect(plain["result"]).toEqual([[1]]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#974 createdSessionID trimming preserves workflow depth budget", () => {
  test("padded host session IDs are trimmed, persisted, and deny depth-3 spawn", async () => {
    const projectDir = freshProjectDir("974");
    let created = 0;
    const captured = setupPlugin(projectDir, {
      session: {
        create: async () => {
          created += 1;
          return { id: ` ses_pad_${created} ` };
        },
        context: async () => [{ role: "assistant", content: '"ok"' }],
      },
    });
    try {
      const run = createRun(projectDir, { goal: "974 padded depth" });
      const script = JSON.stringify({ steps: [{ agent: { prompt: "x", schema: { type: "string" } } }] });
      let sessionID = "root";
      const completedSessions: string[][] = [];
      let denial: { attempt: number; text: string } | undefined;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const res = await tool(captured, "workflow_run").execute(
          { description: `padded-${attempt}`, script, runId: run.runId },
          { agent: "coordinator", sessionID },
        );
        const text = resultText(res);
        if (text.startsWith("ERROR:")) {
          denial = { attempt, text };
          break;
        }
        const out = JSON.parse(text) as Record<string, unknown>;
        expect(out["status"]).toBe("completed");
        const sessions = (out["sessions"] as string[]) ?? [];
        completedSessions.push(sessions);
        sessionID = sessions[0] ?? "";
      }
      expect(completedSessions).toEqual([["ses_pad_1"], ["ses_pad_2"]]);
      expect(denial?.attempt).toBe(3);
      expect(denial?.text).toContain("subagent_depth budget");
      expect({ ...loadWorkflowSessionDepths(projectDir) }).toEqual({ ses_pad_1: 1, ses_pad_2: 2 });
    } finally {
      captured.cleanup();
    }
  });
});

describe("#993 workflow schema shape validation runs before session.create/prompt", () => {
  test("malformed required and $ref fail with zero creates/prompts; valid schema still runs", async () => {
    const projectDir = freshProjectDir("993");
    let creates = 0;
    let prompts = 0;
    const captured = setupPlugin(projectDir, {
      session: {
        create: async () => {
          creates += 1;
          return { id: "s1" };
        },
        prompt: async () => {
          prompts += 1;
          return {};
        },
        context: async () => [{ role: "assistant", content: '"ok"' }],
      },
    });
    try {
      const cases: Array<{ label: string; schema: Record<string, unknown>; keyword: string }> = [
        { label: "malformed-required", schema: { type: "object", required: "n" }, keyword: "required" },
        { label: "malformed-ref", schema: { type: "object", $ref: "#/d" }, keyword: "$ref" },
      ];
      for (const entry of cases) {
        creates = 0;
        prompts = 0;
        const out = parseJsonResult(
          await tool(captured, "workflow_run").execute(
            {
              description: `993 ${entry.label}`,
              script: JSON.stringify({ steps: [{ agent: { prompt: "p", schema: entry.schema } }] }),
            },
            coordCtx,
          ),
        );
        expect(out["status"]).toBe("failed");
        expect(workflowErrorOf(out)["name"]).toBe("WorkflowError");
        expect(String(workflowErrorOf(out)["message"] ?? "")).toContain(entry.keyword);
        expect(creates).toBe(0);
        expect(prompts).toBe(0);
      }

      creates = 0;
      prompts = 0;
      const ok = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          {
            description: "993 valid",
            script: JSON.stringify({ steps: [{ agent: { prompt: "p", schema: { type: "string" } } }] }),
          },
          coordCtx,
        ),
      );
      expect(ok["status"]).toBe("completed");
      expect(creates).toBe(1);
      expect(prompts).toBe(1);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1050 concurrent monitor_wait calls dedupe [quota]/[error] posts", () => {
  test("two concurrent quota scans post one [quota] notice per member+allowance", async () => {
    const projectDir = freshProjectDir("1050-quota");
    const captured = setupPlugin(projectDir, {
      session: {
        get: async () => {
          await sleep(50);
          return { outcome: "succeeded", tokens: { input: 120, output: 40, reasoning: 0 }, time: {} };
        },
      },
    });
    try {
      const run = createRun(projectDir, { runId: "mon-1050-quota" });
      addMember(run.runDir, { name: "w1", role: "worker", sessionID: "s-w1", quotaRemaining: 100 });
      updateMember(run.runDir, "w1", { state: "waiting" });
      const mw = tool(captured, "monitor_wait");
      const raceCtx: ToolCallContext = { agent: "coordinator", sessionID: "c-race" };
      await Promise.all([
        mw.execute({ runId: run.runId, timeoutMs: 0 }, raceCtx),
        mw.execute({ runId: run.runId, timeoutMs: 0 }, raceCtx),
      ]);
      const board = readBoard(run.runDir, 0);
      const quotaPosts = board.filter((m) => m.from === "monitor" && m.text.includes("[quota]"));
      expect(quotaPosts).toHaveLength(1);
      expect(quotaPosts[0]?.text).toContain("@w1 [quota] declared allowance 100 tokens reached");
    } finally {
      captured.cleanup();
    }
  });

  test("two concurrent error scans post one [error] notice per member and write error state once", async () => {
    const projectDir = freshProjectDir("1050-error");
    const captured = setupPlugin(projectDir, {
      session: {
        get: async () => {
          await sleep(50);
          return { outcome: "error", tokens: { input: 1, output: 0, reasoning: 0 }, time: {} };
        },
      },
    });
    try {
      const run = createRun(projectDir, { runId: "mon-1050-error" });
      addMember(run.runDir, { name: "w1", role: "worker", sessionID: "s-w1" });
      updateMember(run.runDir, "w1", { state: "waiting" });
      const mw = tool(captured, "monitor_wait");
      const raceCtx: ToolCallContext = { agent: "coordinator", sessionID: "c-race-error" };
      await Promise.all([
        mw.execute({ runId: run.runId, timeoutMs: 0 }, raceCtx),
        mw.execute({ runId: run.runId, timeoutMs: 0 }, raceCtx),
      ]);
      const board = readBoard(run.runDir, 0);
      const errorPosts = board.filter((m) => m.from === "monitor" && m.text.includes("[error]"));
      expect(errorPosts).toHaveLength(1);
      expect(errorPosts[0]?.text).toContain("@w1 [error] session outcome=error");
      expect(getMember(run.runDir, "w1").state).toBe("error");
    } finally {
      captured.cleanup();
    }
  });
});
