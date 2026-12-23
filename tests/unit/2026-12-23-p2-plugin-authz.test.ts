import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
// the plugin (mirrors tests/unit/p2-plugin-add-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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
