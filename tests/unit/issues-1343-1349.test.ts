import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDoctorInfo, main, type CliIO } from "../../src/cli/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import {
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  loadRun,
  markMemberKilled,
  updateMember,
} from "../../src/core/index.ts";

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
  { id: "teamwork" },
  { id: "teamwork-interviewer" },
  { id: "teamwork-orchestrator" },
  { id: "teamwork-spec-miner" },
  { id: "teamwork-spec-reviewer" },
  { id: "teamwork-test-writer" },
  { id: "teamwork-implementer" },
  { id: "teamwork-reviewer" },
  { id: "teamwork-challenger" },
  { id: "teamwork-critic" },
  { id: "teamwork-auditor" },
  { id: "teamwork-victory-auditor" },
  { id: "teamwork-dependency" },
  { id: "teamwork-explorer" },
  { id: "teamwork-worker" },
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
      "WARN: missing teamwork agents in OpenCode catalog (narrator, monitor, verifier, teamwork, teamwork-interviewer, teamwork-orchestrator, teamwork-spec-miner, teamwork-spec-reviewer, teamwork-test-writer, teamwork-implementer, teamwork-reviewer, teamwork-challenger, teamwork-critic, teamwork-auditor, teamwork-victory-auditor, teamwork-dependency, teamwork-explorer, teamwork-worker) — upgrade to a release with agent.transform or copy agents/*.md into ~/.config/opencode/agents/.",
    );
  });

  test("does not warn when all shipped agents are present in the catalog", async () => {
    const fixture = doctorFixture("agents-ok", "/nonexistent-bin");
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line.includes("missing teamwork agents in OpenCode catalog"))).toBe(false);
    expect(cap.out.some((line) => line.includes("/teamwork agent health"))).toBe(true);
    expect(cap.out.some((line) => line.includes("command registration itself is not probed here"))).toBe(true);
  });

  test("reports an unavailable catalog as unverified instead of all shipped agents missing", async () => {
    const fixture = doctorFixture("agents-unverified", "/nonexistent-bin");
    const cap = captureIO(doctorIO(fixture, null));
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain(
      "WARN: OpenCode agent catalog could not be verified (opencode debug agents probe unavailable or failed) — shipped teamwork agents were not checked.",
    );
    expect(cap.out.some((line) => line.includes("missing teamwork agents in OpenCode catalog"))).toBe(false);
  });

  test("doctor still exits 0 with --mode/--sandbox tokens (doctor flag scan exemption)", async () => {
    const fixture = doctorFixture("doctor-flags", "/nonexistent-bin");
    for (const argv of [["doctor", "--mode", "x"], ["doctor", "--sandbox"]]) {
      const cap = captureIO(doctorIO(fixture));
      expect(await main(argv, cap.io)).toBe(0);
      expect(cap.out.some((line) => line.startsWith("opencode:"))).toBe(true);
      expect(cap.err.join("\n")).not.toContain("unsupported flag");
    }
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


function setupAutoResumeFixture(
  label: string,
  options: {
    session?: Record<string, unknown>;
    model?: Record<string, unknown>;
    provider?: unknown;
    runOptions?: { isolateWorkers?: boolean };
    mcpServers?: readonly string[];
  } = {},
): {
  runId: string;
  runDir: string;
  tools: ToolDefinition[];
  prompts: Array<Record<string, unknown>>;
  permissionHandlers: Array<(event: Record<string, unknown>) => void>;
  cleanup: () => string[];
} {
  const projectDir = makeTemp(`auto-${label}`);
  if (options.mcpServers !== undefined) {
    const servers: Record<string, unknown> = {};
    for (const name of options.mcpServers) servers[name] = { type: "local", command: ["true"] };
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ mcp: { servers } }), "utf8");
  }
  const run = createRun(projectDir, {
    goal: `auto resume ${label}`,
    ...(options.runOptions ?? {}),
  });
  const tools: ToolDefinition[] = [];
  const prompts: Array<Record<string, unknown>> = [];
  const permissionHandlers: Array<(event: Record<string, unknown>) => void> = [];
  let seq = 0;
  const baseSession: Record<string, unknown> = {
    create: async () => {
      seq += 1;
      return { id: `ses_auto_${seq}` };
    },
    prompt: async (arg?: unknown) => {
      prompts.push((arg ?? {}) as Record<string, unknown>);
      return { id: "msg_auto" };
    },
    get: async (arg?: unknown) => ({
      id: String((arg as Record<string, unknown> | undefined)?.["sessionID"] ?? ""),
      model: { id: "m", providerID: "p" },
      time: { idle: 1 },
    }),
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    context: async () => [],
    switchModel: async () => ({}),
  };
  const baseModel: Record<string, unknown> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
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
    permission: {
      hook: (name: string, handler: (event: Record<string, unknown>) => void) => {
        if (name === "evaluate") permissionHandlers.push(handler);
        return { dispose: () => undefined };
      },
    },
    session: { ...baseSession, ...(options.session ?? {}) },
    model: { ...baseModel, ...(options.model ?? {}) },
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
  };
  const cleanup = plugin.setup(ctx);
  return { runId: run.runId, runDir: run.runDir, tools, prompts, permissionHandlers, cleanup };
}

