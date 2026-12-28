import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_BOARD_TEXT_BYTES,
  MAX_CHANNEL_TOPIC_BYTES,
  MAX_GOAL_BYTES,
  MAX_REGISTRY_STRING_BYTES,
  RunError,
  addMember,
  appendBoardMessage,
  archiveChannel,
  bindMemberSession,
  createChannel,
  createRun,
  detectStall,
  doneMessage,
  listMembers,
  listRunsDetailed,
  loadMembers,
  loadRun,
  markMemberKilled,
  messagesFor,
  persistedJsonStringBytes,
  projectKeyForProjectDir,
  readBoard,
  repairBoard,
  repairMembers,
  repairRun,
  resolveRunDir,
  subscribeMember,
  unsubscribeMember,
  updateMember,
  type BoardMessage,
  type MemberRecord,
  type RunErrorCode,
} from "../../src/core/index.ts";

// Worker A (RED) cluster p3-core-store-1 regression tests for #744, #746,
// #747, #748, #750, #752 and #753. New isolated file: no existing test or
// source changed.
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
} {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store-1-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): RunError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    const runError = error as RunError;
    expect(runError.code).toBe(code);
    return runError;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function attemptCode(fn: () => unknown): string {
  try {
    fn();
    return "ok";
  } catch (error) {
    if (error instanceof RunError) return error.code;
    return `unexpected:${String(error)}`;
  }
}

function legacyProjectKeyFromCanonical(canonical: string): string {
  const slugRaw = canonical
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const slug = (slugRaw === "" ? "project" : slugRaw).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${suffix}`;
}

function git(cwd: string, args: readonly string[]): string {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) {
    delete env[name];
  }
  const result = spawnSync("git", [...args], { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${String(result.stderr)}`,
    );
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

function detectStallWithChannels(input: {
  members: MemberRecord[];
  board: BoardMessage[];
  doneSeq: number | null;
  channels?: readonly { name: string; archived?: boolean }[];
}) {
  return detectStall(input);
}

function seedRegistryForMutationGate(runDir: string, opts: { dataDir: string }): void {
  createChannel(runDir, { name: "ops" }, opts);
  createChannel(runDir, { name: "extra" }, opts);
  addMember(runDir, { name: "bob", channels: ["ops"] }, opts);
  addMember(runDir, { name: "victim" }, opts);
}

function mutateAttempts(runDir: string, opts: { dataDir: string }): Array<[string, string]> {
  const attempts: Array<[string, () => unknown]> = [
    ["addMember", () => addMember(runDir, { name: "carol" }, opts)],
    ["createChannel", () => createChannel(runDir, { name: "new-chan" }, opts)],
    ["bindMemberSession", () => bindMemberSession(runDir, "bob", "sess-1", undefined, opts)],
    ["updateMember", () => updateMember(runDir, "bob", { mentionsOnly: false }, opts)],
    ["markMemberKilled", () => markMemberKilled(runDir, "victim", opts)],
    ["subscribeMember", () => subscribeMember(runDir, "bob", "extra", opts)],
    ["unsubscribeMember", () => unsubscribeMember(runDir, "bob", "ops", opts)],
    ["archiveChannel", () => archiveChannel(runDir, "extra", opts)],
  ];
  return attempts.map(([name, call]) => [name, attemptCode(call)]);
}

