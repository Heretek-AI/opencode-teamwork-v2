import { afterEach, describe, expect, test } from "bun:test";
import {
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
  HELP_LINES,
  USAGE,
  VERIFIED_OPENCODE_VERSION,
  doctorLines,
  main,
  type CliIO,
  type CoreSeam,
} from "../../src/cli/index.ts";
import {
  MAX_REGISTRY_STRING_BYTES,
  RunError,
  addMember,
  createRun,
  getMember,
  listMembers,
  loadRun,
  readBoard,
  setWorkflowTier,
} from "../../src/core/index.ts";

const PLUGIN_PATH = join(import.meta.dir, "../../src/plugin/index.ts");
const RAW_CONTROL = /[\u0000-\u001f\u007f]/;

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-cli-${label}-`));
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

function makeRealRun(label: string, goal = `goal ${label}`): RealRunFixture {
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
  const handle = createRun(project, { goal, xdgDataHome: xdg });
  return { root, xdg, cfg, project, home, env, handle };
}

function outputValue(lines: readonly string[], prefix: string): string {
  const line = lines.find((l) => l.startsWith(prefix));
  if (line === undefined) {
    throw new Error(`missing output line prefix ${JSON.stringify(prefix)} in ${JSON.stringify(lines)}`);
  }
  return line.slice(prefix.length).trim();
}

function expectUsageError(
  result: { code: number; out: readonly string[]; err: readonly string[] },
  label: string,
): void {
  expect(result.code, label).toBe(2);
  expect(result.out, label).toEqual([]);
  expect(result.err[0], label).toStartWith("ERROR:");
  expect(
    result.err.some((l) => l.startsWith("Usage:")),
    `${label}: missing Usage line in ${JSON.stringify(result.err)}`,
  ).toBe(true);
}

function expectNoRawControlLines(lines: readonly string[], context: string): void {
  for (const line of lines) {
    expect(
      line,
      `${context}: raw control byte in ${JSON.stringify(line)}`,
    ).not.toMatch(RAW_CONTROL);
  }
}

function commandAwareProbe(
  opencodeVersion: string,
): (command: string) => string {
  return (command: string) =>
    command === "git" ? "git version 2.56.1" : `opencode v${opencodeVersion}`;
}

const baselineProbe = commandAwareProbe(VERIFIED_OPENCODE_VERSION);

describe("#549 CLI docs: USAGE/HELP/README/coordinator describe --project and post/wake/add", () => {
  test("#549 USAGE and HELP_LINES first line document [--project <dir>] for run create/board/post/wake/add", () => {
    expect(HELP_LINES[0]).toBe(USAGE);
    for (const command of ["run create", "board", "post", "wake", "add"]) {
      const marker = `|${command} `;
      const start = USAGE.indexOf(marker);
      expect(start, `USAGE missing command segment for ${command}`).toBeGreaterThanOrEqual(0);
      const segmentRest = USAGE.slice(start + 1);
      const end = segmentRest.indexOf("|");
      const segment = end === -1 ? segmentRest : segmentRest.slice(0, end);
      expect(segment, `USAGE segment for ${command} missing --project: ${segment}`).toContain(
        "[--project <dir>]",
      );
    }
    for (const prefix of ["  run create ", "  board ", "  post ", "  wake ", "  add "]) {
      const line = HELP_LINES.find((l) => l.startsWith(prefix));
      expect(line, `HELP_LINES missing ${prefix.trim()}`).toBeDefined();
      expect(line).toContain("[--project <dir>]");
    }
  });

  test("#549 README CLI row and coordinator CLI section document post/wake/add with --project", () => {
    const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
    const cliRow = readme
      .split("\n")
      .find((line) => line.trimStart().startsWith("| `src/cli/index.ts` |"));
    expect(cliRow, "README CLI row missing").toBeDefined();
    const row = cliRow as string;
    for (const cmd of ["doctor", "status", "run create", "board", "post", "wake", "add", "monitor", "kill", "tiers"]) {
      expect(row, `README CLI row missing ${cmd}`).toContain(cmd);
    }

    const coordinator = readFileSync(
      join(import.meta.dir, "../../agents/coordinator.md"),
      "utf8",
    );
    const cliStart = coordinator.indexOf("## CLI");
    expect(cliStart).toBeGreaterThanOrEqual(0);
    const hardRulesStart = coordinator.indexOf("## Hard rules", cliStart);
    expect(hardRulesStart).toBeGreaterThan(cliStart);
    const cliSection = coordinator.slice(cliStart, hardRulesStart);
    for (const verb of ["post", "wake", "add"]) {
      const match = new RegExp(`\\b${verb}\\b`).exec(cliSection);
      expect(
        match,
        `coordinator CLI section must document the '${verb}' verb`,
      ).not.toBeNull();
      const at = match?.index ?? 0;
      const context = cliSection.slice(at, at + 400);
      expect(
        context,
        `coordinator CLI documentation for ${verb} must mention --project`,
      ).toContain("--project");
    }
  });
});

describe("#545 tiers/add --model reject malformed model refs as usage errors", () => {
  const invalidModelSpecs = (): string[] => [
    "prov/model\u0001",
    "pr\u0001ov/model",
    "prov/model#va\u0001r",
    "prov/model\u007f",
    `prov/${"x".repeat(MAX_REGISTRY_STRING_BYTES + 76)}`,
    `${"p".repeat(MAX_REGISTRY_STRING_BYTES + 1)}/model`,
    `prov/model#${"v".repeat(MAX_REGISTRY_STRING_BYTES + 1)}`,
    `prov/${"é".repeat(513)}`,
  ];

  test("#545 tiers rejects control-char and >1024-byte model specs with exit 2 + Usage and no run.json mutation", async () => {
    const fx = makeRealRun("545-tiers");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    for (const spec of invalidModelSpecs()) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["tiers", fx.handle.runId, "t1", spec, "--project", fx.project],
        cap.io,
      );
      expectUsageError({ code, out: cap.out, err: cap.err }, `tiers spec ${JSON.stringify(spec)}`);
    }
    expect(readFileSync(runJsonPath, "utf8")).toBe(before);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();
  });

  test("#545 add --model rejects control-char and >1024-byte model specs with exit 2 + Usage and no mutation", async () => {
    const fx = makeRealRun("545-add");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const membersPath = join(fx.handle.runDir, "members.json");
    const runBefore = readFileSync(runJsonPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");

    let index = 0;
    for (const spec of invalidModelSpecs()) {
      const member = `bad-${index}`;
      index += 1;
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["add", fx.handle.runId, member, "--model", spec, "--project", fx.project],
        cap.io,
      );
      expectUsageError(
        { code, out: cap.out, err: cap.err },
        `add --model spec ${JSON.stringify(spec)}`,
      );
    }
    expect(readFileSync(runJsonPath, "utf8")).toBe(runBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
    ]);
  });

  test("#545 positive control: valid model specs still set tiers (exit 0) and add unbound members (exit 4)", async () => {
    const fx = makeRealRun("545-ok");

    const tiers = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["tiers", fx.handle.runId, "t1", "prov/model", "--project", fx.project],
        tiers.io,
      ),
    ).toBe(0);
    expect(tiers.out).toEqual(["t1=prov/model"]);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers?.["t1"]).toEqual({
      id: "model",
      providerID: "prov",
    });

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["add", fx.handle.runId, "m1", "--model", "prov/model#high", "--project", fx.project],
        add.io,
      ),
    ).toBe(4);
    expect(add.out[0]).toContain("added-unbound m1");
    expect(getMember(fx.handle.runDir, "m1", { xdgDataHome: fx.xdg }).model).toEqual({
      id: "model",
      providerID: "prov",
      variant: "high",
    });
  });
});

