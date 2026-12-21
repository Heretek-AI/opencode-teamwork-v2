import { describe, expect, test } from "bun:test";
import plugin, { type PluginContext, type ToolDefinition } from "../../src/plugin/index.ts";

function fakeContext() {
  const tools: ToolDefinition[] = [];
  const namespaces: Array<{ name: string; description: string }> = [];
  const ctx: PluginContext = {
    tool: {
      transform: (fn) =>
        fn({
          namespace: (ns) => namespaces.push(ns),
          add: (tool) => tools.push(tool),
        }),
    },
  };
  return { ctx, tools, namespaces };
}

describe("plugin scaffold (GROUND_TRUTH §9 shape)", () => {
  test("default export is a plain object with id + setup, not a callable", () => {
    expect(typeof plugin).toBe("object");
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
  });

  test("setup registers exactly one teamwork_ping tool", () => {
    const { ctx, tools, namespaces } = fakeContext();
    plugin.setup(ctx);
    expect(namespaces).toEqual([{ name: "teamwork", description: expect.any(String) }]);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("ping");
    expect(tools[0]?.options).toEqual({ namespace: "teamwork", codemode: false });
    expect(tools[0]?.input.type).toBe("object");
  });

  test("ping execute replies pong, echoing an optional message", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const execute = tools[0]?.execute;
    if (!execute) throw new Error("ping tool missing");
    const plain = await execute({});
    expect(plain.content).toEqual([{ type: "text", text: "pong" }]);
    const echoed = await execute({ message: "hi" });
    expect(echoed.content).toEqual([{ type: "text", text: "pong:hi" }]);
  });
});
