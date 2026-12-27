import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const corePath = join(import.meta.dir, "../../src/core/index.ts");

function runReclaimRaceChild(mode: "stale" | "malformed" | "link-race-stale" | "link-race-malformed"): {
  status: number | null;
  stdout: string;
  stderr: string;
  result: Record<string, unknown>;
} {
  const childScript = [
    'import * as fs from "node:fs";',
    'import { mock } from "bun:test";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realRenameSync = fs.renameSync;",
    "const realLinkSync = fs.linkSync;",
    "let armed = false;",
    "let swapped = false;",
    "let movedAside = false;",
    "let linkCalled = false;",
    "let runDir = '';",
    "let xdg = '';",
    "let lockPath = '';",
    "let trashPathSaved = '';",
    "let deferredRelease = null;",
    "const realOpenSync = fs.openSync;",
    "const realCloseSync = fs.closeSync;",
    "const realWriteSync = fs.writeSync;",
    'mock.module("node:fs", () => ({',
    "  ...fs,",
    "  renameSync: (src, dst) => {",
    '    const s = String(src);',
    '    const d = String(dst);',
    "    if (armed && !swapped && s === lockPath && /\\.stale-/.test(d)) {",
    "      swapped = true;",
    "      trashPathSaved = d;",
    "      // Window A: remove the stale/malformed lock and let a real live owner acquire lockPath.",
    "      fs.rmSync(lockPath, { force: true });",
    "      if (mode === 'stale' || mode === 'malformed') {",
    "        // Owner acquires, runs critical section, renameSync moves its live lock aside,",
    "        // then owner executes real releaseBoardLock() seeing ENOENT on lockPath.",
    "        const core = globalThis.__core;",
    "        core.appendBoardMessage(runDir, { from: 'w1', text: 'live-owner-msg' }, { dataDir: xdg });",
    "        return;",
    "      }",
    "      // link-race-*: owner acquires and writes lock token; release runs inside linkSync hook below.",
    "      const ownerToken = `${process.pid}:` + 'a'.repeat(32);",
    "      const ownerFd = realOpenSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);",
    "      realWriteSync(ownerFd, Buffer.from(ownerToken, 'utf8'));",
    "      realRenameSync(lockPath, trashPathSaved);",
    "      movedAside = true;",
    "      deferredRelease = () => {",
    "        // Simulate owner's releaseBoardLock() running after reclaimer read trashPath but before linkSync.",
    "        try {",
    "          const buf = Buffer.from('released:' + ownerToken, 'utf8');",
    "          realWriteSync(ownerFd, buf, 0, buf.length, 0);",
    "        } finally {",
    "          realCloseSync(ownerFd);",
    "        }",
    "      };",
    "      return;",
    "    }",
    "    return realRenameSync(src, dst);",
    "  },",
    "  writeSync: (fd, buffer, offset, length, position) => {",
    "    const res = realWriteSync(fd, buffer, offset, length, position);",
    "    // Inside owner's appendBoardMessage, right after writing the board message (before releaseBoardLock),",
    "    // move the live lock to trashPath so the real releaseBoardLock() sees ENOENT.",
    "    if (swapped && !movedAside && (mode === 'stale' || mode === 'malformed')) {",
    "      const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);",
    "      if (text.includes('live-owner-msg')) {",
    "        movedAside = true;",
    "        realRenameSync(lockPath, trashPathSaved);",
    "      }",
    "    }",
    "    return res;",
    "  },",
    "  linkSync: (existingPath, newPath) => {",
    "    if (swapped && String(newPath) === lockPath) {",
    "      linkCalled = true;",
    "      if (deferredRelease !== null) {",
    "        const fn = deferredRelease;",
    "        deferredRelease = null;",
    "        fn();",
    "      }",
    "    }",
    "    return realLinkSync(existingPath, newPath);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    "globalThis.__core = core;",
    'const root = fs.mkdtempSync(join(tmpdir(), "teamwork-935-child-"));',
    "try {",
    '  const proj = join(root, "project");',
    '  xdg = join(root, "xdg");',
    "  fs.mkdirSync(proj);",
    "  fs.mkdirSync(xdg);",
    '  const run = core.createRun(proj, { runId: "run-935", dataDir: xdg });',
    "  runDir = run.runDir;",
    '  core.addMember(runDir, { name: "w1" }, { dataDir: xdg });',
    '  lockPath = join(runDir, "board.jsonl.lock");',
    "  if (mode === 'stale' || mode === 'link-race-stale') {",
    "    // Find a provably dead PID (ESRCH).",
    "    let deadPid = 2_000_000;",
    "    for (let p = 2_000_000; p < 2_050_000; p++) {",
    "      try { process.kill(p, 0); } catch (e) { if (e && e.code === 'ESRCH') { deadPid = p; break; } }",
    "    }",
    "    fs.writeFileSync(lockPath, `${deadPid}:` + '0'.repeat(32));",
    "  } else {",
    "    fs.writeFileSync(lockPath, '');",
    "    const aged = new Date(Date.now() - 10_000);",
    "    fs.utimesSync(lockPath, aged, aged);",
    "  }",
    "  armed = true;",
    "  const recovered = core.recoverStaleBoardLock(runDir, { dataDir: xdg });",
    "  armed = false;",
    "  if (deferredRelease !== null) { deferredRelease(); deferredRelease = null; }",
    "  const statusAfter = core.boardLockStatus(runDir, { dataDir: xdg });",
    "  const lockExistsAfter = fs.existsSync(lockPath);",
    "  const lockContentAfter = lockExistsAfter ? fs.readFileSync(lockPath, 'utf8') : null;",
    "  const t0 = Date.now();",
    "  let nextAppendOk = false;",
    "  let nextAppendError = null;",
    "  try {",
    "    // If resurrected as a live-PID lock, this would block for the full 10s acquire timeout.",
    "    core.appendBoardMessage(runDir, { from: 'w1', text: 'after-race' }, { dataDir: xdg });",
    "    nextAppendOk = true;",
    "  } catch (e) {",
    "    nextAppendError = e instanceof Error ? e.message : String(e);",
    "  }",
    "  const elapsedMs = Date.now() - t0;",
    "  console.log(JSON.stringify({",
    "    mode,",
    "    swapped,",
    "    movedAside,",
    "    linkCalled,",
    "    recovered,",
    "    statusAfter,",
    "    lockExistsAfter,",
    "    lockContentAfter,",
    "    nextAppendOk,",
    "    nextAppendError,",
    "    elapsedMs,",
    "  }));",
    "} finally {",
    "  fs.rmSync(root, { recursive: true, force: true });",
    "}",
  ].join("\n");

  const proc = spawnSync(process.execPath, ["-e", childScript], {
    encoding: "utf8",
    timeout: 25_000,
  });
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "{}";
  return {
    status: proc.status,
    stdout: proc.stdout,
    stderr: proc.stderr,
    result: JSON.parse(lastLine) as Record<string, unknown>,
  };
}

