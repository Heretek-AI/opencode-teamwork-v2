import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
} from "../../src/core/index.ts";

// Isolate the store/config before importing the plugin: most tests run with
// XDG_CONFIG_HOME pointing at an empty temp dir so ambient ~/.config never
// changes depth behavior; #558 swaps in its own temp config and restores it.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-p2-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = emptyConfigDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;

const worktreeRoot = fileURLToPath(new URL("../..", import.meta.url));
const pluginUrl = pathToFileURL(join(worktreeRoot, "src/plugin/index.ts")).href;
const coreUrl = pathToFileURL(join(worktreeRoot, "src/core/index.ts")).href;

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
      const id = `ses_p2fake_${fakeSessionCounter}`;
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
      return { data: { id: "group/muse-x", providerID: "magpie" } };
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

async function waitFor(condition: () => boolean, timeoutMs = 1200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(10);
  }
  return condition();
}

function agentScript(
  prompt: string,
  opts: Record<string, unknown> = {},
  schema: Record<string, unknown> = { type: "string" },
): string {
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt,
          schema,
          opts: { model: { id: "m", providerID: "p" }, ...opts },
        },
      },
    ],
  });
}

/**
 * A refused workflow may surface either as ERROR content (pre-record guard)
 * or as a settled failed workflow payload. It must never complete.
 */
