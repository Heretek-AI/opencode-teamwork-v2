import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  PluginContext,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  listMembers,
  markMemberKilled,
  readBoard,
} from "../../src/core/index.ts";

// Isolate the XDG store and config BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts / p2-plugin-* setup).
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-valb-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const worktreeRoot = fileURLToPath(new URL("../..", import.meta.url));
const pluginUrl = pathToFileURL(join(worktreeRoot, "src/plugin/index.ts")).href;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

type HostCall = { api: "session" | "model"; method: string; arg: unknown };
type AsyncHostFn = (arg?: unknown) => Promise<unknown>;

interface HostState {
  calls: HostCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removed: Set<string>;
  interrupted: string[];
  promptTexts: Map<string, string>;
  created: string[];
  onCreate: ((arg?: unknown) => void) | undefined;
}

function newHostState(): HostState {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removed: new Set(),
    interrupted: [],
    promptTexts: new Map(),
    created: [],
    onCreate: undefined,
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostState): Record<string, AsyncHostFn> {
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
      host.onCreate?.(arg);
      fakeSessionCounter += 1;
      const id = `ses_p3fake_${fakeSessionCounter}`;
      host.created.push(id);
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
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } },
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
      const input = record("interrupt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.interrupted.push(sessionID);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removed.add(sessionID);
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

function fakeModelApi(host: HostState): Record<string, AsyncHostFn> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return { data: [{ id: "m", providerID: "p", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return { data: { id: "m", providerID: "p" } };
    },
  };
}

interface Fixture {
  tools: ToolDefinition[];
  host: HostState;
  ctx: PluginContext;
  session: Record<string, AsyncHostFn>;
  model: Record<string, AsyncHostFn>;
  cleanup: () => string[];
}

function createFixture(): Fixture {
  const tools: ToolDefinition[] = [];
  const host = newHostState();
  const session = fakeSessionApi(host);
  const model = fakeModelApi(host);
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, host, ctx, session, model, cleanup };
}

