import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  boardLockStatus,
  createRun,
  landMemberWorkspace,
  readBoard,
  recoverStaleBoardLock,
  repairBoard,
  RunError,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];

function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-p2-core-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function catchRunError(fn: () => unknown): { error: RunError; elapsedMs: number } {
  const t0 = Date.now();
  try {
    fn();
  } catch (error) {
    const elapsedMs = Date.now() - t0;
    expect(error).toBeInstanceOf(RunError);
    return { error: error as RunError, elapsedMs };
  }
  throw new Error("expected RunError to be thrown");
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe("#936 acquireBoardLock fails fast on symlink and non-regular lock files", () => {
  test(
    "symlinked board.jsonl.lock fails fast with code=symlink and preserves victim",
    () => {
      const { root, project, opts } = makeTemp();
      const run = createRun(project, { goal: "symlink lock", ...opts });
      const victim = join(root, "victim.txt");
      writeFileSync(victim, "KEEP_ME");
      symlinkSync(victim, join(run.runDir, "board.jsonl.lock"));

      expect(boardLockStatus(run.runDir, opts).state).toBe("unknown");
      expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("symlink");
      expect(elapsedMs).toBeLessThan(2000);
      expect(readFileSync(victim, "utf8")).toBe("KEEP_ME");
    },
    { timeout: 15_000 },
  );

  test(
    "dangling symlink board.jsonl.lock fails fast with code=symlink",
    () => {
      const { root, project, opts } = makeTemp();
      const run = createRun(project, { goal: "dangling symlink lock", ...opts });
      symlinkSync(join(root, "does-not-exist"), join(run.runDir, "board.jsonl.lock"));

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("symlink");
      expect(elapsedMs).toBeLessThan(2000);
    },
    { timeout: 15_000 },
  );

  test(
    "directory board.jsonl.lock fails fast with code=invalid_input",
    () => {
      const { project, opts } = makeTemp();
      const run = createRun(project, { goal: "dir lock", ...opts });
      mkdirSync(join(run.runDir, "board.jsonl.lock"));

      expect(boardLockStatus(run.runDir, opts).state).toBe("unknown");
      expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);

      const { error, elapsedMs } = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "hi" }, opts),
      );
      expect(error.code).toBe("invalid_input");
      expect(elapsedMs).toBeLessThan(2000);
    },
    { timeout: 15_000 },
  );
});

describe("#909 readBoard/scanBoardContent agree with readBoardTail on unterminated valid-JSON invalid-message tails", () => {
  const cases: Array<{ label: string; tail: string }> = [
    {
      label: "dup-seq",
      tail: JSON.stringify({
        seq: 1,
        from: "coordinator",
        text: "dup",
        mentions: [],
        channel: "main",
        channels: [],
        kind: "message",
      }),
    },
    {
      label: "non-object",
      tail: "123",
    },
    {
      label: "missing-from",
      tail: '{"seq":2,"text":"no-from"}',
    },
  ];

  for (const { label, tail } of cases) {
    test(`unterminated valid-JSON invalid tail (${label}) fails closed on both read and append`, () => {
      const { project, opts } = makeTemp();
      const run = createRun(project, { ...opts, runId: `torn-${label}` });
      appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
      const boardPath = join(run.runDir, "board.jsonl");
      const orig = readFileSync(boardPath);
      writeFileSync(boardPath, Buffer.concat([orig, Buffer.from(tail)]));

      const readErr = catchRunError(() => readBoard(run.runDir, 0, opts));
      expect(readErr.error.code).toBe("invalid_board_message");

      const appendErr = catchRunError(() =>
        appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts),
      );
      expect(appendErr.error.code).toBe("invalid_board_message");

      const repaired = repairBoard(run.runDir, opts);
      expect(repaired.kept).toBe(1);
      expect(repaired.dropped).toBe(1);
      expect(readBoard(run.runDir, 0, opts).map((m) => m.text)).toEqual(["first"]);
    });
  }

  test("unterminated invalid-JSON torn tail after valid messages is still tolerated and healed", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { ...opts, runId: "torn-invalid-json" });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const orig = readFileSync(boardPath);
    writeFileSync(boardPath, Buffer.concat([orig, Buffer.from('{"seq":2,"from":"coordinator","text":"torn')]));

    expect(readBoard(run.runDir, 0, opts).map((m) => m.text)).toEqual(["first"]);
    expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "after" }, opts).seq).toBe(2);
    expect(readBoard(run.runDir, 0, opts).map((m) => `${m.seq}:${m.text}`)).toEqual(["1:first", "2:after"]);
  });
});

describe("#927 skipWorktreeModified detects tracked 100755 executable replaced by symlink to identical content", () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"] as const) {
    test(`${flag} 100755 replaced by symlink to identical content reports landed=false`, () => {
      const { project, opts } = makeTemp();
      git(project, ["init", "-b", "main"]);
      git(project, ["config", "user.email", "t@example.com"]);
      git(project, ["config", "user.name", "Test"]);
      writeFileSync(join(project, "exec.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(project, "exec.sh"), 0o755);
      writeFileSync(join(project, "copy.sh"), "#!/bin/sh\necho hi\n");
      git(project, ["add", "exec.sh", "copy.sh"]);
      git(project, ["commit", "-m", "add exec"]);
      git(project, ["update-index", flag, "exec.sh"]);
      rmSync(join(project, "exec.sh"));
      symlinkSync("copy.sh", join(project, "exec.sh"));

      const run = createRun(project, opts);
      addMember(run.runDir, { name: "w1", role: "worker", workspace: { mode: "inherit" } }, opts);
      expect(landMemberWorkspace(run.runDir, "w1", opts)).toEqual({
        landed: false,
        commitsAhead: 0,
      });
    });
  }
});
