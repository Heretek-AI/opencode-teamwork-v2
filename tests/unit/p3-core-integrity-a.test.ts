import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  RunError,
  addMember,
  appendBoardMessage,
  createMemberWorkspace,
  createRun,
  getMember,
  listRunsDetailed,
  loadMembers,
  loadRun,
  markMemberKilled,
  memberBySession,
  projectKeyForProjectDir,
  readBoard,
  reapOrphanRunDir,
  removeMemberWorkspace,
  repairBoard,
  repairMembers,
  repairRun,
  resolveRunDir,
  writePlan,
  writeView,
} from "../../src/core/index.ts";

const CORE_PATH = join(import.meta.dir, "../../src/core/index.ts");
const TEMP_BASE = "/tmp/opencode/p3-core-integrity-a";
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(label: string): string {
  mkdirSync(TEMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TEMP_BASE, `${label}-`));
  tempRoots.push(root);
  return root;
}

function makeTemp(): { root: string; xdg: string; project: string } {
  const root = makeRoot("case");
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureRunError(fn: () => unknown): RunError | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof RunError) return error;
    throw error;
  }
  return undefined;
}

/** A pid no process holds (ESRCH), for planted dead-owner trash names/tokens. */
function findDeadPid(): number {
  for (let candidate = 999_999; candidate > 1; candidate -= 1) {
    if (candidate === process.pid) continue;
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no dead pid available for trash fixture");
}

function agedDate(): Date {
  return new Date(Date.now() - 5 * 60_000);
}

function boardLine(seq: number, text: string): string {
  return JSON.stringify({
    seq,
    from: "coordinator",
    text,
    mentions: [],
    channel: "main",
    channels: [],
    kind: "message",
  });
}

function validView(): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: 3,
    updated_at: "2026-12-21T00:00:00.000Z",
    headline: "Core store underway",
    phase: { label: "build", index: 1, total: 3 },
    attention: [{ id: "att-1", kind: "fyi", severity: "low", text: "started" }],
    workstreams: [{ id: "ws-1", state: "active" }],
    milestones: [{ id: "m-1", state: "queued" }],
    risks: [{ id: "r-1", kind: "quota", severity: "high" }],
    goal: "Ship the core store",
    running_summary: "Board and store implemented.",
    threads: [{ id: "thread-1", state: "active", kind: "fyi" }],
    reel: { frames: [{ seq: 1, headline: "start" }, { seq: 3, headline: "green" }] },
  };
}

function validPlan(): Record<string, unknown> {
  return {
    goal: { title: "Ship the core store", line: "Build run store and board" },
    tasks: { "alpha-1": "implement store" },
    threads: [
      {
        id: "thread-1",
        title: "Core store",
        goal: "Implement the run store",
        tasks: ["write code", "run tests"],
      },
    ],
  };
}

const GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

function scrubbedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(
  cwd: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

function git(cwd: string, args: readonly string[]): string {
  const result = rawGit(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${result.stderr}`,
    );
  }
  return result.stdout;
}

interface GitRepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
}

function makeGitRepo(label: string): GitRepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, ["-c", "user.email=t@example.com", "-c", "user.name=Tester", "commit", "-qm", "seed"]);
  return { root, xdg, project, head: git(project, ["rev-parse", "HEAD"]) };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

describe("P3 #584 repairRun projectDir must key to the run store segment", () => {
  test("repairRun rejects a foreign projectDir fail-closed and heals only with the owning project (#584)", () => {
    const { root, xdg, project } = makeTemp();
    const otherProject = join(root, "other-project");
    mkdirSync(otherProject, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-584", ...opts });
    const runPath = join(run.runDir, "run.json");
    const corrupt = 'garbage{"runId":"run-584"';
    writeFileSync(runPath, corrupt);

    const wrong = captureRunError(() => repairRun(run.runDir, { projectDir: otherProject }, opts));
    expect(wrong).toBeInstanceOf(RunError);
    expect(wrong?.code === "invalid_input" || wrong?.code === "containment").toBe(true);
    expect(readFileSync(runPath, "utf8")).toBe(corrupt);
    expect(captureRunError(() => loadRun(run.runDir, opts))?.code).toBe("invalid_json");
    expect(listRunsDetailed(project, opts).runs).toEqual([]);

    const healed = repairRun(run.runDir, { projectDir: project }, opts);
    expect(healed.restored).toBe(true);
    expect(healed.quarantinePath).not.toBeNull();
    expect(readFileSync(healed.quarantinePath as string, "utf8")).toBe(corrupt);
    const listing = listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-584"]);
    expect(listing.corrupt).toEqual([]);
    expect(loadRun(run.runDir, opts).projectDir).toBe(run.projectDir);
  });
});

describe("P3 #583 members.json rejects duplicate live sessionID bindings", () => {
  test("loadMembers and memberBySession fail closed on duplicate live sessionID bindings (#583)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-583-dup", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    addMember(run.runDir, { name: "bob" }, opts);
    const membersPath = join(run.runDir, "members.json");
    const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<Record<string, unknown>>;
    };
    for (const member of parsed.members) {
      if (member["name"] === "alice" || member["name"] === "bob") {
        member["sessionID"] = "sess-shared";
      }
    }
    writeFileSync(membersPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const loadError = captureRunError(() => loadMembers(run.runDir, opts));
    expect(loadError).toBeInstanceOf(RunError);
    expect(loadError?.code).toBe("invalid_member");
    const lookupError = captureRunError(() => memberBySession(run.runDir, "sess-shared", opts));
    expect(lookupError).toBeInstanceOf(RunError);
    expect(lookupError?.code).toBe("invalid_member");
    expect(
      captureRunError(() =>
        addMember(run.runDir, { name: "carol", sessionID: "sess-shared" }, opts),
      )?.code,
    ).toBe("invalid_member");
  });

  test("loadMembers still accepts unique, detached-null, and killed-member sessionID bindings (#583)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-583-ok", ...opts });
    addMember(run.runDir, { name: "alice", sessionID: "sess-a" }, opts);
    addMember(run.runDir, { name: "bob", sessionID: "sess-b" }, opts);
    addMember(run.runDir, { name: "carol" }, opts);
    addMember(run.runDir, { name: "dave" }, opts);

    let registry = loadMembers(run.runDir, opts);
    expect(
      registry.members.filter((member) => member.sessionID === "sess-a").map((member) => member.name),
    ).toEqual(["alice"]);
    expect(memberBySession(run.runDir, "sess-a", opts)?.name).toBe("alice");
    expect(memberBySession(run.runDir, "", opts)).toBeNull();

    markMemberKilled(run.runDir, "bob", opts);
    // #1070: addMember refuses reusing a killed tombstone's sessionID, matching
    // bindMemberSession's #831 uniqueness rule.
    expect(
      captureRunError(() => addMember(run.runDir, { name: "eve", sessionID: "sess-b" }, opts))
        ?.code,
    ).toBe("invalid_member");
    // #583 parser compatibility remains: a legacy registry where a killed
    // tombstone shares its sessionID with one live member still loads.
    addMember(run.runDir, { name: "eve" }, opts);
    const membersPath = join(run.runDir, "members.json");
    const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<Record<string, unknown>>;
    };
    const eveRecord = parsed.members.find((member) => member["name"] === "eve");
    expect(eveRecord).toBeDefined();
    if (eveRecord !== undefined) eveRecord["sessionID"] = "sess-b";
    writeFileSync(membersPath, `${JSON.stringify(parsed, null, 2)}\n`);
    registry = loadMembers(run.runDir, opts);
    expect(
      registry.members
        .filter((member) => member.sessionID === "sess-b")
        .map((member) => `${member.name}:${member.state}`),
    ).toEqual(["bob:killed", "eve:waiting"]);
    expect(memberBySession(run.runDir, "sess-b", opts)?.name).toBe("eve");
  });
});

describe("P3 #582 writePlan expectedPlan CAS is canonical (key-order insensitive)", () => {
  test("expectedPlan CAS accepts a deep-equal plan with different key insertion order and rejects a different plan (#582)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-582", ...opts });
    const storedPlan = {
      goal: { title: "Alpha One Two Three", line: "Short line" },
      tasks: { alice: "do", bob: "check" },
      threads: [{ id: "t1", title: "T", goal: "G", tasks: "x" }],
    };
    writePlan(run.runDir, storedPlan, opts);
    const expectedReordered = {
      threads: [{ tasks: "x", goal: "G", title: "T", id: "t1" }],
      tasks: { bob: "check", alice: "do" },
      goal: { line: "Short line", title: "Alpha One Two Three" },
    };
    const next = {
      goal: { title: "Bravo One Two Three", line: "Short line" },
      tasks: { alice: "do" },
      threads: [{ id: "t1", title: "T", goal: "G", tasks: "x" }],
    };

    const casError = captureRunError(() =>
      writePlan(run.runDir, next, { ...opts, expectedPlan: expectedReordered }),
    );
    expect(casError).toBeUndefined();
    const planPath = join(run.runDir, "plan.json");
    const stored = JSON.parse(readFileSync(planPath, "utf8")) as { goal: { title: string } };
    expect(stored.goal.title).toBe("Bravo One Two Three");

    const storedBytes = readFileSync(planPath, "utf8");
    const mismatch = captureRunError(() =>
      writePlan(run.runDir, storedPlan, { ...opts, expectedPlan: storedPlan }),
    );
    expect(mismatch).toBeInstanceOf(RunError);
    expect(mismatch?.code).toBe("invalid_plan");
    expect(readFileSync(planPath, "utf8")).toBe(storedBytes);
  });
});

describe("P3 #581 crash-interrupted branch workspace creation", () => {
  test("createMemberWorkspace retry adopts or cleans a crash-orphaned clone on the default branch (#581)", () => {
    const repo = makeGitRepo("581");
    const opts = { xdgDataHome: repo.xdg };
    const run = createRun(repo.project, { runId: "run-581", ...opts });
    addMember(run.runDir, { name: "alice", workspace: { mode: "branch" } }, opts);
    const canonicalProject = realpathSync.native(repo.project);
    const wsDir = join(canonicalProject, ".teamwork-workspaces", "run-581", "alice");
    mkdirSync(dirname(wsDir), { recursive: true });
    git(repo.root, ["clone", "-q", "--shared", canonicalProject, wsDir]);
    expect(git(wsDir, ["branch", "--show-current"])).toBe("main");
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBeUndefined();

    const retry = createMemberWorkspace(run.runDir, repo.project, "alice", "branch", opts);
    expect(retry.mode).toBe("branch");
    expect(retry.path).toBe(wsDir);
    expect(retry.branch).toBe("teamwork/run-581/alice");
    expect(git(wsDir, ["branch", "--show-current"])).toBe("teamwork/run-581/alice");
    expect(retry.baseHead).toBe(repo.head);
    expect(getMember(run.runDir, "alice", opts).workspace.path).toBe(wsDir);
    expect(readFileSync(join(wsDir, "seed.txt"), "utf8")).toBe("seed\n");
  }, 30_000);

  test("pathless removeMemberWorkspace removes a crash-orphaned branch clone (#581)", () => {
    const repo = makeGitRepo("581rm");
    const opts = { xdgDataHome: repo.xdg };
    const run = createRun(repo.project, { runId: "run-581rm", ...opts });
    addMember(run.runDir, { name: "alice", workspace: { mode: "branch" } }, opts);
    const canonicalProject = realpathSync.native(repo.project);
    const wsDir = join(canonicalProject, ".teamwork-workspaces", "run-581rm", "alice");
    mkdirSync(dirname(wsDir), { recursive: true });
    git(repo.root, ["clone", "-q", "--shared", canonicalProject, wsDir]);
    expect(git(wsDir, ["branch", "--show-current"])).toBe("main");

    removeMemberWorkspace(run.runDir, "alice", opts);
    expect(existsSync(wsDir)).toBe(false);
    expect(getMember(run.runDir, "alice", opts).workspace).toEqual({ mode: "branch" });
  }, 30_000);
});

describe("P3 #580 paused createRun creator must not overwrite a published successor", () => {
  test("a paused creator resuming after a successor published fails closed and preserves the successor run (#580)", async () => {
    const { root, xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const runId = "run-race";
    const runDir = resolveRunDir(project, runId, opts);
    const readyPath = join(root, "ready");
    const goPath = join(root, "go");
    const resultPath = join(root, "a-result.json");
    const preloadPath = join(root, "preload.cjs");
    const childAPath = join(root, "childA.ts");
    const childBPath = join(root, "childB.ts");

    writeFileSync(
      preloadPath,
      [
        'const fs = require("node:fs");',
        "const origMkdir = fs.mkdirSync;",
        "const target = process.env.TW_PAUSE_TARGET;",
        "if (target) {",
        "  fs.mkdirSync = function (p) {",
        "    const r = origMkdir.apply(fs, arguments);",
        '    if (typeof p === "string" && p === target && !globalThis.__twPaused) {',
        "      globalThis.__twPaused = true;",
        "      fs.writeFileSync(process.env.TW_READY, String(process.pid));",
        "      const cell = new Int32Array(new SharedArrayBuffer(4));",
        "      const deadline = Date.now() + 25000;",
        "      while (!fs.existsSync(process.env.TW_GO) && Date.now() < deadline) {",
        "        Atomics.wait(cell, 0, 0, 25);",
        "      }",
        "    }",
        "    return r;",
        "  };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childAPath,
      [
        'const fs = await import("node:fs");',
        "const core = await import(process.env.TW_CORE_PATH);",
        "try {",
        "  const run = core.createRun(process.env.TW_PROJECT, {",
        "    xdgDataHome: process.env.TW_XDG,",
        '    runId: "run-race",',
        '    goal: "A-goal",',
        "  });",
        "  fs.writeFileSync(process.env.TW_RESULT, JSON.stringify({ ok: true, goal: run.goal }));",
        '  console.log("A OK goal=" + run.goal);',
        "} catch (error) {",
        "  fs.writeFileSync(",
        "    process.env.TW_RESULT,",
        "    JSON.stringify({",
        "      ok: false,",
        "      code: error && error.code !== undefined ? String(error.code) : null,",
        "      message: error instanceof Error ? error.message : String(error),",
        "    }),",
        "  );",
        '  console.log("A THREW code=" + (error && error.code) + " msg=" + (error instanceof Error ? error.message : String(error)));',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childBPath,
      [
        "const core = await import(process.env.TW_CORE_PATH);",
        "const opts = { xdgDataHome: process.env.TW_XDG };",
        'const run = core.createRun(process.env.TW_PROJECT, { ...opts, runId: "run-race", goal: "B-goal" });',
        'core.appendBoardMessage(run.runDir, { from: "coordinator", text: "B-post-survives" }, opts);',
        'core.addMember(run.runDir, { name: "bob" }, opts);',
        "console.log(",
        '  "B OK goal=" + run.goal +',
        '  " board=" + core.readBoard(run.runDir, 0, opts).length +',
        '  " members=" + core.loadMembers(run.runDir, opts).members.map((m) => m.name).join(","),',
        ");",
        "",
      ].join("\n"),
    );

    const child = spawn(
      process.execPath,
      ["--preload", preloadPath, childAPath],
      {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
          TW_PAUSE_TARGET: runDir,
          TW_READY: readyPath,
          TW_GO: goPath,
          TW_RESULT: resultPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let aStdout = "";
    let aStderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      aStdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      aStderr += String(chunk);
    });
    const closePromise = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });
    const releaseChild = (): void => {
      try {
        writeFileSync(goPath, "go");
      } catch {
        // Temp root may already be removed on hard teardown; nothing to release.
      }
    };

    try {
      const paused = await waitFor(
        () => existsSync(readyPath) || child.exitCode !== null,
        15_000,
      );
      if (!existsSync(readyPath)) {
        releaseChild();
        child.kill("SIGKILL");
        throw new Error(
          `paused creator never reached mkdir pause: paused=${String(paused)} exit=${String(child.exitCode)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 500)}`,
        );
      }
      expect(readdirSync(runDir)).toEqual([]);

      const aged = new Date(Date.now() - 5 * 60_000);
      utimesSync(runDir, aged, aged);
      const b = spawnSync(process.execPath, [childBPath], {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(
        b.status,
        `successor createRun must publish: stdout=${String(b.stdout).trim()} stderr=${String(b.stderr).trim().slice(0, 500)}`,
      ).toBe(0);
      expect(String(b.stdout)).toContain("B OK goal=B-goal board=1 members=coordinator,bob");
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
      expect(
        loadMembers(runDir, opts).members.map((member) => member.name).sort(),
      ).toEqual(["bob", "coordinator"]);

      const beforeResume = {
        runJson: readFileSync(join(runDir, "run.json")),
        board: readFileSync(join(runDir, "board.jsonl")),
        members: readFileSync(join(runDir, "members.json")),
      };
      expect(existsSync(join(runDir, "create-owner"))).toBe(false);

      releaseChild();
      const aExit = await Promise.race([
        closePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
      if (aExit === null) {
        child.kill("SIGKILL");
        throw new Error(`paused creator did not exit after release; stdout=${aStdout.trim()}`);
      }

      expect(existsSync(resultPath)).toBe(true);
      const aResult = JSON.parse(readFileSync(resultPath, "utf8")) as {
        ok: boolean;
        code?: string | null;
      };
      expect(
        aResult.ok,
        `resumed creator must fail closed after successor published: ${JSON.stringify(aResult)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 300)}`,
      ).toBe(false);

      expect(readFileSync(join(runDir, "run.json")).equals(beforeResume.runJson)).toBe(true);
      expect(readFileSync(join(runDir, "board.jsonl")).equals(beforeResume.board)).toBe(true);
      expect(readFileSync(join(runDir, "members.json")).equals(beforeResume.members)).toBe(true);
      expect(existsSync(join(runDir, "create-owner"))).toBe(false);
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
    } finally {
      releaseChild();
      if (child.exitCode === null) {
        const exited = await waitFor(() => child.exitCode !== null, 1_000);
        if (!exited) child.kill("SIGKILL");
      }
    }
  }, 40_000);

  test("a creator paused after claimFreshRunDir before create-owner fails closed without overwriting successor (#580)", async () => {
    const { root, xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const runId = "run-race-marker";
    const runDir = resolveRunDir(project, runId, opts);
    const markerPath = join(runDir, "create-owner");
    const readyPath = join(root, "ready");
    const goPath = join(root, "go");
    const resultPath = join(root, "a-result.json");
    const preloadPath = join(root, "preload.cjs");
    const childAPath = join(root, "childA.ts");
    const childBPath = join(root, "childB.ts");

    writeFileSync(
      preloadPath,
      [
        'const fs = require("node:fs");',
        "const origOpenSync = fs.openSync;",
        "const target = process.env.TW_PAUSE_OPEN_TARGET;",
        "if (target) {",
        "  fs.openSync = function (p) {",
        '    if (typeof p === "string" && p === target && !globalThis.__twPausedOpen) {',
        "      globalThis.__twPausedOpen = true;",
        "      fs.writeFileSync(process.env.TW_READY, String(process.pid));",
        "      const cell = new Int32Array(new SharedArrayBuffer(4));",
        "      const deadline = Date.now() + 25000;",
        "      while (!fs.existsSync(process.env.TW_GO) && Date.now() < deadline) {",
        "        Atomics.wait(cell, 0, 0, 25);",
        "      }",
        "    }",
        "    return origOpenSync.apply(fs, arguments);",
        "  };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childAPath,
      [
        'const fs = await import("node:fs");',
        "const core = await import(process.env.TW_CORE_PATH);",
        "try {",
        "  const run = core.createRun(process.env.TW_PROJECT, {",
        "    xdgDataHome: process.env.TW_XDG,",
        '    runId: "run-race-marker",',
        '    goal: "A-goal",',
        "  });",
        "  fs.writeFileSync(process.env.TW_RESULT, JSON.stringify({ ok: true, goal: run.goal }));",
        '  console.log("A OK goal=" + run.goal);',
        "} catch (error) {",
        "  fs.writeFileSync(",
        "    process.env.TW_RESULT,",
        "    JSON.stringify({",
        "      ok: false,",
        "      code: error && error.code !== undefined ? String(error.code) : null,",
        "      message: error instanceof Error ? error.message : String(error),",
        "    }),",
        "  );",
        '  console.log("A THREW code=" + (error && error.code) + " msg=" + (error instanceof Error ? error.message : String(error)));',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      childBPath,
      [
        "const core = await import(process.env.TW_CORE_PATH);",
        "const opts = { xdgDataHome: process.env.TW_XDG };",
        'const run = core.createRun(process.env.TW_PROJECT, { ...opts, runId: "run-race-marker", goal: "B-goal" });',
        'core.appendBoardMessage(run.runDir, { from: "coordinator", text: "B-post-survives" }, opts);',
        'core.addMember(run.runDir, { name: "bob" }, opts);',
        "console.log(",
        '  "B OK goal=" + run.goal +',
        '  " board=" + core.readBoard(run.runDir, 0, opts).length +',
        '  " members=" + core.loadMembers(run.runDir, opts).members.map((m) => m.name).join(","),',
        ");",
        "",
      ].join("\n"),
    );

    const child = spawn(
      process.execPath,
      ["--preload", preloadPath, childAPath],
      {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
          TW_PAUSE_OPEN_TARGET: markerPath,
          TW_READY: readyPath,
          TW_GO: goPath,
          TW_RESULT: resultPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let aStdout = "";
    let aStderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      aStdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      aStderr += String(chunk);
    });
    const closePromise = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });
    const releaseChild = (): void => {
      try {
        writeFileSync(goPath, "go");
      } catch {
        // Temp root may already be removed on hard teardown; nothing to release.
      }
    };

    try {
      const paused = await waitFor(
        () => existsSync(readyPath) || child.exitCode !== null,
        15_000,
      );
      if (!existsSync(readyPath)) {
        releaseChild();
        child.kill("SIGKILL");
        throw new Error(
          `paused creator never reached marker open pause: paused=${String(paused)} exit=${String(child.exitCode)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 500)}`,
        );
      }
      expect(readdirSync(runDir)).toEqual([]);

      const aged = new Date(Date.now() - 5 * 60_000);
      utimesSync(runDir, aged, aged);
      const b = spawnSync(process.execPath, [childBPath], {
        env: {
          ...scrubbedEnv(),
          TW_CORE_PATH: CORE_PATH,
          TW_PROJECT: project,
          TW_XDG: xdg,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(
        b.status,
        `successor createRun must publish: stdout=${String(b.stdout).trim()} stderr=${String(b.stderr).trim().slice(0, 500)}`,
      ).toBe(0);
      expect(String(b.stdout)).toContain("B OK goal=B-goal board=1 members=coordinator,bob");
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
      expect(
        loadMembers(runDir, opts).members.map((member) => member.name).sort(),
      ).toEqual(["bob", "coordinator"]);

      const beforeResume = {
        runJson: readFileSync(join(runDir, "run.json")),
        board: readFileSync(join(runDir, "board.jsonl")),
        members: readFileSync(join(runDir, "members.json")),
      };
      expect(existsSync(markerPath)).toBe(false);

      releaseChild();
      const aExit = await Promise.race([
        closePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
      if (aExit === null) {
        child.kill("SIGKILL");
        throw new Error(`paused creator did not exit after release; stdout=${aStdout.trim()}`);
      }

      expect(existsSync(resultPath)).toBe(true);
      const aResult = JSON.parse(readFileSync(resultPath, "utf8")) as {
        ok: boolean;
        code?: string | null;
      };
      expect(
        aResult.ok,
        `resumed creator must fail closed after successor published: ${JSON.stringify(aResult)} stdout=${aStdout.trim()} stderr=${aStderr.trim().slice(0, 300)}`,
      ).toBe(false);

      expect(readFileSync(join(runDir, "run.json")).equals(beforeResume.runJson)).toBe(true);
      expect(readFileSync(join(runDir, "board.jsonl")).equals(beforeResume.board)).toBe(true);
      expect(readFileSync(join(runDir, "members.json")).equals(beforeResume.members)).toBe(true);
      expect(existsSync(markerPath)).toBe(false);
      expect(loadRun(runDir, opts).goal).toBe("B-goal");
      expect(readBoard(runDir, 0, opts).map((message) => message.text)).toEqual([
        "B-post-survives",
      ]);
    } finally {
      releaseChild();
      if (child.exitCode === null) {
        const exited = await waitFor(() => child.exitCode !== null, 1_000);
        if (!exited) child.kill("SIGKILL");
      }
    }
  }, 40_000);
});

describe("P3 #579 board parser and validateSinceSeq reject unsafe integers", () => {
  const UNSAFE_SEQ = 2 ** 53;

  test("readBoard rejects a stored board line with an unsafe-integer seq (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-read", ...opts });
    writeFileSync(join(run.runDir, "board.jsonl"), `${boardLine(UNSAFE_SEQ, "seed")}\n`);
    const error = captureRunError(() => readBoard(run.runDir, 0, opts));
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_board_message");
  });

  test("readBoard rejects an unsafe-integer sinceSeq before parsing the board (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-since", ...opts });
    const error = captureRunError(() => readBoard(run.runDir, UNSAFE_SEQ, opts));
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("invalid_input");
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);
  });

  test("appendBoardMessage refuses an unsafe-seq board without writing; repair heals and seq restarts at 1 (#579)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-579-append", ...opts });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, `${boardLine(UNSAFE_SEQ, "seed")}\n`);
    const before = readFileSync(boardPath);

    const appendError = captureRunError(() =>
      appendBoardMessage(run.runDir, { from: "coordinator", text: "next" }, opts),
    );
    expect(appendError).toBeInstanceOf(RunError);
    expect(appendError?.code).toBe("invalid_board_message");
    expect(readFileSync(boardPath).equals(before)).toBe(true);

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(0);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    const appended = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "restarted" },
      opts,
    );
    expect(appended.seq).toBe(1);
    expect(readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:restarted",
    ]);
  });
});

describe("P3 #578 crash-window rename-aside trash is swept or surfaced", () => {
  test("residual .orphan-<pid>-<hex> dir trash is swept by a later operation or surfaced by listRunsDetailed (#578)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const healthy = createRun(project, { runId: "healthy", ...opts });
    const deadPid = findDeadPid();
    const storeDir = dirname(healthy.runDir);
    const orphanTrash = join(storeDir, `trashleak.orphan-${deadPid}-a1b2c3d4e5f6`);
    mkdirSync(orphanTrash, { recursive: true });
    writeFileSync(join(orphanTrash, "board.jsonl"), "reaped payload\n");
    writeFileSync(join(orphanTrash, "run.json"), "{}");
    const aged = agedDate();
    utimesSync(join(orphanTrash, "board.jsonl"), aged, aged);
    utimesSync(join(orphanTrash, "run.json"), aged, aged);
    utimesSync(orphanTrash, aged, aged);

    let listing = listRunsDetailed(project, opts);
    let resolved = !existsSync(orphanTrash) || listing.corrupt.length > 0;
    if (!resolved) {
      createRun(project, { runId: "later-op", ...opts });
      reapOrphanRunDir(healthy.runDir, opts);
      listing = listRunsDetailed(project, opts);
      resolved = !existsSync(orphanTrash) || listing.corrupt.length > 0;
    }
    expect(listing.runs.map((run) => run.runId)).toContain("healthy");
    expect(resolved).toBe(true);
  });

  test("residual .stale-<pid>-<hex> lock trash is swept by later activity or surfaced by listRunsDetailed (#578)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "staleplant", ...opts });
    const deadPid = findDeadPid();
    const staleLockTrash = join(run.runDir, `board.jsonl.lock.stale-${deadPid}-abcdef012345`);
    writeFileSync(staleLockTrash, `${deadPid}:deadbeefdeadbeefdeadbeefdeadbeef`);
    const aged = agedDate();
    utimesSync(staleLockTrash, aged, aged);

    let listing = listRunsDetailed(project, opts);
    let resolved = !existsSync(staleLockTrash) || listing.corrupt.length > 0;
    if (!resolved) {
      const posted = appendBoardMessage(
        run.runDir,
        { from: "coordinator", text: "later-activity" },
        opts,
      );
      expect(posted.seq).toBe(1);
      listing = listRunsDetailed(project, opts);
      resolved = !existsSync(staleLockTrash) || listing.corrupt.length > 0;
    }
    if (!existsSync(staleLockTrash)) {
      expect(listing.runs.map((entry) => entry.runId)).toContain("staleplant");
      expect(listing.corrupt).toEqual([]);
    }
    expect(resolved).toBe(true);
  });
});

describe("P3 #577 unswept quarantine atomic temp files", () => {
  test("stale board.jsonl.quarantine-*.log.tmp-* is swept by a later repairBoard (#577)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-577-board", ...opts });
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${boardLine(1, "ok")}\nnot-json\n`,
    );
    const deadPid = findDeadPid();
    const staleTmp = join(
      run.runDir,
      `board.jsonl.quarantine-${deadPid}-a1b2c3d4e5f6.log.tmp-${deadPid}-0123456789ab`,
    );
    writeFileSync(staleTmp, "stranded quarantine bytes");
    const aged = agedDate();
    utimesSync(staleTmp, aged, aged);

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(1);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    expect(existsSync(staleTmp)).toBe(false);
  });

  test("stale run.json/members.json quarantine temp files are swept by later repairs (#577)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-577-records", ...opts });
    const deadPid = findDeadPid();
    const aged = agedDate();

    writeFileSync(join(run.runDir, "run.json"), "garbage{");
    const staleRunTmp = join(
      run.runDir,
      `run.json.quarantine-${deadPid}-a1b2c3d4e5f6.log.tmp-${deadPid}-0123456789ab`,
    );
    writeFileSync(staleRunTmp, "stranded quarantine bytes");
    utimesSync(staleRunTmp, aged, aged);
    const runRepair = repairRun(run.runDir, { projectDir: project }, opts);
    expect(runRepair.restored).toBe(true);
    expect(existsSync(staleRunTmp)).toBe(false);

    writeFileSync(join(run.runDir, "members.json"), "{not json");
    const staleMembersTmp = join(
      run.runDir,
      `members.json.quarantine-${deadPid}-b1c2d3e4f5a6.log.tmp-${deadPid}-abcdef012345`,
    );
    writeFileSync(staleMembersTmp, "stranded quarantine bytes");
    utimesSync(staleMembersTmp, aged, aged);
    const membersRepair = repairMembers(run.runDir, opts);
    expect(membersRepair.restored).toBe(true);
    expect(existsSync(staleMembersTmp)).toBe(false);
  });
});