function toolByName(fixture: Fixture, name: string): ToolDefinition {
  const tool = fixture.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsedJson(result: ToolResult): Record<string, unknown> {
  return asRecord(JSON.parse(resultText(result)));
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

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_valb_coord" };

test("#626 hook registrar Promise rejections are caught with WARN and never noted registered", () => {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-626-"));
  try {
    const probePath = join(root, "probe.ts");
    const probeSource = `
const warnings = [];
const infos = [];
const unhandled = [];
const originalWarn = console.warn;
const originalInfo = console.info;
console.warn = (...args) => { warnings.push(args.map((arg) => String(arg)).join(" ")); };
console.info = (...args) => { infos.push(args.map((arg) => String(arg)).join(" ")); };
process.on("unhandledRejection", (reason) => { unhandled.push(String(reason)); });
const { default: plugin } = await import(${JSON.stringify(pluginUrl)});
const tools = [];
const cleanup = plugin.setup({
  location: { directory: process.env["PROBE_PROJECT"] ?? "" },
  tool: {
    transform(fn) {
      fn({ namespace() {}, add(tool) { tools.push(tool); } });
    },
    hook(name) {
      return Promise.reject(new Error("host registrar rejected: " + name));
    },
  },
  permission: {
    hook(name) {
      return Promise.reject(new Error("host registrar rejected: " + name));
    },
  },
});
const setupReturned = typeof cleanup === "function";
await new Promise((resolve) => setTimeout(resolve, 120));
const notes = cleanup().filter((note) => !note.startsWith("cleanup:"));
console.warn = originalWarn;
console.info = originalInfo;
process.stdout.write("PROBE_RESULT:" + JSON.stringify({ setupReturned, tools: tools.length, warnings, infos, unhandled, notes }) + "\\n");
`;
    writeFileSync(probePath, probeSource, "utf8");
    const result = spawnSync(process.execPath, [probePath], {
      cwd: worktreeRoot,
      env: {
        ...process.env,
        XDG_DATA_HOME: join(root, "xdg"),
        XDG_CONFIG_HOME: join(root, "config"),
        PROBE_PROJECT: projectDir,
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    if (result.error !== undefined) throw result.error;
    expect(result.status, `hook probe failed: ${result.stderr}`).toBe(0);
    const line = result.stdout
      .split("\n")
      .reverse()
      .find((entry) => entry.startsWith("PROBE_RESULT:"));
    if (line === undefined) {
      throw new Error(`missing PROBE_RESULT: stdout=${result.stdout} stderr=${result.stderr}`);
    }
    const payload = JSON.parse(line.slice("PROBE_RESULT:".length)) as Record<string, unknown>;
    expect(payload["setupReturned"]).toBe(true);
    expect(Number(payload["tools"])).toBeGreaterThan(0);
    const unhandled = Array.isArray(payload["unhandled"])
      ? (payload["unhandled"] as unknown[]).map(String)
      : ["<missing unhandled field>"];
    expect(unhandled).toEqual([]);
    const notes = Array.isArray(payload["notes"])
      ? (payload["notes"] as unknown[]).map(String)
      : [];
    expect(notes.filter((note) => note.startsWith("registered:"))).toEqual([]);
    const warnings = Array.isArray(payload["warnings"])
      ? (payload["warnings"] as unknown[]).map(String)
      : [];
    const warnLines = warnings.filter((warning) => warning.includes("WARN"));
    expect(
      warnLines.some(
        (warning) =>
          /hook registration failed/i.test(warning) && warning.includes("permission hook (evaluate)"),
      ),
    ).toBe(true);
    expect(
      warnLines.some(
        (warning) =>
          /hook registration failed/i.test(warning) &&
          warning.includes("tool hook (execute.before)"),
      ),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#565 monitor_wait pre-aborted timeoutMs:0 returns aborted without posting [stall]", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-565-pre-aborted" });
    addMember(run.runDir, { name: "alpha", workspace: { mode: "inherit" } });
    const wait = toolByName(fixture, "monitor_wait").execute;
    const abortedCtx: ToolCallContext = {
      agent: "monitor",
      sessionID: "ses_p3_565_monitor_pre",
      signal: { aborted: true },
    };
    const outcome = parsedJson(await wait({ runId: run.runId, timeoutMs: 0 }, abortedCtx));
    expect(outcome["outcome"]).toBe("aborted");
    expect(outcome["report"]).toBeDefined();
    const board = readBoard(run.runDir, 0);
    expect(board.filter((message) => message.text.includes("[stall]"))).toHaveLength(0);
    expect(board).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#565 monitor_wait abort mid-quota-scan returns aborted without posting [stall]", async () => {
  const fixture = createFixture();
  const signal = { aborted: false };
  try {
    const run = createRun(projectDir, { goal: "p3-565-mid-scan-abort" });
    addMember(run.runDir, {
      name: "alpha",
      sessionID: "ses_p3_565_alpha_scan",
      agent: "worker",
      quotaRemaining: 100,
      workspace: { mode: "inherit" },
    });
    // session.get hangs until the bounded host-call timeout; abort flips while pending.
    fixture.session["get"] = async (arg?: unknown) => {
      fixture.host.calls.push({ api: "session", method: "get", arg });
      return await new Promise<never>(() => {});
    };
    const wait = toolByName(fixture, "monitor_wait").execute;
    const callCtx: ToolCallContext = {
      agent: "monitor",
      sessionID: "ses_p3_565_monitor_scan",
      signal,
    };
    const outcome = await withHostTimeoutEnv("100", async () => {
      const abortTimer = setTimeout(() => {
        signal.aborted = true;
      }, 10);
      try {
        return parsedJson(await wait({ runId: run.runId, timeoutMs: 5000 }, callCtx));
      } finally {
        clearTimeout(abortTimer);
      }
    });
    expect(outcome["outcome"]).toBe("aborted");
    expect(outcome["report"]).toBeDefined();
    const board = readBoard(run.runDir, 0);
    expect(board.filter((message) => message.text.includes("[stall]"))).toHaveLength(0);
    expect(board).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#622 board_post oversized UTF-8 text is rejected before first-touch member binding", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-622-board-post-bind" });
    addMember(run.runDir, { name: "alice", workspace: { mode: "inherit" } });
    const boardPost = toolByName(fixture, "board_post").execute;
    const text = "😀".repeat(17000);
    expect(text.length).toBe(34000);
    expect(new TextEncoder().encode(text).length).toBe(68000);
    const result = await boardPost(
      { runId: run.runId, from: "alice", text },
      { agent: "worker", sessionID: "ses_p3_622_worker" },
    );
    const errorText = expectError(result);
    expect(errorText).toMatch(/65536|bytes/i);
    expect(getMember(run.runDir, "alice").sessionID).toBeNull();
    expect(readBoard(run.runDir, 0)).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#621 swarm_model rejects oversized model ref before host session.switchModel", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-621-oversize-model-ref" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    const aliceSession = "ses_p3_621_alice";
    const bobSession = "ses_p3_621_bob";
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    bindMemberSession(run.runDir, "alice", aliceSession, "worker");
    addMember(run.runDir, { name: "bob", model: oldModel, workspace: { mode: "inherit" } });
    bindMemberSession(run.runDir, "bob", bobSession, "worker");
    fixture.host.sessions.set(aliceSession, { id: aliceSession, agent: "worker", model: { ...oldModel } });
    fixture.host.sessions.set(bobSession, { id: bobSession, agent: "worker", model: { ...oldModel } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const hugeId = "m".repeat(1025);
    const hugeProvider = "p".repeat(1025);
    const idResult = await swarmModel(
      { runId: run.runId, name: "alice", model: { id: hugeId, providerID: "p" } },
      coordCtx,
    );
    const providerResult = await swarmModel(
      { runId: run.runId, name: "bob", model: { id: "m", providerID: hugeProvider } },
      coordCtx,
    );
    expectError(idResult);
    expectError(providerResult);
    const switches = fixture.host.calls.filter(
      (call) => call.api === "session" && call.method === "switchModel",
    );
    expect(switches).toHaveLength(0);
    expect(asRecord(fixture.host.sessions.get(aliceSession)?.["model"])).toEqual(oldModel);
    expect(asRecord(fixture.host.sessions.get(bobSession)?.["model"])).toEqual(oldModel);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
    expect(getMember(run.runDir, "bob").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_model rejects schema-invalid member name (ALICE) before switching", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-model-name" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const result = await swarmModel(
      { runId: run.runId, name: "ALICE", model: { id: "new-model", providerID: "new-prov" } },
      coordCtx,
    );
    expectError(result);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_prompt rejects schema-invalid member name (@bob) before prompting", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-prompt-name" });
    const bobSession = "ses_p3_618_bob";
    addMember(run.runDir, {
      name: "bob",
      sessionID: bobSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    const prompt = toolByName(fixture, "swarm_prompt").execute;
    const result = await prompt({ runId: run.runId, name: "@bob", text: "hello bob" }, coordCtx);
    expectError(result);
    expect(fixture.host.promptTexts.has(bobSession)).toBe(false);
    expect(getMember(run.runDir, "bob").state).toBe("waiting");
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_kill rejects schema-invalid member name (' carol ') before killing", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-kill-name" });
    const carolSession = "ses_p3_618_carol";
    addMember(run.runDir, {
      name: "carol",
      sessionID: carolSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    fixture.host.sessions.set(carolSession, { id: carolSession, agent: "worker" });
    const kill = toolByName(fixture, "swarm_kill").execute;
    const result = await kill({ runId: run.runId, name: " carol ", force: true }, coordCtx);
    expectError(result);
    expect(getMember(run.runDir, "carol").state).toBe("waiting");
    expect(fixture.host.interrupted).toHaveLength(0);
    expect(fixture.host.removed.size).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

test("#618 swarm_add fork.fromMember rejects schema-invalid member name (@DAVE) before creating", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-618-fork-name" });
    const daveSession = "ses_p3_618_dave";
    addMember(run.runDir, {
      name: "dave",
      sessionID: daveSession,
      agent: "worker",
      workspace: { mode: "inherit" },
    });
    fixture.host.contexts.set(daveSession, [{ role: "assistant", content: '"dave context"' }]);
    const add = toolByName(fixture, "swarm_add").execute;
    const result = await add(
      {
        runId: run.runId,
        name: "erin",
        brief: "fork work",
        model: { id: "m", providerID: "p" },
        fork: { fromMember: "@DAVE" },
      },
      coordCtx,
    );
    expectError(result);
    expect(listMembers(run.runDir).some((member) => member.name === "erin")).toBe(false);
    expect(fixture.host.created).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test("#617 swarm_model rejects negative quotaRemaining with useCredits true", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-617-negative-quota" });
    const oldModel = { id: "old-model", providerID: "old-prov" };
    addMember(run.runDir, { name: "alice", model: oldModel, workspace: { mode: "inherit" } });
    const swarmModel = toolByName(fixture, "swarm_model").execute;
    const result = await swarmModel(
      {
        runId: run.runId,
        name: "alice",
        model: { id: "m-neg", providerID: "p" },
        quotaRemaining: -5,
        useCredits: true,
      },
      coordCtx,
    );
    expectError(result);
    expect(getMember(run.runDir, "alice").model).toEqual(oldModel);
  } finally {
    fixture.cleanup();
  }
});

test("#562 swarm_add bind-step failure cleans up the already-created host session", async () => {
  const fixture = createFixture();
  try {
    const run = createRun(projectDir, { goal: "p3-562-bind-fail-leak" });
    fixture.host.onCreate = () => {
      markMemberKilled(run.runDir, "leaky");
    };
    const add = toolByName(fixture, "swarm_add").execute;
    const result = await add(
      { runId: run.runId, name: "leaky", brief: "leaky brief", model: { id: "m", providerID: "p" } },
      { agent: "coordinator", sessionID: "ses_p3_562_root" },
    );
    expectError(result);
    expect(fixture.host.created).toHaveLength(1);
    const createdID = fixture.host.created[0];
    if (createdID === undefined) throw new Error("swarm_add did not create a session");
    const member = getMember(run.runDir, "leaky");
    expect(member.state).toBe("killed");
    const cleanedUp =
      fixture.host.removed.has(createdID) ||
      fixture.host.interrupted.includes(createdID) ||
      member.sessionID === createdID;
    expect(cleanedUp).toBe(true);
    expect(fixture.host.promptTexts.has(createdID)).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test("#561 with_budget huge max_seconds does not overflow into an immediate deadline failure", async () => {
  const fixture = createFixture();
  try {
    const workflowRun = toolByName(fixture, "workflow_run").execute;
    const longScript = JSON.stringify({
      steps: [{ budget: { limits: { max_seconds: 3000000 }, steps: [{ sleep: 20 }] } }],
    });
    const started = Date.now();
    const result = await workflowRun({ description: "p3-561-long-budget", script: longScript }, coordCtx);
    const elapsedMs = Date.now() - started;
    const text = resultText(result);
    let status: string;
    let errorMessage = "";
    if (text.startsWith("ERROR:")) {
      status = "error";
      errorMessage = text;
    } else {
      const out = asRecord(JSON.parse(text));
      status = String(out["status"] ?? "");
      errorMessage = String(asRecord(out["error"])["message"] ?? "");
    }
    // Pre-fix: setTimeout clamps ~3e9ms to 1ms, so the workflow fails in
    // milliseconds with BudgetExceeded "deadline passed". Accept either a
    // long wait (completed after the 20ms sleep) or a loud upfront refusal,
    // never the immediate deadline-passed failure.
    expect(
      /deadline passed/i.test(errorMessage),
      `max_seconds=3000000 failed as deadline passed (status=${status}, error=${errorMessage}, elapsed=${elapsedMs}ms)`,
    ).toBe(false);
    const controlScript = JSON.stringify({
      steps: [{ budget: { limits: { max_seconds: 0.5 }, steps: [{ sleep: 20 }] } }],
    });
    const control = parsedJson(
      await workflowRun({ description: "p3-561-small-budget-control", script: controlScript }, coordCtx),
    );
    expect(control["status"]).toBe("completed");
  } finally {
    fixture.cleanup();
  }
});
