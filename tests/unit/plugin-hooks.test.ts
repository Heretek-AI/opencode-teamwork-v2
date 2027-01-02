// Consolidated plugin domain suite generated from chronological test shards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRun } from "../../src/core/index.ts";
import { type HookHandler, type PluginContext, type SetupCleanup, type ToolCallContext, type ToolDefinition, type ToolEditor, type ToolResult } from "../../src/plugin/index.ts";

const __ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "TEAMWORK_HOST_TIMEOUT_MS", "TEAMWORK_TRANSFORM_WATCHDOG_MS", "HOME"] as const;
type __EnvKey = (typeof __ENV_KEYS)[number];
type __EnvSnapshot = Record<__EnvKey, string | undefined>;
function __snapshotEnv(): __EnvSnapshot {
  const snapshot = {} as __EnvSnapshot;
  for (const key of __ENV_KEYS) snapshot[key] = process.env[key];
  return snapshot;
}
function __applyEnv(snapshot: __EnvSnapshot): void {
  for (const key of __ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const __originalEnv = __snapshotEnv();
const __sharedRoot = mkdtempSync(join(tmpdir(), "teamwork-plugin-hooks-"));
const __sharedXdg = join(__sharedRoot, "xdg-data");
const __sharedConfig = join(__sharedRoot, "xdg-config");
mkdirSync(__sharedXdg, { recursive: true });
mkdirSync(__sharedConfig, { recursive: true });
process.env["XDG_DATA_HOME"] = __sharedXdg;
process.env["XDG_CONFIG_HOME"] = __sharedConfig;
const __sharedEnv = __snapshotEnv();

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const core = await import("../../src/core/index.ts");

// Shared helpers used across suites in this domain file.
function asCtx(value: unknown): PluginContext {
  return value as PluginContext;
}

function syncTransform(fn: (editor: ToolEditor) => void): void {
  fn({ namespace: () => {}, add: () => {} });
}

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

function capturingLog(lines: string[]): { warn: (m: string) => void; info: (m: string) => void } {
  return {
    warn: (m: string) => {
      lines.push(m);
    },
    info: (m: string) => {
      lines.push(m);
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

describe("async hook registrar fallthrough (#653)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin,
// mirroring tests/unit/plugin.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-hooks-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-hooks-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

async function flushAsyncHooks(): Promise<void> {
  // Registrar promises settle on microtasks; a short timer flush (as in
  // the #653 repro) drains chained fall-through attempts deterministically.
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const syncTransform = (fn: (e: unknown) => void): void =>
  fn({ namespace: () => {}, add: () => {} });

describe("#653 async hook-registrar rejection falls through to fallback shapes", () => {
  test("(1) async-rejecting permission.hook falls through to generic ctx.hook('evaluate')", async () => {
    const genericCalls: string[] = [];
    const toolCalls: string[] = [];
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (name: string, _h: HookHandler) => {
          toolCalls.push(name);
        },
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => Promise.reject(new Error("perm registrar boom")),
      },
      hook: (name: string, _h: HookHandler) => {
        genericCalls.push(name);
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    await flushAsyncHooks();
    // Fallback attempted exactly once for permission; tool registered via
    // tool.hook first, so generic must NOT also receive execute.before.
    expect(genericCalls).toEqual(["evaluate"]);
    expect(toolCalls).toEqual(["execute.before", "execute.after"]);
    const notes = cleanup();
    expect(notes).toContain("hook registration failed (permission hook (evaluate)): perm registrar boom");
    expect(notes).toContain("registered: permission hook (evaluate)");
    expect(lines.join("\n")).toContain("hook registration failed (permission hook (evaluate)): perm registrar boom");
  });

  test("(2) async-ok first permission shape registers once with no fallback/double registration", async () => {
    const genericCalls: string[] = [];
    let permissionCalls = 0;
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _h: HookHandler) => {},
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => {
          permissionCalls += 1;
          return Promise.resolve();
        },
      },
      hook: (name: string, _h: HookHandler) => {
        genericCalls.push(name);
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    await flushAsyncHooks();
    expect(permissionCalls).toBe(1);
    expect(genericCalls).toEqual([]);
    const notes = cleanup();
    expect(notes).toContain("registered: permission hook (evaluate)");
    expect(notes.filter((note) => note.startsWith("hook registration failed"))).toEqual([]);
  });

  test("(3) sync-throw first permission shape still falls through (control)", async () => {
    const genericCalls: string[] = [];
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _h: HookHandler) => {},
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => {
          throw new Error("sync perm boom");
        },
      },
      hook: (name: string, _h: HookHandler) => {
        genericCalls.push(name);
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    await flushAsyncHooks();
    expect(genericCalls).toEqual(["evaluate"]);
    const notes = cleanup();
    expect(notes).toContain("hook registration failed (permission hook (evaluate)): sync perm boom");
    expect(notes).toContain("registered: permission hook (evaluate)");
  });

  test("(4) async-rejecting ALL shapes records failures, never throws, notes no registration", async () => {
    const genericCalls: string[] = [];
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        execute: {
          before: (_h: HookHandler) => Promise.reject(new Error("tool.execute.before boom")),
        },
        hook: (_name: string, _h: HookHandler) => Promise.reject(new Error("tool.hook boom")),
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => Promise.reject(new Error("perm registrar boom")),
      },
      hook: (name: string, _h: HookHandler) => {
        genericCalls.push(name);
        return Promise.reject(new Error(`generic ${name} boom`));
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    await flushAsyncHooks();
    // Every fallback shape was actually attempted after the prior rejection.
    expect(genericCalls).toContain("evaluate");
    expect(genericCalls).toContain("execute.before");
    const notes = cleanup();
    expect(notes).toContain("hook registration failed (permission hook (evaluate)): perm registrar boom");
    expect(notes).toContain("hook registration failed (permission hook (evaluate)): generic evaluate boom");
    expect(notes).toContain("hook registration failed (tool.execute.before hook): tool.execute.before boom");
    expect(notes).toContain("hook registration failed (tool hook (execute.before)): tool.hook boom");
    expect(notes.filter((note) => note.startsWith("registered:"))).toEqual([]);
    expect(lines.join("\n")).toContain("hook registration failed (permission hook (evaluate))");
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("hook registration logging and once-per-setup signals", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin,
// mirroring tests/unit/2026-12-23-p2-plugin-hooks.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-hooks-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-hooks-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

async function flushAsyncHooks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const syncTransform = (fn: (e: unknown) => void): void =>
  fn({ namespace: () => {}, add: () => {} });

function countContaining(lines: string[], needle: string): number {
  return lines.filter((line) => line.includes(needle)).length;
}

const PERMISSION_HOOK_LINE = "[teamwork] registered hook: permission hook (evaluate)";
const TOOL_HOOK_LINE = "[teamwork] registered hook: tool hook (execute.before)";
const TOOL_EXECUTE_BEFORE_LINE = "[teamwork] registered hook: tool.execute.before hook";
const TOOLS_LINE = "[teamwork] registered 26 tools";

describe("#653 positive hook-registration signal + once-per-setup tools signal", () => {
  test("(A1) sync-ok host logs both per-kind hook success lines exactly once", () => {
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _h: HookHandler) => {},
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => {},
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    // Sync success settles during setup: both lines are already present.
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, TOOL_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, TOOLS_LINE)).toBe(1);
    expect(lines.join("\n")).not.toContain("hook registration failed");
    cleanup();
  });

  test("(A1b) tool.execute.before shape mirrors its notes label in the hook line", () => {
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        execute: {
          before: (_h: HookHandler) => {},
        },
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => {},
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, TOOL_EXECUTE_BEFORE_LINE)).toBe(1);
    cleanup();
  });

  test("(A2) async-settle host logs hook lines only after fulfilment, none while pending", async () => {
    const lines: string[] = [];
    let resolvePermission: (() => void) | undefined;
    let resolveTool: (() => void) | undefined;
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (name: string, _h: HookHandler) =>
          new Promise<void>((resolve) => {
            if (name === "execute.before") resolveTool = resolve;
          }),
      },
      permission: {
        hook: (_name: string, _h: HookHandler) =>
          new Promise<void>((resolve) => {
            resolvePermission = resolve;
          }),
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    // While both registrars are pending: no success line for either kind.
    expect(countContaining(lines, "registered hook:")).toBe(0);
    if (!resolvePermission || !resolveTool) throw new Error("deferred registrars not captured");
    resolvePermission();
    resolveTool();
    await flushAsyncHooks();
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, TOOL_HOOK_LINE)).toBe(1);
    cleanup();
  });

  test("(A3) async-rejecting first permission shape still emits the line when the fallback registers", async () => {
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _h: HookHandler) => {},
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => Promise.reject(new Error("perm registrar boom")),
      },
      hook: (_name: string, _h: HookHandler) => Promise.resolve(),
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    // Pending at setup-end: the tool kind (sync) has its line, permission
    // does not yet (its first shape has not settled).
    expect(countContaining(lines, TOOL_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(0);
    await flushAsyncHooks();
    // Fallback fulfilment emits the success line exactly once, and the
    // first shape's failure is still loud.
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(1);
    expect(lines.join("\n")).toContain(
      "[teamwork] WARN: hook registration failed (permission hook (evaluate)): perm registrar boom",
    );
    cleanup();
  });

  test("(A4) all-rejecting permission kind emits no success line; failure note/WARN still present", async () => {
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _h: HookHandler) => Promise.resolve(),
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => Promise.reject(new Error("perm registrar boom")),
      },
      hook: (name: string, _h: HookHandler) => Promise.reject(new Error(`generic ${name} boom`)),
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    await flushAsyncHooks();
    // Rejected kind absent; the fulfilled tool kind still emits its line.
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(0);
    expect(countContaining(lines, TOOL_HOOK_LINE)).toBe(1);
    expect(lines.join("\n")).toContain(
      "[teamwork] WARN: hook registration failed (permission hook (evaluate)): perm registrar boom",
    );
    expect(lines.join("\n")).toContain(
      "[teamwork] WARN: hook registration failed (permission hook (evaluate)): generic evaluate boom",
    );
    const notes = cleanup();
    expect(notes).toContain("hook registration failed (permission hook (evaluate)): perm registrar boom");
    expect(notes).not.toContain("registered: permission hook (evaluate)");
  });

  test("(B) transform fired 3x emits the tools line exactly once per setup", () => {
    const lines: string[] = [];
    let fires = 0;
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (e: unknown) => void) => {
          for (let i = 0; i < 3; i += 1) {
            fires += 1;
            fn({ namespace: () => {}, add: () => {} });
          }
        },
        hook: (_name: string, _h: HookHandler) => {},
      },
      permission: {
        hook: (_name: string, _h: HookHandler) => {},
      },
      log: capturingLog(lines),
    };
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(asCtx(ctx));
    }).not.toThrow();
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(fires).toBe(3);
    expect(countContaining(lines, TOOLS_LINE)).toBe(1);
    // Hook lines are likewise once per kind despite the repeated fires.
    expect(countContaining(lines, PERMISSION_HOOK_LINE)).toBe(1);
    expect(countContaining(lines, TOOL_HOOK_LINE)).toBe(1);
    cleanup();
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("fail-closed hostile resources and inherit warnings (#664)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-664-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-664-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

/** Recording fake host seam for swarm_add (#664 model-inherit leg). */
interface HostControl {
  calls: Array<{ api: "session" | "model"; method: string; arg: unknown }>;
  sessions: Map<string, Record<string, unknown>>;
  getThrow: Set<string>;
  contextThrow: Set<string>;
}

// Session IDs are unique across the whole file/project: a host session may
// bind only one member record project-wide (#986).
let fakeSessionSeq = 0;

function newHostControl(): HostControl {
  return { calls: [], sessions: new Map(), getThrow: new Set(), contextThrow: new Set() };
}

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  const argRecord = (arg: unknown): Record<string, unknown> =>
    arg !== null && typeof arg === "object" && !Array.isArray(arg) ? (arg as Record<string, unknown>) : {};
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return argRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      fakeSessionSeq += 1;
      const id = `ses_p3_fake_${fakeSessionSeq}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"], location: input["location"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      return { id: `msg_${String(input["sessionID"] ?? "")}`, sessionID: input["sessionID"] };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.getThrow.has(sessionID)) throw new Error("boom-get");
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "coordinator",
        model: existing?.["model"] ?? { id: "coord-model", providerID: "coordprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.contextThrow.has(sessionID)) throw new Error("boom-context");
      return [{ role: "user", content: `context-${sessionID}` }];
    },
    interrupt: async (arg?: unknown) => {
      record("interrupt", arg);
      return { interrupted: true };
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
      return {};
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      host.sessions.delete(String(input["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("switchModel", arg);
      return {};
    },
  };
}

function fakeModelApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return { data: [{ id: "coord-model", providerID: "coordprov", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return { data: { id: "host-default", providerID: "hostprov" } };
    },
  };
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
  host: HostControl;
}

// Minimal fake-ctx mirroring tests/unit/plugin.test.ts: sync transform fire,
// editor.add captures tools, hooks recorded, recording host session/model API.
function fakeContext(host: HostControl): Captured {
  const tools: ToolDefinition[] = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const beforeHandlers: HookHandler[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        const editor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        };
        fn(editor);
      },
      hook: (name: string, handler: HookHandler) => {
        if (name !== "execute.before") throw new Error(`unexpected tool hook name: ${name}`);
        beforeHandlers.push(handler);
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
    session: fakeSessionApi(host),
    model: fakeModelApi(host),
  };
  return { ctx, tools, permissionHandlers, beforeHandlers, host };
}

/** Capture `console.warn` lines emitted while `fn` runs (loud-signal fallback channel; fake ctx has no log). */
async function captureWarnLinesAsync(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

function permissionHandler(captured: Captured): HookHandler {
  const handler = captured.permissionHandlers.get("evaluate");
  if (!handler) throw new Error("permission evaluate handler not registered");
  return handler;
}

function revokedProxy(): unknown {
  const rev = Proxy.revocable({}, {});
  rev.revoke();
  return rev.proxy;
}

describe("#664 permission.evaluate fails closed on hostile verifier resources", () => {
  test("verifier shell with revoked-proxy resources denies (never throws)", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const event: Record<string, unknown> = {
      agent: "verifier",
      action: "shell",
      resources: revokedProxy(),
      effect: "allow",
    };
    expect(() => handler(event)).not.toThrow();
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });

  test("verifier shell with a throwing resources getter denies (never throws)", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const event: Record<string, unknown> = { agent: "verifier", action: "shell", effect: "allow" };
    Object.defineProperty(event, "resources", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("resources getter boom");
      },
    });
    expect(() => handler(event)).not.toThrow();
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });

  test("verifier shell with non-iterable resources denies fail-closed (uninspectable command)", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const event: Record<string, unknown> = { agent: "verifier", action: "shell", resources: 42, effect: "allow" };
    expect(() => handler(event)).not.toThrow();
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });

  test("verifier shell resources array with a throwing element getter denies", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const resources: unknown[] = ["bun test"];
    Object.defineProperty(resources, "1", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("element getter boom");
      },
    });
    resources.length = 2;
    const event: Record<string, unknown> = { agent: "verifier", action: "shell", resources, effect: "allow" };
    expect(() => handler(event)).not.toThrow();
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });

  test("narrator shell with hostile resources still denies (read-only gate does not skip)", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const event: Record<string, unknown> = {
      agent: "narrator",
      action: "shell",
      resources: revokedProxy(),
      effect: "allow",
    };
    expect(() => handler(event)).not.toThrow();
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });

  test("genuinely allowed paths are preserved: verifier read + hostile resources, clean verifier shell, worker shell", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);

    const verifierRead: Record<string, unknown> = {
      agent: "verifier",
      action: "read",
      resources: revokedProxy(),
      effect: "allow",
    };
    expect(() => handler(verifierRead)).not.toThrow();
    expect(verifierRead["effect"]).toBe("allow");

    const verifierTest: Record<string, unknown> = {
      agent: "verifier",
      action: "shell",
      resources: ["bun test 2>&1"],
      effect: "allow",
    };
    handler(verifierTest);
    expect(verifierTest["effect"]).toBe("allow");

    const workerShell: Record<string, unknown> = {
      agent: "worker",
      action: "shell",
      resources: ["sed -i s/a/b/ src/x.ts"],
      effect: "allow",
    };
    handler(workerShell);
    expect(workerShell["effect"]).toBe("allow");
  });

  test("control: clean verifier in-place mutation still denies (existing gate intact)", () => {
    const captured = fakeContext(newHostControl());
    plugin.setup(captured.ctx);
    const handler = permissionHandler(captured);
    const event: Record<string, unknown> = {
      agent: "verifier",
      action: "shell",
      resources: ["sed -i s/a/b/ src/x.ts"],
      effect: "allow",
    };
    handler(event);
    expect(event["effect"]).toBe("deny");
    expect(event["denied"]).toBe(true);
  });
});

describe("#664 swarm_add model-inherit failure is loud, host-default fallback observable", () => {
  const coordCtx = { agent: "coordinator", sessionID: "ses_p3_coord" };

  function createCalls(host: HostControl): Array<Record<string, unknown>> {
    return host.calls
      .filter((call) => call.api === "session" && call.method === "create")
      .map((call) => (call.arg ?? {}) as Record<string, unknown>);
  }

  async function addMember(
    captured: Captured,
    runId: string,
    name: string,
  ): Promise<{ text: string; parsed: Record<string, unknown> }> {
    let text = "";
    const lines = await captureWarnLinesAsync(async () => {
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId, name, brief: `${name} brief` },
        coordCtx,
      );
      text = resultText(result);
    });
    expect(lines.join("\n")).toBeDefined();
    return { text, parsed: JSON.parse(text) as Record<string, unknown> };
  }

  // Drives swarm_add while capturing warns; returns the warn lines seen during execute only.
  async function addWithWarns(
    captured: Captured,
    runId: string,
    name: string,
  ): Promise<{ text: string; warns: string[] }> {
    let text = "";
    const warns = await captureWarnLinesAsync(async () => {
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId, name, brief: `${name} brief` },
        coordCtx,
      );
      text = resultText(result);
    });
    return { text, warns };
  }

  test("session.get + session.context throw: create proceeds on host default, WARN flags inherit failure", async () => {
    const host = newHostControl();
    const captured = fakeContext(host);
    plugin.setup(captured.ctx);
    const handle = createRun(projectDir, { goal: "p3-664-inherit-throws" });
    host.getThrow.add(coordCtx.sessionID);
    host.contextThrow.add(coordCtx.sessionID);

    const { text, warns } = await addWithWarns(captured, handle.runId, "newbie");

    // Creation proceeds (host-default fallback), it is not an ERROR refusal.
    expect(text.startsWith("ERROR:")).toBe(false);
    const creates = createCalls(host);
    expect(creates).toHaveLength(1);
    expect(creates[0]).not.toHaveProperty("model");
    const joined = warns.join("\n");
    expect(joined).toContain("[teamwork] WARN:");
    expect(joined).toContain("inherit");
    expect(joined).toContain("host default");
  });

  test("session.get throws (context has no model): create proceeds, WARN flags inherit failure", async () => {
    const host = newHostControl();
    const captured = fakeContext(host);
    plugin.setup(captured.ctx);
    const handle = createRun(projectDir, { goal: "p3-664-inherit-get-throws" });
    host.getThrow.add(coordCtx.sessionID);

    const { text, warns } = await addWithWarns(captured, handle.runId, "newbie");

    expect(text.startsWith("ERROR:")).toBe(false);
    const creates = createCalls(host);
    expect(creates).toHaveLength(1);
    expect(creates[0]).not.toHaveProperty("model");
    const joined = warns.join("\n");
    expect(joined).toContain("[teamwork] WARN:");
    expect(joined).toContain("inherit");
  });

  test("control: session.get succeeds — coordinator model inherited, no inherit WARN", async () => {
    const host = newHostControl();
    const captured = fakeContext(host);
    plugin.setup(captured.ctx);
    const handle = createRun(projectDir, { goal: "p3-664-inherit-ok" });
    host.sessions.set(coordCtx.sessionID, {
      id: coordCtx.sessionID,
      model: { id: "coord-model", providerID: "coordprov" },
    });

    const { text, warns } = await addWithWarns(captured, handle.runId, "newbie");

    expect(text.startsWith("ERROR:")).toBe(false);
    const creates = createCalls(host);
    expect(creates).toHaveLength(1);
    expect(creates[0]?.["model"]).toEqual({ id: "coord-model", providerID: "coordprov" });
    expect(warns.join("\n")).not.toContain("caller model inherit");
    // addMember helper is unused here; keep the JSON contract asserted explicitly.
    const parsed = JSON.parse(text) as { members: Array<Record<string, unknown>> };
    expect(parsed.members[0]?.["model"]).toEqual({ id: "coord-model", providerID: "coordprov" });
  });

  test("addMember helper sanity (control path through helper)", async () => {
    const host = newHostControl();
    const captured = fakeContext(host);
    plugin.setup(captured.ctx);
    const handle = createRun(projectDir, { goal: "p3-664-inherit-helper" });
    host.sessions.set(coordCtx.sessionID, {
      id: coordCtx.sessionID,
      model: { id: "coord-model", providerID: "coordprov" },
    });
    const { text } = await addMember(captured, handle.runId, "helper");
    expect(text.startsWith("ERROR:")).toBe(false);
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("shell mutation deny/allow matrix", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing the plugin
// (mirrors tests/unit/2026-12-25-p2-plugin-workflow-guard.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-shell-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-shell-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function evaluatePermission(event: Record<string, unknown>): string {
  let handler: HookHandler | undefined;
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => fn({ namespace: () => {}, add: () => {} }),
      execute: { before: () => {} },
    },
    permission: {
      hook: (name: unknown, h: unknown) => {
        if (name === "evaluate" && typeof h === "function") handler = h as HookHandler;
      },
    },
    log: { warn: () => {}, info: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  try {
    if (!handler) throw new Error("permission evaluate handler not registered");
    handler(event);
    return typeof event["effect"] === "string" ? event["effect"] : "";
  } finally {
    cleanup();
  }
}

function shellEffect(command: string, agent = "verifier", action = "shell"): string {
  return evaluatePermission({
    agent,
    action,
    resources: [command],
    effect: "allow",
  });
}

function shellResourcesEffect(resources: unknown, agent = "verifier", action = "shell"): string {
  return evaluatePermission({
    agent,
    action,
    resources,
    effect: "allow",
  });
}

function expectShellEffect(command: string, expected: "allow" | "deny"): void {
  expect(shellEffect(command), `verifier shell for ${JSON.stringify(command)}`).toBe(expected);
}

describe("#781 verifier shell mutation guard allows quoted/benign mutation text", () => {
  const allowCases: Array<[string, string]> = [
    ["quoted sed -i in bun test -t", 'bun test -t "sed -i fixture"'],
    ["quoted gofmt -w in grep pattern", 'grep -n "gofmt -w " src/plugin/index.ts'],
    ["quoted --fix in echo", 'echo "eslint --fix "'],
    ["quoted tee in echo", 'echo "tee out.txt"'],
    ["single-quoted sed --in-place in grep pattern", "grep -n 'sed --in-place' src/plugin/index.ts"],
    ["quoted clang-format -i in echo", 'echo "clang-format -i"'],
    ["quoted --fix in bun test -t", 'bun test -t "--fix"'],
    ["quoted tee traversal text in grep pattern", 'grep -n "tee /tmp/../repo/out" src/plugin/index.ts'],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }

  test("allows quoted sed -i text in a chained command", () => {
    expectShellEffect('grep -n "sed -i" file && bun test', "allow");
  });
});

describe("#792 verifier shell mutation guard denies quoted sed/perl in-place forms", () => {
  const denyCases: Array<[string, string]> = [
    ["control: unquoted sed -i", "sed -i s/a/b/ x.ts"],
    ["sed -i''", "sed -i'' s/a/b/ x.ts"],
    ['sed -i""', 'sed -i"" s/a/b/ x.ts'],
    ["sed -i'' -e", "sed -i'' -e 's/a/b/' x.ts"],
    ["control: unquoted perl -pi -e", "perl -pi -e s/a/b/ x.ts"],
    ["perl -i'' -pe", "perl -i'' -pe s/a/b/ x.ts"],
    ['perl -i"" -pe', 'perl -i"" -pe s/a/b/ x.ts'],
    ["perl -pi'' -e", "perl -pi'' -e s/a/b/ x.ts"],
    ["single-quoted -i", "sed '-i' s/a/b/ x.ts"],
    ["double-quoted -i", 'sed "-i" s/a/b/ x.ts'],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("denies quoted sed -i'' in a chained command", () => {
    expectShellEffect("bun test && sed -i'' s/a/b/ x.ts", "deny");
  });
});

describe("verifier shell mutation guard preservation controls", () => {
  test("denies existing GNU --in-place and sed/perl in-place forms", () => {
    for (const command of [
      "sed --in-place s/a/b/ src/x.ts",
      "sed --in-place=.bak s/a/b/ src/x.ts",
      "sed -e s/a/b/ --in-place src/x.ts",
      "sed --in-place='' s/a/b/ src/x.ts",
      "perl -i -pe s/a/b/ src/x.ts",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("denies existing redirection and tee writes to worktree files", () => {
    for (const command of [
      "bun test >| src/x.ts",
      "bun test >& src/x.ts",
      "bun test >&src/x.ts",
      "bun test > /tmp/../repo/src/x.ts",
      "bun test | tee /tmp/../repo/src/x.ts",
      "printf ok > result.txt",
      'printf ok > "result.txt"',
      "bun test 2>&1 | tee out.txt",
      "bun test | tee out.txt",
      "bun test >> results.txt",
      "bun test > results.txt",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("reads the value of gofmt's write flag (#1436)", () => {
    for (const command of ["gofmt -w=false ./...", "gofmt --w=0 -l .", "gofmt -w -w=false ."]) {
      expectShellEffect(command, "allow");
    }
    for (const command of ["gofmt -w=true .", "gofmt -w=false -w .", "gofmt -w= .", "gofmt -w=$X .", "gofmt -w sample.go -w=false"]) {
      expectShellEffect(command, "deny");
    }
  });

  test("denies existing formatter write flags", () => {
    for (const command of [
      "gofmt -w ./...",
      "clang-format -i src/x.ts",
      "prettier --write src/",
      "eslint --fix src/",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("allows existing benign shell and /tmp redirection forms", () => {
    for (const command of [
      "bun test",
      "bun test 2>&1",
      "bun test >&2",
      "bun test 2>&-",
      "bun test > /tmp/out.txt",
      "bun test > /dev/null",
      "bun test | tee /tmp/out.txt",
      "grep -n '=>' src/plugin/index.ts",
      'grep -n "a > b" src/plugin/index.ts',
      "echo a \\> b",
      "cp src/a.ts /tmp/a.ts",
    ]) {
      expectShellEffect(command, "allow");
    }
  });

  test("non-verifier shell mutations stay allowed and verifier read actions stay allowed", () => {
    expect(shellEffect("sed -i s/a/b/ src/x.ts", "worker")).toBe("allow");
    expect(shellEffect("sed -i s/a/b/ src/x.ts", "verifier", "read")).toBe("allow");
  });
});

describe("verifier shell mutation guard parses command substitutions", () => {
  const denyCases: Array<[string, string]> = [
    ["double-quoted $(...) running sed -i", 'echo "$(sed -i s/a/b/ x.ts)"'],
    ["backtick running sed -i", "echo `sed -i s/a/b/ x.ts`"],
    ["assignment $(...) running sed -i", 'x="$(sed -i s/a/b/ x.ts)"'],
    ["$(...) running tee", 'echo "$(tee out.txt)"'],
    ["$(...) running prettier --write", 'echo "$(prettier --write src/x.ts)"'],
    ["bash -c with $(...) running sed -i", `bash -c 'echo "$(sed -i s/a/b/ x.ts)"'`],
    ["nested $(...) running sed -i", 'echo "$(echo "$(sed -i s/a/b/ x.ts)")"'],
    ["unterminated $(...) stays total and denies sed -i", 'echo "$(sed -i s/a/b/ x.ts"'],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  const allowCases: Array<[string, string]> = [
    ["single-quoted $(...) literal", "echo '$(sed -i s/a/b/ x.ts)'"],
    ["escaped $(...) in double quotes literal", 'echo "\\$(sed -i s/a/b/ x.ts)"'],
    ["escaped backtick in double quotes literal", 'echo "\\`sed -i s/a/b/ x.ts\\`"'],
    ["benign $(git status --porcelain)", 'echo "$(git status --porcelain)"'],
    ["unterminated benign $(...) stays total", 'echo "$(bun test"'],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }
});

describe("verifier shell mutation guard unwraps wrappers and control constructs", () => {
  const denyCases: Array<[string, string]> = [
    ["sudo prefix", "sudo sed -i s/a/b/ x.ts"],
    ["sudo -u value option", "sudo -u root sed -i s/a/b/ x.ts"],
    ["nice -n prefix", "nice -n 10 sed -i s/a/b/ x.ts"],
    ["nice --adjustment= form", "nice --adjustment=10 sed -i s/a/b/ x.ts"],
    ["timeout duration prefix", "timeout 5 sed -i s/a/b/ x.ts"],
    ["timeout -s value option", "timeout -s KILL 5 sed -i s/a/b/ x.ts"],
    ["stdbuf -oL prefix", "stdbuf -oL sed -i s/a/b/ x.ts"],
    ["find -exec ... +", "find . -exec sed -i s/a/b/ x.ts {} +"],
    ["find -exec ... semicolon", "find . -exec sed -i s/a/b/ x.ts {} \\;"],
    ["find -execdir ... semicolon", "find . -execdir sed -i s/a/b/ x.ts {} \\;"],
    ["xargs sed -i", "echo foo | xargs sed -i s/a/b/ x.ts"],
    ["xargs -I value option", "xargs -I {} sed -i s/a/b/ x.ts"],
    ["watch wrapped command", "watch -n 2 sed -i s/a/b/ x.ts"],
    ["busybox applet", "busybox sed -i s/a/b/ x.ts"],
    ["setsid prefix", "setsid sed -i s/a/b/ x.ts"],
    ["ionice prefix", "ionice -c 2 sed -i s/a/b/ x.ts"],
    ["if/then construct", "if true; then sed -i s/a/b/ x.ts; fi"],
    ["function with parentheses", "f() { sed -i s/a/b/ x.ts; }; f"],
    ["function keyword declaration", "function f { sed -i s/a/b/ x.ts; }"],
    ["brace group", "{ sed -i s/a/b/ x.ts; }"],
    ["negation prefix", "! sed -i s/a/b/ x.ts"],
    ["sudo tee", "sudo tee out.txt"],
    ["xargs tee", "echo foo | xargs tee out.txt"],
    ["find -exec tee", "find . -exec tee out.txt \\;"],
    ["sudo prettier --write", "sudo prettier --write src/"],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  const allowCases: Array<[string, string]> = [
    ["find -exec grep quoted sed -i text", 'find . -exec grep "sed -i" {} \\;'],
    ["if/then bun test", "if true; then bun test; fi"],
    ["benign $(git status --porcelain)", 'echo "$(git status --porcelain)"'],
    ["sudo bun test", "sudo bun test"],
    ["timeout bun test", "timeout 5 bun test"],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }
});

// OpenCode 2.6.7 lists the simple commands of a line, e.g. `a && b | c` as ["a", "b", "c"], never the words of one.
describe("verifier shell mutation guard reads each resource as one command", () => {
  test("denies sed -i among other commands", () => {
    expect(shellResourcesEffect(["git status", "sed -i s/a/b/ x.ts"])).toBe("deny");
  });

  test("allows a multi-line script next to other commands", () => {
    const script = "bun -e '\nconst checks=[[\"even=6\", (n)=>n>1]];\nfor(const [name,ok] of checks) console.log((ok(2)?\"PASS \":\"FAIL \")+name);\nconsole.log(`${checks.length} checks`);\n' 2>&1";
    expect(shellResourcesEffect([script])).toBe("allow");
    expect(shellResourcesEffect([script, "echo EXIT:$?", "git status --porcelain"])).toBe("allow");
  });

  test("denies a shell that gets its script from a pipe, which arrives without the pipe", () => {
    expect(shellResourcesEffect(["echo 'sed -i s/a/b/ x.ts'", "sh"])).toBe("deny");
    expect(shellResourcesEffect(["cat fix.txt", "/bin/bash -s"])).toBe("deny");
    expect(shellResourcesEffect(["echo ok", "bash run-tests.sh"])).toBe("allow");
  });

  test("knows a variable that an earlier command set", () => {
    expect(shellResourcesEffect(["CMD='sed -i s/a/b/ x.ts'", "eval \"$CMD\""])).toBe("deny");
  });

  test("denies a mutation in one of several resource parts", () => {
    expect(shellResourcesEffect(["bun test", "eslint --fix src/"])).toBe("deny");
  });

  test("allows several harmless commands", () => {
    expect(shellResourcesEffect(["bun test 2>&1", "tail -3"])).toBe("allow");
  });
});

describe("verifier shell mutation guard parses arithmetic expansions", () => {
  const allowCases: Array<[string, string]> = [
    ["double-quoted arithmetic greater-than comparison", 'echo "$((1 > 2))"'],
    ["unquoted arithmetic with spaces", "echo $((1 + 2))"],
    ["unquoted arithmetic less-than comparison", "echo $((1 < 2))"],
    ["nested arithmetic parentheses", 'echo "$(( 1 + (2 * 3) ))"'],
    ["arithmetic inside double-quoted parameter expansion", 'echo "${x:-$((1 > 2))}"'],
    ["nested arithmetic expansion", 'echo "$((1 + $((2 > 1))))"'],
    ["arithmetic shift operators stay in the word", 'echo "$((1 >> 2 << 3))"'],
    ["arithmetic as a printf argument", "printf '%s' $((1 > 2))"],
    ["arithmetic followed by a second command", 'echo $((1 + 2)); echo "$((3 > 4))"'],
    ["benign command substitution inside arithmetic", 'echo "$(( $(git status --porcelain) ))"'],
    ["escaped dollar in arithmetic stays literal", 'echo "$(( \\$(sed -i s/a/b/ x.ts) ))"'],
    ["escaped backtick in arithmetic stays literal", 'echo "$(( \\`sed -i s/a/b/ x.ts\\` ))"'],
    ["escaped arithmetic paren stays literal", 'echo "$(( 1 \\) > 2 ))"'],
    ["arithmetic comparison with an allowed /tmp redirect", 'echo "$((1 > 2))" > /tmp/out.txt'],
    ["unterminated arithmetic stays total", 'echo "$((1 > 2"'],
    ["unterminated unquoted arithmetic stays total", "echo $((1 > 2"],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }

  const denyCases: Array<[string, string]> = [
    [
      "single-quoted substitution text inside arithmetic is not literal in Bash",
      "echo \"$(( 'x$(sed -i s/a/b/ x.ts)' == 'y' ))\"",
    ],
    ["double-quoted arithmetic embedded substitution", 'echo "$(( $(sed -i s/a/b/ x.ts) ))"'],
    ["backtick substitution inside arithmetic", 'echo "$(( `sed -i s/a/b/ x.ts` ))"'],
    ["unquoted arithmetic embedded substitution", "echo $(( $(sed -i s/a/b/ x.ts) ))"],
    [
      "nested command substitution inside arithmetic",
      'echo "$(( 1 + $(echo $(sed -i s/a/b/ x.ts)) ))"',
    ],
    [
      "embedded formatter write inside arithmetic",
      'echo "$(( $(prettier --write src/x.ts) ))"',
    ],
    [
      "unterminated arithmetic embedded mutation substitution",
      'echo "$(( $(sed -i s/a/b/ x.ts"',
    ],
    [
      "double-escaped dollar substitution inside arithmetic",
      'echo "$(( \\\\$(sed -i s/a/b/ x.ts) ))"',
    ],
    [
      "double-quoted substitution inside arithmetic",
      'echo "$(( "x$(sed -i s/a/b/ x.ts)" == "y" ))"',
    ],
    [
      "arithmetic embedded mutation with real file redirect",
      'echo "$(( $(sed -i s/a/b/ x.ts) ))" > out.txt',
    ],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("deeply nested arithmetic expansions stay total and allow benign compares", () => {
    const depth = 200;
    const nested = 'echo "' + "$((".repeat(depth) + "1 > 2" + "))".repeat(depth) + '"';
    expectShellEffect(nested, "allow");
    const embedded =
      'echo "' + "$((".repeat(depth) + "$(sed -i s/a/b/ x.ts)" + "))".repeat(depth) + '"';
    expectShellEffect(embedded, "deny");
  });

  test("deeply nested command substitutions inside arithmetic stay total", () => {
    const depth = 80;
    const command = "echo $(( " + "$(".repeat(depth) + "git status" + ")".repeat(depth) + " ))";
    expect(["allow", "deny"]).toContain(shellEffect(command));
  });
});

describe("verifier shell mutation guard handles wrapper value options", () => {
  const denyCases: Array<[string, string]> = [
    ["env --argv0 spaced sed", "env --argv0 foo sed -i s/a/b/ x.ts"],
    ["env -a spaced sed", "env -a foo sed -i s/a/b/ x.ts"],
    ["env --env0-from spaced sed", "env --env0-from file sed -i s/a/b/ x.ts"],
    ["env --argv0=form sed", "env --argv0=foo sed -i s/a/b/ x.ts"],
    ["env -a attached sed", "env -afoo sed -i s/a/b/ x.ts"],
    ["env --env0-from=form sed", "env --env0-from=file sed -i s/a/b/ x.ts"],
    ["env -u spaced sed", "env -u FOO sed -i s/a/b/ x.ts"],
    ["env -u attached sed", "env -uFOO sed -i s/a/b/ x.ts"],
    ["env --unset spaced sed", "env --unset FOO sed -i s/a/b/ x.ts"],
    ["env --unset=form sed", "env --unset=FOO sed -i s/a/b/ x.ts"],
    ["env -C spaced sed", "env -C /tmp sed -i s/a/b/ x.ts"],
    ["env -C attached sed", "env -C/tmp sed -i s/a/b/ x.ts"],
    ["env --chdir spaced sed", "env --chdir /tmp sed -i s/a/b/ x.ts"],
    ["env short cluster -ia sed", "env -ia foo sed -i s/a/b/ x.ts"],
    ["env -S attached split string", "env -S'sed -i s/a/b/ x.ts'"],
    ["npx --cache spaced prettier", "npx --cache /tmp prettier --write src/"],
    ["npx --cache=form prettier", "npx --cache=/tmp prettier --write src/"],
    ["npx --registry spaced prettier", "npx --registry http://127.0.0.1:9 prettier --write src/"],
    ["npx --shell spaced prettier", "npx --shell /bin/sh prettier --write src/"],
    ["npx -p attached prettier", "npx -pfoo prettier --write src/"],
    ["npx -p spaced prettier", "npx -p foo prettier --write src/"],
    ["npx --call spaced script", "npx --call 'sed -i s/a/b/ x.ts'"],
    ["npx -c attached script", "npx -c'sed -i s/a/b/ x.ts'"],
    [
      "npm --registry spaced exec --call",
      "npm --registry http://127.0.0.1:9 exec --call 'sed -i s/a/b/ x.ts'",
    ],
    ["npm --cache spaced exec --call", "npm --cache /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --cache=form exec --call", "npm --cache=/tmp exec --call 'sed -i s/a/b/ x.ts'"],
    [
      "npm exec --registry spaced --call",
      "npm exec --registry http://127.0.0.1:9 --call 'sed -i s/a/b/ x.ts'",
    ],
    ["npm -C spaced exec --call", "npm -C /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm -C attached exec --call", "npm -C/tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --prefix spaced exec --call", "npm --prefix /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --yes false exec --call", "npm --yes false exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --color always exec --call", "npm --color always exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --browser value exec --call", "npm --browser firefox exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --call script before exec", "npm --call 'sed -i s/a/b/ x.ts' exec"],
    ["npm exec --cache spaced sed", "npm exec --cache /tmp sed -i s/a/b/ x.ts"],
    ["pnpm --reporter spaced exec sed", "pnpm --reporter silent exec sed -i s/a/b/ x.ts"],
    ["pnpm --reporter=form exec sed", "pnpm --reporter=silent exec sed -i s/a/b/ x.ts"],
    ["pnpm --cache-dir spaced exec sed", "pnpm --cache-dir /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm --store-dir spaced exec sed", "pnpm --store-dir /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -C spaced exec sed", "pnpm -C /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -C attached exec sed", "pnpm -C/tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -F spaced exec sed", "pnpm -F pkg exec sed -i s/a/b/ x.ts"],
    ["pnpm --reporter after exec sed", "pnpm exec --reporter silent sed -i s/a/b/ x.ts"],
    ["pnpm exec --shell-mode sed", "pnpm exec --shell-mode sed -i s/a/b/ x.ts"],
    ["pnpm exec -c shell-mode sed", "pnpm exec -c sed -i s/a/b/ x.ts"],
    ["pnpm exec -c quoted shell script", 'pnpm exec -c "sed -i s/a/b/ x.ts"'],
    ["pnpm exec --shell-mode quoted shell script", 'pnpm exec --shell-mode "sed -i s/a/b/ x.ts"'],
    ["pnpm dlx -c quoted shell script", 'pnpm dlx -c "sed -i s/a/b/ x.ts"'],
    [
      "pnpm --config.registry=form exec sed",
      "pnpm --config.registry=http://127.0.0.1:9 exec sed -i s/a/b/ x.ts",
    ],
    [
      "pnpm --config.registry spaced exec sed",
      "pnpm --config.registry http://127.0.0.1:9 exec sed -i s/a/b/ x.ts",
    ],
    [
      "pnpm --reporter spaced exec separator sed",
      "pnpm --reporter silent exec -- sed -i s/a/b/ x.ts",
    ],
    ["yarn --network-timeout spaced prettier", "yarn --network-timeout 10 prettier --write src/"],
    ["yarn --network-timeout=form prettier", "yarn --network-timeout=10 prettier --write src/"],
    ["yarn --cache-folder spaced prettier", "yarn --cache-folder /tmp prettier --write src/"],
    ["yarn --registry spaced prettier", "yarn --registry http://127.0.0.1:9 prettier --write src/"],
    ["yarn --cwd spaced prettier", "yarn --cwd /tmp prettier --write src/"],
    ["yarn -C spaced prettier", "yarn -C /tmp prettier --write src/"],
    ["bun --cwd spaced x prettier", "bun --cwd /tmp x prettier --write src/"],
    ["bun --cwd=form x prettier", "bun --cwd=/tmp x prettier --write src/"],
    ["bun --env-file spaced x prettier", "bun --env-file .env x prettier --write src/"],
    ["bun --env-file=form x prettier", "bun --env-file=.env x prettier --write src/"],
    ["bun --config spaced x prettier", "bun --config cfg.json x prettier --write src/"],
    ["bun -c spaced x prettier", "bun -c cfg.json x prettier --write src/"],
    ["bun -c attached x prettier", "bun -ccfg.json x prettier --write src/"],
    ["bun --preload spaced x prettier", "bun --preload ./x.ts x prettier --write src/"],
    ["bun -r spaced x prettier", "bun -r ./x.ts x prettier --write src/"],
    ["bun -r attached x prettier", "bun -r./x.ts x prettier --write src/"],
    ["bun exec script mutation", 'bun exec "sed -i s/a/b/ x.ts"'],
    ["bunx --cwd spaced prettier", "bunx --cwd /tmp prettier --write src/"],
    ["bunx --env-file spaced prettier", "bunx --env-file .env prettier --write src/"],
    ["sudo --user spaced sed", "sudo --user root sed -i s/a/b/ x.ts"],
    ["timeout --signal spaced sed", "timeout --signal KILL 5 sed -i s/a/b/ x.ts"],
    ["stdbuf --output spaced sed", "stdbuf --output L sed -i s/a/b/ x.ts"],
    ["watch --interval spaced sed", "watch --interval 2 sed -i s/a/b/ x.ts"],
    ["watch --shotsdir spaced sed", "watch --shotsdir /tmp sed -i s/a/b/ x.ts"],
    ["xargs --max-args spaced sed", "xargs --max-args 1 sed -i s/a/b/ x.ts"],
    ["xargs --process-slot-var spaced sed", "xargs --process-slot-var X sed -i s/a/b/ x.ts"],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("boolean wrapper options never consume the following command", () => {
    for (const command of [
      "npx --yes prettier --write src/",
      "npx -y prettier --write src/",
      "npx --no-install prettier --write src/",
      "npx --workspaces prettier --write src/",
      "npm --yes exec --call 'sed -i s/a/b/ x.ts'",
      "npm -y exec --call 'sed -i s/a/b/ x.ts'",
      "pnpm --yes exec sed -i s/a/b/ x.ts",
      "pnpm -y exec sed -i s/a/b/ x.ts",
      "yarn --silent prettier --write src/",
      "yarn --offline prettier --write src/",
      "bun --silent x prettier --write src/",
      "bun --bun x prettier --write src/",
      "bun -i x prettier --write src/",
      "bunx --silent prettier --write src/",
      "env -i sed -i s/a/b/ x.ts",
      "env --ignore-environment sed -i s/a/b/ x.ts",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("allows benign wrapped commands after value and boolean options", () => {
    for (const command of [
      "env -i bun test",
      "env --ignore-environment bun test",
      "npx --yes bun test",
      "npm --yes test",
      "npm --cache /tmp test",
      "pnpm --reporter silent test",
      "pnpm --cache-dir /tmp test",
      "yarn --network-timeout 10 test",
      "bun --cwd /tmp test",
      "bun --env-file .env run build",
      "bun --cwd /tmp exec bun test",
      "bunx --cwd /tmp bun test",
      'pnpm exec -c "echo hi"',
      'pnpm exec --shell-mode "bun test"',
      'pnpm dlx -c "bun test"',
      "sudo --user root bun test",
      "watch --shotsdir /tmp bun test",
    ]) {
      expectShellEffect(command, "allow");
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("hook dispose, fail-closed getters, shell guards (#819-#828/#878)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Wave P2 regression suite for #819, #820, #821, #822, #828, #878.
// Isolate XDG store/config before importing the plugin (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p2-hooks-shell-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p2-hooks-shell-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-1226-p2-hooks-shell-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function flushAsyncHooks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function setupPermissionCapture(projectDir: string): {
  handler: HookHandler;
  cleanup: SetupCleanup;
} {
  let captured: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: syncTransform,
      execute: { before: () => {} },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") captured = handler;
      },
    },
  };
  let cleanup: SetupCleanup | undefined;
  captureWarnLines(() => {
    cleanup = plugin.setup(asCtx(ctx));
  });
  if (captured === undefined) throw new Error("permission evaluate handler not captured");
  if (cleanup === undefined) throw new Error("setup returned no cleanup");
  return { handler: captured, cleanup };
}

function setupBothHookCapture(projectDir: string): {
  permission: HookHandler;
  toolBefore: HookHandler;
  cleanup: SetupCleanup;
} {
  let permission: HookHandler | undefined;
  let toolBefore: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: syncTransform,
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") toolBefore = handler;
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") permission = handler;
      },
    },
  };
  let cleanup: SetupCleanup | undefined;
  captureWarnLines(() => {
    cleanup = plugin.setup(asCtx(ctx));
  });
  if (permission === undefined) throw new Error("permission evaluate handler not captured");
  if (toolBefore === undefined) throw new Error("tool execute.before handler not captured");
  if (cleanup === undefined) throw new Error("setup returned no cleanup");
  return { permission, toolBefore, cleanup };
}

describe("#819 registerHooks retains async dispose registrations and ignores post-cleanup fallout", () => {
  test("retains/invokes tool hook dispose at cleanup and suppresses fallback + notes after cleanup", async () => {
    const projectDir = freshDir("819-reject");
    let permissionDisposeCalls = 0;
    let toolDisposeCalls = 0;
    let transformDisposeCalls = 0;
    let rejectPermission: ((error: Error) => void) | undefined;
    const genericRegistrations: string[] = [];
    let genericDisposeCalls = 0;
    const lines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    let cleanup: SetupCleanup | undefined;
    let notesAtUnload: string[] = [];
    let genericBeforeUnload: string[] = [];
    try {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: projectDir },
          tool: {
            transform: (fn: (editor: { namespace: () => void; add: () => void }) => void) => {
              fn({ namespace: () => {}, add: () => {} });
              return Promise.resolve({
                dispose() {
                  transformDisposeCalls += 1;
                },
              });
            },
            hook: () =>
              Promise.resolve({
                dispose() {
                  toolDisposeCalls += 1;
                },
              }),
          },
          permission: {
            hook: () =>
              new Promise((_resolve, reject) => {
                rejectPermission = reject;
              }),
          },
          hook: (name: string) => {
            genericRegistrations.push(name);
            return Promise.resolve({
              dispose() {
                genericDisposeCalls += 1;
              },
            });
          },
        }),
      );
      await flushAsyncHooks();
      notesAtUnload = cleanup();
      genericBeforeUnload = [...genericRegistrations];
      rejectPermission?.(new Error("late perm boom"));
      await flushAsyncHooks();
    } finally {
      console.warn = originalWarn;
    }
    expect(transformDisposeCalls).toBe(1);
    expect(toolDisposeCalls).toBe(2); // execute.before and execute.after, each once
    expect(genericBeforeUnload).toEqual([]);
    expect(genericRegistrations).toEqual([]);
    expect(genericDisposeCalls).toBe(0);
    expect(permissionDisposeCalls).toBe(0);
    expect(notesAtUnload.some((note) => note.includes("late perm boom"))).toBe(false);
    expect(
      lines.filter(
        (line) => line.includes("late perm boom") || line.includes("registered hook: permission"),
      ),
    ).toEqual([]);
    cleanup?.();
    expect(transformDisposeCalls).toBe(1);
    expect(toolDisposeCalls).toBe(2);
  });

  test("disposes a hook registration that resolves after cleanup immediately, without success signaling", async () => {
    const projectDir = freshDir("819-late-resolve");
    let permissionDisposeCalls = 0;
    let resolvePermission: ((registration: { dispose: () => void }) => void) | undefined;
    const lines: string[] = [];
    let cleanup: SetupCleanup | undefined;
    let notesAtUnload: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: projectDir },
          tool: {
            transform: syncTransform,
            hook: () => Promise.resolve({ dispose() {} }),
          },
          permission: {
            hook: () =>
              new Promise((resolve) => {
                resolvePermission = resolve;
              }),
          },
        }),
      );
      notesAtUnload = cleanup();
      resolvePermission?.({
        dispose() {
          permissionDisposeCalls += 1;
        },
      });
      await flushAsyncHooks();
    } finally {
      console.warn = originalWarn;
    }
    expect(permissionDisposeCalls).toBe(1);
    expect(lines.join("\n")).not.toContain("registered hook: permission");
    expect(notesAtUnload.some((note) => note.includes("registered: permission"))).toBe(false);
    cleanup?.();
    expect(permissionDisposeCalls).toBe(1);
  });

  test("positive control: sync hook registrations still register and each disposer runs once", () => {
    const projectDir = freshDir("819-sync");
    const lines: string[] = [];
    let permissionDisposeCalls = 0;
    let toolDisposeCalls = 0;
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: () => ({
          dispose() {
            toolDisposeCalls += 1;
          },
        }),
      },
      permission: {
        hook: () => ({
          dispose() {
            permissionDisposeCalls += 1;
          },
        }),
      },
      log: {
        warn: (message: string) => lines.push(message),
        info: (message: string) => lines.push(message),
      },
    };
    const cleanup = plugin.setup(asCtx(ctx));
    expect(lines.join("\n")).toContain("[teamwork] registered hook: permission hook (evaluate)");
    expect(lines.join("\n")).toContain("[teamwork] registered hook: tool hook (execute.before)");
    cleanup();
    cleanup();
    expect(permissionDisposeCalls).toBe(1);
    expect(toolDisposeCalls).toBe(2); // execute.before and execute.after, each once
  });
});

describe("#820 verifierShellMutation fails closed on non-string array elements", () => {
  test("denies non-string element shapes and still allows all-string benign commands", () => {
    const projectDir = freshDir("820");
    const { handler, cleanup } = setupPermissionCapture(projectDir);
    try {
      const cases: Array<{ label: string; resources: unknown; expected: "allow" | "deny" }> = [
        { label: "scalar number control", resources: 42, expected: "deny" },
        { label: "object element", resources: [{ command: "sed -i s/a/b/ x" }], expected: "deny" },
        { label: "null element", resources: [null], expected: "deny" },
        { label: "number element", resources: [42], expected: "deny" },
        {
          label: "mixed string and object element",
          resources: ["bun test", { cmd: "sed -i s/a/b/ x" }],
          expected: "deny",
        },
        { label: "all-string benign array", resources: ["bun test"], expected: "allow" },
        { label: "all-string benign string", resources: "bun test", expected: "allow" },
        { label: "all-string mutation array", resources: ["git status", "sed -i s/a/b/ x.ts"], expected: "deny" },
      ];
      for (const item of cases) {
        const event: Record<string, unknown> = {
          agent: "verifier",
          action: "shell",
          resources: item.resources,
          effect: "allow",
        };
        expect(() => handler(event), item.label).not.toThrow();
        expect(event["effect"], item.label).toBe(item.expected);
        if (item.expected === "deny") expect(event["denied"], item.label).toBe(true);
      }
    } finally {
      cleanup();
    }
  });
});

describe("#821 permission.evaluate fails closed on throwing agent/action/tool/sessionID getters", () => {
  test("throwing security-field getters deny with a loud WARN", () => {
    const projectDir = freshDir("821");
    const { handler, cleanup } = setupPermissionCapture(projectDir);
    try {
      const throwingAgent: Record<string, unknown> = { action: "shell", effect: "allow" };
      Object.defineProperty(throwingAgent, "agent", {
        enumerable: true,
        get() {
          throw new Error("agent boom");
        },
      });
      const throwingAction: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(throwingAction, "action", {
        enumerable: true,
        get() {
          throw new Error("action boom");
        },
      });
      const throwingTool: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(throwingTool, "tool", {
        enumerable: true,
        get() {
          throw new Error("tool boom");
        },
      });
      const throwingSession: Record<string, unknown> = {
        agent: "coordinator",
        action: "subagent",
        effect: "allow",
      };
      Object.defineProperty(throwingSession, "sessionID", {
        enumerable: true,
        get() {
          throw new Error("session boom");
        },
      });
      const throwingResources: Record<string, unknown> = {
        agent: "verifier",
        action: "shell",
        effect: "allow",
      };
      Object.defineProperty(throwingResources, "resources", {
        enumerable: true,
        get() {
          throw new Error("res boom");
        },
      });

      for (const [label, event] of [
        ["throwing agent", throwingAgent],
        ["throwing action", throwingAction],
        ["throwing tool", throwingTool],
        ["throwing sessionID", throwingSession],
      ] as Array<[string, Record<string, unknown>]>) {
        const lines = captureWarnLines(() => {
          expect(() => handler(event), label).not.toThrow();
        });
        expect(event["effect"], label).toBe("deny");
        expect(event["denied"], label).toBe(true);
        expect(lines.join("\n"), label).toContain("[teamwork] WARN: permission.evaluate handler failed");
        expect(lines.join("\n"), label).toContain("denying fail-closed (#664)");
      }

      const resourceLines = captureWarnLines(() => {
        expect(() => handler(throwingResources)).not.toThrow();
      });
      expect(throwingResources["effect"]).toBe("deny");
      expect(throwingResources["denied"]).toBe(true);
      void resourceLines;
    } finally {
      cleanup();
    }
  });

  test("throwing getters on nested tool.name/tool.id deny both handlers with a loud WARN", () => {
    const projectDir = freshDir("821-nested-tool");
    const { permission, toolBefore, cleanup } = setupBothHookCapture(projectDir);
    try {
      const throwingToolName = (): Record<string, unknown> => {
        const tool: Record<string, unknown> = {};
        Object.defineProperty(tool, "name", {
          enumerable: true,
          get() {
            throw new Error("nested tool.name boom");
          },
        });
        return tool;
      };
      const throwingToolId = (): Record<string, unknown> => {
        const tool: Record<string, unknown> = {};
        Object.defineProperty(tool, "id", {
          enumerable: true,
          get() {
            throw new Error("nested tool.id boom");
          },
        });
        return tool;
      };

      const permNarrator: Record<string, unknown> = {
        agent: "narrator",
        action: "invoke",
        tool: throwingToolName(),
        effect: "allow",
      };
      const permVerifier: Record<string, unknown> = {
        agent: "verifier",
        action: "invoke",
        tool: throwingToolName(),
        resources: "sed -i s/a/b/ f",
        effect: "allow",
      };
      const beforeNarrator: Record<string, unknown> = {
        agent: "narrator",
        action: "tool",
        tool: throwingToolName(),
        effect: "allow",
      };
      const permNestedId: Record<string, unknown> = {
        agent: "narrator",
        action: "shell",
        tool: throwingToolId(),
        effect: "allow",
      };
      const permInfoTool: Record<string, unknown> = {
        agent: "narrator",
        action: "shell",
        tool: "bash",
        effect: "allow",
      };
      Object.defineProperty(permInfoTool, "info", {
        enumerable: true,
        value: { tool: throwingToolName() },
      });

      for (const [label, handler, event, surface] of [
        ["permission narrator nested tool.name", permission, permNarrator, "permission.evaluate"],
        ["permission verifier mutation nested tool.name", permission, permVerifier, "permission.evaluate"],
        ["tool.execute.before narrator nested tool.name", toolBefore, beforeNarrator, "tool.execute.before"],
        ["permission narrator nested tool.id", permission, permNestedId, "permission.evaluate"],
        ["permission narrator nested info.tool.name", permission, permInfoTool, "permission.evaluate"],
      ] as Array<[string, HookHandler, Record<string, unknown>, string]>) {
        const lines = captureWarnLines(() => {
          expect(() => handler(event), label).not.toThrow();
        });
        expect(event["effect"], label).toBe("deny");
        expect(event["denied"], label).toBe(true);
        expect(lines.join("\n"), label).toContain(`[teamwork] WARN: ${surface} handler failed`);
        expect(lines.join("\n"), label).toContain("denying fail-closed (#664)");
      }

      // Positive controls: normal string/record tool fields keep existing behavior.
      const normalToolEvents: Array<[string, HookHandler, Record<string, unknown>, "allow" | "deny"]> = [
        [
          "narrator string tool",
          permission,
          { agent: "narrator", action: "invoke", tool: "bash", effect: "allow" },
          "deny",
        ],
        [
          "narrator record tool name",
          permission,
          { agent: "narrator", action: "invoke", tool: { name: "bash" }, effect: "allow" },
          "deny",
        ],
        [
          "verifier record tool shell with mutation resources",
          permission,
          {
            agent: "verifier",
            action: "invoke",
            tool: { name: "shell" },
            resources: "sed -i s/a/b/ f",
            effect: "allow",
          },
          "deny",
        ],
        [
          "verifier record tool shell benign resources",
          permission,
          {
            agent: "verifier",
            action: "invoke",
            tool: { name: "shell" },
            resources: "bun test",
            effect: "allow",
          },
          "allow",
        ],
        [
          "tool.execute.before narrator string board_post",
          toolBefore,
          { agent: "narrator", action: "tool", tool: "board_post", effect: "allow" },
          "deny",
        ],
        [
          "tool.execute.before narrator record board_post",
          toolBefore,
          { agent: "narrator", action: "tool", tool: { name: "board_post" }, effect: "allow" },
          "deny",
        ],
        [
          "tool.execute.before alice record tool",
          toolBefore,
          { agent: "alice", action: "tool", tool: { name: "read_file" }, effect: "allow" },
          "allow",
        ],
      ];
      for (const [label, handler, event, expected] of normalToolEvents) {
        const lines = captureWarnLines(() => {
          expect(() => handler(event), label).not.toThrow();
        });
        expect(event["effect"], label).toBe(expected);
        expect(lines.join("\n"), label).not.toContain("handler failed");
        expect(lines.join("\n"), label).not.toContain("denying fail-closed (#664)");
      }
    } finally {
      cleanup();
    }
  });

  test("positive controls: normal permission decisions and absent-agent primary spawn still work", () => {
    const projectDir = freshDir("821-control");
    const { handler, cleanup } = setupPermissionCapture(projectDir);
    try {
      const verifierBenign: Record<string, unknown> = {
        agent: "verifier",
        action: "shell",
        resources: ["bun test"],
        effect: "allow",
      };
      const narratorShell: Record<string, unknown> = {
        agent: "narrator",
        action: "shell",
        effect: "allow",
      };
      const absentAgentSpawn: Record<string, unknown> = { action: "subagent", effect: "allow" };
      const lines = captureWarnLines(() => {
        handler(verifierBenign);
        handler(narratorShell);
        handler(absentAgentSpawn);
      });
      expect(verifierBenign["effect"]).toBe("allow");
      expect(narratorShell["effect"]).toBe("deny");
      expect(narratorShell["denied"]).toBe(true);
      expect(absentAgentSpawn["effect"]).toBe("allow");
      expect(lines.join("\n")).not.toContain("permission.evaluate handler failed");
    } finally {
      cleanup();
    }
  });
});

describe("#822 partial hook-registrar absence emits a degraded WARN per missing kind", () => {
  test("missing permission.hook warns specifically about permission.evaluate", () => {
    const projectDir = freshDir("822-perm");
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
        hook: (_name: string, _handler: HookHandler) => {},
      },
      log: {
        warn: (message: string) => lines.push(message),
        info: (message: string) => lines.push(message),
      },
    };
    const cleanup = plugin.setup(asCtx(ctx));
    const notes = cleanup();
    const text = lines.join("\n");
    expect(text).toContain("[teamwork] registered hook: tool hook (execute.before)");
    expect(text).toContain("[teamwork] WARN: hook registration degraded");
    expect(text).toContain("permission");
    expect(text).toContain("permission.evaluate");
    expect(notes).toContain("hook registration degraded: no permission hook registrar available");
  });

  test("missing tool.hook warns specifically about tool.execute.before", () => {
    const projectDir = freshDir("822-tool");
    const lines: string[] = [];
    const ctx = {
      location: { directory: projectDir },
      tool: {
        transform: syncTransform,
      },
      permission: {
        hook: (_name: string, _handler: HookHandler) => {},
      },
      log: {
        warn: (message: string) => lines.push(message),
        info: (message: string) => lines.push(message),
      },
    };
    const cleanup = plugin.setup(asCtx(ctx));
    const notes = cleanup();
    const text = lines.join("\n");
    expect(text).toContain("[teamwork] registered hook: permission hook (evaluate)");
    expect(text).toContain("[teamwork] WARN: hook registration degraded");
    expect(text).toContain("tool hook");
    expect(text).toContain("tool.execute.before");
    expect(notes).toContain("hook registration degraded: no tool hook registrar available");
  });

  test("positive controls: full registrars warn nothing degraded; generic fallback still satisfies both kinds", () => {
    const projectDir = freshDir("822-control");
    const fullLines: string[] = [];
    const fullCleanup = plugin.setup(
      asCtx({
        location: { directory: projectDir },
        tool: {
          transform: syncTransform,
          hook: (_name: string, _handler: HookHandler) => {},
        },
        permission: {
          hook: (_name: string, _handler: HookHandler) => {},
        },
        log: {
          warn: (message: string) => fullLines.push(message),
          info: (message: string) => fullLines.push(message),
        },
      }),
    );
    fullCleanup();
    expect(fullLines.join("\n")).not.toContain("hook registration degraded");
    expect(fullLines.join("\n")).toContain("[teamwork] registered hook: permission hook (evaluate)");
    expect(fullLines.join("\n")).toContain("[teamwork] registered hook: tool hook (execute.before)");

    const genericLines: string[] = [];
    const genericCalls: string[] = [];
    const genericCleanup = plugin.setup(
      asCtx({
        location: { directory: projectDir },
        tool: {
          transform: syncTransform,
          hook: (_name: string, _handler: HookHandler) => {},
        },
        hook: (name: string, _handler: HookHandler) => {
          genericCalls.push(name);
        },
        log: {
          warn: (message: string) => genericLines.push(message),
          info: (message: string) => genericLines.push(message),
        },
      }),
    );
    genericCleanup();
    expect(genericCalls).toEqual(["evaluate"]);
    expect(genericLines.join("\n")).not.toContain("hook registration degraded");
  });
});

describe("#828 verifierShellMutation closes perl/builtin/here-string/time/find/array-bash-c bypasses", () => {
  test("denies the reported bypasses while preserving benign controls", () => {
    const projectDir = freshDir("828");
    const { handler, cleanup } = setupPermissionCapture(projectDir);
    const effectFor = (resources: unknown): string => {
      const event: Record<string, unknown> = {
        agent: "verifier",
        action: "shell",
        tool: "bash",
        resources,
        effect: "allow",
      };
      handler(event);
      return typeof event["effect"] === "string" ? event["effect"] : "";
    };
    try {
      const denyCases: Array<[string, unknown]> = [
        ["perl -0777i", 'perl -0777i -pe "s/a/b/" src/index.ts'],
        ["perl -00i", 'perl -00i -pe "s/a/b/" f'],
        ["perl -0i", 'perl -0i -pe "s/a/b/" src/index.ts'],
        ["builtin eval", "builtin eval 'echo MUTATED > be.txt'"],
        ["bash here-string", "bash <<< 'sed -i s/a/b/ f'"],
        ["bash -c among other commands", ["echo ok", "bash -c 'env sed -i s/a/b/ f'"]],
        ["find -delete", "find . -name '*.tmp' -delete"],
        ["find -fprintf", "find . -fprintf out.txt '%p\\n'"],
        ["time -o", "/usr/bin/time -o out.txt echo ok"],
        ["time --output=", "/usr/bin/time --output=out.txt echo ok"],
        ["find -fprint", "find . -fprint out.txt"],
        ["control perl -0777 -i", 'perl -0777 -i -pe "s/a/b/" src/index.ts'],
        ["control perl -i.bak -0777", 'perl -i.bak -0777 -pe "s/a/b/" src/index.ts'],
        ["control sed -i", "sed -i s/a/b/ f"],
        ["control bash -c sed -i", "bash -c 'sed -i s/a/b/ f'"],
        ["control find -exec sed -i", "find . -exec sed -i s/a/b/ f {} \\;"],
      ];
      for (const [label, resources] of denyCases) {
        expect(effectFor(resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["benign bun test", "bun test"],
        ["benign perl without -i", "perl -0777 -ne 'print' f"],
        ["benign perl bundled without -i", "perl -0777ne 'print' f"],
        ["benign sed read", "sed -n 's/a/b/p' f"],
        ["benign builtin printf", "builtin printf ok"],
        ["benign bash -c", "bash -c 'bun test'"],
        ["benign bash -c with positional arg", "bash -c 'echo hi' arg0"],
        [
          "benign bash -c positional output-like data",
          `bash -c 'printf "%s\\n" "$1"' arg0 'a > report.txt'`,
        ],
        [
          "benign bash -c positional mutation-like data",
          "bash -c 'bun test' arg0 'sed -i s/a/b/ f'",
        ],
        ["benign bash script file with here-string", "bash script.sh <<< 'sed -i s/a/b/ f'"],
        ["benign cat here-string", "cat <<< 'sed -i s/a/b/ f'"],
        ["benign time command", "time bun test"],
        ["benign time output to temp", "/usr/bin/time -o /tmp/out.txt echo ok"],
        ["benign find predicate value", "find . -name '-delete'"],
        ["benign find fprintf to temp", "find . -fprintf /tmp/out.txt '%p\\n'"],
        ["benign find name filter", "find . -name '*.tmp'"],
        ["benign quoted mutation text", 'grep -n "sed -i" src/plugin/index.ts'],
      ];
      for (const [label, resources] of allowCases) {
        expect(effectFor(resources), label).toBe("allow");
      }
    } finally {
      cleanup();
    }
  });
});

describe("#878 hookSpawnDepthDenial includes inherited workflow nesting depth", () => {
  test("nested workflow spawn hook denies at budget while shallow hook allows", async () => {
    const projectDir = freshDir("878");
    writeFileSync(
      join(projectDir, "opencode.json"),
      JSON.stringify({ experimental: { subagent_depth: 2 } }),
    );
    const tools: ToolDefinition[] = [];
    let permissionHandler: HookHandler | undefined;
    let toolHookHandler: HookHandler | undefined;
    const cleanup = plugin.setup(
      asCtx({
        location: { directory: projectDir },
        tool: {
          transform: (fn: (editor: ToolEditor) => void) =>
            fn({
              namespace: () => {},
              add: (tool: ToolDefinition) => {
                tools.push(tool);
              },
            }),
          hook: (name: string, handler: HookHandler) => {
            if (name === "execute.before") toolHookHandler = handler;
          },
        },
        permission: {
          hook: (name: string, handler: HookHandler) => {
            if (name === "evaluate") permissionHandler = handler;
          },
        },
        session: {
          create: async () => ({ id: "s" }),
          prompt: async () => {},
          wait: async () => {},
          get: async () => ({ outcome: "succeeded", tokens: { input: 1, output: 1 } }),
          context: async () => [{ role: "assistant", content: '"ok"' }],
          remove: async () => {},
          interrupt: async () => ({ interrupted: true }),
        },
      }),
    );
    try {
      if (permissionHandler === undefined || toolHookHandler === undefined) {
        throw new Error("hooks not registered");
      }
      const workflowRun = tools.find((tool) => tool.name === "workflow_run");
      if (workflowRun === undefined) throw new Error("workflow_run tool missing");

      const shallowPermission: Record<string, unknown> = {
        agent: "coordinator",
        sessionID: "sc",
        action: "subagent",
        effect: "allow",
      };
      const shallowTool: Record<string, unknown> = {
        agent: "coordinator",
        sessionID: "sc",
        tool: "subagent",
        effect: "allow",
      };
      permissionHandler(shallowPermission);
      toolHookHandler(shallowTool);
      expect(shallowPermission["effect"]).toBe("allow");
      expect(shallowTool["effect"]).toBe("allow");

      const permissionEffects: string[] = [];
      const toolEffects: string[] = [];
      const cc = {
        agent: "coordinator",
        sessionID: "sc",
        tool: {
          call: async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
            if (name === "teamwork_workflow_run") {
              const permEvent: Record<string, unknown> = {
                agent: "coordinator",
                sessionID: "sc",
                action: "subagent",
                effect: "allow",
              };
              const toolEvent: Record<string, unknown> = {
                agent: "coordinator",
                sessionID: "sc",
                tool: "subagent",
                effect: "allow",
              };
              permissionHandler?.(permEvent);
              toolHookHandler?.(toolEvent);
              permissionEffects.push(String(permEvent["effect"]));
              toolEffects.push(String(toolEvent["effect"]));
              return workflowRun.execute(args, cc as unknown as ToolCallContext);
            }
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      };
      const w3 = { steps: [{ log: "deep" }] };
      const w2 = {
        steps: [{ call: ["workflow_run", { description: "w3", script: JSON.stringify(w3) }] }],
      };
      const w1 = {
        steps: [{ call: ["workflow_run", { description: "w2", script: JSON.stringify(w2) }] }],
      };
      const result = await workflowRun.execute(
        { description: "o", script: JSON.stringify(w1) },
        cc as unknown as ToolCallContext,
      );
      const text = result.content.map((item) => item.text).join("\n");
      const out = JSON.parse(text) as Record<string, unknown>;
      expect(permissionEffects.length).toBeGreaterThan(1);
      expect(toolEffects.length).toBeGreaterThan(1);
      expect(permissionEffects[0]).toBe("allow");
      expect(toolEffects[0]).toBe("allow");
      expect(permissionEffects[permissionEffects.length - 1]).toBe("deny");
      expect(toolEffects[toolEffects.length - 1]).toBe("deny");
      const hasToolDenied = (value: unknown, depth = 0): boolean => {
        if (depth > 8) return false;
        if (typeof value === "string") {
          try {
            return hasToolDenied(JSON.parse(value), depth + 1);
          } catch {
            return false;
          }
        }
        if (typeof value !== "object" || value === null) return false;
        const record = value as Record<string, unknown>;
        const errorValue = record["error"];
        if (
          record["status"] === "failed" &&
          typeof errorValue === "object" &&
          errorValue !== null &&
          String((errorValue as Record<string, unknown>)["name"] ?? "") === "ToolError" &&
          (errorValue as Record<string, unknown>)["denied"] === true
        ) {
          return true;
        }
        return Object.values(record).some((entry) => hasToolDenied(entry, depth + 1));
      };
      expect(hasToolDenied(out)).toBe(true);
    } finally {
      cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("padded session bindings and transform watchdog/dispose", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Wave P3 regression suite for #823, #824, #825, #827.
// Isolate XDG store/config before importing plugin/core (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p3-hooks-setup-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p3-hooks-setup-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-1226-p3-hooks-setup-${label}-`));
  tempDirs.push(dir);
  return dir;
}

