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
 */
describe("e2e scaffold (M2 placeholder, real runtime in runtime.test.ts)", () => {
  test("plugin loads with id/setup and core VERSION is present", () => {
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
  });

  test("setup registers all 19 tools and ping executes (direct import, no host loader)", async () => {
    const tools: Array<{
      name: string;
      execute: (input: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }> = [];
    const ctx = {
      location: { directory: import.meta.dir },
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: (t: never) => void }) => void) =>
          fn({
            namespace: () => {},
            add: (tool: never) => tools.push(tool as never),
          }),
        execute: { before: () => {} },
      },
      permission: { hook: () => {} },
    };
    const cleanup = plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
    expect(tools.map((tool) => tool.name)).toEqual([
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
    ]);
    const ping = tools.find((tool) => tool.name === "ping");
    if (!ping) throw new Error("ping tool not registered by scaffold setup");
    expect(await ping.execute({ message: "scaffold" })).toEqual({
      content: [{ type: "text", text: "pong:scaffold" }],
    });
    expect(typeof cleanup.hooks["tool.execute.before"]).toBe("function");
    expect(typeof cleanup.hooks["permission.evaluate"]).toBe("function");
  });
});
