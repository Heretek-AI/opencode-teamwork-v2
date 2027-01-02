import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import {
  addMember,
  createRun,
  getMember,
  loadTeamworkPlan,
  loadTeamworkProgress,
  loadTeamworkRequest,
  loadTeamworkSessionMap,
  markMemberKilled,
  registerTeamworkSession,
  retireTeamworkSession,
  setBoardLockWaitDeadlineForTest,
  updateMember,
} from "../../src/core/index.ts";

/** Issues #1442 (permissions and isolation) and #1443 (/teamwork rotation and worker ownership). */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "issues-1442-")));
const projectDir = join(root, "project");
const workspace = join(root, "workspace");
for (const dir of [projectDir, workspace]) mkdirSync(dir, { recursive: true });
writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ mcp: { servers: { spike: { type: "local", command: ["true"] } } } }));
process.env["XDG_DATA_HOME"] = join(root, "xdg");

const plugin = (await import("../../src/plugin/index.ts")).default;
const open: Array<() => unknown> = [];

afterAll(() => {
  for (const close of open) close();
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
type Caller = { agent?: unknown; sessionID?: string };
let counter = 0;

/** `fails(step, sessionID)` makes that host call throw. */
function host(fails: (step: string, sessionID: string) => boolean = () => false) {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { name: string; execute: (input: unknown) => Promise<Json | undefined> }>();
  const permission: HookHandler[] = [];
  const calls: string[] = [];
  const times = new Map<string, Json>();
  const step =
    (name: string, answer: unknown = {}) =>
    async ({ sessionID }: { sessionID: string }): Promise<unknown> => {
      calls.push(`${name} ${sessionID}`);
      if (fails(name, sessionID)) throw new Error(`${name} failed`);
      return answer;
    };
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    permission: {
      hook: (_name: string, handler: HookHandler) => {
        permission.push(handler);
        return { dispose: () => {} };
      },
    },
    command: {
      transform: (fn: (editor: unknown) => void) => {
        fn({ add: (command: { name: string; execute: (input: unknown) => Promise<Json | undefined> }) => commands.set(command.name, command) });
        return { dispose: () => {} };
      },
    },
    session: {
      create: async () => {
        const id = `ses_new_${(counter += 1)}`;
        calls.push(`create ${id}`);
        if (fails("create", id)) throw new Error("create failed");
        return { id };
      },
      prompt: step("prompt"),
      context: async () => [{ type: "user", text: "go", time: { created: Date.now() + 1000 } }],
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: times.get(sessionID) ?? { busy: 1, idle: 2 } }),
      interrupt: step("interrupt"),
      wait: step("wait"),
      remove: step("remove"),
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx as never);
  open.push(cleanup);
  const call = async (name: string, input: Json, caller: Caller = { agent: "build" }): Promise<string> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await tool.execute(input, caller as never)).content.map((entry) => entry.text).join("\n");
  };
  const json = async (name: string, input: Json, caller?: Caller): Promise<Json> => {
    const text = await call(name, input, caller);
    if (text.startsWith("ERROR:")) throw new Error(text);
    return JSON.parse(text) as Json;
  };
  const effect = (event: Json): unknown => {
    const judged: Json = { effect: "allow", ...event };
    for (const handler of permission) handler(judged as never);
    return judged["effect"];
  };
  return { call, json, calls, times, effect, commands, permission };
}

const track = (trackId: string, ownedPaths: string[], extra: Json = {}): Json => ({ trackId, role: "implementer", milestoneId: "m1", ownedPaths, ...extra });

async function draftedRun(h: ReturnType<typeof host>, extra: Json = {}) {
  const started = await h.json("start", { goal: "issue run", projectWorkspace: workspace, acceptanceCriteria: ["tests pass"], ...extra });
  return { runId: String(started["runId"]), runDir: String(started["runDir"]) };
}

async function approvedRun(h: ReturnType<typeof host>, workstreams = [track("t1", ["src/a.ts"])], extra: Json = {}) {
  const run = await draftedRun(h, extra);
  await h.json("interview", { runId: run.runId, op: "approve" });
  await h.json("plan", { runId: run.runId, plan: { milestones: [{ id: "m1", title: "one" }], workstreams } });
  return run;
}

