import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import { createRun } from "../../src/core/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-664-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-664-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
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

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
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
