/** The server half of the terminal UI, specialist reports, and wake-ups, against a real run store. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamworkRole } from "../../src/core/index.ts";
import type { ToolDefinition } from "../../src/plugin/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-live-run-")));
process.env["XDG_DATA_HOME"] = join(root, "xdg");
mkdirSync(join(root, "xdg"));

const core = await import("../../src/core/index.ts");
const { buildUiRun, createUiBridge } = await import("../../src/plugin/ui-bridge.ts");
const {
  clearSessionBackground,
  createTeamworkReports,
  decrementSessionBackground,
  noteSessionIdle,
  sessionBackgroundSince,
  waitSessionBackground,
} = await import("../../src/plugin/teamwork-reports.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;
const { MAX_WAKES, noteRead, recoverWakes, wakeMentioned } = await import("../../src/plugin/mention-wake.ts");
const { shared } = await import("../../src/plugin/shared.ts");
const { checkStalls, MAX_STALL_WAKES } = await import("../../src/plugin/stall-check.ts");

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

/** A new host process: the same run store, none of the old one's watchers. */
function restartHost(): void {
  for (const name of ["watched", "wakes", "background", "following", "stallSeen", "stallChecking"]) Reflect.deleteProperty(globalThis, Symbol.for(`opencode-teamwork.${name}`));
}