describe("P3 #576 quarantine bytes are byte-verbatim", () => {
  test("repairRun quarantines invalid-UTF-8 run.json bytes verbatim (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-run", ...opts });
    const original = Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from("GARBAGE{{{", "utf8"),
    ]);
    writeFileSync(join(run.runDir, "run.json"), original);
    const res = repairRun(run.runDir, { projectDir: project }, opts);
    expect(res.restored).toBe(true);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(original.toString("hex"));
  });

  test("repairMembers quarantines invalid-UTF-8 members.json bytes verbatim (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-members", ...opts });
    const original = Buffer.from([0xff, 0xc3, 0x28, 0x7b, 0x7b]);
    writeFileSync(join(run.runDir, "members.json"), original);
    const res = repairMembers(run.runDir, opts);
    expect(res.restored).toBe(true);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(original.toString("hex"));
  });

  test("repairBoard quarantines an unterminated invalid-UTF-8 dropped line verbatim without adding a newline (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-board", ...opts });
    const good = boardLine(1, "ok");
    const bad = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{broken"', "utf8")]);
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      Buffer.concat([Buffer.from(`${good}\n`, "utf8"), bad]),
    );
    const res = repairBoard(run.runDir, opts);
    expect(res.kept).toBe(1);
    expect(res.dropped).toBe(1);
    expect(res.quarantinePath).not.toBeNull();
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.toString("hex")).toBe(bad.toString("hex"));
    expect(readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:ok",
    ]);
  });

  test("repairBoard preserves invalid UTF-8 bytes of a terminated dropped line (#576)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-576-board-term", ...opts });
    const good = boardLine(1, "ok");
    const bad = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{broken"', "utf8")]);
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      Buffer.concat([Buffer.from(`${good}\n`, "utf8"), bad, Buffer.from("\n", "utf8")]),
    );
    const res = repairBoard(run.runDir, opts);
    expect(res.kept).toBe(1);
    expect(res.dropped).toBe(1);
    const quarantined = readFileSync(res.quarantinePath as string);
    expect(quarantined.includes(bad)).toBe(true);
    expect(quarantined.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });
});

