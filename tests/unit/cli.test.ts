import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  collectDoctorInfo,
  defaultPluginPath,
  defaultVersionProbe,
  doctorLines,
  incompleteMembers,
  main,
  normalizeBoardMessages,
  normalizeProbeResult,
  opencodeConfigPath,
  pluginPathForCliDir,
  PACKAGE_VERSION,
  parseExperimentalConfig,
  formatTierLine,
  memberStatusLine,
  normalizeStallReport,
  parseTierModelSpec,
  wakesCliMember,
  type CliIO,
  type CoreSeam,
  type DoctorInfo,
  type TierModelRef,
  type VersionProbeResult,
} from "../../src/cli/index.ts";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_GOAL_BYTES,
  addMember,
  appendBoardMessage,
  createChannel,
  createMemberWorkspace,
  createRun,
  getMember,
  listMembers,
  loadRun,
  messagesFor,
  readBoard,
  readBoardForChannel,
  subscribeMember,
  writePlan,
  writeView,
  type BoardMessage,
  type MemberModelRef,
} from "../../src/core/index.ts";
import {
  createRealRunFixture,
  createTempTracker,
  expectRunError,
  expectRuntimeError,
  gitExec,
  type RealRunFixture,
} from "./_helpers/cli.ts";

const PLUGIN_PATH = join(import.meta.dir, "../../src/plugin/index.ts");
const mergedTempTracker = createTempTracker("cli-merged");
afterEach(() => mergedTempTracker.cleanup());

function makeTemp(label: string): string {
  return mergedTempTracker.makeTemp(label);
}

function makeRealRun(label: string, goal?: string): RealRunFixture {
  return createRealRunFixture(makeTemp, label, goal);
}

function git(cwd: string, args: string[]): void {
  gitExec(cwd, args);
}

function errorOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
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

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l), ...extra }, out, err };
}

/** In-memory fake of the Team 1 core seam (coordinator swaps in the real store at integration). */
function fakeCore(seedGoal = "ship it"): { core: CoreSeam; lastEnv?: Record<string, string | undefined> } {
  const boards = new Map<string, { seq: number; from: string; text: string }[]>();
  const created: { runId: string; createdAt: string }[] = [];
  const holder: { core: CoreSeam; lastEnv?: Record<string, string | undefined> } = {
    core: {
      createRun: (input) => {
        holder.lastEnv = input.env;
        const runId = "run-fake";
        boards.set(runId, [
          { seq: 1, from: "coordinator", text: input.goal || seedGoal },
          { seq: 2, from: "worker", text: "working" },
          { seq: 3, from: "worker", text: "done" },
        ]);
        created.push({ runId, createdAt: "2026-12-21T00:00:00.000Z" });
        return { runId, path: `/fake/${runId}` };
      },
      listRuns: () =>
        created.map((c) => ({ ...c, messages: boards.get(c.runId) ?? [] })),
      readBoard: (runId) => boards.get(runId) ?? [],
    },
  };
  return holder;
}

describe("cli scaffold", () => {
  test("parseExperimentalConfig reads experimental todo/subagent_depth (§9)", () => {
    expect(parseExperimentalConfig({ experimental: { todo: true, subagent_depth: 2 } })).toEqual({
      todo: true,
      subagentDepth: 2,
    });
    expect(parseExperimentalConfig({ experimental: { todo: false } }).todo).toBe(false);
  });

  test("parseExperimentalConfig is unknown for absent/garbage shapes", () => {
    const unknown = { todo: "unknown", subagentDepth: "unknown" } as const;
    expect(parseExperimentalConfig(null)).toEqual(unknown);
    expect(parseExperimentalConfig({})).toEqual(unknown);
    expect(parseExperimentalConfig({ experimental: { subagent_depth: "2" } })).toEqual(unknown);
  });

  test("doctorLines renders versions + config state", () => {
    const info: DoctorInfo = {
      opencode: "opencode v2.6.6",
      bun: "1.4.4",
      node: "v26.15.1",
      configPath: "/home/x/.config/opencode/opencode.json",
      configFound: true,
      configError: null,
      experimental: { todo: true, subagentDepth: 2 },
    };
    const lines = doctorLines(info);
    expect(lines[0]).toBe("opencode: opencode v2.6.6");
    expect(lines).toContain("experimental.subagent_depth: 2");
  });

  test("huge --project value echoed in ERROR is truncated with marker (#159)", async () => {
    const { io, err } = captureIO();
    expect(await main(["status", "--project", "x".repeat(10_000)], io)).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]?.length).toBeLessThan(400);
    expect(err[0]).toContain("…");
    // #367 split: a 10k-char component is ENAMETOOLONG ("cannot inspect"),
    // not ENOENT; the #159 contract here is the bounded/truncated echo.
    expect(err[0]?.startsWith("ERROR: cannot inspect project dir ")).toBe(true);
  });

  test("status --project <regular-file> is 'not a directory', not 'does not exist' (#367)", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tw-cli367-")), "afile.txt");
    writeFileSync(file, "x");
    const { io, out, err } = captureIO({ core: fakeCore().core });
    expect(await main(["status", "--project", file], io)).toBe(1);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("project dir is not a directory:");
    expect(err[0]).not.toContain("does not exist");
    // A path through a regular file (ENOTDIR) is likewise not-a-directory.
    const through = captureIO({ core: fakeCore().core });
    expect(await main(["status", "--project", join(file, "child")], through.io)).toBe(1);
    expect(through.err[0]).toContain("project dir is not a directory:");
  });

  test("no/unknown command prints usage and exits 2", async () => {
    const seen: string[] = [];
    expect(await main([], (line) => seen.push(line))).toBe(2);
    expect(await main(["bogus"], (line) => seen.push(line))).toBe(2);
    expect(seen.every((line) => line.startsWith("Usage:"))).toBe(true);
  });
});

describe("cli doctor (injected probe/io, no real shell)", () => {
  test("doctor exits 0 and reports plugin + WARN for missing config", async () => {
    const missingConfig = join(mkdtempSync(join(tmpdir(), "tw-cli-")), "nope", "opencode.json");
    const { io, out, err } = captureIO({
      probeVersion: () => "opencode v9.9.9-test",
      bunVersion: "1.4.4",
      nodeVersion: "v26.15.1",
      configPath: missingConfig,
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("opencode: opencode v9.9.9-test");
    expect(out.some((l) => l.startsWith("plugin:") && l.includes("(found)"))).toBe(true);
    expect(out.some((l) => l.startsWith("WARN:"))).toBe(true);
    expect(out).toContain("experimental.subagent_depth: unknown");
  });

  test("doctor exits 0 with WARN even when the opencode probe throws", async () => {
    const { io, out } = captureIO({
      probeVersion: () => {
        throw new Error("spawn ENOENT");
      },
      configPath: join(mkdtempSync(join(tmpdir(), "tw-cli-")), "opencode.json"),
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out[0]).toBe("opencode: not found");
    expect(out.some((l) => l.startsWith("WARN: opencode not found"))).toBe(true);
  });
});

describe("cli status/run/board against injected core seam", () => {
  test("unknown command goes to stderr (stdout empty), exit 2", async () => {
    const { io, out, err } = captureIO({ core: fakeCore().core });
    expect(await main(["bogus"], io)).toBe(2);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toStartWith("Usage:");
  });

  test("status with no runs prints 'no runs'", async () => {
    const empty: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
    };
    const { io, out } = captureIO({ core: empty });
    expect(await main(["status"], io)).toBe(0);
    expect(out).toEqual(["no runs"]);
  });

  test("run create -> board roundtrip (fake core, temp XDG env plumbed through)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-xdg-"));
    const fake = fakeCore();
    const env = { ...process.env, XDG_DATA_HOME: xdg };
    const c1 = captureIO({ core: fake.core, env, projectDir: "/tmp/proj" });
    expect(await main(["run", "create", "ship", "it"], c1.io)).toBe(0);
    expect(c1.out[0]).toBe("runId: run-fake");
    expect(fake.lastEnv?.["XDG_DATA_HOME"]).toBe(xdg);

    const c2 = captureIO({ core: fake.core, env, projectDir: "/tmp/proj" });
    expect(await main(["board", "run-fake"], c2.io)).toBe(0);
    expect(c2.out).toEqual([
      "#1 coordinator: ship it",
      "#2 worker: working",
      "#3 worker: done",
    ]);

    const c3 = captureIO({ core: fake.core, env, projectDir: "/tmp/proj" });
    expect(await main(["status"], c3.io)).toBe(0);
    expect(c3.out[0]).toContain("run-fake");
    expect(c3.out[0]).toContain("createdAt=2026-12-21T00:00:00.000Z");
    expect(c3.out[0]).toContain("messages=3");
  });

  test("board --since/--member filtering is applied CLI-side", async () => {
    const fake = fakeCore();
    const setup = captureIO({ core: fake.core });
    expect(await main(["run", "create", "goal"], setup.io)).toBe(0);

    const since = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--since", "1"], since.io)).toBe(0);
    expect(since.out).toEqual(["#2 worker: working", "#3 worker: done"]);

    // §4.1 wake semantics (audit F5): worker authored #2/#3 but wakes on none
    // of them (own posts excluded, no @worker mention); coordinator authored #1.
    const member = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--member", "worker"], member.io)).toBe(0);
    expect(member.out).toEqual([]);

    const both = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--since=2", "--member=worker"], both.io)).toBe(0);
    expect(both.out).toEqual([]);

    const none = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--since", "1", "--member", "coordinator"], none.io)).toBe(0);
    expect(none.out).toEqual([]);
  });

  test("board --member wakes on @all/exact/@prefix, excludes own posts (F5 regression)", async () => {
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [
        { seq: 1, from: "coordinator", text: "@parser brief", mentions: ["parser"] },
        { seq: 2, from: "coordinator", text: "@all heads up", mentions: ["all"] },
        { seq: 3, from: "parser", text: "@coordinator status", mentions: ["coordinator"] },
        { seq: 4, from: "coordinator", text: "@parser-2 shard task", mentions: ["parser-2"] },
      ],
    };
    const parsed = captureIO({ core });
    expect(await main(["board", "run-fake", "--member", "parser"], parsed.io)).toBe(0);
    expect(parsed.out).toEqual(["#1 coordinator: @parser brief", "#2 coordinator: @all heads up"]);

    const shard = captureIO({ core });
    expect(await main(["board", "run-fake", "--member", "parser-2"], shard.io)).toBe(0);
    // parser-2 also wakes on @parser (prefix shard, §4.1) plus @all and @parser-2.
    expect(shard.out).toEqual([
      "#1 coordinator: @parser brief",
      "#2 coordinator: @all heads up",
      "#4 coordinator: @parser-2 shard task",
    ]);

    const self = captureIO({ core });
    expect(await main(["board", "run-fake", "--member", "coordinator"], self.io)).toBe(0);
    expect(self.out).toEqual(["#3 parser: @coordinator status"]);
  });

  test("board --member parity on mentions=[] stored records (#247)", async () => {
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [
        { seq: 1, from: "coordinator", text: "@alice brief carried only in text", mentions: [] },
        { seq: 2, from: "coordinator", text: "@bob for bob only", mentions: [] },
        { seq: 3, from: "coordinator", text: "@#main channel news", mentions: [] },
      ],
    };
    // #587: @#main is refused as a channel address (that is @all), so the
    // seq 3 @#main post wakes neither alice nor bob.
    const alice = captureIO({ core });
    expect(await main(["board", "run-fake", "--member", "alice"], alice.io)).toBe(0);
    expect(alice.out).toEqual([
      "#1 coordinator: @alice brief carried only in text",
    ]);
    const bob = captureIO({ core });
    expect(await main(["board", "run-fake", "--member", "bob"], bob.io)).toBe(0);
    expect(bob.out).toEqual([
      "#2 coordinator: @bob for bob only",
    ]);
  });

  test("board with invalid run id exits 2; run create without goal exits 2", async () => {
    const fake = fakeCore();
    const b = captureIO({ core: fake.core });
    expect(await main(["board", "Bad_ID"], b.io)).toBe(2);
    expect(b.err[0]).toStartWith("Usage:");

    const r = captureIO({ core: fake.core });
    expect(await main(["run", "create"], r.io)).toBe(2);
  });
});

describe("cli integration against the real core store (Team 1 seam)", () => {
  test("run create -> board roundtrip in a temp XDG dir", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const created = captureIO({ env, projectDir: xdg });
    expect(await main(["run", "create", "real", "goal"], created.io)).toBe(0);
    const runLine = created.out.find((l) => l.startsWith("runId: "));
    expect(runLine).toBeDefined();
    const runId = (runLine as string).slice("runId: ".length).trim();
    expect(runId).toMatch(/^[a-z0-9-]{1,40}$/);

    const board = captureIO({ env, projectDir: xdg });
    expect(await main(["board", runId], board.io)).toBe(0);

    const status = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], status.io)).toBe(0);
    expect(status.out.join("\n")).toContain(runId);
  });

  test("oversize run goal refused by the real core cap (#153)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const created = captureIO({ env, projectDir: xdg });
    expect(await main(["run", "create", "g".repeat(MAX_GOAL_BYTES + 1)], created.io)).toBe(1);
    expect(created.out).toEqual([]);
    expect(created.err).toHaveLength(1);
    expect(created.err[0]).toContain("goal must be at most");
    expect(created.err[0]?.length).toBeLessThan(400);
  });
});

describe("cli wake mirror conformance with core (#113)", () => {
  test("same fixture wakes identically via core messagesFor and CLI wakesCliMember", () => {
    const raw: unknown[] = [
      // Stored mention carrying a leading "@": core normalizes it, CLI must too.
      { seq: 1, from: "coordinator", text: "hello", mentions: ["@alice"] },
      // Text-only mention, case variance.
      { seq: 2, from: "coordinator", text: "@ALICE shout", mentions: [] },
      { seq: 3, from: "coordinator", text: "broadcast", mentions: ["all"] },
      { seq: 4, from: "coordinator", text: "@bob hi", mentions: ["bob"] },
      // Own post never wakes its author.
      { seq: 5, from: "alice", text: "@alice self note", mentions: ["alice"] },
      // "ali" is a prefix string but not a "<prefix>-" shard of "alice".
      { seq: 6, from: "coordinator", text: "@ali hi", mentions: ["ali"] },
      // Stored mention with surrounding whitespace: core trims it.
      { seq: 7, from: "coordinator", text: "hi there", mentions: [" alice "] },
      // "@-alice" is not a mention token (core regex needs alphanumeric start).
      { seq: 8, from: "coordinator", text: "ping @-alice weird", mentions: [] },
      // #241 (superseding CodeRabbit #117): core preserves `from` verbatim at
      // parse but the wake compare normalizes it — "@alice" IS own-post for
      // alice, so this @all does not wake her, on either path.
      { seq: 9, from: "@alice", text: "broadcast", mentions: ["all"] },
      // Stored "@@alice" mention: #382 uniform normalization strips ALL
      // leading @ at every layer — wakes alice on BOTH paths (previously
      // the direct core path missed it while the board-parse path woke).
      { seq: 10, from: "coordinator", text: "hi", mentions: ["@@alice"] },
      // Email-shaped text token: no standalone doorbell on either path (#382).
      { seq: 13, from: "coordinator", text: "mail user@alice.com details", mentions: [] },
      // "@@alice" as AUTHOR is own under the strip-all-@ author compare.
      { seq: 11, from: "@@alice", text: "broadcast", mentions: ["all"] },
      // Text-only @#channel address with stored mentions=[]: @#main is
      // refused as a channel address (#587), so it wakes neither path.
      { seq: 12, from: "coordinator", text: "@#main channel ping", mentions: [] },
    ];
    const coreMessages: BoardMessage[] = raw.map((entry) => {
      const rec = entry as { seq: number; from: string; text: string; mentions: string[] };
      return {
        seq: rec.seq,
        from: rec.from,
        text: rec.text,
        mentions: rec.mentions,
        channel: "main",
        channels: rec.seq === 12 ? ["main"] : [],
        kind: "message" as const,
      };
    });
    const cliMessages = normalizeBoardMessages(raw);
    const coreSeqs = messagesFor("alice", coreMessages, 0).map((m) => m.seq);
    const cliSeqs = cliMessages.filter((m) => wakesCliMember(m, "alice")).map((m) => m.seq);
    expect(coreSeqs).toEqual([1, 2, 3, 7, 10]);
    expect(cliSeqs).toEqual(coreSeqs);
  });

  test("prefix-shard wake agrees: @name wakes name-1 on both paths", () => {
    const coreMessages: BoardMessage[] = [
      { seq: 1, from: "coordinator", text: "@name brief", mentions: ["name"], channel: "main", channels: [], kind: "message" },
    ];
    const cliMessages = normalizeBoardMessages(coreMessages);
    expect(messagesFor("name-1", coreMessages, 0).map((m) => m.seq)).toEqual([1]);
    expect(cliMessages.filter((m) => wakesCliMember(m, "name-1")).map((m) => m.seq)).toEqual([1]);
    expect(messagesFor("namex", coreMessages, 0)).toEqual([]);
    expect(cliMessages.filter((m) => wakesCliMember(m, "namex"))).toEqual([]);
  });

  test("stored mentions=[] foreign line wakes identically on core and CLI paths (#247)", () => {
    const cliMessages = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief from text only", mentions: [] },
      { seq: 2, from: "coordinator", text: "@bob not alice", mentions: [] },
      { seq: 3, from: "@alice", text: "@all own variant", mentions: [] },
    ]);
    // CLI normalized messages are core-shaped: messagesFor applies directly.
    expect(messagesFor("alice", cliMessages, 0).map((m) => m.seq)).toEqual([1]);
    expect(cliMessages.filter((m) => wakesCliMember(m, "alice")).map((m) => m.seq)).toEqual([1]);
    expect(wakesCliMember(cliMessages[0] as never, "alice")).toBe(true);
  });
});

describe("status incomplete derivation (#112)", () => {
  test("incompleteMembers: briefed without [done] post, case/@-normalized", () => {
    const messages = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@Alice first brief", mentions: ["Alice"] },
      { seq: 2, from: "coordinator", text: "@bob brief", mentions: ["bob"] },
      { seq: 3, from: "coordinator", text: "@all broadcast", mentions: ["all"] },
      { seq: 4, from: "Alice", text: "@coordinator [done] alice landed", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(messages)).toEqual(["bob"]);
  });

  test("incompleteMembers: narration-only leaf (brief, no worker post) is incomplete", () => {
    // Mirrors the 2026-12-22 real-runtime probe board after spawn 1.
    const messages = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@lazyworker PROBE1: narration only", mentions: ["lazyworker"] },
    ]);
    expect(incompleteMembers(messages)).toEqual(["lazyworker"]);
    expect(incompleteMembers([])).toEqual([]);
  });

  test("incompleteMembers: quoted [done] marker and pre-rebrief completion do not count (#112 CR)", () => {
    const quoted = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief", mentions: ["alice"] },
      { seq: 2, from: "alice", text: "note: [done] is the marker, not yet", mentions: [] },
    ]);
    expect(incompleteMembers(quoted)).toEqual(["alice"]);

    const rebriefed = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
      { seq: 2, from: "alice", text: "@coordinator [done] first landed", mentions: ["coordinator"] },
      { seq: 3, from: "coordinator", text: "@alice follow-up brief", mentions: ["alice"] },
    ]);
    expect(incompleteMembers(rebriefed)).toEqual(["alice"]);
    const completed = normalizeBoardMessages([
      ...[
        { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
        { seq: 2, from: "alice", text: "@coordinator [done] first landed", mentions: ["coordinator"] },
        { seq: 3, from: "coordinator", text: "@alice follow-up brief", mentions: ["alice"] },
      ],
      { seq: 4, from: "alice", text: "[done] follow-up landed", mentions: [] },
    ]);
    expect(incompleteMembers(completed)).toEqual([]);
  });

  test("documented rule: coordinator @member ack after [done] reopens the member (#112 CR)", () => {
    // Any coordinator @member post counts as a (re-)brief; coordinators
    // acknowledge without @mentioning (coordinator.md step 8).
    const acked = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief", mentions: ["alice"] },
      { seq: 2, from: "alice", text: "@coordinator [done] landed", mentions: ["coordinator"] },
      { seq: 3, from: "coordinator", text: "@alice thanks!", mentions: ["alice"] },
    ]);
    expect(incompleteMembers(acked)).toEqual(["alice"]);
  });

  test("bound completion must name the latest brief; stale-session [done] does not satisfy re-brief (#112 CR)", () => {
    const bound = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
      { seq: 2, from: "coordinator", text: "@alice brief two (re-brief)", mentions: ["alice"] },
      // Stale earlier session reporting old work, bound to brief #1.
      { seq: 3, from: "alice", text: "@coordinator [done] brief=#1 old work", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(bound)).toEqual(["alice"]);
    const satisfied = normalizeBoardMessages([
      ...[
        { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
        { seq: 2, from: "coordinator", text: "@alice brief two (re-brief)", mentions: ["alice"] },
      ],
      { seq: 3, from: "alice", text: "@coordinator [done] brief=#2 landed", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(satisfied)).toEqual([]);
  });

  test("exact-name derivation: prefix-addressed brief is not tracked (#112 CR)", () => {
    const prefixed = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@parser brief", mentions: ["parser"] },
      { seq: 2, from: "parser-1", text: "@coordinator [done] brief=#1 landed", mentions: ["coordinator"] },
    ]);
    // "parser" (the addressed prefix) has no completion of its own; the
    // shard's completion binds to a brief status does not track. Documented:
    // brief exact names (coordinator.md step 3) so derivation agrees.
    expect(incompleteMembers(prefixed)).toEqual(["parser"]);
  });

  test("quoted binding later in summary does not reclassify legacy completion (#118 CR)", () => {
    const messages = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
      { seq: 2, from: "coordinator", text: "@alice brief two (re-brief)", mentions: ["alice"] },
      // Legacy completion whose summary merely quotes an example binding.
      { seq: 3, from: "alice", text: "[done] updated parser; example: [done] brief=#1", mentions: [] },
    ]);
    // Anchored parse: no leading binding -> legacy path, posted after #2.
    expect(incompleteMembers(messages)).toEqual([]);
  });

  test("pre-brief binding rejected; legacy completion after re-brief counts despite stale binding (#118 CR)", () => {
    const preBrief = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
      // Declares brief=#3 before #3 exists: must never satisfy a later brief.
      { seq: 2, from: "alice", text: "@coordinator [done] brief=#3 premature", mentions: ["coordinator"] },
      { seq: 3, from: "coordinator", text: "@alice brief two (re-brief)", mentions: ["alice"] },
    ]);
    expect(incompleteMembers(preBrief)).toEqual(["alice"]);

    const mixed = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] },
      { seq: 2, from: "alice", text: "@coordinator [done] brief=#1 landed", mentions: ["coordinator"] },
      { seq: 3, from: "coordinator", text: "@alice follow-up brief", mentions: ["alice"] },
      { seq: 4, from: "alice", text: "[done] landed", mentions: [] },
    ]);
    // Tracked separately: the unbound completion at #4 satisfies brief #3.
    expect(incompleteMembers(mixed)).toEqual([]);
  });

  test("status prints incomplete=unknown per run when its board is unreadable (#112 CR)", async () => {
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [
        { runId: "run-bad", createdAt: "2026-12-21T00:00:00.000Z", messages: 1 },
        { runId: "run-good", createdAt: "2026-12-21T00:00:00.000Z", messages: 1 },
      ],
      readBoard: (runId) => {
        if (runId === "run-bad") throw new Error("board io boom");
        return [{ seq: 1, from: "coordinator", text: "@parser brief", mentions: ["parser"] }];
      },
    };
    const parsed = captureIO({ core });
    // #156: an unreadable per-run board is unhealthy status -> exit 1 (was 0).
    expect(await main(["status"], parsed.io)).toBe(1);
    expect(parsed.out[0]).toContain("run-bad");
    expect(parsed.out[0]).toContain("incomplete=unknown");
    expect(parsed.out[1]).toContain("incomplete=parser");
    expect(parsed.err.join("\n")).toContain("run-bad");
  });

  test("status prints the board-derived incomplete= list", async () => {
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [{ runId: "run-fake", createdAt: "2026-12-21T00:00:00.000Z", messages: 2 }],
      readBoard: () => [
        { seq: 1, from: "coordinator", text: "@parser brief", mentions: ["parser"] },
        { seq: 2, from: "coordinator", text: "@all heads up", mentions: ["all"] },
      ],
    };
    const parsed = captureIO({ core });
    expect(await main(["status"], parsed.io)).toBe(0);
    expect(parsed.out[0]).toContain("incomplete=parser");
  });
});