describe("#544 add invalid member name/role is a CLI usage error", () => {
  test("#544 add rejects invalid names and roles with exit 2 + Usage and no registry mutation", async () => {
    const fx = makeRealRun("544");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    const invalidNames = [
      "Bad_Name",
      "a".repeat(25),
      "bad\u0001name",
      "bad\nname",
    ];
    for (let i = 0; i < invalidNames.length; i += 1) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["add", fx.handle.runId, invalidNames[i] as string, "--project", fx.project],
        cap.io,
      );
      expectUsageError({ code, out: cap.out, err: cap.err }, `name ${JSON.stringify(invalidNames[i])}`);
    }

    const invalidRoles = [
      "BadRole",
      "Bad_Role",
      "r".repeat(33),
      "bad\u0001role",
      "1role",
    ];
    for (let i = 0; i < invalidRoles.length; i += 1) {
      const member = `good-${i}`;
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["add", fx.handle.runId, member, "--role", invalidRoles[i] as string, "--project", fx.project],
        cap.io,
      );
      expectUsageError({ code, out: cap.out, err: cap.err }, `role ${JSON.stringify(invalidRoles[i])}`);
    }

    expect(readFileSync(membersPath, "utf8")).toBe(before);
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
    ]);
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);
  });

  test("#544 positive control: valid name and role still register unbound with exit 4", async () => {
    const fx = makeRealRun("544-ok");
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["add", fx.handle.runId, "alice-2", "--role", "qa-a", "--project", fx.project],
        cap.io,
      ),
    ).toBe(4);
    expect(cap.err).toEqual([]);
    expect(cap.out[0]).toContain("added-unbound alice-2");
    const member = getMember(fx.handle.runDir, "alice-2", { xdgDataHome: fx.xdg });
    expect(member.role).toBe("qa-a");
    expect(member.state).toBe("waiting");
    expect(member.sessionID).toBeNull();
  });
});