/** A background job the test ends when it chooses; `wait` is null while none is active. */
function backgroundGate() {
  let pending: Promise<void> | null = null;
  let settle: (() => void) | null = null;
  return {
    start: () => {
      pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
    clear: () => {
      const done = settle;
      pending = null;
      settle = null;
      done?.();
    },
    wait: () => pending,
  };
}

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
  const host = {
    prompts,
    warnings,
    refuse: false,
    hang: false,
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
        if (host.refuse) throw new Error("overloaded");
        if (host.hang) await new Promise<void>(() => {});
        prompts.push({ sessionID, text });
        start(sessionID);
      },
      warn: (message: string) => void warnings.push(message),
    },
  };
  return host;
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
    const reportsOf = (
      from: typeof host,
      cutOff: readonly string[] = [],
      waitBackground?: (sessionID: string) => Promise<void> | null,
    ) =>
      createTeamworkReports(
        {
          ...from.deps,
          cutOff: async (id) => cutOff.includes(id),
          lastReply: async (id) => from.replies.get(id) ?? "",
          ...(waitBackground === undefined ? {} : { waitBackground }),
        },
        1,
      );
    const reports = reportsOf(host);
    const add = (role: TeamworkRole, name: string) => {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      host.start(record.sessionID);
      reports.follow(run.runDir, record.sessionID);
    };
    const state = (name: string) => core.loadMembers(run.runDir).members.find((entry) => entry.name === name)?.state;
    return { run, host, reports, reportsOf, add, state };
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

  test("a specialist that told the board it is done is not quoted there a second time", async () => {
    const { run, host, reports, add } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    const done = () => core.readBoard(run.runDir).filter((post) => post.from === "implementer-1" && post.kind === "done").length;
    core.appendBoardMessage(run.runDir, core.doneMessage("Wrote the store.", "implementer-1"));
    host.replies.set("ses_implementer-1", "Wrote the store, all of it.");
    await host.finish("ses_implementer-1");
    expect(done()).toBe(1);
    expect(host.prompts.at(-1)?.text).toContain("all of it");

    // Its next turn is new work, so the post of the last one does not count.
    host.start("ses_implementer-1");
    reports.resumed(run.runDir, "ses_implementer-1");
    await host.finish("ses_implementer-1");
    expect(done()).toBe(2);
  });

  test("an orchestrator does not wait for the Sentinel, which waits for it", async () => {
    const { run, host, add } = team();
    add("orchestrator", "orchestrator-1");
    if (!core.loadMembers(run.runDir).members.some((member) => member.name === "coordinator"))
      core.addMember(run.runDir, { name: "coordinator", role: "coordinator", sessionID: "ses_person", agent: "teamwork" });
    core.updateMember(run.runDir, "coordinator", { state: "working" });
    host.replies.set("ses_orchestrator-1", "All milestones passed.");
    await host.finish("ses_orchestrator-1");
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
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

  test("after a restart, finished and interrupted specialists still report, once", async () => {
    const { run, reportsOf, add, state } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    add("implementer", "implementer-2");
    restartHost();
    const next = fakeSessions();
    next.start("ses_implementer-1");
    const reports = reportsOf(next, ["ses_implementer-2", "ses_orchestrator-1"]);
    reports.recover(run.runDir);
    reports.recover(run.runDir);
    await settle();
    expect(next.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(next.prompts[0]?.text).toContain("implementer-2");
    expect(next.prompts[0]?.text).toContain("OpenCode restarted");
    next.replies.set("ses_implementer-1", "Wrote the parser.");
    await next.finish("ses_implementer-1");
    reports.recover(run.runDir);
    await settle();
    expect(next.prompts).toHaveLength(2);
    expect(next.prompts[1]?.text).toContain("Wrote the parser.");
    expect(state("implementer-1")).toBe("stopped");
  });

  test("a restart in the middle of a hand-over does not lose the report", async () => {
    const { run, host, reportsOf, add } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    await host.finish("ses_orchestrator-1");
    host.hang = true;
    await host.finish("ses_implementer-1");
    restartHost();
    const next = fakeSessions();
    next.replies.set("ses_implementer-1", "Wrote the store.");
    reportsOf(next).recover(run.runDir);
    await settle();
    expect(next.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(next.prompts[0]?.text).toContain("Wrote the store.");
    restartHost();
    const third = fakeSessions();
    third.start("ses_orchestrator-1");
    reportsOf(third).recover(run.runDir);
    await settle();
    expect(third.prompts).toEqual([]);
  });

  test("a host that cannot say at once whether a turn was cut off still gets the report", async () => {
    const { run, add } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    restartHost();
    const next = fakeSessions();
    next.start("ses_orchestrator-1");
    const asked = new Set<string>();
    const cutOff = async (id: string) => {
      if (asked.has(id)) return false;
      asked.add(id);
      throw new Error("starting");
    };
    createTeamworkReports({ ...next.deps, cutOff, lastReply: async () => "Wrote the store." }, 1).recover(run.runDir);
    await settle();
    await next.finish("ses_orchestrator-1");
    expect(next.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1", "ses_person"]);
  });

  test("a removed specialist does not keep the others from being picked up", async () => {
    const { run, reportsOf, add } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    add("implementer", "implementer-2");
    core.markMemberKilled(run.runDir, "implementer-1");
    restartHost();
    const next = fakeSessions();
    next.start("ses_orchestrator-1");
    next.replies.set("ses_implementer-2", "Wrote the store.");
    reportsOf(next).recover(run.runDir);
    await settle();
    expect(next.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(next.prompts[0]?.text).toContain("implementer-2");
    expect(Object.keys(core.loadRunDelivery(run.runDir)?.reports ?? {})).toEqual(["ses_orchestrator-1"]);
  });

  test("a report that arrives does not settle the next one of the same specialist", async () => {
    const { run, reportsOf, add } = team();
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    restartHost();
    const host = fakeSessions();
    host.start("ses_orchestrator-1");
    host.start("ses_implementer-1");
    const arrivals: Array<() => void> = [];
    const prompt = async () => await new Promise<void>((resolve) => arrivals.push(resolve));
    host.deps.prompt = prompt;
    const reports = reportsOf(host);
    reports.recover(run.runDir);
    await host.finish("ses_implementer-1");
    host.start("ses_implementer-1");
    reports.resumed(run.runDir, "ses_implementer-1");
    await host.finish("ses_implementer-1");
    expect(arrivals).toHaveLength(2);
    const pending = () => Object.keys(core.loadRunDelivery(run.runDir)?.reports ?? {});
    arrivals[0]?.();
    await settle();
    expect(pending()).toContain("ses_implementer-1");
    arrivals[1]?.();
    await settle();
    expect(pending()).not.toContain("ses_implementer-1");
  });

  test("only the first host takes over what a stopped one left", () => {
    const { run, add } = team();
    add("orchestrator", "orchestrator-1");
    core.updateRunDelivery(run.runDir, { post: { name: "parser", newest: 3, read: 2, wakes: true } });
    const gone = { pid: 2 ** 22 + 1, stamp: "long ago" };
    hand(run.runDir, gone);
    expect(core.claimRunDelivery(run.runDir, "reports", "ses_orchestrator-1", gone)).toBe(true);
    expect(core.claimRunDelivery(run.runDir, "reports", "ses_orchestrator-1", gone)).toBe(false);
    expect(core.claimRunDelivery(run.runDir, "posts", "parser", gone)).toBe(false);
    expect(core.claimRunDelivery(run.runDir, "posts", "nobody", gone)).toBe(false);
  });

  /** Rewrites who delivers, as if another process had. */
  function hand(runDir: string, host: { pid: number; stamp: string | null }): void {
    const file = join(runDir, "delivery.json");
    const all = JSON.parse(readFileSync(file, "utf8")) as { reports: Record<string, unknown> };
    for (const id of Object.keys(all.reports)) all.reports[id] = host;
    writeFileSync(file, JSON.stringify(all));
  }

  test("reports that another live OpenCode process watches are left to it, not to a stranger with its number", async () => {
    const script = `const c = await import(${JSON.stringify(join(import.meta.dir, "../../src/core/index.ts"))}); process.stdout.write(JSON.stringify(c.updateRunDelivery(process.argv[1], { pending: "x" }).reports.x) + "\\n"); await Bun.sleep(60000);`;
    const parent = Bun.spawn([process.execPath, "-e", script, core.createRun(project, { goal: "other" }).runDir], { stdout: "pipe", env: { ...process.env } });
    const { value } = await parent.stdout.getReader().read();
    const other = JSON.parse(new TextDecoder().decode(value)) as { pid: number; stamp: string | null };
    const { run, reportsOf, add } = team();
    add("orchestrator", "orchestrator-1");
    const recovered = async (host: { pid: number; stamp: string | null }): Promise<number> => {
      core.updateRunDelivery(run.runDir, { pending: "ses_orchestrator-1" });
      hand(run.runDir, host);
      restartHost();
      const next = fakeSessions();
      reportsOf(next).recover(run.runDir);
      await settle();
      return next.prompts.length;
    };
    try {
      expect(await recovered(other)).toBe(0);
      if (other.stamp !== null) expect(await recovered({ ...other, stamp: "an earlier start" })).toBe(1);
    } finally {
      parent.kill();
      await parent.exited;
    }
    expect(await recovered(other)).toBe(1);
  });

  test("a mention cursor written here neither takes over another host's reports nor moves back", () => {
    const { run, add } = team();
    add("orchestrator", "orchestrator-1");
    const other = { pid: process.ppid, stamp: null };
    hand(run.runDir, other);
    core.updateRunDelivery(run.runDir, { post: { name: "parser", newest: 3, read: 2, wakes: true } });
    core.updateRunDelivery(run.runDir, { post: { name: "bench", newest: 4, read: 1, wakes: true } });
    core.updateRunDelivery(run.runDir, { post: { name: "parser", newest: 5, read: 1, wakes: true } });
    const stored = core.loadRunDelivery(run.runDir);
    expect(stored?.reports["ses_orchestrator-1"]).toEqual(other);
    expect(stored?.posts["parser"]).toMatchObject({ newest: 5, read: 2 });
    expect(stored?.posts["bench"]).toMatchObject({ newest: 4, read: 1 });
    writeFileSync(join(run.runDir, "delivery.json"), '{"version":1,"posts":{"parser":{"newest":"3"}},"reports":{}}');
    expect(() => core.loadRunDelivery(run.runDir)).toThrow("invalid delivery record");
  });
});

describe("specialist reports on a failing host", () => {
  function pair(broken: { reads?: number; prompts?: number }) {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const failing = { reads: broken.reads ?? 0, prompts: broken.prompts ?? 0 };
    const reports = createTeamworkReports(
      {
        ...host.deps,
        cutOff: async () => false,
        lastReply: async () => {
          if (failing.reads-- > 0) throw new Error("read refused");
          return "Wrote the store.";
        },
        prompt: async (id, text) => {
          if (failing.prompts-- > 0) throw new Error("prompt refused");
          await host.deps.prompt(id, text);
        },
      },
      1,
    );
    for (const [role, name] of [["orchestrator", "orchestrator-1"], ["implementer", "implementer-1"]] as const) {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      host.start(record.sessionID);
      reports.follow(run.runDir, record.sessionID);
    }
    const watchers = shared("watched", () => new Map<string, number>());
    const finishBoth = async () => {
      await host.finish("ses_orchestrator-1");
      await host.finish("ses_implementer-1");
      // Retries take as long as the machine needs; wait for the last one, not for a fixed time.
      while ((watchers.get(`${run.runDir}\0ses_implementer-1`) ?? 0) > 0) await Bun.sleep(1);
    };
    return { run, host, reports, finishBoth };
  }

  test("a report that was handed over stays on record until the orchestrator's next one is", async () => {
    const { run, host, finishBoth } = pair({});
    const prompt = host.deps.prompt;
    host.deps.prompt = async (id, text) => {
      await prompt(id, text);
      // Neither change can be written now, so the warnings tell their order.
      writeFileSync(join(run.runDir, "delivery.json"), "{}");
    };
    await finishBoth();
    expect(host.warnings.map((warning) => /orchestrator-1|implementer-1/.exec(warning)?.[0])).toEqual(["orchestrator-1", "implementer-1"]);
  });

  test("a report survives a reply or a prompt that fails at first", async () => {
    const { host, finishBoth } = pair({ reads: 2, prompts: 2 });
    await finishBoth();
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(host.prompts[0]?.text).toContain("Wrote the store.");
  });

  test("a reply that cannot be read is reported as such", async () => {
    const { host, finishBoth } = pair({ reads: 99 });
    await finishBoth();
    expect(host.prompts[0]).toMatchObject({ sessionID: "ses_orchestrator-1" });
    expect(host.prompts[0]?.text).toContain("could not be read (read refused)");
  });

  test("an orchestrator that could not be prompted can still be resumed by a message", async () => {
    const { run, host, reports, finishBoth } = pair({ prompts: 4 });
    await finishBoth();
    expect(host.prompts).toEqual([]);
    expect(host.warnings.at(-1)).toContain("prompt refused");
    host.start("ses_orchestrator-1");
    reports.resumed(run.runDir, "ses_orchestrator-1");
    await host.finish("ses_orchestrator-1");
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
  });

  test("a turn that leaves background work running is not reported until the work finishes", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const background = backgroundGate();
    const reports = createTeamworkReports(
      {
        ...host.deps,
        cutOff: async () => false,
        lastReply: async (id) => host.replies.get(id) ?? "",
        waitBackground: () => background.wait(),
      },
      1,
    );
    const record = session("implementer", "implementer-1");
    core.registerTeamworkSession(run.runDir, record);
    reports.join(run.runDir, record);
    host.start(record.sessionID);
    reports.follow(run.runDir, record.sessionID);
    background.start();
    host.replies.set(record.sessionID, "Waiting for the backgrounded tests.");
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toEqual([]);
    expect(core.loadMembers(run.runDir).members.find((member) => member.name === "implementer-1")?.state).toBe("working");
    expect(core.readBoard(run.runDir).filter((post) => post.kind === "done")).toHaveLength(0);

    host.start(record.sessionID);
    host.replies.set(record.sessionID, "Background tests passed.");
    await host.finish(record.sessionID);
    background.clear();
    await settle();
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
    expect(host.prompts[0]?.text).toContain("Background tests passed.");
    expect(host.prompts[0]?.text).not.toContain("Waiting for the backgrounded tests.");
    expect(core.readBoard(run.runDir).filter((post) => post.kind === "done")).toHaveLength(1);
    expect(core.loadMembers(run.runDir).members.find((member) => member.name === "implementer-1")?.state).toBe("stopped");
  });

  test("background turns in more than one wave are reported once, after the last one", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const background = backgroundGate();
    const reports = createTeamworkReports(
      {
        ...host.deps,
        cutOff: async () => false,
        lastReply: async (id) => host.replies.get(id) ?? "",
        waitBackground: () => background.wait(),
      },
      1,
    );
    const record = session("implementer", "implementer-1");
    core.registerTeamworkSession(run.runDir, record);
    reports.join(run.runDir, record);
    host.start(record.sessionID);
    reports.follow(run.runDir, record.sessionID);
    background.start();
    host.replies.set(record.sessionID, "Waiting on the first job.");
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toEqual([]);

    host.start(record.sessionID);
    background.clear();
    await settle();
    background.start();
    host.replies.set(record.sessionID, "Waiting on the second job.");
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toEqual([]);

    host.start(record.sessionID);
    host.replies.set(record.sessionID, "Both background jobs finished.");
    await host.finish(record.sessionID);
    background.clear();
    await settle();
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("Both background jobs finished.");
  });

  test("clearing a background wait on interruption unblocks the report instead of hanging", async () => {
    const background = backgroundGate();
    const { run, session } = teamRun();
    const host = fakeSessions();
    const reports = createTeamworkReports(
      {
        ...host.deps,
        cutOff: async () => false,
        lastReply: async (id) => host.replies.get(id) ?? "",
        waitBackground: () => background.wait(),
      },
      1,
    );
    const record = session("implementer", "implementer-1");
    core.registerTeamworkSession(run.runDir, record);
    reports.join(run.runDir, record);
    host.start(record.sessionID);
    reports.follow(run.runDir, record.sessionID);
    background.start();
    host.replies.set(record.sessionID, "Interrupted while the job ran.");
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toEqual([]);
    expect(core.loadMembers(run.runDir).members.find((member) => member.name === "implementer-1")?.state).toBe("working");

    background.clear();
    await settle();
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("Interrupted while the job ran.");
    expect(core.loadMembers(run.runDir).members.find((member) => member.name === "implementer-1")?.state).toBe("stopped");
  });

  /** One implementer whose turn ends with a job still running. */
  function leftRunning(limitMs: number) {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const background = backgroundGate();
    let deleted = false;
    const unlessDeleted = <T>(ask: (id: string) => Promise<T>) => async (id: string): Promise<T> => {
      if (deleted) throw new Error("session not found");
      return await ask(id);
    };
    const reports = createTeamworkReports(
      {
        ...host.deps,
        wait: unlessDeleted(host.deps.wait),
        busy: unlessDeleted(host.deps.busy),
        cutOff: async () => false,
        lastReply: unlessDeleted(async (id) => host.replies.get(id) ?? ""),
        waitBackground: () => background.wait(),
        backgroundJobs: () => ["bun run dev"],
      },
      1,
      limitMs,
    );
    const record = session("implementer", "implementer-1");
    core.registerTeamworkSession(run.runDir, record);
    reports.join(run.runDir, record);
    host.start(record.sessionID);
    reports.follow(run.runDir, record.sessionID);
    background.start();
    const state = () => core.loadMembers(run.runDir).members.find((member) => member.name === "implementer-1")?.state;
    /** However slow the machine is; without the report the test runs into its own limit. */
    const reported = async (count: number) => {
      while (host.prompts.length < count) await Bun.sleep(5);
      await settle(); // so that one report too many shows
    };
    return { run, host, background, reports, record, state, reported, remove: () => void (deleted = true) };
  }

  test("a command that never ends delays the report only for a while, and a later turn reports again", async () => {
    const { run, host, background, reports, record, state, reported } = leftRunning(300);
    host.replies.set(record.sessionID, "The page works.");
    await host.finish(record.sessionID);
    expect(host.prompts).toEqual([]);
    await reported(1);
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("`bun run dev`");
    expect(host.prompts[0]?.text).toContain("The page works.");
    expect(state()).toBe("stopped");

    host.start(record.sessionID);
    reports.resumed(run.runDir, record.sessionID);
    background.clear();
    host.replies.set(record.sessionID, "The server ended.");
    await host.finish(record.sessionID);
    await reported(2);
    expect(host.prompts.map((prompt) => prompt.text.includes("Not final"))).toEqual([true, false]);
  });

  test("a limit longer than a timer can hold does not report at once", async () => {
    const { host, record } = leftRunning(2 ** 31);
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toEqual([]);
  });

  test("a turn that the finished command resumed is not cut short by the limit", async () => {
    const { host, background, record, reported } = leftRunning(60);
    host.replies.set(record.sessionID, "Waiting for the tests.");
    await host.finish(record.sessionID);
    host.start(record.sessionID);
    await Bun.sleep(100);
    expect(host.prompts).toEqual([]);
    host.replies.set(record.sessionID, "Tests passed.");
    background.clear();
    await host.finish(record.sessionID);
    await reported(1);
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("Tests passed.");
  });

  test("a specialist deleted while its command runs is reported, not left working", async () => {
    const { host, background, record, state, reported, remove } = leftRunning(60_000);
    await host.finish(record.sessionID);
    remove();
    background.clear();
    await reported(1);
    expect(state()).toBe("stopped");
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("could not be read");
  });

  test("resumed() follows a member marked working without a watcher", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const reports = createTeamworkReports(
      { ...host.deps, cutOff: async () => false, lastReply: async (id) => host.replies.get(id) ?? "" },
      1,
    );
    const add = (role: "orchestrator" | "implementer", name: string) => {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      host.start(record.sessionID);
      reports.follow(run.runDir, record.sessionID);
      return record;
    };
    add("orchestrator", "orchestrator-1");
    add("implementer", "implementer-1");
    await host.finish("ses_orchestrator-1");
    host.replies.set("ses_implementer-1", "First report.");
    await host.finish("ses_implementer-1");
    await settle();
    expect(host.prompts).toHaveLength(1);

    host.start("ses_implementer-1");
    // recordBoardPostAuthorReceipt() marks the author working before anything follows it.
    core.updateMember(run.runDir, "implementer-1", { state: "working" });
    reports.resumed(run.runDir, "ses_implementer-1");
    host.replies.set("ses_implementer-1", "Second report.");
    await host.finish("ses_implementer-1");
    await settle();
    expect(host.prompts).toHaveLength(2);
    expect(host.prompts[1]?.text).toContain("Second report.");
  });

  test("two plugin instances resumed on a working member follow it once and report once", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const makeReports = () =>
      createTeamworkReports({ ...host.deps, cutOff: async () => false, lastReply: async (id) => host.replies.get(id) ?? "" }, 1);
    const first = makeReports();
    const second = makeReports();
    const record = session("implementer", "implementer-1");
    core.registerTeamworkSession(run.runDir, record);
    first.join(run.runDir, record);
    host.start(record.sessionID);
    first.resumed(run.runDir, record.sessionID);
    second.resumed(run.runDir, record.sessionID);
    host.replies.set(record.sessionID, "Only one report.");
    await host.finish(record.sessionID);
    await settle();
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]?.text).toContain("Only one report.");
    expect(core.readBoard(run.runDir).filter((post) => post.kind === "done")).toHaveLength(1);
  });

  test("resumed() refuses retired and killed specialists and a finished run", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const reports = createTeamworkReports(
      { ...host.deps, cutOff: async () => false, lastReply: async (id) => host.replies.get(id) ?? "" },
      1,
    );
    const add = (role: "orchestrator" | "reviewer", name: string) => {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      host.start(record.sessionID);
      reports.follow(run.runDir, record.sessionID);
      return record;
    };
    const state = (name: string) => core.loadMembers(run.runDir).members.find((member) => member.name === name)?.state;
    add("orchestrator", "orchestrator-1");
    add("reviewer", "reviewer-1");
    await host.finish("ses_orchestrator-1");
    await host.finish("ses_reviewer-1");
    await settle();
    expect(host.prompts).toHaveLength(1);
    expect(state("reviewer-1")).toBe("stopped");

    core.retireTeamworkSession(run.runDir, "ses_reviewer-1");
    reports.resumed(run.runDir, "ses_reviewer-1");
    expect(state("reviewer-1")).toBe("stopped");

    core.updateMember(run.runDir, "reviewer-1", { state: "killed" });
    reports.resumed(run.runDir, "ses_reviewer-1");
    expect(state("reviewer-1")).toBe("killed");

    add("reviewer", "reviewer-2");
    const progress = core.loadTeamworkProgress(run.runDir);
    if (progress === undefined) throw new Error("missing progress");
    core.writeTeamworkProgress(run.runDir, { ...progress, phase: "failed" });
    await host.finish("ses_reviewer-2");
    await settle();
    reports.resumed(run.runDir, "ses_reviewer-2");
    expect(state("reviewer-2")).toBe("stopped");
  });
});