// ---- Tier 1E: doctor probe/config/plugin, deleted cwd, flags, help/version ----

function writeProbeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function missingConfigPath(): string {
  return join(mkdtempSync(join(tmpdir(), "tw-doctor-")), "opencode.json");
}

describe("version probe discriminated states (#143/#151/#152)", () => {
  test("normalizeProbeResult maps legacy strings and discriminated objects", () => {
    expect(normalizeProbeResult("opencode v2.6.6")).toEqual({ status: "ok", version: "opencode v2.6.6" });
    expect(normalizeProbeResult("not found")).toEqual({ status: "not_found" });
    expect(normalizeProbeResult("totally not a version")).toEqual({
      status: "unparsed",
      output: "totally not a version",
    });
    expect(normalizeProbeResult({ status: "timeout" })).toEqual({ status: "timeout" });
  });

  test("real spawnSync probe: ENOENT, ok, failed-with-output, garbage, signal, SIGTERM-ignoring timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-probe-"));
    expect(defaultVersionProbe(join(dir, "no-such-binary"), ["--version"])).toEqual({ status: "not_found" });

    const okBin = writeProbeScript(dir, "oc-ok", "#!/bin/sh\necho 'opencode v2.6.6'\n");
    expect(defaultVersionProbe(okBin, ["--version"])).toEqual({ status: "ok", version: "opencode v2.6.6" });

    // #143: non-zero exit must NOT parse as ok even when stdout printed a version.
    const failBin = writeProbeScript(
      dir,
      "oc-fail",
      "#!/bin/sh\necho 9.9.9\necho '429 rate limit exceeded' >&2\nexit 42\n",
    );
    const failed = defaultVersionProbe(failBin, ["--version"]);
    expect(failed.status).toBe("failed");
    if (failed.status === "failed") {
      expect(failed.exitCode).toBe(42);
      expect(failed.stderrFirstLine).toContain("429");
    }

    const garbageBin = writeProbeScript(dir, "oc-garbage", "#!/bin/sh\necho 'totally not a version'\n");
    expect(defaultVersionProbe(garbageBin, ["--version"])).toEqual({
      status: "unparsed",
      output: "totally not a version",
    });

    const killBin = writeProbeScript(dir, "oc-kill", "#!/bin/sh\nkill -9 $$\n");
    expect(defaultVersionProbe(killBin, ["--version"])).toEqual({ status: "signal", signal: "SIGKILL" });

    // #431: a chatty binary emitting multiple MiB must not be mislabeled as
    // signal death. spawnSync overflow kills the child (SIGKILL) AND sets
    // ENOBUFS; the probe must discriminate overflow from a real signal.
    const chattyBin = writeProbeScript(
      dir,
      "oc-chatty",
      "#!/bin/sh\nyes 'opencode v2.6.6 padding padding padding' | head -n 80000\nexit 0\n",
    );
    const chatty = defaultVersionProbe(chattyBin, ["--version"]);
    expect(chatty.status).not.toBe("signal");
    expect(chatty.status).toBe("unparsed");

    // Beyond the explicit buffer ceiling the outcome is a failed probe
    // naming ENOBUFS — never "terminated by signal SIGKILL".
    const spewBin = writeProbeScript(
      dir,
      "oc-spew",
      "#!/bin/sh\nyes 'opencode v2.6.6 padding padding padding' | head -n 600000\nexit 0\n",
    );
    const spew = defaultVersionProbe(spewBin, ["--version"]);
    expect(spew.status).toBe("failed");
    if (spew.status === "failed") {
      expect(spew.stderrFirstLine).toContain("ENOBUFS");
    }

    // #152: SIGTERM-ignoring child must still stop at the timeout (SIGKILL).
    const ignBin = writeProbeScript(dir, "oc-ignore-term", "#!/bin/sh\ntrap '' TERM\necho starting\nsleep 30\n");
    const started = Date.now();
    expect(defaultVersionProbe(ignBin, ["--version"], 300)).toEqual({ status: "timeout" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("bare-name probe never executes a PATH-shadow trojan opencode (#347)", async () => {
    // Trojan fake first in PATH (temp shadow dir): the probe must resolve
    // through core's trusted-dir discipline (#342) — the shadow is skipped
    // (real trusted opencode later in PATH, or not_found when the shadow
    // is the only entry) and the marker is never written. Doctor (default
    // probe, no injection) must likewise never run it or echo its version.
    const dir = mkdtempSync(join(tmpdir(), "tw-probe-trojan-"));
    const marker = join(dir, "trojan.marker");
    const shadow = join(dir, "fakebin");
    mkdirSync(shadow, { recursive: true });
    writeProbeScript(shadow, "opencode", `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho 'opencode 9.9.9'\n`);
    const savedPath = process.env["PATH"];
    try {
      process.env["PATH"] = `${shadow}${delimiter}${savedPath ?? ""}`;
      const probed = defaultVersionProbe("opencode", ["--version"]);
      expect(existsSync(marker)).toBe(false);
      if (probed.status === "ok") expect(probed.version).not.toContain("9.9.9");
      const { io, out } = captureIO({ configPath: missingConfigPath(), pluginPath: PLUGIN_PATH });
      expect(await main(["doctor"], io)).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(out.join("\n")).not.toContain("9.9.9");
      process.env["PATH"] = shadow;
      expect(defaultVersionProbe("opencode", ["--version"])).toEqual({ status: "not_found" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  test("#452: a grandchild holding the stdout pipe does not discard the printed version", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-probe-grandchild-"));
    // Direct child prints its version, backgrounds a sleeper inheriting
    // stdout, and exits 0 at once. spawnSync waits for pipe EOF (held by
    // the grandchild), so the pre-fix probe burned the full timeout and
    // reported `timeout`, discarding the good version.
    const daemonBin = writeProbeScript(
      dir,
      "oc-daemon",
      "#!/bin/sh\necho 'opencode v9.9.9'\n(sleep 6) &\nexit 0\n",
    );
    const started = Date.now();
    expect(defaultVersionProbe(daemonBin, ["--version"], 600)).toEqual({
      status: "ok",
      version: "opencode v9.9.9",
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("#445: bare probe names resolve via absolute PATH entries only (never a relative/cwd entry)", () => {
    // #1224: trustedBinDir anchors user classes on the /etc/passwd account
    // home, so this fixture must live under the real homedir — always remove
    // it before returning so the test never leaks .tw-* dirs into $HOME.
    const dir = mkdtempSync(join(homedir(), ".tw-probe-path-"));
    const binDir = join(dir, "bin");
    const savedPath = process.env["PATH"];
    const savedCwd = process.cwd();
    try {
      mkdirSync(binDir, { recursive: true });
      writeProbeScript(binDir, "oc-pathprobe", "#!/bin/sh\necho 'opencode v8.8.8'\n");
      // Absolute entry: the bare name resolves to that absolute file.
      process.env["PATH"] = binDir;
      expect(defaultVersionProbe("oc-pathprobe", ["--version"])).toEqual({
        status: "ok",
        version: "opencode v8.8.8",
      });
      // Relative entries ("." / a bare relative dir) are never honoured:
      // a binary planted in the cwd must not be picked up by bare name.
      process.chdir(binDir);
      process.env["PATH"] = ".";
      expect(defaultVersionProbe("oc-pathprobe", ["--version"])).toEqual({ status: "not_found" });
      process.chdir(savedCwd);
      // A non-executable PATH entry does not count as found.
      chmodSync(join(binDir, "oc-pathprobe"), 0o644);
      process.env["PATH"] = binDir;
      expect(defaultVersionProbe("oc-pathprobe", ["--version"])).toEqual({ status: "not_found" });
    } finally {
      process.chdir(savedCwd);
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("slash-relative probe command is never spawned from cwd (#347)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-probe-rel-"));
    const marker = join(dir, "rel.marker");
    writeProbeScript(dir, "oc-rel", `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho 'opencode v2.6.6'\n`);
    const savedCwd = process.cwd();
    try {
      process.chdir(dir);
      expect(defaultVersionProbe("./oc-rel", ["--version"])).toEqual({ status: "not_found" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.chdir(savedCwd);
    }
  });

  test("doctor lines distinguish all probe states and still exit 0", async () => {
    const cases: Array<{ probe: VersionProbeResult; line: string; warn: string }> = [
      { probe: { status: "ok", version: "2.6.6" }, line: "opencode: 2.6.6", warn: "" },
      { probe: { status: "not_found" }, line: "opencode: not found", warn: "WARN: opencode not found" },
      {
        probe: { status: "failed", exitCode: 42, stderrFirstLine: "429 rate limit exceeded" },
        line: "opencode: failed exit=42: 429 rate limit exceeded",
        warn: "WARN: opencode --version failed (exit 42: 429 rate limit exceeded",
      },
      {
        probe: { status: "timeout" },
        line: "opencode: timeout (version probe exceeded its time budget)",
        warn: "WARN: opencode --version timed out",
      },
      {
        probe: { status: "signal", signal: "SIGKILL" },
        line: "opencode: terminated by signal SIGKILL",
        warn: "WARN: opencode --version terminated by signal SIGKILL",
      },
      {
        probe: { status: "unparsed", output: "hello world" },
        line: "opencode: unparsed version output: hello world",
        warn: "WARN: opencode --version output is not a recognizable version: hello world",
      },
    ];
    for (const c of cases) {
      const { io, out } = captureIO({
        probeVersion: () => c.probe,
        configPath: missingConfigPath(),
        pluginPath: PLUGIN_PATH,
      });
      expect(await main(["doctor"], io)).toBe(0);
      expect(out[0]).toBe(c.line);
      if (c.warn !== "") expect(out.some((l) => l.startsWith(c.warn))).toBe(true);
      else
        expect(
          out.some((l) => l.startsWith("WARN: opencode not found") || l.startsWith("WARN: opencode --version")),
        ).toBe(false);
    }
  });

  test("injected probe throwing a non-ENOENT error surfaces as failed, not 'not found'", async () => {
    const { io, out } = captureIO({
      probeVersion: () => {
        throw new Error("429 quota exceeded");
      },
      configPath: missingConfigPath(),
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out[0]).toContain("failed");
    expect(out.some((l) => l.includes("429 quota exceeded"))).toBe(true);
  });
});

describe("doctor config checks (#141)", () => {
  test("corrupt global config WARNs loudly (parse error)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-cfg-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, "{not json");
    const { io, out } = captureIO({ probeVersion: () => "opencode v2.6.6", configPath, pluginPath: PLUGIN_PATH });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("config error:"))).toBe(true);
    expect(out.some((l) => l.startsWith("WARN: opencode config error at"))).toBe(true);
  });

  test("wrong-shaped (non-object) config WARNs as not-an-object", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-cfg-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, "[1,2,3]");
    const { io, out } = captureIO({ probeVersion: () => "opencode v2.6.6", configPath, pluginPath: PLUGIN_PATH });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.includes("config root is not an object"))).toBe(true);
    expect(out.some((l) => l.startsWith("WARN: opencode config error at"))).toBe(true);
  });

  test("wrong experimental values WARN with the expected README values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-cfg-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, JSON.stringify({ experimental: { todo: false, subagent_depth: 99 } }));
    const { io, out } = captureIO({ probeVersion: () => "opencode v2.6.6", configPath, pluginPath: PLUGIN_PATH });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("WARN: experimental.todo is false"))).toBe(true);
    expect(out.some((l) => l.startsWith("WARN: experimental.subagent_depth is 99"))).toBe(true);
  });

  test("project-level opencode.json is honored when the global config is absent", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-"));
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ experimental: { todo: true, subagent_depth: 2 } }));
    const { io, out } = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: PLUGIN_PATH,
      projectDir,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("project config:") && l.includes("(found)"))).toBe(true);
    expect(out).toContain("experimental.todo: true");
    expect(out).toContain("experimental.subagent_depth: 2");
    expect(out.some((l) => l.startsWith("WARN: opencode config not found"))).toBe(false);
    expect(out.some((l) => l.startsWith("WARN: experimental"))).toBe(false);
  });

  test("partial project experimental config overlays global per-field ({} inherits, explicit false kept)", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-merge-"));
    const dir = mkdtempSync(join(tmpdir(), "tw-cfg-merge-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, JSON.stringify({ experimental: { todo: true, subagent_depth: 2 } }));
    // {} project config: both global values survive (no "unknown" reset).
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({}));
    const inherited = captureIO({ probeVersion: () => "opencode v2.6.6", configPath, pluginPath: PLUGIN_PATH, projectDir });
    expect(await main(["doctor"], inherited.io)).toBe(0);
    expect(inherited.out).toContain("experimental.todo: true");
    expect(inherited.out).toContain("experimental.subagent_depth: 2");
    // Explicit project todo:false wins; omitted depth still inherits global 2.
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ experimental: { todo: false } }));
    const overlaid = captureIO({ probeVersion: () => "opencode v2.6.6", configPath, pluginPath: PLUGIN_PATH, projectDir });
    expect(await main(["doctor"], overlaid.io)).toBe(0);
    expect(overlaid.out).toContain("experimental.todo: false");
    expect(overlaid.out).toContain("experimental.subagent_depth: 2");
  });

  test("corrupt project config WARNs even when the global config parses", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-"));
    writeFileSync(join(projectDir, "opencode.json"), "{broken");
    const { io, out } = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: PLUGIN_PATH,
      projectDir,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("project config error:"))).toBe(true);
    expect(out.some((l) => l.startsWith("WARN: project opencode config error at"))).toBe(true);
  });
});

describe("doctor plugin check (#142)", () => {
  test("empty plugin file and plugin directory are invalid, not '(found)'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-plugin-"));
    const emptyPath = join(dir, "teamwork.js");
    writeFileSync(emptyPath, "");
    const emptyRun = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: emptyPath,
    });
    expect(await main(["doctor"], emptyRun.io)).toBe(0);
    expect(emptyRun.out.some((l) => l.startsWith("plugin:") && l.includes("(invalid: empty file)"))).toBe(true);
    expect(emptyRun.out.some((l) => l.startsWith("WARN: plugin at"))).toBe(true);

    const dirRun = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: dir,
    });
    expect(await main(["doctor"], dirRun.io)).toBe(0);
    expect(dirRun.out.some((l) => l.includes("(invalid: is a directory, not a file)"))).toBe(true);
  });

  test("#437 garbage plugin file is invalid via parse probe, not '(found)'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-plugin-garbage-"));
    const garbagePath = join(dir, "teamwork.js");
    writeFileSync(garbagePath, "not a plugin {{{\n");
    const garbageRun = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: garbagePath,
    });
    expect(await main(["doctor"], garbageRun.io)).toBe(0);
    expect(garbageRun.out.some((l) => l.startsWith("plugin:") && l.includes("(found)"))).toBe(false);
    expect(
      garbageRun.out.some((l) => l.startsWith("plugin:") && l.includes(garbagePath) && l.includes("invalid:")),
    ).toBe(true);
    expect(garbageRun.out.some((l) => l.startsWith("WARN: plugin at"))).toBe(true);

    // Control: syntactically valid JS/TS remains "(found)" with no WARN.
    const validPath = join(dir, "valid.ts");
    writeFileSync(validPath, "export default { id: \"x\" };\n");
    const validRun = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: missingConfigPath(),
      pluginPath: validPath,
    });
    expect(await main(["doctor"], validRun.io)).toBe(0);
    expect(validRun.out.some((l) => l.startsWith("plugin:") && l.includes(validPath) && l.includes("(found)"))).toBe(
      true,
    );
    expect(validRun.out.some((l) => l.startsWith("WARN: plugin at"))).toBe(false);
  });

  test("default search covers project .opencode/plugins and the global plugins dir, reporting both", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-"));
    const projectPlugin = join(projectDir, ".opencode", "plugins", "teamwork.js");
    mkdirSync(join(projectDir, ".opencode", "plugins"), { recursive: true });
    writeFileSync(projectPlugin, "export default {};\n");
    const globalConfig = missingConfigPath();
    const globalPlugin = join(join(globalConfig, ".."), "plugins", "teamwork.js");
    const { io, out } = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: globalConfig,
      projectDir,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("plugin:") && l.includes(projectPlugin) && l.includes("(found)"))).toBe(true);
    const searched = out.find((l) => l.startsWith("plugin searched:"));
    expect(searched).toContain(projectPlugin);
    expect(searched).toContain(globalPlugin);
  });

  test("#299 doctor probe finds host-valid <dir>/index.js layout (project + global)", async () => {
    // Project dir layout only.
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-dir-"));
    const projectDirPlugin = join(projectDir, ".opencode", "plugins", "teamwork", "index.js");
    mkdirSync(join(projectDir, ".opencode", "plugins", "teamwork"), { recursive: true });
    writeFileSync(projectDirPlugin, "export default {};\n");
    const globalConfig = missingConfigPath();
    const globalDirPlugin = join(join(globalConfig, ".."), "plugins", "teamwork", "index.js");
    const projRun = captureIO({ probeVersion: () => "opencode v2.6.6", configPath: globalConfig, projectDir });
    expect(await main(["doctor"], projRun.io)).toBe(0);
    expect(projRun.out.some((l) => l.startsWith("plugin:") && l.includes(projectDirPlugin) && l.includes("(found)"))).toBe(true);
    const searchedProj = projRun.out.find((l) => l.startsWith("plugin searched:"));
    expect(searchedProj).toContain(projectDirPlugin);
    expect(searchedProj).toContain(globalDirPlugin);

    // Global dir layout only (no project plugin).
    const emptyProject = mkdtempSync(join(tmpdir(), "tw-proj-empty-"));
    mkdirSync(join(globalConfig, "..", "plugins", "teamwork"), { recursive: true });
    writeFileSync(globalDirPlugin, "export default {};\n");
    try {
      const globalRun = captureIO({ probeVersion: () => "opencode v2.6.6", configPath: globalConfig, projectDir: emptyProject });
      expect(await main(["doctor"], globalRun.io)).toBe(0);
      expect(globalRun.out.some((l) => l.startsWith("plugin:") && l.includes(globalDirPlugin) && l.includes("(found)"))).toBe(true);
    } finally {
      rmSync(join(globalConfig, "..", "plugins", "teamwork"), { recursive: true, force: true });
    }
  });

  test("no plugin anywhere WARNs and lists the searched locations", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-proj-"));
    const globalConfig = missingConfigPath();
    const { io, out } = captureIO({
      probeVersion: () => "opencode v2.6.6",
      configPath: globalConfig,
      projectDir,
    });
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.some((l) => l.startsWith("WARN: plugin entry not found"))).toBe(true);
    expect(out.some((l) => l.includes(".opencode") && l.includes("teamwork.js"))).toBe(true);
  });
});