describe("P3 core-store-1 regressions", () => {
  test("#744 member/channel mutators fail closed before mutating a corrupt run.json", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-corrupt-gate", ...opts });
    seedRegistryForMutationGate(run.runDir, opts);
    const membersPath = join(run.runDir, "members.json");
    const membersBefore = readFileSync(membersPath, "utf8");
    writeFileSync(join(run.runDir, "run.json"), "{broken");

    const outcomes = mutateAttempts(run.runDir, opts);
    expect(outcomes).toEqual([
      ["addMember", "invalid_json"],
      ["createChannel", "invalid_json"],
      ["bindMemberSession", "invalid_json"],
      ["updateMember", "invalid_json"],
      ["markMemberKilled", "invalid_json"],
      ["subscribeMember", "invalid_json"],
      ["unsubscribeMember", "invalid_json"],
      ["archiveChannel", "invalid_json"],
    ]);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    expectCode(() => loadRun(run.runDir, opts), "invalid_json");
    expectCode(() => readBoard(run.runDir, 0, opts), "invalid_json");
  });

  test("#744 member/channel mutators fail closed before mutating a missing-run.json run", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-missing-gate", ...opts });
    seedRegistryForMutationGate(run.runDir, opts);
    const membersPath = join(run.runDir, "members.json");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));

    const outcomes = mutateAttempts(run.runDir, opts);
    expect(outcomes).toEqual([
      ["addMember", "not_found"],
      ["createChannel", "not_found"],
      ["bindMemberSession", "not_found"],
      ["updateMember", "not_found"],
      ["markMemberKilled", "not_found"],
      ["subscribeMember", "not_found"],
      ["unsubscribeMember", "not_found"],
      ["archiveChannel", "not_found"],
    ]);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    expectCode(() => loadRun(run.runDir, opts), "not_found");
    expectCode(() => readBoard(run.runDir, 0, opts), "not_found");
  });

  test("#746 stray non-directory write-key entry is corrupt and does not hide a valid legacy run", () => {
    const { xdg, project, opts } = makeTemp();
    const canonical = realpathSync.native(project);
    const legacyKey = legacyProjectKeyFromCanonical(canonical);
    const legacyRunDir = join(xdg, "opencode", "teamwork", legacyKey, "run-legacy");
    mkdirSync(legacyRunDir, { recursive: true });
    writeFileSync(
      join(legacyRunDir, "run.json"),
      JSON.stringify({
        runId: "run-legacy",
        projectDir: canonical,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const writeKeyStore = join(xdg, "opencode", "teamwork", projectKeyForProjectDir(canonical));
    mkdirSync(writeKeyStore, { recursive: true });
    const strayPath = join(writeKeyStore, "run-legacy");
    writeFileSync(strayPath, "stray file\n");

    const listing = listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-legacy"]);
    expect(listing.runs[0]?.runDir).toBe(legacyRunDir);
    const strayEntries = listing.corrupt.filter((entry) => entry.runDir === strayPath);
    expect(strayEntries).toHaveLength(1);
    expect(strayEntries[0]?.runId).toBe("run-legacy");
    expect(strayEntries[0]?.code).not.toBe("duplicate_store");
    expect(
      listing.corrupt.some((entry) => entry.runId === "run-legacy" && entry.code === "duplicate_store"),
    ).toBe(false);

    // The valid legacy run remains loadable and resolvable despite the stray file.
    expect(loadRun(legacyRunDir, opts).runId).toBe("run-legacy");
    expect(resolveRunDir(project, "run-legacy", opts)).toBe(legacyRunDir);
  });

  test("#747 detectStall does not report unknown @#channel post as unanswered-mention", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-ghost", ...opts });
    addMember(run.runDir, { name: "bob" }, opts);
    // Legacy board line (unknown @#channel posts are refused on the current
    // write path by #1112; detectStall still has to tolerate stored history).
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, from: "bob", text: "@#ghost anyone?" })}\n`,
    );
    expect(messagesFor("coordinator", run.runDir, 0, opts)).toEqual([]);

    const report = detectStall({
      members: listMembers(run.runDir, opts),
      board: readBoard(run.runDir, 0, opts),
      doneSeq: null,
    });
    const misclassified =
      report.cause === "unanswered-mention" && (report.waitingOn ?? []).includes("coordinator");
    expect(misclassified).toBe(false);
  });

  test("#747 detectStall does not treat archived @#channel posts as unanswered-mention", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-archived", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob", channels: ["ops"] }, opts);
    archiveChannel(run.runDir, "ops", opts);
    // Legacy stored line (archived @#channel posts are refused on write by #1112).
    writeFileSync(
      join(run.runDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, from: "bob", text: "@#ops anyone?", channel: "main" })}\n`,
    );
    expect(messagesFor("coordinator", run.runDir, 0, opts)).toEqual([]);
    expect(messagesFor("bob", run.runDir, 0, opts)).toEqual([]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const withoutChannels = detectStall({ members, board, doneSeq: null });
    const withChannels = detectStallWithChannels({ members, board, doneSeq: null, channels });
    const misclassified = [withoutChannels, withChannels].map(
      (report) =>
        report.cause === "unanswered-mention" &&
        (report.waitingOn ?? []).some((name) => name === "coordinator" || name === "bob"),
    );
    expect(misclassified).toEqual([false, false]);
  });

  test("#747 detectStall keeps valid open @#channel wake semantics for subscribed member", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-open-member", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob", channels: ["ops"] }, opts);
    const post = appendBoardMessage(run.runDir, { from: "coordinator", text: "@#ops hi" }, opts);
    expect(messagesFor("bob", run.runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const report = detectStallWithChannels({ members, board, doneSeq: null, channels });
    expect(report.cause).toBe("unanswered-mention");
    expect(report.waitingOn ?? []).toContain("bob");
    expect(report.citeSeqs).toContain(post.seq);
  });

  test("#747 detectStall keeps standing-role all-channel wake semantics for coordinator", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-stall-open-standing", ...opts });
    createChannel(run.runDir, { name: "ops" }, opts);
    addMember(run.runDir, { name: "bob" }, opts);
    const post = appendBoardMessage(run.runDir, { from: "bob", text: "@#ops all hands" }, opts);
    expect(messagesFor("coordinator", run.runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);

    const members = listMembers(run.runDir, opts);
    const board = readBoard(run.runDir, 0, opts);
    const channels = loadMembers(run.runDir, opts).channels;
    const report = detectStallWithChannels({ members, board, doneSeq: null, channels });
    expect(report.cause).toBe("unanswered-mention");
    expect(report.waitingOn ?? []).toContain("coordinator");
    expect(report.citeSeqs).toContain(post.seq);
  });

  test("#748 invalid UTF-8 board line fails closed and repairBoard quarantines byte-verbatim", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-utf8-board", ...opts });
    const raw = Buffer.concat([
      Buffer.from('{"seq":1,"from":"coordinator","text":"bad', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('","mentions":[],"channel":"main","channels":[],"kind":"message"}\n', "utf8"),
    ]);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, raw);

    expectCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: "blocked by corrupt board" }, opts),
      "invalid_board_message",
    );

    const repaired = repairBoard(run.runDir, opts);
    expect(repaired.kept).toBe(0);
    expect(repaired.dropped).toBe(1);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairBoard did not quarantine the invalid board line");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(raw.toString("hex"));
    const boardAfter = readFileSync(boardPath);
    expect(boardAfter.includes(0xff)).toBe(false);
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);
  });

  test("#748 invalid UTF-8 inside run.json fails closed as invalid_json and repairRun quarantines byte-verbatim", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-utf8-json", ...opts });
    const runJsonPath = join(run.runDir, "run.json");
    const raw = Buffer.concat([
      Buffer.from('{"runId":"run-utf8-json","projectDir":', "utf8"),
      Buffer.from(JSON.stringify(realpathSync.native(project)), "utf8"),
      Buffer.from(',"createdAt":"2026-01-01T00:00:00.000Z","goal":"bad', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}\n', "utf8"),
    ]);
    writeFileSync(runJsonPath, raw);

    expectCode(() => loadRun(run.runDir, opts), "invalid_json");
    const repaired = repairRun(run.runDir, { projectDir: project }, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairRun did not quarantine invalid run.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(raw.toString("hex"));
    const reloaded = loadRun(run.runDir, opts);
    expect(reloaded.runId).toBe("run-utf8-json");
    expect(reloaded.projectDir).toBe(realpathSync.native(project));
    expect(reloaded.goal).toBeUndefined();
  });

  test(
    "#750 legacy v1 store from a linked worktree is visible from main and cannot be shadowed",
    () => {
      const { root, project, opts } = makeTemp();
      git(project, ["init", "-q", "-b", "main"]);
      git(project, ["config", "user.email", "t@example.com"]);
      git(project, ["config", "user.name", "T"]);
      writeFileSync(join(project, "a"), "a\n");
      git(project, ["add", "a"]);
      git(project, ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"]);
      const linked = join(root, "linked");
      git(project, ["worktree", "add", "-q", linked, "HEAD"]);

      const run = createRun(linked, { runId: "run-v1wt", ...opts });
      const canonicalLinked = realpathSync.native(linked);
      const legacyKey = legacyProjectKeyFromCanonical(canonicalLinked);
      const v1Store = join(opts.dataDir, "opencode", "teamwork", legacyKey);
      mkdirSync(v1Store, { recursive: true });
      const moved = join(v1Store, "run-v1wt");
      renameSync(run.runDir, moved);

      const fromMain = listRunsDetailed(project, opts);
      expect(fromMain.runs.map((entry) => entry.runId)).toContain("run-v1wt");
      expect(fromMain.runs.find((entry) => entry.runId === "run-v1wt")?.runDir).toBe(moved);
      expect(fromMain.corrupt).toEqual([]);
      expect(resolveRunDir(project, "run-v1wt", opts)).toBe(moved);
      expectCode(() => createRun(project, { runId: "run-v1wt", ...opts }), "already_exists");
      const writeRunDir = join(
        opts.dataDir,
        "opencode",
        "teamwork",
        projectKeyForProjectDir(realpathSync.native(project)),
        "run-v1wt",
      );
      expect(existsSync(writeRunDir)).toBe(false);

      const fromLinked = listRunsDetailed(linked, opts);
      expect(fromLinked.runs.map((entry) => entry.runId)).toContain("run-v1wt");
      expect(fromLinked.runs.find((entry) => entry.runId === "run-v1wt")?.runDir).toBe(moved);
    },
    30_000,
  );

  test("#752 board text cap measures persisted JSON-escaped bytes", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-board-escaped-cap", ...opts });
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "\u0001".repeat(MAX_BOARD_TEXT_BYTES) },
          opts,
        ),
      "invalid_board_message",
    );
    expectCode(
      () => appendBoardMessage(run.runDir, { from: "coordinator", text: '"'.repeat(40000) }, opts),
      "invalid_board_message",
    );
    expectCode(
      () =>
        appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "\u0001".repeat(10923) },
          opts,
        ),
      "invalid_board_message",
    );
    expect(readBoard(run.runDir, 0, opts)).toEqual([]);

    const plainAtCap = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "x".repeat(MAX_BOARD_TEXT_BYTES) },
      opts,
    );
    expect(plainAtCap.text.length).toBe(MAX_BOARD_TEXT_BYTES);
    const multibyteAtCap = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "é".repeat(MAX_BOARD_TEXT_BYTES / 2) },
      opts,
    );
    expect(multibyteAtCap.text.length).toBe(MAX_BOARD_TEXT_BYTES / 2);
    const boundary = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "\u0001".repeat(10922) },
      opts,
    );
    expect(boundary.text.length).toBe(10922);
    expect(readBoard(run.runDir, 0, opts).map((message) => message.seq)).toEqual([
      plainAtCap.seq,
      multibyteAtCap.seq,
      boundary.seq,
    ]);
  });

  test("#752 doneMessage cap measures persisted JSON-escaped bytes", () => {
    expectCode(
      () => doneMessage("\u0001".repeat(MAX_BOARD_TEXT_BYTES)),
      "invalid_board_message",
    );
    expectCode(
      () => doneMessage("\u0001".repeat(MAX_BOARD_TEXT_BYTES - "[done] ".length)),
      "invalid_board_message",
    );
    const plain = doneMessage("x".repeat(MAX_BOARD_TEXT_BYTES - "[done] ".length));
    expect(plain.text.length).toBe(MAX_BOARD_TEXT_BYTES);
    expect(plain.text.startsWith("[done] ")).toBe(true);
  });

  test("#752 run goal cap measures persisted JSON-escaped bytes in createRun and repairRun", () => {
    const { project, opts } = makeTemp();
    expectCode(
      () =>
        createRun(project, {
          runId: "run-goal-escaped",
          goal: "\u0001".repeat(MAX_GOAL_BYTES),
          ...opts,
        }),
      "invalid_input",
    );
    const plain = createRun(project, {
      runId: "run-goal-plain",
      goal: "g".repeat(MAX_GOAL_BYTES),
      ...opts,
    });
    expect(plain.goal?.length).toBe(MAX_GOAL_BYTES);

    const repairTarget = createRun(project, { runId: "run-goal-repair", ...opts });
    const runJsonPath = join(repairTarget.runDir, "run.json");
    writeFileSync(runJsonPath, "{broken");
    const brokenBytes = readFileSync(runJsonPath);
    expectCode(
      () =>
        repairRun(
          repairTarget.runDir,
          { projectDir: project, goal: "\u0001".repeat(MAX_GOAL_BYTES) },
          opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(runJsonPath).toString("hex")).toBe(brokenBytes.toString("hex"));
  });

  test("#752 member agent cap measures persisted JSON-escaped bytes on write and stored read", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-registry-agent", ...opts });
    expectCode(
      () => addMember(run.runDir, { name: "alice", agent: '"'.repeat(513) }, opts),
      "invalid_member",
    );
    expectCode(
      () =>
        addMember(
          run.runDir,
          { name: "control-agent", agent: "\u0001".repeat(MAX_REGISTRY_STRING_BYTES) },
          opts,
        ),
      "invalid_member",
    );
    const valid = addMember(run.runDir, { name: "alice", agent: '"'.repeat(512) }, opts);
    expect(valid.agent).toBe('"'.repeat(512));

    const membersPath = join(run.runDir, "members.json");
    const file = JSON.parse(readFileSync(membersPath, "utf8")) as {
      members: Array<{ name: string; agent: string | null }>;
    };
    const alice = file.members.find((member) => member.name === "alice");
    if (alice === undefined) throw new Error("alice missing from members.json");
    alice.agent = '"'.repeat(513);
    const corruptedBytes = Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8");
    writeFileSync(membersPath, corruptedBytes);

    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
    const repaired = repairMembers(run.runDir, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairMembers did not quarantine corrupt members.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(corruptedBytes.toString("hex"));
    const healed = loadMembers(run.runDir, opts);
    expect(healed.members.map((member) => member.name)).toContain("coordinator");
    expect(healed.members.some((member) => member.name === "alice")).toBe(false);
  });

  test("#752 channel topic cap measures persisted JSON-escaped bytes on write and raw UTF-8 legacy read tolerance (#1118)", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-channel-topic-cap", ...opts });
    expectCode(
      () => createChannel(run.runDir, { name: "ops", topic: '"'.repeat(513) }, opts),
      "invalid_member",
    );
    expectCode(
      () =>
        createChannel(
          run.runDir,
          { name: "ops", topic: "\u0001".repeat(MAX_CHANNEL_TOPIC_BYTES) },
          opts,
        ),
      "invalid_member",
    );
    const valid = createChannel(run.runDir, { name: "ops", topic: '"'.repeat(512) }, opts);
    expect(valid.topic).toBe('"'.repeat(512));

    const membersPath = join(run.runDir, "members.json");
    const file = JSON.parse(readFileSync(membersPath, "utf8")) as {
      channels: Array<{ name: string; topic: string }>;
    };
    const ops = file.channels.find((channel) => channel.name === "ops");
    if (ops === undefined) throw new Error("ops channel missing from members.json");
    // #1118: legacy pre-#752 stored topics are bounded by raw UTF-8 bytes;
    // escaped payloads whose raw length fits the cap remain readable.
    const legacyTopic = '"'.repeat(513);
    expect(Buffer.byteLength(legacyTopic, "utf8")).toBeLessThanOrEqual(MAX_CHANNEL_TOPIC_BYTES);
    expect(persistedJsonStringBytes(legacyTopic)).toBeGreaterThan(MAX_CHANNEL_TOPIC_BYTES);
    ops.topic = legacyTopic;
    writeFileSync(membersPath, `${JSON.stringify(file, null, 2)}\n`);
    expect(
      loadMembers(run.runDir, opts).channels.find((channel) => channel.name === "ops")?.topic,
    ).toBe(legacyTopic);

    // Stored raw-oversized topics still fail closed and repair quarantines them.
    ops.topic = '"'.repeat(MAX_CHANNEL_TOPIC_BYTES + 1);
    const corruptedBytes = Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8");
    writeFileSync(membersPath, corruptedBytes);

    expectCode(() => loadMembers(run.runDir, opts), "invalid_member");
    const repaired = repairMembers(run.runDir, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairMembers did not quarantine corrupt members.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(corruptedBytes.toString("hex"));
    const healed = loadMembers(run.runDir, opts);
    expect(healed.channels.map((channel) => channel.name)).toContain("main");
    expect(healed.channels.some((channel) => channel.name === "ops")).toBe(false);
  });

  test("#753 repairRun heals a valid-JSON project_mismatch record with verbatim quarantine", () => {
    const { root, project, opts } = makeTemp();
    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    const canonicalOther = realpathSync.native(other);
    const canonicalProject = realpathSync.native(project);
    const run = createRun(project, { runId: "mismatch", ...opts });
    const runJsonPath = join(run.runDir, "run.json");
    const record = JSON.parse(readFileSync(runJsonPath, "utf8")) as Record<string, unknown>;
    record["projectDir"] = canonicalOther;
    const preRepairBytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    writeFileSync(runJsonPath, preRepairBytes);

    const before = listRunsDetailed(project, opts);
    expect(before.runs).toEqual([]);
    expect(before.corrupt.map((entry) => `${entry.runId}:${entry.code}`)).toEqual([
      "mismatch:project_mismatch",
    ]);

    const repaired = repairRun(run.runDir, { projectDir: project }, opts);
    expect(repaired.restored).toBe(true);
    expect(repaired.quarantinePath).not.toBeNull();
    const quarantinePath = repaired.quarantinePath;
    if (quarantinePath === null) throw new Error("repairRun did not quarantine mismatched run.json");
    expect(readFileSync(quarantinePath).toString("hex")).toBe(preRepairBytes.toString("hex"));

    const after = listRunsDetailed(project, opts);
    expect(after.corrupt).toEqual([]);
    expect(after.runs.map((entry) => entry.runId)).toEqual(["mismatch"]);
    expect(loadRun(run.runDir, opts).projectDir).toBe(canonicalProject);
    expect(repairRun(run.runDir, { projectDir: project }, opts)).toEqual({
      restored: false,
      quarantinePath: null,
    });

    const healthy = createRun(project, { runId: "healthy", ...opts });
    expect(repairRun(healthy.runDir, { projectDir: project }, opts)).toEqual({
      restored: false,
      quarantinePath: null,
    });
  });
});
