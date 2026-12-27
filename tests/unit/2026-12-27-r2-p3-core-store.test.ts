import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/index.ts";
import {
  RunError,
  addMember,
  appendBoardMessage,
  bindMemberSession,
  boardLockStatus,
  createRun,
  getMember,
  loadMembers,
  loadRun,
  markMemberKilled,
  memberBySession,
  reapOrphanRunDir,
  validateView,
  type RunErrorCode,
} from "../../src/core/index.ts";

const corePath = join(import.meta.dir, "../../src/core/index.ts");
const cliPath = join(import.meta.dir, "../../src/cli/index.ts");
const tempRoots: string[] = [];

function makeTemp(label = "core-store"): { root: string; xdg: string; project: string; opts: { xdgDataHome: string } } {
  const root = mkdtempSync(join(tmpdir(), `teamwork-r2-p3-${label}-`));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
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

function findDeadPid(): number {
  for (let pid = 2_000_000; pid < 2_050_000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ESRCH") return pid;
    }
  }
  throw new Error("no dead pid found");
}

describe("#969 bindMemberSession refuses coordinator role mutation", () => {
  test("coordinator role mutation fails closed and valid coordinator binding stays loadable", () => {
    const { project, opts } = makeTemp("969");
    const run = createRun(project, { runId: "coord-bind", ...opts });

    expectRunErrorCode(
      () =>
        bindMemberSession(run.runDir, "coordinator", "sess-x", "coordinator", {
          ...opts,
          role: "narrator",
        }),
      "invalid_member",
    );

    const unchanged = loadMembers(run.runDir, opts);
    const before = unchanged.members.find((member) => member.name === "coordinator");
    expect(before?.role).toBe("coordinator");
    expect(before?.sessionID).toBeNull();

    const bound = bindMemberSession(run.runDir, "coordinator", "sess-y", "coordinator", {
      ...opts,
      role: "coordinator",
    });
    expect(bound.role).toBe("coordinator");
    expect(bound.sessionID).toBe("sess-y");
    const loaded = loadMembers(run.runDir, opts);
    expect(loaded.members.find((member) => member.name === "coordinator")?.role).toBe(
      "coordinator",
    );
  });
});

type GitProbeMode = "deadline" | "transient-cache";

