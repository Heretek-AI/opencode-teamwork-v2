// Consolidated plugin domain suite generated from chronological test shards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunError, addMember, appendBoardMessage, bindMemberSession, createRun, isAllChannelMember, listRuns, loadMembers, markMemberKilled, readBoard, updateMember } from "../../src/core/index.ts";
import { type HookHandler, type PluginContext, type SetupCleanup, type ToolCallContext, type ToolDefinition, type ToolEditor, type ToolInputSchema, type ToolResult } from "../../src/plugin/index.ts";

const __ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "TEAMWORK_HOST_TIMEOUT_MS", "TEAMWORK_TRANSFORM_WATCHDOG_MS", "HOME"] as const;
type __EnvKey = (typeof __ENV_KEYS)[number];
type __EnvSnapshot = Record<__EnvKey, string | undefined>;
function __snapshotEnv(): __EnvSnapshot {
  const snapshot = {} as __EnvSnapshot;
  for (const key of __ENV_KEYS) snapshot[key] = process.env[key];
  return snapshot;
}
function __applyEnv(snapshot: __EnvSnapshot): void {
  for (const key of __ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const __originalEnv = __snapshotEnv();
const __sharedRoot = mkdtempSync(join(tmpdir(), "teamwork-plugin-authz-"));
const __sharedXdg = join(__sharedRoot, "xdg-data");
const __sharedConfig = join(__sharedRoot, "xdg-config");
mkdirSync(__sharedXdg, { recursive: true });
mkdirSync(__sharedConfig, { recursive: true });
process.env["XDG_DATA_HOME"] = __sharedXdg;
process.env["XDG_CONFIG_HOME"] = __sharedConfig;
const __sharedEnv = __snapshotEnv();

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const core = await import("../../src/core/index.ts");

// Shared helpers used across suites in this domain file.
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorOf(out: Record<string, unknown>): { name: string; message: string } {
  const record = asRecord(out["error"]);
  return { name: String(record["name"] ?? ""), message: String(record["message"] ?? "") };
}

describe("bound member coordinator-claim authz (#655)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/p2-plugin-add-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const { addMember, bindMemberSession, createRun, getMember, readBoard } = core;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p2-${label}-`));
  tempDirs.push(dir);
  return dir;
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
      const id = `ses_655_${fakeSessionCounter}`;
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

const PLAN = {
  goal: { title: "ship the ground truth now", line: "l" },
  tasks: { alice: "x" },
  threads: [{ id: "main", title: "m", goal: "g", tasks: ["t1"] }],
};

interface Fixture {
  captured: Captured;
  projectDir: string;
  runId: string;
  runDir: string;
  aliceSession: string;
  bobSession: string;
  frankSession: string;
}

function setupFixture(label: string): Fixture {
  const projectDir = freshProjectDir(label);
  const captured = setupSwarm(projectDir);
  const handle = createRun(projectDir, { goal: `p2-655-${label}` });
  const aliceSession = "ses_655_alice";
  addMember(handle.runDir, { name: "alice" });
  bindMemberSession(handle.runDir, "alice", aliceSession, "worker");
  const bobSession = "ses_655_bob";
  addMember(handle.runDir, { name: "bob" });
  bindMemberSession(handle.runDir, "bob", bobSession, "worker");
  // dave: parentMember null — only a coordinator claim could authorize
  // kill/prompt/model against him.
  addMember(handle.runDir, { name: "dave" });
  const frankSession = "ses_655_frank";
  addMember(handle.runDir, { name: "frank", parentMember: "alice" });
  bindMemberSession(handle.runDir, "frank", frankSession, "worker");
  return {
    captured,
    projectDir,
    runId: handle.runId,
    runDir: handle.runDir,
    aliceSession,
    bobSession,
    frankSession,
  };
}

describe("#655 bound non-coordinator claiming agent coordinator", () => {
  test("bound alice claiming coordinator is denied on kill/title/plan_write/board_post/board_wait/prompt/model", async () => {
    const fx = setupFixture("spoof");
    const { captured, runId, runDir } = fx;
    const spoofCtx = { agent: "coordinator", sessionID: fx.aliceSession };
    const boardBefore = readBoard(runDir, 0).length;

    const planError = expectError(
      await toolByName(captured.tools, "plan_write").execute({ runId, plan: PLAN }, spoofCtx),
    );
    expect(planError).toContain("bound member");

    const titleError = expectError(
      await toolByName(captured.tools, "swarm_title").execute({ runId, title: "spoofed title" }, spoofCtx),
    );
    expect(titleError).toContain("bound member");

    const killError = expectError(
      await toolByName(captured.tools, "swarm_kill").execute({ runId, name: "dave" }, spoofCtx),
    );
    expect(killError).toContain("bound member");
    expect(getMember(runDir, "dave").state).not.toBe("killed");

    const postError = expectError(
      await toolByName(captured.tools, "board_post").execute(
        { runId, from: "coordinator", text: "spoofed as coordinator" },
        spoofCtx,
      ),
    );
    expect(postError).toContain("bound member");

    const waitError = expectError(
      await toolByName(captured.tools, "board_wait").execute(
        { runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 },
        spoofCtx,
      ),
    );
    expect(waitError).toContain("bound member");

    const promptError = expectError(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "bob", text: "spoofed prompt" },
        spoofCtx,
      ),
    );
    expect(promptError).toContain("bound member");

    const modelError = expectError(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId, name: "dave", model: { id: "evil-model", providerID: "hostprov" } },
        spoofCtx,
      ),
    );
    expect(modelError).toContain("bound member");

    // No side effects from any denied spoof attempt.
    expect(readBoard(runDir, 0)).toHaveLength(boardBefore);
    expect(hostCalls(captured, "prompt").filter((arg) => arg["sessionID"] === fx.bobSession)).toHaveLength(0);
    expect(getMember(runDir, "dave").state).not.toBe("killed");
  });

  test("controls: genuine unbound coordinator allowed on every gate; bound alice as herself and as parent unaffected", async () => {
    const fx = setupFixture("controls");
    const { captured, runId, runDir } = fx;
    const coordCtx = { agent: "coordinator", sessionID: "ses_655_genuine_coord" };

    const planOut = expectSuccessJson(
      await toolByName(captured.tools, "plan_write").execute({ runId, plan: PLAN }, coordCtx),
    );
    expect(planOut["ok"]).toBe(true);

    const titleOut = expectSuccessJson(
      await toolByName(captured.tools, "swarm_title").execute({ runId, title: "real title" }, coordCtx),
    );
    expect(titleOut["title"]).toBe("real title");

    const postOut = expectSuccessJson(
      await toolByName(captured.tools, "board_post").execute(
        { runId, from: "coordinator", text: "real coordinator post" },
        coordCtx,
      ),
    );
    expect(postOut["from"]).toBe("coordinator");
    const postSeq = Number(postOut["seq"] ?? 0);

    const waitOut = expectSuccessJson(
      await toolByName(captured.tools, "board_wait").execute(
        { runId, member: "coordinator", sinceSeq: postSeq, timeoutMs: 0 },
        coordCtx,
      ),
    );
    expect(waitOut["outcome"]).toBe("timeout");

    const promptOut = expectSuccessJson(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "bob", text: "real prompt" },
        coordCtx,
      ),
    );
    expect(promptOut["outcome"]).toBe("prompted");

    const modelOut = expectSuccessJson(
      await toolByName(captured.tools, "swarm_model").execute(
        { runId, name: "dave", model: { id: "host-model", providerID: "hostprov" } },
        coordCtx,
      ),
    );
    expect(modelOut["switched"]).toBe("dave");

    // Bound alice with her own agent identity: posting as herself works.
    const aliceCtx = { agent: "alice", sessionID: fx.aliceSession };
    const alicePost = expectSuccessJson(
      await toolByName(captured.tools, "board_post").execute(
        { runId, from: "alice", text: "alice checking in" },
        aliceCtx,
      ),
    );
    expect(alicePost["from"]).toBe("alice");

    // Bound alice as parentMember of frank: parent authority (not a
    // coordinator claim) still prompts her child.
    const frankPrompt = expectSuccessJson(
      await toolByName(captured.tools, "swarm_prompt").execute(
        { runId, name: "frank", text: "parent prompt" },
        aliceCtx,
      ),
    );
    expect(frankPrompt["outcome"]).toBe("prompted");

    // Genuine coordinator kill last (dave is the model/kill target).
    const killOut = expectSuccessJson(
      await toolByName(captured.tools, "swarm_kill").execute({ runId, name: "dave" }, coordCtx),
    );
    expect(killOut["outcome"]).toBe("killed");
    expect(getMember(runDir, "dave").state).toBe("killed");
  });

  test("lead role/agent coordinator bound member is not legit coordinator (spawn doctrine); bound coordinator record is; cross-run spoof denied", async () => {
    const fx = setupFixture("lead");
    const { captured, runId, runDir } = fx;

    // #550 shape: member named "lead" whose registry role AND agent are
    // "coordinator" — spawn denies it (name !== "coordinator"), so the
    // non-spawn gates must too.
    addMember(runDir, { name: "lead", role: "coordinator" });
    bindMemberSession(runDir, "lead", "ses_655_lead", "coordinator");
    const leadRecord = getMember(runDir, "lead");
    expect(leadRecord.role).toBe("coordinator");
    expect(leadRecord.agent).toBe("coordinator");
    const leadCtx = { agent: "coordinator", sessionID: "ses_655_lead" };

    const leadPlan = expectError(
      await toolByName(captured.tools, "plan_write").execute({ runId, plan: PLAN }, leadCtx),
    );
    expect(leadPlan).toContain("bound member");
    const leadPost = expectError(
      await toolByName(captured.tools, "board_post").execute(
        { runId, from: "coordinator", text: "lead spoof" },
        leadCtx,
      ),
    );
    expect(leadPost).toContain("bound member");

    // Cross-run: alice bound in this run claiming coordinator against a
    // second run of the same project is still the bound member (mirrors
    // the #550 spawn fallthrough to the project-wide scan).
    const run2 = createRun(fx.projectDir, { goal: "p2-655-cross-run" });
    addMember(run2.runDir, { name: "dave" });
    const spoofCtx = { agent: "coordinator", sessionID: fx.aliceSession };
    const crossPlan = expectError(
      await toolByName(captured.tools, "plan_write").execute({ runId: run2.runId, plan: PLAN }, spoofCtx),
    );
    expect(crossPlan).toContain("bound member");
    const crossTitle = expectError(
      await toolByName(captured.tools, "swarm_title").execute(
        { runId: run2.runId, title: "cross spoof" },
        spoofCtx,
      ),
    );
    expect(crossTitle).toContain("bound member");
    const crossKill = expectError(
      await toolByName(captured.tools, "swarm_kill").execute({ runId: run2.runId, name: "dave" }, spoofCtx),
    );
    expect(crossKill).toContain("bound member");
    expect(getMember(run2.runDir, "dave").state).not.toBe("killed");

    // Legit bound coordinator record (member name === "coordinator"):
    // binding does not veto a coordinator claim from that session.
    const fx2 = setupFixture("coordrec");
    bindMemberSession(fx2.runDir, "coordinator", "ses_655_coordrec", "coordinator");
    const coordRecCtx = { agent: "coordinator", sessionID: "ses_655_coordrec" };
    const recPlan = expectSuccessJson(
      await toolByName(fx2.captured.tools, "plan_write").execute(
        { runId: fx2.runId, plan: PLAN },
        coordRecCtx,
      ),
    );
    expect(recPlan["ok"]).toBe(true);
    const recWait = expectSuccessJson(
      await toolByName(fx2.captured.tools, "board_wait").execute(
        { runId: fx2.runId, member: "coordinator", sinceSeq: 0, timeoutMs: 0 },
        coordRecCtx,
      ),
    );
    expect(recWait["outcome"]).toBe("timeout");
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("guard error normalization (#664)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin
// (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-664-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-664-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
}

// Minimal fake-ctx mirroring tests/unit/plugin.test.ts: sync transform fire,
// editor.add captures tools, hooks recorded.
function fakeContext(): Captured {
  const tools: ToolDefinition[] = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const beforeHandlers: HookHandler[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        const editor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        };
        fn(editor);
      },
      hook: (name: string, handler: HookHandler) => {
        if (name !== "execute.before") throw new Error(`unexpected tool hook name: ${name}`);
        beforeHandlers.push(handler);
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
  };
  return { ctx, tools, permissionHandlers, beforeHandlers };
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

function pingExecute(): ToolDefinition["execute"] {
  const { ctx, tools } = fakeContext();
  plugin.setup(ctx);
  return toolByName(tools, "ping").execute;
}

/** Input whose `message` getter throws `thrown` — exercises guard()'s catch path. */
function badInputThrowing(thrown: unknown): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, "message", {
    enumerable: true,
    configurable: true,
    get() {
      throw thrown;
    },
  });
  return input;
}

/** Error whose `message` getter returns a non-string value (#664). */
function errorWithMessageValue(value: unknown): Error {
  const err = new Error("placeholder");
  Object.defineProperty(err, "message", {
    enumerable: false,
    configurable: true,
    get: () => value,
  });
  return err;
}

