import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  appendBoardMessage,
  archiveChannel,
  assertModelAvailable,
  createChannel,
  createRun,
  detectStall,
  addMember,
  markMemberKilled,
  memberBySession,
  readBoard,
  repairRun,
  updateMember,
  loadMembers,
  type RunErrorCode,
} from "../../src/core/index.ts";

// Wave P2 core-store regression tests for #1111, #1112, #1113 and #1143.
const corePath = join(import.meta.dir, "../../src/core/index.ts");
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-r3-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): RunError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  const runError = caught as RunError;
  expect(runError.code).toBe(code);
  return runError;
}

function withPrototype<T>(props: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) {
        delete (Object.prototype as Record<string, unknown>)[key];
      } else {
        Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
  }
}

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function spawnBinder(scriptPath: string, input: Record<string, string>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, BIND_INPUT: JSON.stringify(input) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function waitForPath(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Wave P2 core-store regressions", () => {
  test("#1111 concurrent bindMemberSession across two runs allows only one binding", async () => {
    const { root, xdg, project, opts } = makeTemp();
    for (let i = 0; i < 100; i += 1) {
      const filler = createRun(project, {
        runId: `filler-${String(i).padStart(3, "0")}`,
        now: "2030-01-01T00:00:00.000Z",
        ...opts,
      });
      addMember(filler.runDir, { name: "filler-member" }, opts);
    }
    const pairs: Array<{ a: string; b: string }> = [];
    for (let t = 0; t < 5; t += 1) {
      const a = createRun(project, { runId: `run-a-${t}`, now: "2000-01-01T00:00:00.000Z", ...opts });
      const b = createRun(project, { runId: `run-b-${t}`, now: "2000-01-01T00:00:00.000Z", ...opts });
      addMember(a.runDir, { name: "alice" }, opts);
      addMember(b.runDir, { name: "bob", role: "monitor" }, opts);
      pairs.push({ a: a.runDir, b: b.runDir });
    }
    const scriptPath = join(root, "binder.ts");
    writeFileSync(
      scriptPath,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        `const core = await import(${JSON.stringify(corePath)});`,
        "const input = JSON.parse(process.env.BIND_INPUT ?? '{}');",
        "writeFileSync(input.ready, String(process.pid));",
        "while (!existsSync(input.go)) { await new Promise((resolve) => setTimeout(resolve, 1)); }",
        "try {",
        "  const member = core.bindMemberSession(input.runDir, input.member, input.sid, null, { xdgDataHome: input.xdg });",
        "  console.log(JSON.stringify({ ok: true, name: member.name, sessionID: member.sessionID, role: member.role }));",
        "} catch (error) {",
        "  console.log(JSON.stringify({ ok: false, code: error?.code, message: error?.message }));",
        "}",
      ].join("\n"),
    );

    for (let t = 0; t < 5; t += 1) {
      const sid = `ses_R3_RACE_${t}`;
      const go = join(root, `go-${t}`);
      const readyA = join(root, `ready-a-${t}`);
      const readyB = join(root, `ready-b-${t}`);
      const pair = pairs[t] as { a: string; b: string };
      const childA = spawnBinder(scriptPath, {
        runDir: pair.a,
        member: "alice",
        sid,
        xdg,
        go,
        ready: readyA,
      });
      const childB = spawnBinder(scriptPath, {
        runDir: pair.b,
        member: "bob",
        sid,
        xdg,
        go,
        ready: readyB,
      });
      await Promise.all([waitForPath(readyA), waitForPath(readyB)]);
      writeFileSync(go, "");
      const [resultA, resultB] = await Promise.all([childA, childB]);
      expect(resultA.status, resultA.stderr).toBe(0);
      expect(resultB.status, resultB.stderr).toBe(0);
      const parsedA = JSON.parse(resultA.stdout.trim()) as {
        ok: boolean;
        name?: string;
        sessionID?: string;
        code?: string;
        message?: string;
      };
      const parsedB = JSON.parse(resultB.stdout.trim()) as {
        ok: boolean;
        name?: string;
        sessionID?: string;
        code?: string;
        message?: string;
      };
      const successes = [parsedA, parsedB].filter((entry) => entry.ok);
      const failures = [parsedA, parsedB].filter((entry) => !entry.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.code).toBe("invalid_member");
      expect(failures[0]?.message).toContain(`session ${sid} is already bound to another member`);

      const boundA = memberBySession(pair.a, sid, opts);
      const boundB = memberBySession(pair.b, sid, opts);
      expect([boundA, boundB].filter((member) => member !== null)).toHaveLength(1);
      const winner = successes[0]?.name;
      expect(boundA?.name ?? null).toBe(winner === "alice" ? "alice" : null);
      expect(boundB?.name ?? null).toBe(winner === "bob" ? "bob" : null);
    }
  }, 60_000);

  test("#1112 appendBoardMessage refuses @#main, unknown and archived channel addresses before writing", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-channel-targets", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    archiveChannel(run.runDir, "ops", opts);

    const mainError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#main status" }, opts),
      "invalid_board_message",
    );
    expect(mainError.message).toContain("@#main");
    expect(mainError.message).toContain("@all");

    const unknownError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ghost ping" }, opts),
      "invalid_board_message",
    );
    expect(unknownError.message).toContain("unknown channel");

    const archivedError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ops ping" }, opts),
      "invalid_board_message",
    );
    expect(archivedError.message).toContain("archived channel");

    const explicitMain = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "status", mentions: ["@#main"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitMain.message).toContain("@all");

    const explicitGhost = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "ping", mentions: ["@#ghost"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitGhost.message).toContain("unknown channel");

    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    const reserved = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "@#all standup @#here roll call" },
      opts,
    );
    expect(reserved.channels).toEqual([]);
    expect(reserved.mentions).toEqual([]);
  });

  test("#1113 appendBoardMessage refuses unknown, killed and inactive member mentions before writing", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-member-mentions", ...opts });
    addMember(run.runDir, { name: "bob" }, opts);
    markMemberKilled(run.runDir, "bob", opts);
    addMember(run.runDir, { name: "carol" }, opts);
    updateMember(run.runDir, "carol", { state: "stopped" }, opts);

    const unknownError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@ghost hello" }, opts),
      "invalid_board_message",
    );
    expect(unknownError.message).toContain("unknown member");

    const killedError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@bob hello" }, opts),
      "invalid_board_message",
    );
    expect(killedError.message).toContain("killed member");

    const inactiveError = expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "@carol hello" }, opts),
      "invalid_board_message",
    );
    expect(inactiveError.message).toContain("inactive member");

    const explicitUnknown = expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "hello", mentions: ["ghost"] },
          opts,
        ),
      "invalid_board_message",
    );
    expect(explicitUnknown.message).toContain("unknown member");

    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    addMember(run.runDir, { name: "alpha-1" }, opts);
    const live = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "@alpha brief @all notice" },
      opts,
    );
    expect(live.mentions).toEqual(["alpha", "all"]);
    expect(live.seq).toBe(1);
  });

  test("#1143 exported core inputs read only own properties", () => {
    const { project, opts } = makeTemp();
    const run1 = createRun(project, { runId: "own-r1", ...opts });

    const inheritedChannel = expectCode(
      () =>
        createChannel(
          run1.runDir,
          Object.create({ name: "shadowchan", topic: "inherited-topic", creator: "coordinator" }) as {
            name: string;
          },
          opts,
        ),
      "invalid_member",
    );
    expect(inheritedChannel.message).toContain("channel name");
    const ownChannel = createChannel(
      run1.runDir,
      Object.assign(
        Object.create({ topic: "inherited-topic", creator: "ghost" }),
        { name: "ownchan" },
      ) as { name: string },
      opts,
    );
    expect(ownChannel).toMatchObject({ name: "ownchan", topic: "", creator: "coordinator" });
    const channelsAfter = loadMembers(run1.runDir, opts).channels;
    expect(channelsAfter.some((channel) => channel.name === "shadowchan")).toBe(false);
    expect(channelsAfter.filter((channel) => channel.name === "ownchan")).toHaveLength(1);

    expectCode(() => assertModelAvailable(Object.create({ quotaRemaining: 5 })), "invalid_input");
    expectCode(() => assertModelAvailable({ quotaRemaining: 0 }), "quota_exhausted");
    const inheritedCredits = Object.create({ useCredits: true, creditsAvailable: true });
    inheritedCredits.quotaRemaining = 0;
    expectCode(() => assertModelAvailable(inheritedCredits), "quota_exhausted");
    expect(() => assertModelAvailable({ quotaRemaining: 0, useCredits: true })).not.toThrow();
    expect(() => assertModelAvailable({ quotaRemaining: 0, creditsAvailable: true })).not.toThrow();
    expect(() => assertModelAvailable({ quotaRemaining: 5 })).not.toThrow();

    const run2 = createRun(project, { runId: "own-r2", ...opts });
    writeFileSync(join(run2.runDir, "run.json"), "not-json");
    expectCode(
      () =>
        repairRun(
          run2.runDir,
          Object.create({ projectDir: project, goal: "inherited-goal" }) as { projectDir: string },
          opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(join(run2.runDir, "run.json"), "utf8")).toBe("not-json");
    const repaired = repairRun(
      run2.runDir,
      Object.assign(
        Object.create({ goal: "inherited-goal", createdAt: "2020-01-01T00:00:00.000Z" }),
        { projectDir: project },
      ) as { projectDir: string },
      opts,
    );
    expect(repaired.restored).toBe(true);
    const rebuilt = JSON.parse(readFileSync(join(run2.runDir, "run.json"), "utf8")) as {
      goal?: string;
      createdAt?: string;
    };
    expect(rebuilt.goal).toBeUndefined();
    expect(rebuilt.createdAt).not.toBe("2020-01-01T00:00:00.000Z");

    const run3 = createRun(project, { runId: "own-r3", ...opts });
    addMember(run3.runDir, { name: "alice", role: "worker" }, opts);
    const alice = loadMembers(run3.runDir, opts).members.find((member) => member.name === "alice");
    expect(alice).toBeDefined();
    const inheritedStall = detectStall(
      Object.create({
        members: [alice],
        board: [{ seq: 1, from: "coordinator", text: "hi", mentions: [], channel: "main", channels: [], kind: "message" }],
        channels: [],
        doneSeq: null,
      }),
    );
    expect(inheritedStall.stalled).toBe(false);
    expect(inheritedStall.summary).toBe("not stalled: no live non-monitor members");
  });

  test("#1143 exported core inputs ignore in-process Object.prototype properties", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "own-proto-r1", ...opts });
    const corruptRun = createRun(project, { runId: "own-proto-r2", ...opts });
    writeFileSync(join(corruptRun.runDir, "run.json"), "not-json");
    addMember(run.runDir, { name: "alice", role: "worker" }, opts);
    const alice = loadMembers(run.runDir, opts).members.find((member) => member.name === "alice");

    const results = withPrototype(
      {
        name: "protoshadow",
        topic: "proto-topic",
        creator: "ghost",
        quotaRemaining: 5,
        useCredits: true,
        creditsAvailable: true,
        projectDir: project,
        goal: "proto-goal",
        createdAt: "2020-01-01T00:00:00.000Z",
        members: [alice],
        board: [],
        channels: [],
        doneSeq: null,
      },
      () => {
        const channelError = expectCode(
          () => createChannel(run.runDir, {} as { name: string }, opts),
          "invalid_member",
        );
        const availabilityError = expectCode(
          () => assertModelAvailable({} as { quotaRemaining: number }),
          "invalid_input",
        );
        const exhaustedError = expectCode(
          () => assertModelAvailable({ quotaRemaining: 0 }),
          "quota_exhausted",
        );
        const repairError = expectCode(
          () => repairRun(corruptRun.runDir, {} as { projectDir: string }, opts),
          "invalid_input",
        );
        const stall = detectStall(Object.create(Object.prototype));
        return { channelError, availabilityError, exhaustedError, repairError, stall };
      },
    );
    expect(results.channelError.message).toContain("channel name");
    expect(results.availabilityError.message).toContain("quotaRemaining");
    expect(results.exhaustedError.message).toContain("quota exhausted");
    expect(results.repairError.message).toContain("projectDir");
    expect(results.stall.stalled).toBe(false);
    expect(results.stall.summary).toBe("not stalled: no live non-monitor members");
    expect(loadMembers(run.runDir, opts).channels.some((channel) => channel.name === "protoshadow")).toBe(false);
    expect(readFileSync(join(corruptRun.runDir, "run.json"), "utf8")).toBe("not-json");
  });
});
