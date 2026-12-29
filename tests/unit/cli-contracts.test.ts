import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  HELP_LINES,
  MINIMUM_BUN_VERSION,
  PACKAGE_VERSION,
  USAGE,
  VERIFIED_OPENCODE_VERSION,
  collectDoctorInfo,
  defaultVersionProbe,
  doctorLines,
  formatTierLine,
  incompleteMembers,
  main,
  normalizeBoardMessages,
  normalizeProbeResult,
  normalizeWorkflowTiers,
  opencodeConfigPath,
  parseExperimentalPresent,
  parseTierModelSpec,
  type CliIO,
  type CoreSeam,
  type DoctorInfo,
} from "../../src/cli/index.ts";
import {
  MAX_REGISTRY_STRING_BYTES,
  RunError,
  addMember,
  appendBoardMessage,
  channelsFromText,
  createChannel,
  createRun,
  getMember,
  listMembers,
  loadRun,
  mentionsFromText,
  persistedJsonStringBytes,
  readBoard,
  readBoardForChannel,
  setWorkflowTier,
  storeRootPath,
  wakesMember,
} from "../../src/core/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import {
  commandAwareProbe,
  expectRunError,
  expectRuntimeError,
  expectUsageError,
  outputValue,
  withPrototype,
} from "./_helpers/cli.ts";

const PLUGIN_PATH = join(import.meta.dir, "../../src/plugin/index.ts");
const RAW_CONTROL = /[\u0000-\u001f\u007f]/;

// Isolate the shared plugin/store/config env before dynamically importing the
// plugin, mirroring tests/unit/plugin.test.ts. Tests pass explicit env through
// CliIO unless they are explicitly exercising env isolation.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const sharedXdgDir = mkdtempSync(join(tmpdir(), "tw-cli-contracts-xdg-"));
const sharedConfigDir = mkdtempSync(join(tmpdir(), "tw-cli-contracts-config-"));
process.env["XDG_DATA_HOME"] = sharedXdgDir;
process.env["XDG_CONFIG_HOME"] = sharedConfigDir;
const xdgDir = sharedXdgDir;
const configDir = sharedConfigDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(sharedXdgDir, { recursive: true, force: true });
  rmSync(sharedConfigDir, { recursive: true, force: true });
});

const tempRoots: string[] = [];
const envSaved = new Map<string, string | undefined>();