describe("#543 add/wake reject flag-like next tokens as missing values", () => {
  test("#543 add rejects flag-like values for --brief/--role/--workspace/--model and mutates nothing", async () => {
    const fx = makeRealRun("543-add");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    const cases: Array<{ member: string; args: string[] }> = [
      { member: "carol", args: ["--brief", "--workspace"] },
      { member: "carol2", args: ["--brief", "--bogus"] },
      { member: "carol3", args: ["--role", "--workspace"] },
      { member: "carol4", args: ["--workspace", "--role"] },
      { member: "carol5", args: ["--model", "--x/y"] },
      { member: "carol6", args: ["--brief", "-h"] },
    ];
    for (const c of cases) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["add", fx.handle.runId, c.member, ...c.args, "--project", fx.project],
        cap.io,
      );
      expectUsageError(
        { code, out: cap.out, err: cap.err },
        `add ${c.member} ${c.args.join(" ")}`,
      );
    }

    expect(readFileSync(membersPath, "utf8")).toBe(before);
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
    ]);
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);
  });

  test("#543 wake --text rejects flag-like next tokens with exit 2 + Usage and posts no board message", async () => {
    const fx = makeRealRun("543-wake");
    addMember(fx.handle.runDir, { name: "carol", role: "worker" }, { xdgDataHome: fx.xdg });

    for (const badText of ["--force", "--bogus", "-h"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["wake", fx.handle.runId, "carol", "--text", badText, "--project", fx.project],
        cap.io,
      );
      expectUsageError({ code, out: cap.out, err: cap.err }, `wake --text ${badText}`);
    }
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);
  });

  test("#543 positive control: quoted and inline --brief/--text values still work", async () => {
    const fx = makeRealRun("543-ok");
    addMember(fx.handle.runDir, { name: "carol", role: "worker" }, { xdgDataHome: fx.xdg });

    const wake = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["wake", fx.handle.runId, "carol", "--text", "do the thing", "--project", fx.project],
        wake.io,
      ),
    ).toBe(0);
    expect(wake.out).toEqual(["#1 coordinator: @carol do the thing"]);

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["add", fx.handle.runId, "dave", "--brief", "do the thing", "--project", fx.project],
        add.io,
      ),
    ).toBe(4);
    expect(add.out[0]).toContain("added-unbound dave");
    expect(getMember(fx.handle.runDir, "dave", { xdgDataHome: fx.xdg }).state).toBe("waiting");

    const inlineAdd = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        [
          "add",
          fx.handle.runId,
          "erin",
          "--brief=inline brief",
          "--role=verifier",
          "--workspace=branch",
          "--model=prov/model",
          "--project",
          fx.project,
        ],
        inlineAdd.io,
      ),
    ).toBe(4);
    const erin = getMember(fx.handle.runDir, "erin", { xdgDataHome: fx.xdg });
    expect(erin.role).toBe("verifier");
    expect(erin.workspace.mode).toBe("branch");
    expect(erin.model).toEqual({ id: "model", providerID: "prov" });

    const inlineWake = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["wake", fx.handle.runId, "carol", "--text=inline ping", "--project", fx.project],
        inlineWake.io,
      ),
    ).toBe(0);
    expect(inlineWake.out).toEqual(["#4 coordinator: @carol inline ping"]);

    expect(
      readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => `${m.from}: ${m.text}`),
    ).toEqual([
      "coordinator: @carol do the thing",
      "coordinator: @dave do the thing",
      "coordinator: @erin inline brief",
      "coordinator: @carol inline ping",
    ]);
  });
});

