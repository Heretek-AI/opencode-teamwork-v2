/** The server half of the terminal UI, specialist reports, and wake-ups, against a real run store. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamworkRole } from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-live-run-")));
process.env["XDG_DATA_HOME"] = join(root, "xdg");
mkdirSync(join(root, "xdg"));

const core = await import("../../src/core/index.ts");
const { createUiBridge } = await import("../../src/plugin/ui-bridge.ts");
const { createTeamworkReports } = await import("../../src/plugin/teamwork-reports.ts");
const { MAX_WAKES, noteRead, wakeMentioned } = await import("../../src/plugin/mention-wake.ts");

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

let project = "";
let count = 0;
beforeEach(() => {
  project = join(root, `project-${count++}`);
  mkdirSync(project);
});

const settle = () => Bun.sleep(30);

/** Sessions the test switches between busy and idle; prompts start a turn. */
function fakeSessions() {
  const running = new Map<string, { done: Promise<void>; finish: () => void }>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const warnings: string[] = [];
  const start = (sessionID: string): void => {
    const { promise, resolve } = Promise.withResolvers<void>();
    running.set(sessionID, { done: promise, finish: resolve });
  };
  return {
    prompts,
    warnings,
    replies: new Map<string, string>(),
    start,
    finish: async (sessionID: string) => {
      const turn = running.get(sessionID);
      running.delete(sessionID);
      turn?.finish();
      await settle();
    },
    deps: {
      wait: async (sessionID: string) => await running.get(sessionID)?.done,
      busy: async (sessionID: string): Promise<boolean | null> => running.has(sessionID),
      prompt: async (sessionID: string, text: string) => {
        prompts.push({ sessionID, text });
        start(sessionID);
      },
      warn: (message: string) => void warnings.push(message),
    },
  };
}

function swarm(...members: string[]) {
  const run = core.createRun(project, { goal: "Speed up the parser" });
  core.writeRunConversation(run.runDir, { mode: "swarm", sessionID: "ses_person" });
  for (const name of members) {
    core.addMember(run.runDir, { name, role: "worker", sessionID: `ses_${name}`, agent: "worker" });
    core.updateMember(run.runDir, name, { state: "working" });
  }
  return run;
}

function teamRun(approved = true) {
  const run = core.createRun(project, { goal: "Build notes" });
  core.writeTeamworkRequest(
    run.runDir,
    core.buildTeamworkRequestDraft({ runId: run.runId, goal: "Build notes", rawRequest: "Build notes", acceptanceCriteria: ["tests pass"], projectWorkspace: project }),
  );
  core.writeTeamworkProgress(run.runDir, core.createTeamworkProgress({ runId: run.runId, phase: "awaiting_approval" }));
  if (approved) {
    core.approveTeamworkRequest(run.runDir);
    core.transitionTeamworkPhase(run.runDir, "executing");
  }
  core.writeRunConversation(run.runDir, { mode: "teamwork", sessionID: "ses_person" });
  const session = (role: TeamworkRole, name: string) => ({
    sessionID: `ses_${name}`, role, agentId: `teamwork-${role.replaceAll("_", "-")}`, depth: 2, generation: 1, workspace: project,
    ownedPaths: [], readOnly: true, scratchDir: join(root, "scratch", name), milestoneId: null, createdAt: "2026-12-30T00:00:00.000Z", retired: false,
  });
  return { run, session };
}

describe("run records", () => {
  test("a run without a conversation has none, and a linked or damaged record is refused", () => {
    const run = core.createRun(project, { goal: "Speed up the parser" });
    expect(core.loadRunConversation(run.runDir)).toBeNull();
    const target = join(run.runDir, "conversation.json");
    writeFileSync(target, "{");
    expect(() => core.loadRunConversation(run.runDir)).toThrow("invalid JSON");
    unlinkSync(target);
    symlinkSync(join(run.runDir, "run.json"), target);
    expect(() => core.loadRunConversation(run.runDir)).toThrow("symlink");
  });
});

