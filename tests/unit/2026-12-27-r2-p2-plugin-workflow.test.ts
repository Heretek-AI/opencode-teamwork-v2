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

// 2026-12-27 R2 cluster P2 plugin-workflow:
// #961  nested with_budget inner step mutates board after outer workflow settled
// #1047 parallel/agentMany first-failure does not stop siblings awaiting session.create
// #1087 swarm_add fan-out creates/binds/briefs earlier shards before later refusal
// #1020 coordinator-authored plugin board posts skip author receipts (false monitor stall)
//
// Isolate XDG store/config BEFORE dynamically importing core/plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-wf-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-wf-config-"));
const tempDirs: string[] = [xdgDir, emptyConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = emptyConfigDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const {
  addMember,
  appendBoardMessage,
  bindMemberSession,
  createRun,
  getMember,
  listMembers,
  markMemberKilled,
  readBoard,
} = core;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p2-wf-${label}-`));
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

function parseJson(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostTracker {
  created: string[];
  prompts: string[];
  removed: string[];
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
  const tracker: HostTracker = { created: [], prompts: [], removed: [] };
  let counter = 0;
  const session: Record<string, HostFn> = {
    create: async (arg?: unknown) => {
      counter += 1;
      const input = asRecord(arg);
      const id = `ses_r2_${counter}`;
      tracker.created.push(id);
      return { id, agent: input["agent"] };
    },
    prompt: async (arg?: unknown) => {
      const input = asRecord(arg);
      tracker.prompts.push(String(input["sessionID"] ?? ""));
      return { id: "msg" };
    },
    wait: async () => ({}),
    get: async (arg?: unknown) => ({
      id: String(asRecord(arg)["sessionID"] ?? ""),
      agent: "worker",
      model: { id: "host-model", providerID: "hostprov" },
      outcome: "succeeded",
      tokens: { input: 0, output: 0, reasoning: 0 },
      time: { idle: 1 },
    }),
    context: async () => [{ role: "assistant", text: '{"ok":true}' }],
    interrupt: async () => ({ interrupted: true }),
    remove: async (arg?: unknown) => {
      tracker.removed.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
  };
  for (const [name, fn] of Object.entries(sessionOverrides)) session[name] = fn;
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [] }),
    default: async () => null,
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
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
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

async function callTool(
  captured: CapturedPlugin,
  name: string,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  return resultText(await tool(captured, name).execute(input, ctx));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

describe("#961 nested with_budget outer failure must not mutate board after settle", () => {
  test("inner with_budget continuation is cancelled by outer budget failure/settle", async () => {
    const projectDir = freshProjectDir("961");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "nested budget" });
      const spec = {
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [
                {
                  budget: {
                    limits: { max_seconds: 5 },
                    steps: [
                      { sleep: 250 },
                      { call: ["board_post", { runId: run.runId, from: "coordinator", text: "late-after-outer-failure" }] },
                    ],
                  },
                },
              ],
            },
          },
        ],
      };
      const out = parseJson(
        await tool(captured, "workflow_run").execute(
          { description: "nested budget", runId: run.runId, script: JSON.stringify(spec) },
          coordCtx,
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(asRecord(out["error"])["name"]).toBe("BudgetExceeded");
      expect(readBoard(run.runDir, 0)).toEqual([]);

      await sleep(450);
      const board = readBoard(run.runDir, 0);
      expect(
        board.map((message) => ({ seq: message.seq, from: message.from, text: message.text })),
        `nested inner step mutated board after outer workflow settled: ${JSON.stringify(board)}`,
      ).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1047 parallel/agentMany first-failure cancels siblings awaiting session.create", () => {
  test("sibling resolving late session.create is discarded unprompted and never runs wait/context", async () => {
    const projectDir = freshProjectDir("1047");
    const events: string[] = [];
    let createCalls = 0;
    const captured = setupPlugin(projectDir, {
      create: async () => {
        createCalls += 1;
        if (createCalls === 1) {
          events.push("create:s0");
          return { id: "s0" };
        }
        await sleep(200);
        events.push("create:s1 resolved");
        return { id: "s1" };
      },
      prompt: async (arg?: unknown) => {
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        events.push(`prompt:${sessionID}`);
        return {};
      },
      wait: async () => ({}),
      get: async (arg?: unknown) => ({
        id: String(asRecord(arg)["sessionID"] ?? ""),
        outcome: "succeeded",
        tokens: { input: 1, output: 1 },
        time: {},
      }),
      context: async (arg?: unknown) => {
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        if (sessionID === "s0") {
          events.push("first-failure:s0 invalid JSON");
          return [{ role: "assistant", text: "NOT JSON" }];
        }
        events.push("context:s1 valid JSON");
        return [{ role: "assistant", text: '{"ok":true}' }];
      },
      interrupt: async (arg?: unknown) => {
        events.push(`interrupt:${String(asRecord(arg)["sessionID"] ?? "")}`);
        return {};
      },
      remove: async (arg?: unknown) => {
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        events.push(`remove:${sessionID}`);
        return {};
      },
    });
    try {
      const spec = {
        steps: [
          {
            agentMany: {
              items: [1, 2],
              prompt: "do work",
              schema: {
                type: "object",
                required: ["ok"],
                properties: { ok: { type: "boolean" } },
                additionalProperties: false,
              },
              opts: { model: { id: "m", providerID: "p" } },
              mode: "parallel",
            },
          },
        ],
      };
      const out = parseJson(
        await tool(captured, "workflow_run").execute(
          { description: "parallel cancel repro", script: JSON.stringify(spec) },
          { agent: "coordinator", sessionID: "caller" },
        ),
      );
      expect(out["status"]).toBe("failed");
      expect(createCalls).toBe(2);
      expect(events).toContain("first-failure:s0 invalid JSON");
      expect(
        events,
        `sibling session s1 was prompted/contexted after first failure: ${events.join(" -> ")}`,
      ).not.toContain("prompt:s1");
      expect(events).not.toContain("context:s1 valid JSON");
      expect(events).toContain("remove:s1");
      expect(out["sessions"]).toEqual(["s0"]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1087 swarm_add preflights all plans before any side effect", () => {
  test("killed-member refusal in later shard leaves no member/workspace/session/bind/board/prompt", async () => {
    const projectDir = freshProjectDir("1087-killed");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "fanout killed shard" });
      addMember(run.runDir, { name: "team-2", role: "worker" });
      markMemberKilled(run.runDir, "team-2");
      const text = await callTool(
        captured,
        "swarm_add",
        { runId: run.runId, name: "team", brief: "work on shard", tasks: 2 },
        coordCtx,
      );
      expect(text).toContain("ERROR:");
      expect(text).toContain("member team-2 is killed and its name cannot be reused");
      expect(listMembers(run.runDir).map((member) => member.name).sort()).toEqual([
        "coordinator",
        "team-2",
      ]);
      expect(readBoard(run.runDir, 0)).toEqual([]);
      expect(captured.tracker.created).toEqual([]);
      expect(captured.tracker.prompts).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("bound-resume conflicting brief in later shard leaves earlier shard without side effects", async () => {
    const projectDir = freshProjectDir("1087-bound-conflict");
    const captured = setupPlugin(projectDir);
    try {
      const run = createRun(projectDir, { goal: "fanout bound conflict" });
      addMember(run.runDir, { name: "team-2", role: "worker" });
      bindMemberSession(run.runDir, "team-2", "ses_existing_team_2", "worker");
      appendBoardMessage(run.runDir, { from: "coordinator", text: "@team-2 old brief" });

      const text = await callTool(
        captured,
        "swarm_add",
        { runId: run.runId, name: "team", brief: "new brief", tasks: 2 },
        coordCtx,
      );
      expect(text).toContain("ERROR:");
      expect(text).toContain("member team-2 already exists bound to session ses_existing_team_2");
      expect(text).toContain("kill it before re-adding a replacement under a fresh name");
      expect(listMembers(run.runDir).map((member) => member.name).sort()).toEqual([
        "coordinator",
        "team-2",
      ]);
      expect(readBoard(run.runDir, 0).map((message) => message.text)).toEqual(["@team-2 old brief"]);
      expect(captured.tracker.created).toEqual([]);
      expect(captured.tracker.prompts).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1020 coordinator-authored plugin board posts update coordinator receipt", () => {
  test("swarm_title, swarm_add brief, and swarm_kill notice leave monitor_wait not stalled", async () => {
    const projectDir = freshProjectDir("1020");
    const captured = setupPlugin(projectDir);
    try {
      const probes: Array<{ kind: string; act: (runId: string, runDir: string) => Promise<string> }> = [
        {
          kind: "swarm_title",
          act: async (runId) =>
            callTool(captured, "swarm_title", { runId, title: "hello world" }, coordCtx),
        },
        {
          kind: "swarm_add",
          act: async (runId) =>
            callTool(captured, "swarm_add", { runId, name: "alice", brief: "do work" }, coordCtx),
        },
        {
          kind: "swarm_kill",
          act: async (runId, runDir) => {
            addMember(runDir, { name: "worker-z", role: "worker" });
            return callTool(captured, "swarm_kill", { runId, name: "worker-z" }, coordCtx);
          },
        },
      ];
      for (const probe of probes) {
        const run = createRun(projectDir, { goal: `receipt probe ${probe.kind}` });
        const actionText = await probe.act(run.runId, run.runDir);
        expect(actionText.startsWith("ERROR:")).toBe(false);
        const coordinator = getMember(run.runDir, "coordinator");
        expect(
          { state: coordinator.state, lastPostSeq: coordinator.lastPostSeq },
          `${probe.kind} coordinator receipt was not refreshed`,
        ).toEqual({ state: "working", lastPostSeq: 1 });

        const monitorText = await callTool(
          captured,
          "monitor_wait",
          { runId: run.runId, timeoutMs: 0 },
          coordCtx,
        );
        expect(monitorText.startsWith("ERROR:")).toBe(false);
        const monitorOut = JSON.parse(monitorText) as Record<string, unknown>;
        expect(
          monitorOut["outcome"],
          `${probe.kind} monitor_wait false-stalled: ${JSON.stringify(monitorOut)}`,
        ).not.toBe("alerted");
        expect(asRecord(monitorOut["report"])["stalled"]).toBe(false);
        expect(readBoard(run.runDir, 0)).toHaveLength(1);
      }
    } finally {
      captured.cleanup();
    }
  });
});
