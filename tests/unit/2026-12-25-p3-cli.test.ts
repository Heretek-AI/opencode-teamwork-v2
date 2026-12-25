import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliIO } from "../../src/cli/index.ts";
import {
  RunError,
  addMember,
  createRun,
  getMember,
  listMembers,
  loadRun,
  readBoard,
  readBoardForChannel,
  setWorkflowTier,
  writePlan,
  writeView,
} from "../../src/core/index.ts";

// Wave P3 cluster p3-cli (2026-12-25) RED regression tests:
// #704 wake raw member arg / coordinator alias bypass + non-canonical doorbell
// #705 add reserved names all/coordinator/coordinator-* must be usage exit 2
// #706 board --member @/@@ normalize to blank -> usage exit 2
// #726 add --brief leaves no partial member when board append fails
// #727 tiers rejects reserved inherit alias in CLI and core
// #728 post malformed author names -> usage exit 2 (shape only; runtime stays 1)
// #754 board --channel matches core channel normalization
// #745 board-health gate on CLI add (non-brief)/land and core writeView/writePlan

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-cli-${label}-`));
  tempRoots.push(root);
  return root;
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra },
    out,
    err,
  };
}

interface RealRunFixture {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  home: string;
  env: Record<string, string | undefined>;
  handle: ReturnType<typeof createRun>;
}

function makeRealRun(label: string, goal = `goal ${label}`): RealRunFixture {
  const root = makeTemp(label);
  const project = join(root, "proj");
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  const handle = createRun(project, { goal, xdgDataHome: xdg });
  return { root, xdg, cfg, project, home, env, handle };
}

function expectUsageError(
  result: { code: number; out: readonly string[]; err: readonly string[] },
  label: string,
): void {
  expect(
    result.code,
    `${label}: exit code (out=${JSON.stringify(result.out)} err=${JSON.stringify(result.err)})`,
  ).toBe(2);
  expect(result.out, `${label}: stdout must be empty`).toEqual([]);
  expect(result.err[0], `${label}: stderr must start with ERROR:`).toStartWith("ERROR:");
  expect(
    result.err.some((line) => line.startsWith("Usage:")),
    `${label}: stderr must include a Usage: line; got ${JSON.stringify(result.err)}`,
  ).toBe(true);
}

function expectRuntimeError(
  result: { code: number; out: readonly string[]; err: readonly string[] },
  label: string,
): void {
  expect(
    result.code,
    `${label}: exit code (out=${JSON.stringify(result.out)} err=${JSON.stringify(result.err)})`,
  ).toBe(1);
  expect(result.out, `${label}: stdout must be empty`).toEqual([]);
  expect(result.err[0], `${label}: stderr must start with ERROR:`).toStartWith("ERROR:");
  expect(
    result.err.some((line) => line.startsWith("Usage:")),
    `${label}: runtime failure must not print Usage: ${JSON.stringify(result.err)}`,
  ).toBe(false);
}

function expectRunError(
  fn: () => unknown,
  expected: { code: RunError["code"]; message?: RegExp },
  label: string,
): RunError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof RunError)) {
    throw new Error(
      `${label}: expected RunError(${expected.code}) but got ${
        thrown === undefined ? "a normal return" : String(thrown)
      }`,
    );
  }
  expect(thrown.code, `${label}: RunError code`).toBe(expected.code);
  if (expected.message !== undefined) {
    expect(thrown.message, `${label}: RunError message`).toMatch(expected.message);
  }
  return thrown;
}

function validPlanFixture(): Record<string, unknown> {
  return {
    goal: { title: "four word plan title", line: "short line" },
    tasks: { alice: "do" },
    threads: [{ id: "t1", title: "T", goal: "G", tasks: "x" }],
  };
}

function validViewFixture(): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: 1,
    updated_at: "2026-12-25T00:00:00.000Z",
    headline: "h",
    phase: { label: "p", index: 0, total: 1 },
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    goal: "g",
    running_summary: "s",
    threads: [{ id: "t1" }],
  };
}

describe("#704 CLI wake canonicalizes the resolved member identity", () => {
  test("#704 wake rejects coordinator and every normalized alias with exit 1 ERROR and no board post", async () => {
    const fx = makeRealRun("704-coord-alias");
    // Exact coordinator is the existing #658(B) control; the aliases below
    // resolve to the same coordinator record through normalized getMember.
    const aliases = ["coordinator", "Coordinator", "@coordinator", "@@coordinator", " coordinator "];
    for (const alias of aliases) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["wake", fx.handle.runId, alias, "--project", fx.project], cap.io);
      expect(
        code,
        `wake ${JSON.stringify(alias)} must exit 1: out=${JSON.stringify(cap.out)} err=${JSON.stringify(cap.err)}`,
      ).toBe(1);
      expect(cap.out, `wake ${JSON.stringify(alias)} must print nothing`).toEqual([]);
      expect(cap.err[0], `wake ${JSON.stringify(alias)} must print ERROR`).toStartWith("ERROR:");
      expect(
        cap.err.join("\n").toLowerCase(),
        `wake ${JSON.stringify(alias)} error must mention coordinator`,
      ).toContain("coordinator");
      expect(
        readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }),
        `wake ${JSON.stringify(alias)} must post nothing`,
      ).toEqual([]);
    }
  });

  test("#704 wake \" alice\" posts canonical @alice wake doorbell and board --member alice sees it", async () => {
    const fx = makeRealRun("704-space-alice");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });

    const wake = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["wake", fx.handle.runId, " alice", "--project", fx.project], wake.io);
    expect(
      code,
      `wake " alice" must exit 0: out=${JSON.stringify(wake.out)} err=${JSON.stringify(wake.err)}`,
    ).toBe(0);
    expect(wake.err).toEqual([]);
    expect(wake.out, "wake must use the resolved canonical member name").toEqual([
      "#1 coordinator: @alice wake",
    ]);

    const messages = readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg });
    expect(messages.map((m) => `${m.from}: ${m.text}`)).toEqual(["coordinator: @alice wake"]);
    expect(messages[0]?.mentions, "the posted doorbell must parse as a wake mention").toContain(
      "alice",
    );

    const board = captureIO({ env: fx.env, projectDir: fx.project });
    const boardCode = await main(
      ["board", fx.handle.runId, "--member", "alice", "--project", fx.project],
      board.io,
    );
    expect(boardCode, `board --member alice must exit 0: err=${JSON.stringify(board.err)}`).toBe(0);
    expect(board.out).toEqual(["#1 coordinator: @alice wake"]);
    expect(board.err).toEqual([]);
  });
});

describe("#705 CLI add reserved names are usage errors", () => {
  test("#705 add all/coordinator/coordinator-x exit 2 ERROR+Usage before mutation; Bad_Name and valid add controls", async () => {
    const fx = makeRealRun("705-reserved");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    for (const name of ["all", "coordinator", "coordinator-x"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["add", fx.handle.runId, name, "--project", fx.project], cap.io);
      expectUsageError({ code, out: cap.out, err: cap.err }, `add reserved ${name}`);
      expect(readFileSync(membersPath, "utf8"), `add ${name} must not mutate members.json`).toBe(
        before,
      );
    }

    const badName = captureIO({ env: fx.env, projectDir: fx.project });
    const badNameCode = await main(
      ["add", fx.handle.runId, "Bad_Name", "--project", fx.project],
      badName.io,
    );
    expectUsageError(
      { code: badNameCode, out: badName.out, err: badName.err },
      "add Bad_Name control",
    );
    expect(readFileSync(membersPath, "utf8")).toBe(before);

    const valid = captureIO({ env: fx.env, projectDir: fx.project });
    const validCode = await main(
      ["add", fx.handle.runId, "alice", "--project", fx.project],
      valid.io,
    );
    expect(
      validCode,
      `valid add must stay exit 4: out=${JSON.stringify(valid.out)} err=${JSON.stringify(valid.err)}`,
    ).toBe(4);
    expect(valid.out[0]).toContain("added-unbound alice");
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
      "alice",
    ]);
  });
});

describe("#706 CLI board --member rejects values that normalize blank", () => {
  test("#706 board --member @/@@/@@@ exit 2 ERROR+Usage; blank and valid member controls", async () => {
    const fx = makeRealRun("706-member-blank");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const post = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", "@alice hello", "--project", fx.project],
        post.io,
      ),
    ).toBe(0);

    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");
    const invalidCases: Array<[string, string[]]> = [
      ["@", ["--member", "@"]],
      ["@@", ["--member", "@@"]],
      ["@@@", ["--member", "@@@"]],
      ["inline @", ["--member=@"]],
    ];
    for (const [label, flags] of invalidCases) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["board", fx.handle.runId, ...flags, "--project", fx.project], cap.io);
      expectUsageError({ code, out: cap.out, err: cap.err }, `board ${label}`);
      expect(readFileSync(boardPath, "utf8"), `board ${label} must not mutate board`).toBe(
        boardBefore,
      );
    }

    const blank = captureIO({ env: fx.env, projectDir: fx.project });
    const blankCode = await main(
      ["board", fx.handle.runId, "--member", " ", "--project", fx.project],
      blank.io,
    );
    expectUsageError(
      { code: blankCode, out: blank.out, err: blank.err },
      "board --member blank control",
    );

    for (const memberArg of ["alice", "@alice"]) {
      const ok = captureIO({ env: fx.env, projectDir: fx.project });
      const okCode = await main(
        ["board", fx.handle.runId, "--member", memberArg, "--project", fx.project],
        ok.io,
      );
      expect(
        okCode,
        `board --member ${JSON.stringify(memberArg)} must stay exit 0: err=${JSON.stringify(ok.err)}`,
      ).toBe(0);
      expect(ok.out).toEqual(["#1 coordinator: @alice hello"]);
      expect(ok.err).toEqual([]);
    }
  });
});

describe("#726 CLI add --brief is atomic when the board append fails", () => {
  test("#726 read-only board.jsonl leaves no partial member and retry succeeds after chmod 644", async () => {
    const fx = makeRealRun("726-brief-readonly");
    const membersPath = join(fx.handle.runDir, "members.json");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const membersBefore = readFileSync(membersPath, "utf8");

    chmodSync(boardPath, 0o444);
    try {
      const failed = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["add", fx.handle.runId, "partial", "--brief", "hello partial", "--project", fx.project],
        failed.io,
      );
      expectRuntimeError(
        { code, out: failed.out, err: failed.err },
        "add --brief on read-only board",
      );
      expect(failed.err.join("\n").toLowerCase()).toContain("board");
      expect(
        readFileSync(membersPath, "utf8"),
        "failed add --brief must leave members.json unchanged",
      ).toBe(membersBefore);
      expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
        "coordinator",
      ]);
      expect(readFileSync(boardPath, "utf8"), "brief must not land on read-only board").toBe("");
    } finally {
      chmodSync(boardPath, 0o644);
    }

    const retry = captureIO({ env: fx.env, projectDir: fx.project });
    const retryCode = await main(
      ["add", fx.handle.runId, "partial", "--brief", "retry partial", "--project", fx.project],
      retry.io,
    );
    expect(
      retryCode,
      `retry after chmod 644 must exit 4: out=${JSON.stringify(retry.out)} err=${JSON.stringify(retry.err)}`,
    ).toBe(4);
    expect(retry.out[0]).toContain("added-unbound partial");
    const member = getMember(fx.handle.runDir, "partial", { xdgDataHome: fx.xdg });
    expect(member.state).toBe("waiting");
    expect(
      readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map(
        (m) => `${m.from}: ${m.text}`,
      ),
    ).toEqual(["coordinator: @partial retry partial"]);
  });
});

describe("#727 CLI/core tiers reject the reserved inherit alias", () => {
  test("#727 CLI tiers rejects inherit set and --clear with exit 2 ERROR+Usage; default tier control works", async () => {
    const fx = makeRealRun("727-cli-inherit");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    const set = captureIO({ env: fx.env, projectDir: fx.project });
    const setCode = await main(
      ["tiers", fx.handle.runId, "inherit", "p/m", "--project", fx.project],
      set.io,
    );
    expectUsageError({ code: setCode, out: set.out, err: set.err }, "tiers inherit set");
    expect(set.err.join("\n").toLowerCase()).toContain("inherit");
    expect(set.err.join("\n")).toMatch(/caller|alias|reserved/i);
    expect(readFileSync(runJsonPath, "utf8"), "rejected inherit set must not mutate run.json").toBe(
      before,
    );
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    const clear = captureIO({ env: fx.env, projectDir: fx.project });
    const clearCode = await main(
      ["tiers", fx.handle.runId, "--clear", "inherit", "--project", fx.project],
      clear.io,
    );
    expectUsageError({ code: clearCode, out: clear.out, err: clear.err }, "tiers inherit clear");
    expect(clear.err.join("\n").toLowerCase()).toContain("inherit");
    expect(
      readFileSync(runJsonPath, "utf8"),
      "rejected inherit clear must not mutate run.json",
    ).toBe(before);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    const ok = captureIO({ env: fx.env, projectDir: fx.project });
    const okCode = await main(
      ["tiers", fx.handle.runId, "default", "p/m", "--project", fx.project],
      ok.io,
    );
    expect(
      okCode,
      `valid tier set must exit 0: out=${JSON.stringify(ok.out)} err=${JSON.stringify(ok.err)}`,
    ).toBe(0);
    expect(ok.out).toEqual(["default=p/m"]);
    expect(ok.err).toEqual([]);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toEqual({
      default: { id: "m", providerID: "p" },
    });

    const list = captureIO({ env: fx.env, projectDir: fx.project });
    const listCode = await main(
      ["tiers", fx.handle.runId, "--list", "--project", fx.project],
      list.io,
    );
    expect(listCode).toBe(0);
    expect(list.out).toEqual(["default=p/m"]);
    expect(list.err).toEqual([]);
  });

  test("#727 core setWorkflowTier rejects inherit with RunError invalid_member and leaves run.json unchanged; default control works", () => {
    const fx = makeRealRun("727-core-inherit");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    const error = expectRunError(
      () =>
        setWorkflowTier(
          fx.handle.runDir,
          "inherit",
          { id: "m", providerID: "p" },
          { xdgDataHome: fx.xdg },
        ),
      { code: "invalid_member", message: /inherit/i },
      "core setWorkflowTier inherit",
    );
    expect(error.message).toMatch(/caller|alias|reserved/i);
    expect(readFileSync(runJsonPath, "utf8"), "rejected inherit must not mutate run.json").toBe(
      before,
    );
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    expect(
      setWorkflowTier(
        fx.handle.runDir,
        "default",
        { id: "m", providerID: "p" },
        { xdgDataHome: fx.xdg },
      ),
    ).toEqual({ id: "m", providerID: "p" });
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toEqual({
      default: { id: "m", providerID: "p" },
    });
  });
});

describe("#728 CLI post validates author name shape as a usage error", () => {
  test("#728 post malformed authors exit 2 ERROR+Usage and post nothing; valid controls", async () => {
    const fx = makeRealRun("728-post-from");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");

    const malformed = ["Bad Name", "Alice", " --bogus", "_lead", "a".repeat(25), "@Alice", "@@"];
    for (const from of malformed) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["post", fx.handle.runId, from, "hi", "--project", fx.project], cap.io);
      expectUsageError(
        { code, out: cap.out, err: cap.err },
        `post malformed author ${JSON.stringify(from)}`,
      );
      expect(
        readFileSync(boardPath, "utf8"),
        `post malformed author ${JSON.stringify(from)} must post nothing`,
      ).toBe(boardBefore);
    }

    const coordinator = captureIO({ env: fx.env, projectDir: fx.project });
    const coordinatorCode = await main(
      ["post", fx.handle.runId, "coordinator", "hi", "--project", fx.project],
      coordinator.io,
    );
    expect(
      coordinatorCode,
      `post coordinator control must exit 0: out=${JSON.stringify(coordinator.out)} err=${JSON.stringify(coordinator.err)}`,
    ).toBe(0);
    expect(coordinator.out).toEqual(["#1 coordinator: hi"]);
    expect(coordinator.err).toEqual([]);

    const atAlice = captureIO({ env: fx.env, projectDir: fx.project });
    const atAliceCode = await main(
      ["post", fx.handle.runId, "@alice", "hello", "--project", fx.project],
      atAlice.io,
    );
    expect(
      atAliceCode,
      `post @alice (registered, valid shape after strip @) must exit 0: err=${JSON.stringify(atAlice.err)}`,
    ).toBe(0);
    expect(atAlice.out).toEqual(["#2 alice: hello"]);
    expect(atAlice.err).toEqual([]);

    // #312/#728: a valid-shape unregistered (non-system) author stays a
    // runtime registry refusal (exit 1, no Usage); only the static name-shape
    // validation moved to the CLI usage-error layer.
    const ghost = captureIO({ env: fx.env, projectDir: fx.project });
    const ghostCode = await main(
      ["post", fx.handle.runId, "ghost", "ping", "--project", fx.project],
      ghost.io,
    );
    expectRuntimeError(
      { code: ghostCode, out: ghost.out, err: ghost.err },
      "post unregistered ghost",
    );
    expect(ghost.err.join("\n")).toContain("unregistered board author: ghost");

    // System author exempt from the registry (#312, p2 #585) stays exit 0.
    const monitor = captureIO({ env: fx.env, projectDir: fx.project });
    const monitorCode = await main(
      ["post", fx.handle.runId, "monitor", "ping", "--project", fx.project],
      monitor.io,
    );
    expect(
      monitorCode,
      `post monitor system author must stay exit 0: err=${JSON.stringify(monitor.err)}`,
    ).toBe(0);
    expect(monitor.out).toEqual(["#3 monitor: ping"]);
    expect(monitor.err).toEqual([]);

    // Killed-author refusal stays runtime exit 1 (no Usage, no post).
    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["kill", fx.handle.runId, "alice", "--force", "--project", fx.project],
        kill.io,
      ),
    ).toBe(4);
    const killedPost = captureIO({ env: fx.env, projectDir: fx.project });
    const killedPostCode = await main(
      ["post", fx.handle.runId, "alice", "hi", "--project", fx.project],
      killedPost.io,
    );
    expectRuntimeError(
      { code: killedPostCode, out: killedPost.out, err: killedPost.err },
      "post killed alice",
    );
    expect(killedPost.err.join("\n")).toContain("killed member cannot post");

    const board = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["board", fx.handle.runId, "--project", fx.project], board.io)).toBe(0);
    expect(board.out).toEqual([
      "#1 coordinator: hi",
      "#2 alice: hello",
      "#3 monitor: ping",
    ]);
  });
});

describe("#754 CLI board --channel uses core channel normalization", () => {
  test("#754 board --channel ops prints stored \"@#Ops\" line matching core readBoardForChannel", async () => {
    const fx = makeRealRun("754-channel-normalize");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const lines = [
      {
        seq: 1,
        from: "coordinator",
        text: "legacy ops",
        mentions: [],
        channel: "@#Ops",
        channels: [],
        kind: "message",
      },
      {
        seq: 2,
        from: "coordinator",
        text: "dev line",
        mentions: [],
        channel: "dev",
        channels: [],
        kind: "message",
      },
      {
        seq: 3,
        from: "coordinator",
        text: "plain ops",
        mentions: [],
        channel: "ops",
        channels: [],
        kind: "message",
      },
    ];
    writeFileSync(boardPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

    const cases: Array<[string, number[]]> = [
      ["ops", [1, 3]],
      ["dev", [2]],
    ];
    for (const [channel, expectedSeqs] of cases) {
      const coreMessages = readBoardForChannel(fx.handle.runDir, channel, 0, {
        xdgDataHome: fx.xdg,
      });
      expect(coreMessages.map((m) => m.seq), `core readBoardForChannel(${channel})`).toEqual(
        expectedSeqs,
      );
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["board", fx.handle.runId, "--channel", channel, "--project", fx.project],
        cap.io,
      );
      expect(code, `board --channel ${channel} must exit 0: err=${JSON.stringify(cap.err)}`).toBe(0);
      expect(cap.err).toEqual([]);
      expect(
        cap.out,
        `board --channel ${channel} must match core readBoardForChannel`,
      ).toEqual(coreMessages.map((m) => `#${m.seq} ${m.from}: ${m.text}`));
    }

    const all = captureIO({ env: fx.env, projectDir: fx.project });
    const allCode = await main(
      ["board", fx.handle.runId, "--channel", "*", "--project", fx.project],
      all.io,
    );
    expect(allCode).toBe(0);
    expect(all.out).toEqual([
      "#1 coordinator: legacy ops",
      "#2 coordinator: dev line",
      "#3 coordinator: plain ops",
    ]);
  });
});

