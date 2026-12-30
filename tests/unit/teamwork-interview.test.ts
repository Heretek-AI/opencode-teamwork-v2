import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-interview-new-")));
const xdg = join(root, "xdg");
const projectDir = join(root, "project");
const workspace = join(root, "workspace");
mkdirSync(xdg, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(workspace, { recursive: true });
process.env["XDG_DATA_HOME"] = xdg;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { listRunsDetailed, loadTeamworkProgress, loadTeamworkRequest } from "../../src/core/index.ts";
import { main as cliMain } from "../../src/cli/index.ts";

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

interface FakeCommand {
  name?: string;
  description?: string;
  execute?: (input: unknown) => unknown;
}

function makeContext(options: {
  command?: unknown;
  withCommand?: boolean;
  sessionCreate?: (args: unknown) => Promise<unknown>;
} = {}) {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, FakeCommand>();
  const hooks: { permission: HookHandler | null; toolBefore: HookHandler | null } = {
    permission: null,
    toolBefore: null,
  };
  let commandDisposed = false;
  const commandTransform = (cb: (editor: unknown) => void) => {
    cb({
      add: (def: FakeCommand) => {
        if (typeof def.name === "string") commands.set(def.name, def);
      },
    });
    return { dispose: () => { commandDisposed = true; } };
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
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  if (options.withCommand !== false) {
    ctx["command"] = options.command ?? { transform: commandTransform };
  }
  if (options.sessionCreate !== undefined) {
    ctx["session"] = {
      create: options.sessionCreate,
      prompt: async () => ({ id: "msg" }),
      remove: async () => ({ ok: true }),
    };
  }
  return { ctx, tools, commands, hooks, commandDisposed: () => commandDisposed };
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function parseJsonResult(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  const text = textOf(result);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`expected JSON tool output, got: ${text}`);
  }
}

describe("/teamwork slash command registration and degraded fallback", () => {
  test("setup registers /teamwork via ctx.command.transform with name, description and execute; cleanup disposes", async () => {
    const fake = makeContext({
      sessionCreate: async () => ({ id: "ses_sentinel_1" }),
    });
    const cleanup = plugin.setup(fake.ctx as never);
    expect(fake.commands.has("teamwork")).toBe(true);
    const command = fake.commands.get("teamwork");
    expect(command?.description).toContain("/teamwork");
    expect(typeof command?.execute).toBe("function");
    const result = (await command?.execute?.({
      sessionID: "ses_root",
      prompt: { text: "build a command line todo app", files: [], agents: [] },
      delivery: "steer",
    })) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    expect(typeof result["runId"]).toBe("string");
    expect(result["approved"]).toBe(false);
    expect(result["sentinelSessionID"]).toBe("ses_sentinel_1");
    const runId = String(result["runId"]);
    const listing = listRunsDetailed(projectDir);
    const run = listing.runs.find((entry) => entry.runId === runId);
    if (!run) throw new Error("command did not create a run");
    const request = loadTeamworkRequest(run.runDir);
    expect(request?.rawRequest).toBe("build a command line todo app");
    expect(request?.approved).toBe(false);
    expect(request?.integrityMode).toBe("development");
    expect(existsSync(join(run.runDir, "teamwork", "prompt_draft.md"))).toBe(true);
    expect(loadTeamworkProgress(run.runDir)?.phase).toBe("scoping");
    cleanup();
    expect(fake.commandDisposed()).toBe(true);
  });

  test("degraded fallback: missing/failed command registrars never throw and record notes", () => {
    const missing = makeContext({ withCommand: false });
    const cleanupMissing = plugin.setup(missing.ctx as never);
    expect(missing.tools.has("start")).toBe(true);
    expect(cleanupMissing().some((line) => line.includes("command registration skipped"))).toBe(true);

    const failed = makeContext({
      command: { transform: () => { throw new Error("command boom"); } },
    });
    const cleanupFailed = plugin.setup(failed.ctx as never);
    expect(cleanupFailed().some((line) => line.includes("command registration degraded"))).toBe(true);
  });

  test("[skip-interview] in slash command skips to approved minimal prompt", async () => {
    const fake = makeContext({ sessionCreate: async () => ({ id: "ses_sentinel_skip" }) });
    const cleanup = plugin.setup(fake.ctx as never);
    const command = fake.commands.get("teamwork");
    const result = (await command?.execute?.({
      sessionID: "ses_root",
      prompt: { text: "[skip-interview] implement fast parser", files: [], agents: [] },
      delivery: "steer",
    })) as Record<string, unknown>;
    expect(result["approved"]).toBe(true);
    const runId = String(result["runId"]);
    const run = listRunsDetailed(projectDir).runs.find((entry) => entry.runId === runId);
    if (!run) throw new Error("missing skipped run");
    const request = loadTeamworkRequest(run.runDir);
    expect(request?.skipInterview).toBe(true);
    expect(request?.approved).toBe(true);
    expect(request?.goal).toBe("implement fast parser");
    expect(readFileSync(join(run.runDir, "teamwork", "prompt_draft.md"), "utf8")).toContain("implement fast parser");
    cleanup();
  });

  test("the Sentinel can record approval only after the person answers the draft", async () => {
    const fake = makeContext({ sessionCreate: async () => ({ id: "ses_sentinel_approval" }) });
    let transcript: unknown[] = [{ type: "user" }];
    (fake.ctx["session"] as Record<string, unknown>)["context"] = async () => transcript;
    const cleanup = plugin.setup(fake.ctx as never);
    const result = (await fake.commands.get("teamwork")?.execute?.({
      sessionID: "ses_root",
      prompt: { text: "build a tiny calculator", files: [], agents: [] },
      delivery: "steer",
    })) as Record<string, unknown>;
    const interview = fake.tools.get("interview");
    if (!interview) throw new Error("missing interview");
    const runId = String(result["runId"]);
    const caller = { sessionID: "ses_sentinel_approval" };
    const approve = async (extra: Record<string, unknown> = {}) => textOf(await interview.execute({ runId, op: "approve", ...extra }, caller));
    const draft = (input: Record<string, unknown>, text = "{}") => ({
      type: "assistant",
      content: [{ type: "tool", name: "teamwork_interview", state: { status: "completed", input: { op: "draft", ...input }, content: [{ type: "text", text }] } }],
    });
    parseJsonResult(
      await interview.execute({ runId, op: "draft", acceptanceCriteria: ["1+1 prints 2"], projectWorkspace: projectDir }, caller),
    );
    const refused: unknown[][] = [
      [{ type: "user" }],
      [{ type: "user" }, draft({ runId })],
      [draft({ runId: "another-run" }), { type: "user" }],
      [draft({ runId }, "ERROR: scope must be a string"), { type: "user" }],
      // Redrafted elsewhere after the person answered this draft.
      [draft({ runId }), { type: "user", time: { created: Date.now() - 60_000 } }],
    ];
    for (const messages of refused) {
      transcript = messages;
      expect(await approve()).toContain("has not answered since");
    }
    transcript = [draft({ runId }), { type: "user", time: { created: Date.now() } }];
    expect(await approve({ acceptanceCriteria: ["prints anything"] })).toContain("cannot change acceptanceCriteria");
    expect(await approve({ revision: "older" })).toContain("changed after you opened it");
    expect(JSON.parse(await approve())).toMatchObject({ approved: true, request: { acceptanceCriteria: ["1+1 prints 2"] } });
    cleanup();
  });
});

describe("/teamwork headless entry and Phase 1 approval gate", () => {
  test("teamwork_start creates draft artifacts; Phase 2 plan/spawn are refused before approval", async () => {
    const fake = makeContext();
    const cleanup = plugin.setup(fake.ctx as never);
    const start = fake.tools.get("start");
    if (!start) throw new Error("missing teamwork_start tool");
    const started = parseJsonResult(
      await start.execute({
        goal: "headless phase one goal",
        projectWorkspace: workspace,
      }, { agent: "build" }),
    );
    expect(started["approved"]).toBe(false);
    expect(started["phase"]).toBe("scoping");
    expect(started["integrityMode"]).toBe("development");
    const runId = String(started["runId"]);
    const runDir = String(started["runDir"]);
    expect(existsSync(join(runDir, "teamwork", "request.json"))).toBe(true);

    const planTool = fake.tools.get("plan");
    const spawnTool = fake.tools.get("spawn");
    if (!planTool || !spawnTool) throw new Error("missing plan/spawn tools");
    const blockedPlan = textOf(
      await planTool.execute({
        runId,
        plan: {
          version: 1,
          runId,
          route: "general",
          executionPath: "teamwork_orchestrator",
          integrityMode: "development",
          goal: "headless phase one goal",
          workspace,
          milestones: [
            { id: "m1", title: "Milestone one", description: "d", state: "pending", workerTracks: [], dependsOn: [] },
          ],
          workstreams: [
            { trackId: "t1", role: "implementer", title: "Track", milestoneId: "m1", active: true },
          ],
          ownership: { t1: ["src/a.ts"] },
          dependencyGraph: { m1: [] },
          activeGeneration: 1,
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      }, { agent: "build" }),
    );
    expect(blockedPlan).toStartWith("ERROR:");
    expect(blockedPlan).toContain("not approved");
    const blockedSpawn = textOf(
      await spawnTool.execute({ runId, role: "reviewer" }, { agent: "build" }),
    );
    expect(blockedSpawn).toStartWith("ERROR:");
    expect(blockedSpawn).toContain("not approved");
    cleanup();
  });

  test("explicit interview approve unblocks Phase 2 and shortcut answers map to integrity modes", async () => {
    const fake = makeContext();
    const cleanup = plugin.setup(fake.ctx as never);
    const start = fake.tools.get("start");
    const interview = fake.tools.get("interview");
    if (!start || !interview) throw new Error("missing teamwork tools");
    const started = parseJsonResult(
      await start.execute({ goal: "interview approve goal", projectWorkspace: workspace }, {}),
    );
    const runId = String(started["runId"]);

    const draft = parseJsonResult(
      await interview.execute({
        runId,
        op: "draft",
        shortcuts: { copyOssCore: true },
        acceptanceCriteria: ["verifiable criterion"],
        objectives: ["objective one"],
      }, {}),
    );
    expect((draft["request"] as Record<string, unknown>)["integrityMode"]).toBe("demo");
    expect((draft["request"] as Record<string, unknown>)["approved"]).toBe(false);
    expect((draft["progress"] as Record<string, unknown>)["phase"]).toBe("awaiting_approval");

    const approved = parseJsonResult(await interview.execute({ runId, op: "approve" }, {}));
    expect(approved["approved"]).toBe(true);
    expect((approved["request"] as Record<string, unknown>)["approved"]).toBe(true);
    expect((approved["progress"] as Record<string, unknown>)["phase"]).toBe("executing");

    // Plan now succeeds after approval (Phase 2 unblocked).
    const planTool = fake.tools.get("plan");
    if (!planTool) throw new Error("missing plan tool");
    const planned = parseJsonResult(
      await planTool.execute({
        runId,
        plan: {
          version: 1,
          runId,
          route: "general",
          executionPath: "teamwork_orchestrator",
          integrityMode: "demo",
          goal: "interview approve goal",
          workspace,
          milestones: [
            { id: "m1", title: "Milestone one", description: "d", state: "pending", workerTracks: ["t1"], dependsOn: [] },
          ],
          workstreams: [
            { trackId: "t1", role: "implementer", title: "Track", milestoneId: "m1", active: true },
          ],
          ownership: { t1: ["src/a.ts"] },
          dependencyGraph: { m1: [] },
          activeGeneration: 1,
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      }, {}),
    );
    expect((planned["plan"] as Record<string, unknown>)["route"]).toBe("general");

    const skipStart = parseJsonResult(
      await start.execute({
        goal: "skip goal",
        rawRequest: "[skip-interview] skip goal",
        projectWorkspace: workspace,
      }, {}),
    );
    expect(skipStart["approved"]).toBe(true);
    expect(skipStart["phase"]).toBe("executing");
    expect((skipStart["request"] as Record<string, unknown>)["skipInterview"]).toBe(true);
    cleanup();
  });

  test("interview op skip rejects an untagged, unconfirmed request instead of bypassing approval", async () => {
    const fake = makeContext();
    const cleanup = plugin.setup(fake.ctx as never);
    const start = fake.tools.get("start");
    const interview = fake.tools.get("interview");
    if (!start || !interview) throw new Error("missing teamwork tools");
    const started = parseJsonResult(
      await start.execute({ goal: "make a tiny calculator", projectWorkspace: workspace }, {}),
    );
    const runId = String(started["runId"]);
    const runDir = String(started["runDir"]);
    const skippedText = textOf(await interview.execute({ runId, op: "skip" }, {}));
    expect(skippedText).toStartWith("ERROR:");
    expect(skippedText).toContain("not tagged with the verified leading [skip-interview] parameter");
    expect(loadTeamworkRequest(runDir)?.approved).toBe(false);
    expect(loadTeamworkRequest(runDir)?.skipInterview).toBe(false);
    cleanup();
  });
});


describe("/teamwork CLI status visibility", () => {
  test("status prints phase, milestone, generation, integrity, gates and workspace subline", async () => {
    const fake = makeContext();
    const cleanup = plugin.setup(fake.ctx as never);
    const start = fake.tools.get("start");
    if (!start) throw new Error("missing start tool");
    const started = parseJsonResult(
      await start.execute(
        { goal: "cli status teamwork", projectWorkspace: workspace, acceptanceCriteria: ["status shows"] },
        {},
      ),
    );
    const runId = String(started["runId"]);
    const out: string[] = [];
    const err: string[] = [];
    const code = await cliMain(["status"], {
      env: { ...process.env, XDG_DATA_HOME: xdg, HOME: root },
      projectDir,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code, err.join("\n")).toBe(0);
    const runIndex = out.findIndex((line) => line.startsWith(`${runId} createdAt=`));
    expect(runIndex, out.join("\n")).toBeGreaterThanOrEqual(0);
    const teamworkLine = out.slice(runIndex + 1).find((line) => line.includes("  teamwork phase="));
    expect(teamworkLine).toBeDefined();
    expect(teamworkLine).toContain("phase=scoping");
    expect(teamworkLine).toContain("milestone=-");
    expect(teamworkLine).toContain("generation=1");
    expect(teamworkLine).toContain("integrity=development");
    expect(teamworkLine).toContain("gates=none");
    expect(teamworkLine).toContain(`workspace=${workspace}`);
    cleanup();
  });

  test("status warns on a dangling teamwork symlink instead of treating it as absent", async () => {
    const fake = makeContext();
    const cleanup = plugin.setup(fake.ctx as never);
    const start = fake.tools.get("start");
    if (!start) throw new Error("missing start tool");
    const started = parseJsonResult(
      await start.execute({ goal: "dangling symlink status", projectWorkspace: workspace }, {}),
    );
    const runDir = String(started["runDir"]);
    const runId = String(started["runId"]);
    rmSync(join(runDir, "teamwork"), { recursive: true, force: true });
    symlinkSync(join(runDir, "outside-dangling-target"), join(runDir, "teamwork"));
    const out: string[] = [];
    const err: string[] = [];
    const code = await cliMain(["status"], {
      env: { ...process.env, XDG_DATA_HOME: xdg, HOME: root },
      projectDir,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code, err.join("\n")).toBe(1);
    expect(out.join("\n")).toContain(runId);
    expect(err.join("\n")).toContain("WARN: teamwork artifacts corrupt or unreadable");
    cleanup();
  });
});
