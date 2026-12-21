#!/usr/bin/env bun
/**
 * Thin CLI (GROUND_TRUTH §11). M2 implements only `doctor`:
 * prints opencode/bun/node versions and the `experimental.todo` /
 * `experimental.subagent_depth` values from the OpenCode config when readable.
 * Anything else prints usage and exits 2. `status`/`run` arrive in M4.
 * No host-depth assumption is hardcoded (§9: default is config-gated).
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const USAGE = "Usage: opencode-teamwork <doctor>";

export interface ExperimentalConfig {
  todo: boolean | "unknown";
  subagentDepth: number | "unknown";
}

export function parseExperimentalConfig(raw: unknown): ExperimentalConfig {
  const out: ExperimentalConfig = { todo: "unknown", subagentDepth: "unknown" };
  if (typeof raw !== "object" || raw === null) return out;
  const experimental = (raw as Record<string, unknown>)["experimental"];
  if (typeof experimental !== "object" || experimental === null) return out;
  const cfg = experimental as Record<string, unknown>;
  if (typeof cfg["todo"] === "boolean") out.todo = cfg["todo"];
  // `experimental.subagent_depth` is snake_case in opencode.json (§6/§9).
  const depth = cfg["subagent_depth"];
  if (typeof depth === "number") out.subagentDepth = depth;
  return out;
}

export function opencodeConfigPath(): string {
  const base = process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "opencode", "opencode.json");
}

export interface DoctorInfo {
  opencode: string;
  bun: string;
  node: string;
  configPath: string;
  configFound: boolean;
  configError: string | null;
  experimental: ExperimentalConfig;
}

export function doctorLines(info: DoctorInfo): string[] {
  const lines = [
    `opencode: ${info.opencode}`,
    `bun: ${info.bun}`,
    `node: ${info.node}`,
    `config: ${info.configPath} (${info.configFound ? "found" : "not found"})`,
  ];
  if (info.configError !== null) lines.push(`config error: ${info.configError}`);
  lines.push(`experimental.todo: ${String(info.experimental.todo)}`);
  lines.push(`experimental.subagent_depth: ${String(info.experimental.subagentDepth)}`);
  return lines;
}

function opencodeVersion(): string {
  try {
    const result = Bun.spawnSync(["opencode", "--version"], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) return "not found";
    return String(result.stdout).trim().split("\n")[0] ?? "not found";
  } catch {
    return "not found";
  }
}

function collectDoctorInfo(): DoctorInfo {
  const configPath = opencodeConfigPath();
  let configFound = false;
  let configError: string | null = null;
  let experimental: ExperimentalConfig = { todo: "unknown", subagentDepth: "unknown" };
  if (existsSync(configPath)) {
    configFound = true;
    try {
      experimental = parseExperimentalConfig(JSON.parse(readFileSync(configPath, "utf8")) as unknown);
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    opencode: opencodeVersion(),
    bun: Bun.version,
    node: process.version,
    configPath,
    configFound,
    configError,
    experimental,
  };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  print: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  if (argv[0] === "doctor") {
    for (const line of doctorLines(collectDoctorInfo())) print(line);
    return 0;
  }
  print(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exit(await main());
}
