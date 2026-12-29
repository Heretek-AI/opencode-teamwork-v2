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
  let counter = 0;
  const sessions = new Map<string, SessionInfo>();
  const tools = new Map<string, ToolDefinition>();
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
        counter += 1;
        const id = `ses_gate_${counter}`;
        sessions.set(id, { id, agent: String(record.agent ?? ""), prompts: [] });
        return { id };
      },
      prompt: async (args: unknown) => {
        const record = args as { sessionID?: string; text?: string };
        const session = record.sessionID === undefined ? undefined : sessions.get(record.sessionID);
        if (session) session.prompts.push(String(record.text ?? ""));
        return { id: "msg" };
      },
      context: async () => [{ role: "assistant", content: "PRODUCER_TRANSCRIPT_SHOULD_NOT_LEAK" }],
      remove: async () => ({ ok: true }),
      interrupt: async () => ({ interrupted: true }),
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools, sessions };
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
}): Record<string, unknown> {
  return {
    version: 1,
    runId: input.runId,
    route: input.route ?? "general",
    executionPath: input.executionPath ?? "teamwork_orchestrator",
    integrityMode: input.integrityMode,
    goal: "gate run goal",
    workspace,
    milestones: [
      { id: "m1", title: "Milestone one", description: "first", state: "pending", workerTracks: ["t1"], dependsOn: [] },
    ],
    workstreams: [
      { trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m1", active: true },
    ],
    ownership: { t1: ["src/a.ts"] },
    dependencyGraph: { m1: [] },
    activeGeneration: 1,
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

async function setupRun(
  host: ReturnType<typeof makeHost>,
  options: { shortcuts?: Record<string, boolean>; route?: string; integrityMode?: string } = {},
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
        }),
      },
      { agent: "build" },
    ),
  );
  return { cleanup, runId, gate };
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
      const readOnly = role !== "test_writer";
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

  test("gate failure blocks milestone advance; both General gates must pass and evidence is recorded", async () => {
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
        { agent: "build" },
      ),
    );
    expect(fail["milestonePassed"]).toBe(false);
    expect(fail["phase"]).toBe("verifying");
    expect(
      textOf(await gate.execute({ runId, op: "final_audit", verdict: "PASS", evidence: "premature" }, { agent: "build" })),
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
        { agent: "build" },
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
        { agent: "build" },
      ),
    );
    expect(secondPass["milestonePassed"]).toBe(true);
    expect(secondPass["phase"]).toBe("final_audit");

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
        { agent: "build" },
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
        { agent: "build" },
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
        { agent: "build" },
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
        { agent: "build" },
      ),
    );
    cleanup();
  });

  test("completion is blocked without final audit PASS and route-correct Victory Auditor gate", async () => {
    const host = makeHost();
    const { cleanup, runId, gate } = await setupRun(host, { route: "document" });
    const notPassed = textOf(await gate.execute({ runId, op: "complete" }, { agent: "build" }));
    expect(notPassed).toStartWith("ERROR:");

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
        { agent: "build" },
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
        { agent: "build" },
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
        { agent: "build" },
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
        { agent: "build" },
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
});
