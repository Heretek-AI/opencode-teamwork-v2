import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  boardLockStatus,
  createMemberWorkspace,
  createRun,
  detectStall,
  landMemberWorkspace,
  markWorkspaceLanded,
  recoverStaleBoardLock,
} from "../../src/core/index.ts";
import type { MemberRecord } from "../../src/core/index.ts";

// #1316/#1317/#1318/#1319/#1320/#1321 remediation regressions (Epic #1324).

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-p3core-${label}-`));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`);
  }
  return (result.stdout ?? "").trim();
}

function makeProject(label: string): { root: string; xdg: string; project: string } {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "T"]);
  return { root, xdg, project };
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : "unknown";
  }
  return "unknown";
}

function tryAppend(runDir: string, xdg: string): { ok: boolean; code: string; ms: number } {
  const started = Date.now();
  try {
    appendBoardMessage(runDir, { from: "coordinator", text: "hi" }, { xdgDataHome: xdg });
    return { ok: true, code: "", ms: Date.now() - started };
  } catch (error) {
    return { ok: false, code: errorCode(error), ms: Date.now() - started };
  }
}

function makeRun(label: string): { runDir: string; lockPath: string; xdg: string } {
  const { xdg, project } = makeProject(label);
  const run = createRun(project, { goal: "p3core", xdgDataHome: xdg });
  return { runDir: run.runDir, lockPath: join(run.runDir, "board.jsonl.lock"), xdg };
}

describe("#1316 future-mtime released tombstone", () => {
  test(
    "recoverStaleBoardLock reclaims a future-mtime tombstone fast; status reports none",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("future-tombstone-recover");
      writeFileSync(lockPath, `released:${process.pid}:${"c".repeat(32)}`);
      const future = new Date(Date.now() + 3600_000);
      utimesSync(lockPath, future, future);
      expect(boardLockStatus(runDir, { xdgDataHome: xdg }).state).toBe("none");
      const started = Date.now();
      expect(recoverStaleBoardLock(runDir, { xdgDataHome: xdg })).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(existsSync(lockPath)).toBe(false);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok).toBe(true);
    },
  );

  test(
    "appendBoardMessage does not block 10s on a future-mtime tombstone",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("future-tombstone-append");
      writeFileSync(lockPath, `released:${process.pid}:${"d".repeat(32)}`);
      const future = new Date(Date.now() + 3600_000);
      utimesSync(lockPath, future, future);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok, `append failed code=${appended.code} ms=${appended.ms}`).toBe(true);
      expect(appended.ms).toBeLessThan(3_000);
    },
  );

  test(
    "fresh normal tombstone still appends promptly (control, ~grace not 10s)",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("fresh-tombstone");
      writeFileSync(lockPath, `released:${process.pid}:${"e".repeat(32)}`);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok, `append failed code=${appended.code} ms=${appended.ms}`).toBe(true);
      expect(appended.ms).toBeLessThan(3_000);
    },
  );
});

describe("#1317 oversized (>4096B) regular lock", () => {
  test(
    "aged oversized garbage lock is reclaimable and appends fast",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("oversized-aged");
      writeFileSync(lockPath, "x".repeat(5000));
      const old = new Date(Date.now() - 3600_000);
      utimesSync(lockPath, old, old);
      const started = Date.now();
      expect(recoverStaleBoardLock(runDir, { xdgDataHome: xdg })).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok).toBe(true);
      expect(appended.ms).toBeLessThan(3_000);
    },
  );

  test(
    "aged dead-pid token padded past 4096B is reclaimable",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("oversized-deadpid");
      writeFileSync(lockPath, `99999999:${"a".repeat(5000)}`);
      const old = new Date(Date.now() - 3600_000);
      utimesSync(lockPath, old, old);
      expect(recoverStaleBoardLock(runDir, { xdgDataHome: xdg })).toBe(true);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok).toBe(true);
    },
  );

  test(
    "fresh oversized lock is not reclaimed instantly pre-grace, then appends after grace",
    { timeout: 30_000 },
    () => {
      const { runDir, lockPath, xdg } = makeRun("oversized-fresh");
      writeFileSync(lockPath, "y".repeat(5000));
      const started = Date.now();
      expect(recoverStaleBoardLock(runDir, { xdgDataHome: xdg })).toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
      const appended = tryAppend(runDir, xdg);
      expect(appended.ok, `append failed code=${appended.code} ms=${appended.ms}`).toBe(true);
      expect(appended.ms).toBeLessThan(5_000);
      // The grace period runs from the lock's creation, not from this append.
      expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    },
  );
});

