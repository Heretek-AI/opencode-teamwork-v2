import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../../src/core/index.ts";

// Wave P2 core-store regression tests for #840, #864, #865, #866, #867,
// #868 and #869.
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-wave2-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function expectCode(fn: () => unknown, code: core.RunErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(core.RunError);
    expect((error as core.RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError with code ${code}`);
}

function makeDeadPid(): number {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const pid = result.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ESRCH") return pid;
    }
  }
  throw new Error("could not obtain a proven-dead pid");
}

function legacyProjectKey(projectDir: string): string {
  const canonical = realpathSync.native(projectDir);
  const slug = canonical
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const base = (slug === "" ? "project" : slug).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${base}-${suffix}`;
}

describe("Wave P2 core-store regressions", () => {
  test("#840 setRunTitle caps persisted JSON-escaped title bytes at MAX_GOAL_BYTES", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "run-title-cap", ...opts });

    const quoted = '"'.repeat(40_000);
    expect(core.persistedJsonStringBytes(quoted)).toBeGreaterThan(core.MAX_GOAL_BYTES);
    expectCode(() => core.setRunTitle(run.runDir, quoted, opts), "invalid_input");
    expect(core.loadRun(run.runDir, opts).title).toBeUndefined();

    const atCap = "t".repeat(core.MAX_GOAL_BYTES);
    expect(core.setRunTitle(run.runDir, atCap, opts)).toBe(atCap);
    expect(core.loadRun(run.runDir, opts).title).toBe(atCap);

    const escapedAtCap = '"'.repeat(core.MAX_GOAL_BYTES / 2);
    expect(core.persistedJsonStringBytes(escapedAtCap)).toBe(core.MAX_GOAL_BYTES);
    expect(core.setRunTitle(run.runDir, escapedAtCap, opts)).toBe(escapedAtCap);

    const overCap = "t".repeat(core.MAX_GOAL_BYTES + 1);
    expectCode(() => core.setRunTitle(run.runDir, overCap, opts), "invalid_input");
    const escapedOverCap = '"'.repeat(core.MAX_GOAL_BYTES / 2 + 1);
    expectCode(() => core.setRunTitle(run.runDir, escapedOverCap, opts), "invalid_input");
    expect(core.loadRun(run.runDir, opts).title).toBe(escapedAtCap);
  });

  test("#864 resolveRunDir refuses symlinked legacy store keys before existence probes", () => {
    const { root, xdg, project } = makeTemp();
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(xdg, "opencode", "teamwork"), { recursive: true });
    symlinkSync(outside, join(xdg, "opencode", "teamwork", legacyProjectKey(project)));

    expectCode(() => core.resolveRunDir(project, "nonexistent-run", { dataDir: xdg }), "symlink");
    mkdirSync(join(outside, "existing-run"));
    expectCode(() => core.resolveRunDir(project, "existing-run", { dataDir: xdg }), "symlink");
  });

  test("#865 orphan history guard preserves quarantine files, custom channels, and mutated coordinator state", () => {
    const { root, xdg } = makeTemp();
    const opts = { dataDir: xdg };
    const deadPid = makeDeadPid();

    const p1 = join(root, "p1");
    mkdirSync(p1);
    const r1 = core.createRun(p1, { runId: "r-q", ...opts });
    const quarantineName = "board.jsonl.quarantine-123-abcdef012345.log";
    writeFileSync(join(r1.runDir, quarantineName), '{"seq":1}\n');
    rmSync(join(r1.runDir, "run.json"));
    writeFileSync(join(r1.runDir, "create-owner"), `${deadPid}:${"a".repeat(32)}`);
    expect(core.reapOrphanRunDir(r1.runDir, opts)).toBe(false);
    expect(existsSync(r1.runDir)).toBe(true);
    expect(readFileSync(join(r1.runDir, quarantineName), "utf8")).toBe('{"seq":1}\n');

    const p2 = join(root, "p2");
    mkdirSync(p2);
    const r2 = core.createRun(p2, { runId: "r-ch", ...opts });
    core.createChannel(r2.runDir, { name: "design", topic: "arch" }, opts);
    const membersBefore2 = readFileSync(join(r2.runDir, "members.json"), "utf8");
    rmSync(join(r2.runDir, "run.json"));
    writeFileSync(join(r2.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
    expect(core.reapOrphanRunDir(r2.runDir, opts)).toBe(false);
    expect(existsSync(r2.runDir)).toBe(true);
    expect(readFileSync(join(r2.runDir, "members.json"), "utf8")).toBe(membersBefore2);

    const p3 = join(root, "p3");
    mkdirSync(p3);
    const r3 = core.createRun(p3, { runId: "r-co", ...opts });
    core.updateMember(r3.runDir, "coordinator", { state: "working", lastReadSeq: 5 }, opts);
    const membersBefore3 = readFileSync(join(r3.runDir, "members.json"), "utf8");
    rmSync(join(r3.runDir, "run.json"));
    writeFileSync(join(r3.runDir, "create-owner"), `${deadPid}:${"c".repeat(32)}`);
    expect(core.reapOrphanRunDir(r3.runDir, opts)).toBe(false);
    expect(existsSync(r3.runDir)).toBe(true);
    expect(readFileSync(join(r3.runDir, "members.json"), "utf8")).toBe(membersBefore3);

    const p4 = join(root, "p4");
    mkdirSync(p4);
    const r4 = core.createRun(p4, { runId: "r-fresh", ...opts });
    rmSync(join(r4.runDir, "run.json"));
    writeFileSync(join(r4.runDir, "create-owner"), `${deadPid}:${"d".repeat(32)}`);
    expect(core.reapOrphanRunDir(r4.runDir, opts)).toBe(true);
    expect(existsSync(r4.runDir)).toBe(false);
  });

  test(
    "#866 orphan reap refuses live or unproven board locks and still reaps a stale lock",
    async () => {
      const { xdg, project } = makeTemp();
      const opts = { dataDir: xdg };
      const deadPid = makeDeadPid();

      const child = Bun.spawn(["sleep", "5"]);
      try {
        const rLive = core.createRun(project, { runId: "r-live-lock", ...opts });
        rmSync(join(rLive.runDir, "run.json"));
        writeFileSync(join(rLive.runDir, "create-owner"), `${deadPid}:${"a".repeat(32)}`);
        writeFileSync(
          join(rLive.runDir, "board.jsonl.lock"),
          `${child.pid}:0123456789abcdef0123456789abcdef`,
        );
        expect(core.boardLockStatus(rLive.runDir, opts).state).toBe("live");
        expect(core.reapOrphanRunDir(rLive.runDir, opts)).toBe(false);
        expect(lstatSync(rLive.runDir).isDirectory()).toBe(true);
      } finally {
        child.kill();
        await child.exited;
      }

      const rUnknown = core.createRun(project, { runId: "r-unknown-lock", ...opts });
      rmSync(join(rUnknown.runDir, "run.json"));
      writeFileSync(join(rUnknown.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
      writeFileSync(join(rUnknown.runDir, "board.jsonl.lock"), "not-a-lock-token");
      expect(core.boardLockStatus(rUnknown.runDir, opts).state).toBe("unknown");
      expect(core.reapOrphanRunDir(rUnknown.runDir, opts)).toBe(false);
      expect(lstatSync(rUnknown.runDir).isDirectory()).toBe(true);

      const rOversized = core.createRun(project, { runId: "r-oversized-lock", ...opts });
      rmSync(join(rOversized.runDir, "run.json"));
      writeFileSync(join(rOversized.runDir, "create-owner"), `${deadPid}:${"c".repeat(32)}`);
      writeFileSync(join(rOversized.runDir, "board.jsonl.lock"), `999999:${"a".repeat(100_000)}`);
      expect(core.boardLockStatus(rOversized.runDir, opts).state).toBe("unknown");
      expect(core.reapOrphanRunDir(rOversized.runDir, opts)).toBe(false);
      expect(lstatSync(rOversized.runDir).isDirectory()).toBe(true);

      const rStale = core.createRun(project, { runId: "r-stale-lock", ...opts });
      rmSync(join(rStale.runDir, "run.json"));
      writeFileSync(join(rStale.runDir, "create-owner"), `${deadPid}:${"d".repeat(32)}`);
      writeFileSync(
        join(rStale.runDir, "board.jsonl.lock"),
        `${deadPid}:0123456789abcdef0123456789abcdef`,
      );
      expect(core.boardLockStatus(rStale.runDir, opts).state).toBe("stale");
      expect(core.reapOrphanRunDir(rStale.runDir, opts)).toBe(true);
      expect(existsSync(rStale.runDir)).toBe(false);
    },
    15_000,
  );

  test("#867 readBoard tolerates an invalid-UTF-8 torn tail after valid messages and agrees with append", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-utf8-tail", ...opts });
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "hello" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, Buffer.concat([readFileSync(boardPath), Buffer.from([0xff, 0xfe])]));

    expect(core.readBoard(run.runDir, 0, opts).map((message) => message.text)).toEqual(["hello"]);
    const appended = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts);
    expect(appended.seq).toBe(2);
    expect(core.readBoard(run.runDir, 0, opts).map((message) => `${message.seq}:${message.text}`)).toEqual([
      "1:hello",
      "2:after",
    ]);

    const garbage = core.createRun(project, { runId: "r-utf8-garbage", ...opts });
    writeFileSync(join(garbage.runDir, "board.jsonl"), Buffer.from([0xff, 0xfe]));
    expectCode(() => core.readBoard(garbage.runDir, 0, opts), "invalid_board_message");
  });

  test("#868 detectStall ignores trailing monitor posts for [done] detection and idle citation", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-done-monitor", ...opts });
    const members = core.listMembers(run.runDir, opts);
    const report = core.detectStall({
      members,
      board: [
        {
          seq: 1,
          from: "coordinator",
          text: "[done] ok",
          mentions: ["coordinator"],
          channel: "main",
          channels: [],
          kind: "done",
        },
        {
          seq: 2,
          from: "monitor",
          text: "[stall] alert",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        },
      ],
      doneSeq: 1,
    });
    expect(report.stalled).toBe(false);
    expect(report.cause).toBeUndefined();
    expect(report.citeSeqs).toEqual([]);
    expect(report.summary).toContain("finished at #1");

    const monitorOnly = core.detectStall({
      members,
      board: [
        {
          seq: 2,
          from: "monitor",
          text: "[stall] alert",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        },
      ],
      doneSeq: null,
    });
    expect(monitorOnly.stalled).toBe(true);
    expect(monitorOnly.cause).toBe("idle");
    expect(monitorOnly.citeSeqs).toEqual([0]);
  });

  test("#869 readLockSnapshot bounds lock-file size so oversized locks report unknown", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "r-lock-cap", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    writeFileSync(lockPath, `999999:${"a".repeat(100_000)}`);
    const status = core.boardLockStatus(run.runDir, opts);
    expect(status.state).toBe("unknown");
    expect(status.ownerPid).toBeNull();

    const deadPid = makeDeadPid();
    writeFileSync(lockPath, `${deadPid}:deadbeef`);
    const valid = core.boardLockStatus(run.runDir, opts);
    expect(valid.state).toBe("stale");
    expect(valid.ownerPid).toBe(deadPid);
  });
});
