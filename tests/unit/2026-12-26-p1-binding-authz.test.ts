import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  SetupCleanup,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing core and
// the plugin (mirrors tests/unit/2026-12-23-p2-plugin-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p1-binding-authz-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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
