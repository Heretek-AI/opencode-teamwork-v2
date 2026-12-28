import { afterAll, afterEach, describe, expect, test } from "bun:test";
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

// 2026-12-27 R3 cluster P2 plugin-workflow:
// #1125 with_budget scope limits count whole-workflow lifetime totals
// #1126 background nested workflow_run escapes ancestor with_budget
// #1127 swarm_kill/swarm_prompt/swarm_model mutate state after owning workflow settles
// #1128 swarm_add resume silently drops explicit channels
// #1263 parallel BudgetExceeded carve-out skips sibling cancellation
// #1264 cancel/cleanup/swarm_kill host fan-out is serial N x timeout
// #1265 tokens_used refreshSnapshots ignores cancellation and delays cleanup
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p2-wf-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p2-wf-config-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const {
  addMember,
  appendBoardMessage,
  archiveChannel,
  bindMemberSession,
  createChannel,
  createRun,
  getMember,
  readBoard,
  updateMember,
} = core;

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r3-p2-wf-${label}-`));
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

function errorOf(out: Record<string, unknown>): Record<string, unknown> {
  return asRecord(out["error"]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostTracker {
  created: string[];
  prompts: string[];
  removed: string[];
  interrupts: string[];
  waits: string[];
  switches: string[];
}

interface CapturedPlugin {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
  tracker: HostTracker;
}

function setupPlugin(
  projectDir: string,
  sessionOverrides: Record<string, HostFn> = {},
  modelOverrides: Record<string, HostFn> = {},
): CapturedPlugin {
  const tools = new Map<string, ToolDefinition>();
  const tracker: HostTracker = {
    created: [],
    prompts: [],
    removed: [],
    interrupts: [],
    waits: [],
    switches: [],
  };
  let counter = 0;
  const session: Record<string, HostFn> = {
    create: async () => {
      counter += 1;
      const id = `ses_${counter}`;
      tracker.created.push(id);
      return { id };
    },
    prompt: async (arg?: unknown) => {
      tracker.prompts.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
    wait: async (arg?: unknown) => {
      tracker.waits.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
    get: async (arg?: unknown) => ({
      id: String(asRecord(arg)["sessionID"] ?? ""),
      outcome: "succeeded",
      tokens: { input: 0, output: 0, reasoning: 0 },
      time: { busy: false, idle: true },
    }),
    context: async () => [{ role: "assistant", text: '"ok"' }],
    interrupt: async (arg?: unknown) => {
      tracker.interrupts.push(String(asRecord(arg)["sessionID"] ?? ""));
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      tracker.removed.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      tracker.switches.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
  };
  for (const [name, fn] of Object.entries(sessionOverrides)) session[name] = fn;
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  for (const [name, fn] of Object.entries(modelOverrides)) model[name] = fn;
  const ctx: PluginContext = {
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
      hook: () => ({ dispose() {} }),
    },
    permission: { hook: () => ({ dispose() {} }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup, tracker };
}

function tool(captured: CapturedPlugin, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

function agentStep(prompt: string): Record<string, unknown> {
  return {
    agent: {
      prompt,
      schema: { type: "string" },
      opts: { model: { id: "m", providerID: "p" } },
    },
  };
}

async function runSpec(
  captured: CapturedPlugin,
  spec: unknown,
  input: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await tool(captured, "workflow_run").execute(
    { description: "r3-p2-plugin-workflow", script: JSON.stringify(spec), ...input },
    coordCtx,
  );
  return parseJsonResult(result);
}

describe("#1125 with_budget scope limits are scope-local", () => {
  test("pre-scope agents/tokens do not consume nested scope caps; scope still enforces its own", async () => {
    const runCase = async (
      label: string,
      tokensBySession: Record<string, number>,
      spec: unknown,
    ): Promise<{ out: Record<string, unknown>; captured: CapturedPlugin }> => {
      const captured = setupPlugin(freshProjectDir(`1125-${label}`), {
        get: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          return {
            id: sid,
            outcome: "succeeded",
            tokens: { input: tokensBySession[sid] ?? 0, output: 0, reasoning: 0 },
            time: { idle: 1 },
          };
        },
      });
      try {
        const out = await runSpec(captured, spec);
        return { out, captured };
      } catch (error) {
        captured.cleanup();
        throw error;
      }
    };

    const tokensCase = await runCase("tokens", { ses_1: 10, ses_2: 5 }, {
      steps: [
        agentStep("pre"),
        { budget: { limits: { max_tokens: 10 }, steps: [agentStep("inner")] } },
      ],
    });
    try {
      expect(tokensCase.out["status"]).toBe("completed");
    } finally {
      tokensCase.captured.cleanup();
    }

    const agentsCase = await runCase("agents", {}, {
      steps: [
        agentStep("pre"),
        { budget: { limits: { max_agents: 2 }, steps: [agentStep("in1"), agentStep("in2")] } },
      ],
    });
    try {
      expect(agentsCase.out["status"]).toBe("completed");
      expect(agentsCase.captured.tracker.created).toHaveLength(3);
    } finally {
      agentsCase.captured.cleanup();
    }

    const controlCase = await runCase("control", { ses_1: 5, ses_2: 5 }, {
      steps: [
        { budget: { limits: { max_tokens: 10, max_agents: 2 }, steps: [agentStep("in1"), agentStep("in2")] } },
      ],
    });
    try {
      expect(controlCase.out["status"]).toBe("completed");
    } finally {
      controlCase.captured.cleanup();
    }

    const overTokens = await runCase("over-tokens", { ses_1: 15 }, {
      steps: [{ budget: { limits: { max_tokens: 10 }, steps: [agentStep("too-much")] } }],
    });
    try {
      expect(overTokens.out["status"]).toBe("failed");
      expect(errorOf(overTokens.out)["name"]).toBe("BudgetExceeded");
      expect(String(errorOf(overTokens.out)["message"] ?? "")).toContain("max_tokens=10");
      expect(String(errorOf(overTokens.out)["message"] ?? "")).toContain("used 15");
    } finally {
      overTokens.captured.cleanup();
    }

    const overAgents = await runCase("over-agents", {}, {
      steps: [
        {
          budget: {
            limits: { max_agents: 1 },
            steps: [agentStep("only"), agentStep("excess")],
          },
        },
      ],
    });
    try {
      expect(overAgents.out["status"]).toBe("failed");
      expect(errorOf(overAgents.out)["name"]).toBe("BudgetExceeded");
      expect(overAgents.captured.tracker.created).toHaveLength(1);
    } finally {
      overAgents.captured.cleanup();
    }
  });
});

describe("#1126 background nested workflow_run stays under ancestor with_budget deadline", () => {
  test("budget deadline prevents background child from creating a session after expiry", async () => {
    const projectDir = freshProjectDir("1126");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "bg budget" });
      const childSpec = {
        steps: [{ sleep: 100 }, agentStep("late")],
      };
      const outerSpec = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [
                {
                  bindings: {
                    bg: {
                      $call: [
                        "workflow_run",
                        {
                          description: "bg child",
                          runId: run.runId,
                          waitMsBeforeAsync: 10,
                          script: JSON.stringify(childSpec),
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
          { sleep: 250 },
          { return: { $var: "bg" } },
        ],
      };
      const out = await runSpec(captured, outerSpec, { runId: run.runId });
      const childPayload = JSON.parse(String(out["result"] ?? "{}")) as Record<string, unknown>;
      const childWorkflowId = String(childPayload["workflowId"] ?? "");
      expect(childWorkflowId).not.toBe("");
      // Give a buggy background child ample time to wake past the 50ms deadline.
      await sleep(200);
      expect(captured.tracker.created).toEqual([]);
      const childStatus = parseJsonResult(
        await tool(captured, "workflow_status").execute({ workflowId: childWorkflowId }, coordCtx),
      );
      expect(childStatus["status"]).toBe("failed");
      expect(errorOf(childStatus)["name"]).toBe("BudgetExceeded");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1127 swarm tools stop mutating after owning workflow budget failure", () => {
  test("swarm_kill pending wait does not remove the session or post a board notice after settle", async () => {
    const projectDir = freshProjectDir("1127-kill");
    const captured = setupPlugin(projectDir, {
      wait: async () => {
        await sleep(250);
        return {};
      },
    });
    try {
      const run = createRun(projectDir, { goal: "kill after settle" });
      addMember(run.runDir, { name: "alpha", role: "worker", workspace: { mode: "inherit" } });
      bindMemberSession(run.runDir, "alpha", "ses_alpha", "worker");
      const script = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [{ call: ["swarm_kill", { runId: run.runId, name: "alpha", force: true }] }],
            },
          },
        ],
      };
      const out = await runSpec(captured, script, { runId: run.runId });
      expect(out["status"]).toBe("failed");
      expect(errorOf(out)["name"]).toBe("BudgetExceeded");
      await sleep(350);
      expect(readBoard(run.runDir, 0)).toEqual([]);
      expect(captured.tracker.removed).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_prompt pending prompt does not flip member state to working after settle", async () => {
    const projectDir = freshProjectDir("1127-prompt");
    const captured = setupPlugin(projectDir, {
      prompt: async () => {
        await sleep(250);
        return {};
      },
    });
    try {
      const run = createRun(projectDir, { goal: "prompt after settle" });
      addMember(run.runDir, { name: "beta", role: "worker", workspace: { mode: "inherit" } });
      bindMemberSession(run.runDir, "beta", "ses_beta", "worker");
      updateMember(run.runDir, "beta", { state: "stopped" });
      const script = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [{ call: ["swarm_prompt", { runId: run.runId, name: "beta", text: "wake" }] }],
            },
          },
        ],
      };
      const out = await runSpec(captured, script, { runId: run.runId });
      expect(out["status"]).toBe("failed");
      expect(errorOf(out)["name"]).toBe("BudgetExceeded");
      expect(getMember(run.runDir, "beta").state).toBe("stopped");
      await sleep(350);
      expect(getMember(run.runDir, "beta").state).toBe("stopped");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_model pending busy-check does not switch the model after settle", async () => {
    const projectDir = freshProjectDir("1127-model");
    const captured = setupPlugin(projectDir, {
      get: async () => {
        await sleep(250);
        return { outcome: "succeeded", time: { busy: false, idle: true }, tokens: {} };
      },
    });
    try {
      const run = createRun(projectDir, { goal: "model after settle" });
      addMember(run.runDir, {
        name: "gamma",
        role: "worker",
        workspace: { mode: "inherit" },
        model: { id: "m", providerID: "p" },
      });
      bindMemberSession(run.runDir, "gamma", "ses_gamma", "worker");
      const script = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [
                {
                  call: [
                    "swarm_model",
                    { runId: run.runId, name: "gamma", model: { id: "m2", providerID: "p" } },
                  ],
                },
              ],
            },
          },
        ],
      };
      const out = await runSpec(captured, script, { runId: run.runId });
      expect(out["status"]).toBe("failed");
      expect(errorOf(out)["name"]).toBe("BudgetExceeded");
      expect(captured.tracker.switches).toEqual([]);
      await sleep(350);
      expect(captured.tracker.switches).toEqual([]);
      expect(getMember(run.runDir, "gamma").model).toMatchObject({ id: "m", providerID: "p" });
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1128 swarm_add resume applies explicit channels", () => {
  test("unbound resume subscribes channels and posts the brief in the first channel", async () => {
    const projectDir = freshProjectDir("1128-unbound");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "channels unbound resume" });
      createChannel(run.runDir, { name: "ops", creator: "coordinator" });
      addMember(run.runDir, { name: "carol", role: "worker", workspace: { mode: "inherit" } });
      const out = parseJsonResult(
        await tool(captured, "swarm_add").execute(
          { runId: run.runId, name: "carol", brief: "work on ops", channels: ["ops"] },
          coordCtx,
        ),
      );
      expect(Array.isArray(out["members"])).toBe(true);
      const carol = getMember(run.runDir, "carol");
      expect(carol.sessionID).not.toBeNull();
      expect(carol.channels).toEqual(["ops"]);
      const board = readBoard(run.runDir, 0);
      expect(board).toHaveLength(1);
      expect(board[0]?.channel).toBe("ops");
      expect(board[0]?.text).toBe("@carol work on ops");
    } finally {
      captured.cleanup();
    }
  });

  test("bound resume applies explicit channels and uses the first subscribed channel for the recovery brief", async () => {
    const projectDir = freshProjectDir("1128-bound");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "channels bound resume" });
      createChannel(run.runDir, { name: "ops", creator: "coordinator" });
      addMember(run.runDir, { name: "carol", role: "worker", workspace: { mode: "inherit" } });
      bindMemberSession(run.runDir, "carol", "ses_existing_carol", "worker");
      const out = parseJsonResult(
        await tool(captured, "swarm_add").execute(
          { runId: run.runId, name: "carol", brief: "work on ops", channels: ["ops"] },
          coordCtx,
        ),
      );
      const members = out["members"] as Array<Record<string, unknown>>;
      expect(members).toHaveLength(1);
      expect(members[0]?.["resumed"]).toBe(true);
      expect(getMember(run.runDir, "carol").channels).toEqual(["ops"]);
      const board = readBoard(run.runDir, 0);
      expect(board).toHaveLength(1);
      expect(board[0]?.channel).toBe("ops");
      expect(board[0]?.text).toBe("@carol work on ops");
      expect(captured.tracker.prompts).toEqual(["ses_existing_carol"]);
    } finally {
      captured.cleanup();
    }
  });

  test("unknown or archived channel on resume is refused before binding/creating a session", async () => {
    const projectDir = freshProjectDir("1128-refuse");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "channels refuse" });
      createChannel(run.runDir, { name: "retired", creator: "coordinator" });
      archiveChannel(run.runDir, "retired");
      addMember(run.runDir, { name: "dave", role: "worker", workspace: { mode: "inherit" } });
      const unknownText = resultText(
        await tool(captured, "swarm_add").execute(
          { runId: run.runId, name: "dave", brief: "work", channels: ["ghost"] },
          coordCtx,
        ),
      );
      expect(unknownText.startsWith("ERROR:")).toBe(true);
      expect(unknownText).toContain("unknown channel: ghost");
      expect(getMember(run.runDir, "dave").sessionID).toBeNull();
      expect(getMember(run.runDir, "dave").channels).toEqual([]);
      expect(captured.tracker.created).toEqual([]);

      const archivedText = resultText(
        await tool(captured, "swarm_add").execute(
          { runId: run.runId, name: "dave", brief: "work", channels: ["retired"] },
          coordCtx,
        ),
      );
      expect(archivedText.startsWith("ERROR:")).toBe(true);
      expect(archivedText).toContain("channel is archived: retired");
      expect(getMember(run.runDir, "dave").sessionID).toBeNull();
      expect(readBoard(run.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("bound resume with an already-posted brief still applies channels", async () => {
    const projectDir = freshProjectDir("1128-bound-existing-brief");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "channels bound existing brief" });
      createChannel(run.runDir, { name: "ops", creator: "coordinator" });
      addMember(run.runDir, { name: "carol", role: "worker", workspace: { mode: "inherit" } });
      bindMemberSession(run.runDir, "carol", "ses_existing_carol", "worker");
      appendBoardMessage(run.runDir, {
        from: "coordinator",
        text: "@carol work on ops",
        channel: "main",
      });
      const text = resultText(
        await tool(captured, "swarm_add").execute(
          { runId: run.runId, name: "carol", brief: "work on ops", channels: ["ops"] },
          coordCtx,
        ),
      );
      expect(text.startsWith("ERROR:")).toBe(false);
      expect(getMember(run.runDir, "carol").channels).toEqual(["ops"]);
      expect(readBoard(run.runDir, 0)).toHaveLength(1);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1263 parallel BudgetExceeded cancels reserved siblings", () => {
  test("budget-failed parallel agentMany never prompts, waits, or pulls context for the sibling", async () => {
    const projectDir = freshProjectDir("1263");
    const events: string[] = [];
    const captured = setupPlugin(projectDir, {
      create: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["agent"] ?? "s");
        events.push(`create:${sid}`);
        return { id: "s_1" };
      },
      prompt: async (arg?: unknown) => {
        events.push(`prompt:${String(asRecord(arg)["sessionID"] ?? "")}`);
        return {};
      },
      wait: async (arg?: unknown) => {
        events.push(`wait:${String(asRecord(arg)["sessionID"] ?? "")}`);
        return {};
      },
      context: async (arg?: unknown) => {
        events.push(`context:${String(asRecord(arg)["sessionID"] ?? "")}`);
        return [{ role: "assistant", text: '{"ok":true}' }];
      },
      remove: async (arg?: unknown) => {
        events.push(`remove:${String(asRecord(arg)["sessionID"] ?? "")}`);
        return {};
      },
    });
    try {
      const spec = {
        steps: [
          {
            budget: {
              limits: { max_agents: 1 },
              steps: [
                {
                  agentMany: {
                    items: [1, 2],
                    prompt: "do work",
                    mode: "parallel",
                    schema: {
                      type: "object",
                      required: ["ok"],
                      properties: { ok: { type: "boolean" } },
                      additionalProperties: false,
                    },
                    opts: { model: { id: "m", providerID: "p" } },
                  },
                },
              ],
            },
          },
        ],
      };
      const out = await runSpec(captured, spec);
      expect(out["status"]).toBe("failed");
      expect(errorOf(out)["name"]).toBe("BudgetExceeded");
      expect(events.filter((event) => event.startsWith("create:"))).toEqual([]);
      expect(events.filter((event) => event.startsWith("prompt:"))).toEqual([]);
      expect(events.filter((event) => event.startsWith("wait:"))).toEqual([]);
      expect(events.filter((event) => event.startsWith("context:"))).toEqual([]);
      expect(out["sessions"]).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1264 host fan-out latency is not multiplicative", () => {
  test("workflow_status cancel:true interrupts N hung sessions in parallel within one host bound", async () => {
    const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "120";
    const projectDir = freshProjectDir("1264-cancel");
    const prompts: string[] = [];
    let counter = 0;
    const captured = setupPlugin(projectDir, {
      create: async () => {
        counter += 1;
        return { id: `s${counter}` };
      },
      prompt: async (arg?: unknown) => {
        prompts.push(String(asRecord(arg)["sessionID"] ?? ""));
        return {};
      },
      wait: async () => ({}),
      get: async (arg?: unknown) => ({
        id: String(asRecord(arg)["sessionID"] ?? ""),
        outcome: "succeeded",
        tokens: { input: 1, output: 1, reasoning: 0 },
        time: { idle: 1 },
      }),
      context: async () => [{ role: "assistant", text: '"ok"' }],
      interrupt: async () => {
        await new Promise(() => {});
        return { interrupted: true };
      },
      remove: async () => ({}),
    });
    try {
      const n = 4;
      const script = {
        steps: [...Array.from({ length: n }, (_, index) => agentStep(`agent-${index + 1}`)), { sleep: 5000 }],
      };
      const launched = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          { description: "cancel parallel", script: JSON.stringify(script), waitMsBeforeAsync: 20 },
          coordCtx,
        ),
      );
      const workflowId = String(launched["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => prompts.length >= n, 2000)).toBe(true);
      await sleep(20);
      const started = Date.now();
      const cancelPayload = parseJsonResult(
        await tool(captured, "workflow_status").execute({ workflowId, cancel: true }, coordCtx),
      );
      const elapsed = Date.now() - started;
      expect(cancelPayload["status"]).toBe("cancelled");
      expect(cancelPayload["cancelled"]).toBe(true);
      expect(elapsed).toBeLessThan(300);
    } finally {
      if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
      captured.cleanup();
    }
  });

  test("settle cleanup removes N sessions with hung remove in parallel within one host bound", async () => {
    const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "120";
    const projectDir = freshProjectDir("1264-remove");
    const captured = setupPlugin(projectDir, {
      context: async () => [{ role: "assistant", text: '"ok"' }],
      remove: async () => {
        await new Promise(() => {});
        return {};
      },
    });
    try {
      const n = 4;
      const spec = {
        steps: Array.from({ length: n }, (_, index) => agentStep(`cleanup-${index + 1}`)),
      };
      const started = Date.now();
      const out = await runSpec(captured, spec);
      const elapsed = Date.now() - started;
      expect(out["status"]).toBe("completed");
      expect(captured.tracker.created).toHaveLength(n);
      expect(elapsed).toBeLessThan(300);
    } finally {
      if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
      captured.cleanup();
    }
  });

  test("swarm_kill waits for a subtree in parallel within one kill-wait bound", async () => {
    const previousKillWait = process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"];
    process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"] = "120";
    const projectDir = freshProjectDir("1264-kill");
    const captured = setupPlugin(projectDir, {
      wait: async () => {
        await new Promise(() => {});
        return {};
      },
    });
    try {
      const run = createRun(projectDir, { goal: "kill subtree wait bound" });
      addMember(run.runDir, { name: "alpha", role: "worker", parentMember: "coordinator" });
      bindMemberSession(run.runDir, "alpha", "ses_alpha", "worker");
      for (const [name, parent] of [
        ["beta", "alpha"],
        ["gamma", "alpha"],
        ["delta", "alpha"],
      ] as const) {
        addMember(run.runDir, { name, role: "worker", parentMember: parent });
        bindMemberSession(run.runDir, name, `ses_${name}`, "worker");
      }
      const started = Date.now();
      const out = parseJsonResult(
        await tool(captured, "swarm_kill").execute({ runId: run.runId, name: "alpha", force: true }, coordCtx),
      );
      const elapsed = Date.now() - started;
      expect(out["outcome"]).toBe("killed");
      expect(out["descendants"]).toEqual(["beta", "gamma", "delta"]);
      expect(elapsed).toBeLessThan(300);
    } finally {
      if (previousKillWait === undefined) delete process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"];
      else process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"] = previousKillWait;
      captured.cleanup();
    }
  });
});

describe("#1265 tokens_used refreshSnapshots is cancellation-aware", () => {
  test("after cancel:true no further session.get calls start and cleanup removes sessions promptly", async () => {
    const projectDir = freshProjectDir("1265");
    const events: string[] = [];
    let getCalls = 0;
    let refreshStarts = 0;
    const pendingRefreshResolvers: Array<(value: unknown) => void> = [];
    const removed: string[] = [];
    let created = 0;
    const captured = setupPlugin(projectDir, {
      create: async () => {
        created += 1;
        return { id: `s${created}` };
      },
      prompt: async () => ({}),
      wait: async () => ({}),
      get: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        getCalls += 1;
        if (getCalls <= 3) {
          events.push(`get#${getCalls}:${sid}:agent`);
          return {
            id: sid,
            outcome: "succeeded",
            tokens: { input: 10, output: 5, reasoning: 0 },
            time: { idle: 1 },
          };
        }
        refreshStarts += 1;
        events.push(`get#${getCalls}:${sid}:refresh-start`);
        return await new Promise<unknown>((resolve) => {
          pendingRefreshResolvers.push(resolve);
        });
      },
      context: async () => [{ role: "assistant", text: '"ok"' }],
      interrupt: async () => ({ interrupted: true }),
      remove: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        removed.push(sid);
        return {};
      },
    });
    try {
      const script = {
        steps: [agentStep("a"), agentStep("b"), agentStep("c"), { tokens_used: true }],
      };
      const launched = parseJsonResult(
        await tool(captured, "workflow_run").execute(
          { description: "tokens refresh cancel", script: JSON.stringify(script), waitMsBeforeAsync: 20 },
          coordCtx,
        ),
      );
      const workflowId = String(launched["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => refreshStarts >= 1, 2000)).toBe(true);
      const startsAtCancel = refreshStarts;
      const cancelPayload = parseJsonResult(
        await tool(captured, "workflow_status").execute({ workflowId, cancel: true }, coordCtx),
      );
      expect(cancelPayload["status"]).toBe("cancelled");
      expect(cancelPayload["cancelled"]).toBe(true);

      // Resolve the in-flight refresh get: without a cancel gate the
      // sequential loop starts the next session.get; with a gate it stops.
      for (const resolve of pendingRefreshResolvers.splice(0)) {
        resolve({
          id: "s1",
          outcome: "succeeded",
          tokens: { input: 10, output: 5, reasoning: 0 },
          time: { idle: 1 },
        });
      }
      const stoppedExtraRefresh = await waitFor(() => refreshStarts > startsAtCancel, 120);
      expect(stoppedExtraRefresh, `refresh starts after cancel: ${events.join(" | ")}`).toBe(false);

      expect(await waitFor(() => removed.length >= 3, 300)).toBe(true);
      expect(removed.sort()).toEqual(["s1", "s2", "s3"]);
      expect(refreshStarts).toBe(startsAtCancel);
    } finally {
      // Drain any lingering refresh promises (old-code red path) before cleanup.
      for (let round = 0; round < 6 && pendingRefreshResolvers.length > 0; round += 1) {
        for (const resolve of pendingRefreshResolvers.splice(0)) {
          resolve({
            id: "s",
            outcome: "succeeded",
            tokens: { input: 10, output: 5, reasoning: 0 },
            time: { idle: 1 },
          });
        }
        await sleep(15);
      }
      captured.cleanup();
    }
  });
});