afterEach(() => {
  for (const [key, value] of envSaved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envSaved.clear();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-cli-contracts-${label}-`));
  tempRoots.push(root);
  return root;
}

function rememberEnv(key: string): void {
  if (!envSaved.has(key)) envSaved.set(key, process.env[key]);
}

function setEnv(key: string, value: string | undefined): void {
  rememberEnv(key);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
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

function writeProbeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const baselineProbe = commandAwareProbe(VERIFIED_OPENCODE_VERSION);

function doctorIO(fx: RealRunFixture): CliIO {
  return {
    env: fx.env,
    projectDir: fx.project,
    probeVersion: baselineProbe,
    configPath: join(fx.cfg, "opencode.json"),
  };
}

function expectNoRawControlLines(lines: readonly string[], context: string): void {
  for (const line of lines) {
    expect(line, `${context}: raw control byte in ${JSON.stringify(line)}`).not.toMatch(RAW_CONTROL);
  }
}

function doctorInfoForCandidate(root: string, pluginPath: string): DoctorInfo {
  return collectDoctorInfo({
    env: {
      PATH: "",
      HOME: root,
      XDG_DATA_HOME: join(root, "xdg"),
      XDG_CONFIG_HOME: join(root, "cfg"),
    },
    configPath: join(root, "opencode.json"),
    projectDir: root,
    pluginPath,
    probeVersion: () => "opencode v2.6.7",
  });
}

function withAmbientEnv(
  ambient: { xdg?: string; home?: string },
  fn: () => Promise<void>,
): Promise<void> {
  const prevXdg = process.env["XDG_DATA_HOME"];
  const prevHome = process.env["HOME"];
  if (ambient.xdg !== undefined) process.env["XDG_DATA_HOME"] = ambient.xdg;
  if (ambient.home !== undefined) process.env["HOME"] = ambient.home;
  return fn().finally(() => {
    if (prevXdg === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = prevXdg;
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
  });
}

function cliEnv(): Record<string, string | undefined> {
  return { ...process.env, XDG_DATA_HOME: sharedXdgDir, XDG_CONFIG_HOME: sharedConfigDir };
}

function makeProject(tag: string): string {
  return makeTemp(tag);
}

interface PluginHarness {
  tools: Map<string, ToolDefinition>;
  promptTexts: Map<string, string>;
  cleanup: () => unknown;
  switchModels: unknown[];
}

let pluginSessionCounter = 0;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function setupPluginHarness(projectDir: string): PluginHarness {
  const tools = new Map<string, ToolDefinition>();
  const promptTexts = new Map<string, string>();
  const switchModels: unknown[] = [];
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: {
        namespace: () => void;
        add: (tool: ToolDefinition) => void;
      }) => void) => {
        fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) });
      },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session: {
      create: async (arg?: unknown) => {
        pluginSessionCounter += 1;
        const input = asRecord(arg);
        return {
          id: `ses_created_${pluginSessionCounter}`,
          agent: input["agent"],
          location: input["location"],
        };
      },
      prompt: async (arg?: unknown) => {
        const input = asRecord(arg);
        const sessionID = String(input["sessionID"] ?? "");
        promptTexts.set(sessionID, typeof input["text"] === "string" ? input["text"] : "");
        return { id: `msg_${sessionID}`, sessionID };
      },
      wait: async () => ({}),
      get: async (arg?: unknown) => {
        const input = asRecord(arg);
        return {
          id: String(input["sessionID"] ?? "ses_coord"),
          agent: "coordinator",
          model: { id: "m", providerID: "p" },
          tokens: { input: 0, output: 0, reasoning: 0 },
          outcome: "succeeded",
          time: { idle: 1 },
        };
      },
      context: async () => [],
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
      switchModel: async (arg: unknown) => {
        switchModels.push(arg);
        return {};
      },
      list: async () => [],
    },
    model: {
      list: async () => ({ data: [{ id: "m", providerID: "p", variants: ["low"] }] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
  } as unknown as PluginContext;
  const cleanup = plugin.setup(ctx);
  return { tools, promptTexts, cleanup, switchModels };
}

function setupPlugin(projectDir: string): PluginHarness {
  return setupPluginHarness(projectDir);
}

function toolByName(tools: Map<string, ToolDefinition>, name: string): ToolDefinition {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`plugin tool missing: ${name}`);
  return tool;
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function resultText(result: ToolResult): string {
  return textOf(result);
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

    const cap = captureIO({ core, env: fx.env });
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


describe("#705 CLI add reserved names are usage errors", () => {
  test("#705 add all/coordinator/coordinator-x exit 2 ERROR+Usage before mutation; valid add control", async () => {
    const fx = makeRealRun("705-reserved");
    const membersPath = join(fx.handle.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    for (const name of ["all", "coordinator", "coordinator-x"]) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["add", fx.handle.runId, name, "--project", fx.project], cap.io);
      expectUsageError({ code, out: cap.out, err: cap.err }, `add reserved ${name}`);
      expect(readFileSync(membersPath, "utf8"), `add ${name} must not mutate members.json`).toBe(
        before,
      );
    }

    const valid = captureIO({ env: fx.env, projectDir: fx.project });
    const validCode = await main(
      ["add", fx.handle.runId, "alice", "--project", fx.project],
      valid.io,
    );
    expect(
      validCode,
      `valid add must stay exit 4: out=${JSON.stringify(valid.out)} err=${JSON.stringify(valid.err)}`,
    ).toBe(4);
    expect(valid.out[0]).toContain("added-unbound alice");
    expect(listMembers(fx.handle.runDir, { xdgDataHome: fx.xdg }).map((m) => m.name)).toEqual([
      "coordinator",
      "alice",
    ]);
  });
});

describe("#706 CLI board --member rejects values that normalize blank", () => {
  test("#706 board --member @/@@/@@@ exit 2 ERROR+Usage; blank and valid member controls", async () => {
    const fx = makeRealRun("706-member-blank");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const post = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["post", fx.handle.runId, "coordinator", "@alice hello", "--project", fx.project],
        post.io,
      ),
    ).toBe(0);

    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");
    const invalidCases: Array<[string, string[]]> = [
      ["@", ["--member", "@"]],
      ["@@", ["--member", "@@"]],
      ["@@@", ["--member", "@@@"]],
      ["inline @", ["--member=@"]],
    ];
    for (const [label, flags] of invalidCases) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["board", fx.handle.runId, ...flags, "--project", fx.project], cap.io);
      expectUsageError({ code, out: cap.out, err: cap.err }, `board ${label}`);
      expect(readFileSync(boardPath, "utf8"), `board ${label} must not mutate board`).toBe(
        boardBefore,
      );
    }

    const blank = captureIO({ env: fx.env, projectDir: fx.project });
    const blankCode = await main(
      ["board", fx.handle.runId, "--member", " ", "--project", fx.project],
      blank.io,
    );
    expectUsageError(
      { code: blankCode, out: blank.out, err: blank.err },
      "board --member blank control",
    );

    for (const memberArg of ["alice", "@alice"]) {
      const ok = captureIO({ env: fx.env, projectDir: fx.project });
      const okCode = await main(
        ["board", fx.handle.runId, "--member", memberArg, "--project", fx.project],
        ok.io,
      );
      expect(
        okCode,
        `board --member ${JSON.stringify(memberArg)} must stay exit 0: err=${JSON.stringify(ok.err)}`,
      ).toBe(0);
      expect(ok.out).toEqual(["#1 coordinator: @alice hello"]);
      expect(ok.err).toEqual([]);
    }
  });
});


describe("#727 CLI/core tiers reject the reserved inherit alias", () => {
  test("#727 CLI tiers rejects inherit set and --clear with exit 2 ERROR+Usage; default tier control works", async () => {
    const fx = makeRealRun("727-cli-inherit");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    const set = captureIO({ env: fx.env, projectDir: fx.project });
    const setCode = await main(
      ["tiers", fx.handle.runId, "inherit", "p/m", "--project", fx.project],
      set.io,
    );
    expectUsageError({ code: setCode, out: set.out, err: set.err }, "tiers inherit set");
    expect(set.err.join("\n").toLowerCase()).toContain("inherit");
    expect(set.err.join("\n")).toMatch(/caller|alias|reserved/i);
    expect(readFileSync(runJsonPath, "utf8"), "rejected inherit set must not mutate run.json").toBe(
      before,
    );
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    const clear = captureIO({ env: fx.env, projectDir: fx.project });
    const clearCode = await main(
      ["tiers", fx.handle.runId, "--clear", "inherit", "--project", fx.project],
      clear.io,
    );
    expectUsageError({ code: clearCode, out: clear.out, err: clear.err }, "tiers inherit clear");
    expect(clear.err.join("\n").toLowerCase()).toContain("inherit");
    expect(
      readFileSync(runJsonPath, "utf8"),
      "rejected inherit clear must not mutate run.json",
    ).toBe(before);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    const ok = captureIO({ env: fx.env, projectDir: fx.project });
    const okCode = await main(
      ["tiers", fx.handle.runId, "default", "p/m", "--project", fx.project],
      ok.io,
    );
    expect(
      okCode,
      `valid tier set must exit 0: out=${JSON.stringify(ok.out)} err=${JSON.stringify(ok.err)}`,
    ).toBe(0);
    expect(ok.out).toEqual(["default=p/m"]);
    expect(ok.err).toEqual([]);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toEqual({
      default: { id: "m", providerID: "p" },
    });

    const list = captureIO({ env: fx.env, projectDir: fx.project });
    const listCode = await main(
      ["tiers", fx.handle.runId, "--list", "--project", fx.project],
      list.io,
    );
    expect(listCode).toBe(0);
    expect(list.out).toEqual(["default=p/m"]);
    expect(list.err).toEqual([]);
  });

  test("#727 core setWorkflowTier rejects inherit with RunError invalid_member and leaves run.json unchanged; default control works", () => {
    const fx = makeRealRun("727-core-inherit");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    const error = expectRunError(
      () =>
        setWorkflowTier(
          fx.handle.runDir,
          "inherit",
          { id: "m", providerID: "p" },
          { xdgDataHome: fx.xdg },
        ),
      { code: "invalid_member", message: /inherit/i },
      "core setWorkflowTier inherit",
    );
    expect(error.message).toMatch(/caller|alias|reserved/i);
    expect(readFileSync(runJsonPath, "utf8"), "rejected inherit must not mutate run.json").toBe(
      before,
    );
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toBeUndefined();

    expect(
      setWorkflowTier(
        fx.handle.runDir,
        "default",
        { id: "m", providerID: "p" },
        { xdgDataHome: fx.xdg },
      ),
    ).toEqual({ id: "m", providerID: "p" });
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers).toEqual({
      default: { id: "m", providerID: "p" },
    });
  });
});

describe("#728 CLI post validates author name shape as a usage error", () => {
  test("#728 post malformed authors exit 2 ERROR+Usage and post nothing; valid controls", async () => {
    const fx = makeRealRun("728-post-from");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");

    const malformed = ["Bad Name", "Alice", " --bogus", "_lead", "a".repeat(25), "@Alice", "@@"];
    for (const from of malformed) {
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(["post", fx.handle.runId, from, "hi", "--project", fx.project], cap.io);
      expectUsageError(
        { code, out: cap.out, err: cap.err },
        `post malformed author ${JSON.stringify(from)}`,
      );
      expect(
        readFileSync(boardPath, "utf8"),
        `post malformed author ${JSON.stringify(from)} must post nothing`,
      ).toBe(boardBefore);
    }

    const coordinator = captureIO({ env: fx.env, projectDir: fx.project });
    const coordinatorCode = await main(
      ["post", fx.handle.runId, "coordinator", "hi", "--project", fx.project],
      coordinator.io,
    );
    expect(
      coordinatorCode,
      `post coordinator control must exit 0: out=${JSON.stringify(coordinator.out)} err=${JSON.stringify(coordinator.err)}`,
    ).toBe(0);
    expect(coordinator.out).toEqual(["#1 coordinator: hi"]);
    expect(coordinator.err).toEqual([]);

    const atAlice = captureIO({ env: fx.env, projectDir: fx.project });
    const atAliceCode = await main(
      ["post", fx.handle.runId, "@alice", "hello", "--project", fx.project],
      atAlice.io,
    );
    expect(
      atAliceCode,
      `post @alice (registered, valid shape after strip @) must exit 0: err=${JSON.stringify(atAlice.err)}`,
    ).toBe(0);
    expect(atAlice.out).toEqual(["#2 alice: hello"]);
    expect(atAlice.err).toEqual([]);

    // #312/#728: a valid-shape unregistered (non-system) author stays a
    // runtime registry refusal (exit 1, no Usage); only the static name-shape
    // validation moved to the CLI usage-error layer.
    const ghost = captureIO({ env: fx.env, projectDir: fx.project });
    const ghostCode = await main(
      ["post", fx.handle.runId, "ghost", "ping", "--project", fx.project],
      ghost.io,
    );
    expectRuntimeError(
      { code: ghostCode, out: ghost.out, err: ghost.err },
      "post unregistered ghost",
    );
    expect(ghost.err.join("\n")).toContain("unregistered board author: ghost");

    // System author exempt from the registry (#312, p2 #585) stays exit 0.
    const monitor = captureIO({ env: fx.env, projectDir: fx.project });
    const monitorCode = await main(
      ["post", fx.handle.runId, "monitor", "ping", "--project", fx.project],
      monitor.io,
    );
    expect(
      monitorCode,
      `post monitor system author must stay exit 0: err=${JSON.stringify(monitor.err)}`,
    ).toBe(0);
    expect(monitor.out).toEqual(["#3 monitor: ping"]);
    expect(monitor.err).toEqual([]);

    // Killed-author refusal stays runtime exit 1 (no Usage, no post).
    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["kill", fx.handle.runId, "alice", "--force", "--project", fx.project],
        kill.io,
      ),
    ).toBe(4);
    const killedPost = captureIO({ env: fx.env, projectDir: fx.project });
    const killedPostCode = await main(
      ["post", fx.handle.runId, "alice", "hi", "--project", fx.project],
      killedPost.io,
    );
    expectRuntimeError(
      { code: killedPostCode, out: killedPost.out, err: killedPost.err },
      "post killed alice",
    );
    expect(killedPost.err.join("\n")).toContain("killed member cannot post");

    const board = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["board", fx.handle.runId, "--project", fx.project], board.io)).toBe(0);
    expect(board.out).toEqual([
      "#1 coordinator: hi",
      "#2 alice: hello",
      "#3 monitor: ping",
    ]);
  });
});

describe("#754 CLI board --channel uses core channel normalization", () => {
  test("#754 board --channel ops prints stored \"@#Ops\" line matching core readBoardForChannel", async () => {
    const fx = makeRealRun("754-channel-normalize");
    const boardPath = join(fx.handle.runDir, "board.jsonl");
    const lines = [
      {
        seq: 1,
        from: "coordinator",
        text: "legacy ops",
        mentions: [],
        channel: "@#Ops",
        channels: [],
        kind: "message",
      },
      {
        seq: 2,
        from: "coordinator",
        text: "dev line",
        mentions: [],
        channel: "dev",
        channels: [],
        kind: "message",
      },
      {
        seq: 3,
        from: "coordinator",
        text: "plain ops",
        mentions: [],
        channel: "ops",
        channels: [],
        kind: "message",
      },
    ];
    writeFileSync(boardPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

    const cases: Array<[string, number[]]> = [
      ["ops", [1, 3]],
      ["dev", [2]],
    ];
    for (const [channel, expectedSeqs] of cases) {
      const coreMessages = readBoardForChannel(fx.handle.runDir, channel, 0, {
        xdgDataHome: fx.xdg,
      });
      expect(coreMessages.map((m) => m.seq), `core readBoardForChannel(${channel})`).toEqual(
        expectedSeqs,
      );
      const cap = captureIO({ env: fx.env, projectDir: fx.project });
      const code = await main(
        ["board", fx.handle.runId, "--channel", channel, "--project", fx.project],
        cap.io,
      );
      expect(code, `board --channel ${channel} must exit 0: err=${JSON.stringify(cap.err)}`).toBe(0);
      expect(cap.err).toEqual([]);
      expect(
        cap.out,
        `board --channel ${channel} must match core readBoardForChannel`,
      ).toEqual(coreMessages.map((m) => `#${m.seq} ${m.from}: ${m.text}`));
    }

    const all = captureIO({ env: fx.env, projectDir: fx.project });
    const allCode = await main(
      ["board", fx.handle.runId, "--channel", "*", "--project", fx.project],
      all.io,
    );
    expect(allCode).toBe(0);
    expect(all.out).toEqual([
      "#1 coordinator: legacy ops",
      "#2 coordinator: dev line",
      "#3 coordinator: plain ops",
    ]);
  });
});


