import { describe, expect, test } from "bun:test";
import { VERSION } from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";

/**
 * M2 scaffold E2E: proves the plugin module loads under bun and exposes the
 * §9 `{ id, setup }` shape, and that setup actually registers + executes its
 * tools under a direct import. This file is NOT real-runtime coverage: it
 * never loads through the OpenCode host loader. Real-runtime coverage lives
 * in `runtime.test.ts` (installed `opencode` binary, bundled plugin) —
 * do not count this scaffold toward host e2e coverage (#223).
 *
 * #416 retarget: this scaffold asserts HOST-VISIBLE behavior only — the
 * tool inventory as a SET with teamwork namespace + codemode:false options,
 * the namespace declaration, ping execution, and the deny EFFECT of the
 * registered permission/before handlers when invoked. It no longer treats
 * registration ORDER or mere handler presence (internal cleanup.hooks
 * shape) as the contract; a legitimate reorder stays green, a dropped or
 * renamed tool or a non-denying handler fails.
 */
describe("e2e scaffold (M2 placeholder, real runtime in runtime.test.ts)", () => {
  test("plugin loads with id/setup and core VERSION is present", () => {
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
  });

  test("setup registers all 19 tools (set + namespace/codemode), ping executes, handlers deny (#416)", async () => {
    const tools: Array<{
      name: string;
      options?: { namespace?: unknown; codemode?: unknown };
      execute: (input: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }> = [];
    const namespaceCalls: Array<{ name?: unknown; description?: unknown }> = [];
    const ctx = {
      location: { directory: import.meta.dir },
      tool: {
        transform: (fn: (editor: { namespace: (ns: never) => void; add: (t: never) => void }) => void) =>
          fn({
            namespace: (ns: never) => namespaceCalls.push(ns as never),
            add: (tool: never) => tools.push(tool as never),
          }),
        execute: { before: () => {} },
      },
      permission: { hook: () => {} },
    };
    const cleanup = plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);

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
      ]),
    );
    for (const tool of tools) {
      expect(tool.options).toEqual({ namespace: "teamwork", codemode: false });
    }

    const ping = tools.find((tool) => tool.name === "ping");
    if (!ping) throw new Error("ping tool not registered by scaffold setup");
    expect(await ping.execute({ message: "scaffold" })).toEqual({
      content: [{ type: "text", text: "pong:scaffold" }],
    });

    // Handler BEHAVIOR, not presence (#416): invoke the registered hooks
    // from cleanup.hooks and assert their deny/allow effects.
    type HookHandler = (event: Record<string, unknown>) => void;
    const permission = cleanup.hooks["permission.evaluate"] as HookHandler | undefined;
    const before = cleanup.hooks["tool.execute.before"] as HookHandler | undefined;
    if (!permission || !before) throw new Error("expected both hook handlers on cleanup.hooks");

    const narratorShell: Record<string, unknown> = { agent: "narrator", action: "shell", effect: "allow" };
    permission(narratorShell);
    expect(narratorShell["effect"]).toBe("deny");

    const workerShell: Record<string, unknown> = { agent: "alice", action: "shell", effect: "allow" };
    permission(workerShell);
    expect(workerShell["effect"]).toBe("allow");

    const gatedWrite: Record<string, unknown> = { tool: "teamwork_view_write", agent: "alice", effect: "allow" };
    before(gatedWrite);
    expect(gatedWrite["effect"]).toBe("deny");
  });
});