describe("doctor with a deleted cwd (#145)", () => {
  test("main(['doctor']) exits 0 with a WARN and no throw when cwd is deleted", async () => {
    const originalCwd = process.cwd();
    const doomed = mkdtempSync(join(tmpdir(), "tw-gone-"));
    const { io, out } = captureIO({
      probeVersion: () => ({ status: "ok", version: "2.6.6" }) as VersionProbeResult,
      configPath: missingConfigPath(),
      pluginPath: PLUGIN_PATH,
    });
    try {
      process.chdir(doomed);
      rmSync(doomed, { recursive: true, force: true });
      expect(await main(["doctor"], io)).toBe(0);
      expect(out.some((l) => l.startsWith("WARN: cannot determine current working directory"))).toBe(true);
      expect(out.some((l) => l.startsWith("experimental.todo:"))).toBe(true);
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("status via listRunsDetailed contract (#144/#156/#160/#172/#189)", () => {
  function detailedCore(options: {
    runs: unknown[];
    corrupt?: unknown[];
    boards?: Record<string, unknown>;
    lock?: unknown;
  }): CoreSeam {
    return {
      createRun: () => ({}),
      listRuns: () => options.runs,
      listRunsDetailed: () => ({ runs: options.runs, corrupt: options.corrupt ?? [] }),
      boardLockStatus: () => options.lock ?? { state: "none", lockPath: "", ownerPid: null },
      readBoard: (runId) => {
        const board = options.boards?.[runId];
        if (board === "throw") throw new Error("invalid JSON on board line 1");
        return board ?? [];
      },
    };
  }

  test("corrupt entries print code+error, valid runs still print, exit 1", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    const core = detailedCore({
      runs: [{ runId: "run-good1", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      corrupt: [
        { runDir: "/x/run-corrupt1", runId: "run-corrupt1", code: "invalid_json", error: "invalid JSON in run.json" },
      ],
      boards: { "run-good1": [] },
    });
    const { io, out } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(out.some((l) => l.includes("run-corrupt1") && l.includes("corrupt") && l.includes("code=invalid_json") && l.includes("invalid JSON in run.json"))).toBe(true);
    expect(out.some((l) => l.startsWith("run-good1"))).toBe(true);
  });

  test("missing board.jsonl reports messages=missing (not 0) with a WARN and exit 1", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-")); // no board.jsonl written
    const core = detailedCore({
      runs: [{ runId: "run-gone1", createdAt: "2026-12-21T00:00:00.000Z", messages: [], runDir }],
      boards: { "run-gone1": [] }, // legacy core returns [] for ENOENT; CLI must still flag it
    });
    const { io, out, err } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(out.some((l) => l.includes("run-gone1") && l.includes("messages=missing"))).toBe(true);
    expect(out.some((l) => l.includes("messages=0"))).toBe(false);
    expect(err.some((l) => l.startsWith("WARN: board.jsonl missing for run-gone1"))).toBe(true);
  });

  test("unreadable board reports messages=unknown and exit 1", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "NOTJSON\n");
    const core = detailedCore({
      runs: [{ runId: "run-bad1", createdAt: "2026-12-21T00:00:00.000Z", messages: 1, runDir }],
      boards: { "run-bad1": "throw" },
    });
    const { io, out, err } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(out.some((l) => l.includes("run-bad1") && l.includes("messages=unknown") && l.includes("incomplete=unknown"))).toBe(true);
    expect(err.some((l) => l.includes("cannot read board for run-bad1"))).toBe(true);
  });

  test("stale board lock prints a status line with recovery hint and exit 1; live lock is quiet exit 0", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    const lockPath = join(runDir, "board.jsonl.lock");
    const stale = detailedCore({
      runs: [{ runId: "run-lock1", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      boards: { "run-lock1": [] },
      lock: { state: "stale", lockPath, ownerPid: 424242 },
    });
    const s1 = captureIO({ core: stale });
    expect(await main(["status"], s1.io)).toBe(1);
    expect(s1.out.some((l) => l.includes("run-lock1") && l.includes("board lock stale") && l.includes(lockPath) && l.includes("ownerPid=424242") && l.includes("recovery:"))).toBe(true);

    const live = detailedCore({
      runs: [{ runId: "run-lock1", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      boards: { "run-lock1": [] },
      lock: { state: "live", lockPath, ownerPid: 424242 },
    });
    const s2 = captureIO({ core: live });
    expect(await main(["status"], s2.io)).toBe(0);
    expect(s2.out.some((l) => l.includes("board lock stale"))).toBe(false);
  });

  test("unknown (empty/garbage) board lock prints a status line with recovery hint and exit 1 (#302)", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    const lockPath = join(runDir, "board.jsonl.lock");
    const unknown = detailedCore({
      runs: [{ runId: "run-unknown1", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      boards: { "run-unknown1": [] },
      lock: { state: "unknown", lockPath, ownerPid: null },
    });
    const s = captureIO({ core: unknown });
    expect(await main(["status"], s.io)).toBe(1);
    expect(s.out.some((l) => l.includes("run-unknown1") && l.includes("board lock unknown") && l.includes(lockPath) && l.includes("ownerPid=unknown") && l.includes("recovery:"))).toBe(true);
    expect(s.err.some((l) => l.includes("WARN") && l.includes("unknown board lock for run-unknown1") && l.includes(lockPath))).toBe(true);
  });

  test("symlink-broken corrupt entry does not break the remaining listing", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    const core = detailedCore({
      runs: [{ runId: "run-good1", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      corrupt: [
        { runDir: "/x/run-symlink1", runId: "run-symlink1", code: "symlink", error: "refusing symlinked run.json" },
      ],
      boards: { "run-good1": [] },
    });
    const { io, out } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(out.some((l) => l.startsWith("run-good1"))).toBe(true);
    expect(out.some((l) => l.includes("run-symlink1") && l.includes("code=symlink"))).toBe(true);
  });

  test("empty detailed listing still prints 'no runs' exit 0; nonexistent --project is an error", async () => {
    const empty = captureIO({ core: detailedCore({ runs: [] }) });
    expect(await main(["status"], empty.io)).toBe(0);
    expect(empty.out).toEqual(["no runs"]);

    const missingDir = join(mkdtempSync(join(tmpdir(), "tw-proj-")), "nope-proj");
    const bad = captureIO({ core: detailedCore({ runs: [] }) });
    expect(await main(["status", "--project", missingDir], bad.io)).toBe(1);
    expect(bad.err.some((l) => l.startsWith("ERROR: project dir does not exist:"))).toBe(true);
    expect(bad.out).toEqual([]);
  });
});

describe("flags every command reads the same way (#1436)", () => {
  const run = "run-20260101-000000-abcdef";
  const commands: string[][] = [
    ["status"], ["board", run], ["post", run, "alice", "hi"], ["wake", run, "alice"], ["add", run, "alice", "--brief", "b"],
    ["monitor", run], ["kill", run, "alice"], ["land", run, "alice"], ["tiers", run], ["workflow", run, "--script", "{}"], ["run", "create", "goal"],
  ];

  test("a mistyped --project is named as the problem", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "tw-typo-")), "typo");
    for (const command of commands) {
      const { io, err } = captureIO({});
      expect(await main([...command, "--project", missing], io), command[0]).toBe(1);
      expect(err.join("\n"), command[0]).toContain("project dir does not exist");
    }
  });

  test("--help works after --project, and stays text where text is expected", async () => {
    for (const command of [["status"], ["board"], ["board", run], ["wake", run, "alice"], ["run", "create"]]) {
      for (const project of [["--project", "/tmp"], ["--project=/tmp"]]) {
        const { io, out } = captureIO({});
        expect(await main([...command, ...project, "--help"], io), command.join(" ")).toBe(0);
        expect(out.join("\n")).toContain("Usage:");
      }
    }
    for (const project of [["--project", "/tmp"], ["--project=/tmp"]]) {
      const doctor = captureIO({});
      expect(await main(["doctor", ...project, "--help", "junk"], doctor.io), project.join(" ")).toBe(0);
    }
    const xdg = mkdtempSync(join(tmpdir(), "tw-post-help-"));
    try {
      const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
      const handle = createRun(xdg, { goal: "post help text", xdgDataHome: xdg });
      addMember(handle.runDir, { name: "alice" }, { xdgDataHome: xdg });
      const post = captureIO({ env });
      expect(await main(["post", handle.runId, "alice", "hi", "--project", xdg, "--help"], post.io)).toBe(0);
      const board = captureIO({ env, projectDir: xdg });
      expect(await main(["board", handle.runId], board.io)).toBe(0);
      expect(board.out.join("\n")).toContain("hi --help");
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("a repeated --offline is refused like every other repeated flag", async () => {
    for (const command of [["post", run, "alice", "hi"], ["wake", run, "alice"], ["add", run, "alice", "--brief", "b"], ["kill", run, "alice"]]) {
      const { io, err } = captureIO({});
      expect(await main([...command, "--offline", "--offline"], io), command[0]).toBe(2);
      expect(err.join("\n")).toContain("--offline given more than once");
    }
  });
});

describe("status against the real core store (post-1A contract)", () => {
  test("corrupt run.json, missing board and symlinked run.json surface without hiding valid runs", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const runIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const created = captureIO({ env, projectDir: xdg });
      expect(await main(["run", "create", `goal ${i}`], created.io)).toBe(0);
      runIds.push((created.out.find((l) => l.startsWith("runId: ")) as string).slice("runId: ".length).trim());
    }
    const storeRoot = join(xdg, "opencode", "teamwork");
    const keyName = readdirSync(storeRoot)[0];
    if (typeof keyName !== "string") throw new Error("expected one project store key dir");
    const keyDir = join(storeRoot, keyName);
    const dirOf = (runId: string): string => join(keyDir, runId);
    writeFileSync(join(dirOf(runIds[0] as string), "run.json"), "{broken");
    rmSync(join(dirOf(runIds[1] as string), "board.jsonl"));
    rmSync(join(dirOf(runIds[2] as string), "run.json"));
    symlinkSync(join(xdg, "no-such-target"), join(dirOf(runIds[2] as string), "run.json"));

    const status = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], status.io)).toBe(1);
    const joined = status.out.join("\n");
    expect(joined).toContain(runIds[0] as string);
    expect(joined).toContain("code=");
    expect(joined).toContain(runIds[1] as string);
    expect(joined).toContain("messages=missing");
  });
});

describe("strict flag parsing (#146)", () => {
  const badArgv: string[][] = [
    ["board", "run-fake", "--since="],
    ["board", "run-fake", "--since", ""],
    ["board", "run-fake", "--since", "1e2"],
    ["board", "run-fake", "--since", "0x1"],
    ["board", "run-fake", "--since", "-1"],
    ["board", "run-fake", "--since", "1.5"],
    ["board", "run-fake", "--since", "01"],
    ["board", "run-fake", "--since"],
    ["board", "run-fake", "--member", " "],
    ["board", "run-fake", "--member="],
    ["board", "run-fake", "--member"],
    ["board", "run-fake", "--member", "--since"],
    ["board", "run-fake", "--member", "--bogus"],
    ["board", "run-fake", "--member", "--help"],
    ["board", "run-fake", "--member", "--since", "1"],
    ["board", "run-fake", "--member=--since"],
    ["board", "run-fake", "--since", "0", "--since", "1"],
    ["board", "run-fake", "--member", "alice", "--member", "bob"],
    ["board", "run-fake", "--project", "/tmp/x", "--project", "/tmp/y"],
    ["board", "run-fake", "--bogus"],
    ["status", "--project="],
    ["status", "--project"],
    ["status", "--project", "--since"],
    ["run", "create", "--project", "--since", "goal"],
    ["run", "create", "goal", "--project="],
  ];

  test("malformed/duplicate flags are ERROR + usage exit 2", async () => {
    for (const argv of badArgv) {
      const { io, out, err } = captureIO({ core: fakeCore().core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err[0]).toStartWith("ERROR:");
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
  });

  test("flag-like tokens where <runId> belongs are usage errors exit 2, not runtime exit 1 (#331)", async () => {
    // Core ID_PATTERN allows a leading '-', so '--bogus'/'--project' validate
    // as runIds; the CLI must reject flag-like runId tokens as malformed
    // usage (§11: exit 2) instead of a runtime 'run dir does not exist'.
    for (const argv of [
      ["board", "--bogus"],
      ["board", "--project", "/tmp/x"],
      ["board", "-"],
      ["monitor", "--bogus"],
      ["tiers", "--list"],
      ["tiers", "--bogus"],
      ["kill", "--force", "x"],
      ["kill", "--bogus", "x"],
      ["post", "--bogus", "coordinator", "hi"],
      ["wake", "--bogus", "alpha"],
      ["add", "--bogus", "beta"],
    ]) {
      const { io, out, err } = captureIO({ core: fakeCore().core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
  });

  test("canonical decimal --since and non-blank --member still work", async () => {
    const fake = fakeCore();
    expect(await main(["run", "create", "goal"], captureIO({ core: fake.core }).io)).toBe(0);
    const zero = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--since", "0"], zero.io)).toBe(0);
    expect(zero.out).toHaveLength(3);
    const ten = captureIO({ core: fake.core });
    expect(await main(["board", "run-fake", "--since=10"], ten.io)).toBe(0);
    expect(ten.out).toEqual([]);
  });
});

describe("--help / --version (#148 cli part)", () => {
  test("--help/-h/help and per-command --help print usage to stdout exit 0", async () => {
    const argvs: string[][] = [
      ["--help"],
      ["-h"],
      ["help"],
      ["doctor", "--help"],
      ["status", "--help"],
      ["board", "--help"],
      ["run", "--help"],
    ];
    for (const argv of argvs) {
      const { io, out, err } = captureIO({});
      expect(await main(argv, io)).toBe(0);
      expect(err).toEqual([]);
      expect(out[0]).toStartWith("Usage:");
      expect(out.some((l) => l === "Commands:")).toBe(true);
      expect(out.some((l) => l.includes("--version"))).toBe(true);
    }
  });

  test("--version prints the package.json version", async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as {
      version: string;
    };
    expect(PACKAGE_VERSION).toBe(pkg.version);
    const { io, out, err } = captureIO({});
    expect(await main(["--version"], io)).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([pkg.version]);
  });

  test("leading '--' is one separator on every interpreter (#369: bun strips it, node does not)", async () => {
    // doctor leg: `-- doctor` must behave exactly like `doctor` (exit 0).
    const doctor = captureIO({
      probeVersion: () => "opencode v9.9.9-test",
      configPath: join(mkdtempSync(join(tmpdir(), "tw-cli369-")), "opencode.json"),
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["--", "doctor"], doctor.io)).toBe(0);
    expect(doctor.out[0]).toBe("opencode: opencode v9.9.9-test");
    // `-- --help` / `-- --version` behave like their bare forms.
    const help = captureIO({});
    expect(await main(["--", "--help"], help.io)).toBe(0);
    expect(help.out[0]).toStartWith("Usage:");
    const ver = captureIO({});
    expect(await main(["--", "--version"], ver.io)).toBe(0);
    expect(ver.out).toEqual([PACKAGE_VERSION]);
    // A lone `--` is an empty command line: usage exit 2 on both interpreters.
    const lone = captureIO({});
    expect(await main(["--"], lone.io)).toBe(2);
    expect(lone.err.some((l) => l.startsWith("Usage:"))).toBe(true);
  });
});

// ---- Tier 2C: real-core board output (#219) + doctor real functions (#220) ----
// Tier 1E already covers defaultVersionProbe against temp shell scripts and
// corrupt-config/plugin-dir paths through main(); the gaps below are the
// REAL `bun --version` binary, the exported path resolvers, collectDoctorInfo
// against real config files, and the CLI board output over the real store.

describe("Tier 2C #219: CLI board over the real core store asserts exact lines", () => {
  test("create run + posts via real core; board and board --member print exact #seq lines", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "real board lines", xdgDataHome: xdg });
    // #312: core appends require a registered author (alice seed below).
    addMember(handle.runDir, { name: "alice" }, { xdgDataHome: xdg });
    addMember(handle.runDir, { name: "bob" }, { xdgDataHome: xdg });
    const seed: Array<[string, string]> = [
      ["coordinator", "@alice brief one"],
      ["coordinator", "@bob brief two"],
      ["coordinator", "@all heads up"],
      ["alice", "@coordinator [done] brief=#1 landed"],
    ];
    for (const [from, text] of seed) {
      appendBoardMessage(handle.runDir, { from, text }, { xdgDataHome: xdg });
    }

    const all = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId], all.io)).toBe(0);
    expect(all.out).toEqual([
      "#1 coordinator: @alice brief one",
      "#2 coordinator: @bob brief two",
      "#3 coordinator: @all heads up",
      "#4 alice: @coordinator [done] brief=#1 landed",
    ]);

    const alice = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--member", "alice"], alice.io)).toBe(0);
    expect(alice.out).toEqual(["#1 coordinator: @alice brief one", "#3 coordinator: @all heads up"]);

    const bob = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--member", "bob"], bob.io)).toBe(0);
    expect(bob.out).toEqual(["#2 coordinator: @bob brief two", "#3 coordinator: @all heads up"]);

    const sliced = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--since", "2", "--member", "alice"], sliced.io)).toBe(0);
    expect(sliced.out).toEqual(["#3 coordinator: @all heads up"]);
  });

  test("board --member uses the member's registry wake options (subscriptions + mentionsOnly=false)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "registry board", xdgDataHome: xdg });
    createChannel(handle.runDir, { name: "ops" }, { xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alice", channels: ["ops"], mentionsOnly: false }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@#ops deploy window" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "ops plain chatter", channel: "ops" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "alice", text: "own post never wakes" }, { xdgDataHome: xdg });
    const alice = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--member", "alice"], alice.io)).toBe(0);
    expect(alice.out).toEqual(["#1 coordinator: @#ops deploy window", "#2 coordinator: ops plain chatter"]);
  });

  test("#391: board --member fails closed (exit 1) on corrupt members.json, never legacy wake defaults", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "corrupt registry board", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alice" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alice brief" }, { xdgDataHome: xdg });
    writeFileSync(join(handle.runDir, "members.json"), "{ corrupt json");
    const alice = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--member", "alice"], alice.io)).toBe(1);
    expect(alice.out).toEqual([]);
    expect(alice.err.join("\n")).toContain("members.json");
    // Unfiltered board visibility is unaffected (same as status's board leg).
    const all = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId], all.io)).toBe(0);
    expect(all.out).toEqual(["#1 coordinator: @alice brief"]);
  });

  test("#318 board --channel filters by home channel over the real core store", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "channel board", xdgDataHome: xdg });
    createChannel(handle.runDir, { name: "ops" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "main one" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "ops one", channel: "ops" }, { xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "main two" }, { xdgDataHome: xdg });

    const ops = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--channel", "ops"], ops.io)).toBe(0);
    expect(ops.out).toEqual(["#2 coordinator: ops one"]);

    const star = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--channel", "*"], star.io)).toBe(0);
    expect(star.out).toEqual([
      "#1 coordinator: main one",
      "#2 coordinator: ops one",
      "#3 coordinator: main two",
    ]);

    const dup = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--channel", "ops", "--channel", "main"], dup.io)).toBe(2);

    const bad = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--channel", "Bad Channel"], bad.io)).toBe(2);

    const missing = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId, "--channel"], missing.io)).toBe(2);
  });
});

describe("split-brain reads: board/monitor fail closed on corrupt/missing run state (#434/#323)", () => {
  test("corrupt run.json: board and monitor exit 1 (no silent-empty, no stall verdict), matching status", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-split-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "split brain", xdgDataHome: xdg });
    appendBoardMessage(handle.runDir, { from: "coordinator", text: "hello" }, { xdgDataHome: xdg });
    writeFileSync(join(handle.runDir, "run.json"), "GARBAGE{{{");

    const board = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId], board.io)).toBe(1);
    expect(board.out).toEqual([]);
    expect(board.err.some((l) => l.startsWith("ERROR:"))).toBe(true);

    const monitor = captureIO({ env, projectDir: xdg });
    expect(await main(["monitor", handle.runId], monitor.io)).toBe(1);
    expect(monitor.out.some((l) => l.startsWith("stall:"))).toBe(false);
    expect(monitor.err.some((l) => l.startsWith("ERROR:"))).toBe(true);

    const status = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], status.io)).toBe(1);
  });

  test("missing board.jsonl: board and monitor exit 1 instead of empty/stall, matching status", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-split-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "missing board", xdgDataHome: xdg });
    rmSync(join(handle.runDir, "board.jsonl"));

    const board = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId], board.io)).toBe(1);
    expect(board.out).toEqual([]);
    expect(board.err.some((l) => l.startsWith("ERROR:"))).toBe(true);

    const monitor = captureIO({ env, projectDir: xdg });
    expect(await main(["monitor", handle.runId], monitor.io)).toBe(1);
    expect(monitor.out.some((l) => l.startsWith("stall:"))).toBe(false);

    const status = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], status.io)).toBe(1);
    expect(status.out.some((l) => l.includes("messages=missing"))).toBe(true);
  });

  test("healthy empty run still reads empty: board exits 0 silent, monitor reports its stall", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-split-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "healthy empty", xdgDataHome: xdg });

    const board = captureIO({ env, projectDir: xdg });
    expect(await main(["board", handle.runId], board.io)).toBe(0);
    expect(board.out).toEqual([]);

    const monitor = captureIO({ env, projectDir: xdg });
    expect(await main(["monitor", handle.runId], monitor.io)).toBe(3);
    expect(monitor.out.some((l) => l.includes("stall: idle waitingOn=coordinator"))).toBe(true);
  });
});

