import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/plugin/index.ts";
import { appendBoardMessage, createRun, getMember, listRuns, memberBySession, readBoard, writeRunConversation } from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-join-")));
process.env["XDG_DATA_HOME"] = join(root, "xdg");
mkdirSync(join(root, "xdg"));
const { default: plugin } = await import("../../src/plugin/index.ts");

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

const HELPER = "ses_helper";
let projects = 0;
let project = "";

/** A host whose prompts and agent switches can be made to fail. */
function start() {
  const agents = new Map([[HELPER, "plan"]]);
  const fail = { prompt: false, switchAgent: false };
  const warnings: string[] = [];
  const told: string[] = [];
  const commands = new Map<string, (input: unknown) => Promise<unknown>>();
  const refuse = (when: boolean): void => {
    if (when) throw new Error("host refused");
  };
  const tools = new Map<string, ToolDefinition>();
  const ctx = {
    location: { directory: project },
    tool: { transform: (edit: (editor: unknown) => void) => edit({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }) },
    command: {
      transform: (edit: (editor: unknown) => void) => {
        edit({ add: (command: { name: string; execute: (input: unknown) => Promise<unknown> }) => commands.set(command.name, command.execute) });
        return { dispose: () => {} };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, agent: agents.get(sessionID), time: { busy: 1, idle: 2 } }),
      wait: async () => ({}),
      interrupt: async () => ({}),
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        refuse(fail.prompt && sessionID === HELPER);
        if (sessionID === "ses_owner") told.push(text);
      },
      switchAgent: async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
        refuse(fail.switchAgent);
        agents.set(sessionID, agent);
      },
    },
    log: { info: () => {}, debug: () => {}, error: () => {}, warn: (text: string) => warnings.push(text) },
  };
  const cleanup = plugin.setup(ctx as never);
  const swarm = async (text: string): Promise<unknown> => await commands.get("swarm")?.({ sessionID: HELPER, prompt: { text } });
  return { ctx, tools, agents, fail, warnings, told, swarm, cleanup };
}

beforeEach(() => {
  projects += 1;
  project = join(root, `project-${projects}`);
  mkdirSync(project);
});

function otherSwarm() {
  const run = createRun(project, { goal: "count files" });
  writeRunConversation(run.runDir, { mode: "swarm", sessionID: "ses_owner" });
  return run;
}

