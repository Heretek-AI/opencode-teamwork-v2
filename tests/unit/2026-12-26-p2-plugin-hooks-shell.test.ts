import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

// Wave P2 regression suite for #819, #820, #821, #822, #828, #878.
// Isolate XDG store/config before importing the plugin (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p2-hooks-shell-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p2-hooks-shell-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

const plugin = (await import("../../src/plugin/index.ts")).default;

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
    expect(toolDisposeCalls).toBe(1);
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
    expect(toolDisposeCalls).toBe(1);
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
    expect(toolDisposeCalls).toBe(1);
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
        { label: "all-string mutation array", resources: ["sed", "-i", "s/a/b/", "x.ts"], expected: "deny" },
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
        ["array-split bash -c", ["bash", "-c", "env", "sed", "-i", "s/a/b/", "f"]],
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
          String((errorValue as Record<string, unknown>)["name"] ?? "") === "ToolDeniedError"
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