describe("PR #1283 review: retained deadline checked after async model resolution", () => {
  test("background child past retained budget deadline does not create or prompt a session", async () => {
    const projectDir = freshProjectDir("review-deadline");
    // Gate the model-resolution `get`: it signals when resolution begins
    // and only returns once released, so the test controls exactly when
    // resolution completes relative to the outer budget deadline instead
    // of racing fixed sleeps against it.
    let getStarted = false;
    let releaseGet: () => void = () => undefined;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = () => resolve();
    });
    const captured = setupPlugin(projectDir, {
      get: async () => {
        getStarted = true;
        await getGate;
        return {
          outcome: "succeeded",
          model: { id: "m", providerID: "p" },
          tokens: { input: 0, output: 0, reasoning: 0 },
          time: { busy: false, idle: true },
        };
      },
    });
    let outerPromise: ReturnType<typeof runSpec> | undefined;
    try {
      const run = createRun(projectDir, { goal: "retained deadline" });
      const childSpec = {
        steps: [{ agent: { prompt: "late", schema: { type: "string" } } }],
      };
      const outerSpec = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.5 },
              steps: [
                {
                  bindings: {
                    bg: {
                      $call: [
                        "workflow_run",
                        {
                          description: "bg inherit model",
                          runId: run.runId,
                          waitMsBeforeAsync: 10,
                          script: JSON.stringify(childSpec),
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
          { sleep: 2500 },
          { return: { $var: "bg" } },
        ],
      };
      outerPromise = runSpec(captured, outerSpec, { runId: run.runId });
      // Release the gated lookup only after the outer budget scope has
      // exited and its 500ms retained deadline has passed, but while the
      // outer workflow is still in its post-budget sleep step (releasing
      // after outer settlement would cancel the child instead). The
      // child signals resolution start from inside the scope, so 750ms
      // after that signal is past both scope exit (~10ms wait) and the
      // 500ms deadline, and well before the outer 2500ms sleep ends. The
      // wide windows (vs a 50ms budget) keep nested-workflow setup time
      // from expiring the budget before the gate is even reached.
      let getStartedAt = 0;
      const released = await waitFor(() => {
        if (getStarted && getStartedAt === 0) getStartedAt = Date.now();
        return getStartedAt > 0 && Date.now() >= getStartedAt + 750;
      }, 2000);
      expect(released).toBe(true);
      releaseGet();
      const out = await outerPromise;
      const childPayload = JSON.parse(String(out["result"] ?? "{}")) as Record<string, unknown>;
      const childWorkflowId = String(childPayload["workflowId"] ?? "");
      expect(childWorkflowId).not.toBe("");
      let childStatus = parseJsonResult(
        await tool(captured, "workflow_status").execute({ workflowId: childWorkflowId }, coordCtx),
      );
      const statusDeadline = Date.now() + 5000;
      while (childStatus["status"] === "running" && Date.now() < statusDeadline) {
        await sleep(5);
        childStatus = parseJsonResult(
          await tool(captured, "workflow_status").execute({ workflowId: childWorkflowId }, coordCtx),
        );
      }
      expect(captured.tracker.created).toEqual([]);
      expect(captured.tracker.prompts).toEqual([]);
      expect(childStatus["status"]).toBe("failed");
      expect(errorOf(childStatus)["name"]).toBe("BudgetExceeded");
    } finally {
      releaseGet();
      if (outerPromise !== undefined) void outerPromise.catch(() => undefined);
      captured.cleanup();
    }
  });
});
