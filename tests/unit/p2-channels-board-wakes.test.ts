import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  addMember,
  appendBoardMessage,
  archiveChannel,
  createChannel,
  createRun,
  messagesFor,
  wakesMember,
} from "../../src/core/index.ts";

// P2 Wave cluster channels-board: #587 @#channel wake routing parity with agy
// 1.6.3. Expected: @#channel wakes subscribed members from ANY home channel;
// @#main is refused like a channel address; standing roles (coordinator,
// narrator, monitor) receive all-channel wakes; unknown/archived channels call
// nobody.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-wakes-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
}

describe("P2 #587: @#channel wake semantics", () => {
  test("@#channel wakes subscribed members from any home channel", () => {
    const { runDir, opts } = makeRun("wakes-cross-channel");
    createChannel(runDir, { name: "parser" }, opts);
    createChannel(runDir, { name: "extra" }, opts);
    addMember(runDir, { name: "worker-1", role: "worker", channels: ["parser"] }, opts);
    addMember(runDir, { name: "bob", role: "worker" }, opts);

    const fromExtra = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser status?", channel: "extra" },
      opts,
    );
    const sameChannel = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser same channel", channel: "parser" },
      opts,
    );
    const fromMain = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#parser from main", channel: "main" },
      opts,
    );

    expect(
      wakesMember(fromExtra, "worker-1", {
        subscribedChannels: ["main", "parser"],
        mentionsOnly: true,
      }),
    ).toBe(true);
    expect(messagesFor("worker-1", runDir, 0, opts).map((message) => message.seq)).toEqual([
      fromExtra.seq,
      sameChannel.seq,
      fromMain.seq,
    ]);
    // A non-subscriber is not woken by the channel address.
    expect(messagesFor("bob", runDir, 0, opts)).toEqual([]);
  });

  test("@#main is refused as a channel address even from main", () => {
    const { runDir, opts } = makeRun("wakes-main-refused");
    addMember(runDir, { name: "worker-1", role: "worker" }, opts);

    expect(
      wakesMember(
        { from: "coordinator", text: "@#main status?", channel: "main" },
        "worker-1",
        { subscribedChannels: ["main"], mentionsOnly: true },
      ),
    ).toBe(false);
    expect(
      wakesMember(
        { from: "coordinator", text: "@#main status?", channel: "extra" },
        "worker-1",
        { subscribedChannels: ["main", "extra"], mentionsOnly: true },
      ),
    ).toBe(false);

    const posted = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#main broadcast", channel: "main" },
      opts,
    );
    expect(posted.seq).toBe(1);
    expect(messagesFor("worker-1", runDir, 0, opts)).toEqual([]);
  });

  test("standing roles coordinator/narrator/monitor receive all-channel @#channel wakes", () => {
    const { runDir, opts } = makeRun("wakes-standing-roles");
    createChannel(runDir, { name: "parser" }, opts);
    createChannel(runDir, { name: "extra" }, opts);
    addMember(runDir, { name: "worker-1", role: "worker", channels: ["parser"] }, opts);
    addMember(runDir, { name: "bob", role: "worker" }, opts);
    addMember(runDir, { name: "monitor", role: "monitor" }, opts);
    addMember(runDir, { name: "narrator-1", role: "narrator" }, opts);

    // Author is a non-subscriber (bob), not a standing role: own-post
    // exclusion must still hold for the coordinator/monitor/narrator targets.
    const post = appendBoardMessage(
      runDir,
      { from: "bob", text: "@#parser all hands", channel: "extra" },
      opts,
    );
    for (const name of ["worker-1", "monitor", "narrator-1", "coordinator"]) {
      expect(messagesFor(name, runDir, 0, opts).map((message) => message.seq)).toEqual([post.seq]);
    }
    // An unsubscribed ordinary member still does not receive the channel wake.
    expect(messagesFor("bob", runDir, 0, opts)).toEqual([]);
  });

  test("unknown or archived @#channel addresses call nobody", () => {
    const { runDir, opts } = makeRun("wakes-unknown-archived");
    createChannel(runDir, { name: "archived-ch" }, opts);
    addMember(runDir, { name: "bob", role: "worker", channels: ["archived-ch"] }, opts);
    addMember(runDir, { name: "monitor", role: "monitor" }, opts);
    addMember(runDir, { name: "narrator-1", role: "narrator" }, opts);
    const history = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "archived history", channel: "archived-ch" },
      opts,
    );
    expect(history.seq).toBe(1);
    archiveChannel(runDir, "archived-ch", opts);

    const ghost = appendBoardMessage(
      runDir,
      { from: "coordinator", text: "@#ghost call", channel: "main" },
      opts,
    );
    let archivedSeq: number | undefined;
    try {
      archivedSeq = appendBoardMessage(
        runDir,
        { from: "coordinator", text: "@#archived-ch ping", channel: "main" },
        opts,
      ).seq;
    } catch (error) {
      // #634 may refuse addressing an archived channel outright; that also
      // satisfies "calls nobody" because no post exists.
      if (!(error instanceof RunError)) throw error;
    }

    for (const name of ["bob", "monitor", "narrator-1", "coordinator"]) {
      const wokenSeqs = messagesFor(name, runDir, 0, opts).map((message) => message.seq);
      expect(wokenSeqs).not.toContain(ghost.seq);
      if (archivedSeq !== undefined) {
        expect(wokenSeqs).not.toContain(archivedSeq);
      }
    }
  });
});
