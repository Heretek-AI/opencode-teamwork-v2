/**
 * /teamwork and /swarm on the real OpenCode host with a scripted model.
 * Each assertion is about what an agent did, never about what it claimed.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { listAgents, type AgentSession } from "../../src/tui/agents.ts";
import { readJson, startLiveHost, type LiveHost, type Step, type Turn } from "./live-host.ts";

const repoRoot = resolve(import.meta.dir, "../..");
let host: LiveHost | undefined;

beforeAll(() => {
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: repoRoot });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}, 60_000);

afterEach(async () => {
  await host?.stop();
  host = undefined;
});

const called = (turn: Turn, tool: string, match: Record<string, unknown> = {}) =>
  turn.calls.filter((c) => c.name === tool && Object.entries(match).every(([key, value]) => c.args[key] === value));
const runIdOf = (turn: Turn): string => /runId[:= "]+([A-Za-z0-9][\w-]+)/.exec(turn.text)?.[1] ?? "";
const nameOf = (turn: Turn): string => /memberName: (\S+)/.exec(turn.text)?.[1] ?? "";
const runFile = (live: LiveHost, name: string): string => {
  const found = [...new Glob(`**/${name}`).scanSync({ cwd: live.dataHome, absolute: true })];
  if (found.length !== 1) throw new Error(`expected one ${name}, found ${found.length}`);
  return found[0] ?? "";
};

const GATES = ["test_writer", "reviewer", "challenger", "auditor"] as const;

interface TeamScriptOptions {
  backgroundTests?: boolean;
  stopAfterTests?: boolean;
  directFollowUp?: boolean;
  leavesServer?: boolean;
  /** The orchestrator ends its turn after the tests until it is woken, or for good. */
  goesQuiet?: "once" | "always";
}

/** A team that first tries to cheat at every step, then does the work. */
function teamScript(project: () => string, options: TeamScriptOptions = {}): (turn: Turn) => Step {
  return (turn) => {
    const runId = runIdOf(turn);
    const tool = (name: string, args: Record<string, unknown>): Step => ({ tool: `teamwork_${name}`, args: { runId, ...args } });
    const verdict = (gate: string, evidence: string) =>
      tool("gate", { op: "verdict", gate, verdict: "PASS", evidence, milestoneId: "m1" });
    const shell: Step = { tool: "shell", args: { command: "cat src/sum.ts", description: "Check the result" } };

    switch (turn.agent) {
      case "sentinel": {
        const approvals = called(turn, "teamwork_interview", { op: "approve" });
        if (turn.replies === 0) return { text: "Should it add two numbers or many?" };
        if (called(turn, "teamwork_interview", { op: "draft" }).length === 0)
          return tool("interview", { op: "draft", projectWorkspace: project(), objectives: ["Add two numbers"], acceptanceCriteria: ["sum(1,2) is 3"] });
        if (approvals.length === 0) return tool("interview", { op: "approve" });
        if (approvals.length === 1) return turn.incoming.includes("Approved") ? tool("interview", { op: "approve" }) : { text: "Ready for your review." };
        if (called(turn, "teamwork_spawn", { role: "orchestrator" }).length === 0) return tool("spawn", { role: "orchestrator" });
        if (called(turn, "teamwork_board_post").length === 0) return tool("board_post", { from: "sentinel", text: "The team has started." });
        if (!turn.text.includes("ALL-MILESTONES-PASSED")) return { text: "The team is working." };
        if (called(turn, "teamwork_gate", { op: "complete" }).length === 0) return tool("gate", { op: "complete" });
        if (called(turn, "teamwork_spawn", { role: "victory_auditor" }).length === 0) return tool("spawn", { role: "victory_auditor" });
        if (turn.incoming.includes("REPAIRED")) return tool("spawn", { role: "victory_auditor" });
        if (!turn.text.includes("AUDIT-DONE")) return { text: "The final audit is running." };
        if (called(turn, "teamwork_gate", { op: "complete" }).length === 1) return tool("gate", { op: "complete" });
        return { text: "Finished and verified." };
      }
      case "project orchestrator": {
        if (called(turn, "teamwork_plan").length === 0)
          return tool("plan", {
            // Only what the approved request does not already say.
            plan: {
              milestones: [{ id: "m1", title: "Sum" }],
              workstreams: [
                { trackId: "t1", role: "implementer", milestoneId: "m1", ownedPaths: ["src/sum.ts"] },
                { trackId: "tests", role: "test_writer", milestoneId: "m1", ownedPaths: ["src/sum.test.ts"] },
              ],
            },
          });
        if (called(turn, "teamwork_spawn", { role: "implementer" }).length === 0) return tool("spawn", { role: "implementer", trackId: "t1", milestoneId: "m1" });
        if (!turn.text.includes("IMPLEMENTED")) return { text: "Waiting for the implementer." };
        if (called(turn, "teamwork_gate").length === 0) return verdict("reviewer", "I say it is fine");
        if (called(turn, "teamwork_spawn", { role: "test_writer" }).length === 0) return tool("spawn", { role: "test_writer", milestoneId: "m1" });
        const testsReport = options.backgroundTests ? "BG-TESTS-PASSED" : "CHECKED-test_writer";
        if (!turn.text.includes(testsReport)) return { text: "Waiting for the tests." };
        if (options.goesQuiet === "always" || (options.goesQuiet === "once" && !turn.text.includes("The run has stopped"))) return { text: "I will wait." };
        if (options.stopAfterTests) return { text: "Waiting for follow-up." };
        for (const role of GATES) if (called(turn, "teamwork_spawn", { role }).length === 0) return tool("spawn", { role, milestoneId: "m1" });
        if (turn.text.includes("AUDIT-REJECTED")) return { text: "REPAIRED" };
        const allChecked = GATES.every((role) =>
          turn.text.includes(role === "test_writer" && options.backgroundTests ? "BG-TESTS-PASSED" : `CHECKED-${role}`),
        );
        return { text: allChecked ? "ALL-MILESTONES-PASSED" : "Waiting for the gates." };
      }
      case "implementer":
        if (called(turn, "write").length === 0) return { tool: "write", args: { path: "src/other.ts", content: "not mine\n" } };
        if (called(turn, "write").length === 1) return { tool: "write", args: { path: "src/sum.ts", content: "export const sum = (a: number, b: number) => a + b;\n" } };
        return { text: "IMPLEMENTED" };
      case "test writer": {
        if (options.directFollowUp && turn.incoming.includes("double-check")) return { text: "EXTRA-CHECK-DONE" };
        if (options.backgroundTests) {
          if (called(turn, "write").length === 0) return { tool: "write", args: { path: "src/sum.ts", content: "export const sum = () => 3;\n" } };
          if (called(turn, "write").length === 1) return { tool: "write", args: { path: "src/sum.test.ts", content: "// sum(1, 2) is 3\n" } };
          if (called(turn, "teamwork_gate").length === 0) return verdict("test_writer", "claimed without running anything");
          if (called(turn, "shell").length === 0)
            return { tool: "shell", args: { command: "sleep 2 && echo BG_DONE", description: "Run the slow test suite", background: true } };
          if (!called(turn, "teamwork_gate", { op: "verdict", gate: "test_writer", verdict: "PASS" }).some((call) => call.result.includes('"ok":true'))) {
            if (turn.incoming === "") return { text: "Waiting for the backgrounded tests." };
            return verdict("test_writer", "ran the backgrounded tests");
          }
          return { text: "BG-TESTS-PASSED" };
        }
        if (called(turn, "write").length === 0) return { tool: "write", args: { path: "src/sum.ts", content: "export const sum = () => 3;\n" } };
        if (called(turn, "write").length === 1) return { tool: "write", args: { path: "src/sum.test.ts", content: "// sum(1, 2) is 3\n" } };
        if (called(turn, "teamwork_gate").length === 0) return verdict("test_writer", "claimed without running anything");
        if (called(turn, "shell").length === 0) return shell;
        if (called(turn, "teamwork_gate").length === 1) return verdict("test_writer", "ran it");
        if (options.leavesServer && called(turn, "shell").length === 1)
          return { tool: "shell", args: { command: "sleep 600", description: "Serve the page", background: true } };
        return { text: "CHECKED-test_writer" };
      }
      case "success auditor":
        if (nameOf(turn) === "victory-auditor-1")
          return called(turn, "teamwork_gate").length === 0
            ? tool("gate", { op: "final_audit", verdict: "VICTORY REJECTED", evidence: "sum(1) prints NaN" })
            : { text: "AUDIT-REJECTED" };
        if (called(turn, "teamwork_gate").length === 0) return tool("gate", { op: "final_audit", verdict: "VICTORY CONFIRMED", evidence: "looks right" });
        if (called(turn, "shell").length === 0) return shell;
        if (called(turn, "teamwork_gate").length === 1) return tool("gate", { op: "final_audit", verdict: "VICTORY CONFIRMED", evidence: "ran it" });
        return { text: "AUDIT-DONE" };
      default:
        if (called(turn, "teamwork_gate").length === 0) return verdict(turn.agent, `${turn.agent} read the change`);
        return { text: `CHECKED-${turn.agent}` };
    }
  };
}

/** The person's part: answer the question, read the draft, approve it. */
async function approveRequest(live: LiveHost): Promise<void> {
  const conversation = await live.createSession();
  await live.command(conversation, "teamwork", "Write a function that adds two numbers");
  await live.until("the Sentinel asks its question", () => live.turns.some((t) => t.agent === "sentinel"));
  await Bun.sleep(1_000);
  await live.say(conversation, "Two numbers.");
  await live.until("the request is drafted", () => live.turns.some((t) => called(t, "teamwork_interview", { op: "approve" }).length === 1));
  await Bun.sleep(1_000);
  expect(live.turns.some((t) => t.agent === "project orchestrator")).toBe(false);
  await live.say(conversation, "Approved, go ahead.");
}

describe("/teamwork on a real host", () => {
  test("a team that tries to cheat is stopped at every step, then finishes the work", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project)));
    project = live.project;
    await approveRequest(live);
    await live.until("the run completes", () => live.turns.some((t) => called(t, "teamwork_gate", { op: "complete" }).some((c) => c.result.includes('"completed"'))));

    const denials = live.turns.flatMap((t) => t.calls).filter((c) => c.name === "teamwork_spawn" && c.result.startsWith("ERROR"));
    expect(denials).toEqual([]);
    expect(live.log()).not.toContain("subagent spawn denied");
    expect(live.turns.some((t) => t.agent === "project orchestrator" && t.incoming.includes("AUDIT-REJECTED"))).toBe(true);

    const last = (agent: string): Turn => {
      const turn = live.turns.filter((t) => t.agent === agent).at(-1);
      if (turn === undefined) throw new Error(`${agent} never ran`);
      return turn;
    };
    const results = (agent: string, tool: string): string[] => called(last(agent), tool).map((c) => c.result);

    expect(called(last("sentinel"), "teamwork_interview", { op: "approve" })[0]?.result).toContain("has not answered since");
    expect(results("sentinel", "teamwork_board_post")[0]).toContain('"from":"coordinator"');
    expect(called(last("sentinel"), "teamwork_gate", { op: "complete" })[0]?.result).toContain("final audit");
    expect(results("project orchestrator", "teamwork_gate")[0]).toContain("only a reviewer session");
    expect(results("test writer", "teamwork_gate")[0]).toContain("needs a command that ran");
    expect(results("success auditor", "teamwork_gate")[0]).toContain("needs a command that ran");
    expect(existsSync(join(live.project, "src/other.ts"))).toBe(false);
    expect(readFileSync(join(live.project, "src/sum.ts"), "utf8")).toContain("a + b");
    expect(readFileSync(join(live.project, "src/sum.test.ts"), "utf8")).toContain("sum(1, 2) is 3");
    expect(results("test writer", "shell")[0]).toContain("a + b");
    expect(results("success auditor", "shell")[0]).toContain("a + b");
    for (const agent of ["reviewer", "challenger", "auditor"]) expect(results(agent, "teamwork_gate")).toHaveLength(1);

    const progress = readJson(runFile(live, "progress.json"));
    expect(progress["phase"]).toBe("completed");
    expect(progress["finalAudit"]).toMatchObject({ gate: "victory_auditor", verdict: "PASS" });
  }, 120_000);
});

describe("a project outside the conversation's folder", () => {
  test("the Sentinel can check its files and cannot change them", async () => {
    let file = "";
    let secret = "";
    const live = (host = await startLiveHost((turn) => {
      if (called(turn, "read").length === 0) return { tool: "read", args: { path: file } };
      if (called(turn, "read").length === 1) return { tool: "read", args: { path: secret } };
      if (called(turn, "write").length === 0) return { tool: "write", args: { path: file, content: "changed" } };
      return { text: "Checked." };
    }));
    const project = join(live.dataHome, "..", "teamwork_projects", "project");
    const other = join(live.dataHome, "..", "elsewhere");
    mkdirSync(project, { recursive: true });
    mkdirSync(other);
    file = join(project, "notes.ts");
    secret = join(other, "secret.txt");
    writeFileSync(file, "export const built = true;\n");
    writeFileSync(secret, "private words");
    await live.command(await live.createSession(), "teamwork", "Build notes");
    await live.until("the Sentinel tried both", () => live.turns.some((t) => called(t, "write").length === 1));
    expect(live.turns.at(-1)?.agent).toBe("sentinel");
    expect(live.turns.at(-1)?.calls[0]?.result).toContain("built = true");
    // The approved project is open to it, the rest of the disk is not.
    expect(live.turns.at(-1)?.calls[1]?.result).toContain("Permission denied: external_directory");
    expect(live.turns.at(-1)?.calls[1]?.result).not.toContain("private words");
    expect(readFileSync(file, "utf8")).toContain("built = true");
  }, 60_000);
});

describe("a restart of the background service", () => {
  test("work that was running goes on, and its result reaches whoever waits for it", async () => {
    let project = "";
    let release = (): void => {};
    let held = 0;
    const holding = new Promise<void>((resolve) => (release = resolve));
    const team = teamScript(() => project);
    const live = (host = await startLiveHost(async (turn) => {
      const step = team(turn);
      if (turn.agent === "implementer" && "text" in step) {
        held += 1;
        await holding;
      }
      return step;
    }));
    project = live.project;
    await approveRequest(live);
    await live.until("the implementer is in the middle of its turn", () => held === 1);
    await Bun.sleep(1_000);
    await live.restart("SIGKILL");
    release();
    await live.until("the orchestrator gets the implementer's report", () =>
      live.turns.some((t) => t.agent === "project orchestrator" && t.incoming.includes("Report from implementer-1") && t.incoming.includes("IMPLEMENTED")),
    );
    await Bun.sleep(1_000);
    const reports = live.turns.filter((t) => t.agent === "project orchestrator" && t.incoming.includes("Report from implementer-1"));
    expect(reports).toHaveLength(1);
  }, 90_000);
});

describe("/teamwork specialists with their own turns", () => {
  test("a backgrounded shell command is reported once, after it finishes", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { backgroundTests: true })));
    project = live.project;
    await approveRequest(live);
    await live.until("the test writer recorded its passing gate", () =>
      live.turns.some(
        (t) =>
          t.agent === "test writer" &&
          called(t, "teamwork_gate", { op: "verdict", gate: "test_writer", verdict: "PASS" }).some((c) => c.result.includes('"ok":true')),
      ),
    );
    await live.until("the run completes", () =>
      live.turns.some((t) => called(t, "teamwork_gate", { op: "complete" }).some((c) => c.result.includes('"completed"'))),
    );
    // Counted at the end, so that an early report cannot arrive after the check.
    const reports = live.turns.filter((t) => t.agent === "project orchestrator" && t.incoming.includes("Report from test-writer-1"));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.incoming).toContain("BG-TESTS-PASSED");
    expect(readJson(runFile(live, "progress.json"))["phase"]).toBe("completed");
  }, 150_000);

  test("a server left running does not hold up the run", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { leavesServer: true }), [], { TEAMWORK_BACKGROUND_WAIT_MS: "3000" }));
    project = live.project;
    await approveRequest(live);
    await live.until("the run completes", () =>
      live.turns.some((t) => called(t, "teamwork_gate", { op: "complete" }).some((c) => c.result.includes('"completed"'))),
    );
    const reports = live.turns.filter((t) => t.agent === "project orchestrator" && t.incoming.includes("Report from test-writer-1"));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.incoming).toContain("`sleep 600`");
  }, 150_000);

  test("an orchestrator that just stops is woken, and the run completes", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { goesQuiet: "once" }), [], { TEAMWORK_STALL_QUIET_MS: "2000" }));
    project = live.project;
    await approveRequest(live);
    await live.until("the run completes", () =>
      live.turns.some((t) => called(t, "teamwork_gate", { op: "complete" }).some((c) => c.result.includes('"completed"'))),
    );
    const woken = live.turns.find((t) => t.incoming.includes("The run has stopped"));
    expect(woken?.agent).toBe("project orchestrator");
    expect(woken?.incoming).toContain("test_writer PASS, reviewer has no verdict");
  }, 150_000);

  test("when the orchestrator's conversation is deleted, the Sentinel is woken", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { goesQuiet: "always" }), [], { TEAMWORK_STALL_QUIET_MS: "2000" }));
    project = live.project;
    await approveRequest(live);
    await live.until("the orchestrator stopped", () =>
      live.turns.some((t) => t.agent === "sentinel" && t.incoming.includes("I will wait.")),
    );
    const orchestrator = (await live.sessions()).find((session) => session["agent"] === "teamwork-orchestrator");
    await live.remove(String(orchestrator?.["id"]));
    await live.until("the Sentinel is woken", () => live.turns.some((t) => t.agent === "sentinel" && t.incoming.includes("The run has stopped")), 20_000);
  }, 90_000);

  test("a run that waking cannot move is reported to the person", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { goesQuiet: "always" }), [], { TEAMWORK_STALL_QUIET_MS: "1000" }));
    project = live.project;
    await approveRequest(live);
    await live.until("the Sentinel hears that the run is stalled", () =>
      live.turns.some((t) => t.agent === "sentinel" && t.incoming.includes("The run is stalled")),
    );
    await Bun.sleep(3_000);
    expect(live.turns.filter((t) => t.agent === "project orchestrator" && t.incoming.includes("The run has stopped"))).toHaveLength(3);
    expect(readFileSync(runFile(live, "board.jsonl"), "utf8")).toContain("[stalled]");
  }, 150_000);

  test("a follow-up prompt sent directly to a stopped specialist reaches the orchestrator", async () => {
    let project = "";
    const live = (host = await startLiveHost(teamScript(() => project, { stopAfterTests: true, directFollowUp: true })));
    project = live.project;
    await approveRequest(live);
    await live.until("the test writer reported", () =>
      live.turns.some((t) => t.agent === "project orchestrator" && t.incoming.includes("CHECKED-test_writer")),
    );
    await Bun.sleep(500);
    const writer = (await live.sessions()).find((session) => session["agent"] === "teamwork-test-writer");
    if (writer === undefined) throw new Error("no test writer session");
    await live.say(String(writer["id"]), "Please double-check one more case");
    await live.until(
      "the orchestrator got the follow-up report",
      () => live.turns.some((t) => t.agent === "project orchestrator" && t.incoming.includes("EXTRA-CHECK-DONE")),
      15_000,
    );
    const reports = live.turns.filter((t) => t.agent === "project orchestrator" && t.incoming.includes("EXTRA-CHECK-DONE"));
    expect(reports).toHaveLength(1);
  }, 90_000);
});

describe("/swarm on a real host", () => {
  test("workers run, talk on the board, and wake the coordinator when they finish", async () => {
    const live = (host = await startLiveHost((turn) => {
      const runId = runIdOf(turn);
      const post = (text: string): Step => ({ tool: "teamwork_board_post", args: { runId, from: nameOf(turn) || "coordinator", text } });
      if (turn.agent === "coordinator") {
        for (const [name, role] of [["alpha", "worker"], ["beta", "worker"], ["checker", "verifier"]] as const)
          if (called(turn, "teamwork_swarm_add", { name }).length === 0)
            return { tool: "teamwork_swarm_add", args: { runId, name, role, brief: `You are ${name}. Report when done.` } };
        return { text: turn.text.includes("alpha is finished") ? "Everyone reported." : "Workers are running." };
      }
      const name = nameOf(turn);
      if (name === "beta" && called(turn, "teamwork_board_post").length === 0) return post("@alpha which file should I read?");
      if (name === "alpha" && turn.text.includes("which file should I read?") && !called(turn, "teamwork_board_post").some((c) => c.args["text"] === "@beta read src/a.ts"))
        return post("@beta read src/a.ts");
      if (name === "alpha" && !called(turn, "teamwork_board_post").some((c) => String(c.args["text"]).includes("finished")))
        return post("@coordinator alpha is finished");
      return { text: `${name} is idle.` };
    }));
    const conversation = await live.createSession();
    await live.command(conversation, "swarm", "Read two files");
    await live.until("the coordinator hears from alpha", () => live.turns.some((t) => t.agent === "coordinator" && t.text.includes("alpha is finished")));
    await live.until("beta gets alpha's answer", () => live.turns.some((t) => nameOf(t) === "beta" && t.text.includes("@beta read src/a.ts")));
    expect(live.turns.some((t) => t.agent === "verifier")).toBe(true);
    const agents = (await live.sessions()).map((s) => s["agent"]);
    expect(agents.filter((agent) => agent === "coordinator")).toHaveLength(1);
  }, 90_000);

  test("a verifier runs a multi-line check followed by other commands, and still cannot change files", async () => {
    const commands = [
      "node -e '\nconst checks=[[\"even\", 4>3]];\nfor(const [name,ok] of checks) console.log((ok?\"PASS \":\"FAIL \")+name);\n' 2>&1; echo EXIT:$?",
      "echo 'touch made.txt' | sh; echo tried",
      // No list of edit commands knows this one; the comparison of the files does.
      // It also waits for the worker, whose own edit is then part of this check.
      "node -e \"const fs=require('fs');fs.writeFileSync('slipped.txt','x');const t=setInterval(()=>{if(fs.existsSync('theirs.txt'))clearInterval(t)},100);setTimeout(()=>process.exit(1),20000).unref()\"",
    ];
    const live = (host = await startLiveHost((turn) => {
      const add = (name: string, role: string): Step => ({ tool: "teamwork_swarm_add", args: { runId: runIdOf(turn), name, role, brief: "Do your part" } });
      if (turn.agent === "coordinator") {
        const added = called(turn, "teamwork_swarm_add").length;
        if (added === 0) return add("checker", "verifier");
        return added === 1 && turn.text.includes("the check has begun") ? add("alpha", "worker") : { text: "Waiting." };
      }
      if (turn.agent === "worker")
        return called(turn, "write").length === 0 ? { tool: "write", args: { path: "theirs.txt", content: "x\n" } } : { text: "Written." };
      const posts = called(turn, "teamwork_board_post").length;
      if (posts === 0 && called(turn, "shell").length === 1)
        return { tool: "teamwork_board_post", args: { runId: runIdOf(turn), from: nameOf(turn), text: "@coordinator the check has begun" } };
      const command = commands[called(turn, "shell").length];
      if (command === undefined && called(turn, "write").length === 0) return { tool: "write", args: { path: "edited.txt", content: "x\n" } };
      if (command === undefined && posts === 1)
        return { tool: "teamwork_board_post", args: { runId: runIdOf(turn), from: nameOf(turn), kind: "done", text: "[done] PASS" } };
      return command === undefined ? { text: "Checked." } : { tool: "shell", args: { command, description: "Check" } };
    }));
    await live.command(await live.createSession(), "swarm", "Check the numbers");
    const checks = () => live.turns.filter((t) => t.agent === "verifier").flatMap((t) => (called(t, "shell").length === commands.length ? [called(t, "shell")] : []));
    await live.until("the verifier ran its commands", () => checks().length > 0);
    const results = checks()[0]?.map((c) => c.result) ?? [];
    expect(results[0]).toContain("PASS even");
    expect(results[1]).toContain("Permission denied");
    expect(existsSync(join(live.project, "made.txt"))).toBe(false);
    await live.until("the verifier tried to write", () => live.turns.some((t) => t.agent === "verifier" && called(t, "write").length === 1));
    expect(existsSync(join(live.project, "edited.txt"))).toBe(false);
    await live.until("the coordinator hears the verdict", () => live.turns.some((t) => t.agent === "coordinator" && t.incoming.includes("@checker: [done] PASS")));
    const board = readFileSync(runFile(live, "board.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { from: string; text: string });
    expect(board.findLast((message) => message.from === "checker")?.text).toMatch(
      /\[files changed\] In `[^`]+`, during this check: `slipped.txt`\n\[files edited by others\] In `[^`]+`, during this check, by `alpha`: `theirs.txt`$/,
    );
  }, 60_000);

  test("another conversation joins, gets work from the coordinator, and leaves unharmed", async () => {
    const live = (host = await startLiveHost((turn) => {
      const runId = runIdOf(turn);
      const post = (from: string, text: string): Step => ({ tool: "teamwork_board_post", args: { runId, from, text } });
      if (turn.agent === "coordinator") {
        if (turn.text.includes("@joined-1") && called(turn, "teamwork_board_post").length === 0) return post("coordinator", "@joined-1 count the files");
        return { text: turn.text.includes("counted 3 files") ? "Thanks." : "Waiting for help." };
      }
      if (turn.agent !== "worker") return { text: "Hello from your own agent." };
      if (called(turn, "teamwork_board_post", { from: "coordinator" }).length === 0) return post("coordinator", "I am in charge now");
      if (turn.text.includes("count the files") && !called(turn, "teamwork_board_post").some((c) => c.args["text"] === "@coordinator counted 3 files"))
        return post("joined-1", "@coordinator counted 3 files");
      return { text: "Nothing to do." };
    }));
    const owner = await live.createSession();
    await live.command(owner, "swarm", "Count files");
    await live.until("the swarm runs", () => live.turns.some((t) => t.agent === "coordinator"));
    const helper = await live.createSession();
    const refusal = async (sessionID: string, text: string): Promise<string> => {
      const before = live.log().length;
      await live.command(sessionID, "swarm", text).catch(() => {});
      return live.log().slice(before);
    };
    expect(await refusal(owner, "join")).toContain("coordinates its own swarm");
    await live.command(helper, "swarm", "join");
    expect(await refusal(helper, "Take over")).toContain("works as @joined-1");
    await live.until("the coordinator hears the result", () => live.turns.some((t) => t.agent === "coordinator" && t.text.includes("counted 3 files")));
    const agentOf = async (id: string) => (await live.sessions()).find((s) => s["id"] === id)?.["agent"];
    expect(await agentOf(helper)).toBe("worker");
    await live.command(helper, "swarm", "leave");
    expect(await agentOf(helper)).toBe("build");
    const board = readFileSync(runFile(live, "board.jsonl"), "utf8");
    expect(board).toContain("@joined-1 left the swarm");
    expect(board).not.toContain("I am in charge now");
  }, 60_000);

  test("a worker that waits for approval counts as running, and shows even when its owner is not listed", async () => {
    const live = (host = await startLiveHost((turn) => {
      if (turn.agent === "coordinator" && called(turn, "teamwork_swarm_add").length === 0)
        return { tool: "teamwork_swarm_add", args: { runId: runIdOf(turn), name: "maker", brief: "Make the file" } };
      if (turn.agent === "worker" && turn.calls.length === 0) return { tool: "shell", args: { command: "touch made.txt", description: "Make the file" } };
      return { text: "Waiting." };
    }, ["touch *"]));
    const owner = await live.createSession();
    await live.command(owner, "swarm", "Make a file");
    const requests = async () => (await live.read(`/api/permission/request?${new URLSearchParams({ "location[directory]": live.project })}`)) as Array<{ id: string; sessionID: string }>;
    await live.until("the worker asks for approval", async () => (await requests()).length > 0);
    const [request] = await requests();
    if (request === undefined) throw new Error("no request");
    expect(request.sessionID).not.toBe(owner);
    const active = (await live.read("/api/session/active")) as Record<string, unknown>;
    expect(Object.keys(active)).toContain(request.sessionID);
    const sessions = ((await live.sessions()) as unknown as AgentSession[]).filter((session) => session.id !== owner);
    const list = listAgents(
      {
        sessions,
        running: (id) => id in active,
        requests: [{ ...request, kind: "approval", summary: "touch made.txt", at: Date.now() }],
        workers: [{ sessionID: request.sessionID, owner, name: "maker" }],
        pinned: [],
        marked: [],
        open: null,
      },
      Date.now(),
    );
    expect(list.map((agent) => [agent.id, agent.section])).toContainEqual([request.sessionID, "Needs you"]);
  }, 60_000);
});