function swarm(options: Json = {}) {
  const run = createRun(projectDir, { goal: "swarm", ...options });
  const member = (name: string, extra: Json = {}): string => {
    const sessionID = `ses_${name}_${(counter += 1)}`;
    const { state, ...record } = extra;
    addMember(run.runDir, { name, role: "worker", sessionID, agent: "worker", ...record } as never);
    if (state !== undefined) updateMember(run.runDir, name, { state } as never);
    return sessionID;
  };
  return { ...run, member };
}

describe("#1442 board and swarm authority", () => {
  test("resumeStopped needs the authority swarm_prompt needs", async () => {
    const h = host();
    const run = swarm();
    const peer = run.member("peer");
    const parent = run.member("parent");
    const target = run.member("target", { state: "stopped", parentMember: "parent" });
    const post = (from: string, caller: Caller) => h.call("board_post", { runId: run.runId, from, text: "@target again", resumeStopped: true }, caller);

    expect(await post("peer", { agent: "worker", sessionID: peer })).toContain("resumeStopped would prompt target");
    expect(h.calls).not.toContain(`prompt ${target}`);
    expect(JSON.parse(await post("parent", { agent: "worker", sessionID: parent }))["resumed"]).toEqual(["target"]);
    expect(h.calls).toContain(`prompt ${target}`);
  });

  test("a member's read does not count as another, still unbound member's", async () => {
    const h = host();
    const run = swarm();
    const peer = run.member("peer");
    addMember(run.runDir, { name: "late", role: "worker" });
    await h.json("board_post", { runId: run.runId, from: "coordinator", text: "@late start" }, { agent: "coordinator" });
    await h.call("board_read", { runId: run.runId, member: "late" }, { agent: "worker", sessionID: peer });
    expect(getMember(run.runDir, "late").lastReadSeq).toBe(0);
    await h.call("board_read", { runId: run.runId, member: "late" }, { agent: "worker", sessionID: "ses_late" });
    expect(getMember(run.runDir, "late").lastReadSeq).toBeGreaterThan(0);
  });

  test("a worker cannot become an unbound verifier by waiting as it", async () => {
    const h = host();
    const run = swarm();
    addMember(run.runDir, { name: "checker", role: "verifier" });
    const wait = (agent: string) => h.call("board_wait", { runId: run.runId, member: "checker", sinceSeq: 0, timeoutMs: 0 }, { agent, sessionID: `ses_${agent}_wait` });
    expect(await wait("worker")).toContain("checker is a verifier");
    expect(getMember(run.runDir, "checker").sessionID).toBeNull();
    expect(await wait("verifier")).toContain('"outcome"');
    expect(getMember(run.runDir, "checker").sessionID).toBe("ses_verifier_wait");
  });
});