describe("#539 -- end-of-options terminator for --project and free text", () => {
  test("#539 run create honors --: flags before -- work, later --project tokens are literal goal text", async () => {
    const fx = makeRealRun("539-create");
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(
      [
        "run",
        "create",
        "Fix",
        "--project",
        fx.project,
        "--",
        "--project",
        "handling",
        "docs",
      ],
      cap.io,
    );
    expect(code, `stderr=${JSON.stringify(cap.err)}`).toBe(0);
    const runId = outputValue(cap.out, "runId: ");
    expect(runId).toMatch(/^[a-z0-9-]{1,40}$/);
    const runDir = outputValue(cap.out, "path: ");
    expect(loadRun(runDir, { xdgDataHome: fx.xdg }).goal).toBe("Fix --project handling docs");
  });

  test("#539 post honors --: literal --project tokens after -- stay in text and terminator is stripped", async () => {
    const fx = makeRealRun("539-post");
    const first = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        [
          "post",
          fx.handle.runId,
          "coordinator",
          "see",
          "--",
          "--project",
          fx.project,
          "now",
        ],
        first.io,
      ),
    ).toBe(0);
    expect(first.out).toEqual([`#1 coordinator: see --project ${fx.project} now`]);

    const second = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        [
          "post",
          fx.handle.runId,
          "coordinator",
          "hello",
          "--project",
          fx.project,
          "--",
          "--project",
          "literal",
        ],
        second.io,
      ),
    ).toBe(0);
    expect(second.out).toEqual(["#2 coordinator: hello --project literal"]);

    expect(
      readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => m.text),
    ).toEqual([
      `see --project ${fx.project} now`,
      "hello --project literal",
    ]);
  });

  test("#539 quoted wake --text and add --brief preserve embedded --project tokens", async () => {
    const fx = makeRealRun("539-quoted");
    addMember(fx.handle.runDir, { name: "carol", role: "worker" }, { xdgDataHome: fx.xdg });

    const wake = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        [
          "wake",
          fx.handle.runId,
          "carol",
          "--text",
          "see --project docs",
          "--project",
          fx.project,
        ],
        wake.io,
      ),
    ).toBe(0);
    expect(wake.out).toEqual(["#1 coordinator: @carol see --project docs"]);

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        [
          "add",
          fx.handle.runId,
          "dave",
          "--brief",
          "see --project docs",
          "--project",
          fx.project,
        ],
        add.io,
      ),
    ).toBe(4);
    expect(add.out[0]).toContain("added-unbound dave");
    expect(
      readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => `${m.from}: ${m.text}`),
    ).toEqual(["coordinator: @carol see --project docs", "coordinator: @dave see --project docs"]);
  });

  test("#539 HELP_LINES documents the -- terminator; existing flag-at-end form still works", async () => {
    const mentionsTerminator = HELP_LINES.some(
      (line) =>
        line.includes("--") &&
        /(?:^|[^a-z])(?:end[- ]of[- ]options|end(?:s|ing)? (?:option|flag|parsing)|termina[t](?:e|es|ing|or)?|stops?|option parsing|literal free text)(?:[^a-z]|$)/i.test(
          line,
        ),
    );
    expect(
      mentionsTerminator,
      "HELP_LINES must document that -- ends option parsing",
    ).toBe(true);

    const fx = makeRealRun("539-control");
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["run", "create", "goal", "--project", fx.project], cap.io),
    ).toBe(0);
    const runDir = outputValue(cap.out, "path: ");
    expect(loadRun(runDir, { xdgDataHome: fx.xdg }).goal).toBe("goal");
  });
});

