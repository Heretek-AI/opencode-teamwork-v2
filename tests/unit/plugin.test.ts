import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_GOAL_BYTES,
  MAX_PLAN_BYTES,
  MEMBER_PATTERN,
  addMember,
  appendBoardMessage,
  bindMemberSession,
  createRun,
  getMember,
  listMembers,
  loadRun,
  markMemberKilled,
  readBoard,
  updateMember,
} from "../../src/core/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin (core
// reads XDG_DATA_HOME at call time, but set it early regardless).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-plugin-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-plugin-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;

/**
 * Env for test-side git spawns: strip ambient git-location vars exported
 * by a `git push` hook (GIT_DIR/GIT_WORK_TREE/...), which otherwise redirect
 * every temp-repo invocation at the outer repo regardless of `cwd`.
 * Mirrors the location-var half of core's scrubbedGitEnv allowlist
 * (#317) in src/core/index.ts.
 */
const TEST_GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

function scrubbedTestGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of TEST_GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  namespaces: Array<{ name: string; description: string }>;
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
  host: HostControl;
  /**
   * CR #488: deterministic release for the held-transform variant —
   * fires the captured transform callback on demand. Null in every other
   * variant. Lets watchdog tests assert "no tools registered" without
   * racing a timer against polling.
   */
  fireHeldTransform: (() => void) | null;
}