function stallMember(name: string, patch: Partial<MemberRecord>): MemberRecord {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    name,
    role: "worker",
    parentMember: null,
    state: "working",
    sessionID: "ses_a",
    agent: null,
    model: null,
    workspace: { mode: "inherit" },
    channels: ["main"],
    mentionsOnly: true,
    createdSeq: 0,
    lastReadSeq: 0,
    lastPostSeq: null,
    parkedSinceSeq: null,
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

describe("#1321 detectStall hung rule", () => {
  const now = "2026-01-02T00:00:00.000Z";
  const bob = stallMember("bob", { state: "waiting" });
  const reportFor = (updatedAt: string) =>
    detectStall(
      { members: [stallMember("alice", { updatedAt }), bob], board: [], doneSeq: null },
      { now },
    );

  test("aged working member is hung (control)", () => {
    const report = reportFor("2026-01-01T00:00:00.000Z");
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("hung");
    expect(report.waitingOn).toEqual(["alice"]);
  });

  test("future updatedAt beyond the stale window is hung", () => {
    const report = reportFor("2999-01-01T00:00:00.000Z");
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("hung");
    expect(report.waitingOn).toEqual(["alice"]);
  });

  test("unparsable updatedAt is hung", () => {
    const report = reportFor("not-a-date");
    expect(report.stalled).toBe(true);
    expect(report.cause).toBe("hung");
    expect(report.waitingOn).toEqual(["alice"]);
  });

  test("fresh updatedAt is working (control)", () => {
    const report = reportFor(now);
    expect(report.stalled).toBe(false);
  });

  test("near-future updatedAt within the stale window is working", () => {
    const report = reportFor("2026-01-02T00:05:00.000Z");
    expect(report.stalled).toBe(false);
  });
});

describe("#1318 sparse-checkout backslash escapes", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["#hash.txt", "\\#hash.txt"],
    ["!bang.txt", "\\!bang.txt"],
    ["a b.txt", "a\\ b.txt"],
    ["*.txt", "\\*.txt"],
  ];

  for (const [target, pattern] of cases) {
    test(
      `deleted git-included skip-worktree file ${JSON.stringify(target)} via pattern ${JSON.stringify(pattern)} fails land`,
      { timeout: 30_000 },
      () => {
        const { xdg, project } = makeProject(`sparse-${target.replace(/[^a-z0-9]+/gi, "_")}`);
        writeFileSync(join(project, "keep.txt"), "k\n");
        writeFileSync(join(project, "other.txt"), "o\n");
        writeFileSync(join(project, target), "t\n");
        commitAll(project, "init");
        git(project, ["config", "core.sparseCheckout", "true"]);
        writeFileSync(join(project, ".git", "info", "sparse-checkout"), `keep.txt\n${pattern}\n`);
        git(project, ["sparse-checkout", "reapply"]);
        // git-authority control: sparse checkout includes target, omits other.txt.
        expect(existsSync(join(project, target))).toBe(true);
        expect(existsSync(join(project, "other.txt"))).toBe(false);
        git(project, ["update-index", "--skip-worktree", "--", target]);
        rmSync(join(project, target));
        const rec = createRun(project, { goal: "sparse-escape", xdgDataHome: xdg });
        const opts = { xdgDataHome: xdg };
        addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "inherit" } }, opts);
        const land = landMemberWorkspace(rec.runDir, "w1", opts);
        expect(land.landed).toBe(false);
      },
    );
  }

  test(
    "deleted sparse-excluded skip-worktree file still reads clean (control)",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeProject("sparse-excluded");
      writeFileSync(join(project, "keep.txt"), "k\n");
      writeFileSync(join(project, "other.txt"), "o\n");
      commitAll(project, "init");
      git(project, ["config", "core.sparseCheckout", "true"]);
      writeFileSync(join(project, ".git", "info", "sparse-checkout"), "keep.txt\n");
      git(project, ["sparse-checkout", "reapply"]);
      expect(existsSync(join(project, "other.txt"))).toBe(false);
      git(project, ["update-index", "--skip-worktree", "--", "other.txt"]);
      const rec = createRun(project, { goal: "sparse-excluded", xdgDataHome: xdg });
      const opts = { xdgDataHome: xdg };
      addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "inherit" } }, opts);
      expect(landMemberWorkspace(rec.runDir, "w1", opts).landed).toBe(true);
    },
  );
});

describe("#1319 branch-clone refs/remotes sole-copy commits", () => {
  test(
    "sole commit reachable only via refs/remotes/origin/evil counts ahead and fails land",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeProject("remoteref");
      writeFileSync(join(project, "a.txt"), "base\n");
      const base = commitAll(project, "base");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "remoteref", xdgDataHome: xdg });
      addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "branch" } }, opts);
      const ws = createMemberWorkspace(rec.runDir, project, "w1", "branch", opts);
      const wsDir = ws.path;
      if (wsDir === undefined || ws.branch === undefined) throw new Error("branch workspace missing");
      writeFileSync(join(wsDir, "a.txt"), "sole\n");
      const sole = commitAll(wsDir, "sole");
      git(wsDir, ["update-ref", "refs/remotes/origin/evil", sole]);
      git(wsDir, ["checkout", "-q", base]);
      git(wsDir, ["branch", "-f", ws.branch, base]);
      const land = landMemberWorkspace(rec.runDir, "w1", opts);
      expect(land.commitsAhead).toBeGreaterThanOrEqual(1);
      expect(land.landed).toBe(false);
      expect(existsSync(wsDir)).toBe(true);
    },
  );

  test(
    "fresh clone untouched origin/* mirrors of an unmerged project branch are not member work (control)",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeProject("remoteref-fresh");
      writeFileSync(join(project, "a.txt"), "a\n");
      commitAll(project, "A");
      git(project, ["checkout", "-q", "-b", "release"]);
      writeFileSync(join(project, "b.txt"), "b\n");
      commitAll(project, "B");
      git(project, ["checkout", "-q", "main"]);
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "remoteref-fresh", xdgDataHome: xdg });
      addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "branch" } }, opts);
      const ws = createMemberWorkspace(rec.runDir, project, "w1", "branch", opts);
      expect(ws.path !== undefined).toBe(true);
      expect(landMemberWorkspace(rec.runDir, "w1", opts)).toEqual({ landed: true, commitsAhead: 0 });
    },
  );
});