describe("#850 CLI model ref validation measures persisted JSON string bytes", () => {
  test("parseTierModelSpec rejects JSON-escaped >1024B fields that fit the raw UTF-8 byte measure", () => {
    const cases: Array<{ label: string; field: string; value: string; spec: string }> = [
      {
        label: "id backslashes",
        field: "id",
        value: "\\".repeat(600),
        spec: `prov/${"\\".repeat(600)}`,
      },
      {
        label: "id quotes",
        field: "id",
        value: '"'.repeat(600),
        spec: `prov/${'"'.repeat(600)}`,
      },
      {
        label: "id lone surrogates",
        field: "id",
        value: "\ud800".repeat(200),
        spec: `prov/${"\ud800".repeat(200)}`,
      },
      {
        label: "providerID backslashes",
        field: "providerID",
        value: "\\".repeat(600),
        spec: `${"\\".repeat(600)}/model`,
      },
      {
        label: "variant quotes",
        field: "variant",
        value: '"'.repeat(600),
        spec: `prov/model#${'"'.repeat(600)}`,
      },
    ];
    for (const entry of cases) {
      expect(Buffer.byteLength(entry.value, "utf8"), entry.label).toBeLessThanOrEqual(
        MAX_REGISTRY_STRING_BYTES,
      );
      const persisted = persistedJsonStringBytes(entry.value);
      expect(persisted, entry.label).toBe(1200);
      expect(persisted, entry.label).toBeGreaterThan(MAX_REGISTRY_STRING_BYTES);
      const parsed = parseTierModelSpec(entry.spec);
      expect(parsed.ok, entry.label).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error, entry.label).toBe(
          `model ref.${entry.field} must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got ${persisted})`,
        );
      }
    }
  });

  test("positive control: persisted-byte boundary and ordinary model refs remain accepted", () => {
    const atCap = "\\".repeat(512);
    expect(persistedJsonStringBytes(atCap)).toBe(MAX_REGISTRY_STRING_BYTES);
    expect(parseTierModelSpec(`prov/${atCap}`)).toEqual({
      ok: true,
      ref: { id: atCap, providerID: "prov" },
    });
    expect(parseTierModelSpec("magpie/group/muse-ember#high")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" },
    });
    expect(parseTierModelSpec(`prov/${"\\".repeat(513)}`).ok).toBe(false);
  });

  test("tiers and add --model reject JSON-expanded refs with exit 2 + Usage and no store mutation", async () => {
    const fx = makeRealRun("850-usage");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const membersPath = join(fx.handle.runDir, "members.json");
    const runBefore = readFileSync(runJsonPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    const spec = `prov/${"\\".repeat(600)}`;

    const tiers = captureIO({ env: fx.env, projectDir: fx.project });
    const tiersCode = await main(
      ["tiers", fx.handle.runId, "fast", spec, "--project", fx.project],
      tiers.io,
    );
    expect(tiersCode, `tiers stderr=${JSON.stringify(tiers.err)}`).toBe(2);
    expect(tiers.out).toEqual([]);
    expect(tiers.err[0]).toStartWith("ERROR:");
    expect(tiers.err.some((line) => line.startsWith("Usage:"))).toBe(true);
    expect(tiers.err.join("\n")).toContain(
      `model ref.id must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got 1200)`,
    );

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    const addCode = await main(
      ["add", fx.handle.runId, "w-esc", "--model", spec, "--project", fx.project],
      add.io,
    );
    expect(addCode, `add stderr=${JSON.stringify(add.err)}`).toBe(2);
    expect(add.out).toEqual([]);
    expect(add.err[0]).toStartWith("ERROR:");
    expect(add.err.some((line) => line.startsWith("Usage:"))).toBe(true);
    expect(add.err.join("\n")).toContain(
      `model ref.id must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got 1200)`,
    );

    expect(readFileSync(runJsonPath, "utf8")).toBe(runBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });
});


describe("#851 plugin candidate checks are open-once, fd-pinned and bounded", () => {
  test("oversized plugin candidate is rejected by the size cap without reading/transpiling", () => {
    const root = makeTemp("851-size");
    const candidate = join(root, "teamwork.js");
    writeFileSync(candidate, 'export default { id: "oversized", setup() {} };\n');
    const oversized = 16 * 1024 * 1024 + 1;
    truncateSync(candidate, oversized);
    const info = doctorInfoForCandidate(root, candidate);
    expect(info.pluginFound).toBe(false);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    const reason = info.pluginInvalidCandidates?.[0]?.reason ?? "";
    expect(reason).toContain("file too large");
    expect(reason).toContain(String(16 * 1024 * 1024));
  });

  test("symlinked plugin candidate is refused by O_NOFOLLOW instead of followed", () => {
    const root = makeTemp("851-link");
    const target = join(root, "target.js");
    writeFileSync(target, 'export default { id: "target", setup() {} };\n');
    const candidate = join(root, "teamwork.js");
    symlinkSync(target, candidate);
    const info = doctorInfoForCandidate(root, candidate);
    expect(info.pluginFound).toBe(false);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    expect(info.pluginInvalidCandidates?.[0]?.reason).toContain("symbolic link");
  });

  test("FIFO plugin candidate is rejected promptly as not a regular file (O_NONBLOCK + fstat)", () => {
    const root = makeTemp("851-fifo");
    const candidate = join(root, "teamwork.js");
    const mk = spawnSync("mkfifo", [candidate], { encoding: "utf8" });
    expect(mk.status, `mkfifo failed: ${mk.stderr}`).toBe(0);
    const started = Date.now();
    const info = doctorInfoForCandidate(root, candidate);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    expect(info.pluginInvalidCandidates?.[0]?.reason).toBe("is not a regular file");
  });

  test("positive control: normal candidates still validate and fail cleanly", () => {
    const root = makeTemp("851-normal");
    const valid = join(root, "valid.js");
    writeFileSync(valid, 'export default { id: "valid", setup() {} };\n');
    const validInfo = doctorInfoForCandidate(root, valid);
    expect(validInfo.pluginFound).toBe(true);
    expect(validInfo.pluginPath).toBe(valid);
    expect(validInfo.pluginInvalidCandidates).toEqual([]);

    const broken = join(root, "broken.js");
    writeFileSync(broken, "export const = broken !!!\n");
    const brokenInfo = doctorInfoForCandidate(root, broken);
    expect(brokenInfo.pluginFound).toBe(false);
    expect(brokenInfo.pluginInvalidCandidates?.[0]?.reason).toContain("does not parse");

    const empty = join(root, "empty.js");
    writeFileSync(empty, "");
    const emptyInfo = doctorInfoForCandidate(root, empty);
    expect(emptyInfo.pluginInvalidCandidates?.[0]?.reason).toBe("empty file");

    const dirCandidate = join(root, "dir.js");
    mkdirSync(dirCandidate);
    const dirInfo = doctorInfoForCandidate(root, dirCandidate);
    expect(dirInfo.pluginInvalidCandidates?.[0]?.reason).toBe("is a directory, not a file");
  });
});