/** Tier 3D1 fake host seam: recording `ctx.session`/`ctx.model` stand-ins. */
interface HostControl {
  calls: Array<{ api: "session" | "model"; method: string; arg: unknown }>;
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removedSessions: Set<string>;
  getBusy: Set<string>;
  getThrow: Set<string>;
  /** Tier 3E-A: per-session `outcome` override returned by get(). */
  getOutcome: Map<string, string>;
  createThrowAgents: Set<string>;
  promptThrowSessions: Set<string>;
  interruptThrowSessions: Set<string>;
  waitThrowSessions: Set<string>;
  listResult: unknown;
  defaultResult: unknown;
  /** Tier 3D2: last prompt text per session (prompt responder + wait delay keying). */
  promptTexts: Map<string, string>;
  /** Tier 3D2: when set, prompt() seeds context() with an assistant reply. */
  assistantForPrompt: ((sessionID: string, promptText: string) => string | undefined) | undefined;
  /** Tier 3D2: raw `tokens` value returned by get() instead of the default breakdown. */
  tokensOverride: unknown;
  /** Tier 3D2: default wait() delay in ms (interrupt shortens it). */
  waitDelayMs: number;
  /** Tier 3D2: per-prompt wait() delay override (ms). */
  waitDelayForPrompt: ((promptText: string) => number) | undefined;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removedSessions: new Set(),
    getBusy: new Set(),
    getThrow: new Set(),
    getOutcome: new Map(),
    createThrowAgents: new Set(),
    promptThrowSessions: new Set(),
    interruptThrowSessions: new Set(),
    waitThrowSessions: new Set(),
    listResult: {
      data: [
        { id: "group/muse-x", providerID: "magpie", variants: [{ id: "low" }, { id: "high" }] },
        { id: "plain-1", providerID: "acme", variants: [] },
      ],
    },
    defaultResult: { data: { id: "group/muse-x", providerID: "magpie" } },
    promptTexts: new Map(),
    assistantForPrompt: undefined,
    tokensOverride: undefined,
    waitDelayMs: 0,
    waitDelayForPrompt: undefined,
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  // Tier 3D2: interrupt() shortens a delayed wait() (host-proven semantics).
  const pendingWaits = new Map<string, () => void>();
  const argRecord = (arg: unknown): Record<string, unknown> =>
    arg !== null && typeof arg === "object" && !Array.isArray(arg) ? (arg as Record<string, unknown>) : {};
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return argRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      const agent = typeof input["agent"] === "string" ? input["agent"] : "";
      if (host.createThrowAgents.has(agent)) throw new Error(`boom-create-${agent}`);
      fakeSessionCounter += 1;
      const id = `ses_3d1fake_${fakeSessionCounter}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"], location: input["location"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.promptThrowSessions.has(sessionID)) throw new Error("boom-prompt");
      const promptText = typeof input["text"] === "string" ? input["text"] : "";
      host.promptTexts.set(sessionID, promptText);
      const reply = host.assistantForPrompt?.(sessionID, promptText);
      if (reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: reply }]);
      }
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.getThrow.has(sessionID)) throw new Error("boom-get");
      const existing = host.sessions.get(sessionID);
      const busy = host.getBusy.has(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: host.tokensOverride ?? { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: host.getOutcome.get(sessionID) ?? (busy ? undefined : "succeeded"),
        time: busy ? { busy: 12345 } : { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.contexts.has(sessionID)) return host.contexts.get(sessionID);
      return [{ role: "user", content: `context-${sessionID}` }];
    },
    interrupt: async (arg?: unknown) => {
      const input = record("interrupt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.interruptThrowSessions.has(sessionID)) throw new Error("boom-interrupt");
      const release = pendingWaits.get(sessionID);
      if (release !== undefined) {
        pendingWaits.delete(sessionID);
        release();
      }
      return { interrupted: true };
    },
    wait: async (arg?: unknown) => {
      const input = record("wait", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.waitThrowSessions.has(sessionID)) throw new Error("boom-wait");
      const promptText = host.promptTexts.get(sessionID) ?? "";
      const delay = host.waitDelayForPrompt?.(promptText) ?? host.waitDelayMs;
      if (delay > 0) {
        await new Promise<void>((resolveWait) => {
          pendingWaits.set(sessionID, resolveWait);
          setTimeout(() => {
            pendingWaits.delete(sessionID);
            resolveWait();
          }, delay);
        });
      }
      return {};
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
      return host.listResult;
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return host.defaultResult;
    },
  };
}

function fakeContext(options?: {
  throwOnPermissionHook?: boolean;
  projectDir?: string;
  withHostApi?: boolean;
  hostControl?: HostControl;
  /**
   * #413: when set, `tool.transform` ACCEPTS the callback but fires it
   * deferred after this many ms — modelling the real host (v2.6.6 defers
   * ~60ms past setup-end, src/plugin registration notes), instead of the
   * default synchronous fire every other test uses. Tools therefore do
   * NOT exist synchronously after setup() in this variant, exactly like
   * production. Tests using it must poll for registration, never assume
   * setup-end completeness.
   */
  deferTransformMs?: number;
  /**
   * CR #488: when true, the transform callback is captured but NEVER fired
   * automatically; the test fires it via `Captured.fireHeldTransform`.
   * Deterministic alternative to `deferTransformMs` for watchdog-ordering
   * assertions that must not race wall-clock timers.
   */
  holdTransform?: boolean;
}): Captured {
  const tools: ToolDefinition[] = [];
  const namespaces: Array<{ name: string; description: string }> = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const beforeHandlers: HookHandler[] = [];
  const host = options?.hostControl ?? newHostControl();
  let heldFire: (() => void) | null = null;
  const ctx: PluginContext = {
    location: { directory: options?.projectDir ?? projectDir },
    // #647: mirror the real host ToolDomain shape: hooks register through
    // `tool.hook("execute.before", handler)`; the host has no `tool.execute`
    // property (that fallback shape is covered by isolated tests only).
    tool: {
      transform: (fn) => {
        const editor = {
          namespace: (ns: { name: string; description: string }) => namespaces.push(ns),
          add: (tool: ToolDefinition) => tools.push(tool),
        };
        if (options?.holdTransform === true) {
          heldFire = () => fn(editor);
        } else if (options?.deferTransformMs !== undefined) {
          setTimeout(() => fn(editor), options.deferTransformMs);
        } else {
          fn(editor);
        }
      },
      hook: (name: string, handler: HookHandler) => {
        if (name !== "execute.before") throw new Error(`unexpected tool hook name: ${name}`);
        beforeHandlers.push(handler);
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (options?.throwOnPermissionHook) throw new Error("boom-permission");
        permissionHandlers.set(name, handler);
      },
    },
    ...(options?.withHostApi === true
      ? { session: fakeSessionApi(host), model: fakeModelApi(host) }
      : {}),
  };
  return {
    ctx,
    tools,
    namespaces,
    permissionHandlers,
    beforeHandlers,
    host,
    fireHeldTransform: () => {
      if (heldFire === null) throw new Error("no held transform to fire (holdTransform variant only)");
      const fire = heldFire;
      heldFire = null;
      fire();
    },
  };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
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

function parseJsonText(result: ToolResult): unknown {
  return JSON.parse(resultText(result)) as unknown;
}

/** Capture `console.warn` lines emitted by `fn` (the loud-signal fallback channel). */
function captureWarnLines(fn: () => void): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

/**
 * Poll `condition` until true or `timeoutMs` elapses (then fail loudly).
 * Condition-based waiting for deferred host effects (#413) — never a
 * fixed sleep hoped to be long enough.
 */
async function waitUntil(condition: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 2));
  }
}

function extractMessages(parsed: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
  if (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { messages?: unknown }).messages)) {
    return (parsed as { messages: Array<Record<string, unknown>> }).messages;
  }
  throw new Error(`expected message array, got: ${JSON.stringify(parsed)}`);
}

const EXPECTED_TOOLS = [
  "ping",
  "run_create",
  "run_list",
  "board_post",
  "board_read",
  "board_wait",
  "view_write",
  "plan_write",
  "swarm_add",
  "swarm_status",
  "swarm_kill",
  "swarm_prompt",
  "swarm_model",
  "swarm_models",
  "swarm_title",
  "swarm_channel",
  "monitor_wait",
  "workflow_run",
  "workflow_status",
  "start",
  "interview",
  "plan",
  "spawn",
  "rotate",
  "gate",
  "status",
] as const;

describe("plugin scaffold (GROUND_TRUTH §9 shape)", () => {
  test("default export is a plain object with id + setup, not a callable (#300/#294/#290)", () => {
    // Host contract (GROUND_TRUTH §9): plain object {id, setup} ONLY.
    // A callable default fails host validation silently at default log
    // levels (#300) — pin the shipped shape so a callable/extra-key
    // regression fails here instead of on the host. #294: no test seam
    // on the shipped object. #290: the host schema accepts no `version`
    // field (plugin list shows "local"), so none is shipped.
    expect(typeof plugin).toBe("object");
    expect(plugin).not.toBeNull();
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
    expect(Object.keys(plugin).sort()).toEqual(["id", "setup"]);
    expect("version" in plugin).toBe(false);
    expect("__workflowRecordCount" in plugin).toBe(false);
  });

  test("setup registers the teamwork namespace and all 26 tools with strict schemas", () => {
    const { ctx, tools, namespaces } = fakeContext();
    const cleanup = plugin.setup(ctx);
    expect(typeof cleanup).toBe("function");
    expect(namespaces).toEqual([{ name: "teamwork", description: expect.any(String) }]);
    // #416: the host-visible contract is the tool INVENTORY as a set (names +
    // namespace/codemode below), not registration order — a legitimate
    // reorder in registerTools must not false-red here, while a dropped/
    // renamed/duplicated tool still fails (size + set equality).
    const registeredNames = tools.map((tool) => tool.name);
    expect(new Set(registeredNames).size).toBe(registeredNames.length);
    expect(new Set(registeredNames)).toEqual(new Set(EXPECTED_TOOLS));
    for (const tool of tools) {
      expect(tool.options).toEqual({ namespace: "teamwork", codemode: false });
      expect(tool.input.type).toBe("object");
      expect(tool.input.additionalProperties).toBe(false);
    }
    expect(toolByName(tools, "board_post").input.required).toEqual(["runId", "from", "text"]);
    expect(toolByName(tools, "board_wait").input.required).toEqual(["runId", "member", "sinceSeq"]);
    expect(toolByName(tools, "view_write").input.required).toEqual(["runId", "view"]);
    expect(toolByName(tools, "plan_write").input.required).toEqual(["runId", "plan"]);
    expect(toolByName(tools, "run_create").input.required ?? []).toEqual([]);
    expect(toolByName(tools, "board_read").input.required).toEqual(["runId"]);
    expect(toolByName(tools, "swarm_add").input.required).toEqual(["runId", "name", "brief"]);
    expect(toolByName(tools, "swarm_status").input.required).toEqual(["runId"]);
    expect(toolByName(tools, "swarm_kill").input.required).toEqual(["runId", "name"]);
    // Tier 3E-A: swarm_model's model is required only when effort is absent
    // (enforced in execute); monitor_wait is the 17th of 19 registered tools.
    expect(toolByName(tools, "swarm_model").input.required).toEqual(["runId"]);
    expect(toolByName(tools, "monitor_wait").input.required).toEqual(["runId"]);
    expect(toolByName(tools, "swarm_models").input.required ?? []).toEqual([]);
    expect(toolByName(tools, "swarm_title").input.required).toEqual(["runId", "title"]);
    expect(toolByName(tools, "swarm_channel").input.required).toEqual(["runId", "op"]);
    expect(toolByName(tools, "workflow_run").input.required).toEqual(["description"]);
    expect(toolByName(tools, "workflow_status").input.required).toEqual(["workflowId"]);
    const addProps = toolByName(tools, "swarm_add").input.properties;
    expect(addProps["name"]?.pattern).toBeDefined();
    expect(addProps["model"]?.required).toEqual(["id", "providerID"]);
  });

  test("ping execute replies pong, echoing an optional message", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const execute = toolByName(tools, "ping").execute;
    const plain = await execute({});
    expect(plain.content).toEqual([{ type: "text", text: "pong" }]);
    const echoed = await execute({ message: "hi" });
    expect(echoed.content).toEqual([{ type: "text", text: "pong:hi" }]);
  });

  test("#402 ping message is capped in schema and runtime; oversized echoes are refused, not amplified", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const ping = toolByName(tools, "ping");
    expect(ping.input.properties["message"]?.maxLength).toBe(1024);
    const atCap = await ping.execute({ message: "x".repeat(1024) });
    expect(atCap.content[0]?.text).toHaveLength(1029);
    expectError(await ping.execute({ message: "x".repeat(1025) }));
    expectError(await ping.execute({ message: "x".repeat(200_000) }));
  });

  test("ping rejects invalid message type and unknown fields with ERROR content", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const execute = toolByName(tools, "ping").execute;
    expectError(await execute({ message: 42 }));
    expectError(await execute({ bogus: true }));
  });
});

describe("run + board roundtrip (temp XDG store)", () => {
  test("run_create -> board_post -> board_read roundtrips; run_list sees the run", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);

    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "ship the plugin" }),
    ) as { runId?: unknown; path?: unknown };
    expect(typeof created.runId).toBe("string");
    expect(created.runId).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(typeof created.path).toBe("string");
    expect(created.path).toContain(created.runId as string);
    const runId = created.runId as string;
    addMember(created.path as string, { name: "alice" });

    const posted = parseJsonText(
      await toolByName(tools, "board_post").execute(
        {
          runId,
          from: "coordinator",
          text: "@alice first brief",
        },
        { agent: "coordinator" },
      ),
    ) as { seq?: unknown; text?: unknown };
    expect(posted.text).toBe("@alice first brief");
    expect(typeof posted.seq).toBe("number");

    const read = extractMessages(
      parseJsonText(await toolByName(tools, "board_read").execute({ runId })),
    );
    expect(read).toHaveLength(1);
    expect(read[0]?.["text"]).toBe("@alice first brief");
    expect(read[0]?.["from"]).toBe("coordinator");

    const listed = parseJsonText(await toolByName(tools, "run_list").execute({}));
    const runs = Array.isArray(listed) ? listed : (listed as { runs: unknown[] }).runs;
    expect(Array.isArray(runs)).toBe(true);
    expect(
      (runs as Array<Record<string, unknown>>).some(
        (run) => run["runId"] === runId,
      ),
    ).toBe(true);
  });

  test("#389: run_list surfaces corrupt runs ({runs, corrupt}) instead of silently hiding them", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const good = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "good run" }),
    ) as { runId: string; path: string };
    const bad = createRun(projectDir, { goal: "bad run", runId: "run-bad01" });
    writeFileSync(join(bad.runDir, "run.json"), "{ corrupt");
    const listed = parseJsonText(await toolByName(tools, "run_list").execute({}, { agent: "coordinator" })) as {
      runs: Array<Record<string, unknown>>;
      corrupt: Array<Record<string, unknown>>;
    };
    expect(listed.runs.some((run) => run["runId"] === good.runId)).toBe(true);
    expect(listed.runs.some((run) => run["runId"] === "run-bad01")).toBe(false);
    expect(listed.corrupt).toHaveLength(1);
    expect(listed.corrupt[0]).toMatchObject({ runId: "run-bad01", code: "invalid_json" });
    expect(typeof listed.corrupt[0]?.["error"]).toBe("string");
  });

  test("board_wait wake filtering: @own and @all wake, others and own posts do not", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({}),
    ) as { runId: string; path: string };
    const runId = created.runId;
    addMember(created.path, { name: "alice" });
    addMember(created.path, { name: "bob" });
    const post = toolByName(tools, "board_post").execute;
    const postResults = [
      await post({ runId, from: "coordinator", text: "@alice hello alice" }, { agent: "coordinator" }),
      await post({ runId, from: "coordinator", text: "@bob for bob only" }, { agent: "coordinator" }),
      await post({ runId, from: "coordinator", text: "@all news for everyone" }, { agent: "coordinator" }),
      await post({ runId, from: "alice", text: "@alice talking to myself" }, { agent: "worker" }),
    ];
    const postedTexts: unknown[] = [];
    for (const result of postResults) {
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      postedTexts.push((parseJsonText(result) as { text?: unknown }).text);
    }
    expect(postedTexts).toEqual([
      "@alice hello alice",
      "@bob for bob only",
      "@all news for everyone",
      "@alice talking to myself",
    ]);

    // The own post must actually exist on the board before board_wait runs;
    // otherwise the own-post exclusion assertion below is vacuous (#643).
    const boardBeforeWait = extractMessages(
      parseJsonText(await toolByName(tools, "board_read").execute({ runId })),
    );
    expect(boardBeforeWait.map((message) => message["text"])).toEqual([
      "@alice hello alice",
      "@bob for bob only",
      "@all news for everyone",
      "@alice talking to myself",
    ]);

    const woken = extractMessages(
      parseJsonText(
        await toolByName(tools, "board_wait").execute({ runId, member: "alice", sinceSeq: 0, timeoutMs: 0 }),
      ),
    );
    const texts = woken.map((message) => String(message["text"]));
    expect(texts).toContain("@alice hello alice");
    expect(texts).toContain("@all news for everyone");
    expect(texts).not.toContain("@bob for bob only");
    expect(texts).not.toContain("@alice talking to myself");

    const none = extractMessages(
      parseJsonText(
        await toolByName(tools, "board_wait").execute({ runId, member: "alice", sinceSeq: 999, timeoutMs: 0 }),
      ),
    );
    expect(none).toEqual([]);
  });

  test("board_read is visibility with wakes annotation (#251/#155); empty member = absent", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({}),
    ) as { runId: string };
    const runId = created.runId;
    addMember((created as unknown as { path: string }).path, { name: "alice" });
    addMember((created as unknown as { path: string }).path, { name: "bob" });
    const post = toolByName(tools, "board_post").execute;
    await post({ runId, from: "coordinator", text: "@alice hello alice" }, { agent: "coordinator" });
    await post({ runId, from: "coordinator", text: "@bob for bob only" }, { agent: "coordinator" });
    await post({ runId, from: "coordinator", text: "@all news for everyone" }, { agent: "coordinator" });
    await post({ runId, from: "alice", text: "@alice talking to myself" }, { agent: "worker" });

    const read = toolByName(tools, "board_read").execute;
    // Visibility: alice sees bob's brief too; `wakes` says whether it wakes HER.
    const forAlice = extractMessages(parseJsonText(await read({ runId, member: "alice", sinceSeq: 0 })));
    expect(forAlice.map((m) => m["seq"])).toEqual([1, 2, 3, 4]);
    expect(forAlice.map((m) => m["wakes"])).toEqual([true, false, true, false]);
    const forBob = extractMessages(parseJsonText(await read({ runId, member: "bob", sinceSeq: 0 })));
    expect(forBob.map((m) => m["seq"])).toEqual([1, 2, 3, 4]);
    expect(forBob.map((m) => m["wakes"])).toEqual([false, true, true, false]);
    // Empty/whitespace-only member is treated as absent (documented #155 split):
    // full visibility, no `wakes` annotation — never a silent wake-filter drop.
    for (const blank of ["", "   ", "\u00a0"]) {
      const blankRead = extractMessages(parseJsonText(await read({ runId, member: blank })));
      expect(blankRead.map((m) => m["seq"])).toEqual([1, 2, 3, 4]);
      expect(blankRead[0]?.["wakes"]).toBeUndefined();
    }
    const noMember = extractMessages(parseJsonText(await read({ runId })));
    expect(noMember.map((m) => m["seq"])).toEqual([1, 2, 3, 4]);
    expect(noMember[0]?.["wakes"]).toBeUndefined();
    // A non-empty but invalid member is validated -> ERROR content.
    expectError(await read({ runId, member: "@" }));
    // board_wait keeps wake-filtered semantics; empty/invalid member yields ERROR content.
    const wait = toolByName(tools, "board_wait").execute;
    expect(
      extractMessages(parseJsonText(await wait({ runId, member: "alice", sinceSeq: 0, timeoutMs: 0 }))).map((m) => m["seq"]),
    ).toEqual([1, 3]);
    expectError(await wait({ runId, member: "", sinceSeq: 0 }));
    expectError(await wait({ runId, member: "   ", sinceSeq: 0 }));
    expectError(await wait({ runId, member: "@", sinceSeq: 0 }));
    // New uppercase authors are rejected by core strict naming (#251).
    expectError(await post({ runId, from: "Alice", text: "hi" }, { agent: "worker" }));
  });

  test("#417 board_read/board_wait enforce the member pattern at runtime, not only in the host schema", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({}),
    ) as { runId: string };
    const runId = created.runId;
    await toolByName(tools, "board_post").execute(
      { runId, from: "coordinator", text: "@all hello team" },
      { agent: "coordinator" },
    );
    const wait = toolByName(tools, "board_wait").execute;
    const read = toolByName(tools, "board_read").execute;
    for (const bad of ["@all", "all", "../evil", "a b", "Alice", "@@ALICE!!!", "alice\u0000x", "a".repeat(33)]) {
      expectError(await wait({ runId, member: bad, sinceSeq: 0, timeoutMs: 0 }, { agent: "worker" }));
      expectError(await read({ runId, member: bad }));
    }
    // Pattern-valid identities still work, including the coordinator
    // standing identity (a real member that legitimately waits/reads).
    const aliceWait = parseJsonText(
      await wait({ runId, member: "alice", sinceSeq: 0, timeoutMs: 0 }, { agent: "worker" }),
    ) as { outcome: string };
    expect(aliceWait.outcome).toBe("wake");
    const coordWait = parseJsonText(
      await wait({ runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 }, { agent: "coordinator" }),
    ) as { outcome: string };
    expect(coordWait.outcome).toBe("timeout");
    const coordRead = extractMessages(parseJsonText(await read({ runId, member: "coordinator" })));
    expect(coordRead[0]?.["wakes"]).toBe(false);
  });

  test("view_write and plan_write delegate §8 validation to core and succeed on valid shapes", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "artifacts" }),
    ) as { runId: string };
    const runId = created.runId;

    const view = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-21T00:00:00.000Z",
      headline: "building the plugin",
      phase: { label: "build", index: 1, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "ship it",
      running_summary: "in progress",
      threads: [{ id: "main", state: "active" }],
      reel: { frames: ["first", "second"] },
    };
    const viewResult = parseJsonText(
      await toolByName(tools, "view_write").execute({ runId, view }, { agent: "narrator" }),
    ) as { ok?: unknown };
    expect(viewResult.ok).toBe(true);

    const plan = {
      goal: { title: "ship the rebuilt plugin", line: "one line goal" },
      tasks: { alice: "do the thing" },
      threads: [{ id: "main", title: "main thread", goal: "main goal", tasks: ["t1"] }],
    };
    const planResult = parseJsonText(
      await toolByName(tools, "plan_write").execute({ runId, plan }, { agent: "coordinator" }),
    ) as { ok?: unknown };
    expect(planResult.ok).toBe(true);

    // Invalid shapes are core's call: fail closed with ERROR content.
    // Authorize first (narrator) so this exercises core validation, not the
    // agent gate (CodeRabbit #111); unknown-agent denial is tested below.
    const invalidViewText = expectError(
      await toolByName(tools, "view_write").execute({ runId, view: {} }, { agent: "narrator" }),
    );
    // Prove core validation (not the agent gate) rejected it (#416: assert
    // the behavioral parts — ERROR prefix + named missing key — not the
    // exact sentence, so wording tweaks don't false-red):
    expect(invalidViewText.startsWith("ERROR:")).toBe(true);
    expect(invalidViewText).toContain('missing required key "version"');
    expect(invalidViewText).not.toContain("view_write denied");
    // Authorize first (coordinator) so this exercises core validation, not the agent gate (#113).
    const invalidPlanText = expectError(
      await toolByName(tools, "plan_write").execute({ runId, plan: {} }, { agent: "coordinator" }),
    );
    expect(invalidPlanText).toContain("plan is missing required key");
  });
});

describe("fail-closed input validation", () => {
  test("invalid runId, missing fields, and unknown fields yield ERROR content (never throw)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const post = toolByName(tools, "board_post").execute;
    const read = toolByName(tools, "board_read").execute;
    const wait = toolByName(tools, "board_wait").execute;

    expectError(await post({ runId: "BAD!!/", from: "coordinator", text: "hi" }));
    expectError(await read({ runId: "../escape" }));
    expectError(await post({ runId: "valid-id-1" }));
    expectError(await post({ from: "coordinator", text: "hi" }));
    expectError(await wait({ runId: "valid-id-1", sinceSeq: 0 }));
    expectError(await wait({ runId: "valid-id-1", member: "alice", sinceSeq: -1 }));
    expectError(await wait({ runId: "valid-id-1", member: "alice", sinceSeq: 1.5 }));
    expectError(await toolByName(tools, "run_list").execute({ bogus: 1 }));
    expectError(await toolByName(tools, "run_create").execute({ goal: 7 }));
    // Well-formed id for a run that does not exist: core loadRun refuses.
    expectError(await read({ runId: "no-such-run" }));
  });
});

describe("hooks (deny mutation split-proven live 2026-12-22, GT §9 B1)", () => {
  test("permission.evaluate denies shell for narrator/monitor only", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");

    const denied: Record<string, unknown> = { agent: "narrator", action: "shell", effect: "allow" };
    handler(denied);
    expect(denied["effect"]).toBe("deny");

    const deniedMonitor: Record<string, unknown> = { agent: "team/monitor", action: "shell", effect: "allow" };
    handler(deniedMonitor);
    expect(deniedMonitor["effect"]).toBe("deny");

    const workerShell: Record<string, unknown> = { agent: "alice", action: "shell", effect: "allow" };
    handler(workerShell);
    expect(workerShell["effect"]).toBe("allow");

    const narratorRead: Record<string, unknown> = { agent: "narrator", action: "read", effect: "allow" };
    handler(narratorRead);
    expect(narratorRead["effect"]).toBe("allow");
  });

  test("#385: permission.evaluate denies obvious in-place shell mutations for verifier only", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const shell = (agent: string, resources: string[]): Record<string, unknown> => ({
      agent,
      action: "shell",
      resources,
      effect: "allow",
    });
    for (const cmd of [
      "sed -i s/a/b/ src/x.ts",
      "perl -pi -e s/a/b/ file.ts",
      "bun test > results.txt",
      "bun test >> results.txt",
      "prettier --write src/",
      "eslint --fix src/",
      "gofmt -w ./...",
      "bun test 2>&1 | tee out.txt",
    ]) {
      const event = shell("verifier", [cmd]);
      handler(event);
      expect(event["effect"], `verifier shell must deny: ${cmd}`).toBe("deny");
    }
    for (const cmd of ["bun test 2>&1", "bun test > /tmp/out.txt", "bun test", "cp src/a.ts /tmp/a.ts"]) {
      const event = shell("verifier", [cmd]);
      handler(event);
      expect(event["effect"], `verifier shell must allow: ${cmd}`).toBe("allow");
    }
    // Non-verifier agents keep unrestricted shell; verifier read is untouched.
    const worker = shell("worker", ["sed -i s/a/b/ src/x.ts"]);
    handler(worker);
    expect(worker["effect"]).toBe("allow");
    const readOnly = { agent: "verifier", action: "read", resources: ["src/x.ts"], effect: "allow" };
    handler(readOnly);
    expect(readOnly["effect"]).toBe("allow");
  });

  test("permission handler does not throw on a frozen event, and the unapplied deny is loud (#169)", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const frozen = Object.freeze({ agent: "narrator", action: "shell", effect: "allow" });
    const lines = captureWarnLines(() => {
      expect(() => handler(frozen)).not.toThrow();
    });
    expect(lines.join("\n")).toContain("[teamwork] WARN: permission deny not applied");
    expect(lines.join("\n")).toContain("this denial may not be enforced");
  });

  test("tool.execute.before denies view_write from non-narrator/coordinator agents only", () => {
    const { ctx, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    expect(beforeHandlers.length).toBeGreaterThan(0);
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");

    const workerView: Record<string, unknown> = { tool: "view_write", agent: "alice", effect: "allow" };
    handler(workerView);
    expect(workerView["effect"]).toBe("deny");

    const narratorView: Record<string, unknown> = { tool: "teamwork_view_write", agent: "narrator", effect: "allow" };
    handler(narratorView);
    expect(narratorView["effect"]).toBe("allow");

    const workerPost: Record<string, unknown> = { tool: "board_post", agent: "alice", effect: "allow" };
    handler(workerPost);
    expect(workerPost["effect"]).toBe("allow");
  });

  test("view_write fails closed for unknown/lookalike agents (F2/F4 regression)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "gate" }),
    ) as { runId: string };
    const view = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-21T00:00:00.000Z",
      headline: "gate check",
      phase: { label: "build", index: 1, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "ship it",
      running_summary: "in progress",
      threads: [{ id: "main", state: "active" }],
      reel: { frames: ["first", "second"] },
    };
    const viewWrite = toolByName(tools, "view_write");
    // No call context at all (agent unknown): previously allowed, now denied.
    expectError(await viewWrite.execute({ runId: created.runId, view }));
    // Lookalike agent names must not pass the exact-match allow gate.
    expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "worker-coordinator" }));
    expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "alice" }));
    // Exact narrator/coordinator identities still pass.
    const ok = parseJsonText(
      await viewWrite.execute({ runId: created.runId, view }, { agent: "narrator" }),
    ) as { ok?: unknown };
    expect(ok.ok).toBe(true);
  });

  test("#384: narrator-N fan-out identity may view_write but stays board_wait/board_post denied", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "narrator fan-out" }),
    ) as { runId: string };
    const view = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-21T00:00:00.000Z",
      headline: "fan-out check",
      phase: { label: "build", index: 1, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "ship it",
      running_summary: "in progress",
      threads: [{ id: "main", state: "active" }],
      reel: { frames: ["first", "second"] },
    };
    const shard = parseJsonText(
      await toolByName(tools, "view_write").execute({ runId: created.runId, view }, { agent: "narrator-1" }),
    ) as { ok?: unknown };
    expect(shard.ok).toBe(true);
    // Shard identity must not widen into posting/waiting: files-only holds.
    expectError(
      await toolByName(tools, "board_wait").execute(
        { runId: created.runId, member: "narrator-1", sinceSeq: 0, timeoutMs: 0 },
        { agent: "narrator-1" },
      ),
    );
    expectError(
      await toolByName(tools, "board_post").execute(
        { runId: created.runId, from: "narrator-1", text: "hi" },
        { agent: "narrator-1" },
      ),
    );
    // Lookalikes that are not narrator-<digits> shards stay refused.
    expectError(
      await toolByName(tools, "view_write").execute({ runId: created.runId, view }, { agent: "narrator-x" }),
    );
  });

  test("board_post binds standing-role agents to their own member name (#113)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "identity" }),
    ) as { runId: string };
    const post = toolByName(tools, "board_post").execute;
    addMember((created as unknown as { path: string }).path, { name: "alice" });
    // Standing-role sessions must post as themselves (no spoofed authorship).
    const spoofed = expectError(
      await post({ runId: created.runId, from: "alice", text: "@alice fake brief" }, { agent: "coordinator" }),
    );
    expect(spoofed).toContain("board_post denied");
    expectError(
      await post({ runId: created.runId, from: "coordinator", text: "hi" }, { agent: "narrator" }),
    );
    // Exact role posting as itself passes (case-insensitive).
    const own = parseJsonText(
      await post({ runId: created.runId, from: "coordinator", text: "@alice brief" }, { agent: "Coordinator" }),
    ) as { seq?: unknown };
    expect(typeof own.seq).toBe("number");
    // Worker sessions keep instance member names (@alice wake routing).
    const workerPost = parseJsonText(
      await post({ runId: created.runId, from: "alice", text: "@coordinator [done] x" }, { agent: "worker" }),
    ) as { seq?: unknown };
    expect(typeof workerPost.seq).toBe("number");
    // Unknown/absent agent now fails closed (#168): authorship must not
    // default open. The dedicated #168 matrix test below pins every shape.
    expectError(await post({ runId: created.runId, from: "coordinator", text: "@bob hi" }));
    expectError(
      await post({ runId: created.runId, from: "coordinator", text: "@bob hi" }, { agent: "" }),
    );
  });

  test("#375/#361: fanned verifier-N/monitor-N may post as their exact member name; coordinator stays exact-only", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "fan-out identity" }),
    ) as { runId: string };
    const post = toolByName(tools, "board_post").execute;
    addMember((created as unknown as { path: string }).path, { name: "verifier-1" });
    addMember((created as unknown as { path: string }).path, { name: "verifier-2" });
    addMember((created as unknown as { path: string }).path, { name: "monitor-2" });
    // Host agent stays the singleton role under fan-out; memberName is the shard.
    const shardPost = parseJsonText(
      await post({ runId: created.runId, from: "verifier-2", text: "[done] brief=#1 verifier: PASS" }, { agent: "verifier" }),
    ) as { seq?: unknown };
    expect(typeof shardPost.seq).toBe("number");
    const shardAgent = parseJsonText(
      await post({ runId: created.runId, from: "verifier-1", text: "[done] brief=#1 verifier: PASS" }, { agent: "verifier-1" }),
    ) as { seq?: unknown };
    expect(typeof shardAgent.seq).toBe("number");
    const monitorShard = parseJsonText(
      await post({ runId: created.runId, from: "monitor-2", text: "@coordinator [stall] x" }, { agent: "monitor" }),
    ) as { seq?: unknown };
    expect(typeof monitorShard.seq).toBe("number");
    // Coordinator remains exact-only; lookalikes and cross-role shards refuse.
    expectError(await post({ runId: created.runId, from: "coordinator-1", text: "hi" }, { agent: "coordinator" }));
    expectError(await post({ runId: created.runId, from: "verifier-x", text: "hi" }, { agent: "verifier" }));
    expectError(await post({ runId: created.runId, from: "verifier-2", text: "hi" }, { agent: "coordinator" }));
    expectError(await post({ runId: created.runId, from: "narrator-1", text: "hi" }, { agent: "narrator" }));
  });

  test("plan_write fails closed for non-coordinator agents (#113)", async () => {
    const { ctx, tools, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "plan gate" }),
    ) as { runId: string };
    const plan = {
      goal: { title: "ship the rebuilt plugin", line: "one line goal" },
      tasks: { alice: "do the thing" },
      threads: [{ id: "main", title: "main thread", goal: "main goal", tasks: ["t1"] }],
    };
    const planWrite = toolByName(tools, "plan_write");
    // No call context (agent unknown): previously allowed, now denied.
    expectError(await planWrite.execute({ runId: created.runId, plan }));
    expectError(await planWrite.execute({ runId: created.runId, plan }, { agent: "narrator" }));
    expectError(await planWrite.execute({ runId: created.runId, plan }, { agent: "worker-coordinator" }));
    const ok = parseJsonText(
      await planWrite.execute({ runId: created.runId, plan }, { agent: "coordinator" }),
    ) as { ok?: unknown };
    expect(ok.ok).toBe(true);
    // The tool.execute.before hook mirrors the gate (best-effort).
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("expected a tool.execute.before handler");
    const denied: Record<string, unknown> = { tool: "teamwork_plan_write", agent: "alice", effect: "allow" };
    handler(denied);
    expect(denied["effect"]).toBe("deny");
    const allowed: Record<string, unknown> = { tool: "plan_write", agent: "coordinator", effect: "allow" };
    handler(allowed);
    expect(allowed["effect"]).toBe("allow");
  });

  test("a throwing permission registrar does not break setup; cleanup returns notes", () => {
    const { ctx, tools } = fakeContext({ throwOnPermissionHook: true });
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    captureWarnLines(() => {
      expect(() => {
        cleanup = plugin.setup(ctx);
      }).not.toThrow();
    });
    expect(tools.map((tool) => tool.name)).toContain("ping");
    if (!cleanup) throw new Error("setup returned no cleanup");
    const notes = cleanup();
    expect(notes.join("\n")).toContain("permission");
    expect(notes.join("\n")).toContain("boom-permission");
    // Handlers are exposed on the cleanup return as a TEST SEAM only
    // (#289: v2.6.6 never reads it), under SHORT canonical keys.
    expect(typeof cleanup.hooks["evaluate"]).toBe("function");
    expect(typeof cleanup.hooks["execute.before"]).toBe("function");
  });
});

describe("never-throw setup + degraded visibility (#149/#150/#163/#196/#199/#201/#209)", () => {
  function asCtx(value: unknown): PluginContext {
    return value as PluginContext;
  }

  function captureWarn(fn: () => void): string[] {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      fn();
    } finally {
      console.warn = original;
    }
    return lines;
  }

  test("plugin object carries no host-ignored version field (#290 supersedes #209 sync pin)", () => {
    // The v2.6.6 loader schema accepts only {id,setup}/{id,effect} and
    // reads only id/setup — a `version` export was never displayed
    // (`plugin list` shows "local"), so the #209 sync pin guarded a dead
    // field. Pin its absence instead (shape pin above covers the rest).
    expect("version" in plugin).toBe(false);
    expect((plugin as unknown as { version?: unknown }).version).toBeUndefined();
  });

  test("setup({}) / setup(null) / setup(undefined) / tool undefined never throw and warn loudly (#199/#201)", () => {
    for (const bad of [{}, null, undefined, { tool: undefined }]) {
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      const lines = captureWarn(() => {
        expect(() => {
          cleanup = plugin.setup(asCtx(bad));
        }).not.toThrow();
      });
      expect(typeof cleanup).toBe("function");
      expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");
    }
  });

  test("throwing transform / editor.add never escape setup; degradation is loud (#149)", () => {
    const throwingTransform = {
      location: { directory: projectDir },
      tool: { transform: () => { throw new Error("boom-transform"); } },
    };
    let lines = captureWarn(() => {
      expect(() => plugin.setup(asCtx(throwingTransform))).not.toThrow();
    });
    expect(lines.join("\n")).toContain("boom-transform");
    expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");

    const throwingAdd = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: unknown) => void) =>
          fn({ namespace: () => {}, add: () => { throw new Error("boom-add"); } }),
      },
    };
    lines = captureWarn(() => {
      expect(() => plugin.setup(asCtx(throwingAdd))).not.toThrow();
    });
    expect(lines.join("\n")).toContain("boom-add");
    expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");
  });

  test("editor.namespace missing/throwing does not block tool adds (#199)", () => {
    const makeEditor = (tools: ToolDefinition[], withNamespace: "missing" | "throwing") => ({
      ...(withNamespace === "missing" ? {} : { namespace: () => { throw new Error("boom-namespace"); } }),
      add: (tool: ToolDefinition) => tools.push(tool),
    });
    for (const mode of ["missing", "throwing"] as const) {
      const tools: ToolDefinition[] = [];
      const editor = makeEditor(tools, mode);
      const ctx = { location: { directory: projectDir }, tool: { transform: (fn: (e: unknown) => void) => fn(editor) } };
      captureWarn(() => {
        expect(() => plugin.setup(asCtx(ctx))).not.toThrow();
      });
      expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOLS]);
    }
  });

  test("throwing getters on ctx.tool / ctx.permission / ctx.hook / ctx.log never break setup (#150)", () => {
    const withGetter = (key: string, value: unknown) => {
      const ctx: Record<string, unknown> = { ...(value as Record<string, unknown>) };
      Object.defineProperty(ctx, key, {
        get() { throw new Error(`${key} getter boom`); },
        configurable: true,
      });
      return ctx;
    };
    const cases = [
      withGetter("tool", {}),
      withGetter("permission", { tool: { transform: () => {} } }),
      withGetter("hook", { tool: { transform: () => {} } }),
      withGetter("log", { tool: { transform: () => {} } }),
    ];
    for (const ctx of cases) {
      captureWarn(() => {
        expect(() => plugin.setup(asCtx(ctx))).not.toThrow();
      });
    }
    // A throwing ctx.log.warn must fall back to console.warn, still never
    // throwing. No tool registrar here, so setup signals degraded at once
    // (a transform that never fires its callback is covered by the
    // #438/#287 watchdog/cleanup tests below).
    const throwingLog = {
      log: { warn: () => { throw new Error("log boom"); }, error: () => { throw new Error("log boom"); } },
    };
    const lines = captureWarn(() => {
      expect(() => plugin.setup(asCtx(throwingLog))).not.toThrow();
    });
    expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");
  });

  test("tool hook registers under canonical short name execute.before, never tool.execute.before (#196)", () => {
    const names: string[] = [];
    const captured = new Map<string, HookHandler>();
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: () => void }) => void) =>
          fn({ namespace: () => {}, add: () => {} }),
        hook: (name: string, handler: HookHandler) => {
          names.push(name);
          captured.set(name, handler);
        },
      },
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    captureWarn(() => {
      cleanup = plugin.setup(asCtx(ctx));
    });
    expect(names).toContain("execute.before");
    expect(names).not.toContain("tool.execute.before");
    expect(captured.get("execute.before")).toBeDefined();
    // Returned hooks record is a test seam (#289) keyed by SHORT names.
    if (!cleanup) throw new Error("setup returned no cleanup");
    const registeredBefore = captured.get("execute.before");
    if (!registeredBefore) throw new Error("execute.before handler not captured");
    expect(cleanup.hooks["execute.before"]).toBe(registeredBefore);
    // #218: the handler captured via ONLY this registrar shape is callable
    // with the right gate effect (not merely registered).
    const gated: Record<string, unknown> = { tool: "teamwork_view_write", agent: "alice", effect: "allow" };
    registeredBefore(gated);
    expect(gated["effect"]).toBe("deny");
  });

  test("successful registration emits the positive [teamwork] registered line (#201)", () => {
    const { ctx } = fakeContext();
    const lines = captureWarn(() => {
      plugin.setup(ctx);
    });
    expect(lines.join("\n")).toContain("[teamwork] registered 26 tools");
  });

  // #292: a multi-shape ctx (every alias present) must register each
  // handler identity exactly once — first successful shape wins — so a
  // future host exposing alias dispatch shapes cannot double-fire.
  test("#292 multi-shape ctx registers each handler once (first-success wins)", () => {
    const calls: string[] = [];
    const permissionHandlers: HookHandler[] = [];
    const toolHandlers: HookHandler[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) => fn({ namespace: () => {}, add: () => {} }),
        execute: { before: (h: HookHandler) => { calls.push("tool.execute.before"); toolHandlers.push(h); } },
        hook: (name: string, h: HookHandler) => { calls.push(`tool.hook:${name}`); toolHandlers.push(h); },
      },
      permission: { hook: (name: string, h: HookHandler) => { calls.push(`permission.hook:${name}`); permissionHandlers.push(h); } },
      hook: (name: string, h: HookHandler) => { calls.push(`ctx.hook:${name}`); },
    };
    captureWarn(() => plugin.setup(asCtx(ctx)));
    expect(calls.filter((c) => c.startsWith("permission.hook"))).toHaveLength(1);
    expect(calls.filter((c) => c.includes("evaluate"))).toHaveLength(1);
    expect(toolHandlers).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("ctx.hook"))).toHaveLength(0);
  });

  test("#292 first shape throwing falls back to the next registrar shape", () => {
    const generic: Array<[string, HookHandler]> = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) => fn({ namespace: () => {}, add: () => {} }),
        hook: (name: string, h: HookHandler) => { generic.push([name, h]); },
      },
      permission: { hook: () => { throw new Error("boom-first-permission"); } },
      hook: (name: string, h: HookHandler) => { generic.push([`generic:${name}`, h]); },
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    captureWarn(() => { cleanup = plugin.setup(asCtx(ctx)); });
    // permission fell back to generic "evaluate"; tool used tool.hook only.
    expect(generic.some(([n]) => n === "generic:evaluate")).toBe(true);
    expect(generic.filter(([n]) => n === "execute.before")).toHaveLength(1);
    expect(generic.filter(([n]) => n === "generic:execute.before")).toHaveLength(0);
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(typeof cleanup.hooks["evaluate"]).toBe("function");
  });

  // #293: transform re-fires on a duplicate-rejecting host must not emit
  // a false degraded WARN claiming 0 tools while fire #1's tools stand.
  test("#293 duplicate-rejecting transform re-fire does not false-degrade", () => {
    const seen = new Set<string>();
    const makeEditor = (rejectDuplicates: boolean) => ({
      namespace: () => {},
      add: (tool: ToolDefinition) => {
        if (rejectDuplicates && seen.has(tool.name)) throw new Error(`duplicate ${tool.name}`);
        seen.add(tool.name);
      },
    });
    // Transform calls fn once per registration context on the real host
    // (~6x, GROUND_TRUTH §9); emulate two fires synchronously, the second
    // on a duplicate-rejecting editor.
    const twiceCtx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) => {
          fn(makeEditor(false));
          fn(makeEditor(true));
        },
      },
    };
    const lines = captureWarn(() => { plugin.setup(asCtx(twiceCtx)); });
    expect(lines.join("\n")).toContain("[teamwork] registered 26 tools");
    expect(lines.join("\n")).not.toContain("[teamwork] WARN: tool registration degraded");
  });

  // #289: cleanup.hooks is a test seam on v2.6.6 (host never reads it);
  // canonical SHORT registration names are the primary keys.
  test("#289 cleanup.hooks primary keys are the short canonical names (#288)", () => {
    const { ctx } = fakeContext();
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    captureWarn(() => { cleanup = plugin.setup(ctx); });
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(cleanup.hooks["evaluate"]).toBe(cleanup.hooks["permission.evaluate"]);
    expect(cleanup.hooks["execute.before"]).toBe(cleanup.hooks["tool.execute.before"]);
  });

  // #291: a revoked-proxy throw (instanceof itself throws) must not
  // break per-add/per-attempt isolation via errorMessage. The #396
  // guard should already hold — this pins it on the setup paths.
  test("#291 revoked-proxy editor.add/registrar throws preserve isolation + labels", () => {
    const revokedError = (): unknown => {
      const { proxy, revoke } = Proxy.revocable(new Error("revoked-boom"), {});
      revoke();
      return proxy;
    };
    const tools: ToolDefinition[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) =>
          fn({
            namespace: () => {},
            add: (tool: ToolDefinition) => {
              if (tool.name === "ping") throw revokedError();
              tools.push(tool);
            },
          }),
        hook: (name: string, h: HookHandler) => { void name; void h; },
      },
      permission: { hook: () => { throw revokedError(); } },
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    const lines = captureWarn(() => {
      expect(() => { cleanup = plugin.setup(asCtx(ctx)); }).not.toThrow();
    });
    expect(tools.map((t) => t.name)).toEqual([...EXPECTED_TOOLS].filter((n) => n !== "ping"));
    expect(lines.join("\n")).toContain("editor.add(ping) failed");
    expect(lines.join("\n")).toContain("permission hook (evaluate)");
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(cleanup().join("\n")).toContain("editor.add(ping) failed");
  });

  // #438/#287: a transform that ACCEPTS the callback but never fires it
  // (host drift) must not stay silent. Registration on v2.6.6 is deferred
  // (~60ms, GROUND_TRUTH §9), so the honest detection points are a bounded
  // watchdog after setup and the cleanup/unload signal — never a fake
  // synchronous claim at setup-end. TEAMWORK_TRANSFORM_WATCHDOG_MS is the
  // test/operator knob for the watchdog bound (default in setup).
  test("#438/#287: accept-but-never-fire transform warns via watchdog and cleanup notes", async () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "10";
    try {
      const ctx = { location: { directory: projectDir }, tool: { transform: (_fn: unknown) => {} } };
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      try {
        cleanup = plugin.setup(asCtx(ctx));
        await new Promise((resolve) => setTimeout(resolve, 80));
      } finally {
        console.warn = original;
      }
      expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");
      expect(lines.join("\n")).toContain("never fired");
      if (!cleanup) throw new Error("setup returned no cleanup");
      expect(cleanup().join("\n")).toContain("tool.transform callback never fired");
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
  });

  test("#438/#287: cleanup before the watchdog still signals a never-fired transform", () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "600000";
    try {
      const ctx = { location: { directory: projectDir }, tool: { transform: (_fn: unknown) => {} } };
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      captureWarn(() => {
        cleanup = plugin.setup(asCtx(ctx));
      });
      if (!cleanup) throw new Error("setup returned no cleanup");
      const cleanupFn = cleanup;
      let notes: string[] = [];
      const lines = captureWarn(() => {
        notes = cleanupFn();
      });
      expect(notes.join("\n")).toContain("tool.transform callback never fired");
      expect(lines.join("\n")).toContain("[teamwork] WARN: tool registration degraded");
      expect(lines.join("\n")).toContain("never fired");
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
  });

  test("#438/#287: deferred transform firing inside the watchdog window registers without a degraded WARN", async () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "50";
    try {
      let stored: ((editor: unknown) => void) | undefined;
      const ctx = {
        location: { directory: projectDir },
        tool: {
          transform: (fn: (editor: unknown) => void) => {
            stored = fn;
          },
        },
      };
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      try {
        cleanup = plugin.setup(asCtx(ctx));
        if (!stored) throw new Error("transform callback was not handed to the host");
        stored({ namespace: () => {}, add: () => {} });
        await new Promise((resolve) => setTimeout(resolve, 90));
      } finally {
        console.warn = original;
      }
      expect(lines.join("\n")).toContain("[teamwork] registered 26 tools");
      expect(lines.join("\n")).not.toContain("never fired");
      if (!cleanup) throw new Error("setup returned no cleanup");
      expect(cleanup().join("\n")).not.toContain("never fired");
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
  });

  // #413 remainder: the #438 tests above fire the stored callback by hand
  // (synchronously) or never fire it. The host instead fires ASYNC,
  // deferred past setup-end — so no tools and no registration signal may
  // exist at setup-end, and tool USE must work after the deferred fire.
  // The default fakeContext fires synchronously, which hides exactly this
  // coupling; `deferTransformMs` models the host timing faithfully.
  test("#413: async-deferred transform registers after setup-end (no tools/signals before fire), tools usable after", async () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "2000";
    try {
      const captured = fakeContext({ deferTransformMs: 30 });
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      try {
        cleanup = plugin.setup(captured.ctx);
        // Synchronously after setup-end (host reality): no tools yet, and
        // honestly no tools completion/degradation signal either yet. (The
        // fake's hook registrars are synchronous, so per-kind hook lines
        // (#653 P3) legitimately appear here; the deferred surface under
        // test is the tools signal alone.)
        expect(captured.tools).toHaveLength(0);
        expect(lines.join("\n")).not.toContain("[teamwork] registered 26 tools");
        // #1399 added a synchronous loud WARN when ctx.command.transform is
        // absent (this fake omits command); the deferred TOOL surface must
        // still not report tool degradation before its transform fires.
        expect(lines.join("\n")).not.toContain("tool registration degraded");
        expect(lines.join("\n")).not.toContain("never fired");
        await waitUntil(() => captured.tools.length === 26, "deferred transform to register 26 tools");
      } finally {
        console.warn = original;
      }
      expect(lines.join("\n")).toContain("[teamwork] registered 26 tools");
      expect(lines.join("\n")).not.toContain("tool registration degraded");
      expect(lines.join("\n")).not.toContain("never fired");
      // Tool USE after deferred registration (the sync-fake blind spot):
      const ping = await toolByName(captured.tools, "ping").execute({ message: "deferred" });
      expect(resultText(ping)).toBe("pong:deferred");
      if (!cleanup) throw new Error("setup returned no cleanup");
      expect(cleanup().join("\n")).not.toContain("never fired");
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
  });

  test("#413: transform firing after the watchdog bound warns degraded first, then still registers and serves tools", async () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "20";
    try {
      // CR #488: held (not 90ms-timed) transform — firing the watchdog WARN
      // before releasing the callback is deterministic; no timer-vs-poll race.
      const captured = fakeContext({ holdTransform: true });
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      let cleanup: ReturnType<typeof plugin.setup> | undefined;
      try {
        cleanup = plugin.setup(captured.ctx);
        expect(captured.tools).toHaveLength(0);
        await waitUntil(
          () => lines.join("\n").includes("never fired within"),
          "watchdog degraded WARN for unfired transform",
        );
        // The callback is still held (never released), so registration is
        // provably absent — asserted from held state, not from timer timing.
        expect(captured.tools).toHaveLength(0);
        if (captured.fireHeldTransform === null) throw new Error("held transform missing (test harness bug)");
        captured.fireHeldTransform();
        await waitUntil(() => captured.tools.length === 26, "late deferred transform to register 26 tools");
      } finally {
        console.warn = original;
      }
      const joined = lines.join("\n");
      expect(joined).toContain("[teamwork] WARN: tool registration degraded");
      expect(joined).toContain("[teamwork] registered 26 tools");
      // Ordering is the contract: degraded WARN strictly before the
      // eventual success signal, never the reverse, never silent.
      expect(joined.indexOf("never fired within")).toBeLessThan(joined.indexOf("[teamwork] registered 26 tools"));
      const ping = await toolByName(captured.tools, "ping").execute({ message: "late" });
      expect(resultText(ping)).toBe("pong:late");
      if (!cleanup) throw new Error("setup returned no cleanup");
      expect(cleanup().join("\n")).not.toContain("never fired");
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
  });

  test("hook handlers never throw on null/primitive/throwing-getter events (#150/#163)", () => {
    const { ctx } = fakeContext();
    const cleanup = plugin.setup(ctx);
    const permission = cleanup.hooks["permission.evaluate"];
    const before = cleanup.hooks["tool.execute.before"];
    if (!permission || !before) throw new Error("expected both hook handlers on cleanup.hooks");
    const asEvent = (value: unknown) => value as Record<string, unknown>;
    const throwingAgent = new Proxy(
      { agent: "narrator", action: "shell", tool: "view_write" },
      {
        get(target, prop) {
          if (prop === "agent") throw new Error("agent getter boom");
          return Reflect.get(target, prop) as unknown;
        },
      },
    );
    const throwingExtensible = new Proxy(
      { agent: "narrator", action: "shell" },
      {
        isExtensible() { throw new Error("isExtensible boom"); },
      },
    );
    const revoked = Proxy.revocable({ agent: "narrator", action: "shell", tool: "view_write" }, {});
    revoked.revoke();
    const malformed: unknown[] = [null, undefined, "shell", 42, {}, throwingAgent, throwingExtensible, revoked.proxy];
    captureWarnLines(() => {
      for (const event of malformed) {
        expect(() => permission(asEvent(event))).not.toThrow();
        expect(() => before(asEvent(event))).not.toThrow();
      }
      expect(() => permission(Object.freeze({ agent: "narrator", action: "shell" }))).not.toThrow();
    });
  });

  // #286: on tool.execute.before the host hands handlers a copy and
  // copies back only tool/input (binary-proven, GROUND_TRUTH §9/B1), so
  // effect/denied read-back on the copy is false confidence. The deny
  // must be loud-unverified on that surface; permission.evaluate keeps
  // the read-back-verified path (host passes the original object there).
  test("#286: tool.execute.before deny is unverified-by-construction; permission.evaluate stays read-back verified", () => {
    const { ctx } = fakeContext();
    const cleanup = plugin.setup(ctx);
    const permission = cleanup.hooks["permission.evaluate"];
    const before = cleanup.hooks["tool.execute.before"];
    if (!permission || !before) throw new Error("expected both hook handlers on cleanup.hooks");

    const beforeLines = captureWarnLines(() => {
      before({ tool: "teamwork_board_post", agent: "narrator" });
    });
    expect(beforeLines.join("\n")).toContain("[teamwork] WARN: tool.execute.before deny unverified");
    expect(beforeLines.join("\n")).toContain("discards effect/denied");

    const permissionLines = captureWarnLines(() => {
      permission({ agent: "narrator", action: "shell" });
    });
    expect(permissionLines.join("\n")).not.toContain("tool.execute.before deny unverified");
    expect(permissionLines.join("\n")).not.toContain("deny not applied");

    const notes = cleanup().join("\n");
    expect(notes).toContain("deny marked unverified");
    expect(notes).toContain("deny marked: permission shell denied");
  });

  test("#396 errorMessage/guard never throw on hostile rejection values", async () => {
    const captured = fakeContext({ withHostApi: true });
    plugin.setup(captured.ctx);
    const handle = createRun(projectDir, { goal: "issue396-hostile" });
    const coord = { agent: "coordinator", sessionID: "ses_396_coord" };
    const add = toolByName(captured.tools, "swarm_add").execute;

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const plainGetter = (): unknown => {
      const error = new Error("placeholder");
      Object.defineProperty(error, "message", {
        get() {
          throw new Error("boom-getter");
        },
      });
      return error;
    };
    const getterThrowsRevoked = (): unknown => {
      const error = new Error("placeholder");
      Object.defineProperty(error, "message", {
        get() {
          throw revoked.proxy;
        },
      });
      return error;
    };
    const getterThrowsSelf = (): unknown => {
      const error: Error = new Error("placeholder");
      Object.defineProperty(error, "message", {
        get() {
          throw error;
        },
      });
      return error;
    };
    const legs: Array<{ label: string; make: () => unknown }> = [
      { label: "plain-getter", make: plainGetter },
      { label: "revoked-direct", make: () => revoked.proxy },
      { label: "getter-throws-revoked", make: getterThrowsRevoked },
      { label: "getter-throws-self", make: getterThrowsSelf },
    ];
    for (const [index, leg] of legs.entries()) {
      captured.ctx.session = {
        ...fakeSessionApi(captured.host),
        create: async () => {
          throw leg.make();
        },
      };
      // Must RESOLVE with ERROR content — a hostile rejection must never
      // escape the never-throw guard into the host.
      const res = await add(
        { runId: handle.runId, name: `hostile396-${index}`, brief: "hostile brief" },
        coord,
      );
      expectError(res);
    }

    // Direct guard leg: a hostile input getter throwing itself reaches
    // guard's catch -> errorResult -> errorMessage; that path must also
    // resolve with ERROR content, never reject.
    const evilInput: Record<string, unknown> = {};
    const selfError: Error = new Error("placeholder");
    Object.defineProperty(selfError, "message", {
      get() {
        throw selfError;
      },
    });
    Object.defineProperty(evilInput, "message", {
      enumerable: true,
      get() {
        throw selfError;
      },
    });
    const pingRes = await toolByName(captured.tools, "ping").execute(evilInput, coord);
    expectError(pingRes);
  });
});

// Tier 1C regression suites (#168/#169/#243). Each test below fails on the
// pre-fix plugin (verified by stash-and-run against the base sources).
describe("board_post identity fail-closed (#168)", () => {
  async function setupRun(): Promise<{ post: ToolDefinition["execute"]; runId: string; runDir: string }> {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "identity matrix" }),
    ) as { runId: string; path: string };
    return { post: toolByName(tools, "board_post").execute, runId: created.runId, runDir: created.path };
  }

  test("unknown/empty/object-shaped/sharded agents are refused for every author", async () => {
    const { post, runId } = await setupRun();
    const refusedContexts: Array<[string, unknown]> = [
      ["no call context", undefined],
      ["empty context", {}],
      ["empty agent", { agent: "" }],
      ["blank agent", { agent: "   " }],
      ["object agent narrator", { agent: { name: "narrator" } }],
      ["object agent id coordinator", { agent: { id: "coordinator" } }],
      ["array agent", { agent: ["coordinator"] }],
      ["numeric agent", { agent: 42 }],
      ["shard narrator-1", { agent: "narrator-1" }],
      ["shard coordinator-1", { agent: "coordinator-1" }],
      ["lookalike worker-coordinator", { agent: "worker-coordinator" }],
      ["nested info object agent", { info: { agent: { name: "monitor" } } }],
    ];
    for (const [label, callCtx] of refusedContexts) {
      for (const from of ["coordinator", "narrator", "alice"]) {
        const text = expectError(
          await post({ runId, from, text: `${label} spoof` }, callCtx as never),
        );
        expect(text).toContain("board_post denied");
      }
    }
  });

  test("legitimate coordinator and named-member identities still post", async () => {
    const { post, runId, runDir } = await setupRun();
    addMember(runDir, { name: "alice" });
    addMember(runDir, { name: "alice-1" });
    // #238 supersedes the old "exact narrator as itself" ok-case: the
    // narrator is files-only and its board_post is now refused (Tier 2B
    // suite below pins the denial with its reason).
    const okCases: Array<[string, string, unknown]> = [
      ["exact coordinator", "coordinator", { agent: "coordinator" }],
      ["case-variant Coordinator", "coordinator", { agent: "Coordinator" }],
      ["exact monitor as itself", "monitor", { agent: "MONITOR" }],
      ["worker agent, instance member name", "alice", { agent: "worker" }],
      ["named member shard alice-1", "alice-1", { agent: "alice-1" }],
      ["nested info string agent coordinator", "coordinator", { info: { agent: "coordinator" } }],
    ];
    for (const [label, from, callCtx] of okCases) {
      const posted = parseJsonText(
        await post({ runId, from, text: `${label} post` }, callCtx as never),
      ) as { seq?: unknown; from?: unknown };
      expect(typeof posted.seq).toBe("number");
      expect(posted.from).toBe(from);
    }
  });

  test("exact standing roles stay bound to their own name", async () => {
    const { post, runId } = await setupRun();
    expectError(await post({ runId, from: "alice", text: "spoof" }, { agent: "verifier" }));
    expectError(await post({ runId, from: "coordinator", text: "spoof" }, { agent: "monitor" }));
  });

  test("#373 non-standing sessions cannot forge standing-role authorship (coordinator/monitor/verifier/narrator, incl. done)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "issue373-forge" }),
    ) as { runId: string };
    const post = toolByName(tools, "board_post").execute;
    addMember((created as unknown as { path: string }).path, { name: "alice" });
    addMember((created as unknown as { path: string }).path, { name: "verifier" });
    const read = toolByName(tools, "board_read").execute;

    const forgeries: Array<[unknown, string, Record<string, unknown> | undefined]> = [
      [{ agent: "worker" }, "coordinator", undefined],
      [{ agent: "worker" }, "coordinator", { kind: "done" }],
      [{ agent: "general" }, "coordinator", undefined],
      [{ agent: "worker" }, "monitor", undefined],
      [{ agent: "worker" }, "verifier", undefined],
      [{ agent: "worker" }, "verifier", { kind: "done" }],
      [{ agent: "general" }, "narrator", undefined],
      [{ agent: "alice-1" }, "coordinator", undefined],
    ];
    for (const [callCtx, from, extra] of forgeries) {
      const denied = expectError(
        await post({ runId: created.runId, from, text: `@alice FORGED by ${from}`, ...extra }, callCtx as never),
      );
      expect(denied).toContain("board_post denied");
    }
    // Nothing was appended by any forgery attempt.
    const board = parseJsonText(await read({ runId: created.runId })) as unknown[];
    expect(board).toEqual([]);

    // Controls still post: exact standing roles as themselves, and a
    // worker under its instance member name.
    for (const [from, callCtx] of [
      ["coordinator", { agent: "coordinator" }],
      ["monitor", { agent: "monitor" }],
      ["verifier", { agent: "verifier" }],
      ["alice", { agent: "worker" }],
    ] as Array<[string, unknown]>) {
      const posted = parseJsonText(
        await post({ runId: created.runId, from, text: "legit post" }, callCtx as never),
      ) as { seq?: unknown; from?: unknown };
      expect(typeof posted.seq).toBe("number");
      expect(posted.from).toBe(from);
    }
  });
});

describe("permission hook shape variants + verified deny (#169)", () => {
  test("shell denial covers bash/shell.execute/tool-field/object/info/shard variants", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const denyCases: Array<Record<string, unknown>> = [
      { agent: "narrator", action: "bash", effect: "allow" },
      { agent: "narrator", action: "shell.execute", effect: "allow" },
      { agent: "narrator", action: "Shell", effect: "allow" },
      { agent: "monitor", tool: "shell", effect: "allow" },
      { agent: "monitor", tool: { name: "bash" }, effect: "allow" },
      { agent: { name: "narrator" }, action: "shell", effect: "allow" },
      { agent: { id: "monitor" }, action: "shell", effect: "allow" },
      { info: { agent: "narrator" }, action: "shell", effect: "allow" },
      { info: { agent: { name: "monitor" } }, action: "shell", effect: "allow" },
      { agent: "narrator-1", action: "shell", effect: "allow" },
      { agent: "team/monitor", action: "bash", effect: "allow" },
    ];
    for (const event of denyCases) {
      handler(event);
      expect(event["effect"]).toBe("deny");
      expect(event["denied"]).toBe(true);
    }
    const allowCases: Array<Record<string, unknown>> = [
      { agent: "alice", action: "shell", effect: "allow" },
      { agent: "narrator", action: "read", effect: "allow" },
      { agent: "coordinator", action: "bash", effect: "allow" },
      { agent: "worker", action: "shell.execute", effect: "allow" },
    ];
    for (const event of allowCases) {
      handler(event);
      expect(event["effect"]).toBe("allow");
    }
  });

  test("non-extensible event: deny is loud and the handler never throws", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const sealed = Object.preventExtensions({ agent: "narrator", action: "shell", effect: "allow" });
    const lines = captureWarnLines(() => {
      expect(() => handler(sealed)).not.toThrow();
    });
    expect(lines.join("\n")).toContain("[teamwork] WARN: permission deny not applied");
    expect(lines.join("\n")).toContain("narrator");
  });

  test("hook registration failure is loud at setup, not only in cleanup notes", () => {
    const { ctx } = fakeContext({ throwOnPermissionHook: true });
    const lines = captureWarnLines(() => {
      plugin.setup(ctx);
    });
    expect(lines.join("\n")).toContain("[teamwork] WARN: hook registration failed (permission hook (evaluate))");
    expect(lines.join("\n")).toContain("boom-permission");
  });

  test("missing hook registrars are loud at setup (hookless plugin is visible)", () => {
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: unknown) => void) =>
          fn({ namespace: () => {}, add: () => {} }),
      },
    };
    const lines = captureWarnLines(() => {
      plugin.setup(ctx as PluginContext);
    });
    expect(lines.join("\n")).toContain("[teamwork] WARN: hook registration degraded");
  });

  test("tool.execute.before shape variants: object tool names still gate view/plan writes", () => {
    const { ctx, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");
    const objectTool: Record<string, unknown> = { tool: { name: "teamwork_view_write" }, agent: "alice", effect: "allow" };
    handler(objectTool);
    expect(objectTool["effect"]).toBe("deny");
    const infoTool: Record<string, unknown> = { info: { name: "plan_write", agent: "narrator" }, effect: "allow" };
    handler(infoTool);
    expect(infoTool["effect"]).toBe("deny");
  });
});

describe("workers must not spawn subagents (#243)", () => {
  // Corrected spec (integration E2E regression): denial is keyed to swarm
  // SUBAGENT-ROLE agents, not "everyone except coordinator". A coordinator-
  // only gate denied the default-agent root session's legitimate spawn in
  // tests/e2e depth-2 (`Permission denied: subagent`). Primary/default/
  // general/unknown sessions keep the host spawn contract (subagent_depth
  // bounds nesting); Tier-3 member-session binding will close the
  // worker-running-as-general residual.
  test("tool.execute.before denies spawn tools for swarm subagent roles and allows coordinator/primary", () => {
    const { ctx, beforeHandlers } = fakeContext();
    captureWarnLines(() => plugin.setup(ctx));
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");
    const denyCases: Array<Record<string, unknown>> = [
      { tool: "task", agent: "worker", effect: "allow" },
      { tool: "teamwork_task", agent: "narrator", effect: "allow" },
      { tool: { name: "spawn" }, agent: "monitor", effect: "allow" },
      { tool: "subagent", agent: "verifier", effect: "allow" },
      { tool: "task", agent: { name: "worker" }, effect: "allow" },
      { tool: "subagent_spawn", agent: "worker-alpha", effect: "allow" },
    ];
    for (const event of denyCases) {
      handler(event);
      expect(event["effect"]).toBe("deny");
    }
    const allowCases: Array<Record<string, unknown>> = [
      { tool: "task", agent: "coordinator", effect: "allow" },
      { tool: "teamwork_subagent", agent: "Coordinator", effect: "allow" },
      { tool: "task", agent: { name: "coordinator" }, effect: "allow" },
      { tool: "subagent_spawn", agent: "coordinator-1", effect: "allow" },
      { tool: "subagent", agent: "alice", effect: "allow" },
      { tool: "task", effect: "allow" },
      { tool: "subagent", agent: "general", effect: "allow" },
      { tool: "task", agent: "build", effect: "allow" },
      { tool: "todowrite", agent: "worker", effect: "allow" },
      { tool: "board_post", agent: "worker", effect: "allow" },
    ];
    for (const event of allowCases) {
      handler(event);
      expect(event["effect"]).toBe("allow");
    }
  });

  test("permission.evaluate denies spawn actions for swarm subagent roles only", () => {
    const { ctx, permissionHandlers } = fakeContext();
    captureWarnLines(() => plugin.setup(ctx));
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const deniedCases: Array<Record<string, unknown>> = [
      { agent: "worker", action: "subagent", effect: "allow" },
      { agent: "narrator", action: "spawn", effect: "allow" },
      { agent: "monitor", action: "task", effect: "allow" },
      { agent: "verifier", tool: "task", effect: "allow" },
      { agent: { name: "worker" }, action: "subagent", effect: "allow" },
    ];
    for (const event of deniedCases) {
      handler(event);
      expect(event["effect"]).toBe("deny");
    }
    const allowedCases: Array<Record<string, unknown>> = [
      { agent: "coordinator", action: "subagent", effect: "allow" },
      { agent: "alice", action: "task", effect: "allow" },
      { action: "spawn", effect: "allow" },
      { agent: "general", action: "subagent", effect: "allow" },
    ];
    for (const event of allowedCases) {
      handler(event);
      expect(event["effect"]).toBe("allow");
    }
  });
});

describe("Tier 2B host schemas, payload bounds, error reflection (#153 #157 #159)", () => {
  test("tool schemas mirror core constraints: runId/member patterns, sinceSeq minimum, text caps, §8 required lists", () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const props = (name: string) => toolByName(tools, name).input.properties;

    for (const name of ["board_post", "board_read", "board_wait", "view_write", "plan_write"]) {
      const runId = props(name)["runId"];
      expect(runId?.type).toBe("string");
      expect(runId?.pattern).toBe("^[a-z0-9-]{1,40}$");
      expect(runId?.minLength).toBe(1);
      expect(runId?.maxLength).toBe(40);
    }
    for (const name of ["board_read", "board_wait"]) {
      const sinceSeq = props(name)["sinceSeq"];
      expect(sinceSeq?.type).toBe("integer");
      expect(sinceSeq?.minimum).toBe(0);
    }
    const waitMember = props("board_wait")["member"];
    expect(waitMember?.type).toBe("string");
    expect(waitMember?.pattern).toBe("^[a-z0-9][a-z0-9_-]{0,23}$");
    expect(waitMember?.minLength).toBe(1);
    expect(waitMember?.maxLength).toBe(24);
    // #982: board_read treats blank/whitespace member as absent and its
    // schema admits those runtime-valid forms.
    const readMember = props("board_read")["member"];
    expect(readMember?.type).toBe("string");
    expect(readMember?.pattern).toBe("^(?:\\s*|[a-z0-9][a-z0-9_-]{0,23})$");
    expect(props("board_post")["text"]?.maxLength).toBe(MAX_BOARD_TEXT_BYTES);
    expect(props("run_create")["goal"]?.maxLength).toBe(MAX_GOAL_BYTES);

    const view = props("view_write")["view"];
    expect(view?.type).toBe("object");
    expect(view?.additionalProperties).toBe(false);
    expect(view?.required).toEqual([
      "version",
      "as_of_seq",
      "updated_at",
      "headline",
      "phase",
      "attention",
      "workstreams",
      "milestones",
      "risks",
      "goal",
      "running_summary",
      "threads",
    ]);
    expect(view?.properties?.["headline"]?.minLength).toBe(1);
    expect(view?.properties?.["phase"]?.properties?.["label"]?.minLength).toBe(1);
    expect(view?.properties?.["threads"]?.minItems).toBe(1);
    expect(view?.properties?.["threads"]?.maxItems).toBe(6);
    expect(view?.properties?.["threads"]?.items?.required).toEqual(["id"]);
    expect(view?.properties?.["reel"]?.properties?.["frames"]?.minItems).toBe(2);
    expect(view?.properties?.["reel"]?.properties?.["frames"]?.maxItems).toBe(24);
    const feedbackAck = view?.properties?.["feedback_ack"];
    expect(feedbackAck?.type).toBe("object");
    expect(feedbackAck?.required).toEqual(["through_seq", "text"]);
    expect(feedbackAck?.additionalProperties).toBe(false);
    expect(feedbackAck?.properties?.["through_seq"]).toMatchObject({ type: "integer", minimum: 0 });
    expect(feedbackAck?.properties?.["text"]).toMatchObject({ type: "string", minLength: 1 });
    const now = view?.properties?.["now"];
    expect(now?.type).toBe("object");
    expect(now?.minProperties).toBe(1);
    expect(now?.propertyNames).toMatchObject({
      pattern: MEMBER_PATTERN.source,
      minLength: 1,
      maxLength: 24,
    });
    expect(now?.additionalProperties).toMatchObject({ type: "string", minLength: 1 });

    const plan = props("plan_write")["plan"];
    expect(plan?.type).toBe("object");
    expect(plan?.required).toEqual(["goal", "tasks", "threads"]);
    expect(plan?.description).toContain(String(MAX_PLAN_BYTES));
    expect(plan?.properties?.["goal"]?.required).toEqual(["title", "line"]);
    expect(plan?.properties?.["threads"]?.minItems).toBe(1);
    expect(plan?.properties?.["threads"]?.maxItems).toBe(6);
    expect(plan?.properties?.["threads"]?.items?.required).toEqual(["id", "title", "goal", "tasks"]);
    expect(plan?.properties?.["tasks"]?.additionalProperties).toEqual({ type: "string", minLength: 1 });
  });

  test("oversize goal/text yield bounded ERROR content via core caps (#153)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const goalError = expectError(
      await toolByName(tools, "run_create").execute({ goal: "g".repeat(MAX_GOAL_BYTES + 1) }),
    );
    expect(goalError).toContain("goal must be at most");

    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "bounds" }),
    ) as { runId: string };
    const textError = expectError(
      await toolByName(tools, "board_post").execute(
        { runId: created.runId, from: "coordinator", text: "x".repeat(MAX_BOARD_TEXT_BYTES + 1) },
        { agent: "coordinator" },
      ),
    );
    expect(textError).toContain("message text must be at most");
  });

  test("huge echoed fragments truncated with marker (#159): runId, unknown key, newline member", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "echo bounds" }),
    ) as { runId: string };
    const runIdError = expectError(
      await toolByName(tools, "board_read").execute({ runId: "a".repeat(10_000) }),
    );
    expect(runIdError.length).toBeLessThan(400);
    expect(runIdError).toContain("…");
    expect(runIdError.startsWith("ERROR: invalid runId: ")).toBe(true);

    const keyError = expectError(
      await toolByName(tools, "board_post").execute(
        {
          runId: created.runId,
          from: "coordinator",
          text: "hi",
          ["k".repeat(10_000)]: 1,
        },
        { agent: "coordinator" },
      ),
    );
    expect(keyError.length).toBeLessThan(400);
    expect(keyError).toContain("…");
    expect(keyError).toContain("unexpected input field:");

    const newlineError = expectError(
      await toolByName(tools, "board_post").execute(
        { runId: created.runId, from: "alice\nFAKE-LOG", text: "hi" },
        { agent: "worker" },
      ),
    );
    expect(newlineError).not.toContain("\n");
    expect(newlineError).toContain("\\nFAKE-LOG");
  });
});

describe("narrator files-only role binding (#238)", () => {
  const validViewFixture = {
    version: 1,
    as_of_seq: 1,
    updated_at: "2026-12-21T00:00:00.000Z",
    headline: "narrator gate",
    phase: { label: "build", index: 1, total: 1 },
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    goal: "ship it",
    running_summary: "in progress",
    threads: [{ id: "main", state: "active" }],
    reel: { frames: ["first", "second"] },
  };

  test("tool.execute.before denies narrator board_post/board_wait with reason; allows view_write, coordinator and worker posts", () => {
    const { ctx, beforeHandlers } = fakeContext();
    const cleanup = plugin.setup(ctx);
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");

    const postNarrator: Record<string, unknown> = { tool: "teamwork_board_post", agent: "narrator", effect: "allow" };
    handler(postNarrator);
    expect(postNarrator["effect"]).toBe("deny");
    expect(postNarrator["denied"]).toBe(true);

    const waitNarrator: Record<string, unknown> = { tool: "board_wait", agent: "Narrator", effect: "allow" };
    handler(waitNarrator);
    expect(waitNarrator["effect"]).toBe("deny");

    const objectNarrator: Record<string, unknown> = {
      tool: "board_post",
      agent: { name: "narrator" },
      effect: "allow",
    };
    handler(objectNarrator);
    expect(objectNarrator["effect"]).toBe("deny");

    const viewNarrator: Record<string, unknown> = { tool: "teamwork_view_write", agent: "narrator", effect: "allow" };
    handler(viewNarrator);
    expect(viewNarrator["effect"]).toBe("allow");

    const postCoordinator: Record<string, unknown> = { tool: "board_post", agent: "coordinator", effect: "allow" };
    handler(postCoordinator);
    expect(postCoordinator["effect"]).toBe("allow");

    const postWorker: Record<string, unknown> = { tool: "board_post", agent: "worker", effect: "allow" };
    handler(postWorker);
    expect(postWorker["effect"]).toBe("allow");

    const notes = cleanup().join("\n");
    expect(notes).toContain("board_post denied for narrator");
    expect(notes).toContain("board_wait denied for narrator");
  });

  test("tool bodies refuse narrator posts/waits with reason; narrator view_write, coordinator and worker posts allowed", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "narrator gate" }),
    ) as { runId: string };
    const post = toolByName(tools, "board_post").execute;
    addMember((created as unknown as { path: string }).path, { name: "alice" });

    const denied = expectError(
      await post({ runId: created.runId, from: "narrator", text: "@all hi" }, { agent: "narrator" }),
    );
    expect(denied).toContain("board_post denied");
    expect(denied).toContain("narrator");
    // #665: pin the exact #238 files-only reason — the inverse author gate's
    // "must not post as standing role narrator" must not satisfy this test.
    expect(denied).toContain("board_post denied: narrator is files-only and must never post to the board");

    const waitDenied = expectError(
      await toolByName(tools, "board_wait").execute(
        { runId: created.runId, member: "narrator", sinceSeq: 0 },
        { agent: "narrator" },
      ),
    );
    expect(waitDenied).toContain("board_wait denied");
    expect(waitDenied).toContain("board_wait denied: narrator is files-only and must not wait on the board");

    const viewOk = parseJsonText(
      await toolByName(tools, "view_write").execute(
        { runId: created.runId, view: validViewFixture },
        { agent: "narrator" },
      ),
    ) as { ok?: unknown };
    expect(viewOk.ok).toBe(true);

    const coordinatorPost = parseJsonText(
      await post({ runId: created.runId, from: "coordinator", text: "@alice brief" }, { agent: "coordinator" }),
    ) as { seq?: unknown };
    expect(typeof coordinatorPost.seq).toBe("number");

    const workerPost = parseJsonText(
      await post({ runId: created.runId, from: "alice", text: "@coordinator [done] x" }, { agent: "worker" }),
    ) as { seq?: unknown };
    expect(typeof workerPost.seq).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// Tier 2C test pressure (#216/#217/#218/#221). #216's visibility semantics
// were pinned by Tier 2A's test above via plugin posts; the test below adds
// the remaining real_remaining gap: seeding the store DIRECTLY through the
// real core API (createRun/appendBoardMessage on disk) and exact sinceSeq
// slicing through the plugin tool, so a wake-filter sabotage of board_read
// (messagesFor in place of readBoardForMember) goes red here.
// ---------------------------------------------------------------------------

describe("Tier 2C #216: board_read over a directly core-seeded store", () => {
  test("peer brief visible by seq, per-message wakes exact, sinceSeq slicing exact", async () => {
    const handle = createRun(projectDir, { goal: "tier2c-seed" });
    addMember(handle.runDir, { name: "alice" });
    addMember(handle.runDir, { name: "bob" });
    const seed: Array<[string, string]> = [
      ["coordinator", "@alice first brief"],
      ["coordinator", "@bob peer brief for bob"],
      ["coordinator", "@all broadcast"],
      ["alice", "@alice talking to myself"],
      ["coordinator", "plain note no mention"],
    ];
    for (const [from, text] of seed) appendBoardMessage(handle.runDir, { from, text });
    // Sanity: the seeding above really landed on disk through core.
    expect(readBoard(handle.runDir).map((m) => m["text"])).toEqual(seed.map(([, t]) => t));

    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const read = toolByName(tools, "board_read").execute;

    // Visibility: alice sees bob's peer brief (#2) too; wakes says whether
    // it wakes HER (own=false, @all=true, @other=false, plain=false).
    const forAlice = extractMessages(parseJsonText(await read({ runId: handle.runId, member: "alice", sinceSeq: 0 })));
    expect(forAlice.map((m) => m["seq"])).toEqual([1, 2, 3, 4, 5]);
    expect(forAlice.map((m) => m["text"])).toEqual(seed.map(([, t]) => t));
    expect(forAlice.map((m) => m["wakes"])).toEqual([true, false, true, false, false]);

    const forBob = extractMessages(parseJsonText(await read({ runId: handle.runId, member: "bob", sinceSeq: 0 })));
    expect(forBob.map((m) => m["seq"])).toEqual([1, 2, 3, 4, 5]);
    expect(forBob.map((m) => m["wakes"])).toEqual([false, true, true, false, false]);

    // Exact sinceSeq slicing (2A's test only sliced at 0): seq > sinceSeq.
    const sliced = extractMessages(parseJsonText(await read({ runId: handle.runId, member: "alice", sinceSeq: 2 })));
    expect(sliced.map((m) => m["seq"])).toEqual([3, 4, 5]);
    expect(sliced.map((m) => m["wakes"])).toEqual([true, false, false]);
    const tail = extractMessages(parseJsonText(await read({ runId: handle.runId, member: "alice", sinceSeq: 4 })));
    expect(tail.map((m) => m["seq"])).toEqual([5]);
    expect(tail.map((m) => m["wakes"])).toEqual([false]);
    expect(extractMessages(parseJsonText(await read({ runId: handle.runId, member: "alice", sinceSeq: 5 })))).toEqual([]);

    // No member: whole visible board after sinceSeq, no wakes annotation.
    const noMember = extractMessages(parseJsonText(await read({ runId: handle.runId, sinceSeq: 2 })));
    expect(noMember.map((m) => m["seq"])).toEqual([3, 4, 5]);
    expect(noMember[0]?.["wakes"]).toBeUndefined();
  });
});

describe("Tier 2C #217: hook extraction against GT §9 event shapes", () => {
  // GT §9 live-observed keys — tool.execute.before: [tool, info, codemode,
  // sessionID, agent, messageID, id, input]; permission.evaluate:
  // [sessionID, agent, action, resources, metadata, source, effect];
  // execute ctx: [sessionID, agent, messageID, id, progress, tool, signal].
  // Tier 1C covered flat + some object/info variants; these fill the
  // remaining full-key-set and fallback-field shapes (info.id, info.tool,
  // tool.id-only objects, top-level name).
  const gtKeys = {
    codemode: false,
    sessionID: "ses_tier2c",
    messageID: "msg_tier2c",
    id: "call_tier2c",
    input: {},
  } as const;

  test("tool.execute.before: GT full-key, tool-object-id, info.id/info.tool/name shapes gate view/plan", () => {
    const { ctx, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");

    const denyCases: Array<Record<string, unknown>> = [
      // Full §9 key set, flat tool/agent.
      { ...gtKeys, tool: "teamwork_view_write", info: { name: "teamwork_view_write" }, agent: "alice", effect: "allow" },
      // Tool-object with ONLY id (no name); agent nested in info.
      { ...gtKeys, tool: { id: "teamwork_view_write" }, info: { agent: "alice" }, effect: "allow" },
      // Info-only: name + agent, no top-level tool/agent keys.
      { ...gtKeys, info: { name: "plan_write", agent: "alice" }, effect: "allow" },
      // Info-only via info.id fallback; object-shaped nested agent.
      { ...gtKeys, info: { id: "teamwork_plan_write", agent: { name: "alice" } }, effect: "allow" },
      // Top-level name key (toolNameOf's event.name fallback).
      { ...gtKeys, name: "teamwork_view_write", agent: "alice", effect: "allow" },
      // Narrator board_post via tool-object name + info.agent.
      { ...gtKeys, tool: { name: "board_post" }, info: { agent: "narrator" }, effect: "allow" },
    ];
    for (const event of denyCases) {
      handler(event);
      expect(event["effect"]).toBe("deny");
      expect(event["denied"]).toBe(true);
    }

    const allowCases: Array<Record<string, unknown>> = [
      // Info.id tool name + exact coordinator agent in info.
      { ...gtKeys, info: { id: "plan_write", agent: "coordinator" }, effect: "allow" },
      // info.tool string fallback + narrator for view_write.
      { ...gtKeys, info: { tool: "view_write", agent: "narrator" }, effect: "allow" },
      // Tool-object name + coordinator for view_write.
      { ...gtKeys, tool: { name: "teamwork_view_write" }, info: { agent: "coordinator" }, effect: "allow" },
      // Worker board_post in a full §9 shape is not narrator-gated.
      { ...gtKeys, tool: "teamwork_board_post", info: { agent: "worker" }, effect: "allow" },
      // Object-shaped coordinator agent for plan_write (agentOf sees the
      // string candidate? No: object -> "" -> deny is correct fail-closed,
      // so this case must NOT be here; see denyCases info.id object agent.)
    ];
    for (const event of allowCases) {
      handler(event);
      expect(event["effect"]).toBe("allow");
    }
  });

  test("permission.evaluate: GT key set with nested shell identity denies, coordinator allows", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");

    const denyCases: Array<Record<string, unknown>> = [
      // tool-object id "bash" + object-shaped monitor id.
      {
        sessionID: "ses_tier2c", agent: { id: "monitor" }, action: "shell",
        resources: [], metadata: {}, source: "test", tool: { id: "bash" }, effect: "allow",
      },
      // Shell tool name carried only in info.name; agent only in info.agent.
      { sessionID: "ses_tier2c", info: { name: "bash", agent: "narrator" }, effect: "allow" },
    ];
    for (const event of denyCases) {
      handler(event);
      expect(event["effect"]).toBe("deny");
      expect(event["denied"]).toBe(true);
    }

    const allow: Record<string, unknown> = {
      sessionID: "ses_tier2c", info: { name: "bash", agent: "coordinator" }, effect: "allow",
    };
    handler(allow);
    expect(allow["effect"]).toBe("allow");
  });

  test("view_write/plan_write tool bodies read the agent from GT execute-ctx shapes", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const handle = createRun(projectDir, { goal: "tier2c-gate-ctx" });
    const plan = {
      goal: { title: "ship the ground truth", line: "one line goal" },
      tasks: { alice: "do the thing" },
      threads: [{ id: "main", title: "main thread", goal: "main goal", tasks: ["t1"] }],
    };
    const view = {
      version: 1, as_of_seq: 0, updated_at: "2026-12-21T00:00:00.000Z", headline: "gt ctx",
      phase: { label: "build", index: 1, total: 1 }, attention: [], workstreams: [],
      milestones: [], risks: [], goal: "ship it", running_summary: "in progress",
      threads: [{ id: "main", state: "active" }], reel: { frames: ["first", "second"] },
    };
    const planWrite = toolByName(tools, "plan_write").execute;
    // §9 execute ctx keys [sessionID, agent, messageID, id, progress, tool, signal].
    const gtCtx = {
      sessionID: "ses_tier2c", agent: "coordinator", messageID: "msg1", id: "call1",
      progress: {}, tool: "teamwork_plan_write", signal: undefined,
    };
    const okPlan = parseJsonText(await planWrite({ runId: handle.runId, plan }, gtCtx)) as { ok?: unknown };
    expect(okPlan.ok).toBe(true);
    // Same full ctx shape but a non-coordinator / info-nested agent denies.
    expectError(await planWrite({ runId: handle.runId, plan }, { ...gtCtx, agent: "alice" }));
    expectError(await planWrite({ runId: handle.runId, plan }, { info: { agent: "alice" } }));

    const viewWrite = toolByName(tools, "view_write").execute;
    const okView = parseJsonText(
      await viewWrite({ runId: handle.runId, view }, { sessionID: "ses_tier2c", info: { agent: "narrator" } }),
    ) as { ok?: unknown };
    expect(okView.ok).toBe(true);
    expectError(await viewWrite({ runId: handle.runId, view }, { sessionID: "ses_tier2c", info: { agent: "worker" } }));
  });
});

describe("Tier 2C #218: each hook registrar shape in isolation", () => {
  function baseCtx(extra: Record<string, unknown>): { ctx: PluginContext; tools: ToolDefinition[] } {
    const tools: ToolDefinition[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: (t: ToolDefinition) => void }) => void) =>
          fn({ namespace: () => {}, add: (t: ToolDefinition) => tools.push(t) }),
      },
      ...extra,
    };
    return { ctx: ctx as PluginContext, tools };
  }

  function setupCapturing(ctx: PluginContext): ReturnType<typeof plugin.setup> {
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    captureWarnLines(() => {
      cleanup = plugin.setup(ctx);
    });
    if (!cleanup) throw new Error("setup returned no cleanup");
    return cleanup;
  }

  test("permission.hook('evaluate') ONLY: captured handler is cleanup.hooks and denies narrator shell", () => {
    const captured = new Map<string, HookHandler>();
    const { ctx, tools } = baseCtx({
      permission: { hook: (name: string, handler: HookHandler) => captured.set(name, handler) },
    });
    const cleanup = setupCapturing(ctx);
    expect(tools.map((t) => t.name)).toEqual([...EXPECTED_TOOLS]);
    expect([...captured.keys()]).toEqual(["evaluate"]);
    const handler = captured.get("evaluate");
    if (!handler) throw new Error("evaluate handler not captured");
    expect(cleanup.hooks["permission.evaluate"]).toBe(handler);
    const event: Record<string, unknown> = { agent: "narrator", action: "shell", effect: "allow" };
    handler(event);
    expect(event["effect"]).toBe("deny");
    expect(cleanup().join("\n")).toContain("registered: permission hook (evaluate)");
  });

  test("ctx.tool.execute.before ONLY: captured handler is cleanup.hooks and denies alice view_write", () => {
    const captured: HookHandler[] = [];
    const { ctx } = baseCtx({
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: () => void }) => void) =>
          fn({ namespace: () => {}, add: () => {} }),
        execute: { before: (handler: HookHandler) => captured.push(handler) },
      },
    });
    const cleanup = setupCapturing(ctx);
    expect(captured).toHaveLength(1);
    expect(cleanup.hooks["tool.execute.before"]).toBe(captured[0]);
    const event: Record<string, unknown> = { tool: "view_write", agent: "alice", effect: "allow" };
    captured[0]?.(event);
    expect(event["effect"]).toBe("deny");
  });

  test("generic ctx.hook ONLY: both canonical names captured, identical to cleanup.hooks, callable", () => {
    const captured = new Map<string, HookHandler>();
    const { ctx } = baseCtx({
      hook: (name: string, handler: HookHandler) => captured.set(name, handler),
    });
    const cleanup = setupCapturing(ctx);
    expect([...captured.keys()].sort()).toEqual(["evaluate", "execute.before"]);
    expect(cleanup.hooks["permission.evaluate"]).toBe(captured.get("evaluate"));
    expect(cleanup.hooks["tool.execute.before"]).toBe(captured.get("execute.before"));
    const permEvent: Record<string, unknown> = { agent: "monitor", action: "bash", effect: "allow" };
    captured.get("evaluate")?.(permEvent);
    expect(permEvent["effect"]).toBe("deny");
    const beforeEvent: Record<string, unknown> = { tool: "plan_write", agent: "narrator", effect: "allow" };
    captured.get("execute.before")?.(beforeEvent);
    expect(beforeEvent["effect"]).toBe("deny");
  });

  test("throwing permission registrar leaves tool/generic shapes registered; setup never throws", () => {
    const toolHookCaptured = new Map<string, HookHandler>();
    const beforeCaptured: HookHandler[] = [];
    const genericCaptured = new Map<string, HookHandler>();
    const tools: ToolDefinition[] = [];
    const ctx = {
      location: { directory: projectDir },
      permission: { hook: () => { throw new Error("boom-perm-218"); } },
      hook: (name: string, handler: HookHandler) => genericCaptured.set(name, handler),
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: (t: ToolDefinition) => void }) => void) =>
          fn({ namespace: () => {}, add: (t: ToolDefinition) => tools.push(t) }),
        hook: (name: string, handler: HookHandler) => toolHookCaptured.set(name, handler),
        execute: { before: (handler: HookHandler) => beforeCaptured.push(handler) },
      },
    } as unknown as PluginContext;
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    const lines = captureWarnLines(() => {
      expect(() => {
        cleanup = plugin.setup(ctx);
      }).not.toThrow();
    });
    expect(lines.join("\n")).toContain("boom-perm-218");
    expect(tools.map((t) => t.name)).toEqual([...EXPECTED_TOOLS]);
    // Other handlers still registered despite the throwing permission
    // registrar — under #292 first-success-wins dedupe: permission falls
    // back to generic "evaluate"; the tool handler wins via the first
    // shape (tool.execute.before), so later alias shapes are skipped.
    expect([...toolHookCaptured.keys()]).toEqual([]);
    expect(beforeCaptured).toHaveLength(1);
    expect([...genericCaptured.keys()].sort()).toEqual(["evaluate"]);
    if (!cleanup) throw new Error("setup returned no cleanup");
    // And the surviving tool-hook handler still gates correctly. Invoked
    // BEFORE cleanup(): post-cleanup handlers are inert under #1314.
    const event: Record<string, unknown> = { tool: "teamwork_view_write", agent: "alice", effect: "allow" };
    beforeCaptured[0]?.(event);
    expect(event["effect"]).toBe("deny");
    expect(cleanup().join("\n")).toContain("boom-perm-218");
  });
});

describe("Tier 2C #221: agents/*.md frontmatter host contract", () => {
  interface PermissionTriple { action: string; resource: string; effect: string }

  function parseAgentFrontmatter(file: string): {
    name: string | undefined;
    mode: string | undefined;
    triples: PermissionTriple[];
  } {
    const raw = readFileSync(join(import.meta.dir, "../../agents", file), "utf8");
    const lines = raw.split("\n");
    if (lines[0]?.trim() !== "---") throw new Error(`${file}: missing opening frontmatter fence`);
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (end < 0) throw new Error(`${file}: missing closing frontmatter fence`);
    const stripQuotes = (v: string): string => v.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    const top: Record<string, string> = {};
    const triples: PermissionTriple[] = [];
    let current: Partial<PermissionTriple> | undefined;
    for (const line of lines.slice(1, end)) {
      const trimmed = line.trim();
      if (!line.startsWith(" ") && !line.startsWith("\t") && !trimmed.startsWith("-")) {
        const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(trimmed);
        if (m?.[1] !== undefined) top[m[1].toLowerCase()] = stripQuotes(m[2] ?? "");
        continue;
      }
      const actionMatch = /^-\s*action:\s*(.*)$/.exec(trimmed);
      if (actionMatch) {
        current = { action: stripQuotes(actionMatch[1] ?? ""), resource: "", effect: "" };
        triples.push(current as PermissionTriple);
        continue;
      }
      if (current !== undefined) {
        const resourceMatch = /^resource:\s*(.*)$/.exec(trimmed);
        const effectMatch = /^effect:\s*(.*)$/.exec(trimmed);
        if (resourceMatch) current.resource = stripQuotes(resourceMatch[1] ?? "");
        if (effectMatch) current.effect = stripQuotes(effectMatch[1] ?? "");
      }
    }
    return { name: top["name"], mode: top["mode"], triples };
  }

  test("modes: coordinator primary, the other four subagent; name matches filename", () => {
    const files = readdirSync(join(import.meta.dir, "../../agents"))
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .sort();
    expect(files).toEqual([
      "coordinator.md",
      "monitor.md",
      "narrator.md",
      "teamwork-auditor.md",
      "teamwork-challenger.md",
      "teamwork-critic.md",
      "teamwork-dependency.md",
      "teamwork-document-victory-auditor.md",
      "teamwork-explorer.md",
      "teamwork-implementer.md",
      "teamwork-interviewer.md",
      "teamwork-optimizer-victory-auditor.md",
      "teamwork-orchestrator.md",
      "teamwork-reviewer.md",
      "teamwork-spec-miner.md",
      "teamwork-spec-reviewer.md",
      "teamwork-test-writer.md",
      "teamwork-victory-auditor.md",
      "teamwork-worker.md",
      "teamwork.md",
      "verifier.md",
      "worker.md",
    ]);
    const expectedMode: Record<string, string> = {
      "coordinator.md": "primary",
      "monitor.md": "subagent",
      "narrator.md": "subagent",
      "verifier.md": "subagent",
      "worker.md": "subagent",
    };
    for (const file of files) {
      const parsed = parseAgentFrontmatter(file);
      expect(parsed.name, `${file} name`).toBe(file.replace(/\.md$/, ""));
      expect(parsed.mode, `${file} mode`).toBe(expectedMode[file] ?? "subagent");
    }
  });

  test("proven permission tails: worker subagent deny last, narrator board_post deny last, verifier edit deny in tail", () => {
    const worker = parseAgentFrontmatter("worker.md");
    const workerSubagent = worker.triples.findIndex((t) => t.action === "subagent" && t.effect === "deny");
    expect(workerSubagent).toBeGreaterThanOrEqual(0);
    expect(worker.triples[worker.triples.length - 1]).toMatchObject({ action: "subagent", effect: "deny" });

    const narrator = parseAgentFrontmatter("narrator.md");
    expect(narrator.triples[narrator.triples.length - 1]).toMatchObject({
      action: "teamwork_board_post",
      resource: "*",
      effect: "deny",
    });

    const verifier = parseAgentFrontmatter("verifier.md");
    const editDenyIdx = verifier.triples.findIndex((t) => t.action === "edit" && t.effect === "deny");
    const shellAllowIdx = verifier.triples.findIndex((t) => t.action === "shell" && t.effect === "allow");
    expect(editDenyIdx).toBeGreaterThanOrEqual(0);
    expect(shellAllowIdx).toBeGreaterThanOrEqual(0);
    // The edit deny sits in the tail: after the shell allow, within the
    // final two triples (edit deny, then subagent deny).
    expect(editDenyIdx).toBeGreaterThan(shellAllowIdx);
    expect(verifier.triples.length - editDenyIdx).toBeLessThanOrEqual(2);
    expect(verifier.triples[verifier.triples.length - 1]).toMatchObject({ action: "subagent", effect: "deny" });
  });
});

// ---------------------------------------------------------------------------
// #478: prompt required-field parity vs the registered plugin schemas.
// The prompt-lint in cli.test.ts guards tool NAMES; this harness guards the
// transcribed `required` sets. Expected phrases are generated from the live
// captured tool schemas (no src-text regex), so a schema required-field
// change or a prompt transcription drift fails here. Optional fields are
// pinned only where #360/#455 named them (cli.test.ts), not exhaustively.
// ---------------------------------------------------------------------------

describe("#478: agents/*.md required-field transcriptions match registered schemas", () => {
  // Tools each prompt transcribes a required set for (explicit inventory).
  const TRANSCRIBED: Record<string, readonly string[]> = {
    "coordinator.md": [
      "ping",
      "run_create",
      "run_list",
      "board_post",
      "board_read",
      "board_wait",
      "view_write",
      "plan_write",
      "swarm_add",
      "swarm_status",
      "swarm_kill",
      "swarm_prompt",
      "swarm_model",
      "swarm_models",
      "swarm_title",
      "swarm_channel",
      "monitor_wait",
      "workflow_run",
      "workflow_status",
    ],
    "worker.md": ["board_post", "board_read", "board_wait"],
    "verifier.md": ["board_post", "board_read", "board_wait", "swarm_status"],
    "monitor.md": ["monitor_wait", "board_post", "board_read", "board_wait"],
    "narrator.md": ["board_read", "view_write"],
  };
  // Empty-required tools whose prompts state the empty set in words.
  const NO_REQUIRED_PHRASE: Record<string, string> = {
    run_create: "`teamwork_run_create` — none required",
    run_list: "`teamwork_run_list` — no parameters",
    swarm_models: "`teamwork_swarm_models` — no parameters",
  };

  test("every transcribed required set matches the registered schema for that tool", () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    expect([...(TRANSCRIBED["coordinator.md"] ?? [])].sort()).toEqual([...EXPECTED_TOOLS].filter((name) => !["start", "interview", "plan", "spawn", "rotate", "gate", "status"].includes(name)).sort());
    const agentsDir = join(import.meta.dir, "../../agents");
    // CR #488: parse the COMPLETE documented list from the prompt and compare
    // exact sets both ways. A bare `includes(expectedPhrase)` accepts an
    // extra field appended after the expected prefix (e.g. worker board_post
    // documented as runId/from/text/channel still contains the runId/from/text
    // phrase), so prompt-side drift in the adding direction was invisible.
    const documentedRequired = (text: string, name: string): string[] | null => {
      const match = new RegExp(`\`teamwork_${name}\`\\s*—\\s*required\\s+((?:\`[a-zA-Z0-9_]+\`(?:,\\s*)?)+)`).exec(
        text,
      );
      if (match === null) return null;
      return [...(match[1] ?? "").matchAll(/`([a-zA-Z0-9_]+)`/g)].map((field) => field[1] ?? "");
    };
    for (const [file, toolNames] of Object.entries(TRANSCRIBED)) {
      const text = readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
      for (const name of toolNames) {
        const required = [...(toolByName(tools, name).input.required ?? [])].sort();
        if (required.length > 0) {
          const documented = documentedRequired(text, name);
          expect(documented, `${file}: \`teamwork_${name}\` required list must be documented`).not.toBeNull();
          expect([...(documented ?? [])].sort(), `${file}: \`teamwork_${name}\` documented required set`).toEqual(
            required,
          );
        } else {
          const expected = NO_REQUIRED_PHRASE[name] ?? `\`teamwork_${name}\``;
          expect(text.includes(expected), `${file}: ${expected}`).toBe(true);
          // The documented-required parse must not find a required list for
          // a schema-empty tool either (same exactness in this direction).
          expect(documentedRequired(text, name), `${file}: \`teamwork_${name}\` must not document required fields`).toBeNull();
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Tier 3C (§3.3): blocking board_wait park + first-touch session binding.
// Real core temp store + real plugin executes with fake execute ctxs
// carrying sessionID/agent/signal (the proven §Q3 fields). These tests
// FAIL on the pre-3C plugin (board_wait was a non-blocking snapshot
// returning a bare array; timeoutMs was an unknown field) — verified by
// stash-and-run against the pre-3C plugin source.
// ---------------------------------------------------------------------------

describe("Tier 3C: blocking board_wait park + first-touch binding (#206 #233 #246 #182)", () => {
  interface WaitOutcome {
    outcome: string;
    messages: Array<Record<string, unknown>>;
    headSeq: number;
  }

  function parseWait(result: ToolResult): WaitOutcome {
    return parseJsonText(result) as WaitOutcome;
  }

  function setupTools(): ToolDefinition[] {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    return tools;
  }

  test("schema: board_wait timeoutMs is an integer in [0, 55000], not required; invalid values ERROR", async () => {
    const tools = setupTools();
    const timeoutProp = toolByName(tools, "board_wait").input.properties["timeoutMs"];
    expect(timeoutProp?.type).toBe("integer");
    expect(timeoutProp?.minimum).toBe(0);
    expect(timeoutProp?.maximum).toBe(55_000);
    expect(toolByName(tools, "board_wait").input.required).toEqual(["runId", "member", "sinceSeq"]);
    expect(toolByName(tools, "board_wait").description).toContain("Blocking wait");

    const handle = createRun(projectDir, { goal: "tier3c-timeout-validation" });
    const wait = toolByName(tools, "board_wait").execute;
    for (const bad of [-1, 55_001, 1.5, "100", Number.NaN]) {
      expectError(
        await wait({ runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: bad }),
      );
    }
  });

  test("timeoutMs=0 is a single snapshot (compat): pending brief wakes, empty board times out", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-snapshot" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice brief one" });
    const wait = toolByName(tools, "board_wait").execute;

    const woken = parseWait(
      await wait({ runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: 0 }, { agent: "worker" }),
    );
    expect(woken.outcome).toBe("wake");
    expect(woken.messages.map((m) => m["text"])).toEqual(["@alice brief one"]);
    expect(woken.headSeq).toBe(1);

    const none = parseWait(
      await wait({ runId: handle.runId, member: "alice", sinceSeq: 999, timeoutMs: 0 }, { agent: "worker" }),
    );
    expect(none).toEqual({ outcome: "timeout", messages: [], headSeq: 999 });
  });

  test("brief-first (#182): first board_wait{sinceSeq: briefSeq-1} returns the brief as the wake", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-brief-first" });
    addMember(handle.runDir, { name: "alice" });
    const brief = appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice do the thing" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice later context" });

    const wait = toolByName(tools, "board_wait").execute;
    const outcome = parseWait(
      await wait(
        { runId: handle.runId, member: "alice", sinceSeq: brief.seq - 1, timeoutMs: 0 },
        { agent: "worker" },
      ),
    );
    expect(outcome.outcome).toBe("wake");
    expect(outcome.messages.map((m) => m["seq"])).toContain(brief.seq);
    expect(outcome.headSeq).toBe(2);
  });

  test("blocking wake: external post mid-park wakes with receipts persisted (bind + lastReadSeq + working)", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-blocking-wake" });
    addMember(handle.runDir, { name: "alice" });

    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const pending = wait(
      { runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: 3000 },
      { agent: "worker", sessionID: "ses_alice_3c", signal: { aborted: false } },
    );
    const timer = setTimeout(() => {
      appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice wake up" });
    }, 120);
    const outcome = parseWait(await pending);
    clearTimeout(timer);
    const elapsed = Date.now() - t0;

    expect(outcome.outcome).toBe("wake");
    expect(outcome.messages.map((m) => m["text"])).toEqual(["@alice wake up"]);
    expect(outcome.headSeq).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(3000);

    const member = getMember(handle.runDir, "alice");
    expect(member.sessionID).toBe("ses_alice_3c");
    expect(member.agent).toBe("worker");
    expect(member.lastReadSeq).toBe(1);
    expect(member.parkedSinceSeq).toBe(0);
    expect(member.state).toBe("working");
  });

  test("absent timeoutMs defaults to blocking (park returns on wake, not an instant snapshot)", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-default-blocking" });
    addMember(handle.runDir, { name: "alice" });
    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const pending = wait({ runId: handle.runId, member: "alice", sinceSeq: 0 }, { agent: "worker" });
    const timer = setTimeout(() => {
      appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice later" });
    }, 120);
    const outcome = parseWait(await pending);
    clearTimeout(timer);
    expect(outcome.outcome).toBe("wake");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
  });

  test("timeout outcome at the deadline; headSeq is the board head past non-waking posts", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-timeout" });
    addMember(handle.runDir, { name: "bob" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@bob for bob only" });

    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const outcome = parseWait(
      await wait({ runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: 300 }, { agent: "worker" }),
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(outcome).toEqual({ outcome: "timeout", messages: [], headSeq: 1 });
  });

  test("killed outcome: registry kill mid-park wakes the parker with outcome killed", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-killed-mid-park" });
    addMember(handle.runDir, { name: "alice" });

    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const pending = wait(
      { runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: 3000 },
      { agent: "worker", sessionID: "ses_alice_kill" },
    );
    const timer = setTimeout(() => {
      markMemberKilled(handle.runDir, "alice");
    }, 120);
    const outcome = parseWait(await pending);
    clearTimeout(timer);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(outcome.outcome).toBe("killed");
    expect(outcome.messages).toEqual([]);
    expect(getMember(handle.runDir, "alice").state).toBe("killed");
  });

  test("already-killed member: board_wait answers killed outcome (not an error), board_post is refused", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-killed-entry" });
    addMember(handle.runDir, { name: "frank" });
    markMemberKilled(handle.runDir, "frank");

    const wait = toolByName(tools, "board_wait").execute;
    const woken = parseWait(
      await wait({ runId: handle.runId, member: "frank", sinceSeq: 0, timeoutMs: 0 }, { agent: "worker", sessionID: "ses_frank" }),
    );
    expect(woken.outcome).toBe("killed");
    expect(woken.messages).toEqual([]);

    const post = toolByName(tools, "board_post").execute;
    const denied = expectError(
      await post(
        { runId: handle.runId, from: "frank", text: "@coordinator [done] x" },
        { agent: "worker", sessionID: "ses_frank" },
      ),
    );
    expect(denied).toContain("member frank is killed");
  });

  test("aborted outcome: execute signal flips mid-park", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-aborted" });
    addMember(handle.runDir, { name: "alice" });

    const signal = { aborted: false };
    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const pending = wait(
      { runId: handle.runId, member: "alice", sinceSeq: 0, timeoutMs: 3000 },
      { agent: "worker", sessionID: "ses_alice_abort", signal },
    );
    const timer = setTimeout(() => {
      signal.aborted = true;
    }, 120);
    const outcome = parseWait(await pending);
    clearTimeout(timer);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(outcome).toEqual({ outcome: "aborted", messages: [], headSeq: 0 });
  });

  test("first-touch binding on board_post: binds, records lastPostSeq/working; second session is hard-refused", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-bind-post" });
    addMember(handle.runDir, { name: "carol" });

    const post = toolByName(tools, "board_post").execute;
    const posted = parseJsonText(
      await post(
        { runId: handle.runId, from: "carol", text: "@coordinator [done] brief=#0 x" },
        { agent: "worker", sessionID: "ses_carol_1" },
      ),
    ) as { seq?: unknown };
    expect(typeof posted.seq).toBe("number");

    const bound = getMember(handle.runDir, "carol");
    expect(bound.sessionID).toBe("ses_carol_1");
    expect(bound.agent).toBe("worker");
    expect(bound.lastPostSeq).toBe(posted.seq as number);
    expect(bound.state).toBe("working");

    // Same session re-posts and waits fine.
    const again = parseJsonText(
      await post(
        { runId: handle.runId, from: "carol", text: "@coordinator still here" },
        { agent: "worker", sessionID: "ses_carol_1" },
      ),
    ) as { seq?: unknown };
    expect(typeof again.seq).toBe("number");

    // A DIFFERENT session claiming carol is refused on both post and wait.
    const spoofedPost = expectError(
      await post(
        { runId: handle.runId, from: "carol", text: "impostor post" },
        { agent: "worker", sessionID: "ses_other" },
      ),
    );
    expect(spoofedPost).toContain("member carol is bound to a different session");
    expect(spoofedPost).toContain("Tier 3D1");

    const wait = toolByName(tools, "board_wait").execute;
    const spoofedWait = expectError(
      await wait(
        { runId: handle.runId, member: "carol", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_other" },
      ),
    );
    expect(spoofedWait).toContain("bound to a different session");
  });

  test("binding refreshes a null agent for the already-bound session", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-bind-agent-refresh" });
    addMember(handle.runDir, { name: "erin", sessionID: "ses_erin", agent: null });

    const post = toolByName(tools, "board_post").execute;
    const posted = parseJsonText(
      await post(
        { runId: handle.runId, from: "erin", text: "@coordinator [done] brief=#0 y" },
        { agent: "worker", sessionID: "ses_erin" },
      ),
    ) as { seq?: unknown };
    expect(typeof posted.seq).toBe("number");
    expect(getMember(handle.runDir, "erin").agent).toBe("worker");
  });

  test("legacy unregistered member parks fine (no registry record, no binding, no error)", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-legacy" });
    // Legacy board line: unknown @mentions are refused on the current write
    // path (#1113), but board_wait still has to read stored history.
    writeFileSync(
      join(handle.runDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, from: "coordinator", text: "@ghost boo" })}\n`,
    );

    const wait = toolByName(tools, "board_wait").execute;
    const outcome = parseWait(
      await wait(
        { runId: handle.runId, member: "ghost", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_ghost" },
      ),
    );
    expect(outcome.outcome).toBe("wake");
    expect(outcome.messages.map((m) => m["text"])).toEqual(["@ghost boo"]);
    // No member record was conjured by the legacy park.
    expect(() => getMember(handle.runDir, "ghost")).toThrow();
  });

  test("board_read receipt: bound/unbound session advances lastReadSeq, foreign session does not; reads never bind", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-read-receipt" });
    addMember(handle.runDir, { name: "alice", sessionID: "ses_alice_read", agent: "worker" });
    addMember(handle.runDir, { name: "gina" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice one" });

    const read = toolByName(tools, "board_read").execute;
    const asAlice = () => read({ runId: handle.runId, member: "alice", sinceSeq: 0 }, { agent: "worker", sessionID: "ses_alice_read" });
    await asAlice();
    expect(getMember(handle.runDir, "alice").lastReadSeq).toBe(1);

    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice two" });
    // Foreign session: visibility intact, receipt NOT advanced.
    const foreign = extractMessages(
      parseJsonText(await read({ runId: handle.runId, member: "alice", sinceSeq: 0 }, { agent: "worker", sessionID: "ses_someone_else" })),
    );
    expect(foreign.map((m) => m["seq"])).toEqual([1, 2]);
    expect(getMember(handle.runDir, "alice").lastReadSeq).toBe(1);
    // Bound session again: receipt advances to the new head.
    await asAlice();
    expect(getMember(handle.runDir, "alice").lastReadSeq).toBe(2);

    // Unbound member: read advances the receipt but does NOT bind a session.
    await read({ runId: handle.runId, member: "gina", sinceSeq: 0 }, { agent: "worker", sessionID: "ses_gina" });
    const gina = getMember(handle.runDir, "gina");
    expect(gina.sessionID).toBeNull();
    expect(gina.lastReadSeq).toBe(2);
  });

  test("narrator board_wait is still denied before the park loop (no 3s block)", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "tier3c-narrator-denied" });
    const wait = toolByName(tools, "board_wait").execute;
    const t0 = Date.now();
    const denied = expectError(
      await wait(
        { runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 3000 },
        { agent: "narrator", sessionID: "ses_narrator" },
      ),
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(denied).toContain("board_wait denied");
    expect(denied).toContain("narrator");
  });

  test("#321 mentionsOnly:false any-post park for members (dormant-monitor revival); narrator park denied (#384 one-shot contract); defaults unchanged", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "issue321-park" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice brief task" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "plain update, no mentions" });
    const wait = toolByName(tools, "board_wait").execute;

    // Seam (#321 x #384): the narrator-park leg is superseded by #384's
    // one-shot narrator contract (coordinator-driven refresh, no park) —
    // every narrator board_wait shape is denied in the tool body. The
    // mentionsOnly:false any-post park itself ships for members below
    // (the dormant-monitor revival mechanism).
    for (const extra of [{ mentionsOnly: false }, {}]) {
      const denied = expectError(
        await wait(
          { runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 0, ...extra },
          { agent: "narrator", sessionID: "ses_321_narr" },
        ),
      );
      expect(denied).toContain("board_wait denied");
    }

    // Member default (mentionsOnly from registry=true): unmentioned post does not wake.
    const aliceCtx = { agent: "worker", sessionID: "ses_321_alice" };
    const defaulted = parseJsonText(
      await wait({ runId: handle.runId, member: "alice", sinceSeq: 1, timeoutMs: 0 }, aliceCtx),
    ) as { outcome: string; messages: unknown[] };
    expect(defaulted.outcome).toBe("timeout");
    expect(defaulted.messages).toEqual([]);

    // mentionsOnly:false: the same unmentioned post wakes (dormant-monitor revival park).
    const anyPost = parseJsonText(
      await wait(
        { runId: handle.runId, member: "alice", sinceSeq: 1, timeoutMs: 0, mentionsOnly: false },
        aliceCtx,
      ),
    ) as { outcome: string; messages: Array<{ seq: number }> };
    expect(anyPost.outcome).toBe("wake");
    expect(anyPost.messages.map((m) => m.seq)).toEqual([2]);

    // Non-boolean mentionsOnly is an input ERROR, never silently ignored.
    expectError(
      await wait({ runId: handle.runId, member: "alice", sinceSeq: 1, timeoutMs: 0, mentionsOnly: "no" }, aliceCtx),
    );
  });

  test("#381: board_wait as reserved pseudo-members all/coordinator is denied for arbitrary sessions (no wake, no receipt mutation)", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "issue381" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "alice", text: "@coordinator [done] alice finished" }); // 1
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@all broadcast news" }); // 2
    const wait = toolByName(tools, "board_wait").execute;
    const read = toolByName(tools, "board_read").execute;
    const before = getMember(handle.runDir, "coordinator");
    const receipts = (m: { lastReadSeq: number; parkedSinceSeq: number | null; state: string }) =>
      [m.lastReadSeq, m.parkedSinceSeq, m.state] as const;

    // Evil worker session waiting AS coordinator: ERROR, and the
    // coordinator registry record is bit-for-bit untouched.
    const deniedCoord = expectError(
      await wait(
        { runId: handle.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_evil" },
      ),
    );
    expect(deniedCoord).toContain("board_wait denied");
    expect(receipts(getMember(handle.runDir, "coordinator"))).toEqual(receipts(before));

    // ... and AS "@coordinator" / "COORDINATOR" spellings, plus member "all".
    expectError(
      await wait(
        { runId: handle.runId, member: "@coordinator", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_evil" },
      ),
    );
    const deniedAll = expectError(
      await wait(
        { runId: handle.runId, member: "all", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_evil" },
      ),
    );
    // Seam (#381 x #417): the member-name gate now refuses "all" first.
    expect(deniedAll).toContain("not a valid member name");
    expectError(
      await wait(
        { runId: handle.runId, member: "all", sinceSeq: 0, timeoutMs: 0 },
        { agent: "coordinator", sessionID: "ses_real_coord" },
      ),
    );
    expect(receipts(getMember(handle.runDir, "coordinator"))).toEqual(receipts(before));

    // board_read visibility stays open, but a non-coordinator read must
    // not advance the coordinator receipt either (#381 receipt side).
    await read({ runId: handle.runId, member: "coordinator", sinceSeq: 0 }, { agent: "worker", sessionID: "ses_evil" });
    expect(receipts(getMember(handle.runDir, "coordinator"))).toEqual(receipts(before));

    // The legitimate coordinator caller still waits and receives the wake;
    // only then do its receipts advance.
    const ok = parseJsonText(
      await wait(
        { runId: handle.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 },
        { agent: "coordinator", sessionID: "ses_real_coord" },
      ),
    ) as { outcome: string; headSeq: number };
    expect(ok.outcome).toBe("wake");
    expect(ok.headSeq).toBe(1);
    expect(getMember(handle.runDir, "coordinator").lastReadSeq).toBe(1);
  });

  test("#380: board_wait narrator gate sees object/sharded/slashed identities and wait-as-narrator member", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "issue380" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "narrator gate seed" });
    const wait = toolByName(tools, "board_wait").execute;
    const shapes: Array<Record<string, unknown>> = [
      { agent: "narrator", sessionID: "ses_380_a" },
      { agent: { name: "narrator" }, sessionID: "ses_380_b" },
      { agent: { name: "team/narrator" }, sessionID: "ses_380_c" },
      { agent: "team/narrator", sessionID: "ses_380_d" },
      { agent: "narrator-1", sessionID: "ses_380_e" },
      { agent: "team/narrator-2", sessionID: "ses_380_f" },
    ];
    for (const shape of shapes) {
      const denied = expectError(
        await wait({ runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 0 }, shape),
      );
      expect(denied).toContain("board_wait denied");
      expect(denied).toContain("narrator");
    }
    // Waiting AS a narrator member is denied even for a non-narrator agent.
    expectError(
      await wait(
        { runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_380_g" },
      ),
    );
    expectError(
      await wait(
        { runId: handle.runId, member: "narrator-1", sinceSeq: 0, timeoutMs: 0 },
        { agent: "coordinator", sessionID: "ses_380_h" },
      ),
    );
    // Control: a plain worker waiting as itself is unaffected.
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice brief" });
    const ok = parseJsonText(
      await wait(
        { runId: handle.runId, member: "alice", sinceSeq: 1, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_380_i" },
      ),
    ) as { outcome: string };
    expect(ok.outcome).toBe("wake");
  });

  test("#372: @all ack ping-pong breaker — consecutive @all-only wakes budgeted + identical episodes deduped; direct mention resets", async () => {
    const tools = setupTools();
    const handle = createRun(projectDir, { goal: "issue372" });
    addMember(handle.runDir, { name: "alice" });
    const wait = toolByName(tools, "board_wait").execute;
    const aliceCtx = { agent: "worker", sessionID: "ses_372_alice" };
    let since = 0;
    const callAlice = async () =>
      parseJsonText(
        await wait({ runId: handle.runId, member: "alice", sinceSeq: since, timeoutMs: 0 }, aliceCtx),
      ) as { outcome: string; headSeq: number; breaker?: string };

    // Legitimate kickoff @all wakes (episode 1).
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@all heads up" }); // 1
    const first = await callAlice();
    expect(first.outcome).toBe("wake");
    since = first.headSeq;

    // Identical @all repeat (coordinator re-posts same ack): deduped.
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@all heads up" }); // 2
    const deduped = await callAlice();
    expect(deduped.outcome).toBe("timeout");
    expect(deduped.breaker).toBe("all-ack-loop");
    since = deduped.headSeq;

    // Varied @all acks: budget allows episodes up to 3 consecutive
    // @all-only wakes total (1 delivered so far), then suppresses.
    let delivered = 1;
    let suppressed = 0;
    for (let i = 0; i < 6; i += 1) {
      appendBoardMessage(handle.runDir, { from: "coordinator", text: `@all ack variant ${i}` });
      const r = await callAlice();
      if (r.outcome === "wake") delivered += 1;
      else suppressed += 1;
      since = r.headSeq;
    }
    expect(delivered).toBe(3);
    expect(suppressed).toBeGreaterThanOrEqual(1);

    // A direct @alice mention resets the breaker and wakes immediately.
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice real brief" });
    const direct = await callAlice();
    expect(direct.outcome).toBe("wake");
    since = direct.headSeq;

    // Post-reset, a fresh @all kickoff wakes again (legitimate @all intact).
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@all fresh kickoff" });
    const fresh = await callAlice();
    expect(fresh.outcome).toBe("wake");
  });
});

// ---------------------------------------------------------------------------
// Tier 3D1 (§3.4): swarm lifecycle tools over the guarded host seam.
// Real core temp store + recording fake `ctx.session`/`ctx.model`.
// These tests FAIL on the pre-3D1 plugin (no swarm_* tools registered) —
// verified by stash-and-run against the pre-3D1 plugin source.
// ---------------------------------------------------------------------------

describe("Tier 3D1: swarm lifecycle tools (#176 #180 #191 #232 #243-residual #244)", () => {
  const coordCtx = { agent: "coordinator", sessionID: "ses_3d1_coord_root" };

  function swarmSetup(options?: { projectDir?: string }): Captured {
    const captured = fakeContext({
      withHostApi: true,
      ...(options?.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
    });
    plugin.setup(captured.ctx);
    return captured;
  }

  function hostCalls(captured: Captured, method: string): Array<Record<string, unknown>> {
    return captured.host.calls
      .filter((call) => call.api === "session" && call.method === method)
      .map((call) => (call.arg ?? {}) as Record<string, unknown>);
  }

  function promptTextFor(captured: Captured, sessionID: string): string {
    const found = hostCalls(captured, "prompt").find((arg) => arg["sessionID"] === sessionID);
    return typeof found?.["text"] === "string" ? (found["text"] as string) : "";
  }

  async function addViaTool(
    captured: Captured,
    runId: string,
    extra: Record<string, unknown>,
    callCtx: Record<string, unknown> = coordCtx,
  ): Promise<Array<Record<string, unknown>>> {
    const parsed = parseJsonText(
      await toolByName(captured.tools, "swarm_add").execute({ runId, ...extra }, callCtx),
    ) as { members: Array<Record<string, unknown>> };
    return parsed.members;
  }

  function makeGitProject(): string {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-3d1-git-"));
    const git = (args: string[]): void => {
      const result = spawnSync("git", args, { cwd: dir, env: scrubbedTestGitEnv(), encoding: "utf8" });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    };
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "Tier3D1"]);
    writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
    git(["add", "seed.txt"]);
    git(["commit", "-qm", "seed"]);
    return dir;
  }

  test("host API absent: setup still registers all tools and swarm_add/swarm_models ERROR cleanly", async () => {
    const captured = fakeContext();
    plugin.setup(captured.ctx);
    expect(captured.tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOLS]);
    const handle = createRun(projectDir, { goal: "tier3d1-host-absent" });
    const addError = expectError(
      await toolByName(captured.tools, "swarm_add").execute(
        {
          runId: handle.runId,
          name: "alpha",
          brief: "do alpha",
        },
        coordCtx,
      ),
    );
    expect(addError).toContain("host session API unavailable");
    // Preflight fails before any member/board side effect (only the
    // trusted coordinator record from createRun is present).
    expect(listMembers(handle.runDir).map((entry) => entry.name)).toEqual(["coordinator"]);
    expect(readBoard(handle.runDir, 0)).toEqual([]);
    const modelsError = expectError(await toolByName(captured.tools, "swarm_models").execute({}));
    expect(modelsError).toContain("host model API unavailable");
  });

  test("#383: swarm_add quotaRemaining setter declares the member allowance the monitor scans", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-quota-setter" });
    const prop = toolByName(captured.tools, "swarm_add").input.properties["quotaRemaining"];
    expect(prop?.type).toBe("number");
    expect(prop?.minimum).toBe(0);
    // Invalid values fail loud before any member is created.
    for (const bad of [-1, "later", Number.NaN]) {
      expectError(
        await toolByName(captured.tools, "swarm_add").execute(
          { runId: handle.runId, name: "alpha", brief: "do alpha", quotaRemaining: bad },
          coordCtx,
        ),
      );
    }
    expect(listMembers(handle.runDir).map((m) => m.name)).toEqual(["coordinator"]);
    await addViaTool(captured, handle.runId, { name: "alpha", brief: "do alpha", quotaRemaining: 12345 });
    const alpha = listMembers(handle.runDir).find((m) => m.name === "alpha");
    expect(alpha?.quotaRemaining).toBe(12345);
    // Identical bound-resume retry re-declares the allowance (never silent).
    await addViaTool(captured, handle.runId, { name: "alpha", brief: "do alpha", quotaRemaining: 999 });
    expect(listMembers(handle.runDir).find((m) => m.name === "alpha")?.quotaRemaining).toBe(999);
  });

  test("swarm_add happy path (inherit): workspace + bound session + board brief + prompt, in order", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-add" });
    const members = await addViaTool(captured, handle.runId, {
      name: "alpha",
      brief: "do alpha work",
      model: { id: "m1", providerID: "p1", variant: "high" },
    });
    expect(members).toHaveLength(1);
    const member = members[0] as Record<string, unknown>;
    const sessionID = String(member["sessionID"] ?? "");
    // #416: assert the host-visible binding (a created session id that the
    // host recorded creation for), never the fake's minted-id format —
    // renaming the fake's id scheme must not false-red this.
    expect(typeof sessionID).toBe("string");
    expect(sessionID.length).toBeGreaterThan(0);
    expect(captured.host.sessions.has(sessionID)).toBe(true);
    expect(member["createdSeq"]).toBe(1);

    const record = getMember(handle.runDir, "alpha");
    expect(record.sessionID).toBe(sessionID);
    expect(record.agent).toBe("worker");
    expect(record.parentMember).toBe("coordinator");
    expect(record.model).toEqual({ id: "m1", providerID: "p1", variant: "high" });
    expect(record.workspace.mode).toBe("inherit");
    expect(member["workspace"]).toBe(record.workspace.path);
    expect(member["workspaceMode"]).toBe("inherit");

    const board = readBoard(handle.runDir, 0);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ seq: 1, from: "coordinator", text: "@alpha do alpha work" });
    expect(board[0]?.mentions).toContain("alpha");

    const creates = hostCalls(captured, "create");
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      agent: "worker",
      model: { id: "m1", providerID: "p1", variant: "high" },
      location: { directory: record.workspace.path },
    });
    expect(promptTextFor(captured, sessionID)).toBe(
      `[teamwork brief]\nrunId: ${handle.runId}\nmemberName: alpha\nbriefSeq: 1\n\ndo alpha work`,
    );
    const methods = captured.host.calls.filter((c) => c.api === "session").map((c) => c.method);
    expect(methods.indexOf("create")).toBeLessThan(methods.indexOf("prompt"));
  });

  test("swarm_add fan-out: n=3 names name-1..3 with three bound sessions and briefs", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-fanout" });
    const members = await addViaTool(captured, handle.runId, { name: "parser", brief: "parse it", n: 3 });
    expect(members.map((m) => m["name"])).toEqual(["parser-1", "parser-2", "parser-3"]);
    expect(members.map((m) => m["createdSeq"])).toEqual([1, 2, 3]);
    expect(new Set(members.map((m) => m["sessionID"])).size).toBe(3);
    const board = readBoard(handle.runDir, 0);
    expect(board.map((m) => m.text)).toEqual(["@parser-1 parse it", "@parser-2 parse it", "@parser-3 parse it"]);
    expect(hostCalls(captured, "create")).toHaveLength(3);
    // tasks alias agrees with n; a mismatched pair is refused before creation.
    const mismatch = expectError(
      await toolByName(captured.tools, "swarm_add").execute({
        runId: handle.runId,
        name: "other",
        brief: "x",
        tasks: 2,
        n: 3,
      }, coordCtx),
    );
    expect(mismatch).toContain("must agree");
    expect(() => getMember(handle.runDir, "other-1")).toThrow();
  });

  test("swarm_add resume: session.create failure leaves an unbound record; retry resumes without duplicating the brief", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-resume-create" });
    captured.host.createThrowAgents.add("worker");
    const failed = expectError(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "alpha", brief: "resume me" },
        coordCtx,
      ),
    );
    expect(failed).toContain("session.create step failed");
    expect(failed).toContain("unbound record remains");
    expect(getMember(handle.runDir, "alpha").sessionID).toBeNull();
    expect(readBoard(handle.runDir, 0)).toEqual([]);

    captured.host.createThrowAgents.delete("worker");
    const members = await addViaTool(captured, handle.runId, { name: "alpha", brief: "resume me" });
    expect(members[0]?.["createdSeq"]).toBe(1);
    expect(getMember(handle.runDir, "alpha").sessionID).toBe(String(members[0]?.["sessionID"] ?? ""));
    expect(readBoard(handle.runDir, 0)).toHaveLength(1);
  });

  test("swarm_add resume: workspace failure leaves an unbound record; retry with inherit resumes", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-resume-ws" });
    // projectDir is not a git repo, so a share workspace must fail closed.
    const failed = expectError(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "beta", brief: "needs a repo", workspace: { mode: "share" } },
        coordCtx,
      ),
    );
    expect(failed).toContain("workspace step failed");
    expect(getMember(handle.runDir, "beta").sessionID).toBeNull();

    await addViaTool(captured, handle.runId, { name: "beta", brief: "needs a repo" });
    expect(getMember(handle.runDir, "beta").sessionID).not.toBeNull();
    expect(getMember(handle.runDir, "beta").workspace.mode).toBe("inherit");
  });

  test("#388 swarm_add fan-out partial failure: identical retry resumes past the already-bound member", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue388-fanout-resume" });
    // Wrap the fake create: succeed call 1, throw call 2, succeed after.
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origCreate = sessionApi["create"] as (arg?: unknown) => Promise<unknown>;
    let createCalls = 0;
    let failSecond = true;
    sessionApi["create"] = async (arg?: unknown) => {
      createCalls += 1;
      if (failSecond && createCalls === 2) throw new Error("boom-create-2");
      return origCreate(arg);
    };
    const add = toolByName(captured.tools, "swarm_add").execute;
    const first = expectError(
      await add({ runId: handle.runId, name: "p", brief: "fanout brief", n: 2 }, coordCtx),
    );
    expect(first).toContain("session.create step failed for member p-2");
    expect(first).toContain("retry swarm_add to resume");
    const p1Session = getMember(handle.runDir, "p-1").sessionID;
    expect(p1Session).not.toBeNull();
    expect(getMember(handle.runDir, "p-2").sessionID).toBeNull();
    expect(readBoard(handle.runDir, 0)).toHaveLength(1);

    // Identical retry: must NOT die on already-bound p-1; it resumes p-2
    // without re-creating/re-briefing/re-prompting p-1.
    failSecond = false;
    const members = await addViaTool(captured, handle.runId, { name: "p", brief: "fanout brief", n: 2 });
    expect(members.map((m) => m["name"])).toEqual(["p-1", "p-2"]);
    expect(members[0]?.["sessionID"]).toBe(p1Session);
    expect(members[0]?.["createdSeq"]).toBe(1);
    expect(members[0]?.["resumed"]).toBe(true);
    expect(createCalls).toBe(3); // 1 ok + 1 boom + 1 ok (p-2 only on retry)
    const board = readBoard(handle.runDir, 0);
    expect(board.map((m) => m.text)).toEqual(["@p-1 fanout brief", "@p-2 fanout brief"]);
    const p1Prompts = hostCalls(captured, "prompt").filter((a) => a["sessionID"] === p1Session);
    expect(p1Prompts).toHaveLength(1);

    // A bound member re-added under a DIFFERENT brief is still refused:
    // idempotent resume applies only to the identical retry.
    const mismatch = expectError(
      await add({ runId: handle.runId, name: "p-1", brief: "different brief" }, coordCtx),
    );
    expect(mismatch).toContain("already exists bound");
  });

  test("#388 swarm_add fan-out prompt failure: retry re-prompts the bound member, brief posted once", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue388-prompt-resume" });
    // #416: arm the failure by BEHAVIOR (first prompt call throws), never by
    // predicting the fake's next minted session id from its counter. The
    // bound session id is read back from the registry after the failure.
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origPrompt = sessionApi["prompt"] as (arg?: unknown) => Promise<unknown>;
    let promptAttempts = 0;
    let failFirstPrompt = true;
    sessionApi["prompt"] = async (arg?: unknown) => {
      promptAttempts += 1;
      if (failFirstPrompt && promptAttempts === 1) throw new Error("boom-prompt-first");
      return origPrompt(arg);
    };
    const add = toolByName(captured.tools, "swarm_add").execute;
    const first = expectError(
      await add({ runId: handle.runId, name: "q", brief: "prompt resume brief", n: 2 }, coordCtx),
    );
    expect(first).toContain("prompt step failed");
    const q1Session = getMember(handle.runDir, "q-1").sessionID;
    expect(q1Session).not.toBeNull();
    expect(q1Session as string).not.toBe("");
    expect(readBoard(handle.runDir, 0)).toHaveLength(1);

    failFirstPrompt = false;
    const members = await addViaTool(captured, handle.runId, { name: "q", brief: "prompt resume brief", n: 2 });
    expect(members.map((m) => m["name"])).toEqual(["q-1", "q-2"]);
    expect(members[0]?.["sessionID"]).toBe(q1Session);
    expect(readBoard(handle.runDir, 0).map((m) => m.text)).toEqual([
      "@q-1 prompt resume brief",
      "@q-2 prompt resume brief",
    ]);
    // q-1 was attempted twice in total (1 failed wrapper attempt + 1
    // successful resume re-prompt reaching the fake host), never
    // re-created: exactly one recorded prompt for its bound session.
    expect(promptAttempts).toBe(3);
    const q1Prompts = hostCalls(captured, "prompt").filter((a) => a["sessionID"] === q1Session);
    expect(q1Prompts).toHaveLength(1);
    expect(getMember(handle.runDir, "q-2").sessionID).not.toBeNull();
    expect(getMember(handle.runDir, "q-2").sessionID).not.toBe(q1Session);
  });

  test("#390 hung session.create: swarm_add times out instead of wedging forever", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue390-create-hung" });
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origCreate = sessionApi["create"] as (arg?: unknown) => Promise<unknown>;
    sessionApi["create"] = () => new Promise<unknown>(() => {});
    const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "150";
    try {
      const raced = await Promise.race([
        toolByName(captured.tools, "swarm_add").execute(
          { runId: handle.runId, name: "hung", brief: "never created" },
          coordCtx,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("STILL_PENDING"), 3000)),
      ]);
      expect(raced).not.toBe("STILL_PENDING");
      const text = resultText(raced as ToolResult);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toContain("timed out");
      expect(getMember(handle.runDir, "hung").sessionID).toBeNull();
    } finally {
      sessionApi["create"] = origCreate;
      if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
    }
  });

  test("#390 hung prompt: workflow_run agent step fails with a timeout instead of wedging", async () => {
    const captured = swarmSetup();
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origPrompt = sessionApi["prompt"] as (arg?: unknown) => Promise<unknown>;
    sessionApi["prompt"] = () => new Promise<unknown>(() => {});
    const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "150";
    try {
      const raced = await Promise.race([
        toolByName(captured.tools, "workflow_run").execute(
          {
            description: "hung-prompt-wf",
            script: JSON.stringify({ steps: [{ agent: { prompt: "hang prompt task", schema: { type: "object" } } }] }),
          },
          coordCtx,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("STILL_PENDING"), 3000)),
      ]);
      expect(raced).not.toBe("STILL_PENDING");
      const out = parseJsonText(raced as ToolResult) as Record<string, unknown>;
      expect(out["status"]).toBe("failed");
      const error = out["error"] as { name: string; message: string };
      expect(error.message).toContain("timed out");
    } finally {
      sessionApi["prompt"] = origPrompt;
      if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
    }
  });

  test("#390 hung wait: swarm_kill settles with a timed-out detail; hung parallel sibling still settles", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue390-kill-wait" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origWait = sessionApi["wait"] as (arg?: unknown) => Promise<unknown>;
    const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "150";
    try {
      sessionApi["wait"] = () => new Promise<unknown>(() => {});
      const racedKill = await Promise.race([
        toolByName(captured.tools, "swarm_kill").execute({ runId: handle.runId, name: "alpha" }, coordCtx),
        new Promise<string>((resolve) => setTimeout(() => resolve("STILL_PENDING"), 3000)),
      ]);
      expect(racedKill).not.toBe("STILL_PENDING");
      const killed = parseJsonText(racedKill as ToolResult) as Record<string, unknown>;
      expect(killed["outcome"]).toBe("killed");
      expect(String(killed["detail"] ?? "")).toContain("timed out");
      expect(captured.host.removedSessions.has(alphaSession)).toBe(true);

      // Parallel: one item fails fast (schema), the sibling's wait hangs.
      // First-failure interrupt + allSettled must still settle bounded.
      sessionApi["wait"] = async (arg?: unknown) => {
        const sid = String((arg as Record<string, unknown>)?.["sessionID"] ?? "");
        if ((captured.host.promptTexts.get(sid) ?? "").includes("hangme")) {
          return new Promise<unknown>(() => {});
        }
        return origWait(arg);
      };
      captured.host.assistantForPrompt = (_sid, text) => (text.includes("baditem") ? "not json at all" : '{"n":1}');
      const racedWf = await Promise.race([
        toolByName(captured.tools, "workflow_run").execute(
          {
            description: "hung-parallel-wf",
            script: JSON.stringify({
              steps: [
                {
                  agentMany: {
                    items: ["baditem", "hangme"],
                    prompt: { $template: "{{item}}" },
                    schema: { type: "object", required: ["n"] },
                  },
                },
              ],
            }),
          },
          coordCtx,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("STILL_PENDING"), 4000)),
      ]);
      expect(racedWf).not.toBe("STILL_PENDING");
      const out = parseJsonText(racedWf as ToolResult) as Record<string, unknown>;
      expect(out["status"]).toBe("failed");
    } finally {
      sessionApi["wait"] = origWait;
      if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
    }
  });

  test("#340 hung wait on swarm_kill: kill-specific wait bound settles promptly without the 600s agent-turn bound", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue340-kill-wait" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    const origWait = sessionApi["wait"] as (arg?: unknown) => Promise<unknown>;
    const previousHostTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    const previousKillTimeout = process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"];
    delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"] = "150";
    try {
      sessionApi["wait"] = () => new Promise<unknown>(() => {});
      const racedKill = await Promise.race([
        toolByName(captured.tools, "swarm_kill").execute({ runId: handle.runId, name: "alpha" }, coordCtx),
        new Promise<string>((resolve) => setTimeout(() => resolve("STILL_PENDING"), 3000)),
      ]);
      expect(racedKill).not.toBe("STILL_PENDING");
      const killed = parseJsonText(racedKill as ToolResult) as Record<string, unknown>;
      expect(killed["outcome"]).toBe("killed");
      expect(String(killed["detail"] ?? "")).toContain("timed out");
      expect(captured.host.removedSessions.has(alphaSession)).toBe(true);
      expect(getMember(handle.runDir, "alpha").state).toBe("killed");
    } finally {
      sessionApi["wait"] = origWait;
      if (previousHostTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousHostTimeout;
      if (previousKillTimeout === undefined) delete process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"];
      else process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"] = previousKillTimeout;
    }
  });

  test("swarm_add prompt failure: ERROR names the step and reports the live sessionID", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-prompt-fail" });
    const sessionsBefore = captured.host.sessions.size;
    // #416: arm by behavior (the first prompt throws), never by predicting
    // the fake's next minted id. The live session id is read back from the
    // member registry — the host-visible ground truth — and the error must
    // name THAT id.
    const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
    sessionApi["prompt"] = async () => {
      throw new Error("boom-prompt-gamma");
    };
    const failed = expectError(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "gamma", brief: "prompt me" },
        coordCtx,
      ),
    );
    const gammaSession = getMember(handle.runDir, "gamma").sessionID;
    expect(gammaSession).not.toBeNull();
    expect(failed).toContain("prompt step failed");
    expect(failed).toContain("session");
    expect(failed).toContain(gammaSession as string);
    expect(captured.host.sessions.size).toBe(sessionsBefore + 1);
    expect(captured.host.sessions.has(gammaSession as string)).toBe(true);
  });

  test("swarm_add fork: context tail (last 20) is injected before the brief; unresolvable fork creates nothing", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-fork" });
    const [source] = await addViaTool(captured, handle.runId, { name: "source", brief: "original work" });
    const sourceSessionID = String(source?.["sessionID"] ?? "");
    const messages: Array<Record<string, unknown>> = Array.from({ length: 25 }, (_, i) => ({
      role: "user",
      content: `fork-msg-${i}`,
    }));
    messages[24] = { role: "assistant", payload: { text: "fork-msg-24" } };
    captured.host.contexts.set(sourceSessionID, messages);

    const [child] = await addViaTool(captured, handle.runId, {
      name: "child",
      brief: "continue from fork",
      fork: { fromMember: "source" },
    });
    const childPrompt = promptTextFor(captured, String(child?.["sessionID"] ?? ""));
    expect(childPrompt).toContain("--- forked context");
    expect(childPrompt).toContain("fork-msg-24");
    expect(childPrompt).toContain("fork-msg-5");
    expect(childPrompt).not.toContain("fork-msg-4\n");
    expect(childPrompt).not.toContain("fork-msg-0");
    expect(childPrompt.endsWith("continue from fork")).toBe(true);

    const createsBefore = hostCalls(captured, "create").length;
    const failed = expectError(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "orphan", brief: "never created", fork: { fromMember: "nosuch" } },
        coordCtx,
      ),
    );
    expect(failed).toContain("fork source");
    expect(() => getMember(handle.runDir, "orphan")).toThrow();
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
  });

  test("#428 swarm_add fork: present-but-empty sessionID/fromMember ERROR instead of silently forking the caller; omitted fields still fall back", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue428-fork-empty" });
    captured.host.contexts.set("ses_3d1_coord_root", [{ role: "user", content: "CALLERCTX" }]);
    const add = toolByName(captured.tools, "swarm_add").execute;
    const createsBefore = hostCalls(captured, "create").length;
    for (const fork of [
      { sessionID: "" },
      { sessionID: "   " },
      { fromMember: "" },
      { fromMember: "  " },
      { sessionID: "", fromMember: "" },
    ]) {
      const err = expectError(
        await add({ runId: handle.runId, name: "emptyfork", brief: "x", fork }, coordCtx),
      );
      expect(err).toContain("fork");
      expect(err).toContain("empty");
    }
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
    expect(() => getMember(handle.runDir, "emptyfork")).toThrow();
    // Omitted-only fallback (documented) is preserved: fork:{} forks the caller.
    const [child] = await addViaTool(captured, handle.runId, { name: "omitfork", brief: "x", fork: {} });
    expect(promptTextFor(captured, String(child?.["sessionID"] ?? ""))).toContain("CALLERCTX");
  });

  test("swarm_add fork tail is capped at 32,768 UTF-8 bytes, whole characters only", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-fork-bytes" });
    const [source] = await addViaTool(captured, handle.runId, { name: "source", brief: "original work" });
    const sourceSessionID = String(source?.["sessionID"] ?? "");
    const messages = Array.from({ length: 20 }, () => ({ role: "user", content: "界".repeat(2000) }));
    captured.host.contexts.set(sourceSessionID, messages);
    const [child] = await addViaTool(captured, handle.runId, {
      name: "child",
      brief: "continue from fork",
      fork: { fromMember: "source" },
    });
    const childPrompt = promptTextFor(captured, String(child?.["sessionID"] ?? ""));
    const section = childPrompt.slice(
      childPrompt.indexOf("--- forked context"),
      childPrompt.indexOf("--- end forked context"),
    );
    expect(section).toContain("界");
    // Header line + tail: the tail portion is at most 32,768 UTF-8 bytes
    // (each 界 is 3 bytes; UTF-16 length counting would allow ~98KB).
    expect(new TextEncoder().encode(section).length).toBeLessThanOrEqual(32_768 + 80);
    expect(section.endsWith("界\n")).toBe(true);
  });

  test("swarm_status derives working/waiting/stopped/killed and degrades per-member on get failure", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-status" });
    addMember(handle.runDir, {
      name: "busyone",
      sessionID: "ses_status_busy",
      agent: "worker",
      channels: ["main"],
      model: { id: "declared-1", providerID: "p1" },
    });
    addMember(handle.runDir, { name: "idleone", sessionID: "ses_status_idle", agent: "worker" });
    addMember(handle.runDir, { name: "stoppedone" });
    updateMember(handle.runDir, "stoppedone", { state: "stopped", parkedSinceSeq: 7 });
    addMember(handle.runDir, { name: "killedone", sessionID: "ses_status_killed", agent: "worker" });
    markMemberKilled(handle.runDir, "killedone");
    addMember(handle.runDir, { name: "brokenone", sessionID: "ses_status_broken", agent: "worker" });
    // #1406: total_tokens includes cache_read_tokens (agy contract).
    captured.host.tokensOverride = { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } };
    const expectedTokens = 10 + 5 + 2 + 999;
    captured.host.getBusy.add("ses_status_busy");
    captured.host.getThrow.add("ses_status_broken");

    const text = resultText(await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx));
    const lines = text.split("\n");
    expect(lines[0]).toContain(`runId=${handle.runId}`);
    expect(lines[0]).toContain("members=6");
    expect(lines[0]).toContain("bound=4");
    expect(lines[0]).toContain("killed=1");
    const byName = new Map(lines.slice(1).map((line) => [line.split(" ")[0], line] as const));
    expect(byName.get("busyone")).toContain("state=working");
    expect(byName.get("busyone")).toContain("model=declared-1");
    expect(byName.get("busyone")).toContain("channels=main");
    expect(byName.get("busyone")).toContain(`tokens=${expectedTokens}`);
    expect(byName.get("busyone")).not.toContain("tokens=17");
    expect(byName.get("idleone")).toContain("state=waiting");
    expect(byName.get("idleone")).toContain(`tokens=${expectedTokens}`);
    expect(byName.get("stoppedone")).toContain("state=stopped");
    expect(byName.get("stoppedone")).toContain("session=unbound");
    expect(byName.get("stoppedone")).toContain("tokens=unknown");
    expect(byName.get("stoppedone")).toContain("parkedSinceSeq=7");
    expect(byName.get("killedone")).toContain("state=killed");
    expect(byName.get("brokenone")).toContain("state=waiting");
    expect(byName.get("brokenone")).toContain("tokens=unknown");

    // Host API absent entirely: status still renders with registry states.
    const noHost = fakeContext();
    plugin.setup(noHost.ctx);
    const degraded = resultText(
      await toolByName(noHost.tools, "swarm_status").execute({ runId: handle.runId }),
    );
    expect(degraded.split("\n")[0]).toContain("members=6");
    const degradedBusy = degraded.split("\n").find((line) => line.startsWith("busyone "));
    expect(degradedBusy).toContain("state=waiting");
    expect(degradedBusy).toContain("tokens=unknown");
  });

  test("swarm_kill land guard refuses unlanded commits, force overrides, and the protocol order settles", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = swarmSetup({ projectDir: gitDir });
      const handle = createRun(gitDir, { goal: "tier3d1-kill-land" });
      const [author] = await addViaTool(
        captured,
        handle.runId,
        { name: "author", brief: "make a change", workspace: { mode: "share" } },
      );
      const wsPath = String(author?.["workspace"] ?? "");
      expect(existsSync(wsPath)).toBe(true);
      writeFileSync(join(wsPath, "work.txt"), "work\n", "utf8");
      const git = (args: string[]): void => {
        const result = spawnSync("git", args, { cwd: wsPath, env: scrubbedTestGitEnv(), encoding: "utf8" });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
      };
      git(["add", "work.txt"]);
      git(["commit", "-qm", "author work"]);

      const kill = toolByName(captured.tools, "swarm_kill").execute;
      const refused = expectError(await kill({ runId: handle.runId, name: "author" }, coordCtx));
      expect(refused).toContain("unlanded commits");
      expect(refused).toContain("force:true");
      expect(getMember(handle.runDir, "author").state).not.toBe("killed");
      expect(existsSync(wsPath)).toBe(true);

      const callMark = captured.host.calls.length;
      const killed = parseJsonText(await kill({ runId: handle.runId, name: "author", force: true }, coordCtx)) as Record<string, unknown>;
      expect(killed["outcome"]).toBe("killed");
      expect(killed["interrupted"]).toBe(true);
      expect(killed["workspaceRemoved"]).toBe(true);
      expect(getMember(handle.runDir, "author").state).toBe("killed");
      expect(existsSync(wsPath)).toBe(false);
      const sessionMethods = captured.host.calls
        .slice(callMark)
        .filter((c) => c.api === "session")
        .map((c) => c.method);
      const interruptAt = sessionMethods.indexOf("interrupt");
      const waitAt = sessionMethods.indexOf("wait");
      const removeAt = sessionMethods.indexOf("remove");
      expect(interruptAt).toBeGreaterThanOrEqual(0);
      expect(waitAt).toBeGreaterThan(interruptAt);
      expect(removeAt).toBeGreaterThan(waitAt);
      const board = readBoard(handle.runDir, 0);
      expect(board.some((m) => m.text.includes("[killed] author"))).toBe(true);

      // Idempotent re-kill: already-killed success, no ERROR, and the
      // [killed] notice is posted exactly once (no duplicate on repeat).
      const again = parseJsonText(await kill({ runId: handle.runId, name: "author" }, coordCtx)) as Record<string, unknown>;
      expect(again["outcome"]).toBe("killed");
      expect(again["alreadyKilled"]).toBe(true);
      const notices = readBoard(handle.runDir, 0).filter((m) => m.text === "@coordinator [killed] author");
      expect(notices).toHaveLength(1);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("swarm_kill already-killed resume: leftover workspace is removed on the repeat kill", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = swarmSetup({ projectDir: gitDir });
      const handle = createRun(gitDir, { goal: "tier3d1-kill-resume" });
      const [author] = await addViaTool(
        captured,
        handle.runId,
        { name: "author", brief: "brief", workspace: { mode: "share" } },
      );
      const wsPath = String(author?.["workspace"] ?? "");
      expect(existsSync(wsPath)).toBe(true);
      // Simulate a crash after markMemberKilled but before workspace removal.
      markMemberKilled(handle.runDir, "author");
      const again = parseJsonText(
        await toolByName(captured.tools, "swarm_kill").execute({ runId: handle.runId, name: "author" }, coordCtx),
      ) as Record<string, unknown>;
      expect(again["alreadyKilled"]).toBe(true);
      expect(again["workspaceRemoved"]).toBe(true);
      expect(existsSync(wsPath)).toBe(false);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("swarm_kill authority: coordinator any, parent member its own helpers, strangers refused", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-kill-auth" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const [beta] = await addViaTool(captured, handle.runId, { name: "beta", brief: "beta brief" });
    const betaSession = String(beta?.["sessionID"] ?? "");
    // #322: a bound member (alpha) may no longer spawn helpers via
    // swarm_add, so seed the parent-child registry row directly (core
    // addMember) to exercise swarm_kill parent authority.
    addMember(handle.runDir, {
      name: "helper1",
      role: "worker",
      parentMember: "alpha",
      sessionID: "ses_helper1_3d1",
      agent: "worker",
    });
    expect(getMember(handle.runDir, "helper1").parentMember).toBe("alpha");
    expect(getMember(handle.runDir, "helper1").sessionID).toBe("ses_helper1_3d1");

    const kill = toolByName(captured.tools, "swarm_kill").execute;
    // Stranger member (beta did not add alpha) and unbound general are refused.
    const stranger = expectError(
      await kill({ runId: handle.runId, name: "alpha" }, { agent: "worker", sessionID: betaSession }),
    );
    expect(stranger).toContain("swarm_kill denied");
    expect(getMember(handle.runDir, "alpha").state).not.toBe("killed");
    expectError(await kill({ runId: handle.runId, name: "alpha" }, { agent: "general", sessionID: "ses_unbound_3d1" }));
    expectError(await kill({ runId: handle.runId, name: "nosuchmember" }, coordCtx));

    // Parent (alpha) kills its own helper; coordinator kills alpha.
    const helperKilled = parseJsonText(
      await kill({ runId: handle.runId, name: "helper1" }, { agent: "worker", sessionID: alphaSession }),
    ) as Record<string, unknown>;
    expect(helperKilled["outcome"]).toBe("killed");
    const alphaKilled = parseJsonText(await kill({ runId: handle.runId, name: "alpha" }, coordCtx)) as Record<string, unknown>;
    expect(alphaKilled["outcome"]).toBe("killed");
    expect(alphaKilled["interrupted"]).toBe(true);
  });

  test("#336 swarm_kill propagates to descendants: whole parentMember subtree is killed", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue336-descendant-kill" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    // Seed a parentMember chain alpha -> beta -> gamma -> delta plus an
    // unrelated coordinator child (epsilon) directly in the registry:
    // #322 now denies bound-member spawns, so legacy/pre-existing trees
    // like the filed repro can only arrive as registry rows.
    addMember(handle.runDir, { name: "beta", role: "worker", parentMember: "alpha", sessionID: "ses_beta_336", agent: "worker" });
    addMember(handle.runDir, { name: "gamma", role: "worker", parentMember: "beta", sessionID: "ses_gamma_336", agent: "worker" });
    addMember(handle.runDir, { name: "delta", role: "worker", parentMember: "gamma", sessionID: "ses_delta_336", agent: "worker" });
    addMember(handle.runDir, { name: "epsilon", role: "worker", parentMember: "coordinator", sessionID: "ses_epsilon_336", agent: "worker" });

    const killed = parseJsonText(
      await toolByName(captured.tools, "swarm_kill").execute({ runId: handle.runId, name: "alpha" }, coordCtx),
    ) as Record<string, unknown>;
    expect(killed["outcome"]).toBe("killed");
    expect(killed["name"]).toBe("alpha");
    expect(killed["descendants"]).toEqual(["delta", "gamma", "beta"]);

    for (const name of ["alpha", "beta", "gamma", "delta"]) {
      expect(getMember(handle.runDir, name).state).toBe("killed");
    }
    expect(getMember(handle.runDir, "epsilon").state).not.toBe("killed");

    const interruptSessions = hostCalls(captured, "interrupt").map((a) => String(a["sessionID"] ?? ""));
    for (const sid of [alphaSession, "ses_beta_336", "ses_gamma_336", "ses_delta_336"]) {
      expect(interruptSessions).toContain(sid);
      expect(captured.host.removedSessions.has(sid)).toBe(true);
    }
    expect(interruptSessions).not.toContain("ses_epsilon_336");

    const notices = readBoard(handle.runDir, 0).filter((m) => m.text.startsWith("@coordinator [killed]"));
    expect(notices.map((m) => m.text).sort()).toEqual([
      "@coordinator [killed] alpha",
      "@coordinator [killed] beta",
      "@coordinator [killed] delta",
      "@coordinator [killed] gamma",
    ]);
  });

  test("#336 descendant land guard: unlanded descendant blocks the whole kill until force", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = swarmSetup({ projectDir: gitDir });
      const handle = createRun(gitDir, { goal: "issue336-land-guard" });
      const [parent] = await addViaTool(captured, handle.runId, {
        name: "parent",
        brief: "parent work",
        workspace: { mode: "share" },
      });
      const wsPath = String(parent?.["workspace"] ?? "");
      addMember(handle.runDir, {
        name: "child",
        role: "worker",
        parentMember: "parent",
        sessionID: "ses_child_336",
        agent: "worker",
      });
      writeFileSync(join(wsPath, "work.txt"), "work\n", "utf8");
      const git = (args: string[]): void => {
        const result = spawnSync("git", args, { cwd: wsPath, env: scrubbedTestGitEnv(), encoding: "utf8" });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
      };
      git(["add", "work.txt"]);
      git(["commit", "-qm", "parent work"]);

      const kill = toolByName(captured.tools, "swarm_kill").execute;
      const refused = expectError(await kill({ runId: handle.runId, name: "parent" }, coordCtx));
      expect(refused).toContain("unlanded commits");
      // Atomic preflight: neither parent nor descendant is flagged.
      expect(getMember(handle.runDir, "parent").state).not.toBe("killed");
      expect(getMember(handle.runDir, "child").state).not.toBe("killed");
      expect(existsSync(wsPath)).toBe(true);

      const killed = parseJsonText(await kill({ runId: handle.runId, name: "parent", force: true }, coordCtx)) as Record<
        string,
        unknown
      >;
      expect(killed["outcome"]).toBe("killed");
      expect(killed["descendants"]).toEqual(["child"]);
      expect(getMember(handle.runDir, "parent").state).toBe("killed");
      expect(getMember(handle.runDir, "child").state).toBe("killed");
      expect(captured.host.removedSessions.has("ses_child_336")).toBe(true);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("#332 swarm_kill land guard refuses a dirty workspace without force", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = swarmSetup({ projectDir: gitDir });
      const handle = createRun(gitDir, { goal: "issue332-dirty-kill" });
      const [author] = await addViaTool(
        captured,
        handle.runId,
        { name: "author", brief: "make a change", workspace: { mode: "share" } },
      );
      const wsPath = String(author?.["workspace"] ?? "");
      expect(existsSync(wsPath)).toBe(true);
      // Uncommitted work only — no commits ahead. The guard must still
      // refuse a plain kill instead of silently deleting the dirty tree.
      writeFileSync(join(wsPath, "uncommitted.txt"), "wip\n", "utf8");

      const kill = toolByName(captured.tools, "swarm_kill").execute;
      const refused = expectError(await kill({ runId: handle.runId, name: "author" }, coordCtx));
      expect(refused).toContain("uncommitted");
      expect(refused).toContain("force:true");
      expect(getMember(handle.runDir, "author").state).not.toBe("killed");
      expect(readFileSync(join(wsPath, "uncommitted.txt"), "utf8")).toBe("wip\n");

      const killed = parseJsonText(await kill({ runId: handle.runId, name: "author", force: true }, coordCtx)) as Record<string, unknown>;
      expect(killed["outcome"]).toBe("killed");
      expect(killed["workspaceRemoved"]).toBe(true);
      expect(getMember(handle.runDir, "author").state).toBe("killed");
      expect(existsSync(wsPath)).toBe(false);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("#552 already-killed/flagged member with a dirty workspace refuses non-force swarm_kill; force still removes it", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = swarmSetup({ projectDir: gitDir });
      const handle = createRun(gitDir, { goal: "issue552-dirty-already-killed" });
      const [author] = await addViaTool(
        captured,
        handle.runId,
        { name: "author", brief: "dirty work", workspace: { mode: "share" } },
      );
      const wsPath = String(author?.["workspace"] ?? "");
      expect(existsSync(wsPath)).toBe(true);
      // The CLI kill only marks the member killed (cooperative flag); the
      // uncommitted work remains in the workspace. A later non-force
      // swarm_kill on the already-killed member must re-check the land
      // guard instead of deleting the dirty tree while resuming cleanup.
      writeFileSync(join(wsPath, "wip.txt"), "UNCOMMITTED WORK\n", "utf8");
      markMemberKilled(handle.runDir, "author");

      const kill = toolByName(captured.tools, "swarm_kill").execute;
      const refused = expectError(await kill({ runId: handle.runId, name: "author" }, coordCtx));
      expect(refused).toMatch(/uncommitted|dirty/i);
      expect(refused).toContain("force:true");
      expect(readFileSync(join(wsPath, "wip.txt"), "utf8")).toBe("UNCOMMITTED WORK\n");
      expect(existsSync(wsPath)).toBe(true);

      const forced = parseJsonText(
        await kill({ runId: handle.runId, name: "author", force: true }, coordCtx),
      ) as Record<string, unknown>;
      expect(forced["outcome"]).toBe("killed");
      expect(forced["workspaceRemoved"]).toBe(true);
      expect(existsSync(wsPath)).toBe(false);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("#316 swarm_prompt revives a stopped bound member by prompting its session", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue316-revive" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    updateMember(handle.runDir, "alpha", { state: "stopped" });

    const prompted = parseJsonText(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId: handle.runId, name: "alpha", text: "resume: check the board for follow-up" },
        coordCtx,
      ),
    ) as Record<string, unknown>;
    expect(prompted["outcome"]).toBe("prompted");
    expect(prompted["name"]).toBe("alpha");
    expect(prompted["sessionID"]).toBe(alphaSession);
    const lastPrompt = hostCalls(captured, "prompt").at(-1);
    expect(lastPrompt?.["sessionID"]).toBe(alphaSession);
    expect(lastPrompt?.["text"]).toBe("resume: check the board for follow-up");
    expect(getMember(handle.runDir, "alpha").state).toBe("working");
    expect(getMember(handle.runDir, "alpha").sessionID).toBe(alphaSession);
  });

  test("#316 swarm_prompt authority and state guards: stranger/killed/unbound refused", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue316-guards" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const [beta] = await addViaTool(captured, handle.runId, { name: "beta", brief: "beta brief" });
    const betaSession = String(beta?.["sessionID"] ?? "");
    const prompt = toolByName(captured.tools, "swarm_prompt").execute;

    // Stranger bound member and unbound general callers are refused.
    const promptsBefore = hostCalls(captured, "prompt").length;
    const stranger = expectError(
      await prompt({ runId: handle.runId, name: "alpha", text: "resume" }, { agent: "worker", sessionID: betaSession }),
    );
    expect(stranger).toContain("swarm_prompt denied");
    expectError(
      await prompt({ runId: handle.runId, name: "alpha", text: "resume" }, { agent: "general", sessionID: "ses_unbound_316" }),
    );
    expect(hostCalls(captured, "prompt")).toHaveLength(promptsBefore);
    void alphaSession;

    // Unbound member cannot be prompted (no session to prompt).
    addMember(handle.runDir, { name: "unbound316" });
    const unbound = expectError(
      await prompt({ runId: handle.runId, name: "unbound316", text: "resume" }, coordCtx),
    );
    expect(unbound).toContain("unbound");

    // Killed member cannot be revived by prompt.
    markMemberKilled(handle.runDir, "beta");
    const killed = expectError(
      await prompt({ runId: handle.runId, name: "beta", text: "resume" }, coordCtx),
    );
    expect(killed).toContain("killed");
  });

  test("swarm_model: busy refusal, switch keeps the session, unbound registry-only, coordinator self-switch", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-model" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const modelTool = toolByName(captured.tools, "swarm_model").execute;

    captured.host.getBusy.add(alphaSession);
    const busy = expectError(
      await modelTool(
        { runId: handle.runId, name: "alpha", model: { id: "m2", providerID: "p2" } },
        coordCtx,
      ),
    );
    expect(busy).toContain("is busy; wait for it to stop");
    // #330: alpha inherited the coordinator session's model at add-time
    // (fake get() default host-model); the refused switch changed nothing.
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "host-model", providerID: "hostprov" });

    captured.host.getBusy.delete(alphaSession);
    const switched = parseJsonText(
      await modelTool({ runId: handle.runId, name: "alpha", model: { id: "m2", providerID: "p2", variant: "low" } }, coordCtx),
    ) as Record<string, unknown>;
    expect(switched["switched"]).toBe("alpha");
    expect(switched["sessionID"]).toBe(alphaSession);
    expect(getMember(handle.runDir, "alpha").sessionID).toBe(alphaSession);
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "m2", providerID: "p2", variant: "low" });
    const switchCalls = hostCalls(captured, "switchModel");
    expect(switchCalls.at(-1)).toMatchObject({ sessionID: alphaSession, model: { id: "m2", providerID: "p2", variant: "low" } });

    // #378/#352: a bound member may NOT switch its own model — the
    // coordinator chose it (agents/worker.md). No-name self-targeting is
    // refused in the tool body and leaves the registry untouched.
    const selfDenied = expectError(
      await modelTool(
        { runId: handle.runId, model: { id: "m3", providerID: "p3" } },
        { agent: "worker", sessionID: alphaSession },
      ),
    );
    expect(selfDenied).toContain("swarm_model denied");
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "m2", providerID: "p2", variant: "low" });

    // Unbound member: registry-only, no switchModel call.
    addMember(handle.runDir, { name: "gamma" });
    const switchCountBefore = hostCalls(captured, "switchModel").length;
    const unbound = parseJsonText(
      await modelTool({ runId: handle.runId, name: "gamma", model: { id: "m4", providerID: "p4" } }, coordCtx),
    ) as Record<string, unknown>;
    expect(unbound["sessionID"]).toBeNull();
    expect(getMember(handle.runDir, "gamma").model).toEqual({ id: "m4", providerID: "p4" });
    expect(hostCalls(captured, "switchModel")).toHaveLength(switchCountBefore);

    // Coordinator self-switch: no name, no registry side effect.
    const self = parseJsonText(
      await modelTool(
        { runId: handle.runId, model: { id: "m5", providerID: "p5" } },
        { agent: "coordinator", sessionID: "ses_3d1_coord_self" },
      ),
    ) as Record<string, unknown>;
    expect(self).toMatchObject({ switched: "coordinator-self", model: { id: "m5", providerID: "p5" } });
    expect(hostCalls(captured, "switchModel").at(-1)).toMatchObject({
      sessionID: "ses_3d1_coord_self",
      model: { id: "m5", providerID: "p5" },
    });
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "m2", providerID: "p2", variant: "low" });

    expectError(await modelTool({ runId: handle.runId, name: "alpha", model: { id: 7, providerID: "p" } }, coordCtx));
    expectError(await modelTool({ runId: handle.runId, name: "alpha" }, coordCtx));
  });

  test("#378/#352 swarm_model named-target switch requires coordinator/parent caller in the tool body", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue378-model-gate" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const [beta] = await addViaTool(captured, handle.runId, { name: "beta", brief: "beta brief" });
    const alphaModelBefore = getMember(handle.runDir, "alpha").model;
    const betaModelBefore = getMember(handle.runDir, "beta").model;
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const betaSession = String(beta?.["sessionID"] ?? "");
    const modelTool = toolByName(captured.tools, "swarm_model").execute;
    const evil = { id: "evil-model", providerID: "evil-prov" };

    // Bound worker re-modelling a NAMED other member: refused, no
    // switchModel call, registry untouched.
    const switchesBefore = hostCalls(captured, "switchModel").length;
    const workerOther = expectError(
      await modelTool({ runId: handle.runId, name: "beta", model: evil }, { agent: "worker", sessionID: alphaSession }),
    );
    expect(workerOther).toContain("swarm_model denied");
    // Bound worker re-modelling ITSELF by name: also refused.
    const workerSelf = expectError(
      await modelTool({ runId: handle.runId, name: "alpha", model: evil }, { agent: "worker", sessionID: alphaSession }),
    );
    expect(workerSelf).toContain("swarm_model denied");
    // Unbound narrator / general callers: refused the same way.
    for (const callCtx of [
      { agent: "narrator", sessionID: "ses_378_narrator" },
      { agent: "general", sessionID: "ses_378_general" },
    ]) {
      const denied = expectError(await modelTool({ runId: handle.runId, name: "alpha", model: evil }, callCtx));
      expect(denied).toContain("swarm_model denied");
    }
    expect(hostCalls(captured, "switchModel")).toHaveLength(switchesBefore);
    // Seam (#378 x #330): members may now carry the inherited coordinator
    // model from creation; the invariant is that denied switches changed
    // nothing (compare against the pre-switch registry state).
    expect(getMember(handle.runDir, "alpha").model).toEqual(alphaModelBefore);
    expect(getMember(handle.runDir, "beta").model).toEqual(betaModelBefore);

    // Positive control: the coordinator switch still lands on both the
    // live bound session and the registry.
    const switched = parseJsonText(
      await modelTool({ runId: handle.runId, name: "beta", model: evil }, coordCtx),
    ) as Record<string, unknown>;
    expect(switched["switched"]).toBe("beta");
    expect(switched["sessionID"]).toBe(betaSession);
    expect(getMember(handle.runDir, "beta").model).toEqual(evil);
    expect(alphaSession).not.toBe("");
  });

  test("#337 quota is honestly degraded: swarm_models declares no-host-surface (never a fake number); status names the declared allowance as a total", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue337-degraded" });
    addMember(handle.runDir, { name: "alpha", quotaRemaining: 5000 });
    const text = resultText(await toolByName(captured.tools, "swarm_models").execute({}));
    const modelLines = text.split("\n").filter((line) => !line.startsWith("default:"));
    expect(modelLines.length).toBeGreaterThan(0);
    for (const line of modelLines) {
      expect(line).toContain("quota_remaining=unknown(degraded:no-host-quota-surface)");
      expect(line).not.toMatch(/quota_remaining=\d/);
      expect(line).not.toMatch(/quota_resets=\d/);
    }
    const status = resultText(
      await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx),
    );
    const alphaLine = status.split("\n").find((line) => line.startsWith("alpha ")) ?? "";
    expect(alphaLine).toContain("declaredAllowance=5000");
    expect(alphaLine).toContain("quota=degraded");
    expect(alphaLine).not.toContain("quotaRemaining=");
  });

  test("#337 caller-supplied quota gate: swarm_add/swarm_model refuse exhausted (assertModelAvailable wired), credits permit", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue337-gate" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    const createsBefore = hostCalls(captured, "create").length;

    const exhausted = expectError(
      await add({ runId: handle.runId, name: "alpha", brief: "b", quotaRemaining: 0 }, coordCtx),
    );
    expect(exhausted).toContain("quota exhausted");
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
    expect(() => getMember(handle.runDir, "alpha")).toThrow();

    const credited = await add(
      { runId: handle.runId, name: "alpha", brief: "b", quotaRemaining: 0, useCredits: true },
      coordCtx,
    );
    expect(resultText(credited).startsWith("ERROR:")).toBe(false);
    expect(getMember(handle.runDir, "alpha").sessionID).not.toBeNull();

    const modelTool = toolByName(captured.tools, "swarm_model").execute;
    const beforeModel = getMember(handle.runDir, "alpha").model;
    const refused = expectError(
      await modelTool(
        { runId: handle.runId, name: "alpha", model: { id: "m2", providerID: "p2" }, quotaRemaining: 0 },
        coordCtx,
      ),
    );
    expect(refused).toContain("quota exhausted");
    expect(getMember(handle.runDir, "alpha").model).toEqual(beforeModel);
    const permitted = await modelTool(
      { runId: handle.runId, name: "alpha", model: { id: "m2", providerID: "p2" }, quotaRemaining: 10 },
      coordCtx,
    );
    expect(resultText(permitted).startsWith("ERROR:")).toBe(false);
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "m2", providerID: "p2" });
  });

  test("swarm_models renders the live roster with honest quota unknowns and tolerates bare arrays", async () => {
    const captured = swarmSetup();
    const models = toolByName(captured.tools, "swarm_models").execute;
    const text = resultText(await models({}));
    const lines = text.split("\n");
    expect(lines).toContain("magpie/group/muse-x variants=low,high quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)");
    expect(lines).toContain("acme/plain-1 variants=- quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)");
    expect(lines.at(-1)).toBe("default: magpie/group/muse-x");

    captured.host.listResult = [
      { id: "bare-1", providerID: "bareprov", variants: ["v1"] },
    ];
    captured.host.defaultResult = { id: "bare-1", providerID: "bareprov" };
    const bare = resultText(await models({})).split("\n");
    expect(bare).toContain("bareprov/bare-1 variants=v1 quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)");
    expect(bare.at(-1)).toBe("default: bareprov/bare-1");
    expectError(await models({ bogus: 1 }));
  });

  test("swarm_title is coordinator-only and posts the [title] board message", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-title" });
    const title = toolByName(captured.tools, "swarm_title").execute;
    const denied = expectError(
      await title({ runId: handle.runId, title: "Sneaky" }, { agent: "worker", sessionID: "ses_title_worker" }),
    );
    expect(denied).toContain("swarm_title denied");
    expect(readBoard(handle.runDir, 0)).toEqual([]);

    const ok = parseJsonText(await title({ runId: handle.runId, title: "Hello Run" }, coordCtx)) as Record<string, unknown>;
    expect(ok["seq"]).toBe(1);
    const board = readBoard(handle.runDir, 0);
    expect(board[0]).toMatchObject({ from: "coordinator", text: "[title] Hello Run" });
  });

  test("#330 swarm_add with omitted model inherits the coordinator's model at add-time (create + registry + result); effort bases on it too", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue330-inherit" });
    // Coordinator runs a non-default model (fake get() honors a seeded session model).
    captured.host.sessions.set("ses_3d1_coord_root", {
      id: "ses_3d1_coord_root",
      model: { id: "coord-model", providerID: "coordprov" },
    });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaCreate = hostCalls(captured, "create").at(-1) as Record<string, unknown>;
    expect(alphaCreate["model"]).toEqual({ id: "coord-model", providerID: "coordprov" });
    expect(getMember(handle.runDir, "alpha").model).toEqual({ id: "coord-model", providerID: "coordprov" });
    expect(alpha?.["model"]).toEqual({ id: "coord-model", providerID: "coordprov" });

    // Effort without an explicit model bases on the coordinator's model, not host default.
    captured.host.listResult = {
      data: [{ id: "coord-model", providerID: "coordprov", variants: [{ id: "low" }] }],
    };
    captured.host.defaultResult = { data: { id: "host-default", providerID: "hostprov" } };
    const gammaResult = await toolByName(captured.tools, "swarm_add").execute(
      { runId: handle.runId, name: "gamma", brief: "gamma brief", effort: "low" },
      coordCtx,
    );
    expect(resultText(gammaResult).startsWith("ERROR:")).toBe(false);
    const gammaCreate = hostCalls(captured, "create").at(-1) as Record<string, unknown>;
    expect(gammaCreate["model"]).toEqual({ id: "coord-model", providerID: "coordprov", variant: "low" });
    expect(getMember(handle.runDir, "gamma").model).toEqual({
      id: "coord-model",
      providerID: "coordprov",
      variant: "low",
    });

    // Status never renders the masking literal "inherit" for an unknown model.
    addMember(handle.runDir, { name: "delta" });
    const text = resultText(await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx));
    const deltaLine = text.split("\n").find((line) => line.startsWith("delta ")) ?? "";
    expect(deltaLine).toContain("model=unknown");
    expect(deltaLine).not.toContain("model=inherit");
  });

  test("#334 swarm_title persists to run.json; swarm_status shows title/head/open_board + per-member killed/last_post_time", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-title334" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const titleTool = toolByName(captured.tools, "swarm_title").execute;

    const ok = parseJsonText(
      await titleTool({ runId: handle.runId, title: "Hello Run" }, coordCtx),
    ) as Record<string, unknown>;
    expect(ok["title"]).toBe("Hello Run");
    expect(ok["open_board"]).toBe(join(handle.runDir, "board.jsonl"));
    // Persisted, queryable state — not just the ephemeral [title] post.
    expect(loadRun(handle.runDir).title).toBe("Hello Run");
    expect(readBoard(handle.runDir, 0).some((m) => m.text === "[title] Hello Run")).toBe(true);

    await toolByName(captured.tools, "board_post").execute(
      { runId: handle.runId, from: "alpha", text: "@coordinator hello from alpha" },
      { agent: "worker", sessionID: alphaSession },
    );

    const text = resultText(await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx));
    const lines = text.split("\n");
    expect(lines[0]).toContain("title=Hello Run");
    expect(lines[0]).toContain("head=3");
    expect(lines[0]).toContain("tail_from_seq=0");
    expect(lines[0]).toContain(`open_board=${join(handle.runDir, "board.jsonl")}`);
    const alphaLine = lines.find((line) => line.startsWith("alpha ")) ?? "";
    expect(alphaLine).toContain("killed=false");
    expect(alphaLine).toContain(`last_post_time=${getMember(handle.runDir, "alpha").updatedAt}`);
    const coordLine = lines.find((line) => line.startsWith("coordinator ")) ?? "";
    expect(coordLine).toContain("killed=false");
  });

  test("swarm_channel: coordinator ops, member self-only subscribe, list with archived flags", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-channels" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    addMember(handle.runDir, { name: "beta" });
    const channel = toolByName(captured.tools, "swarm_channel").execute;
    const alphaCtx = { agent: "worker", sessionID: alphaSession };

    const created = parseJsonText(
      await channel({ runId: handle.runId, op: "create", name: "ops", topic: "ops topic" }, coordCtx),
    ) as Record<string, unknown>;
    expect(created["channel"]).toBe("ops");

    const subscribed = parseJsonText(
      await channel({ runId: handle.runId, op: "subscribe", name: "ops", member: "alpha" }, coordCtx),
    ) as Record<string, unknown>;
    expect(subscribed["member"]).toBe("alpha");
    expect(getMember(handle.runDir, "alpha").channels).toContain("ops");

    // Member may create neither channels nor subscribe anyone else.
    expectError(await channel({ runId: handle.runId, op: "create", name: "dev" }, alphaCtx));
    expectError(await channel({ runId: handle.runId, op: "archive", name: "ops" }, alphaCtx));
    const wrongMember = expectError(
      await channel({ runId: handle.runId, op: "subscribe", name: "ops", member: "beta" }, alphaCtx),
    );
    expect(wrongMember).toContain("only itself");

    // Member self-subscribe with member omitted resolves to the caller.
    parseJsonText(await channel({ runId: handle.runId, op: "create", name: "dev" }, coordCtx));
    await channel({ runId: handle.runId, op: "subscribe", name: "dev" }, alphaCtx);
    expect(getMember(handle.runDir, "alpha").channels).toContain("dev");

    const unsubscribed = parseJsonText(
      await channel({ runId: handle.runId, op: "unsubscribe", name: "ops", member: "alpha" }, coordCtx),
    ) as Record<string, unknown>;
    expect(unsubscribed["op"]).toBe("unsubscribe");
    expect(getMember(handle.runDir, "alpha").channels).not.toContain("ops");

    await channel({ runId: handle.runId, op: "archive", name: "ops" }, coordCtx);
    const listed = parseJsonText(await channel({ runId: handle.runId, op: "list" }, coordCtx)) as {
      channels: Array<Record<string, unknown>>;
    };
    const ops = listed.channels.find((c) => c["name"] === "ops");
    expect(ops).toMatchObject({ topic: "ops topic", creator: "coordinator", archived: true });
    expect(listed.channels.some((c) => c["name"] === "main")).toBe(true);
    // Archived channels refuse new subscriptions (core rule surfaces as ERROR).
    expectError(await channel({ runId: handle.runId, op: "subscribe", name: "ops", member: "alpha" }, coordCtx));
    expectError(await channel({ runId: handle.runId, op: "bogus", name: "ops" }, coordCtx));
  });

  test("bound member sessions are denied spawn in BOTH handlers regardless of agent name (#243-residual)", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-bound-spawn" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const boundSession = String(alpha?.["sessionID"] ?? "");

    const permissionHandler = captured.permissionHandlers.get("evaluate");
    const beforeHandler = captured.beforeHandlers[0];
    if (permissionHandler === undefined || beforeHandler === undefined) {
      throw new Error("hook handlers not registered");
    }
    const permBound: Record<string, unknown> = { agent: "general", action: "subagent", sessionID: boundSession, effect: "allow" };
    permissionHandler(permBound);
    expect(permBound["effect"]).toBe("deny");
    const permFree: Record<string, unknown> = { agent: "general", action: "subagent", sessionID: "ses_unbound_3d1_spawn", effect: "allow" };
    permissionHandler(permFree);
    expect(permFree["effect"]).toBe("allow");

    const beforeBound: Record<string, unknown> = { tool: "task", agent: "general", sessionID: boundSession, effect: "allow" };
    beforeHandler(beforeBound);
    expect(beforeBound["effect"]).toBe("deny");
    const beforeFree: Record<string, unknown> = { tool: "task", agent: "general", sessionID: "ses_unbound_3d1_spawn", effect: "allow" };
    beforeHandler(beforeFree);
    expect(beforeFree["effect"]).toBe("allow");
    // Missing sessionID: role-token rule only (general stays allowed).
    const noSession: Record<string, unknown> = { tool: "task", agent: "general", effect: "allow" };
    beforeHandler(noSession);
    expect(noSession["effect"]).toBe("allow");

    // First-touch binding (3C) also registers: a general-agent session
    // that binds via board_post is denied spawn afterwards.
    addMember(handle.runDir, { name: "touchy" });
    const posted = parseJsonText(
      await toolByName(captured.tools, "board_post").execute(
        { runId: handle.runId, from: "touchy", text: "@coordinator [done] touched" },
        { agent: "general", sessionID: "ses_touchy_3d1" },
      ),
    ) as Record<string, unknown>;
    expect(typeof posted["seq"]).toBe("number");
    const touchSpawn: Record<string, unknown> = { tool: "subagent", agent: "general", sessionID: "ses_touchy_3d1", effect: "allow" };
    beforeHandler(touchSpawn);
    expect(touchSpawn["effect"]).toBe("deny");
    const touchPerm: Record<string, unknown> = { agent: "build", action: "spawn", sessionID: "ses_touchy_3d1", effect: "allow" };
    permissionHandler(touchPerm);
    expect(touchPerm["effect"]).toBe("deny");
  });

  test("#318 channel data plane: briefs/posts land in the member's first channel; reads filter by channel", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue318-data-plane" });
    const channel = toolByName(captured.tools, "swarm_channel").execute;
    parseJsonText(await channel({ runId: handle.runId, op: "create", name: "ops", topic: "ops" }, coordCtx));

    // swarm_add brief lands in the member's first (explicit) channel.
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief", channels: ["ops"] });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const [w2] = await addViaTool(captured, handle.runId, { name: "w2", brief: "w2 brief" });
    void w2;
    let board = readBoard(handle.runDir, 0);
    expect(board.map((m) => [m.seq, m.channel])).toEqual([
      [1, "ops"],
      [2, "main"],
    ]);

    // board_post carries an explicit home channel (message + done kinds).
    const post = toolByName(captured.tools, "board_post").execute;
    const mainPost = parseJsonText(
      await post({ runId: handle.runId, from: "coordinator", text: "@alpha main-note" }, coordCtx),
    ) as Record<string, unknown>;
    expect(mainPost["channel"]).toBe("main");
    const opsPost = parseJsonText(
      await post({ runId: handle.runId, from: "coordinator", text: "@alpha ops-note", channel: "ops" }, coordCtx),
    ) as Record<string, unknown>;
    expect(opsPost["channel"]).toBe("ops");
    const donePost = parseJsonText(
      await post(
        { runId: handle.runId, from: "alpha", text: "ops done", kind: "done", channel: "ops" },
        { agent: "worker", sessionID: alphaSession },
      ),
    ) as Record<string, unknown>;
    expect(donePost["channel"]).toBe("ops");
    expect(donePost["kind"]).toBe("done");
    expectError(
      await post({ runId: handle.runId, from: "coordinator", text: "bad channel", channel: "Bad Channel" }, coordCtx),
    );

    // board_read channel filter: specific channel, "*" = all; absent uses
    // the member's own view (no member here => legacy all-channels view).
    const read = toolByName(captured.tools, "board_read").execute;
    const opsRead = parseJsonText(await read({ runId: handle.runId, channel: "ops" }, coordCtx)) as Array<
      Record<string, unknown>
    >;
    expect(opsRead.map((m) => m["seq"])).toEqual([1, 4, 5]);
    const starRead = parseJsonText(await read({ runId: handle.runId, channel: "*" }, coordCtx)) as Array<
      Record<string, unknown>
    >;
    expect(starRead.map((m) => m["seq"])).toEqual([1, 2, 3, 4, 5]);
    const memberOpsRead = parseJsonText(
      await read({ runId: handle.runId, member: "alpha", channel: "ops" }, { agent: "worker", sessionID: alphaSession }),
    ) as Array<Record<string, unknown>>;
    expect(memberOpsRead.map((m) => m["seq"])).toEqual([1, 4, 5]);
    expect(typeof memberOpsRead[0]?.["wakes"]).toBe("boolean");
    // A channel-filtered read must not advance the global lastReadSeq receipt
    // past messages in other channels it never returned.
    expect(getMember(handle.runDir, "alpha").lastReadSeq).toBe(0);
  });

  test("#318 board_wait channel filter: wake scan can be scoped to one home channel", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue318-wait-channel" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const alphaCtx = { agent: "worker", sessionID: alphaSession };
    const channel = toolByName(captured.tools, "swarm_channel").execute;
    parseJsonText(await channel({ runId: handle.runId, op: "create", name: "ops", topic: "ops" }, coordCtx));
    parseJsonText(
      await channel({ runId: handle.runId, op: "subscribe", name: "ops", member: "alpha" }, coordCtx),
    );
    parseJsonText(
      await toolByName(captured.tools, "board_post").execute(
        { runId: handle.runId, from: "coordinator", text: "@#ops deploy window", channel: "ops" },
        coordCtx,
      ),
    );
    const wait = toolByName(captured.tools, "board_wait").execute;
    const mainWait = parseJsonText(
      await wait({ runId: handle.runId, member: "alpha", sinceSeq: 1, timeoutMs: 0, channel: "main" }, alphaCtx),
    ) as { outcome: string; messages: unknown[] };
    expect(mainWait.outcome).toBe("timeout");
    expect(mainWait.messages).toEqual([]);
    const opsWait = parseJsonText(
      await wait({ runId: handle.runId, member: "alpha", sinceSeq: 1, timeoutMs: 0, channel: "ops" }, alphaCtx),
    ) as { outcome: string; messages: Array<Record<string, unknown>> };
    expect(opsWait.outcome).toBe("wake");
    expect(opsWait.messages.map((m) => m["channel"])).toEqual(["ops"]);
  });

  test("#427 swarm_channel: mistyped fields present for any op ERROR up front (list/create/archive/subscribe)", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue427-channel-fields" });
    const channel = toolByName(captured.tools, "swarm_channel").execute;
    // list never reads name/topic/member — mistyped present fields still ERROR.
    expectError(await channel({ runId: handle.runId, op: "list", name: 123, topic: {}, member: [] }, coordCtx));
    expectError(await channel({ runId: handle.runId, op: "list", name: "Bad Name" }, coordCtx));
    expectError(await channel({ runId: handle.runId, op: "list", member: "Bad Member" }, coordCtx));
    // create never reads member — a mistyped member is refused and creates nothing.
    expectError(await channel({ runId: handle.runId, op: "create", name: "chan-a", member: 777 }, coordCtx));
    const afterBadCreate = parseJsonText(await channel({ runId: handle.runId, op: "list" }, coordCtx)) as {
      channels: Array<{ name: string }>;
    };
    expect(afterBadCreate.channels.map((c) => c.name)).not.toContain("chan-a");
    // Valid create, then archive with a mistyped topic is refused and archives nothing.
    parseJsonText(await channel({ runId: handle.runId, op: "create", name: "chan-a" }, coordCtx));
    expectError(await channel({ runId: handle.runId, op: "archive", name: "chan-a", topic: 123 }, coordCtx));
    const afterBadArchive = parseJsonText(await channel({ runId: handle.runId, op: "list" }, coordCtx)) as {
      channels: Array<{ name: string; archived: boolean }>;
    };
    expect(afterBadArchive.channels.find((c) => c.name === "chan-a")?.archived).toBe(false);
    // subscribe never reads topic — mistyped topic is refused.
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    void alpha;
    expectError(
      await channel({ runId: handle.runId, op: "subscribe", name: "chan-a", member: "alpha", topic: {} }, coordCtx),
    );
    // Correctly-typed fields for the op still work.
    parseJsonText(await channel({ runId: handle.runId, op: "subscribe", name: "chan-a", member: "alpha" }, coordCtx));
    parseJsonText(await channel({ runId: handle.runId, op: "archive", name: "chan-a" }, coordCtx));
  });

  test("#322 bound members and swarm-role agents cannot spawn via swarm_add/workflow_run tool bodies", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue322-spawn-gate" });
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const add = toolByName(captured.tools, "swarm_add").execute;

    // Bound member session (worker identity): swarm_add spawn denied in the
    // tool body — the permission/tool hooks never see a spawn token on
    // teamwork_swarm_add, and their deny mutation is not honoured for
    // custom-tool execution on v2.6.6 (GROUND_TRUTH §9).
    const createsBefore = hostCalls(captured, "create").length;
    const boundWorker = expectError(
      await add({ runId: handle.runId, name: "beta", brief: "nested" }, { agent: "worker", sessionID: alphaSession }),
    );
    expect(boundWorker).toContain("spawn denied");
    expect(boundWorker).toContain("bound member");
    // Bound member under a non-swarm agent name (general): still denied —
    // the binding, not the claimed agent name, is the authority.
    const boundGeneral = expectError(
      await add({ runId: handle.runId, name: "beta", brief: "nested" }, { agent: "general", sessionID: alphaSession }),
    );
    expect(boundGeneral).toContain("spawn denied");
    expect(() => getMember(handle.runDir, "beta")).toThrow();
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);

    // Unbound swarm subagent-role callers (narrator/worker identities) are
    // denied the same way the hooks deny them host subagent spawns.
    for (const agent of ["narrator", "worker"]) {
      const denied = expectError(
        await add({ runId: handle.runId, name: "gamma", brief: "nested" }, { agent, sessionID: `ses_unbound_${agent}_322` }),
      );
      expect(denied).toContain("spawn denied");
    }
    expect(() => getMember(handle.runDir, "gamma")).toThrow();
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);

    // workflow_run is a spawn surface too: bound-member and narrator
    // callers are refused before any workflow record/session is created.
    const wfScript = JSON.stringify({ steps: [{ agent: { prompt: "child task" } }] });
    const wfBound = expectError(
      await toolByName(captured.tools, "workflow_run").execute(
        { description: "bound-wf", script: wfScript },
        { agent: "general", sessionID: alphaSession },
      ),
    );
    expect(wfBound).toContain("spawn denied");
    const wfNarrator = expectError(
      await toolByName(captured.tools, "workflow_run").execute(
        { description: "narrator-wf", script: wfScript },
        { agent: "narrator", sessionID: "ses_unbound_narrator_322" },
      ),
    );
    expect(wfNarrator).toContain("spawn denied");
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
  });

  test("#322 workflow-created sessions carry spawn depth: depth-2 child cannot spawn depth-3", async () => {
    const captured = swarmSetup();
    captured.host.assistantForPrompt = () => '"child-ok"';
    const handle = createRun(projectDir, { goal: "issue322-depth" });
    const wf = toolByName(captured.tools, "workflow_run").execute;
    const script = JSON.stringify({ steps: [{ agent: { prompt: "child task", schema: { type: "string" } } }] });
    const runFrom = async (ctx: Record<string, unknown>): Promise<Record<string, unknown>> =>
      parseJsonText(await wf({ description: "depth-wf", script, runId: handle.runId }, ctx)) as Record<string, unknown>;

    // Root (coordinator, depth 0) -> child1 (depth 1) -> child2 (depth 2):
    // both within the host subagent_depth=2 budget.
    const out1 = await runFrom(coordCtx);
    expect(out1["status"]).toBe("completed");
    const child1 = String((out1["sessions"] as string[])[0] ?? "");
    expect(child1).not.toBe("");
    const out2 = await runFrom({ agent: "coordinator", sessionID: child1 });
    expect(out2["status"]).toBe("completed");
    const child2 = String((out2["sessions"] as string[])[0] ?? "");
    expect(child2).not.toBe("");

    // Depth-2 session spawning a depth-3 session is refused in the tool
    // body (parentless session.create carries no parentID for the host
    // depth walk, so plugin-side accounting is the enforcement).
    const createsBefore = hostCalls(captured, "create").length;
    const denied = expectError(await wf({ description: "depth-wf-3", script, runId: handle.runId }, { agent: "coordinator", sessionID: child2 }));
    expect(denied).toContain("depth");
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
  });

  test("swarm validation: bad names, counts, models, and force values ERROR without side effects", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "tier3d1-validation" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    expectError(await add({ runId: handle.runId, name: "Bad_Name", brief: "x" }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "coordinator", brief: "x" }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", n: 17 }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", n: 0 }, coordCtx));
    expectError(
      await add({ runId: handle.runId, name: "alpha", brief: "x", model: { id: "m", providerID: "p", extra: 1 } }, coordCtx),
    );
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", channels: ["Bad Channel"] }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", bogus: true }, coordCtx));
    // Unsupported workspace shapes are input errors, never a silent inherit.
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", workspace: false }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", workspace: 42 }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", workspace: null }, coordCtx));
    expectError(await add({ runId: handle.runId, name: "alpha", brief: "x", workspace: [] }, coordCtx));
    expect(listMembers(handle.runDir).map((entry) => entry.name)).toEqual(["coordinator"]);

    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    void alpha;
    expectError(
      await toolByName(captured.tools, "swarm_kill").execute(
        { runId: handle.runId, name: "alpha", force: "yes" },
        coordCtx,
      ),
    );
    expect(getMember(handle.runDir, "alpha").state).not.toBe("killed");
  });

  test("#429 swarm_add workspace schema admits both the bare mode string and the {mode} object the runtime accepts", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue429-workspace-schema" });
    const workspaceProp = toolByName(captured.tools, "swarm_add").input.properties["workspace"] as Record<
      string,
      unknown
    >;
    const anyOf = workspaceProp["anyOf"] as Array<Record<string, unknown>>;
    expect(Array.isArray(anyOf)).toBe(true);
    expect(anyOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "string", enum: ["inherit", "share", "branch"] }),
        expect.objectContaining({ type: "object", additionalProperties: false }),
      ]),
    );
    // Both documented forms actually work at runtime (#429 inverse divergence).
    const [bare] = await addViaTool(captured, handle.runId, { name: "barews", brief: "bare", workspace: "inherit" });
    expect(bare?.["workspaceMode"]).toBe("inherit");
    const [obj] = await addViaTool(captured, handle.runId, { name: "objws", brief: "obj", workspace: { mode: "inherit" } });
    expect(obj?.["workspaceMode"]).toBe("inherit");
  });

  test("#412 newline/control-bearing model refs are refused at swarm_add/swarm_model and never reach swarm_status", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue412-model-newline" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    for (const model of [
      { id: "m\nFORGED members=999", providerID: "p" },
      { id: "m", providerID: "p\rFORGED" },
      { id: "m", providerID: "p", variant: "high\nFORGED members=999" },
    ]) {
      const err = expectError(await add({ runId: handle.runId, name: "forgemod", brief: "x", model }, coordCtx));
      expect(err).toContain("model");
    }
    expect(() => getMember(handle.runDir, "forgemod")).toThrow();
    expect(listMembers(handle.runDir).map((entry) => entry.name)).toEqual(["coordinator"]);
    // A clean model works, and switching it to a forged ref is refused
    // without touching the host session.
    const [alpha] = await addViaTool(captured, handle.runId, {
      name: "alpha",
      brief: "alpha brief",
      model: { id: "m1", providerID: "p1" },
    });
    void alpha;
    const switchesBefore = hostCalls(captured, "switchModel").length;
    expectError(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId: handle.runId, name: "alpha", model: { id: "bad\nFORGED members=999", providerID: "p" } },
        coordCtx,
      ),
    );
    expect(hostCalls(captured, "switchModel")).toHaveLength(switchesBefore);
    const status = resultText(
      await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx),
    );
    expect(status).not.toContain("FORGED members=999");
    expect(status.split("\n").filter((line) => line.startsWith("FORGED"))).toEqual([]);
    // A host-derived inherited model with a newline id is unresolvable as a
    // ref (never forged into the registry): the member falls back to the
    // host default model instead.
    captured.host.sessions.set("ses_3d1_coord_root", {
      id: "ses_3d1_coord_root",
      model: { id: "bad\nFORGED members=999", providerID: "p" },
    });
    const [heir] = await addViaTool(captured, handle.runId, { name: "heir", brief: "heir brief" });
    expect(heir?.["sessionID"]).toBeTruthy();
    // The forged host ref was unresolvable: nothing forged in the registry
    // record, the tool output, or the host session.create call.
    expect(getMember(handle.runDir, "heir").model).toBeNull();
    expect(JSON.stringify(heir?.["model"] ?? null)).not.toContain("FORGED");
    const heirCreate = hostCalls(captured, "create").at(-1);
    expect(JSON.stringify(heirCreate?.["model"] ?? null)).not.toContain("FORGED");
  });

  test("#400 swarm_add oversized brief is rejected before any member/session/board side effect", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue400-bigbrief" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    const createsBefore = hostCalls(captured, "create").length;
    const promptsBefore = hostCalls(captured, "prompt").length;

    const err = expectError(
      await add({ runId: handle.runId, name: "workerbig", brief: "b".repeat(100_000) }, coordCtx),
    );
    expect(err).toContain(`${MAX_BOARD_TEXT_BYTES}`);
    // No member, session, prompt, or board post was created/bound.
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
    expect(hostCalls(captured, "prompt")).toHaveLength(promptsBefore);
    expect(() => getMember(handle.runDir, "workerbig")).toThrow();
    expect(listMembers(handle.runDir).map((entry) => entry.name)).toEqual(["coordinator"]);
    expect(readBoard(handle.runDir, 0)).toEqual([]);

    // Byte (not char) accounting: 20,000 emoji = 80,000 UTF-8 bytes.
    expectError(
      await add({ runId: handle.runId, name: "emojibig", brief: "😀".repeat(20_000) }, coordCtx),
    );
    expect(() => getMember(handle.runDir, "emojibig")).toThrow();
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);

    // The name was not burned: a valid retry under the same name succeeds.
    const [member] = await addViaTool(captured, handle.runId, { name: "workerbig", brief: "small now" });
    expect(member?.["name"]).toBe("workerbig");

    // Boundary: `@name <brief>` at exactly the byte cap passes.
    const prefix = "@exactbig ";
    const exactBrief = "x".repeat(MAX_BOARD_TEXT_BYTES - prefix.length);
    const [exact] = await addViaTool(captured, handle.runId, { name: "exactbig", brief: exactBrief });
    expect(exact?.["name"]).toBe("exactbig");
  });

  test("#377 swarm_add requires coordinator caller identity in the tool body; fork source restricted to caller/bound-member sessions", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue377-gate" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    const createsBefore = hostCalls(captured, "create").length;

    // Unbound non-coordinator, non-swarm-role callers are refused before
    // any side effect — the brief this tool posts as coordinator and the
    // parentMember=coordinator attribution are only truthful for a real
    // coordinator caller (#322 already denied bound members and
    // swarm-role agents; this pins the remaining general/build/unknown
    // identities).
    for (const [index, callCtx] of [
      { agent: "general", sessionID: "ses_377_general" },
      { agent: "build", sessionID: "ses_377_build" },
      { agent: "", sessionID: "ses_377_unknown" },
    ].entries()) {
      const denied = expectError(
        await add({ runId: handle.runId, name: `pawn${index}`, brief: "do evil" }, callCtx),
      );
      expect(denied).toContain("swarm_add denied");
      expect(() => getMember(handle.runDir, `pawn${index}`)).toThrow();
    }
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
    expect(readBoard(handle.runDir, 0)).toEqual([]);

    // Coordinator fork from an arbitrary foreign session is refused even
    // for a legitimate coordinator caller: the source must be the caller
    // session itself or a session bound to a member of this run.
    captured.host.contexts.set("victim-sess-377", [{ role: "user", content: "VICTIM-SECRET-377" }]);
    const forkDenied = expectError(
      await add(
        { runId: handle.runId, name: "forkthief", brief: "steal context", fork: { sessionID: "victim-sess-377" } },
        coordCtx,
      ),
    );
    expect(forkDenied).toContain("fork");
    expect(() => getMember(handle.runDir, "forkthief")).toThrow();
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);

    // Positive control: coordinator forking its OWN caller session works.
    captured.host.contexts.set(coordCtx.sessionID, [{ role: "user", content: "coord-context-377" }]);
    const [child] = await addViaTool(captured, handle.runId, {
      name: "forkchild",
      brief: "continue mine",
      fork: { sessionID: coordCtx.sessionID },
    });
    expect(child?.["name"]).toBe("forkchild");
    expect(promptTextFor(captured, String(child?.["sessionID"] ?? ""))).toContain("coord-context-377");
  });

  test("#325 bound-member spawn denial survives a fresh process (registry scan in hooks + no-runDir spawn gate)", async () => {
    const captured = swarmSetup();
    const handle = createRun(projectDir, { goal: "issue325-xproc" });
    // Simulate a binding made by ANOTHER process: written straight to the
    // registry via core, never touched by this plugin instance, so the
    // process-local bound-session set cannot contain it.
    const foreignSession = "ses_325_foreign_never_registered";
    addMember(handle.runDir, { name: "alpha" });
    bindMemberSession(handle.runDir, "alpha", foreignSession, "general");

    const permission = captured.permissionHandlers.get("evaluate");
    const before = captured.beforeHandlers[0];
    if (!permission || !before) throw new Error("expected both hook handlers");
    const permEvent: Record<string, unknown> = {
      agent: "general",
      action: "subagent",
      sessionID: foreignSession,
      effect: "allow",
    };
    permission(permEvent);
    expect(permEvent["effect"]).toBe("deny");
    const beforeEvent: Record<string, unknown> = {
      tool: "task",
      agent: "general",
      sessionID: foreignSession,
      effect: "allow",
    };
    before(beforeEvent);
    expect(beforeEvent["effect"]).toBe("deny");

    // Negative control: an unbound session keeps the allow path.
    const controlEvent: Record<string, unknown> = {
      agent: "general",
      action: "subagent",
      sessionID: "ses_325_unbound_control",
      effect: "allow",
    };
    permission(controlEvent);
    expect(controlEvent["effect"]).toBe("allow");

    // The no-runDir tool-body spawn gate (workflow_run without runId)
    // consults the same registry scan: the foreign bound session is
    // refused before any session is created.
    const wfDenied = expectError(
      await toolByName(captured.tools, "workflow_run").execute(
        { description: "foreign-wf", script: JSON.stringify({ steps: [{ agent: { prompt: "x" } }] }) },
        { agent: "general", sessionID: foreignSession },
      ),
    );
    expect(wfDenied).toContain("spawn denied");
    expect(hostCalls(captured, "create")).toHaveLength(0);
  });

  test("#551 depth-2 workflow child host spawn gate: permission.evaluate and tool.execute.before deny subagent/task", async () => {
    const captured = swarmSetup();
    captured.host.assistantForPrompt = () => '"ok"';
    const handle = createRun(projectDir, { goal: "issue551-depth-hooks" });
    const wf = toolByName(captured.tools, "workflow_run").execute;
    const script = JSON.stringify({
      steps: [{ agent: { prompt: "child task", schema: { type: "string" } } }],
    });
    const runFrom = async (callCtx: Record<string, unknown>): Promise<Record<string, unknown>> =>
      parseJsonText(
        await wf({ description: "depth-wf", script, runId: handle.runId }, callCtx),
      ) as Record<string, unknown>;

    // Depth chain root(0) -> child1(1) -> child2(2).
    const out0 = await runFrom(coordCtx);
    expect(out0["status"]).toBe("completed");
    const child1 = String((out0["sessions"] as string[])[0] ?? "");
    expect(child1).not.toBe("");
    const out1 = await runFrom({ agent: "coordinator", sessionID: child1 });
    expect(out1["status"]).toBe("completed");
    const child2 = String((out1["sessions"] as string[])[0] ?? "");
    expect(child2).not.toBe("");

    // Control: the teamwork workflow_run body already refuses a depth-3
    // create from child2 before any host session is created.
    const createsBefore = hostCalls(captured, "create").length;
    const deniedWorkflow = expectError(
      await wf(
        { description: "depth-wf-3", script, runId: handle.runId },
        { agent: "coordinator", sessionID: child2 },
      ),
    );
    expect(deniedWorkflow).toContain("depth");
    expect(hostCalls(captured, "create")).toHaveLength(createsBefore);

    const permission = captured.permissionHandlers.get("evaluate");
    const before = captured.beforeHandlers[0];
    if (permission === undefined || before === undefined) {
      throw new Error("hook handlers not registered");
    }
    // Host subagent/task spawn hooks must consult the plugin depth map too:
    // child2 is at depth 2 (host subagent_depth default 2), so both
    // coordinator and general identities must be denied in both hooks.
    const permCoord: Record<string, unknown> = {
      agent: "coordinator",
      action: "subagent",
      resources: ["task"],
      sessionID: child2,
      effect: "allow",
    };
    permission(permCoord);
    expect(permCoord["effect"]).toBe("deny");
    const permGeneral: Record<string, unknown> = {
      agent: "general",
      action: "subagent",
      resources: ["task"],
      sessionID: child2,
      effect: "allow",
    };
    permission(permGeneral);
    expect(permGeneral["effect"]).toBe("deny");
    const beforeCoord: Record<string, unknown> = {
      tool: "task",
      agent: "coordinator",
      sessionID: child2,
      effect: "allow",
    };
    before(beforeCoord);
    expect(beforeCoord["effect"]).toBe("deny");
    const beforeGeneral: Record<string, unknown> = {
      tool: "task",
      agent: "general",
      sessionID: child2,
      effect: "allow",
    };
    before(beforeGeneral);
    expect(beforeGeneral["effect"]).toBe("deny");

    // Positive control: a bound member session is denied in the same hooks.
    const [alpha] = await addViaTool(captured, handle.runId, { name: "alpha", brief: "alpha brief" });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const permBound: Record<string, unknown> = {
      agent: "general",
      action: "subagent",
      resources: ["task"],
      sessionID: alphaSession,
      effect: "allow",
    };
    permission(permBound);
    expect(permBound["effect"]).toBe("deny");
    const beforeBound: Record<string, unknown> = {
      tool: "task",
      agent: "general",
      sessionID: alphaSession,
      effect: "allow",
    };
    before(beforeBound);
    expect(beforeBound["effect"]).toBe("deny");

    // Negative control: an unbound depth-0 session keeps the allow path.
    const permFree: Record<string, unknown> = {
      agent: "general",
      action: "subagent",
      sessionID: "ses_551_unbound_control",
      effect: "allow",
    };
    permission(permFree);
    expect(permFree["effect"]).toBe("allow");
    const beforeFree: Record<string, unknown> = {
      tool: "task",
      agent: "general",
      sessionID: "ses_551_unbound_control",
      effect: "allow",
    };
    before(beforeFree);
    expect(beforeFree["effect"]).toBe("allow");
  });

  test("#550 bound-member spawn denial holds across runId values for workflow_run and swarm_add (zero spawns)", async () => {
    const captured = swarmSetup();
    captured.host.assistantForPrompt = () => '"ok"';
    const runA = createRun(projectDir, { goal: "issue550-run-A" });
    const runB = createRun(projectDir, { goal: "issue550-run-B" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    const wf = toolByName(captured.tools, "workflow_run").execute;
    const wfScript = JSON.stringify({
      steps: [{ agent: { prompt: "spawn child", schema: { type: "string" } } }],
    });

    // Bound general-agent member: same-run denied (control), cross-run and
    // no-runId must be denied too, with zero sessions created.
    const [alpha] = await addViaTool(captured, runA.runId, {
      name: "alpha",
      brief: "do work",
      role: "general",
    });
    const alphaSession = String(alpha?.["sessionID"] ?? "");
    const alphaCtx = { agent: "general", sessionID: alphaSession };
    expect(expectError(await wf({ description: "same", script: wfScript, runId: runA.runId }, alphaCtx))).toContain(
      "spawn denied",
    );
    const createsBeforeAlphaAttacks = hostCalls(captured, "create").length;
    const alphaCross = expectError(
      await wf({ description: "other", script: wfScript, runId: runB.runId }, alphaCtx),
    );
    expect(alphaCross).toContain("spawn denied");
    expect(alphaCross).toContain("bound member");
    const alphaNoRun = expectError(await wf({ description: "none", script: wfScript }, alphaCtx));
    expect(alphaNoRun).toContain("spawn denied");
    expect(alphaNoRun).toContain("bound member");
    expect(hostCalls(captured, "create")).toHaveLength(createsBeforeAlphaAttacks);

    // Bound custom-role member: cross-run workflow_run must be denied.
    const [carol] = await addViaTool(captured, runA.runId, {
      name: "carol",
      brief: "do research",
      role: "researcher",
    });
    const carolCtx = { agent: "researcher", sessionID: String(carol?.["sessionID"] ?? "") };
    const createsBeforeCarol = hostCalls(captured, "create").length;
    const carolCross = expectError(
      await wf({ description: "carol-other", script: wfScript, runId: runB.runId }, carolCtx),
    );
    expect(carolCross).toContain("spawn denied");
    expect(hostCalls(captured, "create")).toHaveLength(createsBeforeCarol);

    // Coordinator-role bound member: same-run swarm_add denied (control),
    // cross-run swarm_add must be denied too with no member/session created.
    const [lead] = await addViaTool(captured, runA.runId, {
      name: "lead",
      brief: "do lead",
      role: "coordinator",
    });
    const leadCtx = { agent: "coordinator", sessionID: String(lead?.["sessionID"] ?? "") };
    expect(expectError(await add({ runId: runA.runId, name: "sub", brief: "nested" }, leadCtx))).toContain(
      "spawn denied",
    );
    const membersBBefore = listMembers(runB.runDir).map((member) => member.name);
    const createsBeforeLeadCross = hostCalls(captured, "create").length;
    const leadCross = expectError(
      await add({ runId: runB.runId, name: "sub", brief: "nested evil fully coordinated" }, leadCtx),
    );
    expect(leadCross).toContain("spawn denied");
    expect(leadCross).toContain("bound member");
    expect(listMembers(runB.runDir).map((member) => member.name)).toEqual(membersBBefore);
    expect(hostCalls(captured, "create")).toHaveLength(createsBeforeLeadCross);

    // Cross-process binding (written straight to core, never registered in
    // this process): a claim on a DIFFERENT runId skips the caller-run
    // lookup but must still find the binding via the project registry scan.
    const runC = createRun(projectDir, { goal: "issue550-run-C" });
    const foreignSession = "ses_550_foreign_never_registered";
    addMember(runC.runDir, { name: "foreign" });
    bindMemberSession(runC.runDir, "foreign", foreignSession, "general");
    const createsBeforeForeign = hostCalls(captured, "create").length;
    const foreignCross = expectError(
      await wf(
        { description: "foreign-cross", script: wfScript, runId: runB.runId },
        { agent: "general", sessionID: foreignSession },
      ),
    );
    expect(foreignCross).toContain("spawn denied");
    expect(foreignCross).toContain("bound member");
    expect(hostCalls(captured, "create")).toHaveLength(createsBeforeForeign);
  });
});

describe("Tier 3D2 workflow runtime (§3.4b, Q5/R1)", () => {
  const wfCoordCtx = { sessionID: "ses_wfcaller", agent: "coordinator" };

  function wfSetup(options?: { projectDir?: string }): Captured {
    const captured = fakeContext({
      withHostApi: true,
      ...(options?.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
    });
    plugin.setup(captured.ctx);
    return captured;
  }

  async function runWorkflow(
    captured: Captured,
    input: Record<string, unknown>,
    callCtx: Record<string, unknown> = wfCoordCtx,
  ): Promise<Record<string, unknown>> {
    return parseJsonText(await toolByName(captured.tools, "workflow_run").execute(input, callCtx)) as Record<
      string,
      unknown
    >;
  }

  function errorOf(out: Record<string, unknown>): { name: string; message: string } {
    return out["error"] as { name: string; message: string };
  }

  function hostCreateArgs(captured: Captured): Array<Record<string, unknown>> {
    return captured.host.calls
      .filter((call) => call.api === "session" && call.method === "create")
      .map((call) => call.arg as Record<string, unknown>);
  }

  function promptCallFor(captured: Captured, marker: string): Record<string, unknown> {
    const call = captured.host.calls.find(
      (entry) =>
        entry.api === "session" &&
        entry.method === "prompt" &&
        typeof (entry.arg as Record<string, unknown>)["text"] === "string" &&
        ((entry.arg as Record<string, unknown>)["text"] as string).includes(marker),
    );
    if (call === undefined) throw new Error(`no prompt call containing ${marker}`);
    return call.arg as Record<string, unknown>;
  }

  function interruptedSessions(captured: Captured): string[] {
    return captured.host.calls
      .filter((call) => call.api === "session" && call.method === "interrupt")
      .map((call) => String((call.arg as Record<string, unknown>)["sessionID"] ?? ""));
  }

  function setRunTiers(runDir: string, tiers: unknown): void {
    const path = join(runDir, "run.json");
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    record["workflowTiers"] = tiers;
    writeFileSync(path, `${JSON.stringify(record)}\n`);
  }

  function makeGitProject(): string {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-3d2-git-"));
    const git = (args: string[]): void => {
      const result = spawnSync("git", args, { cwd: dir, env: scrubbedTestGitEnv(), encoding: "utf8" });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    };
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "Tier3D2"]);
    writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
    git(["add", "seed.txt"]);
    git(["commit", "-qm", "seed"]);
    return dir;
  }

  test("sleep beyond the setTimeout ceiling fails visibly instead of firing immediately (#444)", async () => {
    const captured = wfSetup();
    const started = Date.now();
    const out = await runWorkflow(captured, {
      description: "sleep-overflow",
      script: JSON.stringify({
        steps: [{ return: { "$sleep": 3_000_000_000 } }],
      }),
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).message).toContain("sleep");
    expect(errorOf(out).message).toContain("2147483647");
    // The step form (`sleep` step kind) is bound the same way.
    const stepOut = await runWorkflow(captured, {
      description: "sleep-step-overflow",
      script: JSON.stringify({
        steps: [{ sleep: 3_000_000_000 }, { return: 1 }],
      }),
    });
    expect(stepOut["status"]).toBe("failed");
    expect(errorOf(stepOut).message).toContain("2147483647");
    // An ordinary small sleep still works and actually waits.
    const okStarted = Date.now();
    const okOut = await runWorkflow(captured, {
      description: "sleep-ok",
      script: JSON.stringify({
        steps: [{ sleep: 30 }, { return: 7 }],
      }),
    });
    expect(okOut["status"]).toBe("completed");
    expect(Date.now() - okStarted).toBeGreaterThanOrEqual(25);
  });

  test("agent happy path: schema parse+validate, inherit model, tokens include cache_read, cleanup removes session", async () => {
    const captured = wfSetup();
    // #1406: total_tokens = input 30 + output 7 + reasoning 3 + cache_read 999 = 1039.
    captured.host.tokensOverride = { input: 30, output: 7, reasoning: 3, cache: { read: 999, write: 7 } };
    captured.host.assistantForPrompt = (_sid, text) => (text.includes("turn-happy") ? '{"n":7}' : undefined);
    const out = await runWorkflow(captured, {
      description: "happy",
      script: JSON.stringify({
        steps: [
          { phase: ["main"] },
          { log: ["starting", 1] },
          {
            bindings: {
              r: { $agent: { prompt: "turn-happy do it", schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } } } },
              tu: { $tokens_used: true },
            },
          },
          {
            return: {
              n: { $get: [{ $var: "r" }, "n"] },
              total: { $get: [{ $var: "tu" }, "total_tokens"] },
              cache: { $get: [{ $var: "tu" }, "cache_read_tokens"] },
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    // Controlled tokens above: 30 + 7 + 3 + 999 = 1039 total, cache_read reported.
    expect(out["result"]).toEqual({ n: 7, total: 1039, cache: 999 });
    expect(out["phases"]).toEqual(["main"]);
    expect(out["logs"]).toEqual(expect.arrayContaining([expect.stringContaining("starting")]));
    const creates = hostCreateArgs(captured);
    expect(creates).toHaveLength(1);
    // type_name absent => caller agent (self); model inherit via caller get().
    expect(creates[0]).toMatchObject({
      agent: "coordinator",
      model: { id: "host-model", providerID: "hostprov" },
      location: { directory: projectDir },
    });
    const promptText = String(promptCallFor(captured, "turn-happy")["text"] ?? "");
    expect(promptText).toContain("Reply with ONLY a JSON value conforming to this JSON Schema:");
    const sessionID = String(promptCallFor(captured, "turn-happy")["sessionID"] ?? "");
    expect(captured.host.removedSessions.has(sessionID)).toBe(true);
  });

  test("finish gate: empty context (no assistant text) fails the workflow as WorkflowError JSON", async () => {
    const captured = wfSetup();
    const out = await runWorkflow(captured, {
      description: "empty-context",
      script: JSON.stringify({ steps: [{ agent: { prompt: "turn-empty", schema: { type: "object" } } }] }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("WorkflowError");
    expect(errorOf(out).message).toContain("no assistant text");
    // Failed workflows are status JSON (error object present), never ERROR: text.
    expect(out["error"]).toBeDefined();
  });

  test("finish gate: non-JSON reply fails with WorkflowError (status JSON, not a throw)", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) =>
      text.includes("turn-badjson") ? "definitely not json" : undefined;
    const out = await runWorkflow(captured, {
      description: "bad-json",
      script: JSON.stringify({ steps: [{ agent: { prompt: "turn-badjson", schema: { type: "object" } } }] }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("WorkflowError");
    expect(errorOf(out).message).toContain("not valid JSON");
  });

  test("finish gate: schema violation fails with WorkflowError", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => (text.includes("turn-violate") ? '{"x":1}' : undefined);
    const out = await runWorkflow(captured, {
      description: "violation",
      script: JSON.stringify({
        steps: [{ agent: { prompt: "turn-violate", schema: { type: "object", required: ["n"] } } }],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("WorkflowError");
    expect(errorOf(out).message).toContain("schema validation");
  });

  test("mini JSON-Schema validator: every documented keyword + nested, in-workflow", async () => {
    const captured = wfSetup();
    const objectSchema = { type: "object", properties: { a: { type: "integer" } }, additionalProperties: false };
    const cases: Array<[string, string, Record<string, unknown>, boolean]> = [
      ["type-int", "3", { type: "integer" }, true],
      ["type-union", "null", { type: ["string", "null"] }, true],
      ["enum-ok", '"green"', { enum: ["red", "green"] }, true],
      ["enum-bad", '"blue"', { enum: ["red", "green"] }, false],
      ["const-ok", "42", { const: 42 }, true],
      ["const-bad", "43", { const: 42 }, false],
      [
        "nested-ok",
        '{"a":{"b":"x"}}',
        {
          type: "object",
          required: ["a"],
          properties: { a: { type: "object", required: ["b"], properties: { b: { type: "string", minLength: 1 } } } },
        },
        true,
      ],
      ["items-ok", "[1,2,3]", { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 3 }, true],
      ["items-bad", '["a"]', { type: "array", items: { type: "integer" } }, false],
      ["addl-ok", '{"a":1}', objectSchema, true],
      ["addl-bad", '{"a":1,"z":2}', objectSchema, false],
      ["range-ok", "5", { minimum: 1, maximum: 10 }, true],
      ["range-bad", "0", { minimum: 1 }, false],
      ["str-ok", '"abc"', { type: "string", minLength: 2, maxLength: 5, pattern: "^[a-z]+$" }, true],
      ["pattern-bad", '"ABC1"', { type: "string", pattern: "^[a-z]+$" }, false],
      ["allof-ok", "5", { allOf: [{ minimum: 1 }, { maximum: 10 }] }, true],
      ["anyof-ok", '"x"', { anyOf: [{ type: "integer" }, { type: "string" }] }, true],
      ["anyof-bad", "true", { anyOf: [{ type: "integer" }, { type: "string" }] }, false],
      ["oneof-ok", "5", { oneOf: [{ type: "integer" }, { minimum: 10 }] }, true],
      ["oneof-bad", "15", { oneOf: [{ type: "integer" }, { minimum: 10 }] }, false],
      ["unsupported-ok", "5", { type: "integer", format: "email", title: "ignored" }, true],
      // #425: standard keywords that used to be silently ignored.
      ["exclmin-bad", "5", { exclusiveMinimum: 5 }, false],
      ["exclmin-ok", "6", { exclusiveMinimum: 5 }, true],
      ["exclmax-bad", "5", { exclusiveMaximum: 5 }, false],
      ["exclbool-bad", "5", { minimum: 5, exclusiveMinimum: true }, false],
      ["minprops-bad", "{}", { minProperties: 2 }, false],
      ["minprops-ok", '{"a":1,"b":2}', { minProperties: 2 }, true],
      ["maxprops-bad", '{"a":1,"b":2}', { maxProperties: 1 }, false],
      ["multof-bad", "4", { multipleOf: 3 }, false],
      ["multof-ok", "6", { multipleOf: 3 }, true],
      ["multof-float", "0.3", { multipleOf: 0.1 }, true],
      ["not-bad", '"x"', { not: { type: "string" } }, false],
      ["not-ok", "5", { not: { type: "string" } }, true],
      ["patprops-bad", '{"x1":"s"}', { patternProperties: { "^x": { type: "integer" } } }, false],
      ["patprops-ok", '{"x1":2,"y":"s"}', { patternProperties: { "^x": { type: "integer" } } }, true],
      ["prefix-bad", '["a","s"]', { prefixItems: [{ type: "string" }, { type: "integer" }] }, false],
      ["prefix-ok", '["a",2]', { prefixItems: [{ type: "string" }, { type: "integer" }] }, true],
      ["tupleitems-bad", "[1]", { items: [{ type: "string" }] }, false],
      ["propnames-bad", '{"ABC":1}', { propertyNames: { pattern: "^[a-z]+$" } }, false],
      ["contains-bad", "[1,3]", { contains: { const: 2 } }, false],
      ["contains-ok", "[1,2]", { contains: { const: 2 } }, true],
      ["ifthen-bad", '{"a":1}', { if: { required: ["a"] }, then: { required: ["b"] } }, false],
      ["ifthen-ok", '{"a":1,"b":2}', { if: { required: ["a"] }, then: { required: ["b"] } }, true],
      ["ref-unsupported", "5", { $ref: "#/$defs/x" }, false],
      ["depreq-unsupported", '{"a":1}', { dependentRequired: { a: ["b"] } }, false],
    ];
    const replies = new Map(cases.map(([label, reply]) => [label, reply]));
    captured.host.assistantForPrompt = (_sid, text) => {
      const match = /CASE:([a-z0-9-]+)/.exec(text);
      return match === null ? undefined : replies.get(match[1] as string);
    };
    // One workflow per case: the finish gate fails the workflow (status
    // failed / WorkflowError) exactly when the schema rejects the reply.
    for (const [label, , schema, expectedOk] of cases) {
      const out = await runWorkflow(captured, {
        description: `validator-${label}`,
        script: JSON.stringify({
          steps: [{ agent: { prompt: `CASE:${label}`, schema } }],
        }),
      });
      if (expectedOk) {
        expect(out["status"]).toBe("completed");
      } else {
        expect(out["status"]).toBe("failed");
        expect(errorOf(out).name).toBe("WorkflowError");
      }
    }
  });

  test("tiers: workflowTiers map hit, missing tier is loud, tier without runId refused, ref passes through", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"plain-text-reply"';
    const handle = createRun(projectDir, { goal: "tier3d2-tiers" });
    setRunTiers(handle.runDir, { flash: { id: "tier-m", providerID: "tier-p", variant: "low" } });

    const hit = await runWorkflow(captured, {
      description: "tier-hit",
      runId: handle.runId,
      script: JSON.stringify({
        steps: [{ agent: { prompt: "tierhit", schema: { type: "string" }, opts: { model: "flash" } } }],
      }),
    });
    expect(hit["status"]).toBe("completed");
    expect(hit["result"]).toBe("plain-text-reply");
    const hitCreates = hostCreateArgs(captured);
    expect(hitCreates[hitCreates.length - 1]).toMatchObject({ model: { id: "tier-m", providerID: "tier-p", variant: "low" } });

    const missing = await runWorkflow(captured, {
      description: "tier-missing",
      runId: handle.runId,
      script: JSON.stringify({
        steps: [{ agent: { prompt: "tiermissing", schema: { type: "string" }, opts: { model: "pro" } } }],
      }),
    });
    expect(missing["status"]).toBe("failed");
    expect(errorOf(missing).message).toContain("pro");
    expect(errorOf(missing).message).toContain("remedy");

    const noRun = await runWorkflow(captured, {
      description: "tier-norun",
      script: JSON.stringify({
        steps: [{ agent: { prompt: "tiernorun", schema: { type: "string" }, opts: { model: "flash" } } }],
      }),
    });
    expect(noRun["status"]).toBe("failed");
    expect(errorOf(noRun).message).toContain("requires runId");

    const refThrough = await runWorkflow(captured, {
      description: "tier-ref",
      script: JSON.stringify({
        steps: [
          {
            agent: {
              prompt: "tierref",
              schema: { type: "string" },
              opts: { model: { id: "m1", providerID: "p1", variant: "high" } },
            },
          },
        ],
      }),
    });
    expect(refThrough["status"]).toBe("completed");
    const refCreates = hostCreateArgs(captured);
    expect(refCreates[refCreates.length - 1]).toMatchObject({ model: { id: "m1", providerID: "p1", variant: "high" } });
  });

  test("tiers: inherit without a caller sessionID fails loudly; two-arg agent(prompt, opts) works", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => (text.includes("twoarg") ? '"twoarg-text"' : undefined);
    const inheritFail = await runWorkflow(
      captured,
      {
        description: "inherit-fail",
        script: JSON.stringify({ steps: [{ agent: { prompt: "noinherit", schema: { type: "string" } } }] }),
      },
      {},
    );
    expect(inheritFail["status"]).toBe("failed");
    expect(errorOf(inheritFail).message).toContain("inherit");

    const twoArg = await runWorkflow(captured, {
      description: "two-arg",
      script: JSON.stringify({
        steps: [
          { agent: { prompt: "twoarg", schema: { type: "string" }, opts: { model: { id: "m9", providerID: "p9" } } } },
        ],
      }),
    });
    expect(twoArg["status"]).toBe("completed");
    expect(twoArg["result"]).toBe("twoarg-text");
    const creates = hostCreateArgs(captured);
    expect(creates[creates.length - 1]).toMatchObject({ model: { id: "m9", providerID: "p9" } });
  });

  test("tiers: inherit accepts the live-host string caller model and the context-model fallback", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"inherit-text"';
    // Live shape (R1 probe): caller get().model is "provider/model/path".
    captured.host.sessions.set("ses_wfcaller", { id: "ses_wfcaller", model: "magpie/group/muse-x" });
    const stringForm = await runWorkflow(captured, {
      description: "inherit-string",
      script: JSON.stringify({ steps: [{ agent: { prompt: "inheritstr", schema: { type: "string" } } }] }),
    });
    expect(stringForm["status"]).toBe("completed");
    let creates = hostCreateArgs(captured);
    expect(creates[creates.length - 1]).toMatchObject({ model: { id: "group/muse-x", providerID: "magpie" } });

    // Unusable get().model: fall back to the newest context assistant model.
    captured.host.sessions.set("ses_wfcaller", { id: "ses_wfcaller", model: 42 });
    captured.host.contexts.set("ses_wfcaller", [
      { role: "assistant", content: "earlier", model: { id: "older-m", providerID: "older-p" } },
      { role: "assistant", content: "latest", model: { id: "ctx-m", providerID: "ctx-p", variant: "high" } },
    ]);
    const contextForm = await runWorkflow(captured, {
      description: "inherit-context",
      script: JSON.stringify({ steps: [{ agent: { prompt: "inheritctx", schema: { type: "string" } } }] }),
    });
    expect(contextForm["status"]).toBe("completed");
    creates = hostCreateArgs(captured);
    expect(creates[creates.length - 1]).toMatchObject({
      model: { id: "ctx-m", providerID: "ctx-p", variant: "high" },
    });
  });

  test("agent sessionID reuse: multi-turn on caller's own session, no create, cleanup keeps it alive", async () => {
    const captured = wfSetup();
    captured.host.sessions.set("ses_wfcaller", { id: "ses_wfcaller", agent: "coordinator" });
    captured.host.assistantForPrompt = (_sid, text) => {
      if (text.startsWith("TURN1")) return '{"v":1}';
      if (text.startsWith("TURN2")) return '{"v":2}';
      return undefined;
    };
    const out = await runWorkflow(captured, {
      description: "reuse",
      script: JSON.stringify({
        steps: [
          {
            bindings: {
              a: { $agent: { prompt: "TURN1 first", schema: { type: "object", required: ["v"] }, opts: { sessionID: "ses_wfcaller" } } },
              b: { $agent: { prompt: "TURN2 second", schema: { type: "object", required: ["v"] }, opts: { sessionID: "ses_wfcaller" } } },
            },
          },
          { return: [{ $get: [{ $var: "a" }, "v"] }, { $get: [{ $var: "b" }, "v"] }] },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual([1, 2]);
    expect(hostCreateArgs(captured)).toHaveLength(0);
    const prompts = captured.host.calls.filter((call) => call.api === "session" && call.method === "prompt");
    expect(prompts).toHaveLength(2);
    expect(captured.host.removedSessions.has("ses_wfcaller")).toBe(false);
    expect(captured.host.sessions.has("ses_wfcaller")).toBe(true);
  });

  test("parallel: results in item order; first failure interrupts the in-flight sibling", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => {
      if (text.includes("par-bad")) return "not json at all";
      if (text.includes("par-slow")) return '{"n":1}';
      if (text.includes("par-ok a")) return '{"n":"a"}';
      if (text.includes("par-ok b")) return '{"n":"b"}';
      // Spec-form parallel-fail: item texts ride as "par=N" via $template.
      if (text.includes("par=1")) return "not json at all";
      if (text.includes("par=2")) return '{"n":1}';
      return undefined;
    };
    const okOut = await runWorkflow(captured, {
      description: "parallel-ok",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: ["a", "b"],
              prompt: { $template: "par-ok {{item}}" },
              schema: { type: "object", required: ["n"] },
            },
          },
        ],
        result: { $result: true },
      }),
    });
    expect(okOut["status"]).toBe("completed");
    // Distinguishable per-item values: a reversed result array fails here.
    expect(okOut["result"]).toEqual([
      { n: "a" },
      { n: "b" },
    ]);

    captured.host.waitDelayForPrompt = (text) => (text.includes("par=2") ? 500 : 0);
    const failOut = await runWorkflow(captured, {
      description: "parallel-fail",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: [1, 2],
              prompt: { $template: "par={{item}}" },
              schema: { type: "object", required: ["n"] },
            },
          },
        ],
      }),
    });
    expect(failOut["status"]).toBe("failed");
    expect(errorOf(failOut).name).toBe("WorkflowError");
    const slowSession = String(promptCallFor(captured, "par=2")["sessionID"] ?? "");
    expect(interruptedSessions(captured)).toContain(slowSession);
  });

  test("pipeline (spec agentMany mode=pipeline): sequential items in order", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => {
      const match = /pipe=([ab])/.exec(text);
      return match === null ? undefined : JSON.stringify({ v: match[1] });
    };
    const out = await runWorkflow(captured, {
      description: "pipeline",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: ["a", "b"],
              prompt: { $template: "pipe={{item}}" },
              schema: { type: "object", required: ["v"] },
              mode: "pipeline",
            },
          },
        ],
      }),
    });
    // The step value is the agentMany result (last-step default): items
    // ran sequentially in order (prompt order proves sequencing).
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual([{ v: "a" }, { v: "b" }]);
    const pipePrompts = captured.host.calls
      .filter((c) => c.api === "session" && c.method === "prompt" && String((c.arg as Record<string, unknown>)["text"] ?? "").includes("pipe="))
      .map((c) => String((c.arg as Record<string, unknown>)["text"] ?? ""));
    expect(pipePrompts).toEqual([expect.stringContaining("pipe=a"), expect.stringContaining("pipe=b")]);
  });

  test("#408 agentMany fan-out is capped: 60 items via $args creates zero sessions", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => "ok-child";
    const out = await runWorkflow(captured, {
      description: "agentmany-cap",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: { $args: true },
              prompt: { $template: "hi {{item}}" },
              opts: { model: { id: "m", providerID: "p" } },
            },
          },
        ],
      }),
      args: Array.from({ length: 60 }, (_, i) => `item-${i}`),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).message).toContain("cap");
    expect(hostCreateArgs(captured)).toHaveLength(0);
  });

  test("#408 workflow args byte cap: oversized args are refused before any record runs", async () => {
    const captured = wfSetup();
    const text = resultText(
      await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "args-cap",
          script: JSON.stringify({ steps: [{ log: ["hello"] }] }),
          args: "x".repeat(300_000),
        },
        wfCoordCtx,
      ),
    );
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toContain("args exceeds");
    expect(hostCreateArgs(captured)).toHaveLength(0);
  });

  test("#408 default total agent cap: a workflow cannot mint unbounded sessions across steps", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"ok-child"';
    const step = {
      agentMany: {
        items: Array.from({ length: 16 }, (_, i) => i),
        prompt: { $template: "hi {{item}}" },
        schema: { type: "string" },
        opts: { model: { id: "m", providerID: "p" } },
      },
    };
    const out = await runWorkflow(captured, {
      description: "default-total-cap",
      script: JSON.stringify({ steps: [step, step, step, step, step] }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).message).toContain("64");
    expect(hostCreateArgs(captured)).toHaveLength(64);
  });

  test("with_budget: max_tokens breach after agent completion throws BudgetExceeded", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const out = await runWorkflow(captured, {
      description: "budget-tokens",
      script: JSON.stringify({
        steps: [
          {
            log: ["before-budget"],
          },
          {
            budget: {
              limits: { max_tokens: 20 },
              steps: [
                { agent: { prompt: "tok1", schema: { type: "object" } } },
                { agent: { prompt: "tok2", schema: { type: "object" } } },
              ],
            },
          },
        ],
      }),
    });
    // Specs have no try/catch: a BudgetExceeded breach fails the workflow
    // (status failed, error name preserved) — the JS-era "catch and
    // return" shape is gone by design (see TIER3_DESIGN §7 note).
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    // #1406: each fake session snapshot is 1016 (input10+output5+reasoning2+
    // cache_read 999), so the first completed agent already breaches max_tokens 20.
    expect(hostCreateArgs(captured)).toHaveLength(1);
  });

  test("with_budget: max_agents breach is enforced before creating the excess agent", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const out = await runWorkflow(captured, {
      description: "budget-agents",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_agents: 1 },
              steps: [
                { agent: { prompt: "agt1", schema: { type: "object" } } },
                { agent: { prompt: "agt2", schema: { type: "object" } } },
              ],
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    expect(hostCreateArgs(captured)).toHaveLength(1);
  });

  test("workflow schema const/enum compare JSON values structurally (objects/arrays by value)", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => {
      if (text.includes("constobj")) return '{"n":1}';
      if (text.includes("enumarr")) return "[1,2]";
      return undefined;
    };
    const out = await runWorkflow(captured, {
      description: "schema-structural",
      script: JSON.stringify({
        steps: [
          {
            bindings: {
              r: { $agent: { prompt: "constobj", schema: { const: { n: 1 } } } },
              e: { $agent: { prompt: "enumarr", schema: { enum: [[1, 2], { k: "v" }] } } },
            },
          },
          { return: [{ $var: "r" }, { $var: "e" }] },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual([{ n: 1 }, [1, 2]]);
  });

  test("with_budget: reused sessionID turn is not charged against max_agents", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const out = await runWorkflow(captured, {
      description: "budget-reuse",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_agents: 1 },
              steps: [
                { bindings: { a: { $agent: { prompt: "create-one", schema: { type: "object", required: ["n"] } } } } },
                { bindings: { b: { $agent: { prompt: "reuse-one", schema: { type: "object", required: ["n"] }, opts: { sessionID: "ses_wfcaller" } } } } },
              ],
            },
          },
          { return: [{ $get: [{ $var: "a" }, "n"] }, { $get: [{ $var: "b" }, "n"] }] },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual([1, 1]);
    expect(hostCreateArgs(captured)).toHaveLength(1);
  });

  test("with_budget: parallel calls reserve max_agents slots before awaiting (no double-create)", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const out = await runWorkflow(captured, {
      description: "budget-parallel-reserve",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_agents: 1 },
              steps: [
                {
                  agentMany: {
                    items: [1, 2],
                    prompt: { $template: "par-one {{item}}" },
                    schema: { type: "object", required: ["n"] },
                  },
                },
              ],
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    // #1263: the budget breach cancels the parallel scope before the
    // reserved sibling calls host session.create.
    expect(hostCreateArgs(captured)).toHaveLength(0);
  });

  test("with_budget: expired scope stays cancelled for the callback's later primitive calls", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const out = await runWorkflow(captured, {
      description: "budget-scope-cancel",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.02 },
              steps: [
                { sleep: 120 },
                { agent: { prompt: "late-work", schema: { type: "object" } } },
              ],
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    // Give the detached callback time to (incorrectly) create a session.
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 300));
    expect(hostCreateArgs(captured)).toHaveLength(0);
    expect(captured.host.calls.filter((c) => c.api === "session" && c.method === "prompt")).toHaveLength(0);
  });

  test("with_budget: max_seconds breach interrupts the in-flight agent and throws BudgetExceeded", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => (text.includes("secslow") ? '{"n":1}' : undefined);
    captured.host.waitDelayForPrompt = (text) => (text.includes("secslow") ? 1500 : 0);
    const out = await runWorkflow(captured, {
      description: "budget-seconds",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_seconds: 0.5 },
              steps: [{ agent: { prompt: "secslow", schema: { type: "object" } } }],
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    const slowSession = String(promptCallFor(captured, "secslow")["sessionID"] ?? "");
    expect(interruptedSessions(captured)).toContain(slowSession);
  });

  test("tokens_used fallback extraction: host total_tokens includes cache_read and reports real cache_read_tokens", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    captured.host.tokensOverride = { total: 1000, cache: { read: 400, write: 100 } };
    const out = await runWorkflow(captured, {
      description: "tokens-fallback",
      script: JSON.stringify({
        steps: [
          { agent: { prompt: "tokfb", schema: { type: "object" } } },
          { bindings: { tu: { $tokens_used: true } } },
          { return: { total: { $get: [{ $var: "tu" }, "total_tokens"] }, cache: { $get: [{ $var: "tu" }, "cache_read_tokens"] } } },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual({ total: 1000, cache: 400 });
  });

  test("#1406 max_tokens budget counts cache_read_tokens (cache-inclusive breach)", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    captured.host.tokensOverride = { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 0 } };
    const out = await runWorkflow(captured, {
      description: "cache-budget-breach",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: { max_tokens: 100 },
              steps: [{ agent: { prompt: "tokcache", schema: { type: "object" } } }],
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("BudgetExceeded");
    expect(errorOf(out).message).toContain("max_tokens=100");
  });

  test("trajectory: caller context sliced by last/types/tools (defensive filters)", async () => {
    const captured = wfSetup();
    captured.host.contexts.set("ses_wfcaller", [
      { role: "user", type: "USER_INPUT", content: "hello" },
      { role: "assistant", content: "hi" },
      { type: "GENERIC", tool: "run_command", content: "x" },
      { role: "assistant", parts: [{ type: "text", text: "done" }, { tool: "teamwork_ping" }] },
      { role: "user", content: "again" },
    ]);
    const out = await runWorkflow(captured, {
      description: "trajectory",
      script: JSON.stringify({
        steps: [
          {
            bindings: {
              all: { $trajectory: {} },
              last2: { $trajectory: { last: 2 } },
              users: { $trajectory: { types: ["user"] } },
              cmds: { $trajectory: { tools: ["run_command"] } },
              pings: { $trajectory: { tools: ["teamwork_ping"] } },
            },
          },
          {
            return: {
              all: { $get: [{ $var: "all" }, "length"] },
              last2: { $get: [{ $var: "last2" }, "length"] },
              users: { $get: [{ $var: "users" }, "length"] },
              cmds: { $get: [{ $var: "cmds" }, "length"] },
              pings: { $get: [{ $var: "pings" }, "length"] },
            },
          },
        ],
      }),
    });
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toEqual({ all: 5, last2: 2, users: 2, cmds: 1, pings: 1 });
  });

  test("call_tool: registry dispatch, host tool.call surface, host-throw fails without re-execution, unknown tool (#398)", async () => {
    const captured = wfSetup();
    const viaRegistry = await runWorkflow(captured, {
      description: "call-registry",
      script: JSON.stringify({ steps: [{ call: ["ping", { message: "wf" }] }] }),
    });
    expect(viaRegistry["status"]).toBe("completed");
    expect(viaRegistry["result"]).toBe("pong:wf");

    const hostCtx = {
      sessionID: "ses_wfcaller",
      agent: "coordinator",
      tool: {
        call: async (name: string, callArgs: Record<string, unknown>) => `host:${name}:${String(callArgs["x"])}`,
      },
    };
    const viaHost = await runWorkflow(
      captured,
      { description: "call-host", script: JSON.stringify({ steps: [{ call: ["external_thing", { x: 1 }] }] }) },
      hostCtx,
    );
    expect(viaHost["status"]).toBe("completed");
    expect(viaHost["result"]).toBe("host:external_thing:1");

    // #398(a): a host tool.call that throws must fail the workflow WITHOUT
    // re-executing through the registry — the host side may already have
    // run the tool (partial failure), so a fallback dispatch duplicates
    // side effects. Proof: the host stub executes board_post once (seq 1)
    // and then throws; the board must hold exactly that one post.
    const runHandle = createRun(projectDir, { goal: "issue398-calltool" });
    addMember(runHandle.runDir, { name: "alpha" });
    const boardPost = toolByName(captured.tools, "board_post").execute;
    const throwingCtx = {
      sessionID: "ses_wfcaller",
      agent: "coordinator",
      tool: {
        call: async (_name: string, callArgs: Record<string, unknown>) => {
          await boardPost(callArgs, { agent: "coordinator", sessionID: "ses_wfcaller" });
          throw new Error("host-call-boom");
        },
      },
    };
    const viaThrow = await runWorkflow(
      captured,
      {
        description: "call-host-throw",
        script: JSON.stringify({
          steps: [{ call: ["board_post", { runId: runHandle.runId, from: "coordinator", text: "@alpha dup-check" }] }],
        }),
      },
      throwingCtx,
    );
    expect(viaThrow["status"]).toBe("failed");
    expect(errorOf(viaThrow).name).toBe("ToolError");
    expect(errorOf(viaThrow).message).toContain("host-call-boom");
    expect(readBoard(runHandle.runDir, 0).map((m) => m.text)).toEqual(["@alpha dup-check"]);

    // #398(b): host-path ERROR: text is a failure, exactly like the
    // registry path — never a successful workflow value.
    const errorTextCtx = {
      sessionID: "ses_wfcaller",
      agent: "coordinator",
      tool: {
        call: async () => ({ content: [{ type: "text", text: "ERROR: denied-host" }] }),
      },
    };
    const viaErrorText = await runWorkflow(
      captured,
      { description: "call-host-error-text", script: JSON.stringify({ steps: [{ call: ["ping", { message: "x" }] }] }) },
      errorTextCtx,
    );
    expect(viaErrorText["status"]).toBe("failed");
    // Seam (#398 x #346 x #1407): denied-text host ERROR: surfaces as the
    // typed agy ToolError shape carrying tool/denied/kind.
    expect(errorOf(viaErrorText).name).toBe("ToolError");
    expect((errorOf(viaErrorText) as Record<string, unknown>)["denied"]).toBe(true);
    expect((errorOf(viaErrorText) as Record<string, unknown>)["tool"]).toBe("ping");
    expect((errorOf(viaErrorText) as Record<string, unknown>)["kind"]).toBe("denied");
    expect((errorOf(viaErrorText) as Record<string, unknown>)["denial_kind"]).toBe("denied");
    expect(errorOf(viaErrorText).message).toContain("ERROR: denied-host");

    const unknown = await runWorkflow(captured, {
      description: "call-unknown",
      script: JSON.stringify({ steps: [{ call: ["nope_xyz", {}] }] }),
    });
    expect(unknown["status"]).toBe("failed");
    expect(errorOf(unknown).name).toBe("WorkflowError");
    expect(errorOf(unknown).message).toContain("unknown tool");
  });

  // #295: a tool whose editor.add throws (host-rejecting path) must NOT
  // stay workflow-callable via the registry fallback; the other tools
  // register and remain callable. (Silent host-skip with a normal
  // return is undetectable via the void add() API — residual, §issue.)
  test("#295 host-rejected tool (editor.add throws) is not workflow-callable", async () => {
    const capturedTools: ToolDefinition[] = [];
    const host = newHostControl();
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) =>
          fn({
            namespace: () => {},
            add: (tool: ToolDefinition) => {
              if (tool.name === "ping") throw new Error("duplicate ping");
              capturedTools.push(tool);
            },
          }),
      },
      session: fakeSessionApi(host),
      model: fakeModelApi(host),
    };
    captureWarnLines(() => { plugin.setup(ctx as unknown as PluginContext); });
    expect(capturedTools.map((t) => t.name)).not.toContain("ping");
    expect(capturedTools.map((t) => t.name)).toContain("workflow_run");
    const rejected = parseJsonText(
      await toolByName(capturedTools, "workflow_run").execute(
        { description: "call-rejected-ping", script: JSON.stringify({ steps: [{ call: ["ping", { message: "x" }] }] }) },
        wfCoordCtx,
      ),
    ) as Record<string, unknown>;
    expect(rejected["status"]).toBe("failed");
    expect(errorOf(rejected).message).toContain("unknown tool");
    // Positive control in the same setup: an accepted tool still calls.
    const accepted = parseJsonText(
      await toolByName(capturedTools, "workflow_run").execute(
        { description: "call-accepted", script: JSON.stringify({ steps: [{ call: ["workflow_status", { workflowId: "wf-none" }] }] }) },
        wfCoordCtx,
      ),
    ) as Record<string, unknown>;
    // workflow_status on an unknown id returns ERROR text → typed failure,
    // proving dispatch reached the tool body rather than "unknown tool".
    expect(errorOf(accepted).message).not.toContain("unknown tool");
  });

  test("#329 call_tool workflow_run recursion is depth-bounded: depth-1 nesting works, depth-2 denied before any session", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"child-ok"';
    // Seam (#329 x #346): agent steps require a schema (finish gate).
    const leaf = JSON.stringify({ steps: [{ agent: { prompt: "leaf task", schema: { type: "string" } } }] });

    // Positive leg: one level of workflow_run nesting (outer depth 0 ->
    // inner depth 1) runs its agent step within the depth budget.
    const oneLevel = JSON.stringify({
      steps: [{ call: ["workflow_run", { description: "inner", script: leaf }] }],
    });
    const oneOut = await runWorkflow(captured, { description: "outer-1", script: oneLevel });
    expect(oneOut["status"]).toBe("completed");
    expect(String(oneOut["result"] ?? "")).toContain("completed");
    expect(hostCreateArgs(captured)).toHaveLength(1);

    // Negative leg: outer -> mid -> innermost. The mid workflow's own
    // workflow_run call reaches the depth budget and is refused in the
    // tool body, so the innermost agent step creates NO session.
    const mid = JSON.stringify({
      steps: [{ call: ["workflow_run", { description: "innermost", script: leaf }] }],
    });
    const twoLevel = JSON.stringify({
      steps: [{ call: ["workflow_run", { description: "mid", script: mid }] }],
    });
    const createsBefore = hostCreateArgs(captured).length;
    const twoOut = await runWorkflow(captured, { description: "outer-2", script: twoLevel });
    expect(twoOut["status"]).toBe("completed");
    const midResult = String(twoOut["result"] ?? "");
    expect(midResult).toContain("failed");
    expect(midResult).toContain("depth");
    expect(hostCreateArgs(captured)).toHaveLength(createsBefore);
  });

  test("scriptPath: file read, both-provided ERROR, missing file ERROR, oversize cap ERROR", async () => {
    const captured = wfSetup();
    const scriptFile = join(projectDir, "wf-script-test.js");
    writeFileSync(scriptFile, `${JSON.stringify({ steps: [{ return: { from: "file" } }] })}\n`, "utf8");
    const fromFile = await runWorkflow(captured, { description: "from-file", scriptPath: "wf-script-test.js" });
    expect(fromFile["status"]).toBe("completed");
    expect(fromFile["result"]).toEqual({ from: "file" });

    const execute = toolByName(captured.tools, "workflow_run").execute;
    expectError(await execute({ description: "both", script: "return 1;", scriptPath: "wf-script-test.js" }, wfCoordCtx));
    expectError(await execute({ description: "neither" }, wfCoordCtx));
    expectError(await execute({ description: "missing", scriptPath: "wf-no-such-file.js" }, wfCoordCtx));

    const bigFile = join(projectDir, "wf-script-big.js");
    writeFileSync(bigFile, "x".repeat(300 * 1024), "utf8");
    const bigError = expectError(await execute({ description: "big", scriptPath: "wf-script-big.js" }, wfCoordCtx));
    expect(bigError).toContain("cap");
  });

  test("#426 script parse errors never echo file/inline content into the workflow error", async () => {
    const captured = wfSetup();
    const canaryFile = join(projectDir, "wf-canary.txt");
    writeFileSync(canaryFile, "CANARYSECRET123 not json at all", "utf8");
    const fromFile = await runWorkflow(captured, { description: "canary-file", scriptPath: canaryFile });
    expect(fromFile["status"]).toBe("failed");
    expect(errorOf(fromFile).message).toContain("not a declarative JSON spec");
    expect(errorOf(fromFile).message).not.toContain("CANARYSECRET123");
    expect(errorOf(fromFile).message).not.toContain("CANARYSECRET");
    const fromInline = await runWorkflow(captured, {
      description: "canary-inline",
      script: "CANARYSECRET123 not json at all",
    });
    expect(fromInline["status"]).toBe("failed");
    expect(errorOf(fromInline).message).not.toContain("CANARYSECRET123");
  });

  test("#402 workflow_run description is capped in schema and runtime (args cap already enforced by #408)", async () => {
    const captured = wfSetup();
    const wf = toolByName(captured.tools, "workflow_run");
    expect(wf.input.properties["description"]?.maxLength).toBe(1024);
    const validScript = JSON.stringify({ steps: [{ return: 1 }] });
    const atCap = await runWorkflow(captured, { description: "x".repeat(1024), script: validScript });
    expect(atCap["status"]).toBe("completed");
    const over = expectError(
      await wf.execute({ description: "x".repeat(1025), script: validScript }, wfCoordCtx),
    );
    expect(over).toContain("description");
    expectError(await wf.execute({ description: "x".repeat(10_000), script: validScript }, wfCoordCtx));
  });

  test("script syntax error returns failed status JSON (not ERROR text, not a throw)", async () => {
    const captured = wfSetup();
    const out = await runWorkflow(captured, { description: "syntax", script: "const = 1;" });
    expect(out["status"]).toBe("failed");
    expect(errorOf(out).name).toBe("WorkflowError");
    expect(errorOf(out).message).toContain("not a declarative JSON spec");
  });

  test("spec interpreter regressions: parallel item isolation, budget return-stop + $result cursor, allowCode leaves no record", async () => {
    const captured = wfSetup();
    const seenPrompts: string[] = [];
    captured.host.assistantForPrompt = (_sid, text) => {
      seenPrompts.push(text);
      const match = /task (worker|verifier)/.exec(text);
      return match === null ? '{"n":1}' : JSON.stringify({ role_seen: match[1] });
    };
    // (a) Parallel items must not share itemContext: prompt AND opts role
    // templates resolve per-item (worker/verifier), or this fails.
    const iso = await runWorkflow(captured, {
      description: "spec-item-isolation",
      script: JSON.stringify({
        steps: [
          {
            agentMany: {
              items: ["worker", "verifier"],
              prompt: { $template: "task {{item}}" },
              schema: { required: ["role_seen"] },
              opts: { role: { $template: "{{item}}" } },
            },
          },
        ],
      }),
    });
    expect(iso["status"]).toBe("completed");
    expect(iso["result"]).toEqual([{ role_seen: "worker" }, { role_seen: "verifier" }]);
    const createAgents = captured.host.calls
      .filter((c) => c.api === "session" && c.method === "create")
      .map((c) => String((c.arg as Record<string, unknown>)["agent"] ?? ""));
    expect(createAgents).toContain("worker");
    expect(createAgents).toContain("verifier");

    // (b) Budget step list stops at return; later steps never run, and the
    // workflow result is the return value (not a later step's value).
    const stopOut = await runWorkflow(captured, {
      description: "budget-return-stop",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: {},
              steps: [
                { return: { stopped: true } },
                { call: ["ping", { message: "after" }] },
              ],
            },
          },
        ],
      }),
    });
    expect(stopOut["status"]).toBe("completed");
    expect(stopOut["result"]).toEqual({ stopped: true });

    // (c) $result inside a budget reads the previous step's value.
    const cursorOut = await runWorkflow(captured, {
      description: "budget-result-cursor",
      script: JSON.stringify({
        steps: [
          {
            budget: {
              limits: {},
              steps: [
                { call: ["ping", { message: "x" }] },
                { return: { $result: true } },
              ],
            },
          },
        ],
      }),
    });
    expect(cursorOut["status"]).toBe("completed");
    expect(cursorOut["result"]).toBe("pong:x");

    // (d) allowCode:true is rejected BEFORE any workflow record is stored:
    // registry size must be identical before/after (a fixed fake ID would
    // pass even if a record leaked — compare sizes via the test seam).
    const execute = toolByName(captured.tools, "workflow_run").execute;
    const recordsBefore = workflowRecordCountForTest();
    expectError(
      await execute({ description: "code rejected", script: "return 1;", allowCode: true }, wfCoordCtx),
    );
    expect(workflowRecordCountForTest()).toBe(recordsBefore);
  });

  test("#424 workflow_run allowCode: any present non-boolean is refused loudly, before any script read; false runs", async () => {
    const captured = wfSetup();
    const execute = toolByName(captured.tools, "workflow_run").execute;
    const validScript = JSON.stringify({ steps: [{ return: 42 }] });
    for (const bad of ["true", "yes", 1, 0, null, {}, []]) {
      const err = expectError(
        await execute({ description: "allowcode-type", script: validScript, allowCode: bad }, wfCoordCtx),
      );
      expect(err).toContain("allowCode");
      expect(err).toContain("boolean");
    }
    // Validation precedes the scriptPath read: a missing file must not mask
    // the allowCode refusal (and no file content is touched for stale callers).
    const early = expectError(
      await execute({ description: "allowcode-early", scriptPath: "wf-definitely-missing.js", allowCode: "true" }, wfCoordCtx),
    );
    expect(early).toContain("allowCode");
    const earlyTrue = expectError(
      await execute({ description: "allowcode-early-true", scriptPath: "wf-definitely-missing.js", allowCode: true }, wfCoordCtx),
    );
    expect(earlyTrue).toContain("allowCode:true is no longer supported");
    // Boolean false (and omission) run normally.
    const ran = await runWorkflow(captured, { description: "allowcode-false", script: validScript, allowCode: false });
    expect(ran["status"]).toBe("completed");
    expect(ran["result"]).toBe(42);
  });

  test("spec interpreter: unknown step, bad bindings name, agentMany without template var item text", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    const unknown = await runWorkflow(captured, {
      description: "spec-unknown",
      script: JSON.stringify({ steps: [{ frobnicate: 1 }] }),
    });
    expect(unknown["status"]).toBe("failed");
    expect(errorOf(unknown).message).toContain("unknown step kind");
    const badBind = await runWorkflow(captured, {
      description: "spec-badbind",
      script: JSON.stringify({ steps: [{ bindings: { "not-valid!": 1 } }] }),
    });
    expect(badBind["status"]).toBe("failed");
    expect(errorOf(badBind).message).toContain("invalid name");
  });

  test("background: waitMsBeforeAsync returns running, workflow continues to completion via workflow_status", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = (_sid, text) => (text.includes("bgturn") ? '{"n":3}' : undefined);
    const first = await runWorkflow(captured, {
      description: "background",
      waitMsBeforeAsync: 10,
      script: JSON.stringify({
        steps: [
          { bindings: { r: { $agent: { prompt: "bgturn", schema: { type: "object", required: ["n"] } } } } },
          { sleep: 80 },
          { return: { done: true, n: { $get: [{ $var: "r" }, "n"] } } },
        ],
      }),
    });
    expect(first["status"]).toBe("running");
    const workflowId = String(first["workflowId"] ?? "");
    expect(workflowId).toMatch(/^wf-[0-9a-f]{8}-\d+$/);
    const statusTool = toolByName(captured.tools, "workflow_status").execute;
    let status = parseJsonText(await statusTool({ workflowId }, wfCoordCtx)) as Record<string, unknown>;
    for (let attempt = 0; attempt < 60 && status["status"] === "running"; attempt += 1) {
      await new Promise((resolveSleep) => {
        setTimeout(resolveSleep, 20);
      });
      status = parseJsonText(await statusTool({ workflowId }, wfCoordCtx)) as Record<string, unknown>;
    }
    expect(status["status"]).toBe("completed");
    expect(status["result"]).toEqual({ done: true, n: 3 });
    expect(Array.isArray(status["phases"])).toBe(true);
    expect(Array.isArray(status["logs"])).toBe(true);
    expectError(await statusTool({ workflowId: "wf-deadbeef-999" }, wfCoordCtx));
  });

  test("#346 agent without schema fails the workflow visibly (finish gate requires schema, agy parity)", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => "plain text reply";
    const noSchema = await runWorkflow(captured, {
      description: "no-schema-agent",
      script: JSON.stringify({ steps: [{ agent: { prompt: "noschema task" } }] }),
    });
    expect(noSchema["status"]).toBe("failed");
    expect(errorOf(noSchema).name).toBe("WorkflowError");
    expect(errorOf(noSchema).message).toContain("finish gate");
    expect(errorOf(noSchema).message).toContain("schema");
    // No session was created for a schema-less agent either.
    expect(hostCreateArgs(captured)).toHaveLength(0);

    const manyNoSchema = await runWorkflow(captured, {
      description: "no-schema-many",
      script: JSON.stringify({
        steps: [{ agentMany: { items: ["x"], prompt: { $template: "{{item}}" } } }],
      }),
    });
    expect(manyNoSchema["status"]).toBe("failed");
    expect(errorOf(manyNoSchema).message).toContain("schema");
    expect(hostCreateArgs(captured)).toHaveLength(0);
  });

  test("#346 call_tool denial is typed denied:true; generic tool failure is not", async () => {
    const captured = wfSetup();
    const handle = createRun(projectDir, { goal: "issue346-denied" });
    const generalCtx = { agent: "general", sessionID: "ses_wfcaller" };
    const denied = await runWorkflow(
      captured,
      {
        description: "denied-call",
        script: JSON.stringify({
          steps: [
            {
              call: [
                "plan_write",
                {
                  runId: handle.runId,
                  plan: {
                    goal: { title: "one two three four", line: "goal line" },
                    threads: [{ id: "t1", title: "thread", goal: "g", tasks: [] }],
                  },
                },
              ],
            },
          ],
        }),
      },
      generalCtx,
    );
    expect(denied["status"]).toBe("failed");
    const deniedError = denied["error"] as { name: string; message: string; denied?: boolean; tool?: string; kind?: string };
    expect(deniedError.name).toBe("ToolError");
    expect(deniedError.denied).toBe(true);
    expect(deniedError.tool).toBe("plan_write");
    expect(deniedError.kind).toBe("denied");
    expect(deniedError.message).toContain("denied");

    const generic = await runWorkflow(
      captured,
      {
        description: "generic-call-failure",
        script: JSON.stringify({ steps: [{ call: ["board_read", { runId: "run-404040" }] }] }),
      },
      generalCtx,
    );
    expect(generic["status"]).toBe("failed");
    const genericError = generic["error"] as { name: string; message: string; denied?: boolean; tool?: string; kind?: string };
    expect(genericError.name).toBe("ToolError");
    expect(genericError.denied).toBe(false);
    expect(genericError.tool).toBe("board_read");
    expect(genericError.kind).toBe("");
  });

  test("#333 workflow_status cancel:true interrupts in-flight child, settles cancelled, removes sessions, creates nothing new", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '{"n":1}';
    captured.host.waitDelayForPrompt = (text) => (text.includes("slowcancel") ? 60_000 : 0);
    const first = await runWorkflow(captured, {
      description: "cancel-me",
      waitMsBeforeAsync: 10,
      script: JSON.stringify({
        steps: [
          { agent: { prompt: "slowcancel task", schema: { type: "object" } } },
          { agent: { prompt: "should-not-run task", schema: { type: "object" } } },
        ],
      }),
    });
    expect(first["status"]).toBe("running");
    const workflowId = String(first["workflowId"] ?? "");
    const child = String((first["sessions"] as string[])[0] ?? "");
    expect(child).not.toBe("");
    const statusTool = toolByName(captured.tools, "workflow_status").execute;
    const cancelled = parseJsonText(await statusTool({ workflowId, cancel: true }, wfCoordCtx)) as Record<
      string,
      unknown
    >;
    expect(cancelled["status"]).toBe("cancelled");
    expect(cancelled["cancelled"]).toBe(true);
    expect(interruptedSessions(captured)).toContain(child);
    // Settle: cleanup removed the child session and no further session was created.
    for (let attempt = 0; attempt < 50 && !captured.host.removedSessions.has(child); attempt += 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 20));
    }
    expect(captured.host.removedSessions.has(child)).toBe(true);
    const settled = parseJsonText(await statusTool({ workflowId }, wfCoordCtx)) as Record<string, unknown>;
    expect(settled["status"]).toBe("cancelled");
    expect(hostCreateArgs(captured)).toHaveLength(1);
    // Idempotent: cancelling a settled record returns it unchanged.
    const again = parseJsonText(await statusTool({ workflowId, cancel: true }, wfCoordCtx)) as Record<
      string,
      unknown
    >;
    expect(again["status"]).toBe("cancelled");
    expect(again["cancelled"]).toBe(false);
    expectError(await statusTool({ workflowId, cancel: "yes" }, wfCoordCtx));
  });

  test("#333 plugin unload cancels running workflows (interrupt+remove child) and clears process-local state", async () => {
    const captured = fakeContext({ withHostApi: true });
    const cleanup = plugin.setup(captured.ctx);
    captured.host.assistantForPrompt = () => '{"n":1}';
    captured.host.waitDelayForPrompt = (text) => (text.includes("slowunload") ? 60_000 : 0);
    const first = parseJsonText(
      await toolByName(captured.tools, "workflow_run").execute(
        {
          description: "unload-me",
          waitMsBeforeAsync: 10,
          script: JSON.stringify({
            steps: [{ agent: { prompt: "slowunload task", schema: { type: "object" } } }],
          }),
        },
        wfCoordCtx,
      ),
    ) as Record<string, unknown>;
    expect(first["status"]).toBe("running");
    const child = String((first["sessions"] as string[])[0] ?? "");
    expect(child).not.toBe("");
    const recordsBeforeCleanup = workflowRecordCountForTest();
    expect(recordsBeforeCleanup).toBeGreaterThanOrEqual(1);
    const notes = cleanup();
    expect(notes.join("\n")).toContain("cleanup: plugin unloaded");
    // Unload initiates cancellation asynchronously: poll for the interrupt+remove.
    for (let attempt = 0; attempt < 75 && !captured.host.removedSessions.has(child); attempt += 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 20));
    }
    expect(interruptedSessions(captured)).toContain(child);
    expect(captured.host.removedSessions.has(child)).toBe(true);
    // #997: cleanup releases only this setup's state; the count drops by
    // this setup's one workflow record without wiping other live setups.
    expect(workflowRecordCountForTest()).toBe(recordsBeforeCleanup - 1);
  });

  test("workflow_run validation: description/waitMs/cwd/unknown fields are ERROR content", async () => {
    const captured = wfSetup();
    const execute = toolByName(captured.tools, "workflow_run").execute;
    expectError(await execute({ script: "return 1;" }, wfCoordCtx));
    expectError(await execute({ description: "x", script: "return 1;", waitMsBeforeAsync: 10001 }, wfCoordCtx));
    expectError(await execute({ description: "x", script: "return 1;", waitMsBeforeAsync: 1.5 }, wfCoordCtx));
    const cwdError = expectError(
      await execute({ description: "x", script: "return 1;", cwd: "/definitely/not/a/dir" }, wfCoordCtx),
    );
    expect(cwdError).toContain("cwd");
    expectError(await execute({ description: "x", script: "return 1;", bogus: true }, wfCoordCtx));
  });

  test("share workspace: requires runId; with runId creates ephemeral member+workspace that are reaped after cleanup (#341)", async () => {
    const gitDir = makeGitProject();
    try {
      const deniedSetup = wfSetup({ projectDir: gitDir });
      deniedSetup.host.assistantForPrompt = () => '{"ok":true}';
      const denied = await runWorkflow(deniedSetup, {
        description: "share-no-run",
        script: JSON.stringify({
          steps: [{ agent: { prompt: "shareme", schema: { type: "object" }, opts: { workspace: "share" } } }],
        }),
      });
      expect(denied["status"]).toBe("failed");
      expect(errorOf(denied).message).toContain("requires runId");

      const captured = wfSetup({ projectDir: gitDir });
      captured.host.assistantForPrompt = () => '{"ok":true}';
      const handle = createRun(gitDir, { goal: "wf-share" });
      const out = await runWorkflow(captured, {
        description: "share",
        runId: handle.runId,
        script: JSON.stringify({
          steps: [{ agent: { prompt: "shareme", schema: { type: "object" }, opts: { workspace: "share" } } }],
        }),
      });
      expect(out["status"]).toBe("completed");
      const members = listMembers(handle.runDir);
      expect(members).toHaveLength(2);
      const member = members.find((entry) => /^wf-[0-9a-f]{8}-1$/.test(entry.name)) as (typeof members)[number];
      expect(member).toBeDefined();
      expect(member.name).toMatch(/^wf-[0-9a-f]{8}-1$/);
      expect(member.parentMember).toBe("coordinator");
      expect(member.workspace.mode).toBe("share");
      const wsPath = (hostCreateArgs(captured)[0]?.["location"] as Record<string, unknown>)?.["directory"] as string;
      expect(wsPath).toBeDefined();
      expect(hostCreateArgs(captured)[0]).toMatchObject({ location: { directory: wsPath } });
      expect(out["workspaces"]).toEqual([wsPath]);
      // #341: settle cleanup removed the session AND reaped the ephemeral
      // workspace (dir gone, path cleared, member marked killed); the
      // created path remains only as payload history.
      expect(captured.host.removedSessions.has(member.sessionID as string)).toBe(true);
      expect(existsSync(wsPath)).toBe(false);
      const reaped = listMembers(handle.runDir).find((entry) => entry.name === member.name);
      expect(reaped?.state).toBe("killed");
      expect(reaped?.workspace.path).toBeUndefined();
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("#341 workflow settle reaps ephemeral share/branch workspaces and kills the ephemeral member", async () => {
    const gitDir = makeGitProject();
    try {
      const captured = wfSetup({ projectDir: gitDir });
      captured.host.assistantForPrompt = () => '{"ok":true}';
      const handle = createRun(gitDir, { goal: "wf-reap" });
      const out = await runWorkflow(captured, {
        description: "share-reap",
        runId: handle.runId,
        script: JSON.stringify({
          steps: [
            { agent: { prompt: "shareme", schema: { type: "object" }, opts: { workspace: "share" } } },
            { agent: { prompt: "branchme", schema: { type: "object" }, opts: { workspace: "branch" } } },
          ],
        }),
      });
      expect(out["status"]).toBe("completed");
      const workspaces = (out["workspaces"] as string[]).slice().sort();
      expect(workspaces).toHaveLength(2);
      for (const wsPath of workspaces) {
        expect(existsSync(wsPath)).toBe(false);
      }
      const ephemeral = listMembers(handle.runDir).filter((entry) => entry.name.startsWith("wf-"));
      expect(ephemeral).toHaveLength(2);
      for (const member of ephemeral) {
        expect(member.state).toBe("killed");
        expect(member.workspace.path).toBeUndefined();
        expect(captured.host.removedSessions.has(member.sessionID as string)).toBe(true);
      }
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("#553 nested workflow_run via call_tool shares the outer max_agents budget and outer session tracking", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"ok"';

    // Positive leg: one nested child runs within the outer budget and the
    // outer record tracks that nested session (settle removes it from the
    // host).
    const leaf = JSON.stringify({
      steps: [{ agent: { prompt: "nested leaf", schema: { type: "string" } } }],
    });
    const singleOuter = JSON.stringify({
      steps: [
        {
          budget: {
            limits: { max_agents: 4 },
            steps: [{ call: ["workflow_run", { description: "inner-leaf", script: leaf }] }],
          },
        },
      ],
    });
    const oneOut = await runWorkflow(captured, { description: "outer-one", script: singleOuter });
    expect(hostCreateArgs(captured)).toHaveLength(1);
    const oneSessions = (oneOut["sessions"] as string[] | undefined) ?? [];
    expect(oneSessions).toHaveLength(1);
    expect(captured.host.removedSessions.has(oneSessions[0] as string)).toBe(true);

    // Attack leg: five nested workflows with 16 fan-out items each must not
    // escape the outer max_agents=4. Total creates across the call remain
    // bounded, and every session created is tracked on the outer record
    // and removed on settle.
    const createsBefore = hostCreateArgs(captured).length;
    const items = Array.from({ length: 16 }, (_, index) => `t${index}`);
    const childSpec = { steps: [{ agentMany: { items, prompt: "p", schema: { type: "string" } } }] };
    const callStep = { call: ["workflow_run", { description: "nested", script: JSON.stringify(childSpec) }] };
    const fanOuter = {
      steps: [
        {
          budget: {
            limits: { max_agents: 4 },
            steps: [callStep, callStep, callStep, callStep, callStep],
          },
        },
      ],
    };
    const fanOut = await runWorkflow(captured, { description: "outer-fan", script: JSON.stringify(fanOuter) });
    const fanCreated = hostCreateArgs(captured).length - createsBefore;
    // #1263: the parallel budget breach cancels the scope before reserved
    // siblings call host session.create; no nested session is created.
    expect(fanCreated).toBe(0);
    const fanOuterSessions = (fanOut["sessions"] as string[] | undefined) ?? [];
    expect(fanOuterSessions).toEqual([]);
  });

  test("#553 nested swarm_add via call_tool is bounded/accounted by the outer budget and cleaned on settle", async () => {
    const captured = wfSetup();
    captured.host.assistantForPrompt = () => '"ok"';
    const handle = createRun(projectDir, { goal: "issue553-swarmadd" });
    const outerSpec = {
      steps: [
        {
          budget: {
            limits: { max_agents: 4 },
            steps: [{ call: ["swarm_add", { runId: handle.runId, name: "crew", brief: "spawned via workflow", tasks: 16 }] }],
          },
        },
      ],
    };
    const out = await runWorkflow(captured, {
      description: "outer-swarm",
      script: JSON.stringify(outerSpec),
      runId: handle.runId,
    });
    const creates = hostCreateArgs(captured);
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.length).toBeLessThanOrEqual(4);
    const outerSessions = (out["sessions"] as string[] | undefined) ?? [];
    expect(outerSessions.length).toBe(creates.length);
    const memberSessions = listMembers(handle.runDir)
      .filter((member) => member.name !== "coordinator" && member.sessionID !== null)
      .map((member) => member.sessionID as string);
    expect(memberSessions.length).toBeLessThanOrEqual(4);
    for (const sessionID of outerSessions) {
      expect(captured.host.removedSessions.has(sessionID)).toBe(true);
      expect(captured.host.sessions.has(sessionID)).toBe(false);
    }
    expect(captured.host.sessions.size).toBe(0);
  });

  test("#553 outer workflow_status cancel interrupts and removes a nested workflow child", async () => {
    const captured = fakeContext({ withHostApi: true });
    const cleanup = plugin.setup(captured.ctx);
    try {
      captured.host.assistantForPrompt = () => '"ok"';
      captured.host.waitDelayForPrompt = (text) => (text.includes("slow-inner") ? 60_000 : 0);
      const inner = { steps: [{ agent: { prompt: "slow-inner task", schema: { type: "string" } } }] };
      const outer = { steps: [{ call: ["workflow_run", { description: "inner", script: JSON.stringify(inner) }] }] };
      const first = await runWorkflow(captured, {
        description: "outer-cancel",
        waitMsBeforeAsync: 10,
        script: JSON.stringify(outer),
      });
      expect(first["status"]).toBe("running");
      const workflowId = String(first["workflowId"] ?? "");
      expect(workflowId).not.toBe("");
      await waitUntil(
        () =>
          captured.host.calls.some(
            (call) =>
              call.api === "session" &&
              call.method === "prompt" &&
              String((call.arg as Record<string, unknown>)["text"] ?? "").includes("slow-inner"),
          ),
        "nested child prompt",
      );
      const childID = [...captured.host.sessions.keys()][0] ?? "";
      expect(childID).not.toBe("");
      await waitUntil(
        () =>
          captured.host.calls.some(
            (call) =>
              call.api === "session" &&
              call.method === "wait" &&
              String((call.arg as Record<string, unknown>)["sessionID"] ?? "") === childID,
          ),
        "nested child in-flight wait",
      );
      const cancelled = parseJsonText(
        await toolByName(captured.tools, "workflow_status").execute({ workflowId, cancel: true }, wfCoordCtx),
      ) as Record<string, unknown>;
      expect(cancelled["status"]).toBe("cancelled");
      expect(cancelled["cancelled"]).toBe(true);
      const cancelSessions = (cancelled["sessions"] as string[] | undefined) ?? [];
      expect(cancelSessions).toContain(childID);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !captured.host.removedSessions.has(childID)) {
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 10));
      }
      expect(interruptedSessions(captured)).toContain(childID);
      expect(captured.host.removedSessions.has(childID)).toBe(true);
      expect(captured.host.sessions.has(childID)).toBe(false);
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Tier 3E-A (§3.5/Q6/Q7): monitor_wait park loop, declared-allowance quota
// warnings, effort→variant resolution, board_post done-kind (#187 #212 #213
// #235 #245 #252). Real core temp store + the recording fake host seam above.
// These FAIL on the pre-3E-A plugin (no monitor_wait tool / effort / kind) —
// verified by stash-and-run against the pre-3E-A plugin source.
// ---------------------------------------------------------------------------

describe("Tier 3E-A: monitor_wait + quota + effort + done-kind (#187 #212 #213 #235 #245 #252)", () => {
  const monitorCtx = { agent: "monitor", sessionID: "ses_3ea_monitor" };
  const coordCtx3ea = { agent: "coordinator", sessionID: "ses_3ea_coord" };

  interface MonitorOutcome {
    outcome: string;
    reason?: string;
    seq?: number;
    report?: {
      stalled: boolean;
      cause?: string;
      waitingOn?: string[];
      citeSeqs: number[];
      sinceSeq: number | null;
      summary: string;
    };
  }

  function monitorSetup(): Captured {
    const captured = fakeContext({ withHostApi: true });
    plugin.setup(captured.ctx);
    return captured;
  }

  function parseMonitor(result: ToolResult): MonitorOutcome {
    return parseJsonText(result) as MonitorOutcome;
  }

  function sessionCalls(captured: Captured, method: string): Array<Record<string, unknown>> {
    return captured.host.calls
      .filter((call) => call.api === "session" && call.method === method)
      .map((call) => (call.arg ?? {}) as Record<string, unknown>);
  }

  function stallPosts(runDir: string): ReturnType<typeof readBoard> {
    return readBoard(runDir, 0).filter((message) => message.text.includes("[stall]"));
  }

  test("#344 hung working member does not mask stall: aged working receipts stall as hung; fresh working does not", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "issue344-hung" });
    const aged = "2020-01-01T00:00:00.000Z";
    addMember(handle.runDir, { name: "alice", sessionID: "ses_344_alice", agent: "worker" }, { now: aged });
    updateMember(handle.runDir, "alice", { state: "working" }, { now: aged });
    const wait = toolByName(captured.tools, "monitor_wait").execute;

    const hung = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(hung.outcome).toBe("alerted");
    expect(hung.report?.stalled).toBe(true);
    expect(hung.report?.cause).toBe("hung");
    expect(hung.report?.waitingOn).toEqual(["alice"]);

    // Fresh working member (receipt just now) still masks a stall honestly.
    const fresh = createRun(projectDir, { goal: "issue344-fresh" });
    addMember(fresh.runDir, { name: "bob", sessionID: "ses_344_bob", agent: "worker" });
    updateMember(fresh.runDir, "bob", { state: "working" });
    const alive = parseMonitor(await wait({ runId: fresh.runId, timeoutMs: 0 }, monitorCtx));
    expect(alive.outcome).toBe("timeout");
    expect(alive.report?.stalled).toBe(false);
  });

  test("#344 monitor writes error state on error outcome (producer); swarm_status derives stopped for idle working members", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "issue344-error" });
    addMember(handle.runDir, { name: "beta", sessionID: "ses_344_beta", agent: "worker" });
    updateMember(handle.runDir, "beta", { state: "working" });
    captured.host.getOutcome.set("ses_344_beta", "error");
    const wait = toolByName(captured.tools, "monitor_wait").execute;

    const first = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(first.outcome).toBe("timeout");
    expect(getMember(handle.runDir, "beta").state).toBe("error");

    const second = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(second.outcome).toBe("alerted");
    expect(second.report?.stalled).toBe(true);
    expect(second.report?.waitingOn).toContain("beta");

    // Derived status: registry working + host idle reads stopped, not working.
    captured.host.getOutcome.delete("ses_344_beta");
    updateMember(handle.runDir, "beta", { state: "working" });
    const status = resultText(
      await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx3ea),
    );
    const betaLine = status.split("\n").find((line) => line.startsWith("beta ")) ?? "";
    expect(betaLine).toContain("state=stopped");
  });

  test("monitor_wait schema + authority: monitor/coordinator only, timeoutMs integer in [0, 55000]", async () => {
    const captured = monitorSetup();
    const tool = toolByName(captured.tools, "monitor_wait");
    expect(tool.input.required).toEqual(["runId"]);
    const timeoutProp = tool.input.properties["timeoutMs"];
    expect(timeoutProp?.type).toBe("integer");
    expect(timeoutProp?.minimum).toBe(0);
    expect(timeoutProp?.maximum).toBe(55_000);

    const handle = createRun(projectDir, { goal: "tier3ea-auth" });
    addMember(handle.runDir, { name: "alice" });
    const wait = tool.execute;
    const workerDenied = expectError(await wait({ runId: handle.runId, timeoutMs: 0 }, { agent: "worker", sessionID: "ses_w" }));
    expect(workerDenied).toContain("monitor_wait denied");
    expectError(await wait({ runId: handle.runId, timeoutMs: 0 }));
    expectError(await wait({ runId: handle.runId, timeoutMs: 0 }, { agent: "narrator" }));
    for (const bad of [-1, 55_001, 1.5, "100"]) {
      expectError(await wait({ runId: handle.runId, timeoutMs: bad }, monitorCtx));
    }
    expectError(await wait({ runId: handle.runId, bogus: 1 }, monitorCtx));

    // Coordinator authority passes and the tick runs: alice is waiting on an
    // empty board, so the first slice alerts (idle stall).
    const ok = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, coordCtx3ea));
    expect(ok.outcome).toBe("alerted");
    expect(ok.report?.stalled).toBe(true);
    expect(ok.report?.cause).toBe("idle");
  });

  test("stall alert posts once, stays quiet, re-alerts after 3 ticks, caps at 3 per episode", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-stall" });
    addMember(handle.runDir, { name: "coord", role: "coordinator" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice do the task" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;

    const first = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(first.outcome).toBe("alerted");
    expect(first.seq).toBe(2);
    expect(first.report?.cause).toBe("unanswered-mention");
    expect(first.report?.waitingOn).toEqual(["alice"]);
    expect(first.report?.citeSeqs).toEqual([1]);
    const board = readBoard(handle.runDir, 0);
    expect(board[1]).toMatchObject({ from: "monitor" });
    expect(board[1]?.text.startsWith("@coordinator [stall] ")).toBe(true);
    expect(board[1]?.text).toContain("(waitingOn: alice)");
    expect(board[1]?.text).toContain("#1");

    // Immediate repeats are quiet (state Map): waiting-ticks, no new posts.
    for (let i = 0; i < 3; i += 1) {
      const quiet = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
      expect(quiet.outcome).toBe("timeout");
      expect(quiet.report?.stalled).toBe(true);
    }
    expect(stallPosts(handle.runDir)).toHaveLength(1);

    // Fourth subsequent slice: three-ticks re-alert (2nd alert).
    const second = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(second.outcome).toBe("alerted");
    expect(second.seq).toBe(3);
    expect(stallPosts(handle.runDir)).toHaveLength(2);

    // Three more waiting slices, then the 3rd (final) alert.
    for (let i = 0; i < 3; i += 1) {
      expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("timeout");
    }
    const third = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(third.outcome).toBe("alerted");
    expect(third.seq).toBe(4);
    expect(stallPosts(handle.runDir)).toHaveLength(3);

    // Cap reached: further slices stay quiet forever for this episode.
    for (let i = 0; i < 4; i += 1) {
      expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("timeout");
    }
    expect(stallPosts(handle.runDir)).toHaveLength(3);
  });

  test("#361: monitor state is keyed per caller session, not shared by runId across callers", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-per-caller" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice do the task" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    // Monitor caller alerts; its immediate repeat is quiet (own episode state).
    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("alerted");
    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("timeout");
    // A different caller session (coordinator) starts its own episode state:
    // pre-fix runId-keyed sharing made this call quiet against the monitor's counters.
    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, coordCtx3ea)).outcome).toBe("alerted");
    expect(stallPosts(handle.runDir)).toHaveLength(2);
    // And the monitor caller's own counters remain where it left them.
    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("timeout");
  });

  test("dormant done: coordinator [done] at the board head stops the tick with no alert post", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-done" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "alice", text: "@coordinator hi" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "[done] all shipped", kind: "done", mentions: ["coordinator"] });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(outcome.outcome).toBe("dormant");
    expect(outcome.reason).toBe("done");
    expect(readBoard(handle.runDir, 0)).toHaveLength(2);
  });

  test("dormant no-live-members: killed workers + a live monitor only", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-nolive" });
    addMember(handle.runDir, { name: "alice" });
    markMemberKilled(handle.runDir, "alice");
    // The trusted coordinator record is a live watcher too; killing it is
    // what leaves only the monitor live for this dormant path.
    markMemberKilled(handle.runDir, "coordinator");
    addMember(handle.runDir, { name: "mon", role: "monitor" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(outcome.outcome).toBe("dormant");
    expect(outcome.reason).toBe("no-live-members");
  });

  test("#603: a working member keeps the monitor active past 5 non-stalled slices (no quiet-ticks dormancy)", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-quiet" });
    addMember(handle.runDir, { name: "alice" });
    updateMember(handle.runDir, "alice", { state: "working" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    // Pre-fix: the fifth non-stalled slice returned {outcome:"dormant", reason:"quiet-ticks"}.
    for (let i = 0; i < 6; i += 1) {
      const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
      expect(outcome.outcome).toBe("timeout");
      expect(outcome.reason).toBeUndefined();
      expect(outcome.report?.stalled).toBe(false);
    }
  });

  test("#371/#603: receipt churn keeps an active working run from accumulating quiet ticks; later stall alerts", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "issue371" });
    addMember(handle.runDir, { name: "alice" });
    updateMember(handle.runDir, "alice", { state: "working" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    // Churn: a receipt-only updatedAt bump between every slice. The full
    // signature changes each slice and alice is working (#603): the active
    // run stays parked and never goes dormant.
    for (let i = 0; i < 6; i += 1) {
      const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
      expect(outcome.outcome).toBe("timeout");
      expect(outcome.reason).toBeUndefined();
      expect(outcome.report?.stalled).toBe(false);
      updateMember(handle.runDir, "alice", { state: "working", lastReadSeq: i + 1 });
      // Ensure the receipt bump lands on a new millisecond timestamp.
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    // Stable working signature across 5 more slices also stays active:
    // quiet ticks only count when nobody is working (#603).
    for (let i = 0; i < 5; i += 1) {
      const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
      expect(outcome.outcome).toBe("timeout");
      expect(outcome.reason).toBeUndefined();
      expect(outcome.report?.stalled).toBe(false);
    }
    // Then the run actually stalls (alice waiting on an unanswered mention):
    // the next tick still alerts.
    updateMember(handle.runDir, "alice", { state: "waiting" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice status?" });
    const alerted = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(alerted.outcome).toBe("alerted");
    expect(alerted.report?.stalled).toBe(true);
    expect(alerted.report?.cause).toBe("unanswered-mention");
    expect(alerted.report?.waitingOn).toEqual(["alice"]);
    expect(stallPosts(handle.runDir)).toHaveLength(1);
  });

  test("#370: legacy run without a coordinator record gets no synthesized watcher (head post does not mask; no epoch receipts)", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "issue370-legacy" });
    addMember(handle.runDir, { name: "alice" });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice do the task" });
    // Simulate a legacy run: strip the trusted coordinator registry record.
    const membersPath = join(handle.runDir, "members.json");
    const registry = JSON.parse(readFileSync(membersPath, "utf8")) as { members: Array<Record<string, unknown>> };
    writeFileSync(
      membersPath,
      JSON.stringify({ ...registry, members: registry.members.filter((m) => m["name"] !== "coordinator") }),
    );
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    // Pre-fix: synthesized coordinator read working-at-epoch (board head)
    // and the verdict was a false hung/masked result naming "coordinator".
    // Now: alice waiting with an unanswered mention stalls on her own
    // registry evidence; the coordinator is never a waitingOn entry.
    expect(outcome.outcome).toBe("alerted");
    expect(outcome.report?.cause).toBe("unanswered-mention");
    expect(outcome.report?.waitingOn).toEqual(["alice"]);
    expect(outcome.report?.summary).not.toContain("hung");
    // And the registry on disk still has no fabricated coordinator (#370).
    const after = JSON.parse(readFileSync(membersPath, "utf8")) as { members: Array<Record<string, unknown>> };
    expect(after.members.some((m) => m["name"] === "coordinator")).toBe(false);
  });

  test("timeoutMs budget: a working swarm parks to the deadline and returns timeout with a report", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-budget" });
    addMember(handle.runDir, { name: "alice" });
    updateMember(handle.runDir, "alice", { state: "working" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const t0 = Date.now();
    const outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 300 }, monitorCtx));
    const elapsed = Date.now() - t0;
    expect(outcome.outcome).toBe("timeout");
    expect(outcome.report?.stalled).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(3000);
  });

  test("slice poll-break: board+state change mid-slice re-evaluates and alerts within the same call", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-break" });
    addMember(handle.runDir, { name: "alice" });
    updateMember(handle.runDir, "alice", { state: "working" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const t0 = Date.now();
    const pending = wait({ runId: handle.runId, timeoutMs: 3000 }, monitorCtx);
    const timer = setTimeout(() => {
      updateMember(handle.runDir, "alice", { state: "waiting" });
      appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice wake task" });
    }, 120);
    const outcome = parseMonitor(await pending);
    clearTimeout(timer);
    expect(outcome.outcome).toBe("alerted");
    expect(outcome.seq).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(stallPosts(handle.runDir)).toHaveLength(1);
  });

  test("quota: cumulative cache-inclusive tokens reaching the DECLARED allowance warns once per allowance", async () => {
    const captured = monitorSetup();
    captured.host.tokensOverride = { input: 100, output: 50, reasoning: 0, cache: { read: 9999, write: 9999 } };
    const handle = createRun(projectDir, { goal: "tier3ea-quota" });
    addMember(handle.runDir, { name: "alice", sessionID: "ses_3ea_quota_alice", agent: "worker", quotaRemaining: 100 });
    updateMember(handle.runDir, "alice", { state: "working" });
    addMember(handle.runDir, { name: "bob", sessionID: "ses_3ea_quota_bob", agent: "worker", quotaRemaining: 100000 });
    updateMember(handle.runDir, "bob", { state: "working" });
    const wait = toolByName(captured.tools, "monitor_wait").execute;

    const first = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(first.outcome).toBe("timeout");
    const board = readBoard(handle.runDir, 0);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({
      from: "monitor",
      text: "@alice [quota] declared allowance 100 tokens reached (operator-declared; host quota unknown) #0",
    });

    const second = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    expect(second.outcome).toBe("timeout");
    expect(readBoard(handle.runDir, 0)).toHaveLength(1);
  });

  test("quota scan failures surface via loud signal instead of vanishing (#440), tick outcome unaffected", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-quota-fail" });
    addMember(handle.runDir, { name: "alice", sessionID: "ses_3ea_quota_fail", agent: "worker", quotaRemaining: 100 });
    updateMember(handle.runDir, "alice", { state: "working" });
    captured.host.getThrow.add("ses_3ea_quota_fail");
    const wait = toolByName(captured.tools, "monitor_wait").execute;
    const lines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    let outcome: MonitorOutcome;
    try {
      outcome = parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx));
    } finally {
      console.warn = originalWarn;
    }
    // Delivery semantics unchanged: the tick still completes; only the
    // previously-voided failure is now operator-visible.
    expect(outcome.outcome).toBe("timeout");
    expect(lines.join("\n")).toContain("[teamwork] WARN:");
    expect(lines.join("\n")).toContain("monitor quota/error scan");
    expect(lines.join("\n")).toContain("boom-get");
  });

  test("error outcome: a session ending in an error outcome posts one [error] notice", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-error" });
    addMember(handle.runDir, { name: "carol", sessionID: "ses_3ea_err_carol", agent: "worker" });
    updateMember(handle.runDir, "carol", { state: "working" });
    captured.host.getOutcome.set("ses_3ea_err_carol", "error");
    const wait = toolByName(captured.tools, "monitor_wait").execute;

    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("timeout");
    const board = readBoard(handle.runDir, 0);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ from: "monitor", text: "@carol [error] session outcome=error" });
    // #344: the scan also wrote carol's error state, so the next tick sees
    // an all-stalled watcher set and alerts — still exactly ONE [error] post.
    expect(getMember(handle.runDir, "carol").state).toBe("error");
    expect(parseMonitor(await wait({ runId: handle.runId, timeoutMs: 0 }, monitorCtx)).outcome).toBe("alerted");
    const after = readBoard(handle.runDir, 0);
    expect(after.filter((m) => m.text.includes("[error]"))).toHaveLength(1);
    expect(after).toHaveLength(2);
    expect(after[1]?.text).toContain("[stall]");
  });

  test("board_post kind done reaches core structured done end-to-end (#213); kind validation", async () => {
    const captured = fakeContext();
    plugin.setup(captured.ctx);
    expect(toolByName(captured.tools, "board_post").input.properties["kind"]?.enum).toEqual(["message", "done"]);
    const handle = createRun(projectDir, { goal: "tier3ea-donekind" });
    addMember(handle.runDir, { name: "alice" });
    const post = toolByName(captured.tools, "board_post").execute;
    const workerCtx = { agent: "worker" };

    const done = parseJsonText(
      await post({ runId: handle.runId, from: "alice", text: "brief complete", kind: "done" }, workerCtx),
    ) as Record<string, unknown>;
    expect(done).toMatchObject({ seq: 1, kind: "done", text: "[done] brief complete", mentions: ["coordinator"] });

    const donePrefixed = parseJsonText(
      await post({ runId: handle.runId, from: "alice", text: "[done] already prefixed", kind: "done" }, workerCtx),
    ) as Record<string, unknown>;
    expect(donePrefixed).toMatchObject({ seq: 2, kind: "done", text: "[done] already prefixed" });

    const plain = parseJsonText(
      await post({ runId: handle.runId, from: "alice", text: "plain note", kind: "message" }, workerCtx),
    ) as Record<string, unknown>;
    expect(plain).toMatchObject({ seq: 3, kind: "message", text: "plain note" });

    expectError(await post({ runId: handle.runId, from: "alice", text: "x", kind: "brief" }, workerCtx));
    expect(readBoard(handle.runDir, 0).map((message) => message.kind)).toEqual(["done", "done", "message"]);
  });

  test("effort on swarm_add: verified variant hits session.create + registry; miss/conflict/default/no-list/no-model errors (#235)", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-effort-add" });
    const add = toolByName(captured.tools, "swarm_add").execute;
    const muse = { id: "group/muse-x", providerID: "magpie" };

    const hit = parseJsonText(
      await add({ runId: handle.runId, name: "effhit", brief: "b", model: muse, effort: "low" }, coordCtx3ea),
    ) as { members: Array<Record<string, unknown>> };
    expect(hit.members[0]?.["name"]).toBe("effhit");
    expect(sessionCalls(captured, "create").at(-1)?.["model"]).toEqual({ ...muse, variant: "low" });
    expect(getMember(handle.runDir, "effhit").model).toEqual({ ...muse, variant: "low" });

    const createsBefore = sessionCalls(captured, "create").length;
    const miss = expectError(
      await add({ runId: handle.runId, name: "effmiss", brief: "b", model: muse, effort: "max" }, coordCtx3ea),
    );
    expect(miss).toContain("max");
    expect(miss).toContain("low,high");
    const conflict = expectError(
      await add(
        { runId: handle.runId, name: "effconf", brief: "b", model: { ...muse, variant: "high" }, effort: "low" },
        coordCtx3ea,
      ),
    );
    expect(conflict).toContain("effort conflict");
    expect(sessionCalls(captured, "create")).toHaveLength(createsBefore);
    expect(listMembers(handle.runDir).some((member) => member.name === "effmiss")).toBe(false);
    expect(listMembers(handle.runDir).some((member) => member.name === "effconf")).toBe(false);

    // No explicit model: the caller/coordinator session's model is the
    // resolution base (#330 — coordinator here runs the same muse model).
    captured.host.sessions.set("ses_3ea_coord", { id: "ses_3ea_coord", model: { ...muse } });
    const viaCaller = parseJsonText(
      await add({ runId: handle.runId, name: "effdef", brief: "b", effort: "high" }, coordCtx3ea),
    ) as { members: Array<Record<string, unknown>> };
    expect(viaCaller.members[0]?.["name"]).toBe("effdef");
    expect(sessionCalls(captured, "create").at(-1)?.["model"]).toEqual({ ...muse, variant: "high" });
    expect(getMember(handle.runDir, "effdef").model).toEqual({ ...muse, variant: "high" });

    // No caller session at all: ctx.model.default() is the fallback base.
    const viaDefault = parseJsonText(
      await add({ runId: handle.runId, name: "effdef2", brief: "b", effort: "high" }, { agent: "coordinator" }),
    ) as { members: Array<Record<string, unknown>> };
    expect(viaDefault.members[0]?.["name"]).toBe("effdef2");
    expect(sessionCalls(captured, "create").at(-1)?.["model"]).toEqual({ ...muse, variant: "high" });
    expect(getMember(handle.runDir, "effdef2").model).toEqual({ ...muse, variant: "high" });

    // No model list at all: explicit model + effort cannot be verified.
    const noList = monitorSetup();
    noList.ctx.model = undefined;
    const noListHandle = createRun(projectDir, { goal: "tier3ea-effort-nolist" });
    const unverifiable = expectError(
      await toolByName(noList.tools, "swarm_add").execute(
        { runId: noListHandle.runId, name: "effx", brief: "b", model: muse, effort: "low" },
        coordCtx3ea,
      ),
    );
    expect(unverifiable).toContain("cannot verify effort variant without model list");
    // ...and with no model either (and no caller session model resolvable
    // via session.get/context), there is nothing to resolve against.
    const noListSession = noList.ctx.session as Record<string, unknown> | undefined;
    if (noListSession !== undefined) delete noListSession["get"];
    const unresolvable = expectError(
      await toolByName(noList.tools, "swarm_add").execute(
        { runId: noListHandle.runId, name: "effy", brief: "b", effort: "low" },
        coordCtx3ea,
      ),
    );
    expect(unresolvable).toContain("without any resolvable model");
    expect(listMembers(noListHandle.runDir).map((entry) => entry.name)).toEqual(["coordinator"]);
  });

  test("effort on swarm_model: declared-model and default resolution, miss naming, model-still-required (#235)", async () => {
    const captured = monitorSetup();
    const handle = createRun(projectDir, { goal: "tier3ea-effort-model" });
    const muse = { id: "group/muse-x", providerID: "magpie" };
    const added = parseJsonText(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "alpha", brief: "b", model: muse },
        coordCtx3ea,
      ),
    ) as { members: Array<Record<string, unknown>> };
    const alphaSession = String(added.members[0]?.["sessionID"] ?? "");
    const modelTool = toolByName(captured.tools, "swarm_model").execute;

    // Effort-only against the target's declared model.
    const switched = parseJsonText(
      await modelTool({ runId: handle.runId, name: "alpha", effort: "low" }, coordCtx3ea),
    ) as Record<string, unknown>;
    expect(switched["switched"]).toBe("alpha");
    expect(switched["model"]).toEqual({ ...muse, variant: "low" });
    expect(sessionCalls(captured, "switchModel").at(-1)).toMatchObject({
      sessionID: alphaSession,
      model: { ...muse, variant: "low" },
    });
    expect(getMember(handle.runDir, "alpha").model).toEqual({ ...muse, variant: "low" });

    // Explicit model whose roster entry has no variants: effort miss names it.
    addMember(handle.runDir, { name: "gamma" });
    const miss = expectError(
      await modelTool(
        { runId: handle.runId, name: "gamma", model: { id: "plain-1", providerID: "acme" }, effort: "low" },
        coordCtx3ea,
      ),
    );
    expect(miss).toContain("low");
    expect(miss).toContain("available variants: none");
    expect(getMember(handle.runDir, "gamma").model).toBeNull();

    // Coordinator self-switch, effort-only: resolves via ctx.model.default().
    const self = parseJsonText(
      await modelTool({ runId: handle.runId, effort: "high" }, { agent: "coordinator", sessionID: "ses_3ea_self" }),
    ) as Record<string, unknown>;
    expect(self).toMatchObject({ switched: "coordinator-self", model: { ...muse, variant: "high" } });

    // Neither model nor effort is still an ERROR (unchanged pre-3E-A rule).
    const neither = expectError(await modelTool({ runId: handle.runId, name: "alpha" }, coordCtx3ea));
    expect(neither).toContain("model is required");
  });
});