function expectWorkflowRefused(result: ToolResult): string {
  const text = resultText(result);
  if (text.startsWith("ERROR:")) return text;
  const out = JSON.parse(text) as Record<string, unknown>;
  expect(out["status"], `workflow should fail rather than complete: ${text}`).toBe("failed");
  const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
  expect(typeof error?.message).toBe("string");
  return `${String(error?.name ?? "")}: ${String(error?.message ?? "")}`;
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

describe("#554 workflow_run opts.sessionID ownership and settle cleanup", () => {
  test("#554 foreign sessionID is refused without prompting or removing the victim", async () => {
    const captured = setupHost();
    try {
      const victim = "ses_p2_victim_foreign";
      captured.host.sessions.set(victim, { id: victim, agent: "coordinator" });
      captured.host.contexts.set(victim, [{ role: "assistant", content: '"victim-secret"' }]);
      captured.host.assistantForPrompt = () => '"stolen"';
      const result = await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "foreign-reuse",
          script: agentScript("STEAL_VICTIM_TURN", { sessionID: victim }),
        },
        { agent: "coordinator", sessionID: "ses_p2_coord_foreign" },
      );
      expectWorkflowRefused(result);
      expect(promptCallsFor(captured.host, victim)).toHaveLength(0);
      expect(captured.host.promptTexts.has(victim)).toBe(false);
      expect(captured.host.removedSessions.has(victim)).toBe(false);
      expect(captured.host.sessions.has(victim)).toBe(true);
    } finally {
      captured.cleanup();
    }
  });

  test("#554 bound member sessionID without a matching runId is refused", async () => {
    const captured = setupHost();
    try {
      const handle = createRun(projectDir, { goal: "p2 bound no runId" });
      addMember(handle.runDir, { name: "alpha", role: "worker", workspace: { mode: "inherit" } });
      const memberSession = "ses_p2_member_no_run";
      bindMemberSession(handle.runDir, "alpha", memberSession, "worker");
      captured.host.sessions.set(memberSession, { id: memberSession, agent: "worker" });
      captured.host.assistantForPrompt = () => '"member-stolen"';
      const result = await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "member-no-run-reuse",
          script: agentScript("MEMBER_NO_RUN_TURN", { sessionID: memberSession }),
        },
        { agent: "coordinator", sessionID: "ses_p2_coord_no_run" },
      );
      expectWorkflowRefused(result);
      expect(promptCallsFor(captured.host, memberSession)).toHaveLength(0);
      expect(captured.host.removedSessions.has(memberSession)).toBe(false);
      expect(captured.host.sessions.has(memberSession)).toBe(true);
    } finally {
      captured.cleanup();
    }
  });

  test("#554 caller own sessionID reuse completes and settle cleanup keeps it alive", async () => {
    const captured = setupHost();
    try {
      const selfSession = "ses_p2_caller_self";
      captured.host.sessions.set(selfSession, { id: selfSession, agent: "coordinator" });
      captured.host.assistantForPrompt = () => '"self-ok"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "self-reuse",
            script: agentScript("SELF_REUSE_TURN", { sessionID: selfSession }),
          },
          { agent: "coordinator", sessionID: selfSession },
        ),
      );
      expect(out["status"]).toBe("completed");
      expect(out["result"]).toBe("self-ok");
      expect(captured.host.promptTexts.get(selfSession) ?? "").toContain("SELF_REUSE_TURN");
      expect(captured.host.removedSessions.has(selfSession)).toBe(false);
      expect(captured.host.sessions.has(selfSession)).toBe(true);
    } finally {
      captured.cleanup();
    }
  });

  test("#554 bound member sessionID with matching runId completes and settle cleanup keeps it bound", async () => {
    const captured = setupHost();
    try {
      const handle = createRun(projectDir, { goal: "p2 bound reuse" });
      addMember(handle.runDir, { name: "beta", role: "worker", workspace: { mode: "inherit" } });
      const memberSession = "ses_p2_member_reuse";
      bindMemberSession(handle.runDir, "beta", memberSession, "worker");
      captured.host.sessions.set(memberSession, { id: memberSession, agent: "worker" });
      captured.host.assistantForPrompt = () => '"member-ok"';
      const out = parseJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "member-reuse",
            runId: handle.runId,
            script: agentScript("MEMBER_REUSE_TURN", { sessionID: memberSession }),
          },
          { agent: "coordinator", sessionID: "ses_p2_coord_reuse" },
        ),
      );
      expect(out["status"]).toBe("completed");
      expect(out["result"]).toBe("member-ok");
      expect(captured.host.promptTexts.get(memberSession) ?? "").toContain("MEMBER_REUSE_TURN");
      expect(captured.host.removedSessions.has(memberSession)).toBe(false);
      expect(captured.host.sessions.has(memberSession)).toBe(true);
      expect(getMember(handle.runDir, "beta").sessionID).toBe(memberSession);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#555 workflow cancel/unload race", () => {
  test("#555 cancel while session.create is pending: late session is never prompted and is removed", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_555_create_root" };
      captured.host.sessions.set("ses_p2_555_create_root", {
        id: "ses_p2_555_create_root",
        agent: "coordinator",
      });
      captured.host.assistantForPrompt = () => '"cancel-create-ok"';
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
      const beforeSessions = new Set(captured.host.sessions.keys());
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          {
            description: "cancel-pending-create",
            waitMsBeforeAsync: 10,
            script: agentScript("CANCEL_CREATE_PROMPT"),
          },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const workflowId = String(first["workflowId"] ?? "");
      expect(await waitFor(() => createAttempts === 1, 1000)).toBe(true);
      const cancelled = parseJson(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      releaseCreate();
      expect(await waitFor(() => createdSessionID !== null, 1000)).toBe(true);
      const createdID = String(createdSessionID);
      expect(
        await waitFor(
          () => captured.host.removedSessions.has(createdID) && !captured.host.sessions.has(createdID),
          1200,
        ),
      ).toBe(true);
      expect(promptCallsFor(captured.host, createdID)).toHaveLength(0);
      expect(captured.host.promptTexts.has(createdID)).toBe(false);
      const leaked = [...captured.host.sessions.keys()].filter((id) => !beforeSessions.has(id));
      expect(leaked).toEqual([]);
      const later = parseJson(await statusTool({ workflowId }, coordCtx));
      expect(later["status"]).toBe("cancelled");
    } finally {
      captured.cleanup();
    }
  });

  test("#555 cancel during a long sleep promptly removes the tracked child", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_555_sleep_cancel_root" };
      captured.host.assistantForPrompt = () => '"sleep-cancel-ok"';
      const script = JSON.stringify({
        steps: [
          { agent: { prompt: "SLEEP_CANCEL_CHILD", schema: { type: "string" }, opts: { model: { id: "m", providerID: "p" } } } },
          { sleep: 60_000 },
          { log: "after-sleep" },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          { description: "cancel-sleep", waitMsBeforeAsync: 10, script },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const child = String((first["sessions"] as unknown[])[0] ?? "");
      expect(child).not.toBe("");
      const contextCalled = (): boolean =>
        captured.host.calls.some(
          (call) =>
            call.api === "session" &&
            call.method === "context" &&
            (call.arg as Record<string, unknown>)["sessionID"] === child,
        );
      expect(await waitFor(contextCalled, 1000)).toBe(true);
      await sleep(30);
      const cancelled = parseJson(
        await statusTool({ workflowId: String(first["workflowId"] ?? ""), cancel: true }, coordCtx),
      );
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      const removedPromptly = await waitFor(
        () => captured.host.removedSessions.has(child) && !captured.host.sessions.has(child),
        1200,
      );
      expect(removedPromptly).toBe(true);
      const later = parseJson(
        await statusTool({ workflowId: String(first["workflowId"] ?? "") }, coordCtx),
      );
      expect(later["status"]).toBe("cancelled");
    } finally {
      captured.cleanup();
    }
  });

  test("#555 plugin unload during a long sleep clears records and promptly removes the child", async () => {
    const captured = setupHost();
    let cleanupCalled = false;
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_555_sleep_unload_root" };
      captured.host.assistantForPrompt = () => '"sleep-unload-ok"';
      const script = JSON.stringify({
        steps: [
          { agent: { prompt: "SLEEP_UNLOAD_CHILD", schema: { type: "string" }, opts: { model: { id: "m", providerID: "p" } } } },
          { sleep: 60_000 },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const first = parseJson(
        await wf(
          { description: "unload-sleep", waitMsBeforeAsync: 10, script },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const child = String((first["sessions"] as unknown[])[0] ?? "");
      expect(child).not.toBe("");
      const contextCalled = (): boolean =>
        captured.host.calls.some(
          (call) =>
            call.api === "session" &&
            call.method === "context" &&
            (call.arg as Record<string, unknown>)["sessionID"] === child,
        );
      expect(await waitFor(contextCalled, 1000)).toBe(true);
      await sleep(30);
      expect(captured.host.sessions.has(child)).toBe(true);
      const recordsBeforeCleanup = workflowRecordCountForTest();
      expect(recordsBeforeCleanup).toBeGreaterThanOrEqual(1);
      captured.cleanup();
      cleanupCalled = true;
      // #997: cleanup releases only this setup's state (other live setups'
      // records, if any, are untouched), so the count drops by this setup's one record.
      expect(workflowRecordCountForTest()).toBe(recordsBeforeCleanup - 1);
      const removedPromptly = await waitFor(
        () => captured.host.removedSessions.has(child) && !captured.host.sessions.has(child),
        1200,
      );
      expect(removedPromptly).toBe(true);
    } finally {
      if (!cleanupCalled) captured.cleanup();
    }
  });

  test("#555 cancel while prompt is pending: no wait/context after cancel and child is removed", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_555_prompt_root" };
      captured.host.assistantForPrompt = () => '"cancel-prompt-ok"';
      const sessionApi = sessionApiOf(captured);
      const origPrompt = sessionApi["prompt"];
      if (origPrompt === undefined) throw new Error("fake prompt missing");
      let promptAttempts = 0;
      let releasePrompt!: () => void;
      const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      sessionApi["prompt"] = async (arg?: unknown) => {
        promptAttempts += 1;
        await promptGate;
        return origPrompt(arg);
      };
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const first = parseJson(
        await wf(
          {
            description: "cancel-prompt",
            waitMsBeforeAsync: 10,
            script: agentScript("CANCEL_PROMPT_CHILD"),
          },
          coordCtx,
        ),
      );
      expect(first["status"]).toBe("running");
      const child = String((first["sessions"] as unknown[])[0] ?? "");
      expect(child).not.toBe("");
      expect(await waitFor(() => promptAttempts === 1, 1000)).toBe(true);
      const cancelled = parseJson(
        await statusTool({ workflowId: String(first["workflowId"] ?? ""), cancel: true }, coordCtx),
      );
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      releasePrompt();
      expect(
        await waitFor(
          () => captured.host.removedSessions.has(child) && !captured.host.sessions.has(child),
          1200,
        ),
      ).toBe(true);
      const waitsForChild = captured.host.calls.filter(
        (call) =>
          call.api === "session" &&
          call.method === "wait" &&
          (call.arg as Record<string, unknown>)["sessionID"] === child,
      );
      const contextsForChild = captured.host.calls.filter(
        (call) =>
          call.api === "session" &&
          call.method === "context" &&
          (call.arg as Record<string, unknown>)["sessionID"] === child,
      );
      expect(waitsForChild).toHaveLength(0);
      expect(contextsForChild).toHaveLength(0);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#556 with_budget deadline race", () => {
  test("#556 late session.create after budget deadline is removed and never enters settled status", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_556_root" };
      captured.host.assistantForPrompt = () => '"late-ok"';
      const sessionApi = sessionApiOf(captured);
      const origCreate = sessionApi["create"];
      if (origCreate === undefined) throw new Error("fake create missing");
      let lateCreatedId: string | null = null;
      sessionApi["create"] = async (arg?: unknown) => {
        await sleep(300);
        const created = await origCreate(arg);
        const id = (created as Record<string, unknown>)["id"];
        lateCreatedId = typeof id === "string" ? id : null;
        return created;
      };
      const script = JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.05 },
              steps: [
                {
                  agent: {
                    prompt: "LATE_CREATE_CHILD",
                    schema: { type: "string" },
                    opts: { model: { id: "m", providerID: "p" } },
                  },
                },
              ],
            },
          },
        ],
      });
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const started = Date.now();
      const result = await wf({ description: "budget-create-orphan", script }, coordCtx);
      const elapsed = Date.now() - started;
      const out = parseJson(result);
      expect(elapsed).toBeLessThan(1500);
      expect(out["status"]).toBe("failed");
      const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(error?.name).toBe("BudgetExceeded");
      expect(String(error?.message ?? "")).toContain("budget");
      const workflowId = String(out["workflowId"] ?? "");
      const sessionsAfterSettle = parseJson(await statusTool({ workflowId }, coordCtx))["sessions"];
      expect(Array.isArray(sessionsAfterSettle)).toBe(true);
      const settledSessions = [...(sessionsAfterSettle as unknown[])];
      expect(settledSessions).toEqual([]);
      expect(await waitFor(() => lateCreatedId !== null, 1500)).toBe(true);
      const lateID = String(lateCreatedId);
      await sleep(50);
      const statusAfterLate = parseJson(await statusTool({ workflowId }, coordCtx));
      const sessionsAfterLate = statusAfterLate["sessions"] as unknown[];
      expect(sessionsAfterLate).not.toContain(lateID);
      expect(sessionsAfterLate).toEqual(settledSessions);
      expect(promptCallsFor(captured.host, lateID)).toHaveLength(0);
      expect(captured.host.promptTexts.has(lateID)).toBe(false);
      const removed = await waitFor(
        () => captured.host.removedSessions.has(lateID) && !captured.host.sessions.has(lateID),
        1200,
      );
      expect(removed).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#557 cross-process workflow depth persistence", () => {
  test("#557 depth-2 workflow child spawn stays denied in a fresh process", () => {
    const root = mkdtempSync(join(tmpdir(), "teamwork-p2-depth-"));
    try {
      const project = join(root, "proj");
      const xdg = join(root, "xdg");
      const emptyConfig = join(root, "empty-config");
      const stateFile = join(root, "state.json");
      const probePath = join(root, "probe.ts");
      mkdirSync(project, { recursive: true });
      mkdirSync(xdg, { recursive: true });
      mkdirSync(emptyConfig, { recursive: true });
      const probeSource = `
import { readFileSync, writeFileSync } from "node:fs";
import plugin from ${JSON.stringify(pluginUrl)};
import { createRun } from ${JSON.stringify(coreUrl)};

const mode = process.argv[2];
const project = process.env["REPRO_PROJECT"] ?? "";
const stateFile = process.env["REPRO_STATE_FILE"] ?? "";

function makeHost() {
  const calls = [];
  const removed = [];
  const prompts = [];
  const sessions = new Map();
  let n = 0;
  return {
    calls,
    removed,
    prompts,
    sessions,
    session: {
      create: async (arg) => {
        calls.push({ api: "session", method: "create", arg });
        n += 1;
        const id = "ses_depth_" + process.pid + "_" + n;
        sessions.set(id, { id, agent: arg && arg.agent });
        return { id, agent: arg && arg.agent, location: arg && arg.location };
      },
      prompt: async (arg) => {
        calls.push({ api: "session", method: "prompt", arg });
        const sid = String((arg && arg.sessionID) ?? "");
        prompts.push({ sessionID: sid, text: String((arg && arg.text) ?? "") });
        return { id: "msg_" + sid, sessionID: sid };
      },
      get: async (arg) => {
        const sid = String((arg && arg.sessionID) ?? "");
        return {
          id: sid,
          agent: "coordinator",
          model: { id: "m", providerID: "p" },
          tokens: { input: 1, output: 1, reasoning: 0 },
          outcome: "succeeded",
          time: { idle: 1 },
        };
      },
      context: async (arg) => {
        calls.push({ api: "session", method: "context", arg });
        return [{ role: "assistant", type: "assistant", content: '"ok"' }];
      },
      wait: async (arg) => {
        calls.push({ api: "session", method: "wait", arg });
        return {};
      },
      interrupt: async (arg) => {
        calls.push({ api: "session", method: "interrupt", arg });
        return { interrupted: true };
      },
      remove: async (arg) => {
        calls.push({ api: "session", method: "remove", arg });
        const sid = String((arg && arg.sessionID) ?? "");
        removed.push(sid);
        sessions.delete(sid);
        return {};
      },
      switchModel: async (arg) => {
        calls.push({ api: "session", method: "switchModel", arg });
        return {};
      },
    },
    model: {
      list: async (arg) => {
        calls.push({ api: "model", method: "list", arg });
        return { data: [{ id: "m", providerID: "p", variants: [] }] };
      },
      default: async (arg) => {
        calls.push({ api: "model", method: "default", arg });
        return { data: { id: "m", providerID: "p" } };
      },
    },
  };
}

function setup(projectDir) {
  const host = makeHost();
  const tools = [];
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => tools.push(tool),
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session: host.session,
    model: host.model,
  };
  plugin.setup(ctx);
  const byName = (name) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error("missing tool " + name);
    return tool;
  };
  return { host, byName };
}

function textOf(result) {
  return (result.content ?? []).map((item) => item.text ?? "").join("\\n");
}

const script = JSON.stringify({
  steps: [
    {
      agent: {
        prompt: "depth child task",
        schema: { type: "string" },
        opts: { model: { id: "m", providerID: "p" } },
      },
    },
  ],
});

async function runWf(byName, input, callCtx) {
  return textOf(await byName("workflow_run").execute(input, callCtx));
}

if (mode === "phase1") {
  const run = createRun(project, { runId: "run-p2-depth", goal: "depth persistence" });
  const { host, byName } = setup(project);
  const out1 = JSON.parse(
    await runWf(byName, { description: "d1", script, runId: run.runId }, { agent: "coordinator", sessionID: "ses_depth_root" }),
  );
  const child1 = String((out1.sessions ?? [])[0] ?? "");
  const out2 = JSON.parse(
    await runWf(byName, { description: "d2", script, runId: run.runId }, { agent: "coordinator", sessionID: child1 }),
  );
  const child2 = String((out2.sessions ?? [])[0] ?? "");
  const out3Text = await runWf(
    byName,
    { description: "d3", script, runId: run.runId },
    { agent: "coordinator", sessionID: child2 },
  );
  const creates = host.calls.filter((call) => call.api === "session" && call.method === "create").length;
  writeFileSync(stateFile, JSON.stringify({ runId: run.runId, child1, child2 }));
  console.log(
    "P2_RESULT:" +
      JSON.stringify({
        out1Status: out1.status,
        out2Status: out2.status,
        child1,
        child2,
        out3Text,
        creates,
      }),
  );
  process.exit(0);
} else if (mode === "phase2") {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const { host, byName } = setup(project);
  const outText = await runWf(
    byName,
    { description: "d3-fresh", script, runId: state.runId },
    { agent: "coordinator", sessionID: state.child2 },
  );
  const creates = host.calls.filter((call) => call.api === "session" && call.method === "create").length;
  console.log("P2_RESULT:" + JSON.stringify({ outText, creates }));
  process.exit(0);
} else {
  throw new Error("unknown mode " + String(mode));
}
`;
      writeFileSync(probePath, probeSource, "utf8");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        XDG_DATA_HOME: xdg,
        XDG_CONFIG_HOME: emptyConfig,
        REPRO_PROJECT: project,
        REPRO_STATE_FILE: stateFile,
      };
      const runPhase = (mode: "phase1" | "phase2"): Record<string, unknown> => {
        const result = spawnSync(process.execPath, [probePath, mode], {
          cwd: worktreeRoot,
          env,
          encoding: "utf8",
          timeout: 20_000,
        });
        if (result.error !== undefined) throw result.error;
        expect(result.status, `depth probe ${mode} failed: ${result.stderr}`).toBe(0);
        const combined = `${result.stdout}\n${result.stderr}`;
        const line = combined
          .split("\n")
          .reverse()
          .find((entry) => entry.startsWith("P2_RESULT:"));
        if (line === undefined) {
          throw new Error(`missing P2_RESULT from ${mode}: stdout=${result.stdout} stderr=${result.stderr}`);
        }
        return JSON.parse(line.slice("P2_RESULT:".length)) as Record<string, unknown>;
      };
      const phase1 = runPhase("phase1");
      expect(phase1["out1Status"]).toBe("completed");
      expect(phase1["out2Status"]).toBe("completed");
      expect(String(phase1["child1"] ?? "")).not.toBe("");
      expect(String(phase1["child2"] ?? "")).not.toBe("");
      const out3Text = String(phase1["out3Text"] ?? "");
      expect(out3Text.startsWith("ERROR:")).toBe(true);
      expect(out3Text).toContain("spawn denied");
      expect(out3Text).toContain("depth");
      expect(phase1["creates"]).toBe(2);

      const phase2 = runPhase("phase2");
      const phase2Text = String(phase2["outText"] ?? "");
      expect(phase2Text.startsWith("ERROR:")).toBe(true);
      expect(phase2Text).toContain("spawn denied");
      expect(phase2Text).toContain("depth");
      expect(phase2["creates"]).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#558 config-gated depth budget", () => {
  function writeGlobalConfig(root: string, subagentDepth: number): void {
    mkdirSync(join(root, "opencode"), { recursive: true });
    writeFileSync(
      join(root, "opencode", "opencode.json"),
      `${JSON.stringify({ experimental: { todo: true, subagent_depth: subagentDepth } })}\n`,
      "utf8",
    );
  }

  test("#558 experimental.subagent_depth:1 denies depth-1 spawn and names configured budget 1", async () => {
    const previousConfig = process.env["XDG_CONFIG_HOME"];
    const cfgRoot = mkdtempSync(join(tmpdir(), "teamwork-p2-cfg1-"));
    const captured = setupHost();
    try {
      writeGlobalConfig(cfgRoot, 1);
      process.env["XDG_CONFIG_HOME"] = cfgRoot;
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_cfg1_root" };
      const run = createRun(projectDir, { goal: "p2 cfg depth 1" });
      captured.host.assistantForPrompt = () => '"cfg1-ok"';
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const out1 = parseJson(
        await wf(
          { description: "cfg1-d1", runId: run.runId, script: agentScript("CFG1 child 1") },
          coordCtx,
        ),
      );
      expect(out1["status"]).toBe("completed");
      const child1 = String((out1["sessions"] as unknown[])[0] ?? "");
      expect(child1).not.toBe("");
      const createsAfterFirst = captured.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      ).length;
      expect(createsAfterFirst).toBe(1);
      const deniedResult = await wf(
        { description: "cfg1-d2", runId: run.runId, script: agentScript("CFG1 child 2") },
        { agent: "coordinator", sessionID: child1 },
      );
      const deniedText = resultText(deniedResult);
      expect(deniedText.startsWith("ERROR:")).toBe(true);
      expect(deniedText).toContain("spawn denied");
      expect(deniedText).toMatch(/budget[^0-9]*1\b/);
      expect(deniedText).not.toMatch(/budget[^0-9]*2\b/);
      const createsAfterDenied = captured.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      ).length;
      expect(createsAfterDenied).toBe(1);
    } finally {
      captured.cleanup();
      if (previousConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = previousConfig;
      rmSync(cfgRoot, { recursive: true, force: true });
    }
  });

  test("#558 experimental.subagent_depth:3 allows a depth-2 child to spawn one more level", async () => {
    const previousConfig = process.env["XDG_CONFIG_HOME"];
    const cfgRoot = mkdtempSync(join(tmpdir(), "teamwork-p2-cfg3-"));
    const captured = setupHost();
    try {
      writeGlobalConfig(cfgRoot, 3);
      process.env["XDG_CONFIG_HOME"] = cfgRoot;
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_cfg3_root" };
      const run = createRun(projectDir, { goal: "p2 cfg depth 3" });
      captured.host.assistantForPrompt = () => '"cfg3-ok"';
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const out1 = parseJson(
        await wf(
          { description: "cfg3-d1", runId: run.runId, script: agentScript("CFG3 child 1") },
          coordCtx,
        ),
      );
      expect(out1["status"]).toBe("completed");
      const d1 = String((out1["sessions"] as unknown[])[0] ?? "");
      expect(d1).not.toBe("");
      const out2 = parseJson(
        await wf(
          { description: "cfg3-d2", runId: run.runId, script: agentScript("CFG3 child 2") },
          { agent: "coordinator", sessionID: d1 },
        ),
      );
      expect(out2["status"]).toBe("completed");
      const d2 = String((out2["sessions"] as unknown[])[0] ?? "");
      expect(d2).not.toBe("");
      // Spawn from the depth-2 child creates depth 3: default budget 2
      // denies it (2 >= 2), configured budget 3 allows it (2 < 3).
      const thirdResult = await wf(
        { description: "cfg3-d3", runId: run.runId, script: agentScript("CFG3 child 3") },
        { agent: "coordinator", sessionID: d2 },
      );
      const thirdText = resultText(thirdResult);
      expect(
        thirdText.startsWith("ERROR:"),
        `subagent_depth=3 should allow depth-2 child spawn, got: ${thirdText}`,
      ).toBe(false);
      const out3 = JSON.parse(thirdText) as Record<string, unknown>;
      expect(out3["status"]).toBe("completed");
      const d3 = String((out3["sessions"] as unknown[])[0] ?? "");
      expect(d3).not.toBe("");
      const createsAfterD3 = captured.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      ).length;
      expect(createsAfterD3).toBe(3);
      // Boundary: depth 3 at configured budget 3 is denied and names budget 3.
      const deniedText = resultText(
        await wf(
          { description: "cfg3-d4", runId: run.runId, script: agentScript("CFG3 child 4") },
          { agent: "coordinator", sessionID: d3 },
        ),
      );
      expect(deniedText.startsWith("ERROR:")).toBe(true);
      expect(deniedText).toContain("spawn denied");
      expect(deniedText).toMatch(/budget[^0-9]*3\b/);
      const createsFinal = captured.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      ).length;
      expect(createsFinal).toBe(3);
    } finally {
      captured.cleanup();
      if (previousConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = previousConfig;
      rmSync(cfgRoot, { recursive: true, force: true });
    }
  });
});