describe("#1442 permission hook", () => {
  const mcp = (sessionID: string): Json => ({ action: "spike_echo", sessionID, agent: "x" });

  test("isolation covers workers whatever their role is called", () => {
    const h = host();
    const one = swarm();
    expect(h.effect(mcp(one.member("parser", { role: "parser", isolated: true })))).toBe("deny");
    expect(h.effect(mcp(one.member("open", { role: "parser" })))).toBe("allow");
    const all = swarm({ isolateWorkers: true });
    expect(h.effect(mcp(all.member("lexer", { role: "lexer" })))).toBe("deny");
    expect(h.effect(mcp(all.member("watch", { role: "monitor" })))).toBe("allow");
  });

  test("every shell name and both places of a tool name are judged alike", () => {
    const h = host();
    for (const shell of ["shell", "bash", "sh", "zsh", "dash", "ksh", "pwsh", "powershell", "execute"]) {
      expect(h.effect({ agent: "narrator", action: shell, sessionID: "s" })).toBe("deny");
      expect(h.effect({ agent: "teamwork-reviewer", action: shell, sessionID: "s" })).toBe("deny");
    }
    expect(h.effect({ agent: "narrator", info: { tool: { name: "shell" } }, sessionID: "s" })).toBe("deny");
    // `execute` is common inside MCP tool names.
    expect(h.effect({ agent: "narrator", action: "db_execute_query", sessionID: "s" })).toBe("allow");
  });

  test("a /teamwork agent without a known session fails closed, unless it is simply not in a run", async () => {
    const h = host();
    const edit = (agent: string, sessionID?: string): unknown => h.effect({ agent, action: "edit", resources: ["a.ts"], ...(sessionID === undefined ? {} : { sessionID }) });
    expect(edit("teamwork-reviewer", "ses_stranger")).toBe("deny");
    expect(edit("teamwork-implementer")).toBe("deny");
    // The person, or a swarm, may use the implementer outside every /teamwork run.
    expect(edit("teamwork-implementer", "ses_stranger")).toBe("allow");
    const { runDir } = await approvedRun(h);
    const sessions = join(runDir, "teamwork", "sessions.json");
    writeFileSync(sessions, "{ broken");
    expect(edit("teamwork-implementer", "ses_other_stranger")).toBe("deny");
    rmSync(runDir, { recursive: true });
  });

  test("an edit that names an unreadable place beside its own file is refused", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    const sessionID = String((await h.json("spawn", { runId, role: "implementer", trackId: "t1" }))["sessionID"]);
    const edit = (resources: unknown[]): unknown => h.effect({ agent: "teamwork-implementer", action: "edit", sessionID, resources });
    expect(edit(["src/a.ts"])).toBe("allow");
    expect(edit(["src/a.ts", { path: "/etc/passwd" }])).toBe("deny");
    expect(h.effect({ agent: "teamwork-implementer", action: "apply_patch", sessionID, resources: ["other.ts"] })).toBe("deny");
  });

  test("a retirement saved by another process counts at once", async () => {
    const h = host();
    const { runId, runDir } = await approvedRun(h);
    const sessionID = String((await h.json("spawn", { runId, role: "implementer", trackId: "t1" }))["sessionID"]);
    const edit = { agent: "teamwork-implementer", action: "edit", sessionID, resources: ["src/a.ts"] };
    expect(h.effect(edit)).toBe("allow");
    retireTeamworkSession(runDir, sessionID);
    expect(h.effect(edit)).toBe("deny");
  });

  test("a sealed event with a writable effect is still denied", () => {
    const h = host();
    const sealed: Json = Object.seal({ agent: "narrator", action: "shell", effect: "allow" });
    for (const handler of h.permission) handler(sealed as never);
    expect(sealed["effect"]).toBe("deny");
  });

  test("blank fields do not hide the ones behind them", () => {
    const h = host();
    expect(h.effect({ agent: " ", agentName: "teamwork-reviewer", action: "edit", resources: ["a"], sessionID: "s" })).toBe("deny");
    expect(h.effect({ agent: "narrator", action: "  ", tool: " ", name: "shell", sessionID: "s" })).toBe("deny");
  });
});

describe("#1442 /teamwork authority", () => {
  test("only the Sentinel, the Interviewer and the person's own agent change the draft", async () => {
    const h = host();
    const { runId, runDir } = await draftedRun(h);
    const draft = (caller: Caller) => h.call("interview", { runId, scope: "mine" }, caller);
    const seat = (role: string, retired = false): Caller => {
      const sessionID = `ses_${role}_${(counter += 1)}`;
      registerTeamworkSession(runDir, {
        sessionID, role, agentId: "teamwork-x", depth: 1, generation: 1, workspace, ownedPaths: [], readOnly: true,
        scratchDir: join(runDir, "scratch", sessionID), milestoneId: null, createdAt: new Date().toISOString(), retired,
      } as never);
      return { agent: "build", sessionID };
    };
    expect(await draft(seat("reviewer"))).toContain("a reviewer session cannot change the request");
    expect(await draft(seat("sentinel", true))).toContain("was retired and replaced");
    expect(await draft({ agent: "worker", sessionID: "ses_w" })).toContain("denied");
    const bound = swarm().member("bound");
    expect(await draft({ agent: "build", sessionID: bound })).toContain("denied");
    expect(await h.call("interview", { runId, op: "approve" }, { agent: "build", sessionID: bound })).toContain("denied");
    expect(loadTeamworkRequest(runDir)?.scope).not.toBe("mine");
    for (const caller of [seat("sentinel"), seat("interviewer"), { agent: "build", sessionID: "ses_person" }]) {
      expect(await draft(caller)).toContain('"approved":false');
    }
  });

  test("a specialist cannot declare the run complete", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    const sessionID = String((await h.json("spawn", { runId, role: "implementer", trackId: "t1" }))["sessionID"]);
    expect(await h.call("gate", { runId, op: "complete" }, { agent: "build", sessionID })).toContain("teamwork_gate complete refused");
    expect(await h.call("gate", { runId, op: "complete" })).toContain("without a recorded final audit");
  });

  test("/teamwork does not take over a conversation that works for a swarm", async () => {
    const h = host();
    const busy = swarm().member("busy");
    const before = h.calls.length;
    expect(await h.commands.get("teamwork")?.execute({ sessionID: busy, prompt: { text: "build it" } })).toBeUndefined();
    expect(h.calls.length).toBe(before);
  });
});