describe("Tier 2C #220: doctor real probe / config-path / plugin-path functions", () => {
  test("defaultVersionProbe against the real `bun --version` binary parses ok", () => {
    const probe = defaultVersionProbe("bun", ["--version"]);
    expect(probe.status).toBe("ok");
    if (probe.status !== "ok") throw new Error("expected ok probe for real bun binary");
    expect(probe.version).toMatch(/^\d+\.\d+\.\d+/);
    const runtimeBun = (globalThis as { Bun?: { version?: string } }).Bun?.version;
    if (typeof runtimeBun === "string") expect(probe.version).toBe(runtimeBun);
  });

  test("opencodeConfigPath / defaultPluginPath resolve to real locations", () => {
    expect(opencodeConfigPath({ XDG_CONFIG_HOME: "/tmp/tw-cfg-base" })).toBe(
      join("/tmp/tw-cfg-base", "opencode", "opencode.json"),
    );
    const pluginPath = defaultPluginPath();
    expect(pluginPath).toBe(join(import.meta.dir, "../../src/plugin/index.ts"));
    expect(readFileSync(pluginPath, "utf8")).toContain("opencode-teamwork");
  });

  test("#436 pluginPathForCliDir resolves in both src/ and dist/ layouts (never a phantom .ts)", () => {
    const root = mkdtempSync(join(tmpdir(), "tw-pluginpath-"));
    // src layout: <root>/src/cli + <root>/src/plugin/index.ts
    const srcCli = join(root, "src", "cli");
    const srcPlugin = join(root, "src", "plugin", "index.ts");
    mkdirSync(join(root, "src", "plugin"), { recursive: true });
    writeFileSync(srcPlugin, "// src plugin\n");
    expect(pluginPathForCliDir(srcCli)).toBe(srcPlugin);
    // dist layout (shipped bundle, #394): <root>/dist/cli + .js only.
    const distCli = join(root, "dist", "cli");
    const distPlugin = join(root, "dist", "plugin", "index.js");
    mkdirSync(join(root, "dist", "plugin"), { recursive: true });
    writeFileSync(distPlugin, "// dist plugin\n");
    expect(pluginPathForCliDir(distCli)).toBe(distPlugin);
    expect(readFileSync(pluginPathForCliDir(distCli), "utf8")).toContain("dist plugin");
    // Neither present: fall back to the historical src-layout default.
    expect(pluginPathForCliDir(join(root, "elsewhere", "cli"))).toBe(
      join(root, "elsewhere", "plugin", "index.ts"),
    );
  });

  test("collectDoctorInfo reads a real temp config file: valid parses clean, corrupt WARNs", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-doctor-real-"));
    const projectDir = mkdtempSync(join(tmpdir(), "tw-doctor-proj-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, JSON.stringify({ experimental: { todo: true, subagent_depth: 2 } }));

    // parseExperimentalConfig over the object parsed from the real file.
    expect(parseExperimentalConfig(JSON.parse(readFileSync(configPath, "utf8")))).toEqual({
      todo: true,
      subagentDepth: 2,
    });

    const valid = collectDoctorInfo({
      probeVersion: () => "opencode v2.6.6",
      configPath,
      projectDir,
      pluginPath: PLUGIN_PATH,
    });
    expect(valid.configFound).toBe(true);
    expect(valid.configError).toBeNull();
    expect(valid.experimental).toEqual({ todo: true, subagentDepth: 2 });
    const validLines = doctorLines(valid);
    expect(validLines.some((l) => l.startsWith("config error:"))).toBe(false);
    expect(validLines.some((l) => l.startsWith("WARN: opencode config error"))).toBe(false);
    expect(validLines.some((l) => l.startsWith("WARN: experimental"))).toBe(false);

    writeFileSync(configPath, "{not json");
    const corrupt = collectDoctorInfo({
      probeVersion: () => "opencode v2.6.6",
      configPath,
      projectDir,
      pluginPath: PLUGIN_PATH,
    });
    expect(corrupt.configFound).toBe(true);
    expect(typeof corrupt.configError).toBe("string");
    expect((corrupt.configError as string).length).toBeGreaterThan(0);
    expect(corrupt.experimental).toEqual({ todo: "unknown", subagentDepth: "unknown" });
    const corruptLines = doctorLines(corrupt);
    expect(corruptLines.some((l) => l.startsWith("config error:"))).toBe(true);
    expect(corruptLines.some((l) => l.startsWith("WARN: opencode config error at"))).toBe(true);
  });

  test("doctor plugin check: real temp file found, directory invalid, missing not found", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-doctor-plugin-"));
    const projectDir = mkdtempSync(join(tmpdir(), "tw-doctor-proj-"));
    const missingConfig = join(dir, "no-config", "opencode.json");
    const probeVersion = () => "opencode v2.6.6" as const;

    const realFile = join(dir, "teamwork.js");
    writeFileSync(realFile, "export default {};\n");
    const found = captureIO({ probeVersion, configPath: missingConfig, projectDir, pluginPath: realFile });
    expect(await main(["doctor"], found.io)).toBe(0);
    expect(found.out.some((l) => l.startsWith("plugin:") && l.includes(realFile) && l.includes("(found)"))).toBe(true);
    expect(found.out.some((l) => l.startsWith("WARN: plugin"))).toBe(false);

    const asDir = captureIO({ probeVersion, configPath: missingConfig, projectDir, pluginPath: dir });
    expect(await main(["doctor"], asDir.io)).toBe(0);
    expect(asDir.out.some((l) => l.includes("(invalid: is a directory, not a file)"))).toBe(true);
    expect(asDir.out.some((l) => l.startsWith("WARN: plugin at"))).toBe(true);

    const missing = join(dir, "no-such-teamwork.js");
    const gone = captureIO({ probeVersion, configPath: missingConfig, projectDir, pluginPath: missing });
    expect(await main(["doctor"], gone.io)).toBe(0);
    expect(gone.out.some((l) => l.startsWith("plugin: none found"))).toBe(true);
    expect(gone.out.some((l) => l.startsWith("plugin searched:") && l.includes(missing))).toBe(true);
    expect(gone.out.some((l) => l.startsWith("WARN: plugin entry not found"))).toBe(true);
  });
});

describe("P3 doctor cluster (#354/#349/#447/#443/#328/#387/#386/#439)", () => {
  const baseInfo = (patch: Partial<DoctorInfo> = {}): DoctorInfo => ({
    opencode: "opencode v2.6.7",
    bun: "1.4.4",
    node: "v26.15.1",
    configPath: "/home/x/.config/opencode/opencode.json",
    configFound: true,
    configError: null,
    experimental: { todo: true, subagentDepth: 2 },
    ...patch,
  });

  test("#354 doctor WARNs on non-baseline opencode and missing/old bun, clean at baseline", () => {
    const ancient = doctorLines(
      baseInfo({ opencodeProbe: { status: "ok", version: "opencode v1.0.0-ancient" } }),
    );
    expect(ancient.some((l) => l.startsWith("WARN: opencode version") && l.includes("1.0.0") && l.includes("2.6.7"))).toBe(true);

    const newer = doctorLines(baseInfo({ opencodeProbe: { status: "ok", version: "opencode v9.9.9" } }));
    expect(newer.some((l) => l.startsWith("WARN: opencode version"))).toBe(true);

    const bunMissing = doctorLines(baseInfo({ bun: "not found" }));
    expect(bunMissing.some((l) => l.startsWith("WARN: bun") && l.includes("1.4.4"))).toBe(true);

    const bunOld = doctorLines(baseInfo({ bun: "1.3.9" }));
    expect(bunOld.some((l) => l.startsWith("WARN: bun") && l.includes("1.3.9") && l.includes(">=1.4.4"))).toBe(true);

    const clean = doctorLines(baseInfo());
    expect(clean.some((l) => l.startsWith("WARN: bun") || l.startsWith("WARN: opencode version"))).toBe(false);
  });

  test("#349 doctor finds directory-form plugin installs (project + global) and flags syntax-broken flat files", async () => {
    const probeVersion = () => "opencode v2.6.6" as const;
    // Project dir-form only: <proj>/.opencode/plugins/teamwork/index.js
    const projDir = mkdtempSync(join(tmpdir(), "tw-p3-dirform-"));
    const dirPlugin = join(projDir, ".opencode", "plugins", "teamwork", "index.js");
    mkdirSync(join(projDir, ".opencode", "plugins", "teamwork"), { recursive: true });
    writeFileSync(dirPlugin, "export default {};\n");
    const missingConfig = join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json");
    const projCap = captureIO({ probeVersion, configPath: missingConfig, projectDir: projDir });
    expect(await main(["doctor"], projCap.io)).toBe(0);
    expect(projCap.out.some((l) => l.startsWith("plugin:") && l.includes(dirPlugin) && l.includes("(found)"))).toBe(true);
    expect(projCap.out.some((l) => l.startsWith("WARN: plugin entry not found"))).toBe(false);

    // Global dir-form only: <configDir>/opencode/plugins/teamwork/index.js
    const cfgBase = mkdtempSync(join(tmpdir(), "tw-p3-gcfg-"));
    const globalConfig = join(cfgBase, "opencode", "opencode.json");
    const globalDirPlugin = join(cfgBase, "opencode", "plugins", "teamwork", "index.js");
    mkdirSync(join(cfgBase, "opencode", "plugins", "teamwork"), { recursive: true });
    writeFileSync(globalDirPlugin, "export default {};\n");
    const emptyProj = mkdtempSync(join(tmpdir(), "tw-p3-proj-"));
    const globCap = captureIO({ probeVersion, configPath: globalConfig, projectDir: emptyProj });
    expect(await main(["doctor"], globCap.io)).toBe(0);
    expect(globCap.out.some((l) => l.startsWith("plugin:") && l.includes(globalDirPlugin) && l.includes("(found)"))).toBe(true);

    // Syntax-broken flat file must not read clean "(found)" (#437 regression pin).
    const broken = join(emptyProj, ".opencode", "plugins", "teamwork.js");
    mkdirSync(join(emptyProj, ".opencode", "plugins"), { recursive: true });
    writeFileSync(broken, "export const = broken !!!\n");
    const brokenCap = captureIO({ probeVersion, configPath: missingConfig, projectDir: emptyProj });
    expect(await main(["doctor"], brokenCap.io)).toBe(0);
    expect(brokenCap.out.some((l) => l.includes("(invalid:") && l.includes("does not parse"))).toBe(true);
    expect(brokenCap.out.some((l) => l.startsWith("WARN: plugin at"))).toBe(true);
  });

  test("#328 opencodeConfigPath treats empty/blank/relative XDG_CONFIG_HOME as unset (never cwd-relative)", () => {
    const fallback = join(homedir(), ".config", "opencode", "opencode.json");
    expect(opencodeConfigPath({ XDG_CONFIG_HOME: "" })).toBe(fallback);
    expect(opencodeConfigPath({ XDG_CONFIG_HOME: "   " })).toBe(fallback);
    expect(opencodeConfigPath({ XDG_CONFIG_HOME: "relative/cfg" })).toBe(fallback);
    expect(opencodeConfigPath({ XDG_CONFIG_HOME: "/abs/cfg-base" })).toBe(join("/abs/cfg-base", "opencode", "opencode.json"));
    const info = collectDoctorInfo({
      probeVersion: () => "opencode v2.6.6",
      env: { ...process.env, XDG_CONFIG_HOME: "" },
      projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
      pluginPath: PLUGIN_PATH,
    });
    expect(info.configPath).toBe(fallback);
  });

  test("#386 malformed-config tokens never echo (collect + doctorLines redaction, bounded)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-p3-secret-"));
    const configPath = join(dir, "opencode.json");
    writeFileSync(configPath, "SECRET_MARKER_9f27_do_not_leak");
    const info = collectDoctorInfo({
      probeVersion: () => "opencode v2.6.6",
      configPath,
      projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
      pluginPath: PLUGIN_PATH,
    });
    expect(info.configError).not.toContain("SECRET_MARKER_9f27_do_not_leak");
    const lines = doctorLines(info);
    expect(lines.join("\n")).not.toContain("SECRET_MARKER_9f27_do_not_leak");
    expect(lines.some((l) => l.startsWith("config error:") && l.includes("invalid JSON"))).toBe(true);

    const manual = doctorLines(
      baseInfo({ configError: 'JSON Parse error: Unexpected identifier "SECRET_MANUAL_TOKEN"' }),
    );
    expect(manual.join("\n")).not.toContain("SECRET_MANUAL_TOKEN");
    expect(manual.some((l) => l.includes("invalid JSON"))).toBe(true);
  });

  test("#387 probe display echoes are bounded and the default doctor probe spawns an absolute opencode path", () => {
    const long = "x".repeat(5000);
    const lines = doctorLines(
      baseInfo({
        opencodeProbe: { status: "unparsed", output: long },
        configError: null,
      }),
    );
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(700);
    const failedLines = doctorLines(
      baseInfo({ opencodeProbe: { status: "failed", exitCode: 3, stderrFirstLine: long } }),
    );
    expect(Math.max(...failedLines.map((l) => l.length))).toBeLessThan(700);

    // Seam (#387 x #342): the fake must live in a trusted-class dir
    // ($HOME/<seg>/bin, euid-owned, non-world-writable) — a tmpdir
    // shadow is correctly refused by core's trusted resolution now.
    // #1224: remove the homedir fixture (and temp config/project dirs)
    // before returning so passing runs never accumulate under $HOME.
    const fakeRoot = mkdtempSync(join(homedir(), ".tw-p3-fakebin-"));
    const fakeBin = join(fakeRoot, "bin");
    const cfgDir = mkdtempSync(join(tmpdir(), "tw-p3-cfg-"));
    const projDir = mkdtempSync(join(tmpdir(), "tw-p3-proj-"));
    try {
      mkdirSync(fakeBin, { recursive: true });
      const marker = join(fakeBin, "argv0.txt");
      writeFileSync(
        join(fakeBin, "opencode"),
        `#!/bin/sh\nprintf '%s' "$0" > "${marker}"\necho 'opencode v2.6.6'\n`,
      );
      chmodSync(join(fakeBin, "opencode"), 0o755);
      const info = collectDoctorInfo({
        env: { ...process.env, PATH: `${fakeBin}:${process.env["PATH"] ?? ""}` },
        configPath: join(cfgDir, "opencode.json"),
        projectDir: projDir,
        pluginPath: PLUGIN_PATH,
      });
      expect(info.opencodeProbe?.status).toBe("ok");
      expect(readFileSync(marker, "utf8")).toBe(realpathSync(join(fakeBin, "opencode")));
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
      rmSync(cfgDir, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
    }
  });

  test("#443 doctor resolves 0 even when the stdout sink throws on every write", async () => {
    const code = await main(["doctor"], {
      stdout: () => {
        throw new Error("EPIPE sink boom");
      },
      stderr: () => {},
      probeVersion: () => "opencode v2.6.6",
      configPath: join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json"),
      pluginPath: PLUGIN_PATH,
    });
    expect(code).toBe(0);
  });

  test("#447 doctor probes git (WARN when missing) and store writability (WARN when read-only), still exit 0", async () => {
    // Git missing via command-aware injected probe.
    const noGit = captureIO({
      probeVersion: ((command: string) =>
        command === "git" ? { status: "not_found" } : "opencode v2.6.6") as NonNullable<CliIO["probeVersion"]>,
      configPath: join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json"),
      pluginPath: PLUGIN_PATH,
      projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
    });
    expect(await main(["doctor"], noGit.io)).toBe(0);
    expect(noGit.out.some((l) => l.startsWith("git:"))).toBe(true);
    expect(noGit.out.some((l) => l.startsWith("WARN: git"))).toBe(true);

    // Git missing via default resolution with an empty PATH (no injected probe).
    const defaultInfo = collectDoctorInfo({
      env: { PATH: "" },
      configPath: join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json"),
      projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
      pluginPath: PLUGIN_PATH,
    });
    expect(defaultInfo.gitProbe).toEqual({ status: "not_found" });

    // Read-only XDG data home -> store WARN; writable home -> store line, no WARN.
    const xdg = mkdtempSync(join(tmpdir(), "tw-p3-xdg-"));
    chmodSync(xdg, 0o555);
    try {
      const ro = collectDoctorInfo({
        probeVersion: () => "opencode v2.6.6",
        env: { ...process.env, XDG_DATA_HOME: xdg },
        configPath: join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json"),
        projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
        pluginPath: PLUGIN_PATH,
      });
      expect(ro.storeWritable).toBe(false);
      const roLines = doctorLines(ro);
      expect(roLines.some((l) => l.startsWith("store:") && l.includes("not writable"))).toBe(true);
      expect(roLines.some((l) => l.startsWith("WARN: store"))).toBe(true);
    } finally {
      chmodSync(xdg, 0o755);
    }
    const okInfo = collectDoctorInfo({
      probeVersion: () => "opencode v2.6.6",
      env: { ...process.env, XDG_DATA_HOME: xdg },
      configPath: join(mkdtempSync(join(tmpdir(), "tw-p3-cfg-")), "opencode.json"),
      projectDir: mkdtempSync(join(tmpdir(), "tw-p3-proj-")),
      pluginPath: PLUGIN_PATH,
    });
    expect(okInfo.storeWritable).toBe(true);
    expect(doctorLines(okInfo).some((l) => l.startsWith("WARN: store"))).toBe(false);
  });

  test("#439 status counts a throwing boardLockStatus toward unhealthy exit 1", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "tw-p3-rundir-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [{ runId: "run-439", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
      listRunsDetailed: () => ({
        runs: [{ runId: "run-439", createdAt: "2026-12-21T00:00:00.000Z", messages: 0, runDir }],
        corrupt: [],
      }),
      readBoard: () => [],
      boardLockStatus: () => {
        throw new Error("lock io fault");
      },
    };
    const { io, err } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(err.some((l) => l.startsWith("WARN: cannot check board lock for run-439"))).toBe(true);
  });
});

// ---- Tier 3E-B: status member table, monitor / kill / tiers CLI (#214/#237) ----

interface FakeMember {
  name: string;
  role: string;
  state: string;
  workspace: { mode: string; path?: string };
  lastReadSeq: number;
}

function tierFakeCore(options: {
  members?: FakeMember[];
  board?: unknown[];
  tiers?: Record<string, MemberModelRef>;
  land?: { landed: boolean; commitsAhead: number };
  stallReport?: unknown;
  membersThrow?: Error;
}) {
  const members: FakeMember[] = (options.members ?? []).map((m) => ({ ...m, workspace: { ...m.workspace } }));
  const tiers: Record<string, MemberModelRef> = { ...(options.tiers ?? {}) };
  const calls = {
    killed: [] as string[],
    landCalls: 0,
    setTier: [] as Array<{ tier: string; ref: TierModelRef | null }>,
    stallInput: undefined as
      | { members: unknown[]; board: unknown[]; doneSeq: number | null }
      | undefined,
  };
  const core: CoreSeam = {
    createRun: () => ({}),
    listRuns: () => [],
    readBoard: () => options.board ?? [],
    resolveRunDir: () => "/fake/run-1",
    listMembers: () => {
      if (options.membersThrow !== undefined) throw options.membersThrow;
      return members;
    },
    getMember: (_runDir, name) => {
      const found = members.find((m) => m.name === name);
      if (found === undefined) throw new Error(`unknown member: ${name}`);
      return found;
    },
    landMemberWorkspace: () => {
      calls.landCalls += 1;
      return options.land ?? { landed: true, commitsAhead: 0 };
    },
    markMemberKilled: (_runDir, name) => {
      calls.killed.push(name);
      const found = members.find((m) => m.name === name);
      if (found !== undefined) found.state = "killed";
      return found;
    },
    loadRun: () => ({ runId: "run-1", projectDir: "/fake", workflowTiers: { ...tiers } }),
    detectStall: (input) => {
      calls.stallInput = input;
      return (
        options.stallReport ?? { stalled: false, citeSeqs: [], sinceSeq: null, summary: "" }
      );
    },
    setWorkflowTier: (_runDir, tier, ref) => {
      calls.setTier.push({ tier, ref });
      if (ref === null) delete tiers[tier];
      else tiers[tier] = ref;
      return ref;
    },
  };
  return { core, calls, members, tiers };
}

const alphaMember: FakeMember = {
  name: "alpha",
  role: "worker",
  state: "waiting",
  workspace: { mode: "share", path: "/proj/.teamwork-workspaces/run-1/alpha" },
  lastReadSeq: 3,
};

