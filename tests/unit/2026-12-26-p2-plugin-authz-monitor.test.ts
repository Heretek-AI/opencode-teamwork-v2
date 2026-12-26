import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
// the plugin (mirrors tests/unit/2026-12-26-p1-binding-authz.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-authz-monitor-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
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
