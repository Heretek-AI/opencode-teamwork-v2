import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendBoardMessage,
  createRun,
  loadRun,
  readBoard,
  recoverStaleBoardLock,
  RunError,
  type RunErrorCode,
  validateView,
} from "../../src/core/index.ts";

const corePath = join(import.meta.dir, "../../src/core/index.ts");
const tempRoots: string[] = [];

function makeTemp(): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), "tw-r2-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { xdgDataHome: xdg } };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

function expectRunErrorCode(fn: () => unknown, code: RunErrorCode): RunError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunError);
  const runError = caught as RunError;
  expect(runError.code).toBe(code);
  return runError;
}

function withPrototype<T>(props: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) {
        delete (Object.prototype as Record<string, unknown>)[key];
      } else {
        Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
  }
}

type LockRaceMode =
  | "release-968"
  | "stale-1055"
  | "stale-token-1055"
  | "malformed-1055"
  | "released-1055";

function runLockRaceChild(mode: LockRaceMode): {
  status: number | null;
  stdout: string;
  stderr: string;
  result: Record<string, unknown>;
} {
  const childScript = [
    'import * as realFs from "node:fs";',
    'import * as realCrypto from "node:crypto";',
    'import { mock } from "bun:test";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realRmSync = realFs.rmSync;",
    "const realOpenSync = realFs.openSync;",
    "const realWriteSync = realFs.writeSync;",
    "const realCloseSync = realFs.closeSync;",
    "const realLstatSync = realFs.lstatSync;",
    "const realRenameSync = realFs.renameSync;",
    "const realRandomBytes = realCrypto.randomBytes;",
    "const constants = realFs.constants;",
    'let lockPath = "";',
    "let armed = false;",
    "let swapped = false;",
    "let successorInode = null;",
    'let successorToken = "";',
    "let movedSuccessor = false;",
    "let renameCalls = 0;",
    "function swapToSuccessor() {",
    "  if (swapped) return;",
    "  swapped = true;",
    "  realRmSync(lockPath, { force: true });",
    '  successorToken = `${process.pid}:${"d".repeat(32)}`;',
    "  const fd = realOpenSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);",
    '  realWriteSync(fd, Buffer.from(successorToken, "utf8"));',
    "  realCloseSync(fd);",
    "  successorInode = realLstatSync(lockPath).ino;",
    "}",
    "function rewriteTokenInPlace() {",
    "  if (swapped) return;",
    "  swapped = true;",
    '  successorToken = `${process.pid}:${"e".repeat(32)}`;',
    '  realFs.writeFileSync(lockPath, successorToken);',
    "  successorInode = realLstatSync(lockPath).ino;",
    "}",
    'mock.module("node:crypto", () => ({',
    "  ...realCrypto,",
    "  randomBytes: (size, ...rest) => {",
    "    const out = realRandomBytes(size, ...rest);",
    "    if (armed && size === 6) {",
    '      if (mode === "stale-token-1055") rewriteTokenInPlace();',
    "      else swapToSuccessor();",
    "    }",
    "    return out;",
    "  },",
    "}));",
    'mock.module("node:fs", () => ({',
    "  ...realFs,",
    "  renameSync: (src, dst) => {",
    '    if (armed && String(src) === lockPath && /\\.stale-/.test(String(dst))) {',
    "      renameCalls += 1;",
    "      if (successorInode !== null && realLstatSync(String(src)).ino === successorInode) movedSuccessor = true;",
    "    }",
    "    return realRenameSync(src, dst);",
    "  },",
    "  rmSync: (target, options) => {",
    '    if (mode === "release-968" && armed && String(target) === lockPath) {',
    "      swapToSuccessor();",
    "    }",
    "    return realRmSync(target, options);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    'const root = realFs.mkdtempSync(join(tmpdir(), "teamwork-r2-p2-lock-child-"));',
    "try {",
    '  const proj = join(root, "p"); const xdg = join(root, "xdg");',
    "  realFs.mkdirSync(proj); realFs.mkdirSync(xdg);",
    "  let deadPid = 2000000;",
    "  for (let p = 2000000; p < 2050000; p += 1) {",
    "    try { process.kill(p, 0); } catch (e) { if (e && e.code === 'ESRCH') { deadPid = p; break; } }",
    "  }",
    '  const run = core.createRun(proj, { runId: "run-race", xdgDataHome: xdg });',
    '  lockPath = join(run.runDir, "board.jsonl.lock");',
    "  let recovered = null;",
    '  if (mode === "release-968") {',
    "    armed = true;",
    '    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "owner-msg" }, { xdgDataHome: xdg });',
    "    armed = false;",
    '  } else if (mode === "stale-1055" || mode === "stale-token-1055") {',
    '    realFs.writeFileSync(lockPath, `${deadPid}:${"0".repeat(32)}`);',
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    '  } else if (mode === "malformed-1055") {',
    '    realFs.writeFileSync(lockPath, "");',
    "    const aged = new Date(Date.now() - 10000);",
    "    realFs.utimesSync(lockPath, aged, aged);",
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    '  } else if (mode === "released-1055") {',
    '    realFs.writeFileSync(lockPath, `released:${deadPid}:${"a".repeat(32)}`);',
    "    const aged = new Date(Date.now() - 10000);",
    "    realFs.utimesSync(lockPath, aged, aged);",
    "    armed = true;",
    "    recovered = core.recoverStaleBoardLock(run.runDir, { xdgDataHome: xdg });",
    "    armed = false;",
    "  }",
    "  const existsAfter = realFs.existsSync(lockPath);",
    "  const inodeAfter = existsAfter ? realLstatSync(lockPath).ino : null;",
    '  const contentAfter = existsAfter ? realFs.readFileSync(lockPath, "utf8") : null;',
    "  console.log(JSON.stringify({",
    "    mode, deadPid, recovered, swapped, successorInode, successorToken,",
    "    movedSuccessor, renameCalls, existsAfter, inodeAfter, contentAfter,",
    "    successorDeleted: existsAfter ? inodeAfter !== successorInode : true,",
    "  }));",
    "} finally {",
    "  realFs.rmSync(root, { recursive: true, force: true });",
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

describe("#968 releaseBoardLock must never unlink a successor's live lock", () => {
  test("paused owner after released-tombstone reclaim cannot delete successor lock", () => {
    const out = runLockRaceChild("release-968");
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(out.result.swapped).toBe(true);
    expect(out.result.successorInode).not.toBeNull();
    expect(out.result.existsAfter).toBe(true);
    expect(out.result.inodeAfter).toBe(out.result.successorInode);
    expect(out.result.contentAfter).toBe(out.result.successorToken);
    expect(out.result.successorDeleted).toBe(false);
  }, 25_000);
});

describe("#1055 stale/malformed/released reclaim must not move a fresh live successor lock", () => {
  for (const mode of [
    "stale-1055",
    "stale-token-1055",
    "malformed-1055",
    "released-1055",
  ] as const) {
    test(`${mode}: successor acquired after snapshot is neither moved nor damaged`, () => {
      const out = runLockRaceChild(mode);
      expect(out.stderr).toBe("");
      expect(out.status).toBe(0);
      expect(out.result.swapped).toBe(true);
      expect(out.result.successorInode).not.toBeNull();
      expect(out.result.movedSuccessor).toBe(false);
      expect(out.result.renameCalls).toBe(0);
      expect(out.result.existsAfter).toBe(true);
      expect(out.result.inodeAfter).toBe(out.result.successorInode);
      expect(out.result.contentAfter).toBe(out.result.successorToken);
      expect(out.result.successorDeleted).toBe(false);
    }, 25_000);
  }
});

describe("#980 core persisted/board parsers read own properties only", () => {
  test("loadRun ignores prototype-inherited title/workflowTiers/pins and stays own-keyed", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-optional", ...opts });
    withPrototype(
      {
        title: "FORGED-TITLE",
        workflowTiers: { forged: { id: "evil-model", providerID: "evil-prov" } },
        headSha: "deadbeefdeadbeef",
        branch: "forged-branch",
        dirty: true,
      },
      () => {
        const loaded = loadRun(run.runDir, opts);
        expect(Object.hasOwn(loaded, "title")).toBe(false);
        expect(loaded.title).toBeUndefined();
        expect(Object.hasOwn(loaded, "workflowTiers")).toBe(false);
        expect(loaded.workflowTiers).toBeUndefined();
        expect(Object.hasOwn(loaded, "headSha")).toBe(false);
        expect(loaded.headSha).toBeUndefined();
        expect(Object.hasOwn(loaded, "branch")).toBe(false);
        expect(loaded.branch).toBeUndefined();
        expect(Object.hasOwn(loaded, "dirty")).toBe(false);
        expect(loaded.dirty).toBeUndefined();
      },
    );
  });

  test("empty run.json relying on prototype runId/projectDir/createdAt is rejected", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-empty", ...opts });
    writeFileSync(join(run.runDir, "run.json"), "{}");
    withPrototype(
      {
        runId: "run-proto-empty",
        projectDir: project,
        createdAt: "2026-12-27T00:00:00.000Z",
        goal: "FORGED-GOAL",
      },
      () => {
        expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
      },
    );
  });

  test("workflowTiers nested model refs reject prototype-inherited id/providerID", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-tier-ref", ...opts });
    const runJson = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")) as Record<
      string,
      unknown
    >;
    runJson["workflowTiers"] = { forged: {} };
    writeFileSync(join(run.runDir, "run.json"), JSON.stringify(runJson));
    withPrototype({ id: "evil-model", providerID: "evil-prov" }, () => {
      expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
    });
  });

  test("parseBoardMessage ignores prototype-inherited seq/from/text/mentions/channels/channel/kind", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-board", ...opts });
    const boardPath = join(run.runDir, "board.jsonl");
    appendFileSync(boardPath, JSON.stringify({ seq: 1 }) + "\n");
    withPrototype({ from: "worker", text: "INHERITED-TEXT" }, () => {
      expectRunErrorCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    });

    writeFileSync(boardPath, JSON.stringify({ from: "worker", text: "missing-seq" }) + "\n");
    withPrototype({ seq: 1 }, () => {
      expectRunErrorCode(() => readBoard(run.runDir, 0, opts), "invalid_board_message");
    });

    writeFileSync(boardPath, JSON.stringify({ seq: 1, from: "worker", text: "hello" }) + "\n");
    withPrototype(
      {
        kind: "done",
        channel: "polluted",
        channels: ["bad"],
        mentions: ["evil"],
      },
      () => {
        const messages = readBoard(run.runDir, 0, opts);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          seq: 1,
          from: "worker",
          text: "hello",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "message",
        });
      },
    );
  });

  test("validateBoardInput rejects prototype-inherited from/text and ignores inherited kind/channel/mentions", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-proto-board-input", ...opts });

    withPrototype({ from: "worker" }, () => {
      expectRunErrorCode(
        () => appendBoardMessage(run.runDir, { text: "hi" } as never, opts),
        "invalid_board_message",
      );
    });
    withPrototype({ text: "INHERITED-TEXT" }, () => {
      expectRunErrorCode(
        () => appendBoardMessage(run.runDir, { from: "coordinator" } as never, opts),
        "invalid_board_message",
      );
    });
    withPrototype(
      { kind: "done", channel: "polluted", mentions: ["evil"] },
      () => {
        const posted = appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "plain message" },
          opts,
        );
        expect(posted.seq).toBe(1);
        expect(posted.kind).toBe("message");
        expect(posted.channel).toBe("main");
        expect(posted.mentions).toEqual([]);
      },
    );
  });

  test("validateViewThreads rejects a thread missing its own id under prototype pollution", () => {
    const validView = (): Record<string, unknown> => ({
      version: "1",
      as_of_seq: 0,
      updated_at: "2026-12-27T00:00:00.000Z",
      headline: "Headline",
      phase: { label: "Phase", index: 0, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "Goal",
      running_summary: "Summary",
      threads: [{ id: "thread-1" }],
    });
    expect(() => validateView(validView())).not.toThrow();

    withPrototype({ id: "thread-x" }, () => {
      const polluted = validView();
      polluted["threads"] = [{}];
      expectRunErrorCode(() => validateView(polluted), "invalid_view");
    });
  });
});

describe("#980 readBoard still works on clean boards after own-key hardening", () => {
  test("valid message round-trips with all own fields", () => {
    const { project, opts } = makeTemp();
    const run = createRun(project, { runId: "run-clean-board", ...opts });
    const posted = appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "clean hello @coordinator" },
      opts,
    );
    const board = readBoard(run.runDir, 0, opts);
    expect(board).toEqual([posted]);
    expect(recoverStaleBoardLock(run.runDir, opts)).toBe(false);
  });
});