/** Capture `console.warn` lines emitted during `fn` (the loud-signal fallback). */
describe("#823 callSessionID/eventSessionID normalize padded sessionIDs", () => {
  test("whitespace-padded sessionID cannot bypass bound-member spawn-hook denial", async () => {
    const projectDir = freshDir("823");
    const tools: ToolDefinition[] = [];
    let permissionHandler: HookHandler | undefined;
    let beforeHandler: HookHandler | undefined;
    let cleanup: SetupCleanup | undefined;
    captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: projectDir },
          tool: {
            transform: (fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (tool) => {
                  tools.push(tool);
                },
              }),
            hook: (name: string, handler: HookHandler) => {
              if (name === "execute.before") beforeHandler = handler;
            },
          },
          permission: {
            hook: (_name: string, handler: HookHandler) => {
              permissionHandler = handler;
            },
          },
        }),
      );
    });
    try {
      if (!cleanup) throw new Error("setup returned no cleanup");
      if (!permissionHandler) throw new Error("permission evaluate handler not captured");
      if (!beforeHandler) throw new Error("tool execute.before handler not captured");
      const created = JSON.parse(
        resultText(
          await toolByName(tools, "run_create").execute(
            { goal: "ws" },
            { agent: "coordinator" } satisfies ToolCallContext,
          ),
        ),
      ) as { runId: string; path: string };
      core.addMember(created.path, { name: "alice", role: "worker", parentMember: "coordinator" });
      await toolByName(tools, "board_wait").execute(
        { runId: created.runId, member: "alice", sinceSeq: 0, timeoutMs: 0 },
        { agent: "general", sessionID: "ses_ws_bound" },
      );

      const permission = (sessionID: unknown): Record<string, unknown> => {
        const event: Record<string, unknown> = {
          agent: "general",
          action: "subagent",
          sessionID,
          effect: "allow",
        };
        permissionHandler?.(event);
        return event;
      };
      const before = (sessionID: unknown): Record<string, unknown> => {
        const event: Record<string, unknown> = {
          agent: "general",
          tool: "subagent",
          sessionID,
        };
        beforeHandler?.(event);
        return event;
      };

      // Positive control: exact bound sessionID is denied on both hook surfaces.
      expect(permission("ses_ws_bound")["effect"]).toBe("deny");
      expect(before("ses_ws_bound")["effect"]).toBe("deny");
      // Leading/trailing whitespace must normalize to the same bound session.
      expect(permission(" ses_ws_bound ")["effect"]).toBe("deny");
      expect(before(" ses_ws_bound ")["effect"]).toBe("deny");
      // Positive control: an unbound padded session stays outside the deny gate.
      expect(permission("  ses_unbound  ")["effect"]).toBe("allow");
      expect(before("  ses_unbound  ")["effect"]).toBeUndefined();
    } finally {
      cleanup?.();
    }
  });

  test("nested session record shapes normalize padded sessionIDs in hooks", async () => {
    const projectDir = freshDir("823-nested");
    const tools: ToolDefinition[] = [];
    let permissionHandler: HookHandler | undefined;
    let beforeHandler: HookHandler | undefined;
    let cleanup: SetupCleanup | undefined;
    captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: projectDir },
          tool: {
            transform: (fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (tool) => {
                  tools.push(tool);
                },
              }),
            hook: (name: string, handler: HookHandler) => {
              if (name === "execute.before") beforeHandler = handler;
            },
          },
          permission: {
            hook: (_name: string, handler: HookHandler) => {
              permissionHandler = handler;
            },
          },
        }),
      );
    });
    try {
      if (!cleanup) throw new Error("setup returned no cleanup");
      if (!permissionHandler) throw new Error("permission evaluate handler not captured");
      if (!beforeHandler) throw new Error("tool execute.before handler not captured");
      const created = JSON.parse(
        resultText(
          await toolByName(tools, "run_create").execute(
            { goal: "ws-nested" },
            { agent: "coordinator" } satisfies ToolCallContext,
          ),
        ),
      ) as { runId: string; path: string };
      core.addMember(created.path, { name: "bob", role: "worker", parentMember: "coordinator" });
      // Binding itself receives a padded sessionID and must normalize it.
      await toolByName(tools, "board_wait").execute(
        { runId: created.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
        { agent: "general", sessionID: " ses_nested_bound " },
      );

      const nestedSession: Record<string, unknown> = {
        agent: "general",
        action: "subagent",
        session: { id: " ses_nested_bound " },
        effect: "allow",
      };
      permissionHandler(nestedSession);
      expect(nestedSession["effect"]).toBe("deny");

      const nestedInfo: Record<string, unknown> = {
        agent: "general",
        action: "subagent",
        info: { session: { sessionID: " ses_nested_bound " } },
        effect: "allow",
      };
      permissionHandler(nestedInfo);
      expect(nestedInfo["effect"]).toBe("deny");

      const beforeNested: Record<string, unknown> = {
        agent: "general",
        tool: "subagent",
        session: { sessionID: " ses_nested_bound " },
      };
      beforeHandler(beforeNested);
      expect(beforeNested["effect"]).toBe("deny");

      // Positive control: exact trimmed ID matches the padded binding.
      const exactAfterPaddedBind: Record<string, unknown> = {
        agent: "general",
        tool: "subagent",
        sessionID: "ses_nested_bound",
      };
      beforeHandler(exactAfterPaddedBind);
      expect(exactAfterPaddedBind["effect"]).toBe("deny");
    } finally {
      cleanup?.();
    }
  });

  test("legacy padded stored session binding stays matchable after caller normalization", async () => {
    const projectDir = freshDir("823-legacy-padded");
    const tools: ToolDefinition[] = [];
    let permissionHandler: HookHandler | undefined;
    let cleanup: SetupCleanup | undefined;
    captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: projectDir },
          tool: {
            transform: (fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (tool) => {
                  tools.push(tool);
                },
              }),
            hook: () => {},
          },
          permission: {
            hook: (_name: string, handler: HookHandler) => {
              permissionHandler = handler;
            },
          },
        }),
      );
    });
    try {
      if (!cleanup) throw new Error("setup returned no cleanup");
      if (!permissionHandler) throw new Error("permission evaluate handler not captured");
      const run = core.createRun(projectDir, { goal: "legacy padded binding" });
      core.addMember(run.runDir, { name: "carol", role: "worker", parentMember: "coordinator" });
      core.addMember(run.runDir, { name: "dave", role: "worker", parentMember: "coordinator" });
      const membersPath = join(run.runDir, "members.json");
      const registry = JSON.parse(readFileSync(membersPath, "utf8")) as {
        members: Array<{ name: string; sessionID: string | null }>;
      };
      const carol = registry.members.find((member) => member.name === "carol");
      if (!carol) throw new Error("carol record missing");
      carol.sessionID = " ses_legacy_padded ";
      writeFileSync(membersPath, `${JSON.stringify(registry, null, 2)}\n`);

      expect(core.memberBySession(run.runDir, "ses_legacy_padded")?.name).toBe("carol");
      expect(core.memberBySession(run.runDir, " ses_legacy_padded ")?.name).toBe("carol");
      let duplicateError: unknown;
      try {
        core.bindMemberSession(run.runDir, "dave", "ses_legacy_padded", "worker");
      } catch (error) {
        duplicateError = error;
      }
      expect(duplicateError).toBeInstanceOf(core.RunError);
      expect((duplicateError as InstanceType<typeof core.RunError>).code).toBe("invalid_member");
      expect(() =>
        core.addMember(run.runDir, {
          name: "erin",
          parentMember: "coordinator",
          sessionID: "ses_legacy_padded",
        }),
      ).toThrow();

      const permission = (sessionID: string): Record<string, unknown> => {
        const event: Record<string, unknown> = {
          agent: "general",
          action: "subagent",
          sessionID,
          effect: "allow",
        };
        permissionHandler?.(event);
        return event;
      };
      expect(permission(" ses_legacy_padded ")["effect"]).toBe("deny");
      expect(permission("ses_legacy_padded")["effect"]).toBe("deny");

      const boardPost = toolByName(tools, "board_post");
      const postedPadded = resultText(
        await boardPost.execute(
          { runId: run.runId, from: "carol", text: "legacy padded post" },
          { agent: "worker", sessionID: " ses_legacy_padded " },
        ),
      );
      expect(postedPadded.startsWith("ERROR:")).toBe(false);
      const postedTrimmed = resultText(
        await boardPost.execute(
          { runId: run.runId, from: "carol", text: "trimmed post" },
          { agent: "worker", sessionID: "ses_legacy_padded" },
        ),
      );
      expect(postedTrimmed.startsWith("ERROR:")).toBe(false);
      expect(core.readBoard(run.runDir, 0)).toHaveLength(2);
    } finally {
      cleanup?.();
    }
  });
});

