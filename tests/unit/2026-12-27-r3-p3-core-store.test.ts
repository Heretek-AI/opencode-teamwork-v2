import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../../src/core/index.ts";

// Wave P3 core-store regression tests for #1114, #1115, #1116, #1117,
// #1118 (goal read), #1120, #1121, #1122, #1123, #1144, #1150, #1161,
// #1175 and #1272.

const corePath = fileURLToPath(new URL("../../src/core/index.ts", import.meta.url));
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-core-store-${label}-`));
  tempRoots.push(root);
  return root;
}

interface Fixture {
  root: string;
  xdg: string;
  project: string;
}

function makeFixture(label: string): Fixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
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

function expectCode(fn: () => unknown, code: core.RunErrorCode): void {
  const error = captureError(fn);
  expect(error).toBeInstanceOf(core.RunError);
  expect((error as InstanceType<typeof core.RunError>).code).toBe(code);
}

const VALID_VIEW = (): Record<string, unknown> => ({
  version: 1,
  as_of_seq: 0,
  updated_at: "2026-12-27T00:00:00Z",
  headline: "ORIGINAL",
  phase: { label: "P", index: 0, total: 1 },
  attention: [],
  workstreams: [],
  milestones: [],
  risks: [],
  goal: "g",
  running_summary: "s",
  threads: [{ id: "t1" }],
});

const VALID_PLAN = (): Record<string, unknown> => ({
  goal: { title: "one two three four", line: "line one" },
  tasks: { coordinator: "do work" },
  threads: [{ id: "t1", title: "T", goal: "G", tasks: "do work" }],
});

describe("Wave P3 core-store remediation", () => {
  test("#1114 SIGKILL during run.json link leaves a marker-backed reapable orphan", () => {
    const { root, xdg, project } = makeFixture("1114");
    const childPath = join(root, "child.ts");
    writeFileSync(
      childPath,
      [
        'import * as fs from "node:fs";',
        'import { mock } from "bun:test";',
        "const realLinkSync = fs.linkSync;",
        "mock.module(\"node:fs\", () => ({",
        "  ...fs,",
        "  linkSync(src: unknown, dst: unknown, ...rest: unknown[]) {",
        '    if (String(dst).endsWith("/run.json")) process.kill(process.pid, "SIGKILL");',
        "    return (realLinkSync as (...args: unknown[]) => unknown)(src, dst, ...rest);",
        "  },",
        "}));",
        `const core = await import(${JSON.stringify(corePath)});`,
        "core.createRun(process.env.TW_PROJECT, {",
        '  runId: "run-crash",',
        "  xdgDataHome: process.env.TW_XDG,",
        '  now: "2026-01-01T00:00:00.000Z",',
        "});",
        'console.log("UNEXPECTED_SUCCESS");',
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath], {
      env: { ...process.env, TW_PROJECT: project, TW_XDG: xdg },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.signal, `child stderr: ${res.stderr}`).toBe("SIGKILL");
    const runDir = join(
      xdg,
      "opencode",
      "teamwork",
      core.projectKeyForProjectDir(project),
      "run-crash",
    );
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(join(runDir, "run.json"))).toBe(false);
    expect(existsSync(join(runDir, "create-owner"))).toBe(true);
    expect(core.reapOrphanRunDir(runDir, { xdgDataHome: xdg })).toBe(true);
    const recreated = core.createRun(project, { runId: "run-crash", xdgDataHome: xdg });
    expect(recreated.runId).toBe("run-crash");
    expect(recreated.goal).toBeUndefined();
    expect(existsSync(join(recreated.runDir, "create-owner"))).toBe(false);
  });

  test("#1115 addMember refuses a sessionID bound in another run", () => {
    const { xdg, project } = makeFixture("1115");
    const opts = { xdgDataHome: xdg };
    const sid = "ses_crossrun_shared";
    const runA = core.createRun(project, { runId: "run-a", ...opts });
    const runB = core.createRun(project, { runId: "run-b", ...opts });
    const runC = core.createRun(project, { runId: "run-c", ...opts });
    core.addMember(runA.runDir, { name: "alice" }, opts);
    core.addMember(runB.runDir, { name: "bob" }, opts);
    core.bindMemberSession(runA.runDir, "alice", sid, null, opts);
    expectCode(() => core.bindMemberSession(runB.runDir, "bob", sid, null, opts), "invalid_member");
    expectCode(
      () => core.addMember(runC.runDir, { name: "carol", sessionID: sid }, opts),
      "invalid_member",
    );
    expect(core.memberBySession(runC.runDir, sid, opts)).toBeNull();
    expect(core.listMembers(runC.runDir, opts).some((member) => member.name === "carol")).toBe(false);
    // An unshared session ID still binds normally.
    const fresh = core.addMember(runC.runDir, { name: "dave", sessionID: "ses_fresh" }, opts);
    expect(fresh.sessionID).toBe("ses_fresh");
  });

  test(
    "#1116 workflow-depth lock fails closed after malformed-lock reclaim instead of losing updates",
    async () => {
      const { root, xdg, project } = makeFixture("1116");
      const p1Done = join(root, "p1.done");
      const p2Waiting = join(root, "p2.waiting");
      const p1Path = join(root, "p1.ts");
      const p2Path = join(root, "p2.ts");
      writeFileSync(
        p1Path,
        [
          'import * as fs from "node:fs";',
          'import { mock } from "bun:test";',
          "const realWriteSync = fs.writeSync;",
          "const sleeper = new Int32Array(new SharedArrayBuffer(4));",
          "let armed = true;",
          "mock.module(\"node:fs\", () => ({",
          "  ...fs,",
          "  writeSync(fd: unknown, buffer: unknown, ...rest: unknown[]) {",
          '    if (armed && Buffer.isBuffer(buffer) && buffer.toString("utf8").startsWith(process.pid + ":")) {',
          "      armed = false;",
          "      const until = Date.now() + 2200;",
          "      while (Date.now() < until) Atomics.wait(sleeper, 0, 0, 20);",
          "    }",
          "    return (realWriteSync as (...args: unknown[]) => unknown)(fd, buffer, ...rest);",
          "  },",
          "}));",
          `const core = await import(${JSON.stringify(corePath)});`,
          "const [proj, xdgData] = process.argv.slice(2);",
          'const fs2 = require("node:fs") as typeof import("node:fs");',
          "try {",
          '  core.saveWorkflowSessionDepth(proj, "p1-session", 1, { xdgDataHome: xdgData });',
          '  fs2.writeFileSync(process.env.TW_P1_DONE!, "done");',
          '  console.log("P1=OK");',
          "} catch (e) {",
          '  fs2.writeFileSync(process.env.TW_P1_DONE!, "done");',
          '  console.log("P1=ERR code=" + String((e as { code?: unknown }).code));',
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        p2Path,
        [
          'import * as fs from "node:fs";',
          'import { mock } from "bun:test";',
          "const realOpenSync = fs.openSync;",
          "const sleeper = new Int32Array(new SharedArrayBuffer(4));",
          "let paused = false;",
          "mock.module(\"node:fs\", () => ({",
          "  ...fs,",
          "  openSync(p: unknown, flags: unknown, mode?: unknown) {",
          '    if (!paused && String(p).includes("workflow-depths.json.tmp-")) {',
          "      paused = true;",
          '      fs.writeFileSync(process.env.TW_P2_WAITING!, "waiting");',
          "      while (!fs.existsSync(process.env.TW_P1_DONE!)) Atomics.wait(sleeper, 0, 0, 20);",
          "    }",
          "    return (realOpenSync as (...args: unknown[]) => unknown)(p, flags, mode);",
          "  },",
          "}));",
          `const core = await import(${JSON.stringify(corePath)});`,
          "const [proj, xdgData] = process.argv.slice(2);",
          "try {",
          '  core.saveWorkflowSessionDepth(proj, "p2-session", 2, { xdgDataHome: xdgData });',
          '  console.log("P2=OK");',
          "} catch (e) {",
          '  console.log("P2=ERR code=" + String((e as { code?: unknown }).code));',
          "}",
          "",
        ].join("\n"),
      );
      const env = { ...process.env, TW_P1_DONE: p1Done, TW_P2_WAITING: p2Waiting };
      const p1 = Bun.spawn([process.execPath, p1Path, project, xdg], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const storeDir = join(xdg, "opencode", "teamwork");
      let lockPath = "";
      for (let i = 0; i < 2000 && lockPath === ""; i += 1) {
        try {
          for (const key of readdirSync(storeDir)) {
            const candidate = join(storeDir, key, "workflow-depths.json.lock");
            if (existsSync(candidate)) {
              lockPath = candidate;
              break;
            }
          }
        } catch {
          // store dir not created yet
        }
        if (lockPath === "") await Bun.sleep(2);
      }
      expect(lockPath).not.toBe("");
      const p2 = Bun.spawn([process.execPath, p2Path, project, xdg], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out1, out2] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p2.stdout).text(),
      ]);
      await Promise.all([p1.exited, p2.exited]);
      expect(out1.trim()).toBe("P1=ERR code=io");
      expect(out2.trim()).toBe("P2=OK");
      const depths = core.loadWorkflowSessionDepths(project, { xdgDataHome: xdg });
      expect(depths["p2-session"]).toBe(2);
      expect(depths["p1-session"]).toBeUndefined();
    },
    30_000,
  );

  test("#1117 createMemberWorkspace accepts long project paths up to the run-record cap", () => {
    const root = makeRoot("1117");
    const xdg = join(root, "xdg");
    const segments = Array.from({ length: 6 }, (_, i) => `seg${i}-${"x".repeat(190)}`);
    const deep = join(root, ...segments);
    mkdirSync(deep, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(deep, { runId: "run-longpath", ...opts });
    expect(run.projectDir).toBe(deep);
    core.addMember(run.runDir, { name: "alice" }, opts);
    const ws = core.createMemberWorkspace(run.runDir, deep, "alice", "inherit", opts);
    expect(ws).toEqual({ mode: "inherit", path: deep, rootDir: deep });
    const reloaded = core.getMember(run.runDir, "alice", opts);
    expect(reloaded.workspace.path).toBe(deep);
    expect(reloaded.workspace.rootDir).toBe(deep);
  });

  test("#1118 legacy raw-byte goal payloads remain loadable while raw-oversized goals still fail", () => {
    const { xdg, project } = makeFixture("1118");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-legacy", goal: "seed", ...opts });
    const runPath = join(run.runDir, "run.json");
    const record = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    const legacyGoal = "\n".repeat(40_000);
    expect(Buffer.byteLength(legacyGoal)).toBeLessThanOrEqual(core.MAX_GOAL_BYTES);
    expect(core.persistedJsonStringBytes(legacyGoal)).toBeGreaterThan(core.MAX_GOAL_BYTES);
    writeFileSync(runPath, `${JSON.stringify({ ...record, goal: legacyGoal }, null, 2)}\n`);
    const loaded = core.loadRun(run.runDir, opts);
    expect(loaded.goal).toBe(legacyGoal);
    const listing = core.listRunsDetailed(project, opts);
    expect(listing.runs.map((entry) => entry.runId)).toEqual(["run-legacy"]);
    expect(listing.corrupt).toEqual([]);

    writeFileSync(
      runPath,
      `${JSON.stringify({ ...record, goal: "g".repeat(core.MAX_GOAL_BYTES + 1) }, null, 2)}\n`,
    );
    expectCode(() => core.loadRun(run.runDir, opts), "invalid_json");
  });

  test("#1118 legacy raw-byte channel-topic payloads remain loadable while raw-oversized topics fail", () => {
    const { xdg, project } = makeFixture("1118-topic");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-legacy-topic", ...opts });
    const membersPath = join(run.runDir, "members.json");
    const file = JSON.parse(readFileSync(membersPath, "utf8")) as {
      channels: Array<{ name: string; topic: string }>;
    };
    const main = file.channels.find((channel) => channel.name === "main");
    if (main === undefined) throw new Error("main channel missing from members.json");

    const legacyTopic = '"'.repeat(600);
    expect(Buffer.byteLength(legacyTopic, "utf8")).toBeLessThanOrEqual(core.MAX_CHANNEL_TOPIC_BYTES);
    expect(core.persistedJsonStringBytes(legacyTopic)).toBeGreaterThan(core.MAX_CHANNEL_TOPIC_BYTES);
    main.topic = legacyTopic;
    writeFileSync(membersPath, `${JSON.stringify(file, null, 2)}\n`);
    const loaded = core.loadMembers(run.runDir, opts);
    expect(loaded.channels.find((channel) => channel.name === "main")?.topic).toBe(legacyTopic);

    // New writes keep the stricter persisted-JSON byte cap.
    expectCode(
      () => core.createChannel(run.runDir, { name: "ops", topic: legacyTopic }, opts),
      "invalid_member",
    );

    // A raw-oversized stored topic still fails closed.
    const overTopic = '"'.repeat(core.MAX_CHANNEL_TOPIC_BYTES + 1);
    expect(Buffer.byteLength(overTopic, "utf8")).toBeGreaterThan(core.MAX_CHANNEL_TOPIC_BYTES);
    main.topic = overTopic;
    writeFileSync(membersPath, `${JSON.stringify(file, null, 2)}\n`);
    expectCode(() => core.loadMembers(run.runDir, opts), "invalid_member");
  });

  test("#1120 listRunsDetailed/listRuns validate projectDir instead of resolving cwd or throwing TypeError", () => {
    const { xdg, project } = makeFixture("1120");
    const opts = { xdgDataHome: xdg };
    core.createRun(project, { runId: "cwd-only-run", ...opts });
    const savedCwd = process.cwd();
    try {
      process.chdir(project);
      expectCode(() => core.listRunsDetailed("", opts), "invalid_project_dir");
      expectCode(() => core.listRuns("", opts), "invalid_project_dir");
      expectCode(() => core.listRunsDetailed("   ", opts), "invalid_project_dir");
      for (const bad of [null, 123, undefined]) {
        expectCode(() => core.listRunsDetailed(bad as unknown as string, opts), "invalid_project_dir");
      }
    } finally {
      process.chdir(savedCwd);
    }
  });

  test("#1121 workflow active/pending parsers ignore inherited prototype fields", () => {
    const { xdg, project } = makeFixture("1121");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-proto", ...opts });
    const pendingPath = join(run.runDir, "pending-session-removals.json");
    const key = core.projectKeyForProjectDir(project);
    const activePath = join(xdg, "opencode", "teamwork", key, "workflow-depth-active.json");
    mkdirSync(join(xdg, "opencode", "teamwork", key), { recursive: true });
    writeFileSync(pendingPath, "{}\n");
    writeFileSync(activePath, "{}\n");
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
    expectCode(() => core.setWorkflowSessionDepthActive(project, "new-session", true, opts), "invalid_json");

    const proto = Object.prototype as unknown as Record<string, unknown>;
    writeFileSync(pendingPath, "{}\n");
    writeFileSync(activePath, "{}\n");
    proto["version"] = 1;
    proto["pending"] = ["polluted-pending-id"];
    proto["active"] = ["polluted-active-id"];
    try {
      expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
      expectCode(
        () => core.setWorkflowSessionDepthActive(project, "new-session", true, opts),
        "invalid_json",
      );
      expect(readFileSync(activePath, "utf8")).toBe("{}\n");
    } finally {
      delete proto["version"];
      delete proto["pending"];
      delete proto["active"];
    }
  });

  test("#1122 resolveRunDir and repairRun run projectStoreKeys under the compound git deadline", () => {
    const { root } = makeFixture("1122");
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (args: string[], cwd = repo): void => {
      const r = spawnSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr)}`);
    };
    git(["init", "-q"]);
    git(["config", "user.email", "a@b.c"]);
    git(["config", "user.name", "a"]);
    writeFileSync(join(repo, "f"), "x\n");
    git(["add", "f"]);
    git(["commit", "-qm", "init"]);
    const wt = join(root, "wt1");
    git(["worktree", "add", "-q", "-b", "w1", wt]);
    git(["config", "filter.a=b.clean", "cat"]);
    const childPath = join(root, "deadline-child.ts");
    writeFileSync(
      childPath,
      [
        'import * as realFs from "node:fs";',
        'import * as realCp from "node:child_process";',
        'import { mock } from "bun:test";',
        `import { join } from "node:path";`,
        "const realSpawnSync = realCp.spawnSync;",
        "const realNow = Date.now;",
        "let offset = 0;",
        "let trigger = false;",
        "Date.now = () => realNow() + offset;",
        "const isConfigSurvey = (a: string[]) => a.includes('config') && a.includes('--list') && a.includes('--show-scope');",
        'mock.module("node:child_process", () => ({',
        "  ...realCp,",
        "  spawnSync: (cmd: unknown, args: unknown, opts: unknown) => {",
        "    const a = Array.isArray(args) ? args.map(String) : [];",
        "    if (isConfigSurvey(a)) {",
        "      const r = (realSpawnSync as (...x: unknown[]) => unknown)(cmd, args, opts) as { stdout?: unknown };",
        "      if (trigger && String(r.stdout ?? '').includes('filter.a=b.clean')) offset += 31_000;",
        "      return r;",
        "    }",
        "    return (realSpawnSync as (...x: unknown[]) => unknown)(cmd, args, opts);",
        "  },",
        "}));",
        "const core = await import(process.env.TW_CORE!);",
        "const repoDir = process.env.TW_REPO!;",
        "const xdg = process.env.TW_XDG!;",
        "const realGit = Bun.which('git');",
        "if (!realGit) throw new Error('git not found');",
        "core.setGitPathForTest(realGit);",
        "const run = core.createRun(repoDir, { runId: 'run-deadline', xdgDataHome: xdg });",
        "realFs.rmSync(join(run.runDir, 'run.json'));",
        "const out: Record<string, unknown> = {};",
        "trigger = true;",
        "try {",
        "  core.resolveRunDir(repoDir, 'run-none', { xdgDataHome: xdg });",
        "  out.resolve = 'OK';",
        "} catch (e) {",
        "  out.resolve = { code: (e as { code?: unknown }).code, message: String((e as { message?: unknown }).message) };",
        "}",
        "offset = 0;",
        "try {",
        "  core.repairRun(run.runDir, { projectDir: repoDir }, { xdgDataHome: xdg });",
        "  out.repair = 'OK';",
        "} catch (e) {",
        "  out.repair = { code: (e as { code?: unknown }).code, message: String((e as { message?: unknown }).message) };",
        "}",
        "console.log(JSON.stringify(out));",
        "",
      ].join("\n"),
    );
    const res = spawnSync(process.execPath, [childPath], {
      env: { ...process.env, TW_CORE: corePath, TW_REPO: repo, TW_XDG: join(root, "xdg") },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const lines = res.stdout.trim().split("\n").filter(Boolean);
    const out = JSON.parse(lines[lines.length - 1] ?? "{}") as Record<
      string,
      unknown
    >;
    for (const field of ["resolve", "repair"]) {
      const value = out[field] as { code?: unknown; message?: unknown };
      expect(value.code, `${field}: ${JSON.stringify(value)}`).toBe("io");
      expect(String(value.message)).toContain("timed out");
    }
  });

  test("#1123 members.json requires unarchived main channel and repairMembers restores malformed registries", () => {
    const { xdg, project } = makeFixture("1123");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-main", ...opts });
    const membersPath = join(run.runDir, "members.json");
    const base = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
    const variants: ReadonlyArray<readonly [string, unknown[]]> = [
      ["missing-main", []],
      ["archived-main", [{ name: "main", topic: "", creator: "coordinator", archived: true }]],
    ];
    for (const [label, channels] of variants) {
      writeFileSync(
        membersPath,
        `${JSON.stringify({ ...base, channels }, null, 2)}\n`,
      );
      expectCode(() => core.loadMembers(run.runDir, opts), "invalid_member");
      expectCode(
        () => core.appendBoardMessage(run.runDir, { from: "coordinator", text: label }, opts),
        "invalid_member",
      );
      const repaired = core.repairMembers(run.runDir, opts);
      expect(repaired.restored).toBe(true);
      expect(repaired.quarantinePath).not.toBeNull();
      const healed = core.loadMembers(run.runDir, opts);
      expect(healed.channels.map((channel) => channel.name)).toContain("main");
      expect(healed.channels.find((channel) => channel.name === "main")?.archived).toBe(false);
    }
  });

  test("#1144 workflow depth keys reject C1 controls and enforce persisted JSON byte cap", () => {
    const { xdg, project } = makeFixture("1144");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-c1", ...opts });
    const key = core.projectKeyForProjectDir(project);
    const dir = join(xdg, "opencode", "teamwork", key);
    mkdirSync(dir, { recursive: true });
    const c1 = "ses\u0085C1";
    expectCode(() => core.saveWorkflowSessionDepth(project, c1, 2, opts), "invalid_input");
    expectCode(() => core.recordPendingSessionRemoval(run.runDir, c1, opts), "invalid_input");
    expectCode(() => core.setWorkflowSessionDepthActive(project, c1, true, opts), "invalid_input");

    const quoted = '"'.repeat(1024);
    expect(Buffer.byteLength(quoted)).toBeLessThanOrEqual(1024);
    expect(core.persistedJsonStringBytes(quoted)).toBe(2048);
    expectCode(() => core.saveWorkflowSessionDepth(project, quoted, 3, opts), "invalid_input");

    const atCap = '"'.repeat(512);
    expect(core.persistedJsonStringBytes(atCap)).toBe(1024);
    core.saveWorkflowSessionDepth(project, atCap, 1, opts);
    expect(core.loadWorkflowSessionDepths(project, opts)[atCap]).toBe(1);

    const depthsPath = join(dir, "workflow-depths.json");
    writeFileSync(depthsPath, `${JSON.stringify({ "ses\u0085stored": 1 })}\n`);
    expectCode(() => core.loadWorkflowSessionDepths(project, opts), "invalid_json");
    writeFileSync(depthsPath, `${JSON.stringify({ [quoted]: 1 })}\n`);
    expectCode(() => core.loadWorkflowSessionDepths(project, opts), "invalid_json");
    writeFileSync(depthsPath, "{}\n");

    const pendingPath = join(run.runDir, "pending-session-removals.json");
    writeFileSync(pendingPath, `${JSON.stringify({ version: 1, pending: [c1] })}\n`);
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");
    writeFileSync(pendingPath, `${JSON.stringify({ version: 1, pending: [quoted] })}\n`);
    expectCode(() => core.listPendingSessionRemovals(run.runDir, opts), "invalid_json");

    const activePath = join(dir, "workflow-depth-active.json");
    writeFileSync(activePath, `${JSON.stringify({ version: 1, active: [c1] })}\n`);
    expectCode(() => core.setWorkflowSessionDepthActive(project, "ok", true, opts), "invalid_json");
  });

  test("#1150 artifact validators reject non-enumerable own properties and hidden toJSON", () => {
    const { xdg, project } = makeFixture("1150");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "r1", ...opts });
    expect(() => core.validateView(VALID_VIEW())).not.toThrow();
    expect(() => core.validatePlan(VALID_PLAN())).not.toThrow();
    const baseView = core.writeView(run.runDir, VALID_VIEW(), opts);

    const withHiddenToJson = VALID_VIEW();
    Object.defineProperty(withHiddenToJson, "toJSON", {
      enumerable: false,
      configurable: true,
      value: () => ({ ...VALID_VIEW(), headline: "REWRITTEN" }),
    });
    expectCode(() => core.validateView(withHiddenToJson), "invalid_view");
    expectCode(() => core.writeView(run.runDir, withHiddenToJson, opts), "invalid_view");
    expect(core.loadView(run.runDir, opts)?.headline).toBe(baseView.headline);

    const withHiddenField = VALID_PLAN();
    Object.defineProperty(withHiddenField, "hidden", {
      enumerable: false,
      configurable: true,
      value: "SECRET",
    });
    expectCode(() => core.validatePlan(withHiddenField), "invalid_plan");
    expectCode(() => core.writePlan(run.runDir, withHiddenField, opts), "invalid_plan");

    const hiddenRequiredView = VALID_VIEW();
    delete hiddenRequiredView["headline"];
    Object.defineProperty(hiddenRequiredView, "headline", {
      enumerable: false,
      configurable: true,
      value: "HIDDEN_REQUIRED",
    });
    expectCode(() => core.validateView(hiddenRequiredView), "invalid_view");

    const hiddenRequiredPlan = VALID_PLAN();
    delete hiddenRequiredPlan["goal"];
    Object.defineProperty(hiddenRequiredPlan, "goal", {
      enumerable: false,
      configurable: true,
      value: VALID_PLAN()["goal"],
    });
    expectCode(() => core.validatePlan(hiddenRequiredPlan), "invalid_plan");

    const nestedHidden = VALID_VIEW();
    const phase = nestedHidden["phase"] as Record<string, unknown>;
    Object.defineProperty(phase, "hidden", { enumerable: false, configurable: true, value: 1 });
    expectCode(() => core.validateView(nestedHidden), "invalid_view");

    const arrayNamedProp: unknown[] = [];
    Object.defineProperty(arrayNamedProp, "named", { enumerable: false, configurable: true, value: 1 });
    const viewWithArrayProp = VALID_VIEW();
    viewWithArrayProp["attention"] = arrayNamedProp;
    expectCode(() => core.validateView(viewWithArrayProp), "invalid_view");
  });

  test("#1161 assertContainedRunDir refuses a symlinked alias component between XDG base and tail", () => {
    const { root, xdg, project } = makeFixture("1161");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-alias", ...opts });
    const key = core.projectKeyForProjectDir(project);
    symlinkSync(xdg, join(xdg, "alias"), "dir");
    const aliasPath = join(xdg, "alias", "opencode", "teamwork", key, run.runId);
    expectCode(() => core.loadRun(aliasPath, opts), "symlink");
    expectCode(
      () => core.appendBoardMessage(aliasPath, { from: "coordinator", text: "hi" }, opts),
      "symlink",
    );
    expect(core.loadRun(run.runDir, opts).runId).toBe(run.runId);
  });

  test("#1175 legacy whitespace-padded workflow depth keys match trimmed lookups", () => {
    const { xdg, project } = makeFixture("1175");
    const opts = { xdgDataHome: xdg };
    const clipped = "ses_legacy";
    core.saveWorkflowSessionDepths(project, { " ses_legacy ": 2, ses_control: 2 }, opts);
    const depths = core.loadWorkflowSessionDepths(project, opts);
    expect(depths[clipped]).toBe(2);
    expect(depths["ses_control"]).toBe(2);
    expect(depths[" ses_legacy "]).toBe(2);
  });

  test("#1272 createRun reads only own option properties", () => {
    const { xdg, project } = makeFixture("1272");
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const keys = ["goal", "runId", "now"] as const;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    try {
      Object.defineProperty(Object.prototype, "goal", {
        value: "inherited-goal",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(Object.prototype, "runId", {
        value: "inheritedid",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(Object.prototype, "now", {
        value: "2020-01-01T00:00:00.000Z",
        writable: true,
        configurable: true,
        enumerable: false,
      });
      const clean = core.createRun(project, { xdgDataHome: xdg });
      expect(clean.runId).toMatch(/^run-/);
      expect(clean.runId).not.toBe("inheritedid");
      expect(Object.hasOwn(clean, "goal")).toBe(false);
      const record = JSON.parse(readFileSync(join(clean.runDir, "run.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(Object.hasOwn(record, "goal")).toBe(false);
      expect(record["createdAt"]).not.toBe("2020-01-01T00:00:00.000Z");
      expect(readFileSync(join(clean.runDir, "run.json"), "utf8")).not.toContain('"goal"');

      const explicit = core.createRun(project, {
        runId: "own-run",
        goal: "own-goal",
        now: "2026-01-01T00:00:00.000Z",
        xdgDataHome: xdg,
      });
      expect(explicit.runId).toBe("own-run");
      expect(explicit.goal).toBe("own-goal");
      expect(explicit.createdAt).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete (Object.prototype as unknown as Record<string, unknown>)[key];
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
    const protoOptions = Object.create({ goal: "proto-goal", runId: "proto-run", now: "2021-01-01T00:00:00.000Z" }) as Record<
      string,
      unknown
    >;
    protoOptions["xdgDataHome"] = xdg;
    const fromProto = core.createRun(project, protoOptions);
    expect(fromProto.runId).toMatch(/^run-/);
    expect(fromProto.goal).toBeUndefined();
    expect(fromProto.createdAt).not.toBe("2021-01-01T00:00:00.000Z");
  });
});
