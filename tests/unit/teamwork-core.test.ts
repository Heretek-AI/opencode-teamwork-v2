import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TEAMWORK_MAX_REPAIR_ITERATIONS,
  approveTeamworkRequest,
  buildTeamworkRequestDraft,
  completeTeamworkRun,
  createRun,
  createTeamworkProgress,
  defaultTeamworkProjectDir,
  ensureTeamworkProjectDir,
  forbiddenShortcutsForIntegrityMode,
  loadTeamworkPlan,
  loadTeamworkProgress,
  loadTeamworkRequest,
  parseTeamworkRequestInput,
  recordTeamworkFinalAudit,
  recordTeamworkGateVerdict,
  resolveTeamworkIntegrity,
  rotateTeamworkOrchestrator,
  RunError,
  sanitizeTeamworkProjectName,
  selectTeamworkRoute,
  teamworkScratchDir,
  teamworkScratchPath,
  transitionTeamworkPhase,
  validateTeamworkSessionMap,
  writeTeamworkPlan,
  writeTeamworkProgress,
  writeTeamworkRequest,
  writeTeamworkScratchFile,
  readTeamworkScratchFile,
  type RunErrorCode,
  type TeamworkProjectPlan,
} from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = mkdtempSync(join(tmpdir(), "teamwork-core-new-"));
const xdg = join(root, "xdg");
const projectDir = join(root, "project");
const workspace = join(root, "workspace");
mkdirSync(xdg, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(workspace, { recursive: true });
process.env["XDG_DATA_HOME"] = xdg;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

function rejectsWithCode(fn: () => unknown, code: RunErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    expect((error as RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError ${code}`);
}

function makePlan(runId: string, overrides: Partial<TeamworkProjectPlan> = {}): TeamworkProjectPlan {
  return {
    version: 1,
    runId,
    route: "general",
    executionPath: "teamwork_orchestrator",
    integrityMode: "development",
    goal: "test goal",
    workspace,
    milestones: [
      {
        id: "m1",
        title: "Milestone1",
        description: "first milestone",
        state: "pending",
        workerTracks: ["t1", "t2"],
        dependsOn: [],
      },
    ],
    workstreams: [
      { trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m1", active: true },
      { trackId: "t2", role: "implementer", title: "Track two", milestoneId: "m1", active: true },
    ],
    ownership: { t1: ["src/a.ts"], t2: ["src/b.ts"] },
    dependencyGraph: { m1: [] },
    activeGeneration: 1,
    updatedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

function makeApprovedRun(goal = "test goal"): { runId: string; runDir: string } {
  const handle = createRun(projectDir, { goal });
  const draft = buildTeamworkRequestDraft({
    runId: handle.runId,
    goal,
    rawRequest: goal,
    acceptanceCriteria: ["tests pass with verbatim evidence"],
    projectWorkspace: workspace,
  });
  writeTeamworkRequest(handle.runDir, draft);
  writeTeamworkProgress(handle.runDir, createTeamworkProgress({ runId: handle.runId, phase: "awaiting_approval" }));
  approveTeamworkRequest(handle.runDir);
  transitionTeamworkPhase(handle.runDir, "executing");
  return { runId: handle.runId, runDir: handle.runDir };
}

describe("teamwork core project workspace and integrity rules", () => {
  test("default project dir sanitizes to lowercase underscores and refuses symlinked base components", () => {
    expect(sanitizeTeamworkProjectName("My Cool App!!")).toBe("my_cool_app");
    expect(sanitizeTeamworkProjectName("!!!")).toBe("project");
    const fakeHome = join(root, "fake-home");
    expect(defaultTeamworkProjectDir("My Cool App", fakeHome)).toBe(
      join(fakeHome, "teamwork_projects", "my_cool_app"),
    );
    const home = join(root, "home-symlink");
    mkdirSync(join(home, "teamwork_projects"), { recursive: true });
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(home, "teamwork_projects", "evil"));
    rejectsWithCode(() => ensureTeamworkProjectDir("evil", { homeDir: home }), "symlink");
    const created = ensureTeamworkProjectDir("My New App", { homeDir: home });
    expect(created).toBe(join(home, "teamwork_projects", "my_new_app"));
  });

  test("integrity shortcut mapping and floors are deterministic with forbidden lists per mode", () => {
    expect(resolveTeamworkIntegrity({}, "build an app").mode).toBe("development");
    expect(resolveTeamworkIntegrity({ copyOssCore: true }, "build").mode).toBe("demo");
    expect(
      resolveTeamworkIntegrity(
        { copyOssCore: true, prebuiltCoreLibraries: true, externalDelegation: true, readTestSource: true },
        "build",
      ).mode,
    ).toBe("benchmark");
    expect(resolveTeamworkIntegrity({}, "implement it from scratch").mode).toBe("demo");
    expect(resolveTeamworkIntegrity({}, "from scratch; do not delegate core work").mode).toBe("benchmark");
    const demo = forbiddenShortcutsForIntegrityMode("demo");
    expect(demo.some((item) => item.includes("copying core logic"))).toBe(true);
    const benchmark = forbiddenShortcutsForIntegrityMode("benchmark");
    expect(benchmark.some((item) => item.includes("non-stdlib"))).toBe(true);
    expect(benchmark.some((item) => item.includes("mocked, skipped"))).toBe(true);
  });

  test("route selection covers 6 current paths plus 2 legacy opt-ins and has no Iterative/Distributed route", () => {
    expect(selectTeamworkRoute("review the docs for typos").id).toBe("document");
    expect(selectTeamworkRoute("prove this Lean 4 lemma").id).toBe("lean");
    expect(selectTeamworkRoute("run a large-team proof effort").id).toBe("proof-large");
    expect(selectTeamworkRoute("prove the theorem formally").id).toBe("proof");
    expect(selectTeamworkRoute("optimize codebase performance").id).toBe("optimizer");
    expect(selectTeamworkRoute("build a small web app").id).toBe("general");
    expect(selectTeamworkRoute("Iterative coding keep it small keep it focused").id).toBe("general");
    expect(selectTeamworkRoute("use teamwork_swe for this").id).toBe("swe-light");
    expect(selectTeamworkRoute("use teamwork_legacy_orchestrator").id).toBe("swe-project");
    rejectsWithCode(() => selectTeamworkRoute("build", "swe-light"), "invalid_input");
  });

  test("skip-interview parameter parsing considers only a leading first bracket", () => {
    expect(parseTeamworkRequestInput("[skip-interview] build the app")).toEqual({
      skipInterview: true,
      goal: "build the app",
      rawRequest: "[skip-interview] build the app",
    });
    expect(parseTeamworkRequestInput("build [skip-interview] the app").skipInterview).toBe(false);
    expect(parseTeamworkRequestInput("[other] build the app").skipInterview).toBe(false);
  });
});

describe("teamwork core request, approval gate, plan ownership and artifacts", () => {
  test("request draft artifacts live in the XDG run store and approval is immutable", () => {
    const handle = createRun(projectDir, { goal: "immutable request" });
    const draft = buildTeamworkRequestDraft({
      runId: handle.runId,
      goal: "immutable request",
      rawRequest: "[skip-interview] immutable request",
      acceptanceCriteria: ["criterion one"],
      projectWorkspace: workspace,
    });
    const written = writeTeamworkRequest(handle.runDir, draft);
    expect(written.approved).toBe(false);
    for (const file of ["request.json", "ORIGINAL_REQUEST.md", "REQUEST.md", "prompt_draft.md"]) {
      expect(existsSync(join(handle.runDir, "teamwork", file)), file).toBe(true);
    }
    expect(readFileSync(join(handle.runDir, "teamwork", "prompt_draft.md"), "utf8")).toContain("Integrity mode: development");
    expect(readFileSync(join(handle.runDir, "teamwork", "prompt_draft.md"), "utf8")).toContain("The team must NOT:");
    expect(readFileSync(join(handle.runDir, "teamwork", "prompt_draft.md"), "utf8")).toContain("## Acceptance Criteria");

    writeTeamworkProgress(handle.runDir, createTeamworkProgress({ runId: handle.runId, phase: "awaiting_approval" }));
    rejectsWithCode(() => transitionTeamworkPhase(handle.runDir, "executing"), "invalid_progress");
    rejectsWithCode(() => writeTeamworkPlan(handle.runDir, makePlan(handle.runId)), "invalid_input");

    const approved = approveTeamworkRequest(handle.runDir);
    expect(approved.approved).toBe(true);
    expect(approved.approvedAt).not.toBeNull();
    expect(approved.approvalToken).toMatch(/^tw-/);
    const executing = transitionTeamworkPhase(handle.runDir, "executing");
    expect(executing.phase).toBe("executing");

    rejectsWithCode(
      () =>
        writeTeamworkRequest(handle.runDir, {
          ...approved,
          goal: "changed after approval",
        }),
      "invalid_request",
    );
    expect(loadTeamworkRequest(handle.runDir)?.goal).toBe("immutable request");
  });

  test("plan write rejects overlapping and parent/child worker ownership", () => {
    const { runId, runDir } = makeApprovedRun();
    const conflictExact = makePlan(runId, {
      ownership: { t1: ["src/a.ts"], t2: ["src/a.ts"] },
    });
    rejectsWithCode(() => writeTeamworkPlan(runDir, conflictExact), "invalid_plan");
    const conflictPrefix = makePlan(runId, {
      ownership: { t1: ["src"], t2: ["src/a.ts"] },
    });
    rejectsWithCode(() => writeTeamworkPlan(runDir, conflictPrefix), "invalid_plan");
    const accepted = writeTeamworkPlan(runDir, makePlan(runId));
    expect(loadTeamworkPlan(runDir)?.ownership).toEqual({ t1: ["src/a.ts"], t2: ["src/b.ts"] });
    expect(existsSync(join(runDir, "teamwork", "PROJECT_PLAN.md"))).toBe(true);
    expect(existsSync(join(runDir, "teamwork", "PEERS.md"))).toBe(true);
    expect(accepted.executionPath).toBe("teamwork_orchestrator");
  });

  test("progress state machine blocks completion without final audit PASS and supports rotation", () => {
    const { runId, runDir } = makeApprovedRun();
    writeTeamworkPlan(runDir, makePlan(runId));
    const progress = loadTeamworkProgress(runDir);
    if (!progress) throw new Error("missing progress");
    writeTeamworkProgress(runDir, {
      ...progress,
      milestones: { m1: { state: "passed", attempts: 0 } },
      phase: "verifying",
    });
    rejectsWithCode(() => completeTeamworkRun(runDir), "invalid_progress");
    rejectsWithCode(
      () =>
        writeTeamworkProgress(runDir, {
          ...progress,
          phase: "completed",
          milestones: { m1: { state: "passed", attempts: 0 } },
        }),
      "invalid_progress",
    );
    const finalAudit = recordTeamworkFinalAudit(runDir, {
      verdict: "PASS",
      evidence: "command: bun test -> 10 pass 0 fail",
    });
    expect(finalAudit.finalAudit?.gate).toBe("final_gate");
    const completed = completeTeamworkRun(runDir);
    expect(completed.phase).toBe("completed");
    rejectsWithCode(() => rotateTeamworkOrchestrator(runDir), "invalid_progress");
  });

  test("rotation increments generation and writes artifact-only handoff", () => {
    const { runId, runDir } = makeApprovedRun("rotation run");
    writeTeamworkPlan(runDir, makePlan(runId, { goal: "rotation run" }));
    const result = rotateTeamworkOrchestrator(runDir);
    expect(result.generation).toBe(2);
    expect(result.plan.activeGeneration).toBe(2);
    expect(result.progress.generation).toBe(2);
    expect(result.progress.phase).toBe("rotating");
    const handoff = readFileSync(result.handoffPath, "utf8");
    expect(handoff).toContain("Generation: 2");
    expect(handoff).not.toContain("chat transcript carried");
  });

  test("gate verdicts enforce 32-iteration cap and oscillation dead-end guard", () => {
    const { runId, runDir } = makeApprovedRun("gate caps");
    writeTeamworkPlan(runDir, makePlan(runId, { goal: "gate caps" }));
    const first = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "FAIL",
      evidence: "same failing assertion",
    });
    expect(first.oscillationDetected).toBe(false);
    const second = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "FAIL",
      evidence: "same failing assertion",
    });
    expect(second.oscillationDetected).toBe(true);
    expect(second.progress.deadEnds.length).toBeGreaterThan(0);
    let result = second;
    while (!result.repairCapReached) {
      result = recordTeamworkGateVerdict(runDir, {
        milestoneId: "m1",
        gate: "test_writer",
        verdict: "FAIL",
        evidence: `failure iteration ${result.progress.repairIterations}`,
      });
    }
    expect(result.repairCapReached).toBe(true);
    expect(result.progress.repairIterations).toBe(TEAMWORK_MAX_REPAIR_ITERATIONS);
    expect(result.progress.phase).toBe("failed");
    expect(result.progress.milestones["m1"]?.state).toBe("blocked");
  });

  test("symlink refusal and scratch containment under the run dir", () => {
    const handle = createRun(projectDir, { goal: "symlink containment" });
    const outside = join(root, "outside-artifacts");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(handle.runDir, "teamwork"));
    rejectsWithCode(
      () =>
        writeTeamworkRequest(
          handle.runDir,
          buildTeamworkRequestDraft({
            runId: handle.runId,
            goal: "x",
            rawRequest: "x",
            acceptanceCriteria: ["c"],
            projectWorkspace: workspace,
          }),
        ),
      "symlink",
    );

    const handle2 = createRun(projectDir, { goal: "scratch containment" });
    const scratch = teamworkScratchDir(handle2.runDir, "agent-1");
    expect(scratch).toBe(join(handle2.runDir, "scratch", "agent-1"));
    writeTeamworkScratchFile(handle2.runDir, "agent-1", "notes/a.txt", "evidence");
    expect(readTeamworkScratchFile(handle2.runDir, "agent-1", "notes/a.txt")).toBe("evidence");
    rejectsWithCode(() => teamworkScratchPath(handle2.runDir, "agent-1", "../escape.txt"), "invalid_input");
    const outsideTarget = join(root, "outside-note.txt");
    writeFileSync(outsideTarget, "secret");
    mkdirSync(join(scratch, "sub"), { recursive: true });
    symlinkSync(outsideTarget, join(scratch, "sub", "link.txt"));
    rejectsWithCode(
      () => readTeamworkScratchFile(handle2.runDir, "agent-1", "sub/link.txt"),
      "symlink",
    );
  });

  test("session map validation accepts worker ownership records and rejects escapes", () => {
    const map = validateTeamworkSessionMap({
      version: 1,
      runId: "run-test",
      updatedAt: "2026-12-29T00:00:00.000Z",
      sessions: {
        ses_1: {
          sessionID: "ses_1",
          role: "implementer",
          agentId: "teamwork-implementer",
          depth: 3,
          generation: 1,
          workspace,
          ownedPaths: ["src/a.ts"],
          readOnly: false,
          scratchDir: join(root, "scratch", "agent-1"),
          milestoneId: "m1",
          createdAt: "2026-12-29T00:00:00.000Z",
          retired: false,
        },
      },
    });
    expect(map.sessions["ses_1"]?.ownedPaths).toEqual(["src/a.ts"]);
    rejectsWithCode(
      () =>
        validateTeamworkSessionMap({
          ...map,
          sessions: {
            ...map.sessions,
            ses_1: { ...map.sessions["ses_1"], ownedPaths: ["../escape"] },
          },
        }),
      "invalid_session",
    );
  });
});