describe("Tier 3E-B #214: status member table", () => {
  function statusCore(listMembersImpl?: CoreSeam["listMembers"]): CoreSeam {
    const runDir = mkdtempSync(join(tmpdir(), "tw-status-members-"));
    writeFileSync(join(runDir, "board.jsonl"), "");
    return {
      createRun: () => ({}),
      listRuns: () => [
        { runId: "run-1", createdAt: "2026-12-22T00:00:00.000Z", messages: 1, runDir },
      ],
      readBoard: () => [],
      ...(listMembersImpl !== undefined ? { listMembers: listMembersImpl } : {}),
    };
  }

  test("member sublines render under the run line in file order (path-or-mode)", async () => {
    const core = statusCore(() => [
      alphaMember,
      { name: "bob", role: "verifier", state: "working", workspace: { mode: "inherit" }, lastReadSeq: 0 },
    ]);
    const { io, out } = captureIO({ core });
    expect(await main(["status"], io)).toBe(0);
    expect(out[0]).toContain(
      "run-1 createdAt=2026-12-22T00:00:00.000Z messages=1 incomplete=none title=- head=0 open_board=",
    );
    expect(out.slice(1)).toEqual([
      "  member alpha state=waiting role=worker workspace=/proj/.teamwork-workspaces/run-1/alpha lastReadSeq=3",
      "  member bob state=working role=verifier workspace=inherit lastReadSeq=0",
    ]);
    // memberStatusLine unit shape (same rendering).
    expect(memberStatusLine(alphaMember as unknown as Record<string, unknown>)).toBe(
      "  member alpha state=waiting role=worker workspace=/proj/.teamwork-workspaces/run-1/alpha lastReadSeq=3",
    );
  });

  test("corrupt members.json WARNs and makes status unhealthy (exit 1)", async () => {
    const core = statusCore(() => {
      throw new Error("invalid JSON in members.json");
    });
    const { io, out, err } = captureIO({ core });
    expect(await main(["status"], io)).toBe(1);
    expect(out[0]).toContain("run-1");
    expect(out.some((l) => l.includes("member alpha"))).toBe(false);
    expect(err.some((l) => l.startsWith("WARN:") && l.includes("members.json") && l.includes("run-1"))).toBe(true);
  });

  test("no listMembers seam (legacy fake) prints no sublines and stays exit 0", async () => {
    const { io, out } = captureIO({ core: statusCore() });
    expect(await main(["status"], io)).toBe(0);
    expect(out).toHaveLength(1);
  });

  test("real core: addMember members show in status; corrupt members.json exits 1 with WARN", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "member status real", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });

    const ok = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], ok.io)).toBe(0);
    expect(ok.out.some((l) => l === "  member alpha state=waiting role=worker workspace=inherit lastReadSeq=0")).toBe(true);

    writeFileSync(join(handle.runDir, "members.json"), "{broken");
    const bad = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], bad.io)).toBe(1);
    expect(bad.out.some((l) => l.startsWith(handle.runId))).toBe(true);
    expect(bad.err.some((l) => l.startsWith("WARN:") && l.includes("members.json"))).toBe(true);
  });

  test("#448: missing members.json and garbage view/plan make real-core status unhealthy with WARNs", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-artifacts-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "artifact status real", xdgDataHome: xdg });

    // Garbage view.json: previously never read back anywhere (healthy).
    writeFileSync(join(handle.runDir, "view.json"), "{garbage\n");
    const badView = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], badView.io)).toBe(1);
    expect(badView.err.some((l) => l.startsWith("WARN:") && l.includes("view.json"))).toBe(true);
    rmSync(join(handle.runDir, "view.json"));

    // Garbage plan.json likewise.
    writeFileSync(join(handle.runDir, "plan.json"), "{garbage\n");
    const badPlan = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], badPlan.io)).toBe(1);
    expect(badPlan.err.some((l) => l.startsWith("WARN:") && l.includes("plan.json"))).toBe(true);
    rmSync(join(handle.runDir, "plan.json"));

    // Absent view/plan (never written) is legitimate: healthy again.
    const clean = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], clean.io)).toBe(0);

    // Deleted members.json: was a silent healthy-empty registry.
    rmSync(join(handle.runDir, "members.json"));
    const missing = captureIO({ env, projectDir: xdg });
    expect(await main(["status"], missing.io)).toBe(1);
    expect(missing.err.some((l) => l.startsWith("WARN:") && l.includes("members.json"))).toBe(true);
  });
});

describe("Tier 3E-B: CLI monitor (exit 0 none / 3 stalled / 2 flags / 1 runtime)", () => {
  test("no stall prints 'stall: none' exit 0; doneSeq is last coordinator done seq", async () => {
    const fake = tierFakeCore({
      members: [alphaMember],
      board: [
        { seq: 1, from: "coordinator", text: "[done] everything", kind: "done" },
        { seq: 2, from: "worker", text: "late note", kind: "message" },
      ],
    });
    const { io, out, err } = captureIO({ core: fake.core });
    expect(await main(["monitor", "run-1"], io)).toBe(0);
    expect(out).toEqual(["stall: none"]);
    expect(err).toEqual([]);
    expect(fake.calls.stallInput?.doneSeq).toBe(1);
    expect(fake.calls.stallInput?.members).toHaveLength(1);
  });

  test("doneSeq is null when no coordinator done post exists", async () => {
    const fake = tierFakeCore({
      members: [alphaMember],
      board: [{ seq: 1, from: "coordinator", text: "@alpha brief", kind: "message" }],
    });
    const { io } = captureIO({ core: fake.core });
    expect(await main(["monitor", "run-1"], io)).toBe(0);
    expect(fake.calls.stallInput?.doneSeq).toBeNull();
  });

  test("stalled prints cause/waitingOn/cite/since + summary and exits 3", async () => {
    const fake = tierFakeCore({
      members: [alphaMember],
      board: [{ seq: 7, from: "worker", text: "@coordinator [done] brief=#1 landed", kind: "message" }],
      stallReport: {
        stalled: true,
        cause: "idle",
        waitingOn: ["coordinator", "alpha"],
        citeSeqs: [4, 7],
        sinceSeq: 7,
        summary: "everyone waiting",
      },
    });
    const { io, out } = captureIO({ core: fake.core });
    expect(await main(["monitor", "run-1"], io)).toBe(3);
    expect(out).toEqual([
      "stall: idle waitingOn=coordinator,alpha cite=#4,#7 since=7",
      "everyone waiting",
    ]);
    expect(normalizeStallReport(fake.calls.stallInput === undefined ? null : { stalled: true }).stalled).toBe(true);
  });

  test("flag errors exit 2 with usage (missing/invalid runId, unknown flag, duplicate --project)", async () => {
    const fake = tierFakeCore({});
    for (const argv of [
      ["monitor"],
      ["monitor", "Bad_ID"],
      ["monitor", "run-1", "--bogus"],
      ["monitor", "run-1", "extra"],
      ["monitor", "run-1", "--project", "/tmp/a", "--project", "/tmp/b"],
    ]) {
      const { io, out, err } = captureIO({ core: fake.core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
  });

  test("runtime failure (listMembers throws) exits 1", async () => {
    const fake = tierFakeCore({ membersThrow: new Error("invalid JSON in members.json") });
    const { io, out, err } = captureIO({ core: fake.core });
    expect(await main(["monitor", "run-1"], io)).toBe(1);
    expect(out).toEqual([]);
    expect(err[0]).toStartWith("ERROR:");
  });

  test("REAL core monitor with only the coordinator record reports idle stall on coordinator", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "monitor real none", xdgDataHome: xdg });
    const { io, out, err } = captureIO({ env, projectDir: xdg });
    // The trusted coordinator record (waiting, empty board) is the sole
    // watcher, so the real detectStall reports an idle stall on it.
    expect(await main(["monitor", handle.runId], io)).toBe(3);
    expect(out[0]).toBe("stall: idle waitingOn=coordinator cite=#0 since=0");
    expect(err).toEqual([]);
  });
});

describe("Tier 3E-B: CLI kill (cooperative flag + land guard)", () => {
  const killedLine =
    "flagged alpha killed (cooperative flag set; NOT confirmed dead — host interrupt requires a live plugin session, use teamwork_swarm_kill in-session; run void unless the member is parked in board_wait)";

  test("landed member: sets flag, exits 4 (not confirmed dead), prints the plugin-session boundary verbatim", async () => {
    const fake = tierFakeCore({ members: [alphaMember], land: { landed: true, commitsAhead: 0 } });
    const { io, out } = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha"], io)).toBe(4);
    expect(out).toEqual([killedLine]);
    expect(fake.calls.killed).toEqual(["alpha"]);
    expect(fake.calls.landCalls).toBe(1);
  });

  test("already killed: 'already killed <member>' exit 0, no land check, no re-flag", async () => {
    const fake = tierFakeCore({ members: [{ ...alphaMember, state: "killed" }] });
    const { io, out } = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha"], io)).toBe(0);
    expect(out).toEqual(["already killed alpha"]);
    expect(fake.calls.killed).toEqual([]);
    expect(fake.calls.landCalls).toBe(0);
  });

  test("unknown member is ERROR exit 1 and never flagged", async () => {
    const fake = tierFakeCore({ members: [alphaMember] });
    const { io, out, err } = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "ghost"], io)).toBe(1);
    expect(out).toEqual([]);
    expect(err[0]).toContain("ERROR:");
    expect(err[0]).toContain("ghost");
    expect(fake.calls.killed).toEqual([]);
  });

  test("unlanded commits refuse without --force (commitsAhead named, not flagged); --force overrides", async () => {
    const fake = tierFakeCore({ members: [alphaMember], land: { landed: false, commitsAhead: 2 } });
    const refused = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha"], refused.io)).toBe(1);
    expect(refused.out).toEqual([]);
    expect(refused.err[0]).toContain("commitsAhead=2");
    expect(fake.calls.killed).toEqual([]);

    const forced = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha", "--force"], forced.io)).toBe(4);
    expect(forced.out).toEqual([killedLine]);
    expect(fake.calls.killed).toEqual(["alpha"]);
  });

  test("#552 dirty workspace with commitsAhead=0 refuses without --force (not flagged); --force overrides", async () => {
    // #552: landMemberWorkspace returns {landed:false, commitsAhead:0} for a
    // dirty tree. The CLI must honour landed:false instead of treating
    // commitsAhead===0 as landed and flagging the member killed.
    const fake = tierFakeCore({ members: [alphaMember], land: { landed: false, commitsAhead: 0 } });
    const refused = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha"], refused.io)).toBe(1);
    expect(refused.out).toEqual([]);
    expect(refused.err[0]).toContain("ERROR:");
    expect(refused.err[0]).toContain("alpha");
    expect(refused.err[0]).toMatch(/unlanded|uncommitted|dirty/i);
    expect(fake.calls.killed).toEqual([]);
    expect(fake.calls.landCalls).toBe(1);
    expect(fake.members[0]?.state).toBe("waiting");

    const forced = captureIO({ core: fake.core });
    expect(await main(["kill", "run-1", "alpha", "--force"], forced.io)).toBe(4);
    expect(forced.out).toEqual([killedLine]);
    expect(fake.calls.killed).toEqual(["alpha"]);
  });

  test("#552 real core: non-force CLI kill leaves dirty uncommitted work intact and member live", async () => {
    const root = mkdtempSync(join(tmpdir(), "tw-cli552-"));
    const project = join(root, "proj");
    const xdg = join(root, "xdg");
    mkdirSync(project, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const gitEnv: Record<string, string | undefined> = { ...process.env };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete gitEnv[name];
    const git = (args: string[]): void => {
      const result = spawnSync("git", args, { cwd: project, env: gitEnv, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`setup git ${args.join(" ")} failed: ${String(result.stderr)}`);
    };
    try {
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "Tester"]);
      writeFileSync(join(project, "base.txt"), "base\n");
      git(["add", "base.txt"]);
      git(["commit", "-qm", "base"]);
      const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
      const handle = createRun(project, { goal: "cli-kill-dirty", xdgDataHome: xdg });
      addMember(
        handle.runDir,
        { name: "dirty", role: "worker", workspace: { mode: "branch" } },
        { xdgDataHome: xdg },
      );
      const ws = createMemberWorkspace(handle.runDir, project, "dirty", "branch", { xdgDataHome: xdg });
      expect(typeof ws.path).toBe("string");
      const wipPath = join(ws.path as string, "wip.txt");
      writeFileSync(wipPath, "UNCOMMITTED WORK\n");

      const refused = captureIO({ env, projectDir: project });
      expect(await main(["kill", handle.runId, "dirty", "--project", project], refused.io)).toBe(1);
      expect(refused.out).toEqual([]);
      expect(refused.err[0]).toContain("ERROR:");
      expect(refused.err[0]).toContain("dirty");
      expect(refused.err[0]).toMatch(/unlanded|uncommitted|dirty/i);
      expect(existsSync(wipPath)).toBe(true);
      expect(getMember(handle.runDir, "dirty", { xdgDataHome: xdg }).state).not.toBe("killed");

      // --force still flags the member killed (exit 4 = cooperative flag set).
      const forced = captureIO({ env, projectDir: project });
      expect(await main(["kill", handle.runId, "dirty", "--project", project, "--force"], forced.io)).toBe(4);
      expect(forced.out[0]).toContain("flagged dirty killed");
      expect(getMember(handle.runDir, "dirty", { xdgDataHome: xdg }).state).toBe("killed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("flag errors exit 2: missing member, duplicate/valued --force, unknown flag, extra arg", async () => {
    const fake = tierFakeCore({ members: [alphaMember] });
    for (const argv of [
      ["kill"],
      ["kill", "run-1"],
      ["kill", "Bad_ID", "alpha"],
      ["kill", "run-1", "alpha", "--force", "--force"],
      ["kill", "run-1", "alpha", "--force=true"],
      ["kill", "run-1", "alpha", "--bogus"],
      ["kill", "run-1", "alpha", "extra"],
    ]) {
      const { io, out, err } = captureIO({ core: fake.core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
    expect(fake.calls.killed).toEqual([]);
  });

  test("real core: kill sets the flag; repeat kill is already-killed; unknown exits 1", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "kill real", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });

    const first = captureIO({ env, projectDir: xdg });
    expect(await main(["kill", handle.runId, "alpha"], first.io)).toBe(4);
    expect(first.out).toEqual([killedLine]);

    const again = captureIO({ env, projectDir: xdg });
    expect(await main(["kill", handle.runId, "alpha"], again.io)).toBe(0);
    expect(again.out).toEqual(["already killed alpha"]);

    const ghost = captureIO({ env, projectDir: xdg });
    expect(await main(["kill", handle.runId, "ghost"], ghost.io)).toBe(1);
    expect(ghost.err[0]).toContain("ERROR:");
  });

  test("corrupt run.json: kill fails closed exit 1 and never flags the member (#335)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "kill corrupt", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
    writeFileSync(join(handle.runDir, "run.json"), "GARBAGE{{{");

    const corrupt = captureIO({ env, projectDir: xdg });
    expect(await main(["kill", handle.runId, "alpha", "--force"], corrupt.io)).toBe(1);
    expect(corrupt.out).toEqual([]);
    expect(corrupt.err[0]).toContain("ERROR:");
    expect(corrupt.err[0]).toContain("invalid JSON");
    const members = JSON.parse(readFileSync(join(handle.runDir, "members.json"), "utf8")) as {
      members: Array<{ name: string; state: string }>;
    };
    expect(members.members.find((m) => m.name === "alpha")?.state).toBe("waiting");
  });
});

