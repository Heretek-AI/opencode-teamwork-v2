import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIO } from "../../../src/cli/index.ts";
import { RunError, createRun } from "../../../src/core/index.ts";

export const PLUGIN_PATH = join(import.meta.dir, "../../../src/plugin/index.ts");
export const CLI_ENTRY = join(import.meta.dir, "../../../src/cli/index.ts");

export function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

export interface TempTracker {
  makeTemp(label: string): string;
  cleanup(): void;
}

export function createTempTracker(prefix: string): TempTracker {
  const roots: string[] = [];
  return {
    makeTemp(label: string): string {
      const root = mkdtempSync(join(tmpdir(), `tw-${prefix}-${label}-`));
      roots.push(root);
      return root;
    },
    cleanup(): void {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface RealRunFixture {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  home: string;
  env: Record<string, string | undefined>;
  handle: ReturnType<typeof createRun>;
}

export function createRealRunFixture(
  makeTemp: (label: string) => string,
  label: string,
  goal = `goal ${label}`,
): RealRunFixture {
  const root = makeTemp(label);
  const project = join(root, "proj");
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  const handle = createRun(project, { goal, xdgDataHome: xdg });
  return { root, xdg, cfg, project, home, env, handle };
}

export function expectUsageError(
  result: { code: number; out: readonly string[]; err: readonly string[] },
  label: string,
): void {
  expect(
    result.code,
    `${label}: exit code (out=${JSON.stringify(result.out)} err=${JSON.stringify(result.err)})`,
  ).toBe(2);
  expect(result.out, `${label}: stdout must be empty`).toEqual([]);
  expect(result.err[0], `${label}: stderr must start with ERROR:`).toStartWith("ERROR:");
  expect(
    result.err.some((line) => line.startsWith("Usage:")),
    `${label}: stderr must include a Usage: line; got ${JSON.stringify(result.err)}`,
  ).toBe(true);
}

export function expectRuntimeError(
  result: { code: number; out: readonly string[]; err: readonly string[] },
  label: string,
): void {
  expect(
    result.code,
    `${label}: exit code (out=${JSON.stringify(result.out)} err=${JSON.stringify(result.err)})`,
  ).toBe(1);
  expect(result.out, `${label}: stdout must be empty`).toEqual([]);
  expect(result.err[0], `${label}: stderr must start with ERROR:`).toStartWith("ERROR:");
  expect(
    result.err.some((line) => line.startsWith("Usage:")),
    `${label}: runtime failure must not print Usage: ${JSON.stringify(result.err)}`,
  ).toBe(false);
}

export function expectRunError(
  fn: () => unknown,
  expected: { code: RunError["code"]; message?: RegExp },
  label: string,
): RunError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof RunError)) {
    throw new Error(
      `${label}: expected RunError(${expected.code}) but got ${
        thrown === undefined ? "a normal return" : String(thrown)
      }`,
    );
  }
  expect(thrown.code, `${label}: RunError code`).toBe(expected.code);
  if (expected.message !== undefined) {
    expect(thrown.message, `${label}: RunError message`).toMatch(expected.message);
  }
  return thrown;
}

export function writeProbeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

export function commandAwareProbe(opencodeVersion: string): (command: string) => string {
  return (command: string) =>
    command === "git" ? "git version 2.56.1" : `opencode v${opencodeVersion}`;
}

export function outputValue(lines: readonly string[], prefix: string): string {
  const line = lines.find((l) => l.startsWith(prefix));
  if (line === undefined) {
    throw new Error(`missing output line prefix ${JSON.stringify(prefix)} in ${JSON.stringify(lines)}`);
  }
  return line.slice(prefix.length).trim();
}

export async function withPrototype<T>(
  props: Record<string, unknown>,
  body: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  try {
    return await body();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, descriptor);
    }
  }
}

const TEST_GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

export function gitExec(cwd: string, args: readonly string[]): void {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of TEST_GIT_LOCATION_ENV_VARS) delete env[name];
  const result = spawnSync("git", [...args], { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${String(result.stderr)}`);
  }
}

