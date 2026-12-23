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
  listMembers,
  readBoard,
  readBoardForChannel,
  subscribeMember,
  updateMember,
  type RunErrorCode,
} from "../../src/core/index.ts";

// P2 Wave cluster channels-board: #634 channel registry existence/archive
// enforcement. Expected behavior: unknown channels can be neither subscribed
// nor posted to; archived channels refuse new posts/wakes/subscriptions while
// their existing history stays readable.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-registry-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { runDir: run.runDir, opts: { dataDir: xdg } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunError);
    expect((error as RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function catchRunError(fn: () => unknown): RunError {
  try {
    fn();
  } catch (error) {
    if (error instanceof RunError) return error;
    throw error;
  }
  throw new Error("expected a RunError");
}

describe("P2 #634: channel registry existence and archive enforcement", () => {
  test("addMember refuses unknown channels and leaves no partial member record", () => {
    const { runDir, opts } = makeRun("registry-add-unknown");
    expectCode(() => addMember(runDir, { name: "alice", channels: ["ghost"] }, opts), "invalid_member");
    expectCode(
      () => addMember(runDir, { name: "carol", channels: ["ops", "ghost"] }, opts),
      "invalid_member",
    );
    expect(listMembers(runDir, opts).some((member) => member.name === "alice")).toBe(false);
    expect(listMembers(runDir, opts).some((member) => member.name === "carol")).toBe(false);

    createChannel(runDir, { name: "ops" }, opts);
    expect(addMember(runDir, { name: "bob", channels: ["ops"] }, opts).channels).toEqual(["ops"]);
    expect(addMember(runDir, { name: "mainsub", channels: ["main"] }, opts).channels).toEqual(["main"]);
  });

  test("updateMember channels requires registered channels", () => {
    const { runDir, opts } = makeRun("registry-update-unknown");
    addMember(runDir, { name: "alice" }, opts);
    expectCode(() => updateMember(runDir, "alice", { channels: ["ghost"] }, opts), "invalid_member");
    createChannel(runDir, { name: "ops" }, opts);
    expect(updateMember(runDir, "alice", { channels: ["ops"] }, opts).channels).toEqual(["ops"]);
  });

  test("posting to an unknown channel is refused and never reaches the board", () => {
    const { runDir, opts } = makeRun("registry-post-unknown");
    const error = catchRunError(() =>
      appendBoardMessage(runDir, { from: "coordinator", text: "hello ghost2", channel: "ghost2" }, opts),
    );
    expect(error.message.length).toBeGreaterThan(0);
    expect(readBoard(runDir, 0, opts)).toEqual([]);
  });

  test("posting to an archived channel is refused, wakes nobody, and keeps history readable", () => {
    const { runDir, opts } = makeRun("registry-post-archived");
    createChannel(runDir, { name: "ops" }, opts);
    addMember(runDir, { name: "bob", channels: ["ops"] }, opts);
    const live = appendBoardMessage(runDir, { from: "coordinator", text: "@bob ops live", channel: "ops" }, opts);
    expect(live.seq).toBe(1);
    archiveChannel(runDir, "ops", opts);

    const error = catchRunError(() =>
      appendBoardMessage(runDir, { from: "coordinator", text: "@#ops ping", channel: "ops" }, opts),
    );
    expect(error.message.length).toBeGreaterThan(0);

    // No new post landed: archived history is unchanged and still readable.
    expect(readBoard(runDir, 0, opts).map((message) => message.seq)).toEqual([1]);
    expect(readBoardForChannel(runDir, "ops", 0, opts).map((message) => message.seq)).toEqual([1]);
    expect(readBoardForChannel(runDir, "ops", 1, opts)).toEqual([]);
  });

  test("archived channels refuse new subscriptions while unknown channels stay refused", () => {
    const { runDir, opts } = makeRun("registry-subscribe-archived");
    createChannel(runDir, { name: "ops" }, opts);
    addMember(runDir, { name: "bob" }, opts);
    addMember(runDir, { name: "carol" }, opts);
    appendBoardMessage(runDir, { from: "coordinator", text: "archived history", channel: "ops" }, opts);
    archiveChannel(runDir, "ops", opts);

    expectCode(() => subscribeMember(runDir, "bob", "ops", opts), "invalid_member");
    expectCode(() => subscribeMember(runDir, "carol", "ghost", opts), "invalid_member");
    // Prior history remains readable after archive.
    expect(readBoardForChannel(runDir, "ops", 0, opts).map((message) => message.text)).toEqual([
      "archived history",
    ]);
  });
});
