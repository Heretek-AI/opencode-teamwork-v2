import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext } from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin,
// mirroring tests/unit/plugin.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-hooks-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-hooks-proj-"));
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
  // Registrar promises settle on microtasks; a short timer flush (as in
  // the #653 repro) drains chained fall-through attempts deterministically.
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
    expect(toolCalls).toEqual(["execute.before"]);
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