describe("#542 line-oriented CLI outputs escape CR/LF/control bytes", () => {
  test("#542 doctor escapes control bytes in config/search paths and emits no forged WARN line", async () => {
    const root = makeTemp("542-doctor");
    const weirdCfg = join(root, "cfg\n  WARN: FORGED\u001b[31m\u0001\u007f");
    const project = join(root, "proj");
    const xdg = join(root, "xdg");
    const home = join(root, "home");
    mkdirSync(weirdCfg, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      XDG_DATA_HOME: xdg,
      XDG_CONFIG_HOME: weirdCfg,
    };

    const cap = captureIO({ env, projectDir: project, probeVersion: baselineProbe });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expectNoRawControlLines(cap.out, "doctor");
    expect(cap.out.some((l) => l.trimStart().startsWith("WARN: FORGED"))).toBe(false);
    const configLine = cap.out.find((l) => l.startsWith("config: "));
    expect(configLine).toBeDefined();
    expect(configLine).toContain("FORGED");
  });

  test("#542 status escapes control bytes in persisted run title; forged member line is not standalone", async () => {
    const fx = makeRealRun("542-status");
    const title =
      "good\r\n  member forged state=killed role=worker workspace=inherit lastReadSeq=0\u001b[31m\u0001\u007f";
    // #542/#613/#872 seam: core now refuses control-char titles on read
    // (loadRun invalid_json), so a legacy/corrupt title reaches the CLI
    // through the listing seam to pin the status output escaping.
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      readBoard: () => [],
      listRunsDetailed: () => ({
        runs: [
          {
            runId: fx.handle.runId,
            createdAt: fx.handle.createdAt,
            title,
            messages: 0,
            runDir: fx.handle.runDir,
          },
        ],
        corrupt: [],
      }),
      boardLockStatus: () => ({
        state: "none",
        lockPath: join(fx.handle.runDir, "board.jsonl.lock"),
        ownerPid: null,
      }),
      listMembers: () => [
        {
          name: "coordinator",
          state: "waiting",
          role: "coordinator",
          workspace: { mode: "inherit" },
          lastReadSeq: 0,
        },
      ],
    };

    const cap = captureIO({ core });
    expect(await main(["status"], cap.io)).toBe(0);
    expectNoRawControlLines(cap.out, "status");
    const runLine = cap.out.find(
      (l) => l.startsWith(fx.handle.runId) && l.includes("title=good"),
    );
    expect(runLine).toBeDefined();
    expect(runLine).toContain("member forged");
    expect(cap.out.some((l) => l.trimStart().startsWith("member forged"))).toBe(false);
    expect(cap.out.filter((l) => l.startsWith("  member "))).toHaveLength(1);
    expect(cap.out.some((l) => l.startsWith("  member coordinator "))).toBe(true);
  });

  test("#542 status escapes control bytes in member subline fields", async () => {
    const runDir = makeTemp("542-member");
    writeFileSync(join(runDir, "board.jsonl"), "");
    const core: CoreSeam = {
      createRun: () => ({}),
      listRuns: () => [],
      listRunsDetailed: () => ({
        runs: [
          {
            runId: "run-542",
            createdAt: "2026-12-21T00:00:00.000Z",
            messages: 0,
            runDir,
          },
        ],
        corrupt: [],
      }),
      readBoard: () => [],
      boardLockStatus: () => ({ state: "none", lockPath: join(runDir, "board.jsonl.lock"), ownerPid: null }),
      listMembers: () => [
        {
          name: "evil\n  member forged",
          state: "working",
          role: "worker\u001b[31m",
          workspace: { mode: "inherit\n  member forged2" },
          lastReadSeq: 2,
        },
      ],
    };
    const cap = captureIO({ core });
    expect(await main(["status"], cap.io)).toBe(0);
    expectNoRawControlLines(cap.out, "status member lines");
    expect(cap.out.some((l) => l.trimStart().startsWith("member forged"))).toBe(false);
    expect(cap.out.filter((l) => l.startsWith("  member "))).toHaveLength(1);
  });

  test("#542 post and board escape control bytes; normal content is unchanged", async () => {
    const fx = makeRealRun("542-board");
    const hostile = "hello\n#99 coordinator: FORGED\r\u001b[31m\u0000\u0001\u007f";

    const post = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", hostile, "--project", fx.project],
        post.io,
      ),
    ).toBe(0);
    expectNoRawControlLines(post.out, "post");
    expect(post.out).toHaveLength(1);
    expect(post.out[0]).toStartWith("#1 coordinator: ");
    expect(post.out[0]).toContain("hello");
    expect(post.out[0]).toContain("#99 coordinator: FORGED");
    expect(post.out.some((l) => l.trimStart().startsWith("#99"))).toBe(false);

    const board = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["board", fx.handle.runId, "--project", fx.project], board.io)).toBe(0);
    expectNoRawControlLines(board.out, "board");
    expect(board.out).toHaveLength(1);
    expect(board.out[0]).toContain("hello");
    expect(board.out[0]).toContain("#99 coordinator: FORGED");

    const plainPost = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", "plain message", "--project", fx.project],
        plainPost.io,
      ),
    ).toBe(0);
    expect(plainPost.out).toEqual(["#2 coordinator: plain message"]);

    const boardPlain = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["board", fx.handle.runId, "--project", fx.project], boardPlain.io)).toBe(0);
    expectNoRawControlLines(boardPlain.out, "board plain");
    expect(boardPlain.out).toHaveLength(2);
    expect(boardPlain.out[1]).toBe("#2 coordinator: plain message");
  });
});

