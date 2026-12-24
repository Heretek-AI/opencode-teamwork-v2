import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
  bindMemberSession,
  createRun,
  getMember,
  readBoard,
} from "../../src/core/index.ts";

// #657: swarm_add inside a workflow must recheck cancel/budget-scope/settle
// after session.create (and before bound-resume board/prompt), discarding a
// late-created session instead of binding/posting/prompting it. Fake-host
// patterns mirror tests/unit/p2-plugin-workflow-lifecycle.test.ts (#555/#556).
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-657-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-p2-657-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-657-proj-"));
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
  promptTexts: Map<string, string>;
  assistantForPrompt: ((sessionID: string, promptText: string) => string | undefined) | undefined;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removedSessions: new Set(),
    promptTexts: new Map(),
    assistantForPrompt: undefined,
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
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
      fakeSessionCounter += 1;
      const id = `ses_p2_657_${fakeSessionCounter}`;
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
      const reply = host.assistantForPrompt?.(sessionID, text);
      if (reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: reply }]);
      }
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
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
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
      record("interrupt", arg);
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
        data: [
          { id: "group/muse-x", providerID: "magpie", variants: [{ id: "low" }, { id: "high" }] },
          { id: "plain-1", providerID: "acme", variants: [] },
        ],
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
        const editor: ToolEditor = {
          namespace: (_ns: { name: string; description: string }) => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        };
        fn(editor);
      },
      execute: {
        before: () => {},
      },
    },
    permission: {
      hook: () => {},
    },
    session: fakeSessionApi(host),
    model: fakeModelApi(host),
  };
  return { ctx, tools };
}

function setupHost(project: string = projectDir): Captured {
  const host = newHostControl();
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

function sessionApiOf(captured: Captured): Record<string, (arg?: unknown) => Promise<unknown>> {
  return captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
}

function promptCallsFor(host: HostControl, sessionID: string): CapturedCall[] {
  return host.calls.filter(
    (call) =>
      call.api === "session" &&
      call.method === "prompt" &&
      (call.arg as Record<string, unknown>)["sessionID"] === sessionID,
  );
}

function swarmAddScript(runId: string, name: string, brief = "hello brief"): string {
  return JSON.stringify({
    steps: [
      {
        call: [
          "swarm_add",
          { runId, name, brief, model: { id: "m", providerID: "p" } },
        ],
      },
    ],
  });
}

async function waitForTerminalStatus(
  statusTool: ToolDefinition["execute"],
  workflowId: string,
  coordCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const res = await statusTool({ workflowId }, coordCtx);
    try {
      last = parseJson(res);
    } catch {
      last = {};
    }
    const status = last["status"];
    if (status === "cancelled" || status === "failed" || status === "completed") return last;
    await sleep(10);
  }
  throw new Error(`workflow never reached a terminal status: ${JSON.stringify(last)}`);
}

