import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  HELP_LINES,
  collectDoctorInfo,
  defaultVersionProbe,
  main,
  opencodeConfigPath,
  type CliIO,
} from "../../src/cli/index.ts";
import {
  addMember,
  appendBoardMessage,
  createChannel,
  createMemberWorkspace,
  createRun,
  getMember,
  listMembers,
  loadRun,
  readBoard,
  readBoardForChannel,
} from "../../src/core/index.ts";

// Wave 2026-12-27-r2 cluster P3 CLI regression tests:
// #990 injected HOME honored by CliIO/store/config paths
// #1015 kill dirty+commitsAhead>0 hint
// #1016 status exit-1 causes documented/consistent (HELP_LINES + GT §11)
// #1017 parseVersionToken anchored against malformed versions
// #1018 takeProjectFlag space-form flag-like value refusal
// #1019 CLI board --channel normalization strips all leading @
// #1022 CLI board --channel accepts uppercase/@#/# query forms
// #1024 checkPluginCandidate 16 MiB bounded read under concurrent growth
// #1025 probe supervisor post-exit grandchild stdout flood is not ENOBUFS

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tw-r2-p3-cli-${prefix}-`));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIO(extra: Partial<CliIO> = {}): {
  io: CliIO;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      ...extra,
    },
    out,
    err,
  };
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

describe("#990 injected HOME is honored by CliIO store and config paths", () => {
  test("status/run create/doctor/opencodeConfigPath resolve default paths under injected HOME, never ambient host home", async () => {
    const root = makeTemp("990-home");
    const proj = join(root, "proj");
    const fakeHome = join(root, "injected-home");
    mkdirSync(proj, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const fallbackXdg = join(fakeHome, ".local", "share");
    const seeded = createRun(proj, { goal: "seeded", xdgDataHome: fallbackXdg });

    const statusCap = captureIO({ env: { HOME: fakeHome }, projectDir: proj });
    expect(await main(["status", "--project", proj], statusCap.io)).toBe(0);
    expect(statusCap.out.join("\n")).toContain(seeded.runId);
    expect(statusCap.out.join("\n")).not.toContain(join(homedir(), ".local", "share"));

    const createCap = captureIO({ env: { HOME: fakeHome }, projectDir: proj });
    expect(await main(["run", "create", "injected-home-goal", "--project", proj], createCap.io)).toBe(0);
    const createdPath = (createCap.out.find((line) => line.startsWith("path: ")) ?? "").slice("path: ".length).trim();
    expect(createdPath, "run create must print a path").not.toBe("");
    expect(createdPath.startsWith(join(fallbackXdg, "opencode", "teamwork"))).toBe(true);
    expect(createdPath.startsWith(join(homedir(), ".local", "share"))).toBe(false);

    const doctorCap = captureIO({
      env: { HOME: fakeHome, PATH: "", XDG_CONFIG_HOME: "" },
      projectDir: proj,
      configPath: join(fakeHome, ".config", "opencode", "opencode.json"),
      probeVersion: (cmd) =>
        cmd === "opencode" ? { status: "ok", version: "opencode v2.6.7" } : { status: "ok", version: "git version 2.45.0" },
    });
    expect(await main(["doctor", "--project", proj], doctorCap.io)).toBe(0);
    const storeLine = doctorCap.out.find((line) => line.startsWith("store: ")) ?? "";
    expect(storeLine).toContain(join(fallbackXdg, "opencode", "teamwork"));
    expect(storeLine).not.toContain(join(homedir(), ".local", "share"));

    expect(opencodeConfigPath({ HOME: fakeHome })).toBe(
      join(fakeHome, ".config", "opencode", "opencode.json"),
    );
    expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "" })).toBe(
      join(fakeHome, ".config", "opencode", "opencode.json"),
    );
    expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "relative/cfg" })).toBe(
      join(fakeHome, ".config", "opencode", "opencode.json"),
    );
    expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: join(root, "cfg") })).toBe(
      join(root, "cfg", "opencode", "opencode.json"),
    );
  });
});

describe("#1015 kill dirty+commitsAhead>0 hint", () => {
  test("dirty workspace with ahead commits never recommends land and clears only after dirty is removed", async () => {
    const root = makeTemp("1015-dirty-ahead");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    git(project, ["init", "-q"]);
    writeFileSync(join(project, "a.txt"), "base\n");
    git(project, ["add", "a.txt"]);
    git(project, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "init"]);
    const opts = { xdgDataHome: xdg };
    const handle = createRun(project, { goal: "g", ...opts });
    addMember(handle.runDir, { name: "alice", role: "worker", workspace: { mode: "share" } }, opts);
    const ws = createMemberWorkspace(handle.runDir, project, "alice", "share", opts);
    const wsPath = ws.path ?? "";
    expect(wsPath).not.toBe("");
    writeFileSync(join(wsPath, "committed.txt"), "c\n");
    git(wsPath, ["add", "committed.txt"]);
    git(wsPath, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "one"]);
    writeFileSync(join(wsPath, "dirty.txt"), "u\n");
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const run = async (argv: string[]) => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main([...argv, "--project", project], cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    const kill1 = await run(["kill", handle.runId, "alice"]);
    expect(kill1.code).toBe(1);
    expect(kill1.out).toEqual([]);
    const kill1Err = kill1.err[0] ?? "";
    expect(kill1Err).toContain("commitsAhead=1");
    expect(kill1Err.toLowerCase()).toMatch(/dirty|uncommitted/);
    expect(kill1Err.toLowerCase()).not.toContain("land its workspace first");
    expect(kill1Err).toContain("--force");

    const land = await run(["land", handle.runId, "alice"]);
    expect(land.code).toBe(0);
    expect(land.out[0]).toContain("marked alice landed");

    const kill2 = await run(["kill", handle.runId, "alice"]);
    expect(kill2.code).toBe(1);
    const kill2Err = kill2.err[0] ?? "";
    expect(kill2Err).toContain("commitsAhead=1");
    expect(kill2Err.toLowerCase()).toMatch(/dirty|uncommitted/);
    expect(kill2Err.toLowerCase()).not.toContain("land its workspace first");
    expect(getMember(handle.runDir, "alice", opts).state).toBe("waiting");

    // Positive control: cleaning the dirty tree clears the veto (landed:true from land).
    rmSync(join(wsPath, "dirty.txt"), { force: true });
    const kill3 = await run(["kill", handle.runId, "alice"]);
    expect(kill3.code, `err=${JSON.stringify(kill3.err)}`).toBe(4);
    expect(kill3.out[0]).toContain("flagged alice killed");
  });
});

describe("#1016 status exit-1 causes documented in HELP_LINES and GROUND_TRUTH §11", () => {
  test("status exits 1 on stale lock and corrupt view/plan and both help + GT document these causes", async () => {
    const statusLine = HELP_LINES.find((line) => line.trimStart().startsWith("status "));
    expect(statusLine, "HELP_LINES status line missing").toBeDefined();
    expect(statusLine!).toMatch(/view/i);
    expect(statusLine!).toMatch(/plan/i);
    expect(statusLine!).toMatch(/stale/i);
    expect(statusLine!).toMatch(/unknown/i);
    expect(statusLine!).toMatch(/lock/i);

    const gt = readFileSync(join(import.meta.dir, "..", "..", "docs", "GROUND_TRUTH.md"), "utf8");
    const gtStatusLine = gt.split("\n").find((line) => line.includes("`status` (member sublines"));
    expect(gtStatusLine, "GROUND_TRUTH §11 status clause missing").toBeDefined();
    expect(gtStatusLine!).toMatch(/view\/plan|view\.json.*plan\.json|view.*plan/i);
    expect(gtStatusLine!).toMatch(/stale/i);
    expect(gtStatusLine!).toMatch(/unknown/i);
    expect(gtStatusLine!).toMatch(/lock/i);

    const root = makeTemp("1016-status-doc");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    const handle = createRun(project, { goal: "g", xdgDataHome: xdg });
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const run = async () => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main(["status", "--project", project], cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    expect((await run()).code).toBe(0);

    writeFileSync(join(handle.runDir, "board.jsonl.lock"), "999999:deadbeef\n");
    const stale = await run();
    expect(stale.code).toBe(1);
    expect(stale.out.some((line) => line.includes("board lock stale"))).toBe(true);

    rmSync(join(handle.runDir, "board.jsonl.lock"), { force: true });
    writeFileSync(join(handle.runDir, "view.json"), "{broken");
    const view = await run();
    expect(view.code).toBe(1);
    expect((view.err[0] ?? "").startsWith("WARN: view.json corrupt or unreadable")).toBe(true);

    rmSync(join(handle.runDir, "view.json"), { force: true });
    writeFileSync(join(handle.runDir, "plan.json"), "{broken");
    const plan = await run();
    expect(plan.code).toBe(1);
    expect((plan.err[0] ?? "").startsWith("WARN: plan.json corrupt or unreadable")).toBe(true);
  });
});

describe("#1017 parseVersionToken anchoring rejects malformed versions", () => {
  test("malformed bun/opencode versions warn instead of passing floor/baseline", async () => {
    const projectDir = makeTemp("1017-version");
    for (const bunVersion of ["1.4.4rc1", "1.4.4.0-rc.1", "1.4.4foo", "1.4.4+"]) {
      const out: string[] = [];
      await main(["doctor"], {
        stdout: (line) => out.push(line),
        stderr: () => {},
        projectDir,
        probeVersion: (cmd) =>
          cmd === "opencode"
            ? { status: "ok", version: "opencode v2.6.7" }
            : { status: "ok", version: "git version 2.45.0" },
        bunVersion,
      });
      expect(
        out.some((line) => line.startsWith(`WARN: bun version ${bunVersion} is below the required >=1.4.4`)),
        `malformed bun ${bunVersion} must warn: ${JSON.stringify(out)}`,
      ).toBe(true);
    }

    for (const version of ["opencode v2.6.7rc1", "opencode v2.6.7.1", "opencode v2.6.7foo", "opencode v2.6.7+"]) {
      const out: string[] = [];
      await main(["doctor"], {
        stdout: (line) => out.push(line),
        stderr: () => {},
        projectDir,
        probeVersion: (cmd) =>
          cmd === "opencode"
            ? { status: "ok", version }
            : { status: "ok", version: "git version 2.45.0" },
      });
      expect(
        out.some((line) => line.startsWith("WARN: opencode version")),
        `malformed opencode version ${version} must warn: ${JSON.stringify(out)}`,
      ).toBe(true);
    }

    // Positive controls: valid forms remain clean.
    for (const bunVersion of ["1.4.4", "1.4.4+build.1", "1.4.5-canary.1"]) {
      const out: string[] = [];
      await main(["doctor"], {
        stdout: (line) => out.push(line),
        stderr: () => {},
        projectDir,
        probeVersion: (cmd) =>
          cmd === "opencode"
            ? { status: "ok", version: "opencode v2.6.7" }
            : { status: "ok", version: "git version 2.45.0" },
        bunVersion,
      });
      expect(out.some((line) => line.startsWith("WARN: bun version "))).toBe(false);
    }
  });
});

describe("#1018 takeProjectFlag does not bypass space-form flag-like value refusal", () => {
  test("malformed --flag --project <dir> forms exit 2 before mutating board/members/tiers", async () => {
    const root = makeTemp("1018-proj-flag");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const handle = createRun(project, { goal: "g", ...opts });
    addMember(handle.runDir, { name: "alice", role: "worker" }, opts);
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const run = async (argv: string[]) => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main(argv, cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    const wake = await run(["wake", handle.runId, "alice", "--text", "--project", project, "hi"]);
    expect(wake.code).toBe(2);
    expect(wake.err[0]).toBe("ERROR: --text requires a value (a flag-like token is not a value)");
    expect(wake.out).toEqual([]);
    expect(readBoard(handle.runDir, 0, opts)).toHaveLength(0);

    const add = await run(["add", handle.runId, "bob", "--role", "--project", project, "worker"]);
    expect(add.code).toBe(2);
    expect(add.err[0]).toBe("ERROR: --role requires a value (a flag-like token is not a value)");
    expect(add.out).toEqual([]);
    expect(listMembers(handle.runDir, opts).some((m) => m.name === "bob")).toBe(false);

    const addBrief = await run(["add", handle.runId, "carol", "--brief", "--project", project, "hello"]);
    expect(addBrief.code).toBe(2);
    expect(listMembers(handle.runDir, opts).some((m) => m.name === "carol")).toBe(false);
    expect(readBoard(handle.runDir, 0, opts)).toHaveLength(0);

    const board = await run(["board", handle.runId, "--member", "--project", project, "alice"]);
    expect(board.code).toBe(2);
    expect(board.out).toEqual([]);

    expect((await run(["tiers", handle.runId, "t1", "prov/model", "--project", project])).code).toBe(0);
    const tiersClear = await run(["tiers", handle.runId, "--clear", "--project", project, "t1"]);
    expect(tiersClear.code).toBe(2);
    expect(tiersClear.err[0]).toBe("ERROR: --clear requires a tier name");
    const tiersList = await run(["tiers", handle.runId, "--list", "--project", project]);
    expect(tiersList.code).toBe(0);
    expect(tiersList.out).toEqual(["t1=prov/model"]);
    expect(loadRun(handle.runDir, opts).workflowTiers?.["t1"]).toEqual({ id: "model", providerID: "prov" });

    // Positive controls: legitimate trailing --project still works.
    const okWake = await run(["wake", handle.runId, "alice", "--text", "hello", "--project", project]);
    expect(okWake.code).toBe(0);
    expect(okWake.out).toEqual(["#1 coordinator: @alice hello"]);
    const okAdd = await run(["add", handle.runId, "dave", "--role", "worker", "--project", project]);
    expect(okAdd.code).toBe(4);
    expect(getMember(handle.runDir, "dave", opts).role).toBe("worker");
  });
});

describe("#1019 CLI board --channel strips all leading @ like core", () => {
  test("@@#Ops stored channel matches --channel ops like core readBoardForChannel", async () => {
    const root = makeTemp("1019-channel-at");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    const handle = createRun(project, { goal: "g", xdgDataHome: xdg });
    writeFileSync(
      join(handle.runDir, "board.jsonl"),
      JSON.stringify({
        seq: 1,
        from: "coordinator",
        text: "hi",
        mentions: [],
        channel: "@@#Ops",
        channels: [],
        kind: "message",
      }) + "\n",
    );
    const coreCount = readBoardForChannel(handle.runDir, "ops", 0, { xdgDataHome: xdg }).length;
    expect(coreCount).toBe(1);
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const cap = captureIO({ env, projectDir: project });
    const code = await main(["board", handle.runId, "--channel", "ops", "--project", project], cap.io);
    expect(code).toBe(0);
    expect(cap.out).toEqual(["#1 coordinator: hi"]);
  });
});

describe("#1022 CLI board --channel accepts normalized query forms like core", () => {
  test("uppercase, @#-prefixed and #-prefixed channel queries match stored ops", async () => {
    const root = makeTemp("1022-channel-norm");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    const handle = createRun(project, { goal: "g", xdgDataHome: xdg });
    createChannel(handle.runDir, { name: "ops" }, { xdgDataHome: xdg });
    appendBoardMessage(
      handle.runDir,
      { from: "coordinator", text: "hi ops", channel: "ops" },
      { xdgDataHome: xdg },
    );
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    for (const query of ["ops", "OPS", "@#ops", "#ops", "@#OPS", "@ops"]) {
      const cap = captureIO({ env, projectDir: project });
      const code = await main(["board", handle.runId, "--channel", query, "--project", project], cap.io);
      expect(code, `query ${query} must be accepted: err=${JSON.stringify(cap.err)}`).toBe(0);
      expect(cap.out, `query ${query} must match stored ops`).toEqual(["#1 coordinator: hi ops"]);
      expect(readBoardForChannel(handle.runDir, query, 0, { xdgDataHome: xdg })).toHaveLength(1);
    }
    // Invalid channel names still fail closed as usage errors.
    for (const query of ["bad channel!", "ops!"]) {
      const cap = captureIO({ env, projectDir: project });
      const code = await main(["board", handle.runId, "--channel", query, "--project", project], cap.io);
      expect(code, `invalid query ${query} must exit 2`).toBe(2);
      expect(cap.err[0]).toBe("ERROR: --channel requires a channel name or *");
    }
  });
});

describe("#1024 checkPluginCandidate caps reads under concurrent file growth", () => {
  test("growing 16 MiB candidate is either valid or file-too-large, never parsed past the cap", async () => {
    const root = makeTemp("1024-bounded-read");
    const candidate = join(root, "plugin.js");
    const small = 16 * 1024 * 1024;
    const big = 20 * 1024 * 1024;
    const buffer = Buffer.alloc(small, 32);
    buffer[0] = 47;
    buffer[1] = 42;
    buffer[small - 2] = 42;
    buffer[small - 1] = 47;
    writeFileSync(candidate, buffer);

    const writerScript = [
      'import { truncateSync } from "node:fs";',
      "const p = process.argv[1];",
      "const small = 16 * 1024 * 1024;",
      "const big = 20 * 1024 * 1024;",
      "const end = Date.now() + 10000;",
      "let i = 0;",
      "while (Date.now() < end) {",
      "  try { truncateSync(p, (i++ % 2) ? big : small); } catch (truncateError) { void truncateError; }",
      "}",
    ].join("\n");
    const writer = spawn(process.execPath, ["-e", writerScript, candidate], {
      stdio: "ignore",
    });
    let found = 0;
    let tooLarge = 0;
    const badReasons: string[] = [];
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const deadline = Date.now() + 4000;
      for (let i = 0; i < 300 && Date.now() < deadline; i += 1) {
        const info = collectDoctorInfo({
          env: { PATH: "" },
          configPath: join(root, "none.json"),
          projectDir: root,
          pluginPath: candidate,
          probeVersion: () => "opencode v2.6.7",
        });
        if (info.pluginFound === true) {
          found += 1;
          continue;
        }
        const reason = info.pluginInvalidCandidates?.[0]?.reason ?? "none";
        if (reason.startsWith("file too large")) {
          tooLarge += 1;
          continue;
        }
        badReasons.push(`i=${i} ${reason}`);
        break;
      }
    } finally {
      writer.kill("SIGKILL");
      await new Promise((resolve) => writer.once("exit", resolve));
    }
    expect(badReasons, `race read past cap: ${JSON.stringify(badReasons)}`).toEqual([]);
    expect(found + tooLarge).toBeGreaterThan(0);
  });
});

describe("#1025 probe supervisor ignores post-exit grandchild stdout flood overflow", () => {
  test("grandchild flooding stdout after direct child prints version and exits 0 still returns ok", () => {
    const root = makeTemp("1025-flood");
    const flood = join(root, "flood.sh");
    const plain = join(root, "plain.sh");
    writeFileSync(flood, '#!/bin/sh\nprintf "2.6.7\\n"\n(head -c 20000000 /dev/zero) &\nexit 0\n');
    writeFileSync(plain, '#!/bin/sh\nprintf "2.6.7\\n"\nexit 0\n');
    chmodSync(flood, 0o755);
    chmodSync(plain, 0o755);

    expect(defaultVersionProbe(flood, ["--version"], 1500)).toEqual({
      status: "ok",
      version: "2.6.7",
    });
    expect(defaultVersionProbe(plain, ["--version"], 1500)).toEqual({
      status: "ok",
      version: "2.6.7",
    });
  });
});
