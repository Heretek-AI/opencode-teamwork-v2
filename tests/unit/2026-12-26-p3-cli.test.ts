import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HELP_LINES,
  collectDoctorInfo,
  doctorLines,
  main,
  parseTierModelSpec,
  type CliIO,
  type CoreSeam,
  type DoctorInfo,
} from "../../src/cli/index.ts";
import {
  addMember,
  appendBoardMessage,
  createRun,
  getMember,
  readBoard,
  storeRootPath,
} from "../../src/core/index.ts";

// Wave P3 CLI remediation (2026-12-26):
// #853 doctor CliIO.env isolation (omitted PATH / empty XDG_DATA_HOME)
// #854 wake/kill/land static member-name shape validation (exit 2)
// #855 runKill canonical resolution, fail-closed null record, canonical echo
// #856 board --member and monitor read members.json once (single snapshot)
// #857 narrator/narrator-N board authors refused across CLI post/core append
// #858 CLI land refuses coordinator and echoes canonical member name
// #859 kill dirty commitsAhead=0 hint does not recommend land
// #861 doctorLines baseline rejects prerelease/build suffixes
// #862 HELP_LINES reserved inherit tier + monitor/kill/land `--`; spec error prefix

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-cli-20261226-${label}-`));
  tempRoots.push(root);
  return root;
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

interface RealRunFixture {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  home: string;
  env: Record<string, string | undefined>;
  handle: ReturnType<typeof createRun>;
}

function makeRealRun(label: string): RealRunFixture {
  const root = makeTemp(label);
  const project = join(root, "proj");
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  const handle = createRun(project, { goal: `goal ${label}`, xdgDataHome: xdg });
  return { root, xdg, cfg, project, home, env, handle };
}

function expectUsageError(
  result: { code: number; out: string[]; err: string[] },
  label: string,
): void {
  expect(result.code, `${label} must exit 2: err=${JSON.stringify(result.err)}`).toBe(2);
  expect(result.out, `${label} must print nothing on stdout`).toEqual([]);
  expect(result.err[0], `${label} must print ERROR first`).toStartWith("ERROR:");
  expect(
    result.err.some((line) => line.startsWith("Usage:")),
    `${label} must print Usage: ${JSON.stringify(result.err)}`,
  ).toBe(true);
}

function errorOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function git(cwd: string, args: string[]): void {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[name];
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr)}`);
  }
}

