import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext } from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin,
// mirroring tests/unit/2026-12-23-p2-plugin-hooks.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-hooks-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-hooks-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function asCtx(value: unknown): PluginContext {
  return value as PluginContext;
}

async function flushAsyncHooks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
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

const syncTransform = (fn: (e: unknown) => void): void =>
  fn({ namespace: () => {}, add: () => {} });

function countContaining(lines: string[], needle: string): number {
  return lines.filter((line) => line.includes(needle)).length;
}

const PERMISSION_HOOK_LINE = "[teamwork] registered hook: permission hook (evaluate)";
const TOOL_HOOK_LINE = "[teamwork] registered hook: tool hook (execute.before)";
const TOOL_EXECUTE_BEFORE_LINE = "[teamwork] registered hook: tool.execute.before hook";
const TOOLS_LINE = "[teamwork] registered 19 tools";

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
        hook: (_name: string, _h: HookHandler) =>
          new Promise<void>((resolve) => {
            resolveTool = resolve;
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
