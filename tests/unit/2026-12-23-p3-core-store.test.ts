import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  createRun,
  getMember,
  mentionsFromText,
  messagesFor,
  undeliveredFor,
  updateMember,
  wakesMember,
} from "../../src/core/index.ts";

// P3 Wave cluster core-store: #656 (both [P3] findings, Team 04 Wave 1/2).
// (A) Receipt cursors (lastReadSeq) are monotonic delivery cursors (#184):
// a regressing/stale receipt write through updateMember must never decrease
// the stored cursor or resurrect delivered messages, while legit advances
// and the other receipt fields (parkedSinceSeq) keep their semantics.
// (B) A trailing-hyphen mention (`@alice-`) must be addressable (§4.1
// doorbell: a persisted mention wakes its intended shard family). Trailing
// hyphens normalize away at every mention layer, uniformly like the #382
// `@@alice` strip-all-leading-@ normalization (core.test.ts #382 block).

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
}

describe("P3 #656 (A): lastReadSeq receipt cursor never regresses", () => {
  test("legit advance works; regressing and stale-equal writes are no-ops for the cursor", () => {
    const { runDir, opts } = makeRun("receipt-monotonic");
    addMember(runDir, { name: "alice" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice one" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice two" }, opts);
    expect(undeliveredFor(runDir, "alice", opts).map((m) => m.seq)).toEqual([1, 2]);

    // Legit advance to the head.
    expect(updateMember(runDir, "alice", { lastReadSeq: 2 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);

    // Regression to 0 must not resurrect seqs 1-2 (redelivery).
    expect(updateMember(runDir, "alice", { lastReadSeq: 0 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);

    // Stale intermediate and equal writes also leave the cursor put.
    expect(updateMember(runDir, "alice", { lastReadSeq: 1 }, opts).lastReadSeq).toBe(2);
    expect(updateMember(runDir, "alice", { lastReadSeq: 2 }, opts).lastReadSeq).toBe(2);
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
    expect(undeliveredFor(runDir, "alice", opts)).toEqual([]);
  });

  test("a clamped cursor does not block sibling receipt fields in the same patch", () => {
    const { runDir, opts } = makeRun("receipt-clamp-siblings");
    addMember(runDir, { name: "alice" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice one" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "@alice two" }, opts);
    updateMember(runDir, "alice", { lastReadSeq: 2 }, opts);

    // Plugin board_wait shape: cursor + parkedSinceSeq + state in one patch.
    // A stale cursor loses; parkedSinceSeq/state still apply.
    const parked = updateMember(
      runDir,
      "alice",
      { lastReadSeq: 0, parkedSinceSeq: 2, state: "working" },
      opts,
    );
    expect(parked.lastReadSeq).toBe(2);
    expect(parked.parkedSinceSeq).toBe(2);
    expect(parked.state).toBe("working");

    // parkedSinceSeq keeps its own set/clear semantics alongside a stale cursor.
    const cleared = updateMember(runDir, "alice", { lastReadSeq: 1, parkedSinceSeq: null }, opts);
    expect(cleared.lastReadSeq).toBe(2);
    expect(cleared.parkedSinceSeq).toBeNull();
    expect(getMember(runDir, "alice", opts).lastReadSeq).toBe(2);
  });
});

describe("P3 #656 (B): trailing-hyphen mentions are addressable", () => {
  test("mentionsFromText normalizes trailing hyphens; intact shard names unchanged", () => {
    expect(mentionsFromText("@alice- please check")).toEqual(["alice"]);
    expect(mentionsFromText("@alice-- please check")).toEqual(["alice"]);
    expect(mentionsFromText("@alice-1 please check")).toEqual(["alice-1"]);
    expect(mentionsFromText("@alice please check")).toEqual(["alice"]);
  });

  test("stored-mention path: a raw alice- candidate wakes alice and her shards, not alice2", () => {
    const stored = { from: "coordinator", text: "hi", mentions: ["alice-"] };
    expect(wakesMember(stored, "alice")).toBe(true);
    expect(wakesMember(stored, "alice-1")).toBe(true);
    expect(wakesMember(stored, "alice2")).toBe(false);
  });

  test("appended @alice- post persists an addressable mention and wakes the alice family", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-mention");
    addMember(runDir, { name: "alice" }, opts);
    addMember(runDir, { name: "alice-1" }, opts);
    addMember(runDir, { name: "alice2" }, opts);

    const posted = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@alice- please check" },
      opts,
    );
    expect(posted.mentions).toEqual(["alice"]);
    expect(messagesFor("alice", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice-1", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice2", runDir, 0, opts)).toEqual([]);
  });

  test("explicit alice- mention at write is normalized the same way", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-explicit");
    addMember(runDir, { name: "alice" }, opts);
    addMember(runDir, { name: "alice-1" }, opts);

    const posted = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "please check", mentions: ["alice-"] },
      opts,
    );
    expect(posted.mentions).toEqual(["alice"]);
    expect(messagesFor("alice", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
    expect(messagesFor("alice-1", runDir, 0, opts).map((m) => m.seq)).toEqual([posted.seq]);
  });

  test("a member literally named alice- stays registrable and still wakes", () => {
    const { runDir, opts } = makeRun("trailing-hyphen-literal");
    expect(addMember(runDir, { name: "alice-" }, opts).name).toBe("alice-");
    // Wave 2 qualifier: @alice- woke a literal alice- member pre-fix; the
    // normalized alice candidate still reaches it via the prefix rule.
    expect(wakesMember({ from: "coordinator", text: "@alice- hi", mentions: [] }, "alice-")).toBe(true);
  });
});
