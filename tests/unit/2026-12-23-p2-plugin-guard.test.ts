import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import { RunError } from "../../src/core/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-664-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-664-proj-"));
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

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
}

// Minimal fake-ctx mirroring tests/unit/plugin.test.ts: sync transform fire,
// editor.add captures tools, hooks recorded.
function fakeContext(): Captured {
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
  };
  return { ctx, tools, permissionHandlers, beforeHandlers };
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

function pingExecute(): ToolDefinition["execute"] {
  const { ctx, tools } = fakeContext();
  plugin.setup(ctx);
  return toolByName(tools, "ping").execute;
}

/** Input whose `message` getter throws `thrown` — exercises guard()'s catch path. */
function badInputThrowing(thrown: unknown): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, "message", {
    enumerable: true,
    configurable: true,
    get() {
      throw thrown;
    },
  });
  return input;
}

/** Error whose `message` getter returns a non-string value (#664). */
function errorWithMessageValue(value: unknown): Error {
  const err = new Error("placeholder");
  Object.defineProperty(err, "message", {
    enumerable: false,
    configurable: true,
    get: () => value,
  });
  return err;
}

describe("#664 guard() never throws on non-string Error.message", () => {
  test("non-string Error.message (42) resolves ERROR content, never rejects", async () => {
    const execute = pingExecute();
    const err = errorWithMessageValue(42);
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });

  test("non-string Error.message (object) resolves ERROR content, never rejects", async () => {
    const execute = pingExecute();
    const err = errorWithMessageValue({ not: "a string" });
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });

  test("non-string Error.message (symbol) resolves ERROR content, never rejects", async () => {
    const execute = pingExecute();
    const err = errorWithMessageValue(Symbol("boom-symbol"));
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });

  test("non-string RunError.message (42) resolves ERROR content, never rejects", async () => {
    const execute = pingExecute();
    const err = new RunError("invalid_input", "placeholder");
    Object.defineProperty(err, "message", {
      enumerable: false,
      configurable: true,
      get: () => 42,
    });
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });

  test("string Error.message is preserved", async () => {
    const execute = pingExecute();
    const err = errorWithMessageValue("boom-string");
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: boom-string");
  });

  test("long string Error.message is preserved and capped", async () => {
    const execute = pingExecute();
    const err = new Error("x".repeat(600));
    const result = await execute(badInputThrowing(err));
    const text = expectError(result);
    // capErrorText: 512 chars (511 + ellipsis), then "ERROR: " prefix.
    expect(text).toHaveLength("ERROR: ".length + 512);
    expect(text.endsWith("…")).toBe(true);
    expect(text).toContain("x".repeat(100));
  });

  test("revoked-proxy thrown value resolves ERROR: unknown error (control)", async () => {
    const execute = pingExecute();
    const rev = Proxy.revocable({}, {});
    rev.revoke();
    const result = await execute(badInputThrowing(rev.proxy));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });
});
