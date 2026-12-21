import { describe, expect, test } from "bun:test";
import { VERSION, isValidRunId } from "../../src/core/index.ts";

describe("core scaffold", () => {
  test("VERSION is a non-empty semver-like string", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("isValidRunId accepts GROUND_TRUTH §8 ids", () => {
    expect(isValidRunId("run-1")).toBe(true);
    expect(isValidRunId("a")).toBe(true);
    expect(isValidRunId("a".repeat(40))).toBe(true);
  });

  test("isValidRunId rejects invalid ids", () => {
    expect(isValidRunId("")).toBe(false);
    expect(isValidRunId("Run_1")).toBe(false);
    expect(isValidRunId("a".repeat(41))).toBe(false);
    expect(isValidRunId(42)).toBe(false);
    expect(isValidRunId(undefined)).toBe(false);
  });
});