describe("a run that nothing can move", () => {
  const QUIET = 20;
  /** An orchestrator and a specialist, both idle, in a run that is not finished. */
  function stalledRun() {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const reports = createTeamworkReports({ ...host.deps, cutOff: async () => false, lastReply: async () => "I will wait." }, 1);
    for (const [role, name] of [["orchestrator", "orchestrator-1"], ["test_writer", "test-writer-1"]] as const) {
      const record = session(role, name);
      core.registerTeamworkSession(run.runDir, record);
      reports.join(run.runDir, record);
      core.updateMember(run.runDir, name, { state: "stopped" });
    }
    const interrupted = new Set<string>();
    const background = new Map<string, number>();
    const state = { stopped: false, refuse: false, cutOff: false, onLookup: (): void => {} };
    const deps = {
      ...host.deps,
      reports,
      stopped: () => state.stopped,
      prompt: async (id: string, text: string) => {
        if (state.refuse) throw new Error("refused");
        await host.deps.prompt(id, text);
      },
      session: async (id: string) => {
        state.onLookup();
        return { busy: (await host.deps.busy(id)) === true, interrupted: interrupted.has(id), cutOff: state.cutOff };
      },
      backgroundSince: (id: string) => background.get(id) ?? null,
    };
    const check = () => checkStalls(deps, [run.runDir], QUIET);
    /** Check for as long as `times` quiet periods take. */
    const watch = async (times: number) => {
      const until = Date.now() + times * QUIET;
      while (Date.now() < until) {
        await check();
        await Bun.sleep(2);
      }
    };
    /** Check until something happened, however slow the machine is; the test's own limit bounds it. */
    const until = async (happened: () => boolean) => {
      while (!happened()) await watch(1);
    };
    const woken = (count: number) => until(() => host.prompts.length >= count);
    /** Until every wake-up is used, or longer. */
    const exhaust = async () => {
      for (let round = 0; round < 60; round += 1) {
        await watch(1);
        await host.finish("ses_orchestrator-1");
        await host.finish("ses_person");
      }
    };
    return { run, host, interrupted, background, state, deps, check, watch, until, woken, exhaust, session };
  }

  test("its orchestrator is woken with the saved state, and its answer is followed again", async () => {
    const { run, host, woken } = stalledRun();
    await woken(1);
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_orchestrator-1"]);
    expect(host.prompts[0]?.text).toContain("The run has stopped");
    expect(core.loadMembers(run.runDir).members.find((member) => member.name === "orchestrator-1")?.state).toBe("working");
    await host.finish("ses_orchestrator-1");
    expect(host.prompts.at(-1)).toMatchObject({ sessionID: "ses_person", text: expect.stringContaining("Report from orchestrator-1") });
  });

  test("when waking changes nothing, the person is told once and the board says so", async () => {
    const { run, host, exhaust } = stalledRun();
    await exhaust();
    expect(host.prompts.filter((prompt) => prompt.text.startsWith("The run has stopped"))).toHaveLength(MAX_STALL_WAKES);
    const told = host.prompts.filter((prompt) => prompt.text.startsWith("The run is stalled"));
    expect(told.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
    expect(core.readBoard(run.runDir).filter((post) => post.text.startsWith("[stalled]"))).toHaveLength(1);
    expect(buildUiRun(core.loadRun(run.runDir)).teamwork?.stalled).toBe(true);
    core.updateRunDelivery(run.runDir, { pending: "ses_orchestrator-1" });
    expect(core.loadRunDelivery(run.runDir)?.stall?.attempts).toBe(MAX_STALL_WAKES + 1);
  }, 20_000);

  test("later progress ends the stall and the count starts again", async () => {
    const { run, session, host, exhaust, woken } = stalledRun();
    const stalled = () => buildUiRun(core.loadRun(run.runDir)).teamwork?.stalled;
    await exhaust();
    expect(stalled()).toBe(true);
    core.registerTeamworkSession(run.runDir, session("reviewer", "reviewer-1"));
    expect(stalled()).toBeUndefined();
    await woken(host.prompts.length + 1);
    expect(core.loadRunDelivery(run.runDir)?.stall?.attempts).toBe(1);
  }, 20_000);

  test("a message the host refuses is sent again, and the board still says so only once", async () => {
    const { run, host, state, until, woken, watch, exhaust } = stalledRun();
    const undelivered = () => core.loadRunDelivery(run.runDir)?.stall?.undelivered;
    state.refuse = true;
    await until(() => undelivered() !== undefined);
    expect(core.loadRunDelivery(run.runDir)?.stall).toMatchObject({ attempts: 1, undelivered: ["message"] });
    state.refuse = false;
    await woken(1);
    expect(host.prompts[0]?.text).toContain("The run has stopped");
    await host.finish("ses_orchestrator-1");
    for (let left = 200; left > 0 && core.loadRunDelivery(run.runDir)?.stall?.attempts !== MAX_STALL_WAKES; left -= 1) {
      await watch(1);
      await host.finish("ses_orchestrator-1");
      await host.finish("ses_person");
    }
    state.refuse = true;
    await until(() => undelivered() !== undefined);
    state.refuse = false;
    await exhaust();
    expect(host.prompts.filter((prompt) => prompt.text.startsWith("The run is stalled"))).toHaveLength(1);
    expect(core.readBoard(run.runDir).filter((post) => post.text.startsWith("[stalled]"))).toHaveLength(1);
  }, 20_000);

  test.each(["the run failed", "the plugin was unloaded"])("%s while the sessions were looked up: nobody is woken", async (change) => {
    const { run, host, state, check, watch } = stalledRun();
    let lookups = 0;
    state.onLookup = () => {
      lookups += 1;
      if (core.loadTeamworkProgress(run.runDir)?.phase === "failed" || state.stopped) return;
      if (Date.now() - begun < QUIET * 2) return; // the lookup of the check that would wake somebody
      if (change === "the run failed") core.transitionTeamworkPhase(run.runDir, "failed");
      else state.stopped = true;
    };
    const begun = Date.now();
    await check();
    await Bun.sleep(QUIET * 2);
    await watch(3);
    expect(lookups).toBeGreaterThan(3);
    expect(host.prompts).toEqual([]);
  });

  test("a turn that began in another window, still open, is not idle", async () => {
    const { run, host, state, watch, woken } = stalledRun();
    state.cutOff = true;
    writeFileSync(join(run.runDir, "watch.json"), JSON.stringify({ pid: process.ppid, stamp: null }));
    await watch(4);
    expect(host.prompts).toEqual([]);
    writeFileSync(join(run.runDir, "watch.json"), JSON.stringify({ pid: 2 ** 22 + 1, stamp: null }));
    await woken(1);
    expect(host.prompts).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(run.runDir, "watch.json"), "utf8"))).toMatchObject({ pid: process.pid });
  });

  test("it is left alone while an agent or its command runs, or after the person stopped its leader", async () => {
    const { run, host, interrupted, background, watch } = stalledRun();
    host.start("ses_test-writer-1");
    await watch(3);
    await host.finish("ses_test-writer-1");
    background.set("ses_test-writer-1", Date.now());
    await watch(3);
    background.clear();
    interrupted.add("ses_orchestrator-1");
    await watch(3);
    interrupted.clear();
    writeFileSync(join(run.runDir, "delivery.json"), JSON.stringify({ version: 1, posts: {}, reports: { "ses_test-writer-1": { pid: process.ppid, stamp: null } } }));
    await watch(3);
    expect(host.prompts).toEqual([]);
  });

  test("a finished run and one still waiting for approval are never woken", async () => {
    const { run, host, watch } = stalledRun();
    core.writeTeamworkProgress(run.runDir, core.createTeamworkProgress({ runId: run.runId, phase: "awaiting_approval" }));
    await watch(4);
    core.transitionTeamworkPhase(run.runDir, "failed");
    await watch(4);
    expect(host.prompts).toEqual([]);
  });

  test("a host that cannot say whether a session works is no reason to wake it", async () => {
    const { run, host } = stalledRun();
    const deps = {
      ...host.deps,
      reports: { resumed: () => {} },
      stopped: () => false,
      session: async () => Promise.reject(new Error("request timed out")),
      backgroundSince: () => null,
    };
    for (let check = 0; check < 5; check += 1) {
      await checkStalls(deps, [run.runDir], 1);
      await Bun.sleep(3);
    }
    expect(host.prompts).toEqual([]);
    expect(host.warnings).toEqual([expect.stringContaining("request timed out")]);
  });

  test("after a lookup that failed, a new quiet period begins", async () => {
    const { run, host, deps } = stalledRun();
    const quiet = 1_000;
    const check = (session = deps.session) => checkStalls({ ...deps, session }, [run.runDir], quiet);
    await check();
    await Bun.sleep(quiet + 50);
    await check(async () => Promise.reject(new Error("request timed out")));
    await check();
    expect(host.prompts).toEqual([]);
    await Bun.sleep(quiet + 50);
    await check();
    expect(host.prompts).toHaveLength(1);
  }, 20_000);

  test("a board that cannot be written does not keep the stall from the person, and gets its post later", async () => {
    const { run, host, until, exhaust, woken } = stalledRun();
    const attempts = () => core.loadRunDelivery(run.runDir)?.stall?.attempts;
    while (attempts() !== MAX_STALL_WAKES) {
      await woken(host.prompts.length + 1);
      await host.finish("ses_orchestrator-1");
      await host.finish("ses_person");
    }
    const board = join(run.runDir, "board.jsonl");
    const saved = readFileSync(board, "utf8");
    writeFileSync(board, "broken\n");
    const told = () => host.prompts.filter((prompt) => prompt.text.startsWith("The run is stalled"));
    await until(() => told().length > 0);
    await until(() => core.loadRunDelivery(run.runDir)?.stall?.undelivered !== undefined);
    expect(core.loadRunDelivery(run.runDir)?.stall?.undelivered).toEqual(["post"]);
    writeFileSync(board, saved);
    await host.finish("ses_person");
    const posts = () => core.readBoard(run.runDir).filter((post) => post.text.startsWith("[stalled]"));
    await until(() => posts().length > 0);
    await exhaust();
    expect(posts()).toHaveLength(1);
    expect(told()).toHaveLength(1);
  }, 20_000);

  test("a server left running does not hide the stall forever", async () => {
    const { host, background, woken } = stalledRun();
    background.set("ses_test-writer-1", Date.now() - 11 * 60_000);
    await woken(1);
    expect(host.prompts).toHaveLength(1);
  });

  test("without an orchestrator the Sentinel is woken", async () => {
    const { run, host, woken } = stalledRun();
    core.retireTeamworkSession(run.runDir, "ses_orchestrator-1");
    await woken(1);
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
  });
});