describe("/swarm join and leave when the host fails", () => {
  test("a conversation that joins and leaves gets its own agent back", async () => {
    const run = otherSwarm();
    const host = start();
    expect(await host.swarm("join")).toMatchObject({ ok: true, memberName: "joined-1" });
    expect(host.agents.get(HELPER)).toBe("worker");
    expect(await host.swarm("leave")).toMatchObject({ ok: true });
    expect(host.agents.get(HELPER)).toBe("plan");
    expect(memberBySession(run.runDir, HELPER)).toBeNull();
    for (let tries = 0; tries < 100 && !host.told.join().includes("left the swarm"); tries += 1) await Bun.sleep(10);
    expect(host.told.join()).toContain("@joined-1 left the swarm");
    host.cleanup();
  });

  test("a join that cannot start its work is undone and can be repeated", async () => {
    const run = otherSwarm();
    const host = start();
    host.fail.prompt = true;
    expect(await host.swarm("join")).toBeUndefined();
    expect(host.warnings.join()).toContain("host refused");
    expect(host.agents.get(HELPER)).toBe("plan");
    expect(memberBySession(run.runDir, HELPER)).toBeNull();
    expect(readBoard(run.runDir).at(-1)?.text).toContain("@joined-1 left the swarm");
    host.fail.prompt = false;
    expect(await host.swarm("join")).toMatchObject({ ok: true, memberName: "joined-2" });
    host.cleanup();
  });

  test("a leave that cannot switch the agent back keeps the membership, so it can be repeated", async () => {
    const run = otherSwarm();
    const host = start();
    await host.swarm("join");
    const posts = readBoard(run.runDir).length;
    host.fail.switchAgent = true;
    expect(await host.swarm("leave")).toBeUndefined();
    expect(getMember(run.runDir, "joined-1").state).toBe("working");
    expect(readBoard(run.runDir)).toHaveLength(posts);
    host.fail.switchAgent = false;
    expect(await host.swarm("leave")).toMatchObject({ ok: true });
    expect(host.agents.get(HELPER)).toBe("plan");
    host.cleanup();
  });

  test("a post number works without the run's id, and a task that starts with join stays a task", async () => {
    const run = otherSwarm();
    const brief = appendBoardMessage(run.runDir, { from: "coordinator", text: "Count the tests" });
    const host = start();
    expect(await host.swarm(`join #${brief.seq}`)).toMatchObject({ ok: true, runId: run.runId, memberName: "joined-1" });
    expect(readBoard(run.runDir).at(-1)?.text).toContain(`takes post #${brief.seq}`);
    await host.swarm("leave");
    expect(await host.swarm("join the two config files")).toMatchObject({ ok: true });
    expect(listRuns(project)).toHaveLength(2);
    host.cleanup();
  });

  test("leaving a finished swarm does not open it again", async () => {
    const run = otherSwarm();
    const host = start();
    await host.swarm("join");
    appendBoardMessage(run.runDir, { from: "coordinator", text: "[done] @coordinator All done", kind: "done" });
    const posts = readBoard(run.runDir).length;
    expect(await host.swarm("leave")).toMatchObject({ ok: true });
    expect(readBoard(run.runDir)).toHaveLength(posts);
    expect(host.agents.get(HELPER)).toBe("plan");
    host.cleanup();
  });

  test("a host that cannot switch agents keeps the membership", async () => {
    const run = otherSwarm();
    const host = start();
    await host.swarm("join");
    Reflect.deleteProperty(host.ctx.session, "switchAgent");
    expect(await host.swarm("leave")).toBeUndefined();
    expect(getMember(run.runDir, "joined-1").state).toBe("working");
    host.cleanup();
  });

  test("a conversation removed while the host refused to switch it back can still leave", async () => {
    const run = otherSwarm();
    const host = start();
    await host.swarm("join");
    host.fail.switchAgent = true;
    const killed = await host.tools.get("swarm_kill")?.execute({ runId: run.runId, name: "joined-1" }, { agent: "coordinator", sessionID: "ses_owner" });
    expect(JSON.stringify(killed)).toContain("/swarm leave");
    expect(host.agents.get(HELPER)).toBe("worker");
    host.fail.switchAgent = false;
    expect(await host.swarm("leave")).toMatchObject({ ok: true });
    expect(host.agents.get(HELPER)).toBe("plan");
    expect(await host.swarm("leave")).toBeUndefined();
    host.cleanup();
  });

  test("a removed conversation whose person already picked another agent is free again", async () => {
    const run = otherSwarm();
    const host = start();
    await host.swarm("join");
    host.fail.switchAgent = true;
    await host.tools.get("swarm_kill")?.execute({ runId: run.runId, name: "joined-1" }, { agent: "coordinator", sessionID: "ses_owner" });
    host.fail.switchAgent = false;
    host.agents.set(HELPER, "build");
    await host.swarm("leave");
    expect(host.agents.get(HELPER)).toBe("build");
    const created = await host.tools.get("run_create")?.execute({ goal: "a run of its own" }, { agent: "coordinator", sessionID: HELPER });
    expect(JSON.stringify(created)).not.toContain("ERROR");
    host.cleanup();
  });

  test("removing a member that left does not touch its conversation", async () => {
    const run = otherSwarm();
    const host = start();
    let interrupts = 0;
    host.ctx.session.interrupt = async () => {
      interrupts += 1;
      return {};
    };
    await host.swarm("join");
    await host.swarm("leave");
    host.agents.set(HELPER, "build");
    await host.tools.get("swarm_kill")?.execute({ runId: run.runId, name: "joined-1" }, { agent: "coordinator", sessionID: "ses_owner" });
    expect(host.agents.get(HELPER)).toBe("build");
    expect(interrupts).toBe(0);
    host.cleanup();
  });

  test("a stuck conversation returns to the agent it had before the swarm that kept it", async () => {
    const first = otherSwarm();
    const host = start();
    await host.swarm("join");
    await host.swarm("leave");
    appendBoardMessage(first.runDir, { from: "coordinator", text: "[done] @coordinator All done", kind: "done" });
    host.agents.set(HELPER, "build");
    const second = otherSwarm();
    expect(await host.swarm("join")).toMatchObject({ runId: second.runId });
    host.fail.switchAgent = true;
    await host.tools.get("swarm_kill")?.execute({ runId: second.runId, name: "joined-1" }, { agent: "coordinator", sessionID: "ses_owner" });
    host.fail.switchAgent = false;
    expect(await host.swarm("leave")).toMatchObject({ ok: true, runId: second.runId });
    expect(host.agents.get(HELPER)).toBe("build");
    host.cleanup();
  });
});