describe("#1442 workflow session reuse", () => {
  const reuse = (h: ReturnType<typeof host>, runId: string, sessionID: string, caller: Caller) =>
    h.call("workflow_run", { runId, description: "reuse", script: JSON.stringify({ steps: [{ agent: { prompt: "hi", schema: { type: "object" }, opts: { sessionID } } }] }) }, caller);

  test("killed members and, without the coordinator, standing roles are refused", async () => {
    const h = host();
    const run = swarm();
    const dead = run.member("dead");
    markMemberKilled(run.runDir, "dead");
    const watch = run.member("watch", { role: "monitor", agent: "monitor" });
    const person = { agent: "build", sessionID: "ses_p" };
    expect(await reuse(h, run.runId, dead, person)).toContain("belongs to killed member dead");
    expect(await reuse(h, run.runId, watch, person)).toContain("watch is a standing-role member");
    expect(h.calls.filter((call) => call.startsWith("prompt"))).toEqual([]);
    await reuse(h, run.runId, watch, { agent: "coordinator", sessionID: "ses_c" });
    expect(h.calls).toContain(`prompt ${watch}`);
  });
});

describe("#1443 rotation", () => {
  test("when no successor starts, the old orchestrator keeps the run", async () => {
    for (const broken of ["create", "prompt"]) {
      let armed = false;
      const h = host((step) => armed && step === broken);
      const { runId, runDir } = await approvedRun(h);
      const old = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
      armed = true;
      expect(await h.call("rotate", { runId })).toStartWith("ERROR:");
      expect(h.calls).not.toContain(`interrupt ${old}`);
      expect(h.calls).not.toContain(`remove ${old}`);
      expect(loadTeamworkSessionMap(runDir)?.sessions[old]?.retired).toBe(false);
      expect(loadTeamworkProgress(runDir)).toMatchObject({ generation: 1, phase: "executing" });
      expect(loadTeamworkPlan(runDir)?.activeGeneration).toBe(1);
      armed = false;
      const rotated = await h.json("rotate", { runId });
      expect(rotated).toMatchObject({ generation: 2, retiredSessionID: old, phase: "executing" });
    }
  });

  test("every old orchestrator is retired, and only after the successor was prompted", async () => {
    const h = host();
    const { runId, runDir } = await approvedRun(h);
    const old: string[] = [];
    for (let i = 0; i < 2; i += 1) old.push(String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]));
    const next = String((await h.json("rotate", { runId }))["successorSessionID"]);
    const sessions = loadTeamworkSessionMap(runDir)?.sessions;
    expect(old.map((id) => sessions?.[id]?.retired)).toEqual([true, true]);
    expect(sessions?.[next]?.retired).toBe(false);
    for (const id of old) expect(h.calls.indexOf(`interrupt ${id}`)).toBeGreaterThan(h.calls.indexOf(`prompt ${next}`));
  });

  test("two rotations at once move one generation", async () => {
    const h = host();
    const { runId, runDir } = await approvedRun(h);
    await h.json("spawn", { runId, role: "orchestrator" });
    const answers = await Promise.all([h.call("rotate", { runId }), h.call("rotate", { runId })]);
    expect(answers.filter((text) => text.startsWith("ERROR:"))).toHaveLength(1);
    expect(loadTeamworkProgress(runDir)?.generation).toBe(2);
  });
});