describe("#541 doctor surfaces a syntax-broken plugin candidate even when another candidate is valid", () => {
  function setupPluginCase(
    label: string,
    options: { brokenProject?: boolean; validProject?: boolean; brokenGlobal?: boolean; validGlobal?: boolean },
  ): { root: string; project: string; projectPlugin: string; globalPlugin: string; configPath: string } {
    const root = makeTemp(label);
    const project = join(root, "proj");
    const cfg = join(root, "cfg");
    mkdirSync(join(project, ".opencode", "plugins"), { recursive: true });
    mkdirSync(join(cfg, "opencode", "plugins"), { recursive: true });
    const projectPlugin = join(project, ".opencode", "plugins", "teamwork.js");
    const globalPlugin = join(cfg, "opencode", "plugins", "teamwork.js");
    if (options.brokenProject === true) {
      writeFileSync(projectPlugin, "export const = broken !!!\n");
    } else if (options.validProject === true) {
      writeFileSync(projectPlugin, 'export default { id: "project-valid", setup() {} }\n');
    }
    if (options.brokenGlobal === true) {
      writeFileSync(globalPlugin, "export const = broken !!!\n");
    } else if (options.validGlobal === true) {
      writeFileSync(globalPlugin, 'export default { id: "global-valid", setup() {} }\n');
    }
    return {
      root,
      project,
      projectPlugin,
      globalPlugin,
      configPath: join(cfg, "opencode", "opencode.json"),
    };
  }

  test("#541 broken project plugin + valid global reports valid (found) and WARNs on broken candidate", async () => {
    const fx = setupPluginCase("541-a", { brokenProject: true, validGlobal: true });
    const cap = captureIO({
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      projectDir: fx.project,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (l) => l.startsWith("plugin:") && l.includes(fx.globalPlugin) && l.includes("(found)"),
      ),
    ).toBe(true);
    expect(
      cap.out.some(
        (l) =>
          l.startsWith("WARN: plugin at ") &&
          l.includes(fx.projectPlugin) &&
          l.includes("invalid") &&
          l.includes("does not parse"),
      ),
      `doctor output missed broken project plugin WARN: ${JSON.stringify(cap.out)}`,
    ).toBe(true);
  });

  test("#541 valid project plugin + broken global reports valid (found) and WARNs on broken candidate", async () => {
    const fx = setupPluginCase("541-b", { validProject: true, brokenGlobal: true });
    const cap = captureIO({
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      projectDir: fx.project,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (l) => l.startsWith("plugin:") && l.includes(fx.projectPlugin) && l.includes("(found)"),
      ),
    ).toBe(true);
    expect(
      cap.out.some(
        (l) =>
          l.startsWith("WARN: plugin at ") &&
          l.includes(fx.globalPlugin) &&
          l.includes("invalid") &&
          l.includes("does not parse"),
      ),
      `doctor output missed broken global plugin WARN: ${JSON.stringify(cap.out)}`,
    ).toBe(true);
  });

  test("#541 control: a single syntax-broken plugin still reports invalid + WARN", async () => {
    const fx = setupPluginCase("541-control", { brokenProject: true });
    const cap = captureIO({
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      projectDir: fx.project,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (l) => l.startsWith("plugin:") && l.includes(fx.projectPlugin) && l.includes("(invalid:"),
      ),
    ).toBe(true);
    expect(
      cap.out.some(
        (l) => l.startsWith("WARN: plugin at ") && l.includes(fx.projectPlugin) && l.includes("invalid"),
      ),
    ).toBe(true);
  });
});