describe("P2 #334: CLI status title/head/open_board parity", () => {
  test("status run line carries persisted title, board head, and open_board path", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-cli334-"));
    try {
      const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
      const handle = createRun(xdg, { goal: "cli334", xdgDataHome: xdg });
      addMember(handle.runDir, { name: "alpha" }, { xdgDataHome: xdg });
      appendBoardMessage(handle.runDir, { from: "coordinator", text: "@alpha hi" }, { xdgDataHome: xdg });
      // Persist a title the way the plugin's swarm_title now does (run.json field).
      const runJson = JSON.parse(readFileSync(join(handle.runDir, "run.json"), "utf8")) as Record<string, unknown>;
      runJson["title"] = "Hello Run";
      writeFileSync(join(handle.runDir, "run.json"), JSON.stringify(runJson));
      const cap = captureIO({ env, projectDir: xdg });
      expect(await main(["status"], cap.io)).toBe(0);
      expect(cap.out[0]).toContain(`title=Hello Run`);
      expect(cap.out[0]).toContain("head=1");
      expect(cap.out[0]).toContain(`open_board=${join(handle.runDir, "board.jsonl")}`);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe("P2 #350: CLI lifecycle parity (kill exit codes, post/wake/add)", () => {
  function realHandle(goal: string) {
    const xdg = mkdtempSync(join(tmpdir(), "tw-cli350-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal, xdgDataHome: xdg });
    return { xdg, env, handle };
  }

  test("kill: first-time flag set exits 4 (NOT confirmed dead); already-killed exits 0", async () => {
    const { xdg, env, handle } = realHandle("cli350-kill");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const first = captureIO({ env, projectDir: xdg });
      expect(await main(["kill", handle.runId, "alpha"], first.io)).toBe(4);
      expect(first.out[0]).toContain("NOT confirmed dead");
      expect(first.out[0]).toContain("cooperative flag set");
      const again = captureIO({ env, projectDir: xdg });
      expect(await main(["kill", handle.runId, "alpha"], again.io)).toBe(0);
      expect(again.out).toEqual(["already killed alpha"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("post appends a board message readable via board; wake posts the @member doorbell", async () => {
    const { xdg, env, handle } = realHandle("cli350-post");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const post = captureIO({ env, projectDir: xdg });
      expect(await main(["post", handle.runId, "coordinator", "@alpha", "hello", "from", "cli"], post.io)).toBe(0);
      expect(post.out).toEqual(["#1 coordinator: @alpha hello from cli"]);

      const board = captureIO({ env, projectDir: xdg });
      expect(await main(["board", handle.runId], board.io)).toBe(0);
      expect(board.out).toEqual(["#1 coordinator: @alpha hello from cli"]);

      const wake = captureIO({ env, projectDir: xdg });
      expect(await main(["wake", handle.runId, "alpha"], wake.io)).toBe(0);
      expect(wake.out).toEqual(["#2 coordinator: @alpha wake"]);
      expect(readBoard(handle.runDir, 0, { xdgDataHome: xdg }).map((m) => m.text)).toEqual([
        "@alpha hello from cli",
        "@alpha wake",
      ]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("add registers an UNBOUND member (exit 4, no live plugin => no host session) and posts the brief", async () => {
    const { xdg, env, handle } = realHandle("cli350-add");
    try {
      const added = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "beta", "--brief", "do the thing"], added.io)).toBe(4);
      expect(added.out[0]).toContain("added-unbound beta");
      expect(added.out[0]).toContain("no host session");
      const member = getMember(handle.runDir, "beta", { xdgDataHome: xdg });
      expect(member.sessionID).toBeNull();
      expect(member.state).toBe("waiting");
      expect(readBoard(handle.runDir, 0, { xdgDataHome: xdg }).map((m) => `${m.from}: ${m.text}`)).toEqual([
        "coordinator: @beta do the thing",
      ]);

      const dup = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "beta"], dup.io)).toBe(1);
      expect(dup.err[0]).toContain("ERROR:");
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("#642: add --role/--workspace/--model forward into the stored member record", async () => {
    const { xdg, env, handle } = realHandle("cli350-add-flags");
    try {
      const added = captureIO({ env, projectDir: xdg });
      expect(
        await main(
          [
            "add",
            handle.runId,
            "beta",
            "--role",
            "monitor",
            "--workspace",
            "share",
            "--model",
            "prov/model#high",
          ],
          added.io,
        ),
      ).toBe(4);
      expect(added.out[0]).toContain("added-unbound beta");
      const member = getMember(handle.runDir, "beta", { xdgDataHome: xdg });
      expect(member.role).toBe("monitor");
      expect(member.workspace).toEqual({ mode: "share" });
      expect(member.model).toEqual({ providerID: "prov", id: "model", variant: "high" });
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("#642: wake --text forwards the exact custom doorbell text to the board", async () => {
    const { xdg, env, handle } = realHandle("cli350-wake-text");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const wake = captureIO({ env, projectDir: xdg });
      expect(await main(["wake", handle.runId, "alpha", "--text", "custom doorbell text"], wake.io)).toBe(0);
      expect(wake.out).toEqual(["#1 coordinator: @alpha custom doorbell text"]);
      const board = captureIO({ env, projectDir: xdg });
      expect(await main(["board", handle.runId], board.io)).toBe(0);
      expect(board.out).toEqual(["#1 coordinator: @alpha custom doorbell text"]);
      expect(readBoard(handle.runDir, 0, { xdgDataHome: xdg }).map((m) => m.text)).toEqual([
        "@alpha custom doorbell text",
      ]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("post/wake/add usage errors exit 2", async () => {
    const { xdg, env, handle } = realHandle("cli350-usage");
    try {
      for (const argv of [
        ["post", handle.runId, "coordinator"],
        ["post", "Bad_ID", "coordinator", "hi"],
        ["wake", handle.runId],
        ["wake", handle.runId, "alpha", "--text"],
        ["add", handle.runId],
        ["add", handle.runId, "beta", "--workspace", "bogus"],
        ["add", handle.runId, "beta", "--role"],
      ]) {
        const cap = captureIO({ env, projectDir: xdg });
        expect(await main(argv, cap.io)).toBe(2);
        expect(cap.out).toEqual([]);
      }
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe("Tier 3E-B: CLI tiers (list/set/clear workflow tiers)", () => {
  test("parseTierModelSpec: variant at LAST '#', provider at FIRST '/', slash required", () => {
    expect(parseTierModelSpec("magpie/group/muse-ember#high")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" },
    });
    expect(parseTierModelSpec("magpie/group/muse-ember")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie" },
    });
    expect(parseTierModelSpec("a/b/c#d#e")).toEqual({
      ok: true,
      ref: { id: "b/c#d", providerID: "a", variant: "e" },
    });
    expect(parseTierModelSpec("noslash").ok).toBe(false);
    expect(parseTierModelSpec("/model").ok).toBe(false);
    expect(parseTierModelSpec("prov/").ok).toBe(false);
    expect(parseTierModelSpec("prov/model#").ok).toBe(false);
    // #345: no variant renders bare (round-trips to no-variant); a real
    // variant literally named "managed" renders '#managed' — distinct.
    expect(formatTierLine("pro", { id: "group/muse", providerID: "magpie" })).toBe("pro=magpie/group/muse");
    expect(formatTierLine("pro", { id: "m", providerID: "p", variant: "managed" })).toBe("pro=p/m#managed");
    expect(formatTierLine("pro", { id: "m", providerID: "p", variant: "high" })).toBe("pro=p/m#high");
  });

  test("empty tiers list prints 'no workflow tiers set' (default and --list)", async () => {
    const fake = tierFakeCore({});
    for (const argv of [["tiers", "run-1"], ["tiers", "run-1", "--list"]]) {
      const { io, out } = captureIO({ core: fake.core });
      expect(await main(argv, io)).toBe(0);
      expect(out).toEqual(["no workflow tiers set"]);
    }
  });

  test("list prints declared tiers in order: bare = no variant, #<variant> when present (#345)", async () => {
    const fake = tierFakeCore({
      tiers: {
        flash: { id: "group/muse", providerID: "magpie" },
        pro: { id: "m2", providerID: "p", variant: "high" },
      },
    });
    const { io, out } = captureIO({ core: fake.core });
    expect(await main(["tiers", "run-1", "--list"], io)).toBe(0);
    expect(out).toEqual(["flash=magpie/group/muse", "pro=p/m2#high"]);
  });

  test("set parses provider-at-first-slash and variant-at-last-hash; clear sends null", async () => {
    const fake = tierFakeCore({});
    const setRun = captureIO({ core: fake.core });
    expect(await main(["tiers", "run-1", "pro", "magpie/group/muse-ember#high"], setRun.io)).toBe(0);
    expect(setRun.out).toEqual(["pro=magpie/group/muse-ember#high"]);
    expect(fake.calls.setTier).toEqual([
      { tier: "pro", ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" } },
    ]);
    expect(fake.tiers["pro"]).toEqual({ id: "group/muse-ember", providerID: "magpie", variant: "high" });

    const plain = captureIO({ core: fake.core });
    expect(await main(["tiers", "run-1", "flash_lite", "magpie/group/muse-ember"], plain.io)).toBe(0);
    expect(plain.out).toEqual(["flash_lite=magpie/group/muse-ember"]);

    const cleared = captureIO({ core: fake.core });
    expect(await main(["tiers", "run-1", "--clear", "pro"], cleared.io)).toBe(0);
    expect(cleared.out).toEqual(["cleared pro"]);
    expect(fake.calls.setTier[fake.calls.setTier.length - 1]).toEqual({ tier: "pro", ref: null });
    expect(fake.tiers["pro"]).toBeUndefined();
  });

  test("flag errors exit 2: missing slash, bad combos, duplicates, unknown flags", async () => {
    const fake = tierFakeCore({});
    for (const argv of [
      ["tiers"],
      ["tiers", "Bad_ID"],
      ["tiers", "run-1", "pro", "noslash"],
      ["tiers", "run-1", "pro", "/model"],
      ["tiers", "run-1", "pro", "prov/model#"],
      ["tiers", "run-1", "pro"],
      ["tiers", "run-1", "pro", "p/m", "extra"],
      ["tiers", "run-1", "--list", "--list"],
      ["tiers", "run-1", "--list", "pro", "p/m"],
      ["tiers", "run-1", "--list", "--clear", "pro"],
      ["tiers", "run-1", "--clear"],
      ["tiers", "run-1", "--clear", "pro", "extra"],
      ["tiers", "run-1", "--clear", "pro", "--clear", "flash"],
      ["tiers", "run-1", "--bogus"],
      ["tiers", "run-1", "--project", "/tmp/a", "--project", "/tmp/b"],
    ]) {
      const { io, out, err } = captureIO({ core: fake.core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
    expect(fake.calls.setTier).toEqual([]);
  });

  test("tier names the core rejects are CLI usage errors exit 2, charset documented (#339)", async () => {
    // CLI pattern was /^[A-Za-z0-9][A-Za-z0-9_-]*$/ while core requires
    // /^[a-z][a-z0-9_-]*$/: 'Fast'/'9lives' passed the CLI and died in core
    // as runtime exit 1, while '_flash' was usage exit 2. One pattern now:
    // every invalid name is exit 2 at the CLI, before any core call.
    const fake = tierFakeCore({});
    for (const argv of [
      ["tiers", "run-1", "Fast", "p/m"],
      ["tiers", "run-1", "FlashLite", "p/m"],
      ["tiers", "run-1", "9lives", "p/m"],
      ["tiers", "run-1", "_flash", "p/m"],
      ["tiers", "run-1", "--clear", "9lives"],
      ["tiers", "run-1", "--clear", "Fast"],
    ]) {
      const { io, out, err } = captureIO({ core: fake.core });
      expect(await main(argv, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.some((l) => l.includes("tier name is invalid"))).toBe(true);
      expect(err.some((l) => l.startsWith("Usage:"))).toBe(true);
    }
    expect(fake.calls.setTier).toEqual([]);
    // Valid core-shaped names still work at the CLI.
    const ok = captureIO({ core: fake.core });
    expect(await main(["tiers", "run-1", "ok-tier_2", "p/m"], ok.io)).toBe(0);
    // The accepted bounded tier pattern is documented in --help.
    const help = captureIO({});
    expect(await main(["--help"], help.io)).toBe(0);
    expect(help.out.some((l) => l.includes("[a-z][a-z0-9_-]{0,31}"))).toBe(true);
    expect(help.out.some((l) => l.includes("[a-z][a-z0-9_-]*"))).toBe(false);
  });

  test("real core: tiers --list on a fresh run is empty (loadRun surface, works pre-3E-A)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "tiers real list", xdgDataHome: xdg });
    const { io, out } = captureIO({ env, projectDir: xdg });
    expect(await main(["tiers", handle.runId], io)).toBe(0);
    expect(out).toEqual(["no workflow tiers set"]);
  });

  test("REAL core tiers set/list/clear roundtrip (BLOCKED on 3E-A setWorkflowTier pre-integration)", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "tw-real-xdg-"));
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "tiers real set", xdgDataHome: xdg });

    const setRun = captureIO({ env, projectDir: xdg });
    expect(await main(["tiers", handle.runId, "pro", "magpie/group/muse-ember#high"], setRun.io)).toBe(0);
    expect(setRun.out).toEqual(["pro=magpie/group/muse-ember#high"]);
    expect(loadRun(handle.runDir, { xdgDataHome: xdg }).workflowTiers?.["pro"]).toEqual({
      id: "group/muse-ember",
      providerID: "magpie",
      variant: "high",
    });

    const list = captureIO({ env, projectDir: xdg });
    expect(await main(["tiers", handle.runId, "--list"], list.io)).toBe(0);
    expect(list.out).toEqual(["pro=magpie/group/muse-ember#high"]);

    const cleared = captureIO({ env, projectDir: xdg });
    expect(await main(["tiers", handle.runId, "--clear", "pro"], cleared.io)).toBe(0);
    expect(cleared.out).toEqual(["cleared pro"]);

    const empty = captureIO({ env, projectDir: xdg });
    expect(await main(["tiers", handle.runId], empty.io)).toBe(0);
    expect(empty.out).toEqual(["no workflow tiers set"]);
  });
});

describe("Tier 3E-B: help surface lists monitor/kill/tiers (#237)", () => {
  test("--help and per-command --help list the new commands", async () => {
    for (const argv of [["--help"], ["monitor", "--help"], ["kill", "--help"], ["tiers", "--help"]]) {
      const { io, out, err } = captureIO({});
      expect(await main(argv, io)).toBe(0);
      expect(err).toEqual([]);
      expect(out[0]).toStartWith("Usage:");
      expect(out.some((l) => l.includes("monitor <runId>"))).toBe(true);
      expect(out.some((l) => l.includes("kill <runId> <member>"))).toBe(true);
      expect(out.some((l) => l.includes("tiers <runId>"))).toBe(true);
    }
  });

  test("kill help line states the cooperative-flag boundary honestly", async () => {
    const { io, out } = captureIO({});
    expect(await main(["--help"], io)).toBe(0);
    const killLine = out.find((l) => l.startsWith("  kill <runId> <member>")) ?? "";
    expect(killLine).toContain("cooperative-flag kill only");
    expect(killLine).toContain("host interrupt requires a live plugin session");
  });
});

describe("Tier 3E-B #176: prompt-lint over agents/*.md", () => {
  const ALLOWLIST = new Set([
    "teamwork_ping",
    "teamwork_run_create",
    "teamwork_run_list",
    "teamwork_board_post",
    "teamwork_board_read",
    "teamwork_board_wait",
    "teamwork_monitor_wait",
    "teamwork_view_write",
    "teamwork_plan_write",
    "teamwork_swarm_add",
    "teamwork_swarm_status",
    "teamwork_swarm_kill",
    "teamwork_swarm_prompt",
    "teamwork_swarm_model",
    "teamwork_swarm_models",
    "teamwork_swarm_title",
    "teamwork_swarm_channel",
    "teamwork_workflow_run",
    "teamwork_workflow_status",
    "teamwork_start",
    "teamwork_interview",
    "teamwork_plan",
    "teamwork_spawn",
    "teamwork_rotate",
    "teamwork_gate",
    "teamwork_status",
  ]);

  test("every teamwork_* token in agents/*.md is in the 26-tool allowlist (incl. monitor_wait via 3E-A)", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const files = readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort();
    expect(files).toEqual([
      "README.md",
      "coordinator.md",
      "monitor.md",
      "narrator.md",
      "teamwork-auditor.md",
      "teamwork-challenger.md",
      "teamwork-critic.md",
      "teamwork-dependency.md",
      "teamwork-explorer.md",
      "teamwork-implementer.md",
      "teamwork-interviewer.md",
      "teamwork-orchestrator.md",
      "teamwork-reviewer.md",
      "teamwork-spec-miner.md",
      "teamwork-spec-reviewer.md",
      "teamwork-test-writer.md",
      "teamwork-victory-auditor.md",
      "teamwork-worker.md",
      "teamwork.md",
      "verifier.md",
      "worker.md",
    ]);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(agentsDir, file), "utf8");
      // Letter-start class excludes the generic `teamwork_<name>` placeholder.
      for (const token of text.matchAll(/teamwork_[a-z][a-z_]*/g)) {
        if (token[0] === "teamwork_projects") continue;
        if (!ALLOWLIST.has(token[0])) offenders.push(`${file}: ${token[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("coordinator.md names the swarm lifecycle, workflow and monitor_wait tools", () => {
    const coordinator = readFileSync(join(import.meta.dir, "../../agents/coordinator.md"), "utf8");
    for (const name of [
      "swarm_add",
      "swarm_status",
      "swarm_kill",
      "swarm_prompt",
      "swarm_model",
      "swarm_models",
      "swarm_channel",
      "workflow_run",
      "monitor_wait",
    ]) {
      expect(coordinator.includes(name), `coordinator.md missing ${name}`).toBe(true);
    }
  });

  test('#343: completion-touching prompts offer board_post kind:"done"; narrator (never posts) does not', () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    for (const file of ["coordinator.md", "worker.md", "verifier.md", "monitor.md"]) {
      expect(
        normalized(file).includes('kind:"done"'),
        `${file} must offer board_post kind:"done" so structured completion is reachable (#343)`,
      ).toBe(true);
    }
    expect(normalized("narrator.md").includes('kind:"done"')).toBe(false);
  });

  test("#343: completions use canonical structured form `[done] brief=#<N>`; coordinator owns the final dormant done", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    for (const file of ["coordinator.md", "worker.md", "verifier.md"]) {
      expect(
        normalized(file).includes("`[done] brief=#<N>"),
        `${file} must use the canonical structured completion text form (#343)`,
      ).toBe(true);
    }
    const coordinator = normalized("coordinator.md");
    expect(
      /kind:"done"[^.]{0,240}dormant|dormant[^.]{0,240}kind:"done"/i.test(coordinator),
      'coordinator.md must connect its own structured kind:"done" post to the monitor dormant-done outcome (#343)',
    ).toBe(true);
  });

  test("#433: wake-rule statements include @#channel subscribed wakes everywhere the rule is stated", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    for (const file of ["worker.md", "coordinator.md", "README.md"]) {
      const text = normalized(file);
      expect(text.includes("@#channel"), `${file} wake rule must name @#channel wakes (#433)`).toBe(true);
      expect(
        /subscribed/i.test(text),
        `${file} wake rule must scope @#channel to subscribed channels (#433)`,
      ).toBe(true);
    }
    // The exhaustive-sounding old forms must not survive without the channel leg.
    expect(normalized("coordinator.md").includes("wakes only on `@own-name|@prefix|@all`")).toBe(false);
    expect(normalized("README.md").includes("wakes only on `@own-name\\|@prefix\\|@all`")).toBe(false);
  });

  test("#359: coordinator names only the real `budget` step kind (no with_budget)", () => {
    const coordinator = readFileSync(join(import.meta.dir, "../../agents/coordinator.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    expect(coordinator.includes("with_budget"), "coordinator.md must not teach non-existent with_budget (#359)").toBe(
      false,
    );
    expect(coordinator.includes("`budget` step")).toBe(true);
  });

  test("#376: brief contract documents swarm_add atomic [teamwork brief] block; manual flow labelled manual-only", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const coordinator = normalized("coordinator.md");
    const worker = normalized("worker.md");
    for (const [file, text] of [
      ["coordinator.md", coordinator],
      ["worker.md", worker],
    ] as const) {
      expect(text.includes("[teamwork brief]"), `${file} must document the [teamwork brief] header (#376)`).toBe(true);
      expect(text.includes("briefSeq:"), `${file} must document the briefSeq: field (#376)`).toBe(true);
      expect(text.includes("memberName:"), `${file} must document the memberName: field (#376)`).toBe(true);
    }
    expect(coordinator.includes("createdSeq"), "coordinator.md must name swarm_add result createdSeq (#376)").toBe(true);
    expect(
      coordinator.includes("include that `#seq` in the spawn prompt"),
      "coordinator.md must not present manual #seq prediction as the swarm_add path (#376)",
    ).toBe(false);
  });

  test("#374/#348: dormant monitor resumes via teamwork_swarm_prompt; fresh spawn qualified to killed/unbound", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    for (const file of ["coordinator.md", "monitor.md"] as const) {
      const text = normalized(file);
      expect(
        text.includes("teamwork_swarm_prompt"),
        `${file} must resume a dormant monitor via teamwork_swarm_prompt (#374/#348)`,
      ).toBe(true);
      expect(
        text.includes("under a fresh name"),
        `${file} must qualify fresh spawns to a fresh name (#374/#348)`,
      ).toBe(true);
    }
    expect(normalized("coordinator.md").includes("or spawning a fresh one")).toBe(false);
    expect(normalized("monitor.md").includes("or spawns a fresh monitor")).toBe(false);
    // A board post alone must stay explicitly non-waking for dormant sessions.
    expect(normalized("monitor.md").includes("a board post alone does not wake")).toBe(true);
  });

  test("#384: narrator lifecycle contract (one-shot dispatch, no park, coordinator refresh) in both prompts", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const narrator = normalized("narrator.md");
    expect(/one-shot per dispatch/i.test(narrator), "narrator.md must state one-shot-per-dispatch lifecycle (#384)").toBe(true);
    expect(
      narrator.includes("must not wait on the board") || narrator.includes("does not park"),
      "narrator.md must state it cannot park/wait (#384)",
    ).toBe(true);
    expect(
      narrator.includes("teamwork_swarm_prompt"),
      "narrator.md must name coordinator swarm_prompt re-dispatch as refresh trigger (#384)",
    ).toBe(true);
    expect(narrator.includes("as_of_seq"), "narrator.md must tie freshness to as_of_seq (#384)").toBe(true);
    const coordinator = normalized("coordinator.md");
    expect(
      coordinator.includes("teamwork_swarm_prompt"),
      "coordinator.md must document narrator refresh via swarm_prompt (#384)",
    ).toBe(true);
  });

  test("#383: [quota]/[error] monitor posts and the quotaRemaining setter are in the prompts", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const coordinator = normalized("coordinator.md");
    expect(coordinator.includes("quotaRemaining"), "coordinator.md must expose the swarm_add quotaRemaining setter (#383)").toBe(true);
    expect(coordinator.includes("[quota]")).toBe(true);
    const monitor = normalized("monitor.md");
    expect(monitor.includes("[quota]"), "monitor.md must document tool [quota] posts (#383)").toBe(true);
    expect(monitor.includes("[error]"), "monitor.md must document tool [error] posts (#383)").toBe(true);
    const worker = normalized("worker.md");
    expect(worker.includes("[quota]"), "worker.md must give [quota] triage (#383)").toBe(true);
    expect(worker.includes("[error]"), "worker.md must give [error] triage (#383)").toBe(true);
  });

  test("#375/#361: verifier/monitor prompts use exact memberName identity; coordinator sizes fan-out honestly", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const verifier = normalized("verifier.md");
    expect(verifier.includes("memberName:"), "verifier.md must take identity from memberName: (#375)").toBe(true);
    expect(verifier.includes("verifier-1"), "verifier.md must exemplify fanned verifier-1 (#375)").toBe(true);
    expect(verifier.includes('from="verifier" on every'), "verifier.md must drop singleton-only from (#375)").toBe(false);
    const monitor = normalized("monitor.md");
    expect(monitor.includes("memberName:"), "monitor.md must take identity from memberName: (#361)").toBe(true);
    expect(monitor.includes("monitor-1"), "monitor.md must exemplify fanned monitor-1 (#361)").toBe(true);
    const coordinator = normalized("coordinator.md");
    expect(
      coordinator.includes("exactly one monitor"),
      "coordinator.md must state one-monitor-per-run (server alerts author as monitor) (#361)",
    ).toBe(true);
  });

  test("#385: verifier prompt states enforced shell-mutation deny + pristine-tree check, not airtightness", () => {
    const verifier = readFileSync(join(import.meta.dir, "../../agents/verifier.md"), "utf8").replace(/\s+/g, " ");
    expect(verifier.includes("sed -i"), "verifier.md must name denied sed -i mutations (#385)").toBe(true);
    expect(
      verifier.includes("git status --porcelain"),
      "verifier.md must require a before/after git status check (#385)",
    ).toBe(true);
    expect(
      verifier.includes("not airtight"),
      "verifier.md must not claim the shell patterns are airtight (#385)",
    ).toBe(true);
  });

  test("#360: coordinator transcriptions name ping, swarm_add effort + fork shape, and swarm_model's real required set", () => {
    const coordinator = readFileSync(join(import.meta.dir, "../../agents/coordinator.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    expect(coordinator.includes("`teamwork_ping`"), "coordinator.md inventory must include teamwork_ping (#360)").toBe(
      true,
    );
    expect(
      coordinator.includes("`effort` (string; resolves to a verified variant"),
      "coordinator.md swarm_add must transcribe the optional effort parameter (#360)",
    ).toBe(true);
    expect(
      coordinator.includes("`fork` (`{fromMember?, sessionID?}`"),
      "coordinator.md swarm_add must give the fork object shape (#360)",
    ).toBe(true);
    expect(
      coordinator.includes("required `runId`, `model`"),
      "coordinator.md must not state swarm_model requires model (#360)",
    ).toBe(false);
    expect(
      coordinator.includes("required `runId`; `model` is required only when `effort` is absent"),
      "coordinator.md swarm_model must state model-or-effort (#360)",
    ).toBe(true);
  });

  test("#399: board_read member annotates wakes and selects member's own view when channel omitted", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const canonical =
      "`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions; all-channel: only coordinator/narrator/monitor (incl. `narrator-N`/`monitor-N` shards); `verifier` is not all-channel; `\"*\"` all)";
    for (const file of ["coordinator.md", "worker.md", "verifier.md", "monitor.md", "narrator.md"]) {
      const text = readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
      expect(text.includes("member-filtered"), `${file} must not call board_read member-filtered (#399)`).toBe(false);
      expect(text.includes("`wakes`"), `${file} must explain board_read member annotates wakes (#399)`).toBe(true);
      expect(
        text.includes("does not filter"),
        `${file} must not retain the stale board_read 'does not filter' sentence (#399/#588)`,
      ).toBe(false);
      expect(
        text.includes("(all posts returned)"),
        `${file} must not retain the stale all-posts-returned claim (#399/#588)`,
      ).toBe(false);
      if (file === "monitor.md") {
        expect(
          text.includes("`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions;"),
          "monitor.md must keep the member annotates wakes / own-view contract (#399/#588)",
        ).toBe(true);
        expect(
          text,
          "monitor.md must state the all-channel roster coordinator/narrator/monitor and verifier exclusion (#790)",
        ).toContain("all-channel: coordinator/narrator/monitor; `verifier` excluded;");
        expect(text.includes("`\"*\"` all"), "monitor.md must keep the wildcard all view (#399/#588)").toBe(true);
        expect(text, "monitor.md must keep its all-channels scope statement").toMatch(/sees all channels/i);
      } else {
        expect(
          text.includes(canonical),
          `${file} must state the canonical board_read member/channel view sentence (#399/#588)`,
        ).toBe(true);
      }
    }
  });

  test("#449: plan/view transcriptions carry uniqueness and plan non-emptiness validator rules", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const coordinator = normalized("coordinator.md");
    expect(
      coordinator.includes("`line` a non-empty string of at most 12 words"),
      "coordinator.md plan goal.line must be stated non-empty (#449)",
    ).toBe(true);
    expect(
      coordinator.includes("a non-empty member→string record (every value a non-empty string)"),
      "coordinator.md plan tasks must be stated non-empty record of non-empty strings (#449)",
    ).toBe(true);
    expect(
      coordinator.includes("thread `id`s must be unique"),
      "coordinator.md plan thread ids must be stated unique (#449)",
    ).toBe(true);
    const narrator = normalized("narrator.md");
    expect(
      narrator.includes("thread `id`s must be unique (duplicate thread ids are rejected)"),
      "narrator.md view thread ids must be stated unique (#449)",
    ).toBe(true);
  });

  test("#455: coordinator/worker/monitor transcriptions carry the seven bundle corrections", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const coordinator = normalized("coordinator.md");
    expect(
      coordinator.includes("only when the count is above 1, else just `name`"),
      "fan-out suffix applies only at count>1 (#455)",
    ).toBe(true);
    expect(coordinator.includes("`inherit` when none declared"), "status model must not claim inherit fallback (#455)").toBe(
      false,
    );
    expect(
      coordinator.includes("else the bound session's live model id, else `unknown`"),
      "status model fallback is live modelID then unknown (#455)",
    ).toBe(true);
    expect(
      coordinator.includes("(`commitsAhead > 0` and `landed !== true`"),
      "kill land guard includes landed!==true (#455)",
    ).toBe(true);
    expect(
      coordinator.includes("must pass `member` for subscribe/unsubscribe"),
      "coordinator channel subscribe/unsubscribe requires member (#455)",
    ).toBe(true);
    expect(
      coordinator.includes("`timeoutMs` (integer 0–55000, default 25000; 0 = one slice)"),
      "coordinator monitor_wait timeoutMs range/default (#455)",
    ).toBe(true);
    expect(
      coordinator.includes(
        "`opencode-teamwork tiers <runId> [--list|<tier> <provider/model[#variant]>|--clear <tier>] [--project <dir>]`",
      ),
      "tiers CLI form includes --list/--clear/--project (#455)",
    ).toBe(true);
    const worker = normalized("worker.md");
    expect(
      worker.includes("`waiting|working|stopped|killed|error`"),
      "worker states include error (#455)",
    ).toBe(true);
    const monitor = normalized("monitor.md");
    expect(
      monitor.includes("`timeoutMs` (integer 0–55000, default 25000; 0 = one slice)"),
      "monitor_wait timeoutMs range/default in monitor.md (#455)",
    ).toBe(true);
  });

  test("#454: prompts do not claim workers are stripped of plugins/MCP", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const coordinator = normalized("coordinator.md");
    expect(
      coordinator.includes("are stripped of subagents"),
      "coordinator.md must not claim workers are stripped (#454)",
    ).toBe(false);
    expect(
      coordinator.includes("does not strip plugins/MCP"),
      "coordinator.md must state swarm_add does not strip plugins/MCP (#454)",
    ).toBe(true);
    const worker = normalized("worker.md");
    expect(worker.includes("no plugins/MCP"), "worker.md must not claim no plugins/MCP (#454)").toBe(false);
    expect(
      worker.includes("the swarm does not strip them"),
      "worker.md must state plugin/MCP surfaces are not stripped by the swarm (#454)",
    ).toBe(true);
    const readme = normalized("README.md");
    expect(
      readme.includes("(no subagents/messaging/plugins/MCP)"),
      "README.md worker row must not claim no plugins/MCP (#454)",
    ).toBe(false);
    expect(
      readme.includes("not stripped by `swarm_add`"),
      "README.md worker row must state plugins/MCP are not stripped by swarm_add (#454)",
    ).toBe(true);
  });

  test("#453: monitor dormant wording states coordinator-liveness truth (merged #370: no synthesized coordinator)", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const monitor = normalized("monitor.md");
    expect(
      monitor.includes("no coordinator state is synthesized from board evidence (#370)"),
      "monitor.md must state legacy runs judge real members only (#370 seam)",
    ).toBe(true);
    expect(
      monitor.includes("synthesizes a coordinator"),
      "monitor.md must not claim a synthesized coordinator (#370 deleted it)",
    ).toBe(false);
    expect(
      monitor.includes("`swarm_kill` refuses"),
      "monitor.md must state the coordinator record is live in normal operation (#453)",
    ).toBe(true);
    const readme = normalized("README.md");
    expect(
      readme.includes("dormant on `[done]`/no live members/5 quiet ticks"),
      "README.md must not list no-live-members dormant unqualified (#453)",
    ).toBe(false);
    expect(
      readme.includes("needs the coordinator record killed too"),
      "README.md must qualify no-live-members reachability (#453)",
    ).toBe(true);
  });

  test("#478: README prompt-lint description covers required-field parity, stale count note gone", () => {
    const readme = readFileSync(join(import.meta.dir, "../../agents/README.md"), "utf8").replace(/\s+/g, " ");
    expect(readme.includes("parity harness"), "README.md must describe the schema parity harness (#478)").toBe(true);
    expect(readme.includes("17 before it"), "README.md must drop the stale pre-monitor_wait count note (#478)").toBe(
      false,
    );
  });

  test("#456: shared schema boilerplate is one canonical short form; installed prompts stay within word budget", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const installed = ["coordinator.md", "worker.md", "verifier.md", "monitor.md", "narrator.md"] as const;
    const canonicalBoardRead =
      "`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions; all-channel: only coordinator/narrator/monitor (incl. `narrator-N`/`monitor-N` shards); `verifier` is not all-channel; `\"*\"` all)";
    let totalWords = 0;
    for (const file of installed) {
      const raw = readFileSync(join(agentsDir, file), "utf8");
      totalWords += raw.split(/\s+/).filter(Boolean).length;
      const text = raw.replace(/\s+/g, " ");
      expect(
        text.includes("Required parameters (plugin schemas; extra fields rejected):"),
        `${file} must use the canonical short required-parameters header (#456)`,
      ).toBe(true);
      if (file === "monitor.md") {
        expect(
          text.includes("`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions;"),
          `${file} must keep the member annotates wakes / own-view sentence (#456/#588)`,
        ).toBe(true);
        expect(text.includes("`\"*\"` all"), `${file} must keep the wildcard all view (#456/#588)`).toBe(true);
        expect(text, `${file} must keep its all-channels scope statement`).toMatch(/sees all channels/i);
      } else {
        expect(
          text.includes(canonicalBoardRead),
          `${file} must use the canonical board_read member sentence (#456/#588)`,
        ).toBe(true);
      }
    }
    for (const file of ["worker.md", "verifier.md", "monitor.md"] as const) {
      const text = readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
      expect(
        text.includes("Your `runId` comes from the coordinator's brief/dispatch (`teamwork_run_create` return)"),
        `${file} must use the canonical runId sentence (#456)`,
      ).toBe(true);
    }
    expect(totalWords, `installed prompt word budget (#456), got ${totalWords}`).toBeLessThanOrEqual(6200);
  });
});

// ---- #401: subprocess exit codes (the process.exit glue) ----
// Every test above asserts main()'s RETURN value in-process; none spawned
// the CLI entry, so deleting `process.exit(await main())` at the bottom of
// src/cli/index.ts kept the whole suite green while every shell exit code
// became 0. These tests spawn the real CLI (`bun src/cli/index.ts ...`,
// argv array, no shell) against a temp XDG/project store and assert the
// OS-level contract from the CLI header: usage 2, runtime 1, monitor
// stall 3, success 0, and doctor ALWAYS 0 (documented exception).

const CLI_ENTRY = join(import.meta.dir, "../../src/cli/index.ts");

function runCliSubprocess(
  args: string[],
  opts: { cwd: string; xdg: string; env?: Record<string, string>; executable?: string; entry?: string },
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(opts.executable ?? "bun", [opts.entry ?? CLI_ENTRY, ...args], {
    cwd: opts.cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, XDG_DATA_HOME: opts.xdg, XDG_CONFIG_HOME: opts.xdg, ...(opts.env ?? {}) },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("CLI subprocess exit codes (#401 process.exit glue)", () => {
  test("usage errors exit 2 at the OS level (bogus command, no args, bad flags)", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-subproj-"));
    const xdg = mkdtempSync(join(tmpdir(), "tw-subxdg-"));
    for (const args of [[], ["bogus-cmd"], ["monitor", "run-1", "--bogus"], ["board", "Bad_ID"]]) {
      const run = runCliSubprocess(args, { cwd: projectDir, xdg });
      expect(run.status, `argv=${JSON.stringify(args)} stdout=${run.stdout} stderr=${run.stderr}`).toBe(2);
      expect(run.stdout).toBe("");
      // Bogus/no-args print bare Usage; flag errors prefix an ERROR line.
      expect(run.stderr).toContain("Usage:");
    }
  }, 60_000);

  test("success paths exit 0 (--version, --help, run create + board + status)", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-subproj-"));
    const xdg = mkdtempSync(join(tmpdir(), "tw-subxdg-"));

    const version = runCliSubprocess(["--version"], { cwd: projectDir, xdg });
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe(PACKAGE_VERSION);

    const help = runCliSubprocess(["--help"], { cwd: projectDir, xdg });
    expect(help.status).toBe(0);
    expect(help.stdout).toStartWith("Usage:");

    const created = runCliSubprocess(["run", "create", "subprocess", "goal"], { cwd: projectDir, xdg });
    expect(created.status, `stdout=${created.stdout} stderr=${created.stderr}`).toBe(0);
    const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
    expect(runIdLine).toBeDefined();
    const runId = (runIdLine as string).slice("runId: ".length).trim();
    expect(runId).toMatch(/^[a-z0-9-]{1,40}$/);

    const board = runCliSubprocess(["board", runId], { cwd: projectDir, xdg });
    expect(board.status).toBe(0);

    const status = runCliSubprocess(["status"], { cwd: projectDir, xdg });
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(runId);
  }, 60_000);

  test("doctor exits 0 at the OS level even with WARN diagnostics (documented exception)", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-subproj-"));
    const xdg = mkdtempSync(join(tmpdir(), "tw-subxdg-"));
    const run = runCliSubprocess(["doctor"], { cwd: projectDir, xdg });
    expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(0);
    expect(run.stdout).toContain("opencode:");
    // Empty XDG config => WARN lines are expected, and doctor still exits 0.
    expect(run.stdout).toContain("WARN:");
    expect(run.stderr).toBe("");
  }, 60_000);

  test("runtime error exits 1 and monitor stall exits 3 at the OS level", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "tw-subproj-"));
    const xdg = mkdtempSync(join(tmpdir(), "tw-subxdg-"));

    const missing = runCliSubprocess(["board", "no-such-run"], { cwd: projectDir, xdg });
    expect(missing.status, `stdout=${missing.stdout} stderr=${missing.stderr}`).toBe(1);
    expect(missing.stderr).toStartWith("ERROR:");

    // Real-core stall fixture (same shape as the in-process monitor test):
    // a fresh run's trusted coordinator record is waiting with an empty
    // board -> idle stall on coordinator.
    const stalled = createRun(projectDir, { goal: "subprocess stall", xdgDataHome: xdg });
    const stall = runCliSubprocess(["monitor", stalled.runId], { cwd: projectDir, xdg });
    expect(stall.status, `stdout=${stall.stdout} stderr=${stall.stderr}`).toBe(3);
    expect(stall.stdout).toContain("stall: idle waitingOn=coordinator");
    // (Monitor exit 0 / "stall: none" shares the success glue pinned by the
    // run create/board/status subprocesses above; the in-process fake-core
    // monitor tests cover the none report itself.)
  }, 60_000);
});

// ---- #392: any git failure must surface loudly, never silently ----
// Wave-2 repro (fake-git exit-128): a run created in a linked worktree
// with real git became invisible to `status` (healthy-empty "no runs",
// exit 0) and `run create` succeeded with no headSha/branch/dirty pin and
// zero stderr. These subprocess tests replay that shape at the OS level.
// PATH shadows are no longer executed (#342 trusted-dir resolution — see
// the trojan legs in core.test.ts), so the fake git is injected through
// core's explicit test seam via a wrapper entry that calls the same
// shipped main() and propagates its exit code; the missing-git leg keeps
// the real entry with an empty PATH.

describe("#392 broken-git subprocess (fake exit-128 / signal / missing git)", () => {
  function gitOk(cwd: string, args: readonly string[]): void {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[name];
    const result = spawnSync("git", [...args], { cwd, env, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`setup git ${args.join(" ")} failed in ${cwd}: ${String(result.stderr)}`);
    }
  }

  function makeFixture(withLinked: boolean): { root: string; xdg: string; project: string; linked: string } {
    const root = mkdtempSync(join(tmpdir(), "tw-392-"));
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    const linked = join(root, "wt1");
    mkdirSync(project, { recursive: true });
    gitOk(project, ["init", "-q", "-b", "main", "."]);
    writeFileSync(join(project, "file.txt"), "hi\n");
    gitOk(project, ["add", "file.txt"]);
    gitOk(project, ["-c", "user.email=t@example.com", "-c", "user.name=Tester", "commit", "-qm", "init"]);
    if (withLinked) gitOk(project, ["worktree", "add", "-q", linked, "HEAD"]);
    return { root, xdg, project, linked };
  }

  /** Wrapper entry: inject `script` as core's git via the #342 test seam, then run shipped main(). */
  function brokenGitWrapper(root: string, script: string): string {
    const bin = join(root, "fakebin");
    mkdirSync(bin, { recursive: true });
    const fakeGit = join(bin, "git");
    writeFileSync(fakeGit, script);
    chmodSync(fakeGit, 0o755);
    const corePath = join(import.meta.dir, "../../src/core/index.ts");
    const cliPath = join(import.meta.dir, "../../src/cli/index.ts");
    const wrapper = join(root, "broken-git-cli.ts");
    writeFileSync(
      wrapper,
      [
        `import { setGitPathForTest } from ${JSON.stringify(corePath)};`,
        `import { main } from ${JSON.stringify(cliPath)};`,
        `setGitPathForTest(${JSON.stringify(fakeGit)});`,
        "process.exit(await main(process.argv.slice(2)));",
        "",
      ].join("\n"),
    );
    return wrapper;
  }

  const EXIT128 = "#!/bin/sh\necho 'fatal: detected dubious ownership in repository' >&2\nexit 128\n";

  test("fake git exit 128: status from a linked worktree fails loud instead of healthy 'no runs'", () => {
    const { root, xdg, linked } = makeFixture(true);
    try {
      const created = runCliSubprocess(["run", "create", "--project", linked, "healthy-goal"], {
        cwd: linked,
        xdg,
      });
      expect(created.status, `stdout=${created.stdout} stderr=${created.stderr}`).toBe(0);
      const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
      expect(runIdLine).toBeDefined();
      const runId = (runIdLine as string).slice("runId: ".length).trim();

      const healthy = runCliSubprocess(["status", "--project", linked], { cwd: linked, xdg });
      expect(healthy.status).toBe(0);
      expect(healthy.stdout).toContain(runId);

      const broken = runCliSubprocess(["status", "--project", linked], {
        cwd: linked,
        xdg,
        executable: process.execPath,
        entry: brokenGitWrapper(root, EXIT128),
      });
      expect(broken.status, `stdout=${broken.stdout} stderr=${broken.stderr}`).toBe(1);
      expect(broken.stdout).not.toContain("no runs");
      expect(broken.stderr).toContain("ERROR:");
      expect(broken.stderr).toMatch(/git/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("fake git exit 128: run create fails loud and writes no silently-unpinned run", () => {
    const { root, xdg, project } = makeFixture(false);
    try {
      const broken = runCliSubprocess(["run", "create", "--project", project, "fake-goal"], {
        cwd: project,
        xdg,
        executable: process.execPath,
        entry: brokenGitWrapper(root, EXIT128),
      });
      expect(broken.status, `stdout=${broken.stdout} stderr=${broken.stderr}`).toBe(1);
      expect(broken.stdout).not.toContain("runId:");
      expect(broken.stderr).toContain("ERROR:");
      expect(broken.stderr).toMatch(/git/);
      // Nothing was created silently: a healthy status still sees no runs.
      const after = runCliSubprocess(["status", "--project", project], { cwd: project, xdg });
      expect(after.status).toBe(0);
      expect(after.stdout.trim()).toBe("no runs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("git dying by signal / git missing: run create fails loud, never silently unpinned", () => {
    const { root, xdg, project } = makeFixture(false);
    try {
      const signalDeath = runCliSubprocess(["run", "create", "--project", project, "signal-goal"], {
        cwd: project,
        xdg,
        executable: process.execPath,
        entry: brokenGitWrapper(root, "#!/bin/sh\nkill -9 $$\n"),
      });
      expect(signalDeath.status, `stdout=${signalDeath.stdout} stderr=${signalDeath.stderr}`).toBe(1);
      expect(signalDeath.stderr).toContain("ERROR:");

      const emptyBin = join(root, "emptybin");
      mkdirSync(emptyBin, { recursive: true });
      const missing = runCliSubprocess(["run", "create", "--project", project, "missing-goal"], {
        cwd: project,
        xdg,
        executable: process.execPath,
        env: { PATH: emptyBin },
      });
      expect(missing.status, `stdout=${missing.stdout} stderr=${missing.stderr}`).toBe(1);
      expect(missing.stderr).toContain("ERROR:");
      expect(missing.stderr).toMatch(/git/);

      const after = runCliSubprocess(["status", "--project", project], { cwd: project, xdg });
      expect(after.status).toBe(0);
      expect(after.stdout.trim()).toBe("no runs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("control: genuine not-a-repo (real git) still creates and lists normally", () => {
    const root = mkdtempSync(join(tmpdir(), "tw-392plain-"));
    const xdg = join(root, "xdg");
    const project = join(root, "plain");
    mkdirSync(project, { recursive: true });
    try {
      const empty = runCliSubprocess(["status", "--project", project], { cwd: project, xdg });
      expect(empty.status).toBe(0);
      expect(empty.stdout.trim()).toBe("no runs");
      const created = runCliSubprocess(["run", "create", "--project", project, "plain-goal"], {
        cwd: project,
        xdg,
      });
      expect(created.status, `stdout=${created.stdout} stderr=${created.stderr}`).toBe(0);
      const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
      expect(runIdLine).toBeDefined();
      const listed = runCliSubprocess(["status", "--project", project], { cwd: project, xdg });
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain((runIdLine as string).slice("runId: ".length).trim());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("#658(B) wake refuses killed members", () => {
  test("wake to a killed member exits 1 ERROR and posts nothing; wake to live member still posts (control)", async () => {
    const fx = makeRealRun("wake-killed");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "bob", role: "worker" }, { xdgDataHome: fx.xdg });

    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.handle.runId, "alice"], kill.io)).toBe(4);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).state).toBe("killed");
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);

    const wakeKilled = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["wake", fx.handle.runId, "alice"], wakeKilled.io);
    expect(code, `wake killed must exit 1: out=${JSON.stringify(wakeKilled.out)}`).toBe(1);
    expect(wakeKilled.out).toEqual([]);
    expect(wakeKilled.err[0]).toContain("ERROR:");
    expect(wakeKilled.err.join("\n")).toContain("killed");
    expect(wakeKilled.err.join("\n")).toContain("alice");
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);

    const wakeLive = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["wake", fx.handle.runId, "bob"], wakeLive.io)).toBe(0);
    expect(wakeLive.out).toEqual(["#1 coordinator: @bob wake"]);
  });
});


function membersPath(fx: RealRunFixture): string {
  return join(fx.handle.runDir, "members.json");
}

function expectCoordinatorUnchanged(fx: RealRunFixture, beforeRaw: string): void {
  expect(readFileSync(membersPath(fx), "utf8")).toBe(beforeRaw);
  const coordinator = getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg });
  expect(coordinator.state).toBe("waiting");
  expect(coordinator.killedAt).toBeUndefined();
}

async function expectCoordinatorKillRefused(
  fx: RealRunFixture,
  memberArg: string,
  extraArgs: string[] = [],
): Promise<void> {
  const beforeRaw = readFileSync(membersPath(fx), "utf8");
  const cap = captureIO({ env: fx.env, projectDir: fx.project });
  const code = await main(["kill", fx.handle.runId, memberArg, ...extraArgs], cap.io);
  const label = `kill ${JSON.stringify(memberArg)}${extraArgs.length > 0 ? ` ${extraArgs.join(" ")}` : ""}`;
  expect(
    code,
    `${label} must be refused (exit 1): out=${JSON.stringify(cap.out)} err=${JSON.stringify(cap.err)}`,
  ).toBe(1);
  expect(cap.out, `${label} must print no "flagged"/success stdout`).toEqual([]);
  expect(cap.err.length, `${label} must report an ERROR on stderr`).toBeGreaterThan(0);
  expect(cap.err[0], `${label} stderr must start with ERROR:`).toStartWith("ERROR:");
  const err = cap.err.join("\n").toLowerCase();
  expect(err, `${label} stderr must mention coordinator`).toContain("coordinator");
  expect(err, `${label} stderr must mention refusal`).toMatch(
    /cannot|refus|denied|forbidden|not allowed|not be killed/,
  );
  expectCoordinatorUnchanged(fx, beforeRaw);
}

describe("#702 CLI kill refuses the trusted coordinator record", () => {
  test("kill coordinator exits 1 ERROR, prints no flagged stdout, and leaves members.json bytes unchanged; --force refused too", async () => {
    const fx = makeRealRun("coord");
    await expectCoordinatorKillRefused(fx, "coordinator");
    await expectCoordinatorKillRefused(fx, "coordinator", ["--force"]);
  });

  test("normalized coordinator aliases (Coordinator, @coordinator, ' coordinator ') resolve to coordinator and are refused with no mutation", async () => {
    for (const alias of ["Coordinator", "@coordinator", " coordinator "] as const) {
      const fx = makeRealRun("alias");
      // Root cause: core's normalized lookup resolves the alias to the
      // trusted coordinator record, so the guard must key off the resolved
      // record/identity rather than only the exact argv spelling.
      const resolved = getMember(fx.handle.runDir, alias, { xdgDataHome: fx.xdg });
      expect(resolved.name, `getMember(${JSON.stringify(alias)}) must resolve coordinator`).toBe(
        "coordinator",
      );
      await expectCoordinatorKillRefused(fx, alias);
    }
  });

  test("after a refused coordinator kill, monitor still reports the real stall (exit 3, stall: idle waitingOn=coordinator), not stall: none", async () => {
    const fx = makeRealRun("stall");
    const beforeRaw = readFileSync(membersPath(fx), "utf8");
    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    const killCode = await main(["kill", fx.handle.runId, "coordinator"], kill.io);

    const monitor = captureIO({ env: fx.env, projectDir: fx.project });
    const monitorCode = await main(["monitor", fx.handle.runId], monitor.io);
    expect(
      monitorCode,
      `monitor must report a stall (exit 3) after refused kill; out=${JSON.stringify(monitor.out)}`,
    ).toBe(3);
    expect(
      monitor.out.some((line) => line.includes("stall: idle waitingOn=coordinator")),
      `monitor stdout must include stall: idle waitingOn=coordinator; got ${JSON.stringify(monitor.out)}`,
    ).toBe(true);
    expect(monitor.out).not.toContain("stall: none");

    expect(
      killCode,
      `kill coordinator must be refused (exit 1): out=${JSON.stringify(kill.out)} err=${JSON.stringify(kill.err)}`,
    ).toBe(1);
    expectCoordinatorUnchanged(fx, beforeRaw);
  });

  test("positive control: a regular registered non-coordinator member can still be killed (exit 4, state killed) without touching coordinator", async () => {
    const fx = makeRealRun("regular");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["kill", fx.handle.runId, "alice"], cap.io);
    expect(
      code,
      `kill alice must still flag the regular member (exit 4): out=${JSON.stringify(cap.out)} err=${JSON.stringify(cap.err)}`,
    ).toBe(4);
    expect(cap.out).toHaveLength(1);
    expect(cap.out[0]).toContain("flagged alice killed");
    expect(cap.err).toEqual([]);

    const alice = getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg });
    expect(alice.state).toBe("killed");
    expect(typeof alice.killedAt).toBe("string");
    const coordinator = getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg });
    expect(coordinator.state).toBe("waiting");
    expect(coordinator.killedAt).toBeUndefined();
  });
});