describe("specialist reports", () => {
  function team() {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const reports = createTeamworkReports({ ...host.deps, lastReply: async (id) => host.replies.get(id) ?? "" });
    const add = (role: TeamworkRole, name: string) => {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      host.start(record.sessionID);
      reports.follow(run.runDir, record.sessionID);
    };
    const state = (name: string) => core.loadMembers(run.runDir).members.find((entry) => entry.name === name)?.state;
    return { run, host, reports, add, state };
  }

  test("a specialist reports to the orchestrator, which reports to the person's conversation once nobody works", async () => {
    const { run, host, add, state } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    await host.finish("ses_orchestrator-1");
    expect(host.prompts).toEqual([]);
    expect(state("orchestrator-1")).toBe("waiting");

    host.replies.set("ses_implementer-1", "Installed @types/bun and wrote the store.");
    await host.finish("ses_implementer-1");
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(host.prompts[0]?.text).toContain("wrote the store");
    expect(core.readBoard(run.runDir).at(-1)?.text).toContain("wrote the store");
    expect(state("orchestrator-1")).toBe("working");

    host.replies.set("ses_orchestrator-1", "All milestones passed.");
    await host.finish("ses_orchestrator-1");
    expect(host.prompts.at(-1)).toMatchObject({ sessionID: "ses_person" });
    expect(host.warnings).toEqual([]);
  });

  test("the final audit goes to the person's conversation, a rejected one back to the team", async () => {
    const { run, host, add } = team();
    add("orchestrator", "orchestrator-1");
    add("victory_auditor", "victory-auditor-1");
    await host.finish("ses_victory-auditor-1");
    expect(host.prompts.at(-1)?.sessionID).toBe("ses_person");

    const progress = core.loadTeamworkProgress(run.runDir);
    if (progress === undefined) throw new Error("missing progress");
    core.writeTeamworkProgress(run.runDir, {
      ...progress,
      finalAudit: { gate: "victory_auditor", verdict: "FAIL", mode: "development", evidence: "crashes", at: "2026-12-30T00:00:00.000Z" },
    });
    add("victory_auditor", "victory-auditor-2");
    await host.finish("ses_victory-auditor-2");
    expect(host.prompts.at(-1)?.sessionID).toBe("ses_orchestrator-1");
  });

  test("a silent specialist is reported as such, a replaced one not at all", async () => {
    const { run, host, add, state } = team();
    add("orchestrator", "orchestrator-1");
    add("reviewer", "reviewer-1");
    add("reviewer", "reviewer-2");
    await host.finish("ses_reviewer-1");
    expect(host.prompts.at(-1)?.text).toContain("Stopped without a reply");
    core.retireTeamworkSession(run.runDir, "ses_reviewer-2");
    await host.finish("ses_reviewer-2");
    expect(host.prompts).toHaveLength(1);
    expect(state("reviewer-2")).toBe("stopped");
  });
});

describe("board mentions wake idle members", () => {
  const say = (run: { runDir: string }, from: string, text: string) => core.appendBoardMessage(run.runDir, { from, text });
  const wake = (host: ReturnType<typeof fakeSessions>) => ({ ...host.deps, specialists: { canResume: () => false, resumed: () => {} } });

  test("posts sent during a turn arrive together when it ends, and only their addressee wakes", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    host.start("ses_parser");
    for (const text of ["@parser first", "@parser second"]) wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", text));
    await settle();
    expect(host.prompts).toEqual([]);
    await host.finish("ses_parser");
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]).toMatchObject({ sessionID: "ses_parser" });
    expect(host.prompts[0]?.text).toContain("@parser first");
    expect(host.prompts[0]?.text).toContain("@parser second");
  });

  test("a mentioned coordinator wakes the person's conversation, unless it already read the post", async () => {
    const run = swarm("parser");
    const host = fakeSessions();
    const first = say(run, "parser", "@coordinator done");
    wakeMentioned(wake(host), run.runDir, run.runId, first);
    await settle();
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
    await host.finish("ses_person");
    const second = say(run, "parser", "@coordinator more");
    noteRead(run.runDir, "coordinator", second.seq);
    wakeMentioned(wake(host), run.runDir, run.runId, second);
    await settle();
    expect(host.prompts).toHaveLength(1);
  });

  test("removed members and hosts that cannot tell who is busy are left alone", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    const post = say(run, "bench", "@parser hello");
    wakeMentioned({ ...wake(host), busy: async () => null }, run.runDir, run.runId, post);
    await settle();
    core.updateMember(run.runDir, "parser", { state: "killed" });
    wakeMentioned(wake(host), run.runDir, run.runId, post);
    await settle();
    expect(host.prompts).toEqual([]);
  });

  test("two members answering each other stop after the limit, with a warning", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    for (let round = 0; round <= MAX_WAKES; round++) {
      wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", `@parser ${round}`));
      while (host.prompts.length < Math.min(round + 1, MAX_WAKES)) await Bun.sleep(1);
      host.deps.busy = async () => false;
      await Bun.sleep(1);
    }
    await settle();
    expect(host.prompts).toHaveLength(MAX_WAKES);
    expect(host.warnings.join()).toContain(`${MAX_WAKES} times`);
  });
});

