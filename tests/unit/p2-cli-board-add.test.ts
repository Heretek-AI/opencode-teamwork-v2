import { describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliIO } from "../../src/cli/index.ts";
import {
  MAX_BOARD_TEXT_BYTES,
  addMember,
  createRun,
  getMember,
  listMembers,
  readBoard,
} from "../../src/core/index.ts";

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l), ...extra }, out, err };
}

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