describe("#852 probe supervisor keeps #452 exit settlement on JSON-expanded output", () => {
  test("16 MiB NUL output with a grandchild holding stdout settles as unparsed, not timeout", () => {
    const dir = makeTemp("852-nul-hold");
    const candidate = writeProbeScript(
      dir,
      "nul-hold.sh",
      "#!/bin/sh\nhead -c 16777216 /dev/zero\nsleep 6 &\nexit 0\n",
    );
    const started = Date.now();
    const result = defaultVersionProbe(candidate, [], 2200);
    const elapsed = Date.now() - started;
    const summary =
      result.status === "unparsed"
        ? { status: result.status, outputLen: result.output.length }
        : result;
    expect(
      result.status,
      `expected unparsed after child exit, got ${JSON.stringify(summary)} elapsed=${elapsed}ms`,
    ).toBe("unparsed");
    if (result.status === "unparsed") {
      expect(result.output.length).toBe(16777216);
    }
    expect(
      elapsed,
      `supervisor must settle on child exit instead of burning the timeout (elapsed=${elapsed}ms)`,
    ).toBeLessThan(2200);
  });

  test("positive control: normal version output with grandchild holding stdout still parses ok", () => {
    const dir = makeTemp("852-small-hold");
    const candidate = writeProbeScript(
      dir,
      "ok-hold.sh",
      "#!/bin/sh\nprintf 'opencode v1.2.3\\n'\nsleep 6 &\nexit 0\n",
    );
    const started = Date.now();
    expect(defaultVersionProbe(candidate, [], 1500)).toEqual({
      status: "ok",
      version: "opencode v1.2.3",
    });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("positive control: exact 16 MiB NUL output without grandchild remains unparsed (not ENOBUFS)", () => {
    const dir = makeTemp("852-nul-only");
    const candidate = writeProbeScript(
      dir,
      "nul-only.sh",
      "#!/bin/sh\nhead -c 16777216 /dev/zero\nexit 0\n",
    );
    const result = defaultVersionProbe(candidate, [], 4000);
    expect(result.status).toBe("unparsed");
    if (result.status === "unparsed") {
      expect(result.output.length).toBe(16777216);
    }
  });

  test("positive control: output beyond the 16 MiB probe cap still reports ENOBUFS failure", () => {
    const dir = makeTemp("852-overflow");
    const candidate = writeProbeScript(
      dir,
      "overflow.sh",
      "#!/bin/sh\nhead -c 17000000 /dev/zero\nexit 0\n",
    );
    const result = defaultVersionProbe(candidate, [], 4000);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.exitCode).toBeNull();
      expect(result.stderrFirstLine).toContain("ENOBUFS");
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


describe("#853/#918/#990 CliIO.env isolation: HOME/XDG/PATH never leak ambient host state", () => {
  test("status and run create honor injected HOME default store and ignore ambient XDG_DATA_HOME; explicit XDG honored (#918/#990)", async () => {
    const root = makeTemp("990-home");
    const proj = join(root, "proj");
    const poisonXdg = join(root, "poison-xdg");
    const fakeHome = join(root, "injected-home");
    const ambientHome = join(root, "ambient-home");
    const injectedXdg = join(root, "injected-xdg");
    for (const dir of [proj, poisonXdg, fakeHome, ambientHome, injectedXdg]) {
      mkdirSync(dir, { recursive: true });
    }
    const fallbackXdg = join(fakeHome, ".local", "share");
    const seeded = createRun(proj, { goal: "seeded", xdgDataHome: fallbackXdg });
    await withAmbientEnv({ xdg: poisonXdg, home: ambientHome }, async () => {
      const createPoison = captureIO({
        env: { XDG_DATA_HOME: poisonXdg, HOME: ambientHome },
        projectDir: proj,
      });
      expect(await main(["run", "create", "poison-goal", "--project", proj], createPoison.io)).toBe(0);
      const poisonRunId = outputValue(createPoison.out, "runId: ");
      expect(poisonRunId).not.toBe("");
      const envs: Array<[string, Record<string, string>]> = [
        ["omitted", { HOME: fakeHome }],
        ["empty", { HOME: fakeHome, XDG_DATA_HOME: "" }],
        ["whitespace", { HOME: fakeHome, XDG_DATA_HOME: "   " }],
        ["tab", { HOME: fakeHome, XDG_DATA_HOME: " \t " }],
      ];
      for (const [label, env] of envs) {
        const statusCap = captureIO({ env, projectDir: proj });
        expect(await main(["status", "--project", proj], statusCap.io)).toBe(0);
        const joined = statusCap.out.join("\n");
        expect(joined, `status (${label}) must not leak poison runId`).not.toContain(poisonRunId);
        expect(joined, `status (${label}) must not leak poisonXdg`).not.toContain(poisonXdg);
        expect(joined, `status (${label}) must show injected HOME seeded run`).toContain(seeded.runId);
        expect(joined).not.toContain(join(homedir(), ".local", "share"));
      }
      const expectedDefaultStore = storeRootPath({ xdgDataHome: fallbackXdg });
      const hostDefaultStore = storeRootPath({ xdgDataHome: join(homedir(), ".local", "share") });
      const ambientDefaultStore = storeRootPath({ xdgDataHome: join(ambientHome, ".local", "share") });
      const createdDirs: string[] = [];
      try {
        for (const [label, env] of envs) {
          const cap = captureIO({ env, projectDir: proj });
          expect(await main(["run", "create", `goal-${label}`, "--project", proj], cap.io)).toBe(0);
          const createdPath = outputValue(cap.out, "path: ");
          createdDirs.push(createdPath);
          expect(createdPath.startsWith(poisonXdg), `create (${label}) must not write to poisonXdg`).toBe(false);
          expect(
            createdPath.startsWith(expectedDefaultStore),
            `create (${label}) must write under injected HOME default store`,
          ).toBe(true);
          expect(createdPath.startsWith(hostDefaultStore)).toBe(false);
          expect(createdPath.startsWith(ambientDefaultStore)).toBe(false);
          expect(existsSync(createdPath)).toBe(true);
        }
        const injectedCap = captureIO({
          env: { HOME: fakeHome, XDG_DATA_HOME: injectedXdg },
          projectDir: proj,
        });
        expect(await main(["run", "create", "injected-goal", "--project", proj], injectedCap.io)).toBe(0);
        const injectedPath = outputValue(injectedCap.out, "path: ");
        expect(injectedPath.startsWith(storeRootPath({ xdgDataHome: injectedXdg }))).toBe(true);
      } finally {
        for (const dir of createdDirs) {
          if (dir.startsWith(hostDefaultStore) || dir.startsWith(ambientDefaultStore)) {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    });
  });

  test("doctor and config paths honor injected HOME and never read ambient PATH/XDG/host home (#853/#918/#990)", async () => {
    const root = makeTemp("990-doctor");
    const proj = join(root, "proj");
    const fakeHome = join(root, "injected-home");
    const ambientHome = join(root, "ambient-home");
    const poisonXdg = join(root, "poison-xdg");
    const injectedXdg = join(root, "injected-xdg");
    const cfg = join(root, "cfg");
    for (const dir of [proj, fakeHome, ambientHome, poisonXdg, injectedXdg, cfg]) {
      mkdirSync(dir, { recursive: true });
    }
    const configPath = join(root, "opencode.json");
    const pluginPath = join(root, "no-plugin.js");
    await withAmbientEnv({ xdg: poisonXdg, home: ambientHome }, async () => {
      const isolatedEnv = { XDG_DATA_HOME: join(root, "xdg"), XDG_CONFIG_HOME: cfg, HOME: root };
      const omitted = collectDoctorInfo({ env: isolatedEnv, configPath, projectDir: root, pluginPath });
      expect(omitted.gitProbe, "omitted PATH must not resolve ambient git").toEqual({ status: "not_found" });
      expect(omitted.git).toBe("not found");
      const empty = collectDoctorInfo({
        env: { ...isolatedEnv, PATH: "" },
        configPath,
        projectDir: root,
        pluginPath,
      });
      expect(empty.gitProbe).toEqual({ status: "not_found" });
      const cap = captureIO({ env: isolatedEnv, configPath, projectDir: root, pluginPath });
      expect(await main(["doctor"], cap.io)).toBe(0);
      expect(cap.out.find((line) => line.startsWith("git: "))).toBe("git: not found");

      const emptyInfo = collectDoctorInfo({
        env: { PATH: "", XDG_DATA_HOME: "", HOME: fakeHome },
        configPath: join(root, "opencode.json"),
        projectDir: root,
        pluginPath: join(root, "no-plugin.js"),
        probeVersion: () => ({ status: "not_found" }),
      });
      const expectedFallback = storeRootPath({ xdgDataHome: join(fakeHome, ".local", "share") });
      expect(emptyInfo.storePath).toBeDefined();
      expect(emptyInfo.storePath?.startsWith(poisonXdg)).toBe(false);
      expect(emptyInfo.storePath).toBe(expectedFallback);
      const injectedInfo = collectDoctorInfo({
        env: { PATH: "", XDG_DATA_HOME: injectedXdg, HOME: fakeHome },
        configPath: join(root, "opencode.json"),
        projectDir: root,
        pluginPath: join(root, "no-plugin.js"),
        probeVersion: () => ({ status: "not_found" }),
      });
      expect(injectedInfo.storePath).toBe(storeRootPath({ xdgDataHome: injectedXdg }));
      expect(injectedInfo.storeWritable).toBe(true);

      for (const configEnv of [
        { HOME: fakeHome, PATH: "", XDG_CONFIG_HOME: cfg },
        { HOME: fakeHome, PATH: "", XDG_CONFIG_HOME: "" },
      ] as const) {
        const docCap = captureIO({
          env: configEnv,
          projectDir: proj,
          configPath:
            configEnv.XDG_CONFIG_HOME === ""
              ? join(fakeHome, ".config", "opencode", "opencode.json")
              : join(root, "opencode.json"),
          probeVersion: (cmd) =>
            cmd === "opencode"
              ? { status: "ok", version: "opencode v2.6.7" }
              : { status: "ok", version: "git version 2.45.0" },
        });
        expect(await main(["doctor", "--project", proj], docCap.io)).toBe(0);
        const storeLine = docCap.out.find((line) => line.startsWith("store: ")) ?? "";
        expect(storeLine).toContain(expectedFallback);
        expect(storeLine).not.toContain(join(homedir(), ".local", "share"));
        expect(storeLine).not.toContain(join(ambientHome, ".local", "share"));
      }
      expect(opencodeConfigPath({ HOME: fakeHome })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "" })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "   " })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "relative/cfg" })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: cfg })).toBe(
        join(cfg, "opencode", "opencode.json"),
      );
    });
  });

  test("relative XDG_DATA_HOME in injected io.env fails closed (#918)", async () => {
    const root = makeTemp("rel-xdg");
    const proj = join(root, "proj");
    const poisonXdg = join(root, "poison-xdg");
    const fakeHome = join(root, "home");
    for (const dir of [proj, poisonXdg, fakeHome]) mkdirSync(dir, { recursive: true });
    await withAmbientEnv({ xdg: poisonXdg }, async () => {
      const cap = captureIO({ env: { HOME: fakeHome, XDG_DATA_HOME: "relative/xdg" }, projectDir: proj });
      const code = await main(["status", "--project", proj], cap.io);
      expect(code).not.toBe(0);
      expect(cap.err.join("\n").toLowerCase()).toContain("absolute");
    });
  });
});

