import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { loadTeamworkSessionMap } from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = mkdtempSync(join(tmpdir(), "teamwork-orchestration-new-"));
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
}

function makeHost(transcriptMarker = "OLD_TRANSCRIPT_SECRET") {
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
        });
        return { id };
      },
      prompt: async (args: unknown) => {
        calls.push("prompt");
        const record = args as { sessionID?: string; text?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (!session) throw new Error("prompt unknown session");
        session.prompts.push(String(record.text ?? ""));
        return { id: "msg" };
      },
      interrupt: async (args: unknown) => {
        calls.push("interrupt");
        const record = args as { sessionID?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.interrupted = true;
        return { interrupted: true };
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
      get: async () => ({ outcome: "succeeded", tokens: { input: 1, output: 1, reasoning: 0 } }),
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

  test("milestone rotation retires generation N and spawns a clean-context successor from artifacts only", async () => {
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
});