describe("background job registry", () => {
  test("a command started beside an old server is as young as if it ran alone", async () => {
    const sessionID = "ses_background_age";
    noteSessionIdle(sessionID, 1, ["server"]);
    const first = sessionBackgroundSince(sessionID) ?? 0;
    await Bun.sleep(5);
    noteSessionIdle(sessionID, 1, ["server"]);
    expect(sessionBackgroundSince(sessionID)).toBe(first);
    noteSessionIdle(sessionID, 2, ["server", "bun test"]);
    expect(sessionBackgroundSince(sessionID)).toBeGreaterThan(first);
    clearSessionBackground(sessionID);
  });

  test("keeps one pending wait across count updates and resolves it when cleared", async () => {
    const sessionID = "ses_background_registry";
    clearSessionBackground(sessionID);
    expect(waitSessionBackground(sessionID)).toBeNull();
    expect(noteSessionIdle(sessionID, 2)).toBe(true);
    const wait = waitSessionBackground(sessionID);
    if (wait === null) throw new Error("missing background wait");
    let settled = false;
    void wait.then(() => {
      settled = true;
    });
    expect(noteSessionIdle(sessionID, 1)).toBe(true);
    expect(waitSessionBackground(sessionID)).toBe(wait);
    expect(decrementSessionBackground(sessionID)).toBe(0);
    expect(waitSessionBackground(sessionID)).toBe(wait);
    await Bun.sleep(1);
    expect(settled).toBe(false);
    clearSessionBackground(sessionID);
    await wait;
    expect(settled).toBe(true);
    expect(waitSessionBackground(sessionID)).toBeNull();
    expect(noteSessionIdle(sessionID, 0)).toBe(false);
    expect(noteSessionIdle(sessionID, 1)).toBe(true);
    expect(noteSessionIdle(sessionID, 0)).toBe(false);
    expect(waitSessionBackground(sessionID)).toBeNull();
  });
});

