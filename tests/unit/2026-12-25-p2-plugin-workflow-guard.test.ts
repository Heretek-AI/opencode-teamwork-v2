import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-23-p2-plugin-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-wfguard-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const { addMember, bindMemberSession, createRun, getMember, loadMembers, readBoard } = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p2-wfguard-${label}-`));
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

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function errorOf(out: Record<string, unknown>): { name: string; message: string } {
  const record = asRecord(out["error"]);
  return { name: String(record["name"] ?? ""), message: String(record["message"] ?? "") };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

interface FakeHostState {
  createdSessionIDs: string[];
  removedSessionIDs: string[];
  interruptedSessionIDs: string[];
  prompts: Array<Record<string, unknown>>;
  nextSession: number;
}

interface FixtureOptions {
  projectDir?: string;
  sessionGet?: (arg: Record<string, unknown>) => Promise<unknown>;
  sessionContext?: (arg: Record<string, unknown>) => Promise<unknown>;
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: FakeHostState;
  permissionHandlers: Map<string, HookHandler>;
  cleanup: SetupCleanup;
  projectDir: string;
}

function createFixture(options: FixtureOptions = {}): Captured {
  const projectDir = options.projectDir ?? freshProjectDir("proj");
  const tools: ToolDefinition[] = [];
  const host: FakeHostState = {
    createdSessionIDs: [],
    removedSessionIDs: [],
    interruptedSessionIDs: [],
    prompts: [],
    nextSession: 0,
  };
  const permissionHandlers = new Map<string, HookHandler>();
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
      execute: { before: (_handler: HookHandler) => {} },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
    session: {
      create: async (arg?: unknown) => {
        const input = asRecord(arg);
        host.nextSession += 1;
        const id = `ses_host_${host.nextSession}`;
        host.createdSessionIDs.push(id);
        return { id, agent: input["agent"], location: input["location"] };
      },
      prompt: async (arg?: unknown) => {
        const input = asRecord(arg);
        host.prompts.push(input);
        return {};
      },
      get: async (arg?: unknown) => {
        const input = asRecord(arg);
        if (options.sessionGet !== undefined) return await options.sessionGet(input);
        return {
          id: String(input["sessionID"] ?? ""),
          agent: "worker",
          tokens: { input: 10, output: 5, reasoning: 2 },
          outcome: "succeeded",
          time: { idle: 1 },
        };
      },
      context: async (arg?: unknown) => {
        const input = asRecord(arg);
        if (options.sessionContext !== undefined) return await options.sessionContext(input);
        return [{ role: "assistant", type: "assistant", content: '"ok"' }];
      },
      wait: async () => ({}),
      interrupt: async (arg?: unknown) => {
        const input = asRecord(arg);
        const sessionID = String(input["sessionID"] ?? "");
        if (sessionID !== "") host.interruptedSessionIDs.push(sessionID);
        return { interrupted: true };
      },
      remove: async (arg?: unknown) => {
        const input = asRecord(arg);
        const sessionID = String(input["sessionID"] ?? "");
        if (sessionID !== "") host.removedSessionIDs.push(sessionID);
        return {};
      },
      switchModel: async () => ({}),
    },
    model: {
      list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { ctx, tools, host, permissionHandlers, cleanup, projectDir };
}

function agentStep(label: string): Record<string, unknown> {
  return {
    agent: {
      prompt: label,
      schema: { type: "string" },
      opts: { model: { id: "m", providerID: "p" } },
    },
  };
}

async function runWorkflow(
  fixture: Captured,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  const result = await toolByName(fixture.tools, "workflow_run").execute(input, callCtx);
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

describe("#722 nested workflow_run BudgetExceeded surfaces to the outer workflow", () => {
  test("nested max_agents breach fails the outer workflow with BudgetExceeded and one session", async () => {
    const fx = createFixture();
    try {
      const caller: ToolCallContext = { agent: "coordinator", sessionID: "ses_caller" };
      const child = { steps: [agentStep("c1"), agentStep("c2")] };
      const outer = {
        steps: [
          {
            budget: {
              limits: { max_agents: 1 },
              steps: [
                {
                  call: [
                    "workflow_run",
                    { description: "child-agents", script: JSON.stringify(child) },
                  ],
                },
              ],
            },
          },
        ],
      };
      const before = fx.host.createdSessionIDs.length;
      const out = await runWorkflow(
        fx,
        { description: "outer-agents", script: JSON.stringify(outer) },
        caller,
      );
      const created = fx.host.createdSessionIDs.length - before;
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error.name).toBe("BudgetExceeded");
      expect(error.message).toContain("max_agents=1");
      expect(created).toBe(1);
    } finally {
      fx.cleanup();
    }
  });
});

interface BindingFixture {
  fx: Captured;
  runId: string;
  runDir: string;
  leadCtx: ToolCallContext;
  coordCtx: ToolCallContext;
}

function bindingFixture(goal: string): BindingFixture {
  const projectDir = freshProjectDir("binding");
  const handle = createRun(projectDir, { goal });
  addMember(handle.runDir, { name: "lead", role: "coordinator" });
  bindMemberSession(handle.runDir, "lead", "ses_lead", "coordinator");
  addMember(handle.runDir, { name: "alice" });
  const fx = createFixture({ projectDir });
  return {
    fx,
    runId: handle.runId,
    runDir: handle.runDir,
    leadCtx: { agent: "coordinator", sessionID: "ses_lead" },
    coordCtx: { agent: "coordinator", sessionID: "ses_genuine_coord" },
  };
}

function channelNames(runDir: string): string[] {
  return loadMembers(runDir).channels.map((channel) => channel.name);
}

describe("#724 bound lead claiming coordinator vetoed on swarm_channel and monitor_wait", () => {
  test("bound lead claiming coordinator is denied swarm_channel create and no channel is created", async () => {
    const { fx, runId, runDir, leadCtx, coordCtx } = bindingFixture("p2-724-channel-create");
    try {
      const leadCreate = await toolByName(fx.tools, "swarm_channel").execute(
        { runId, op: "create", name: "ops" },
        leadCtx,
      );
      const error = expectError(leadCreate);
      expect(error).toContain("swarm_channel");
      expect(error).toContain("denied");
      expect(error).toContain("bound member");
      expect(error).toContain("binding is the authority");
      expect(channelNames(runDir)).not.toContain("ops");

      // Control: an unbound genuine coordinator can still create channels.
      const coordCreate = expectSuccessJson(
        await toolByName(fx.tools, "swarm_channel").execute(
          { runId, op: "create", name: "ops" },
          coordCtx,
        ),
      );
      expect(coordCreate["channel"]).toBe("ops");
      expect(channelNames(runDir)).toContain("ops");
    } finally {
      fx.cleanup();
    }
  });

  test("bound lead claiming coordinator is denied swarm_channel subscribe for another member", async () => {
    const { fx, runId, runDir, leadCtx, coordCtx } = bindingFixture("p2-724-channel-subscribe");
    try {
      // Genuine coordinator creates the channel so the subscribe gate is what
      // blocks the spoofed lead call (not a missing channel).
      const coordCreate = expectSuccessJson(
        await toolByName(fx.tools, "swarm_channel").execute(
          { runId, op: "create", name: "ops" },
          coordCtx,
        ),
      );
      expect(coordCreate["channel"]).toBe("ops");

      const leadSubscribe = await toolByName(fx.tools, "swarm_channel").execute(
        { runId, op: "subscribe", name: "ops", member: "alice" },
        leadCtx,
      );
      const error = expectError(leadSubscribe);
      expect(error).toContain("swarm_channel");
      expect(error).toContain("denied");
      expect(error).toContain("bound member");
      expect(error).toContain("binding is the authority");
      expect(getMember(runDir, "alice").channels).not.toContain("ops");

      // Control: the genuine coordinator can still subscribe alice.
      const coordSubscribe = expectSuccessJson(
        await toolByName(fx.tools, "swarm_channel").execute(
          { runId, op: "subscribe", name: "ops", member: "alice" },
          coordCtx,
        ),
      );
      expect(coordSubscribe["member"]).toBe("alice");
      expect(getMember(runDir, "alice").channels).toContain("ops");
    } finally {
      fx.cleanup();
    }
  });

  test("bound lead claiming coordinator is denied monitor_wait and no monitor alert is posted", async () => {
    const { fx, runId, runDir, leadCtx, coordCtx } = bindingFixture("p2-724-monitor-wait");
    try {
      const boardBefore = readBoard(runDir, 0).length;
      const leadWait = await toolByName(fx.tools, "monitor_wait").execute(
        { runId, timeoutMs: 0 },
        leadCtx,
      );
      const error = expectError(leadWait);
      expect(error).toContain("monitor_wait denied");
      expect(error).toContain("bound member");
      expect(error).toContain("binding is the authority");
      expect(readBoard(runDir, 0)).toHaveLength(boardBefore);
      expect(readBoard(runDir, 0).filter((message) => message.from === "monitor")).toHaveLength(0);

      // Control: an unbound genuine coordinator can still run monitor_wait.
      const control = expectSuccessJson(
        await toolByName(fx.tools, "monitor_wait").execute({ runId, timeoutMs: 0 }, coordCtx),
      );
      expect(typeof control["outcome"]).toBe("string");
    } finally {
      fx.cleanup();
    }
  });
});

describe("#725 nested workflow_run respects the ancestor max_tokens budget", () => {
  test("control: direct max_tokens=20 budget stops three sequential agents after two sessions", async () => {
    const fx = createFixture();
    try {
      const caller: ToolCallContext = { agent: "coordinator", sessionID: "ses_caller" };
      const direct = {
        steps: [
          {
            budget: {
              limits: { max_tokens: 20 },
              steps: [agentStep("d1"), agentStep("d2"), agentStep("d3")],
            },
          },
        ],
      };
      const before = fx.host.createdSessionIDs.length;
      const out = await runWorkflow(
        fx,
        { description: "direct-tokens", script: JSON.stringify(direct) },
        caller,
      );
      const created = fx.host.createdSessionIDs.length - before;
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error.name).toBe("BudgetExceeded");
      expect(error.message).toContain("max_tokens=20");
      expect(created).toBe(2);
    } finally {
      fx.cleanup();
    }
  });

  test("nested workflow_run stops on the ancestor max_tokens budget (two sessions, not three)", async () => {
    const fx = createFixture();
    try {
      const caller: ToolCallContext = { agent: "coordinator", sessionID: "ses_caller" };
      const child = { steps: [agentStep("c1"), agentStep("c2"), agentStep("c3")] };
      const nested = {
        steps: [
          {
            budget: {
              limits: { max_tokens: 20 },
              steps: [
                {
                  call: [
                    "workflow_run",
                    { description: "child-tokens", script: JSON.stringify(child) },
                  ],
                },
              ],
            },
          },
        ],
      };
      const before = fx.host.createdSessionIDs.length;
      const out = await runWorkflow(
        fx,
        { description: "nested-tokens", script: JSON.stringify(nested) },
        caller,
      );
      const created = fx.host.createdSessionIDs.length - before;
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error.name).toBe("BudgetExceeded");
      expect(error.message).toContain("max_tokens=20");
      expect(created).toBe(2);
    } finally {
      fx.cleanup();
    }
  });
});

interface StatusBindingFixture {
  fx: Captured;
  coordCtx: ToolCallContext;
  spoofCtx: ToolCallContext;
}

function statusBindingFixture(goal: string): StatusBindingFixture {
  const projectDir = freshProjectDir("wfstatus");
  const handle = createRun(projectDir, { goal, xdgDataHome: xdgDir });
  addMember(
    handle.runDir,
    { name: "boundworker", role: "worker", workspace: { mode: "inherit" } },
    { xdgDataHome: xdgDir },
  );
  bindMemberSession(handle.runDir, "boundworker", "ses_bound_worker", "worker", {
    xdgDataHome: xdgDir,
  });
  const fx = createFixture({ projectDir });
  return {
    fx,
    coordCtx: { agent: "coordinator", sessionID: "ses_coordinator" },
    spoofCtx: { agent: "coordinator", sessionID: "ses_bound_worker" },
  };
}

function slowScript(): string {
  return JSON.stringify({ steps: [{ sleep: 60000 }] });
}

describe("#740 workflow_status binding veto for no-runId workflows", () => {
  test("bound worker claiming coordinator cannot cancel a no-runId workflow (genuine coordinator can)", async () => {
    const { fx, coordCtx, spoofCtx } = statusBindingFixture("p2-740-cancel");
    try {
      const started = expectSuccessJson(
        await toolByName(fx.tools, "workflow_run").execute(
          { description: "no-runid-workflow", waitMsBeforeAsync: 10, script: slowScript() },
          coordCtx,
        ),
      );
      expect(started["status"]).toBe("running");
      const workflowId = String(started["workflowId"] ?? "");
      expect(workflowId).not.toBe("");

      const denied = expectError(
        await toolByName(fx.tools, "workflow_status").execute(
          { workflowId, cancel: true },
          spoofCtx,
        ),
      );
      expect(denied).toContain("workflow_status denied");
      expect(denied).toContain("bound member");
      expect(denied).toContain("binding is the authority");

      // The denied cancel must not have touched the workflow.
      const stillRunning = expectSuccessJson(
        await toolByName(fx.tools, "workflow_status").execute({ workflowId }, coordCtx),
      );
      expect(stillRunning["status"]).toBe("running");
      expect(stillRunning["cancelled"] ?? false).toBe(false);

      // Control + cleanup: the genuine unbound coordinator can cancel it.
      const cancelled = expectSuccessJson(
        await toolByName(fx.tools, "workflow_status").execute(
          { workflowId, cancel: true },
          coordCtx,
        ),
      );
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  test("bound worker claiming coordinator cannot read a no-runId workflow", async () => {
    const { fx, coordCtx, spoofCtx } = statusBindingFixture("p2-740-read");
    try {
      const started = expectSuccessJson(
        await toolByName(fx.tools, "workflow_run").execute(
          { description: "no-runid-read", waitMsBeforeAsync: 10, script: slowScript() },
          coordCtx,
        ),
      );
      expect(started["status"]).toBe("running");
      const workflowId = String(started["workflowId"] ?? "");
      expect(workflowId).not.toBe("");

      const denied = expectError(
        await toolByName(fx.tools, "workflow_status").execute({ workflowId }, spoofCtx),
      );
      expect(denied).toContain("workflow_status denied");
      expect(denied).toContain("bound member");
      expect(denied).toContain("binding is the authority");

      // Cleanup: cancel as the genuine unbound coordinator.
      const cancelled = expectSuccessJson(
        await toolByName(fx.tools, "workflow_status").execute(
          { workflowId, cancel: true },
          coordCtx,
        ),
      );
      expect(cancelled["cancelled"]).toBe(true);
    } finally {
      fx.cleanup();
    }
  });
});

function verifierShellEffect(fx: Captured, command: string): unknown {
  const handler = fx.permissionHandlers.get("evaluate");
  if (!handler) throw new Error("permission evaluate handler not registered");
  const event: Record<string, unknown> = {
    agent: "verifier",
    action: "shell",
    resources: [command],
    effect: "allow",
  };
  handler(event);
  return event["effect"];
}

describe("#780 verifier shell mutation guard covers GNU long options and redirection forms", () => {
  test("verifier shell guard denies GNU --in-place spellings", () => {
    const fx = createFixture();
    try {
      for (const command of [
        "sed --in-place s/a/b/ src/x.ts",
        "sed --in-place=.bak s/a/b/ src/x.ts",
        "sed -e s/a/b/ --in-place src/x.ts",
        "sed -i s/a/b/ src/x.ts",
      ]) {
        expect(verifierShellEffect(fx, command), `verifier shell must deny: ${command}`).toBe("deny");
      }
    } finally {
      fx.cleanup();
    }
  });

  test("verifier shell guard denies clobber/redirect-to-file and /tmp traversal targets while keeping fd duplication and /tmp writes allowed", () => {
    const fx = createFixture();
    try {
      for (const command of [
        "bun test >| src/x.ts",
        "bun test >& src/x.ts",
        "bun test >&src/x.ts",
        "bun test > /tmp/../repo/src/x.ts",
        "bun test | tee /tmp/../repo/src/x.ts",
      ]) {
        expect(verifierShellEffect(fx, command), `verifier shell must deny: ${command}`).toBe("deny");
      }
      for (const command of [
        "bun test 2>&1",
        "bun test >&2",
        "bun test > /tmp/out.txt",
        "bun test > /dev/null",
        "bun test | tee /tmp/out.txt",
        "bun test",
      ]) {
        expect(verifierShellEffect(fx, command), `verifier shell must allow: ${command}`).toBe("allow");
      }
    } finally {
      fx.cleanup();
    }
  });
});
