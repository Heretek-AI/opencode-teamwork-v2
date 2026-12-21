import { describe, expect, test } from "bun:test";
import {
  doctorLines,
  main,
  parseExperimentalConfig,
  type DoctorInfo,
} from "../../src/cli/index.ts";

describe("cli scaffold", () => {
  test("parseExperimentalConfig reads experimental todo/subagent_depth (§9)", () => {
    expect(parseExperimentalConfig({ experimental: { todo: true, subagent_depth: 2 } })).toEqual({
      todo: true,
      subagentDepth: 2,
    });
    expect(parseExperimentalConfig({ experimental: { todo: false } }).todo).toBe(false);
  });

  test("parseExperimentalConfig is unknown for absent/garbage shapes", () => {
    const unknown = { todo: "unknown", subagentDepth: "unknown" } as const;
    expect(parseExperimentalConfig(null)).toEqual(unknown);
    expect(parseExperimentalConfig({})).toEqual(unknown);
    expect(parseExperimentalConfig({ experimental: { subagent_depth: "2" } })).toEqual(unknown);
  });

  test("doctorLines renders versions + config state", () => {
    const info: DoctorInfo = {
      opencode: "opencode v2.6.6",
      bun: "1.4.4",
      node: "v26.15.1",
      configPath: "/home/x/.config/opencode/opencode.json",
      configFound: true,
      configError: null,
      experimental: { todo: true, subagentDepth: 2 },
    };
    const lines = doctorLines(info);
    expect(lines[0]).toBe("opencode: opencode v2.6.6");
    expect(lines).toContain("experimental.subagent_depth: 2");
  });

  test("no/unknown command prints usage and exits 2", async () => {
    const seen: string[] = [];
    expect(await main([], (line) => seen.push(line))).toBe(2);
    expect(await main(["bogus"], (line) => seen.push(line))).toBe(2);
    expect(seen.every((line) => line.startsWith("Usage:"))).toBe(true);
  });
});