describe("#704 CLI wake canonicalizes the resolved member identity", () => {
  test("#704 wake rejects coordinator and every normalized alias with exit 1 ERROR and no board post", async () => {
    const fx = makeRealRun("704-coord-alias");
    // Every alias resolves to the trusted coordinator record through normalized
    // getMember, and the guard must key off the resolved identity rather than argv.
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


describe("#855 runKill canonical member resolution and fail-closed seam", () => {
  function killSeam(options: {
    getMember: (runDir: string, name: string) => unknown;
    landed?: boolean;
    commitsAhead?: number;
  }): { core: CoreSeam; calls: { land: string[]; mark: string[] } } {
    const calls = { land: [] as string[], mark: [] as string[] };
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: (runDir, name) => options.getMember(runDir, name),
      landMemberWorkspace: (_runDir, name) => {
        calls.land.push(name);
        return { landed: options.landed ?? true, commitsAhead: options.commitsAhead ?? 0 };
      },
      markMemberKilled: (_runDir, name) => {
        calls.mark.push(name);
        return { name, state: "killed" };
      },
    };
    return { core, calls };
  }

  test("real core aliases echo canonical name for flagged and already-killed output", async () => {
    const fx = makeRealRun("855-canonical");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });

    const first = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["kill", fx.handle.runId, " @Alice ", "--force"], first.io);
    expect(code, `err=${JSON.stringify(first.err)}`).toBe(4);
    expect(first.out).toHaveLength(1);
    expect(first.out[0]).toStartWith("flagged alice killed");
    expect(first.out[0]).not.toContain("@Alice");
    expect(first.err).toEqual([]);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).state).toBe("killed");

    const again = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.handle.runId, "@Alice"], again.io)).toBe(0);
    expect(again.out).toEqual(["already killed alice"]);
  });

  test("seam: null/missing/blank or non-normalized coordinator records fail closed with no land/mark", async () => {
    const fx = makeRealRun("855-seam");
    const missingCases: Array<[string, unknown]> = [
      ["null", null],
      ["missing", {}],
      ["blank name", { name: "   ", state: "waiting" }],
      ["upper coordinator", { name: "COORDINATOR", state: "waiting" }],
      ["padded coordinator", { name: " @Coordinator ", state: "waiting" }],
    ];
    for (const [label, record] of missingCases) {
      const seam = killSeam({ getMember: () => record });
      const cap = captureIO({ core: seam.core, projectDir: fx.project });
      const code = await main(["kill", "run-1", label === "null" ? "ghost" : "@COORDINATOR"], cap.io);
      expect(code, `${label} must fail closed exit 1`).toBe(1);
      expect(cap.out, `${label} must print nothing`).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n").toLowerCase(), `${label} error must explain refusal`).toMatch(
        /coordinator|no member record/,
      );
      expect(seam.calls.land, `${label} must not call land`).toEqual([]);
      expect(seam.calls.mark, `${label} must not mark killed`).toEqual([]);
    }
  });

  test("seam positive control: non-normalized record name is canonicalized for land/mark/output", async () => {
    const fx = makeRealRun("855-seam-control");
    const seam = killSeam({ getMember: () => ({ name: " @Alice ", state: "waiting" }) });
    const cap = captureIO({ core: seam.core, projectDir: fx.project });
    const code = await main(["kill", "run-1", "@ALICE"], cap.io);
    expect(code, `err=${JSON.stringify(cap.err)}`).toBe(4);
    expect(seam.calls.land).toEqual(["alice"]);
    expect(seam.calls.mark).toEqual(["alice"]);
    expect(cap.out[0]).toStartWith("flagged alice killed");
  });
});


