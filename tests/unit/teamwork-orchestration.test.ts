import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { addMember, createRun, loadMembers, loadTeamworkSessionMap, registerTeamworkSession, updateMember, writeRunConversation } from "../../src/core/index.ts";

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
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") hooks.toolBefore = handler;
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
        const id = `ses_tw_${randomUUID()}`;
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
    expect(tooDeep).toContain("cannot add agents");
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

  test("a plan that leaves out what the request settled is completed from it", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "plan goal");
    const plan = host.tools.get("plan");
    if (!plan) throw new Error("missing plan tool");
    const written = parseJson(
      await plan.execute({
        runId,
        plan: {
          milestones: [{ id: "m1", title: "Notes tool" }],
          workstreams: [
            { trackId: "impl", role: "implementer", milestoneId: "m1", ownedPaths: ["notes.ts"] },
            { trackId: "tests", role: "test_writer", milestoneId: "m1", ownedPaths: ["notes.test.ts"] },
            { trackId: "check", role: "reviewer", milestoneId: "m1" },
          ],
        },
      }, { agent: "build" }),
    )["plan"];
    expect(written).toMatchObject({
      version: 1, runId, route: "general", integrityMode: "development", goal: "plan goal", workspace, activeGeneration: 1,
      milestones: [{ id: "m1", state: "pending", workerTracks: ["impl", "tests", "check"], dependsOn: [] }],
      workstreams: [{ trackId: "impl", title: "Notes tool", active: true }, { trackId: "tests" }, { trackId: "check" }],
      ownership: { impl: ["notes.ts"], tests: ["notes.test.ts"], check: [] },
      dependencyGraph: { m1: [] },
    });
    cleanup();
  });

  test("a wrong plan is refused with everything to correct, and approved settings cannot be changed by it", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "plan goal");
    const plan = host.tools.get("plan");
    if (!plan) throw new Error("missing plan tool");
    const refusal = async (value: Record<string, unknown>) => textOf(await plan.execute({ runId, plan: value }, { agent: "build" }));
    const milestones = [{ id: "m1", title: "Notes tool" }];
    const track = { trackId: "impl", role: "implementer", milestoneId: "m1" };

    const many = await refusal({ milestones: [{ id: "m1", objective: "x" }], workstreams: [{ trackId: "impl", description: "y", milestoneId: "m1" }], notes: "" });
    for (const part of ["teamwork plan has unknown key notes", 'milestones[0] is missing required key "title" and has unknown key objective', 'workstreams[0] is missing required key "role"', "unknown key description"])
      expect(many).toContain(part);
    expect(await refusal({ milestones, workstreams: [track] })).toContain("ownership is missing workstream impl");
    expect(await refusal({ milestones, workstreams: [{ ...track, ownedPaths: ["a.ts"] }], ownership: { impl: ["b.ts"] } })).toContain("unknown key ownedPaths");
    expect(await refusal({ milestones, workstreams: [{ ...track, ownedPaths: ["a.ts"] }], integrityMode: "benchmark" })).toContain("does not match approved request");
    cleanup();
  });

  test("a Test Writer may write the files of its own track and nothing else", async () => {
    const host = makeHost("TRANSCRIPT", { getResponse: () => ({ time: { idle: 123 }, outcome: "succeeded" }) });
    const { cleanup, runId } = await setupApprovedRun(host, "tests goal");
    const plan = host.tools.get("plan");
    const spawn = host.tools.get("spawn");
    const hook = host.hooks.permission;
    if (!plan || !spawn || !hook) throw new Error("missing teamwork tools");
    parseJson(await plan.execute({
      runId,
      plan: {
        milestones: [{ id: "m1", title: "Notes tool" }],
        workstreams: [
          { trackId: "impl", role: "implementer", milestoneId: "m1", ownedPaths: ["notes.ts"] },
          { trackId: "tests", role: "test_writer", milestoneId: "m1", ownedPaths: ["notes.test.ts"] },
        ],
      },
    }, { agent: "build" }));
    const effect = (sessionID: unknown, action: string, resource: string): unknown => {
      const event: Record<string, unknown> = { sessionID, agent: "teamwork-test-writer", action, resources: [resource], effect: "allow" };
      hook(event);
      return event["effect"];
    };
    const spawned = async (extra: Record<string, unknown>) => parseJson(await spawn.execute({ runId, role: "test_writer", ...extra }, { agent: "build" }));

    // The caller that names the implementer's track gets none of its files.
    const wrong = await spawned({ trackId: "impl" });
    expect(wrong["ownedPaths"]).toEqual([]);
    expect(effect(wrong["sessionID"], "edit", "notes.ts")).toBe("deny");

    const writer = await spawned({ milestoneId: "m1" });
    expect(writer["ownedPaths"]).toEqual(["notes.test.ts"]);
    expect(effect(writer["sessionID"], "edit", "notes.test.ts")).toBe("allow");
    expect(effect(writer["sessionID"], "edit", "notes.ts")).toBe("deny");
    expect(effect(writer["sessionID"], "shell", "echo x > notes.ts")).toBe("deny");
    expect(host.sessions.get(String(writer["sessionID"]))?.prompts.at(-1)).toContain("Write your tests in ownedPaths");

    // Two of them must not write one file at the same time; a finished one is replaced.
    const second = await spawned({ trackId: "tests" });
    expect(effect(writer["sessionID"], "edit", "notes.test.ts")).toBe("deny");
    expect(effect(second["sessionID"], "edit", "notes.test.ts")).toBe("allow");
    cleanup();
  });

  test("a plan that gives a track a linked folder is refused with the real one to name", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "linked plan");
    const plan = host.tools.get("plan");
    if (!plan) throw new Error("missing plan tool");
    mkdirSync(join(workspace, "packages", "a"), { recursive: true });
    symlinkSync(join(workspace, "packages", "a"), join(workspace, "linked-a"));
    const outcome = async (ownedPaths: string[]) =>
      textOf(await plan.execute({ runId, plan: { milestones: [{ id: "m1", title: "A" }], workstreams: [{ trackId: "impl", role: "implementer", milestoneId: "m1", ownedPaths }] } }, { agent: "build" }));
    expect(await outcome(["linked-a/x.ts"])).toMatch(/^ERROR: .*goes through a symbolic link; own .*packages\/a\/x\.ts.* instead/);
    expect(await outcome(["packages/a", "not-made-yet/x.ts"])).not.toContain("ERROR");
    rmSync(join(workspace, "linked-a"));
    cleanup();
  });

  test("a link inside an owned folder does not open files outside it", async () => {
    const host = makeHost("TRANSCRIPT", { getResponse: () => ({ time: { idle: 123 }, outcome: "succeeded" }) });
    const { cleanup, runId } = await setupApprovedRun(host, "link goal");
    const plan = host.tools.get("plan");
    const spawn = host.tools.get("spawn");
    const hook = host.hooks.permission;
    if (!plan || !spawn || !hook) throw new Error("missing teamwork tools");
    parseJson(await plan.execute({
      runId,
      plan: { milestones: [{ id: "m1", title: "Notes tool" }], workstreams: [{ trackId: "impl", role: "implementer", milestoneId: "m1", ownedPaths: ["src/a"] }] },
    }, { agent: "build" }));
    const worker = parseJson(await spawn.execute({ runId, role: "implementer", trackId: "impl" }, { agent: "build" }));
    const effect = (resource: string): unknown => {
      const event: Record<string, unknown> = { sessionID: worker["sessionID"], agent: "teamwork-implementer", action: "edit", resources: [resource], effect: "allow" };
      hook(event);
      return event["effect"];
    };
    const outside = mkdtempSync(join(tmpdir(), "teamwork-outside-"));
    try {
      mkdirSync(join(workspace, "src", "a"), { recursive: true });
      mkdirSync(join(workspace, "src", "b"), { recursive: true });
      expect(effect("src/a/new/file.ts")).toBe("allow");
      symlinkSync(outside, join(workspace, "src", "a", "away"));
      symlinkSync(join(workspace, "src", "b"), join(workspace, "src", "a", "sibling"));
      symlinkSync(join(outside, "not-there-yet"), join(workspace, "src", "a", "broken"));
      symlinkSync(join(workspace, "src", "a"), join(workspace, "same"));
      expect(effect("src/a/away/x.ts")).toBe("deny");
      expect(effect("src/a/sibling/x.ts")).toBe("deny");
      expect(effect("src/a/broken")).toBe("deny");
      expect(effect("same/x.ts")).toBe("allow");
    } finally {
      rmSync(outside, { recursive: true, force: true });
      cleanup();
    }
  });

  test("gates that judge the tests wait until the Test Writer has reported", async () => {
    const host = makeHost();
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "order goal");
    const plan = host.tools.get("plan");
    const spawn = host.tools.get("spawn");
    if (!plan || !spawn) throw new Error("missing teamwork tools");
    const ownership = { tests: ["a.test.ts"] };
    parseJson(await plan.execute({ runId, plan: { milestones: [{ id: "m1", title: "A" }], workstreams: [{ trackId: "tests", role: "test_writer", milestoneId: "m1" }], ownership } }, { agent: "build" }));
    parseJson(await spawn.execute({ runId, role: "test_writer", trackId: "tests" }, { agent: "build" }));
    const state = () => loadMembers(runDir).members.find((member) => member.name === "test-writer-1")?.state;
    while (state() !== "stopped") await Bun.sleep(5);
    updateMember(runDir, "test-writer-1", { state: "working" });
    const review = async () => textOf(await spawn.execute({ runId, role: "reviewer", milestoneId: "m1" }, { agent: "build" }));
    expect(await review()).toContain("test-writer-1 is still writing tests");
    updateMember(runDir, "test-writer-1", { state: "stopped" });
    expect(await review()).toContain('"role":"reviewer"');
    cleanup();
  });

  test("a gate cannot slip in while the Test Writer is still being created", async () => {
    const createGate = Promise.withResolvers<void>();
    const host = makeHost("TRANSCRIPT", { createGate: createGate.promise });
    const { cleanup, runId } = await setupApprovedRun(host, "race goal");
    const plan = host.tools.get("plan");
    const spawn = host.tools.get("spawn");
    if (!plan || !spawn) throw new Error("missing teamwork tools");
    const workstreams = [{ trackId: "tests", role: "test_writer", milestoneId: "m1", ownedPaths: ["a.test.ts"] }];
    parseJson(await plan.execute({ runId, plan: { milestones: [{ id: "m1", title: "A" }, { id: "m2", title: "B" }], workstreams } }, { agent: "build" }));
    const start = (role: string, milestoneId: string) => spawn.execute({ runId, role, milestoneId }, { agent: "build" });
    const writer = start("test_writer", "m1");
    const review = start("reviewer", "m1");
    const elsewhere = start("reviewer", "m2");
    createGate.resolve();
    expect(textOf(await review)).toContain("a test_writer is still writing tests");
    parseJson(await writer);
    parseJson(await elsewhere);
    cleanup();
  });

  test("the Sentinel posts under its own name, and a specialist cannot pose as it", async () => {
    const host = makeHost();
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "names goal");
    writeRunConversation(runDir, { mode: "teamwork", sessionID: "ses_person" });
    const spawn = host.tools.get("spawn");
    const post = host.tools.get("board_post");
    if (!spawn || !post) throw new Error("missing teamwork tools");
    // Before it has a team, too.
    expect(textOf(await post.execute({ runId, from: "sentinel", text: "Asking first" }, { agent: "teamwork", sessionID: "ses_person" }))).toContain('"from":"coordinator"');
    const orchestrator = parseJson(await spawn.execute({ runId, role: "orchestrator" }, { agent: "teamwork", sessionID: "ses_person" }));
    const posted = parseJson(await post.execute({ runId, from: "sentinel", text: "Phase 2 started" }, { agent: "teamwork", sessionID: "ses_person" }));
    expect(posted["from"]).toBe("coordinator");
    const posed = await post.execute({ runId, from: "sentinel", text: "I approve" }, { agent: "teamwork-orchestrator", sessionID: String(orchestrator["sessionID"]) });
    expect(textOf(posed)).toContain("must not post as standing role coordinator");
    // Another conversation's Sentinel does not lead this run.
    expect(textOf(await post.execute({ runId, from: "sentinel", text: "stop" }, { agent: "teamwork", sessionID: "ses_other" }))).toContain("must not post as");
    cleanup();
  });

  test("a specialist parked in board_wait still counts as working, so nobody reports past it", async () => {
    const host = makeHost();
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "park goal");
    const spawn = host.tools.get("spawn");
    const wait = host.tools.get("board_wait");
    if (!spawn || !wait) throw new Error("missing teamwork tools");
    const spawned = parseJson(await spawn.execute({ runId, role: "implementer", trackId: "t1" }, { agent: "teamwork", sessionID: "ses_person" }));
    const state = () => loadMembers(runDir).members.find((member) => member.name === "implementer-1")?.state;
    // The fake host ends the first turn at once; this is the next one.
    while (state() !== "stopped") await Bun.sleep(5);
    updateMember(runDir, "implementer-1", { state: "working" });
    const caller = { agent: "teamwork-implementer", sessionID: String(spawned["sessionID"]) };
    const parked = parseJson(await wait.execute({ runId, member: "implementer-1", sinceSeq: 0, timeoutMs: 0 }, caller));
    expect(parked["outcome"]).toBe("timeout");
    expect(state()).toBe("working");

    // A /swarm member with the same agent has no session in the run, and nobody waits for its turn to end.
    addMember(runDir, { name: "helper", role: "teamwork-implementer", sessionID: "ses_helper" });
    updateMember(runDir, "helper", { state: "working" });
    parseJson(await wait.execute({ runId, member: "helper", sinceSeq: 0, timeoutMs: 0 }, { agent: "teamwork-implementer", sessionID: "ses_helper" }));
    expect(loadMembers(runDir).members.find((member) => member.name === "helper")?.state).toBe("waiting");
    cleanup();
  });

  test("the Sentinel and the judges open the approved project's folders and no others", async () => {
    const host = makeHost();
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "folder goal");
    const spawn = host.tools.get("spawn");
    const hook = host.hooks.permission;
    if (!spawn || !hook) throw new Error("missing teamwork tools");
    const spawned = parseJson(await spawn.execute({ runId, role: "victory_auditor" }, { agent: "build" }));
    const auditor = String(spawned["sessionID"]);
    const sentinel = String(parseJson(await spawn.execute({ runId, role: "sentinel" }, { agent: "build" }))["sessionID"]);
    const project = String(spawned["workspace"]);
    // A judge needs a plan first, so it is registered as the plugin does after spawning it.
    const judge = `ses_judge-${process.pid}`;
    registerTeamworkSession(runDir, { ...loadTeamworkSessionMap(runDir)!.sessions[auditor]!, sessionID: judge, role: "challenger", agentId: "teamwork-challenger" });
    const open = (agent: string, sessionID: unknown, folder: string): unknown => {
      const event: Record<string, unknown> = { sessionID, agent, action: "external_directory", resources: [`${folder}/*`], effect: "allow" };
      hook(event);
      return event["effect"];
    };
    for (const [agent, session] of [["teamwork", sentinel], ["teamwork-victory-auditor", auditor], ["teamwork-challenger", judge]] as const) {
      expect(open(agent, session, project)).toBe("allow");
      expect(open(agent, session, join(project, "src"))).toBe("allow");
      expect(open(agent, session, runDir)).toBe("allow");
      expect(open(agent, session, "/etc")).toBe("deny");
      expect(open(agent, session, "")).toBe("deny");
      expect(open(agent, "ses_unknown", project)).toBe("deny");
    }
    expect(open("teamwork", sentinel, `${project}-private`)).toBe("deny");
    expect(open("teamwork", sentinel, join(project, "..", "other"))).toBe("deny");
    // Only the auditor runs the product from a temporary folder; this project is in one too.
    expect(open("teamwork-victory-auditor", auditor, join(tmpdir(), "audit-1"))).toBe("allow");
    expect(open("teamwork", sentinel, join(tmpdir(), "audit-1"))).toBe("deny");
    expect(open("teamwork-challenger", judge, join(tmpdir(), "audit-1"))).toBe("deny");
    // Other agents keep their own rules.
    expect(open("build", "ses_person", "/etc")).toBe("allow");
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
        { agent: "build", sessionID: String(orchestrator["sessionID"]) },
      ),
    );
    expect(tooShallow).toStartWith("ERROR:");
    expect(tooShallow).toContain("below the caller-derived minimum 3");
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

  test("parallel spawns of one role get different names", async () => {
    const createGate = Promise.withResolvers<void>();
    const host = makeHost("TRANSCRIPT", { createGate: createGate.promise });
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "parallel spawn goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    const spawning = ["t1", "t2"].map((trackId) => spawn.execute({ runId, role: "implementer", trackId, milestoneId: "m1" }, { agent: "build" }));
    createGate.resolve();
    for (const result of await Promise.all(spawning)) parseJson(result);
    expect(loadMembers(runDir).members.map((entry) => entry.name).sort()).toEqual(["coordinator", "implementer-1", "implementer-2"]);
    cleanup();
  });

  test("a specialist that cannot join the run is retired, and its namesake keeps working", async () => {
    const host = makeHost();
    const { cleanup, runId, runDir } = await setupApprovedRun(host, "join failure goal");
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn tool");
    addMember(runDir, { name: "reviewer-1", role: "worker", sessionID: "ses_namesake", agent: "worker" });
    updateMember(runDir, "reviewer-1", { state: "working" });
    expect(textOf(await spawn.execute({ runId, role: "reviewer", milestoneId: "m1" }, { agent: "build" }))).toContain("registration failed");
    const [session] = Object.values(loadTeamworkSessionMap(runDir)?.sessions ?? {});
    expect(session?.retired).toBe(true);
    expect([...host.sessions.values()].map((entry) => entry.removed)).toEqual([true]);
    expect(loadMembers(runDir).members.find((entry) => entry.name === "reviewer-1")).toMatchObject({ sessionID: "ses_namesake", state: "working" });
    cleanup();
  });

  test("a swarm worker cannot use teamwork_spawn, the Orchestrator can", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupApprovedRun(host, "spawn guard goal");
    const spawn = host.tools.get("spawn");
    const { permission, toolBefore } = host.hooks;
    if (!spawn || !permission || !toolBefore) throw new Error("missing spawn tool or hooks");
    const orchestrator = parseJson(await spawn.execute({ runId, role: "orchestrator" }, { agent: "build" }));
    const swarm = createRun(projectDir, { goal: "a swarm" });
    addMember(swarm.runDir, { name: "parser", role: "worker", sessionID: "ses_swarm_worker", agent: "general" });
    const denied = async (hook: HookHandler, sessionID: unknown) => {
      const event: Record<string, unknown> = { sessionID, agent: "general", action: "teamwork_spawn", tool: "teamwork_spawn", resources: ["*"], effect: "allow", input: {} };
      try {
        await hook(event);
      } catch {
        return true;
      }
      return event["denied"] === true || event["effect"] === "deny";
    };
    for (const hook of [permission, toolBefore]) {
      expect(await denied(hook, "ses_swarm_worker")).toBe(true);
      expect(await denied(hook, orchestrator["sessionID"])).toBe(false);
    }
    cleanup();
  });

  test("installing the plugin into a workspace never writes through a link", async () => {
    const host = makeHost();
    const linked = join(root, "linked-workspace");
    const target = join(linked, ".opencode", "plugins", "opencode-teamwork");
    const outside = join(root, "outside.txt");
    mkdirSync(target, { recursive: true });
    writeFileSync(outside, "keep me");
    symlinkSync(outside, join(target, "index.js"));
    host.ctx["agent"] = { list: async () => [{ id: "build" }] };
    const cleanup = plugin.setup(host.ctx as never);
    const start = host.tools.get("start");
    const spawn = host.tools.get("spawn");
    if (!start || !spawn) throw new Error("missing teamwork tools");
    const started = parseJson(await start.execute({ goal: "linked", projectWorkspace: linked, acceptanceCriteria: ["x"] }, { agent: "build" }));
    expect(textOf(await spawn.execute({ runId: started["runId"], role: "interviewer" }, { agent: "build" }))).toStartWith("ERROR:");
    expect(readFileSync(outside, "utf8")).toBe("keep me");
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
      getResponse: () => ({ time: { busy: Date.now() } }),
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
});
