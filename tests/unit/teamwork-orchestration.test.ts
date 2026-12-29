import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { loadTeamworkSessionMap } from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-orchestration-new-")));
const xdg = join(root, "xdg");
const projectDir = join(root, "project");
const workspace = join(root, "workspace");
mkdirSync(xdg, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(workspace, { recursive: true });
process.env["XDG_DATA_HOME"] = xdg;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

interface SessionInfo {
  id: string;
  agent: string;
  location: { directory?: string };
  prompts: string[];
  removed: boolean;
  interrupted: boolean;
  waited: boolean;
}

interface HostOptions {
  createGate?: Promise<void>;
  promptFailure?: (sessionID: string) => Error | null;
  getResponse?: (sessionID: string) => unknown;
  interruptFailure?: boolean;
  waitFailure?: boolean;
}

function makeHost(transcriptMarker = "OLD_TRANSCRIPT_SECRET", options: HostOptions = {}) {
  let counter = 0;
  const sessions = new Map<string, SessionInfo>();
  const calls: string[] = [];
  const tools = new Map<string, ToolDefinition>();
  const commandCallbacks: Array<(editor: unknown) => void> = [];
  const hooks: { permission: HookHandler | null; toolBefore: HookHandler | null } = {
    permission: null,
    toolBefore: null,
  };
  const ctx: Record<string, unknown> = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: unknown) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => tools.set(tool.name, tool),
        });
      },
      hook: (_name: string, handler: HookHandler) => {
        hooks.toolBefore = handler;
        return { dispose: () => {} };
      },
    },
    permission: {
      hook: (_name: string, handler: HookHandler) => {
        hooks.permission = handler;
        return { dispose: () => {} };
      },
    },
    command: {
      transform: (cb: (editor: unknown) => void) => {
        commandCallbacks.push(cb);
        return { dispose: () => {} };
      },
    },
    session: {
      create: async (args: unknown) => {
        calls.push("create");
        if (options.createGate !== undefined) await options.createGate;
        const record = args as { agent?: string; location?: { directory?: string } };
        counter += 1;
        const id = `ses_tw_${counter}`;
        sessions.set(id, {
          id,
          agent: String(record.agent ?? ""),
          location: record.location ?? {},
          prompts: [],
          removed: false,
          interrupted: false,
          waited: false,
        });
        return { id };
      },
      prompt: async (args: unknown) => {
        calls.push("prompt");
        const record = args as { sessionID?: string; text?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (!session) throw new Error("prompt unknown session");
        if (record.sessionID !== undefined) {
          const failure = options.promptFailure?.(record.sessionID) ?? null;
          if (failure !== null) throw failure;
        }
        session.prompts.push(String(record.text ?? ""));
        return { id: "msg" };
      },
      interrupt: async (args: unknown) => {
        calls.push("interrupt");
        if (options.interruptFailure === true) throw new Error("interrupt failed");
        const record = args as { sessionID?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.interrupted = true;
        return { interrupted: true };
      },
      wait: async (args: unknown) => {
        calls.push("wait");
        if (options.waitFailure === true) throw new Error("wait failed");
        const record = args as { sessionID?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.waited = true;
        return { id: record.sessionID };
      },
      remove: async (args: unknown) => {
        calls.push("remove");
        const record = args as { sessionID?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.removed = true;
        return { ok: true, sessionID: record.sessionID };
      },
      context: async (args: unknown) => {
        calls.push("context");
        const record = args as { sessionID?: string };
        return [
          { role: "assistant", content: transcriptMarker },
          { role: "user", content: `transcript for ${String(record.sessionID)}` },
        ];
      },
      get: async (args: unknown) => {
        const record = args as { sessionID?: string };
        if (options.getResponse !== undefined && record.sessionID !== undefined) {
          return options.getResponse(record.sessionID);
        }
        return { outcome: "succeeded", tokens: { input: 1, output: 1, reasoning: 0 } };
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools, hooks, calls, sessions };
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function parseJson(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  const text = textOf(result);
  if (text.startsWith("ERROR:")) throw new Error(text);
  return JSON.parse(text) as Record<string, unknown>;
}

function planFor(input: {
  runId: string;
  route?: string;
  executionPath?: string;
  integrityMode?: string;
  goal: string;
}): Record<string, unknown> {
  return {
    version: 1,
    runId: input.runId,
    route: input.route ?? "general",
    executionPath: input.executionPath ?? "teamwork_orchestrator",
    integrityMode: input.integrityMode ?? "development",
    goal: input.goal,
    workspace,
    milestones: [
      { id: "m1", title: "Milestone one", description: "first milestone", state: "pending", workerTracks: ["t1", "t2"], dependsOn: [] },
    ],
    workstreams: [
      { trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m1", active: true },
      { trackId: "t2", role: "implementer", title: "Track two", milestoneId: "m1", active: true },
    ],
    ownership: { t1: ["src/a.ts"], t2: ["src/b.ts"] },
    dependencyGraph: { m1: [] },
    activeGeneration: 1,
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

async function setupApprovedRun(host: ReturnType<typeof makeHost>, goal = "orchestration goal") {
  const cleanup = plugin.setup(host.ctx as never);
  const start = host.tools.get("start");
  const interview = host.tools.get("interview");
  const plan = host.tools.get("plan");
  if (!start || !interview || !plan) throw new Error("missing teamwork tools");
  const started = parseJson(
    await start.execute({ goal, projectWorkspace: workspace, acceptanceCriteria: ["tests pass with verbatim evidence"] }, { agent: "build" }),
  );
  const runId = String(started["runId"]);
  const approved = parseJson(await interview.execute({ runId, op: "approve" }, { agent: "build" }));
  expect(approved["approved"]).toBe(true);
  parseJson(await plan.execute({ runId, plan: planFor({ runId, goal }) }, { agent: "build" }));
  return { cleanup, runId, runDir: String(started["runDir"]) };
}

describe("/teamwork flat session orchestration, depth budget, rotation and ownership", () => {
  test("3-tier flat spawn chain works (root -> sentinel -> orchestrator -> worker) and depth 4 is refused", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host);
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const sentinel = parseJson(await spawn.execute({ runId, role: "sentinel" }, { agent: "build" }));
    const sentinelID = String(sentinel["sessionID"]);
    expect(sentinel["depth"]).toBe(1);
    expect(sentinel["agentId"]).toBe("teamwork");

    const orchestrator = parseJson(
      await spawn.execute({ runId, role: "orchestrator" }, { agent: "build", sessionID: sentinelID }),
    );
    const orchestratorID = String(orchestrator["sessionID"]);
    expect(orchestrator["depth"]).toBe(2);
    expect(orchestrator["agentId"]).toBe("teamwork-orchestrator");

    const worker = parseJson(
      await spawn.execute(
        { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build", sessionID: orchestratorID },
      ),
    );
    expect(worker["depth"]).toBe(3);
    expect(worker["agentId"]).toBe("teamwork-implementer");
    expect(worker["ownedPaths"]).toEqual(["src/a.ts"]);
    expect(worker["readOnly"]).toBe(false);
    const workerID = String(worker["sessionID"]);

    const tooDeep = textOf(
      await spawn.execute({ runId, role: "reviewer" }, { agent: "build", sessionID: workerID }),
    );
    expect(tooDeep).toStartWith("ERROR:");
    expect(tooDeep).toContain("depth budget");
    expect(textOf(await spawn.execute({ runId, role: "reviewer", depth: 4 }, { agent: "build" }))).toContain(
      "depth budget",
    );

    // Flat host sessions: created without parentID/nesting; only location+agent passed.
    const created = [...host.sessions.values()];
    expect(created.map((session) => session.agent)).toEqual([
      "teamwork",
      "teamwork-orchestrator",
      "teamwork-implementer",
    ]);
    expect(host.calls.filter((call) => call === "create")).toHaveLength(3);
    cleanup();
  });

  test("#1422 OpenCode-native per-milestone rotation deviation (not agy 32-spawn succession @0x9bb6a04) retires generation N from artifacts only", async () => {
    const host = makeHost("OLD_ORCHESTRATOR_TRANSCRIPT_MARKER");
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "rotation goal");
    const spawn = host.tools.get("spawn");
    const rotate = host.tools.get("rotate");
    if (!spawn || !rotate) throw new Error("missing spawn/rotate tools");
    const orchestration = parseJson(await spawn.execute({ runId, role: "orchestrator", depth: 2 }, { agent: "build" }));
    const oldID = String(orchestration["sessionID"]);
    const rotated = parseJson(await rotate.execute({ runId }, { agent: "build" }));
    expect(rotated["generation"]).toBe(2);
    expect(rotated["previousGeneration"]).toBe(1);
    expect(rotated["retiredSessionID"]).toBe(oldID);
    const successorID = String(rotated["successorSessionID"]);
    expect(successorID).not.toBe(oldID);
    const oldSession = host.sessions.get(oldID);
    expect(oldSession?.interrupted).toBe(true);
    expect(oldSession?.removed).toBe(true);
    const successor = host.sessions.get(successorID);
    if (!successor) throw new Error("missing successor session");
    expect(successor.agent).toBe("teamwork-orchestrator");
    const prompt = successor.prompts.at(-1) ?? "";
    expect(prompt).toContain("[teamwork orchestrator rotation] generation=2");
    expect(prompt).toContain("OpenCode-native per-milestone deviation");
    expect(prompt).toContain("0x9bb6a04");
    expect(prompt).toContain("## Request artifact");
    expect(prompt).toContain("## Project Plan artifact");
    expect(prompt).toContain("## Progress artifact");
    expect(prompt).not.toContain("OLD_ORCHESTRATOR_TRANSCRIPT_MARKER");
    expect(host.calls).not.toContain("context");
    const map = loadTeamworkSessionMap(runDir);
    expect(map?.sessions[oldID]?.retired).toBe(true);
    expect(map?.sessions[successorID]?.generation).toBe(2);
    cleanup();
  });

  test("permission.evaluate confines worker edits to owned paths and denies read-only gate roles", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "ownership goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const worker1 = parseJson(
      await spawn.execute({ runId, role: "implementer", trackId: "t1", milestoneId: "m1" }, { agent: "build" }),
    );
    const worker2 = parseJson(
      await spawn.execute({ runId, role: "implementer", trackId: "t2", milestoneId: "m1" }, { agent: "build" }),
    );
    const worker1ID = String(worker1["sessionID"]);
    const worker2ID = String(worker2["sessionID"]);
    const reviewer = parseJson(await spawn.execute({ runId, role: "reviewer", milestoneId: "m1" }, { agent: "build" }));
    const reviewerID = String(reviewer["sessionID"]);
    const hook = host.hooks.permission;
    if (!hook) throw new Error("permission hook not registered");

    const allowedEvent: Record<string, unknown> = {
      sessionID: worker1ID,
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hook(allowedEvent);
    expect(allowedEvent["effect"]).toBe("allow");
    expect(allowedEvent["denied"]).not.toBe(true);

    const deniedOther: Record<string, unknown> = {
      sessionID: worker1ID,
      agent: "build",
      action: "edit",
      resources: ["src/b.ts"],
      effect: "allow",
    };
    hook(deniedOther);
    expect(deniedOther["effect"]).toBe("deny");
    expect(deniedOther["denied"]).toBe(true);

    const deniedEscape: Record<string, unknown> = {
      sessionID: worker1ID,
      agent: "build",
      action: "edit",
      resources: ["../outside.txt"],
      effect: "allow",
    };
    hook(deniedEscape);
    expect(deniedEscape["effect"]).toBe("deny");

    const absoluteOwned = join(workspace, "src", "a.ts");
    const absoluteAllowed: Record<string, unknown> = {
      sessionID: worker1ID,
      agent: "build",
      action: "write",
      resources: [absoluteOwned],
      effect: "allow",
    };
    hook(absoluteAllowed);
    expect(absoluteAllowed["effect"]).toBe("allow");

    const worker2Allowed: Record<string, unknown> = {
      sessionID: worker2ID,
      agent: "build",
      action: "edit",
      resources: ["src/b.ts"],
      effect: "allow",
    };
    hook(worker2Allowed);
    expect(worker2Allowed["effect"]).toBe("allow");

    const readAllowed: Record<string, unknown> = {
      sessionID: reviewerID,
      agent: "build",
      action: "read",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hook(readAllowed);
    expect(readAllowed["effect"]).toBe("allow");

    const readOnlyEdit: Record<string, unknown> = {
      sessionID: reviewerID,
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hook(readOnlyEdit);
    expect(readOnlyEdit["effect"]).toBe("deny");
    expect(readOnlyEdit["denied"]).toBe(true);

    const readOnlyShell: Record<string, unknown> = {
      sessionID: reviewerID,
      agent: "build",
      action: "shell",
      resources: ["touch read-only.txt"],
      effect: "allow",
    };
    hook(readOnlyShell);
    expect(readOnlyShell["effect"]).toBe("deny");

    // Spawning a second active worker on an already-owned track fails loudly.
    const conflict = textOf(
      await spawn.execute({ runId, role: "implementer", trackId: "t1", milestoneId: "m1" }, { agent: "build" }),
    );
    expect(conflict).toStartWith("ERROR:");
    expect(conflict).toContain("exclusive ownership conflict");
    cleanup();
  });

  test("execution path selection is recorded in project-plan.json for non-General routes", async () => {
    const host = makeHost();
    const cleanup = plugin.setup(host.ctx as never);
    const start = host.tools.get("start");
    const interview = host.tools.get("interview");
    const plan = host.tools.get("plan");
    if (!start || !interview || !plan) throw new Error("missing tools");
    const started = parseJson(
      await start.execute(
        {
          goal: "documentation review of the API docs",
          rawRequest: "documentation review of the API docs",
          projectWorkspace: workspace,
          acceptanceCriteria: ["review report produced"],
        },
        { agent: "build" },
      ),
    );
    const runId = String(started["runId"]);
    expect(started["route"]).toBe("document");
    parseJson(await interview.execute({ runId, op: "approve" }, { agent: "build" }));
    const planned = parseJson(
      await plan.execute(
        {
          runId,
          plan: planFor({
            runId,
            route: "document",
            executionPath: "teamwork_document",
            goal: "documentation review of the API docs",
          }),
        },
        { agent: "build" },
      ),
    );
    expect((planned["plan"] as Record<string, unknown>)["executionPath"]).toBe("teamwork_document");
    expect((planned["plan"] as Record<string, unknown>)["route"]).toBe("document");
    cleanup();
  });

  test("interviewer spawns before approval/plan and orchestrator spawns before the initial plan", async () => {
    const host = makeHost();
    const cleanup = plugin.setup(host.ctx as never);
    const start = host.tools.get("start");
    const interview = host.tools.get("interview");
    const plan = host.tools.get("plan");
    const spawn = host.tools.get("spawn");
    if (!start || !interview || !plan || !spawn) throw new Error("missing teamwork tools");
    const started = parseJson(
      await start.execute(
        {
          goal: "phase eligibility goal",
          projectWorkspace: workspace,
          acceptanceCriteria: ["phase gates hold"],
        },
        { agent: "build" },
      ),
    );
    const runId = String(started["runId"]);
    const interviewer = parseJson(await spawn.execute({ runId, role: "interviewer" }, { agent: "build" }));
    expect(interviewer["agentId"]).toBe("teamwork-interviewer");
    const interviewerPrompt = host.sessions.get(String(interviewer["sessionID"]))?.prompts.at(-1) ?? "";
    expect(interviewerPrompt).toContain("## Request artifact");
    expect(interviewerPrompt).toContain("(not created yet)");

    const blockedOrchestrator = textOf(
      await spawn.execute({ runId, role: "orchestrator" }, { agent: "build" }),
    );
    expect(blockedOrchestrator).toStartWith("ERROR:");
    expect(blockedOrchestrator).toContain("not approved");

    parseJson(await interview.execute({ runId, op: "approve" }, { agent: "build" }));
    const orchestrator = parseJson(await spawn.execute({ runId, role: "orchestrator", depth: 1 }, { agent: "build" }));
    expect(orchestrator["agentId"]).toBe("teamwork-orchestrator");
    const orchestratorPrompt = host.sessions.get(String(orchestrator["sessionID"]))?.prompts.at(-1) ?? "";
    expect(orchestratorPrompt).toContain("(not created yet)");

    const blockedWorker = textOf(
      await spawn.execute({ runId, role: "implementer", trackId: "t1" }, { agent: "build" }),
    );
    expect(blockedWorker).toStartWith("ERROR:");
    expect(blockedWorker).toContain("no project-plan.json");

    parseJson(await plan.execute({ runId, plan: planFor({ runId, goal: "phase eligibility goal" }) }, { agent: "build" }));
    const worker = parseJson(
      await spawn.execute(
        { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(worker["ownedPaths"]).toEqual(["src/a.ts"]);
    cleanup();
  });

  test("explicit depth cannot undercut the tracked caller depth floor", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "depth floor goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const sentinel = parseJson(await spawn.execute({ runId, role: "sentinel" }, { agent: "build" }));
    const sentinelID = String(sentinel["sessionID"]);
    const undercut = textOf(
      await spawn.execute({ runId, role: "orchestrator", depth: 1 }, { agent: "build", sessionID: sentinelID }),
    );
    expect(undercut).toStartWith("ERROR:");
    expect(undercut).toContain("below the caller-derived minimum 2");
    const orchestrator = parseJson(
      await spawn.execute({ runId, role: "orchestrator", depth: 2 }, { agent: "build", sessionID: sentinelID }),
    );
    expect(orchestrator["depth"]).toBe(2);
    const worker = parseJson(
      await spawn.execute(
        { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build", sessionID: String(orchestrator["sessionID"]) },
      ),
    );
    expect(worker["depth"]).toBe(3);
    const tooShallow = textOf(
      await spawn.execute(
        { runId, role: "reviewer", depth: 1 },
        { agent: "build", sessionID: String(worker["sessionID"]) },
      ),
    );
    expect(tooShallow).toStartWith("ERROR:");
    expect(tooShallow).toContain("below the caller-derived minimum 4");
    cleanup();
  });

  test("concurrent same-track spawns reserve ownership before session.create resolves", async () => {
    let releaseCreate: (() => void) | undefined;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const host = makeHost("TRANSCRIPT", { createGate });
    const { cleanup, runId } = await setupApprovedRun(host, "concurrent spawn goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const firstPromise = spawn.execute(
      { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
      { agent: "build" },
    );
    const second = await spawn.execute(
      { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
      { agent: "build" },
    );
    const secondText = textOf(second);
    expect(secondText).toStartWith("ERROR:");
    expect(secondText).toContain("exclusive ownership conflict with pending worker spawn");
    releaseCreate?.();
    const first = parseJson(await firstPromise);
    expect(first["role"]).toBe("implementer");
    expect([...host.sessions.values()].filter((session) => session.agent === "teamwork-implementer")).toHaveLength(1);
    cleanup();
  });

  test("prompt failure interrupts, waits and removes before releasing ownership; shutdown failure retains reservation", async () => {
    let failedOnce = false;
    const failingHost = makeHost("TRANSCRIPT", {
      promptFailure: () => {
        if (failedOnce) return null;
        failedOnce = true;
        return new Error("prompt timed out");
      },
    });
    const firstRun = await setupApprovedRun(failingHost, "prompt failure goal");
    const firstSpawn = failingHost.tools.get("spawn");
    if (!firstSpawn) throw new Error("missing spawn tool");
    const failedText = textOf(
      await firstSpawn.execute(
        { runId: firstRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(failedText).toStartWith("ERROR:");
    expect(failedText).toContain("prompt failed");
    expect(failedText).not.toContain("ownership retained");
    const oldSession = [...failingHost.sessions.values()].find(
      (session) => session.agent === "teamwork-implementer",
    );
    if (!oldSession) throw new Error("missing failed worker session");
    expect(oldSession.interrupted).toBe(true);
    expect(oldSession.waited).toBe(true);
    expect(oldSession.removed).toBe(true);
    expect(failingHost.calls.filter((call) => call === "interrupt")).toHaveLength(1);
    expect(loadTeamworkSessionMap(firstRun.runDir)?.sessions[oldSession.id]?.retired).toBe(true);
    const retried = parseJson(
      await firstSpawn.execute(
        { runId: firstRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(retried["sessionID"]).not.toBe(oldSession.id);
    firstRun.cleanup();

    const stuckHost = makeHost("TRANSCRIPT", {
      promptFailure: () => new Error("prompt timed out"),
      interruptFailure: true,
    });
    const stuckRun = await setupApprovedRun(stuckHost, "prompt cleanup failure goal");
    const stuckSpawn = stuckHost.tools.get("spawn");
    if (!stuckSpawn) throw new Error("missing spawn tool");
    const stuckText = textOf(
      await stuckSpawn.execute(
        { runId: stuckRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(stuckText).toContain("cleanup failed");
    expect(stuckText).toContain("ownership retained");
    const stuckSession = [...stuckHost.sessions.values()].find(
      (session) => session.agent === "teamwork-implementer",
    );
    if (!stuckSession) throw new Error("missing stuck worker session");
    expect(stuckSession.interrupted).toBe(false);
    expect(loadTeamworkSessionMap(stuckRun.runDir)?.sessions[stuckSession.id]?.retired).toBe(false);
    const retryBlocked = textOf(
      await stuckSpawn.execute(
        { runId: stuckRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(retryBlocked).toStartWith("ERROR:");
    expect(retryBlocked).toContain("exclusive ownership conflict with pending worker spawn");
    stuckRun.cleanup();
  });

  test("idle completed worker is retired before same-track replacement and retired sessions stay denied", async () => {
    const host = makeHost("TRANSCRIPT", {
      getResponse: () => ({ time: { idle: 123 }, outcome: "succeeded" }),
    });
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "idle replacement goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const first = parseJson(
      await spawn.execute(
        { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    const firstID = String(first["sessionID"]);
    const second = parseJson(
      await spawn.execute(
        { runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    const secondID = String(second["sessionID"]);
    expect(secondID).not.toBe(firstID);
    const firstSession = host.sessions.get(firstID);
    expect(firstSession?.interrupted).toBe(true);
    expect(firstSession?.waited).toBe(true);
    expect(firstSession?.removed).toBe(true);
    const map = loadTeamworkSessionMap(runDir);
    expect(map?.sessions[firstID]?.retired).toBe(true);
    expect(map?.sessions[secondID]?.retired).toBe(false);
    const hook = host.hooks.permission;
    if (!hook) throw new Error("permission hook not registered");
    const retiredEdit: Record<string, unknown> = {
      sessionID: firstID,
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hook(retiredEdit);
    expect(retiredEdit["effect"]).toBe("deny");
    expect(retiredEdit["denied"]).toBe(true);
    cleanup();

    const busyHost = makeHost("TRANSCRIPT", {
      getResponse: () => ({ time: { busy: 123 } }),
    });
    const busyRun = await setupApprovedRun(busyHost, "busy worker goal");
    const busySpawn = busyHost.tools.get("spawn");
    if (!busySpawn) throw new Error("missing spawn tool");
    const busyFirst = parseJson(
      await busySpawn.execute(
        { runId: busyRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    const busyConflict = textOf(
      await busySpawn.execute(
        { runId: busyRun.runId, role: "implementer", trackId: "t1", milestoneId: "m1" },
        { agent: "build" },
      ),
    );
    expect(busyConflict).toStartWith("ERROR:");
    expect(busyConflict).toContain("exclusive ownership conflict");
    expect(busyConflict).toContain("busy or not confirmed idle");
    expect(busyHost.sessions.get(String(busyFirst["sessionID"]))?.interrupted).toBe(false);
    busyRun.cleanup();
  });

  test("#1392 worker/implementer shell mutations are denied and read/test commands stay allowed", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "worker shell confinement");
    const spawn = host.tools.get("spawn");
    const hook = host.hooks.permission;
    if (!spawn || !hook) throw new Error("missing spawn/permission hook");
    const worker = parseJson(
      await spawn.execute({ runId, role: "implementer", trackId: "t1", milestoneId: "m1" }, { agent: "build" }),
    );
    const sessionID = String(worker["sessionID"]);
    const runShell = (resources: unknown): Record<string, unknown> => {
      const event: Record<string, unknown> = { sessionID, agent: "build", action: "shell", resources, effect: "allow" };
      hook(event);
      return event;
    };
    for (const command of [
      "touch src/b.ts",
      "sed -i s/x/y/ src/b.ts",
      'python3 -c "open(\'src/b.ts\',\'w\').write(\'x\')"',
      "echo pwn > src/b.ts",
      'node -e "require(\'fs\').writeFileSync(\'src/b.ts\',\'x\')"',
      "rm src/a.ts",
      "mv src/b.ts src/c.ts",
      "cp src/a.ts src/b.ts",
      "chmod 777 src/a.ts",
      "git commit -m pwn",
    ]) {
      const event = runShell([command]);
      expect(event["effect"], command).toBe("deny");
      expect(event["denied"], command).toBe(true);
    }
    for (const command of ["bun test", "grep -n x src/b.ts", "cp src/a.ts /tmp/a.ts", "touch /tmp/teamwork-shell-ok"]) {
      const event = runShell([command]);
      expect(event["effect"], command).toBe("allow");
    }
    cleanup();
  });

  test("#1393 permission.evaluate canonicalizes ownedPaths and denies symlink escapes", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "symlink ownership confinement");
    const spawn = host.tools.get("spawn");
    const hook = host.hooks.permission;
    if (!spawn || !hook) throw new Error("missing spawn/permission hook");
    const worker = parseJson(
      await spawn.execute({ runId, role: "implementer", trackId: "t1", milestoneId: "m1" }, { agent: "build" }),
    );
    const sessionID = String(worker["sessionID"]);
    mkdirSync(join(workspace, "src"), { recursive: true });
    const outside = join(root, "outside-symlink-target");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(workspace, "src", "linkdir"), "dir");
    symlinkSync(join(workspace, "src", "b.ts"), join(workspace, "src", "alias.ts"));
    symlinkSync(join(outside, "missing.txt"), join(workspace, "src", "dangling.ts"));

    const runEdit = (resource: string): Record<string, unknown> => {
      const event: Record<string, unknown> = {
        sessionID,
        agent: "build",
        action: "edit",
        resources: [resource],
        effect: "allow",
      };
      hook(event);
      return event;
    };
    for (const resource of ["src/linkdir/victim.txt", "src/alias.ts", "src/dangling.ts"]) {
      const event = runEdit(resource);
      expect(event["effect"], resource).toBe("deny");
      expect(event["denied"], resource).toBe(true);
    }
    const control = runEdit("src/a.ts");
    expect(control["effect"]).toBe("allow");
    // The exact owned path itself is a symlink to outside: lexical containment
    // would allow it, canonicalization must deny it.
    const outsideTarget = join(outside, "secret.ts");
    mkdirSync(join(workspace, "src"), { recursive: true });
    rmSync(join(workspace, "src", "a.ts"), { force: true });
    symlinkSync(outsideTarget, join(workspace, "src", "a.ts"));
    const ownedSymlink = runEdit("src/a.ts");
    expect(ownedSymlink["effect"]).toBe("deny");
    expect(ownedSymlink["denied"]).toBe(true);
    // A missing file whose longest existing ancestor is inside the workspace and
    // whose relative path matches ownership stays editable.
    rmSync(join(workspace, "src", "a.ts"), { force: true });
    const missingOwned = runEdit("src/a.ts");
    expect(missingOwned["effect"]).toBe("allow");
    cleanup();
  });

  test("#1395 cross-process permission lookup re-scans and denies sessions persisted after first scan", async () => {
    const previousTestXdg = process.env["XDG_DATA_HOME"];
    const freshXdg = join(root, "xdg-1395");
    mkdirSync(freshXdg, { recursive: true });
    process.env["XDG_DATA_HOME"] = freshXdg;
    try {
    const hostA = makeHost();
    const runA = await setupApprovedRun(hostA, "stale session scan");
    const spawnA = hostA.tools.get("spawn");
    if (!spawnA) throw new Error("missing spawn tool");
    const worker1 = parseJson(
      await spawnA.execute({ runId: runA.runId, role: "implementer", trackId: "t1", milestoneId: "m1" }, { agent: "build" }),
    );
    const hostB = makeHost();
    const cleanupB = plugin.setup(hostB.ctx as never);
    const hookB = hostB.hooks.permission;
    if (!hookB) throw new Error("permission hook not registered");
    const prime: Record<string, unknown> = {
      sessionID: String(worker1["sessionID"]),
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hookB(prime);
    expect(prime["effect"]).toBe("allow");
    const reviewer = parseJson(await spawnA.execute({ runId: runA.runId, role: "reviewer", milestoneId: "m1" }, { agent: "build" }));
    const postScan: Record<string, unknown> = {
      sessionID: String(reviewer["sessionID"]),
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hookB(postScan);
    expect(postScan["effect"]).toBe("deny");
    expect(postScan["denied"]).toBe(true);
    const worker2 = parseJson(
      await spawnA.execute({ runId: runA.runId, role: "implementer", trackId: "t2", milestoneId: "m1" }, { agent: "build" }),
    );
    const crossTrack: Record<string, unknown> = {
      sessionID: String(worker2["sessionID"]),
      agent: "build",
      action: "edit",
      resources: ["src/a.ts"],
      effect: "allow",
    };
    hookB(crossTrack);
    expect(crossTrack["effect"]).toBe("deny");
    cleanupB();
    runA.cleanup();
    } finally {
      if (previousTestXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousTestXdg;
    }
  });
});