describe("P3 #575 writeView/writePlan require a published, loadable run", () => {
  test("writeView/writePlan fail closed on a corrupt run.json without writing artifacts (#575)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const run = createRun(project, { runId: "run-575-corrupt", ...opts });
    const runPath = join(run.runDir, "run.json");
    writeFileSync(runPath, "NOTJSON{{{");

    const viewError = captureRunError(() => writeView(run.runDir, validView(), opts));
    expect(viewError).toBeInstanceOf(RunError);
    expect(viewError?.code).toBe("invalid_json");
    const planError = captureRunError(() => writePlan(run.runDir, validPlan(), opts));
    expect(planError).toBeInstanceOf(RunError);
    expect(planError?.code).toBe("invalid_json");
    expect(existsSync(join(run.runDir, "view.json"))).toBe(false);
    expect(existsSync(join(run.runDir, "plan.json"))).toBe(false);
    expect(readFileSync(runPath, "utf8")).toBe("NOTJSON{{{");
    expect(captureRunError(() => loadRun(run.runDir, opts))?.code).toBe("invalid_json");
  });

  test("writeView/writePlan fail closed on an unpublished orphan and leave it reapable (#575)", () => {
    const { xdg, project } = makeTemp();
    const opts = { xdgDataHome: xdg };
    const storeDir = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(project));
    const orphanDir = join(storeDir, "run-575-orphan");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, "board.jsonl"), "");
    const deadPid = findDeadPid();
    writeFileSync(
      join(orphanDir, "create-owner"),
      `${deadPid}:deadbeefdeadbeefdeadbeefdeadbeef`,
    );

    const viewError = captureRunError(() => writeView(orphanDir, validView(), opts));
    expect(viewError).toBeInstanceOf(RunError);
    expect(viewError?.code).toBe("not_found");
    const planError = captureRunError(() => writePlan(orphanDir, validPlan(), opts));
    expect(planError).toBeInstanceOf(RunError);
    expect(planError?.code).toBe("not_found");
    expect(existsSync(join(orphanDir, "view.json"))).toBe(false);
    expect(existsSync(join(orphanDir, "plan.json"))).toBe(false);

    expect(reapOrphanRunDir(orphanDir, opts)).toBe(true);
    expect(existsSync(orphanDir)).toBe(false);
    const reused = createRun(project, { runId: "run-575-orphan", ...opts });
    expect(reused.runId).toBe("run-575-orphan");
  });
});