describe("#824 sync transform throw after callback fire is loud", () => {
  test("warns with cumulative tool count even after synchronous callback success", () => {
    let cleanup: SetupCleanup | undefined;
    let notes: string[] = [];
    const lines = captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          tool: {
            transform: (cb: (editor: ToolEditor) => void) => {
              cb({ namespace: () => {}, add: () => {} });
              throw new Error("sync commit boom");
            },
            hook: () => {},
          },
          permission: { hook: () => {} },
        }),
      );
      if (!cleanup) throw new Error("setup returned no cleanup");
      notes = cleanup();
    });
    const joined = lines.join("\n");
    expect(joined).toContain("[teamwork] registered 26 tools");
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: tool.transform failed: sync commit boom (registered 26 tools)",
    );
    expect(notes.join("\n")).toContain("tool registration degraded: tool.transform failed: sync commit boom");
  });

  test("positive control: sync throw before callback fire still warns with 0 tools", () => {
    let cleanup: SetupCleanup | undefined;
    let notes: string[] = [];
    const lines = captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          tool: {
            transform: () => {
              throw new Error("sync pre-fire boom");
            },
            hook: () => {},
          },
          permission: { hook: () => {} },
        }),
      );
      if (!cleanup) throw new Error("setup returned no cleanup");
      notes = cleanup();
    });
    const joined = lines.join("\n");
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: tool.transform failed: sync pre-fire boom (registered 0 tools)",
    );
    expect(notes.join("\n")).toContain("tool registration degraded: tool.transform failed: sync pre-fire boom");
  });
});

