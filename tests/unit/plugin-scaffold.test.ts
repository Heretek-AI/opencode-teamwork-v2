import { describe, expect, test } from "bun:test";
import { VERSION } from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";

/** Runs setup against a host that records what it registers. */
function load() {
  const tools: Array<{
    name: string;
    options?: { namespace?: unknown; codemode?: unknown };
    execute: (input: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; metadata?: Record<string, unknown> }>;
  }> = [];
  const namespaceCalls: Array<{ name?: unknown; description?: unknown }> = [];
  type HookHandler = (event: Record<string, unknown>) => void;
  // #647: mirror the real host ToolDomain/permission registrar shapes:
  // `permission.hook("evaluate", handler)` and
  // `tool.hook("execute.before", handler)`; there is no `tool.execute`.
  const permissionHookNames: string[] = [];
  const permissionHandlers: HookHandler[] = [];
  const toolHookNames: string[] = [];
  const toolHandlers: HookHandler[] = [];
  const ctx = {
    location: { directory: import.meta.dir },
    tool: {
      transform: (fn: (editor: { namespace: (ns: never) => void; add: (t: never) => void }) => void) =>
        fn({
          namespace: (ns: never) => namespaceCalls.push(ns as never),
          add: (tool: never) => tools.push(tool as never),
        }),
      hook: (name: string, handler: HookHandler) => {
        toolHookNames.push(name);
        toolHandlers.push(handler);
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHookNames.push(name);
        permissionHandlers.push(handler);
      },
    },
  };
  const cleanup = plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
  return { tools, namespaceCalls, permissionHookNames, permissionHandlers, toolHookNames, toolHandlers, cleanup };
}

/**
 * Direct-import smoke test, run by `bun run check` (it used to sit unrun in
 * `tests/e2e/` and had gone red, #1400): proves the plugin module loads under bun and exposes the
 * §9 `{ id, setup }` shape, and that setup actually registers + executes its
 * tools under a direct import. This file is NOT real-runtime coverage: it
 * never loads through the OpenCode host loader. Real-runtime coverage lives
 * in `tests/e2e/` (installed `opencode` binary, bundled plugin) —
 * do not count this scaffold toward host e2e coverage (#223).
 *
 * #416/#647 retarget: this scaffold asserts HOST-VISIBLE behavior only — the
 * tool inventory as a SET with teamwork namespace + codemode:false options,
 * the namespace declaration, ping execution, hook registration on the real
 * host registrar shapes under the canonical SHORT names
 * (`permission.hook("evaluate")`, `tool.hook("execute.before")`), and the
 * permission.evaluate deny EFFECT when invoked. It no longer treats
 * registration ORDER or the internal cleanup.hooks test seam as the
 * contract; a legitimate reorder stays green, a dropped or renamed tool or
 * hook registration, or a non-denying permission handler fails.
 * tool.execute.before is asserted registered/callable only: the host discards
 * effect/denied there (GROUND_TRUTH §9), so its deny is not claimed as
 * enforcement here.
 */
describe("plugin module loaded directly (real host coverage is in tests/e2e)", () => {
  test("plugin loads with id/setup and core VERSION is present", () => {
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
  });

  test("setup registers all 26 tools (set + namespace/codemode) and ping executes (#416)", async () => {
    const { tools, namespaceCalls, cleanup } = load();
    expect(namespaceCalls).toEqual([{ name: "teamwork", description: expect.any(String) }]);
    const registeredNames = tools.map((tool) => tool.name);
    expect(new Set(registeredNames).size).toBe(registeredNames.length);
    expect(new Set(registeredNames)).toEqual(
      new Set([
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
      ]),
    );
    for (const tool of tools) {
      expect(tool.options).toEqual({ namespace: "teamwork", codemode: false });
    }

    const ping = tools.find((tool) => tool.name === "ping");
    if (!ping) throw new Error("ping tool not registered by scaffold setup");
    const pong = await ping.execute({ message: "scaffold" });
    expect(pong.content).toEqual([{ type: "text", text: "pong:scaffold" }]);
    expect(pong.metadata?.["cliPath"]).toBeString();

    cleanup();
  });

  test("setup registers both hooks and the permission hook denies (#647)", () => {
    const { permissionHookNames, permissionHandlers, toolHookNames, toolHandlers, cleanup } = load();
    // #647: host-visible hook registration happens under the canonical SHORT
    // names on the real host registrar shapes (never the long aliases).
    expect(permissionHookNames).toEqual(["evaluate"]);
    expect(toolHookNames).toEqual(["execute.before", "execute.after"]);
    expect(permissionHookNames).not.toContain("permission.evaluate");
    expect(toolHookNames).not.toContain("tool.execute.before");
    const permission = permissionHandlers[0];
    const before = toolHandlers[0];
    if (!permission || !before) throw new Error("expected registered permission.evaluate and tool.execute.before handlers");

    // permission.evaluate is the host-enforced surface on v2.6.6 (GROUND_TRUTH
    // §9): invoking the registered handler denies narrator shell and allows
    // worker shell.
    const narratorShell: Record<string, unknown> = { agent: "narrator", action: "shell", effect: "allow" };
    permission(narratorShell);
    expect(narratorShell["effect"]).toBe("deny");

    const workerShell: Record<string, unknown> = { agent: "alice", action: "shell", effect: "allow" };
    permission(workerShell);
    expect(workerShell["effect"]).toBe("allow");

    // tool.execute.before: assert only host-visible registration (callable, no
    // throw). The host discards `effect`/`denied` on tool.execute.before
    // (GROUND_TRUTH §9 / src/plugin/index.ts comment above registerHooks);
    // tool-body gates are the enforcement surface, so the handler's internal
    // deny effect is NOT asserted as host enforcement here.
    expect(() => {
      before({ tool: "teamwork_view_write", agent: "alice", effect: "allow" });
    }).not.toThrow();
    cleanup();
  });
});