describe("#664 guard() never throws on non-string Error.message", () => {
  test("non-string Error.message variants resolve ERROR content, never reject", async () => {
    const nonStringErrors: Array<[string, Error]> = [
      ["number", errorWithMessageValue(42)],
      ["object", errorWithMessageValue({ not: "a string" })],
      ["symbol", errorWithMessageValue(Symbol("boom-symbol"))],
      [
        "RunError number",
        Object.defineProperty(new RunError("invalid_input", "placeholder"), "message", {
          enumerable: false,
          configurable: true,
          get: () => 42,
        }),
      ],
    ];
    for (const [label, err] of nonStringErrors) {
      const execute = pingExecute();
      const result = await execute(badInputThrowing(err));
      expect(expectError(result), label).toBe("ERROR: unknown error");
    }
  });

  test("string Error.message is preserved", async () => {
    const execute = pingExecute();
    const err = errorWithMessageValue("boom-string");
    const result = await execute(badInputThrowing(err));
    expect(expectError(result)).toBe("ERROR: boom-string");
  });

  test("long string Error.message is preserved and capped", async () => {
    const execute = pingExecute();
    const err = new Error("x".repeat(600));
    const result = await execute(badInputThrowing(err));
    const text = expectError(result);
    // capErrorText: 512 chars (511 + ellipsis), then "ERROR: " prefix.
    expect(text).toHaveLength("ERROR: ".length + 512);
    expect(text.endsWith("…")).toBe(true);
    expect(text).toContain("x".repeat(100));
  });

  test("revoked-proxy thrown value resolves ERROR: unknown error (control)", async () => {
    const execute = pingExecute();
    const rev = Proxy.revocable({}, {});
    rev.revoke();
    const result = await execute(badInputThrowing(rev.proxy));
    expect(expectError(result)).toBe("ERROR: unknown error");
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("killed parent authority and inherit kill (#655)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-23-p2-plugin-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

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

describe("#658 seam: plugin swarm_kill does not veto dirty inherit (core/CLI survey retains the veto)", () => {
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

  // Coordinator seam (#658): the plugin preflight veto for dirty inherit
  // was reverted — inherit kill deletes nothing and the work product
  // already lives in the shared tree, so the veto blocked the normal
  // lifecycle (2 e2e failures). Core/CLI retain the survey veto
  // (pinned in 2026-12-23-p3-git-workspaces.test.ts); plugin kill of a
  // dirty inherit member proceeds and deletes nothing.
  test("dirty inherit project tree does not veto plugin kill; dirty file intact (nothing deleted)", async () => {
    const fx = setupInheritFixture("inherit-dirty", "ivy");
    writeFileSync(fx.seedPath, "dirty inherit work\n");

    const out = expectSuccessJson(
      await toolByName(fx.captured.tools, "swarm_kill").execute({ runId: fx.runId, name: "ivy" }, coordCtx),
    );
    expect(out["outcome"]).toBe("killed");
    expect(getMember(fx.runDir, "ivy").state).toBe("killed");
    expect(readFileSync(fx.seedPath, "utf8")).toBe("dirty inherit work\n");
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
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("authz add, mention/channel caps, CLI pins (#742/#766)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/p2-plugin-add-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-authz-add-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const {
  addMember,
  appendBoardMessage,
  bindMemberSession,
  createRun,
  getMember,
  listMembers,
  listRuns,
  readBoard,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p2-authz-add-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function createGitProject(label: string): string {
  const dir = freshProjectDir(label);
  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (status ${result.status}): ${result.stderr || result.stdout}`,
      );
    }
  };
  git(["init", "-q", "-b", "main", "."]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
  git(["add", "seed.txt"]);
  git(["commit", "-qm", "seed"]);
  return dir;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostOptions {
  coordinatorModel?: { id: string; providerID: string; variant?: string };
  modelList?: Array<Record<string, unknown>>;
  defaultModel?: { id: string; providerID: string };
  sessionPrefix?: string;
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  calls: HostCall[];
}

let sessionSequence = 0;

function fakeContext(projectDir: string, options: HostOptions = {}): Captured {
  const tools: ToolDefinition[] = [];
  const calls: HostCall[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const record = (api: "session" | "model", method: string, arg: unknown): Record<string, unknown> => {
    calls.push({ api, method, arg });
    return isRecord(arg) ? arg : {};
  };
  const coordinatorModel = options.coordinatorModel ?? {
    id: "coord-model",
    providerID: "coord-prov",
    variant: "medium",
  };
  const modelList = options.modelList ?? [
    { id: coordinatorModel.id, providerID: coordinatorModel.providerID, variants: [] },
  ];
  const defaultModel = options.defaultModel ?? { id: "host-default", providerID: "host-prov" };
  const session: Record<string, HostFn> = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      sessionSequence += 1;
      const id = `${options.sessionPrefix ?? "ses_p2authzadd"}_${sessionSequence}`;
      sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("session", "prompt", arg);
      return { id: `msg_${String(input["sessionID"] ?? "")}` };
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = sessions.get(sessionID);
      return {
        id: sessionID,
        agent: typeof existing?.["agent"] === "string" ? existing["agent"] : "coordinator",
        model: coordinatorModel,
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      record("session", "context", arg);
      return [];
    },
    wait: async (arg?: unknown) => {
      record("session", "wait", arg);
      return {};
    },
    interrupt: async (arg?: unknown) => {
      record("session", "interrupt", arg);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      record("session", "remove", arg);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("session", "switchModel", arg);
      return {};
    },
  };
  const model: Record<string, HostFn> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: modelList };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: defaultModel };
    },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools, calls };
}

function setupPlugin(projectDir: string, options: HostOptions = {}): Captured {
  const captured = fakeContext(projectDir, options);
  plugin.setup(captured.ctx);
  return captured;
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
  return captured.calls
    .filter((call) => call.api === "session" && call.method === method)
    .map((call) => (isRecord(call.arg) ? call.arg : {}));
}

function modelListCalls(captured: Captured): number {
  return captured.calls.filter((call) => call.api === "model" && call.method === "list").length;
}

const VALID_VIEW = {
  version: 1,
  as_of_seq: 1,
  updated_at: "2026-12-25T00:00:00.000Z",
  headline: "spoofed",
  phase: { label: "p", index: 1, total: 1 },
  attention: [],
  workstreams: [],
  milestones: [],
  risks: [],
  goal: "g",
  running_summary: "s",
  threads: [{ id: "t1" }],
};

describe("P2 plugin-authz-add regressions", () => {
  describe("#689 swarm_add brief mention/channel cap preflight", () => {
    test("65 distinct mentions in brief is rejected with zero side effects", async () => {
      const projectDir = createGitProject("689-mentions");
      const captured = setupPlugin(projectDir);
      const handle = createRun(projectDir, { goal: "p2-689-mentions" });
      const brief = Array.from({ length: 65 }, (_, index) => `@m${index + 1}`).join(" ");
      expect(new TextEncoder().encode(brief).length).toBeLessThan(65536);
      const add = toolByName(captured.tools, "swarm_add").execute;

      const result = await add(
        {
          runId: handle.runId,
          name: "bob",
          brief,
          workspace: "share",
          model: { id: "m", providerID: "p" },
        },
        { agent: "coordinator", sessionID: "ses_689_mentions_coord" },
      );
      const text = expectError(result);
      expect(text).toMatch(/64|mention|channel|distinct/i);
      expect(hostCalls(captured, "create")).toHaveLength(0);
      expect(listMembers(handle.runDir).map((member) => member.name)).toEqual(["coordinator"]);
      expect(() => getMember(handle.runDir, "bob")).toThrow();
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(existsSync(join(projectDir, ".teamwork-workspaces"))).toBe(false);
    });

    test("65 distinct @#channels in brief is rejected with zero side effects", async () => {
      const projectDir = createGitProject("689-channels");
      const captured = setupPlugin(projectDir);
      const handle = createRun(projectDir, { goal: "p2-689-channels" });
      const brief = Array.from({ length: 65 }, (_, index) => `@#c${index + 1}`).join(" ");
      expect(new TextEncoder().encode(brief).length).toBeLessThan(65536);
      const add = toolByName(captured.tools, "swarm_add").execute;

      const result = await add(
        {
          runId: handle.runId,
          name: "bob",
          brief,
          workspace: "share",
          model: { id: "m", providerID: "p" },
        },
        { agent: "coordinator", sessionID: "ses_689_channels_coord" },
      );
      const text = expectError(result);
      expect(text).toMatch(/64|mention|channel|distinct/i);
      expect(hostCalls(captured, "create")).toHaveLength(0);
      expect(listMembers(handle.runDir).map((member) => member.name)).toEqual(["coordinator"]);
      expect(() => getMember(handle.runDir, "bob")).toThrow();
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(existsSync(join(projectDir, ".teamwork-workspaces"))).toBe(false);
    });
  });

  describe("#741 view_write and coordinator board_read receipt binding veto", () => {
    test("bound worker claiming coordinator/narrator/narrator-2 cannot view_write", async () => {
      const projectDir = freshProjectDir("741-view");
      const handle = createRun(projectDir, { goal: "p2-741-view" });
      addMember(handle.runDir, { name: "alice", role: "worker" });
      const boundSession = "ses_741_view_alice";
      bindMemberSession(handle.runDir, "alice", boundSession, "worker", { role: "worker" });
      // Fresh plugin setup AFTER the core binding: the binding registry, not
      // process-local state, is the authority.
      const captured = setupPlugin(projectDir);
      const viewWrite = toolByName(captured.tools, "view_write").execute;
      const viewPath = join(handle.runDir, "view.json");

      for (const agent of ["coordinator", "narrator", "narrator-2"]) {
        const result = await viewWrite(
          { runId: handle.runId, view: VALID_VIEW },
          { agent, sessionID: boundSession },
        );
        const text = resultText(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("binding is the authority");
        expect(existsSync(viewPath)).toBe(false);
      }
      expect(existsSync(viewPath)).toBe(false);
    });

    test("bound worker claiming coordinator cannot advance coordinator board_read receipt", async () => {
      const projectDir = freshProjectDir("741-read");
      const handle = createRun(projectDir, { goal: "p2-741-read" });
      addMember(handle.runDir, { name: "alice", role: "worker" });
      const boundSession = "ses_741_read_alice";
      bindMemberSession(handle.runDir, "alice", boundSession, "worker", { role: "worker" });
      appendBoardMessage(handle.runDir, { from: "coordinator", text: "seed board post" });
      expect(getMember(handle.runDir, "coordinator").lastReadSeq).toBe(0);
      const captured = setupPlugin(projectDir);
      const boardRead = toolByName(captured.tools, "board_read").execute;

      const result = await boardRead(
        { runId: handle.runId, member: "coordinator", sinceSeq: 0 },
        { agent: "coordinator", sessionID: boundSession },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toContain("binding is the authority");
      expect(getMember(handle.runDir, "coordinator").lastReadSeq).toBe(0);
    });
  });

  test("#742 no-runDir body gates deny registry-bound member claiming coordinator in a fresh process", async () => {
    const projectDir = freshProjectDir("742");
    const handle = createRun(projectDir, { goal: "p2-742-fresh-binding" });
    addMember(handle.runDir, { name: "alice", role: "worker" });
    const boundSession = "ses_742_bound_alice";
    // Bind through core BEFORE plugin setup, with a session id this process
    // never registered in the plugin's bound-member set (fresh/cross-process).
    bindMemberSession(handle.runDir, "alice", boundSession, "worker", { role: "worker" });

    const captured = setupPlugin(projectDir, {
      modelList: [{ id: "host-model", providerID: "hostprov", variants: [] }],
      sessionPrefix: "ses_742_host",
    });
    const spoof = { agent: "coordinator", sessionID: boundSession };
    const runsBefore = listRuns(projectDir).length;
    const pingResult = await toolByName(captured.tools, "ping").execute({}, spoof);
    const createResult = await toolByName(captured.tools, "run_create").execute(
      { goal: "spoofed new run" },
      spoof,
    );
    const listResult = await toolByName(captured.tools, "run_list").execute({}, spoof);
    const modelsResult = await toolByName(captured.tools, "swarm_models").execute({}, spoof);
    const deniedModelListCalls = modelListCalls(captured);

    for (const result of [pingResult, createResult, listResult, modelsResult]) {
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toContain("bound member session");
      expect(text).toContain("binding is the authority");
    }
    expect(listRuns(projectDir).length).toBe(runsBefore);
    expect(deniedModelListCalls).toBe(0);

    // Control: an unbound coordinator caller (not bound to any member) still
    // passes all four no-runDir gates.
    const control = { agent: "coordinator", sessionID: "ses_742_unbound_coord" };
    const controlPing = resultText(await toolByName(captured.tools, "ping").execute({}, control));
    expect(controlPing.startsWith("ERROR:")).toBe(false);
    expect(controlPing).toContain("pong");
    const controlCreate = resultText(
      await toolByName(captured.tools, "run_create").execute({ goal: "legit control run" }, control),
    );
    expect(controlCreate.startsWith("ERROR:")).toBe(false);
    expect(typeof (JSON.parse(controlCreate) as Record<string, unknown>)["runId"]).toBe("string");
    const controlList = resultText(await toolByName(captured.tools, "run_list").execute({}, control));
    expect(controlList.startsWith("ERROR:")).toBe(false);
    const listedRuns = (JSON.parse(controlList) as { runs?: unknown[] }).runs;
    expect(Array.isArray(listedRuns)).toBe(true);
    expect((listedRuns ?? []).length).toBeGreaterThanOrEqual(1);
    const controlModels = resultText(
      await toolByName(captured.tools, "swarm_models").execute({}, control),
    );
    expect(controlModels.startsWith("ERROR:")).toBe(false);
    expect(controlModels).toContain("hostprov/host-model");
    expect(modelListCalls(captured)).toBeGreaterThanOrEqual(1);
  });

  test("#766 board_post denies bound worker claiming monitor while preserving monitor standing-role controls", async () => {
    const projectDir = createGitProject("766");
    const captured = setupPlugin(projectDir);
    const handle = createRun(projectDir, { goal: "p2-766-monitor-claim" });
    addMember(handle.runDir, {
      name: "bob",
      role: "worker",
      parentMember: "coordinator",
      workspace: { mode: "inherit" },
    });
    bindMemberSession(handle.runDir, "bob", "ses_766_bob", "worker", { role: "worker" });
    addMember(handle.runDir, {
      name: "lead",
      role: "coordinator",
      parentMember: "coordinator",
      workspace: { mode: "inherit" },
    });
    bindMemberSession(handle.runDir, "lead", "ses_766_lead", "coordinator", {
      role: "coordinator",
    });
    const boardPost = toolByName(captured.tools, "board_post").execute;

    const forged = await boardPost(
      { runId: handle.runId, from: "monitor", text: "@coordinator forged monitor alert" },
      { agent: "monitor", sessionID: "ses_766_bob" },
    );
    const forgedText = resultText(forged);
    expect(forgedText.startsWith("ERROR:")).toBe(true);
    expect(forgedText).toContain("binding is the authority");
    expect(readBoard(handle.runDir, 0)).toEqual([]);

    // Control: an unbound monitor session claiming monitor may post as monitor.
    const unbound = expectSuccessJson(
      await boardPost(
        { runId: handle.runId, from: "monitor", text: "legit unbound monitor alert" },
        { agent: "monitor", sessionID: "ses_766_monitor_unbound" },
      ),
    );
    expect(unbound["from"]).toBe("monitor");
    expect(unbound["seq"]).toBe(1);

    // Control: a bound monitor member posting as itself succeeds.
    addMember(handle.runDir, {
      name: "monitor",
      role: "monitor",
      parentMember: "coordinator",
      workspace: { mode: "inherit" },
    });
    bindMemberSession(handle.runDir, "monitor", "ses_766_monitor_bound", "monitor", {
      role: "monitor",
    });
    const bound = expectSuccessJson(
      await boardPost(
        { runId: handle.runId, from: "monitor", text: "legit bound monitor alert" },
        { agent: "monitor", sessionID: "ses_766_monitor_bound" },
      ),
    );
    expect(bound["from"]).toBe("monitor");
    expect(bound["seq"]).toBe(2);
    expect(readBoard(handle.runDir, 0).map((message) => message.text)).toEqual([
      "legit unbound monitor alert",
      "legit bound monitor alert",
    ]);
  });

  describe("#772 swarm_add honors CLI-declared model/workspace or refuses conflicts", () => {
    test("omitted model/workspace keeps the CLI-declared model pin and share workspace", async () => {
      const projectDir = createGitProject("772-honor");
      const canonicalProject = realpathSync(projectDir);
      const handle = createRun(projectDir, { goal: "p2-772-honor" });
      const cliModel = { id: "cli-model", providerID: "cli-prov", variant: "high" };
      addMember(handle.runDir, {
        name: "carol",
        role: "worker",
        parentMember: "coordinator",
        workspace: { mode: "share" },
        model: cliModel,
      });
      const storedBefore = getMember(handle.runDir, "carol");
      expect(storedBefore.sessionID).toBeNull();
      expect(storedBefore.model).toEqual(cliModel);
      expect(storedBefore.workspace).toEqual({ mode: "share" });

      const coordinatorModel = {
        id: "coord-model",
        providerID: "coord-prov",
        variant: "medium",
      };
      const captured = setupPlugin(projectDir, {
        coordinatorModel,
        modelList: [
          { id: "coord-model", providerID: "coord-prov", variants: ["medium"] },
          { id: "cli-model", providerID: "cli-prov", variants: ["high"] },
        ],
        sessionPrefix: "ses_772_honor",
      });
      const add = toolByName(captured.tools, "swarm_add").execute;
      const result = await add(
        { runId: handle.runId, name: "carol", brief: "work" },
        { agent: "coordinator", sessionID: "ses_772_coord_honor" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const members = parsed["members"] as Array<Record<string, unknown>>;
      expect(members).toHaveLength(1);
      const member = members[0] ?? {};
      expect(member["name"]).toBe("carol");
      expect(member["model"]).toEqual(cliModel);
      expect(member["workspaceMode"]).toBe("share");
      const expectedSharePath = join(
        canonicalProject,
        ".teamwork-workspaces",
        handle.runId,
        "carol",
      );
      expect(member["workspace"]).toBe(expectedSharePath);

      const creates = hostCalls(captured, "create");
      expect(creates).toHaveLength(1);
      expect(creates[0]?.["model"]).toEqual(cliModel);
      const location = creates[0]?.["location"];
      expect(location).toBeDefined();
      expect((location as Record<string, unknown>)["directory"]).toBe(expectedSharePath);

      const storedAfter = getMember(handle.runDir, "carol");
      expect(storedAfter.sessionID).toBe(String(member["sessionID"] ?? ""));
      expect(storedAfter.model).toEqual(cliModel);
      expect(storedAfter.workspace.mode).toBe("share");
      expect(storedAfter.workspace.path).toBe(expectedSharePath);
    });

    test("conflicting explicit model or workspace on a CLI-added unbound member is a loud ERROR with no side effects", async () => {
      const projectDir = createGitProject("772-conflict");
      const handle = createRun(projectDir, { goal: "p2-772-conflict" });
      const cliModel = { id: "cli-model", providerID: "cli-prov", variant: "high" };
      addMember(handle.runDir, {
        name: "carol",
        role: "worker",
        parentMember: "coordinator",
        workspace: { mode: "share" },
        model: cliModel,
      });
      const coordinatorModel = {
        id: "coord-model",
        providerID: "coord-prov",
        variant: "medium",
      };
      const captured = setupPlugin(projectDir, {
        coordinatorModel,
        modelList: [
          { id: "coord-model", providerID: "coord-prov", variants: ["medium"] },
          { id: "cli-model", providerID: "cli-prov", variants: ["high"] },
        ],
        sessionPrefix: "ses_772_conflict",
      });
      const add = toolByName(captured.tools, "swarm_add").execute;
      const coordCtx = { agent: "coordinator", sessionID: "ses_772_coord_conflict" };

      const modelConflict = await add(
        { runId: handle.runId, name: "carol", brief: "work", model: coordinatorModel },
        coordCtx,
      );
      const modelConflictText = resultText(modelConflict);
      expect(modelConflictText.startsWith("ERROR:")).toBe(true);
      expect(modelConflictText.toLowerCase()).toContain("conflict");
      expect(hostCalls(captured, "create")).toHaveLength(0);
      const storedAfterModelConflict = getMember(handle.runDir, "carol");
      expect(storedAfterModelConflict.sessionID).toBeNull();
      expect(storedAfterModelConflict.model).toEqual(cliModel);
      expect(storedAfterModelConflict.workspace).toEqual({ mode: "share" });
      expect(readBoard(handle.runDir, 0)).toEqual([]);

      const workspaceConflict = await add(
        { runId: handle.runId, name: "carol", brief: "work", workspace: "inherit" },
        coordCtx,
      );
      const workspaceConflictText = resultText(workspaceConflict);
      expect(workspaceConflictText.startsWith("ERROR:")).toBe(true);
      expect(workspaceConflictText.toLowerCase()).toContain("conflict");
      expect(hostCalls(captured, "create")).toHaveLength(0);
      const storedAfterWorkspaceConflict = getMember(handle.runDir, "carol");
      expect(storedAfterWorkspaceConflict.sessionID).toBeNull();
      expect(storedAfterWorkspaceConflict.model).toEqual(cliModel);
      expect(storedAfterWorkspaceConflict.workspace).toEqual({ mode: "share" });
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    });
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("binding uniqueness and killed standing-role refusals (#831/#829/#997)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-23-p2-plugin-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p1-binding-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const {
  RunError,
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  markMemberKilled,
  readBoard,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p1-binding-authz-${label}-`));
  tempDirs.push(dir);
  return dir;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface Captured {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
}

function setupPlugin(projectDir: string): Captured {
  const tools: ToolDefinition[] = [];
  const session: Record<string, HostFn> = {
    create: async () => ({ id: "ses_p1_created", agent: "worker" }),
    prompt: async () => ({ id: "msg_p1" }),
    get: async () => ({
      id: "ses_p1",
      agent: "worker",
      model: { id: "host-model", providerID: "hostprov" },
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
      time: { idle: 1 },
    }),
    context: async () => [],
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [] }),
    default: async () => ({ data: {} }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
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

function expectRunErrorCode(fn: () => unknown, code: "invalid_member"): string {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  expect((caught as InstanceType<typeof RunError>).code).toBe(code);
  return (caught as Error).message;
}

function membersBytes(runDir: string): string {
  return readFileSync(join(runDir, "members.json"), "utf8");
}

describe("#831 killed member sessions cannot rebind or claim standing roles", () => {
  test("bindMemberSession counts killed records in session uniqueness while preserving live idempotent rebind", () => {
    const projectDir = freshProjectDir("core-uniqueness");
    const handle = createRun(projectDir, { goal: "p1-831-core" });
    addMember(handle.runDir, { name: "verifier-1", role: "verifier" });
    addMember(handle.runDir, { name: "verifier-2", role: "verifier" });
    const bound = bindMemberSession(handle.runDir, "verifier-1", "sess-killed-verifier", "verifier");
    markMemberKilled(handle.runDir, "verifier-1");
    const before = membersBytes(handle.runDir);

    const message = expectRunErrorCode(
      () => bindMemberSession(handle.runDir, "verifier-2", "sess-killed-verifier", "verifier"),
      "invalid_member",
    );
    expect(message).toContain("already bound to another member");
    expect(membersBytes(handle.runDir)).toBe(before);
    const sibling = getMember(handle.runDir, "verifier-2");
    expect(sibling.sessionID).toBeNull();
    expect(sibling.state).toBe("waiting");
    expect(getMember(handle.runDir, "verifier-1").sessionID).toBe("sess-killed-verifier");

    // Positive control: a fresh live binding and its same-session/same-member
    // idempotent rebind still work.
    const liveBound = bindMemberSession(handle.runDir, "verifier-2", "sess-live-verifier", "verifier");
    expect(liveBound.sessionID).toBe("sess-live-verifier");
    expect(bindMemberSession(handle.runDir, "verifier-2", "sess-live-verifier", "verifier")).toEqual(liveBound);
    expect(bound.sessionID).toBe("sess-killed-verifier");
  });

  test("killed standing-role session cannot post as an unbound sibling or generic verifier, nor subscribe", async () => {
    const projectDir = freshProjectDir("plugin-standing");
    const captured = setupPlugin(projectDir);
    try {
      const handle = createRun(projectDir, { goal: "p1-831-plugin-stand" });
      addMember(handle.runDir, { name: "verifier-1", role: "verifier" });
      bindMemberSession(handle.runDir, "verifier-1", "sess-killed-verifier", "verifier");
      markMemberKilled(handle.runDir, "verifier-1");
      addMember(handle.runDir, { name: "verifier-2", role: "verifier" });
      addMember(handle.runDir, { name: "verifier", role: "verifier" });
      const created = expectSuccessJson(
        await toolByName(captured.tools, "swarm_channel").execute(
          { runId: handle.runId, op: "create", name: "chan-a", topic: "t" },
          { agent: "coordinator", sessionID: "sess-coord-831" },
        ),
      );
      expect(created["channel"]).toBe("chan-a");
      const before = membersBytes(handle.runDir);
      const killed = { agent: "verifier", sessionID: "sess-killed-verifier" };
      const boardPost = toolByName(captured.tools, "board_post").execute;

      const siblingError = expectError(
        await boardPost(
          { runId: handle.runId, from: "verifier-2", text: "hijacked by killed verifier-1" },
          killed,
        ),
      );
      expect(siblingError.toLowerCase()).toContain("killed");
      expect(siblingError).toContain("binding is the authority");
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(membersBytes(handle.runDir)).toBe(before);
      const sibling = getMember(handle.runDir, "verifier-2");
      expect(sibling.sessionID).toBeNull();
      expect(sibling.state).toBe("waiting");

      const genericError = expectError(
        await boardPost({ runId: handle.runId, from: "verifier", text: "hijack generic" }, killed),
      );
      expect(genericError.toLowerCase()).toContain("killed");
      expect(genericError).toContain("binding is the authority");
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(membersBytes(handle.runDir)).toBe(before);
      const genericMember = getMember(handle.runDir, "verifier");
      expect(genericMember.sessionID).toBeNull();
      expect(genericMember.state).toBe("waiting");

      const channel = toolByName(captured.tools, "swarm_channel").execute;
      const subscribeOtherError = expectError(
        await channel(
          { runId: handle.runId, op: "subscribe", name: "chan-a", member: "verifier-2" },
          killed,
        ),
      );
      expect(subscribeOtherError).toContain("denied");
      expect(getMember(handle.runDir, "verifier-2").channels).toEqual([]);
      const subscribeSelfError = expectError(
        await channel(
          { runId: handle.runId, op: "subscribe", name: "chan-a", member: "verifier-1" },
          killed,
        ),
      );
      expect(subscribeSelfError.toLowerCase()).toContain("killed");
      expect(getMember(handle.runDir, "verifier-1").channels).toEqual([]);
      expect(membersBytes(handle.runDir)).toBe(before);
    } finally {
      captured.cleanup();
    }
  });

  test("killed worker session cannot first-touch bind an unbound non-standing sibling via board_post or board_wait", async () => {
    const projectDir = freshProjectDir("plugin-worker-sibling");
    const captured = setupPlugin(projectDir);
    try {
      const handle = createRun(projectDir, { goal: "p1-831-plugin-worker" });
      addMember(handle.runDir, { name: "alice", role: "worker" });
      bindMemberSession(handle.runDir, "alice", "sess-killed-worker", "worker");
      markMemberKilled(handle.runDir, "alice");
      addMember(handle.runDir, { name: "bob", role: "worker" });
      const before = membersBytes(handle.runDir);
      const killed = { agent: "worker", sessionID: "sess-killed-worker" };

      const waitError = expectError(
        await toolByName(captured.tools, "board_wait").execute(
          { runId: handle.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          killed,
        ),
      );
      expect(waitError).toContain("already bound to another member");
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(membersBytes(handle.runDir)).toBe(before);
      expect(getMember(handle.runDir, "bob").sessionID).toBeNull();

      const postError = expectError(
        await toolByName(captured.tools, "board_post").execute(
          { runId: handle.runId, from: "bob", text: "hijacked by killed worker" },
          killed,
        ),
      );
      expect(postError).toContain("already bound to another member");
      expect(readBoard(handle.runDir, 0)).toEqual([]);
      expect(membersBytes(handle.runDir)).toBe(before);
      const bob = getMember(handle.runDir, "bob");
      expect(bob.sessionID).toBeNull();
      expect(bob.state).toBe("waiting");
    } finally {
      captured.cleanup();
    }
  });

  test("controls: live bound standing-role member and unbound coordinator/standing-role sessions still post", async () => {
    const projectDir = freshProjectDir("plugin-controls");
    const captured = setupPlugin(projectDir);
    try {
      const handle = createRun(projectDir, { goal: "p1-831-controls" });
      addMember(handle.runDir, { name: "monitor", role: "monitor" });
      bindMemberSession(handle.runDir, "monitor", "sess-live-monitor", "monitor", { role: "monitor" });
      addMember(handle.runDir, { name: "verifier", role: "verifier" });
      const boardPost = toolByName(captured.tools, "board_post").execute;

      const live = expectSuccessJson(
        await boardPost(
          { runId: handle.runId, from: "monitor", text: "live bound monitor post" },
          { agent: "monitor", sessionID: "sess-live-monitor" },
        ),
      );
      expect(live["from"]).toBe("monitor");
      expect(live["seq"]).toBe(1);
      const liveAgain = expectSuccessJson(
        await boardPost(
          { runId: handle.runId, from: "monitor", text: "second live monitor post" },
          { agent: "monitor", sessionID: "sess-live-monitor" },
        ),
      );
      expect(liveAgain["seq"]).toBe(2);

      const unboundVerifier = expectSuccessJson(
        await boardPost(
          { runId: handle.runId, from: "verifier", text: "unbound verifier post" },
          { agent: "verifier", sessionID: "sess-unbound-verifier-831" },
        ),
      );
      expect(unboundVerifier["from"]).toBe("verifier");
      expect(unboundVerifier["seq"]).toBe(3);
      expect(getMember(handle.runDir, "verifier").sessionID).toBe("sess-unbound-verifier-831");

      const unboundCoord = expectSuccessJson(
        await boardPost(
          { runId: handle.runId, from: "coordinator", text: "unbound coordinator post" },
          { agent: "coordinator", sessionID: "sess-unbound-coord-831" },
        ),
      );
      expect(unboundCoord["from"]).toBe("coordinator");
      expect(unboundCoord["seq"]).toBe(4);

      expect(readBoard(handle.runDir, 0)).toHaveLength(4);
    } finally {
      captured.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("per-setup registry isolation (#818)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// #818: cross-setup isolation of the plugin tool execute registry used by
// workflow `call_tool` fallback dispatch and host bare-name alias resolution.
// Isolate the XDG store BEFORE importing core and the plugin (mirrors sibling
// plugin suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p1-registry-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const { listRunsDetailed } = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProject(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-1226-p1-registry-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

type AddOutcome = "accept" | "reject" | "throw";

interface SetupHarness {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
}

function setupPlugin(
  projectDir: string,
  outcomeFor: (tool: ToolDefinition) => AddOutcome = () => "accept",
): SetupHarness {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            const outcome = outcomeFor(tool);
            if (outcome === "throw") throw new Error(`host rejected ${tool.name}`);
            if (outcome === "reject") return false;
            tools.push(tool);
            return true;
          },
        });
      },
      hook: () => {},
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
}

const COORDINATOR: ToolCallContext = { agent: "coordinator", sessionID: "ses_registry" };

async function runWorkflow(
  workflowRun: ToolDefinition,
  description: string,
  steps: unknown[],
  callCtx: ToolCallContext = COORDINATOR,
): Promise<Record<string, unknown>> {
  const result = await workflowRun.execute(
    { description, script: JSON.stringify({ steps }) },
    callCtx,
  );
  return asRecord(JSON.parse(resultText(result)));
}

async function callPing(
  workflowRun: ToolDefinition,
  message: string,
  callCtx: ToolCallContext = COORDINATOR,
): Promise<Record<string, unknown>> {
  return runWorkflow(
    workflowRun,
    `call-ping-${message}`,
    [{ call: ["ping", { message }] }, { return: { ok: true } }],
    callCtx,
  );
}

function expectPingCompleted(out: Record<string, unknown>, message: string): void {
  expect(out["status"]).toBe("completed");
  expect(Array.isArray(out["logs"])).toBe(true);
  expect((out["logs"] as unknown[]).map(String)).toContain(`step: pong:${message}`);
  expect(out["result"]).toEqual({ ok: true });
}

describe("#818 per-setup tool execute registry isolation", () => {
  test("rejected ping add in setup 2 does not delete setup 1's fallback handler", async () => {
    const p1 = freshProject("p1-reject");
    const p2 = freshProject("p2-reject");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "before"), "before");

      setup2 = setupPlugin(p2, (tool) => (tool.name === "ping" ? "reject" : "accept"));
      const wf2 = toolByName(setup2.tools, "workflow_run");

      // Before #818: setup 2's rejected ping add deleted the process-global
      // registry entry, breaking setup 1's fallback dispatch.
      expectPingCompleted(await callPing(wf1, "after"), "after");

      // Setup 2 itself rejected ping, so its own dispatch stays unknown.
      const setup2Ping = await callPing(wf2, "rejected");
      expect(setup2Ping["status"]).toBe("failed");
      expect(errorOf(setup2Ping).message).toContain("unknown tool ping");
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("throwing add in setup 2 does not delete setup 1's fallback handler", async () => {
    const p1 = freshProject("p1-throw");
    const p2 = freshProject("p2-throw");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "before"), "before");

      setup2 = setupPlugin(p2, () => "throw");
      expect(setup2.tools).toEqual([]);

      // Before #818: every throwing add pruned the shared registry entry,
      // wiping setup 1's handlers even though setup 2 registered nothing.
      expectPingCompleted(await callPing(wf1, "after"), "after");
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("setup 2 overwrite does not divert setup 1 workflow run_create into another project", async () => {
    const p1 = freshProject("p1-registry");
    const p2 = freshProject("p2-registry");
    const setup1 = setupPlugin(p1);
    const setup2 = setupPlugin(p2);
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const wf2 = toolByName(setup2.tools, "workflow_run");

      const out1 = await runWorkflow(wf1, "create-run-p1", [
        { call: ["run_create", { goal: "goal-in-p1" }] },
        { return: { ok: true } },
      ]);
      expect(out1["status"]).toBe("completed");
      expect(out1["result"]).toEqual({ ok: true });

      const out2 = await runWorkflow(wf2, "create-run-p2", [
        { call: ["run_create", { goal: "goal-in-p2" }] },
        { return: { ok: true } },
      ]);
      expect(out2["status"]).toBe("completed");
      expect(out2["result"]).toEqual({ ok: true });

      // Before #818: both run_create calls dispatched through setup 2's
      // overwritten handler and landed in p2's store.
      expect(listRunsDetailed(p1).runs.map((run) => run.goal)).toEqual(["goal-in-p1"]);
      expect(listRunsDetailed(p2).runs.map((run) => run.goal)).toEqual(["goal-in-p2"]);

      // The captured setup 1 run_list handler stays bound to p1.
      const listResult = await toolByName(setup1.tools, "run_list").execute({}, COORDINATOR);
      const listing = asRecord(JSON.parse(resultText(listResult)));
      const listedRuns = Array.isArray(listing["runs"]) ? (listing["runs"] as unknown[]) : [];
      expect(listedRuns.map((run) => asRecord(run)["goal"])).toEqual(["goal-in-p1"]);
    } finally {
      setup2.cleanup();
      setup1.cleanup();
    }
  });

  test("cleanup releases only the unloading setup's registry entries", async () => {
    const p1 = freshProject("p1-cleanup");
    const p2 = freshProject("p2-cleanup");
    const setup1 = setupPlugin(p1);
    const setup2 = setupPlugin(p2);
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const wf2 = toolByName(setup2.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "s1-live"), "s1-live");
      expectPingCompleted(await callPing(wf2, "s2-live"), "s2-live");

      setup2.cleanup();

      // Setup 2's registry entries are released on unload...
      const wf2After = await callPing(wf2, "s2-after-cleanup");
      expect(wf2After["status"]).toBe("failed");
      expect(errorOf(wf2After).message).toContain("unknown tool ping");

      // ...while setup 1's registry and handlers remain intact.
      expectPingCompleted(await callPing(wf1, "s1-after-s2-cleanup"), "s1-after-s2-cleanup");

      setup1.cleanup();
      const wf1After = await callPing(wf1, "s1-after-cleanup");
      expect(wf1After["status"]).toBe("failed");
      expect(errorOf(wf1After).message).toContain("unknown tool ping");
    } finally {
      setup2.cleanup();
      setup1.cleanup();
    }
  });

  test("setup 2 rejection keeps setup 1's bare-name host tool.call alias resolution", async () => {
    const p1 = freshProject("p1-host");
    const p2 = freshProject("p2-host");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const hostCalls: string[] = [];
      const catalog = new Map<string, ToolDefinition>();
      for (const tool of setup1.tools) catalog.set(`teamwork_${tool.name}`, tool);
      const hostCall = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        hostCalls.push(name);
        const hit = catalog.get(name);
        if (hit === undefined) throw new Error(`No tool named "${name}" is available to this call.`);
        return await hit.execute(args, { agent: "coordinator", sessionID: "ses_host" });
      };
      const hostCtx: ToolCallContext = {
        agent: "coordinator",
        sessionID: "ses_host",
        tool: { call: hostCall },
      };

      setup2 = setupPlugin(p2, (tool) => (tool.name === "ping" ? "reject" : "accept"));

      // Before #818: setup 2's rejected add removed ping from the shared
      // registry, so setup 1's workflow forwarded bare "ping" to the host
      // catalog instead of resolving the teamwork_ping alias.
      expectPingCompleted(await callPing(wf1, "host", hostCtx), "host");
      expect(hostCalls).toEqual(["teamwork_ping"]);
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("duplicate transform re-fire in one setup keeps its own registry entries", async () => {
    const projectDir = freshProject("duplicate-refire");
    const tools: ToolDefinition[] = [];
    const seen = new Set<string>();
    const makeEditor = (rejectDuplicates: boolean): ToolEditor => ({
      namespace: () => {},
      add: (tool: ToolDefinition) => {
        if (rejectDuplicates && seen.has(tool.name)) throw new Error(`duplicate ${tool.name}`);
        seen.add(tool.name);
        tools.push(tool);
      },
    });
    const ctx: PluginContext = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn(makeEditor(false));
          fn(makeEditor(true));
        },
        hook: () => {},
      },
      permission: { hook: () => {} },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    };
    const cleanup = plugin.setup(ctx);
    try {
      const wf = toolByName(tools, "workflow_run");
      expectPingCompleted(await callPing(wf, "refire"), "refire");
    } finally {
      cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("monitor standing-role authority and stall alerts", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-26-p1-binding-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-authz-monitor-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const {
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  markMemberKilled,
  readBoard,
  updateMember,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p2-authz-monitor-${label}-`));
  tempDirs.push(dir);
  return dir;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface Captured {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
}

const DEFAULT_GET: HostFn = async () => ({
  id: "ses_p2",
  agent: "worker",
  model: { id: "host-model", providerID: "hostprov" },
  tokens: { input: 1, output: 1, reasoning: 0 },
  outcome: "succeeded",
  time: { idle: 1 },
});

function setupPlugin(projectDir: string, getImpl: HostFn = DEFAULT_GET): Captured {
  const tools: ToolDefinition[] = [];
  const session: Record<string, HostFn> = {
    create: async () => ({ id: "ses_p2_created", agent: "worker" }),
    prompt: async () => ({ id: "msg_p2" }),
    get: getImpl,
    context: async () => [],
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [] }),
    default: async () => ({ data: {} }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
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

const VALID_VIEW = {
  version: 1,
  as_of_seq: 3,
  updated_at: "2026-12-21T00:00:00.000Z",
  headline: "Core store underway",
  phase: { label: "build", index: 1, total: 3 },
  attention: [{ id: "att-1", kind: "fyi", severity: "low", text: "started" }],
  workstreams: [{ id: "ws-1", state: "active" }],
  milestones: [{ id: "m-1", state: "queued" }],
  risks: [{ id: "r-1", kind: "quota", severity: "high" }],
  goal: "Ship the core store",
  running_summary: "Board and store implemented.",
  threads: [{ id: "thread-1", state: "active", kind: "fyi" }],
  reel: { frames: [{ seq: 1, headline: "start" }, { seq: 3, headline: "green" }] },
};

describe("#829 killed standing-role members retain no standing-role authority (same-run and cross-run)", () => {
  test("killed monitor-1/narrator-1 are denied monitor_wait, view_write, and board_post in runA and runB", async () => {
    const projectDir = freshProjectDir("829-killed");
    const captured = setupPlugin(projectDir);
    try {
      const hA = createRun(projectDir, { goal: "runA" });
      const hB = createRun(projectDir, { goal: "runB" });
      for (const handle of [hA, hB]) {
        addMember(handle.runDir, { name: "worker-1", role: "worker" });
      }
      addMember(hA.runDir, { name: "monitor-1", role: "monitor" });
      addMember(hA.runDir, { name: "narrator-1", role: "narrator" });
      bindMemberSession(hA.runDir, "monitor-1", "sess-killed-monitor", "monitor", {
        role: "monitor",
      });
      bindMemberSession(hA.runDir, "narrator-1", "sess-killed-narrator", "narrator", {
        role: "narrator",
      });
      markMemberKilled(hA.runDir, "monitor-1");
      markMemberKilled(hA.runDir, "narrator-1");
      const killedMonitor = { agent: "monitor", sessionID: "sess-killed-monitor" };

      const viewWrite = toolByName(captured.tools, "view_write").execute;
      for (const [label, handle] of [["runA", hA], ["runB", hB]] as const) {
        for (const agent of ["narrator", "narrator-1", "coordinator"]) {
          const error = expectError(
            await viewWrite(
              { runId: handle.runId, view: VALID_VIEW },
              { agent, sessionID: "sess-killed-narrator" },
            ),
          );
          expect(error, `${label} killed narrator view_write as ${agent}`).toContain("killed");
          expect(error).toContain("binding is the authority");
          expect(existsSync(join(handle.runDir, "view.json"))).toBe(false);
        }
      }

      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      for (const [label, handle] of [["runA", hA], ["runB", hB]] as const) {
        const before = readBoard(handle.runDir, 0);
        const error = expectError(
          await monitorWait({ runId: handle.runId, timeoutMs: 0 }, killedMonitor),
        );
        expect(error, `${label} killed monitor monitor_wait`).toContain("monitor_wait denied");
        expect(error).toContain("killed");
        expect(error).toContain("binding is the authority");
        expect(readBoard(handle.runDir, 0)).toHaveLength(before.length);
        expect(readBoard(handle.runDir, 0).some((message) => message.text.includes("[stall]"))).toBe(
          false,
        );
      }

      const boardPost = toolByName(captured.tools, "board_post").execute;
      for (const [label, handle] of [["runA", hA], ["runB", hB]] as const) {
        const before = readBoard(handle.runDir, 0);
        const error = expectError(
          await boardPost(
            { runId: handle.runId, from: "monitor", text: "spoofed alert" },
            killedMonitor,
          ),
        );
        expect(error, `${label} killed monitor board_post`).toContain("board_post denied");
        expect(error).toContain("killed");
        expect(error).toContain("binding is the authority");
        expect(readBoard(handle.runDir, 0)).toHaveLength(before.length);
      }
    } finally {
      captured.cleanup();
    }
  });

  test("controls: live target-run standing-role members and unbound standing-role sessions stay authorized", async () => {
    const projectDir = freshProjectDir("829-controls");
    const captured = setupPlugin(projectDir);
    try {
      const hA = createRun(projectDir, { goal: "runA-controls" });
      const hB = createRun(projectDir, { goal: "runB-controls" });
      for (const handle of [hA, hB]) {
        addMember(handle.runDir, { name: "worker-1", role: "worker" });
      }
      addMember(hA.runDir, { name: "monitor-1", role: "monitor" });
      addMember(hA.runDir, { name: "narrator-1", role: "narrator" });
      bindMemberSession(hA.runDir, "monitor-1", "sess-live-monitor", "monitor", {
        role: "monitor",
      });
      bindMemberSession(hA.runDir, "narrator-1", "sess-live-narrator", "narrator", {
        role: "narrator",
      });
      const liveMonitor = { agent: "monitor", sessionID: "sess-live-monitor" };
      const liveNarrator = { agent: "narrator", sessionID: "sess-live-narrator" };

      const viewWrite = toolByName(captured.tools, "view_write").execute;
      const liveView = expectSuccessJson(
        await viewWrite({ runId: hA.runId, view: VALID_VIEW }, liveNarrator),
      );
      expect(liveView["ok"]).toBe(true);
      expect(existsSync(join(hA.runDir, "view.json"))).toBe(true);
      // Standing-role grants are target-run bound: the runA narrator binding
      // does not grant view_write authority in runB.
      const crossRunView = expectError(
        await viewWrite({ runId: hB.runId, view: VALID_VIEW }, liveNarrator),
      );
      expect(crossRunView).toContain("binding is the authority");
      expect(existsSync(join(hB.runDir, "view.json"))).toBe(false);
      // Unbound narrator sessions keep the legacy agent-claim gate.
      const unboundView = expectSuccessJson(
        await viewWrite(
          { runId: hB.runId, view: VALID_VIEW },
          { agent: "narrator", sessionID: "sess-unbound-narrator-829" },
        ),
      );
      expect(unboundView["ok"]).toBe(true);
      expect(existsSync(join(hB.runDir, "view.json"))).toBe(true);

      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const liveWait = expectSuccessJson(
        await monitorWait({ runId: hA.runId, timeoutMs: 0 }, liveMonitor),
      );
      expect(typeof liveWait["outcome"]).toBe("string");
      const crossRunWait = expectError(
        await monitorWait({ runId: hB.runId, timeoutMs: 0 }, liveMonitor),
      );
      expect(crossRunWait).toContain("monitor_wait denied");
      expect(crossRunWait).toContain("binding is the authority");
      const unboundWait = expectSuccessJson(
        await monitorWait(
          { runId: hB.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "sess-unbound-monitor-829" },
        ),
      );
      expect(typeof unboundWait["outcome"]).toBe("string");

      const boardPost = toolByName(captured.tools, "board_post").execute;
      const livePost = expectSuccessJson(
        await boardPost(
          { runId: hA.runId, from: "monitor", text: "live target-run monitor post" },
          liveMonitor,
        ),
      );
      expect(livePost["from"]).toBe("monitor");
      const crossRunPost = expectError(
        await boardPost(
          { runId: hB.runId, from: "monitor", text: "cross-run monitor post" },
          liveMonitor,
        ),
      );
      expect(crossRunPost).toContain("board_post denied");
      expect(crossRunPost).toContain("binding is the authority");
      const unboundPost = expectSuccessJson(
        await boardPost(
          { runId: hB.runId, from: "monitor", text: "unbound monitor post" },
          { agent: "monitor", sessionID: "sess-unbound-monitor-poster-829" },
        ),
      );
      expect(unboundPost["from"]).toBe("monitor");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#830 workflow_status cancel:true requires exact coordinator identity", () => {
  test("non-exact coordinator lookalikes are denied; worker denied; exact coordinator and owner still cancel", async () => {
    const projectDir = freshProjectDir("830-cancel");
    const captured = setupPlugin(projectDir);
    const startedIds: string[] = [];
    try {
      const owner = { agent: "coordinator", sessionID: "sess-owner-830" };
      const workflowRun = toolByName(captured.tools, "workflow_run").execute;
      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;
      const start = async (description: string): Promise<string> => {
        const started = expectSuccessJson(
          await workflowRun(
            {
              description,
              waitMsBeforeAsync: 10,
              script: JSON.stringify({ steps: [{ sleep: 60_000 }] }),
            },
            owner,
          ),
        );
        expect(started["status"]).toBe("running");
        const id = String(started["workflowId"] ?? "");
        expect(id).not.toBe("");
        startedIds.push(id);
        return id;
      };

      const workflowId = await start("p2-830-lookalikes");
      for (const agent of [
        "fake-coordinator",
        "team/coordinator",
        "worker-coordinator",
        "coordinator-ish",
        "primary",
        "worker",
      ]) {
        const error = expectError(
          await workflowStatus(
            { workflowId, cancel: true },
            { agent, sessionID: "sess-other-830" },
          ),
        );
        expect(error, `cancel denied for ${agent}`).toContain("workflow_status denied");
        expect(error).toContain("only the coordinator may cancel");
      }
      const stillRunning = expectSuccessJson(await workflowStatus({ workflowId }, owner));
      expect(stillRunning["status"]).toBe("running");
      expect(stillRunning["cancelled"] ?? false).toBe(false);

      // Positive control: an unbound non-owner exact coordinator claim still cancels.
      const ownerCancel = expectSuccessJson(
        await workflowStatus({ workflowId, cancel: true }, owner),
      );
      expect(ownerCancel["status"]).toBe("cancelled");
      expect(ownerCancel["cancelled"]).toBe(true);

      const secondId = await start("p2-830-exact-coord");
      const exactCoordCancel = expectSuccessJson(
        await workflowStatus(
          { workflowId: secondId, cancel: true },
          { agent: " Coordinator ", sessionID: "sess-other-exact-830" },
        ),
      );
      expect(exactCoordCancel["status"]).toBe("cancelled");
      expect(exactCoordCancel["cancelled"]).toBe(true);

      // Positive control: the workflow-owning session keeps owner authority.
      const thirdId = await start("p2-830-owner");
      const ownerSessionCancel = expectSuccessJson(
        await workflowStatus(
          { workflowId: thirdId, cancel: true },
          { agent: "fake-coordinator", sessionID: "sess-owner-830" },
        ),
      );
      expect(ownerSessionCancel["status"]).toBe("cancelled");
      expect(ownerSessionCancel["cancelled"]).toBe(true);
    } finally {
      const owner = { agent: "coordinator", sessionID: "sess-owner-830" };
      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;
      for (const workflowId of startedIds) {
        await workflowStatus({ workflowId, cancel: true }, owner);
      }
      captured.cleanup();
    }
  });
});

describe("#833 standing-role ownership requires exact role values (no hyphen tokenization)", () => {
  test("hyphenated non-standing roles do not pass view_write, monitor_wait, or board_post standing-role gates", async () => {
    const projectDir = freshProjectDir("833-role");
    const captured = setupPlugin(projectDir);
    try {
      const viewWrite = toolByName(captured.tools, "view_write").execute;
      for (const [index, role] of ["not-narrator", "worker-narrator", "not-verifier"].entries()) {
        const handle = createRun(projectDir, { goal: `p2-833-view-${index}` });
        addMember(handle.runDir, { name: `carol-${index}`, role });
        bindMemberSession(handle.runDir, `carol-${index}`, `sess-carol-833-${index}`, "narrator");
        const error = expectError(
          await viewWrite(
            { runId: handle.runId, view: VALID_VIEW },
            { agent: "narrator", sessionID: `sess-carol-833-${index}` },
          ),
        );
        expect(error, `view_write denied for role ${role}`).toContain("view_write denied");
        expect(error).toContain("binding is the authority");
        expect(existsSync(join(handle.runDir, "view.json"))).toBe(false);
      }

      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const runA = createRun(projectDir, { goal: "p2-833-monitor-wait" });
      addMember(runA.runDir, { name: "not-monitor", role: "not-monitor" });
      bindMemberSession(runA.runDir, "not-monitor", "sess-not-monitor-833", "monitor");
      const waitError = expectError(
        await monitorWait(
          { runId: runA.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "sess-not-monitor-833" },
        ),
      );
      expect(waitError).toContain("monitor_wait denied");
      expect(waitError).toContain("binding is the authority");
      expect(readBoard(runA.runDir, 0)).toEqual([]);

      const boardPost = toolByName(captured.tools, "board_post").execute;
      // Issue repro shape: a shard-shaped member name with a non-standing role.
      addMember(runA.runDir, { name: "monitor-2", role: "not-monitor" });
      bindMemberSession(runA.runDir, "monitor-2", "sess-m2-833", "monitor");
      const shardError = expectError(
        await boardPost(
          { runId: runA.runId, from: "monitor-2", text: "spoofed shard post" },
          { agent: "monitor", sessionID: "sess-m2-833" },
        ),
      );
      expect(shardError).toContain("board_post denied");
      expect(shardError).toContain("binding is the authority");
      expect(readBoard(runA.runDir, 0)).toEqual([]);

      // Role-token shape: a non-shard member claiming the exact monitor author.
      const runB = createRun(projectDir, { goal: "p2-833-board-role" });
      addMember(runB.runDir, { name: "carol", role: "worker-narrator" });
      bindMemberSession(runB.runDir, "carol", "sess-carol-board-833", "monitor");
      const roleError = expectError(
        await boardPost(
          { runId: runB.runId, from: "monitor", text: "spoofed role post" },
          { agent: "monitor", sessionID: "sess-carol-board-833" },
        ),
      );
      expect(roleError).toContain("board_post denied");
      expect(roleError).toContain("binding is the authority");
      expect(readBoard(runB.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("controls: exact narrator/monitor role members keep view_write, monitor_wait, and board_post authority", async () => {
    const projectDir = freshProjectDir("833-controls");
    const captured = setupPlugin(projectDir);
    try {
      const handle = createRun(projectDir, { goal: "p2-833-controls" });
      addMember(handle.runDir, { name: "narrator-1", role: "narrator" });
      bindMemberSession(handle.runDir, "narrator-1", "sess-live-narrator-833", "narrator", {
        role: "narrator",
      });
      addMember(handle.runDir, { name: "monitor-1", role: "monitor" });
      bindMemberSession(handle.runDir, "monitor-1", "sess-live-monitor-833", "monitor", {
        role: "monitor",
      });

      const view = expectSuccessJson(
        await toolByName(captured.tools, "view_write").execute(
          { runId: handle.runId, view: VALID_VIEW },
          { agent: "narrator", sessionID: "sess-live-narrator-833" },
        ),
      );
      expect(view["ok"]).toBe(true);

      const boardPost = toolByName(captured.tools, "board_post").execute;
      const shardPost = expectSuccessJson(
        await boardPost(
          { runId: handle.runId, from: "monitor-1", text: "live monitor shard post" },
          { agent: "monitor", sessionID: "sess-live-monitor-833" },
        ),
      );
      expect(shardPost["from"]).toBe("monitor-1");

      const waited = expectSuccessJson(
        await toolByName(captured.tools, "monitor_wait").execute(
          { runId: handle.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "sess-live-monitor-833" },
        ),
      );
      expect(typeof waited["outcome"]).toBe("string");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#877 monitor_wait re-checks non-board member state/kill transitions after quota scan", () => {
  test("member revived to working during session.get does not post a stale [stall] alert", async () => {
    const projectDir = freshProjectDir("877-revived");
    let mutated = false;
    let runDir = "";
    const captured = setupPlugin(projectDir, async () => {
      if (!mutated) {
        mutated = true;
        updateMember(runDir, "alice", { state: "working" });
      }
      return { tokens: { input: 1, output: 1 }, outcome: "succeeded", time: { idle: 1 } };
    });
    try {
      const handle = createRun(projectDir, { goal: "p2-877-revived-working" });
      runDir = handle.runDir;
      addMember(handle.runDir, { name: "alice", role: "worker", quotaRemaining: 1000 });
      bindMemberSession(handle.runDir, "alice", "ses_877_revived", "worker");

      const result = expectSuccessJson(
        await toolByName(captured.tools, "monitor_wait").execute(
          { runId: handle.runId, timeoutMs: 0 },
          { agent: "coordinator", sessionID: "ses_c_877_revived" },
        ),
      );
      expect(mutated).toBe(true);
      expect(result["outcome"]).toBe("timeout");
      const report = result["report"] as Record<string, unknown> | undefined;
      expect(report?.["stalled"]).toBe(false);
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("last live non-monitor members killed during session.get return dormant(no-live-members) without a stale [stall]", async () => {
    const projectDir = freshProjectDir("877-killed");
    let mutated = false;
    let runDir = "";
    const captured = setupPlugin(projectDir, async () => {
      if (!mutated) {
        mutated = true;
        markMemberKilled(runDir, "alice");
        markMemberKilled(runDir, "coordinator");
      }
      return { tokens: { input: 1, output: 1 }, outcome: "succeeded", time: { idle: 1 } };
    });
    try {
      const handle = createRun(projectDir, { goal: "p2-877-cli-killed-last" });
      runDir = handle.runDir;
      addMember(handle.runDir, { name: "alice", role: "worker", quotaRemaining: 1000 });
      bindMemberSession(handle.runDir, "alice", "ses_877_killed", "worker");

      const result = expectSuccessJson(
        await toolByName(captured.tools, "monitor_wait").execute(
          { runId: handle.runId, timeoutMs: 0 },
          { agent: "coordinator", sessionID: "ses_c_877_killed" },
        ),
      );
      expect(mutated).toBe(true);
      expect(result["outcome"]).toBe("dormant");
      expect(result["reason"]).toBe("no-live-members");
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("controls: own error-state side effect is excluded from external transition re-evaluation; normal stall alerts still post", async () => {
    const projectDir = freshProjectDir("877-controls");
    const captured = setupPlugin(projectDir, async () => ({
      tokens: { input: 1, output: 1 },
      outcome: "error",
      time: { idle: 1 },
    }));
    try {
      const errorRun = createRun(projectDir, { goal: "p2-877-own-error" });
      addMember(errorRun.runDir, { name: "carol", role: "worker", quotaRemaining: 1000 });
      bindMemberSession(errorRun.runDir, "carol", "ses_877_error_carol", "worker");
      updateMember(errorRun.runDir, "carol", { state: "working" });
      const monitorWait = toolByName(captured.tools, "monitor_wait").execute;
      const coordCtx = { agent: "coordinator", sessionID: "ses_c_877_error" };

      const first = expectSuccessJson(
        await monitorWait({ runId: errorRun.runId, timeoutMs: 0 }, coordCtx),
      );
      expect(first["outcome"]).toBe("timeout");
      expect(getMember(errorRun.runDir, "carol").state).toBe("error");
      const boardAfterFirst = readBoard(errorRun.runDir, 0);
      expect(boardAfterFirst).toHaveLength(1);
      expect(boardAfterFirst[0]?.text).toContain("[error]");
      expect(boardAfterFirst.some((message) => message.text.includes("[stall]"))).toBe(false);
      const second = expectSuccessJson(
        await monitorWait({ runId: errorRun.runId, timeoutMs: 0 }, coordCtx),
      );
      expect(second["outcome"]).toBe("alerted");
      expect(readBoard(errorRun.runDir, 0).some((message) => message.text.includes("[stall]"))).toBe(
        true,
      );

      const stallRun = createRun(projectDir, { goal: "p2-877-normal-stall" });
      addMember(stallRun.runDir, { name: "alice", role: "worker" });
      const normal = expectSuccessJson(
        await monitorWait(
          { runId: stallRun.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses_877_normal_monitor" },
        ),
      );
      expect(normal["outcome"]).toBe("alerted");
      expect(readBoard(stallRun.runDir, 0)).toHaveLength(1);
      expect(readBoard(stallRun.runDir, 0)[0]?.text).toContain("[stall]");
    } finally {
      captured.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("authz tools, caps, control-character and finish gates", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE loading core and the plugin.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-tools-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-tools-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostOptions {
  modelList?: unknown;
  modelDefault?: unknown;
}

interface Captured {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
  state: { assistantReply: string };
}

function setupPlugin(options: HostOptions = {}): Captured {
  const tools: ToolDefinition[] = [];
  const state = { assistantReply: "{}" };
  let sessionCounter = 0;
  const session: Record<string, HostFn> = {
    create: async () => {
      sessionCounter += 1;
      return { id: `ses_p3at_${sessionCounter}`, agent: "worker" };
    },
    prompt: async () => ({ id: "msg_p3at" }),
    wait: async () => ({}),
    get: async () => ({
      id: "ses_p3at_get",
      agent: "worker",
      model: { id: "m", providerID: "p" },
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
      time: { idle: 1 },
    }),
    context: async () => [{ role: "assistant", content: state.assistantReply }],
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model: Record<string, HostFn> = {
    list: async () => options.modelList ?? { data: [{ id: "m", providerID: "p", variants: [] }] },
    default: async () => options.modelDefault ?? { data: { id: "m", providerID: "p" } },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup, state };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected JSON object: ${text.slice(0, 120)}`);
  }
  return parsed as Record<string, unknown>;
}

const coordCtx = { agent: "coordinator", sessionID: "ses_p3at_coord" };

function agentSchemaScript(schema: Record<string, unknown>): string {
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt: "p3at-schema",
          schema,
          opts: { model: { id: "m", providerID: "p" } },
        },
      },
    ],
  });
}

function workflowErrorOf(payload: Record<string, unknown>): Record<string, unknown> {
  const error = payload["error"];
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    return error as Record<string, unknown>;
  }
  return {};
}

// ---------------------------------------------------------------------------
// #834: swarm_status / workflow_status read vetoes skip custom-role bound
// members (binding over claim; bound standing-role verifier keeps swarm_status).
// ---------------------------------------------------------------------------

describe("#834 status read gates veto custom-role bound members", () => {
  test("custom-role bound member is denied on swarm_status and workflow_status read while documented controls still pass", async () => {
    const captured = setupPlugin();
    let workflowId = "";
    try {
      const customRun = core.createRun(projectDir, { goal: "p3at-834-custom", runId: "p3at-834-custom" });
      core.addMember(customRun.runDir, { name: "analyst", role: "analyst" });
      core.bindMemberSession(customRun.runDir, "analyst", "ses_834_analyst", "coordinator");
      const workerRun = core.createRun(projectDir, { goal: "p3at-834-worker", runId: "p3at-834-worker" });
      core.addMember(workerRun.runDir, { name: "worker-1", role: "worker" });
      core.bindMemberSession(workerRun.runDir, "worker-1", "ses_834_worker", "coordinator");
      const verifierRun = core.createRun(projectDir, { goal: "p3at-834-verifier", runId: "p3at-834-verifier" });
      core.addMember(verifierRun.runDir, { name: "verifier-1", role: "verifier" });
      core.bindMemberSession(verifierRun.runDir, "verifier-1", "ses_834_verifier", "coordinator");

      const status = toolByName(captured.tools, "swarm_status").execute;
      const customClaimCoordinator = { agent: "coordinator", sessionID: "ses_834_analyst" };
      const customClaimVerifier = { agent: "verifier", sessionID: "ses_834_analyst" };
      const customClaimOwn = { agent: "analyst", sessionID: "ses_834_analyst" };
      for (const ctx of [customClaimCoordinator, customClaimVerifier, customClaimOwn]) {
        expect(expectError(await status({ runId: customRun.runId }, ctx))).toContain("swarm_status denied");
      }
      // Existing controls: bound worker is denied; bound verifier and genuine
      // coordinator remain permitted on swarm_status.
      expect(
        expectError(
          await status({ runId: workerRun.runId }, { agent: "coordinator", sessionID: "ses_834_worker" }),
        ),
      ).toContain("swarm_status denied");
      expect(
        textOf(
          await status(
            { runId: verifierRun.runId },
            { agent: "coordinator", sessionID: "ses_834_verifier" },
          ),
        ),
      ).toContain(`runId=${verifierRun.runId}`);
      expect(textOf(await status({ runId: customRun.runId }, coordCtx))).toContain(
        `runId=${customRun.runId}`,
      );

      const started = expectSuccessJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3at-834-wf",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({ steps: [{ sleep: 60000 }] }),
          },
          coordCtx,
        ),
      );
      workflowId = String(started["workflowId"] ?? "");
      expect(started["status"]).toBe("running");
      expect(workflowId).not.toBe("");

      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;
      for (const ctx of [customClaimCoordinator, customClaimOwn]) {
        expect(expectError(await workflowStatus({ workflowId }, ctx))).toContain(
          "workflow_status denied",
        );
      }
      for (const ctx of [
        { agent: "coordinator", sessionID: "ses_834_verifier" },
        { agent: "coordinator", sessionID: "ses_834_worker" },
      ]) {
        expect(expectError(await workflowStatus({ workflowId }, ctx))).toContain(
          "workflow_status denied",
        );
      }
      // Genuine coordinator read still works and denials mutated nothing.
      expect(expectSuccessJson(await workflowStatus({ workflowId }, coordCtx))["status"]).toBe(
        "running",
      );
      const cancelled = expectSuccessJson(
        await workflowStatus({ workflowId, cancel: true }, coordCtx),
      );
      expect(cancelled["cancelled"]).toBe(true);
      expect(cancelled["status"]).toBe("cancelled");
      workflowId = "";
    } finally {
      if (workflowId !== "") {
        await toolByName(captured.tools, "workflow_status").execute(
          { workflowId, cancel: true },
          coordCtx,
        );
      }
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #846: workflow_run args cloning/stringify unbounded before the
// MAX_WORKFLOW_ARGS_BYTES gate. Snapshotting must enforce the exact serialized
// byte budget while walking and abort before expanding unbounded DAGs.
// ---------------------------------------------------------------------------

describe("#846 workflow_run args byte cap is enforced during snapshotting", () => {
  test("oversized shared-reference DAG aborts with the cap before inspecting later invalid leaves; exact boundary and controls pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const emptyScript = JSON.stringify({ steps: [] });
      let dag: unknown = "x";
      for (let depth = 0; depth < 18; depth += 1) dag = [dag, dag];

      // A valid oversized DAG followed by a non-serializable leaf: the cap
      // must abort inside the DAG walk before the bad leaf is reached.
      const over = textOf(
        await wfRun(
          { description: "p3at-846-dag-over", script: emptyScript, args: { big: dag, bad: () => 1 } },
          coordCtx,
        ),
      );
      expect(over.startsWith("ERROR:")).toBe(true);
      expect(over).toContain("args exceeds the 262144-byte cap");
      expect(over).not.toContain("args.bad");

      // Within-cap non-JSON values still fail coded with their arg path.
      const badLeaf = textOf(
        await wfRun({ description: "p3at-846-bad-leaf", script: emptyScript, args: { bad: () => 1 } }, coordCtx),
      );
      expect(badLeaf).toContain("args must be a JSON-serializable value at args.bad");

      // Positive control: in-cap DAG completes and round-trips as $args.
      let small: unknown = "x";
      for (let depth = 0; depth < 10; depth += 1) small = [small, small];
      const ok = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-846-dag-ok",
            script: JSON.stringify({ steps: [{ return: { $args: true } }] }),
            args: small,
          },
          coordCtx,
        ),
      );
      expect(ok["status"]).toBe("completed");
      expect(ok["result"]).toEqual(small);

      // Exact serialized byte boundaries: JSON.stringify("x".repeat(262142))
      // is 262144 bytes (accepted); one more byte is rejected.
      const atCap = expectSuccessJson(
        await wfRun({ description: "p3at-846-at-cap", script: emptyScript, args: "x".repeat(262142) }, coordCtx),
      );
      expect(atCap["status"]).toBe("completed");
      const overCap = textOf(
        await wfRun({ description: "p3at-846-over-cap", script: emptyScript, args: "x".repeat(262143) }, coordCtx),
      );
      expect(overCap).toContain("args exceeds the 262144-byte cap");

      // Escape expansion counts toward serialized bytes (each quote is \").
      const quotesAtCap = expectSuccessJson(
        await wfRun(
          { description: "p3at-846-quotes-at-cap", script: emptyScript, args: '"'.repeat(131071) },
          coordCtx,
        ),
      );
      expect(quotesAtCap["status"]).toBe("completed");
      const quotesOverCap = textOf(
        await wfRun(
          { description: "p3at-846-quotes-over", script: emptyScript, args: '"'.repeat(131072) },
          coordCtx,
        ),
      );
      expect(quotesOverCap).toContain("args exceeds the 262144-byte cap");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #847: swarm_channel topic control-char preflight + validateJsonSchemaShape
// unsafe integer count bounds.
// ---------------------------------------------------------------------------

describe("#847 swarm_channel topic control-char preflight and safe integer schema bounds", () => {
  test("swarm_channel rejects control characters in topic for every op while clean topics still work", async () => {
    const captured = setupPlugin();
    try {
      const run = core.createRun(projectDir, { goal: "p3at-847-channel", runId: "p3at-847-channel" });
      const channel = toolByName(captured.tools, "swarm_channel").execute;
      for (const topic of ["bad\ntopic", "bad\rtopic", "bad\x7ftopic"]) {
        const out = expectError(await channel({ runId: run.runId, op: "list", topic }, coordCtx));
        expect(out).toContain("topic must not contain control characters");
      }
      const listed = expectSuccessJson(
        await channel({ runId: run.runId, op: "list", topic: "clean topic" }, coordCtx),
      );
      expect(Array.isArray(listed["channels"])).toBe(true);
      const created = expectSuccessJson(
        await channel({ runId: run.runId, op: "create", name: "ops", topic: "clean topic" }, coordCtx),
      );
      expect(created["record"]).toMatchObject({ name: "ops", topic: "clean topic" });
    } finally {
      captured.cleanup();
    }
  });

  test("unsafe integer count bounds fail the workflow finish gate while safe bounds and normal schemas pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const unsafe = 9007199254740992;
      const cases: Array<{ keyword: string; schema: Record<string, unknown>; reply: string }> = [
        { keyword: "minLength", schema: { type: "string", minLength: unsafe }, reply: '"abc"' },
        { keyword: "maxLength", schema: { type: "string", maxLength: unsafe }, reply: '"abc"' },
        { keyword: "minItems", schema: { type: "array", minItems: unsafe }, reply: "[1]" },
        { keyword: "maxItems", schema: { type: "array", maxItems: unsafe }, reply: "[1]" },
        { keyword: "minProperties", schema: { type: "object", minProperties: unsafe }, reply: '{"a":1}' },
        { keyword: "maxProperties", schema: { type: "object", maxProperties: unsafe }, reply: '{"a":1}' },
        {
          keyword: "minContains",
          schema: { type: "array", contains: { type: "integer" }, minContains: unsafe },
          reply: "[1]",
        },
        {
          keyword: "maxContains",
          schema: { type: "array", contains: { type: "integer" }, maxContains: unsafe },
          reply: "[1]",
        },
      ];
      for (const entry of cases) {
        captured.state.assistantReply = entry.reply;
        const out = expectSuccessJson(
          await wfRun(
            { description: `p3at-847-${entry.keyword}`, script: agentSchemaScript(entry.schema) },
            coordCtx,
          ),
        );
        expect(out["status"], entry.keyword).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error["name"], entry.keyword).toBe("WorkflowError");
        const message = String(error["message"] ?? "").toLowerCase();
        expect(message, entry.keyword).toContain(entry.keyword.toLowerCase());
        expect(message, entry.keyword).toContain("integer");
      }

      // Positive controls: safe boundary integer and normal bounds pass.
      captured.state.assistantReply = '"abc"';
      const safeBound = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-847-safe-bound",
            script: agentSchemaScript({ type: "string", maxLength: 9007199254740991 }),
          },
          coordCtx,
        ),
      );
      expect(safeBound["status"]).toBe("completed");
      const normal = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-847-normal",
            script: agentSchemaScript({ type: "string", minLength: 2, maxLength: 5 }),
          },
          coordCtx,
        ),
      );
      expect(normal["status"]).toBe("completed");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #848: multipleOf fixed 1e-9 tolerance accepts near-nonmultiples.
// ---------------------------------------------------------------------------

describe("#848 workflow multipleOf rejects near-nonmultiples with exact decimal arithmetic", () => {
  test("near-nonmultiples fail while exact decimal multiples pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const cases: Array<{ label: string; reply: string; multipleOf: number; ok: boolean }> = [
        { label: "near-one", reply: "1.0000000005", multipleOf: 1, ok: false },
        { label: "near-two", reply: "2.0000000005", multipleOf: 2, ok: false },
        { label: "int-nonmultiple", reply: "4", multipleOf: 3, ok: false },
        { label: "float-artifact", reply: "0.3", multipleOf: 0.1, ok: true },
        { label: "small-decimal", reply: "0.0075", multipleOf: 0.0001, ok: true },
        { label: "half", reply: "4.5", multipleOf: 1.5, ok: true },
        { label: "negative", reply: "-4.5", multipleOf: 1.5, ok: true },
        { label: "zero", reply: "0", multipleOf: 3, ok: true },
      ];
      for (const entry of cases) {
        captured.state.assistantReply = entry.reply;
        const out = expectSuccessJson(
          await wfRun(
            {
              description: `p3at-848-${entry.label}`,
              script: agentSchemaScript({ type: "number", multipleOf: entry.multipleOf }),
            },
            coordCtx,
          ),
        );
        if (entry.ok) {
          expect(out["status"], entry.label).toBe("completed");
        } else {
          expect(out["status"], entry.label).toBe("failed");
          const error = workflowErrorOf(out);
          expect(error["name"], entry.label).toBe("WorkflowError");
          expect(String(error["message"] ?? "").toLowerCase(), entry.label).toContain("multiple");
        }
      }
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #883: swarm_models renders raw control characters from host model metadata.
// ---------------------------------------------------------------------------

describe("#883 swarm_models escapes control characters from host model metadata", () => {
  test("control-bearing host model/variant/default metadata cannot forge lines; clean metadata renders unchanged", async () => {
    const captured = setupPlugin({
      modelList: {
        data: [
          {
            id: "m\nINJECTED: fake",
            providerID: "p",
            variants: ["low\nFORGED", "w\rCR", "bell\u0007x", "del\u007fy", { id: "obj\nVAR" }],
          },
          { id: "m2", providerID: "p\nPROV" },
        ],
      },
      modelDefault: { data: { id: "m\nDEF", providerID: "p\nDPROV" } },
    });
    try {
      const text = textOf(await toolByName(captured.tools, "swarm_models").execute({}, coordCtx));
      const lines = text.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain("p/m\\x0aINJECTED: fake");
      expect(lines[0]).toContain(
        "variants=low\\x0aFORGED,w\\x0dCR,bell\\x07x,del\\x7fy,obj\\x0aVAR",
      );
      expect(lines[1]).toContain("p\\x0aPROV/m2");
      expect(lines[2]).toBe("default: p\\x0aDPROV/m\\x0aDEF");
      expect(text).not.toContain("\r");
      expect(text).not.toContain("\u0007");
      expect(text).not.toContain("\u007f");
    } finally {
      captured.cleanup();
    }

    const clean = setupPlugin({
      modelList: { data: [{ id: "m", providerID: "p", variants: ["low", "high"] }] },
      modelDefault: { data: { id: "m", providerID: "p" } },
    });
    try {
      const text = textOf(await toolByName(clean.tools, "swarm_models").execute({}, coordCtx));
      expect(text.split("\n")).toEqual([
        "p/m variants=low,high quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)",
        "default: p/m",
      ]);
    } finally {
      clean.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("narrator files-only refusal by role (core/CLI/plugin) (#937)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

interface ToolLike {
  name: string;
  execute(
    input: unknown,
    callCtx: unknown,
  ): Promise<{ content: Array<{ type: string; text: string }> }>;
}

async function setupPluginTools(projectDir: string): Promise<{
  tools: Map<string, ToolLike>;
  cleanup: () => Promise<void>;
}> {
  const tools = new Map<string, ToolLike>();
  const dispose = await plugin.setup({
    location: {
      directory: projectDir,
      project: { id: "p-narrator-test", directory: projectDir, canonical: projectDir },
    },
    app: { name: "cli", version: "2.6.7", channel: "stable" },
    tool: {
      transform: async (fn: (editor: { namespace: () => void; add: (t: ToolLike) => void }) => void) => {
        fn({
          namespace: () => undefined,
          add: (tool: ToolLike) => {
            tools.set(tool.name, tool);
          },
        });
        return { dispose: () => undefined };
      },
      hook: async () => ({ dispose: () => undefined }),
    },
    permission: { hook: async () => ({ dispose: () => undefined }) },
    storage: { get: async () => undefined, set: async () => undefined },
    session: {},
    model: { list: async () => ({ data: [] }), default: async () => undefined },
  } as never);
  return {
    tools,
    cleanup: async () => {
      if (typeof dispose === "function") await dispose();
    },
  };
}

function makeCallCtx(sessionID: string, agent: string, id: string) {
  return {
    sessionID,
    agent,
    messageID: `msg-${id}`,
    id: `call-${id}`,
    tool: {},
    progress: () => undefined,
    signal: new AbortController().signal,
  };
}

function withTempWorkspace(fn: (ctx: { proj: string; xdg: string; prevXdg: string | undefined }) => Promise<void> | void) {
  return async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tw-p2-narrator-"));
    const proj = join(tmp, "proj");
    const xdg = join(tmp, "xdg");
    mkdirSync(proj, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const prevXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      await fn({ proj, xdg, prevXdg });
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = prevXdg;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  };
}

describe("#937 narrator files-only refusal by member role", () => {
  test(
    "core appendBoardMessage refuses role='narrator' regardless of member name",
    withTempWorkspace(({ proj }) => {
      const run = createRun(proj, { goal: "narrator role check core" });
      const scribe = addMember(run.runDir, { name: "scribe", role: "narrator" });
      const chronicler = addMember(run.runDir, { name: "chronicler", role: "narrator" });
      const narratorShard = addMember(run.runDir, { name: "narrator-1", role: "narrator" });
      const worker = addMember(run.runDir, { name: "worker-1", role: "worker" });

      expect(isAllChannelMember(scribe)).toBe(true);
      expect(isAllChannelMember(chronicler)).toBe(true);
      expect(isAllChannelMember(narratorShard)).toBe(true);

      expect(() => appendBoardMessage(run.runDir, { from: "scribe", text: "from-core" })).toThrow(
        /narrator is files-only/i,
      );
      expect(() => appendBoardMessage(run.runDir, { from: "chronicler", text: "from-core-2" })).toThrow(
        /narrator is files-only/i,
      );
      expect(() => appendBoardMessage(run.runDir, { from: "narrator-1", text: "from-shard" })).toThrow(
        /narrator is files-only/i,
      );
      expect(readBoard(run.runDir)).toHaveLength(0);

      // Control: non-narrator member still posts normally.
      const msg = appendBoardMessage(run.runDir, { from: worker.name, text: "hello" });
      expect(msg.seq).toBe(1);
      expect(msg.from).toBe("worker-1");
    }),
  );

  test(
    "CLI post refuses role='narrator' regardless of member name",
    withTempWorkspace(({ proj, xdg }) => {
      const run = createRun(proj, { goal: "narrator role check cli" });
      addMember(run.runDir, { name: "scribe", role: "narrator" });
      addMember(run.runDir, { name: "worker-1", role: "worker" });

      const denied = Bun.spawnSync(
        ["bun", "run", "src/cli/index.ts", "post", run.runId, "scribe", "from-cli", "--project", proj],
        { env: { ...process.env, XDG_DATA_HOME: xdg } },
      );
      expect(denied.exitCode).not.toBe(0);
      expect(denied.stderr.toString()).toMatch(/narrator is files-only/i);
      expect(readBoard(run.runDir)).toHaveLength(0);

      // Control: worker-1 posts normally via CLI.
      const allowed = Bun.spawnSync(
        ["bun", "run", "src/cli/index.ts", "post", run.runId, "worker-1", "cli-ok", "--project", proj],
        { env: { ...process.env, XDG_DATA_HOME: xdg } },
      );
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout.toString().trim()).toBe("#1 worker-1: cli-ok");
    }),
  );

  test(
    "plugin board_post and board_wait refuse role='narrator' without first-touch binding",
    withTempWorkspace(async ({ proj }) => {
      const run = createRun(proj, { goal: "narrator role check plugin" });
      addMember(run.runDir, { name: "scribe", role: "narrator" });
      addMember(run.runDir, { name: "chronicler", role: "narrator" });
      addMember(run.runDir, { name: "worker-1", role: "worker" });

      const { tools, cleanup } = await setupPluginTools(proj);
      try {
        const boardPost = tools.get("board_post");
        const boardWait = tools.get("board_wait");
        expect(boardPost).toBeDefined();
        expect(boardWait).toBeDefined();

        const postScribe = await boardPost!.execute(
          { runId: run.runId, from: "scribe", text: "from-plugin" },
          makeCallCtx("sess-scribe-post", "worker", "1"),
        );
        expect(postScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const postDoneScribe = await boardPost!.execute(
          { runId: run.runId, from: "scribe", text: "done-plugin", kind: "done" },
          makeCallCtx("sess-scribe-done", "worker", "2"),
        );
        expect(postDoneScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const postChronicler = await boardPost!.execute(
          { runId: run.runId, from: "chronicler", text: "from-chronicler" },
          makeCallCtx("sess-chronicler-post", "worker", "3"),
        );
        expect(postChronicler.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const waitScribe = await boardWait!.execute(
          { runId: run.runId, member: "scribe", sinceSeq: 0, timeoutMs: 0 },
          makeCallCtx("sess-scribe-wait", "worker", "4"),
        );
        expect(waitScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const waitChronicler = await boardWait!.execute(
          { runId: run.runId, member: "chronicler", sinceSeq: 0, timeoutMs: 0 },
          makeCallCtx("sess-chronicler-wait", "worker", "5"),
        );
        expect(waitChronicler.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        // Neither narrator member should have been posted to the board or first-touch bound.
        expect(readBoard(run.runDir)).toHaveLength(0);
        const members = loadMembers(run.runDir).members;
        expect(members.find((m) => m.name === "scribe")?.sessionID).toBeNull();
        expect(members.find((m) => m.name === "chronicler")?.sessionID).toBeNull();

        // Control: worker-1 can still board_post and board_wait normally.
        const workerPost = await boardPost!.execute(
          { runId: run.runId, from: "worker-1", text: "worker-ok" },
          makeCallCtx("sess-worker-1", "worker", "6"),
        );
        expect(workerPost.content[0]?.text ?? "").toContain('"from":"worker-1"');

        const workerWait = await boardWait!.execute(
          { runId: run.runId, member: "worker-1", sinceSeq: 1, timeoutMs: 0 },
          makeCallCtx("sess-worker-1", "worker", "7"),
        );
        expect(workerWait.content[0]?.text ?? "").toContain('"outcome":"timeout"');
      } finally {
        await cleanup();
      }
    }),
  );
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("hook permissions, shell guards, schema pollution, monitor timeout", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tw-p2-plugin-${prefix}-`));
  return dir;
}

function withXdg<T>(xdgDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = xdgDir;
  mkdirSync(xdgDir, { recursive: true });
  return fn().finally(() => {
    if (prev === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = prev;
  });
}

type ToolDef = ToolDefinition;

type HookFn = (event: Record<string, unknown>) => unknown;

type TransformFn = (fn: (editor: ToolEditor) => void) => void;

describe("#907 tool.transform post-cleanup callback and late rejection", () => {
  test("deferred tool.transform callback after cleanup is a no-op", () => {
    const logs: string[] = [];
    let savedTransformCb: ((editor: ToolEditor) => void) | null = null;
    const cleanup = plugin.setup({
      log: {
        warn: (m: string) => logs.push(`WARN: ${m}`),
        info: (m: string) => logs.push(`INFO: ${m}`),
      },
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          savedTransformCb = fn;
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as Parameters<typeof plugin.setup>[0]);
    const notesAtCleanup = cleanup();
    expect(notesAtCleanup.some((n) => n.includes("degraded"))).toBe(true);
    const added: string[] = [];
    expect(savedTransformCb).not.toBeNull();
    savedTransformCb!({
      namespace: () => {},
      add: (def: ToolDef) => {
        added.push(def.name);
        return true;
      },
    });
    expect(added.length).toBe(0);
    expect(logs.some((l) => l.includes("registered 19 tools"))).toBe(false);
  });

  test("async tool.transform rejection after cleanup does not mutate notes or log late WARN", async () => {
    const logs: string[] = [];
    let rejectTransform: ((err: Error) => void) | null = null;
    const cleanup = plugin.setup({
      log: {
        warn: (m: string) => logs.push(`WARN: ${m}`),
        info: (m: string) => logs.push(`INFO: ${m}`),
      },
      tool: {
        transform: () =>
          new Promise((_, rej) => {
            rejectTransform = rej as (err: Error) => void;
          }),
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as Parameters<typeof plugin.setup>[0]);
    cleanup();
    expect(rejectTransform).not.toBeNull();
    rejectTransform!(new Error("late boom"));
    await Promise.resolve();
    await Promise.resolve();
    expect(logs.some((l) => l.includes("late boom"))).toBe(false);
    const notesSecondCall = cleanup();
    expect(notesSecondCall.some((n) => n.includes("late boom"))).toBe(false);
  });
});

describe("#908 eventSessionID falls through blank/non-string session.id", () => {
  test("permission.evaluate and tool.execute.before deny bound member when id is blank/whitespace/non-string", async () => {
    const root = makeTempDir("908");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        const cleanup = plugin.setup({
          location: { directory: project },
          log: { warn: () => {}, info: () => {} },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
            hook: () => ({ dispose: () => {} }),
          },
          permission: { hook: () => ({ dispose: () => {} }) },
          session: {
            create: async () => ({ id: "ses_bound_1" }),
            prompt: async () => ({}),
            get: async () => ({ id: "ses_bound_1", agent: "general" }),
          },
        });
        try {
          const rCreate = await tools.get("run_create")!.execute(
            { goal: "repro" },
            { agent: "coordinator", sessionID: "ses_coord" },
          );
          const runId = (JSON.parse(rCreate.content[0]!.text) as { runId: string }).runId;
          await tools.get("swarm_add")!.execute(
            { runId, name: "alice", brief: "hi" },
            { agent: "coordinator", sessionID: "ses_coord" },
          );

          const permHook = cleanup.hooks["evaluate"] as HookFn;
          const toolHook = cleanup.hooks["execute.before"] as HookFn;

          const evControl: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { sessionID: "ses_bound_1" },
          };
          permHook(evControl);
          expect(evControl["effect"]).toBe("deny");

          const evWs: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { id: "   ", sessionID: "ses_bound_1" },
          };
          permHook(evWs);
          expect(evWs["effect"]).toBe("deny");

          const evNum: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { id: 123, sessionID: "ses_bound_1" },
          };
          permHook(evNum);
          expect(evNum["effect"]).toBe("deny");

          const evInfo: Record<string, unknown> = {
            tool: "subagent",
            agent: "general",
            info: { session: { id: "", sessionID: "ses_bound_1" } },
          };
          toolHook(evInfo);
          expect(evInfo["effect"]).toBe("deny");
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#911 swarm_status enforces killed lapse and target-run binding", () => {
  test("denies killed verifier and cross-run verifier while allowing live target-run verifier", async () => {
    const root = makeTempDir("911");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        const cleanup = plugin.setup({
          location: { directory: project },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
            hook: () => ({ dispose: () => {} }),
          },
          permission: { hook: () => ({ dispose: () => {} }) },
        });
        try {
          const runA = createRun(project, { goal: "run A" });
          const runB = createRun(project, { goal: "run B" });
          addMember(runA.runDir, { name: "verifier-1", role: "verifier" });
          bindMemberSession(runA.runDir, "verifier-1", "sess-ver-killed");
          markMemberKilled(runA.runDir, "verifier-1");
          addMember(runA.runDir, { name: "verifier-2", role: "verifier" });
          bindMemberSession(runA.runDir, "verifier-2", "sess-ver-live");
          addMember(runA.runDir, { name: "worker-1", role: "worker" });
          bindMemberSession(runA.runDir, "worker-1", "sess-worker-live");

          const statusTool = tools.get("swarm_status")!;
          const sKilled = await statusTool.execute(
            { runId: runA.runId },
            { agent: "verifier", sessionID: "sess-ver-killed" },
          );
          expect(sKilled.content[0]!.text).toContain("ERROR: swarm_status denied");

          const sCrossRun = await statusTool.execute(
            { runId: runB.runId },
            { agent: "verifier", sessionID: "sess-ver-live" },
          );
          expect(sCrossRun.content[0]!.text).toContain("ERROR: swarm_status denied");

          const sWorker = await statusTool.execute(
            { runId: runB.runId },
            { agent: "verifier", sessionID: "sess-worker-live" },
          );
          expect(sWorker.content[0]!.text).toContain("ERROR: swarm_status denied");

          // Positive control: live verifier bound to target run A still allowed.
          const sLive = await statusTool.execute(
            { runId: runA.runId },
            { agent: "verifier", sessionID: "sess-ver-live" },
          );
          expect(sLive.content[0]!.text).toContain(`runId=${runA.runId}`);
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#913 verifierShellMutation closes positional-arg eval bypass", () => {
  test("denies single-string and 1-element-array eval $1/$0 mutations while preserving benign positional args", () => {
    const root = makeTempDir("913");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      let capturedPerm: HookFn | null = null;
      const cleanup = plugin.setup({
        location: { directory: project },
        tool: {
          transform: ((fn: (editor: ToolEditor) => void) =>
            fn({ namespace: () => {}, add: () => true })) as TransformFn,
        },
        permission: {
          hook: (_name: string, fn: HookFn) => {
            if (_name === "evaluate") capturedPerm = fn;
            return { dispose: () => {} };
          },
        },
      });
      const permHook = capturedPerm ?? (cleanup.hooks["evaluate"] as HookFn);
      const effectOf = (resources: unknown): string => {
        const ev: Record<string, unknown> = { agent: "verifier", action: "shell", tool: "shell", resources };
        permHook(ev);
        return typeof ev["effect"] === "string" ? ev["effect"] : "allow";
      };
      try {
        expect(effectOf("sh -c 'eval \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf("sh -c 'eval \"$0\"' 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf(["sh -c 'eval \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("deny");
        expect(effectOf(["sh", "-c", 'eval "$1"', "_", "sed -i s/a/b/ f"])).toBe("deny");
        // Benign controls stay allowed.
        expect(effectOf("sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("allow");
        expect(effectOf(["sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
        expect(effectOf("sh -c 'eval \"$1\"' _ 'echo ok'")).toBe("allow");
        expect(effectOf("sh -c 'echo eval \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("allow");
        expect(effectOf(["sh -c 'echo eval \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
        // Nested interpreter execution of positional args is denied.
        expect(effectOf("sh -c 'sh -c \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf(["sh -c 'sh -c \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("deny");
        expect(effectOf(["sh -c 'sh -c \"echo \\\"$1\\\"\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
      } finally {
        cleanup();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#914 validateJsonSchema ignores inherited Object.prototype assertion keywords", () => {
  test("string-form workflow_run schema is unaffected by Object.prototype pollution", async () => {
    const root = makeTempDir("914");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const runCase = async (
          label: string,
          protoKey: string,
          protoVal: unknown,
          replyText: string,
          schema: string,
        ): Promise<string> => {
          const tools = new Map<string, ToolDef>();
          const cleanup = plugin.setup({
            location: { directory: project },
            session: {
              async create() {
                return { id: "s-child" };
              },
              async prompt() {
                return { parts: [{ type: "text", text: replyText }] };
              },
              async wait() {
                return {};
              },
              async context() {
                return [{ role: "assistant", parts: [{ type: "text", text: replyText }] }];
              },
              async get() {
                return {
                  id: "s-child",
                  model: { id: "m1", providerID: "p1" },
                  outcome: "succeeded",
                  tokens: { input: 1, output: 1 },
                };
              },
              async remove() {},
            },
            tool: {
              transform: ((fn: (editor: ToolEditor) => void) =>
                fn({
                  namespace: () => {},
                  add: (def: ToolDef) => {
                    tools.set(def.name, def);
                    return true;
                  },
                })) as TransformFn,
            },
          });
          const proto = Object.prototype as Record<string, unknown>;
          proto[protoKey] = protoVal;
          try {
            const res = await tools.get("workflow_run")!.execute(
              {
                description: label,
                script: JSON.stringify({ steps: [{ agent: { prompt: "hi", schema } }] }),
              },
              { agent: "coordinator", sessionID: "s-coord" },
            );
            return res.content[0]!.text;
          } finally {
            delete proto[protoKey];
            cleanup();
          }
        };

        const minRes = await runCase(
          "proto-minimum",
          "minimum",
          100,
          "5",
          JSON.stringify({ type: "number" }),
        );
        expect(JSON.parse(minRes)).toMatchObject({ status: "completed", result: 5 });

        const addPropRes = await runCase(
          "proto-additionalProperties",
          "additionalProperties",
          false,
          '{"a":1}',
          JSON.stringify({ type: "object" }),
        );
        expect(JSON.parse(addPropRes)).toMatchObject({ status: "completed", result: { a: 1 } });

        const reqRes = await runCase(
          "proto-required",
          "required",
          ["injected"],
          "{}",
          JSON.stringify({ type: "object" }),
        );
        expect(JSON.parse(reqRes)).toMatchObject({ status: "completed", result: {} });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#915 monitor_wait re-evaluates detectStall when working member refreshes updatedAt mid-scan", () => {
  test("returns timeout with stalled=false and posts no stall alert", async () => {
    const root = makeTempDir("915");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        let runDir = "";
        let workerRefreshed = false;
        const cleanup = plugin.setup({
          location: { directory: project },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
          },
          permission: { evaluate: () => {} } as { hook?: unknown },
          session: {
            async get({ sessionID }: { sessionID: string }) {
              if (!workerRefreshed && sessionID === "ses_worker") {
                workerRefreshed = true;
                await new Promise((r) => setTimeout(r, 20));
                updateMember(runDir, "worker", { state: "working", lastReadSeq: 0 });
              }
              return { id: sessionID, state: "running" };
            },
          },
        });
        try {
          const created = JSON.parse(
            (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" })).content[0]!
              .text,
          ) as { runId: string };
          runDir = listRuns(project)[0]!.runDir;
          addMember(runDir, { name: "worker", role: "worker", sessionID: "ses_worker" });
          const membersPath = join(runDir, "members.json");
          const data = JSON.parse(readFileSync(membersPath, "utf8")) as {
            members: Array<{ name: string; state: string; updatedAt: string }>;
          };
          for (const m of data.members) {
            if (m.name === "worker") {
              m.state = "working";
              m.updatedAt = "2020-01-01T00:00:00.000Z";
            }
            if (m.name === "coordinator") m.state = "waiting";
          }
          writeFileSync(membersPath, JSON.stringify(data, null, 2));

          const res = await tools.get("monitor_wait")!.execute(
            { runId: created.runId, timeoutMs: 0 },
            { agent: "monitor", sessionID: "ses_mon" },
          );
          const parsed = JSON.parse(res.content[0]!.text) as {
            outcome: string;
            report: { stalled: boolean };
          };
          expect(parsed.outcome).toBe("timeout");
          expect(parsed.report.stalled).toBe(false);
          expect(readBoard(runDir, 0).length).toBe(0);
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("per-setup workflow isolation and cross-run session bindings", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store BEFORE dynamically importing core/plugin (mirrors
// the sibling plugin suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p1-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const workflowRecordCountForTest = pluginModule.workflowRecordCountForTest;
const {
  RunError,
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  markMemberKilled,
  readBoard,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p1-authz-${label}-`));
  tempDirs.push(dir);
  return dir;
}

interface WorkflowHost {
  api: Record<string, (arg?: unknown) => Promise<unknown>>;
  interrupted: string[];
  removed: string[];
  created: string[];
  pending: Map<string, () => void>;
}

function makeWorkflowHost(): WorkflowHost {
  const interrupted: string[] = [];
  const removed: string[] = [];
  const created: string[] = [];
  const pending = new Map<string, () => void>();
  let seq = 0;
  const api: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async () => {
      seq += 1;
      const id = `ses_child_${seq}`;
      created.push(id);
      return { id, agent: "worker" };
    },
    prompt: async () => ({ id: "msg" }),
    get: async (arg) => {
      const sessionID = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async () => [{ role: "assistant", content: '{"ok":true}' }],
    wait: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          pending.delete(id);
          resolve();
        };
        pending.set(id, done);
        const timer = setTimeout(done, 2000);
        const timerObj = timer as unknown as { unref?: () => void };
        if (typeof timerObj.unref === "function") timerObj.unref();
      });
      return {};
    },
    interrupt: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      interrupted.push(id);
      pending.get(id)?.();
      pending.delete(id);
      return { interrupted: true };
    },
    remove: async (arg) => {
      const id = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
      removed.push(id);
      return {};
    },
  };
  return { api, interrupted, removed, created, pending };
}

interface Captured {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
}

function setupPlugin(projectDir: string, host?: WorkflowHost): Captured {
  const tools = new Map<string, ToolDefinition>();
  const ctx: PluginContext = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    tool: {
      transform: (fn) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool) => {
            tools.set(tool.name, tool);
          },
        };
        fn(editor);
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    ...(host !== undefined ? { session: host.api } : {}),
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
}

function tool(captured: Captured, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

async function callTool(
  captured: Captured,
  name: string,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  return resultText(await tool(captured, name).execute(input, ctx));
}

function expectSuccessJson(text: string): Record<string, unknown> {
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function expectError(text: string): string {
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectRunError(fn: () => unknown): InstanceType<typeof RunError> {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  return caught as InstanceType<typeof RunError>;
}

async function waitForCondition(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("#997 cross-setup workflow records and unload cleanup isolation", () => {
  test("setup B cannot read or cancel setup A workflow records", async () => {
    const root = freshProjectDir("997-read-cancel");
    const projectA = join(root, "p1");
    const projectB = join(root, "p2");
    for (const project of [projectA, projectB]) {
      const fs = await import("node:fs");
      fs.mkdirSync(project, { recursive: true });
    }
    const host = makeWorkflowHost();
    const setupA = setupPlugin(projectA, host);
    const setupB = setupPlugin(projectB);
    try {
      const done = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-secret",
            script: JSON.stringify({ steps: [{ return: { secret: "p1-only" } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const workflowIdA = String(done["workflowId"] ?? "");
      expect(workflowIdA).not.toBe("");

      // Setup B must not read project A's workflow result.
      const readByB = await callTool(
        setupB,
        "workflow_status",
        { workflowId: workflowIdA },
        { agent: "coordinator", sessionID: "ses_p2" },
      );
      expect(readByB.includes("p1-only")).toBe(false);
      expect(readByB.startsWith("ERROR:")).toBe(true);
      // Positive control: setup A still reads its own workflow.
      const readByA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: workflowIdA },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(readByA["status"]).toBe("completed");
      expect(readByA["result"]).toEqual({ secret: "p1-only" });

      // Start a still-running workflow owned by setup A.
      const running = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const runningId = String(running["workflowId"] ?? "");
      expect(runningId).not.toBe("");
      expect(await waitForCondition(() => host.created.length > 0, 1000)).toBe(true);

      const cancelByB = await callTool(
        setupB,
        "workflow_status",
        { workflowId: runningId, cancel: true },
        { agent: "coordinator", sessionID: "ses_p2_other_project" },
      );
      expect(cancelByB.startsWith("ERROR:")).toBe(true);
      expect(cancelByB).not.toContain("p1-live");
      expect(host.interrupted).toEqual([]);
      expect(host.removed).toEqual([]);
      const stillRunning = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningId },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(stillRunning["status"]).toBe("running");

      // Owner cancel still works.
      const cancelledByA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningId, cancel: true },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(cancelledByA["cancelled"]).toBe(true);
    } finally {
      setupB.cleanup();
      setupA.cleanup();
    }
  });

  test("setup B cleanup wipes only setup B workflow state and cancels only its own workflows", async () => {
    const root = freshProjectDir("997-cleanup");
    const projectA = join(root, "p1");
    const projectB = join(root, "p2");
    for (const project of [projectA, projectB]) {
      const fs = await import("node:fs");
      fs.mkdirSync(project, { recursive: true });
    }
    const hostA = makeWorkflowHost();
    const hostB = makeWorkflowHost();
    const setupA = setupPlugin(projectA, hostA);
    const setupB = setupPlugin(projectB, hostB);
    try {
      const doneA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-done",
            script: JSON.stringify({ steps: [{ return: { secret: "p1-only" } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const doneIdA = String(doneA["workflowId"] ?? "");
      const doneB = expectSuccessJson(
        await callTool(
          setupB,
          "workflow_run",
          {
            description: "p2-done",
            script: JSON.stringify({ steps: [{ return: { ok: true } }] }),
          },
          { agent: "coordinator", sessionID: "ses_p2" },
        ),
      );
      expect(typeof doneB["workflowId"]).toBe("string");
      const runningA = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_run",
          {
            description: "p1-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      const runningIdA = String(runningA["workflowId"] ?? "");
      const runningB = expectSuccessJson(
        await callTool(
          setupB,
          "workflow_run",
          {
            description: "p2-live",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({
              steps: [{ agent: { prompt: "slow", schema: { type: "object" } } }],
            }),
          },
          { agent: "coordinator", sessionID: "ses_p2" },
        ),
      );
      expect(typeof runningB["workflowId"]).toBe("string");
      expect(
        await waitForCondition(
          () => hostA.created.length >= 1 && hostB.created.length >= 1,
          1000,
        ),
      ).toBe(true);

      const countBefore = workflowRecordCountForTest();
      expect(countBefore).toBeGreaterThanOrEqual(4);
      setupB.cleanup();

      // Setup B's cleanup must not cancel/interrupt/remove setup A's sessions.
      expect(hostA.interrupted).toEqual([]);
      expect(hostA.removed).toEqual([]);

      // Setup A's records survive setup B cleanup; setup B's records are gone.
      const afterCleanup = await callTool(
        setupA,
        "workflow_status",
        { workflowId: doneIdA },
        { agent: "coordinator", sessionID: "ses_p1" },
      );
      const parsedAfter = expectSuccessJson(afterCleanup);
      expect(parsedAfter["status"]).toBe("completed");
      expect(parsedAfter["result"]).toEqual({ secret: "p1-only" });
      const runningAfter = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningIdA },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(runningAfter["status"]).toBe("running");
      expect(workflowRecordCountForTest()).toBe(countBefore - 2);

      // Setup A still owns its cancel semantics after setup B unloaded.
      const cancelled = expectSuccessJson(
        await callTool(
          setupA,
          "workflow_status",
          { workflowId: runningIdA, cancel: true },
          { agent: "coordinator", sessionID: "ses_p1" },
        ),
      );
      expect(cancelled["cancelled"]).toBe(true);
    } finally {
      setupB.cleanup();
      setupA.cleanup();
    }
  });
});

describe("#986 cross-run session binding isolation", () => {
  test("core bindMemberSession refuses a session already bound in another run (killed or live)", () => {
    const projectDir = freshProjectDir("986-core");
    const runA = createRun(projectDir, { goal: "A" });
    const runB = createRun(projectDir, { goal: "B" });
    addMember(runA.runDir, { name: "dm", role: "monitor" });
    bindMemberSession(runA.runDir, "dm", "ses_killed_mon", "monitor", { role: "monitor" });
    markMemberKilled(runA.runDir, "dm");
    addMember(runA.runDir, { name: "live", role: "worker" });
    bindMemberSession(runA.runDir, "live", "ses_live_a", "worker");
    addMember(runB.runDir, { name: "bob", role: "monitor" });
    addMember(runB.runDir, { name: "carol", role: "worker" });
    const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

    const killedError = expectRunError(() =>
      bindMemberSession(runB.runDir, "bob", "ses_killed_mon", "monitor", { role: "monitor" }),
    );
    expect(killedError.code).toBe("invalid_member");
    expect(killedError.message).toContain("already bound to another member");
    expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

    const liveError = expectRunError(() =>
      bindMemberSession(runB.runDir, "carol", "ses_live_a", "worker"),
    );
    expect(liveError.code).toBe("invalid_member");
    expect(liveError.message).toContain("already bound to another member");
    expect(getMember(runB.runDir, "carol").sessionID).toBeNull();
    expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);

    // Positive control: a fresh session still binds in run B.
    const bound = bindMemberSession(runB.runDir, "bob", "ses_fresh_b", "monitor", {
      role: "monitor",
    });
    expect(bound.sessionID).toBe("ses_fresh_b");
  });

  test("killed monitor session cannot first-touch bind run B bob, and monitor_wait posts nothing", async () => {
    const projectDir = freshProjectDir("986-killed-monitor");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "dm", role: "monitor" });
      bindMemberSession(runA.runDir, "dm", "ses_killed_mon", "monitor", { role: "monitor" });
      markMemberKilled(runA.runDir, "dm");
      addMember(runB.runDir, { name: "bob", role: "monitor" });
      const killed: ToolCallContext = { agent: "monitor", sessionID: "ses_killed_mon" };

      const waitText = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          killed,
        ),
      );
      expect(waitText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const monitorText = expectError(
        await callTool(captured, "monitor_wait", { runId: runB.runId, timeoutMs: 0 }, killed),
      );
      expect(monitorText).toContain("monitor_wait denied");
      expect(monitorText).toContain("killed");
      expect(readBoard(runB.runDir, 0)).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });

  test("killed worker session cannot first-touch bind a non-standing member in another run via board_wait/board_post", async () => {
    const projectDir = freshProjectDir("986-killed-worker");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "alice", role: "worker" });
      bindMemberSession(runA.runDir, "alice", "ses_killed_worker", "worker");
      markMemberKilled(runA.runDir, "alice");
      addMember(runB.runDir, { name: "bob", role: "worker" });
      addMember(runB.runDir, { name: "carol", role: "worker" });
      const killed: ToolCallContext = { agent: "worker", sessionID: "ses_killed_worker" };
      const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

      const waitText = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          killed,
        ),
      );
      expect(waitText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const postText = expectError(
        await callTool(
          captured,
          "board_post",
          { runId: runB.runId, from: "carol", text: "hijacked by killed worker" },
          killed,
        ),
      );
      expect(postText).toContain("already bound to another member");
      expect(getMember(runB.runDir, "carol").sessionID).toBeNull();
      expect(readBoard(runB.runDir, 0)).toEqual([]);
      expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);
    } finally {
      captured.cleanup();
    }
  });

  test("live session bound in run A cannot first-touch bind run B standing-role or non-standing members", async () => {
    const projectDir = freshProjectDir("986-live-foreign");
    const captured = setupPlugin(projectDir);
    try {
      const runA = createRun(projectDir, { goal: "A" });
      const runB = createRun(projectDir, { goal: "B" });
      addMember(runA.runDir, { name: "alice", role: "worker" });
      bindMemberSession(runA.runDir, "alice", "ses_live_a", "worker");
      addMember(runB.runDir, { name: "verifier-2", role: "verifier" });
      addMember(runB.runDir, { name: "bob", role: "worker" });
      const liveA: ToolCallContext = { agent: "verifier", sessionID: "ses_live_a" };
      const beforeB = readFileSync(join(runB.runDir, "members.json"), "utf8");

      const waitStanding = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "verifier-2", sinceSeq: 0, timeoutMs: 0 },
          liveA,
        ),
      );
      expect(waitStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "verifier-2").sessionID).toBeNull();

      const waitNonStanding = expectError(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          { agent: "worker", sessionID: "ses_live_a" },
        ),
      );
      expect(waitNonStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();

      const postNonStanding = expectError(
        await callTool(
          captured,
          "board_post",
          { runId: runB.runId, from: "bob", text: "cross-run first-touch post" },
          { agent: "worker", sessionID: "ses_live_a" },
        ),
      );
      expect(postNonStanding).toContain("already bound to another member");
      expect(getMember(runB.runDir, "bob").sessionID).toBeNull();
      expect(readBoard(runB.runDir, 0)).toEqual([]);
      expect(readFileSync(join(runB.runDir, "members.json"), "utf8")).toBe(beforeB);

      // Positive control: an unbound session can still first-touch bind run B.
      const bound = expectSuccessJson(
        await callTool(
          captured,
          "board_wait",
          { runId: runB.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
          { agent: "worker", sessionID: "ses_fresh_b" },
        ),
      );
      expect(bound["outcome"]).toBe("timeout");
      expect(getMember(runB.runDir, "bob").sessionID).toBe("ses_fresh_b");
      expect(existsSync(join(runB.runDir, "members.json"))).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("host config precedence, symlink guards, spawn denials", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Regression pins for remediation cycle 2026-12-27-r3 Wave P2 cluster
// plugin-authz: #1147 (workflow standing-role type escalation), #1169
// (spawn-depth config source discovery + JSONC), #1170 (host v2.6.7
// session/automation spawn-tool hook coverage), #1202 (symlinked config
// acceptance parity with CLI doctor).

type EnvKey =
  | "XDG_DATA_HOME"
  | "XDG_CONFIG_HOME"
  | "HOME"
  | "OPENCODE_CONFIG"
  | "OPENCODE_CONFIG_DIR"
  | "OPENCODE_CONFIG_CONTENT";

const ENV_KEYS: readonly EnvKey[] = [
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
];

const savedEnv = new Map<EnvKey, string | undefined>();
let testRoot = "";

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  testRoot = mkdtempSync(join(tmpdir(), "tw-r3-p2-plugin-authz-"));
  process.env["XDG_DATA_HOME"] = join(testRoot, "xdg-data");
  process.env["XDG_CONFIG_HOME"] = join(testRoot, "xdg-config");
  process.env["HOME"] = join(testRoot, "home");
  delete process.env["OPENCODE_CONFIG"];
  delete process.env["OPENCODE_CONFIG_DIR"];
  delete process.env["OPENCODE_CONFIG_CONTENT"];
  mkdirSync(process.env["XDG_DATA_HOME"], { recursive: true });
  mkdirSync(process.env["XDG_CONFIG_HOME"], { recursive: true });
  mkdirSync(process.env["HOME"], { recursive: true });
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  if (testRoot !== "") rmSync(testRoot, { recursive: true, force: true });
  testRoot = "";
});

function freshProject(label: string): string {
  const dir = join(testRoot, label);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface HostHarness {
  tools: Map<string, ToolDefinition>;
  created: Array<Record<string, unknown>>;
  permissionHook: HookHandler | undefined;
  toolHook: HookHandler | undefined;
  cleanup: () => void;
}

function setupHost(projectDir: string): HostHarness {
  const tools = new Map<string, ToolDefinition>();
  const created: Array<Record<string, unknown>> = [];
  let permissionHook: HookHandler | undefined;
  let toolHook: HookHandler | undefined;
  let seq = 0;
  const ctx = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (def: ToolDefinition) => {
            tools.set(def.name, def);
          },
        };
        fn(editor);
      },
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") toolHook = handler;
        return { dispose: () => {} };
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") permissionHook = handler;
        return { dispose: () => {} };
      },
    },
    session: {
      create: async (arg: unknown) => {
        created.push((arg ?? {}) as Record<string, unknown>);
        seq += 1;
        return { id: `ses_child_${seq}` };
      },
      prompt: async () => ({}),
      wait: async () => ({}),
      get: async (arg: unknown) => {
        const sessionID = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
        return { id: sessionID, outcome: "succeeded", tokens: { input: 1, output: 1 } };
      },
      context: async () => [{ role: "assistant", content: '"ok"' }],
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
    },
  } as unknown as PluginContext;
  const cleanupHandle = plugin.setup(ctx);
  return {
    tools,
    created,
    permissionHook,
    toolHook,
    cleanup: () => {
      if (typeof cleanupHandle === "function") cleanupHandle();
    },
  };
}

function resultText(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

function agentScript(prompt: string, opts?: Record<string, unknown>): string {
  const agentOpts: Record<string, unknown> = {
    model: { id: "m", providerID: "p" },
    ...(opts ?? {}),
  };
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt,
          schema: { type: "string" },
          opts: agentOpts,
        },
      },
    ],
  });
}

async function callWorkflow(
  host: HostHarness,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  const tool = host.tools.get("workflow_run");
  if (tool === undefined) throw new Error("workflow_run tool missing");
  return resultText(await tool.execute(input, ctx));
}

async function budgetViaChain(projectDir: string): Promise<{ budget: number; creates: number; error: string }> {
  const host = setupHost(projectDir);
  try {
    const run = core.createRun(projectDir, { goal: `spawn budget ${projectDir}` });
    const tool = host.tools.get("workflow_run");
    if (tool === undefined) throw new Error("workflow_run tool missing");
    let ctx: ToolCallContext = { agent: "coordinator", sessionID: "ses_root" };
    for (let depth = 0; depth < 8; depth += 1) {
      const out = resultText(
        await tool.execute(
          {
            description: `depth-${depth}`,
            runId: run.runId,
            script: agentScript(`child-${depth}`),
          },
          ctx,
        ),
      );
      if (out.startsWith("ERROR:")) {
        const match = /budget \((\d+)\)/.exec(out);
        if (match === null) throw new Error(`unexpected spawn denial: ${out}`);
        return { budget: Number(match[1]), creates: host.created.length, error: out };
      }
      const parsed = JSON.parse(out) as { status?: string; sessions?: unknown[] };
      if (parsed.status !== "completed") throw new Error(`workflow failed: ${out}`);
      const child = parsed.sessions?.[0];
      if (typeof child !== "string" || child === "") throw new Error(`workflow returned no child session: ${out}`);
      ctx = { agent: "coordinator", sessionID: child };
    }
    throw new Error("spawn budget chain never reached the budget");
  } finally {
    host.cleanup();
  }
}

function projectConfig(projectDir: string, relativePath: string, content: string): void {
  const target = join(projectDir, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function globalConfig(content: string): void {
  const globalDir = join(process.env["XDG_CONFIG_HOME"] as string, "opencode");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "opencode.json"), content, "utf8");
}

describe("#1169 spawn-depth config source discovery and JSONC", () => {
  test("project .opencode/opencode.json depth 1 is honored", async () => {
    const project = freshProject("cfg-dotopencode");
    projectConfig(
      project,
      join(".opencode", "opencode.json"),
      JSON.stringify({ experimental: { todo: true, subagent_depth: 1 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("project .opencode/opencode.jsonc depth 3 is honored", async () => {
    const project = freshProject("cfg-dotopencode-jsonc");
    projectConfig(
      project,
      join(".opencode", "opencode.jsonc"),
      JSON.stringify({ experimental: { subagent_depth: 3 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("project opencode.jsonc depth 3 is honored", async () => {
    const project = freshProject("cfg-jsonc");
    projectConfig(project, "opencode.jsonc", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("JSONC comments and trailing commas parse without corrupting strings", async () => {
    const project = freshProject("cfg-comment");
    projectConfig(
      project,
      "opencode.json",
      [
        "{",
        "  // line comment",
        '  "description": "http://example.com/*not-a-comment*/",',
        "  /* block comment",
        "     spanning lines */",
        '  "experimental": { "todo": true, "subagent_depth": 4, },',
        "}",
        "",
      ].join("\n"),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(4);
    expect(outcome.creates).toBe(4);
  });

  test("invalid JSONC still fails closed before any spawn", async () => {
    const project = freshProject("cfg-invalid");
    projectConfig(project, "opencode.json", '{\n  // comment\n  "experimental": { "subagent_depth": 1, }\n');
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "invalid config" });
      const tool = host.tools.get("workflow_run");
      if (tool === undefined) throw new Error("workflow_run tool missing");
      const out = resultText(
        await tool.execute(
          { description: "invalid", runId: run.runId, script: agentScript("child") },
          { agent: "coordinator", sessionID: "ses_root" },
        ),
      );
      expect(out.startsWith("ERROR:")).toBe(true);
      expect(out).toContain("config unreadable");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("parent-directory opencode.json discovery is honored", async () => {
    const parent = freshProject("cfg-parent");
    const project = join(parent, "sub");
    mkdirSync(project, { recursive: true });
    projectConfig(parent, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 1 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("OPENCODE_CONFIG file depth 4 is honored", async () => {
    const project = freshProject("cfg-file");
    const configFile = join(testRoot, "custom-config.json");
    writeFileSync(configFile, JSON.stringify({ experimental: { subagent_depth: 4 } }), "utf8");
    process.env["OPENCODE_CONFIG"] = configFile;
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(4);
    expect(outcome.creates).toBe(4);
  });

  test("OPENCODE_CONFIG_DIR directory depth 5 is honored", async () => {
    const project = freshProject("cfg-dir");
    const configDir = join(testRoot, "custom-config-dir");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "opencode.json"),
      JSON.stringify({ experimental: { subagent_depth: 5 } }),
      "utf8",
    );
    process.env["OPENCODE_CONFIG_DIR"] = configDir;
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(5);
    expect(outcome.creates).toBe(5);
  });

  test("OPENCODE_CONFIG_CONTENT depth 5 overrides project config", async () => {
    const project = freshProject("cfg-content");
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 1 } }));
    process.env["OPENCODE_CONFIG_CONTENT"] = JSON.stringify({ experimental: { subagent_depth: 5 } });
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(5);
    expect(outcome.creates).toBe(5);
  });

  test("precedence: .opencode config overrides root direct and global configs", async () => {
    const project = freshProject("cfg-precedence");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 5 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    projectConfig(
      project,
      join(".opencode", "opencode.json"),
      JSON.stringify({ experimental: { subagent_depth: 1 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("host precedence: project experimental without subagent_depth discards global depth 1 (default 2)", async () => {
    const project = freshProject("cfg-exp-only-1");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 1 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { todo: true } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("host precedence: project experimental without subagent_depth discards global depth 5 (default 2)", async () => {
    const project = freshProject("cfg-exp-only-5");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 5 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { todo: true } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("no experimental object anywhere defaults to 2", async () => {
    const project = freshProject("cfg-no-experimental");
    globalConfig(JSON.stringify({ model: "provider/model" }));
    projectConfig(project, "opencode.json", JSON.stringify({ theme: "dark" }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("project depth overrides global depth", async () => {
    const project = freshProject("cfg-project-over-global");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 1 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("OPENCODE_CONFIG_CONTENT experimental-only overrides project depth back to 2", async () => {
    const project = freshProject("cfg-content-exp-only");
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 4 } }));
    process.env["OPENCODE_CONFIG_CONTENT"] = JSON.stringify({ experimental: { todo: true } });
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });
});

describe("#1202 symlinked opencode.json acceptance", () => {
  test("symlinked project opencode.json is followed and its depth honored", async () => {
    const project = freshProject("sym-project");
    const realConfig = join(testRoot, "real-opencode.json");
    writeFileSync(realConfig, JSON.stringify({ experimental: { subagent_depth: 2, todo: true } }), "utf8");
    symlinkSync(realConfig, join(project, "opencode.json"));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("symlinked global opencode.json is followed and its depth honored", async () => {
    const project = freshProject("sym-global");
    const globalDir = join(process.env["XDG_CONFIG_HOME"] as string, "opencode");
    mkdirSync(globalDir, { recursive: true });
    const realConfig = join(testRoot, "real-global-opencode.json");
    writeFileSync(realConfig, JSON.stringify({ experimental: { subagent_depth: 1 } }), "utf8");
    symlinkSync(realConfig, join(globalDir, "opencode.json"));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });
});

describe("#1170 spawn hooks cover host session and automation tool ids", () => {
  const hostSpawnTools = [
    "opencode_session_create",
    "opencode_session_prompt",
    "opencode_session_interrupt",
    "opencode_session_move",
    "opencode_session_rename",
    "automation_create",
    "automation_delete",
    "automation_list",
    "automation_pause",
    "automation_resume",
    "automation_update",
  ];

  test("bound member is denied in both hooks for every host session/automation tool", async () => {
    const project = freshProject("hosttools");
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "host spawn tools" });
      core.addMember(run.runDir, { name: "alice", role: "general", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_bound_general", "general");
      const permission = host.permissionHook;
      const before = host.toolHook;
      if (permission === undefined || before === undefined) throw new Error("spawn hooks not registered");

      for (const toolId of hostSpawnTools) {
        const permEvent: Record<string, unknown> = {
          agent: "general",
          action: toolId,
          sessionID: "ses_bound_general",
          effect: "allow",
        };
        permission(permEvent);
        expect(permEvent["effect"], `permission.evaluate ${toolId}`).toBe("deny");

        const toolEvent: Record<string, unknown> = {
          agent: "general",
          tool: toolId,
          sessionID: "ses_bound_general",
          effect: "allow",
        };
        before(toolEvent);
        expect(toolEvent["effect"], `tool.execute.before ${toolId}`).toBe("deny");
      }

      // Negative control: an unbound session at depth 0 keeps the allow path.
      const freePerm: Record<string, unknown> = {
        agent: "general",
        action: "opencode_session_create",
        sessionID: "ses_unbound_hosttools",
        effect: "allow",
      };
      permission(freePerm);
      expect(freePerm["effect"]).toBe("allow");
      const freeTool: Record<string, unknown> = {
        agent: "general",
        tool: "automation_create",
        sessionID: "ses_unbound_hosttools",
        effect: "allow",
      };
      before(freeTool);
      expect(freeTool["effect"]).toBe("allow");
    } finally {
      host.cleanup();
    }
  });

  test("swarm subagent roles are denied host session/automation tools in both hooks", async () => {
    const project = freshProject("hosttools-role");
    const host = setupHost(project);
    try {
      const permission = host.permissionHook;
      const before = host.toolHook;
      if (permission === undefined || before === undefined) throw new Error("spawn hooks not registered");
      for (const toolId of ["opencode_session_create", "automation_create", "opencode_session_prompt"]) {
        const permEvent: Record<string, unknown> = { agent: "worker", action: toolId, effect: "allow" };
        permission(permEvent);
        expect(permEvent["effect"], `role permission ${toolId}`).toBe("deny");
        const toolEvent: Record<string, unknown> = { agent: "worker", tool: toolId, effect: "allow" };
        before(toolEvent);
        expect(toolEvent["effect"], `role tool ${toolId}`).toBe("deny");
      }
    } finally {
      host.cleanup();
    }
  });
});

describe("#1147 workflow_run standing-role agent type authorization", () => {
  test("unbound non-coordinator caller cannot request standing-role agent types", async () => {
    const project = freshProject("standing-deny");
    const host = setupHost(project);
    try {
      const ctx: ToolCallContext = { agent: "general", sessionID: "ses_general_unbound" };
      const standingTypes = [
        "coordinator",
        "Coordinator",
        " coordinator ",
        "monitor",
        "verifier",
        "narrator",
        "verifier-1",
        "monitor-2",
        "narrator-3",
        "coordinator-1",
      ];
      for (const typeName of standingTypes) {
        const out = await callWorkflow(
          host,
          { description: "standing role", script: agentScript("coordinator-ish", { type_name: typeName }) },
          ctx,
        );
        const parsed = JSON.parse(out) as { status?: string; error?: { message?: string } };
        expect(parsed.status, typeName).toBe("failed");
        expect(String(parsed.error?.message ?? ""), typeName).toContain("standing role");
      }
      const roleAlias = await callWorkflow(
        host,
        { description: "role alias", script: agentScript("coordinator-ish", { role: "coordinator" }) },
        ctx,
      );
      const parsedAlias = JSON.parse(roleAlias) as { status?: string; error?: { message?: string } };
      expect(parsedAlias.status).toBe("failed");
      expect(String(parsedAlias.error?.message ?? "")).toContain("standing role");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("bound non-coordinator session stays spawn-denied before any agent type runs", async () => {
    const project = freshProject("standing-bound");
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "standing bound" });
      core.addMember(run.runDir, { name: "w1", role: "worker" });
      core.bindMemberSession(run.runDir, "w1", "ses_worker_bound", "worker");
      const out = await callWorkflow(
        host,
        {
          description: "bound escape",
          runId: run.runId,
          script: agentScript("coordinator-ish", { type_name: "coordinator" }),
        },
        { agent: "general", sessionID: "ses_worker_bound" },
      );
      expect(out.startsWith("ERROR:")).toBe(true);
      expect(out).toContain("spawn denied");
      expect(out).toContain("bound member");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("coordinator workflows keep inherited and explicit standing-role agent types", async () => {
    const project = freshProject("standing-allow");
    const host = setupHost(project);
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord_root" };
      const inherited = JSON.parse(
        await callWorkflow(host, { description: "inherited", script: agentScript("c1") }, coordCtx),
      ) as { status?: string };
      expect(inherited.status).toBe("completed");
      expect(host.created[0]?.["agent"]).toBe("coordinator");

      const explicit = JSON.parse(
        await callWorkflow(
          host,
          { description: "explicit coordinator", script: agentScript("c2", { type_name: "coordinator" }) },
          coordCtx,
        ),
      ) as { status?: string };
      expect(explicit.status).toBe("completed");
      expect(host.created[1]?.["agent"]).toBe("coordinator");

      const verifier = JSON.parse(
        await callWorkflow(
          host,
          { description: "verifier", script: agentScript("c3", { type_name: "verifier" }) },
          coordCtx,
        ),
      ) as { status?: string };
      expect(verifier.status).toBe("completed");
      expect(host.created[2]?.["agent"]).toBe("verifier");

      const worker = JSON.parse(
        await callWorkflow(
          host,
          { description: "worker", script: agentScript("c4", { type_name: "worker" }) },
          { agent: "general", sessionID: "ses_general_ok" },
        ),
      ) as { status?: string };
      expect(worker.status).toBe("completed");
      expect(host.created[3]?.["agent"]).toBe("worker");
    } finally {
      host.cleanup();
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("padded session normalization and thenable registrations", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

const previousDataHome = process.env["XDG_DATA_HOME"];
const previousConfigHome = process.env["XDG_CONFIG_HOME"];
const tempDirs: string[] = [];

afterEach(() => {
  if (previousDataHome === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousDataHome;
  if (previousConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousConfigHome;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshWorkspace(label: string): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-plugin-authz-${label}-`));
  tempDirs.push(root);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  process.env["XDG_DATA_HOME"] = join(root, "data");
  process.env["XDG_CONFIG_HOME"] = join(root, "config");
  mkdirSync(process.env["XDG_DATA_HOME"], { recursive: true });
  mkdirSync(process.env["XDG_CONFIG_HOME"], { recursive: true });
  return { root, project };
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

interface HostCall {
  op: string;
  sessionID?: unknown;
}

interface BehaviorHost {
  ctx: PluginContext;
  tools: Map<string, ToolDefinition>;
  calls: HostCall[];
  sessions: Set<string>;
}

function createBehaviorHost(projectDir: string): BehaviorHost {
  const tools = new Map<string, ToolDefinition>();
  const calls: HostCall[] = [];
  const sessions = new Set<string>();
  let created = 0;
  const requireSession = (method: string, sessionID: unknown): void => {
    if (typeof sessionID !== "string" || !sessions.has(sessionID)) {
      throw new Error(`session not found: ${JSON.stringify(sessionID)}`);
    }
  };
  const host = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (
        fn: (editor: {
          namespace: (ns: { name: string; description: string }) => void;
          add: (def: ToolDefinition) => boolean;
        }) => void,
      ) => {
        fn({
          namespace: () => {},
          add: (def: ToolDefinition) => {
            tools.set(def.name, def);
            return true;
          },
        });
        return { dispose: () => {} };
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    session: {
      create: async () => {
        created += 1;
        const id = `ses_new_${created}`;
        sessions.add(id);
        calls.push({ op: "create", sessionID: id });
        return { id };
      },
      prompt: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "prompt", sessionID: args?.sessionID });
        requireSession("prompt", args?.sessionID);
        return {};
      },
      wait: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "wait", sessionID: args?.sessionID });
        requireSession("wait", args?.sessionID);
        return {};
      },
      get: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "get", sessionID: args?.sessionID });
        requireSession("get", args?.sessionID);
        return {
          model: { id: "m", providerID: "p" },
          outcome: "succeeded",
          tokens: { input: 1, output: 1 },
        };
      },
      context: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "context", sessionID: args?.sessionID });
        requireSession("context", args?.sessionID);
        return [{ role: "assistant", content: '"ok"' }];
      },
      remove: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "remove", sessionID: args?.sessionID });
        requireSession("remove", args?.sessionID);
        if (typeof args?.sessionID === "string") sessions.delete(args.sessionID);
        return {};
      },
      interrupt: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "interrupt", sessionID: args?.sessionID });
        requireSession("interrupt", args?.sessionID);
        return { interrupted: true };
      },
    },
    model: {
      list: async () => ({ data: [] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
  };
  return { ctx: host as unknown as PluginContext, tools, calls, sessions };
}

async function runTool(
  host: BehaviorHost,
  name: string,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<ToolResult> {
  const tool = host.tools.get(name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return await tool.execute(input, callCtx);
}

interface TestEditor {
  namespace: () => unknown;
  add: (tool: ToolDefinition) => unknown;
}

function setupWithEditor(
  projectDir: string,
  log: Record<string, unknown>,
  editor: TestEditor,
): SetupCleanup {
  const host = {
    location: { directory: projectDir },
    log,
    tool: {
      transform: (fn: (ed: TestEditor) => void): { dispose: () => void } => {
        fn(editor);
        return { dispose: () => {} };
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
  };
  return plugin.setup(host as unknown as PluginContext);
}

function createLogRecorder(): {
  logs: string[];
  log: { info: (message: string) => void; warn: (message: string) => void; error: (message: string) => void; debug: (message: string) => void };
} {
  const logs: string[] = [];
  return {
    logs,
    log: {
      info: (message: string) => {
        logs.push(`INFO:${message}`);
      },
      warn: (message: string) => {
        logs.push(`WARN:${message}`);
      },
      error: (message: string) => {
        logs.push(`ERROR:${message}`);
      },
      debug: (message: string) => {
        logs.push(`DEBUG:${message}`);
      },
    },
  };
}

describe("#1174 caller-supplied session IDs are trimmed at parse boundaries", () => {
  test("workflow agent opts.sessionID accepts padded caller/bound member IDs and calls host trimmed", async () => {
    const { project } = freshWorkspace("1174-workflow");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_coord");
    host.sessions.add("ses_alice");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "sid workflow" });
      core.addMember(run.runDir, { name: "alice", role: "worker", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
      const cases: Array<[string, string, string]> = [
        ["caller-padded", " ses_coord ", "ses_coord"],
        ["bound-padded", " ses_alice ", "ses_alice"],
      ];
      for (const [label, padded, expected] of cases) {
        host.calls.length = 0;
        const res = await runTool(
          host,
          "workflow_run",
          {
            description: label,
            runId: run.runId,
            script: JSON.stringify({
              steps: [
                {
                  agent: {
                    prompt: "hi",
                    schema: { type: "string" },
                    opts: { sessionID: padded },
                  },
                },
              ],
            }),
          },
          coordCtx,
        );
        const payload = JSON.parse(resultText(res)) as {
          status?: string;
          error?: { message?: string };
          sessions?: string[];
        };
        expect(payload.error?.message).toBeUndefined();
        expect(payload.status).toBe("completed");
        expect(payload.sessions).toEqual([expected]);
        const sessionCalls = host.calls.filter(
          (call) => call.op === "prompt" || call.op === "wait" || call.op === "get" || call.op === "context",
        );
        expect(sessionCalls.length).toBeGreaterThanOrEqual(4);
        for (const call of sessionCalls) expect(call.sessionID).toBe(expected);
      }
    } finally {
      cleanup();
    }
  });

  test("swarm_add fork.sessionID trims padded caller/bound member IDs before ownership and host context", async () => {
    const { project } = freshWorkspace("1174-fork");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_coord");
    host.sessions.add("ses_alice");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "sid fork" });
      core.addMember(run.runDir, { name: "alice", role: "worker", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
      const cases: Array<[string, string, string]> = [
        ["bob", " ses_alice ", "ses_alice"],
        ["carol", " ses_coord ", "ses_coord"],
      ];
      for (const [name, padded, expected] of cases) {
        host.calls.length = 0;
        const res = await runTool(
          host,
          "swarm_add",
          {
            runId: run.runId,
            name,
            brief: "hi",
            workspace: "inherit",
            fork: { sessionID: padded },
          },
          coordCtx,
        );
        const text = resultText(res);
        expect(text.startsWith("ERROR:")).toBe(false);
        const payload = JSON.parse(text) as { members?: Array<{ name?: string; sessionID?: string }> };
        expect(payload.members?.[0]?.name).toBe(name);
        const contextCalls = host.calls.filter((call) => call.op === "context");
        expect(contextCalls).toEqual([{ op: "context", sessionID: expected }]);
        expect(host.calls.some((call) => call.sessionID === padded)).toBe(false);
      }
    } finally {
      cleanup();
    }
  });
});

describe("#1176 legacy whitespace-padded members.json sessionID reaches host APIs trimmed", () => {
  test("swarm_prompt and swarm_kill trim legacy padded stored binding for host calls and payloads", async () => {
    const { project } = freshWorkspace("1176-legacy");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_legacy_padded");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "legacy padded member" });
      core.addMember(run.runDir, { name: "carol", role: "worker", parentMember: "coordinator" });
      const membersPath = join(run.runDir, "members.json");
      const patchMember = (sessionID: string, state: string): void => {
        const registry = JSON.parse(readFileSync(membersPath, "utf8")) as {
          members: Array<Record<string, unknown>>;
        };
        const carol = registry.members.find((member) => member["name"] === "carol");
        if (!carol) throw new Error("carol record missing");
        carol["sessionID"] = sessionID;
        carol["state"] = state;
        writeFileSync(membersPath, `${JSON.stringify(registry, null, 2)}\n`);
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

      patchMember(" ses_legacy_padded ", "waiting");
      const promptRes = await runTool(
        host,
        "swarm_prompt",
        { runId: run.runId, name: "carol", text: "hi" },
        coordCtx,
      );
      const promptText = resultText(promptRes);
      expect(promptText.startsWith("ERROR:")).toBe(false);
      expect(JSON.parse(promptText)).toEqual({
        outcome: "prompted",
        name: "carol",
        sessionID: "ses_legacy_padded",
      });
      expect(host.calls).toContainEqual({ op: "prompt", sessionID: "ses_legacy_padded" });
      expect(host.calls.some((call) => call.sessionID === " ses_legacy_padded ")).toBe(false);

      patchMember(" ses_legacy_padded ", "waiting");
      host.calls.length = 0;
      const killRes = await runTool(host, "swarm_kill", { runId: run.runId, name: "carol" }, coordCtx);
      const killPayload = JSON.parse(resultText(killRes)) as {
        outcome?: string;
        sessionID?: string;
        detail?: string;
        interrupted?: boolean;
      };
      expect(killPayload.outcome).toBe("killed");
      expect(killPayload.sessionID).toBe("ses_legacy_padded");
      expect(killPayload.detail).toBeUndefined();
      expect(host.calls).toContainEqual({ op: "remove", sessionID: "ses_legacy_padded" });
      expect(host.calls.some((call) => call.sessionID === " ses_legacy_padded ")).toBe(false);
      const controlCalls = host.calls.filter((call) => call.op === "interrupt" || call.op === "wait");
      expect(controlCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of controlCalls) expect(call.sessionID).toBe("ses_legacy_padded");
    } finally {
      cleanup();
    }
  });
});

describe("#1177 thenable host logger and editor returns are handled", () => {
  test("loudSignal handles rejected logger thenables without unhandledRejection and falls back loudly", async () => {
    const { project } = freshWorkspace("1177-log");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const warnLines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((arg) => String(arg)).join(" "));
    };
    process.on("unhandledRejection", onUnhandled);
    const host = {
      location: { directory: project },
      log: {
        warn: () => Promise.reject(new Error("log-warn-reject")),
        info: () => {},
        error: () => {},
      },
    };
    const cleanup = plugin.setup(host as unknown as PluginContext);
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(
        warnLines.some((line) => line.includes("log delivery rejected") && line.includes("log-warn-reject")),
      ).toBe(true);
    } finally {
      cleanup();
      console.warn = originalWarn;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("rejected editor.add thenables are handled, degrade loudly, and prune the registry", async () => {
    const { project } = freshWorkspace("1177-add-reject");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: () => Promise.reject(new Error("add-reject")),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toEqual([]);
      expect(recorder.logs.some((line) => line.includes("registered 19 tools"))).toBe(false);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("tool registration degraded") &&
            line.includes("editor.add(ping) failed: add-reject"),
        ),
      ).toBe(true);
      const notes = cleanup();
      expect(notes.some((note) => note.includes("tool registration degraded: editor.add(ping) failed: add-reject"))).toBe(
        true,
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("editor.add thenable resolving false is treated like synchronous rejection", async () => {
    const { project } = freshWorkspace("1177-add-false");
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: async () => false,
    });
    let notes: string[] = [];
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(recorder.logs.some((line) => line.includes("registered 19 tools"))).toBe(false);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("editor.add(ping) failed: host editor rejected the definition (returned false)") &&
            line.includes("(registered 0 tools)"),
        ),
      ).toBe(true);
    } finally {
      notes = cleanup();
    }
    const degradedNotes = notes.filter((note) => note.includes("tool registration degraded: editor.add("));
    expect(degradedNotes).toHaveLength(19);
    expect(notes.some((note) => note.includes("registered 19 tools"))).toBe(false);
  });

  test("editor.add thenable resolving accepted still registers all tools after settlement", async () => {
    const { project } = freshWorkspace("1177-add-true");
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: async () => undefined,
    });
    let notes: string[] = [];
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        recorder.logs.some((line) => line.startsWith("INFO:") && line.includes("registered 19 tools")),
      ).toBe(true);
      expect(recorder.logs.some((line) => line.includes("tool registration degraded"))).toBe(false);
    } finally {
      notes = cleanup();
    }
    expect(notes.some((note) => note.includes("tool registration degraded"))).toBe(false);
  });

  test("rejected editor.namespace thenable is handled loudly without blocking adds", async () => {
    const { project } = freshWorkspace("1177-ns-reject");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => Promise.reject(new Error("ns-reject")),
      add: () => true,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("tool registration degraded") &&
            line.includes("editor.namespace failed: ns-reject"),
        ),
      ).toBe(true);
      expect(
        recorder.logs.some((line) => line.startsWith("INFO:") && line.includes("registered 19 tools")),
      ).toBe(false);
      const notes = cleanup();
      expect(
        notes.some((note) => note.includes("tool registration degraded: editor.namespace failed: ns-reject")),
      ).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("swarm_add authz, corruption fail-closed, roles and tasks/fork", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;
const { addMember, bindMemberSession, createRun, getMember, listMembers, readBoard } = core;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p2-${label}-`));
  tempDirs.push(dir);
  return dir;
}

interface HostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostControl {
  calls: HostCall[];
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  promptTexts: Map<string, string>;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    promptTexts: new Map(),
  };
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
      const id = `ses_p2f_${fakeSessionCounter}`;
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (typeof input["text"] === "string") host.promptTexts.set(sessionID, input["text"]);
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      const agent =
        existing !== undefined && typeof existing["agent"] === "string" ? existing["agent"] : "worker";
      const model =
        existing !== undefined && existing["model"] !== undefined
          ? existing["model"]
          : { id: "host-model", providerID: "hostprov" };
      return {
        id: sessionID,
        agent,
        model,
        tokens: { input: 10, output: 5, reasoning: 2 },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.contexts.get(sessionID);
      if (existing !== undefined) return existing;
      return [{ role: "user", content: `context-${sessionID}` }];
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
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
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
  host: HostControl;
}

function fakeContext(options: { projectDir: string; hostControl?: HostControl }): Captured {
  const tools: ToolDefinition[] = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const beforeHandlers: HookHandler[] = [];
  const host = options.hostControl ?? newHostControl();
  const ctx: PluginContext = {
    location: { directory: options.projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: {
        before: (handler: HookHandler) => {
          beforeHandlers.push(handler);
        },
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
    session: fakeSessionApi(host),
    model: fakeModelApi(host),
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools, permissionHandlers, beforeHandlers, host };
}

function setupSwarm(projectDir: string): Captured {
  const captured = fakeContext({ projectDir });
  plugin.setup(captured.ctx);
  return captured;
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

function expectSuccessMembers(result: ToolResult): Array<Record<string, unknown>> {
  const parsed = expectSuccessJson(result);
  const members = parsed["members"];
  expect(Array.isArray(members)).toBe(true);
  return members as Array<Record<string, unknown>>;
}

function hostCalls(captured: Captured, method: string): Array<Record<string, unknown>> {
  return captured.host.calls
    .filter((call) => call.api === "session" && call.method === method)
    .map((call) => (isRecord(call.arg) ? call.arg : {}));
}

function promptCallsFor(captured: Captured, sessionID: string): Array<Record<string, unknown>> {
  return hostCalls(captured, "prompt").filter((arg) => arg["sessionID"] === sessionID);
}

function promptTextFor(captured: Captured, sessionID: string): string {
  const calls = promptCallsFor(captured, sessionID);
  const last = calls[calls.length - 1];
  return last !== undefined && typeof last["text"] === "string" ? last["text"] : "";
}

function schemaBranches(schema: ToolInputSchema): ToolInputSchema[] {
  const union = schema["anyOf"] ?? schema["oneOf"];
  if (Array.isArray(union)) {
    const branches: ToolInputSchema[] = [];
    for (const candidate of union) {
      if (isRecord(candidate)) branches.push(candidate as unknown as ToolInputSchema);
    }
    if (branches.length > 0) return branches;
  }
  return [schema];
}

describe("P2 plugin-add-authz regressions", () => {
  test("#594 swarm_add board-append failure: identical retry resumes bound member instead of dead-ending", async () => {
    const projectDir = freshProjectDir("594");
    const captured = setupSwarm(projectDir);
    const handle = createRun(projectDir, { goal: "p2-594-board-retry" });
    const boardPath = join(handle.runDir, "board.jsonl");
    writeFileSync(boardPath, "{ corrupt board line\n", "utf8");
    const add = toolByName(captured.tools, "swarm_add").execute;
    const coordCtx = { agent: "coordinator", sessionID: "ses_p2_594_coord" };

    const first = expectError(
      await add({ runId: handle.runId, name: "alice", brief: "do alpha" }, coordCtx),
    );
    expect(first).toContain("board post step failed");
    expect(hostCalls(captured, "create")).toHaveLength(1);
    const afterFailure = getMember(handle.runDir, "alice");
    expect(afterFailure.sessionID).not.toBeNull();
    const firstSession = afterFailure.sessionID ?? "";
    expect(firstSession.length).toBeGreaterThan(0);
    expect(captured.host.sessions.has(firstSession)).toBe(true);
    expect(() => readBoard(handle.runDir, 0)).toThrow();

    // Heal the board and retry the IDENTICAL call: it must resume the bound
    // member in place (post brief + prompt), never die on already-bound.
    writeFileSync(boardPath, "", "utf8");
    const retriedMembers = expectSuccessMembers(
      await add({ runId: handle.runId, name: "alice", brief: "do alpha" }, coordCtx),
    );
    expect(retriedMembers).toHaveLength(1);
    const retried = retriedMembers[0] ?? {};
    expect(retried["name"]).toBe("alice");
    expect(retried["createdSeq"]).toBe(1);
    expect(retried["resumed"]).toBe(true);
    expect(retried["sessionID"]).toBe(firstSession);
    expect(hostCalls(captured, "create")).toHaveLength(1);
    const board = readBoard(handle.runDir, 0);
    expect(board).toHaveLength(1);
    expect(board.map((message) => message.text)).toEqual(["@alice do alpha"]);
    expect(promptCallsFor(captured, firstSession)).toHaveLength(1);
    expect(promptTextFor(captured, firstSession)).toBe(
      `[teamwork brief]\nrunId: ${handle.runId}\nmemberName: alice\nbriefSeq: 1\n\ndo alpha`,
    );

    // A third identical retry still succeeds with no duplicate side effects.
    const thirdMembers = expectSuccessMembers(
      await add({ runId: handle.runId, name: "alice", brief: "do alpha" }, coordCtx),
    );
    expect(thirdMembers).toHaveLength(1);
    expect(thirdMembers[0]?.["sessionID"]).toBe(firstSession);
    expect(thirdMembers[0]?.["createdSeq"]).toBe(1);
    expect(thirdMembers[0]?.["resumed"]).toBe(true);
    expect(hostCalls(captured, "create")).toHaveLength(1);
    expect(readBoard(handle.runDir, 0).map((message) => message.text)).toEqual(["@alice do alpha"]);
    expect(promptCallsFor(captured, firstSession)).toHaveLength(1);

    // A bound member re-added under a DIFFERENT brief is still refused.
    const mismatch = expectError(
      await add({ runId: handle.runId, name: "alice", brief: "different task" }, coordCtx),
    );
    expect(mismatch).toContain("already exists bound");
  });

  describe("#596 corrupt/missing run.json fails closed in cross-process spawn-denial scan", () => {
    type RunDamage = "corrupt" | "missing";

    function bindDamagedRun(projectDir: string, sessionID: string, damage: RunDamage): string {
      const handle = createRun(projectDir, { goal: `p2-596-${damage}` });
      addMember(handle.runDir, { name: "alice" });
      bindMemberSession(handle.runDir, "alice", sessionID, "general");
      const runJsonPath = join(handle.runDir, "run.json");
      if (damage === "corrupt") writeFileSync(runJsonPath, "{ not valid run json\n", "utf8");
      else unlinkSync(runJsonPath);
      return handle.runId;
    }

    function assertPermissionDenied(damage: RunDamage, sessionID: string): void {
      const projectDir = freshProjectDir(`596-${damage}-perm`);
      bindDamagedRun(projectDir, sessionID, damage);
      const captured = fakeContext({ projectDir });
      plugin.setup(captured.ctx);
      const handler = captured.permissionHandlers.get("evaluate");
      if (!handler) throw new Error("permission evaluate handler not registered");
      const event: Record<string, unknown> = {
        agent: "general",
        action: "subagent",
        sessionID,
        effect: "allow",
      };
      handler(event);
      expect(event["effect"]).toBe("deny");
    }

    function assertBeforeDenied(damage: RunDamage, sessionID: string): void {
      const projectDir = freshProjectDir(`596-${damage}-before`);
      bindDamagedRun(projectDir, sessionID, damage);
      const captured = fakeContext({ projectDir });
      plugin.setup(captured.ctx);
      const handler = captured.beforeHandlers[0];
      if (!handler) throw new Error("tool.execute.before handler not registered");
      const event: Record<string, unknown> = {
        tool: "task",
        agent: "general",
        sessionID,
        effect: "allow",
      };
      handler(event);
      expect(event["effect"]).toBe("deny");
    }

    test("corrupt run.json: permission.evaluate denies spawn (fresh never-bound session)", () => {
      assertPermissionDenied("corrupt", "ses_p2_596_corrupt_perm");
    });

    test("missing run.json: permission.evaluate denies spawn (fresh never-bound session)", () => {
      assertPermissionDenied("missing", "ses_p2_596_missing_perm");
    });

    test("corrupt run.json: tool.execute.before denies spawn (fresh never-bound session)", () => {
      assertBeforeDenied("corrupt", "ses_p2_596_corrupt_before");
    });

    test("missing run.json: tool.execute.before denies spawn (fresh never-bound session)", () => {
      assertBeforeDenied("missing", "ses_p2_596_missing_before");
    });

    test("corrupt run.json: workflow_run fails closed on scan corruption with zero sessions", async () => {
      const projectDir = freshProjectDir("596-wf");
      const sessionID = "ses_p2_596_wf_corrupt";
      bindDamagedRun(projectDir, sessionID, "corrupt");
      const captured = fakeContext({ projectDir });
      plugin.setup(captured.ctx);
      const script = JSON.stringify({
        steps: [{ agent: { prompt: "child task", schema: { type: "string" } } }],
      });
      const result = await toolByName(captured.tools, "workflow_run").execute(
        { description: "corrupt scan workflow", script },
        { agent: "general", sessionID },
      );
      const text = expectError(result);
      expect(text).toMatch(/corrupt|scan/i);
      expect(hostCalls(captured, "create")).toHaveLength(0);
    });
  });

  test("#586 unbound-resume with changed role updates registry role to match session/result", async () => {
    const projectDir = freshProjectDir("586");
    const captured = setupSwarm(projectDir);
    const handle = createRun(projectDir, { goal: "p2-586-resume-role" });
    addMember(handle.runDir, { name: "boss" });
    expect(getMember(handle.runDir, "boss").role).toBe("worker");
    const coordCtx = { agent: "coordinator", sessionID: "ses_p2_586_coord" };

    const members = expectSuccessMembers(
      await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "boss", brief: "lead", role: "monitor" },
        coordCtx,
      ),
    );
    expect(members).toHaveLength(1);
    expect(members[0]?.["name"]).toBe("boss");
    expect(members[0]?.["role"]).toBe("monitor");
    const creates = hostCalls(captured, "create");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.["agent"]).toBe("monitor");

    const record = getMember(handle.runDir, "boss");
    expect(record.sessionID).not.toBeNull();
    expect(record.sessionID).toBe(String(members[0]?.["sessionID"] ?? ""));
    expect(record.agent).toBe("monitor");
    expect(record.role).toBe("monitor");
  });

  describe("#602 standing-role dispatch documents and spawns narrator/verifier roles", () => {
    test("swarm_add role narrator/verifier creates matching host sessions and registry roles", async () => {
      const projectDir = freshProjectDir("602");
      const captured = setupSwarm(projectDir);
      const handle = createRun(projectDir, { goal: "p2-602-role-dispatch" });
      const add = toolByName(captured.tools, "swarm_add").execute;
      const coordCtx = { agent: "coordinator", sessionID: "ses_p2_602_coord" };

      const narratorMembers = expectSuccessMembers(
        await add(
          { runId: handle.runId, name: "narr", brief: "refresh view", role: "narrator" },
          coordCtx,
        ),
      );
      expect(narratorMembers[0]?.["role"]).toBe("narrator");
      const verifierMembers = expectSuccessMembers(
        await add(
          { runId: handle.runId, name: "verif", brief: "run tests", role: "verifier" },
          coordCtx,
        ),
      );
      expect(verifierMembers[0]?.["role"]).toBe("verifier");

      const creates = hostCalls(captured, "create");
      expect(creates.map((call) => call["agent"])).toEqual(["narrator", "verifier"]);
      const narratorRecord = getMember(handle.runDir, "narr");
      expect(narratorRecord.role).toBe("narrator");
      expect(narratorRecord.agent).toBe("narrator");
      expect(narratorRecord.sessionID).not.toBeNull();
      const verifierRecord = getMember(handle.runDir, "verif");
      expect(verifierRecord.role).toBe("verifier");
      expect(verifierRecord.agent).toBe("verifier");
      expect(verifierRecord.sessionID).not.toBeNull();
    });
  });

  describe("#632 swarm_add accepts agy 1.6.3 tasks string-array and fork roster-string", () => {
    test("schema: tasks has integer(1..16) and string-array(1..16) branches; fork has string(minLength 1) and object branches", () => {
      const captured = setupSwarm(freshProjectDir("632-schema"));
      const props = toolByName(captured.tools, "swarm_add").input.properties;
      const tasksSchema = props["tasks"];
      expect(tasksSchema).toBeDefined();
      if (tasksSchema === undefined) throw new Error("tasks schema missing");
      const taskBranches = schemaBranches(tasksSchema);
      const integerBranch = taskBranches.find(
        (branch) =>
          branch.type === "integer" && branch.minimum === 1 && branch.maximum === 16,
      );
      expect(integerBranch).toBeDefined();
      const arrayBranch = taskBranches.find(
        (branch) =>
          branch.type === "array" &&
          branch.items?.type === "string" &&
          branch.minItems === 1 &&
          branch.maxItems === 16,
      );
      expect(arrayBranch).toBeDefined();

      const forkSchema = props["fork"];
      expect(forkSchema).toBeDefined();
      if (forkSchema === undefined) throw new Error("fork schema missing");
      const forkBranches = schemaBranches(forkSchema);
      const stringBranch = forkBranches.find(
        (branch) => branch.type === "string" && branch.minLength === 1,
      );
      expect(stringBranch).toBeDefined();
      const objectBranch = forkBranches.find((branch) => branch.type === "object");
      expect(objectBranch).toBeDefined();
    });

    test("tasks string-array fans out name-1..name-N with combined briefs and per-worker prompts", async () => {
      const projectDir = freshProjectDir("632-tasks");
      const captured = setupSwarm(projectDir);
      const handle = createRun(projectDir, { goal: "p2-632-tasks-array" });
      const coordCtx = { agent: "coordinator", sessionID: "ses_p2_632_tasks_coord" };

      const members = expectSuccessMembers(
        await toolByName(captured.tools, "swarm_add").execute(
          {
            runId: handle.runId,
            name: "shard",
            brief: "shared brief",
            tasks: ["parse lexer", "parse ast"],
          },
          coordCtx,
        ),
      );
      expect(members.map((member) => member["name"])).toEqual(["shard-1", "shard-2"]);
      const sessionIDs = members.map((member) => String(member["sessionID"] ?? ""));
      expect(new Set(sessionIDs).size).toBe(2);
      for (const sessionID of sessionIDs) {
        expect(sessionID.length).toBeGreaterThan(0);
        expect(captured.host.sessions.has(sessionID)).toBe(true);
      }
      expect(members.map((member) => member["role"])).toEqual(["worker", "worker"]);
      expect(hostCalls(captured, "create").map((call) => call["agent"])).toEqual([
        "worker",
        "worker",
      ]);
      expect(getMember(handle.runDir, "shard-1").sessionID).toBe(sessionIDs[0] ?? "");
      expect(getMember(handle.runDir, "shard-2").sessionID).toBe(sessionIDs[1] ?? "");
      expect(getMember(handle.runDir, "shard-1").role).toBe("worker");
      expect(getMember(handle.runDir, "shard-2").role).toBe("worker");

      const board = readBoard(handle.runDir, 0);
      expect(board.map((message) => message.text)).toEqual([
        "@shard-1 shared brief\n\nparse lexer",
        "@shard-2 shared brief\n\nparse ast",
      ]);
      const firstPrompt = promptTextFor(captured, sessionIDs[0] ?? "");
      expect(firstPrompt).toContain("[teamwork brief]");
      expect(firstPrompt).toContain("memberName: shard-1");
      expect(firstPrompt).toContain("shared brief\n\nparse lexer");
      const secondPrompt = promptTextFor(captured, sessionIDs[1] ?? "");
      expect(secondPrompt).toContain("[teamwork brief]");
      expect(secondPrompt).toContain("memberName: shard-2");
      expect(secondPrompt).toContain("shared brief\n\nparse ast");
    });

    test("tasks/n validation rejects empty, >16, non-string items, and tasks/n mismatch with zero side effects", async () => {
      const projectDir = freshProjectDir("632-validation");
      const captured = setupSwarm(projectDir);
      const handle = createRun(projectDir, { goal: "p2-632-tasks-validation" });
      const add = toolByName(captured.tools, "swarm_add").execute;
      const coordCtx = { agent: "coordinator", sessionID: "ses_p2_632_val_coord" };
      const badInputs: Array<Record<string, unknown>> = [
        { runId: handle.runId, name: "empty", brief: "x", tasks: [] },
        {
          runId: handle.runId,
          name: "many",
          brief: "x",
          tasks: Array.from({ length: 17 }, (_, index) => `slice-${index}`),
        },
        { runId: handle.runId, name: "nonstr", brief: "x", tasks: [1] },
        { runId: handle.runId, name: "mismatch", brief: "x", tasks: ["a", "b"], n: 3 },
      ];
      for (const input of badInputs) {
        expectError(await add(input, coordCtx));
      }
      expect(listMembers(handle.runDir).map((member) => member.name)).toEqual(["coordinator"]);
      expect(hostCalls(captured, "create")).toHaveLength(0);
    });

    test("fork roster-string resolves coordinator/caller or existing bound member; unknown roster name errors", async () => {
      const projectDir = freshProjectDir("632-fork");
      const captured = setupSwarm(projectDir);
      captured.host.contexts.set("coord-ctx-marker", [
        { role: "user", content: "coordinator prior context coord-ctx-marker" },
      ]);
      captured.host.contexts.set("alice-ctx-marker", [
        { role: "user", content: "alice prior context alice-ctx-marker" },
      ]);
      const handle = createRun(projectDir, { goal: "p2-632-fork-roster" });
      addMember(handle.runDir, { name: "alice", role: "worker" });
      bindMemberSession(handle.runDir, "alice", "alice-ctx-marker", "worker");
      const add = toolByName(captured.tools, "swarm_add").execute;
      const coordCtx = { agent: "coordinator", sessionID: "coord-ctx-marker" };

      const child1 = expectSuccessMembers(
        await add({ runId: handle.runId, name: "child1", brief: "from coord", fork: "coordinator" }, coordCtx),
      );
      expect(child1[0]?.["name"]).toBe("child1");
      const child1Prompt = promptTextFor(captured, String(child1[0]?.["sessionID"] ?? ""));
      expect(child1Prompt).toContain("coord-ctx-marker");
      expect(child1Prompt).not.toContain("alice-ctx-marker");

      const child2 = expectSuccessMembers(
        await add({ runId: handle.runId, name: "child2", brief: "from alice", fork: "alice" }, coordCtx),
      );
      expect(child2[0]?.["name"]).toBe("child2");
      const child2Prompt = promptTextFor(captured, String(child2[0]?.["sessionID"] ?? ""));
      expect(child2Prompt).toContain("alice-ctx-marker");
      expect(child2Prompt).not.toContain("coord-ctx-marker");

      const createsBefore = hostCalls(captured, "create").length;
      expect(createsBefore).toBe(2);
      const ghostError = expectError(
        await add({ runId: handle.runId, name: "child3", brief: "bad", fork: "ghost" }, coordCtx),
      );
      expect(ghostError).toMatch(/fork/i);
      expect(ghostError).toMatch(/unresolv/i);
      expect(() => getMember(handle.runDir, "child3")).toThrow();
      expect(hostCalls(captured, "create")).toHaveLength(createsBefore);
    });
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("host tool.call alias resolution (#624/#625)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store and project dir in temp directories BEFORE loading
// the plugin (mirrors tests/unit/plugin.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-calltool-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-calltool-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const ROOT_SESSION = "ses_root";

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

/**
 * OpenCode v2.6.7 host tool catalog naming semantics (binary sha256
 * e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f):
 *   eC  @0xad30500  sanitize tool name
 *   X9  @0xad3052e  catalog key: `<namespace with dots -> _>_<eC(name)>`
 *   $P  @0xae106af  dotted host alias: `<namespace>.<eC(name)>`
 *   Bd  @0xae105bc  lookup: exact key, then `.` -> `_` key whose $P equals
 *                   the request, then any registration whose $P matches.
 * For teamwork tools: key `teamwork_ping`, dotted alias `teamwork.ping`;
 * the bare name `ping` misses the host catalog.
 */
function eC(def: ToolDefinition): string {
  return String(def.name).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function X9(def: ToolDefinition): string {
  return `${def.options.namespace.replaceAll(".", "_")}_${eC(def)}`;
}

function dottedAlias(def: ToolDefinition): string {
  return `${def.options.namespace}.${eC(def)}`;
}

interface HostCatalogHit {
  id: string;
  registration: ToolDefinition;
}

function lookupHostTool(catalog: Map<string, ToolDefinition>, name: string): HostCatalogHit | undefined {
  const direct = catalog.get(name);
  if (direct !== undefined) return { id: name, registration: direct };
  const underscoreForm = name.replaceAll(".", "_");
  const viaUnderscore = catalog.get(underscoreForm);
  if (viaUnderscore !== undefined && dottedAlias(viaUnderscore) === name) {
    return { id: underscoreForm, registration: viaUnderscore };
  }
  for (const [id, registration] of catalog) {
    if (dottedAlias(registration) === name) return { id, registration };
  }
  return undefined;
}

interface HostState {
  creates: Array<Record<string, unknown>>;
  removed: Set<string>;
  counter: number;
}

function makeSessionApi(host: HostState): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    create: async (arg?: unknown) => {
      const input = asRecord(arg);
      host.counter += 1;
      const id = `ses_p2_${host.counter}`;
      host.creates.push({ ...input, id });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return { id: `msg_${sessionID}`, sessionID };
    },
    wait: async () => ({}),
    get: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async () => [{ role: "assistant", type: "assistant", content: '"leaf-ok"' }],
    interrupt: async () => ({ interrupted: true }),
    remove: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removed.add(sessionID);
      return {};
    },
    switchModel: async () => ({}),
  };
}

function makeModelApi(): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
}

type HostToolCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;

interface Fixture {
  tools: ToolDefinition[];
  host: HostState;
  hostCall: HostToolCall;
  hostCallNames: string[];
  workflowRunTool: ToolDefinition;
}

function setupFixture(): Fixture {
  const tools: ToolDefinition[] = [];
  const host: HostState = { creates: [], removed: new Set<string>(), counter: 0 };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      hook: () => Promise.resolve({ dispose() {} }),
    },
    permission: { hook: () => Promise.resolve({ dispose() {} }) },
    session: makeSessionApi(host),
    model: makeModelApi(),
  };
  plugin.setup(ctx);
  const workflowRunTool = tools.find((tool) => tool.name === "workflow_run");
  if (workflowRunTool === undefined) throw new Error("workflow_run was not registered");
  const catalog = new Map<string, ToolDefinition>();
  for (const tool of tools) catalog.set(X9(tool), tool);
  const hostCallNames: string[] = [];
  const hostCall: HostToolCall = async (name, args) => {
    hostCallNames.push(name);
    const hit = lookupHostTool(catalog, name);
    if (hit === undefined) throw new Error(`No tool named "${name}" is available to this call.`);
    return await hit.registration.execute(args, {
      sessionID: ROOT_SESSION,
      agent: "coordinator",
      tool: { call: hostCall },
    });
  };
  return { tools, host, hostCall, hostCallNames, workflowRunTool };
}

function hostWorkflowCtx(fixture: Fixture): ToolCallContext {
  return {
    sessionID: ROOT_SESSION,
    agent: "coordinator",
    tool: { call: fixture.hostCall },
  };
}

async function runWorkflow(
  fixture: Fixture,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  const result = await fixture.workflowRunTool.execute(input, callCtx);
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

test("#624 bare teamwork tool names resolve through the v2.6.7 host tool.call catalog", async () => {
  const fixture = setupFixture();
  const ctx = hostWorkflowCtx(fixture);

  // Controls: the host-exposed aliases keep working through host tool.call.
  for (const alias of ["teamwork_ping", "teamwork.ping"]) {
    const out = await runWorkflow(
      fixture,
      {
        description: `alias ${alias}`,
        script: JSON.stringify({ steps: [{ call: [alias, { message: "hi" }] }] }),
      },
      ctx,
    );
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toBe("pong:hi");
  }

  // Control: dotted workflow_status already resolves through the host catalog;
  // it must reach the tool body rather than fail as an unknown tool.
  const dottedStatus = await runWorkflow(
    fixture,
    {
      description: "dotted workflow_status via host",
      script: JSON.stringify({
        steps: [{ call: ["teamwork.workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    ctx,
  );
  expect(dottedStatus["status"]).toBe("failed");
  expect(errorOf(dottedStatus).message).not.toContain("unknown tool");
  expect(errorOf(dottedStatus).message).not.toContain("No tool named");
  expect(errorOf(dottedStatus).message).toContain("unknown workflowId");

  // #624 reproduction: bare "ping" must resolve through host tool.call.
  const barePing = await runWorkflow(
    fixture,
    {
      description: "bare ping via host",
      script: JSON.stringify({ steps: [{ call: ["ping", { message: "hi" }] }] }),
    },
    ctx,
  );
  expect(barePing["status"]).toBe("completed");
  expect(barePing["result"]).toBe("pong:hi");

  // Bare workflow_status must reach the tool body, not miss the host catalog.
  const bareStatus = await runWorkflow(
    fixture,
    {
      description: "bare workflow_status via host",
      script: JSON.stringify({
        steps: [{ call: ["workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    ctx,
  );
  expect(bareStatus["status"]).toBe("failed");
  expect(errorOf(bareStatus).message).not.toContain("No tool named");
  expect(errorOf(bareStatus).message).toContain("unknown workflowId");

  // Bare board_post must execute through the host path (side effect lands).
  const handle = createRun(projectDir, { goal: "p2-calltool-bare-board-post" });
  const bareBoard = await runWorkflow(
    fixture,
    {
      description: "bare board_post via host",
      script: JSON.stringify({
        steps: [
          {
            call: [
              "board_post",
              { runId: handle.runId, from: "coordinator", text: "@all bare host path" },
            ],
          },
        ],
      }),
    },
    ctx,
  );
  expect(bareBoard["status"]).toBe("completed");
  expect(readBoard(handle.runDir, 0).map((message) => message.text)).toContain("@all bare host path");
  expect(fixture.hostCallNames.length).toBeGreaterThan(0);
});

test("#624 dotted teamwork.<name> aliases resolve on the plugin registry fallback", async () => {
  const fixture = setupFixture();
  const registryCtx: ToolCallContext = { sessionID: ROOT_SESSION, agent: "coordinator" };

  const dottedPing = await runWorkflow(
    fixture,
    {
      description: "dotted ping via registry",
      script: JSON.stringify({ steps: [{ call: ["teamwork.ping", { message: "hi" }] }] }),
    },
    registryCtx,
  );
  expect(dottedPing["status"]).toBe("completed");
  expect(dottedPing["result"]).toBe("pong:hi");

  const dottedStatus = await runWorkflow(
    fixture,
    {
      description: "dotted workflow_status via registry",
      script: JSON.stringify({
        steps: [{ call: ["teamwork.workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    registryCtx,
  );
  expect(dottedStatus["status"]).toBe("failed");
  expect(errorOf(dottedStatus).message).not.toContain("unknown tool");
  expect(errorOf(dottedStatus).message).toContain("unknown workflowId");
});

test("#625 dotted teamwork.workflow_run alias is depth-guarded through host tool.call", async () => {
  const fixture = setupFixture();
  const ctx = hostWorkflowCtx(fixture);
  const leaf = JSON.stringify({ steps: [{ agent: { prompt: "leaf task", schema: { type: "string" } } }] });

  function nested(target: string, depth: number): string {
    let script = leaf;
    for (let index = 0; index < depth; index += 1) {
      script = JSON.stringify({
        steps: [
          {
            return: {
              $call: [target, { description: `nested-${index}`, script }],
            },
          },
        ],
      });
    }
    return script;
  }

  // Positive depth-1 leg: outer -> nested workflow (leaf agent) completes
  // and creates exactly one child session.
  const depthOneBefore = fixture.host.creates.length;
  const depthOne = await runWorkflow(
    fixture,
    { description: "dotted depth-1", script: nested("teamwork.workflow_run", 1) },
    ctx,
  );
  expect(depthOne["status"]).toBe("completed");
  expect(fixture.host.creates.length - depthOneBefore).toBe(1);

  // Control: underscore alias depth-2 is already refused before any leaf
  // session is created.
  const underscoreBefore = fixture.host.creates.length;
  const underscoreDepthTwo = await runWorkflow(
    fixture,
    { description: "underscore depth-2", script: nested("teamwork_workflow_run", 2) },
    ctx,
  );
  const underscoreText = JSON.stringify(underscoreDepthTwo);
  expect(underscoreText).toContain("spawn denied");
  expect(underscoreText).toContain("depth");
  expect(fixture.host.creates.length - underscoreBefore).toBe(0);

  // #625 reproduction: depth-2 via the host-accepted dotted alias must be
  // refused at the depth budget before the innermost leaf creates a session.
  const dottedBefore = fixture.host.creates.length;
  const dottedDepthTwo = await runWorkflow(
    fixture,
    { description: "dotted depth-2", script: nested("teamwork.workflow_run", 2) },
    ctx,
  );
  const dottedText = JSON.stringify(dottedDepthTwo);
  expect(dottedText).toContain("spawn denied");
  expect(dottedText).toContain("depth");
  expect(fixture.host.creates.length - dottedBefore).toBe(0);
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

afterAll(() => {
  __applyEnv(__originalEnv);
  rmSync(__sharedRoot, { recursive: true, force: true });
});