describe("#825 multi-fire transform signals are not swallowed by once-per-setup gate", () => {
  test("fire 2..N non-duplicate failures after fire 1 success still warn loudly", () => {
    let cleanup: SetupCleanup | undefined;
    let notes: string[] = [];
    const lines = captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          tool: {
            transform: (cb: (editor: ToolEditor) => void) => {
              cb({ namespace: () => {}, add: () => {} });
              cb({
                namespace: () => {
                  throw new Error("ns boom fire2");
                },
                add: () => {
                  throw new Error("add boom fire2");
                },
              });
              cb({
                namespace: () => {
                  throw new Error("ns boom fire3");
                },
                add: () => {
                  throw new Error("add boom fire3");
                },
              });
            },
            hook: () => {},
          },
          permission: { hook: () => {} },
        }),
      );
      if (!cleanup) throw new Error("setup returned no cleanup");
      notes = cleanup();
    });
    const joined = lines.join("\n");
    expect(lines.filter((line) => line === "[teamwork] registered 26 tools")).toHaveLength(1);
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.namespace failed: ns boom fire2 (registered 26 tools)",
    );
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.namespace failed: ns boom fire3 (registered 26 tools)",
    );
    expect(notes.join("\n")).toContain("editor.add(ping) failed: add boom fire2");
    expect(notes.join("\n")).toContain("editor.add(ping) failed: add boom fire3");
  });

  test("transient fire 1 partial failure recovers to the 26-tool success line on fire 2", () => {
    const added: string[] = [];
    let cleanup: SetupCleanup | undefined;
    let notes: string[] = [];
    const lines = captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          tool: {
            transform: (fn: (editor: ToolEditor) => void) => {
              fn({
                namespace: () => {},
                add: (tool) => {
                  if (tool.name === "ping") return false;
                  added.push(tool.name);
                },
              });
              fn({
                namespace: () => {},
                add: (tool) => {
                  if (added.includes(tool.name)) throw new Error("duplicate");
                  added.push(tool.name);
                },
              });
            },
            hook: () => {},
          },
          permission: { hook: () => {} },
        }),
      );
      if (!cleanup) throw new Error("setup returned no cleanup");
      notes = cleanup();
    });
    expect(new Set(added).size).toBe(26);
    const joined = lines.join("\n");
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.add(ping) failed: host editor rejected the definition (returned false) (registered 25 tools)",
    );
    expect(joined).toContain("[teamwork] registered 26 tools");
    expect(lines.filter((line) => line === "[teamwork] registered 26 tools")).toHaveLength(1);
    expect(notes.join("\n")).toContain("editor.add(ping) failed");
    // Duplicate-only re-fire notes stay rolled back (#293).
    expect(notes.join("\n")).not.toContain("duplicate");
  });
});