describe("#657 swarm_add in workflow rechecks cancel/budget after session.create", () => {
  test("#657 cancel during delayed swarm_add create: late session disposed, never bound/posted/prompted", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_657_cancel_root" };
      captured.host.assistantForPrompt = () => '"ok"';
      const run = createRun(projectDir, { goal: "p2 657 cancel" });
      const sessionApi = sessionApiOf(captured);
      const origCreate = sessionApi["create"];
      if (origCreate === undefined) throw new Error("fake create missing");
      let createAttempts = 0;
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let createdSessionID: string | null = null;
      sessionApi["create"] = async (arg?: unknown) => {
        createAttempts += 1;
        await createGate;
        const created = await origCreate(arg);
        const id = (created as Record<string, unknown>)["id"];
        createdSessionID = typeof id === "string" ? id : null;
        return created;
      };
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          {
            description: "cancel-during-swarm-add-create",
            waitMsBeforeAsync: 10,
            script: swarmAddScript(run.runId, "victim"),
          },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const workflowId = String(first["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => createAttempts === 1, 2000)).toBe(true);
      const cancelled = parseJson(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      releaseCreate();
      expect(await waitFor(() => createdSessionID !== null, 3000)).toBe(true);
      const lateID = String(createdSessionID);
      const settled = await waitFor(
        () => promptCallsFor(captured.host, lateID).length > 0 || captured.host.removedSessions.has(lateID),
        4000,
      );
      expect(settled, `late session ${lateID} was neither prompted nor removed`).toBe(true);
      await waitForTerminalStatus(statusTool, workflowId, coordCtx);
      expect(promptCallsFor(captured.host, lateID)).toHaveLength(0);
      expect(captured.host.promptTexts.has(lateID)).toBe(false);
      expect(captured.host.removedSessions.has(lateID)).toBe(true);
      expect(captured.host.sessions.has(lateID)).toBe(false);
      expect(getMember(run.runDir, "victim").sessionID).toBeNull();
      const boardTexts = readBoard(run.runDir, 0).map((m) => m.text);
      expect(boardTexts).not.toContain("@victim hello brief");
    } finally {
      captured.cleanup();
    }
  });

  test("#657 budget deadline during delayed swarm_add create: late session disposed, never bound/posted/prompted, absent from settled sessions", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_657_budget_root" };
      captured.host.assistantForPrompt = () => '"ok"';
      const run = createRun(projectDir, { goal: "p2 657 budget" });
      const sessionApi = sessionApiOf(captured);
      const origCreate = sessionApi["create"];
      if (origCreate === undefined) throw new Error("fake create missing");
      const origRemove = sessionApi["remove"];
      if (origRemove === undefined) throw new Error("fake remove missing");
      // Repro shape (#657): a fast first agent session makes settle cleanup
      // slow (its remove is delayed), widening the window where a late
      // swarm_add create resolves after BudgetExceeded/settle but before the
      // cleanup reap kills the unbound member (which would mask the bug via
      // a bind refusal). Only the swarm worker create is delayed.
      let firstCreatedID: string | null = null;
      let lateCreatedID: string | null = null;
      sessionApi["create"] = async (arg?: unknown) => {
        const agent = String((arg as Record<string, unknown>)["agent"] ?? "");
        if (agent === "worker") await sleep(300);
        const created = await origCreate(arg);
        const id = (created as Record<string, unknown>)["id"];
        if (typeof id === "string") {
          if (agent === "worker") lateCreatedID = id;
          else if (firstCreatedID === null) firstCreatedID = id;
        }
        return created;
      };
      sessionApi["remove"] = async (arg?: unknown) => {
        const sid = String((arg as Record<string, unknown>)["sessionID"] ?? "");
        if (sid === firstCreatedID) await sleep(600);
        return origRemove(arg);
      };
      const script = JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "FIRST",
              schema: { type: "string" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [
                {
                  call: [
                    "swarm_add",
                    { runId: run.runId, name: "victim", brief: "hello brief", model: { id: "m", providerID: "p" } },
                  ],
                },
              ],
            },
          },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const result = await wf({ description: "budget-during-swarm-add-create", script }, coordCtx);
      const out = parseJson(result);
      expect(out["status"]).toBe("failed");
      const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(error?.name).toBe("BudgetExceeded");
      const workflowId = String(out["workflowId"] ?? "");
      expect(await waitFor(() => lateCreatedID !== null, 3000)).toBe(true);
      const lateID = String(lateCreatedID);
      const settled = await waitFor(
        () => promptCallsFor(captured.host, lateID).length > 0 || captured.host.removedSessions.has(lateID),
        4000,
      );
      expect(settled, `late session ${lateID} was neither prompted nor removed`).toBe(true);
      await sleep(50);
      expect(promptCallsFor(captured.host, lateID)).toHaveLength(0);
      expect(captured.host.promptTexts.has(lateID)).toBe(false);
      expect(captured.host.removedSessions.has(lateID)).toBe(true);
      expect(captured.host.sessions.has(lateID)).toBe(false);
      expect(getMember(run.runDir, "victim").sessionID).toBeNull();
      const boardTexts = readBoard(run.runDir, 0).map((m) => m.text);
      expect(boardTexts).not.toContain("@victim hello brief");
      const statusAfterLate = parseJson(await statusTool({ workflowId }, coordCtx));
      const sessionsAfterLate = statusAfterLate["sessions"] as unknown[];
      expect(sessionsAfterLate).not.toContain(lateID);
    } finally {
      captured.cleanup();
    }
  });

  test("#657 bound-resume fan-out: cancel during first resume prompt stops the second resume without posting/prompting it", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_657_resume_root" };
      captured.host.assistantForPrompt = () => '"ok"';
      const run = createRun(projectDir, { goal: "p2 657 bound resume" });
      const bound1 = "ses_p2_657_bound_1";
      const bound2 = "ses_p2_657_bound_2";
      for (const [name, sessionID] of [
        ["victim-1", bound1],
        ["victim-2", bound2],
      ] as const) {
        addMember(run.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
        bindMemberSession(run.runDir, name, sessionID, "worker");
        captured.host.sessions.set(sessionID, { id: sessionID, agent: "worker" });
      }
      const sessionApi = sessionApiOf(captured);
      const origPrompt = sessionApi["prompt"];
      if (origPrompt === undefined) throw new Error("fake prompt missing");
      let firstPromptAttempts = 0;
      let releaseFirstPrompt!: () => void;
      const promptGate = new Promise<void>((resolve) => {
        releaseFirstPrompt = resolve;
      });
      sessionApi["prompt"] = async (arg?: unknown) => {
        const sid = String((arg as Record<string, unknown>)["sessionID"] ?? "");
        if (sid === bound1) {
          firstPromptAttempts += 1;
          await promptGate;
        }
        return origPrompt(arg);
      };
      const script = JSON.stringify({
        steps: [
          {
            call: [
              "swarm_add",
              {
                runId: run.runId,
                name: "victim",
                n: 2,
                brief: "hello brief",
                model: { id: "m", providerID: "p" },
              },
            ],
          },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          {
            description: "cancel-during-bound-resume",
            waitMsBeforeAsync: 10,
            script,
          },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const workflowId = String(first["workflowId"] ?? "");
      expect(await waitFor(() => firstPromptAttempts === 1, 2000)).toBe(true);
      const cancelled = parseJson(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelled["status"]).toBe("cancelled");
      releaseFirstPrompt();
      await waitForTerminalStatus(statusTool, workflowId, coordCtx);
      await sleep(50);
      expect(promptCallsFor(captured.host, bound2)).toHaveLength(0);
      expect(captured.host.promptTexts.has(bound2)).toBe(false);
      // The pre-existing bound session itself is not disposed by a resume refusal.
      expect(captured.host.removedSessions.has(bound2)).toBe(false);
      expect(captured.host.sessions.has(bound2)).toBe(true);
      const boardTexts = readBoard(run.runDir, 0).map((m) => m.text);
      expect(boardTexts).not.toContain("@victim-2 hello brief");
    } finally {
      captured.cleanup();
    }
  });

  test("#657 control: fast swarm_add create inside a workflow still binds, posts, and prompts", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_657_control_root" };
      captured.host.assistantForPrompt = () => '"ok"';
      const run = createRun(projectDir, { goal: "p2 657 control" });
      const sessionApi = sessionApiOf(captured);
      const origCreate = sessionApi["create"];
      if (origCreate === undefined) throw new Error("fake create missing");
      let createdID: string | null = null;
      sessionApi["create"] = async (arg?: unknown) => {
        const created = await origCreate(arg);
        const id = (created as Record<string, unknown>)["id"];
        createdID = typeof id === "string" ? id : null;
        return created;
      };
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const out = parseJson(
        await wf(
          { description: "fast-swarm-add-control", script: swarmAddScript(run.runId, "victim") },
          coordCtx,
        ),
      );
      expect(out["status"]).toBe("completed");
      expect(createdID).not.toBeNull();
      const sessionID = String(createdID);
      expect(promptCallsFor(captured.host, sessionID)).toHaveLength(1);
      const promptText = captured.host.promptTexts.get(sessionID) ?? "";
      expect(promptText).toContain("memberName: victim");
      expect(promptText).toContain("hello brief");
      expect(getMember(run.runDir, "victim").sessionID).toBe(sessionID);
      const boardTexts = readBoard(run.runDir, 0).map((m) => m.text);
      expect(boardTexts).toContain("@victim hello brief");
    } finally {
      captured.cleanup();
    }
  });
});
