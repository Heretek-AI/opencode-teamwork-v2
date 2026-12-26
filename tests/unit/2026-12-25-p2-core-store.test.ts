import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../../src/core/index.ts";

// Worker A (RED) cluster p2-core-store regression tests for #720, #743,
// #768 and #793. New isolated file: no existing test or source changed.
const coreEntryPath = fileURLToPath(new URL("../../src/core/index.ts", import.meta.url));
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-red-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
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
  throw new Error("could not obtain a proven-dead pid for create-owner marker");
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        out[`dir:${relPath}`] = "";
        walk(full, relPath);
      } else if (entry.isSymbolicLink()) {
        out[`link:${relPath}`] = readlinkSync(full);
      } else {
        out[`file:${relPath}`] = readFileSync(full, "utf8");
      }
    }
  };
  walk(root, "");
  return out;
}

describe("p2-core-store RED regression tests", () => {
  test(
    "cross-process saveWorkflowSessionDepth writers retain all 200 entries (#720)",
    async () => {
      const { root, xdg, project } = makeTemp();
      const workerPath = join(root, "depth-race-worker.ts");
      writeFileSync(
        workerPath,
        [
          "const [corePath, projectDir, prefix, countRaw, startAtRaw] = process.argv.slice(2);",
          "const core = await import(corePath);",
          "const count = Number(countRaw);",
          "const startAt = Number(startAtRaw);",
          "while (Date.now() < startAt) {}",
          "for (let i = 0; i < count; i += 1) {",
          "  core.saveWorkflowSessionDepth(projectDir, `${prefix}-${i}`, 1);",
          "}",
          "",
        ].join("\n"),
      );
      const count = 100;
      const startAt = Date.now() + 1000;
      const runWorker = (prefix: string) =>
        new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
          const child = spawn(
            process.execPath,
            [workerPath, coreEntryPath, project, prefix, String(count), String(startAt)],
            {
              env: { ...process.env, XDG_DATA_HOME: xdg },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          let stderr = "";
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderr += String(chunk);
          });
          child.once("error", (error) => {
            resolvePromise({ code: null, stderr: `${stderr}${String(error)}` });
          });
          child.once("close", (code) => {
            resolvePromise({ code, stderr });
          });
        });

      const results = await Promise.all([runWorker("w0"), runWorker("w1")]);
      for (const [index, result] of results.entries()) {
        expect(result.code, `worker ${index} stderr: ${result.stderr}`).toBe(0);
      }
      const loaded = core.loadWorkflowSessionDepths(project, { xdgDataHome: xdg });
      const keys = Object.keys(loaded);
      expect(keys.length).toBe(count * 2);
      for (let i = 0; i < count; i += 1) {
        expect(loaded[`w0-${i}`]).toBe(1);
        expect(loaded[`w1-${i}`]).toBe(1);
      }
    },
    60_000,
  );

  test("SIGKILL after run.json publish leaves no create-owner marker and reap preserves the run (#743)", () => {
    const { root, xdg, project } = makeTemp();
    const runId = "run-marker";
    const childPath = join(root, "child-crash.ts");
    writeFileSync(
      childPath,
      [
        'import { existsSync } from "node:fs";',
        'import { join } from "node:path";',
        `import { createRun, setDirectoryFsyncFailureHookForTest } from ${JSON.stringify(coreEntryPath)};`,
        "const [projectDir, dataDir, runId] = process.argv.slice(2);",
        "setDirectoryFsyncFailureHookForTest((dir) => {",
        '  if (existsSync(join(dir, "run.json"))) process.kill(process.pid, "SIGKILL");',
        "  return false;",
        "});",
        'createRun(projectDir, { dataDir, runId, goal: "g" });',
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath, project, xdg, runId], {
      encoding: "utf8",
    });
    expect(res.signal, `child stderr: ${res.stderr}`).toBe("SIGKILL");

    const storeRoot = join(xdg, "opencode", "teamwork");
    const keys = readdirSync(storeRoot);
    expect(keys.length).toBe(1);
    const runDir = join(storeRoot, keys[0]!, runId);
    const runJsonPath = join(runDir, "run.json");
    const boardPath = join(runDir, "board.jsonl");
    const membersPath = join(runDir, "members.json");
    expect(existsSync(runJsonPath)).toBe(true);
    expect(existsSync(boardPath)).toBe(true);
    expect(existsSync(membersPath)).toBe(true);
    // Once run.json is published the creator marker must already be gone:
    // a SIGKILL in the publish -> marker-unlink window otherwise leaves a
    // dead-pid marker on a published run (#743).
    expect(existsSync(join(runDir, "create-owner"))).toBe(false);

    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(runJsonPath);
    const reaped = core.reapOrphanRunDir(runDir, { dataDir: xdg });
    expect(reaped).toBe(false);
    expect(existsSync(runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("dead create-owner marker cannot reap published board and member history (#743)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "published-history", goal: "h", ...opts });
    core.addMember(run.runDir, { name: "alice" }, opts);
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice keep" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    expect(core.readBoard(run.runDir, 0, opts).length).toBe(1);
    expect(core.listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(
      join(run.runDir, "create-owner"),
      `${makeDeadPid()}:${"a".repeat(32)}`,
      { mode: 0o600 },
    );
    const reaped = core.reapOrphanRunDir(run.runDir, opts);
    expect(reaped).toBe(false);
    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("dead create-owner marker cannot reap members-only history beyond the coordinator (#743)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, { runId: "published-members", goal: "m", ...opts });
    core.addMember(run.runDir, { name: "bob" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    expect(membersBefore).toContain('"bob"');
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(
      join(run.runDir, "create-owner"),
      `${makeDeadPid()}:${"b".repeat(32)}`,
      { mode: 0o600 },
    );
    const reaped = core.reapOrphanRunDir(run.runDir, opts);
    expect(reaped).toBe(false);
    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("symlinked opencode component fails closed before any workflow-depth read or write (#768)", () => {
    const { root, project } = makeTemp();
    const xdg = join(root, "xdg");
    mkdirSync(xdg, { recursive: true });
    const key = core.projectKeyForProjectDir(project);
    const targetRoot = join(xdg, "real-opencode");
    const keyDir = join(targetRoot, "teamwork", key);
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(
      join(keyDir, "workflow-depths.json"),
      `${JSON.stringify({ decoy: 1 }, null, 2)}\n`,
    );
    writeFileSync(
      join(keyDir, "workflow-depth-active.json"),
      `${JSON.stringify({ version: 1, active: ["decoy"] }, null, 2)}\n`,
    );
    symlinkSync("real-opencode", join(xdg, "opencode"), "dir");

    const before = snapshotTree(targetRoot);
    const opts = { xdgDataHome: xdg };
    const calls: Array<[string, () => unknown]> = [
      ["loadWorkflowSessionDepths", () => core.loadWorkflowSessionDepths(project, opts)],
      [
        "setWorkflowSessionDepthActive",
        () => core.setWorkflowSessionDepthActive(project, "sess-a", true, opts),
      ],
      [
        "saveWorkflowSessionDepths",
        () => core.saveWorkflowSessionDepths(project, { "sess-b": 2 }, opts),
      ],
      [
        "saveWorkflowSessionDepth",
        () => core.saveWorkflowSessionDepth(project, "sess-c", 3, opts),
      ],
    ];
    for (const [name, call] of calls) {
      const error = captureError(call);
      expect(error instanceof core.RunError, `${name}: expected RunError symlink`).toBe(true);
      expect((error as core.RunError).code, `${name}: expected code symlink`).toBe("symlink");
    }
    expect(snapshotTree(targetRoot)).toEqual(before);
  });

  test("symlinked teamwork component fails closed before any workflow-depth read or write (#768)", () => {
    const { root, project } = makeTemp();
    const xdg = join(root, "xdg");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const key = core.projectKeyForProjectDir(project);
    const targetRoot = join(xdg, "real-teamwork");
    const keyDir = join(targetRoot, key);
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(
      join(keyDir, "workflow-depths.json"),
      `${JSON.stringify({ decoy: 1 }, null, 2)}\n`,
    );
    writeFileSync(
      join(keyDir, "workflow-depth-active.json"),
      `${JSON.stringify({ version: 1, active: ["decoy"] }, null, 2)}\n`,
    );
    symlinkSync("../real-teamwork", join(xdg, "opencode", "teamwork"), "dir");

    const before = snapshotTree(targetRoot);
    const opts = { xdgDataHome: xdg };
    const calls: Array<[string, () => unknown]> = [
      ["loadWorkflowSessionDepths", () => core.loadWorkflowSessionDepths(project, opts)],
      [
        "setWorkflowSessionDepthActive",
        () => core.setWorkflowSessionDepthActive(project, "sess-a", true, opts),
      ],
      [
        "saveWorkflowSessionDepths",
        () => core.saveWorkflowSessionDepths(project, { "sess-b": 2 }, opts),
      ],
      [
        "saveWorkflowSessionDepth",
        () => core.saveWorkflowSessionDepth(project, "sess-c", 3, opts),
      ],
    ];
    for (const [name, call] of calls) {
      const error = captureError(call);
      expect(error instanceof core.RunError, `${name}: expected RunError symlink`).toBe(true);
      expect((error as core.RunError).code, `${name}: expected code symlink`).toBe("symlink");
    }
    expect(snapshotTree(targetRoot)).toEqual(before);
  });

  type BoardLockOwnershipHook = (
    lockPath: string,
    stage: "before-seq" | "before-write",
  ) => void;

  function runBoardLockReplacementTest(targetStage: "before-seq" | "before-write"): void {
    const setter = (core as unknown as Record<string, unknown>)[
      "setBoardLockOwnershipCheckHookForTest"
    ] as ((hook: BoardLockOwnershipHook | null) => void) | undefined;
    expect(typeof setter).toBe("function");
    if (typeof setter !== "function") return;

    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = core.createRun(project, {
      runId: `lock-replacement-${targetStage}`,
      goal: "lock ownership",
      ...opts,
    });
    const initial = core.appendBoardMessage(
      run.runDir,
      { from: "coordinator", text: "initial" },
      opts,
    );
    expect(initial.seq).toBe(1);

    const lockPath = join(run.runDir, "board.jsonl.lock");
    const asidePath = `${lockPath}.old`;
    const seenStages: Array<"before-seq" | "before-write"> = [];
    let replacements = 0;
    const hook: BoardLockOwnershipHook = (hookLockPath, stage) => {
      seenStages.push(stage);
      if (stage !== targetStage) return;
      replacements += 1;
      const existingToken = readFileSync(hookLockPath, "utf8");
      const hex = existingToken.endsWith("a".repeat(32)) ? "b".repeat(32) : "a".repeat(32);
      // Keep the old inode allocated via rename-aside and create a fresh
      // lock inode carrying a different valid token.
      renameSync(hookLockPath, asidePath);
      writeFileSync(hookLockPath, `${process.pid}:${hex}`, { mode: 0o600 });
    };

    try {
      setter(hook);
      const error = captureError(() =>
        core.appendBoardMessage(
          run.runDir,
          { from: "coordinator", text: "after lock replacement" },
          opts,
        ),
      );
      expect(replacements).toBe(1);
      expect(seenStages).toEqual(
        targetStage === "before-seq" ? ["before-seq"] : ["before-seq", "before-write"],
      );
      expect(error).toBeInstanceOf(core.RunError);
      expect((error as core.RunError).code).toBe("io");
      expect((error as core.RunError).message).toContain("board lock ownership lost");
      expect(core.readBoard(run.runDir, 0, opts).map((message) => message.seq)).toEqual([1]);
    } finally {
      setter(null);
      rmSync(lockPath, { force: true });
      rmSync(asidePath, { force: true });
    }
  }

  test("replaced board lock before seq allocation fails closed with io (#793)", () => {
    runBoardLockReplacementTest("before-seq");
  });

  test("replaced board lock before board write fails closed with io (#793)", () => {
    runBoardLockReplacementTest("before-write");
  });
});
