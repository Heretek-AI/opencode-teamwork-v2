import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-23-p2-plugin-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const { addMember, bindMemberSession, createRun, getMember, markMemberKilled, readBoard } = core;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

function scrubbedTestGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd, env: scrubbedTestGitEnv(), encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${String(result.status)}): ${String(result.stderr ?? "")}`);
  }
  return String(result.stdout ?? "").trim();
}

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p3-authz-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function makeGitProject(label: string): string {
  const dir = freshProjectDir(label);
  git(dir, ["init", "-q", "-b", "main", "."]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "Tester"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git(dir, ["add", "seed.txt"]);
  git(dir, ["-c", "user.email=t@example.com", "-c", "user.name=Tester", "commit", "-qm", "seed"]);
  return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface HostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostControl {
  calls: HostCall[];
  sessions: Map<string, Record<string, unknown>>;
}

function newHostControl(): HostControl {
  return { calls: [], sessions: new Map() };
}

let fakeSessionCounter = 0;
type HostFn = (arg?: unknown) => Promise<unknown>;

function fakeSessionApi(host: HostControl): Record<string, HostFn> {
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return isRecord(arg) ? arg : {};
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      fakeSessionCounter += 1;
      const id = `ses_p3_${fakeSessionCounter}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      return { id: `msg_${String(input["sessionID"] ?? "")}`, sessionID: input["sessionID"] };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      const agent =
        existing !== undefined && typeof existing["agent"] === "string" ? existing["agent"] : "worker";
      return {
        id: sessionID,
        agent,
        model: { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2 },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      return [{ role: "user", content: `context-${String(input["sessionID"] ?? "")}` }];
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
      return {};
    },
    interrupt: async (arg?: unknown) => {
      record("interrupt", arg);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      record("remove", arg);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("switchModel", arg);
      return {};
    },
  };
}

function fakeModelApi(host: HostControl): Record<string, HostFn> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return { data: [{ id: "host-model", providerID: "hostprov", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return { data: { id: "host-model", providerID: "hostprov" } };
    },
  };
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: HostControl;
}

function setupSwarm(projectDir: string): Captured {
  const tools: ToolDefinition[] = [];
  const host = newHostControl();
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        });
      },
      execute: {
        before: (_handler: HookHandler) => {},
      },
    },
    permission: {
      hook: (_name: string, _handler: HookHandler) => {},
    },
    session: fakeSessionApi(host),
    model: fakeModelApi(host),
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  plugin.setup(ctx);
  return { ctx, tools, host };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function hostCalls(captured: Captured, method: string): Array<Record<string, unknown>> {
  return captured.host.calls
    .filter((call) => call.api === "session" && call.method === method)
    .map((call) => (isRecord(call.arg) ? call.arg : {}));
}

interface Fixture {
  captured: Captured;
  projectDir: string;
  runId: string;
  runDir: string;
  aliceSession: string;
  bobSession: string;
  frankSession: string;
  graceSession: string;
}

function setupFixture(label: string): Fixture {
  const projectDir = freshProjectDir(label);
  const captured = setupSwarm(projectDir);
  const handle = createRun(projectDir, { goal: `p3-655-${label}` });
  const aliceSession = "ses_p3_alice";
  addMember(handle.runDir, { name: "alice" });
  bindMemberSession(handle.runDir, "alice", aliceSession, "worker");
  const bobSession = "ses_p3_bob";
  addMember(handle.runDir, { name: "bob", parentMember: "alice" });
  bindMemberSession(handle.runDir, "bob", bobSession, "worker");
  const frankSession = "ses_p3_frank";
  addMember(handle.runDir, { name: "frank" });
  bindMemberSession(handle.runDir, "frank", frankSession, "worker");
  const graceSession = "ses_p3_grace";
  addMember(handle.runDir, { name: "grace", parentMember: "frank" });
  bindMemberSession(handle.runDir, "grace", graceSession, "worker");
  return {
    captured,
    projectDir,
    runId: handle.runId,
    runDir: handle.runDir,
    aliceSession,
    bobSession,
    frankSession,
    graceSession,
  };
}

