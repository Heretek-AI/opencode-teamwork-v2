import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHANNEL_PATTERN,
  MEMBER_PATTERN,
  RunError,
  addMember,
  appendBoardMessage,
  channelsFromText,
  createChannel,
  createRun,
  mentionsFromText,
  messagesFor,
  type RunErrorCode,
} from "../../src/core/index.ts";

// P2 Wave cluster channels-board: #633 agy 1.6.3 name/pattern parity.
// These tests assert the EXPECTED agy 1.6.3 behavior (red on base af21a2a).

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRun(goal: string): { xdg: string; runDir: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-names-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const run = createRun(project, { dataDir: xdg, goal });
  return { xdg, runDir: run.runDir, opts: { dataDir: xdg } };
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

describe("P2 #633: agy 1.6.3 member/channel name parity", () => {
  test("MEMBER_PATTERN allows lowercase letter-or-digit start, underscore, and max 24 chars", () => {
    expect(MEMBER_PATTERN.test("parser_2")).toBe(true);
    expect(MEMBER_PATTERN.test("2fa")).toBe(true);
    expect(MEMBER_PATTERN.test("a")).toBe(true);
    expect(MEMBER_PATTERN.test("a".repeat(24))).toBe(true);
    expect(MEMBER_PATTERN.test("a".repeat(25))).toBe(false);
    expect(MEMBER_PATTERN.test("_parser")).toBe(false);
    expect(MEMBER_PATTERN.test("-parser")).toBe(false);
    expect(MEMBER_PATTERN.test("Parser")).toBe(false);
  });

  test("CHANNEL_PATTERN requires a lowercase letter start, no underscore, and max 24 chars", () => {
    expect(CHANNEL_PATTERN.test("ops")).toBe(true);
    expect(CHANNEL_PATTERN.test("ops-1")).toBe(true);
    expect(CHANNEL_PATTERN.test("a".repeat(24))).toBe(true);
    expect(CHANNEL_PATTERN.test("a".repeat(25))).toBe(false);
    expect(CHANNEL_PATTERN.test("ops_1")).toBe(false);
    expect(CHANNEL_PATTERN.test("2fa")).toBe(false);
    expect(CHANNEL_PATTERN.test("Parser")).toBe(false);
  });

  test("mentionsFromText parses agy-valid @parser_2/@2fa names; channelsFromText caps channels at 24", () => {
    expect(mentionsFromText("@parser_2 hi")).toEqual(["parser_2"]);
    expect(mentionsFromText("@2fa hi")).toEqual(["2fa"]);
    expect(mentionsFromText("@@parser_2 hi")).toEqual(["parser_2"]);
    const ch24 = "a".repeat(24);
    const ch25 = "a".repeat(25);
    expect(channelsFromText(`@#${ch24} hi`)).toEqual([ch24]);
    expect(channelsFromText(`@#${ch25} hi`)).toEqual([]);
    expect(channelsFromText("@#ops_1 hi")).toEqual([]);
  });

  test("addMember accepts parser_2, 2fa, and 24-char names and they resolve mentions/wakes", () => {
    const { runDir, opts } = makeRun("names-valid-members");
    expect(addMember(runDir, { name: "parser_2" }, opts).name).toBe("parser_2");
    expect(addMember(runDir, { name: "2fa" }, opts).name).toBe("2fa");
    const longName = "a".repeat(24);
    expect(addMember(runDir, { name: longName }, opts).name).toBe(longName);

    const posted = appendBoardMessage(runDir, { from: "coordinator", text: "@parser_2 @2fa hi" }, opts);
    expect(posted.mentions).toEqual(["parser_2", "2fa"]);
    expect(messagesFor("parser_2", runDir, 0, opts).map((message) => message.seq)).toEqual([posted.seq]);
    expect(messagesFor("2fa", runDir, 0, opts).map((message) => message.seq)).toEqual([posted.seq]);
  });

  test("addMember rejects over-24-char names and reserved coordinator-* names", () => {
    const { runDir, opts } = makeRun("names-invalid-members");
    expectCode(() => addMember(runDir, { name: "a".repeat(25) }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator-1" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator-2" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "coordinator" }, opts), "invalid_member");
    expectCode(() => addMember(runDir, { name: "all" }, opts), "invalid_member");
  });

  test("createChannel accepts 24-char names and rejects 25-char names", () => {
    const { runDir, opts } = makeRun("names-valid-channels");
    const ch24 = "a".repeat(24);
    expect(createChannel(runDir, { name: ch24 }, opts).name).toBe(ch24);
    expectCode(() => createChannel(runDir, { name: "a".repeat(25) }, opts), "invalid_member");
  });

  test("createChannel rejects reserved all/here and invalid underscore/digit starts", () => {
    const { runDir, opts } = makeRun("names-invalid-channels");
    for (const name of ["all", "here", "main", "ops_1", "2fa", "_ops"]) {
      expectCode(() => createChannel(runDir, { name }, opts), "invalid_member");
    }
  });
});