describe("#745 board-health gate on CLI add/land and core writeView/writePlan", () => {
  test("#745 CLI add (non-brief) and land fail closed on missing board.jsonl without mutation; recovery control", async () => {
    const fx = makeRealRun("745-cli-missing");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const membersPath = join(fx.handle.runDir, "members.json");

    const healthyAdd = captureIO({ env: fx.env, projectDir: fx.project });
    const healthyAddCode = await main(
      ["add", fx.handle.runId, "alice", "--project", fx.project],
      healthyAdd.io,
    );
    expect(
      healthyAddCode,
      `healthy add alice must stay exit 4: out=${JSON.stringify(healthyAdd.out)} err=${JSON.stringify(healthyAdd.err)}`,
    ).toBe(4);
    expect(healthyAdd.out[0]).toContain("added-unbound alice");
    const before = readFileSync(membersPath, "utf8");

    rmSync(boardPath);
    const status = captureIO({ env: fx.env, projectDir: fx.project });
    const statusCode = await main(["status", "--project", fx.project], status.io);
    expect(
      statusCode,
      `status must exit 1 on missing board: out=${JSON.stringify(status.out)} err=${JSON.stringify(status.err)}`,
    ).toBe(1);
    expect(status.out.join("\n")).toContain("missing");

    const addBob = captureIO({ env: fx.env, projectDir: fx.project });
    const addBobCode = await main(
      ["add", fx.handle.runId, "bob", "--project", fx.project],
      addBob.io,
    );
    expectRuntimeError({ code: addBobCode, out: addBob.out, err: addBob.err }, "add bob missing board");
    expect(addBob.err.join("\n").toLowerCase()).toContain("board");
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
      "alice",
    ]);
    expect(
      readFileSync(membersPath, "utf8"),
      "failed add on missing board must not mutate members.json",
    ).toBe(before);

    const land = captureIO({ env: fx.env, projectDir: fx.project });
    const landCode = await main(
      ["land", fx.handle.runId, "alice", "--project", fx.project],
      land.io,
    );
    expectRuntimeError({ code: landCode, out: land.out, err: land.err }, "land alice missing board");
    expect(land.err.join("\n").toLowerCase()).toContain("board");
    expect(
      getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).workspace.landed,
    ).not.toBe(true);
    expect(
      readFileSync(membersPath, "utf8"),
      "failed land on missing board must not mutate members.json",
    ).toBe(before);

    // Recovery control: a healthy empty board restored makes land work and the
    // member name remains reusable.
    writeFileSync(boardPath, "");
    const landOk = captureIO({ env: fx.env, projectDir: fx.project });
    const landOkCode = await main(
      ["land", fx.handle.runId, "alice", "--project", fx.project],
      landOk.io,
    );
    expect(
      landOkCode,
      `healthy land alice must exit 0: out=${JSON.stringify(landOk.out)} err=${JSON.stringify(landOk.err)}`,
    ).toBe(0);
    expect(landOk.out[0]).toContain("marked alice landed");
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).workspace.landed).toBe(
      true,
    );
    const addOk = captureIO({ env: fx.env, projectDir: fx.project });
    const addOkCode = await main(
      ["add", fx.handle.runId, "bob", "--project", fx.project],
      addOk.io,
    );
    expect(addOkCode).toBe(4);
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
      "alice",
      "bob",
    ]);
  });

  test("#745 CLI add and land fail closed on corrupt board.jsonl without mutation", async () => {
    const fx = makeRealRun("745-cli-corrupt");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const membersPath = join(fx.handle.runDir, "members.json");

    const healthyAdd = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["add", fx.handle.runId, "alice", "--project", fx.project], healthyAdd.io),
    ).toBe(4);
    const before = readFileSync(membersPath, "utf8");
    writeFileSync(boardPath, "not json\n");

    const addBob = captureIO({ env: fx.env, projectDir: fx.project });
    const addBobCode = await main(
      ["add", fx.handle.runId, "bob", "--project", fx.project],
      addBob.io,
    );
    expectRuntimeError({ code: addBobCode, out: addBob.out, err: addBob.err }, "add bob corrupt board");
    expect(addBob.err.join("\n").toLowerCase()).toContain("board");
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
      "alice",
    ]);
    expect(
      readFileSync(membersPath, "utf8"),
      "failed add on corrupt board must not mutate members.json",
    ).toBe(before);

    const land = captureIO({ env: fx.env, projectDir: fx.project });
    const landCode = await main(
      ["land", fx.handle.runId, "alice", "--project", fx.project],
      land.io,
    );
    expectRuntimeError({ code: landCode, out: land.out, err: land.err }, "land alice corrupt board");
    expect(land.err.join("\n").toLowerCase()).toContain("board");
    expect(
      getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).workspace.landed,
    ).not.toBe(true);
    expect(
      readFileSync(membersPath, "utf8"),
      "failed land on corrupt board must not mutate members.json",
    ).toBe(before);
  });

  test("#745 core writePlan/writeView fail closed on missing and corrupt board.jsonl; healthy control succeeds", () => {
    const fx = makeRealRun("745-core-view-plan");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const planPath = join(fx.handle.runDir, "plan.json");
    const viewPath = join(fx.handle.runDir, "view.json");
    const opts = { xdgDataHome: fx.xdg };
    const plan = validPlanFixture();
    const view = validViewFixture();

    // Healthy control: both core writers succeed and persist their artifacts.
    expect(writePlan(fx.handle.runDir, plan, opts) as unknown).toEqual(plan);
    expect(writeView(fx.handle.runDir, view, opts) as unknown).toEqual(view);
    const planRaw = readFileSync(planPath, "utf8");
    const viewRaw = readFileSync(viewPath, "utf8");

    rmSync(boardPath);
    expectRunError(
      () => writePlan(fx.handle.runDir, plan, opts),
      { code: "not_found", message: /board/i },
      "writePlan missing board",
    );
    expect(readFileSync(planPath, "utf8"), "failed writePlan must not rewrite plan.json").toBe(
      planRaw,
    );
    expectRunError(
      () => writeView(fx.handle.runDir, view, opts),
      { code: "not_found", message: /board/i },
      "writeView missing board",
    );
    expect(readFileSync(viewPath, "utf8"), "failed writeView must not rewrite view.json").toBe(
      viewRaw,
    );

    writeFileSync(boardPath, "not json\n");
    expectRunError(
      () => writePlan(fx.handle.runDir, plan, opts),
      { code: "invalid_board_message", message: /board/i },
      "writePlan corrupt board",
    );
    expect(readFileSync(planPath, "utf8")).toBe(planRaw);
    expectRunError(
      () => writeView(fx.handle.runDir, view, opts),
      { code: "invalid_board_message", message: /board/i },
      "writeView corrupt board",
    );
    expect(readFileSync(viewPath, "utf8")).toBe(viewRaw);
  });
});