function bindStoppedMember(
  runDir: string,
  name: string,
  extra: Record<string, unknown> = {},
): void {
  addMember(runDir, { name, role: "worker", ...extra });
  bindMemberSession(runDir, name, `ses_${name}`, "worker", { role: "worker" });
  updateMember(runDir, name, { state: "stopped" });
}

function boardPostResult(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

describe("#1348 opt-in auto-resume for stopped bound members", () => {
  test("default autoResume false preserves core refusal for stopped-only mentions", async () => {
    const fx = setupAutoResumeFixture("default");
    try {
      bindStoppedMember(fx.runDir, "alpha");
      const result = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha wake up" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      const text = resultText(result);
      expect(text).toStartWith("ERROR:");
      expect(text).toContain("@alpha addressed nobody (inactive member)");
      expect(fx.prompts).toHaveLength(0);
      expect(getMember(fx.runDir, "alpha").state).toBe("stopped");
    } finally {
      fx.cleanup();
    }
  });

  test("opt-in autoResume true resumes on a direct @name mention only", async () => {
    const fx = setupAutoResumeFixture("direct");
    try {
      bindStoppedMember(fx.runDir, "alpha", { autoResume: true });
      const result = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha please continue" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      const parsed = boardPostResult(result);
      expect(parsed["resumed"]).toEqual(["alpha"]);
      expect(fx.prompts).toHaveLength(1);
      expect(fx.prompts[0]).toEqual({
        sessionID: "ses_alpha",
        text: "[auto-resume] Direct board mention #1 from coordinator: @alpha please continue",
      });
      const member = getMember(fx.runDir, "alpha");
      expect(member.state).toBe("working");
      expect(member.autoResumeCount).toBe(1);
      expect(typeof member.lastAutoResumeAt).toBe("number");
    } finally {
      fx.cleanup();
    }
  });

  test("@all and @prefix non-exact mentions do not auto-resume", async () => {
    const fx = setupAutoResumeFixture("all");
    try {
      bindStoppedMember(fx.runDir, "alpha-1", { autoResume: true });
      addMember(fx.runDir, { name: "alpha-2", role: "worker" });
      const all = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@all everyone check in" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      expect(boardPostResult(all)["resumed"]).toEqual([]);
      const other = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha hello" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      expect(boardPostResult(other)["resumed"]).toEqual([]);
      expect(fx.prompts).toHaveLength(0);
      expect(getMember(fx.runDir, "alpha-1").state).toBe("stopped");
    } finally {
      fx.cleanup();
    }
  });

  test("concurrent board_post mentions reserve auto-resume once (no double prompt)", async () => {
    let releasePrompt: (() => void) | undefined;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const promptCalls: Array<Record<string, unknown>> = [];
    const fx = setupAutoResumeFixture("concurrent", {
      session: {
        prompt: async (arg?: unknown) => {
          promptCalls.push((arg ?? {}) as Record<string, unknown>);
          await promptGate;
          return { id: "msg_auto" };
        },
      },
    });
    try {
      bindStoppedMember(fx.runDir, "alpha", { autoResume: true });
      const first = toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha first" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      for (let i = 0; i < 200 && promptCalls.length === 0; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      expect(promptCalls).toHaveLength(1);
      const second = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha second" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      expect(boardPostResult(second)["resumed"]).toEqual([]);
      releasePrompt?.();
      const firstResult = await first;
      expect(boardPostResult(firstResult)["resumed"]).toEqual(["alpha"]);
      expect(promptCalls).toHaveLength(1);
      const member = getMember(fx.runDir, "alpha");
      expect(member.state).toBe("working");
      expect(member.autoResumeCount).toBe(1);
    } finally {
      fx.cleanup();
    }
  });

  test("member killed during an earlier member's prompt is never prompted", async () => {
    let releasePrompt: (() => void) | undefined;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const promptCalls: Array<Record<string, unknown>> = [];
    const fx = setupAutoResumeFixture("killed-mid-wait", {
      session: {
        prompt: async (arg?: unknown) => {
          promptCalls.push((arg ?? {}) as Record<string, unknown>);
          await promptGate;
          return { id: "msg_auto" };
        },
      },
    });
    try {
      bindStoppedMember(fx.runDir, "alpha", { autoResume: true });
      bindStoppedMember(fx.runDir, "beta", { autoResume: true });
      const pending = toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha @beta status" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      for (let i = 0; i < 200 && promptCalls.length === 0; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      expect(promptCalls).toHaveLength(1);
      markMemberKilled(fx.runDir, "beta");
      releasePrompt?.();
      const result = await pending;
      const parsed = boardPostResult(result);
      expect(parsed["resumed"]).toEqual(["alpha"]);
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0]?.["sessionID"]).toBe("ses_alpha");
      expect(getMember(fx.runDir, "beta").state).toBe("killed");
    } finally {
      fx.cleanup();
    }
  });

  test("prompt failure rolls back the reservation without overwriting newer member state", async () => {
    const fx = setupAutoResumeFixture("rollback", {
      session: {
        prompt: async () => {
          throw new Error("host prompt failed");
        },
      },
    });
    try {
      bindStoppedMember(fx.runDir, "alpha", { autoResume: true });
      const failed = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha retry" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      const parsed = boardPostResult(failed);
      expect(parsed["resumed"]).toEqual([]);
      const skipped = parsed["autoResumeSkipped"] as string[];
      expect(skipped.some((line) => line.includes("prompt failed"))).toBe(true);
      const rolledBack = getMember(fx.runDir, "alpha");
      expect(rolledBack.state).toBe("stopped");
      expect(rolledBack.autoResumeCount ?? 0).toBe(0);
      // #1436: nothing was resumed, so the next mention is tried at once.
      const again = boardPostResult(
        await toolByName(fx.tools, "board_post").execute(
          { runId: fx.runId, from: "coordinator", text: "@alpha retry again" },
          { agent: "coordinator", sessionID: "ses_coord_auto" },
        ),
      );
      expect(String(again["autoResumeSkipped"])).toContain("prompt failed");
    } finally {
      fx.cleanup();
    }

    let rejectPrompt: ((error: Error) => void) | undefined;
    const fx2 = setupAutoResumeFixture("rollback-newer-state", {
      session: {
        prompt: () =>
          new Promise((_resolve, reject) => {
            rejectPrompt = reject;
          }),
      },
    });
    try {
      bindStoppedMember(fx2.runDir, "alpha", { autoResume: true });
      const pending = toolByName(fx2.tools, "board_post").execute(
        { runId: fx2.runId, from: "coordinator", text: "@alpha status" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      for (let i = 0; i < 200 && rejectPrompt === undefined; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      markMemberKilled(fx2.runDir, "alpha");
      rejectPrompt?.(new Error("prompt failed after kill"));
      const result = await pending;
      expect(boardPostResult(result)["resumed"]).toEqual([]);
      expect(getMember(fx2.runDir, "alpha").state).toBe("killed");
    } finally {
      fx2.cleanup();
    }
  });

  test("killed members are never auto-resumed", async () => {
    const fx = setupAutoResumeFixture("killed");
    try {
      bindStoppedMember(fx.runDir, "alpha", { autoResume: true });
      markMemberKilled(fx.runDir, "alpha");
      const result = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha are you there" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      // Core #1113 refuses killed mentions on write; either way never resumed.
      const text = resultText(result);
      if (!text.startsWith("ERROR:")) expect(JSON.parse(text)["resumed"]).toEqual([]);
      else expect(text).toContain("killed member");
      expect(fx.prompts).toHaveLength(0);
      expect(getMember(fx.runDir, "alpha").state).toBe("killed");
    } finally {
      fx.cleanup();
    }
  });

  test("maxAutoResumes cap and 5000ms cooldown block runaway loops with diagnostics", async () => {
    const fx = setupAutoResumeFixture("cap");
    try {
      bindStoppedMember(fx.runDir, "alpha", {
        autoResume: true,
        maxAutoResumes: 1,
        autoResumeCount: 1,
      });
      bindStoppedMember(fx.runDir, "beta", {
        autoResume: true,
        lastAutoResumeAt: Date.now(),
      });
      const result = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha @beta status" },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      const parsed = boardPostResult(result);
      expect(parsed["resumed"]).toEqual([]);
      const skipped = parsed["autoResumeSkipped"] as string[];
      expect(skipped.some((line) => line.includes("alpha") && line.includes("maxAutoResumes"))).toBe(true);
      expect(skipped.some((line) => line.includes("beta") && line.includes("cooldown"))).toBe(true);
      expect(fx.prompts).toHaveLength(0);
      expect(getMember(fx.runDir, "alpha").state).toBe("stopped");
      expect(getMember(fx.runDir, "beta").state).toBe("stopped");
    } finally {
      fx.cleanup();
    }
  });

  test("resumeStopped true on board_post resumes a member without autoResume; swarm_add accepts the opt-in fields", async () => {
    const fx = setupAutoResumeFixture("resume-stopped");
    try {
      bindStoppedMember(fx.runDir, "alpha");
      const manual = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha manual resume", resumeStopped: true },
        { agent: "coordinator", sessionID: "ses_coord_auto" },
      );
      expect(boardPostResult(manual)["resumed"]).toEqual(["alpha"]);
      expect(getMember(fx.runDir, "alpha").state).toBe("working");

      const added = await toolByName(fx.tools, "swarm_add").execute(
        {
          runId: fx.runId,
          name: "beta",
          brief: "work beta",
          autoResume: true,
          maxAutoResumes: 2,
        },
        { agent: "coordinator" },
      );
      expect(resultText(added).startsWith("ERROR:")).toBe(false);
      const beta = getMember(fx.runDir, "beta");
      expect(beta.autoResume).toBe(true);
      expect(beta.maxAutoResumes).toBe(2);
      expect(beta.sessionID).not.toBeNull();
    } finally {
      fx.cleanup();
    }
  });
});

describe("#1346 explicit mode/sandbox diagnostics", () => {
  test("doctor warns for unsupported mode/sandbox config keys in global and project config", async () => {
    const fixture = doctorFixture("mode-config", "/nonexistent-bin");
    writeFileSync(
      fixture.configPath,
      JSON.stringify({
        experimental: { todo: true, subagent_depth: 2 },
        mode: "auto",
        sandbox: true,
      }),
    );
    writeFileSync(
      join(fixture.root, "project", "opencode.json"),
      JSON.stringify({ teamwork: { mode: "plan", sandbox: false } }),
    );
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    const guidance =
      '— OpenCode v2.6.7 has no host mode/sandbox API; use agent frontmatter permissions, --auto, and workspace:"share"|"branch" isolation instead.';
    expect(cap.out).toContain(`WARN: unsupported config key "mode" ${guidance}`);
    expect(cap.out).toContain(`WARN: unsupported config key "sandbox" ${guidance}`);
    expect(cap.out).toContain(`WARN: unsupported config key "teamwork.mode" ${guidance}`);
    expect(cap.out).toContain(`WARN: unsupported config key "teamwork.sandbox" ${guidance}`);
  });

  test("CLI --mode / --sandbox flags are rejected as usage errors with the mapping guidance", async () => {
    for (const argv of [
      ["status", "--mode", "auto"],
      ["run", "create", "goal", "--sandbox"],
      ["post", "run-1", "coordinator", "hi", "--mode=plan"],
    ]) {
      const cap = captureIO({ env: { ...process.env } });
      expect(await main(argv, cap.io)).toBe(2);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err[0]).toContain("OpenCode v2.6.7 has no host mode/sandbox API");
      expect(cap.err[0]).toContain('workspace:"share"|"branch"');
      expect(cap.err.some((line) => line.startsWith("Usage:"))).toBe(true);
    }
  });

  test("plugin run_create/swarm_add keep additionalProperties false and reject mode/sandbox with the explicit hint", async () => {
    const fx = setupAutoResumeFixture("mode-hint");
    try {
      const runCreate = toolByName(fx.tools, "run_create");
      const swarmAdd = toolByName(fx.tools, "swarm_add");
      expect(runCreate.input.additionalProperties).toBe(false);
      expect(swarmAdd.input.additionalProperties).toBe(false);
      expect(runCreate.input.properties["mode"]).toBeUndefined();
      expect(runCreate.input.properties["sandbox"]).toBeUndefined();
      expect(swarmAdd.input.properties["mode"]).toBeUndefined();
      expect(swarmAdd.input.properties["sandbox"]).toBeUndefined();

      const createErr = resultText(
        await runCreate.execute(
          { goal: "x", mode: "auto" },
          { agent: "coordinator", sessionID: "ses_mode_hint" },
        ),
      );
      expect(createErr).toStartWith("ERROR:");
      expect(createErr).toContain('"mode"/"sandbox" has no OpenCode host API');
      expect(createErr).toContain('workspace:"share"|"branch"');

      const addErr = resultText(
        await swarmAdd.execute(
          { runId: fx.runId, name: "beta", brief: "b", sandbox: true },
          { agent: "coordinator" },
        ),
      );
      expect(addErr).toStartWith("ERROR:");
      expect(addErr).toContain('"mode"/"sandbox" has no OpenCode host API');
      expect(addErr).toContain('workspace:"share"|"branch"');
    } finally {
      fx.cleanup();
    }
  });
});