describe("#827 verified v2.6.7 diagnostics and sync transform dispose", () => {
  test("watchdog report references the verified v2.6.7 baseline", async () => {
    const previous = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
    process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = "10";
    const lines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    let cleanup: SetupCleanup | undefined;
    try {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: freshDir("827-watchdog") },
          tool: { transform: (_fn: (editor: ToolEditor) => void) => {} },
          permission: { hook: () => {} },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      console.warn = originalWarn;
      if (previous === undefined) delete process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
      else process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"] = previous;
    }
    const joined = lines.join("\n");
    expect(joined).toContain("never fired within");
    expect(joined).toContain("registration is deferred on v2.6.7");
    expect(joined).not.toContain("registration is deferred on v2.6.6");
    cleanup?.();
  });

  test("synchronous { dispose } returned by tool.transform is retained and invoked once at cleanup", () => {
    let disposeCalls = 0;
    let cleanup: SetupCleanup | undefined;
    captureWarnLines(() => {
      cleanup = plugin.setup(
        asCtx({
          location: { directory: freshDir("827-dispose") },
          tool: {
            transform: (cb: (editor: ToolEditor) => void) => {
              cb({ namespace: () => {}, add: () => {} });
              return {
                dispose() {
                  disposeCalls += 1;
                },
              };
            },
            hook: () => {},
          },
          permission: { hook: () => {} },
        }),
      );
    });
    if (!cleanup) throw new Error("setup returned no cleanup");
    expect(disposeCalls).toBe(0);
    cleanup();
    expect(disposeCalls).toBe(1);
    cleanup();
    expect(disposeCalls).toBe(1);
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("permission getters and advanced shell bypass guards", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Wave r2 P2 plugin-security regression suite for #957, #967, #988, #992.
// Isolate XDG store/config before importing the plugin (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-sec-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-sec-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p2-sec-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function setupBothHookCapture(projectDir: string): {
  permission: HookHandler;
  toolBefore: HookHandler;
  cleanup: SetupCleanup;
} {
  let permission: HookHandler | undefined;
  let toolBefore: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: syncTransform,
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") toolBefore = handler;
        return { dispose() {} };
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") permission = handler;
        return { dispose() {} };
      },
    },
  };
  let cleanup: SetupCleanup | undefined;
  captureWarnLines(() => {
    cleanup = plugin.setup(asCtx(ctx));
  });
  if (permission === undefined) throw new Error("permission evaluate handler not captured");
  if (toolBefore === undefined) throw new Error("tool execute.before handler not captured");
  if (cleanup === undefined) throw new Error("setup returned no cleanup");
  return { permission, toolBefore, cleanup };
}