describe("#917/#1017/#1184/#1188 SemVer/version contract parity", () => {
  async function runDoctorWithBun(bunVersion: string): Promise<{ code: number; out: string[]; err: string[] }> {
    const projectDir = makeTemp("bun-floor");
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["doctor"], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      projectDir,
      probeVersion: (cmd) =>
        cmd === "opencode" ? { status: "ok", version: "2.6.7" } : { status: "ok", version: "2.45.0" },
      bunVersion,
    });
    return { code, out, err };
  }

  test("warns when bun version is below the >=1.4.4 floor (prerelease/build/older/malformed)", async () => {
    for (const belowFloor of [
      "1.4.4-canary.1",
      "1.4.4-rc.1",
      "1.4.4-canary.1+build.7",
      "1.4.3",
      "1.4.3-canary.1",
      "1.4.4rc1",
      "1.4.4.0-rc.1",
      "1.4.4foo",
      "1.4.4+",
    ]) {
      const { code, out } = await runDoctorWithBun(belowFloor);
      expect(code).toBe(0);
      expect(out).toContain(`bun: ${belowFloor}`);
      expect(
        out.some(
          (line) =>
            line.startsWith(`WARN: bun version ${belowFloor} is below the required >=${MINIMUM_BUN_VERSION}`),
        ),
        `expected bun floor WARN for ${belowFloor}, got: ${JSON.stringify(out)}`,
      ).toBe(true);
    }
  });

  test("does not warn when bun version satisfies >=1.4.4", async () => {
    for (const atOrAboveFloor of [
      "1.4.4",
      "1.4.4+build.1",
      "1.4.5-canary.1",
      "1.4.5-canary.1+build.1",
      "1.5.0",
    ]) {
      const { code, out } = await runDoctorWithBun(atOrAboveFloor);
      expect(code).toBe(0);
      expect(out).toContain(`bun: ${atOrAboveFloor}`);
      expect(
        out.some((line) => line.startsWith("WARN: bun version ")),
        `unexpected bun floor WARN for ${atOrAboveFloor}, got: ${JSON.stringify(out)}`,
      ).toBe(false);
    }
  });

  test("malformed injected opencode versions (including leading-zero) warn against baseline", async () => {
    const projectDir = makeTemp("1017-version");
    for (const version of [
      "opencode v2.6.7rc1",
      "opencode v2.6.7.1",
      "opencode v2.6.7foo",
      "opencode v2.6.7+",
      "opencode v2.06.7",
    ]) {
      const out: string[] = [];
      const code = await main(["doctor"], {
        stdout: (line) => out.push(line),
        stderr: () => {},
        projectDir,
        probeVersion: (cmd) =>
          cmd === "opencode"
            ? { status: "ok", version }
            : { status: "ok", version: "git version 2.45.0" },
        bunVersion: "1.4.4",
      });
      expect(code).toBe(0);
      expect(
        out.some((line) => line.startsWith("WARN: opencode version") && line.includes(version)),
        `malformed opencode version ${version} must warn: ${JSON.stringify(out)}`,
      ).toBe(true);
      expect(
        out.some((line) => line.startsWith("WARN: bun version")),
        `valid bun 1.4.4 must not warn for ${version}`,
      ).toBe(false);
    }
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


describe("#1124 Unicode-adjacent mention boundaries", () => {
  test("mentionsFromText treats Unicode letters/digits as name runes on both sides", () => {
    expect(mentionsFromText("@aliceé hi")).toEqual([]);
    expect(mentionsFromText("é@alice hi")).toEqual([]);
    expect(mentionsFromText("请@alice查看")).toEqual([]);
    expect(mentionsFromText("@alice hi")).toEqual(["alice"]);
    expect(mentionsFromText("@alice- please check")).toEqual(["alice"]);
  });

  test("wakesMember does not wake on Unicode-adjacent @name", () => {
    for (const text of ["@aliceé hi", "é@alice hi", "请@alice查看"]) {
      expect(
        wakesMember({ from: "coordinator", text, mentions: [] }, "alice"),
        JSON.stringify(text),
      ).toBe(false);
    }
    expect(wakesMember({ from: "coordinator", text: "@alice hi", mentions: [] }, "alice")).toBe(true);
    expect(channelsFromText("é@#ops hi")).toEqual([]);
    expect(channelsFromText("@#ops hi")).toEqual(["ops"]);
  });
});


describe("#1152 inherited experimental/subagent_depth config fields", () => {
  test("CLI parseExperimentalPresent and doctor config handle own and empty fields", () => {
    const inherited = Object.create({ experimental: { todo: true, subagent_depth: 7 } }) as unknown;
    expect(parseExperimentalPresent(inherited)).toEqual({});
    expect(
      parseExperimentalPresent({ experimental: Object.create({ todo: true, subagent_depth: 7 }) }),
    ).toEqual({});
    expect(parseExperimentalPresent({ experimental: { todo: true, subagent_depth: 2 } })).toEqual({
      todo: true,
      subagentDepth: 2,
    });

    const root = makeTemp("1152-cli");
    const configPath = join(root, "opencode.json");
    writeFileSync(configPath, "{}");
    const info = collectDoctorInfo({
      env: { HOME: root, XDG_CONFIG_HOME: join(root, "cfg"), PATH: "" },
      projectDir: root,
      configPath,
      pluginPath: join(root, "missing.js"),
      probeVersion: () => "opencode v2.6.7",
    });
    expect(info.experimental).toEqual({ todo: "unknown", subagentDepth: "unknown" });
    expect(info.configError).toBeNull();
  });

  test("CLI config reader ignores Object.prototype.experimental and nested inherited fields", async () => {
    const root = makeTemp("1152-cli-config");
    const configPath = join(root, "opencode.json");
    writeFileSync(configPath, "{}");
    const info = await withPrototype({ experimental: { todo: true, subagent_depth: 7 } }, () =>
      collectDoctorInfo({
        env: { HOME: root, XDG_CONFIG_HOME: join(root, "cfg"), PATH: "" },
        projectDir: root,
        configPath,
        pluginPath: join(root, "missing.js"),
        probeVersion: () => "opencode v2.6.7",
      }),
    );
    expect(info.experimental).toEqual({ todo: "unknown", subagentDepth: "unknown" });

    writeFileSync(configPath, '{"experimental":{}}');
    const nested = await withPrototype({ todo: true, subagent_depth: 7 }, () =>
      collectDoctorInfo({
        env: { HOME: root, XDG_CONFIG_HOME: join(root, "cfg"), PATH: "" },
        projectDir: root,
        configPath,
        pluginPath: join(root, "missing.js"),
        probeVersion: () => "opencode v2.6.7",
      }),
    );
    expect(nested.experimental).toEqual({ todo: "unknown", subagentDepth: "unknown" });
  });

  test("plugin spawn-depth config ignores inherited experimental and inherited subagent_depth", async () => {
    const root = makeTemp("1152-plugin");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    const cfg = join(root, "cfg");
    const home = join(root, "home");
    for (const dir of [proj, xdg, cfg, home]) mkdirSync(dir, { recursive: true });
    setEnv("HOME", home);
    setEnv("XDG_DATA_HOME", xdg);
    setEnv("XDG_CONFIG_HOME", cfg);
    setEnv("OPENCODE_CONFIG", undefined);
    setEnv("OPENCODE_CONFIG_CONTENT", undefined);

    const run1 = createRun(proj, { goal: "inherited-experimental", runId: "cfg1", xdgDataHome: xdg });
    writeFileSync(join(proj, "opencode.json"), "{}");
    const h1 = setupPluginHarness(proj);
    try {
      const res = await withPrototype({ experimental: { subagent_depth: 0 } }, () =>
        toolByName(h1.tools, "swarm_add").execute(
          { runId: run1.runId, name: "carol", brief: "hi", model: { id: "m", providerID: "p" } },
          { agent: "coordinator", sessionID: "ses_coord" },
        ),
      );
      expect(textOf(res).startsWith("ERROR:")).toBe(false);
    } finally {
      h1.cleanup();
    }

    const run2 = createRun(proj, { goal: "inherited-depth", runId: "cfg2", xdgDataHome: xdg });
    writeFileSync(join(proj, "opencode.json"), '{"experimental":{}}');
    const h2 = setupPluginHarness(proj);
    try {
      const res = await withPrototype({ subagent_depth: 0 }, () =>
        toolByName(h2.tools, "swarm_add").execute(
          { runId: run2.runId, name: "dave", brief: "hi", model: { id: "m", providerID: "p" } },
          { agent: "coordinator", sessionID: "ses_coord" },
        ),
      );
      expect(textOf(res).startsWith("ERROR:")).toBe(false);
    } finally {
      h2.cleanup();
    }
  });
});


describe("#1154 inherited variant on plain model-ref objects", () => {
  test("CLI formatTierLine/normalizeWorkflowTiers ignore inherited variant", async () => {
    await withPrototype({ variant: "FORGED" }, async () => {
      expect(formatTierLine("t1", { id: "m", providerID: "p" })).toBe("t1=p/m");
      expect(
        normalizeWorkflowTiers({ workflowTiers: { t1: { id: "m", providerID: "p" } } }),
      ).toEqual([{ tier: "t1", ref: { id: "m", providerID: "p" } }]);
      expect(
        normalizeWorkflowTiers({ workflowTiers: { t2: { id: "m", providerID: "p", variant: "high" } } }),
      ).toEqual([{ tier: "t2", ref: { id: "m", providerID: "p", variant: "high" } }]);
    });
  });

  test("plugin swarm_model effort ignores inherited variant and resolves effort", async () => {
    const root = makeTemp("1154-plugin");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    setEnv("XDG_DATA_HOME", xdg);
    setEnv("XDG_CONFIG_HOME", join(root, "cfg"));
    const run = createRun(proj, { goal: "effort-pollution", runId: "var1", xdgDataHome: xdg });
    const harness = setupPluginHarness(proj);
    try {
      const result = await withPrototype({ variant: "FORGED" }, () =>
        toolByName(harness.tools, "swarm_model").execute(
          { runId: run.runId, model: { id: "m", providerID: "p" }, effort: "low" },
          { agent: "coordinator", sessionID: "ses_coord" },
        ),
      );
      const text = textOf(result);
      expect(text.startsWith("ERROR:")).toBe(false);
      expect(text).toContain('"variant":"low"');
    } finally {
      harness.cleanup();
    }
  });
});


describe("#1183 probe supervisor clears timeout timer on child exit", () => {
  test("target exiting within the 25ms drain grace before timeoutMs returns ok", () => {
    const root = makeTemp("1183-grace");
    const probe = join(root, "probe.sh");
    writeFileSync(
      probe,
      '#!/bin/sh\nsleep 0.12\nprintf "opencode v2.6.7\\n"\nexit 0\n',
    );
    chmodSync(probe, 0o755);
    for (let i = 0; i < 2; i += 1) {
      expect(defaultVersionProbe(probe, ["--version"], 140)).toEqual({
        status: "ok",
        version: "opencode v2.6.7",
      });
    }
  });
});


describe("#1184/#1188 SemVer version parsing", () => {
  test("#1184 prerelease+build dual-suffix versions are recognized by probe and doctor", async () => {
    expect(normalizeProbeResult("opencode v2.6.7-rc.1+build.1")).toEqual({
      status: "ok",
      version: "opencode v2.6.7-rc.1+build.1",
    });
    const root = makeTemp("1184-dual");
    const probe = join(root, "oc.sh");
    writeFileSync(probe, '#!/bin/sh\nprintf "opencode v2.6.7-rc.1+build.1\\n"\n');
    chmodSync(probe, 0o755);
    expect(defaultVersionProbe(probe, ["--version"])).toEqual({
      status: "ok",
      version: "opencode v2.6.7-rc.1+build.1",
    });
    const cap = captureIO({
      env: { HOME: root, XDG_CONFIG_HOME: join(root, "cfg"), PATH: "" },
      projectDir: root,
      configPath: join(root, "none.json"),
      pluginPath: join(root, "none.js"),
      probeVersion: (cmd, args) =>
        cmd === "opencode" ? defaultVersionProbe(probe, args) : { status: "not_found" },
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((line) => line === "opencode: opencode v2.6.7-rc.1+build.1")).toBe(true);
    expect(
      cap.out.some(
        (line) => line.startsWith("WARN: opencode version") && line.includes("v2.6.7-rc.1+build.1"),
      ),
    ).toBe(true);
  });

  test("#1188 leading-zero version components are rejected/unparsed and warn", async () => {
    expect(normalizeProbeResult("opencode v2.06.7").status).not.toBe("ok");
    const root = makeTemp("1188-leading-zero");
    const probe = join(root, "oc.sh");
    writeFileSync(probe, '#!/bin/sh\nprintf "opencode v2.06.7\\n"\n');
    chmodSync(probe, 0o755);
    const probed = defaultVersionProbe(probe, ["--version"]);
    expect(probed.status).toBe("unparsed");

    const cap = captureIO({
      env: { HOME: root, XDG_CONFIG_HOME: join(root, "cfg"), PATH: "" },
      projectDir: root,
      configPath: join(root, "none.json"),
      pluginPath: join(root, "none.js"),
      probeVersion: (cmd, args) =>
        cmd === "opencode" ? defaultVersionProbe(probe, args) : { status: "not_found" },
      bunVersion: "1.04.4",
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (line) =>
          line.startsWith("WARN: opencode --version output is not a recognizable version") &&
          line.includes("opencode v2.06.7"),
      ),
    ).toBe(true);
    expect(
      cap.out.some((line) => line.startsWith("WARN: bun version 1.04.4 is below the required >=1.4.4")),
    ).toBe(true);
  });
});


describe("#1185 trailing-hyphen exact member names in status incomplete", () => {
  test("status keys brief by registered exact name alice- and clears on bound completion", async () => {
    const root = makeTemp("1185-status");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(proj, { goal: "trailing hyphen", xdgDataHome: xdg });
    addMember(run.runDir, { name: "alice-", role: "worker" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice- do the task" }, opts);
    const env = { HOME: root, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: join(root, "cfg") };

    const before = captureIO({ env, projectDir: proj });
    expect(await main(["status", "--project", proj], before.io)).toBe(0);
    const runLineBefore = before.out.find((line) => line.startsWith(run.runId)) ?? "";
    expect(runLineBefore).toContain("incomplete=alice-");
    expect(before.out.some((line) => line.includes("member alice-"))).toBe(true);

    appendBoardMessage(
      run.runDir,
      { from: "alice-", text: "@coordinator [done] brief=#1 finished" },
      opts,
    );
    const after = captureIO({ env, projectDir: proj });
    expect(await main(["status", "--project", proj], after.io)).toBe(0);
    const runLineAfter = after.out.find((line) => line.startsWith(run.runId)) ?? "";
    expect(runLineAfter).toContain("incomplete=none");
  });

  test("exported incompleteMembers tracks exact trailing-hyphen name from board", () => {
    const before = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- do the task", mentions: ["alice"] },
    ]);
    expect(incompleteMembers(before)).toEqual(["alice-"]);
    const after = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- do the task", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(after)).toEqual([]);
  });
});


describe("#1186 tiers fail closed on corrupt/missing members.json", () => {
  test("tiers set/list/clear refuse corrupt and missing members.json without mutating run.json", async () => {
    const root = makeTemp("1186-tiers");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    const run = createRun(proj, { goal: "tiers gate", xdgDataHome: xdg });
    const env = { HOME: root, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: join(root, "cfg") };
    const runJsonPath = join(run.runDir, "run.json");
    const before = readFileSync(runJsonPath, "utf8");

    writeFileSync(join(run.runDir, "members.json"), "{ corrupt json");
    const setCap = captureIO({ env, projectDir: proj });
    const setCode = await main(
      ["tiers", run.runId, "flash", "magpie/group/muse-ember#high", "--project", proj],
      setCap.io,
    );
    expect(setCode).toBe(1);
    expect(setCap.err.some((line) => line.startsWith("ERROR:"))).toBe(true);
    expect(readFileSync(runJsonPath, "utf8")).toBe(before);

    const listCap = captureIO({ env, projectDir: proj });
    expect(await main(["tiers", run.runId, "--list", "--project", proj], listCap.io)).toBe(1);
    expect(listCap.out).toEqual([]);

    rmSync(join(run.runDir, "members.json"));
    const clearCap = captureIO({ env, projectDir: proj });
    expect(await main(["tiers", run.runId, "--clear", "flash", "--project", proj], clearCap.io)).toBe(1);
    expect(readFileSync(runJsonPath, "utf8")).toBe(before);

    const control = createRun(proj, { goal: "tiers control", xdgDataHome: xdg });
    const okCap = captureIO({ env, projectDir: proj });
    expect(
      await main(["tiers", control.runId, "flash", "magpie/group/muse-ember#high", "--project", proj], okCap.io),
    ).toBe(0);
    expect(okCap.out).toEqual(["flash=magpie/group/muse-ember#high"]);
  });
});


describe("#1187 checkPluginCandidate concurrent truncate-to-empty fails closed", () => {
  test("truncate/write race never yields plugin found", async () => {
    const root = makeTemp("1187-race");
    const proj = join(root, "proj");
    const pluginDir = join(proj, ".opencode", "plugins");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(join(root, "xdg-data"), { recursive: true });
    mkdirSync(join(root, "xdg-config"), { recursive: true });
    const candidate = join(pluginDir, "teamwork.js");
    writeFileSync(candidate, "(".repeat(2048));

    const writerScript = [
      'const fs = require("node:fs");',
      "const p = process.argv[1];",
      "const buf = Buffer.from(\"(\".repeat(2048));",
      "const fd = fs.openSync(p, \"w\");",
      "const end = Date.now() + 5000;",
      "while (Date.now() < end) {",
      "  fs.ftruncateSync(fd, 0);",
      "  fs.writeSync(fd, buf, 0, buf.length, 0);",
      "}",
      "fs.closeSync(fd);",
    ].join("\n");
    const writer = spawn(process.execPath, ["-e", writerScript, candidate], { stdio: "ignore" });
    let found = 0;
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const deadline = Date.now() + 3000;
      for (let i = 0; i < 250 && Date.now() < deadline && found === 0; i += 1) {
        const info = collectDoctorInfo({
          env: { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"), PATH: "" },
          configPath: join(root, "none.json"),
          projectDir: proj,
          pluginPath: candidate,
          probeVersion: () => "opencode v2.6.7",
        });
        if (info.pluginFound === true) found += 1;
      }
    } finally {
      writer.kill("SIGKILL");
      await new Promise((resolve) => writer.once("exit", resolve));
    }
    expect(found).toBe(0);
  });
});


describe("#1190 doctor reports real node probe and Bun node-compat", () => {
  test("missing node binary prints not found + WARN instead of Bun's process.version as node", async () => {
    const root = makeTemp("1190-missing");
    for (const dir of ["home", "xdg-data", "xdg-config", "proj"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    const cap = captureIO({
      env: {
        HOME: join(root, "home"),
        XDG_DATA_HOME: join(root, "xdg-data"),
        XDG_CONFIG_HOME: join(root, "xdg-config"),
        PATH: "",
      },
      projectDir: join(root, "proj"),
      configPath: join(root, "none.json"),
      pluginPath: join(root, "none.js"),
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain("node: not found");
    expect(cap.out).not.toContain(`node: ${process.version}`);
    expect(cap.out.some((line) => line.startsWith("WARN: node not found"))).toBe(true);
    expect(cap.out.some((line) => line.startsWith(`bun node-compat: ${process.version}`))).toBe(true);
  });

  test("real node binary on isolated PATH is probed and reported", async () => {
    const trustedRoot = mkdtempSync(join(homedir(), ".tw-r3-p3-node-"));
    tempRoots.push(trustedRoot);
    const bin = join(trustedRoot, "bin");
    mkdirSync(bin, { recursive: true });
    const fakeNode = join(bin, "node");
    writeFileSync(fakeNode, "#!/bin/sh\nprintf 'v99.1.2\\n'\n");
    chmodSync(fakeNode, 0o755);
    const root = makeTemp("1190-real");
    for (const dir of ["home", "xdg-data", "xdg-config", "proj"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    const cap = captureIO({
      env: {
        HOME: join(root, "home"),
        XDG_DATA_HOME: join(root, "xdg-data"),
        XDG_CONFIG_HOME: join(root, "xdg-config"),
        PATH: bin,
      },
      projectDir: join(root, "proj"),
      configPath: join(root, "none.json"),
      pluginPath: join(root, "none.js"),
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out).toContain("node: v99.1.2");
    expect(cap.out.some((line) => line.startsWith("WARN: node"))).toBe(false);
  });
});


describe("#1240 malformed brief=# bindings", () => {
  const brief = { seq: 1, from: "coordinator", text: "@alice brief one", mentions: ["alice"] };
  const rebrief = { seq: 3, from: "coordinator", text: "@alice brief two", mentions: ["alice"] };

  test("malformed binding tokens neither bind nor satisfy as legacy unbound", () => {
    const cases: Array<[string, unknown[], string[]]> = [
      [
        "suffix garbage #1x",
        [brief, { seq: 2, from: "alice", text: "@coordinator [done] brief=#1x x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "decimal #1.5",
        [brief, { seq: 2, from: "alice", text: "@coordinator [done] brief=#1.5 x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "leading zero #01",
        [brief, { seq: 2, from: "alice", text: "@coordinator [done] brief=#01 x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "negative #-1 after re-brief",
        [brief, rebrief, { seq: 4, from: "alice", text: "@coordinator [done] brief=#-1 x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "spaced # 1 after re-brief",
        [brief, rebrief, { seq: 4, from: "alice", text: "@coordinator [done] brief=# 1 x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "control valid stale #1 after re-brief",
        [brief, rebrief, { seq: 4, from: "alice", text: "@coordinator [done] brief=#1 x", mentions: ["coordinator"] }],
        ["alice"],
      ],
      [
        "control valid current #3 after re-brief",
        [brief, rebrief, { seq: 4, from: "alice", text: "@coordinator [done] brief=#3 x", mentions: ["coordinator"] }],
        [],
      ],
      [
        "control genuinely unbound completed",
        [brief, { seq: 2, from: "alice", text: "@coordinator [done] finished", mentions: ["coordinator"] }],
        [],
      ],
      [
        "control quoted binding later in summary stays unbound",
        [
          brief,
          rebrief,
          { seq: 4, from: "alice", text: "[done] updated parser; example: [done] brief=#1", mentions: [] },
        ],
        [],
      ],
    ];
    for (const [label, raw, expected] of cases) {
      expect(incompleteMembers(normalizeBoardMessages(raw)), label).toEqual(expected);
    }
  });
});


describe("P3 cli-run-ops regressions (#547 #546 #593 #592 #648)", () => {
  test("#547 kill fails closed on a missing board.jsonl with no member mutation", async () => {
    const projectDir = makeProject("547-kill");
    try {
      const handle = createRun(projectDir, { goal: "#547 kill missing board", xdgDataHome: xdgDir });
      rmSync(join(handle.runDir, "board.jsonl"));

      const kill = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["kill", handle.runId, "coordinator"], kill.io)).toBe(1);
      const err = kill.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err.toLowerCase()).toContain("board");
      expect(getMember(handle.runDir, "coordinator", { xdgDataHome: xdgDir }).state).toBe("waiting");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#547 tiers fails closed on a missing board.jsonl with no run.json mutation", async () => {
    const projectDir = makeProject("547-tiers");
    try {
      const handle = createRun(projectDir, { goal: "#547 tiers missing board", xdgDataHome: xdgDir });
      rmSync(join(handle.runDir, "board.jsonl"));

      const tiers = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["tiers", handle.runId, "fast", "p/m"], tiers.io)).toBe(1);
      const err = tiers.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err.toLowerCase()).toContain("board");
      expect(loadRun(handle.runDir, { xdgDataHome: xdgDir }).workflowTiers ?? {}).toEqual({});
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#546 add fails closed on a corrupt run.json and writes no member", async () => {
    const projectDir = makeProject("546-add");
    try {
      const handle = createRun(projectDir, { goal: "#546 add corrupt run", xdgDataHome: xdgDir });
      writeFileSync(join(handle.runDir, "run.json"), "{broken");

      const add = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["add", handle.runId, "beta"], add.io)).toBe(1);
      const err = add.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err).toContain("invalid JSON");
      expect(
        listMembers(handle.runDir, { xdgDataHome: xdgDir }).map((member) => member.name),
      ).not.toContain("beta");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#593 CLI monitor and plugin monitor_wait agree on legacy @Coordinator done author", async () => {
    const projectDir = makeProject("593-monitor-parity");
    try {
      const handle = createRun(projectDir, { goal: "#593 legacy @Coordinator done", xdgDataHome: xdgDir });
      writeFileSync(
        join(handle.runDir, "board.jsonl"),
        `${JSON.stringify({
          seq: 1,
          from: "@Coordinator",
          text: "[done] all done",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "done",
        })}\n`,
      );

      const harness = setupPlugin(projectDir);
      try {
        const waitResult = await toolByName(harness.tools, "monitor_wait").execute(
          { runId: handle.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses_p3_monitor_593" },
        );
        const waitText = resultText(waitResult);
        expect(waitText.startsWith("ERROR:")).toBe(false);
        const outcome = JSON.parse(waitText) as { outcome: string; reason?: string };
        expect(outcome.outcome).toBe("dormant");
        expect(outcome.reason).toBe("done");

        const monitor = captureIO({ env: cliEnv(), projectDir });
        expect(await main(["monitor", handle.runId], monitor.io)).toBe(0);
        expect(monitor.out).toEqual(["stall: none"]);
        expect(monitor.err).toEqual([]);
      } finally {
        harness.cleanup();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#592 CLI add --brief then swarm_add resume reuses the existing brief post", async () => {
    const projectDir = makeProject("592-brief-reuse");
    try {
      const handle = createRun(projectDir, { goal: "#592 brief reuse", xdgDataHome: xdgDir });
      const add = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["add", handle.runId, "w14", "--brief", "do work"], add.io)).toBe(4);
      expect(add.out[0]).toContain("added-unbound w14");

      const initialBoard = readBoard(handle.runDir, 0, { xdgDataHome: xdgDir });
      expect(initialBoard.map((message) => `${message.from}: ${message.text}`)).toEqual([
        "coordinator: @w14 do work",
      ]);
      expect(getMember(handle.runDir, "w14", { xdgDataHome: xdgDir }).sessionID).toBeNull();

      const harness = setupPlugin(projectDir);
      try {
        const result = await toolByName(harness.tools, "swarm_add").execute(
          { runId: handle.runId, name: "w14", brief: "do work" },
          { agent: "coordinator", sessionID: "ses_p3_coord_592" },
        );
        const text = resultText(result);
        expect(text.startsWith("ERROR:")).toBe(false);
        const parsed = JSON.parse(text) as { members?: Array<Record<string, unknown>> };
        const member = parsed.members?.[0];
        expect(member?.["createdSeq"]).toBe(1);

        const board = readBoard(handle.runDir, 0, { xdgDataHome: xdgDir });
        expect(board.map((message) => `${message.from}: ${message.text}`)).toEqual([
          "coordinator: @w14 do work",
        ]);

        const bound = getMember(handle.runDir, "w14", { xdgDataHome: xdgDir });
        expect(bound.sessionID).not.toBeNull();
        expect(harness.promptTexts.get(bound.sessionID ?? "") ?? "").toContain("briefSeq: 1");
      } finally {
        harness.cleanup();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#648 CLI status strips all leading @ from legacy done authors in incompleteMembers", async () => {
    const projectDir = makeProject("648-status-at");
    try {
      for (const author of ["alice", "@@alice"] as const) {
        const handle = createRun(projectDir, {
          goal: `#648 status ${author}`,
          xdgDataHome: xdgDir,
        });
        writeFileSync(
          join(handle.runDir, "board.jsonl"),
          `${JSON.stringify({
            seq: 1,
            from: "coordinator",
            text: "@alice brief one",
            mentions: ["alice"],
            kind: "message",
          })}\n${JSON.stringify({
            seq: 2,
            from: author,
            text: "@coordinator [done] brief=#1",
            kind: "done",
          })}\n`,
        );

        const status = captureIO({ env: cliEnv(), projectDir });
        expect(await main(["status"], status.io)).toBe(0);
        const line = status.out.find((candidate) => candidate.startsWith(`${handle.runId} `));
        expect(line).toBeDefined();
        expect(line).toContain("messages=2 incomplete=none");
        expect(line).not.toContain("incomplete=alice");
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