function runGitProbeChild(mode: GitProbeMode): Record<string, unknown> {
  const childScript = [
    'import * as realFs from "node:fs";',
    'import * as realCp from "node:child_process";',
    'import { mock } from "bun:test";',
    'import { join } from "node:path";',
    `const corePath = ${JSON.stringify(corePath)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const realSpawnSync = realCp.spawnSync;",
    "const realNow = Date.now;",
    "let offset = 0;",
    "let versionCalls = 0;",
    "Date.now = () => realNow() + offset;",
    "const isConfigSurvey = (a) => a.includes('config') && a.includes('--list') && a.includes('--show-scope');",
    'mock.module("node:child_process", () => ({',
    "  ...realCp,",
    "  spawnSync: (cmd, args, opts) => {",
    "    const a = Array.isArray(args) ? args.map(String) : [];",
    "    if (isConfigSurvey(a)) {",
    "      const r = realSpawnSync(cmd, args, opts);",
    "      if (mode === 'deadline' && String(r.stdout ?? '').includes('filter.a=b.clean')) offset += 31_000;",
    "      return r;",
    "    }",
    "    if (a.includes('--version')) {",
    "      versionCalls += 1;",
    "      if (mode === 'transient-cache' && versionCalls === 1) {",
    "        return { status: null, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('transient probe failure'), { code: 'EIO' }) };",
    "      }",
    "      return { status: 0, stdout: 'git version 2.31.0\\n', stderr: '', signal: null };",
    "    }",
    "    return realSpawnSync(cmd, args, opts);",
    "  },",
    "}));",
    "const core = await import(corePath);",
    "const realGit = Bun.which('git');",
    "if (!realGit) throw new Error('git not found');",
    "const root = realFs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'teamwork-r2-p3-970-'));",
    "try {",
    "  const proj = join(root, 'proj'); const xdg = join(root, 'xdg');",
    "  realFs.mkdirSync(proj, { recursive: true }); realFs.mkdirSync(xdg, { recursive: true });",
    "  const git = (args) => { const r = realSpawnSync(realGit, ['-C', proj, ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(String(r.stderr)); };",
    "  git(['init', '-q', '-b', 'main']);",
    "  git(['config', 'user.email', 't@example.com']); git(['config', 'user.name', 'Tester']);",
    "  git(['config', 'filter.a=b.clean', 'cat']); git(['config', 'filter.a=b.smudge', 'cat']);",
    "  realFs.writeFileSync(join(proj, '.gitattributes'), '*.txt filter=a=b\\n');",
    "  realFs.writeFileSync(join(proj, 'seed.txt'), 'seed\\n');",
    "  git(['add', '.gitattributes', 'seed.txt']); git(['commit', '-qm', 'seed']);",
    "  core.setGitPathForTest(realGit);",
    "  if (mode === 'deadline') {",
    "    let error = null;",
    "    try { core.createRun(proj, { goal: 'deadline-probe', xdgDataHome: xdg }); }",
    "    catch (e) { error = { code: e?.code, message: e?.message }; }",
    "    console.log(JSON.stringify({ versionCalls, error }));",
    "  } else {",
    "    let firstCode = null;",
    "    try { core.gitCommonDirFor(proj); } catch (e) { firstCode = e?.code; }",
    "    let secondOk = false; let secondPath = null;",
    "    try { secondPath = core.gitCommonDirFor(proj); secondOk = typeof secondPath === 'string' && secondPath.endsWith('.git'); }",
    "    catch (e) { secondOk = false; }",
    "    const beforeThird = versionCalls;",
    "    let thirdOk = false;",
    "    try { thirdOk = typeof core.gitCommonDirFor(proj) === 'string'; } catch (e) { thirdOk = false; }",
    "    console.log(JSON.stringify({ firstCode, secondOk, secondPath, beforeThird, thirdOk, versionCalls }));",
    "  }",
    "} finally {",
    "  realFs.rmSync(root, { recursive: true, force: true });",
    "}",
  ].join("\n");
  const proc = spawnSync(process.execPath, ["-e", childScript], {
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}

describe("#970 git version probe honors compound deadline and does not cache transient failures", () => {
  test("spent compound budget skips the --version probe", () => {
    const out = runGitProbeChild("deadline");
    expect(out.versionCalls).toBe(0);
    expect((out.error as { code?: unknown }).code).toBe("io");
    expect(String((out.error as { message?: unknown }).message)).toContain("timed out");
  }, 25_000);

  test("transient --version failure is retried instead of cached as unsupported", () => {
    const out = runGitProbeChild("transient-cache");
    expect(out.firstCode).toBe("io");
    expect(out.secondOk).toBe(true);
    expect(out.beforeThird).toBe(2);
    expect(out.thirdOk).toBe(true);
    expect(out.versionCalls).toBe(2);
  }, 25_000);
});

describe("#971 concurrent append accepts extension after trailing JSON-whitespace blank line", () => {
  test("two concurrent writers both succeed with sequential seqs after a whitespace tail", async () => {
    const { project, root, opts } = makeTemp("971");
    const run = createRun(project, { runId: "run-ws", ...opts });
    appendBoardMessage(run.runDir, { from: "coordinator", text: "first" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, readFileSync(boardPath, "utf8") + "   ");

    const holder = Bun.spawn(["sleep", "5"]);
    const lockPath = `${boardPath}.lock`;
    try {
      writeFileSync(lockPath, `${holder.pid}:${"a".repeat(32)}`);
      const childScript = join(root, "writer.ts");
      writeFileSync(
        childScript,
        `import * as core from ${JSON.stringify(corePath)};\nconst [runDir, xdg, text] = process.argv.slice(2);\ntry { const m = core.appendBoardMessage(runDir, { from: "coordinator", text }, { xdgDataHome: xdg }); console.log(JSON.stringify({ ok: true, seq: m.seq, text })); } catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, msg: e.message, text })); }\n`,
      );
      const w1 = Bun.spawn([process.execPath, childScript, run.runDir, opts.xdgDataHome, "afterA"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const w2 = Bun.spawn([process.execPath, childScript, run.runDir, opts.xdgDataHome, "afterB"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      await Bun.sleep(700);
      holder.kill();
      await holder.exited;
      const out = (await Promise.all([new Response(w1.stdout).text(), new Response(w2.stdout).text()])).map(
        (line) => JSON.parse(line.trim()) as { ok: boolean; seq?: number; text?: string },
      );
      expect(out.every((entry) => entry.ok)).toBe(true);
      expect(out.map((entry) => entry.seq).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([2, 3]);
    } finally {
      holder.kill();
      await holder.exited;
    }
  }, 20_000);
});

describe("#972 parseRunRecord validates branch/headSha/projectDir strings", () => {
  test("control characters and oversized values fail closed invalid_json", () => {
    const { project, opts } = makeTemp("972");
    const run = createRun(project, { runId: "run-fields", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    const cases: Array<[string, Record<string, unknown>]> = [
      ["branch-control", { ...rec, branch: "main\nEVIL" }],
      ["branch-oversized", { ...rec, branch: "x".repeat(300_000) }],
      ["headSha-control", { ...rec, headSha: "abc\nEVIL" }],
      ["headSha-oversized", { ...rec, headSha: "a".repeat(300_000) }],
      ["projectDir-control", { ...rec, projectDir: `${String(rec.projectDir)}\nEVIL` }],
      ["projectDir-oversized", { ...rec, projectDir: `/${"x".repeat(70_000)}` }],
      ["createdAt-control", { ...rec, createdAt: "2026\nEVIL" }],
    ];
    for (const [label, value] of cases) {
      writeFileSync(runPath, JSON.stringify(value));
      const error = expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");
      expect(error.message, label).toContain("run.json");
    }
    writeFileSync(runPath, JSON.stringify(rec));
    expect(loadRun(run.runDir, opts).runId).toBe("run-fields");
  });

  test("long valid branch and projectDir values remain loadable and createRun long paths round-trip", () => {
    const { root, project, opts } = makeTemp("972-compat");
    const run = createRun(project, { runId: "run-long-fields", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    const longBranch = `feature/${"b".repeat(1200)}`;
    const longProject = `/${"d".repeat(1200)}`;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, branch: longBranch, projectDir: longProject }),
    );
    const loaded = loadRun(run.runDir, opts);
    expect(loaded.branch).toBe(longBranch);
    expect(loaded.projectDir).toBe(longProject);

    const longDir = join(root, ...Array.from({ length: 6 }, (_, i) => `p${i}${"q".repeat(188)}`));
    mkdirSync(longDir, { recursive: true });
    expect(longDir.length).toBeGreaterThan(1024);
    const created = createRun(longDir, { runId: "run-long-path", ...opts });
    const reread = loadRun(created.runDir, opts);
    expect(reread.projectDir.length).toBeGreaterThan(1024);
    expect(reread.projectDir.endsWith(`p5${"q".repeat(188)}`)).toBe(true);
  });

  test("normal branch/headSha strings still load", () => {
    const { project, opts } = makeTemp("972-ok");
    const run = createRun(project, { runId: "run-fields-ok", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, branch: "feature/ok-branch", headSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" }),
    );
    const loaded = loadRun(run.runDir, opts);
    expect(loaded.branch).toBe("feature/ok-branch");
    expect(loaded.headSha).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });
});

describe("#973 partial released-tombstone write still unlinks the owner's lock", () => {
  test("short tombstone write + ENOSPC removes the leaked lock and keeps the next append fast", () => {
    const childScript = [
      'import * as fs from "node:fs";',
      'import { mock } from "bun:test";',
      'import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync } from "node:fs";',
      'import { join } from "node:path";',
      `const corePath = ${JSON.stringify(corePath)};`,
      "const realWriteSync = fs.writeSync;",
      "let armed = true;",
      'mock.module("node:fs", () => ({ ...fs, writeSync: (fd, buffer, offset, length, position) => {',
      '  if (armed && Buffer.isBuffer(buffer) && buffer.subarray(0, 9).toString("utf8") === "released:") {',
      "    armed = false;",
      "    realWriteSync(fd, buffer, offset ?? 0, 9, position);",
      '    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });',
      "  }",
      "  return realWriteSync(fd, buffer, offset, length, position);",
      "} }));",
      "const core = await import(corePath);",
      'const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "teamwork-r2-p3-973-"));',
      "try {",
      "  const proj = join(root, 'proj'); const xdg = join(root, 'xdg');",
      "  mkdirSync(proj, { recursive: true });",
      "  const opts = { xdgDataHome: xdg };",
      "  const run = core.createRun(proj, { goal: 'partial-tombstone', ...opts });",
      "  const lockPath = join(run.runDir, 'board.jsonl.lock');",
      "  const first = core.appendBoardMessage(run.runDir, { from: 'coordinator', text: 'one' }, opts);",
      "  const leaked = existsSync(lockPath);",
      "  const leakedContent = leaked ? readFileSync(lockPath, 'utf8') : null;",
      "  const t0 = Date.now();",
      "  let secondSeq = null; let secondError = null;",
      "  try { secondSeq = core.appendBoardMessage(run.runDir, { from: 'coordinator', text: 'two' }, opts).seq; }",
      "  catch (e) { secondError = e.code; }",
      "  console.log(JSON.stringify({ firstSeq: first.seq, lockLeakedAfterRelease: leaked, leakedStartsWithReleasedPrefix: leakedContent?.startsWith('released:') ?? null, secondSeq, secondError, secondElapsedMs: Date.now() - t0 }));",
      "} finally { rmSync(root, { recursive: true, force: true }); }",
    ].join("\n");
    const proc = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(proc.status).toBe(0);
    const result = JSON.parse(proc.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(result.firstSeq).toBe(1);
    expect(result.lockLeakedAfterRelease).toBe(false);
    expect(result.secondSeq).toBe(2);
    expect(result.secondError).toBeNull();
    expect(Number(result.secondElapsedMs)).toBeLessThan(500);
  }, 25_000);
});

describe("#995 validateViewAllIds ignores now member-map key id", () => {
  test("now{id:...} is status text, not an artifact id, and artifact uniqueness stays enforced", () => {
    const base = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-27T00:00:00Z",
      headline: "h",
      phase: { label: "p", index: 0, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "g",
      running_summary: "s",
      threads: [{ id: "th-1" }],
    };
    expect(() => validateView({ ...base, now: { id: "Working" } })).not.toThrow();
    expect(() =>
      validateView({ ...base, now: { id: "working" }, attention: [{ id: "working" }] }),
    ).not.toThrow();
    expect(() => validateView({ ...base, now: { alice: "ok" } })).not.toThrow();
    expectRunErrorCode(
      () =>
        validateView({
          ...base,
          attention: [{ id: "same" }],
          risks: [{ id: "same" }],
        }),
      "invalid_view",
    );
  });
});

describe("#1026 workflowTiers.inherit rejected on run.json read path", () => {
  test("loadRun fails invalid_json and tiers --list does not print inherit", async () => {
    const { project, xdg, opts } = makeTemp("1026");
    const run = createRun(project, { goal: "g", runId: "tiers-inherit", ...opts });
    const runPath = join(run.runDir, "run.json");
    const rec = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, workflowTiers: { inherit: { id: "m", providerID: "p" } } }),
    );
    expectRunErrorCode(() => loadRun(run.runDir, opts), "invalid_json");

    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["tiers", run.runId, "--list", "--project", project], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      env,
      projectDir: project,
    });
    expect(code).not.toBe(0);
    expect(out.join("\n")).not.toContain("inherit=");
    expect(err.join("\n")).toContain("inherit");

    writeFileSync(
      runPath,
      JSON.stringify({ ...rec, workflowTiers: { flash_lite: { id: "m", providerID: "p" } } }),
    );
    expect(loadRun(run.runDir, opts).workflowTiers).toEqual({
      flash_lite: { id: "m", providerID: "p" },
    });
  });
});

describe("#1048 relative HOME fails closed for the core store root", () => {
  test("storeRootPath throws invalid_input instead of resolving against cwd", () => {
    const { root } = makeTemp("1048");
    const childScript = [
      `const core = await import(${JSON.stringify(corePath)});`,
      "try {",
      "  const p = core.storeRootPath();",
      "  console.log(JSON.stringify({ ok: true, path: p }));",
      "} catch (e) {",
      "  console.log(JSON.stringify({ ok: false, code: e?.code, message: e?.message }));",
      "}",
    ].join("\n");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env["XDG_DATA_HOME"];
    delete env["XDG_CONFIG_HOME"];
    env["HOME"] = "relative-home";
    const proc = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      cwd: root,
      env,
      timeout: 15_000,
    });
    expect(proc.status).toBe(0);
    const result = JSON.parse(proc.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(result.ok).toBe(false);
    expect(result.code).toBe("invalid_input");
    expect(String(result.message)).toContain("absolute path");
  }, 20_000);
});

describe("#1049 acquireBoardLock write-failure cleanup never deletes a successor lock", () => {
  test("stalled failed token write leaves a reclaimed successor live and successful", async () => {
    const { root, project, opts } = makeTemp("1049");
    const run = createRun(project, { runId: "lock-race", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");

    const aScript = join(root, "a.ts");
    writeFileSync(
      aScript,
      [
        'import * as fs from "node:fs";',
        'import { mock } from "bun:test";',
        `const corePath = ${JSON.stringify(corePath)};`,
        "const realWriteSync = fs.writeSync;",
        "let armed = true;",
        "const waitCell = new Int32Array(new SharedArrayBuffer(4));",
        'mock.module("node:fs", () => ({',
        "  ...fs,",
        "  writeSync: (fd, buffer, offset, length, position) => {",
        "    if (armed && Buffer.isBuffer(buffer) && position === undefined) {",
        "      armed = false;",
        "      Atomics.wait(waitCell, 0, 0, 1300);",
        '      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });',
        "    }",
        "    return realWriteSync(fd, buffer, offset, length, position);",
        "  },",
        "}));",
        "const core = await import(corePath);",
        "const [runDir, xdg] = process.argv.slice(2);",
        "try {",
        "  core.appendBoardMessage(runDir, { from: 'coordinator', text: 'A' }, { xdgDataHome: xdg });",
        "  console.log('A_UNEXPECTED_OK');",
        "} catch (e) {",
        "  console.log('A_ERR:', e.code, e.message);",
        "}",
      ].join("\n"),
    );
    const bScript = join(root, "b.ts");
    writeFileSync(
      bScript,
      [
        `const core = await import(${JSON.stringify(corePath)});`,
        "const [runDir, xdg] = process.argv.slice(2);",
        "const waitCell = new Int32Array(new SharedArrayBuffer(4));",
        "let hooked = false;",
        "core.setBoardLockOwnershipCheckHookForTest((_lockPath, stage) => {",
        "  if (!hooked && stage === 'before-seq') {",
        "    hooked = true;",
        "    console.log('B_ACQUIRED_HOOK');",
        "    Atomics.wait(waitCell, 0, 0, 700);",
        "  }",
        "});",
        "try {",
        "  const m = core.appendBoardMessage(runDir, { from: 'coordinator', text: 'B' }, { xdgDataHome: xdg });",
        "  console.log('B_OK:', m.seq, m.text);",
        "} catch (e) {",
        "  console.log('B_ERR:', e.code, e.message);",
        "}",
      ].join("\n"),
    );

    const a = Bun.spawn([process.execPath, aScript, run.runDir, opts.xdgDataHome], {
      stdout: "pipe",
      stderr: "pipe",
    });
    for (let i = 0; i < 100 && !existsSync(lockPath); i += 1) {
      await Bun.sleep(10);
    }
    expect(existsSync(lockPath)).toBe(true);
    await Bun.sleep(150);
    const b = Bun.spawn([process.execPath, bScript, run.runDir, opts.xdgDataHome], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.all([a.exited, b.exited]);
    const aOut = await new Response(a.stdout).text();
    const bOut = await new Response(b.stdout).text();
    expect(aOut).toContain("A_ERR:");
    expect(bOut).toContain("B_ACQUIRED_HOOK");
    expect(bOut).toContain("B_OK:");
    expect(bOut).not.toContain("B_ERR:");
  }, 20_000);
});

describe("#1051 released tombstone is not unknown and does not block orphan reap", () => {
  test("boardLockStatus is healthy none and orphan reap succeeds for an aged released tombstone", () => {
    const { project, opts } = makeTemp("1051");
    const deadPid = findDeadPid();
    const run = createRun(project, { runId: "orphan-tombstone", ...opts });
    const lockPath = join(run.runDir, "board.jsonl.lock");
    rmSync(join(run.runDir, "run.json"));
    writeFileSync(join(run.runDir, "create-owner"), `${deadPid}:${"b".repeat(32)}`);
    writeFileSync(lockPath, `released:${deadPid}:${"c".repeat(32)}`);
    const aged = new Date(Date.now() - 5000);
    utimesSync(lockPath, aged, aged);

    expect(boardLockStatus(run.runDir, opts)).toEqual({
      state: "none",
      lockPath,
      ownerPid: null,
    });
    expect(reapOrphanRunDir(run.runDir, opts)).toBe(true);
  });

  test("CLI status exits 0 for a leftover released tombstone", () => {
    const { project, xdg, opts } = makeTemp("1051-cli");
    const deadPid = findDeadPid();
    const run = createRun(project, { runId: "status-tombstone", ...opts });
    writeFileSync(
      join(run.runDir, "board.jsonl.lock"),
      `released:${deadPid}:${"d".repeat(32)}`,
    );
    const proc = spawnSync(process.execPath, [cliPath, "status", "--project", project], {
      encoding: "utf8",
      env: { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg },
      timeout: 15_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stdout).not.toContain("board lock unknown");
    expect(proc.stderr).not.toContain("WARN: unknown board lock");
  }, 20_000);
});

describe("#1070 addMember enforces killed-tombstone session uniqueness", () => {
  test("sessionID of a killed member cannot be bound by a new addMember", () => {
    const { project, opts } = makeTemp("1070");
    const run = createRun(project, { goal: "killed session reuse", ...opts });
    addMember(
      run.runDir,
      { name: "verifier-1", role: "verifier", sessionID: "sess-killed", workspace: { mode: "inherit" } },
      opts,
    );
    markMemberKilled(run.runDir, "verifier-1", opts);
    addMember(
      run.runDir,
      { name: "verifier-2", role: "verifier", workspace: { mode: "inherit" } },
      opts,
    );
    expectRunErrorCode(
      () => bindMemberSession(run.runDir, "verifier-2", "sess-killed", "verifier", opts),
      "invalid_member",
    );
    expectRunErrorCode(
      () =>
        addMember(
          run.runDir,
          { name: "verifier-3", role: "verifier", sessionID: "sess-killed", workspace: { mode: "inherit" } },
          opts,
        ),
      "invalid_member",
    );
    const bySession = memberBySession(run.runDir, "sess-killed", opts);
    expect(bySession?.name).toBe("verifier-1");
    expect(bySession?.state).toBe("killed");
    expect(getMember(run.runDir, "verifier-1", opts).state).toBe("killed");
    expectRunErrorCode(() => getMember(run.runDir, "verifier-3", opts), "invalid_member");
  });
});