describe("#853 doctor CliIO.env isolation", () => {
  test("omitted PATH does not fall back to ambient process.env.PATH for doctor probes", async () => {
    const root = makeTemp("853-path");
    const xdg = join(root, "xdg");
    const cfg = join(root, "cfg");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const configPath = join(root, "opencode.json");
    const pluginPath = join(root, "no-plugin.js");

    const omitted = collectDoctorInfo({
      env: { XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: cfg, HOME: root },
      configPath,
      projectDir: root,
      pluginPath,
    });
    expect(omitted.gitProbe, "omitted PATH must not resolve ambient git").toEqual({ status: "not_found" });
    expect(omitted.git).toBe("not found");

    const empty = collectDoctorInfo({
      env: { PATH: "", XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: cfg, HOME: root },
      configPath,
      projectDir: root,
      pluginPath,
    });
    expect(empty.gitProbe).toEqual({ status: "not_found" });

    // main doctor seam: isolated env without PATH prints `git: not found`, exit 0.
    const cap = captureIO({
      env: { XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: cfg, HOME: root },
      configPath,
      projectDir: root,
      pluginPath,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line.startsWith("git: "))).toBe(true);
    expect(cap.out.find((line) => line.startsWith("git: "))).toBe("git: not found");
  });

  test("explicit empty XDG_DATA_HOME ignores ambient process.env.XDG_DATA_HOME and follows injected HOME", () => {
    const root = makeTemp("853-xdg");
    const ambientXdg = join(root, "ambient-xdg");
    const injectedXdg = join(root, "injected-xdg");
    const home = join(root, "home");
    mkdirSync(ambientXdg, { recursive: true });
    mkdirSync(injectedXdg, { recursive: true });
    mkdirSync(home, { recursive: true });
    const previousXdg = process.env["XDG_DATA_HOME"];
    const previousHome = process.env["HOME"];
    process.env["XDG_DATA_HOME"] = ambientXdg;
    process.env["HOME"] = home;
    try {
      const emptyInfo = collectDoctorInfo({
        env: { PATH: "", XDG_DATA_HOME: "", HOME: home },
        configPath: join(root, "opencode.json"),
        projectDir: root,
        pluginPath: join(root, "no-plugin.js"),
        probeVersion: () => ({ status: "not_found" }),
      });
      expect(emptyInfo.storePath).toBeDefined();
      expect(emptyInfo.storePath?.startsWith(ambientXdg)).toBe(false);
      // #990: the default fallback ~/.local/share follows injected env.HOME,
      // never the ambient host user's real home.
      expect(emptyInfo.storePath).toBe(storeRootPath({ xdgDataHome: join(home, ".local", "share") }));

      // Positive control: an explicit non-empty injected XDG is honored.
      const injectedInfo = collectDoctorInfo({
        env: { PATH: "", XDG_DATA_HOME: injectedXdg, HOME: home },
        configPath: join(root, "opencode.json"),
        projectDir: root,
        pluginPath: join(root, "no-plugin.js"),
        probeVersion: () => ({ status: "not_found" }),
      });
      expect(injectedInfo.storePath).toBe(storeRootPath({ xdgDataHome: injectedXdg }));
      expect(injectedInfo.storeWritable).toBe(true);
    } finally {
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
      if (previousHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previousHome;
    }
  });
});

describe("#854 wake/kill/land static member-name validation", () => {
  test("statically malformed member names exit 2 ERROR+Usage with no store mutation", async () => {
    const fx = makeRealRun("854-static");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const membersPath = join(fx.handle.runDir, "members.json");
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");

    const invalidCases: Array<[string, string[]]> = [
      ["wake @", ["wake", fx.handle.runId, "@"]],
      ["wake @@", ["wake", fx.handle.runId, "@@"]],
      ["wake Bad Name", ["wake", fx.handle.runId, "Bad Name"]],
      ["kill @", ["kill", fx.handle.runId, "@"]],
      ["kill Bad Name", ["kill", fx.handle.runId, "Bad Name"]],
      ["land @@", ["land", fx.handle.runId, "@@"]],
      ["land Bad Name", ["land", fx.handle.runId, "Bad Name"]],
    ];
    for (const [label, argv] of invalidCases) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main([...argv, "--project", fx.project], cap.io);
      expectUsageError({ code, out: cap.out, err: cap.err }, label);
      expect(readFileSync(boardPath, "utf8"), `${label} must not mutate board`).toBe(boardBefore);
      expect(readFileSync(membersPath, "utf8"), `${label} must not mutate members`).toBe(membersBefore);
    }
  });

  test("positive controls: valid wake/kill/land and coordinator aliases keep runtime exit codes", async () => {
    const fx = makeRealRun("854-controls");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "bob", role: "worker" }, { xdgDataHome: fx.xdg });

    const wake = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["wake", fx.handle.runId, "alice", "--project", fx.project], wake.io)).toBe(0);
    expect(wake.out).toEqual(["#1 coordinator: @alice wake"]);

    const land = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["land", fx.handle.runId, "alice", "--project", fx.project], land.io)).toBe(0);
    expect(land.out).toEqual(["marked alice landed (commitsAhead=0)"]);

    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.handle.runId, "bob", "--project", fx.project], kill.io)).toBe(4);
    expect(kill.out[0]).toContain("flagged bob killed");

    // #704/#702 aliases stay runtime exit 1 (not static exit 2).
    for (const argv of [
      ["wake", fx.handle.runId, "Coordinator", "--project", fx.project],
      ["wake", fx.handle.runId, "@coordinator", "--project", fx.project],
      ["kill", fx.handle.runId, "Coordinator", "--project", fx.project],
      ["kill", fx.handle.runId, "@coordinator", "--project", fx.project],
    ]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(argv, cap.io);
      expect(code, `${argv.join(" ")} must stay exit 1: err=${JSON.stringify(cap.err)}`).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n").toLowerCase()).toContain("coordinator");
      expect(cap.err.some((line) => line.startsWith("Usage:"))).toBe(false);
    }
  });
});

