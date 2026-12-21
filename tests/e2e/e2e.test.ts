import { describe, expect, test } from "bun:test";
import { VERSION } from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";

/**
 * M2 scaffold E2E: proves the plugin module loads under bun and exposes the
 * §9 `{ id, setup }` shape. M4 replaces this with real OpenCode-runtime
 * tests (plugin auto-load, model actually calling teamwork_ping — §9).
 */
describe("e2e scaffold (M2 placeholder, real runtime in M4)", () => {
  test("plugin loads with id/setup and core VERSION is present", () => {
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
  });
});
