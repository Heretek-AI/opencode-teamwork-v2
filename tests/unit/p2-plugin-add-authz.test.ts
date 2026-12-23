import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolEditor,
  ToolInputSchema,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/plugin.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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
    test("coordinator prompt names swarm_add role for narrator and verifier bullets", () => {
      const doc = readFileSync(join(import.meta.dir, "../../agents/coordinator.md"), "utf8")
        .replace(/\s+/g, " ")
        .trim();
      const narratorStart = doc.indexOf("- **narrator**");
      expect(narratorStart).toBeGreaterThanOrEqual(0);
      const monitorStart = doc.indexOf("- **monitor**", narratorStart + 1);
      expect(monitorStart).toBeGreaterThan(narratorStart);
      const narratorBlock = doc.slice(narratorStart, monitorStart);
      expect(narratorBlock).toContain("`teamwork_swarm_add` role `narrator`");

      const verifierStart = doc.indexOf("- **verifier**");
      expect(verifierStart).toBeGreaterThanOrEqual(0);
      const cliStart = doc.indexOf("## CLI", verifierStart + 1);
      expect(cliStart).toBeGreaterThan(verifierStart);
      const verifierBlock = doc.slice(verifierStart, cliStart);
      expect(verifierBlock).toContain("`teamwork_swarm_add` role `verifier`");
    });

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