describe("#1320 reflog-only sole-copy commits", () => {
  for (const mode of ["share", "branch"] as const) {
    test(
      `${mode} mode: detach-at-base + branch reset leaves sole commit in reflogs only and fails land`,
      { timeout: 30_000 },
      () => {
        const { xdg, project } = makeProject(`reflog-${mode}`);
        writeFileSync(join(project, "a.txt"), "base\n");
        const base = commitAll(project, "base");
        const opts = { xdgDataHome: xdg };
        const rec = createRun(project, { goal: "reflog", xdgDataHome: xdg });
        addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode } }, opts);
        const ws = createMemberWorkspace(rec.runDir, project, "w1", mode, opts);
        const wsDir = ws.path;
        if (wsDir === undefined || ws.branch === undefined) throw new Error("workspace missing");
        writeFileSync(join(wsDir, "a.txt"), "sole\n");
        const sole = commitAll(wsDir, "sole");
        git(wsDir, ["checkout", "-q", "--detach", base]);
        git(wsDir, ["branch", "-f", ws.branch, base]);
        // Control: the sole commit is still exactly the derived branch reflog tip @{1}.
        expect(git(wsDir, ["rev-parse", `${ws.branch}@{1}`])).toBe(sole);
        const land = landMemberWorkspace(rec.runDir, "w1", opts);
        expect(land.commitsAhead).toBeGreaterThanOrEqual(1);
        expect(land.landed).toBe(false);
        expect(existsSync(wsDir)).toBe(true);
      },
    );
  }

  // CR (PR #1325): an explicit landing must survive amending the landed
  // commit (pre-amend SHA stays reflog-only); later sole-copy work must
  // still veto. Both modes pin the branch tip, so both are exercised.
  for (const mode of ["share", "branch"] as const) {
    test(
      `${mode} mode: amend after explicit land keeps landed; new sole commit after re-land still vetoes`,
      { timeout: 30_000 },
      () => {
        const { xdg, project } = makeProject(`reflog-amend-${mode}`);
        writeFileSync(join(project, "a.txt"), "base\n");
        const base = commitAll(project, "base");
        const opts = { xdgDataHome: xdg };
        const rec = createRun(project, { goal: "reflog-amend", xdgDataHome: xdg });
        addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode } }, opts);
        const ws = createMemberWorkspace(rec.runDir, project, "w1", mode, opts);
        const wsDir = ws.path;
        if (wsDir === undefined || ws.branch === undefined) throw new Error("workspace missing");
        writeFileSync(join(wsDir, "a.txt"), "v1\n");
        commitAll(wsDir, "v1");
        markWorkspaceLanded(rec.runDir, "w1", opts);
        expect(landMemberWorkspace(rec.runDir, "w1", opts).landed).toBe(true);
        // Amend the landed commit (rewrite subject), then re-check.
        git(wsDir, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--amend", "-m", "v1-amended"]);
        const afterAmend = landMemberWorkspace(rec.runDir, "w1", opts);
        expect(afterAmend.landed).toBe(true);
        // A later unacknowledged sole-copy commit still vetoes.
        writeFileSync(join(wsDir, "a.txt"), "v2\n");
        commitAll(wsDir, "v2");
        const afterNew = landMemberWorkspace(rec.runDir, "w1", opts);
        expect(afterNew.landed).toBe(false);
        expect(afterNew.commitsAhead).toBeGreaterThanOrEqual(1);
        expect(base).toBeTruthy();
      },
    );
  }

  test(
    "fresh workspace reflog entries at base read clean (control)",
    { timeout: 30_000 },
    () => {
      const { xdg, project } = makeProject("reflog-fresh");
      writeFileSync(join(project, "a.txt"), "base\n");
      commitAll(project, "base");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "reflog-fresh", xdgDataHome: xdg });
      addMember(rec.runDir, { name: "w1", role: "worker", workspace: { mode: "branch" } }, opts);
      createMemberWorkspace(rec.runDir, project, "w1", "branch", opts);
      expect(landMemberWorkspace(rec.runDir, "w1", opts)).toEqual({ landed: true, commitsAhead: 0 });
    },
  );
});