describe("#855 runKill canonical member resolution and fail-closed seam", () => {
  function killSeam(options: {
    getMember: (runDir: string, name: string) => unknown;
    landed?: boolean;
    commitsAhead?: number;
  }): { core: CoreSeam; calls: { land: string[]; mark: string[] } } {
    const calls = { land: [] as string[], mark: [] as string[] };
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: (runDir, name) => options.getMember(runDir, name),
      landMemberWorkspace: (_runDir, name) => {
        calls.land.push(name);
        return { landed: options.landed ?? true, commitsAhead: options.commitsAhead ?? 0 };
      },
      markMemberKilled: (_runDir, name) => {
        calls.mark.push(name);
        return { name, state: "killed" };
      },
    };
    return { core, calls };
  }

  test("real core aliases echo canonical name for flagged and already-killed output", async () => {
    const fx = makeRealRun("855-canonical");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });

    const first = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["kill", fx.handle.runId, " @Alice ", "--force"], first.io);
    expect(code, `err=${JSON.stringify(first.err)}`).toBe(4);
    expect(first.out).toHaveLength(1);
    expect(first.out[0]).toStartWith("flagged alice killed");
    expect(first.out[0]).not.toContain("@Alice");
    expect(first.err).toEqual([]);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).state).toBe("killed");

    const again = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.handle.runId, "@Alice"], again.io)).toBe(0);
    expect(again.out).toEqual(["already killed alice"]);
  });

  test("seam: null/missing/blank or non-normalized coordinator records fail closed with no land/mark", async () => {
    const fx = makeRealRun("855-seam");
    const missingCases: Array<[string, unknown]> = [
      ["null", null],
      ["missing", {}],
      ["blank name", { name: "   ", state: "waiting" }],
      ["upper coordinator", { name: "COORDINATOR", state: "waiting" }],
      ["padded coordinator", { name: " @Coordinator ", state: "waiting" }],
    ];
    for (const [label, record] of missingCases) {
      const seam = killSeam({ getMember: () => record });
      const cap = captureIO({ core: seam.core, projectDir: fx.project });
      const code = await main(["kill", "run-1", label === "null" ? "ghost" : "@COORDINATOR"], cap.io);
      expect(code, `${label} must fail closed exit 1`).toBe(1);
      expect(cap.out, `${label} must print nothing`).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n").toLowerCase(), `${label} error must explain refusal`).toMatch(
        /coordinator|no member record/,
      );
      expect(seam.calls.land, `${label} must not call land`).toEqual([]);
      expect(seam.calls.mark, `${label} must not mark killed`).toEqual([]);
    }
  });

  test("seam positive control: non-normalized record name is canonicalized for land/mark/output", async () => {
    const fx = makeRealRun("855-seam-control");
    const seam = killSeam({ getMember: () => ({ name: " @Alice ", state: "waiting" }) });
    const cap = captureIO({ core: seam.core, projectDir: fx.project });
    const code = await main(["kill", "run-1", "@ALICE"], cap.io);
    expect(code, `err=${JSON.stringify(cap.err)}`).toBe(4);
    expect(seam.calls.land).toEqual(["alice"]);
    expect(seam.calls.mark).toEqual(["alice"]);
    expect(cap.out[0]).toStartWith("flagged alice killed");
  });
});

