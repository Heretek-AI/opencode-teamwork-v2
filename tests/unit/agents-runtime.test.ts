import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIO } from "../../src/cli/index.ts";
import type { BoardMessage, MemberRecord, RunError as RunErrorType } from "../../src/core/index.ts";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store/config before importing the shipped modules.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const testRoot = mkdtempSync(join(tmpdir(), "teamwork-agents-runtime-"));
const xdgDir = join(testRoot, "xdg");
const configDir = join(testRoot, "config");
mkdirSync(xdgDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const cli = await import("../../src/cli/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;

const {
  RunError,
  addMember,
  appendBoardMessage,
  createChannel,
  createRun,
  detectStall,
  doneMessage,
  getMember,
  loadMembers,
  loadRun,
  markMemberKilled,
  readBoard,
  removeMemberWorkspace,
  updateMember,
  validateView,
  wakesMember,
} = core;

const REPO_ROOT = join(import.meta.dir, "..", "..");
const tempDirs: string[] = [testRoot];

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-agents-${label}-`));
  tempDirs.push(dir);
  return dir;
}

interface CapturedCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostControl {
  calls: CapturedCall[];
  sessions: Map<string, Record<string, unknown>>;
  getThrow: Set<string>;
  busy: Set<string>;
  warns: string[];
}

function newHostControl(): HostControl {
  return { calls: [], sessions: new Map(), getThrow: new Set(), busy: new Set(), warns: [] };
}

let fakeSessionCounter = 0;

function argRecord(arg: unknown): Record<string, unknown> {
  return arg !== null && typeof arg === "object" && !Array.isArray(arg)
    ? (arg as Record<string, unknown>)
    : {};
}

function makeFakeHost(host: HostControl): {
  session: Record<string, (arg?: unknown) => Promise<unknown>>;
  model: Record<string, (arg?: unknown) => Promise<unknown>>;
} {
  const record = (api: "session" | "model", method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api, method, arg });
    return argRecord(arg);
  };
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      fakeSessionCounter += 1;
      const id = `ses_rt_${fakeSessionCounter}`;
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      record("session", "prompt", arg);
      return {};
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.getThrow.has(sessionID)) throw new Error(`host get failed for ${sessionID}`);
      const existing = host.sessions.get(sessionID);
      const busy = host.busy.has(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: busy ? undefined : "succeeded",
        time: busy ? { busy: Date.now() } : { idle: 12345 },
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
      const input = record("session", "remove", arg);
      host.sessions.delete(String(input["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("session", "switchModel", arg);
      return {};
    },
  };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: [{ id: "group/muse-x", providerID: "magpie", variants: [{ id: "low" }] }] };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: { id: "group/muse-x", providerID: "magpie" } };
    },
  };
  return { session, model };
}

interface CapturedPlugin {
  tools: ToolDefinition[];
  host: HostControl;
  cleanup: () => void;
}

function makePluginContext(options?: { projectDir?: string; host?: HostControl }): CapturedPlugin {
  const tools: ToolDefinition[] = [];
  const host = options?.host ?? newHostControl();
  const api = makeFakeHost(host);
  const beforeHandlers: HookHandler[] = [];
  const ctx: PluginContext = {
    location: { directory: options?.projectDir ?? freshProjectDir("plugin-default") },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: {
        before: (handler: HookHandler) => {
          beforeHandlers.push(handler);
        },
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        void name;
        void handler;
      },
    },
    log: {
      info: () => {},
      debug: () => {},
      warn: (message: string) => {
        host.warns.push(message);
      },
      error: () => {},
    },
    session: api.session,
    model: api.model,
  };
  const cleanup: SetupCleanup = plugin.setup(ctx);
  void beforeHandlers;
  return { tools, host, cleanup: () => void cleanup() };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonText(result: ToolResult): unknown {
  return JSON.parse(resultText(result)) as unknown;
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function validViewFixture(): Record<string, unknown> {
  return {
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
}

const COORD_CTX: ToolCallContext = { agent: "coordinator", sessionID: "ses_rt_coord" };
const WORKER_CTX: ToolCallContext = { agent: "worker", sessionID: "ses_rt_worker" };
const NARRATOR_CTX: ToolCallContext = { agent: "narrator", sessionID: "ses_rt_narrator" };
const MONITOR_CTX: ToolCallContext = { agent: "monitor", sessionID: "ses_rt_monitor" };
const VERIFIER_CTX: ToolCallContext = { agent: "verifier", sessionID: "ses_rt_verifier" };

function captureIO(
  env: Record<string, string | undefined>,
  projectDir: string,
): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      env,
      projectDir,
    },
    out,
    err,
  };
}

describe("plugin tool-body frontmatter gates", () => {
  test("ping/run_create/run_list/swarm_models denied for subagent roles, allowed for coordinator", async () => {
    const captured = makePluginContext({ projectDir: freshProjectDir("gates-simple") });
    try {
      const ping = toolByName(captured.tools, "ping").execute;
      expect(resultText(await ping({}, COORD_CTX))).toBe("pong");
      for (const deniedCtx of [WORKER_CTX, NARRATOR_CTX, MONITOR_CTX, VERIFIER_CTX]) {
        const text = expectError(await ping({}, deniedCtx));
        expect(text).toContain("ping denied");
      }

      const runCreate = toolByName(captured.tools, "run_create").execute;
      expectError(await runCreate({ goal: "denied-create" }, WORKER_CTX));
      const created = parseJsonText(await runCreate({ goal: "allowed-create" }, COORD_CTX)) as {
        runId: string;
      };
      expect(typeof created.runId).toBe("string");
      expect(created.runId.length).toBeGreaterThan(0);
      expectError(await runCreate({ goal: "denied-create-2" }, NARRATOR_CTX));

      const runList = toolByName(captured.tools, "run_list").execute;
      expectError(await runList({}, WORKER_CTX));
      const listed = parseJsonText(await runList({}, COORD_CTX)) as { runs: unknown[] };
      expect(Array.isArray(listed.runs)).toBe(true);

      const swarmModels = toolByName(captured.tools, "swarm_models").execute;
      expectError(await swarmModels({}, WORKER_CTX));
      expectError(await swarmModels({}, VERIFIER_CTX));
      expect(resultText(await swarmModels({}, COORD_CTX))).toContain("default:");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_status denied for worker/narrator/monitor, allowed for verifier and coordinator", async () => {
    const project = freshProjectDir("gate-status");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "gate-status", dataDir: xdgDir });
      const status = toolByName(captured.tools, "swarm_status").execute;
      for (const deniedCtx of [WORKER_CTX, NARRATOR_CTX, MONITOR_CTX]) {
        const text = expectError(await status({ runId: handle.runId }, deniedCtx));
        expect(text).toContain("swarm_status denied");
      }
      expect(resultText(await status({ runId: handle.runId }, VERIFIER_CTX))).toContain(
        `runId=${handle.runId}`,
      );
      expect(resultText(await status({ runId: handle.runId }, COORD_CTX))).toContain(
        `runId=${handle.runId}`,
      );
    } finally {
      captured.cleanup();
    }
  });

  test("workflow_status: subagent read and cancel denied; coordinator read and cancel allowed", async () => {
    const captured = makePluginContext({ projectDir: freshProjectDir("gate-workflow") });
    try {
      const run = parseJsonText(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "gate-workflow",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({ steps: [{ sleep: 60000 }] }),
          },
          COORD_CTX,
        ),
      ) as { workflowId: string; status: string };
      expect(run.status).toBe("running");
      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;

      expectError(await workflowStatus({ workflowId: run.workflowId }, WORKER_CTX));
      const cancelDenied = expectError(
        await workflowStatus({ workflowId: run.workflowId, cancel: true }, WORKER_CTX),
      );
      expect(cancelDenied).toContain("workflow_status denied");
      expectError(await workflowStatus({ workflowId: run.workflowId, cancel: true }, VERIFIER_CTX));

      const read = parseJsonText(
        await workflowStatus({ workflowId: run.workflowId }, COORD_CTX),
      ) as { status: string };
      expect(read.status).toBe("running");

      const cancelled = parseJsonText(
        await workflowStatus({ workflowId: run.workflowId, cancel: true }, COORD_CTX),
      ) as { status: string; cancelled: boolean };
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.cancelled).toBe(true);
    } finally {
      captured.cleanup();
    }
  });

  test("narrator board_post and board_wait denials carry exact files-only reasons", async () => {
    const project = freshProjectDir("narrator-reasons");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "narrator-reasons", dataDir: xdgDir });
      addMember(handle.runDir, { name: "alice" }, { dataDir: xdgDir });
      const postDenied = expectError(
        await toolByName(captured.tools, "board_post").execute(
          { runId: handle.runId, from: "narrator", text: "@all hi" },
          NARRATOR_CTX,
        ),
      );
      expect(postDenied).toContain(
        "board_post denied: narrator is files-only and must never post to the board",
      );
      const waitDenied = expectError(
        await toolByName(captured.tools, "board_wait").execute(
          { runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 0 },
          NARRATOR_CTX,
        ),
      );
      expect(waitDenied).toContain(
        "board_wait denied: narrator is files-only and must not wait on the board",
      );
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_status session.get failure marks sessionLookup=failed and warns; ok member unmarked", async () => {
    const project = freshProjectDir("status-get-failure");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "status-get-failure", dataDir: xdgDir });
      addMember(
        handle.runDir,
        { name: "okone", role: "worker", sessionID: "ses_rt_ok" },
        { dataDir: xdgDir },
      );
      addMember(
        handle.runDir,
        { name: "brokenone", role: "worker", sessionID: "ses_rt_broken" },
        { dataDir: xdgDir },
      );
      captured.host.getThrow.add("ses_rt_broken");
      const text = resultText(
        await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, COORD_CTX),
      );
      const lineFor = (name: string): string =>
        text.split("\n").find((line) => line.startsWith(`${name} `)) ?? "";
      expect(lineFor("brokenone")).toContain("sessionLookup=failed");
      expect(lineFor("brokenone")).toContain("tokens=unknown");
      expect(lineFor("okone")).not.toContain("sessionLookup=failed");
      // 10+5+2 plus 999 cache reads and 7 cache writes (#1406).
      expect(lineFor("okone")).toContain("tokens=1023");
      expect(
        captured.host.warns.some((warn) => warn.includes("swarm_status")),
        `expected a swarm_status WARN, got: ${captured.host.warns.join(" | ")}`,
      ).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});

describe("view, protocol, stall and status runtime invariants", () => {
  test("validateView: optional reel accepted, empty headline rejected, cross-list duplicate id rejected", () => {
    const unique = validViewFixture();
    expect(validateView(unique) as unknown).toEqual(unique);
    const withoutOptional = validViewFixture();
    delete withoutOptional["reel"];
    expect(validateView(withoutOptional) as unknown).toEqual(withoutOptional);
    const emptyHeadline = validViewFixture();
    emptyHeadline["headline"] = "";
    expect(() => validateView(emptyHeadline)).toThrow();

    const colliding = validViewFixture();
    colliding["threads"] = [{ id: "dup-1", state: "active" }];
    colliding["attention"] = [{ id: "dup-1" }];
    let caught: unknown;
    try {
      validateView(colliding);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunError);
    const runError = caught as RunErrorType;
    expect(runError.code).toBe("invalid_view");
    expect(runError.message).toContain('view contains duplicate id "dup-1"');
  });

  test("canonical [done] brief=#N binds; stale @coordinator prefix is prefixed and unbound", () => {
    const boardMessage = (
      seq: number,
      from: string,
      text: string,
      mentions: string[],
      kind: "message" | "done" = "message",
    ): BoardMessage => ({ seq, from, text, mentions, channel: "main", channels: [], kind });

    const canonical = doneMessage("[done] brief=#2 ok", "worker");
    expect(canonical.kind).toBe("done");
    expect(canonical.mentions).toEqual(["coordinator"]);
    expect(canonical.text.startsWith("[done] brief=#2")).toBe(true);
    const stale = doneMessage("@coordinator [done] brief=#2 ok", "worker");
    expect(stale.text).toBe("[done] @coordinator [done] brief=#2 ok");

    const brief1 = boardMessage(1, "coordinator", "@alice brief one", ["alice"]);
    const canonicalDone = doneMessage("[done] brief=#1 ok", "alice");
    const doneMsg = boardMessage(2, "alice", canonicalDone.text, [...(canonicalDone.mentions ?? [])], "done");
    expect(cli.incompleteMembers([brief1, doneMsg])).not.toContain("alice");

    const brief2 = boardMessage(2, "coordinator", "@alice re-brief", ["alice"]);
    const boundOld = doneMessage("[done] brief=#1 ok", "alice");
    const boundOldMsg = boardMessage(3, "alice", boundOld.text, [...(boundOld.mentions ?? [])], "done");
    expect(cli.incompleteMembers([brief1, brief2, boundOldMsg])).toEqual(["alice"]);

    const staleOld = doneMessage("@coordinator [done] brief=#1 ok", "alice");
    expect(staleOld.text).toBe("[done] @coordinator [done] brief=#1 ok");
    const staleOldMsg = boardMessage(3, "alice", staleOld.text, [...(staleOld.mentions ?? [])], "done");
    expect(cli.incompleteMembers([brief1, brief2, staleOldMsg])).toEqual([]);
  });

  test("structured verifier done mentions only coordinator when author is un-addressed", () => {
    const project = freshProjectDir("verifier-author");
    const handle = createRun(project, { goal: "verifier-author", dataDir: xdgDir });
    addMember(
      handle.runDir,
      { name: "verifier", role: "verifier", workspace: { mode: "inherit" } },
      { dataDir: xdgDir },
    );
    addMember(handle.runDir, { name: "alice", role: "worker" }, { dataDir: xdgDir });

    const cleanText = "[done] brief=#1 verifier: PASS bun test exit=0 evidence=#2 author=alice";
    const clean = appendBoardMessage(handle.runDir, doneMessage(cleanText, "verifier"), { dataDir: xdgDir });
    expect(clean.mentions).toContain("coordinator");
    expect(clean.mentions).not.toContain("alice");
    expect(wakesMember(clean, "alice")).toBe(false);
    expect(wakesMember(clean, "coordinator")).toBe(true);

    const staleText = "[done] brief=#1 verifier: PASS bun test exit=0 evidence=#2 author=@alice";
    const stale = appendBoardMessage(handle.runDir, doneMessage(staleText, "verifier"), { dataDir: xdgDir });
    expect(stale.mentions).toContain("alice");
    expect(wakesMember(stale, "alice")).toBe(true);
    expect(readBoard(handle.runDir, 0, { dataDir: xdgDir })).toHaveLength(2);
  });

  test("detectStall: aged working watcher is hung, fresh working masks, monitor-1 by name is excluded", () => {
    const NOW = "2026-01-01T00:00:00.000Z";
    const OLD = "2025-12-31T23:40:00.000Z";
    const stallMember = (patch: Partial<MemberRecord> & { name: string }): MemberRecord => ({
      role: "worker",
      parentMember: null,
      state: "waiting",
      sessionID: null,
      agent: null,
      model: null,
      workspace: { mode: "inherit" },
      channels: [],
      mentionsOnly: true,
      createdSeq: 0,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...patch,
    });
    const coordinator = stallMember({ name: "coordinator", role: "coordinator" });
    const aged = stallMember({ name: "alice", state: "working", updatedAt: OLD });
    const hung = detectStall({ members: [coordinator, aged], board: [], doneSeq: null }, { now: NOW });
    expect(hung.stalled).toBe(true);
    expect(hung.cause).toBe("hung");
    expect(hung.waitingOn).toEqual(["alice"]);
    expect(hung.summary).toContain("hung");

    const fresh = stallMember({ name: "alice", state: "working", updatedAt: NOW });
    const masked = detectStall({ members: [coordinator, fresh], board: [], doneSeq: null }, { now: NOW });
    expect(masked.stalled).toBe(false);
    expect(masked.cause).toBeUndefined();
    expect(masked.summary).toContain("alice is working");

    const project = freshProjectDir("monitor-name-exclusion");
    const run = createRun(project, { goal: "monitor-name-exclusion", dataDir: xdgDir });
    markMemberKilled(run.runDir, "coordinator", { dataDir: xdgDir });
    addMember(run.runDir, { name: "monitor-1", role: "worker" }, { dataDir: xdgDir });
    const reg = loadMembers(run.runDir, { dataDir: xdgDir });
    const report = detectStall({
      members: reg.members,
      board: readBoard(run.runDir, 0, { dataDir: xdgDir }),
      doneSeq: null,
      channels: reg.channels,
    });
    expect(report.stalled).toBe(false);
    expect(report.summary).toBe("not stalled: no live non-monitor members");
  });

  test("swarm_status derives stopped for registry working with idle bound session", async () => {
    const project = freshProjectDir("status-idle");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "status-idle", dataDir: xdgDir });
      addMember(
        handle.runDir,
        { name: "beta", role: "worker", sessionID: "ses_rt_idle", workspace: { mode: "inherit" } },
        { dataDir: xdgDir },
      );
      updateMember(handle.runDir, "beta", { state: "working" }, { dataDir: xdgDir });
      addMember(
        handle.runDir,
        { name: "alpha", role: "worker", sessionID: "ses_rt_busy", workspace: { mode: "inherit" } },
        { dataDir: xdgDir },
      );
      captured.host.busy.add("ses_rt_busy");
      addMember(
        handle.runDir,
        { name: "gamma", role: "worker", sessionID: "ses_rt_waiting", workspace: { mode: "inherit" } },
        { dataDir: xdgDir },
      );
      addMember(
        handle.runDir,
        { name: "delta", role: "worker", sessionID: "ses_rt_killed", workspace: { mode: "inherit" } },
        { dataDir: xdgDir },
      );
      updateMember(handle.runDir, "delta", { state: "working" }, { dataDir: xdgDir });
      markMemberKilled(handle.runDir, "delta", { dataDir: xdgDir });

      const status = resultText(
        await toolByName(captured.tools, "swarm_status").execute(
          { runId: handle.runId },
          { agent: "coordinator", sessionID: "ses_rt_coord_status" },
        ),
      );
      const lineFor = (name: string): string =>
        status.split("\n").find((line) => line.startsWith(`${name} `)) ?? "";
      expect(lineFor("beta")).toContain("state=stopped");
      expect(lineFor("alpha")).toContain("state=working");
      expect(lineFor("gamma")).toContain("state=waiting");
      expect(lineFor("delta")).toContain("state=killed");
    } finally {
      captured.cleanup();
    }
  });

  test("removeMemberWorkspace is a no-op for inherit", () => {
    const project = freshProjectDir("inherit-noop");
    const keepFile = join(project, "keep.txt");
    writeFileSync(keepFile, "keep\n", "utf8");
    const handle = createRun(project, { goal: "inherit-noop", dataDir: xdgDir });
    addMember(
      handle.runDir,
      { name: "alice", role: "worker", workspace: { mode: "inherit" } },
      { dataDir: xdgDir },
    );
    const before = getMember(handle.runDir, "alice", { dataDir: xdgDir });
    removeMemberWorkspace(handle.runDir, "alice", { dataDir: xdgDir });
    const after = getMember(handle.runDir, "alice", { dataDir: xdgDir });
    expect(after).toEqual(before);
    expect(after.workspace).toEqual({ mode: "inherit" });
    expect(existsSync(keepFile)).toBe(true);
  });

  test("swarm_title persists title; workflow agent without schema fails before session", async () => {
    const project = freshProjectDir("title-persist");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "title-persist", dataDir: xdgDir });
      const titleResult = parseJsonText(
        await toolByName(captured.tools, "swarm_title").execute(
          { runId: handle.runId, title: "Ship P3 Prompts" },
          COORD_CTX,
        ),
      ) as Record<string, unknown>;
      expect(titleResult["title"]).toBe("Ship P3 Prompts");
      expect(loadRun(handle.runDir, { dataDir: xdgDir }).title).toBe("Ship P3 Prompts");
      const board = readBoard(handle.runDir, 0, { dataDir: xdgDir });
      expect(board.some((m) => m.from === "coordinator" && m.text === "[title] Ship P3 Prompts")).toBe(true);
      const status = resultText(
        await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, COORD_CTX),
      );
      expect(status.split("\n")[0]).toContain("title=Ship P3 Prompts");
    } finally {
      captured.cleanup();
    }

    const workflow = makePluginContext({ projectDir: freshProjectDir("workflow-schema") });
    try {
      const wfCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_rt_wf" };
      const noSchema = parseJsonText(
        await toolByName(workflow.tools, "workflow_run").execute(
          {
            description: "no-schema-agent",
            script: JSON.stringify({ steps: [{ agent: { prompt: "do task" } }] }),
          },
          wfCtx,
        ),
      ) as Record<string, unknown>;
      expect(noSchema["status"]).toBe("failed");
      const error = noSchema["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(error?.name).toBe("WorkflowError");
      expect(String(error?.message ?? "")).toMatch(/schema/i);
      expect(String(error?.message ?? "")).toContain("finish gate");

      const manyNoSchema = parseJsonText(
        await toolByName(workflow.tools, "workflow_run").execute(
          {
            description: "no-schema-agent-many",
            script: JSON.stringify({
              steps: [{ agentMany: { items: ["x"], prompt: { $template: "{{item}}" } } }],
            }),
          },
          wfCtx,
        ),
      ) as Record<string, unknown>;
      expect(manyNoSchema["status"]).toBe("failed");
      const manyError = manyNoSchema["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(manyError?.name).toBe("WorkflowError");
      expect(String(manyError?.message ?? "")).toMatch(/schema/i);

      const sessionCreates = workflow.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      );
      expect(sessionCreates).toHaveLength(0);
    } finally {
      workflow.cleanup();
    }
  });

  test("view_write accepts narrator-N shard and denies lookalikes", async () => {
    const project = freshProjectDir("view-shard");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "view-shard", dataDir: xdgDir });
      const view = validViewFixture();
      const viewWrite = toolByName(captured.tools, "view_write");
      const shard = parseJsonText(
        await viewWrite.execute({ runId: handle.runId, view }, { agent: "narrator-1" }),
      ) as { ok?: unknown };
      expect(shard.ok).toBe(true);
      expectError(await viewWrite.execute({ runId: handle.runId, view }, { agent: "narrator-x" }));
      expectError(
        await viewWrite.execute({ runId: handle.runId, view }, { agent: "worker-coordinator" }),
      );
    } finally {
      captured.cleanup();
    }
  });
});

describe("stall channel seams and CLI/plugin runtime", () => {
  test("CLI monitor forwards registry channels so valid open @#channel post is unanswered-mention", async () => {
    const project = freshProjectDir("cli-monitor-channels");
    const run = createRun(project, { goal: "seam monitor", dataDir: xdgDir });
    addMember(
      run.runDir,
      { name: "bob", role: "worker", workspace: { mode: "inherit" } },
      { dataDir: xdgDir },
    );
    createChannel(run.runDir, { name: "ops", creator: "coordinator" }, { dataDir: xdgDir });
    const post = appendBoardMessage(
      run.runDir,
      { from: "bob", text: "@#ops all hands" },
      { dataDir: xdgDir },
    );
    const env = { ...process.env, XDG_DATA_HOME: xdgDir, XDG_CONFIG_HOME: configDir };
    const captured = captureIO(env, project);
    const code = await cli.main(["monitor", run.runId, "--project", project], captured.io);
    expect(captured.err).toEqual([]);
    expect(code).toBe(3);
    expect(captured.out[0]).toBe(
      `stall: unanswered-mention waitingOn=coordinator cite=#${post.seq} since=${post.seq}`,
    );
  });

  test("plugin monitor_wait forwards registry channels so valid open @#channel post is unanswered-mention", async () => {
    const project = freshProjectDir("plugin-monitor-channels");
    const captured = makePluginContext({ projectDir: project });
    try {
      const run = createRun(project, { goal: "seam monitor_wait", dataDir: xdgDir });
      addMember(
        run.runDir,
        { name: "bob", role: "worker", workspace: { mode: "inherit" } },
        { dataDir: xdgDir },
      );
      createChannel(run.runDir, { name: "ops", creator: "coordinator" }, { dataDir: xdgDir });
      const post = appendBoardMessage(
        run.runDir,
        { from: "bob", text: "@#ops all hands" },
        { dataDir: xdgDir },
      );
      const monitorWait = toolByName(captured.tools, "monitor_wait");
      const result = await monitorWait.execute(
        { runId: run.runId, timeoutMs: 0 },
        { agent: "coordinator", sessionID: "ses_rt_monitor_wait", signal: { aborted: false } },
      );
      const parsed = JSON.parse(resultText(result)) as {
        outcome?: string;
        report?: { cause?: string; waitingOn?: string[]; citeSeqs?: number[] };
      };
      expect(parsed.report?.cause).toBe("unanswered-mention");
      expect(parsed.report?.waitingOn).toContain("coordinator");
      expect(parsed.report?.citeSeqs).toContain(post.seq);
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_kill and CLI kill both refuse the trusted coordinator record", async () => {
    const project = freshProjectDir("kill-coordinator");
    const run = createRun(project, { goal: "kill probe", dataDir: xdgDir });
    const captured = makePluginContext({ projectDir: project });
    try {
      const kill = toolByName(captured.tools, "swarm_kill").execute;
      const killText = resultText(await kill({ runId: run.runId, name: "coordinator" }, COORD_CTX));
      expect(killText).toContain("swarm_kill denied: the coordinator cannot be killed");

      const env = { ...process.env, XDG_DATA_HOME: xdgDir, XDG_CONFIG_HOME: configDir };
      const cliCapture = captureIO(env, project);
      const code = await cli.main(
        ["kill", run.runId, "coordinator", "--project", project],
        cliCapture.io,
      );
      expect(code).toBe(1);
      expect(cliCapture.err.join("\n")).toContain(
        "cannot kill coordinator: the trusted coordinator record cannot be killed",
      );
    } finally {
      captured.cleanup();
    }
  });

  test("trailing monitor post after coordinator done still yields dormant(done)", async () => {
    const project = freshProjectDir("dormant-done");
    const run = createRun(project, { goal: "dormant probe", dataDir: xdgDir });
    const done = appendBoardMessage(
      run.runDir,
      doneMessage("[done] all work finished", "coordinator"),
      { dataDir: xdgDir },
    );
    const monitorPost = appendBoardMessage(
      run.runDir,
      { from: "monitor", text: "@coordinator [stall] status after done" },
      { dataDir: xdgDir },
    );
    const board = readBoard(run.runDir, 0, { dataDir: xdgDir });
    expect(board.at(-1)?.seq).toBe(monitorPost.seq);
    expect(monitorPost.seq).toBeGreaterThan(done.seq);

    const captured = makePluginContext({ projectDir: project });
    try {
      const out = parseJsonText(
        await toolByName(captured.tools, "monitor_wait").execute(
          { runId: run.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses_rt_monitor_done" },
        ),
      ) as Record<string, unknown>;
      expect(out["outcome"]).toBe("dormant");
      expect(out["reason"]).toBe("done");
    } finally {
      captured.cleanup();
    }
  });

  test("CLI wake --text keeps the @member doorbell mention", async () => {
    const project = freshProjectDir("cli-wake");
    const env = { ...process.env, XDG_DATA_HOME: xdgDir, XDG_CONFIG_HOME: configDir };
    const handle = createRun(project, { goal: "wake text mention", dataDir: xdgDir });
    addMember(handle.runDir, { name: "alpha" }, { dataDir: xdgDir });

    const custom = captureIO(env, project);
    expect(await cli.main(["wake", handle.runId, "alpha", "--text", "retry"], custom.io)).toBe(0);
    expect(custom.out).toEqual(["#1 coordinator: @alpha retry"]);
    const firstBoard = readBoard(handle.runDir, 0, { dataDir: xdgDir });
    expect(firstBoard.map((message) => message.text)).toEqual(["@alpha retry"]);
    const firstMessage = firstBoard[0];
    if (firstMessage === undefined) throw new Error("wake --text posted no board message");
    expect(wakesMember(firstMessage, "alpha", { subscribedChannels: ["main"] })).toBe(true);

    const fallback = captureIO(env, project);
    expect(await cli.main(["wake", handle.runId, "alpha"], fallback.io)).toBe(0);
    expect(fallback.out).toEqual(["#2 coordinator: @alpha wake"]);
    const board = readBoard(handle.runDir, 0, { dataDir: xdgDir });
    expect(board.map((message) => message.text)).toEqual(["@alpha retry", "@alpha wake"]);
    const fallbackMessage = board[1];
    if (fallbackMessage === undefined) throw new Error("wake posted no board message");
    expect(wakesMember(fallbackMessage, "alpha", { subscribedChannels: ["main"] })).toBe(true);
  });
});