describe("one orchestrator leads at a time", () => {
  const callerOf = (sessionID: string): Caller => ({ agent: "teamwork-orchestrator", sessionID });
  const explore = (h: ReturnType<typeof host>, runId: string, sessionID: string) => h.call("spawn", { runId, role: "explorer" }, callerOf(sessionID));

  test("the old one cannot add agents while its successor starts", async () => {
    let old = "";
    let during: Promise<string> | undefined;
    const h = host((step, id) => {
      if (step === "prompt" && old !== "" && during === undefined && id !== old) during = explore(h, runId, old);
      return false;
    });
    const { runId } = await approvedRun(h);
    old = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
    expect(await explore(h, runId, old)).not.toStartWith("ERROR:");
    during = undefined;
    await h.json("rotate", { runId });
    expect(await (during ?? "never asked")).toContain("generation 2 leads the run");
  });

  test("a successor that failed and could not be stopped never leads", async () => {
    let broken = false;
    const h = host((step) => broken && (step === "prompt" || step === "interrupt"));
    const { runId, runDir } = await approvedRun(h);
    const old = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
    broken = true;
    expect(await h.call("rotate", { runId })).toStartWith("ERROR:");
    broken = false;
    const failed = h.calls.filter((call) => call.startsWith("create ")).at(-1)?.slice("create ".length) ?? "";
    expect(failed).not.toBe(old);
    expect(loadTeamworkSessionMap(runDir)?.sessions[failed]?.retired).toBe(true);
    expect(await explore(h, runId, failed)).toContain("retired");
    expect(await explore(h, runId, old)).not.toStartWith("ERROR:");
  });

  test("an old one that could not be retired is named, and has no rights left", async () => {
    let old = "";
    let locked = false;
    const h = host((step, id) => {
      // The board lock is held from the moment the old session is stopped.
      if (locked && step === "interrupt" && id === old) mkdirSync(lock, { recursive: true });
      return false;
    });
    const { runId, runDir } = await approvedRun(h);
    const lock = join(runDir, "board.jsonl.lock");
    old = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
    locked = true;
    setBoardLockWaitDeadlineForTest(200);
    const rotated = await h.json("rotate", { runId }).finally(() => setBoardLockWaitDeadlineForTest(null));
    rmSync(lock, { recursive: true, force: true });
    expect(rotated).toMatchObject({ generation: 2, retiredSessionID: null });
    expect(String(rotated["warning"])).toContain(old);
    expect(await explore(h, runId, old)).toContain("generation 2 leads the run");
  });
});

