import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, ToolCallContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import { addMember, bindMemberSession, createRun } from "../../src/core/index.ts";

// Isolate the XDG store before importing the plugin (mirrors p3-prompts.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const testRoot = mkdtempSync(join(tmpdir(), "teamwork-p2-session-budget-"));
const xdgDir = join(testRoot, "xdg");
mkdirSync(xdgDir, { recursive: true });
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(testRoot, { recursive: true, force: true });
});

function makeProject(label: string): string {
  const dir = join(testRoot, `project-${label}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface Captured {
  tools: ToolDefinition[];
  getCalls: () => number;
  warnings: string[];
  cleanup: () => void;
}

/**
 * Minimal fake host matching the #719 reproduction: only `session.get` varies
 * per member; every other host method resolves trivially.
 */
function createCaptured(projectDir: string, onGet: (sessionID: string) => Promise<unknown>): Captured {
  let getCalls = 0;
  const warnings: string[] = [];
  const tools: ToolDefinition[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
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
    model: {
      list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
    session: {
      create: async () => ({}),
      prompt: async () => ({}),
      remove: async () => ({}),
      interrupt: async () => ({}),
      wait: async () => ({}),
      context: async () => [],
      switchModel: async () => ({}),
      get: async (arg?: unknown) => {
        getCalls += 1;
        const input =
          arg !== null && typeof arg === "object" ? (arg as Record<string, unknown>) : {};
        return await onGet(String(input["sessionID"] ?? ""));
      },
    },
  };
  let setupCleanup: (() => string[]) | undefined;
  try {
    setupCleanup = plugin.setup(ctx);
  } catch (error) {
    console.warn = originalWarn;
    throw error;
  }
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      setupCleanup?.();
    } finally {
      console.warn = originalWarn;
    }
  };
  return { tools, getCalls: () => getCalls, warnings, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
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

const COORD_CTX: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_budget_top" };

function addBoundMembers(projectDir: string, names: readonly string[]): ReturnType<typeof createRun> {
  const handle = createRun(projectDir, { goal: "status timeout probe" });
  for (const [index, name] of names.entries()) {
    addMember(handle.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
    bindMemberSession(handle.runDir, name, `ses_bound_${index}`, "worker");
  }
  return handle;
}

describe("P2 swarm_status session.get budget and abort (#719)", () => {
  test("already-aborted scan skips every host session.get and still renders all member lines", async () => {
    const project = makeProject("aborted");
    const handle = addBoundMembers(project, ["w0", "w1", "w2", "w3", "w4"]);
    const captured = createCaptured(project, () => new Promise(() => {}));
    try {
      const status = toolByName(captured.tools, "swarm_status");
      const measured = await withHostTimeoutEnv("60", async () => {
        const started = Date.now();
        const result = await status.execute(
          { runId: handle.runId },
          { ...COORD_CTX, signal: { aborted: true } },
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
      expect(captured.getCalls()).toBe(0);
      expect(measured.elapsedMs).toBeLessThan(100);
      expect(
        captured.warnings.some((warn) => warn.includes("swarm_status")),
        `expected a swarm_status WARN, got: ${captured.warnings.join(" | ")}`,
      ).toBe(true);
    } finally {
      captured.cleanup();
    }
  });

  test("active scan runs all session.get lookups in parallel within the per-call budget", async () => {
    const project = makeProject("parallel");
    const handle = addBoundMembers(project, ["w0", "w1", "w2", "w3", "w4"]);
    const captured = createCaptured(project, () => new Promise(() => {}));
    try {
      const status = toolByName(captured.tools, "swarm_status");
      const measured = await withHostTimeoutEnv("60", async () => {
        const started = Date.now();
        const result = await status.execute(
          { runId: handle.runId },
          { ...COORD_CTX, signal: { aborted: false } },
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
      expect(captured.getCalls()).toBe(5);
      expect(measured.elapsedMs).toBeLessThan(200);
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
    const project = makeProject("partial");
    const handle = createRun(project, { goal: "status partial scan probe" });
    for (const [name, sessionID] of [
      ["okone", "ses_partial_ok"],
      ["throwone", "ses_partial_throw"],
      ["hangone", "ses_partial_hang"],
    ] as const) {
      addMember(handle.runDir, { name, role: "worker", workspace: { mode: "inherit" } });
      bindMemberSession(handle.runDir, name, sessionID, "worker");
    }
    addMember(handle.runDir, { name: "unboundone", role: "worker", workspace: { mode: "inherit" } });
    const captured = createCaptured(project, async (sessionID) => {
      if (sessionID === "ses_partial_ok") {
        return {
          time: { busy: 12345, idle: 0 },
          tokens: { input: 10, output: 5, reasoning: 2 },
          model: { id: "host-model" },
        };
      }
      if (sessionID === "ses_partial_throw") {
        throw new Error("host get failed");
      }
      return await new Promise(() => {});
    });
    try {
      const status = toolByName(captured.tools, "swarm_status");
      const text = await withHostTimeoutEnv("60", async () => {
        const result = await status.execute({ runId: handle.runId }, COORD_CTX);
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