describe("relative ambient HOME fails closed across core, CLI and plugin", () => {
  function makeRelativeHomeProject(): string {
    const root = mkdtempSync(join(tmpdir(), "teamwork-relative-home-"));
    tempDirs.push(root);
    const project = join(root, "proj");
    mkdirSync(join(project, "relative-home", ".config", "opencode"), { recursive: true });
    mkdirSync(join(project, "relative-home", ".local", "share"), { recursive: true });
    writeFileSync(
      join(project, "relative-home", ".config", "opencode", "opencode.json"),
      JSON.stringify({ experimental: { todo: true, subagent_depth: 9 } }),
    );
    return project;
  }

  function relativeHomeEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "XDG_DATA_HOME" && key !== "XDG_CONFIG_HOME") {
        env[key] = value;
      }
    }
    env["HOME"] = "relative-home";
    env["REPO_ROOT"] = REPO_ROOT;
    return env;
  }

  test("core/CLI/plugin surfaces reject relative HOME instead of resolving against cwd", () => {
    const project = makeRelativeHomeProject();
    const script = `
const repo = process.env.REPO_ROOT;
const core = await import(repo + "/src/core/index.ts");
let coreError = "";
try { core.storeRootPath(); } catch (error) { coreError = String(error?.message ?? error); }
const cli = await import(repo + "/src/cli/index.ts");
let cliError = "";
try { cli.opencodeConfigPath({}); } catch (error) { cliError = String(error?.message ?? error); }
const plugin = (await import(repo + "/src/plugin/index.ts")).default;
const tools = new Map();
plugin.setup({
  location: { directory: process.argv[1] },
  log: { info() {}, warn() {}, error() {} },
  tool: { transform(fn) { fn({ namespace() {}, add(def) { tools.set(def.name, def); return true; } }); return { dispose() {} }; }, hook() { return { dispose() {} }; } },
  permission: { hook() { return { dispose() {} }; } },
});
let workflowText = "";
try {
  const result = await tools.get("workflow_run").execute(
    { description: "home seam", script: JSON.stringify({ steps: [{ return: { ok: true } }] }) },
    { agent: "coordinator", sessionID: "ses_home_seam" },
  );
  workflowText = result.content[0].text;
} catch (error) {
  workflowText = "THROW:" + String(error?.message ?? error);
}
console.log("SEAM " + JSON.stringify({ coreError, cliError, workflowText }));
`;
    const run = spawnSync(process.execPath, ["-e", script, project], {
      cwd: project,
      env: relativeHomeEnv(),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("SEAM ")) ?? "";
    expect(line).not.toBe("");
    const payload = JSON.parse(line.slice("SEAM ".length)) as Record<string, string>;
    expect(payload["coreError"]).toContain("HOME must be an absolute path");
    expect(payload["cliError"]).toContain("HOME must be an absolute path");
    expect(payload["workflowText"]).toStartWith("ERROR:");
    expect(payload["workflowText"]).toContain("HOME must be an absolute path");
    expect(payload["workflowText"]).not.toContain("supervisor-secret");
  });

  test("doctor stays exit 0, does not read cwd-relative config, and run create fails closed", () => {
    const project = makeRelativeHomeProject();
    const cliPath = join(REPO_ROOT, "src", "cli", "index.ts");
    const doctor = spawnSync(process.execPath, [cliPath, "doctor", "--project", project], {
      cwd: project,
      env: relativeHomeEnv(),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain("config: (unresolved) (not found)");
    expect(doctor.stdout).not.toContain("experimental.subagent_depth: 9");
    expect(doctor.stdout).toContain("HOME must be an absolute path");
    const create = spawnSync(
      process.execPath,
      [cliPath, "run", "create", "--project", project, "goal"],
      { cwd: project, env: relativeHomeEnv(), encoding: "utf8", timeout: 30_000 },
    );
    expect(create.status).not.toBe(0);
    expect(create.stderr + create.stdout).toContain("absolute path");
    expect(create.stderr + create.stdout).toContain("relative-home");
  });
});