describe("#1345/#1347 feature-detected native fork and host quota", () => {
  test("swarm_add uses native session.fork when present and reports forkMode native", async () => {
    const forkCalls: Array<Record<string, unknown>> = [];
    const fx = setupAutoResumeFixture("fork-native", {
      session: {
        fork: async (arg?: unknown) => {
          forkCalls.push((arg ?? {}) as Record<string, unknown>);
          return { id: "ses_forked_1" };
        },
        context: async () => {
          throw new Error("context should not be called when native fork succeeds");
        },
      },
    });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_source", "worker", { role: "worker" });
      const result = await toolByName(fx.tools, "swarm_add").execute(
        { runId: fx.runId, name: "beta", brief: "work beta", fork: { fromMember: "alpha" } },
        { agent: "coordinator" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as {
        forkMode?: unknown;
        members?: Array<Record<string, unknown>>;
      };
      expect(parsed.forkMode).toBe("native");
      expect(parsed.members?.[0]?.["forkMode"]).toBe("native");
      expect(parsed.members?.[0]?.["sessionID"]).toBe("ses_forked_1");
      expect(forkCalls).toHaveLength(1);
      expect(forkCalls[0]?.["sessionID"]).toBe("ses_source");
      expect(getMember(fx.runDir, "beta").sessionID).toBe("ses_forked_1");
    } finally {
      fx.cleanup();
    }
  });

  test("bound-session fork resume omits unapplied native forkMode and preserves context-injection", async () => {
    const forkCalls: Array<Record<string, unknown>> = [];
    const fx = setupAutoResumeFixture("fork-resume-native", {
      session: {
        fork: async (arg?: unknown) => {
          forkCalls.push((arg ?? {}) as Record<string, unknown>);
          return { id: "ses_fork_unexpected" };
        },
      },
    });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_existing_resume", "worker", { role: "worker" });
      const posted = await toolByName(fx.tools, "board_post").execute(
        { runId: fx.runId, from: "coordinator", text: "@alpha work alpha" },
        { agent: "coordinator", sessionID: "ses_coord_fork_resume" },
      );
      expect(resultText(posted).startsWith("ERROR:")).toBe(false);
      const result = await toolByName(fx.tools, "swarm_add").execute(
        { runId: fx.runId, name: "alpha", brief: "work alpha", fork: { fromMember: "alpha" } },
        { agent: "coordinator" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as {
        forkMode?: unknown;
        members?: Array<Record<string, unknown>>;
      };
      expect(parsed.forkMode).toBeUndefined();
      expect(parsed.members?.[0]?.["forkMode"]).toBeUndefined();
      expect(parsed.members?.[0]?.["resumed"]).toBe(true);
      expect(forkCalls).toHaveLength(0);
      expect(getMember(fx.runDir, "alpha").sessionID).toBe("ses_existing_resume");
    } finally {
      fx.cleanup();
    }

    const fx2 = setupAutoResumeFixture("fork-resume-context", {
      session: {
        context: async () => [{ role: "user", content: "resume source context" }],
      },
    });
    try {
      addMember(fx2.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx2.runDir, "alpha", "ses_existing_context", "worker", { role: "worker" });
      const posted = await toolByName(fx2.tools, "board_post").execute(
        { runId: fx2.runId, from: "coordinator", text: "@alpha work alpha" },
        { agent: "coordinator", sessionID: "ses_coord_fork_context" },
      );
      expect(resultText(posted).startsWith("ERROR:")).toBe(false);
      const result = await toolByName(fx2.tools, "swarm_add").execute(
        { runId: fx2.runId, name: "alpha", brief: "work alpha", fork: { fromMember: "alpha" } },
        { agent: "coordinator" },
      );
      const parsed = JSON.parse(resultText(result)) as {
        forkMode?: unknown;
        members?: Array<Record<string, unknown>>;
      };
      expect(parsed.forkMode).toBe("context-injection");
      expect(parsed.members?.[0]?.["forkMode"]).toBe("context-injection");
      expect(fx2.prompts).toHaveLength(1);
      expect(String(fx2.prompts[0]?.["text"] ?? "")).toContain("resume source context");
    } finally {
      fx2.cleanup();
    }
  });

  test("#1436: a native fork that fails is reported, and the copied context says so", async () => {
    const fx = setupAutoResumeFixture("fork-failed", {
      session: {
        fork: async () => { throw new Error("fork is broken"); },
        context: async () => [{ role: "user", content: "hello source context" }],
      },
    });
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...parts: unknown[]) => { warnings.push(parts.map(String).join(" ")); };
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_source3", "worker", { role: "worker" });
      const text = resultText(await toolByName(fx.tools, "swarm_add").execute(
        { runId: fx.runId, name: "beta", brief: "work beta", fork: { fromMember: "alpha" } },
        { agent: "coordinator" },
      ));
      const parsed = JSON.parse(text) as { forkMode?: unknown; members: Array<Record<string, unknown>> };
      expect(parsed.forkMode).toBe("context-injection");
      expect(String(parsed.members[0]?.["forkNote"])).toContain("fork is broken");
      expect(warnings.some((line) => line.includes("fork is broken"))).toBe(true);
    } finally {
      console.warn = warn;
      fx.cleanup();
    }
  });

  test("#1436: fork {fromMember: \"coordinator\"} means the caller, like fork: \"coordinator\"", async () => {
    const asked: unknown[] = [];
    const fx = setupAutoResumeFixture("fork-coordinator", {
      session: {
        context: async (arg?: unknown) => {
          asked.push((arg as Record<string, unknown>)["sessionID"]);
          return [{ role: "user", content: "coordinator context" }];
        },
      },
    });
    try {
      const text = resultText(await toolByName(fx.tools, "swarm_add").execute(
        { runId: fx.runId, name: "beta", brief: "work beta", fork: { fromMember: "coordinator" } },
        { agent: "coordinator", sessionID: "ses_coord_fork" },
      ));
      expect(text).not.toStartWith("ERROR:");
      expect(asked).toContain("ses_coord_fork");
    } finally {
      fx.cleanup();
    }
  });

  test("swarm_add falls back to context-injection when ctx.session.fork is absent (v2.6.7)", async () => {
    const fx = setupAutoResumeFixture("fork-fallback", {
      session: {
        context: async () => [{ role: "user", content: "hello source context" }],
      },
    });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_source2", "worker", { role: "worker" });
      const result = await toolByName(fx.tools, "swarm_add").execute(
        { runId: fx.runId, name: "beta", brief: "work beta", fork: { fromMember: "alpha" } },
        { agent: "coordinator" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as {
        forkMode?: unknown;
        members?: Array<Record<string, unknown>>;
      };
      expect(parsed.forkMode).toBe("context-injection");
      expect(parsed.members?.[0]?.["forkMode"]).toBe("context-injection");
      expect(fx.prompts).toHaveLength(1);
      expect(String(fx.prompts[0]?.["text"] ?? "")).toContain("hello source context");
    } finally {
      fx.cleanup();
    }
  });

  test("swarm_models renders real host quota fields from model and provider records", async () => {
    const fx = setupAutoResumeFixture("quota", {
      model: {
        list: async () => ({
          data: [
            {
              id: "m1",
              providerID: "p1",
              variants: [],
              quota_remaining: 7,
              quota_resets: "2026-12-29T00:00:00Z",
            },
            { id: "m2", providerID: "p1", variants: ["low"] },
          ],
        }),
        default: async () => ({ data: { id: "m1", providerID: "p1" } }),
      },
      provider: {
        list: async () => ({
          data: [
            {
              id: "p1",
              quota: { remaining: 42, resetsAt: "2026-12-30T00:00:00Z" },
            },
          ],
        }),
      },
    });
    try {
      const text = resultText(
        await toolByName(fx.tools, "swarm_models").execute(
          {},
          { agent: "coordinator", sessionID: "ses_quota_host" },
        ),
      );
      expect(text.startsWith("ERROR:")).toBe(false);
      expect(text).toContain(
        "p1/m1 variants=- quota_remaining=7 quota_resets=2026-12-29T00:00:00Z",
      );
      expect(text).toContain(
        "p1/m2 variants=low quota_remaining=42 quota_resets=2026-12-30T00:00:00Z",
      );
    } finally {
      fx.cleanup();
    }
  });

  test("swarm_models keeps the exact honest degraded fallback on v2.6.7 hosts", async () => {
    const fx = setupAutoResumeFixture("quota-degraded");
    try {
      const text = resultText(
        await toolByName(fx.tools, "swarm_models").execute(
          {},
          { agent: "coordinator", sessionID: "ses_quota_degraded" },
        ),
      );
      expect(text).toContain(
        "p/m variants=- quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)",
      );
      expect(text).not.toMatch(/quota_remaining=\d/);
    } finally {
      fx.cleanup();
    }
  });
});


describe("#1349 worker MCP/plugin isolation", () => {
  test("run_create accepts isolateWorkers and persists it on run.json; swarm_add accepts isolated", async () => {
    const fx = setupAutoResumeFixture("iso-create");
    try {
      const createTool = toolByName(fx.tools, "run_create");
      expect(createTool.input.properties["isolateWorkers"]?.type).toBe("boolean");
      const created = await createTool.execute(
        { goal: "isolated run", isolateWorkers: true },
        { agent: "coordinator", sessionID: "ses_iso_create" },
      );
      const parsed = JSON.parse(resultText(created)) as { runId?: unknown; path?: unknown };
      expect(typeof parsed.path).toBe("string");
      expect(loadRun(parsed.path as string).isolateWorkers).toBe(true);

      const swarmAdd = toolByName(fx.tools, "swarm_add");
      expect(swarmAdd.input.properties["isolated"]?.type).toBe("boolean");
      const added = await swarmAdd.execute(
        { runId: fx.runId, name: "beta", brief: "work", isolated: true },
        { agent: "coordinator" },
      );
      expect(resultText(added).startsWith("ERROR:")).toBe(false);
      expect(getMember(fx.runDir, "beta").isolated).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  test("default isolated false allows worker MCP permission events", () => {
    const fx = setupAutoResumeFixture("iso-default");
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_default", "worker", { role: "worker" });
      const handler = fx.permissionHandlers[0];
      if (handler === undefined) throw new Error("missing permission.evaluate handler");
      const event: Record<string, unknown> = {
        sessionID: "ses_worker_default",
        agent: "worker",
        action: "mcp_tool_call",
        resources: ["*"],
        effect: "allow",
      };
      handler(event);
      expect(event["effect"]).toBe("allow");
      expect(event["denied"]).not.toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  test("#1436: server names match as the host writes them, also when added after start-up", () => {
    const fx = setupAutoResumeFixture("iso-names", { mcpServers: ["my.docs server"] });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker", isolated: true });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_names", "worker", { role: "worker" });
      const handler = fx.permissionHandlers[0]!;
      const effectOf = (action: string): unknown => {
        const event: Record<string, unknown> = {
          sessionID: "ses_worker_names", agent: "worker", action, resources: ["*"], effect: "allow",
        };
        handler(event);
        return event["effect"];
      };
      expect(effectOf("my_docs_server_search")).toBe("deny");
      expect(effectOf("later_search")).toBe("allow");
      writeFileSync(
        join(loadRun(fx.runDir).projectDir, "opencode.json"),
        JSON.stringify({ mcp: { later: { type: "local", command: ["true"] } } }),
      );
      expect(effectOf("later_search")).toBe("deny");
      expect(effectOf("teamwork_board_read")).toBe("allow");
    } finally {
      fx.cleanup();
    }
  });

  test("#1436: when the member records cannot be read, an MCP call is refused and the reason is logged", () => {
    const fx = setupAutoResumeFixture("iso-unreadable");
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...parts: unknown[]) => { warnings.push(parts.map(String).join(" ")); };
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker", isolated: true });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_unreadable", "worker", { role: "worker" });
      writeFileSync(join(fx.runDir, "members.json"), "{broken");
      const event: Record<string, unknown> = {
        sessionID: "ses_worker_unreadable", agent: "worker", action: "mcp_tool", resources: ["*"], effect: "allow",
      };
      fx.permissionHandlers[0]!(event);
      expect(event["effect"]).toBe("deny");
      expect(warnings.some((line) => line.includes("isolated worker"))).toBe(true);
    } finally {
      console.warn = warn;
      fx.cleanup();
    }
  });

  test("isolated worker denies mcp* in permission.evaluate while preserving read/write/shell", () => {
    const fx = setupAutoResumeFixture("iso-member");
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker", isolated: true });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_iso", "worker", { role: "worker" });
      const handler = fx.permissionHandlers[0];
      if (handler === undefined) throw new Error("missing permission.evaluate handler");
      for (const action of ["mcp", "mcp_tool", "mcp:call", "mcp/server", "MCP_UPPER"]) {
        const event: Record<string, unknown> = {
          sessionID: "ses_worker_iso",
          agent: "worker",
          action,
          resources: ["*"],
          effect: "allow",
        };
        handler(event);
        expect(event["effect"], `action ${action}`).toBe("deny");
        expect(event["denied"], `action ${action}`).toBe(true);
      }
      for (const action of ["read", "write", "shell"]) {
        const event: Record<string, unknown> = {
          sessionID: "ses_worker_iso",
          agent: "worker",
          action,
          resources: action === "shell" ? ["echo ok"] : ["*.ts"],
          effect: "allow",
        };
        handler(event);
        expect(event["effect"], `action ${action}`).toBe("allow");
        expect(event["denied"], `action ${action}`).not.toBe(true);
      }
    } finally {
      fx.cleanup();
    }
  });

  test("isolated worker denies recorded spike_echo (<server>_<tool>) from configured MCP config", () => {
    const fx = setupAutoResumeFixture("iso-mcp-action", { mcpServers: ["spike"] });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker", isolated: true });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_spike", "worker", { role: "worker" });
      const handler = fx.permissionHandlers[0];
      if (handler === undefined) throw new Error("missing permission.evaluate handler");
      const event: Record<string, unknown> = {
        sessionID: "ses_worker_spike",
        agent: "worker",
        action: "spike_echo",
        resources: ["*"],
        metadata: { input: { text: "probe" } },
        source: { type: "tool", messageID: "msg_2bf9495e8001sP0V4iAevkubyc", id: "call_2" },
        effect: "allow",
      };
      handler(event);
      expect(event["effect"]).toBe("deny");
      expect(event["denied"]).toBe(true);

      const unconfigured: Record<string, unknown> = { ...event, action: "other_echo", effect: "allow" };
      delete unconfigured["denied"];
      handler(unconfigured);
      expect(unconfigured["effect"]).toBe("allow");

      const readEvent: Record<string, unknown> = {
        sessionID: "ses_worker_spike",
        agent: "worker",
        action: "read",
        resources: ["*.ts"],
        effect: "allow",
      };
      handler(readEvent);
      expect(readEvent["effect"]).toBe("allow");
    } finally {
      fx.cleanup();
    }
  });

  test("run-level isolateWorkers true denies MCP permission events for its worker", () => {
    const fx = setupAutoResumeFixture("iso-run-level", { runOptions: { isolateWorkers: true } });
    try {
      addMember(fx.runDir, { name: "alpha", role: "worker" });
      bindMemberSession(fx.runDir, "alpha", "ses_worker_run_iso", "worker", { role: "worker" });
      const handler = fx.permissionHandlers[0];
      if (handler === undefined) throw new Error("missing permission.evaluate handler");
      const mcpEvent: Record<string, unknown> = {
        sessionID: "ses_worker_run_iso",
        agent: "worker",
        action: "mcp_lookup",
        resources: ["*"],
        effect: "allow",
      };
      handler(mcpEvent);
      expect(mcpEvent["effect"]).toBe("deny");
      const readEvent: Record<string, unknown> = {
        sessionID: "ses_worker_run_iso",
        agent: "worker",
        action: "read",
        resources: ["*.ts"],
        effect: "allow",
      };
      handler(readEvent);
      expect(readEvent["effect"]).toBe("allow");
    } finally {
      fx.cleanup();
    }
  });

  test("doctor emits a trust-boundary line when config declares external MCP servers or extra plugins", async () => {
    const fixture = doctorFixture("trust-boundary", "/nonexistent-bin");
    writeFileSync(
      fixture.configPath,
      JSON.stringify({
        experimental: { todo: true, subagent_depth: 2 },
        mcp: { servers: { ext: { type: "local", command: ["true"] } } },
        plugins: ["some-extra-plugin"],
      }),
    );
    const cap = captureIO(doctorIO(fixture));
    expect(await main(["doctor"], cap.io)).toBe(0);
    const line = cap.out.find((entry) => entry.startsWith("INFO: trust boundary"));
    expect(line).toBeDefined();
    expect(line).toContain("inherit host/project plugins and MCP servers unless isolateWorkers: true");
    expect(line).toContain("permission.evaluate");
  });
});