describe("#856 single members.json snapshot for board --member and monitor", () => {
  const member = {
    name: "alice",
    role: "worker",
    state: "waiting",
    mentionsOnly: true,
    channels: ["ops"],
    lastReadSeq: 0,
  };
  const boardMessages = [
    { seq: 1, from: "coordinator", text: "@alice hello", mentions: ["alice"], channel: "main", channels: [] },
  ];

  test("board --member prefers one loadMembers call and derives channels from that snapshot", async () => {
    const fx = makeRealRun("856-board");
    let listCalls = 0;
    let loadCalls = 0;
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => boardMessages,
      resolveRunDir: () => fx.handle.runDir,
      listMembers: () => {
        listCalls += 1;
        return [member];
      },
      loadMembers: () => {
        loadCalls += 1;
        return {
          version: 1,
          members: [member],
          channels: [
            { name: "main", archived: false },
            { name: "ops", archived: false },
          ],
        };
      },
    };
    const cap = captureIO({ core, projectDir: fx.project });
    expect(await main(["board", "r1", "--member", "alice"], cap.io)).toBe(0);
    expect(cap.out).toEqual(["#1 coordinator: @alice hello"]);
    expect(listCalls, "listMembers must not be consulted when loadMembers exists").toBe(0);
    expect(loadCalls, "loadMembers must be called once").toBe(1);
  });

  test("monitor prefers one loadMembers call, forwards channels, and fallback keeps legacy listMembers", async () => {
    let listCalls = 0;
    let loadCalls = 0;
    let stallInput: unknown;
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => boardMessages,
      resolveRunDir: () => "/fake/run",
      listMembers: () => {
        listCalls += 1;
        return [member];
      },
      loadMembers: () => {
        loadCalls += 1;
        return {
          version: 1,
          members: [member],
          channels: [
            { name: "main", archived: false },
            { name: "ops", archived: true },
          ],
        };
      },
      detectStall: (input) => {
        stallInput = input;
        return { stalled: false, citeSeqs: [], sinceSeq: null, summary: "ok" };
      },
    };
    const cap = captureIO({ core, projectDir: "." });
    expect(await main(["monitor", "r1"], cap.io)).toBe(0);
    expect(cap.out).toEqual(["stall: none"]);
    expect(listCalls, "listMembers must not be consulted when loadMembers exists").toBe(0);
    expect(loadCalls).toBe(1);
    expect(stallInput).toMatchObject({
      channels: [
        { name: "main", archived: false },
        { name: "ops", archived: true },
      ],
    });

    // Legacy fake lacking loadMembers still works via listMembers.
    let legacyListCalls = 0;
    let legacyStallInput: unknown;
    const legacy: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => boardMessages,
      resolveRunDir: () => "/fake/run",
      listMembers: () => {
        legacyListCalls += 1;
        return [member];
      },
      detectStall: (input) => {
        legacyStallInput = input;
        return { stalled: false, citeSeqs: [], sinceSeq: null, summary: "ok" };
      },
    };
    const legacyCap = captureIO({ core: legacy, projectDir: "." });
    expect(await main(["monitor", "r1"], legacyCap.io)).toBe(0);
    expect(legacyListCalls).toBe(1);
    expect((legacyStallInput as { channels?: unknown }).channels).toBeUndefined();
  });
});

