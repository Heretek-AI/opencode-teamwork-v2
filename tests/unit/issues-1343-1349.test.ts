import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDoctorInfo, main, type CliIO } from "../../src/cli/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";

const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const sharedRoot = mkdtempSync(join(tmpdir(), "teamwork-issues-1343-"));
const sharedXdg = join(sharedRoot, "xdg");
const sharedConfig = join(sharedRoot, "config");
mkdirSync(sharedXdg, { recursive: true });
mkdirSync(sharedConfig, { recursive: true });
process.env["XDG_DATA_HOME"] = sharedXdg;
process.env["XDG_CONFIG_HOME"] = sharedConfig;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const { resolveBundledCliPath } = pluginModule;

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(sharedRoot, { recursive: true, force: true });
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-issues-1343-${label}-`));
  tempRoots.push(root);
  return root;
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

const FULL_AGENT_CATALOG = JSON.stringify([
  { id: "coordinator" },
  { id: "worker" },
  { id: "narrator" },
  { id: "monitor" },
  { id: "verifier" },
]);

function baselineProbe(command: string): string {
  return command === "git" ? "git version 2.56.1" : "opencode v2.6.7";
}

function doctorFixture(label: string, pathValue: string, agentsCatalog?: string | null): {
  root: string;
  env: Record<string, string | undefined>;
  configPath: string;
  pluginPath: string;
} {
  const root = makeTemp(label);
  const project = join(root, "project");
  const configDir = join(root, "config", "opencode");
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  mkdirSync(project, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  const configPath = join(configDir, "opencode.json");
  writeFileSync(
    configPath,
    JSON.stringify({ experimental: { todo: true, subagent_depth: 2 } }),
  );
  const pluginPath = join(project, ".opencode", "plugins", "teamwork.js");
  mkdirSync(join(project, ".opencode", "plugins"), { recursive: true });
  writeFileSync(pluginPath, "export default { id: 'teamwork', setup() {} };\n");
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: join(root, "config"),
    PATH: pathValue,
  };
  return { root, env, configPath, pluginPath };
}

function doctorIO(
  fixture: ReturnType<typeof doctorFixture>,
  agentsCatalog: string | null = FULL_AGENT_CATALOG,
): CliIO {
  return {
    env: fixture.env,
    projectDir: join(fixture.root, "project"),
    probeVersion: baselineProbe,
    bunVersion: "1.4.4",
    nodeVersion: "v26.15.1",
    configPath: fixture.configPath,
    pluginPath: fixture.pluginPath,
    agentsCatalog,
  };
}

describe("#1343 doctor install ergonomics warnings", () => {
  test("warns when opencode-teamwork CLI is missing from PATH", async () => {
    const emptyBin = join(makeTemp("path-empty"), "bin");
    mkdirSync(emptyBin, { recursive: true });
    const fixture = doctorFixture("path-missing", emptyBin);
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain(
      'WARN: opencode-teamwork CLI not found on PATH — run "bun add -g @heretek-ai/opencode-teamwork-v2" (or "bun link" in a checkout).',
    );
    expect(collectDoctorInfo(doctorIO(fixture)).cliPath).toBeNull();
  });

  test("does not warn when opencode-teamwork resolves on PATH", async () => {
    const binDir = join(makeTemp("path-present"), "bin");
    mkdirSync(binDir, { recursive: true });
    const cliPath = join(binDir, "opencode-teamwork");
    writeFileSync(cliPath, "#!/bin/sh\nexit 0\n");
    chmodSync(cliPath, 0o755);
    const fixture = doctorFixture("path-ok", binDir);
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line.includes("opencode-teamwork CLI not found on PATH"))).toBe(false);
    expect(collectDoctorInfo(doctorIO(fixture)).cliPath).toBe(cliPath);
  });

  test("warns when the OpenCode catalog is missing shipped teamwork agents", async () => {
    const fixture = doctorFixture("agents-missing", "/nonexistent-bin");
    const cap = captureIO(
      doctorIO(fixture, JSON.stringify([{ id: "coordinator" }, { id: "worker" }])),
    );
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain(
      "WARN: missing teamwork agents in OpenCode catalog (narrator, monitor, verifier) — upgrade to a release with agent.transform or copy agents/*.md into ~/.config/opencode/agents/.",
    );
  });

  test("does not warn when all five agents are present in the catalog", async () => {
    const fixture = doctorFixture("agents-ok", "/nonexistent-bin");
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line.includes("missing teamwork agents in OpenCode catalog"))).toBe(false);
  });

  test("warns on stale legacy ~/.config/opencode/teamwork.json", async () => {
    const fixture = doctorFixture("legacy-config", "/nonexistent-bin");
    writeFileSync(join(fixture.root, "config", "opencode", "teamwork.json"), '{"version":"1.0.3"}\n');
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain(
      "WARN: stale legacy ~/.config/opencode/teamwork.json detected (unused by v1.3+; safe to archive or remove).",
    );
    expect(collectDoctorInfo(doctorIO(fixture)).legacyTeamworkConfigPath).toBe(
      join(fixture.root, "config", "opencode", "teamwork.json"),
    );
  });
});

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function setupPluginContext(): { tools: ToolDefinition[]; cleanup: () => string[] } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: makeTemp("plugin-project") },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => undefined,
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      hook: () => ({ dispose: () => undefined }),
    },
    permission: { hook: () => ({ dispose: () => undefined }) },
    agent: {
      transform: (fn: (editor: unknown) => void) => {
        fn({ get: () => undefined, update: () => undefined });
        return { dispose: () => undefined };
      },
    },
  };
  return { tools, cleanup: plugin.setup(ctx) };
}

describe("#1343 teamwork_ping cliPath diagnostic", () => {
  test("ping includes cliPath metadata without changing the pong text", async () => {
    const { tools, cleanup } = setupPluginContext();
    try {
      const result = await toolByName(tools, "ping").execute({}, {
        agent: "coordinator",
        sessionID: "ses_1343_ping",
      });
      expect(resultText(result)).toBe("pong");
      const cliPath = result.metadata?.["cliPath"];
      expect(typeof cliPath).toBe("string");
      expect(cliPath).not.toBe("");
    } finally {
      cleanup();
    }
  });

  test("resolveBundledCliPath returns an existing cli/index.js or null", () => {
    const resolved = resolveBundledCliPath();
    if (resolved !== null) expect(resolved.endsWith(join("cli", "index.js"))).toBe(true);
    else expect(resolved).toBeNull();
  });
});
