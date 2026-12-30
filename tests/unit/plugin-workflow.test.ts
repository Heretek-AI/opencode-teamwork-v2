import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Consolidated plugin workflow/budget/monitor/session-budget domain suite.
// Every test runs with an isolated XDG store and a fresh per-test project
// directory (beforeEach) so workflow records, depth stores and durable
// pending-removal queues can never leak across tests.

const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const previousHostTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-wf-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-wf-config-"));
const externalDir = mkdtempSync(join(tmpdir(), "teamwork-wf-ext-"));
const rootTempDirs: string[] = [xdgDir, emptyConfigDir, externalDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = emptyConfigDir;
delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];

let testTempDirs: string[] = [];
let projectDir = "";

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-wf-${label}-`));
  testTempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  projectDir = freshProjectDir("shared");
});

afterEach(() => {
  for (const dir of testTempDirs) rmSync(dir, { recursive: true, force: true });
  testTempDirs = [];
  projectDir = "";
});

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  if (previousHostTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousHostTimeout;
  for (const dir of rootTempDirs) rmSync(dir, { recursive: true, force: true });
});

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;
const {
  addMember,
  appendBoardMessage,
  archiveChannel,
  bindMemberSession,
  createChannel,
  createRun,
  detectStall,
  doneMessage,
  getMember,
  listMembers,
  listPendingSessionRemovals,
  loadMembers,
  loadWorkflowSessionDepths,
  markMemberKilled,
  readBoard,
  recordPendingSessionRemoval,
  saveWorkflowSessionDepth,
  saveWorkflowSessionDepths,
  updateMember,
} = core;

const worktreeRoot = fileURLToPath(new URL("../..", import.meta.url));
const pluginUrl = pathToFileURL(join(worktreeRoot, "src/plugin/index.ts")).href;
const coreUrl = pathToFileURL(join(worktreeRoot, "src/core/index.ts")).href;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

function parseJsonResult(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  return parseJsonResult(result);
}

function errorOf(out: Record<string, unknown>): { name: string; message: string; denied: unknown } {
  const error = asRecord(out["error"]);
  return {
    name: String(error["name"] ?? ""),
    message: String(error["message"] ?? ""),
    denied: error["denied"],
  };
}

function workflowErrorOf(out: Record<string, unknown>): Record<string, unknown> {
  return asRecord(out["error"]);
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function tool(captured: Captured, name: string): ToolDefinition {
  return toolByName(captured.tools, name);
}

async function callTool(
  captured: Captured,
  name: string,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  return resultText(await tool(captured, name).execute(input, ctx));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(5);
  }
  return condition();
}

async function withEnvVar<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

async function withHostTimeoutEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
  return withEnvVar("TEAMWORK_HOST_TIMEOUT_MS", value, fn);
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

type HostFn = (arg?: unknown) => Promise<unknown>;

interface CapturedCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostTracker {
  created: string[];
  prompts: string[];
  removed: string[];
  interrupts: string[];
  waits: string[];
  switches: string[];
}

interface HostState {
  calls: CapturedCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removedSessions: Set<string>;
  interruptedSessions: Set<string>;
  promptTexts: Map<string, string>;
  prompts: Array<Record<string, unknown>>;
  createdIDs: string[];
  removedIDs: string[];
  interruptedIDs: string[];
  promptedIDs: string[];
  waitIDs: string[];
  switchedIDs: string[];
  warnings: string[];
  live: Set<string>;
  tracker: HostTracker;
  reply: string | undefined;
  assistantForPrompt: ((sessionID: string, promptText: string) => string | undefined) | undefined;
  contextForSession: ((sessionID: string) => unknown) | undefined;
  onGet: ((input: Record<string, unknown>) => unknown) | undefined;
  outcomeOverride: string | undefined;
  defaultContext: unknown;
  nextSession: number;
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: HostState;
  cleanup: SetupCleanup;
  permissionHandlers: Map<string, HookHandler>;
  projectDir: string;
  warnings: string[];
  calls: CapturedCall[];
  session: Record<string, HostFn>;
  model: Record<string, HostFn>;
  live: Set<string>;
  tracker: HostTracker;
}

function newHostState(): HostState {
  const createdIDs: string[] = [];
  const promptedIDs: string[] = [];
  const removedIDs: string[] = [];
  const interruptedIDs: string[] = [];
  const waitIDs: string[] = [];
  const switchedIDs: string[] = [];
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removedSessions: new Set(),
    interruptedSessions: new Set(),
    promptTexts: new Map(),
    prompts: [],
    createdIDs,
    removedIDs,
    interruptedIDs,
    promptedIDs,
    waitIDs,
    switchedIDs,
    warnings: [],
    live: new Set(),
    tracker: {
      created: createdIDs,
      prompts: promptedIDs,
      removed: removedIDs,
      interrupts: interruptedIDs,
      waits: waitIDs,
      switches: switchedIDs,
    },
    reply: undefined,
    assistantForPrompt: undefined,
    contextForSession: undefined,
    onGet: undefined,
    outcomeOverride: "succeeded",
    defaultContext: [{ role: "assistant", type: "assistant", text: '"ok"' }],
    nextSession: 0,
  };
}

function newHostControl(): HostState {
  return newHostState();
}

function buildSessionApi(host: HostState): Record<string, HostFn> {
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return asRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      host.nextSession += 1;
      const id = `ses_wf_${host.nextSession}`;
      host.createdIDs.push(id);
      host.live.add(id);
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
      host.promptedIDs.push(sessionID);
      host.prompts.push(input);
      host.promptTexts.set(sessionID, text);
      const reply = host.assistantForPrompt?.(sessionID, text);
      if (reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: reply }]);
      } else if (host.contextForSession === undefined && host.reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: host.reply }]);
      }
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.onGet !== undefined) return await host.onGet(input);
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "m", providerID: "p" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } },
        outcome: host.outcomeOverride,
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.contextForSession !== undefined) return host.contextForSession(sessionID);
      if (host.contexts.has(sessionID)) return host.contexts.get(sessionID);
      return host.defaultContext;
    },
    wait: async (arg?: unknown) => {
      const input = record("wait", arg);
      host.waitIDs.push(String(input["sessionID"] ?? ""));
      return {};
    },
    interrupt: async (arg?: unknown) => {
      const input = record("interrupt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.interruptedIDs.push(sessionID);
      host.interruptedSessions.add(sessionID);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removedIDs.push(sessionID);
      host.removedSessions.add(sessionID);
      host.live.delete(sessionID);
      host.sessions.delete(sessionID);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      const input = record("switchModel", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.switchedIDs.push(sessionID);
      const existing = host.sessions.get(sessionID);
      if (existing !== undefined) existing["model"] = input["model"];
      else host.sessions.set(sessionID, { id: sessionID, model: input["model"] });
      return {};
    },
  };
}

function buildModelApi(host: HostState): Record<string, HostFn> {
  const record = (method: string, arg: unknown): void => {
    host.calls.push({ api: "model", method, arg });
  };
  return {
    list: async (arg?: unknown) => {
      record("list", arg);
      return { data: [{ id: "m", providerID: "p", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      record("default", arg);
      return { data: { id: "m", providerID: "p" } };
    },
  };
}

interface FixtureOptions {
  projectDir?: string;
  host?: HostState;
  session?: Record<string, HostFn>;
  model?: Record<string, HostFn>;
  defaultContext?: unknown;
}

function createFixture(options: FixtureOptions = {}): Captured {
  const projDir = options.projectDir ?? projectDir;
  const host = options.host ?? newHostState();
  if (options.defaultContext !== undefined) host.defaultContext = options.defaultContext;
  const session = buildSessionApi(host);
  if (options.session !== undefined) {
    for (const [name, fn] of Object.entries(options.session)) session[name] = fn;
  }
  const model = buildModelApi(host);
  if (options.model !== undefined) {
    for (const [name, fn] of Object.entries(options.model)) model[name] = fn;
  }
  const tools: ToolDefinition[] = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const ctx: PluginContext = {
    location: { directory: projDir },
    log: {
      info: () => {},
      warn: (...args: unknown[]) => {
        host.warnings.push(args.map((arg) => String(arg)).join(" "));
      },
      error: (...args: unknown[]) => {
        host.warnings.push(args.map((arg) => String(arg)).join(" "));
      },
      debug: () => {},
    },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: (_ns: { name: string; description: string }) => {},
          add: (entry: ToolDefinition) => {
            tools.push(entry);
          },
        };
        fn(editor);
      },
      execute: { before: (_handler: HookHandler) => {} },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return {
    ctx,
    tools,
    host,
    cleanup,
    permissionHandlers,
    projectDir: projDir,
    warnings: host.warnings,
    calls: host.calls,
    session,
    model,
    live: host.live,
    tracker: host.tracker,
  };
}

function setupHost(project: string = projectDir, host?: HostState): Captured {
  return createFixture(host !== undefined ? { projectDir: project, host } : { projectDir: project });
}

interface SetupPluginOptions {
  session?: Record<string, HostFn>;
  model?: Record<string, HostFn>;
}

function setupPlugin(
  projDir: string,
  sessionOverrides: Record<string, HostFn> | SetupPluginOptions = {},
  modelOverrides: Record<string, HostFn> = {},
): Captured {
  const raw = asRecord(sessionOverrides);
  let sessionMap: Record<string, HostFn>;
  let modelMap: Record<string, HostFn>;
  if (Object.hasOwn(raw, "session") || Object.hasOwn(raw, "model")) {
    const opts = sessionOverrides as SetupPluginOptions;
    sessionMap = opts.session ?? {};
    modelMap = opts.model ?? modelOverrides;
  } else {
    sessionMap = sessionOverrides as Record<string, HostFn>;
    modelMap = modelOverrides;
  }
  return createFixture({
    projectDir: projDir,
    session: sessionMap,
    model: modelMap,
  });
}

function setupFixture(
  projDir: string,
  sessionOverrides: Record<string, HostFn> = {},
): Captured {
  return setupPlugin(projDir, sessionOverrides);
}

function sessionApiOf(captured: Captured): Record<string, HostFn> {
  return captured.ctx.session as Record<string, HostFn>;
}

function promptCallsFor(host: HostState, sessionID: string): CapturedCall[] {
  return host.calls.filter(
    (call) =>
      call.api === "session" &&
      call.method === "prompt" &&
      asRecord(call.arg)["sessionID"] === sessionID,
  );
}

function sessionCreateCount(host: HostState): number {
  return host.calls.filter((call) => call.api === "session" && call.method === "create").length;
}

function agentStep(
  prompt: string,
  schema: Record<string, unknown> = { type: "string" },
  opts: Record<string, unknown> = { model: { id: "m", providerID: "p" } },
): Record<string, unknown> {
  return { agent: { prompt, schema, opts } };
}

function agentStepScript(
  prompt: string,
  schema: Record<string, unknown>,
  opts?: Record<string, unknown>,
): string {
  const agentBody: Record<string, unknown> = { prompt, schema };
  agentBody["opts"] = opts ?? { model: { id: "m", providerID: "p" } };
  return JSON.stringify({ steps: [{ agent: agentBody }] });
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
    await sleep(5);
  }
  throw new Error(`workflow never reached a terminal status: ${JSON.stringify(last)}`);
}

function expectWorkflowRefused(result: ToolResult): string {
  const text = resultText(result);
  if (text.startsWith("ERROR:")) return text;
  const out = JSON.parse(text) as Record<string, unknown>;
  expect(out["status"], `workflow should fail rather than complete: ${text}`).toBe("failed");
  const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
  expect(typeof error?.message).toBe("string");
  return `${String(error?.name ?? "")}: ${String(error?.message ?? "")}`;
}

function pendingRemovalsOnDisk(runDir: string): string[] {
  const path = join(runDir, "pending-session-removals.json");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { pending?: unknown };
  return Array.isArray(parsed.pending) ? parsed.pending.filter((value): value is string => typeof value === "string") : [];
}

async function runSpec(
  captured: Captured,
  spec: unknown,
  input: Record<string, unknown> = {},
  callCtx: ToolCallContext = coordCtx,
): Promise<Record<string, unknown>> {
  const result = await tool(captured, "workflow_run").execute(
    { description: "plugin-workflow", script: JSON.stringify(spec), ...input },
    callCtx,
  );
  return parseJsonResult(result);
}

const runWorkflow = runSpec;

async function runRawWorkflow(
  captured: Captured,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  const result = await tool(captured, "workflow_run").execute(input, callCtx);
  return parseJson(result);
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
const monitorCtx: ToolCallContext = { agent: "monitor", sessionID: "ses_mon" };

describe("workflow lifecycle, ownership and cleanup durability", () => {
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
          const id = asRecord(created)["id"];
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
              asRecord(call.arg)["sessionID"] === child,
          );
        expect(await waitFor(contextCalled, 1000)).toBe(true);
        await sleep(10);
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
              asRecord(call.arg)["sessionID"] === child,
          );
        expect(await waitFor(contextCalled, 1000)).toBe(true);
        await sleep(10);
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
            asRecord(call.arg)["sessionID"] === child,
        );
        const contextsForChild = captured.host.calls.filter(
          (call) =>
            call.api === "session" &&
            call.method === "context" &&
            asRecord(call.arg)["sessionID"] === child,
        );
        expect(waitsForChild).toHaveLength(0);
        expect(contextsForChild).toHaveLength(0);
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

  describe("#881 nested workflow cleanup removes child-created sessions once", () => {
    test("nested child workflow session is removed exactly once with no 404 WARN retries", async () => {
      const projDir = freshProjectDir("881-nested");
      const fixture = setupFixture(projDir);
      fixture.host.defaultContext = [{ role: "assistant", type: "assistant", text: '{"ok":true}' }];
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
        const runOut = parseJsonResult(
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
        expect(removeCount, `removeCount=${removeCount} warnings=${JSON.stringify(fixture.warnings)}`).toBe(1);
        expect(removeWarnings()).toEqual([]);
        expect(fixture.live.has("nest-1")).toBe(false);

        const retryOut = parseJsonResult(
          await toolByName(fixture.tools, "workflow_status").execute(
            { workflowId: runOut["workflowId"], cancel: true },
            coordCtx,
          ),
        );
        expect(retryOut["cancelled"]).toBe(false);
        expect(retryOut["status"]).toBe("completed");
        expect(removeCount, `retry re-attempted already removed session (warnings=${JSON.stringify(fixture.warnings)})`).toBe(1);
        expect(removeWarnings()).toEqual([]);
      } finally {
        fixture.cleanup();
      }
    });

    test("transient child failure + parent retry success clears descendant pending/provenance so unload never re-removes", async () => {
      const projDir = freshProjectDir("881-retry");
      const fixture = setupFixture(projDir);
      fixture.host.defaultContext = [{ role: "assistant", type: "assistant", text: '{"ok":true}' }];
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
        const runOut = parseJsonResult(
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
        const run = createRun(projDir, { goal: "p3-881-unrelated-protection" });
        recordPendingSessionRemoval(run.runDir, "ses_881_unrelated");
        const seeded: Record<string, number> = { "nest-retry-1": 1, "ses_881_unrelated": 1 };
        for (let index = 0; index < 4094; index += 1) {
          seeded[`ses_881_dead_${index}`] = 1;
        }
        saveWorkflowSessionDepths(projDir, seeded);
        nextCreateID = "ses_881_after";
        const afterOut = parseJsonResult(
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
        await sleep(30);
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
        const depths = loadWorkflowSessionDepths(projDir);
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
      const projDir = freshProjectDir("882-corrupt");
      const run = createRun(projDir, { goal: "p3-882-corrupt-retry" });
      recordPendingSessionRemoval(run.runDir, "ses_882_orphan");
      writeFileSync(join(run.runDir, "run.json"), "{corrupt");
      const removed: string[] = [];
      const fixture = setupFixture(projDir, {
        remove: async (arg?: unknown) => {
          const sessionID = String(asRecord(arg)["sessionID"] ?? "");
          removed.push(sessionID);
          return {};
        },
      });
      try {
        expect(await waitFor(() => removed.includes("ses_882_orphan"), 1500)).toBe(true);
        expect(await waitFor(() => listPendingSessionRemovals(run.runDir).length === 0, 1500)).toBe(true);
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
      const projDir = freshProjectDir("882-corrupt-file");
      const run = createRun(projDir, { goal: "p3-882-corrupt-pending" });
      writeFileSync(join(run.runDir, "run.json"), "{corrupt");
      writeFileSync(join(run.runDir, "pending-session-removals.json"), "{not-json");
      const removed: string[] = [];
      const fixture = setupFixture(projDir, {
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
      const projDir = freshProjectDir("882-valid");
      const run = createRun(projDir, { goal: "p3-882-valid-retry" });
      recordPendingSessionRemoval(run.runDir, "ses_882_valid_orphan");
      const removed: string[] = [];
      const fixture = setupFixture(projDir, {
        remove: async (arg?: unknown) => {
          removed.push(String(asRecord(arg)["sessionID"] ?? ""));
          return {};
        },
      });
      try {
        expect(await waitFor(() => removed.includes("ses_882_valid_orphan"), 1500)).toBe(true);
        expect(await waitFor(() => listPendingSessionRemovals(run.runDir).length === 0, 1500)).toBe(true);
        expect(listPendingSessionRemovals(run.runDir)).toEqual([]);
      } finally {
        fixture.cleanup();
      }
    });
  });

  describe("#1130 nested workflow cancel/unload removes child-created sessions once", () => {
    const runNested = async (mode: "cancel" | "unload"): Promise<{
      removals: string[];
      warnings: string[];
    }> => {
      const removals: string[] = [];
      const live = new Set<string>();
      const interrupted = new Set<string>();
      const waiters = new Map<string, () => void>();
      let createN = 0;
      const captured = setupPlugin(freshProjectDir(`1130-${mode}`), {
        create: async () => {
          createN += 1;
          const id = `ses_nested_${createN}`;
          live.add(id);
          return { id };
        },
        wait: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          if (interrupted.has(sid)) return {};
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3000);
            waiters.set(sid, () => {
              clearTimeout(timer);
              resolve();
            });
          });
          return {};
        },
        interrupt: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          interrupted.add(sid);
          const release = waiters.get(sid);
          if (release !== undefined) {
            waiters.delete(sid);
            release();
          }
          return { interrupted: true };
        },
        remove: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          await sleep(15);
          if (!live.has(sid)) {
            removals.push(`${sid}:404`);
            throw new Error(`404 Not Found: ${sid}`);
          }
          live.delete(sid);
          removals.push(`${sid}:ok`);
          return {};
        },
      });
      captured.host.defaultContext = [{ role: "assistant", type: "assistant", text: '{"ok":true}' }];
      try {
        const childSpec = { steps: [{ agent: { prompt: "child", schema: { type: "object" } } }] };
        const parentSpec = {
          steps: [{ call: ["workflow_run", { description: "child", script: JSON.stringify(childSpec) }] }],
        };
        const start = await runWorkflow(captured, parentSpec, { waitMsBeforeAsync: 20 });
        const started = await waitFor(() => createN > 0 && waiters.has("ses_nested_1"), 2000);
        expect(started).toBe(true);
        await sleep(15);
        if (mode === "cancel") {
          await tool(captured, "workflow_status").execute(
            { workflowId: String(start["workflowId"] ?? ""), cancel: true },
            coordCtx,
          );
        } else {
          captured.cleanup();
        }
        await waitFor(() => removals.length > 0, 2000);
        await sleep(60);
        return {
          removals,
          warnings: captured.warnings.filter((warning) => warning.includes("cleanup remove")),
        };
      } finally {
        for (const release of waiters.values()) release();
        waiters.clear();
        captured.cleanup();
      }
    };

    test("cancel path removes the nested child-created session exactly once", async () => {
      const outcome = await runNested("cancel");
      expect(outcome.removals).toEqual(["ses_nested_1:ok"]);
      expect(outcome.warnings).toEqual([]);
    });

    test("unload path removes the nested child-created session exactly once", async () => {
      const outcome = await runNested("unload");
      expect(outcome.removals).toEqual(["ses_nested_1:ok"]);
      expect(outcome.warnings).toEqual([]);
    });
  });

  describe("#657 P3 direct swarm_add discard durability", () => {
    test("bind-fail + remove-fail outside a workflow queues durably and a fresh setup retries removal", async () => {
      const host = newHostControl();
      const captured = setupHost(projectDir, host);
      let capturedSecond: Captured | undefined;
      try {
        const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_657_direct_root" };
        const run = createRun(projectDir, { goal: "p3 657 direct discard" });
        const sessionApi = sessionApiOf(captured);
        const origCreate = sessionApi["create"];
        const origRemove = sessionApi["remove"];
        if (origCreate === undefined || origRemove === undefined) throw new Error("fake api missing");
        let orphanID: string | null = null;
        sessionApi["create"] = async (arg?: unknown) => {
          const created = await origCreate(arg);
          const id = asRecord(created)["id"];
          orphanID = typeof id === "string" ? id : null;
          // Simulate the concurrent kill (#562 shape): the member is killed
          // before bind, so bindMemberSession refuses below.
          markMemberKilled(run.runDir, "leaky");
          return created;
        };
        const removeAttempts: string[] = [];
        sessionApi["remove"] = async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          removeAttempts.push(sid);
          host.calls.push({ api: "session", method: "remove", arg });
          throw new Error("remove boom");
        };
        const swarmAdd = toolByName(captured.tools, "swarm_add").execute;
        const res = await swarmAdd(
          { runId: run.runId, name: "leaky", brief: "hello brief", model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        expect(resultText(res)).toContain("swarm_add bind step failed");
        expect(orphanID).not.toBeNull();
        const orphan = String(orphanID);
        expect(removeAttempts).toEqual([orphan]);
        expect(host.sessions.has(orphan)).toBe(true);
        // Durable queue: survives unload (cleanup below is the simulated unload).
        expect(pendingRemovalsOnDisk(run.runDir)).toContain(orphan);
        captured.cleanup();
        await sleep(10);
        expect(removeAttempts.filter((id) => id === orphan)).toHaveLength(1);
        expect(getMember(run.runDir, "leaky").state).toBe("killed");
        expect(getMember(run.runDir, "leaky").sessionID).toBeNull();

        // Fresh setup (simulated reload) against the same store/host: the
        // setup-time retry must attempt removal again and clear the record.
        capturedSecond = setupHost(projectDir, host);
        const retried = await waitFor(
          () =>
            host.calls.filter(
              (call) =>
                call.api === "session" &&
                call.method === "remove" &&
                asRecord(call.arg)["sessionID"] === orphan,
            ).length >= 2,
          4000,
        );
        expect(retried, "fresh setup did not retry the durable pending removal").toBe(true);
        await waitFor(() => pendingRemovalsOnDisk(run.runDir).length === 0, 4000);
        expect(pendingRemovalsOnDisk(run.runDir)).toEqual([]);
        expect(host.sessions.has(orphan)).toBe(false);
        expect(getMember(run.runDir, "leaky").state).toBe("killed");
      } finally {
        capturedSecond?.cleanup();
      }
    });
  });
});

describe("workflow cancellation, budgets, background scope and call_tool guards", () => {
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
          const id = asRecord(created)["id"];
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
        let createCalls = 0;
        let firstCreatedID: string | null = null;
        let lateCreatedID: string | null = null;
        let releaseWorkerCreate = (): void => {};
        const workerCreateGate = new Promise<void>((resolve) => {
          releaseWorkerCreate = resolve;
        });
        let workerCreateStarted = false;
        sessionApi["create"] = async (arg?: unknown) => {
          createCalls += 1;
          const isWorkerCall = createCalls === 2;
          if (isWorkerCall) {
            workerCreateStarted = true;
            await workerCreateGate;
          }
          const created = await origCreate(arg);
          const id = asRecord(created)["id"];
          if (typeof id === "string") {
            if (isWorkerCall) lateCreatedID = id;
            else if (firstCreatedID === null) firstCreatedID = id;
          }
          return created;
        };
        // Repro shape (#657): a fast first agent session makes settle cleanup
        // block on its remove, holding the window where the gated swarm_add
        // create resolves after BudgetExceeded/settle but before cleanup would
        // reap the unbound member (which would mask the bug via a bind refusal).
        let releaseFirstRemove = (): void => {};
        const firstRemoveGate = new Promise<void>((resolve) => {
          releaseFirstRemove = resolve;
        });
        let firstRemoveStarted = false;
        sessionApi["remove"] = async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          if (firstCreatedID !== null && sid === firstCreatedID) {
            firstRemoveStarted = true;
            await firstRemoveGate;
          }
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
        const wfPromise = wf({ description: "budget-during-swarm-add-create", script }, coordCtx);
        expect(await waitFor(() => workerCreateStarted, 1500)).toBe(true);
        expect(await waitFor(() => firstRemoveStarted, 2000)).toBe(true);
        releaseWorkerCreate();
        expect(await waitFor(() => lateCreatedID !== null, 2000)).toBe(true);
        const lateID = String(lateCreatedID);
        const settled = await waitFor(
          () => promptCallsFor(captured.host, lateID).length > 0 || captured.host.removedSessions.has(lateID),
          2000,
        );
        expect(settled, `late session ${lateID} was neither prompted nor removed`).toBe(true);
        releaseFirstRemove();
        const out = parseJson(await wfPromise);
        expect(out["status"]).toBe("failed");
        const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
        expect(error?.name).toBe("BudgetExceeded");
        const workflowId = String(out["workflowId"] ?? "");
        await sleep(10);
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
          const sid = String(asRecord(arg)["sessionID"] ?? "");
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
        await sleep(15);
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
          const id = asRecord(created)["id"];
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

  describe("#556 with_budget deadline race", () => {
    test("#556 late session.create after budget deadline is removed and never enters settled status", async () => {
      const captured = setupHost();
      try {
        const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_556_root" };
        captured.host.assistantForPrompt = () => '"late-ok"';
        const sessionApi = sessionApiOf(captured);
        const origCreate = sessionApi["create"];
        if (origCreate === undefined) throw new Error("fake create missing");
        let createStarted = false;
        let releaseCreate = (): void => {};
        const createGate = new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
        let lateCreatedId: string | null = null;
        sessionApi["create"] = async (arg?: unknown) => {
          createStarted = true;
          await createGate;
          const created = await origCreate(arg);
          const id = asRecord(created)["id"];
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
        const resultPromise = wf({ description: "budget-create-orphan", script }, coordCtx);
        expect(await waitFor(() => createStarted, 1000)).toBe(true);
        const result = await resultPromise;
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
        releaseCreate();
        expect(await waitFor(() => lateCreatedId !== null, 1500)).toBe(true);
        const lateID = String(lateCreatedId);
        await sleep(10);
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
        const before = fx.host.createdIDs.length;
        const out = await runRawWorkflow(
          fx,
          { description: "outer-agents", script: JSON.stringify(outer) },
          caller,
        );
        const created = fx.host.createdIDs.length - before;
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
        const before = fx.host.createdIDs.length;
        const out = await runRawWorkflow(
          fx,
          { description: "direct-tokens", script: JSON.stringify(direct) },
          caller,
        );
        const created = fx.host.createdIDs.length - before;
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
        const before = fx.host.createdIDs.length;
        const out = await runRawWorkflow(
          fx,
          { description: "nested-tokens", script: JSON.stringify(nested) },
          caller,
        );
        const created = fx.host.createdIDs.length - before;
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

  describe("#880 wfCallTool preserves typed BudgetExceeded for host tool.call rejections", () => {
    test("host tool.call Error containing 'workflow budget exceeded' fails outer workflow as BudgetExceeded", async () => {
      const projDir = freshProjectDir("880-budget");
      const fixture = setupFixture(projDir);
      try {
        const run = createRun(projDir, { goal: "p3-880-host-error-budget" });
        const out = parseJsonResult(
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

    test("controls: generic host error is a ToolError with denied false, policy denial has denied true", async () => {
      const projDir = freshProjectDir("880-controls");
      const fixture = setupFixture(projDir);
      try {
        const run = createRun(projDir, { goal: "p3-880-host-error-controls" });
        const wf = toolByName(fixture.tools, "workflow_run").execute;
        const script = JSON.stringify({
          steps: [{ call: ["workflow_run", { description: "inner" }] }],
        });
        const generic = parseJsonResult(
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
        expect(genericError.name).toBe("ToolError");
        expect(genericError.message).toContain("host exploded");

        const denied = parseJsonResult(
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
        expect(deniedError.name).toBe("ToolError");
        expect(deniedError.denied).toBe(true);
      } finally {
        fixture.cleanup();
      }
    });
  });

  describe("#961 nested with_budget outer failure must not mutate board after settle", () => {
    test("inner with_budget continuation is cancelled by outer budget failure/settle", async () => {
      const projDir = freshProjectDir("961");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "nested budget" });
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
                        { sleep: 80 },
                        { call: ["board_post", { runId: run.runId, from: "coordinator", text: "late-after-outer-failure" }] },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        };
        const out = parseJsonResult(
          await tool(captured, "workflow_run").execute(
            { description: "nested budget", runId: run.runId, script: JSON.stringify(spec) },
            coordCtx,
          ),
        );
        expect(out["status"]).toBe("failed");
        expect(asRecord(out["error"])["name"]).toBe("BudgetExceeded");
        expect(readBoard(run.runDir, 0)).toEqual([]);

        await sleep(60);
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
      const projDir = freshProjectDir("1047");
      const events: string[] = [];
      let createCalls = 0;
      let releaseSiblingCreate = (): void => {};
      const siblingCreateGate = new Promise<void>((resolve) => {
        releaseSiblingCreate = resolve;
      });
      const captured = setupPlugin(projDir, {
        create: async () => {
          createCalls += 1;
          if (createCalls === 1) {
            events.push("create:s0");
            return { id: "s0" };
          }
          await siblingCreateGate;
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
        const workflowPromise = tool(captured, "workflow_run").execute(
          { description: "parallel cancel repro", script: JSON.stringify(spec) },
          { agent: "coordinator", sessionID: "caller" },
        );
        expect(await waitFor(() => events.includes("first-failure:s0 invalid JSON"), 1500)).toBe(true);
        releaseSiblingCreate();
        const out = parseJsonResult(await workflowPromise);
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
        releaseSiblingCreate();
        captured.cleanup();
      }
    });
  });

  describe("#1125 with_budget scope limits are scope-local", () => {
    test("pre-scope agents/tokens do not consume nested scope caps; scope still enforces its own", async () => {
      const runCase = async (
        label: string,
        tokensBySession: Record<string, number>,
        spec: unknown,
      ): Promise<{ out: Record<string, unknown>; captured: Captured }> => {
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

      const tokensCase = await runCase("tokens", { ses_wf_1: 10, ses_wf_2: 5 }, {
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

      const controlCase = await runCase("control", { ses_wf_1: 5, ses_wf_2: 5 }, {
        steps: [
          { budget: { limits: { max_tokens: 10, max_agents: 2 }, steps: [agentStep("in1"), agentStep("in2")] } },
        ],
      });
      try {
        expect(controlCase.out["status"]).toBe("completed");
      } finally {
        controlCase.captured.cleanup();
      }

      const overTokens = await runCase("over-tokens", { ses_wf_1: 15 }, {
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
      const projDir = freshProjectDir("1126");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "bg budget" });
        const childSpec = {
          steps: [{ sleep: 900 }, agentStep("late")],
        };
        const outerSpec = {
          steps: [
            {
              budget: {
                limits: { max_seconds: 0.6 },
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
            { sleep: 1100 },
            { return: { $var: "bg" } },
          ],
        };
        const out = await runSpec(captured, outerSpec, { runId: run.runId });
        const childPayload = JSON.parse(String(out["result"] ?? "{}")) as Record<string, unknown>;
        const childWorkflowId = String(childPayload["workflowId"] ?? "");
        expect(childWorkflowId).not.toBe("");
        // The outer sleep keeps the parent alive past the child's sleep, so a
        // buggy background child would already have woken and created its
        // session by the time the outer workflow returns (wide margins keep
        // wall-clock budgets stable on contended CI runners).
        let childStatus = parseJsonResult(
          await tool(captured, "workflow_status").execute({ workflowId: childWorkflowId }, coordCtx),
        );
        const childDeadline = Date.now() + 1000;
        while (childStatus["status"] === "running" && Date.now() < childDeadline) {
          await sleep(5);
          childStatus = parseJsonResult(
            await tool(captured, "workflow_status").execute({ workflowId: childWorkflowId }, coordCtx),
          );
        }
        expect(captured.tracker.created).toEqual([]);
        expect(childStatus["status"]).toBe("failed");
        expect(errorOf(childStatus)["name"]).toBe("BudgetExceeded");
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1127 swarm tools stop mutating after owning workflow budget failure", () => {
    test("swarm_kill pending wait does not remove the session or post a board notice after settle", async () => {
      const projDir = freshProjectDir("1127-kill");
      let waitStarted = false;
      let releaseWait = (): void => {};
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const captured = setupPlugin(projDir, {
        wait: async () => {
          waitStarted = true;
          await waitGate;
          return {};
        },
      });
      try {
        const run = createRun(projDir, { goal: "kill after settle" });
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
        const outPromise = runSpec(captured, script, { runId: run.runId });
        expect(await waitFor(() => waitStarted, 1000)).toBe(true);
        const out = await outPromise;
        expect(out["status"]).toBe("failed");
        expect(errorOf(out)["name"]).toBe("BudgetExceeded");
        releaseWait();
        await sleep(15);
        expect(readBoard(run.runDir, 0)).toEqual([]);
        expect(captured.tracker.removed).toEqual([]);
      } finally {
        releaseWait();
        captured.cleanup();
      }
    });

    test("swarm_prompt pending prompt does not flip member state to working after settle", async () => {
      const projDir = freshProjectDir("1127-prompt");
      let promptStarted = false;
      let releasePrompt = (): void => {};
      const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      const captured = setupPlugin(projDir, {
        prompt: async () => {
          promptStarted = true;
          await promptGate;
          return {};
        },
      });
      try {
        const run = createRun(projDir, { goal: "prompt after settle" });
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
        const outPromise = runSpec(captured, script, { runId: run.runId });
        expect(await waitFor(() => promptStarted, 1000)).toBe(true);
        const out = await outPromise;
        expect(out["status"]).toBe("failed");
        expect(errorOf(out)["name"]).toBe("BudgetExceeded");
        expect(getMember(run.runDir, "beta").state).toBe("stopped");
        releasePrompt();
        await sleep(15);
        expect(getMember(run.runDir, "beta").state).toBe("stopped");
      } finally {
        releasePrompt();
        captured.cleanup();
      }
    });

    test("swarm_model pending busy-check does not switch the model after settle", async () => {
      const projDir = freshProjectDir("1127-model");
      let getStarted = false;
      let releaseGet = (): void => {};
      const getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      const captured = setupPlugin(projDir, {
        get: async () => {
          getStarted = true;
          await getGate;
          return { outcome: "succeeded", time: { busy: false, idle: true }, tokens: {} };
        },
      });
      try {
        const run = createRun(projDir, { goal: "model after settle" });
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
        const outPromise = runSpec(captured, script, { runId: run.runId });
        expect(await waitFor(() => getStarted, 1000)).toBe(true);
        const out = await outPromise;
        expect(out["status"]).toBe("failed");
        expect(errorOf(out)["name"]).toBe("BudgetExceeded");
        expect(captured.tracker.switches).toEqual([]);
        releaseGet();
        await sleep(15);
        expect(captured.tracker.switches).toEqual([]);
        expect(getMember(run.runDir, "gamma").model).toMatchObject({ id: "m", providerID: "p" });
      } finally {
        releaseGet();
        captured.cleanup();
      }
    });
  });

  describe("#1263 parallel BudgetExceeded cancels reserved siblings", () => {
    test("budget-failed parallel agentMany never prompts, waits, or pulls context for the sibling", async () => {
      const projDir = freshProjectDir("1263");
      const events: string[] = [];
      const captured = setupPlugin(projDir, {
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
      await withHostTimeoutEnv("1500", async () => {
        const projDir = freshProjectDir("1264-cancel");
        const captured = setupPlugin(projDir, {
          interrupt: async () => {
            await new Promise(() => {});
            return { interrupted: true };
          },
        });
        try {
          const n = 4;
          const script = {
            steps: [...Array.from({ length: n }, (_, index) => agentStep(`agent-${index + 1}`)), { sleep: 20000 }],
          };
          const launched = parseJsonResult(
            await tool(captured, "workflow_run").execute(
              { description: "cancel parallel", script: JSON.stringify(script), waitMsBeforeAsync: 20 },
              coordCtx,
            ),
          );
          const workflowId = String(launched["workflowId"] ?? "");
          expect(workflowId).not.toBe("");
          expect(await waitFor(() => captured.tracker.prompts.length >= n, 2000)).toBe(true);
          await sleep(15);
          const started = Date.now();
          const cancelPayload = parseJsonResult(
            await tool(captured, "workflow_status").execute({ workflowId, cancel: true }, coordCtx),
          );
          const elapsed = Date.now() - started;
          expect(cancelPayload["status"]).toBe("cancelled");
          expect(cancelPayload["cancelled"]).toBe(true);
          // N=4 serial would be >=4*1500ms=6000ms; parallel is one 1500ms bound.
          expect(elapsed).toBeLessThan(3000);
        } finally {
          captured.cleanup();
        }
      });
    });

    test("settle cleanup removes N sessions with hung remove in parallel within one host bound", async () => {
      await withHostTimeoutEnv("1500", async () => {
        const projDir = freshProjectDir("1264-remove");
        const captured = setupPlugin(projDir, {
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
          // N=4 serial would be >=4*1500ms=6000ms; parallel is one 1500ms bound.
          expect(elapsed).toBeLessThan(3000);
        } finally {
          captured.cleanup();
        }
      });
    });

    test("swarm_kill waits for a subtree in parallel within one kill-wait bound", async () => {
      await withEnvVar("TEAMWORK_KILL_WAIT_TIMEOUT_MS", "1500", async () => {
        const projDir = freshProjectDir("1264-kill");
        const captured = setupPlugin(projDir, {
          wait: async () => {
            await new Promise(() => {});
            return {};
          },
        });
        try {
          const run = createRun(projDir, { goal: "kill subtree wait bound" });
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
          // Three serial waits would be >=3*1500ms=4500ms; parallel is one bound.
          expect(elapsed).toBeLessThan(3000);
        } finally {
          captured.cleanup();
        }
      });
    });
  });

  describe("#1265 tokens_used refreshSnapshots is cancellation-aware", () => {
    test("after cancel:true no further session.get calls start and cleanup removes sessions promptly", async () => {
      const projDir = freshProjectDir("1265");
      const events: string[] = [];
      let getCalls = 0;
      let refreshStarts = 0;
      const pendingRefreshResolvers: Array<(value: unknown) => void> = [];
      const removed: string[] = [];
      let created = 0;
      const captured = setupPlugin(projDir, {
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
        const stoppedExtraRefresh = await waitFor(() => refreshStarts > startsAtCancel, 25);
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
      const projDir = freshProjectDir("review-deadline");
      // Gate the model-resolution `get`: it signals when resolution begins
      // and only returns once released, so the test controls exactly when
      // resolution completes relative to the outer budget deadline instead
      // of racing fixed sleeps against it.
      let getStarted = false;
      let releaseGet: () => void = () => undefined;
      const getGate = new Promise<void>((resolve) => {
        releaseGet = () => resolve();
      });
      const captured = setupPlugin(projDir, {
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
        const run = createRun(projDir, { goal: "retained deadline" });
        const childSpec = {
          steps: [{ agent: { prompt: "late", schema: { type: "string" } } }],
        };
        const outerSpec = {
          steps: [
            {
              budget: {
                limits: { max_seconds: 1 },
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
            { sleep: 3000 },
            { return: { $var: "bg" } },
          ],
        };
        outerPromise = runSpec(captured, outerSpec, { runId: run.runId });
        // Release the gated lookup only after the outer budget scope has
        // exited and its 1000ms retained deadline has passed, but while the
        // outer workflow is still in its post-budget sleep step (releasing
        // after outer settlement would cancel the child instead). The wide
        // window (1300ms after get-start vs a 1000ms deadline, inside a 3000ms
        // outer sleep) keeps setup overhead from expiring the budget before
        // the gate is reached.
        let getStartedAt = 0;
        const released = await waitFor(() => {
          if (getStarted && getStartedAt === 0) getStartedAt = Date.now();
          return getStartedAt > 0 && Date.now() >= getStartedAt + 1300;
        }, 5000);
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

  describe("#1266 workflow_run releases abandoned waitMsBeforeAsync timer", () => {
    test("short-lived child exits promptly after an inline-completed workflow", () => {
      const pluginPath = fileURLToPath(new URL("../../src/plugin/index.ts", import.meta.url));
      const childScript = `
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const root = mkdtempSync(join(tmpdir(), "tw-r3-p3-wait-"));
try {
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const proj = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(proj, { recursive: true });
  process.env["XDG_DATA_HOME"] = xdg;
  process.env["XDG_CONFIG_HOME"] = cfg;
  const plugin = (await import(${JSON.stringify(pluginPath)})).default;
  const tools = new Map();
  const cleanup = plugin.setup({
    location: { directory: proj },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    tool: {
      transform: (fn) => fn({ namespace() {}, add: (d) => tools.set(d.name, d) }),
      hook: () => ({ dispose() {} }),
    },
    permission: { hook: () => ({ dispose() {} }) },
    session: {},
    model: { list: async () => ({ data: [] }), default: async () => null },
  });
  const start = Date.now();
  const res = await tools.get("workflow_run").execute(
    {
      description: "wait-timer",
      script: JSON.stringify({ steps: [{ log: "hi" }] }),
      waitMsBeforeAsync: 3000,
    },
    { agent: "coordinator", sessionID: "ses_coord" },
  );
  const parsed = JSON.parse(res.content.map((i) => i.text).join("\\n"));
  console.log("RESULT " + JSON.stringify({ status: parsed.status, elapsed: Date.now() - start }));
  cleanup();
} finally {
  rmSync(root, { recursive: true, force: true });
}
`;
      const result = spawnSync(process.execPath, ["-e", childScript], {
        encoding: "utf8",
        timeout: 1500,
      });
      expect(result.error, `child stderr=${result.stderr}`).toBeUndefined();
      expect(result.status, `child stderr=${result.stderr}`).toBe(0);
      const line = result.stdout
        .split("\n")
        .find((entry) => entry.startsWith("RESULT "));
      expect(line).toBeDefined();
      const parsed = JSON.parse(String(line).slice("RESULT ".length)) as Record<string, unknown>;
      expect(parsed["status"]).toBe("completed");
      expect(Number(parsed["elapsed"])).toBeLessThan(1000);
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
        // Wait for the agent step to finish (context read) so the next step
        // parks in board_wait before cancelling.
        const contextRead = (): boolean =>
          captured.host.calls.some(
            (call) =>
              call.api === "session" &&
              call.method === "context" &&
              asRecord(call.arg)["sessionID"] === child,
          );
        expect(await waitFor(contextRead, 1000)).toBe(true);
        await sleep(10);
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
        }, 30);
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

  describe("#962 call_tool park host timeout and post-settle receipt mutation", () => {
    test("valid park longer than TEAMWORK_HOST_TIMEOUT_MS completes and never mutates after settle", async () => {
      const projDir = freshProjectDir("962-park");
      const captured = setupPlugin(projDir);
      try {
        await withHostTimeoutEnv("60", async () => {
          const run = createRun(projDir, { goal: "962 park" });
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
            steps: [{ call: ["board_wait", { runId: run.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 120 }] }],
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
          expect(elapsed).toBeGreaterThanOrEqual(100);
          expect(getMember(run.runDir, "coordinator").state).toBe("waiting");
          expect(getMember(run.runDir, "coordinator").lastReadSeq).toBe(0);

          appendBoardMessage(run.runDir, { from: "monitor", text: "@coordinator follow-up mention" });
          await sleep(300);
          const after = getMember(run.runDir, "coordinator");
          expect(after.state).toBe("waiting");
          expect(after.lastReadSeq).toBe(0);
        });
      } finally {
        captured.cleanup();
      }
    }, 10_000);

    test("tool call abandoned by host timeout aborts its inner park without mutating receipts after settle", async () => {
      const projDir = freshProjectDir("962-abandon");
      const captured = setupPlugin(projDir);
      let innerPromise: Promise<ToolResult> | undefined;
      try {
        await withHostTimeoutEnv("60", async () => {
          const run = createRun(projDir, { goal: "962 abandoned" });
          const callCtx = {
            agent: "coordinator",
            sessionID: "ses_coord",
            tool: {
              call: async (toolName: string, toolArgs: Record<string, unknown>) => {
                const bare = toolName.replace(/^teamwork_/, "");
                // Host-side latency overrun: the inner park keeps its own
                // 1100ms deadline even though callArgs requested timeoutMs 0.
                innerPromise = tool(captured, bare).execute(
                  { ...toolArgs, timeoutMs: 1100 },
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
          // not the 60ms control-plane env override.
          expect(elapsed).toBeGreaterThanOrEqual(900);

          appendBoardMessage(run.runDir, { from: "monitor", text: "@coordinator follow-up after failure" });
          if (innerPromise !== undefined) {
            await Promise.race([innerPromise.catch(() => undefined), sleep(400)]);
          }
          const coord = getMember(run.runDir, "coordinator");
          expect(coord.state).toBe("waiting");
          expect(coord.lastReadSeq).toBe(0);
        });
      } finally {
        if (innerPromise !== undefined) await Promise.race([innerPromise.catch(() => undefined), sleep(1300)]);
        captured.cleanup();
      }
    }, 10_000);
  });

  describe("#879 monitor_wait aborts on owning workflow cancellation / budget-scope expiry", () => {
    test("cancel during in-workflow call_tool monitor_wait posts no [quota]/[stall] alerts after cancel", async () => {
      const projDir = freshProjectDir("879-cancel");
      const fixture = setupFixture(projDir);
      try {
        const run = createRun(projDir, { goal: "p3-879-cancel-monitor-wait" });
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
        const launch = parseJsonResult(
          await wf(
            {
              description: "879 cancel during monitor_wait",
              runId: run.runId,
              waitMsBeforeAsync: 10,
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
        const cancelled = parseJsonResult(await statusTool({ workflowId, cancel: true }, coordCtx));
        expect(cancelled["status"]).toBe("cancelled");
        expect(cancelled["cancelled"]).toBe(true);
        release();
        await sleep(20);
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
      const projDir = freshProjectDir("879-budget");
      const fixture = setupFixture(projDir);
      try {
        const run = createRun(projDir, { goal: "p3-879-budget-monitor-wait" });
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
        const launch = parseJsonResult(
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
          await sleep(5);
          const current = parseJsonResult(await statusTool({ workflowId }, coordCtx));
          if (current["status"] === "failed") finalPayload = current;
        }
        expect(finalPayload["status"], `workflow did not fail via budget deadline: ${JSON.stringify(finalPayload)}`).toBe(
          "failed",
        );
        const error = errorOf(finalPayload);
        expect(error.name).toBe("BudgetExceeded");
        expect(error.message).toContain("max_seconds");
        release();
        await sleep(20);
        const board = readBoard(run.runDir, 0);
        expect(board.map((message) => message.text)).toEqual(["@worker-a work"]);
        expect(board.some((message) => message.from === "monitor")).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }, 10_000);

    test("control: live in-workflow call_tool monitor_wait still posts [quota] and [stall] alerts", async () => {
      const projDir = freshProjectDir("879-control");
      const fixture = setupFixture(projDir);
      try {
        const run = createRun(projDir, { goal: "p3-879-normal-monitor-wait" });
        addMember(run.runDir, { name: "worker-a", role: "worker", quotaRemaining: 50 });
        bindMemberSession(run.runDir, "worker-a", "ses_879_normal_worker", "worker");
        appendBoardMessage(run.runDir, { from: "coordinator", text: "@worker-a work" });
        fixture.session["get"] = async () => ({
          outcome: "succeeded",
          tokens: { input: 100, output: 0, total: 100 },
        });
        const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_879_normal_coord" };
        const out = parseJsonResult(
          await toolByName(fixture.tools, "workflow_run").execute(
            {
              description: "879 normal monitor_wait inside workflow",
              runId: run.runId,
              script: JSON.stringify({
                steps: [{ call: ["monitor_wait", { runId: run.runId, timeoutMs: 1000 }] }],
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
});

describe("workflow spec, schema, expressions and finish gate", () => {
  describe("#657 P3 agent finish gate allowlist", () => {
    const cases: Array<{ label: string; outcome: string | undefined; completes: boolean }> = [
      { label: "succeeded", outcome: "succeeded", completes: true },
      { label: "Succeeded (family)", outcome: "Succeeded", completes: true },
      { label: "interrupted", outcome: "interrupted", completes: false },
      { label: "error", outcome: "error", completes: false },
      { label: "Error", outcome: "Error", completes: false },
      { label: "Interrupted", outcome: "Interrupted", completes: false },
      { label: "failed", outcome: "failed", completes: false },
      { label: "cancelled", outcome: "cancelled", completes: false },
      { label: "error: timeout", outcome: "error: timeout", completes: false },
      { label: "unknown", outcome: "some-unknown-outcome", completes: false },
      { label: "empty", outcome: "", completes: false },
      { label: "absent", outcome: undefined, completes: false },
    ];

    test("only succeeded-family outcomes complete; every other outcome fails coded WorkflowError", async () => {
      for (const outcomeCase of cases) {
        const captured = setupHost();
        try {
          captured.host.outcomeOverride = outcomeCase.outcome;
          captured.host.assistantForPrompt = () => '"ok-value"';
          const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: `ses_p3_657_gate_${String(outcomeCase.label)}` };
          const script = JSON.stringify({
            steps: [
              {
                agent: {
                  prompt: "hello",
                  schema: { type: "string" },
                  opts: { model: { id: "m", providerID: "p" } },
                },
              },
            ],
          });
          const wf = toolByName(captured.tools, "workflow_run").execute;
          const out = parseJson(await wf({ description: `finish-gate-${outcomeCase.label}`, script }, coordCtx));
          if (outcomeCase.completes) {
            expect(out["status"], `${outcomeCase.label} should complete: ${JSON.stringify(out)}`).toBe("completed");
            expect(JSON.stringify(out)).toContain("ok-value");
          } else {
            expect(out["status"], `${outcomeCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
            const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
            expect(error?.name, `${outcomeCase.label} error name`).toBe("WorkflowError");
            expect(String(error?.message ?? ""), `${outcomeCase.label} message`).toContain("finish gate");
          }
        } finally {
          captured.cleanup();
        }
      }
    });
  });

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
          expect(error["name"]).toBe("ToolError");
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
              const location = asRecord(asRecord(call.arg)["location"]);
              return location["directory"];
            });
          expect(createdLocations.length).toBeGreaterThan(0);
          expect(createdLocations).not.toContain(externalDir);
        } else {
          expect(out["status"]).toBe("failed");
          const error = workflowErrorOf(out);
          expect(error["name"]).toBe("WorkflowError");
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
          expect(error["name"]).toBe("WorkflowError");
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
          expect(error["name"]).toBe("WorkflowError");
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
          expect(error["name"], `${malformedCase.label} error name`).toBe("WorkflowError");
          expect(
            String(error["message"] ?? "").toLowerCase(),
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
        expect(error["name"]).toBe("WorkflowError");
        expect(String(error["message"] ?? "").toLowerCase()).toContain("pattern");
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
          expect(error["name"]).toBe("WorkflowError");
          expect(String(error["message"] ?? "").length).toBeGreaterThan(0);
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
          expect(error["name"]).toBe("WorkflowError");
          const message = String(error["message"] ?? "");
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
        expect(error["name"]).toBe("WorkflowError");
        expect(String(error["message"] ?? "")).toContain("minLength");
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
          expect(error["name"]).toBe("WorkflowError");
          expect(String(error["message"] ?? "")).toMatch(/no assistant text|empty context|finish gate/i);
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

  describe("#963 workflow spec/step/with_budget ignore inherited Object.prototype fields", () => {
    test("spec.steps reads own property only", async () => {
      const projDir = freshProjectDir("963-steps");
      const captured = setupPlugin(projDir);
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
      const projDir = freshProjectDir("963-agentmany");
      const created: string[] = [];
      const prompts: string[] = [];
      const captured = setupPlugin(projDir, {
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
      const projDir = freshProjectDir("963-budget");
      const captured = setupPlugin(projDir);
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
      const projDir = freshProjectDir("964-missing");
      const captured = setupPlugin(projDir);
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
      const projDir = freshProjectDir("964-unknown");
      const captured = setupPlugin(projDir);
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
      const projDir = freshProjectDir("965");
      const captured = setupPlugin(projDir);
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
      const projDir = freshProjectDir("974");
      let created = 0;
      const captured = setupPlugin(projDir, {
        session: {
          create: async () => {
            created += 1;
            return { id: ` ses_pad_${created} ` };
          },
          context: async () => [{ role: "assistant", content: '"ok"' }],
        },
      });
      try {
        const run = createRun(projDir, { goal: "974 padded depth" });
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
        expect({ ...loadWorkflowSessionDepths(projDir) }).toEqual({ ses_pad_1: 1, ses_pad_2: 2 });
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#993 workflow schema shape validation runs before session.create/prompt", () => {
    test("malformed required and $ref fail with zero creates/prompts; valid schema still runs", async () => {
      const projDir = freshProjectDir("993");
      let creates = 0;
      let prompts = 0;
      const captured = setupPlugin(projDir, {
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

  describe("#1436 workflow input that used to be taken silently", () => {
    const refusedSpecs: Array<[string, unknown, RegExp]> = [
      ["an operator that does not exist", { steps: [], result: { $bogus: 1 } }, /unknown operator .*\$bogus/],
      ["an operator next to another key", { steps: [], result: { $var: "x", other: 1 } }, /\$var must be the only key/],
      ["a phase step with two names", { steps: [{ phase: ["one", "two"] }] }, /phase step takes one name/],
      ["half an agent", { steps: [{ budget: { limits: { max_agents: 2.5 }, steps: [] } }] }, /max_agents must be a whole number/],
      ["half a token", { steps: [{ budget: { limits: { max_tokens: 0.5 }, steps: [] } }] }, /max_tokens must be a whole number/],
    ];
    for (const [name, spec, reason] of refusedSpecs) {
      test(`${name} fails the workflow`, async () => {
        const captured = setupHost();
        try {
          const out = await runSpec(captured, spec);
          expect(out["status"]).toBe("failed");
          expect(String(errorOf(out)["message"])).toMatch(reason);
        } finally {
          captured.cleanup();
        }
      });
    }

    test("JSON Schema keywords and data from args are not operators", async () => {
      const captured = setupHost();
      try {
        const out = await runSpec(
          captured,
          { steps: [{ log: { $schema: "s", $defs: { $comment: "c" } } }], result: { $args: true } },
          { args: { $bogus: 1 } },
        );
        expect(out["status"]).toBe("completed");
        expect(out["result"]).toEqual({ $bogus: 1 });
      } finally {
        captured.cleanup();
      }
    });

    test("agentMany.mode may be an expression", async () => {
      const captured = setupHost();
      try {
        const out = await runSpec(
          captured,
          { steps: [{ agentMany: { items: [], prompt: "p", mode: { $get: [{ $args: true }, "mode"] } } }] },
          { args: { mode: "pipeline" } },
        );
        expect(out["status"]).toBe("completed");
      } finally {
        captured.cleanup();
      }
    });

    test("a trajectory the host never answers does not hold up a workflow that has failed", async () => {
      let calls = 0;
      const captured = setupPlugin(freshProjectDir("1436-trajectory"), {
        context: async () => {
          calls += 1;
          if (calls === 1) return await new Promise(() => undefined);
          throw new Error("second read failed");
        },
      });
      try {
        const out = await Promise.race([
          runSpec(captured, {
            steps: [{
              agentMany: { items: ["a", "b"], prompt: { $trajectory: { last: 1 } }, schema: { type: "string" } },
            }],
          }),
          sleep(3_000).then(() => ({ status: "still waiting" }) as Record<string, unknown>),
        ]);
        expect(out["status"]).toBe("failed");
        expect(String(errorOf(out)["message"])).toContain("second read failed");
      } finally {
        captured.cleanup();
      }
    });

    test("a tool call that was under way stops once a parallel sibling has failed", async () => {
      const projDir = freshProjectDir("1436-sibling");
      let releasePrompt = (): void => {};
      const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
      let stop = (): void => {};
      const stopped = new Promise<void>((resolve) => { stop = resolve; });
      let waits = 0;
      let interrupting = false;
      const captured = setupPlugin(projDir, {
        prompt: async (arg: unknown) => {
          if (asRecord(arg)["sessionID"] === "ses_alpha") await promptGate;
          return {};
        },
        // Of the two agents, one keeps running and the other fails.
        wait: async () => {
          waits += 1;
          if (waits > 1) throw new Error("agent failed");
          await stopped;
          return { outcome: "interrupted" };
        },
        // Stopping the running one takes a while: failed, but not settled yet.
        interrupt: async () => {
          interrupting = true;
          await sleep(300);
          stop();
          return {};
        },
      });
      try {
        const run = createRun(projDir, { goal: "sibling" });
        for (const name of ["alpha", "beta", "gamma"]) {
          addMember(run.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
          bindMemberSession(run.runDir, name, `ses_${name}`, "worker");
        }
        const before = getMember(run.runDir, "alpha").state;
        expect(before).not.toBe("working");
        const outPromise = runSpec(captured, {
          steps: [{
            agentMany: {
              items: ["alpha", "beta", "gamma"],
              prompt: { $call: ["swarm_prompt", { runId: run.runId, name: { $template: "{{item}}" }, text: "go on" }] },
              schema: { type: "string" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          }],
        }, { runId: run.runId });
        expect(await waitFor(() => interrupting, 2_000)).toBe(true);
        releasePrompt();
        const out = await outPromise;
        expect(out["status"]).toBe("failed");
        expect(getMember(run.runDir, "beta").state).toBe("working");
        expect(getMember(run.runDir, "alpha").state).toBe(before);
      } finally {
        releasePrompt();
        captured.cleanup();
      }
    });
  });

  describe("#1132 trajectory options read only own properties", () => {
    test("inherited Object.prototype last/types/tools do not alter the trajectory", async () => {
      const captured = setupPlugin(freshProjectDir("1132"), {
        context: async () => [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }],
      });
      const spec = { steps: [{ trajectory: { $var: "missing" } }] };
      const expected = [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }];
      try {
        const clean = await runWorkflow(captured, spec);
        expect(clean["status"]).toBe("completed");
        expect(clean["result"]).toEqual(expected);

        const proto = Object.prototype as Record<string, unknown>;
        proto["last"] = 0;
        try {
          const pollutedLast = await runWorkflow(captured, spec);
          expect(pollutedLast["status"]).toBe("completed");
          expect(pollutedLast["result"]).toEqual(expected);
        } finally {
          delete proto["last"];
        }
        proto["types"] = ["user"];
        try {
          const pollutedTypes = await runWorkflow(captured, spec);
          expect(pollutedTypes["status"]).toBe("completed");
          expect(pollutedTypes["result"]).toEqual(expected);
        } finally {
          delete proto["types"];
        }
        proto["tools"] = ["nonexistent"];
        proto["min_index"] = 9;
        proto["max_index"] = 9;
        try {
          const pollutedBounds = await runWorkflow(captured, spec);
          expect(pollutedBounds["status"]).toBe("completed");
          expect(pollutedBounds["result"]).toEqual(expected);
        } finally {
          delete proto["tools"];
          delete proto["min_index"];
          delete proto["max_index"];
        }
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1133 trajectory bounds by min_index/max_index and requires last >= 1", () => {
    test("min_index/max_index filter step.index inclusively and last:0 fails loudly", async () => {
      const captured = setupPlugin(freshProjectDir("1133"), {
        context: async () => [
          { role: "user", text: "m0", index: 0 },
          { role: "assistant", text: "m1", index: 1 },
          { role: "user", text: "m2", index: 2 },
          { role: "assistant", text: "m3", index: 3 },
        ],
      });
      try {
        const bounded = await runWorkflow(captured, {
          steps: [{ trajectory: { min_index: 1, max_index: 2 } }],
        });
        expect(bounded["status"], JSON.stringify(bounded)).toBe("completed");
        expect(bounded["result"]).toEqual([
          { role: "assistant", text: "m1", index: 1 },
          { role: "user", text: "m2", index: 2 },
        ]);

        const fromZero = await runWorkflow(captured, {
          steps: [{ trajectory: { min_index: 0, max_index: 1 } }],
        });
        expect(fromZero["status"], JSON.stringify(fromZero)).toBe("completed");
        expect(fromZero["result"]).toEqual([
          { role: "user", text: "m0", index: 0 },
          { role: "assistant", text: "m1", index: 1 },
        ]);

        const capped = await runWorkflow(captured, {
          steps: [{ trajectory: { max_index: 2 } }],
        });
        expect(capped["status"], JSON.stringify(capped)).toBe("completed");
        expect((capped["result"] as unknown[]).length).toBe(3);

        const lastZero = await runWorkflow(captured, {
          steps: [{ trajectory: { last: 0 } }],
        });
        expect(lastZero["status"]).toBe("failed");
        const lastZeroError = errorOf(lastZero);
        expect(lastZeroError["name"]).toBe("WorkflowError");
        expect(String(lastZeroError["message"])).toContain("positive integer");

        const lastOne = await runWorkflow(captured, {
          steps: [{ trajectory: { last: 1 } }],
        });
        expect(lastOne["status"]).toBe("completed");
        expect(lastOne["result"]).toEqual([{ role: "assistant", text: "m3", index: 3 }]);
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1140 workflow spec rejects unknown top-level fields", () => {
    test("bogus/typo top-level fields fail with WorkflowError while valid result works", async () => {
      const captured = setupPlugin(freshProjectDir("1140"));
      try {
        const bogus = await runWorkflow(captured, { steps: [{ log: "hi" }], bogus: 1 });
        expect(bogus["status"]).toBe("failed");
        const bogusError = errorOf(bogus);
        expect(bogusError["name"]).toBe("WorkflowError");
        expect(String(bogusError["message"])).toContain("unknown field bogus");
        expect(String(bogusError["message"])).toContain("allowed: steps, result");

        const typo = await runWorkflow(captured, { steps: [{ log: "hi" }], resultt: 1 });
        expect(typo["status"]).toBe("failed");
        expect(String(errorOf(typo)["message"])).toContain("unknown field resultt");

        const both = await runWorkflow(captured, {
          steps: [{ log: "hi" }],
          result: "ok",
          resultt: 1,
        });
        expect(both["status"]).toBe("failed");
        expect(String(errorOf(both)["message"])).toContain("resultt");

        const valid = await runWorkflow(captured, { steps: [{ log: "hi" }], result: "ok" });
        expect(valid["status"]).toBe("completed");
        expect(valid["result"]).toBe("ok");
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1142 nested budget.steps count toward the 512-step cap", () => {
    test("a nested budget tree over 512 steps fails before executing host calls", async () => {
      const captured = setupPlugin(freshProjectDir("1142"));
      try {
        const makeTree = (depth: number): Record<string, unknown> =>
          depth === 0
            ? { call: ["noop", {}] }
            : { budget: { limits: {}, steps: [makeTree(depth - 1), makeTree(depth - 1)] } };
        let hostCalls = 0;
        const callCtx: ToolCallContext = {
          agent: "coordinator",
          sessionID: "ses_coord",
          tool: {
            call: async () => {
              hostCalls += 1;
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        };
        const out = await runWorkflow(captured, { steps: [makeTree(10)] }, {}, callCtx);
        expect(out["status"]).toBe("failed");
        const error = errorOf(out);
        expect(error["name"]).toBe("WorkflowError");
        expect(String(error["message"])).toContain("512-step cap");
        expect(hostCalls).toBe(0);

        const flat = await runWorkflow(
          captured,
          { steps: Array.from({ length: 513 }, () => ({ log: "x" })) },
          {},
          callCtx,
        );
        expect(flat["status"]).toBe("failed");
        expect(String(errorOf(flat)["message"])).toContain("512-step cap");

        let nestedHostCalls = 0;
        const nestedCtx: ToolCallContext = {
          ...coordCtx,
          tool: {
            call: async () => {
              nestedHostCalls += 1;
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        };
        const underCap = await runWorkflow(captured, { steps: [makeTree(8)] }, {}, nestedCtx);
        expect(underCap["status"], JSON.stringify(underCap)).toBe("completed");
        expect(nestedHostCalls).toBe(256);
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1146 schema shape validation walks $defs/definitions", () => {
    test("malformed entries and $ref under $defs/definitions fail before session creation", async () => {
      const captured = setupPlugin(freshProjectDir("1146"));
      const specFor = (schema: unknown): Record<string, unknown> => ({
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
      try {
        const control = await runWorkflow(
          captured,
          specFor({ type: "object", properties: { a: { type: 5 } } }),
        );
        expect(control["status"]).toBe("failed");
        expect(String(errorOf(control)["message"])).toContain("agent schema invalid");

        const defsType = await runWorkflow(
          captured,
          specFor({ type: "object", $defs: { x: { type: 5 } } }),
        );
        expect(defsType["status"], JSON.stringify(defsType)).toBe("failed");
        expect(errorOf(defsType)["name"]).toBe("WorkflowError");
        expect(String(errorOf(defsType)["message"])).toContain("$defs");
        expect(String(errorOf(defsType)["message"])).toContain("type must be");

        const defsRef = await runWorkflow(
          captured,
          specFor({ type: "object", $defs: { x: { $ref: "#/$defs/x" } } }),
        );
        expect(defsRef["status"], JSON.stringify(defsRef)).toBe("failed");
        expect(errorOf(defsRef)["name"]).toBe("WorkflowError");
        expect(String(errorOf(defsRef)["message"])).toContain("unsupported JSON Schema keyword");
        expect(String(errorOf(defsRef)["message"])).toContain("$ref");

        const definitionsType = await runWorkflow(
          captured,
          specFor({ type: "object", definitions: { x: { type: 5 } } }),
        );
        expect(definitionsType["status"], JSON.stringify(definitionsType)).toBe("failed");
        expect(errorOf(definitionsType)["name"]).toBe("WorkflowError");
        expect(String(errorOf(definitionsType)["message"])).toContain("definitions");
        expect(captured.tracker.created).toEqual([]);
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1148 deeply nested schema fails with controlled WorkflowError", () => {
    test("8000-level allOf schema does not leak RangeError", async () => {
      const captured = setupPlugin(freshProjectDir("1148"));
      try {
        const depth = 8000;
        const nested = '{"allOf":['.repeat(depth) + '{"type":"object"}' + "]}".repeat(depth);
        const script =
          '{"steps":[{"agent":{"prompt":"p","opts":{"model":{"id":"m","providerID":"p"}},"schema":' +
          nested +
          "}}]}";
        const result = await tool(captured, "workflow_run").execute(
          { description: "deep-schema", script },
          coordCtx,
        );
        const out = parseJsonResult(result);
        expect(out["status"]).toBe("failed");
        const error = errorOf(out);
        expect(error["name"]).toBe("WorkflowError");
        expect(String(error["message"])).not.toContain("Maximum call stack");
        expect(String(error["message"])).toContain("schema");
        expect(String(error["message"])).toContain("depth");
        expect(captured.tracker.created).toEqual([]);
      } finally {
        captured.cleanup();
      }
    });
  });
});

describe("monitor_wait, authority and permission guards", () => {
  describe("#724 bound lead claiming coordinator vetoed on swarm_channel and monitor_wait", () => {
    interface BindingFixture {
      fx: Captured;
      runId: string;
      runDir: string;
      leadCtx: ToolCallContext;
      coordCtx: ToolCallContext;
    }

    function bindingFixture(goal: string): BindingFixture {
      const projDir = freshProjectDir("binding");
      const handle = createRun(projDir, { goal });
      addMember(handle.runDir, { name: "lead", role: "coordinator" });
      bindMemberSession(handle.runDir, "lead", "ses_lead", "coordinator");
      addMember(handle.runDir, { name: "alice" });
      const fx = createFixture({ projectDir: projDir });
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

  describe("#740 workflow_status binding veto for no-runId workflows", () => {
    interface StatusBindingFixture {
      fx: Captured;
      coordCtx: ToolCallContext;
      spoofCtx: ToolCallContext;
    }

    function statusBindingFixture(goal: string): StatusBindingFixture {
      const projDir = freshProjectDir("wfstatus");
      const handle = createRun(projDir, { goal, xdgDataHome: xdgDir });
      addMember(
        handle.runDir,
        { name: "boundworker", role: "worker", workspace: { mode: "inherit" } },
        { xdgDataHome: xdgDir },
      );
      bindMemberSession(handle.runDir, "boundworker", "ses_bound_worker", "worker", {
        xdgDataHome: xdgDir,
      });
      const fx = createFixture({ projectDir: projDir });
      return {
        fx,
        coordCtx: { agent: "coordinator", sessionID: "ses_coordinator" },
        spoofCtx: { agent: "coordinator", sessionID: "ses_bound_worker" },
      };
    }

    function slowScript(): string {
      return JSON.stringify({ steps: [{ sleep: 60000 }] });
    }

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

  describe("#780 verifier shell mutation guard covers GNU long options and redirection forms", () => {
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

  describe("#719 P2 swarm_status session.get budget and abort", () => {
    function addBoundMembers(names: readonly string[]): ReturnType<typeof createRun> {
      const handle = createRun(projectDir, { goal: "status timeout probe" });
      for (const [index, name] of names.entries()) {
        addMember(handle.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
        bindMemberSession(handle.runDir, name, `ses_bound_${index}`, "worker");
      }
      return handle;
    }

    test("already-aborted scan skips every host session.get and still renders all member lines", async () => {
      const handle = addBoundMembers(["w0", "w1", "w2", "w3", "w4"]);
      let getCalls = 0;
      const captured = createFixture({
        session: {
          get: () => {
            getCalls += 1;
            return new Promise(() => {});
          },
        },
      });
      try {
        const status = toolByName(captured.tools, "swarm_status");
        const measured = await withHostTimeoutEnv("5000", async () => {
          const started = Date.now();
          const result = await status.execute(
            { runId: handle.runId },
            { ...coordCtx, signal: { aborted: true } },
          );
          return { result, elapsedMs: Date.now() - started };
        });
        const text = resultText(measured.result);
        expect(text.startsWith("ERROR:")).toBe(false);
        const lines = text.split("\n");
        expect(lines[0]).toContain(`runId=${handle.runId}`);
        for (const name of ["w0", "w1", "w2", "w3", "w4"]) {
          const line = lines.find((candidate) => candidate.startsWith(`${name} `)) ?? "";
          expect(line).not.toBe("");
          expect(line).toContain("tokens=unknown");
          expect(line).toContain("sessionLookup=failed");
        }
        expect(getCalls).toBe(0);
        // Waiting out even one host bound would take 5000ms.
        expect(measured.elapsedMs).toBeLessThan(5000);
        expect(
          captured.warnings.some((warn) => warn.includes("swarm_status")),
          `expected a swarm_status WARN, got: ${captured.warnings.join(" | ")}`,
        ).toBe(true);
      } finally {
        captured.cleanup();
      }
    });

    test("active scan runs all session.get lookups in parallel within the per-call budget", async () => {
      const handle = addBoundMembers(["w0", "w1", "w2", "w3", "w4"]);
      let getCalls = 0;
      const captured = createFixture({
        session: {
          get: () => {
            getCalls += 1;
            return new Promise(() => {});
          },
        },
      });
      try {
        const status = toolByName(captured.tools, "swarm_status");
        const measured = await withHostTimeoutEnv("1000", async () => {
          const started = Date.now();
          const result = await status.execute(
            { runId: handle.runId },
            { ...coordCtx, signal: { aborted: false } },
          );
          return { result, elapsedMs: Date.now() - started };
        });
        const text = resultText(measured.result);
        expect(text.startsWith("ERROR:")).toBe(false);
        const lines = text.split("\n");
        expect(lines[0]).toContain(`runId=${handle.runId}`);
        for (const name of ["w0", "w1", "w2", "w3", "w4"]) {
          const line = lines.find((candidate) => candidate.startsWith(`${name} `)) ?? "";
          expect(line).not.toBe("");
          expect(line).toContain("tokens=unknown");
          expect(line).toContain("sessionLookup=failed");
        }
        expect(getCalls).toBe(5);
        // Serial 5*1000ms would exceed this; one parallel host bound stays below.
        expect(measured.elapsedMs).toBeLessThan(2500);
        expect(
          captured.warnings.some((warn) =>
            warn.includes("swarm_status session.get best-effort failures"),
          ),
          `expected a swarm_status session.get WARN, got: ${captured.warnings.join(" | ")}`,
        ).toBe(true);
      } finally {
        captured.cleanup();
      }
    });

    test("partial scan preserves derived state/tokens for resolved members and marks failed/hung ones", async () => {
      const handle = createRun(projectDir, { goal: "status partial scan probe" });
      for (const [name, sessionID] of [
        ["okone", "ses_partial_ok"],
        ["throwone", "ses_partial_throw"],
        ["hangone", "ses_partial_hang"],
      ] as const) {
        addMember(handle.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
        bindMemberSession(handle.runDir, name, sessionID, "worker");
      }
      addMember(handle.runDir, { name: "unboundone", role: "worker", workspace: { mode: "inherit" } });
      const captured = createFixture({
        session: {
          get: (arg?: unknown) => {
            const sessionID = String(asRecord(arg)["sessionID"] ?? "");
            if (sessionID === "ses_partial_ok") {
              return Promise.resolve({
                time: { busy: Date.now(), idle: 0 },
                tokens: { input: 10, output: 5, reasoning: 2 },
                model: { id: "host-model" },
              });
            }
            if (sessionID === "ses_partial_throw") {
              return Promise.reject(new Error("host get failed"));
            }
            return new Promise(() => {});
          },
        },
      });
      try {
        const status = toolByName(captured.tools, "swarm_status");
        const text = await withHostTimeoutEnv("60", async () => {
          const result = await status.execute({ runId: handle.runId }, coordCtx);
          return resultText(result);
        });
        expect(text.startsWith("ERROR:")).toBe(false);
        const lines = text.split("\n");
        expect(lines[0]).toContain(`runId=${handle.runId}`);
        const lineFor = (name: string): string =>
          lines.find((line) => line.startsWith(`${name} `)) ?? "";

        const okLine = lineFor("okone");
        expect(okLine).toContain("state=working");
        expect(okLine).toContain("tokens=17");
        expect(okLine).not.toContain("sessionLookup=failed");

        const throwLine = lineFor("throwone");
        expect(throwLine).toContain("sessionLookup=failed");
        expect(throwLine).toContain("tokens=unknown");

        const unboundLine = lineFor("unboundone");
        expect(unboundLine).toContain("session=unbound");
        expect(unboundLine).toContain("tokens=unknown");
        expect(unboundLine).not.toContain("sessionLookup=failed");

        const hangLine = lineFor("hangone");
        expect(hangLine).toContain("sessionLookup=failed");
        expect(hangLine).toContain("tokens=unknown");

        expect(
          captured.warnings.some((warn) => warn.includes("swarm_status")),
          `expected a swarm_status WARN, got: ${captured.warnings.join(" | ")}`,
        ).toBe(true);
      } finally {
        captured.cleanup();
      }
    });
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
          await Promise.resolve();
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
          await Promise.resolve();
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
          await Promise.resolve();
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

  describe("#1020 coordinator-authored plugin board posts update coordinator receipt", () => {
    test("swarm_title, swarm_add brief, and swarm_kill notice leave monitor_wait not stalled", async () => {
      const projDir = freshProjectDir("1020");
      const captured = setupPlugin(projDir);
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
          const run = createRun(projDir, { goal: `receipt probe ${probe.kind}` });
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

  describe("#959 monitor_wait excludes monitor-N shard names from live/working predicates", () => {
    test("monitor-1 worker shard is not a live non-monitor member (dormant no-live-members)", async () => {
      const projDir = freshProjectDir("959-dormant");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "959 dormant" });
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
      const projDir = freshProjectDir("959-fresh");
      let runDir = "";
      let killed = false;
      const captured = setupPlugin(projDir, {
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
        const run = createRun(projDir, { goal: "959 fresh" });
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
      const projDir = freshProjectDir("960");
      let runDir = "";
      let injected = false;
      const captured = setupPlugin(projDir, {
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
        const run = createRun(projDir, { goal: "960 done guard" });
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

  describe("#1050 concurrent monitor_wait calls dedupe [quota]/[error] posts", () => {
    test("two concurrent quota scans post one [quota] notice per member+allowance", async () => {
      const projDir = freshProjectDir("1050-quota");
      let getCount = 0;
      let releaseBoth = (): void => {};
      const bothStarted = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      const captured = setupPlugin(projDir, {
        session: {
          get: async () => {
            getCount += 1;
            if (getCount >= 2) releaseBoth();
            await bothStarted;
            return { outcome: "succeeded", tokens: { input: 120, output: 40, reasoning: 0 }, time: {} };
          },
        },
      });
      try {
        const run = createRun(projDir, { runId: "mon-1050-quota" });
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
      const projDir = freshProjectDir("1050-error");
      let getCount = 0;
      let releaseBoth = (): void => {};
      const bothStarted = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      const captured = setupPlugin(projDir, {
        session: {
          get: async () => {
            getCount += 1;
            if (getCount >= 2) releaseBoth();
            await bothStarted;
            return { outcome: "error", tokens: { input: 1, output: 0, reasoning: 0 }, time: {} };
          },
        },
      });
      try {
        const run = createRun(projDir, { runId: "mon-1050-error" });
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

  describe("#1139 monitor_wait timeout report is freshly re-read after the quota scan", () => {
    test("timeout after scan kill reports a fresh non-stalled report", async () => {
      const projDir = freshProjectDir("1139");
      const run = createRun(projDir, { goal: "stale timeout report" });
      const timeoutMs = 500;
      addMember(run.runDir, { name: "alice", role: "worker", quotaRemaining: 100 });
      bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      let killed = false;
      const captured = setupPlugin(projDir, {
        get: async () => {
          if (!killed) {
            // Kill at once, then block past the call deadline, so a slow
            // machine cannot let the deadline land before the kill.
            killed = true;
            markMemberKilled(run.runDir, "coordinator");
            markMemberKilled(run.runDir, "alice");
            Bun.sleepSync(timeoutMs);
          }
          return { tokens: {}, outcome: "succeeded" };
        },
      });
      try {
        const result = await tool(captured, "monitor_wait").execute(
          { runId: run.runId, timeoutMs },
          coordCtx,
        );
        const out = parseJsonResult(result);
        const report = asRecord(out["report"]);
        expect(out["outcome"]).toBe("timeout");
        expect(report["stalled"]).toBe(false);
        const waitingOn = Array.isArray(report["waitingOn"]) ? (report["waitingOn"] as unknown[]) : [];
        expect(waitingOn).not.toContain("coordinator");
        expect(waitingOn).not.toContain("alice");
        const states = listMembers(run.runDir)
          .map((member) => `${member.name}:${member.state}`)
          .sort();
        expect(states).toEqual(["alice:killed", "coordinator:killed"]);
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1141 monitor_wait description matches rejected out-of-range timeoutMs", () => {
    test("description does not promise clamping and runtime still rejects out-of-range values", async () => {
      const projDir = freshProjectDir("1141");
      const run = createRun(projDir, { goal: "timeout range" });
      const captured = setupPlugin(projDir);
      try {
        const description = tool(captured, "monitor_wait").description;
        expect(description).not.toContain("clamp");
        expect(description).toContain("0..55000");
        for (const timeoutMs of [55001, -1]) {
          const result = await tool(captured, "monitor_wait").execute(
            { runId: run.runId, timeoutMs },
            coordCtx,
          );
          const text = resultText(result);
          expect(text.startsWith("ERROR:")).toBe(true);
          expect(text).toContain("timeoutMs must be an integer between 0 and 55000");
        }
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1151 monitor_wait revalidates bound authority after await", () => {
    test("bound monitor killed during quota scan posts no alert and returns denial", async () => {
      const projDir = freshProjectDir("1151");
      const run = createRun(projDir, { goal: "mid-call kill" });
      addMember(run.runDir, { name: "monitor-1", role: "monitor" });
      bindMemberSession(run.runDir, "monitor-1", "ses-mon", "monitor", { role: "monitor" });
      addMember(run.runDir, { name: "w1", role: "worker" });
      bindMemberSession(run.runDir, "w1", "ses-w1", "worker");
      let killed = false;
      const captured = setupPlugin(projDir, {
        get: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          if (sid === "ses-mon" && !killed) {
            killed = true;
            markMemberKilled(run.runDir, "monitor-1");
          }
          return { busy: false, idle: true, outcome: "succeeded", tokens: { total: 0 } };
        },
      });
      try {
        const result = await tool(captured, "monitor_wait").execute(
          { runId: run.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses-mon" },
        );
        const text = resultText(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("monitor_wait denied");
        expect(text).toContain("killed");
        expect(readBoard(run.runDir, 0)).toEqual([]);
        expect(getMember(run.runDir, "monitor-1").state).toBe("killed");
      } finally {
        captured.cleanup();
      }
    });

    test("killed monitor performs no quota/error posts, state writes or dedupe writes during mid-scan deny", async () => {
      const projDir = freshProjectDir("1151-scan-side-effects");
      const run = createRun(projDir, { goal: "mid-call kill scan side effects" });
      addMember(run.runDir, { name: "monitor-1", role: "monitor" });
      bindMemberSession(run.runDir, "monitor-1", "ses-mon", "monitor", { role: "monitor" });
      addMember(run.runDir, { name: "w1", role: "worker", quotaRemaining: 5 });
      bindMemberSession(run.runDir, "w1", "ses-w1", "worker");
      const stateBefore = getMember(run.runDir, "w1").state;
      let armed = true;
      const captured = setupPlugin(projDir, {
        get: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          if (sid === "ses-mon" && armed) {
            armed = false;
            markMemberKilled(run.runDir, "monitor-1");
          }
          if (sid === "ses-w1") {
            return {
              id: sid,
              outcome: "error",
              tokens: { input: 5, output: 0, reasoning: 0 },
              time: { idle: 1 },
            };
          }
          return { id: sid, outcome: "succeeded", tokens: { total: 0 }, time: { idle: 1 } };
        },
      });
      try {
        const boardBefore = readBoard(run.runDir, 0);
        const denied = await tool(captured, "monitor_wait").execute(
          { runId: run.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses-mon" },
        );
        const deniedText = resultText(denied);
        expect(deniedText.startsWith("ERROR:")).toBe(true);
        expect(deniedText).toContain("monitor_wait denied");
        expect(deniedText).toContain("killed");
        const boardAfterDenied = readBoard(run.runDir, 0);
        expect(boardAfterDenied).toHaveLength(boardBefore.length);
        expect(boardAfterDenied.filter((message) => message.from === "monitor")).toEqual([]);
        expect(getMember(run.runDir, "w1").state).toBe(stateBefore);

        // No warnedQuota dedupe leak on denied authority: restore the bound
        // monitor record in the registry (test-only repair) and rerun the same
        // caller key; the authorized scan must still post both quota and error.
        const membersPath = join(run.runDir, "members.json");
        const registryDoc = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
        const registryMembers = registryDoc["members"];
        expect(Array.isArray(registryMembers)).toBe(true);
        const monitorRecord = (registryMembers as Record<string, unknown>[]).find(
          (entry) => entry["name"] === "monitor-1",
        );
        expect(monitorRecord).toBeDefined();
        if (monitorRecord === undefined) throw new Error("monitor-1 record missing");
        monitorRecord["state"] = "waiting";
        delete monitorRecord["killedAt"];
        writeFileSync(membersPath, `${JSON.stringify(registryDoc, null, 2)}\n`, "utf8");

        const allowed = await tool(captured, "monitor_wait").execute(
          { runId: run.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses-mon" },
        );
        const allowedText = resultText(allowed);
        expect(allowedText.startsWith("ERROR:")).toBe(false);
        const texts = readBoard(run.runDir, 0).map((message) => String(message.text));
        expect(
          texts.some((text) => text.startsWith("@w1 [quota]") && text.includes("declared allowance 5")),
          JSON.stringify(texts),
        ).toBe(true);
        expect(
          texts.some((text) => text.startsWith("@w1 [error]") && text.includes("outcome=error")),
          JSON.stringify(texts),
        ).toBe(true);
        expect(getMember(run.runDir, "w1").state).toBe("error");
      } finally {
        captured.cleanup();
      }
    });
  });

  describe("#1268 monitor_wait notice dedupe keys do not collide", () => {
    test("member error with allowance 5 and member 5 with error outcome both notify", async () => {
      const projDir = freshProjectDir("1268");
      const run = createRun(projDir, { goal: "warned key collision" });
      addMember(run.runDir, { name: "error", role: "worker", quotaRemaining: 5 });
      bindMemberSession(run.runDir, "error", "ses-error", "worker");
      addMember(run.runDir, { name: "5", role: "worker" });
      bindMemberSession(run.runDir, "5", "ses-5", "worker");
      const captured = setupPlugin(projDir, {
        get: async (arg?: unknown) => {
          const sid = String(asRecord(arg)["sessionID"] ?? "");
          if (sid === "ses-error") {
            return {
              id: sid,
              outcome: "succeeded",
              tokens: { input: 5, output: 0, reasoning: 0 },
              time: { idle: 1 },
            };
          }
          if (sid === "ses-5") {
            return {
              id: sid,
              outcome: "error",
              tokens: { input: 0, output: 0, reasoning: 0 },
              time: { idle: 1 },
            };
          }
          return { id: sid, outcome: "succeeded", tokens: { input: 0, output: 0, reasoning: 0 } };
        },
      });
      try {
        await tool(captured, "monitor_wait").execute({ runId: run.runId, timeoutMs: 0 }, coordCtx);
        const texts = readBoard(run.runDir, 0).map((message) => String(message.text));
        expect(
          texts.some(
            (text) => text.startsWith("@error [quota]") && text.includes("declared allowance 5"),
          ),
          JSON.stringify(texts),
        ).toBe(true);
        expect(
          texts.some(
            (text) => text.startsWith("@5 [error]") && text.includes("outcome=error"),
          ),
          JSON.stringify(texts),
        ).toBe(true);
        expect(getMember(run.runDir, "5").state).toBe("error");
      } finally {
        captured.cleanup();
      }
    });
  });
});

describe("swarm_add, channels and spawn-depth guarantees", () => {
  describe("#657 P3 workflow-depth provenance pruning at the cap", () => {
    test("at-cap store with dead entries: new spawn-depth persist succeeds, bound + pending entries preserved", async () => {
      const captured = setupHost();
      try {
        const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_657_cap_root" };
        const run = createRun(projectDir, { goal: "p3 657 depth cap" });
        addMember(run.runDir, { name: "anchor", role: "worker", workspace: { mode: "inherit" } });
        const boundID = "ses_p3_657_bound_anchor";
        bindMemberSession(run.runDir, "anchor", boundID, "worker");
        const pendingID = "ses_p3_657_dead_7";
        const seeded: Record<string, number> = { [boundID]: 1, [pendingID]: 1 };
        for (let i = 0; i < 4095; i += 1) seeded[`ses_p3_657_dead_${i}`] = 1;
        // pendingID is dead_7 already counted above ("ses_p3_657_dead_7" from
        // the loop i=7); seeded size is 4096 (bound + 4095 dead incl. pending).
        expect(Object.keys(seeded)).toHaveLength(4096);
        saveWorkflowSessionDepths(projectDir, seeded);
        // ses_p3_657_dead_7 is pending removal (written after setup so the
        // setup-time retry cannot clear it first): provably NOT dead.
        writeFileSync(
          join(run.runDir, "pending-session-removals.json"),
          `${JSON.stringify({ version: 1, pending: [pendingID] }, null, 2)}\n`,
        );
        const swarmAdd = toolByName(captured.tools, "swarm_add").execute;
        const res = await swarmAdd(
          { runId: run.runId, name: "fresh", brief: "hello brief", model: { id: "m", providerID: "p" } },
          coordCtx,
        );
        const text = resultText(res);
        expect(text.startsWith("ERROR:")).toBe(false);
        const parsed = parseJson(res);
        const members = parsed["members"] as Array<Record<string, unknown>> | undefined;
        const freshSessionID = String(members?.[0]?.["sessionID"] ?? "");
        expect(freshSessionID).not.toBe("");
        expect(captured.host.promptTexts.get(freshSessionID) ?? "").toContain("hello brief");
        const depths = loadWorkflowSessionDepths(projectDir);
        expect(depths[boundID]).toBe(1);
        expect(depths[pendingID]).toBe(1);
        expect(depths[freshSessionID]).toBeDefined();
        expect(depths["ses_p3_657_dead_1000"]).toBeUndefined();
        expect(Object.keys(depths).length).toBeLessThan(4096);
        expect(getMember(run.runDir, "anchor").sessionID).toBe(boundID);
      } finally {
        captured.cleanup();
      }
    });

    test("at-cap store with no dead entries: persist refuses naming the store and remedy, map unchanged", () => {
      const seeded: Record<string, number> = {};
      const protectedIDs: string[] = [];
      for (let i = 0; i < 4096; i += 1) {
        const id = `ses_p3_657_live_${i}`;
        seeded[id] = 1;
        protectedIDs.push(id);
      }
      saveWorkflowSessionDepths(projectDir, seeded);
      let thrown: string | null = null;
      try {
        saveWorkflowSessionDepth(projectDir, "ses_p3_657_new_live", 1, undefined, protectedIDs);
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      expect(thrown).not.toBeNull();
      expect(String(thrown)).toContain("workflow-depths.json");
      expect(loadWorkflowSessionDepths(projectDir)["ses_p3_657_new_live"]).toBeUndefined();
      expect(Object.keys(loadWorkflowSessionDepths(projectDir))).toHaveLength(4096);
    });
  });

  describe("#1087 swarm_add preflights all plans before any side effect", () => {
    test("killed-member refusal in later shard leaves no member/workspace/session/bind/board/prompt", async () => {
      const projDir = freshProjectDir("1087-killed");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "fanout killed shard" });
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
      const projDir = freshProjectDir("1087-bound-conflict");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "fanout bound conflict" });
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

  describe("#1128 swarm_add resume applies explicit channels", () => {
    test("unbound resume subscribes channels and posts the brief in the first channel", async () => {
      const projDir = freshProjectDir("1128-unbound");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "channels unbound resume" });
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
      const projDir = freshProjectDir("1128-bound");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "channels bound resume" });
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
      const projDir = freshProjectDir("1128-refuse");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "channels refuse" });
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
      const projDir = freshProjectDir("1128-bound-existing-brief");
      const captured = setupPlugin(projDir);
      try {
        const run = createRun(projDir, { goal: "channels bound existing brief" });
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
});


