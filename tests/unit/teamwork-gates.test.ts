import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/plugin/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-gates-new-")));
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
  prompts: string[];
}

function makeHost() {
  const sessions = new Map<string, SessionInfo>();
  const tools = new Map<string, ToolDefinition>();
  /** Sessions whose transcript shows a finished shell command. */
  const shellSessions = new Set<string>();
  const ctx: Record<string, unknown> = {
    location: { directory: projectDir },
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
      create: async (args: unknown) => {
        const record = args as { agent?: string };
        const id = `ses_gate_${randomUUID()}`;
        sessions.set(id, { id, agent: String(record.agent ?? ""), prompts: [] });
        return { id };
      },
      prompt: async (args: unknown) => {
        const record = args as { sessionID?: string; text?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.prompts.push(String(record.text ?? ""));
        return { id: "msg" };
      },
      context: async (args: unknown) => {
        const ran = shellSessions.has(String((args as { sessionID?: string }).sessionID));
        return [
          { role: "assistant", content: "PRODUCER_TRANSCRIPT_SHOULD_NOT_LEAK" },
          ...(ran ? [{ type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed" } }] }] : []),
        ];
      },
      remove: async () => ({ ok: true }),
      interrupt: async () => ({ interrupted: true }),
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools, sessions, shellSessions };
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
  integrityMode: string;
  milestones?: string[];
}): Record<string, unknown> {
  const milestones = input.milestones ?? ["m1"];
  return {
    version: 1,
    runId: input.runId,
    route: input.route ?? "general",
    executionPath: input.executionPath ?? "teamwork_orchestrator",
    integrityMode: input.integrityMode,
    goal: "gate run goal",
    workspace,
    milestones: milestones.map((id, index) => ({
      id, title: `Milestone ${id}`, description: "work", state: "pending", workerTracks: index === 0 ? ["t1"] : [], dependsOn: [],
    })),
    workstreams: [
      { trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m1", active: true },
    ],
    ownership: { t1: ["src/a.ts"] },
    dependencyGraph: Object.fromEntries(milestones.map((id) => [id, []])),
    activeGeneration: 1,
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

async function setupRun(
  host: ReturnType<typeof makeHost>,
  options: { shortcuts?: Record<string, boolean>; route?: string; integrityMode?: string; milestones?: string[] } = {},
) {
  const cleanup = plugin.setup(host.ctx as never);
  const start = host.tools.get("start");
  const interview = host.tools.get("interview");
  const plan = host.tools.get("plan");
  const gate = host.tools.get("gate");
  if (!start || !interview || !plan || !gate) throw new Error("missing teamwork tools");
  const started = parseJson(
    await start.execute(
      {
        goal: "gate run goal",
        projectWorkspace: workspace,
        acceptanceCriteria: ["gates pass with verbatim evidence"],
        ...(options.shortcuts === undefined ? {} : { shortcuts: options.shortcuts }),
        ...(options.route === undefined ? {} : { route: options.route }),
      },
      { agent: "build" },
    ),
  );
  const runId = String(started["runId"]);
  parseJson(await interview.execute({ runId, op: "approve" }, { agent: "build" }));
  const integrityMode = String(options.integrityMode ?? started["integrityMode"]);
  parseJson(
    await plan.execute(
      {
        runId,
        plan: planFor({
          runId,
          route: options.route ?? "general",
          executionPath: options.route === "document" ? "teamwork_document" : "teamwork_orchestrator",
          integrityMode,
          ...(options.milestones === undefined ? {} : { milestones: options.milestones }),
        }),
      },
      { agent: "build" },
    ),
  );
  return { cleanup, runId, gate };
}

/** Call context of a freshly spawned specialist, the only caller allowed to record its gate. */
async function specialist(host: ReturnType<typeof makeHost>, runId: string, role: string) {
  const spawn = host.tools.get("spawn");
  if (!spawn) throw new Error("missing spawn");
  const spawned = parseJson(
    await spawn.execute({ runId, role, ...(role === "orchestrator" ? {} : { milestoneId: "m1" }) }, { agent: "build" }),
  );
  const sessionID = String(spawned["sessionID"]);
  if (role === "test_writer" || role === "victory_auditor") host.shellSessions.add(sessionID);
  return { agent: String(spawned["agentId"]), sessionID };
}

describe("/teamwork adversarial verification gates and integrity modes", () => {
  test("all gate roles spawn with clean-context artifact prompts and mode-specific integrity guidance", async () => {
    const host = makeHost();
    const { cleanup, runId } = await setupRun(host, { shortcuts: { copyOssCore: true } });
    const spawn = host.tools.get("spawn");
    if (!spawn) throw new Error("missing spawn");
    const roles = [
      ["test_writer", "teamwork-test-writer"],
      ["reviewer", "teamwork-reviewer"],
      ["challenger", "teamwork-challenger"],
      ["critic", "teamwork-critic"],
      ["auditor", "teamwork-auditor"],
      ["victory_auditor", "teamwork-victory-auditor"],
    ] as const;
    for (const [role, agentId] of roles) {
      const spawned = parseJson(await spawn.execute({ runId, role, milestoneId: "m1" }, { agent: "build" }));
      const sessionID = String(spawned["sessionID"]);
      const session = host.sessions.get(sessionID);
      if (!session) throw new Error(`missing session for ${role}`);
      expect(session.agent).toBe(agentId);
      const prompt = session.prompts.at(-1) ?? "";
      expect(prompt).toContain("Integrity mode: demo");
      expect(prompt).toContain("The team must NOT:");
      expect(prompt).toContain("copying core logic");
      expect(prompt).toContain("Clean-context gate");
      expect(prompt).not.toContain("PRODUCER_TRANSCRIPT_SHOULD_NOT_LEAK");
      const readOnly = role !== "test_writer" && role !== "victory_auditor";
      expect(spawned["readOnly"]).toBe(readOnly);
      if (role === "auditor") {
        expect(prompt).toContain("Integrity mode demo:");
      }
    }
    cleanup();

    const modes = [
      ["development", {}, "fabricated"],
      ["demo", { copyOssCore: true }, "copying core"],
      ["benchmark", { copyOssCore: true, prebuiltCoreLibraries: true, externalDelegation: true, readTestSource: true }, "standard-library-only"],
    ] as const;
    for (const [mode, shortcuts, marker] of modes) {
      const modeHost = makeHost();
      const setup = await setupRun(modeHost, { shortcuts });
      const modeSpawn = modeHost.tools.get("spawn");
      if (!modeSpawn) throw new Error("missing spawn");
      const auditor = parseJson(
        await modeSpawn.execute({ runId: setup.runId, role: "auditor", milestoneId: "m1" }, { agent: "build" }),
      );
      const prompt = modeHost.sessions.get(String(auditor["sessionID"]))?.prompts.at(-1) ?? "";
      expect(prompt).toContain(`Integrity mode: ${mode}`);
      expect(prompt.toLowerCase()).toContain(marker.toLowerCase());
      setup.cleanup();
    }
  });

  test("a call with fields it does not take names all of them and the ones it takes", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host);
    const refusal = textOf(await gate.execute({ runId, op: "complete", gate: "victory_auditor", milestoneId: "m1", mode: "development" }, { agent: "build" }));
    expect(refusal).toContain("unexpected input field: gate, milestoneId, mode (this call takes runId, op)");
    cleanup();
  });

  test("gate failure blocks milestone advance; every General gate must pass and evidence is recorded", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host);
    const fail = parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "test_writer",
          verdict: "FAIL",
          evidence: "bun test -> 1 fail",
          milestoneId: "m1",
        },
        await specialist(host, runId, "test_writer"),
      ),
    );
    expect(fail["milestonePassed"]).toBe(false);
    expect(fail["phase"]).toBe("verifying");
    expect(
      textOf(await gate.execute({ runId, op: "final_audit", verdict: "PASS", evidence: "premature" }, await specialist(host, runId, "victory_auditor"))),
    ).toContain("all milestones passed");

    const firstPass = parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "test_writer",
          verdict: "PASS",
          evidence: "bun test -> 10 pass 0 fail",
          milestoneId: "m1",
        },
        await specialist(host, runId, "test_writer"),
      ),
    );
    expect(firstPass["milestonePassed"]).toBe(false);
    expect((firstPass["progress"] as { milestones: Record<string, { state: string }> }).milestones["m1"]?.state).toBe(
      "verifying",
    );
    const secondPass = parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "reviewer",
          verdict: "PASS",
          evidence: "reviewer verdict PASS on owned diff",
          milestoneId: "m1",
        },
        await specialist(host, runId, "reviewer"),
      ),
    );
    expect(secondPass["milestonePassed"]).toBe(false);
    const pass = async (role: string) =>
      parseJson(
        await gate.execute(
          { runId, op: "verdict", gate: role, verdict: "PASS", evidence: `${role} pass`, milestoneId: "m1" },
          await specialist(host, runId, role),
        ),
      );
    expect((await pass("challenger"))["milestonePassed"]).toBe(false);
    const lastPass = await pass("auditor");
    expect(lastPass["milestonePassed"]).toBe(true);
    expect(lastPass["phase"]).toBe("final_audit");

    const wrongMode = textOf(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "reviewer",
          verdict: "PASS",
          evidence: "mode mismatch",
          milestoneId: "m1",
          mode: "benchmark",
        },
        await specialist(host, runId, "reviewer"),
      ),
    );
    expect(wrongMode).toStartWith("ERROR:");
    expect(wrongMode).toContain("integrity mode");

    const integrityViolation = parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "auditor",
          verdict: "INTEGRITY VIOLATION",
          evidence: "fabricated test output detected",
          milestoneId: "m1",
        },
        await specialist(host, runId, "auditor"),
      ),
    );
    expect(integrityViolation["integrityViolation"]).toBe(true);
    expect(integrityViolation["rollbackRequired"]).toBe(true);
    expect((integrityViolation["progress"] as { deadEnds: string[] }).deadEnds.join("\n")).toContain(
      "INTEGRITY VIOLATION",
    );
    // Restore passed gates on the final tree before testing final audit.
    parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "test_writer",
          verdict: "PASS",
          evidence: "bun test -> 10 pass 0 fail",
          milestoneId: "m1",
        },
        await specialist(host, runId, "test_writer"),
      ),
    );
    parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "reviewer",
          verdict: "PASS",
          evidence: "reviewer verdict PASS on owned diff",
          milestoneId: "m1",
        },
        await specialist(host, runId, "reviewer"),
      ),
    );
    cleanup();
  });

  test("completion is blocked without final audit PASS and route-correct Victory Auditor gate", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host, { route: "document" });
    const notPassed = textOf(await gate.execute({ runId, op: "complete" }, { agent: "build" }));
    expect(notPassed).toStartWith("ERROR:");

    // This route checks its tools and libraries before any other work (#1443).
    parseJson(
      await gate.execute(
        { runId, op: "verdict", gate: "dependency", verdict: "PASS", evidence: "no tools needed", milestoneId: "m1" },
        await specialist(host, runId, "dependency"),
      ),
    );

    const auditorPass = parseJson(
      await gate.execute(
        {
          runId,
          op: "verdict",
          gate: "auditor",
          verdict: "PASS",
          evidence: "auditor PASS on document diff",
          milestoneId: "m1",
        },
        await specialist(host, runId, "auditor"),
      ),
    );
    expect(auditorPass["milestonePassed"]).toBe(true);
    expect(auditorPass["phase"]).toBe("final_audit");

    const blockedComplete = textOf(await gate.execute({ runId, op: "complete" }, { agent: "build" }));
    expect(blockedComplete).toStartWith("ERROR:");
    expect(blockedComplete).toContain("final audit PASS");

    const wrongFinalGate = textOf(
      await gate.execute(
        {
          runId,
          op: "final_audit",
          gate: "final_gate",
          verdict: "PASS",
          evidence: "general gate not valid on document route",
        },
        await specialist(host, runId, "orchestrator"),
      ),
    );
    expect(wrongFinalGate).toStartWith("ERROR:");
    expect(wrongFinalGate).toContain("victory_auditor");

    const rejected = parseJson(
      await gate.execute(
        {
          runId,
          op: "final_audit",
          verdict: "VICTORY REJECTED",
          evidence: "victory audit found timeline inconsistency",
        },
        await specialist(host, runId, "victory_auditor"),
      ),
    );
    expect((rejected["finalAudit"] as Record<string, unknown>)["verdict"]).toBe("FAIL");
    expect(textOf(await gate.execute({ runId, op: "complete" }, { agent: "build" }))).toContain("final audit PASS");

    const confirmed = parseJson(
      await gate.execute(
        {
          runId,
          op: "final_audit",
          verdict: "VICTORY CONFIRMED",
          evidence: "command: bun test -> 12 pass 0 fail; timeline/integrity/tests verified",
        },
        await specialist(host, runId, "victory_auditor"),
      ),
    );
    expect((confirmed["finalAudit"] as Record<string, unknown>)["gate"]).toBe("victory_auditor");
    expect((confirmed["finalAudit"] as Record<string, unknown>)["verdict"]).toBe("PASS");
    const completed = parseJson(await gate.execute({ runId, op: "complete" }, { agent: "build" }));
    expect(completed["phase"]).toBe("completed");
    expect(
      ((completed["progress"] as { finalAudit: Record<string, unknown> }).finalAudit["evidence"] as string),
    ).toContain("bun test -> 12 pass 0 fail");
    cleanup();
  });

  test("a gate is refused unless a live specialist of that role records it", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host);
    const verdict = (name: string) => ({ runId, op: "verdict", gate: name, verdict: "PASS", evidence: "claimed", milestoneId: "m1" });
    const orchestrator = await specialist(host, runId, "orchestrator");
    for (const caller of [{ agent: "build" }, orchestrator, await specialist(host, runId, "reviewer")]) {
      expect(textOf(await gate.execute(verdict("test_writer"), caller))).toContain("only a test_writer session");
    }
    const reviewer = await specialist(host, runId, "reviewer");
    expect(textOf(await gate.execute({ runId, op: "final_audit", verdict: "PASS", evidence: "x" }, reviewer))).toContain("only a victory_auditor session");
    const other = await setupRun(host);
    expect(textOf(await gate.execute({ ...verdict("reviewer"), runId: other.runId }, reviewer))).toContain("only a reviewer session of this run");
    other.cleanup();
    cleanup();
  });

  test("a verdict without a milestone counts for the one its session was given", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host, { milestones: ["m1", "m2"] });
    const spawn = host.tools.get("spawn");
    const status = host.tools.get("status");
    if (!spawn || !status) throw new Error("missing teamwork tools");
    const reviewer = parseJson(await spawn.execute({ runId, role: "reviewer", milestoneId: "m2" }, { agent: "build" }));
    parseJson(
      await gate.execute({ runId, op: "verdict", gate: "reviewer", verdict: "PASS", evidence: "read the diff" }, { sessionID: reviewer["sessionID"] }),
    );
    expect(parseJson(await status.execute({ runId }, { agent: "build" }))).toMatchObject({
      requiredGates: ["test_writer", "reviewer", "challenger", "auditor"],
      gateVerdicts: [{ gate: "reviewer", milestoneId: "m2" }],
    });
    cleanup();
  });

  test("a passing test gate needs a command that ran in the tester's session", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host);
    const tester = await specialist(host, runId, "test_writer");
    host.shellSessions.clear();
    const pass = { runId, op: "verdict", gate: "test_writer", verdict: "PASS", evidence: "bun test -> 10 pass", milestoneId: "m1" };
    expect(textOf(await gate.execute(pass, tester))).toContain("needs a command that ran");
    expect(parseJson(await gate.execute({ ...pass, verdict: "FAIL" }, tester))["milestonePassed"]).toBe(false);
    host.shellSessions.add(tester.sessionID);
    parseJson(await gate.execute(pass, tester));

    const auditor = await specialist(host, runId, "victory_auditor");
    host.shellSessions.delete(auditor.sessionID);
    const confirm = { runId, op: "final_audit", verdict: "VICTORY CONFIRMED", evidence: "looks right" };
    expect(textOf(await gate.execute(confirm, auditor))).toContain("needs a command that ran");
    cleanup();
  });

  test("a team member cannot approve the request", async () => {
    const host = makeHost();
    const cleanup = plugin.setup(host.ctx as never);
    const spawn = host.tools.get("spawn");
    const interview = host.tools.get("interview");
    if (!spawn || !interview ) throw new Error("missing teamwork tools");
    const entry = host.tools.get("start");
    if (!entry) throw new Error("missing start");
    const started = parseJson(
      await entry.execute({ goal: "approval goal", projectWorkspace: workspace, acceptanceCriteria: ["x"] }, { agent: "build" }),
    );
    const runId = String(started["runId"]);
    const spawned = parseJson(await spawn.execute({ runId, role: "interviewer" }, { agent: "build" }));
    const refused = textOf(await interview.execute({ runId, op: "approve" }, { sessionID: spawned["sessionID"] }));
    expect(refused).toContain("only the person can");

    const approved = await setupRun(makeHost());
    const reviewer = parseJson(await spawn.execute({ runId: approved.runId, role: "reviewer", milestoneId: "m1" }, { agent: "build" }));
    const foreign = textOf(await interview.execute({ runId, op: "approve" }, { sessionID: reviewer["sessionID"] }));
    expect(foreign).toContain(`belongs to run ${approved.runId}`);
    approved.cleanup();
    cleanup();
  });
});