describe("#857 narrator/narrator-N board authors refused", () => {
  test("CLI post and core appendBoardMessage refuse narrator authors; ordinary authors still post", async () => {
    const fx = makeRealRun("857-narrator");
    addMember(fx.handle.runDir, { name: "narrator", role: "narrator" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "narrator-1", role: "narrator" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const before = readFileSync(boardPath, "utf8");

    for (const author of ["narrator", "narrator-1"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["post", fx.handle.runId, author, "probe from narrator", "--project", fx.project],
        cap.io,
      );
      expect(code, `post ${author} must exit 1`).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n")).toContain(author);
      expect(cap.err.join("\n").toLowerCase()).toContain("files-only");
      expect(readFileSync(boardPath, "utf8"), `post ${author} must not mutate board`).toBe(before);

      const error = errorOf(() =>
        appendBoardMessage(
          fx.handle.runDir,
          { from: author, text: "direct" },
          { xdgDataHome: fx.xdg },
        ),
      );
      expect(error, `core append ${author} must throw`).toBeInstanceOf(Error);
      expect(String(error)).toContain(author);
      expect(String(error).toLowerCase()).toContain("files-only");
      expect(readFileSync(boardPath, "utf8"), `core append ${author} must not mutate board`).toBe(before);
    }

    // Positive controls: coordinator and a registered worker still post.
    const coordinator = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", "hello", "--project", fx.project],
        coordinator.io,
      ),
    ).toBe(0);
    expect(coordinator.out).toEqual(["#1 coordinator: hello"]);

    const alice = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["post", fx.handle.runId, "alice", "hi", "--project", fx.project], alice.io),
    ).toBe(0);
    expect(alice.out).toEqual(["#2 alice: hi"]);
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => m.from)).toEqual([
      "coordinator",
      "alice",
    ]);
  });
});

describe("#858 CLI land refuses coordinator and echoes canonical member name", () => {
  test("land coordinator aliases exit 1 ERROR with no members.json mutation", async () => {
    const fx = makeRealRun("858-coord");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    const workspaceBefore = JSON.stringify(
      getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg }).workspace,
    );

    for (const alias of ["coordinator", "Coordinator", "@Coordinator", "@@coordinator"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["land", fx.handle.runId, alias, "--project", fx.project], cap.io);
      expect(code, `land ${alias} must exit 1: err=${JSON.stringify(cap.err)}`).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
      expect(cap.err.join("\n").toLowerCase()).toContain("coordinator");
      expect(readFileSync(membersPath, "utf8"), `land ${alias} must not mutate members.json`).toBe(
        before,
      );
      expect(
        JSON.stringify(getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg }).workspace),
      ).toBe(workspaceBefore);
    }
  });

  test("land aliases echo canonical name; regular member still lands; unknown still exit 1", async () => {
    const fx = makeRealRun("858-canonical");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["land", fx.handle.runId, " @Alice ", "--project", fx.project], cap.io);
    expect(code, `err=${JSON.stringify(cap.err)}`).toBe(0);
    expect(cap.err).toEqual([]);
    expect(cap.out).toEqual(["marked alice landed (commitsAhead=0)"]);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).workspace.landed).toBe(true);

    const ghost = captureIO({ env: fx.env, projectDir: fx.project });
    const ghostCode = await main(["land", fx.handle.runId, "ghost", "--project", fx.project], ghost.io);
    expect(ghostCode).toBe(1);
    expect(ghost.out).toEqual([]);
    expect(ghost.err[0]).toStartWith("ERROR:");
    expect(ghost.err.join("\n")).toContain("ghost");
  });

  test("seam: null or non-normalized coordinator getMember records fail closed without markWorkspaceLanded", async () => {
    const marked: string[] = [];
    const makeCore = (record: unknown): CoreSeam => ({
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: () => record,
      markWorkspaceLanded: (_runDir, name) => {
        marked.push(name);
        return { mode: "inherit", landed: true };
      },
    });
    for (const record of [null, { name: "COORDINATOR", state: "waiting" }]) {
      const cap = captureIO({ core: makeCore(record), projectDir: "." });
      const code = await main(["land", "run-1", "@COORDINATOR"], cap.io);
      expect(code).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err[0]).toStartWith("ERROR:");
    }
    expect(marked).toEqual([]);
  });
});