describe("terminal UI bridge", () => {
  function bridge(tool: (name: string, input: Record<string, unknown>) => string = () => "{}") {
    const host = fakeSessions();
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const ui = createUiBridge({
      projectDir: () => project,
      invokeTool: async (name, input) => {
        calls.push({ name, input });
        return tool(name, input);
      },
      start: async () => ({ runId: "run-new" }),
      prompt: host.deps.prompt,
      resumed: () => {},
      warn: host.deps.warn,
    });
    return { ui, host, calls };
  }

  test("the coordinator's and a worker's conversation show the same run; others show none", () => {
    const run = swarm("parser");
    const { ui } = bridge();
    core.appendBoardMessage(run.runDir, { from: "parser", text: "On it" });
    for (const sessionID of ["ses_person", "ses_parser"]) {
      const shown = ui.snapshot({ sessionID }).run;
      expect(shown?.runId).toBe(run.runId);
      expect(shown?.members.map((entry) => entry.name)).toEqual(["coordinator", "parser"]);
      expect(shown?.posts.at(-1)).toMatchObject({ from: "parser", text: "On it" });
      expect(Date.parse(shown?.posts.at(-1)?.at ?? "")).toBeGreaterThan(Date.now() - 60_000);
    }
    expect(ui.snapshot({ sessionID: "ses_stranger" }).run).toBeNull();
  });

  test("an unchanged run is not sent again", () => {
    const run = swarm("parser");
    const { ui } = bridge();
    const { version } = ui.snapshot({ sessionID: "ses_person" });
    expect(ui.snapshot({ sessionID: "ses_person", version })).toEqual({ version, unchanged: true, run: null });
    core.appendBoardMessage(run.runDir, { from: "parser", text: "news" });
    expect(ui.snapshot({ sessionID: "ses_person", version }).unchanged).toBe(false);
  });

  test("messages and removals go through the swarm tools and report their errors", async () => {
    swarm("parser");
    const { ui, calls } = bridge((name) => (name === "swarm_kill" ? "ERROR: busy" : "{}"));
    expect(await ui.act({ action: "message", sessionID: "ses_person", member: "parser", text: "hi" })).toMatchObject({ ok: true });
    expect(calls[0]).toMatchObject({ name: "swarm_prompt", input: { name: "parser", text: "hi" } });
    expect(await ui.act({ action: "kill", sessionID: "ses_person", member: "parser" })).toEqual({ ok: false, message: "busy" });
    expect((await ui.act({ action: "kill", sessionID: "ses_person", member: "coordinator" })).ok).toBe(false);
    expect((await ui.act({ action: "message", sessionID: "ses_person", member: "nobody", text: "x" })).message).toContain("No @nobody");
  });

  test("approving tells the conversation to continue, once", async () => {
    const { run } = teamRun(false);
    const { ui, host } = bridge(() => {
      core.approveTeamworkRequest(run.runDir);
      return "{}";
    });
    expect(ui.snapshot({ sessionID: "ses_person" }).run?.artifacts.some((file) => file.needsReview)).toBe(true);
    expect((await ui.act({ action: "approve", sessionID: "ses_person" })).ok).toBe(true);
    expect(host.prompts).toHaveLength(1);
    expect((await ui.act({ action: "approve", sessionID: "ses_person" })).message).toContain("already approved");
    expect(host.prompts).toHaveLength(1);
  });

  test("artifacts are limited to known files and never follow a link", () => {
    const { run } = teamRun();
    const { ui } = bridge();
    const read = (id: string) => ui.artifact({ sessionID: "ses_person", id });
    expect(read("teamwork/prompt_draft.md").text).toContain("Build notes");
    expect(() => read("../../../etc/passwd")).toThrow("unknown artifact");
    expect(() => read("members.json")).toThrow("unknown artifact");
    const secret = join(root, "secret");
    writeFileSync(secret, "secret");
    const draft = join(run.runDir, "teamwork/prompt_draft.md");
    unlinkSync(draft);
    symlinkSync(secret, draft);
    expect(() => read("teamwork/prompt_draft.md")).toThrow();
  });
});