describe("#1443 workers and their files", () => {
  const two = [track("a", ["src/a.ts"]), track("b", ["src/b.ts"])];
  const spawn = (h: ReturnType<typeof host>, runId: string, trackId: string, extra: Json = {}) => h.call("spawn", { runId, role: "implementer", trackId, ...extra });
  const replan = (h: ReturnType<typeof host>, runId: string, workstreams: Json[]) =>
    h.json("plan", { runId, plan: { milestones: [{ id: "m1", title: "one" }], workstreams } });

  test("a refused replacement costs no worker", async () => {
    const h = host();
    const { runId } = await approvedRun(h, two);
    const first = String(JSON.parse(await spawn(h, runId, "a"))["sessionID"]);
    await spawn(h, runId, "b");
    await replan(h, runId, [track("a", ["src"])]);
    expect(await spawn(h, runId, "a")).toContain("exclusive ownership conflict");
    expect(h.calls).not.toContain(`interrupt ${first}`);
  });

  test("a worker that cannot be stopped is not replaced", async () => {
    let stuck = "";
    const h = host((step, id) => step === "wait" && id === stuck);
    const { runId, runDir } = await approvedRun(h);
    stuck = String(JSON.parse(await spawn(h, runId, "t1"))["sessionID"]);
    expect(await spawn(h, runId, "t1")).toContain("cannot stop the earlier worker");
    expect(loadTeamworkSessionMap(runDir)?.sessions[stuck]?.retired).toBe(false);
    stuck = "";
    expect(JSON.parse(await spawn(h, runId, "t1"))).toMatchObject({ role: "implementer" });
  });

  test("files kept by a failed spawn are freed once its session can be stopped", async () => {
    let broken = true;
    const h = host((step) => broken && (step === "prompt" || step === "interrupt"));
    const { runId } = await approvedRun(h);
    expect(await spawn(h, runId, "t1")).toContain("ownership retained");
    expect(await spawn(h, runId, "t1")).toContain("pending worker spawn");
    broken = false;
    expect(JSON.parse(await spawn(h, runId, "t1"))).toMatchObject({ role: "implementer" });
  });

  test("inactive tracks, other roles' tracks and old generations are refused", async () => {
    const h = host();
    const { runId } = await approvedRun(h, [track("off", ["src"], { active: false }), track("t1", ["src/a.ts"]), track("tests", ["tests"], { role: "test_writer" })]);
    expect(await spawn(h, runId, "off")).toContain("not active");
    expect(await spawn(h, runId, "tests")).toContain("belongs to a test_writer");
    expect(await spawn(h, runId, "t1", { generation: 7 })).toContain("current one (1)");
  });

  test("a worker whose state is unclear counts as busy", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    const first = String(JSON.parse(await spawn(h, runId, "t1"))["sessionID"]);
    h.times.set(first, { busy: "2027-01-01", idle: "2027-01-01" });
    expect(await spawn(h, runId, "t1")).toContain("busy or not confirmed idle");
    h.times.set(first, { busy: Number.NaN, idle: 5 });
    expect(JSON.parse(await spawn(h, runId, "t1"))).toMatchObject({ role: "implementer" });
  });

  test("a route with a preflight starts no work before the dependency report", async () => {
    const h = host();
    const { runId } = await approvedRun(h, [track("t1", ["docs/a.md"])], { route: "document" });
    expect(await spawn(h, runId, "t1")).toContain("spawn role dependency");
    for (const role of ["spec_miner", "spec_reviewer", "reviewer", "victory_auditor"])
      expect(await h.call("spawn", { runId, role })).toContain("spawn role dependency");
    const sessionID = String((await h.json("spawn", { runId, role: "dependency" }))["sessionID"]);
    await h.json("gate", { runId, gate: "dependency", verdict: "PASS", evidence: "nothing needed" }, { agent: "teamwork-dependency", sessionID });
    expect(JSON.parse(await spawn(h, runId, "t1"))).toMatchObject({ role: "implementer" });
  });
});

describe("#1443 interview and Sentinel", () => {
  test("one shortcut answer leaves the others alone, and undefined means not given", async () => {
    const h = host();
    const { runId, runDir } = await draftedRun(h, { shortcuts: { copyOssCore: true, prebuiltCoreLibraries: true, externalDelegation: true, readTestSource: true } });
    expect(loadTeamworkRequest(runDir)?.integrityMode).toBe("benchmark");
    await h.json("interview", { runId, shortcuts: { copyOssCore: true }, objectives: undefined });
    expect(loadTeamworkRequest(runDir)?.integrityMode).toBe("benchmark");
    await h.json("interview", { runId, shortcuts: { copyOssCore: false } });
    expect(loadTeamworkRequest(runDir)?.shortcuts).toEqual({ copyOssCore: false, prebuiltCoreLibraries: true, externalDelegation: true, readTestSource: true });
  });

  test("a Sentinel session that cannot be prompted does not stay behind", async () => {
    const h = host((step) => step === "prompt");
    const answer = await h.commands.get("teamwork")?.execute({ prompt: { text: "build it" } });
    expect(answer).toMatchObject({ ok: false, sentinelSessionID: null });
    const created = h.calls.find((call) => call.startsWith("create"))?.split(" ")[1] ?? "";
    expect(h.calls).toContain(`remove ${created}`);
    expect(loadTeamworkSessionMap(String(answer?.["runDir"]))?.sessions[created]?.retired).toBe(true);
  });
});
