import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HELP_LINES,
  PACKAGE_VERSION,
  VERIFIED_OPENCODE_VERSION,
  main,
  type CliIO,
} from "../../src/cli/index.ts";
import { addMember, createRun, getMember, listMembers, readBoard } from "../../src/core/index.ts";

// Issue #658 (P3, Team 06) CLI contracts:
// (A) `doctor` "always exits 0" must hold for trailing/malformed invocations too.
// (B) `wake` must refuse a killed member and `coordinator` itself (exit 1, no post).
// (C) help/version trailing junk is exit 2; `<verb> <runId> --help` is help exit 0.
// (D) single-dash values are accepted in unambiguous `--flag=value` form; the
//     space form `--flag -x` stays refused (#365 typo guard), including --project.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-cli-ops-${label}-`));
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
  return { root, xdg, cfg, project, env, handle };
}

function baselineProbe(command: string): string {
  return command === "git" ? "git version 2.56.1" : `opencode v${VERIFIED_OPENCODE_VERSION}`;
}

function doctorIO(fx: RealRunFixture): CliIO {
  return {
    env: fx.env,
    projectDir: fx.project,
    probeVersion: baselineProbe,
    configPath: join(fx.cfg, "opencode.json"),
  };
}

describe("#658(A) doctor always exits 0, incl. malformed/trailing invocations", () => {
  test("doctor extra / --bogus / --project <dir> / -- all exit 0 with diagnostics (control: bare doctor)", async () => {
    const fx = makeRealRun("doctor");

    const bare = captureIO(doctorIO(fx));
    expect(await main(["doctor"], bare.io)).toBe(0);
    expect(bare.out[0]).toStartWith("opencode: ");
    expect(bare.err).toEqual([]);

    for (const argv of [
      ["doctor", "extra"],
      ["doctor", "--bogus"],
      ["doctor", "--project", fx.project],
      ["doctor", "--"],
    ]) {
      const cap = captureIO(doctorIO(fx));
      const code = await main(argv, cap.io);
      expect(code, `${argv.join(" ")} must exit 0: err=${JSON.stringify(cap.err)}`).toBe(0);
      expect(cap.out[0], `${argv.join(" ")} must print doctor diagnostics`).toStartWith("opencode: ");
      expect(cap.err, `${argv.join(" ")} must not emit usage/errors`).toEqual([]);
    }
  });

  test("control: exact `doctor --help` still prints help exit 0", async () => {
    const fx = makeRealRun("doctor-help");
    const cap = captureIO(doctorIO(fx));
    expect(await main(["doctor", "--help"], cap.io)).toBe(0);
    expect(cap.out).toEqual([...HELP_LINES]);
    expect(cap.err).toEqual([]);
  });
});

describe("#658(B) wake refuses killed members and coordinator itself", () => {
  test("wake to a killed member exits 1 ERROR and posts nothing; wake to live member still posts (control)", async () => {
    const fx = makeRealRun("wake-killed");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    addMember(fx.handle.runDir, { name: "bob", role: "worker" }, { xdgDataHome: fx.xdg });

    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.handle.runId, "alice"], kill.io)).toBe(4);
    expect(getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg }).state).toBe("killed");
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);

    const wakeKilled = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["wake", fx.handle.runId, "alice"], wakeKilled.io);
    expect(code, `wake killed must exit 1: out=${JSON.stringify(wakeKilled.out)}`).toBe(1);
    expect(wakeKilled.out).toEqual([]);
    expect(wakeKilled.err[0]).toContain("ERROR:");
    expect(wakeKilled.err.join("\n")).toContain("killed");
    expect(wakeKilled.err.join("\n")).toContain("alice");
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);

    const wakeLive = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["wake", fx.handle.runId, "bob"], wakeLive.io)).toBe(0);
    expect(wakeLive.out).toEqual(["#1 coordinator: @bob wake"]);
  });

  test("wake to coordinator itself exits 1 ERROR and posts nothing", async () => {
    const fx = makeRealRun("wake-coord");
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["wake", fx.handle.runId, "coordinator"], cap.io);
    expect(code, `wake coordinator must exit 1: out=${JSON.stringify(cap.out)}`).toBe(1);
    expect(cap.out).toEqual([]);
    expect(cap.err[0]).toContain("ERROR:");
    expect(cap.err.join("\n")).toContain("coordinator");
    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);
  });
});

