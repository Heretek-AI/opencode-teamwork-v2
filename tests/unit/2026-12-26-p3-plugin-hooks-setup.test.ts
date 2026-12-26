import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// Wave P3 regression suite for #823, #824, #825, #827.
// Isolate XDG store/config before importing plugin/core (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p3-hooks-setup-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p3-hooks-setup-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

const plugin = (await import("../../src/plugin/index.ts")).default;
const core = await import("../../src/core/index.ts");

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

function asCtx(value: unknown): PluginContext {
  return value as PluginContext;
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

/** Capture `console.warn` lines emitted during `fn` (the loud-signal fallback). */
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
            hook: (_name: string, handler: HookHandler) => {
              beforeHandler = handler;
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
            hook: (_name: string, handler: HookHandler) => {
              beforeHandler = handler;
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
    expect(joined).toContain("[teamwork] registered 19 tools");
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: tool.transform failed: sync commit boom (registered 19 tools)",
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
    expect(lines.filter((line) => line === "[teamwork] registered 19 tools")).toHaveLength(1);
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.namespace failed: ns boom fire2 (registered 19 tools)",
    );
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.namespace failed: ns boom fire3 (registered 19 tools)",
    );
    expect(notes.join("\n")).toContain("editor.add(ping) failed: add boom fire2");
    expect(notes.join("\n")).toContain("editor.add(ping) failed: add boom fire3");
  });

  test("transient fire 1 partial failure recovers to the 19-tool success line on fire 2", () => {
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
    expect(new Set(added).size).toBe(19);
    const joined = lines.join("\n");
    expect(joined).toContain(
      "[teamwork] WARN: tool registration degraded: editor.add(ping) failed: host editor rejected the definition (returned false) (registered 18 tools)",
    );
    expect(joined).toContain("[teamwork] registered 19 tools");
    expect(lines.filter((line) => line === "[teamwork] registered 19 tools")).toHaveLength(1);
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