describe("#540 doctor store probe rejects symlinked/dangling store paths", () => {
  function storeDoctorEnv(label: string): {
    root: string;
    project: string;
    xdg: string;
    env: Record<string, string | undefined>;
    configPath: string;
  } {
    const root = makeTemp(label);
    const project = join(root, "proj");
    const xdg = join(root, "xdg");
    const cfg = join(root, "cfg");
    const home = join(root, "home");
    mkdirSync(project, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    mkdirSync(home, { recursive: true });
    return {
      root,
      project,
      xdg,
      env: { ...process.env, HOME: home, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: cfg },
      configPath: join(cfg, "opencode", "opencode.json"),
    };
  }

  test("#540 doctor reports symlinked teamwork store as not writable + WARN (exit 0)", async () => {
    const fx = storeDoctorEnv("540-teamwork");
    const target = join(fx.root, "target");
    mkdirSync(target, { recursive: true });
    mkdirSync(join(fx.xdg, "opencode"), { recursive: true });
    symlinkSync(target, join(fx.xdg, "opencode", "teamwork"));

    const cap = captureIO({
      env: fx.env,
      projectDir: fx.project,
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    const storeLine = cap.out.find((l) => l.startsWith("store: "));
    expect(storeLine).toBeDefined();
    expect(storeLine).toContain("(not writable)");
    const warn = cap.out.find((l) => l.startsWith("WARN: store "));
    expect(warn, JSON.stringify(cap.out)).toBeDefined();
    expect(warn).toContain("not writable");
    expect(warn).toMatch(/symlink|symbolic link|refus/i);
  });

  test("#540 doctor reports symlinked opencode component as not writable + WARN (exit 0)", async () => {
    const fx = storeDoctorEnv("540-opencode");
    const target = join(fx.root, "target");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(fx.xdg, "opencode"));

    const cap = captureIO({
      env: fx.env,
      projectDir: fx.project,
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    const storeLine = cap.out.find((l) => l.startsWith("store: "));
    expect(storeLine).toBeDefined();
    expect(storeLine).toContain("(not writable)");
    const warn = cap.out.find((l) => l.startsWith("WARN: store "));
    expect(warn, JSON.stringify(cap.out)).toBeDefined();
    expect(warn).toContain("not writable");
    expect(warn).toMatch(/symlink|symbolic link|refus/i);
  });

  test("#540 doctor reports dangling XDG_DATA_HOME symlink as not writable + WARN (exit 0)", async () => {
    const fx = storeDoctorEnv("540-dangling");
    const dangling = join(fx.root, "xdg-dangling");
    symlinkSync(join(fx.root, "no-such-dir"), dangling);
    const env: Record<string, string | undefined> = { ...fx.env, XDG_DATA_HOME: dangling };

    const cap = captureIO({
      env,
      projectDir: fx.project,
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    const storeLine = cap.out.find((l) => l.startsWith("store: "));
    expect(storeLine).toBeDefined();
    expect(storeLine).toContain("(not writable)");
    const warn = cap.out.find((l) => l.startsWith("WARN: store "));
    expect(warn, JSON.stringify(cap.out)).toBeDefined();
    expect(warn).toContain("not writable");
    expect(warn).toMatch(/ENOENT|dangling|symlink|symbolic link|refus/i);
  });

  test("#540 positive control: normal writable store reports writable with no store WARN", async () => {
    const fx = storeDoctorEnv("540-ok");
    const cap = captureIO({
      env: fx.env,
      projectDir: fx.project,
      probeVersion: baselineProbe,
      configPath: fx.configPath,
      pluginPath: PLUGIN_PATH,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    const storeLine = cap.out.find((l) => l.startsWith("store: "));
    expect(storeLine).toBeDefined();
    expect(storeLine).toContain("(writable)");
    expect(cap.out.some((l) => l.startsWith("WARN: store"))).toBe(false);
  });
});

describe("#620 workflow tier names are bounded in core and CLI", () => {
  test("#620 setWorkflowTier rejects unbounded tier names with RunError invalid_member and leaves run.json unchanged", () => {
    const fx = makeRealRun("620-core");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    for (const tier of [
      "t".repeat(100_001),
      "t".repeat(MAX_REGISTRY_STRING_BYTES + 1),
    ]) {
      let thrown: unknown;
      try {
        setWorkflowTier(
          fx.handle.runDir,
          tier,
          { id: "m", providerID: "p" },
          { xdgDataHome: fx.xdg },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `tier length ${tier.length}`).toBeInstanceOf(RunError);
      if (thrown instanceof RunError) {
        expect(thrown.code).toBe("invalid_member");
      }
      expect(readFileSync(runJsonPath, "utf8")).toBe(before);
      expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();
    }
  });

  test("#620 CLI tiers rejects unbounded tier names with exit 2 + Usage and leaves run.json unchanged", async () => {
    const fx = makeRealRun("620-cli");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    for (const tier of [
      "t".repeat(100_001),
      "t".repeat(MAX_REGISTRY_STRING_BYTES + 1),
    ]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["tiers", fx.handle.runId, tier, "prov/model", "--project", fx.project],
        cap.io,
      );
      expectUsageError({ code, out: cap.out, err: cap.err }, `cli tier length ${tier.length}`);
      expect(cap.err.join("\n")).toMatch(/tier/i);
      expect(readFileSync(runJsonPath, "utf8")).toBe(before);
      expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();
    }
  });

  test("#620 positive control: bounded 32-char tier and flash_lite still work in core and CLI", async () => {
    const fx = makeRealRun("620-ok");
    const longTier = "t".repeat(32);
    expect(
      setWorkflowTier(
        fx.handle.runDir,
        longTier,
        { id: "m", providerID: "p" },
        { xdgDataHome: fx.xdg },
      ),
    ).toEqual({ id: "m", providerID: "p" });
    expect(
      setWorkflowTier(
        fx.handle.runDir,
        "flash_lite",
        { id: "m2", providerID: "p" },
        { xdgDataHome: fx.xdg },
      ),
    ).toEqual({ id: "m2", providerID: "p" });
    const loaded = loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg });
    expect(loaded.workflowTiers?.[longTier]).toEqual({ id: "m", providerID: "p" });
    expect(loaded.workflowTiers?.["flash_lite"]).toEqual({ id: "m2", providerID: "p" });

    const cliTier = "a".repeat(32);
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["tiers", fx.handle.runId, cliTier, "prov/model", "--project", fx.project],
        cap.io,
      ),
    ).toBe(0);
    expect(cap.out).toEqual([`${cliTier}=prov/model`]);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers?.[cliTier]).toEqual({
      id: "model",
      providerID: "prov",
    });
  });

  test("#620 HELP_LINES tiers line documents only the bounded tier pattern", () => {
    const tiersLine = HELP_LINES.find((line) => line.trimStart().startsWith("tiers <runId>"));
    expect(tiersLine, "HELP_LINES tiers line missing").toBeDefined();
    expect(tiersLine).toContain("[a-z][a-z0-9_-]{0,31}");
    expect(tiersLine).not.toContain("[a-z][a-z0-9_-]*");
  });
});

describe("#627 verified OpenCode host baseline is v2.6.7 across CLI and docs", () => {
  test("#627 VERIFIED_OPENCODE_VERSION is 2.6.7 and doctor emits no baseline mismatch WARN at v2.6.7", async () => {
    expect(VERIFIED_OPENCODE_VERSION).toBe("2.6.7");
    const root = makeTemp("627-ok");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const cap = captureIO({
      probeVersion: commandAwareProbe("2.6.7"),
      configPath: join(root, "opencode.json"),
      pluginPath: PLUGIN_PATH,
      projectDir: project,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((l) => l.startsWith("opencode: ") && l.includes("v2.6.7"))).toBe(true);
    expect(cap.out.some((l) => l.startsWith("WARN: opencode version"))).toBe(false);
  });

  test("#627 doctor still WARNs on v2.6.6 and names the v2.6.7 baseline", async () => {
    const root = makeTemp("627-warn");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const cap = captureIO({
      probeVersion: commandAwareProbe("2.6.6"),
      configPath: join(root, "opencode.json"),
      pluginPath: PLUGIN_PATH,
      projectDir: project,
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (l) =>
          l.startsWith("WARN: opencode version") &&
          l.includes("v2.6.6") &&
          l.includes("v2.6.7"),
      ),
    ).toBe(true);
  });

  test("#627 README and GROUND_TRUTH §9 claim/verify v2.6.7, not v2.6.6", () => {
    const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
    const verifiedLine = readme
      .split("\n")
      .find((line) => line.includes("Verified against **OpenCode"));
    expect(verifiedLine, "README verified-against line missing").toBeDefined();
    expect(verifiedLine).toContain("v2.6.7");
    expect(verifiedLine).not.toContain("v2.6.6");

    const setupStart = readme.indexOf("## Setup");
    expect(setupStart).toBeGreaterThanOrEqual(0);
    const developStart = readme.indexOf("## Develop", setupStart);
    expect(developStart).toBeGreaterThan(setupStart);
    const setup = readme.slice(setupStart, developStart);
    expect(setup).toContain("OpenCode v2.6.7");
    expect(setup).not.toContain("OpenCode v2.6.6");

    const groundTruth = readFileSync(
      join(import.meta.dir, "../../docs/GROUND_TRUTH.md"),
      "utf8",
    );
    const sectionNineHeading = groundTruth
      .split("\n")
      .find((line) => line.startsWith("## 9."));
    expect(sectionNineHeading, "GROUND_TRUTH §9 heading missing").toBeDefined();
    expect(sectionNineHeading).toContain("v2.6.7");
  });

  test("#627 probe-less doctorLines validates the v2.6.7 baseline and omits legacy baseline wording", () => {
    const base = {
      bun: "1.4.4",
      node: "v26.15.1",
      configPath: "/tmp/opencode.json",
      configFound: true,
      configError: null,
      experimental: { todo: true, subagentDepth: 2 },
    } as const;

    const old = doctorLines({ ...base, opencode: "opencode v2.6.5" });
    const warn = old.find((line) => line.startsWith("WARN: opencode version"));
    expect(warn, JSON.stringify(old)).toBeDefined();
    expect(warn).toContain("v2.6.5");
    expect(warn).toContain("v2.6.7");
    expect(warn).not.toContain("previous baseline v2.6.6");

    const clean = doctorLines({ ...base, opencode: "opencode v2.6.7" });
    expect(clean.some((line) => line.startsWith("WARN: opencode version"))).toBe(false);
  });
});