describe("tool bodies recover an unwatched specialist turn", () => {
  test("a gate verdict re-attaches a watcher on a host without session hooks", async () => {
    const { run, session } = teamRun();
    const request = core.loadTeamworkRequest(run.runDir);
    if (request === undefined) throw new Error("missing request");
    core.writeTeamworkPlan(run.runDir, {
      version: 1,
      runId: run.runId,
      route: "general",
      executionPath: "teamwork_orchestrator",
      integrityMode: request.integrityMode,
      goal: "Build notes",
      workspace: project,
      milestones: [{ id: "m1", title: "Milestone m1", description: "work", state: "pending", workerTracks: ["t1"], dependsOn: [] }],
      workstreams: [{ trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m1", active: true }],
      ownership: { t1: ["src/a.ts"] },
      dependencyGraph: { m1: [] },
      activeGeneration: 1,
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    const record = session("test_writer", "test-writer-1");
    core.registerTeamworkSession(run.runDir, record);
    core.addMember(run.runDir, {
      name: "test-writer-1",
      role: record.agentId,
      sessionID: record.sessionID,
      agent: record.agentId,
    });
    core.updateMember(run.runDir, "test-writer-1", { state: "stopped" });
    const tools = new Map<string, ToolDefinition>();
    const prompts: Array<{ sessionID: string; text: string }> = [];
    let reply = "";
    let writerDone: Promise<void> | null = null;
    let finishWriter = (): void => {};
    const ctx: Record<string, unknown> = {
      location: { directory: project },
      tool: {
        transform: (fn: (editor: unknown) => void) => {
          fn({
            namespace: () => {},
            add: (tool: ToolDefinition) => tools.set(tool.name, tool),
          });
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
      command: { transform: () => ({ dispose: () => {} }) },
      session: {
        wait: async (arg: unknown) => {
          if ((arg as { sessionID?: string }).sessionID === record.sessionID && writerDone !== null) await writerDone;
        },
        get: async () => ({ time: { busy: 0, idle: 1 } }),
        context: async (arg: unknown) => {
          if ((arg as { sessionID?: string }).sessionID !== record.sessionID) return [];
          return [
            { role: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed" } }] },
            { role: "user", text: "go on" },
            { role: "assistant", content: [{ type: "text", text: reply }] },
          ];
        },
        prompt: async (arg: unknown) => {
          const input = arg as { sessionID?: string; text?: string };
          prompts.push({ sessionID: String(input.sessionID ?? ""), text: String(input.text ?? "") });
          return { id: "msg" };
        },
        interrupt: async () => ({ interrupted: true }),
        remove: async () => ({ ok: true }),
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    };
    const cleanup = plugin.setup(ctx as never);
    try {
      const gate = tools.get("gate");
      if (gate === undefined) throw new Error("missing gate tool");
      const done = new Promise<void>((resolve) => {
        finishWriter = resolve;
      });
      writerDone = done;
      reply = "Gate recorded from an unwatched turn.";
      const result = await gate.execute(
        { runId: run.runId, op: "verdict", gate: "test_writer", verdict: "PASS", evidence: "bun test -> 1 pass", milestoneId: "m1" },
        { agent: "teamwork-test-writer", sessionID: record.sessionID } as never,
      );
      expect(result.content.map((entry) => entry.text).join("\n")).toContain('"ok":true');
      await Bun.sleep(20);
      expect(prompts).toEqual([]);
      finishWriter();
      await Bun.sleep(50);
      expect(prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_person"]);
      expect(prompts[0]?.text).toContain("Gate recorded from an unwatched turn.");
    } finally {
      cleanup();
    }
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

  test("a group mention wakes every member of the group", async () => {
    const run = swarm("parser-1", "parser-2", "bench");
    const host = fakeSessions();
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", "@parser rebase please"));
    await settle();
    expect(host.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_parser-1", "ses_parser-2"]);
  });

  test("a post is delivered once, and again only when the host refused it", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    host.refuse = true;
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", "@parser first"));
    await settle();
    expect(host.warnings.join()).toContain("overloaded");
    host.refuse = false;
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", "@parser second"));
    await settle();
    await host.finish("ses_parser");
    expect(host.prompts[0]?.text).toContain("@parser first");
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "bench", "@parser third"));
    await settle();
    expect(host.prompts).toHaveLength(2);
    expect(host.prompts[1]?.text).not.toContain("@parser second");
  });

  test("a post its busy member had not received survives a restart, a received one is not repeated", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "parser", "@bench first"));
    await settle();
    expect(host.prompts).toHaveLength(1);
    wakeMentioned(wake(host), run.runDir, run.runId, say(run, "parser", "@bench second"));
    restartHost();
    const next = fakeSessions();
    recoverWakes(wake(next), run.runDir, run.runId);
    await settle();
    expect(next.prompts.map((prompt) => prompt.sessionID)).toEqual(["ses_bench"]);
    expect(next.prompts[0]?.text).toContain("@bench second");
    expect(next.prompts[0]?.text).not.toContain("@bench first");
    recoverWakes(wake(next), run.runDir, run.runId);
    await settle();
    expect(next.prompts).toHaveLength(1);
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

describe("a member this process already knew", () => {
  test("still gets the posts another host left behind", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    const deps = { ...host.deps, specialists: { canResume: () => false, resumed: () => {} } };
    wakeMentioned(deps, run.runDir, run.runId, core.appendBoardMessage(run.runDir, { from: "bench", text: "@parser first" }));
    await settle();
    await host.finish("ses_parser");
    const second = core.appendBoardMessage(run.runDir, { from: "bench", text: "@parser second" });
    core.updateRunDelivery(run.runDir, { post: { name: "parser", newest: second.seq, read: 0, wakes: true } });
    recoverWakes(deps, run.runDir, run.runId);
    await settle();
    expect(host.prompts).toHaveLength(2);
    expect(host.prompts[1]?.text).toContain("@parser second");
  });
  test("a finished specialist wakes for its own name, not for an announcement to everyone", async () => {
    const { run, session } = teamRun();
    const host = fakeSessions();
    const specialists = createTeamworkReports({ ...host.deps, cutOff: async () => false, lastReply: async () => "Done." }, 1);
    const deps = { ...host.deps, specialists };
    for (const name of ["orchestrator-1", "implementer-1", "reviewer-1"]) {
      const record = session(name === "orchestrator-1" ? "orchestrator" : name === "reviewer-1" ? "reviewer" : "implementer", name);
      core.registerTeamworkSession(run.runDir, record);
      specialists.join(run.runDir, record);
    }
    core.updateMember(run.runDir, "implementer-1", { state: "stopped" });
    const post = (text: string) => wakeMentioned(deps, run.runDir, run.runId, core.appendBoardMessage(run.runDir, { from: "orchestrator-1", text }));
    post("@all the store format changed");
    await settle();
    // The reviewer still works, so it has to know.
    expect(host.prompts.map((prompt) => prompt.sessionID).sort()).toEqual(["ses_person", "ses_reviewer-1"]);
    restartHost();
    recoverWakes(deps, run.runDir, run.runId);
    await settle();
    expect(host.prompts.map((prompt) => prompt.sessionID)).not.toContain("ses_implementer-1");
    wakeMentioned(deps, run.runDir, run.runId, core.appendBoardMessage(run.runDir, { from: "orchestrator-1", text: "@implementer-1 fix the empty list", allowInactiveMentions: ["implementer-1"] }));
    await settle();
    expect(host.prompts.at(-1)?.sessionID).toBe("ses_implementer-1");
    expect(host.prompts.at(-1)?.text).not.toContain("format changed");
  });

  test("@sentinel reaches the person's conversation in a /teamwork run, and nobody in a swarm", async () => {
    const { run, session } = teamRun();
    const record = session("orchestrator", "orchestrator-1");
    core.registerTeamworkSession(run.runDir, record);
    core.addMember(run.runDir, { name: "orchestrator-1", role: record.agentId, sessionID: record.sessionID, agent: record.agentId });
    const post = (text: string) => core.appendBoardMessage(run.runDir, { from: "orchestrator-1", text }).mentions;
    expect(post("@sentinel all milestones passed")).toEqual(["coordinator"]);
    expect(post("@coordinator and @sentinel-1: ready")).toEqual(["coordinator"]);
    const other = swarm("parser", "bench");
    expect(() => core.appendBoardMessage(other.runDir, { from: "parser", text: "@sentinel hello" })).toThrow("addressed nobody");
    // Package names are not people; several wrong names are refused once, not once per name.
    const say = (text: string) => core.appendBoardMessage(other.runDir, { from: "parser", text }).mentions;
    expect(say("[done] uses @opentui/core and `@types/node`, see @bench/")).toEqual(["bench"]);
    expect(say("@bench/parser: your turn")).toEqual(["bench"]);
    const toAll = { from: "parser", text: "uses `@all/core`", mentions: ["all"] };
    expect(core.appendBoardMessage(other.runDir, toAll).mentions).toEqual(["all"]);
    expect(() => say("@nobody and @noone/x, @noone, look")).toThrow("@nobody, @noone addressed nobody (unknown member)");
  });
});

describe("a wake whose receipt cannot be written", () => {
  test("still counts as a resumed specialist", async () => {
    const run = swarm("parser", "bench");
    const host = fakeSessions();
    const resumed: string[] = [];
    const prompt = async (sessionID: string, text: string): Promise<void> => {
      await host.deps.prompt(sessionID, text);
      writeFileSync(join(run.runDir, "delivery.json"), "{");
    };
    const deps = { ...host.deps, prompt, specialists: { canResume: () => false, resumed: (_run: string, id: string) => void resumed.push(id) } };
    wakeMentioned(deps, run.runDir, run.runId, core.appendBoardMessage(run.runDir, { from: "bench", text: "@parser go on" }));
    await settle();
    expect(host.prompts).toHaveLength(1);
    expect(resumed).toEqual(["ses_parser"]);
    expect(host.warnings.join()).toContain("again after a restart");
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

  test("Agent View learns which conversations are workers, and a damaged run hides only itself", () => {
    const damaged = swarm("lost");
    const run = swarm("parser");
    core.addMember(run.runDir, { name: "joined-1", role: "worker", sessionID: "ses_friend", agent: "build", joinedFrom: "build" });
    writeFileSync(join(damaged.runDir, "members.json"), "{");
    const { ui, host } = bridge();
    // A joined conversation is the person's own and stays a row of its own.
    expect(ui.workers().workers).toEqual([{ sessionID: "ses_parser", owner: "ses_person", name: "parser" }]);
    ui.workers();
    expect(host.warnings).toHaveLength(1);
    expect(host.warnings[0]).toContain(damaged.runId);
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

  test("approving names the draft that was read, and tells the conversation to continue once", async () => {
    const { run } = teamRun(false);
    const { ui, host, calls } = bridge(() => {
      core.approveTeamworkRequest(run.runDir);
      core.transitionTeamworkPhase(run.runDir, "executing");
      return "{}";
    });
    const waiting = () => ui.snapshot({ sessionID: "ses_person" }).run?.artifacts.some((file) => file.needsReview);
    const { revision } = ui.artifact({ sessionID: "ses_person", id: "teamwork/prompt_draft.md" });
    const approve = () => ui.act({ action: "approve", sessionID: "ses_person", revision });
    expect(waiting()).toBe(true);
    host.refuse = true;
    expect(await approve()).toMatchObject({ ok: false, message: expect.stringContaining("Approve again") });
    expect(waiting()).toBe(true);
    host.refuse = false;
    expect((await approve()).ok).toBe(true);
    expect(calls).toEqual([{ name: "interview", input: { runId: run.runId, op: "approve", revision } }]);
    expect(host.prompts).toHaveLength(1);
    expect(waiting()).toBe(false);
    expect((await approve()).message).toContain("already approved");
    expect(host.prompts).toHaveLength(1);
  });

  test("gate verdicts join the feed without renumbering the board", () => {
    const { run } = teamRun();
    const { ui } = bridge();
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "first" });
    const progress = core.loadTeamworkProgress(run.runDir);
    if (progress === undefined) throw new Error("missing progress");
    core.writeTeamworkProgress(run.runDir, {
      ...progress,
      gateVerdicts: [{ milestoneId: "m1", gate: "reviewer", verdict: "PASS", mode: "development", evidence: "read it", at: "2026-01-01T00:00:00.000Z" }],
    });
    const posts = ui.snapshot({ sessionID: "ses_person" }).run?.posts.map(({ id, seq }) => ({ id, seq }));
    expect(posts).toEqual([
      { id: "gate-2026-01-01T00:00:00.000Z-reviewer-m1", seq: null },
      { id: "post-1", seq: 1 },
    ]);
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
