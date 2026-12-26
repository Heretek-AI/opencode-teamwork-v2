import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

// 2026-12-26 P3 plugin workflow/monitor findings:
// #879 monitor_wait ignores owning workflow cancellation/budget-scope expiry
// #880 wfCallTool hostError catch downgrades budget text to WorkflowError
// #881 nested workflow parent cleanup double-removes child-created sessions
// #882 retryPendingSessionRemovals silently ignores corrupt runs
//
// Isolate the XDG store/config BEFORE dynamically importing core and plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1226-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-p3-1226-config-"));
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
  listPendingSessionRemovals,
  loadWorkflowSessionDepths,
  readBoard,
  recordPendingSessionRemoval,
  saveWorkflowSessionDepths,
} = core;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p3-1226-${label}-`));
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

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function errorOf(out: Record<string, unknown>): { name: string; message: string; denied?: unknown } {
  const error = asRecord(out["error"]);
  return {
    name: String(error["name"] ?? ""),
    message: String(error["message"] ?? ""),
    denied: error["denied"],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(10);
  }
  return condition();
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface Fixture {
  projectDir: string;
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
  warnings: string[];
  calls: Array<{ api: "session" | "model"; method: string; arg: unknown }>;
  session: Record<string, HostFn>;
  model: Record<string, HostFn>;
  live: Set<string>;
}

let fakeSessionCounter = 0;

function setupFixture(
  projectDir: string = freshProjectDir("proj"),
  sessionOverrides: Record<string, HostFn> = {},
): Fixture {
  const tools: ToolDefinition[] = [];
  const warnings: string[] = [];
  const calls: Array<{ api: "session" | "model"; method: string; arg: unknown }> = [];
  const live = new Set<string>();
  const session: Record<string, HostFn> = {
    create: async (arg?: unknown) => {
      const input = asRecord(arg);
      fakeSessionCounter += 1;
      const id = `ses_p3_1226_${fakeSessionCounter}`;
      live.add(id);
      calls.push({ api: "session", method: "create", arg });
      return { id, agent: input["agent"] };
    },
    prompt: async (arg?: unknown) => {
      const input = asRecord(arg);
      calls.push({ api: "session", method: "prompt", arg });
      return { id: `msg_${String(input["sessionID"] ?? "")}` };
    },
    wait: async (arg?: unknown) => {
      calls.push({ api: "session", method: "wait", arg });
      return {};
    },
    get: async (arg?: unknown) => {
      const input = asRecord(arg);
      calls.push({ api: "session", method: "get", arg });
      return {
        id: String(input["sessionID"] ?? ""),
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 10, output: 5, reasoning: 2 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      calls.push({ api: "session", method: "context", arg });
      return [{ role: "assistant", type: "assistant", text: '{"ok":true}' }];
    },
    interrupt: async (arg?: unknown) => {
      calls.push({ api: "session", method: "interrupt", arg });
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      calls.push({ api: "session", method: "remove", arg });
      live.delete(sessionID);
      return {};
    },
    switchModel: async () => ({}),
  };
  for (const [method, impl] of Object.entries(sessionOverrides)) {
    session[method] = impl;
  }
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: {
      info: () => {},
      warn: (message: string) => {
        warnings.push(message);
      },
      error: (message: string) => {
        warnings.push(message);
      },
      debug: () => {},
    },
  };
  const cleanup = plugin.setup(ctx);
  return { projectDir, tools, cleanup, warnings, calls, session, model, live };
}

describe("#879 monitor_wait aborts on owning workflow cancellation / budget-scope expiry", () => {
  test("cancel during in-workflow call_tool monitor_wait posts no [quota]/[stall] alerts after cancel", async () => {
    const projectDir = freshProjectDir("879-cancel");
    const fixture = setupFixture(projectDir);
    try {
      const run = createRun(projectDir, { goal: "p3-879-cancel-monitor-wait" });
      addMember(run.runDir, { name: "worker-a", role: "worker", quotaRemaining: 50 });
      bindMemberSession(run.runDir, "worker-a", "ses_879_worker", "worker");
      appendBoardMessage(run.runDir, { from: "coordinator", text: "@worker-a work" });
      const memberStateBefore = getMember(run.runDir, "worker-a").state;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let getStarted = false;
      fixture.session["get"] = async () => {
        getStarted = true;
        await gate;
        return { outcome: "succeeded", tokens: { input: 100, output: 0, total: 100 } };
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_879_coord" };
      const wf = toolByName(fixture.tools, "workflow_run").execute;
      const statusTool = toolByName(fixture.tools, "workflow_status").execute;
      const launch = parseJson(
        await wf(
          {
            description: "879 cancel during monitor_wait",
            runId: run.runId,
            waitMsBeforeAsync: 80,
            script: JSON.stringify({
              steps: [{ call: ["monitor_wait", { runId: run.runId, timeoutMs: 2000 }] }],
            }),
          },
          coordCtx,
        ),
      );
      expect(launch["status"]).toBe("running");
      const workflowId = String(launch["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => getStarted, 1500)).toBe(true);
      const cancelled = parseJson(await statusTool({ workflowId, cancel: true }, coordCtx));
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      release();
      await sleep(150);
      const board = readBoard(run.runDir, 0);
      expect(
        board.map((message) => message.text),
        `post-cancel board must not contain monitor alerts: ${JSON.stringify(board)}`,
      ).toEqual(["@worker-a work"]);
      expect(board.some((message) => message.from === "monitor")).toBe(false);
      expect(getMember(run.runDir, "worker-a").state).toBe(memberStateBefore);
    } finally {
      fixture.cleanup();
    }
  }, 10_000);

  test("with_budget deadline expiry during monitor_wait scan fails BudgetExceeded and posts no alerts after release", async () => {
    const projectDir = freshProjectDir("879-budget");
    const fixture = setupFixture(projectDir);
    try {
      const run = createRun(projectDir, { goal: "p3-879-budget-monitor-wait" });
      addMember(run.runDir, { name: "worker-a", role: "worker", quotaRemaining: 50 });
      bindMemberSession(run.runDir, "worker-a", "ses_879_budget_worker", "worker");
      appendBoardMessage(run.runDir, { from: "coordinator", text: "@worker-a work" });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let getStarted = false;
      fixture.session["get"] = async () => {
        getStarted = true;
        await gate;
        return { outcome: "succeeded", tokens: { input: 100, output: 0, total: 100 } };
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_879_budget_coord" };
      const wf = toolByName(fixture.tools, "workflow_run").execute;
      const statusTool = toolByName(fixture.tools, "workflow_status").execute;
      const launch = parseJson(
        await wf(
          {
            description: "879 budget expiry during monitor_wait",
            runId: run.runId,
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [
                {
                  budget: {
                    limits: { max_seconds: 0.05 },
                    steps: [{ call: ["monitor_wait", { runId: run.runId, timeoutMs: 2000 }] }],
                  },
                },
              ],
            }),
          },
          coordCtx,
        ),
      );
      const workflowId = String(launch["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      expect(await waitFor(() => getStarted, 1500)).toBe(true);
      let finalPayload: Record<string, unknown> = {};
      const statusDeadline = Date.now() + 1500;
      while (Date.now() < statusDeadline && finalPayload["status"] !== "failed") {
        await sleep(10);
        const current = parseJson(await statusTool({ workflowId }, coordCtx));
        if (current["status"] === "failed") finalPayload = current;
      }
      expect(finalPayload["status"], `workflow did not fail via budget deadline: ${JSON.stringify(finalPayload)}`).toBe(
        "failed",
      );
      const error = errorOf(finalPayload);
      expect(error.name).toBe("BudgetExceeded");
      expect(error.message).toContain("max_seconds");
      release();
      await sleep(150);
      const board = readBoard(run.runDir, 0);
      expect(board.map((message) => message.text)).toEqual(["@worker-a work"]);
      expect(board.some((message) => message.from === "monitor")).toBe(false);
    } finally {
      fixture.cleanup();
    }
  }, 10_000);

  test("control: live in-workflow call_tool monitor_wait still posts [quota] and [stall] alerts", async () => {
    const projectDir = freshProjectDir("879-control");
    const fixture = setupFixture(projectDir);
    try {
      const run = createRun(projectDir, { goal: "p3-879-normal-monitor-wait" });
      addMember(run.runDir, { name: "worker-a", role: "worker", quotaRemaining: 50 });
      bindMemberSession(run.runDir, "worker-a", "ses_879_normal_worker", "worker");
      appendBoardMessage(run.runDir, { from: "coordinator", text: "@worker-a work" });
      fixture.session["get"] = async () => ({
        outcome: "succeeded",
        tokens: { input: 100, output: 0, total: 100 },
      });
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_879_normal_coord" };
      const out = parseJson(
        await toolByName(fixture.tools, "workflow_run").execute(
          {
            description: "879 normal monitor_wait inside workflow",
            runId: run.runId,
            script: JSON.stringify({
              steps: [{ call: ["monitor_wait", { runId: run.runId, timeoutMs: 500 }] }],
            }),
          },
          coordCtx,
        ),
      );
      expect(out["status"], `expected completed: ${JSON.stringify(out)}`).toBe("completed");
      const board = readBoard(run.runDir, 0);
      expect(board.some((message) => message.from === "monitor" && message.text.includes("[quota]"))).toBe(
        true,
      );
      expect(board.some((message) => message.from === "monitor" && message.text.includes("[stall]"))).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  }, 10_000);
});

describe("#880 wfCallTool preserves typed BudgetExceeded for host tool.call rejections", () => {
  test("host tool.call Error containing 'workflow budget exceeded' fails outer workflow as BudgetExceeded", async () => {
    const projectDir = freshProjectDir("880-budget");
    const fixture = setupFixture(projectDir);
    try {
      const run = createRun(projectDir, { goal: "p3-880-host-error-budget" });
      const out = parseJson(
        await toolByName(fixture.tools, "workflow_run").execute(
          {
            description: "880 host error budget typing",
            runId: run.runId,
            script: JSON.stringify({
              steps: [{ call: ["workflow_run", { description: "inner" }] }],
            }),
          },
          {
            agent: "coordinator",
            sessionID: "ses_880_coord",
            tool: {
              async call() {
                throw new Error("workflow budget exceeded: max_tokens=10 exceeded (used 20)");
              },
            },
          } as ToolCallContext,
        ),
      );
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error.name).toBe("BudgetExceeded");
      expect(error.message).toContain("via host tool.call (not re-executed)");
      expect(error.message).toContain("workflow budget exceeded: max_tokens=10 exceeded (used 20)");
    } finally {
      fixture.cleanup();
    }
  });

  test("controls: generic host error stays WorkflowError and policy denial stays ToolDeniedError", async () => {
    const projectDir = freshProjectDir("880-controls");
    const fixture = setupFixture(projectDir);
    try {
      const run = createRun(projectDir, { goal: "p3-880-host-error-controls" });
      const wf = toolByName(fixture.tools, "workflow_run").execute;
      const script = JSON.stringify({
        steps: [{ call: ["workflow_run", { description: "inner" }] }],
      });
      const generic = parseJson(
        await wf(
          { description: "880 generic host error", runId: run.runId, script },
          {
            agent: "coordinator",
            sessionID: "ses_880_generic",
            tool: {
              async call() {
                throw new Error("host exploded");
              },
            },
          } as ToolCallContext,
        ),
      );
      expect(generic["status"]).toBe("failed");
      const genericError = errorOf(generic);
      expect(genericError.name).toBe("WorkflowError");
      expect(genericError.message).toContain("host exploded");

      const denied = parseJson(
        await wf(
          { description: "880 policy denial", runId: run.runId, script },
          {
            agent: "coordinator",
            sessionID: "ses_880_denied",
            tool: {
              async call() {
                throw new Error("Permission denied: workflow_run");
              },
            },
          } as ToolCallContext,
        ),
      );
      expect(denied["status"]).toBe("failed");
      const deniedError = errorOf(denied);
      expect(deniedError.name).toBe("ToolDeniedError");
      expect(deniedError.denied).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#881 nested workflow cleanup removes child-created sessions once", () => {
  test("nested child workflow session is removed exactly once with no 404 WARN retries", async () => {
    const projectDir = freshProjectDir("881-nested");
    const fixture = setupFixture(projectDir);
    try {
      let removeCount = 0;
      fixture.session["create"] = async () => {
        fixture.live.add("nest-1");
        return { id: "nest-1" };
      };
      fixture.session["remove"] = async (arg?: unknown) => {
        removeCount += 1;
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        if (!fixture.live.has(sessionID)) {
          throw new Error(`404 Not Found: ${sessionID}`);
        }
        fixture.live.delete(sessionID);
        return {};
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "coord-43" };
      const childSpec = { steps: [{ agent: { prompt: "c", schema: { type: "object" } } }] };
      const parentSpec = {
        steps: [{ call: ["workflow_run", { description: "child", script: JSON.stringify(childSpec) }] }],
      };
      const runOut = parseJson(
        await toolByName(fixture.tools, "workflow_run").execute(
          { description: "parent", script: JSON.stringify(parentSpec) },
          coordCtx,
        ),
      );
      expect(runOut["status"], `expected completed: ${JSON.stringify(runOut)}`).toBe("completed");
      const parentSessions = Array.isArray(runOut["sessions"]) ? runOut["sessions"] : [];
      expect(parentSessions).toContain("nest-1");
      const removeWarnings = (): string[] =>
        fixture.warnings.filter((warning) => warning.includes("cleanup remove"));
      expect(removeCount, `removeCount=${removeCount} warnings=${JSON.stringify(fixture.warnings)}`).toBe(
        1,
      );
      expect(removeWarnings()).toEqual([]);
      expect(fixture.live.has("nest-1")).toBe(false);

      const retryOut = parseJson(
        await toolByName(fixture.tools, "workflow_status").execute(
          { workflowId: runOut["workflowId"], cancel: true },
          coordCtx,
        ),
      );
      expect(retryOut["cancelled"]).toBe(false);
      expect(retryOut["status"]).toBe("completed");
      expect(removeCount, `retry re-attempted already removed session (warnings=${JSON.stringify(fixture.warnings)})`).toBe(
        1,
      );
      expect(removeWarnings()).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  test("transient child failure + parent retry success clears descendant pending/provenance so unload never re-removes", async () => {
    const projectDir = freshProjectDir("881-retry");
    const fixture = setupFixture(projectDir);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      fixture.cleanup();
    };
    try {
      let removeCount = 0;
      let failFirst = true;
      let nextCreateID = "nest-retry-1";
      fixture.session["create"] = async () => {
        fixture.live.add(nextCreateID);
        return { id: nextCreateID };
      };
      fixture.session["remove"] = async (arg?: unknown) => {
        removeCount += 1;
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        if (failFirst) {
          failFirst = false;
          throw new Error("transient remove failure");
        }
        if (!fixture.live.has(sessionID)) {
          throw new Error(`404 Not Found: ${sessionID}`);
        }
        fixture.live.delete(sessionID);
        return {};
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "coord-881-retry" };
      const childSpec = { steps: [{ agent: { prompt: "c", schema: { type: "object" } } }] };
      const parentSpec = {
        steps: [{ call: ["workflow_run", { description: "child", script: JSON.stringify(childSpec) }] }],
      };
      const runOut = parseJson(
        await toolByName(fixture.tools, "workflow_run").execute(
          { description: "parent", script: JSON.stringify(parentSpec) },
          coordCtx,
        ),
      );
      expect(runOut["status"], `expected completed: ${JSON.stringify(runOut)}`).toBe("completed");
      expect(removeCount).toBe(2);
      expect(fixture.live.has("nest-retry-1")).toBe(false);
      expect(
        fixture.warnings.some((warning) =>
          warning.includes("cleanup remove nest-retry-1 failed: transient remove failure"),
        ),
      ).toBe(true);
      expect(fixture.warnings.some((warning) => warning.includes("404"))).toBe(false);

      // Descendant provenance protection must be cleared: seed the depth store
      // at cap including the removed session and an unrelated durably-pending
      // session, then persist a later workflow session in the same project. A
      // still-protected removed ID survives pruning; a cleared one is pruned
      // as dead while the unrelated protected ID stays.
      const run = createRun(projectDir, { goal: "p3-881-unrelated-protection" });
      recordPendingSessionRemoval(run.runDir, "ses_881_unrelated");
      const seeded: Record<string, number> = { "nest-retry-1": 1, "ses_881_unrelated": 1 };
      for (let index = 0; index < 4094; index += 1) {
        seeded[`ses_881_dead_${index}`] = 1;
      }
      saveWorkflowSessionDepths(projectDir, seeded);
      nextCreateID = "ses_881_after";
      const afterOut = parseJson(
        await toolByName(fixture.tools, "workflow_run").execute(
          {
            description: "after-retry",
            script: JSON.stringify({
              steps: [{ agent: { prompt: "after", schema: { type: "object" } } }],
            }),
          },
          coordCtx,
        ),
      );
      expect(afterOut["status"], `expected completed: ${JSON.stringify(afterOut)}`).toBe("completed");
      expect(removeCount).toBe(3);

      // Unload sweep must not retry the child's cleared pending removal.
      const warningsBeforeUnload = fixture.warnings.length;
      const removeCountBeforeUnload = removeCount;
      cleanup();
      await sleep(100);
      expect(
        removeCount,
        `unload retried child pending removal (warnings: ${JSON.stringify(fixture.warnings)})`,
      ).toBe(removeCountBeforeUnload);
      expect(
        fixture.warnings
          .slice(warningsBeforeUnload)
          .some((warning) => warning.includes("cleanup remove") || warning.includes("404")),
      ).toBe(false);

      // Descendant provenance protection must be cleared: the at-cap depth
      // store persisted via the later workflow must have pruned the removed
      // session (a still-protected dead ID survives pruning).
      const depths = loadWorkflowSessionDepths(projectDir);
      expect(depths["ses_881_after"]).toBeDefined();
      expect(depths["ses_881_unrelated"]).toBe(1);
      expect(
        depths["nest-retry-1"],
        `removed child session remained provenance-protected: ${JSON.stringify(depths)}`,
      ).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe("#882 retryPendingSessionRemovals surfaces and retries corrupt runs", () => {
  test("corrupt run with readable pending removals is retried, warned loudly, and cleared", async () => {
    const projectDir = freshProjectDir("882-corrupt");
    const run = createRun(projectDir, { goal: "p3-882-corrupt-retry" });
    recordPendingSessionRemoval(run.runDir, "ses_882_orphan");
    writeFileSync(join(run.runDir, "run.json"), "{corrupt");
    const removed: string[] = [];
    const fixture = setupFixture(projectDir, {
      remove: async (arg?: unknown) => {
        const sessionID = String(asRecord(arg)["sessionID"] ?? "");
        removed.push(sessionID);
        return {};
      },
    });
    try {
      expect(await waitFor(() => removed.includes("ses_882_orphan"), 1500)).toBe(true);
      expect(await waitFor(() => listPendingSessionRemovals(run.runDir).length === 0, 1500)).toBe(
        true,
      );
      expect(listPendingSessionRemovals(run.runDir)).toEqual([]);
      expect(
        fixture.warnings.some(
          (warning) => warning.includes("pending session removal retry") && warning.includes("corrupt run"),
        ),
        `expected loud corrupt-run warning, got: ${JSON.stringify(fixture.warnings)}`,
      ).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test("corrupt run with unreadable pending-removals file emits loud WARN and makes no remove call", async () => {
    const projectDir = freshProjectDir("882-corrupt-file");
    const run = createRun(projectDir, { goal: "p3-882-corrupt-pending" });
    writeFileSync(join(run.runDir, "run.json"), "{corrupt");
    writeFileSync(join(run.runDir, "pending-session-removals.json"), "{not-json");
    const removed: string[] = [];
    const fixture = setupFixture(projectDir, {
      remove: async (arg?: unknown) => {
        removed.push(String(asRecord(arg)["sessionID"] ?? ""));
        return {};
      },
    });
    try {
      expect(
        await waitFor(
          () =>
            fixture.warnings.some(
              (warning) =>
                warning.includes("pending session removal retry") && warning.includes("failed to load"),
            ),
          1500,
        ),
        `expected loud pending-removal load warning, got: ${JSON.stringify(fixture.warnings)}`,
      ).toBe(true);
      expect(removed).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  test("control: valid run pending removal still retries and clears on fresh setup", async () => {
    const projectDir = freshProjectDir("882-valid");
    const run = createRun(projectDir, { goal: "p3-882-valid-retry" });
    recordPendingSessionRemoval(run.runDir, "ses_882_valid_orphan");
    const removed: string[] = [];
    const fixture = setupFixture(projectDir, {
      remove: async (arg?: unknown) => {
        removed.push(String(asRecord(arg)["sessionID"] ?? ""));
        return {};
      },
    });
    try {
      expect(await waitFor(() => removed.includes("ses_882_valid_orphan"), 1500)).toBe(true);
      expect(await waitFor(() => listPendingSessionRemovals(run.runDir).length === 0, 1500)).toBe(
        true,
      );
      expect(listPendingSessionRemovals(run.runDir)).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });
});