function permissionEffect(
  handler: HookHandler,
  resources: unknown,
): { effect: string; denied: unknown } {
  const event: Record<string, unknown> = {
    agent: "verifier",
    action: "shell",
    tool: "shell",
    resources,
    effect: "allow",
  };
  handler(event);
  return {
    effect: typeof event["effect"] === "string" ? event["effect"] : "",
    denied: event["denied"] ?? null,
  };
}

describe("#957 stateful throwing hook getters cannot fall through to allow", () => {
  test("permission.evaluate denies stateful throwing action/agent/tool getters", () => {
    const projectDir = freshDir("957-perm");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      // action returns "shell" on the first read, throws on reads >= 2.
      let readsA = 0;
      const eventAction: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(eventAction, "action", {
        enumerable: true,
        get() {
          readsA += 1;
          if (readsA >= 2) throw new Error("stateful action boom");
          return "shell";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventAction)).not.toThrow();
      });
      expect(eventAction["effect"]).toBe("deny");
      expect(eventAction["denied"]).toBe(true);

      // action throws immediately: #664 fail-closed deny + WARN.
      const eventActionThrows: Record<string, unknown> = {
        agent: "narrator",
        effect: "allow",
      };
      Object.defineProperty(eventActionThrows, "action", {
        enumerable: true,
        get() {
          throw new Error("static action boom");
        },
      });
      const actionLines = captureWarnLines(() => {
        expect(() => permission(eventActionThrows)).not.toThrow();
      });
      expect(eventActionThrows["effect"]).toBe("deny");
      expect(eventActionThrows["denied"]).toBe(true);
      expect(actionLines.join("\n")).toContain("[teamwork] WARN: permission.evaluate handler failed");
      expect(actionLines.join("\n")).toContain("denying fail-closed (#664)");

      // agent returns "narrator" for two reads then throws on reads >= 3.
      let readsAgent = 0;
      const eventAgent: Record<string, unknown> = { action: "shell", effect: "allow" };
      Object.defineProperty(eventAgent, "agent", {
        enumerable: true,
        get() {
          readsAgent += 1;
          if (readsAgent >= 3) throw new Error("stateful agent boom");
          return "narrator";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventAgent)).not.toThrow();
      });
      expect(eventAgent["effect"]).toBe("deny");
      expect(eventAgent["denied"]).toBe(true);

      // stateful agent returning "worker" before throwing still denies spawn action.
      let readsSpawnAgent = 0;
      const eventSpawnAgent: Record<string, unknown> = { action: "task", effect: "allow" };
      Object.defineProperty(eventSpawnAgent, "agent", {
        enumerable: true,
        get() {
          readsSpawnAgent += 1;
          if (readsSpawnAgent >= 3) throw new Error("stateful spawn agent boom");
          return "worker";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventSpawnAgent)).not.toThrow();
      });
      expect(eventSpawnAgent["effect"]).toBe("deny");
      expect(eventSpawnAgent["denied"]).toBe(true);

      // tool returns "bash" first then throws later: narrator shell hint must still deny.
      let readsTool = 0;
      const eventTool: Record<string, unknown> = {
        agent: "narrator",
        action: "invoke",
        effect: "allow",
      };
      Object.defineProperty(eventTool, "tool", {
        enumerable: true,
        get() {
          readsTool += 1;
          if (readsTool >= 2) throw new Error("stateful tool boom");
          return "bash";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventTool)).not.toThrow();
      });
      expect(eventTool["effect"]).toBe("deny");
      expect(eventTool["denied"]).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("tool.execute.before denies stateful throwing tool/agent getters and static throws warn fail-closed", () => {
    const projectDir = freshDir("957-before");
    const { toolBefore, cleanup } = setupBothHookCapture(projectDir);
    try {
      // tool returns "teamwork_board_post" then throws on reads >= 3.
      let readsT = 0;
      const eventTool: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(eventTool, "tool", {
        enumerable: true,
        get() {
          readsT += 1;
          if (readsT >= 3) throw new Error("stateful tool boom");
          return "teamwork_board_post";
        },
      });
      captureWarnLines(() => {
        expect(() => toolBefore(eventTool)).not.toThrow();
      });
      expect(eventTool["effect"]).toBe("deny");
      expect(eventTool["denied"]).toBe(true);

      // agent returns "narrator" then throws: board_post must still deny.
      let readsAgent = 0;
      const eventAgent: Record<string, unknown> = {
        tool: "teamwork_board_post",
        effect: "allow",
      };
      Object.defineProperty(eventAgent, "agent", {
        enumerable: true,
        get() {
          readsAgent += 1;
          if (readsAgent >= 2) throw new Error("stateful agent boom");
          return "narrator";
        },
      });
      captureWarnLines(() => {
        expect(() => toolBefore(eventAgent)).not.toThrow();
      });
      expect(eventAgent["effect"]).toBe("deny");
      expect(eventAgent["denied"]).toBe(true);

      // static throwing action on tool hook reaches #664 deny + WARN.
      const eventStatic: Record<string, unknown> = {
        agent: "narrator",
        tool: "teamwork_board_wait",
        effect: "allow",
      };
      Object.defineProperty(eventStatic, "action", {
        enumerable: true,
        get() {
          throw new Error("static before action boom");
        },
      });
      const lines = captureWarnLines(() => {
        expect(() => toolBefore(eventStatic)).not.toThrow();
      });
      expect(eventStatic["effect"]).toBe("deny");
      expect(eventStatic["denied"]).toBe(true);
      expect(lines.join("\n")).toContain("[teamwork] WARN: tool.execute.before handler failed");
      expect(lines.join("\n")).toContain("denying fail-closed (#664)");
    } finally {
      cleanup();
    }
  });

  test("allow controls remain allow and stateful benign hook events do not warn", () => {
    const projectDir = freshDir("957-control");
    const { permission, toolBefore, cleanup } = setupBothHookCapture(projectDir);
    try {
      const benignPerm: Record<string, unknown> = {
        agent: "verifier",
        action: "shell",
        tool: "shell",
        resources: "bun test",
        effect: "allow",
      };
      const benignTool: Record<string, unknown> = {
        agent: "worker",
        tool: "read_file",
        effect: "allow",
      };
      const lines = captureWarnLines(() => {
        permission(benignPerm);
        toolBefore(benignTool);
      });
      expect(benignPerm["effect"]).toBe("allow");
      expect(benignTool["effect"]).toBe("allow");
      expect(lines.join("\n")).not.toContain("handler failed");
    } finally {
      cleanup();
    }
  });
});