describe("#859 CLI kill dirty commitsAhead=0 hint", () => {
  test("dirty workspace hint recommends commit/discard or --force, never land", async () => {
    const root = makeTemp("859-dirty");
    const xdg = join(root, "xdg");
    const project = join(root, "proj");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(project, { recursive: true });
    git(project, ["init", "-q"]);
    writeFileSync(join(project, "a.txt"), "base\n");
    git(project, ["add", "a.txt"]);
    git(project, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "init"]);
    const handle = createRun(project, { goal: "859", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alice", role: "worker", workspace: { mode: "inherit" } }, { xdgDataHome: xdg });
    writeFileSync(join(project, "dirty.txt"), "uncommitted\n");
    const env: Record<string, string | undefined> = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };

    const run1 = async (argv: string[]) => {
      const cap = captureIO({ env, projectDir: project });
      const code = await main([...argv, "--project", project], cap.io);
      return { code, out: cap.out, err: cap.err };
    };

    const kill1 = await run1(["kill", handle.runId, "alice"]);
    expect(kill1.code).toBe(1);
    expect(kill1.out).toEqual([]);
    const kill1Err = kill1.err[0] ?? "";
    expect(kill1Err).toContain("ERROR:");
    expect(kill1Err).toContain("commitsAhead=0");
    expect(kill1Err.toLowerCase()).toMatch(/uncommitted|dirty/);
    expect(kill1Err.toLowerCase()).not.toContain("land its workspace first");
    expect(kill1Err.toLowerCase()).toMatch(/commit|clean|discard/);
    expect(kill1Err).toContain("--force");

    // land still exits 0 but cannot clear the veto; the hint no longer loops.
    const land = await run1(["land", handle.runId, "alice"]);
    expect(land.code).toBe(0);
    const kill2 = await run1(["kill", handle.runId, "alice"]);
    expect(kill2.code).toBe(1);
    expect((kill2.err[0] ?? "").toLowerCase()).not.toContain("land its workspace first");
    expect(getMember(handle.runDir, "alice", { xdgDataHome: xdg }).state).toBe("waiting");

    // Positive control: following the hint (clean the tree) clears the veto.
    rmSync(join(project, "dirty.txt"), { force: true });
    const kill3 = await run1(["kill", handle.runId, "alice"]);
    expect(kill3.code, `err=${JSON.stringify(kill3.err)}`).toBe(4);
    expect(kill3.out[0]).toContain("flagged alice killed");
  });

  test("positive control: commitsAhead>0 refusal still recommends landing the workspace first", async () => {
    const seam: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      resolveRunDir: () => "/fake/run",
      loadRun: () => ({}),
      getMember: () => ({ name: "alice", state: "waiting" }),
      landMemberWorkspace: () => ({ landed: false, commitsAhead: 2 }),
      markMemberKilled: () => ({ name: "alice", state: "killed" }),
    };
    const cap = captureIO({ core: seam, projectDir: "." });
    const code = await main(["kill", "run-1", "alice"], cap.io);
    expect(code).toBe(1);
    expect(cap.err[0]).toContain("commitsAhead=2");
    expect(cap.err[0]).toContain("land its workspace first");
    expect(cap.err[0]).toContain("--force");
  });
});

