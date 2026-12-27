import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

// Isolate the XDG store BEFORE dynamically importing core/plugin (mirrors
// the sibling plugin suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p1-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;
const {
  RunError,
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  markMemberKilled,
  readBoard,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p1-authz-${label}-`));
  tempDirs.push(dir);
  return dir;
}

interface WorkflowHost {
  api: Record<string, (arg?: unknown) => Promise<unknown>>;
  interrupted: string[];
  removed: string[];
  created: string[];
  pending: Map<string, () => void>;
}

function makeWorkflowHost(): WorkflowHost {
  const interrupted: string[] = [];
  const removed: string[] = [];
  const created: string[] = [];
  const pending = new Map<string, () => void>();
  let seq = 0;
  const api: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async () => {
      seq += 1;
      const id = `ses_child_${seq}`;
      created.push(id);
      return { id, agent: "worker" };
    },
    prompt: async () => ({ id: "msg" }),
    get: async (arg) => {
      const sessionID = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async () => [{ role: "assistant", content: '{"ok":true}' }],
    wait: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          pending.delete(id);
          resolve();
        };
        pending.set(id, done);
        const timer = setTimeout(done, 2000);
        const timerObj = timer as unknown as { unref?: () => void };
        if (typeof timerObj.unref === "function") timerObj.unref();
      });
      return {};
    },
    interrupt: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      interrupted.push(id);
      pending.get(id)?.();
      pending.delete(id);
      return { interrupted: true };
    },
    remove: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      removed.push(id);
      return {};
    },
  };
  return { api, interrupted, removed, created, pending };
}

interface Captured {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
}

function setupPlugin(projectDir: string, host?: WorkflowHost): Captured {
  const tools = new Map<string, ToolDefinition>();
  const ctx: PluginContext = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    tool: {
      transform: (fn) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool) => {
            tools.set(tool.name, tool);
          },
        };
        fn(editor);
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    ...(host !== undefined ? { session: host.api } : {}),
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
}

function tool(captured: Captured, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

async function callTool(
  captured: Captured,
  name: string,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  return resultText(await tool(captured, name).execute(input, ctx));
}

function expectSuccessJson(text: string): Record<string, unknown> {
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function expectError(text: string): string {
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectRunError(fn: () => unknown): InstanceType<typeof RunError> {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  return caught as InstanceType<typeof RunError>;
}

async function waitForCondition(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("#997 cross-setup workflow records and unload cleanup isolation", () => {
  test("setup B cannot read or cancel setup A workflow records", async () => {
    const root = freshProjectDir("997-read-cancel");
    const projectA = join(root, "p1");
    const projectB = join(root, "p2");
    for (const project of [projectA, projectB]) {
      const fs = await import("node:fs");
      fs.mkdirSync(project, { recursive: true });
    }
    const host = makeWorkflowHost();
    const setupA = setupPlugin(projectA, host);
    const setupB = setupPlugin(projectB);
    try {
      const done = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-secret",
            script: JSON.stringify({ steps: [{ return: { secret: "p1-only" } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const workflowIdA = String(done["workflowId"] ?? "");
      expect(workflowIdA).not.toBe("");

      // Setup B must not read project A's workflow result.
      const readByB = await callTool(
        setupB,
        "workflow_status",
        { workflowId: workflowIdA },
        { agent: "coordinator", sessionID: "ses_p2" },
      );
      expect(readByB.includes("p1-only")).toBe(false);
      expect(readByB.startsWith("ERROR:")).toBe(true);
      // Positive control: setup A still reads its own workflow.
      const readByA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: workflowIdA },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(readByA["status"]).toBe("completed");
      expect(readByA["result"]).toEqual({ secret: "p1-only" });

      // Start a still-running workflow owned by setup A.
      const running = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const runningId = String(running["workflowId"] ?? "");
      expect(runningId).not.toBe("");
      expect(await waitForCondition(() => host.created.length > 0, 1000)).toBe(true);

      const cancelByB = await callTool(
        setupB,
        "workflow_status",
        { workflowId: runningId, cancel: true },
        { agent: "coordinator", sessionID: "ses_p2_other_project" },
      );
      if (!cancelByB.startsWith("ERROR:")) {
        const payload = expectSuccessJson(cancelByB);
        expect(payload["cancelled"] ?? false).toBe(false);
      }
      expect(host.interrupted).toEqual([]);
      expect(host.removed).toEqual([]);
      const stillRunning = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningId },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(stillRunning["status"]).toBe("running");

      // Owner cancel still works.
      const cancelledByA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningId, cancel: true },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(cancelledByA["cancelled"]).toBe(true);
    } finally {
      setupB.cleanup();
      setupA.cleanup();
    }
  });

  test("setup B cleanup wipes only setup B workflow state and cancels only its own workflows", async () => {
    const root = freshProjectDir("997-cleanup");
    const projectA = join(root, "p1");
    const projectB = join(root, "p2");
    for (const project of [projectA, projectB]) {
      const fs = await import("node:fs");
      fs.mkdirSync(project, { recursive: true });
    }
    const hostA = makeWorkflowHost();
    const hostB = makeWorkflowHost();
    const setupA = setupPlugin(projectA, hostA);
    const setupB = setupPlugin(projectB, hostB);
    try {
      const doneA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-done",
            script: JSON.stringify({ steps: [{ return: { secret: "p1-only" } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const doneIdA = String(doneA["workflowId"] ?? "");
      const doneB = expectSuccessJson(
        await callTool(
          setupB,
          "workflow_run",
          {
            description: "p2-done",
            script: JSON.stringify({ steps: [{ return: { ok: true } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p2" },
        ),
      );
      expect(typeof doneB["workflowId"]).toBe("string");
      const runningA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const runningIdA = String(runningA["workflowId"] ?? "");
      const runningB = expectSuccessJson(
        await callTool(
          setupB,
          "workflow_run",
          {
            description: "p2-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p2" },
        ),
      );
      expect(typeof runningB["workflowId"]).toBe("string");
      expect(
        await waitForCondition(
          () => hostA.created.length >= 1 && hostB.created.length >= 1,
          1000,
        ),
      ).toBe(true);

      const countBefore = workflowRecordCountForTest();
      expect(countBefore).toBeGreaterThanOrEqual(4);
      setupB.cleanup();

      // Setup B's cleanup must not cancel/interrupt/remove setup A's sessions.
      expect(hostA.interrupted).toEqual([]);
      expect(hostA.removed).toEqual([]);

      // Setup A's records survive setup B cleanup; setup B's records are gone.
      const afterCleanup = await callTool(
        setupA,
        "workflow_status",
        { workflowId: doneIdA },
        { agent: "coordinator", sessionID: "ses_p1" },
      );
      const parsedAfter = expectSuccessJson(afterCleanup);
      expect(parsedAfter["status"]).toBe("completed");
      expect(parsedAfter["result"]).toEqual({ secret: "p1-only" });
      const runningAfter = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningIdA },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(runningAfter["status"]).toBe("running");
      expect(workflowRecordCountForTest()).toBe(countBefore - 2);

      // Setup A still owns its cancel semantics after setup B unloaded.
      const cancelled = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningIdA, cancel: true },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(cancelled["cancelled"]).toBe(true);
    } finally {
      setupB.cleanup();
      setupA.cleanup();
    }
  });
});

describe("#986 cross-run session binding isolation", () => {
  test("core bindMemberSession refuses a session already bound in another run (killed or live)", () => {
    const projectDir = freshProjectDir("986-core");
    const runA = createRun(projectDir, { goal: "A" });
    const runB = createRun(projectDir, { goal: "B" });
    addMember(runA.runDir, { name: "dm", role: "monitor" });
    bindMemberSession(runA.runDir, "dm", "ses_killed_mon", "monitor", { role: "monitor" });
    markMemberKilled(runA.runDir, "dm");
    addMember(runA.runDir, { name: "live", role: "worker" });
    bindMemberSession(runA.runDir, "live", "ses_live_a", "worker");
    addMember(runB.runDir, { name: "bob", role: "monitor" });
    addMember(runB.runDir, { name: "carol", role: "worker" });
    const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

    const killedError = expectRunError(() =>
      bindMemberSession(runB.runDir, "bob", "ses_killed_mon", "monitor", { role: "monitor" }),
    );
    expect(killedError.code).toBe("invalid_member");
    expect(killedError.message).toContain("already bound to another member");
    expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

    const liveError = expectRunError(() =>
      bindMemberSession(runB.runDir, "carol", "ses_live_a", "worker"),
    );
    expect(liveError.code).toBe("invalid_member");
    expect(liveError.message).toContain("already bound to another member");
    expect(getMember(runB.runDir, "carol").sessionID).toBeNull();
    expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);

    // Positive control: a fresh session still binds in run B.
    const bound = bindMemberSession(runB.runDir, "bob", "ses_fresh_b", "monitor", {
      role: "monitor",
    });
    expect(bound.sessionID).toBe("ses_fresh_b");
  });

  test("killed monitor session cannot first-touch bind run B bob, and monitor_wait posts nothing", async () => {
    const projectDir = freshProjectDir("986-killed-monitor");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "dm", role: "monitor" });
      bindMemberSession(runA.runDir, "dm", "ses_killed_mon", "monitor", { role: "monitor" });
      markMemberKilled(runA.runDir, "dm");
      addMember(runB.runDir, { name: "bob", role: "monitor" });
      const killed: ToolCallContext = { agent: "monitor", sessionID: "ses_killed_mon" };

      const waitText = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          killed,
        ),
      );
      expect(waitText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const monitorText = expectError(
        await callTool(captured, "monitor_wait", { runId: runB.runId, timeoutMs: 0 }, killed),
      );
      expect(monitorText).toContain("monitor_wait denied");
      expect(monitorText).toContain("killed");
      expect(readBoard(runB.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("killed worker session cannot first-touch bind a non-standing member in another run via board_wait/board_post", async () => {
    const projectDir = freshProjectDir("986-killed-worker");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "alice", role: "worker" });
      bindMemberSession(runA.runDir, "alice", "ses_killed_worker", "worker");
      markMemberKilled(runA.runDir, "alice");
      addMember(runB.runDir, { name: "bob", role: "worker" });
      addMember(runB.runDir, { name: "carol", role: "worker" });
      const killed: ToolCallContext = { agent: "worker", sessionID: "ses_killed_worker" };
      const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

      const waitText = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          killed,
        ),
      );
      expect(waitText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const postText = expectError(
        await callTool(
          captured,
          "board_post",
          { runId: runB.runId, from: "carol", text: "hijacked by killed worker" },
          killed,
        ),
      );
      expect(postText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "carol").sessionID).toBeNull();
      expect(readBoard(runB.runDir, 0)).toEqual([]);
      expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);
    } finally {
      captured.cleanup();
    }
  });

  test("live session bound in run A cannot first-touch bind run B standing-role or non-standing members", async () => {
    const projectDir = freshProjectDir("986-live-foreign");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "alice", role: "worker" });
      bindMemberSession(runA.runDir, "alice", "ses_live_a", "worker");
      addMember(runB.runDir, { name: "verifier-2", role: "verifier" });
      addMember(runB.runDir, { name: "bob", role: "worker" });
      const liveA: ToolCallContext = { agent: "verifier", sessionID: "ses_live_a" };
      const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

      const waitStanding = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "verifier-2", sinceSeq: 0, timeoutMs: 0 },
          liveA,
        ),
      );
      expect(waitStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "verifier-2").sessionID).toBeNull();

      const waitNonStanding = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          { agent: "worker", sessionID: "ses_live_a" },
        ),
      );
      expect(waitNonStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const postNonStanding = expectError(
        await callTool(
          captured,
          "board_post",
          { runId: runB.runId, from: "bob", text: "cross-run first-touch post" },
          { agent: "worker", sessionID: "ses_live_a" },
        ),
      );
      expect(postNonStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();
      expect(readBoard(runB.runDir, 0)).toEqual([]);
      expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);

      // Positive control: an unbound session can still first-touch bind run B.
      const bound = expectSuccessJson(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          { agent: "worker", sessionID: "ses_fresh_b" },
        ),
      );
      expect(bound["outcome"]).toBe("timeout");
      expect(getMember(runB.runDir, "bob").sessionID).toBe("ses_fresh_b");
      expect(existsSync(join(runB.runDir, "members.json"))).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});
