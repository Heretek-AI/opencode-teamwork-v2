import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  undoTeamworkRotation,
  validateTeamworkSessionMap,
  writeTeamworkPlan,
  writeTeamworkProgress,
  writeTeamworkRequest,
  writeTeamworkScratchFile,
  readTeamworkScratchFile,
  registerTeamworkSession,
  loadTeamworkSessionMap,
  type RunErrorCode,
  type TeamworkProjectPlan,
  teamworkRunDirsForWorkspace,
} from "../../src/core/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-core-new-")));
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

/** The two General gates that follow test_writer and reviewer. */
function passRemainingGates(runDir: string, treeHash?: string) {
  const pass = (gate: "challenger" | "auditor") =>
    recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate,
      verdict: "PASS",
      evidence: `${gate} pass`,
      ...(treeHash === undefined ? {} : { treeHash }),
    });
  expect(pass("challenger").milestonePassed).toBe(false);
  return pass("auditor");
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
    expect(resolveTeamworkIntegrity({}, "never delegate").mode).toBe("benchmark");
    expect(resolveTeamworkIntegrity({}, "do not delegate the solver to external services").mode).toBe("benchmark");
    expect(resolveTeamworkIntegrity({}, "Do not delegate work to a third party").mode).toBe("benchmark");
    expect(resolveTeamworkIntegrity({}, "Do not delegate to juniors, use external services freely").mode).toBe("development");
    const demo = forbiddenShortcutsForIntegrityMode("demo");
    expect(demo.some((item) => item.includes("copying core logic"))).toBe(true);
    const benchmark = forbiddenShortcutsForIntegrityMode("benchmark");
    expect(benchmark.some((item) => item.includes("non-stdlib"))).toBe(true);
    expect(benchmark.some((item) => item.includes("mocked, skipped"))).toBe(true);
  });

  test("route selection covers 7 current paths, 2 legacy opt-ins and the documented Iterative path", () => {
    expect(selectTeamworkRoute("review the docs for typos").id).toBe("document");
    expect(selectTeamworkRoute("prove this Lean 4 lemma").id).toBe("lean");
    expect(selectTeamworkRoute("run a large-team proof effort").id).toBe("proof-large");
    expect(selectTeamworkRoute("prove the theorem formally").id).toBe("proof");
    expect(selectTeamworkRoute("optimize codebase performance").id).toBe("optimizer");
    expect(selectTeamworkRoute("build a small web app").id).toBe("general");
    expect(selectTeamworkRoute("Fix the crash on empty input, keep it small").id).toBe("iterative");
    expect(selectTeamworkRoute("Fix how the theorem list renders and keep it focused").id).toBe("iterative");
    expect(selectTeamworkRoute("build a small app that keeps users focused").id).toBe("general");
    expect(selectTeamworkRoute("run the optimizer on the parser").id).toBe("optimizer");
    expect(selectTeamworkRoute("solve this math problem").id).toBe("proof");
    expect(selectTeamworkRoute("write a mathematical proof").id).toBe("proof");
    expect(selectTeamworkRoute("fix the math in the invoice").id).toBe("general");
    expect(selectTeamworkRoute("use teamwork_swe for this").id).toBe("swe-light");
    expect(selectTeamworkRoute("do NOT use teamwork_swe").id).toBe("general");
    expect(selectTeamworkRoute("please don't run the legacy teamwork_swe route").id).toBe("general");
    expect(selectTeamworkRoute("not a big job, use teamwork_swe").id).toBe("swe-light");
    expect(selectTeamworkRoute("do not use teamwork_legacy_orchestrator, use teamwork_swe").id).toBe("swe-light");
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

  test("skip approval token requires the verified leading [skip-interview] request parameter", () => {
    const handle = createRun(projectDir, { goal: "skip guard" });
    const draft = buildTeamworkRequestDraft({
      runId: handle.runId,
      goal: "skip guard",
      rawRequest: "skip guard",
      acceptanceCriteria: ["criterion"],
      projectWorkspace: workspace,
    });
    writeTeamworkRequest(handle.runDir, draft);
    rejectsWithCode(
      () => approveTeamworkRequest(handle.runDir, { approvalToken: "skip-interview-test" }),
      "invalid_request",
    );
    expect(loadTeamworkRequest(handle.runDir)?.approved).toBe(false);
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
    rejectsWithCode(
      () => recordTeamworkFinalAudit(runDir, { verdict: "PASS", evidence: "premature" }),
      "invalid_progress",
    );
    rejectsWithCode(
      () => writeTeamworkProgress(runDir, { ...progress, phase: "final_audit", milestones: { m1: { state: "passed", attempts: 0 } } }),
      "invalid_progress",
    );
    recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "PASS",
      evidence: "bun test -> 10 pass 0 fail",
    });
    recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "reviewer",
      verdict: "PASS",
      evidence: "reviewer PASS on diff",
    });
    expect(passRemainingGates(runDir).milestonePassed).toBe(true);
    const finalAudit = recordTeamworkFinalAudit(runDir, {
      verdict: "PASS",
      evidence: "command: bun test -> 10 pass 0 fail",
    });
    expect(finalAudit.finalAudit?.gate).toBe("victory_auditor");
    const completed = completeTeamworkRun(runDir);
    expect(completed.phase).toBe("completed");
    rejectsWithCode(() => rotateTeamworkOrchestrator(runDir), "invalid_progress");
  });

  test("an iterative run plans exactly one milestone", () => {
    const { runId, runDir } = makeApprovedRun("fix the crash, keep it small");
    const plan = makePlan(runId, { goal: "fix the crash", route: "iterative", executionPath: "teamwork_iterative" });
    const second = { id: "m2", title: "Two", description: "two", state: "pending", workerTracks: ["t1"], dependsOn: ["m1"] };
    rejectsWithCode(
      () => writeTeamworkPlan(runDir, { ...plan, milestones: [...(plan["milestones"] as unknown[]), second], dependencyGraph: { m1: [], m2: ["m1"] } }),
      "invalid_plan",
    );
    expect(writeTeamworkPlan(runDir, plan).milestones).toHaveLength(1);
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

  test("plan replacement reconciles removed milestones and plan states never verify gates", () => {
    const { runId, runDir } = makeApprovedRun("plan reconcile");
    const initial = writeTeamworkPlan(runDir, makePlan(runId, {
      milestones: [
        { id: "m1", title: "Milestone1", description: "first", state: "passed", workerTracks: ["t1", "t2"], dependsOn: [] },
      ],
    }));
    expect(initial.milestones[0]?.state).toBe("passed");
    expect(loadTeamworkProgress(runDir)?.milestones["m1"]?.state).toBe("pending");
    rejectsWithCode(
      () => recordTeamworkFinalAudit(runDir, { verdict: "PASS", evidence: "no gate records" }),
      "invalid_progress",
    );
    const replacement = makePlan(runId, {
      goal: "plan reconcile",
      milestones: [
        { id: "m2", title: "Milestone2", description: "second", state: "pending", workerTracks: ["t1", "t2"], dependsOn: [] },
      ],
      workstreams: [
        { trackId: "t1", role: "implementer", title: "Track one", milestoneId: "m2", active: true },
        { trackId: "t2", role: "implementer", title: "Track two", milestoneId: "m2", active: true },
      ],
      dependencyGraph: { m2: [] },
    });
    const written = writeTeamworkPlan(runDir, replacement);
    expect(written.milestones.map((milestone) => milestone.id)).toEqual(["m2"]);
    const progress = loadTeamworkProgress(runDir);
    expect(Object.keys(progress?.milestones ?? {})).toEqual(["m2"]);
    expect(progress?.milestones["m2"]?.state).toBe("pending");
    expect(progress?.activeMilestone).toBe("m2");
  });

  test("an unreadable project directory is reported and hides no other run", () => {
    const { runDir } = makeApprovedRun("workspace discovery");
    const workspaceDir = loadTeamworkRequest(runDir)?.projectWorkspace ?? "";
    const locked = join(dirname(dirname(runDir)), "locked-project");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    const unreadable: string[] = [];
    try {
      expect(teamworkRunDirsForWorkspace(workspaceDir, undefined, (dir) => void unreadable.push(dir))).toContain(runDir);
    } finally {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true });
    }
    // Permissions do not stop root.
    expect(unreadable).toEqual(process.getuid?.() === 0 ? [] : [locked]);
  });

  test("gate passes require a shared tree hash and are invalidated by later failures", () => {
    const { runId, runDir } = makeApprovedRun("gate freshness");
    writeTeamworkPlan(runDir, makePlan(runId, { goal: "gate freshness" }));
    const first = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "PASS",
      evidence: "tests pass on old tree",
      treeHash: "tree-old",
    });
    expect(first.milestonePassed).toBe(false);
    passRemainingGates(runDir, "tree-old");
    // Every required gate has passed now, so only the different tree can refuse it.
    const mismatched = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "reviewer",
      verdict: "PASS",
      evidence: "review pass on new tree",
      treeHash: "tree-new",
    });
    expect(mismatched.milestonePassed).toBe(false);
    recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "reviewer",
      verdict: "FAIL",
      evidence: "review fail on old tree",
      treeHash: "tree-old",
    });
    const afterFailure = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "reviewer",
      verdict: "PASS",
      evidence: "review pass on new tree",
      treeHash: "tree-new",
    });
    expect(afterFailure.milestonePassed).toBe(false);
    expect(afterFailure.progress.phase).toBe("verifying");
    recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "PASS",
      evidence: "tests pass on new tree",
      treeHash: "tree-new",
    });
    const passed = passRemainingGates(runDir, "tree-new");
    expect(passed.milestonePassed).toBe(true);
    expect(passed.progress.phase).toBe("final_audit");
  });

  test("a rotation taken back restores the final audit, unless the plan reopened a milestone meanwhile", () => {
    for (const revised of [false, true]) {
      const { runId, runDir } = makeApprovedRun(`undo ${revised}`);
      writeTeamworkPlan(runDir, makePlan(runId, { goal: `undo ${revised}` }));
      for (const gate of ["test_writer", "reviewer"] as const)
        recordTeamworkGateVerdict(runDir, { milestoneId: "m1", gate, verdict: "PASS", evidence: `${gate} pass` });
      const before = passRemainingGates(runDir).progress;
      expect(before.phase).toBe("final_audit");
      const { plan } = rotateTeamworkOrchestrator(runDir);
      if (revised) writeTeamworkPlan(runDir, { ...plan, milestones: plan.milestones.map((milestone) => ({ ...milestone, title: "More work" })) });
      undoTeamworkRotation(runDir, before);
      expect(loadTeamworkProgress(runDir)).toMatchObject({ generation: 1, phase: revised ? "verifying" : "final_audit" });
      expect(loadTeamworkPlan(runDir)?.activeGeneration).toBe(1);
    }
  });

  test("gate verdicts clear final audit and terminal runs reject gate and audit updates", () => {
    const { runId, runDir } = makeApprovedRun("final audit invalidation");
    writeTeamworkPlan(runDir, makePlan(runId, { goal: "final audit invalidation" }));
    recordTeamworkGateVerdict(runDir, { milestoneId: "m1", gate: "test_writer", verdict: "PASS", evidence: "tests pass" });
    recordTeamworkGateVerdict(runDir, { milestoneId: "m1", gate: "reviewer", verdict: "PASS", evidence: "review pass" });
    passRemainingGates(runDir);
    const audited = recordTeamworkFinalAudit(runDir, { verdict: "PASS", evidence: "audit PASS" });
    expect(audited.finalAudit?.verdict).toBe("PASS");
    rejectsWithCode(
      () => writeTeamworkProgress(runDir, { ...audited, phase: "verifying" }),
      "invalid_progress",
    );
    const reopened = recordTeamworkGateVerdict(runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "FAIL",
      evidence: "new failure after audit",
    });
    expect(reopened.progress.finalAudit).toBeNull();
    rejectsWithCode(() => completeTeamworkRun(runDir), "invalid_progress");
    const rerotated = rotateTeamworkOrchestrator(runDir);
    expect(rerotated.progress.finalAudit).toBeNull();

    const rotationRun = makeApprovedRun("rotation clears final audit");
    writeTeamworkPlan(rotationRun.runDir, makePlan(rotationRun.runId, { goal: "rotation clears final audit" }));
    recordTeamworkGateVerdict(rotationRun.runDir, { milestoneId: "m1", gate: "test_writer", verdict: "PASS", evidence: "tests pass" });
    recordTeamworkGateVerdict(rotationRun.runDir, { milestoneId: "m1", gate: "reviewer", verdict: "PASS", evidence: "review pass" });
    passRemainingGates(rotationRun.runDir);
    recordTeamworkFinalAudit(rotationRun.runDir, { verdict: "PASS", evidence: "audit PASS" });
    const rotatedAfterAudit = rotateTeamworkOrchestrator(rotationRun.runDir);
    expect(rotatedAfterAudit.progress.phase).toBe("rotating");
    expect(rotatedAfterAudit.progress.finalAudit).toBeNull();

    const failedRun = makeApprovedRun("terminal failed");
    writeTeamworkPlan(failedRun.runDir, makePlan(failedRun.runId, { goal: "terminal failed" }));
    let failResult = recordTeamworkGateVerdict(failedRun.runDir, {
      milestoneId: "m1",
      gate: "test_writer",
      verdict: "FAIL",
      evidence: "iteration 0",
    });
    while (!failResult.repairCapReached) {
      failResult = recordTeamworkGateVerdict(failedRun.runDir, {
        milestoneId: "m1",
        gate: "test_writer",
        verdict: "FAIL",
        evidence: `iteration ${failResult.progress.repairIterations}`,
      });
    }
    expect(failResult.progress.phase).toBe("failed");
    rejectsWithCode(
      () => recordTeamworkGateVerdict(failedRun.runDir, { milestoneId: "m1", gate: "test_writer", verdict: "PASS", evidence: "late pass" }),
      "invalid_progress",
    );
    rejectsWithCode(
      () => recordTeamworkFinalAudit(failedRun.runDir, { verdict: "PASS", evidence: "late audit" }),
      "invalid_progress",
    );
    rejectsWithCode(() => completeTeamworkRun(failedRun.runDir), "invalid_progress");
    rejectsWithCode(
      () => writeTeamworkProgress(failedRun.runDir, { ...failResult.progress, phase: "verifying" }),
      "invalid_progress",
    );

    const abortedRun = makeApprovedRun("terminal aborted");
    writeTeamworkPlan(abortedRun.runDir, makePlan(abortedRun.runId, { goal: "terminal aborted" }));
    const aborted = transitionTeamworkPhase(abortedRun.runDir, "aborted");
    expect(aborted.phase).toBe("aborted");
    rejectsWithCode(
      () => recordTeamworkGateVerdict(abortedRun.runDir, { milestoneId: "m1", gate: "test_writer", verdict: "PASS", evidence: "late pass" }),
      "invalid_progress",
    );
  });

  test("scratch file directly inside the agent directory is allowed", () => {
    const handle = createRun(projectDir, { goal: "scratch direct parent" });
    writeTeamworkScratchFile(handle.runDir, "agent-direct", "a.txt", "top-level evidence");
    expect(readTeamworkScratchFile(handle.runDir, "agent-direct", "a.txt")).toBe("top-level evidence");
  });

  test("session registration serializes behind the run board lock", async () => {
    const handle = createRun(projectDir, { goal: "session lock serialization" });
    const lockPath = join(handle.runDir, "board.jsonl.lock");
    const childCode = `const fs=require("node:fs");const lock=${JSON.stringify(lockPath)};fs.writeFileSync(lock, process.pid+":abcdef");setTimeout(()=>{try{fs.unlinkSync(lock);}catch{}},400);`;
    const child = spawn(process.execPath, ["-e", childCode], { stdio: "ignore" });
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (existsSync(lockPath)) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(lockPath)).toBe(true);
      const started = Date.now();
      registerTeamworkSession(handle.runDir, {
        sessionID: "ses_lock_test",
        role: "implementer",
        agentId: "teamwork-implementer",
        depth: 3,
        generation: 1,
        workspace,
        ownedPaths: ["src/a.ts"],
        readOnly: false,
        scratchDir: join(handle.runDir, "scratch", "agent-lock"),
        milestoneId: "m1",
        createdAt: "2026-12-29T00:00:00.000Z",
        retired: false,
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(loadTeamworkSessionMap(handle.runDir)?.sessions["ses_lock_test"]?.role).toBe("implementer");
    } finally {
      child.kill();
    }
  });

  test("a milestone that is dropped and planned again keeps no old verdicts", () => {
    const { runId, runDir } = makeApprovedRun();
    const plan = makePlan(runId);
    const other = JSON.parse(JSON.stringify(plan).replaceAll('"m1"', '"m2"')) as typeof plan;
    writeTeamworkPlan(runDir, plan);
    writeTeamworkProgress(runDir, {
      ...createTeamworkProgress({ runId, phase: "executing", plan }),
      gateVerdicts: [{ milestoneId: "m1", gate: "test_writer", verdict: "PASS", mode: "development", evidence: "ok", at: "2026-12-30T00:00:00Z" }],
    });
    writeTeamworkPlan(runDir, other);
    writeTeamworkPlan(runDir, plan);
    const progress = loadTeamworkProgress(runDir);
    expect(progress?.milestones["m1"]?.state).toBe("pending");
    expect(progress?.gateVerdicts).toEqual([]);
  });

  test("writeTeamworkPlan can repair a stored legacy plan with a cyclic dependencyGraph", () => {
    const { runId, runDir } = makeApprovedRun();
    const validPlan = makePlan(runId);
    writeTeamworkPlan(runDir, validPlan);
    const progress = createTeamworkProgress({ runId, phase: "executing", plan: validPlan });
    writeTeamworkProgress(runDir, {
      ...progress,
      milestones: { m1: { state: "passed", attempts: 1 } },
      gateVerdicts: [{ milestoneId: "m1", gate: "test_writer", verdict: "PASS", mode: "development", evidence: "ok", at: "2026-12-30T00:00:00Z" }],
    });
    // Simulate a legacy stored plan that predates cycle/graph validation.
    const planPath = join(runDir, "teamwork", "project-plan.json");
    const legacy = { ...validPlan, dependencyGraph: { m1: ["m1"] } };
    writeFileSync(planPath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const repaired = writeTeamworkPlan(runDir, validPlan);
    expect(repaired.dependencyGraph).toEqual({ m1: [] });
    const afterProgress = loadTeamworkProgress(runDir);
    expect(afterProgress?.milestones["m1"]?.state).toBe("pending");
    expect(afterProgress?.gateVerdicts).toEqual([]);
  });
});