describe("#861 doctorLines baseline rejects prerelease/build suffix", () => {
  const base = (patch: Partial<DoctorInfo> = {}): DoctorInfo => ({
    opencode: "opencode v2.6.7",
    bun: "1.4.4",
    node: "v26.15.1",
    configPath: "/x/opencode.json",
    configFound: true,
    configError: null,
    experimental: { todo: true, subagentDepth: 2 },
    ...patch,
  });

  test("prerelease and build metadata sharing 2.6.7 triple warn; exact baseline stays clean", async () => {
    for (const version of ["opencode v2.6.7-rc.1", "opencode v2.6.7+meta.1"]) {
      const lines = doctorLines(
        base({ opencode: version, opencodeProbe: { status: "ok", version } }),
      );
      const warn = lines.find((line) => line.startsWith("WARN: opencode version"));
      expect(warn, `${version} must warn: ${JSON.stringify(lines)}`).toBeDefined();
      expect(warn).toContain(version);
      expect(warn).toContain("v2.6.7 baseline");
    }
    const probeLess = doctorLines(base({ opencode: "opencode v2.6.7-rc.1" }));
    expect(probeLess.some((line) => line.startsWith("WARN: opencode version"))).toBe(true);

    const clean = doctorLines(base());
    expect(clean.some((line) => line.startsWith("WARN: opencode version"))).toBe(false);
    const cleanPlain = doctorLines(base({ opencode: "2.6.7" }));
    expect(cleanPlain.some((line) => line.startsWith("WARN: opencode version"))).toBe(false);
    const other = doctorLines(base({ opencode: "opencode v2.6.8" }));
    expect(other.some((line) => line.startsWith("WARN: opencode version"))).toBe(true);

    const fx = makeRealRun("861-main");
    const cap = captureIO({
      env: { PATH: "", HOME: fx.home, XDG_DATA_HOME: fx.xdg, XDG_CONFIG_HOME: fx.cfg },
      configPath: join(fx.root, "opencode.json"),
      projectDir: fx.project,
      pluginPath: join(fx.root, "no-plugin.js"),
      probeVersion: (command) =>
        command === "git"
          ? "git version 2.56.1"
          : "opencode v2.6.7-rc.1",
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line.startsWith("WARN: opencode version"))).toBe(true);
  });
});

describe("#862 HELP_LINES and tier spec error formatting", () => {
  test("HELP_LINES documents reserved inherit tier, monitor/kill/land -- parsers, and spec error has no stray prefix", async () => {
    const tiersLine = HELP_LINES.find((line) => line.trimStart().startsWith("tiers <runId>"));
    expect(tiersLine, "HELP_LINES tiers line missing").toBeDefined();
    expect(tiersLine).toContain("[a-z][a-z0-9_-]{0,31}");
    expect(tiersLine?.toLowerCase()).toContain("inherit");
    expect(tiersLine?.toLowerCase()).toMatch(/reserved|reject/);

    const flagsLine = HELP_LINES.find((line) => line.startsWith("Flags:"));
    expect(flagsLine, "HELP_LINES flags line missing").toBeDefined();
    expect(flagsLine).toContain("monitor");
    expect(flagsLine).toContain("kill");
    expect(flagsLine).toContain("land");
    expect(flagsLine).toContain("parsers still apply");

    expect(parseTierModelSpec("")).toEqual({
      ok: false,
      error: "tier model spec must be provider/model[#variant] (no whitespace)",
    });
    expect(parseTierModelSpec("a/b c")).toEqual({
      ok: false,
      error: "tier model spec must be provider/model[#variant] (no whitespace)",
    });
    expect(parseTierModelSpec("magpie/group/muse-ember#high")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" },
    });

    const fx = makeRealRun("862-behavior");
    const monitor = captureIO({ env: fx.env, projectDir: fx.project });
    const monitorCode = await main(
      ["monitor", fx.handle.runId, "--", "--project", "p"],
      monitor.io,
    );
    expectUsageError({ code: monitorCode, out: monitor.out, err: monitor.err }, "monitor -- --project");
    expect(monitor.err[0]).toContain("unknown monitor argument: --project");

    const inherit = captureIO({ env: fx.env, projectDir: fx.project });
    const inheritCode = await main(
      ["tiers", fx.handle.runId, "inherit", "prov/model", "--project", fx.project],
      inherit.io,
    );
    expectUsageError({ code: inheritCode, out: inherit.out, err: inherit.err }, "tiers inherit");

    const set = captureIO({ env: fx.env, projectDir: fx.project });
    const setCode = await main(
      ["tiers", fx.handle.runId, "fast", "prov/model#high", "--project", fx.project],
      set.io,
    );
    expect(setCode, `err=${JSON.stringify(set.err)}`).toBe(0);
    expect(set.out).toEqual(["fast=prov/model#high"]);
  });
});