describe("#935 stale/malformed lock reclaim must not resurrect a released live-PID lock", () => {
  test("stale reclaim does not resurrect live lock released while moved aside", () => {
    const out = runReclaimRaceChild("stale");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.linkCalled).toBe(false);
    expect(out.result.lockExistsAfter).toBe(false);
    expect(out.result.statusAfter).toMatchObject({ state: "none", ownerPid: null });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(2000);
  }, 25_000);

  test("malformed reclaim does not resurrect live lock released while moved aside", () => {
    const out = runReclaimRaceChild("malformed");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.linkCalled).toBe(false);
    expect(out.result.lockExistsAfter).toBe(false);
    expect(out.result.statusAfter).toMatchObject({ state: "none", ownerPid: null });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(2000);
  }, 25_000);

  test("stale reclaim linkSync race leaves a released tombstone (not live lock) that next writer clears immediately", () => {
    const out = runReclaimRaceChild("link-race-stale");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.statusAfter).not.toMatchObject({ state: "live" });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(500);
  }, 25_000);

  test("malformed reclaim linkSync race leaves a released tombstone (not live lock) that next writer clears immediately", () => {
    const out = runReclaimRaceChild("link-race-malformed");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.movedAside).toBe(true);
    expect(out.result.statusAfter).not.toMatchObject({ state: "live" });
    expect(out.result.nextAppendOk).toBe(true);
    expect(Number(out.result.elapsedMs)).toBeLessThan(500);
  }, 25_000);
});
