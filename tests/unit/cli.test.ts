import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  doctorLines,
  incompleteMembers,
  main,
  normalizeBoardMessages,
  parseExperimentalConfig,
  wakesCliMember,
  type CliIO,
  type CoreSeam,
  type DoctorInfo,
} from "../../src/cli/index.ts";
import { messagesFor, type BoardMessage } from "../../src/core/index.ts";

const PLUGIN_PATH = join(import.meta.dir, "../../src/plugin/index.ts");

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
      // Core preserves `from` verbatim ("@alice" is not own-post for alice),
      // so an @all post from "@alice" still wakes alice (CodeRabbit #117).
      { seq: 9, from: "@alice", text: "broadcast", mentions: ["all"] },
      // Stored "@@alice" normalizes once to "@alice" — must NOT wake alice.
      { seq: 10, from: "coordinator", text: "hi", mentions: ["@@alice"] },
    ];
    const coreMessages: BoardMessage[] = raw.map((entry) => {
      const rec = entry as { seq: number; from: string; text: string; mentions: string[] };
      return { seq: rec.seq, from: rec.from, text: rec.text, mentions: rec.mentions, kind: "message" as const };
    });
    const cliMessages = normalizeBoardMessages(raw);
    const coreSeqs = messagesFor("alice", coreMessages, 0).map((m) => m.seq);
    const cliSeqs = cliMessages.filter((m) => wakesCliMember(m, "alice")).map((m) => m.seq);
    expect(coreSeqs).toEqual([1, 2, 3, 7, 9]);
    expect(cliSeqs).toEqual(coreSeqs);
  });

  test("prefix-shard wake agrees: @name wakes name-1 on both paths", () => {
    const coreMessages: BoardMessage[] = [
      { seq: 1, from: "coordinator", text: "@name brief", mentions: ["name"], kind: "message" },
    ];
    const cliMessages = normalizeBoardMessages(coreMessages);
    expect(messagesFor("name-1", coreMessages, 0).map((m) => m.seq)).toEqual([1]);
    expect(cliMessages.filter((m) => wakesCliMember(m, "name-1")).map((m) => m.seq)).toEqual([1]);
    expect(messagesFor("namex", coreMessages, 0)).toEqual([]);
    expect(cliMessages.filter((m) => wakesCliMember(m, "namex"))).toEqual([]);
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
    expect(await main(["status"], parsed.io)).toBe(0);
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