describe("#559 cleanup failure durability", () => {
  test("#559 transient session.remove failure is retried and removes the child", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_559_transient_root" };
      captured.host.assistantForPrompt = () => '"transient-ok"';
      const sessionApi = sessionApiOf(captured);
      const origRemove = sessionApi["remove"];
      if (origRemove === undefined) throw new Error("fake remove missing");
      let removeAttempts = 0;
      sessionApi["remove"] = async (arg?: unknown) => {
        removeAttempts += 1;
        if (removeAttempts === 1) throw new Error("transient remove failure");
        return origRemove(arg);
      };
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const out = parseJson(
        await wf({ description: "transient-orphan", script: agentScript("TRANSIENT_CHILD") }, coordCtx),
      );
      expect(out["status"]).toBe("completed");
      const child = String((out["sessions"] as unknown[])[0] ?? "");
      expect(child).not.toBe("");
      const workflowId = String(out["workflowId"] ?? "");
      if (captured.host.sessions.has(child)) {
        const retryText = resultText(await statusTool({ workflowId, cancel: true }, coordCtx));
        expect(retryText.startsWith("ERROR:"), `workflow_status cancel retry errored: ${retryText}`).toBe(false);
      }
      const removed = await waitFor(
        () => captured.host.removedSessions.has(child) && !captured.host.sessions.has(child),
        1200,
      );
      expect(removed).toBe(true);
      expect(removeAttempts).toBeGreaterThanOrEqual(2);
    } finally {
      captured.cleanup();
    }
  });

  test("#559 persistent session.remove failure retries on cancel:true, logs, and retries on unload", async () => {
    const captured = setupHost();
    let unloaded = false;
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_559_persistent_root" };
      captured.host.assistantForPrompt = () => '"persistent-ok"';
      const sessionApi = sessionApiOf(captured);
      let removeAttempts = 0;
      sessionApi["remove"] = async () => {
        removeAttempts += 1;
        throw new Error("persistent remove failure");
      };
      const wf = toolByName(captured.tools, "workflow_run").execute;
      const statusTool = toolByName(captured.tools, "workflow_status").execute;
      const out = parseJson(
        await wf({ description: "persistent-orphan", script: agentScript("PERSISTENT_CHILD") }, coordCtx),
      );
      expect(out["status"]).toBe("completed");
      const child = String((out["sessions"] as unknown[])[0] ?? "");
      expect(child).not.toBe("");
      const workflowId = String(out["workflowId"] ?? "");
      expect(removeAttempts).toBeGreaterThanOrEqual(1);
      const attemptsBeforeCancel = removeAttempts;
      const cancelText = resultText(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelText.startsWith("ERROR:"), `workflow_status cancel retry errored: ${cancelText}`).toBe(false);
      const retriedOnCancel = await waitFor(() => removeAttempts > attemptsBeforeCancel, 1200);
      expect(retriedOnCancel).toBe(true);
      const cancelPayload = JSON.parse(cancelText) as Record<string, unknown>;
      const cancelLogs = Array.isArray(cancelPayload["logs"])
        ? (cancelPayload["logs"] as unknown[]).map((entry) => String(entry)).join("\n")
        : "";
      expect(cancelLogs).toContain("persistent remove failure");
      expect(captured.host.sessions.has(child)).toBe(true);
      const attemptsBeforeUnload = removeAttempts;
      const notes = captured.cleanup();
      unloaded = true;
      expect(Array.isArray(notes)).toBe(true);
      const retriedOnUnload = await waitFor(() => removeAttempts > attemptsBeforeUnload, 1200);
      expect(retriedOnUnload).toBe(true);
    } finally {
      if (!unloaded) captured.cleanup();
    }
  });
});