describe("#658(C) help/version junk exits 2; --help after positionals is help", () => {
  test("doctor with trailing help junk still exits 0 (doctor always exits 0, #669 CR)", async () => {
    for (const argv of [["doctor", "--help", "extra"], ["doctor", "-h", "extra"], ["doctor", "--help"]]) {
      const cap = captureIO({});
      const code = await main(argv, cap.io);
      expect(code, `${argv.join(" ")} must exit 0`).toBe(0);
    }
  });

  test("trailing junk after --help/--version/help/<verb> --help exits 2 with Usage and no stdout", async () => {
    for (const argv of [
      ["--help", "extra"],
      ["-h", "extra"],
      ["help", "extra"],
      ["--version", "extra"],
      ["board", "--help", "run1"],
      ["status", "--help", "extra"],
    ]) {
      const cap = captureIO({});
      const code = await main(argv, cap.io);
      expect(code, `${argv.join(" ")} must exit 2: out=${JSON.stringify(cap.out)}`).toBe(2);
      expect(cap.out, `${argv.join(" ")} stdout must be empty`).toEqual([]);
      expect(
        cap.err.some((l) => l.startsWith("Usage:")),
        `${argv.join(" ")} must print Usage: err=${JSON.stringify(cap.err)}`,
      ).toBe(true);
    }
  });

  test("<verb> <runId> --help prints help exit 0 (board/tiers/kill/monitor/land)", async () => {
    for (const verb of ["board", "tiers", "kill", "monitor", "land"]) {
      const cap = captureIO({});
      const code = await main([verb, "run1", "--help"], cap.io);
      expect(code, `${verb} run1 --help must exit 0: err=${JSON.stringify(cap.err)}`).toBe(0);
      expect(cap.out[0], `${verb} run1 --help first line`).toStartWith("Usage:");
      expect(cap.out.some((l) => l === "Commands:")).toBe(true);
      expect(cap.err).toEqual([]);
    }
  });

  test("controls: bare --help/--version/<verb> --help still exit 0; --help as a flag value stays exit 2", async () => {
    const help = captureIO({});
    expect(await main(["--help"], help.io)).toBe(0);
    expect(help.out).toEqual([...HELP_LINES]);

    const ver = captureIO({});
    expect(await main(["--version"], ver.io)).toBe(0);
    expect(ver.out).toEqual([PACKAGE_VERSION]);

    const boardHelp = captureIO({});
    expect(await main(["board", "--help"], boardHelp.io)).toBe(0);
    expect(boardHelp.out).toEqual([...HELP_LINES]);

    const asValue = captureIO({});
    const code = await main(["board", "run1", "--member", "--help"], asValue.io);
    expect(code, "--help consumed as --member value must stay exit 2").toBe(2);
    expect(asValue.out).toEqual([]);
    expect(asValue.err.some((l) => l.startsWith("Usage:"))).toBe(true);
  });
});

describe("#658(D) single-dash values accepted in --flag=value form only", () => {
  test("wake --text=-3pm and add --brief=-dashbrief are accepted (exit 0/4, posted)", async () => {
    const fx = makeRealRun("inline-dash");
    addMember(fx.handle.runDir, { name: "mia", role: "worker" }, { xdgDataHome: fx.xdg });

    const wake = captureIO({ env: fx.env, projectDir: fx.project });
    const wakeCode = await main(
      ["wake", fx.handle.runId, "mia", "--text=-3pm", "--project", fx.project],
      wake.io,
    );
    expect(wakeCode, `wake --text=-3pm must exit 0: err=${JSON.stringify(wake.err)}`).toBe(0);
    expect(wake.out).toEqual(["#1 coordinator: @mia -3pm"]);

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    const addCode = await main(
      ["add", fx.handle.runId, "nina", "--brief=-dashbrief", "--project", fx.project],
      add.io,
    );
    expect(addCode, `add --brief=-dashbrief must exit 4: err=${JSON.stringify(add.err)}`).toBe(4);
    expect(add.out[0]).toContain("added-unbound nina");
    expect(
      readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg }).map((m) => m.text),
    ).toEqual(["@mia -3pm", "@nina -dashbrief"]);
  });

  test("board --member=-alice is accepted as a filter (exit 0, no matches)", async () => {
    const fx = makeRealRun("inline-member");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const post = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["post", fx.handle.runId, "coordinator", "@alice hello", "--project", fx.project], post.io),
    ).toBe(0);

    const board = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(
      ["board", fx.handle.runId, "--member=-alice", "--project", fx.project],
      board.io,
    );
    expect(code, `board --member=-alice must exit 0: err=${JSON.stringify(board.err)}`).toBe(0);
    expect(board.out).toEqual([]);
    expect(board.err).toEqual([]);
  });

  test("--project agrees: --project=-relative accepted as value (exit 1 not-exist); space form refused (exit 2)", async () => {
    const fx = makeRealRun("project-dash");

    const inline = captureIO({ env: fx.env, projectDir: fx.project });
    const inlineCode = await main(["status", "--project=-relative"], inline.io);
    expect(inlineCode, "status --project=-relative must be accepted as a value then fail existence (exit 1)").toBe(1);
    expect(inline.err.join("\n")).toContain("project dir does not exist: -relative");

    const spaced = captureIO({ env: fx.env, projectDir: fx.project });
    const spacedCode = await main(["status", "--project", "-relative"], spaced.io);
    expect(spacedCode, "status --project -relative (space form) must stay refused (exit 2)").toBe(2);
    expect(spaced.out).toEqual([]);
    expect(spaced.err.some((l) => l.startsWith("Usage:"))).toBe(true);
  });

  test("controls: space-form single-dash values and inline double-dash values stay refused (#365)", async () => {
    const fx = makeRealRun("inline-controls");
    addMember(fx.handle.runDir, { name: "mia", role: "worker" }, { xdgDataHome: fx.xdg });

    const wakeSpaced = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["wake", fx.handle.runId, "mia", "--text", "-3pm", "--project", fx.project],
        wakeSpaced.io,
      ),
    ).toBe(2);
    expect(wakeSpaced.out).toEqual([]);

    const addSpaced = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["add", fx.handle.runId, "nina", "--brief", "-dashbrief", "--project", fx.project],
        addSpaced.io,
      ),
    ).toBe(2);
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).not.toContain("nina");

    const boardSpaced = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["board", fx.handle.runId, "--member", "-alice", "--project", fx.project], boardSpaced.io),
    ).toBe(2);

    const boardInlineDouble = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["board", fx.handle.runId, "--member=--since", "--project", fx.project],
        boardInlineDouble.io,
      ),
    ).toBe(2);

    expect(readBoard(fx.handle.runDir, 0, { xdgDataHome: fx.xdg })).toEqual([]);
  });
});