describe("#655 P3 killed parent retains no kill/prompt/model authority over children", () => {
  test("killed parent alice (bound session survives) is denied prompt/model/kill on child bob with no side effects", async () => {
    const fx = setupFixture("killed-parent");
    const { captured, runId, runDir } = fx;
    markMemberKilled(runDir, "alice");
    expect(getMember(runDir, "alice").state).toBe("killed");
    expect(getMember(runDir, "alice").sessionID).toBe(fx.aliceSession);
    const killedCtx = { agent: "worker", sessionID: fx.aliceSession };
    const boardBefore = readBoard(runDir, 0).length;

    const promptError = expectError(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "bob", text: "dead parent prompt" },
        killedCtx,
      ),
    );
    expect(promptError).toContain("killed");
    expect(promptError).toContain("binding is the authority");

    const modelError = expectError(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId, name: "bob", model: { id: "host-model", providerID: "hostprov" } },
        killedCtx,
      ),
    );
    expect(modelError).toContain("killed");
    expect(modelError).toContain("binding is the authority");

    const killError = expectError(
      await toolByName(captured.tools, "swarm_kill").execute({ runId, name: "bob" }, killedCtx),
    );
    expect(killError).toContain("killed");
    expect(killError).toContain("binding is the authority");

    // No side effects from any denied killed-parent attempt.
    expect(hostCalls(captured, "prompt").filter((arg) => arg["sessionID"] === fx.bobSession)).toHaveLength(0);
    expect(hostCalls(captured, "switchModel").filter((arg) => arg["sessionID"] === fx.bobSession)).toHaveLength(0);
    expect(getMember(runDir, "bob").state).not.toBe("killed");
    expect(readBoard(runDir, 0)).toHaveLength(boardBefore);
  });

  test("controls: live parent frank and genuine coordinator retain kill/prompt/model authority", async () => {
    const fx = setupFixture("live-controls");
    const { captured, runId, runDir } = fx;
    const frankCtx = { agent: "worker", sessionID: fx.frankSession };
    const coordCtx = { agent: "coordinator", sessionID: "ses_p3_genuine_coord" };

    const frankPrompt = expectSuccessJson(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "grace", text: "live parent prompt" },
        frankCtx,
      ),
    );
    expect(frankPrompt["outcome"]).toBe("prompted");

    const frankModel = expectSuccessJson(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId, name: "grace", model: { id: "host-model", providerID: "hostprov" } },
        frankCtx,
      ),
    );
    expect(frankModel["switched"]).toBe("grace");

    const coordPrompt = expectSuccessJson(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "bob", text: "coordinator prompt" },
        coordCtx,
      ),
    );
    expect(coordPrompt["outcome"]).toBe("prompted");

    const coordModel = expectSuccessJson(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId, name: "bob", model: { id: "host-model", providerID: "hostprov" } },
        coordCtx,
      ),
    );
    expect(coordModel["switched"]).toBe("bob");

    const frankKill = expectSuccessJson(
      await toolByName(captured.tools, "swarm_kill").execute({ runId, name: "grace" }, frankCtx),
    );
    expect(frankKill["outcome"]).toBe("killed");
    expect(getMember(runDir, "grace").state).toBe("killed");

    const coordKill = expectSuccessJson(
      await toolByName(captured.tools, "swarm_kill").execute({ runId, name: "bob" }, coordCtx),
    );
    expect(coordKill["outcome"]).toBe("killed");
    expect(getMember(runDir, "bob").state).toBe("killed");
  });
});

describe("#658 P3 plugin swarm_kill preflight surveys inherit members", () => {
  interface InheritFixture {
    captured: Captured;
    projectDir: string;
    runId: string;
    runDir: string;
    seedPath: string;
  }

  function setupInheritFixture(label: string, member: string): InheritFixture {
    const projectDir = makeGitProject(label);
    const captured = setupSwarm(projectDir);
    const handle = createRun(projectDir, { goal: `p3-658-${label}` });
    addMember(handle.runDir, {
      name: member,
      role: "worker",
      parentMember: "coordinator",
      workspace: { mode: "inherit" },
    });
    return {
      captured,
      projectDir,
      runId: handle.runId,
      runDir: handle.runDir,
      seedPath: join(projectDir, "seed.txt"),
    };
  }

  const coordCtx = { agent: "coordinator", sessionID: "ses_p3_658_coord" };

  test("dirty inherit project tree vetoes non-force kill (member not killed); clean control proceeds", async () => {
    const fx = setupInheritFixture("inherit-dirty", "ivy");
    writeFileSync(fx.seedPath, "dirty inherit work\n");

    const dirtyError = expectError(
      await toolByName(fx.captured.tools, "swarm_kill").execute({ runId: fx.runId, name: "ivy" }, coordCtx),
    );
    expect(dirtyError).toMatch(/uncommitted|dirty/i);
    expect(dirtyError).toContain("force:true");
    expect(getMember(fx.runDir, "ivy").state).not.toBe("killed");
    expect(readFileSync(fx.seedPath, "utf8")).toBe("dirty inherit work\n");

    git(fx.projectDir, ["checkout", "--", "seed.txt"]);
    const cleanOut = expectSuccessJson(
      await toolByName(fx.captured.tools, "swarm_kill").execute({ runId: fx.runId, name: "ivy" }, coordCtx),
    );
    expect(cleanOut["outcome"]).toBe("killed");
    expect(getMember(fx.runDir, "ivy").state).toBe("killed");
    // Inherit kill deletes nothing.
    expect(readFileSync(fx.seedPath, "utf8")).toBe("seed\n");
  });

  test("force:true dirty inherit control proceeds without the preflight survey", async () => {
    const fx = setupInheritFixture("inherit-force", "jack");
    writeFileSync(fx.seedPath, "dirty force work\n");

    const forceOut = expectSuccessJson(
      await toolByName(fx.captured.tools, "swarm_kill").execute(
        { runId: fx.runId, name: "jack", force: true },
        coordCtx,
      ),
    );
    expect(forceOut["outcome"]).toBe("killed");
    expect(getMember(fx.runDir, "jack").state).toBe("killed");
    expect(readFileSync(fx.seedPath, "utf8")).toBe("dirty force work\n");
  });

  test("non-git inherit project has no dirty state to survey (clean kill proceeds)", async () => {
    const projectDir = freshProjectDir("inherit-nongit");
    mkdirSync(projectDir, { recursive: true });
    const captured = setupSwarm(projectDir);
    const handle = createRun(projectDir, { goal: "p3-658-inherit-nongit" });
    addMember(handle.runDir, {
      name: "kim",
      role: "worker",
      parentMember: "coordinator",
      workspace: { mode: "inherit" },
    });
    const out = expectSuccessJson(
      await toolByName(captured.tools, "swarm_kill").execute({ runId: handle.runId, name: "kim" }, coordCtx),
    );
    expect(out["outcome"]).toBe("killed");
    expect(getMember(handle.runDir, "kim").state).toBe("killed");
  });
});