describe("#967 verifierShellMutation denies computed command words and shell variable indirection", () => {
  test("denies the reported variable/computed-command bypasses while keeping benign controls", () => {
    const projectDir = freshDir("967");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const denyCases: Array<[string, unknown]> = [
        ["literal control", "sh -c 'sed -i s/a/b/ f'"],
        ["1-elem-array literal control", ["sh -c 'sed -i s/a/b/ f'"]],
        [
          "single-string positional->var sh -c",
          "sh -c 'x=\"$1\"; sh -c \"$x\"' _ 'sed -i s/a/b/ f'",
        ],
        [
          "1-elem-array positional->var sh -c",
          ["sh -c 'x=\"$1\"; sh -c \"$x\"' _ 'sed -i s/a/b/ f'"],
        ],
        ["single-string positional->var command", "sh -c 'x=\"$1\"; $x' _ 'sed -i s/a/b/ f'"],
        ["single-string var eval", "sh -c 'c=\"sed -i s/a/b/ f\"; eval \"$c\"'"],
        ["single-string var command name", "sh -c 'c=sed; $c -i s/a/b/ f'"],
        ["computed command substitution", "true; $(printf 'sed') -i s/a/b/ f"],
        ["backtick command substitution", "true; `printf 'sed'` -i s/a/b/ f"],
        ["assignment from command substitution", "sh -c 'c=$(printf sed); $c -i s/a/b/ f'"],
        ["unknown variable command word", "sh -c '$UNKNOWN -i s/a/b/ f'"],
        ["multi-element array var command", ["sh", "-c", "c=sed; $c -i s/a/b/ f"]],
        ["nested sh variable script", "sh -c 'c=\"sed -i s/a/b/ f\"; sh -c \"$c\"'"],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        ["benign bun test", "bun test"],
        ["known benign var command", "sh -c 'c=echo; $c ok'"],
        ["known benign var nested sh script", "sh -c 'x=\"bun test\"; sh -c \"$x\"'"],
        ["known benign var eval", "sh -c 'c=\"echo ok\"; eval \"$c\"'"],
        ["unknown var argument is data", "sh -c 'echo \"$UNKNOWN\"'"],
        ["known command with unknown var argument", "sh -c 'c=echo; $c \"$UNKNOWN\"'"],
        ["benign command substitution argument", "echo \"$(git status --porcelain)\""],
        ["array 1-elem positional mutation-like data", "sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});

describe("#988 verifierShellMutation preserves quoted \"$@\"/\"${@}\" word boundaries", () => {
  test("denies quoted positional multi-arg mutations while preserving benign positional data", () => {
    const projectDir = freshDir("988");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const payload = "sh -c 'find \"$@\"' _ . -name '*.txt' -delete";
      const denyCases: Array<[string, unknown]> = [
        ["find $@ single-string", payload],
        ["find $@ one-element-array", [payload]],
        ["find ${@} single-string", "sh -c 'find \"${@}\"' _ . -name '*.txt' -delete"],
        ["sed $@", "sh -c 'sed \"$@\"' _ --expression=s/a/b/ -i target.txt"],
        ["gofmt $@", "sh -c 'gofmt \"$@\"' _ -w target.go"],
        ["perl $@", "sh -c 'perl \"$@\"' _ -Mstrict -pi -e 's/a/b/' f"],
        ["find $@ -fprintf", "sh -c 'find \"$@\"' _ . -fprintf out.txt x"],
        ["prettier $@", "sh -c 'prettier \"$@\"' _ --write f.js"],
        ["mixed prefix $@ find", "sh -c 'find x\"$@\"' _ . -name '*.txt' -delete"],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        [
          "quoted $@ output-like data to echo",
          "sh -c 'printf \"%s\\n\" \"$@\"' arg0 'a > report.txt'",
        ],
        [
          "quoted $1 output-like data to printf",
          "bash -c 'printf \"%s\\n\" \"$1\"' arg0 'a > report.txt'",
        ],
        ["quoted $* mutation-like single field to echo", "sh -c 'echo \"$*\"' _ 'sed -i s/a/b/ f'"],
        ["benign bash -c with positional arg", "bash -c 'echo hi' arg0 'sed -i s/a/b/ f'"],
        ["benign bun test", "bun test"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});

describe("#992 verifierShellMutation inspects trap command strings", () => {
  test("denies trap direct/positional/eval mutations while keeping benign trap controls", () => {
    const projectDir = freshDir("992");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const denyCases: Array<[string, unknown]> = [
        ["direct control", "sh -c 'sed -i s/a/b/ f'"],
        ["trap direct", "sh -c 'trap \"sed -i s/a/b/ f\" EXIT'"],
        ["trap positional", "sh -c 'trap \"$1\" EXIT' _ 'sed -i s/a/b/ f'"],
        ["trap eval positional", "sh -c 'trap \"eval \\\"$1\\\"\" EXIT' _ 'sed -i s/a/b/ f'"],
        ["trap single-quoted action", "trap 'sed -i s/a/b/ f' EXIT"],
        ["trap gofmt", "trap 'gofmt -w f.go' INT"],
        ["trap prettier", "trap 'prettier --write f.js' EXIT"],
        ["trap variable command", "trap 'x=sed; $x -i s/a/b/ f' EXIT"],
        ["trap -- action", "trap -- 'sed -i s/a/b/ f' EXIT"],
        ["array trap action", ["sh -c 'trap \"$1\" EXIT' _ 'sed -i s/a/b/ f'"]],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        ["benign trap echo", "sh -c 'trap \"echo cleanup\" EXIT; bun test'"],
        ["benign trap single-quoted", "trap 'echo done' EXIT"],
        ["benign trap empty action", "trap '' EXIT"],
        ["benign trap reset", "trap - EXIT"],
        ["benign trap list", "trap -p"],
        ["benign bun test", "bun test"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("shell expansion and wrapper guards", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Wave r3 P2 plugin-shell regression suite: #1149, #1157, #1162, #1164, #1165, #1166, #1167.
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const rootDir = mkdtempSync(join(tmpdir(), "tw-r3-p2-plugin-shell-"));
const xdgDir = join(rootDir, "xdg");
const xdgConfigDir = join(rootDir, "xdg-config");
const projectDir = join(rootDir, "project");
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;
mkdirSync(xdgDir, { recursive: true });
mkdirSync(xdgConfigDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(rootDir, { recursive: true, force: true });
});

function setupPermission(): { handler: HookHandler; cleanup: SetupCleanup } {
  let handler: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: { transform: syncTransform },
    permission: {
      hook: (name: string, fn: HookHandler) => {
        if (name === "evaluate") handler = fn;
        return { dispose() {} };
      },
    },
    log: { warn: () => {}, info: () => {} },
  };
  const cleanup = plugin.setup(ctx as unknown as PluginContext);
  if (handler === undefined) throw new Error("permission evaluate handler not captured");
  return { handler, cleanup };
}

function shellEffect(handler: HookHandler, resources: unknown): string {
  const event: Record<string, unknown> = {
    agent: "verifier",
    action: "shell",
    tool: "shell",
    resources,
    effect: "allow",
  };
  handler(event);
  return typeof event["effect"] === "string" ? event["effect"] : "";
}

function withPermission(fn: (handler: HookHandler) => void): void {
  const { handler, cleanup } = setupPermission();
  try {
    fn(handler);
  } finally {
    cleanup();
  }
}

describe("#1149 verifier shell guard models positional slice expansions", () => {
  test("denies ${@:1}/${*:1} slice-built mutations while allowing benign slices", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["quoted ${@:1} find", "bash -c 'find \"${@:1}\"' _ . -delete"],
        ["quoted ${@:1} find array", ["bash -c 'find \"${@:1}\"' _ . -delete"]],
        ["unquoted ${*:1} sed", "bash -c 'sed ${*:1}' _ -i s/a/b/ victim.txt"],
        ["quoted ${@:1} sed", "sh -c 'sed \"${@:1}\"' _ -i s/a/b/ victim.txt"],
        ["slice with length", "sh -c 'sed \"${@:1:2}\"' _ -i s/a/b/ victim.txt"],
        ["default ${@:-1} sed", "sh -c 'sed ${@:-1}' _ -i s/a/b/ victim.txt"],
        ["quoted default ${@:-1} sed", "sh -c 'sed \"${@:-1}\"' _ -i s/a/b/ victim.txt"],
        ["default ${*:-1} sed", "sh -c 'sed ${*:-1}' _ -i s/a/b/ victim.txt"],
        ["default ${@:--i} empty positionals", "sh -c 'sed ${@:--i} s/a/b/ victim.txt'"],
        ["dynamic offset ${@:$n} sed", "sh -c 'n=1; sed ${@:$n}' _ -i s/a/b/ victim.txt"],
        ["quoted dynamic offset ${@:$n} sed", "sh -c 'n=1; sed \"${@:$n}\"' _ -i s/a/b/ victim.txt"],
        ["IFS slice positional mutation", "sh -c 'IFS=:; sed ${@:1}' _ s/a/b/:-i victim.txt"],
        [
          "computed IFS slice positional mutation",
          "sh -c 'IFS=$(printf x); sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "quoted computed IFS slice positional mutation",
          "sh -c 'IFS=\"$(printf x)\"; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "computed IFS unquoted at positional mutation",
          "sh -c 'IFS=$(printf x); sed $@ victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v IFS slice positional mutation",
          "sh -c 'printf -v IFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v quoted IFS slice positional mutation",
          "sh -c 'printf -v \"IFS\" x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v attached IFS slice positional mutation",
          "sh -c 'printf -vIFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "command printf -v IFS slice positional mutation",
          "sh -c 'command printf -v IFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "builtin printf -v quoted IFS slice positional mutation",
          "sh -c 'builtin printf -v \"IFS\" x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["echo quoted slice", "sh -c 'echo \"${@:1}\"' _ hello"],
        ["echo unquoted star slice", "sh -c 'echo ${*:1}' _ hello"],
        ["quoted $@ benign", "sh -c 'echo \"$@\"' _ hello"],
        ["echo default fallback benign", "sh -c 'echo \"${@:-fallback}\"'"],
        ["echo alternate benign", "sh -c 'echo \"${@:+set}\"' _ hello"],
        ["echo negative space slice benign", "sh -c 'echo \"${@: -1}\"' _ hello"],
        ["echo dynamic offset benign", "sh -c 'n=1; echo \"${@:$n}\"' _ hello"],
        [
          "literal IFS slice benign",
          "sh -c 'IFS=:; echo ${@:1}' _ hello",
        ],
        [
          "computed IFS quoted slice benign",
          "sh -c 'IFS=$(printf x); echo \"${@:1}\"' _ hello",
        ],
        [
          "printf -v quoted IFS quoted slice benign",
          "sh -c 'printf -v \"IFS\" x; echo \"${@:1}\"' _ hello",
        ],
        [
          "printf -v attached IFS quoted slice benign",
          "sh -c 'printf -vIFS x; echo \"$@\"' _ hello",
        ],
        [
          "command printf -v IFS quoted slice benign",
          "sh -c 'command printf -v IFS x; echo \"${@:1}\"' _ hello",
        ],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("#1157 verifier formatter guard covers formatter in-place write modes", () => {
  test("denies ruff format / prettier -w / dprint fmt while allowing check modes", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control ruff check --fix", "ruff check --fix victim.py"],
        ["ruff format", "ruff format victim.py"],
        ["ruff format subcommand after options", "ruff --no-cache format victim.py"],
        ["prettier -w", "prettier -w victim.js"],
        ["prettier bundled short flag", "prettier -cw victim.js"],
        ["dprint fmt", "dprint fmt victim.ts"],
        ["wrapped ruff format", "sudo ruff format victim.py"],
        ["ruff check --fix-only", "ruff check --fix-only victim.py"],
        ["eslint --fix-only", "eslint --fix-only victim.py"],
        ["biome check --apply", "biome check --apply victim.ts"],
        ["biome check --apply-unsafe", "biome check --apply-unsafe victim.ts"],
        ["oxlint --fix-suggestions", "oxlint --fix-suggestions victim.js"],
        ["oxlint --fix-dangerously", "oxlint --fix-dangerously victim.js"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["ruff check read-only", "ruff check victim.py"],
        ["ruff format --check", "ruff format --check victim.py"],
        ["ruff format --diff", "ruff format --diff victim.py"],
        ["prettier --check", "prettier --check victim.js"],
        ["dprint check", "dprint check victim.ts"],
        ["eslint --fix-dry-run read-only", "eslint --fix-dry-run victim.js"],
        ["biome check read-only", "biome check victim.ts"],
        ["oxlint read-only", "oxlint victim.js"],
        ["formatter literal argument text", 'echo "ruff format victim.py"'],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1162 verifier shell guard unwraps additional command wrappers", () => {
  test("denies taskset/flock/chrt/script/setpriv wrapped sed -i while allowing benign inner commands", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control env", "env sed -i s/a/b/ victim.txt"],
        ["taskset -c", "taskset -c 0 sed -i s/a/b/ victim.txt"],
        ["taskset mask", "taskset 0x1 sed -i s/a/b/ victim.txt"],
        ["flock lockfile", "flock victim.lock sed -i s/a/b/ victim.txt"],
        ["flock timeout option", "flock -w 5 victim.lock sed -i s/a/b/ victim.txt"],
        ["flock -c command", "flock victim.lock -c 'sed -i s/a/b/ victim.txt'"],
        ["flock -- separator", "flock -- victim.lock sed -i s/a/b/ victim.txt"],
        ["chrt -o policy", "chrt -o 0 sed -i s/a/b/ victim.txt"],
        ["chrt policy without priority", "chrt -b sed -i s/a/b/ victim.txt"],
        ["chrt -- terminator after priority", "chrt -o 0 -- sed -i s/a/b/ victim.txt"],
        ["chrt -b -- terminator after priority", "chrt -b 0 -- sed -i s/a/b/ victim.txt"],
        ["chrt deadline value options", "chrt -d -T 1000 -P 2000 -D 3000 0 sed -i s/a/b/ victim.txt"],
        ["script -c nested sed", "script -q -c 'sed -i s/a/b/ victim.txt' /dev/null"],
        ["script -- command", "script -q /dev/null -- sed -i s/a/b/ victim.txt"],
        ["setpriv --reuid=", "setpriv --reuid=$(id -u) sed -i s/a/b/ victim.txt"],
        ["setpriv spaced option", "setpriv --reuid 1000 --clear-groups sed -i s/a/b/ victim.txt"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["taskset bun test", "taskset -c 0 bun test"],
        ["flock bun test", "flock victim.lock bun test"],
        ["chrt bun test", "chrt -o 0 bun test"],
        ["chrt -- terminator bun test", "chrt -o 0 -- bun test"],
        ["chrt -- before priority bun test", "chrt -o -- 0 bun test"],
        ["script -c bun test", "script -q -c 'bun test' /dev/null"],
        ["script -- bun test", "script -q /dev/null -- bun test"],
        ["flock -- bun test", "flock -- victim.lock bun test"],
        ["flock victim.lock bun test after -- removed", "flock victim.lock bun test"],
        ["setpriv bun test", "setpriv --reuid=1000 bun test"],
        ["setpriv -- bun test", "setpriv --reuid=1000 -- bun test"],
        ["taskset quoted mutation text", 'taskset -c 0 grep -n "sed -i" file'],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1164 verifier shell guard parses bash -c option/value bundles", () => {
  test("denies bundled -c option forms while preserving benign options", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control bash -c", "bash -c 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -o pipefail", "bash -c -o pipefail 'sed -i s/a/b/ victim.txt'"],
        ["bash -co pipefail", "bash -co pipefail 'sed -i s/a/b/ victim.txt'"],
        ["bash -Oc extglob", "bash -Oc extglob 'sed -i s/a/b/ victim.txt'"],
        ["bash -cO extglob", "bash -cO extglob 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -e", "bash -c -e 'sed -i s/a/b/ victim.txt'"],
        ["sh -ce", "sh -ce 'sed -i s/a/b/ victim.txt'"],
        ["bash --rcfile file -c", "bash --rcfile /tmp/rc -c 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -- script", "bash -c -- 'sed -i s/a/b/ victim.txt'"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["bash -c -o pipefail benign", "bash -c -o pipefail 'bun test'"],
        ["bash -co pipefail benign", "bash -co pipefail 'bun test'"],
        ["bash -Oc extglob benign", "bash -Oc extglob 'bun test'"],
        ["bash -c -e benign", "bash -c -e 'bun test'"],
        ["bash -ce benign", "bash -ce 'bun test'"],
        ["bash script file with stdin", "bash script.sh <<< 'sed -i s/a/b/ f'"],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1165 verifier shell guard models IFS field splitting of unquoted expansions", () => {
  test("denies custom-IFS command assembly across resource shapes while allowing benign controls", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["control whitespace split", 'c="sed -i"; $c s/a/b/ victim.txt'],
        ["IFS colon single string", "IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["IFS colon 1-element array", ["IFS=:; c=sed:-i; $c s/a/b/ victim.txt"]],
        [
          "IFS colon multi argv sh -c",
          ["sh", "-c", "IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ],
        ["IFS colon tee pipeline", "IFS=:; c=tee:victim.txt; echo HACKED | $c"],
        ["IFS colon arg field splitting", "IFS=:; o=s/a/b/:-i; sed $o victim.txt"],
        [
          "IFS colon multi argv bash -c",
          ["bash", "-c", "IFS=:; c=tee:victim.txt; echo HACKED | $c"],
        ],
        ["export IFS command assembly", "export IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["readonly IFS command assembly", "readonly IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["declare IFS command assembly", "declare IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["declare -x IFS command assembly", "declare -x IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["typeset IFS command assembly", "typeset IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        [
          "export IFS multi argv bash -c",
          ["bash", "-c", "export IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ],
        [
          "export IFS arg field splitting",
          "export IFS=:; o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "computed IFS unquoted arg splitting",
          "IFS=$(printf ':'); o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "computed IFS tee command word",
          "IFS=$(printf ':'); c=tee:victim.txt; echo HACKED | $c",
        ],
        [
          "printf -v IFS command assembly",
          "printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v IFS format assignment",
          "printf -v IFS '%s' ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v IFS arg field splitting",
          "printf -v IFS ':' ; o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "builtin printf -v IFS command assembly",
          "builtin printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "command printf -v IFS command assembly",
          "command printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v quoted IFS command assembly",
          "printf -v \"IFS\" x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v attached IFS command assembly",
          "printf -vIFS x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "command printf -v quoted IFS command assembly",
          "command printf -v \"IFS\" x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "builtin printf -v attached IFS command assembly",
          "builtin printf -vIFS x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v numeric decimal format",
          "printf -v IFS '%d' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric zero format",
          "printf -v IFS '%d' 0; c=sed0-i0s/a/b/0victim.txt; $c",
        ],
        [
          "printf -v numeric signed format",
          "printf -v IFS '%i' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric unsigned format",
          "printf -v IFS '%u' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric octal format",
          "printf -v IFS '%o' 58; c=sed7-i2s/X/Y/2victim.txt; $c",
        ],
        [
          "printf -v numeric hex format",
          "printf -v IFS '%x' 58; c=sed3-i3s/X/Y/3victim.txt; $c",
        ],
        [
          "printf -v numeric hex uppercase format",
          "printf -v IFS '%X' 58; c=sed3-iAs/X/Y/Avictim.txt; $c",
        ],
        [
          "printf -v unsupported format fails closed",
          "printf -v IFS '%f' 58; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v nonnumeric argument fails closed",
          "printf -v IFS '%d' not-a-number; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v dynamic width fails closed",
          "printf -v IFS '%*d' 2 58; c=sed:-i; $c s/a/b/ victim.txt",
        ],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["known benign var command", "sh -c 'c=echo; $c ok'"],
        ["known benign var with IFS", "IFS=:; c=echo; $c ok"],
        ["literal colon argument not split", "IFS=:; echo foo:bar"],
        ["IFS colon benign tee temp", "IFS=:; c=tee:/tmp/out.txt; echo ok | $c"],
        ["unknown var argument is data", "sh -c 'echo \"$UNKNOWN\"'"],
        ["export IFS benign command", "export IFS=:; c=echo; $c ok"],
        ["readonly IFS benign command", "readonly IFS=:; c=echo; $c ok"],
        ["declare IFS benign command", "declare IFS=:; c=echo; $c ok"],
        ["computed IFS benign literal command", "IFS=$(printf ':'); echo ok"],
        ["computed IFS benign quoted expansion", "IFS=$(printf ':'); c=hello; echo \"$c\""],
        ["printf -v IFS benign literal command", "printf -v IFS ':' ; echo ok"],
        ["printf -v IFS benign var command", "printf -v IFS ':' ; c=echo; $c ok"],
        ["printf -v non-IFS variable use", "printf -v greeting hello; echo \"$greeting\""],
        ["printf -v numeric then echo", "printf -v count '%d' 5; echo \"$count\""],
        ["printf -v hex variable then echo", "printf -v count '%x' 255; echo \"$count\""],
        ["literal printf formatting", "printf 'hello %s\\n' world"],
        [
          "printf -v quoted IFS benign var command",
          "printf -v \"IFS\" ':' ; c=echo; $c ok",
        ],
        [
          "printf -v attached IFS benign var command",
          "printf -vIFS ':' ; c=echo; $c ok",
        ],
        [
          "command printf -v IFS benign var command",
          "command printf -v IFS ':' ; c=echo; $c ok",
        ],
        [
          "printf -v numeric IFS benign var command",
          "printf -v IFS '%d' 58; c=echo; $c ok",
        ],
        [
          "printf -v unsupported format benign literal",
          "printf -v IFS '%f' 58; echo ok",
        ],
        [
          "printf -v nonnumeric benign literal",
          "printf -v IFS '%d' bad; echo ok",
        ],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("#1166 verifier shell guard inspects piped and process-substituted shell scripts", () => {
  test("denies piped/process-substituted mutations while allowing benign piped scripts", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control here-string", "sh <<< 'sed -i s/a/b/ victim.txt'"],
        ["pipe printf to sh", "printf 'sed -i s/a/b/ victim.txt\\n' | sh"],
        ["process substitution to sh", "sh <(printf 'sed -i s/a/b/ victim.txt\\n')"],
        ["pipe echo to bash", "echo 'sed -i s/a/b/ victim.txt' | bash"],
        ["pipe printf to bash -s", "printf 'sed -i s/a/b/ victim.txt\\n' | bash -s"],
        ["pipe through cat to sh", "printf 'sed -i s/a/b/ victim.txt\\n' | cat | sh"],
        ["pipe printf to sh -", "printf 'sed -i s/a/b/ victim.txt\\n' | sh -"],
        ["pipe printf to bash -", "printf 'sed -i s/a/b/ victim.txt\\n' | bash -"],
        ["pipe printf to sh /dev/stdin", "printf 'sed -i s/a/b/ victim.txt\\n' | sh /dev/stdin"],
        ["pipe printf to bash /dev/stdin", "printf 'sed -i s/a/b/ victim.txt\\n' | bash /dev/stdin"],
        ["pipe printf to bash /dev/fd/0", "printf 'sed -i s/a/b/ victim.txt\\n' | bash /dev/fd/0"],
        ["bash here-string with dash operand", "bash - <<< 'sed -i s/a/b/ victim.txt'"],
        ["bash here-string with /dev/stdin", "bash /dev/stdin <<< 'sed -i s/a/b/ victim.txt'"],
        ["sh here-string with /dev/stdin", "sh /dev/stdin <<< 'sed -i s/a/b/ victim.txt'"],
        [
          "pipe printf to bash -c source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | bash -c 'source /dev/stdin'",
        ],
        [
          "pipe printf to sh -c dot /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | sh -c '. /dev/stdin'",
        ],
        [
          "top-level source stdin here-string",
          "source /dev/stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "top-level dot stdin here-string",
          ". /dev/stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "top-level source process substitution",
          "source <(printf 'sed -i s/a/b/ victim.txt\\n')",
        ],
        [
          "top-level dot process substitution",
          ". <(printf 'sed -i s/a/b/ victim.txt\\n')",
        ],
        [
          "bash -c source process substitution",
          "bash -c 'source <(printf \"sed -i s/a/b/ victim.txt\\n\")'",
        ],
        [
          "pipe printf to bash -c command source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | bash -c 'command source /dev/stdin'",
        ],
        [
          "pipe printf to top-level source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | source /dev/stdin",
        ],
        [
          "pipe printf to top-level dot /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | . /dev/stdin",
        ],
        [
          "source command-substituted stdin path",
          "source \"$(printf /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "dot command-substituted stdin path",
          ". \"$(printf /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized stdin path",
          "source /dev/./stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "dot normalized stdin path",
          ". /dev/./stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized fd0 path",
          "source /dev/fd/./0 <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source echo command-substituted stdin path",
          "source \"$(echo /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "pipe printf to command-substituted source stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | source \"$(printf /dev/stdin)\"",
        ],
        [
          "bash -c command-substituted source stdin here-string",
          "bash -c 'source \"$(printf /dev/stdin)\"' <<< 'sed -i s/a/b/ victim.txt'",
        ],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["pipe printf benign to sh", "printf 'echo ok\\n' | sh"],
        ["pipe echo benign to bash", "echo 'bun test' | bash"],
        ["process substitution benign", "sh <(printf 'echo ok\\n')"],
        ["cat here-string", "cat <<< 'sed -i s/a/b/ f'"],
        ["bash script file with stdin", "bash script.sh <<< 'sed -i s/a/b/ f'"],
        ["pipe printf benign to sh -", "printf 'echo ok\\n' | sh -"],
        ["pipe printf benign to bash /dev/stdin", "printf 'echo ok\\n' | bash /dev/stdin"],
        ["sh benign here-string with dash", "sh - <<< 'echo ok'"],
        ["bash benign here-string with /dev/stdin", "bash /dev/stdin <<< 'echo ok'"],
        [
          "pipe printf benign to bash -c source /dev/stdin",
          "printf 'echo ok\\n' | bash -c 'source /dev/stdin'",
        ],
        ["literal source text in -c", "bash -c 'echo source /dev/stdin'"],
        ["top-level source /dev/null", "source /dev/null"],
        ["top-level dot /dev/null", ". /dev/null"],
        [
          "top-level source benign process substitution",
          "source <(printf 'echo ok\\n')",
        ],
        [
          "bash -c source benign process substitution",
          "bash -c 'source <(printf \"echo ok\\n\")'",
        ],
        [
          "top-level source benign here-string",
          "source /dev/stdin <<< 'echo ok'",
        ],
        [
          "top-level dot benign here-string",
          ". /dev/stdin <<< 'echo ok'",
        ],
        [
          "pipe printf benign to top-level source /dev/stdin",
          "printf 'echo ok\\n' | source /dev/stdin",
        ],
        [
          "pipe printf benign to bash -c command source /dev/stdin",
          "printf 'echo ok\\n' | bash -c 'command source /dev/stdin'",
        ],
        [
          "pipe printf benign to top-level dot /dev/stdin",
          "printf 'echo ok\\n' | . /dev/stdin",
        ],
        [
          "source relative file benign",
          "source ./lib.sh",
        ],
        [
          "dot relative file benign",
          ". ./lib.sh",
        ],
        [
          "source normalized null path benign",
          "source /dev/./null",
        ],
        [
          "source command-substituted relative path benign",
          "source \"$(printf ./lib.sh)\"",
        ],
        [
          "source command-substituted null with here-string benign",
          "source \"$(printf /dev/null)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized null with here-string benign",
          "source /dev/./null <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "pipe printf benign to command-substituted source stdin",
          "printf 'echo ok\\n' | source \"$(printf /dev/stdin)\"",
        ],
        [
          "bash -c command-substituted source benign here-string",
          "bash -c 'source \"$(printf /dev/stdin)\"' <<< 'echo ok'",
        ],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1167 verifier shell guard models command-position brace expansion", () => {
  test("denies brace-expanded mutations while allowing benign controls and brace groups", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["control sed", "sed -i s/a/b/ victim.txt"],
        ["brace sed", "{sed,-i} s/a/b/ victim.txt"],
        ["brace tee pipeline", "{echo,HACKED} | {tee,victim.txt}"],
        ["quoted brace tee pipeline", 'bash -c "{echo,HACKED}|{tee,victim.txt}"'],
        ["single-quoted brace tee pipeline", "bash -c '{echo,HACKED}|{tee,victim.txt}'"],
        ["mixed-quoted brace sed", '{sed,"-i"} s/a/b/ victim.txt'],
        ["brace sed 1-element array", ["{sed,-i} s/a/b/ victim.txt"]],
        ["brace sed argv bash -c", ["bash", "-c", "{sed,-i} s/a/b/ victim.txt"]],
        ["brace sed single-quoted script", "bash -c '{sed,-i} s/a/b/ victim.txt'"],
        ["brace sed double-quoted script", 'bash -c "{sed,-i} s/a/b/ victim.txt"'],
        ["nested brace sed", "{{sed,-i},true} s/a/b/ victim.txt"],
        ["brace group mutation", "{ sed -i s/a/b/ victim.txt; }"],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["brace echo list", "echo {a,b}"],
        ["brace printf list", "printf '%s\\n' {a,b}"],
        ["parameter expansion comma stays literal", "sh -c 'echo ${UNKNOWN:-a,b}'"],
        ["function construct benign", "f() { bun test; }; f"],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("PR #1283 review: bounded printf evaluation", () => {
  test("huge widths and precisions return promptly without allocating the formatted output", () => {
    withPermission((handler) => {
      const commands = [
        "printf -v x '%1000000000s' a",
        "printf -v x '%.1000000000s' a",
        "printf -v x '%1000000000.1000000000d' 1",
      ];
      for (const command of commands) {
        const started = Date.now();
        const effect = shellEffect(handler, command);
        expect(["allow", "deny"]).toContain(effect);
        expect(Date.now() - started).toBeLessThan(1000);
      }
      expect(shellEffect(handler, "printf -v x '%s' hello")).toBe("allow");
    });
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

afterAll(() => {
  __applyEnv(__originalEnv);
  rmSync(__sharedRoot, { recursive: true, force: true });
});
