import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/p2-plugin-add-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-authz-add-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