describe("#857 narrator/narrator-N board authors refused", () => {
  test("CLI post and core appendBoardMessage refuse narrator authors; ordinary authors still post", async () => {
    const fx = makeRealRun("857-narrator");
    addMember(fx.handle.runDir, { name: "narrator", role: "narrator" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "narrator-1", role: "narrator" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const before = readFileSync(boardPath, "utf8");

    for (const author of ["narrator", "narrator-1"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["post", fx.handle.runId, author, "probe from narrator", "--project", fx.project],
        cap.io,
      );
      expect(code, `post ${author} must exit 1`).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n")).toContain(author);
      expect(cap.err.join("\n").toLowerCase()).toContain("files-only");
      expect(readFileSync(boardPath, "utf8"), `post ${author} must not mutate board`).toBe(before);

      const error = errorOf(() =>
        appendBoardMessage(
          fx.handle.runDir,
          { from: author, text: "direct" },
          { xdgDataHome: fx.xdg },
        ),
      );
      expect(error, `core append ${author} must throw`).toBeInstanceOf(Error);
      expect(String(error)).toContain(author);
      expect(String(error).toLowerCase()).toContain("files-only");
      expect(readFileSync(boardPath, "utf8"), `core append ${author} must not mutate board`).toBe(before);
    }

    // Positive controls: coordinator and a registered worker still post.
    const coordinator = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", "hello", "--project", fx.project],
        coordinator.io,
      ),
    ).toBe(0);
    expect(coordinator.out).toEqual(["#1 coordinator: hello"]);

    const alice = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["post", fx.handle.runId, "alice", "hi", "--project", fx.project], alice.io),
    ).toBe(0);
    expect(alice.out).toEqual(["#2 alice: hi"]);
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => m.from)).toEqual([
      "coordinator",
      "alice",
    ]);
  });
});


describe("#858 CLI land refuses coordinator and echoes canonical member name", () => {
  test("land coordinator aliases exit 1 ERROR with no members.json mutation", async () => {
    const fx = makeRealRun("858-coord");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    const workspaceBefore = JSON.stringify(
      getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg }).workspace,
    );

    for (const alias of ["coordinator", "Coordinator", "@Coordinator", "@@coordinator"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["land", fx.handle.runId, alias, "--project", fx.project], cap.io);
      expect(code, `land ${alias} must exit 1: err=${JSON.stringify(cap.err)}`).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n").toLowerCase()).toContain("coordinator");
      expect(readFileSync(membersPath, "utf8"), `land ${alias} must not mutate members.json`).toBe(
        before,
      );
      expect(
        JSON.stringify(getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg }).workspace),
      ).toBe(workspaceBefore);
    }
  });

  test("land aliases echo canonical name; regular member still lands; unknown still exit 1", async () => {
    const fx = makeRealRun("858-canonical");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["land", fx.handle.runId, " @Alice ", "--project", fx.project], cap.io);
    expect(code, `err=${JSON.stringify(cap.err)}`).toBe(0);
    expect(cap.err).toEqual([]);
    expect(cap.out).toEqual(["marked alice landed (commitsAhead=0)"]);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).workspace.landed).toBe(true);

    const ghost = captureIO({ env: fx.env, projectDir: fx.project });
    const ghostCode = await main(["land", fx.handle.runId, "ghost", "--project", fx.project], ghost.io);
    expect(ghostCode).toBe(1);
    expect(ghost.out).toEqual([]);
    expect(ghost.err[0]).toStartWith("ERROR:");
    expect(ghost.err.join("\n")).toContain("ghost");
  });

  test("seam: null or non-normalized coordinator getMember records fail closed without markWorkspaceLanded", async () => {
    const marked: string[] = [];
    const makeCore = (record: unknown): CoreSeam => ({
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: () => record,
      markWorkspaceLanded: (_runDir, name) => {
        marked.push(name);
        return { mode: "inherit", landed: true };
      },
    });
    for (const record of [null, { name: "COORDINATOR", state: "waiting" }]) {
      const cap = captureIO({ core: makeCore(record), projectDir: "." });
      const code = await main(["land", "run-1", "@COORDINATOR"], cap.io);
      expect(code).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
    }
    expect(marked).toEqual([]);
  });
});


describe("#859 CLI kill dirty commitsAhead=0 hint", () => {
  test("dirty workspace hint recommends commit/discard or --force, never land", async () => {
    const root = makeTemp("859-dirty");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    git(project, ["init", "-q"]);
    writeFileSync(join(project, "a.txt"), "base\n");
    git(project, ["add", "a.txt"]);
    git(project, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "init"]);
    const handle = createRun(project, { goal: "859", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alice", role: "worker", workspace: { mode: "inherit" } }, { xdgDataHome: xdg });
    writeFileSync(join(project, "dirty.txt"), "uncommitted\n");
    const env: Record<string, string | undefined> = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };

    const run1 = async (argv: string[]) => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main([...argv, "--project", project], cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    const kill1 = await run1(["kill", handle.runId, "alice"]);
    expect(kill1.code).toBe(1);
    expect(kill1.out).toEqual([]);
    const kill1Err = kill1.err[0] ?? "";
    expect(kill1Err).toContain("ERROR:");
    expect(kill1Err).toContain("commitsAhead=0");
    expect(kill1Err.toLowerCase()).toMatch(/uncommitted|dirty/);
    expect(kill1Err.toLowerCase()).not.toContain("land its workspace first");
    expect(kill1Err.toLowerCase()).toMatch(/commit|clean|discard/);
    expect(kill1Err).toContain("--force");

    // land still exits 0 but cannot clear the veto; the hint no longer loops.
    const land = await run1(["land", handle.runId, "alice"]);
    expect(land.code).toBe(0);
    const kill2 = await run1(["kill", handle.runId, "alice"]);
    expect(kill2.code).toBe(1);
    expect((kill2.err[0] ?? "").toLowerCase()).not.toContain("land its workspace first");
    expect(getMember(handle.runDir, "alice", { xdgDataHome: xdg }).state).toBe("waiting");

    // Positive control: following the hint (clean the tree) clears the veto.
    rmSync(join(project, "dirty.txt"), { force: true });
    const kill3 = await run1(["kill", handle.runId, "alice"]);
    expect(kill3.code, `err=${JSON.stringify(kill3.err)}`).toBe(4);
    expect(kill3.out[0]).toContain("flagged alice killed");
  });

  test("positive control: commitsAhead>0 refusal still recommends landing the workspace first", async () => {
    const seam: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: () => ({ name: "alice", state: "waiting" }),
      landMemberWorkspace: () => ({ landed: false, commitsAhead: 2 }),
      markMemberKilled: () => ({ name: "alice", state: "killed" }),
    };
    const cap = captureIO({ core: seam, projectDir: "." });
    const code = await main(["kill", "run-1", "alice"], cap.io);
    expect(code).toBe(1);
    expect(cap.err[0]).toContain("commitsAhead=2");
    expect(cap.err[0]).toContain("land its workspace first");
    expect(cap.err[0]).toContain("--force");
  });
});


describe("#1015 kill dirty+commitsAhead>0 hint", () => {
  test("dirty workspace with ahead commits never recommends land and clears only after dirty is removed", async () => {
    const root = makeTemp("1015-dirty-ahead");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    git(project, ["init", "-q"]);
    writeFileSync(join(project, "a.txt"), "base\n");
    git(project, ["add", "a.txt"]);
    git(project, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "init"]);
    const opts = { xdgDataHome: xdg };
    const handle = createRun(project, { goal: "g", ...opts });
    addMember(handle.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(handle.runDir, project, "alice", "share", opts);
    const wsPath = ws.path ?? "";
    expect(wsPath).not.toBe("");
    writeFileSync(join(wsPath, "committed.txt"), "c\n");
    git(wsPath, ["add", "committed.txt"]);
    git(wsPath, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "one"]);
    writeFileSync(join(wsPath, "dirty.txt"), "u\n");
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const run = async (argv: string[]) => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main([...argv, "--project", project], cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    const kill1 = await run(["kill", handle.runId, "alice"]);
    expect(kill1.code).toBe(1);
    expect(kill1.out).toEqual([]);
    const kill1Err = kill1.err[0] ?? "";
    expect(kill1Err).toContain("commitsAhead=1");
    expect(kill1Err.toLowerCase()).toMatch(/dirty|uncommitted/);
    expect(kill1Err.toLowerCase()).not.toContain("land its workspace first");
    expect(kill1Err).toContain("--force");

    const land = await run(["land", handle.runId, "alice"]);
    expect(land.code).toBe(0);
    expect(land.out[0]).toContain("marked alice landed");

    const kill2 = await run(["kill", handle.runId, "alice"]);
    expect(kill2.code).toBe(1);
    const kill2Err = kill2.err[0] ?? "";
    expect(kill2Err).toContain("commitsAhead=1");
    expect(kill2Err.toLowerCase()).toMatch(/dirty|uncommitted/);
    expect(kill2Err.toLowerCase()).not.toContain("land its workspace first");
    expect(getMember(handle.runDir, "alice", opts).state).toBe("waiting");

    // Positive control: cleaning the dirty tree clears the veto (landed:true from land).
    rmSync(join(wsPath, "dirty.txt"), { force: true });
    const kill3 = await run(["kill", handle.runId, "alice"]);
    expect(kill3.code, `err=${JSON.stringify(kill3.err)}`).toBe(4);
    expect(kill3.out[0]).toContain("flagged alice killed");
  });
});


describe("#1203 CLI add --brief posts on member home channel main", () => {
  test("brief lands on main even when coordinator is subscribed to a custom channel", async () => {
    const root = makeTemp("1203-brief");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(proj, { goal: "channel parity", xdgDataHome: xdg });
    createChannel(run.runDir, { name: "ops" }, opts);
    subscribeMember(run.runDir, "coordinator", "ops", opts);
    expect(getMember(run.runDir, "coordinator", opts).channels).toEqual(["ops"]);

    const env = { HOME: root, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: join(root, "cfg") };
    const cap = captureIO({ env, projectDir: proj });
    expect(
      await main(["add", run.runId, "alice", "--brief", "cli brief", "--project", proj], cap.io),
    ).toBe(4);
    const board = readBoard(run.runDir, 0, opts);
    expect(board.map((message) => ({ channel: message.channel, text: message.text }))).toEqual([
      { channel: "main", text: "@alice cli brief" },
    ]);
    expect(readBoardForChannel(run.runDir, "main", 0, opts).map((m) => m.text)).toEqual([
      "@alice cli brief",
    ]);
    expect(getMember(run.runDir, "alice", opts).channels).toEqual([]);
  });
});


function realHandle(goal: string) {
  const xdg = mkdtempSync(join(tmpdir(), "tw-p2-cli-board-add-"));
  const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
  const handle = createRun(xdg, { goal, xdgDataHome: xdg });
  return { xdg, env, handle };
}

describe("P2 #585: CLI post/wake/add brief author receipt parity", () => {
  test("post as coordinator updates its receipt and monitor reports no stall", async () => {
    const { xdg, env, handle } = realHandle("p2-585-post");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const before = getMember(handle.runDir, "coordinator", { xdgDataHome: xdg });
      expect(before.state).toBe("waiting");
      expect(before.lastPostSeq).toBeNull();

      const post = captureIO({ env, projectDir: xdg });
      expect(await main(["post", handle.runId, "coordinator", "@alpha status update"], post.io)).toBe(0);
      expect(post.out).toEqual(["#1 coordinator: @alpha status update"]);

      const after = getMember(handle.runDir, "coordinator", { xdgDataHome: xdg });
      expect(after.lastPostSeq).toBe(1);
      expect(after.state).toBe("working");

      const monitor = captureIO({ env, projectDir: xdg });
      expect(await main(["monitor", handle.runId], monitor.io)).toBe(0);
      expect(monitor.out).toEqual(["stall: none"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("post as a registered worker updates that author's receipt, not coordinator's", async () => {
    const { xdg, env, handle } = realHandle("p2-585-post-worker");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const post = captureIO({ env, projectDir: xdg });
      expect(await main(["post", handle.runId, "alpha", "@coordinator ready"], post.io)).toBe(0);
      expect(post.out).toEqual(["#1 alpha: @coordinator ready"]);

      const alpha = getMember(handle.runDir, "alpha", { xdgDataHome: xdg });
      expect(alpha.lastPostSeq).toBe(1);
      expect(alpha.state).toBe("working");
      const coordinator = getMember(handle.runDir, "coordinator", { xdgDataHome: xdg });
      expect(coordinator.lastPostSeq).toBeNull();
      expect(coordinator.state).toBe("waiting");
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("post as an unregistered system author is not given a receipt and does not fail", async () => {
    const { xdg, env, handle } = realHandle("p2-585-post-system");
    try {
      const post = captureIO({ env, projectDir: xdg });
      expect(await main(["post", handle.runId, "monitor", "ping @coordinator"], post.io)).toBe(0);
      expect(post.out).toEqual(["#1 monitor: ping @coordinator"]);
      expect(listMembers(handle.runDir, { xdgDataHome: xdg }).map((m) => m.name)).toEqual([
        "coordinator",
      ]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("wake as coordinator updates its receipt and monitor reports no stall", async () => {
    const { xdg, env, handle } = realHandle("p2-585-wake");
    try {
      addMember(handle.runDir, { name: "alpha", role: "worker" }, { xdgDataHome: xdg });
      const wake = captureIO({ env, projectDir: xdg });
      expect(
        await main(["wake", handle.runId, "alpha", "--text", "@alpha wake up"], wake.io),
      ).toBe(0);
      expect(wake.out).toEqual(["#1 coordinator: @alpha wake up"]);

      const coordinator = getMember(handle.runDir, "coordinator", { xdgDataHome: xdg });
      expect(coordinator.lastPostSeq).toBe(1);
      expect(coordinator.state).toBe("working");

      const monitor = captureIO({ env, projectDir: xdg });
      expect(await main(["monitor", handle.runId], monitor.io)).toBe(0);
      expect(monitor.out).toEqual(["stall: none"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("add --brief as coordinator updates its receipt and monitor reports no stall", async () => {
    const { xdg, env, handle } = realHandle("p2-585-add");
    try {
      const add = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "beta", "--brief", "do the thing"], add.io)).toBe(4);
      expect(add.out[0]).toContain("added-unbound beta");

      const coordinator = getMember(handle.runDir, "coordinator", { xdgDataHome: xdg });
      expect(coordinator.lastPostSeq).toBe(1);
      expect(coordinator.state).toBe("working");

      const monitor = captureIO({ env, projectDir: xdg });
      expect(await main(["monitor", handle.runId], monitor.io)).toBe(0);
      expect(monitor.out).toEqual(["stall: none"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe("P2 #538: CLI add --brief fails atomically before consuming the member name", () => {
  test("oversized brief leaves no member/board post and retry succeeds", async () => {
    const { xdg, env, handle } = realHandle("p2-538-oversized");
    try {
      // "@delta " adds 7 bytes, so MAX_BOARD_TEXT_BYTES bytes of brief overflows the cap.
      const oversized = "x".repeat(MAX_BOARD_TEXT_BYTES);
      const failed = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "delta", "--brief", oversized], failed.io)).toBe(1);
      expect(failed.err.join("\n")).toContain(
        `message text must be at most ${MAX_BOARD_TEXT_BYTES} bytes`,
      );
      expect(listMembers(handle.runDir, { xdgDataHome: xdg }).map((m) => m.name)).toEqual([
        "coordinator",
      ]);
      expect(readBoard(handle.runDir, 0, { xdgDataHome: xdg })).toEqual([]);

      const retry = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "delta", "--brief", "valid brief"], retry.io)).toBe(4);
      expect(retry.out[0]).toContain("added-unbound delta");
      const member = getMember(handle.runDir, "delta", { xdgDataHome: xdg });
      expect(member.state).toBe("waiting");
      expect(
        readBoard(handle.runDir, 0, { xdgDataHome: xdg }).map((m) => `${m.from}: ${m.text}`),
      ).toEqual(["coordinator: @delta valid brief"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });

  test("missing board leaves no member and retry succeeds once board is restored", async () => {
    const { xdg, env, handle } = realHandle("p2-538-missing-board");
    try {
      const boardPath = join(handle.runDir, "board.jsonl");
      rmSync(boardPath);
      const failed = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "gamma", "--brief", "do the thing"], failed.io)).toBe(1);
      expect(failed.err.join("\n")).toContain("board missing");
      expect(listMembers(handle.runDir, { xdgDataHome: xdg }).map((m) => m.name)).toEqual([
        "coordinator",
      ]);
      // CodeQL js/file-system-race: no existsSync pre-check. The wx open
      // below IS the absence proof (EEXIST if still present after rmSync)
      // and the recreation in one step.
      const boardFd = openSync(boardPath, "wx");
      try {
        writeSync(boardFd, "");
      } finally {
        closeSync(boardFd);
      }
      const retry = captureIO({ env, projectDir: xdg });
      expect(await main(["add", handle.runId, "gamma", "--brief", "do the thing"], retry.io)).toBe(4);
      expect(retry.out[0]).toContain("added-unbound gamma");
      const member = getMember(handle.runDir, "gamma", { xdgDataHome: xdg });
      expect(member.state).toBe("waiting");
      expect(
        readBoard(handle.runDir, 0, { xdgDataHome: xdg }).map((m) => `${m.from}: ${m.text}`),
      ).toEqual(["coordinator: @gamma do the thing"]);
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

