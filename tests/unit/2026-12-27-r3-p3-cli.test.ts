import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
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
  collectDoctorInfo,
  defaultVersionProbe,
  formatTierLine,
  incompleteMembers,
  main,
  normalizeBoardMessages,
  normalizeProbeResult,
  normalizeWorkflowTiers,
  parseExperimentalPresent,
  type CliIO,
} from "../../src/cli/index.ts";
import {
  addMember,
  appendBoardMessage,
  channelsFromText,
  createChannel,
  createRun,
  getMember,
  mentionsFromText,
  readBoard,
  readBoardForChannel,
  subscribeMember,
  wakesMember,
} from "../../src/core/index.ts";
import plugin, {
  type PluginContext,
  type ToolDefinition,
  type ToolResult,
} from "../../src/plugin/index.ts";

// Wave 2026-12-27-r3 cluster p3-cli regression tests:
// #1124 Unicode-adjacent mention boundary (core)
// #1152 inherited experimental/subagent_depth config reads (CLI + plugin)
// #1154 inherited variant reads on plain model-ref objects (CLI + plugin)
// #1183 probe supervisor timeout timer cleared on child exit (CLI)
// #1184 SemVer prerelease+build accepted by SEMVERISH (CLI)
// #1185 trailing-hyphen exact member names in status incomplete derivation (CLI)
// #1186 tiers fail closed on corrupt/missing members.json (CLI)
// #1187 plugin candidate truncate-to-empty concurrent read rejected (CLI)
// #1188 leading-zero SemVer components rejected (CLI)
// #1190 doctor probes real node instead of reporting Bun's process.version as node (CLI)
// #1203 CLI add --brief posts on the new member's home channel main (CLI)
// #1240 malformed brief=# tokens are neither valid bindings nor legacy unbound completions (CLI)

const temps: string[] = [];
const envSaved = new Map<string, string | undefined>();

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tw-r3-p3-cli-${prefix}-`));
  temps.push(dir);
  return dir;
}

function rememberEnv(key: string): void {
  if (!envSaved.has(key)) envSaved.set(key, process.env[key]);
}

function setEnv(key: string, value: string | undefined): void {
  rememberEnv(key);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of envSaved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envSaved.clear();
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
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

async function withPrototype<T>(
  props: Record<string, unknown>,
  body: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  try {
    return await body();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, descriptor);
    }
  }
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

interface PluginHarness {
  tools: Map<string, ToolDefinition>;
  cleanup: () => unknown;
  switchModels: unknown[];
}

let pluginSessionCounter = 0;

function setupPluginHarness(projectDir: string): PluginHarness {
  const tools = new Map<string, ToolDefinition>();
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
      create: async () => {
        pluginSessionCounter += 1;
        return { id: `ses_created_${pluginSessionCounter}` };
      },
      prompt: async () => ({}),
      wait: async () => ({}),
      get: async () => ({
        id: "ses_coord",
        agent: "coordinator",
        tokens: { input: 0, output: 0, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      }),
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
  return { tools, cleanup, switchModels };
}

function toolByName(tools: Map<string, ToolDefinition>, name: string): ToolDefinition {
  const found = tools.get(name);
  if (found === undefined) throw new Error(`plugin tool missing: ${name}`);
  return found;
}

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

  test("#1188 leading-zero injected opencode version warns against baseline", async () => {
    const root = makeTemp("1188-injected");
    const cap = captureIO({
      env: { HOME: root, PATH: "" },
      projectDir: root,
      configPath: join(root, "none.json"),
      pluginPath: join(root, "none.js"),
      probeVersion: (cmd) =>
        cmd === "opencode" ? { status: "ok", version: "opencode v2.06.7" } : { status: "not_found" },
      bunVersion: "1.4.4",
    });
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(
      cap.out.some(
        (line) => line.startsWith("WARN: opencode version") && line.includes("opencode v2.06.7"),
      ),
    ).toBe(true);
    expect(cap.out.some((line) => line.startsWith("WARN: bun version"))).toBe(false);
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
    const opts = { xdgDataHome: xdg };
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
    temps.push(trustedRoot);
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

describe("#1203 CLI add --brief posts on member home channel main", () => {
  test("brief lands on main even when coordinator is subscribed to a custom channel", async () => {
    const root = makeTemp("1203-brief");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(proj, { goal: "channel parity", xdgDataHome: xdg });
    createChannel(run.runDir, { name: "ops" }, opts);
    subscribeMember(run.runDir, "coordinator", "ops", opts);
    expect(getMember(run.runDir, "coordinator", opts).channels).toEqual(["ops"]);

    const env = { HOME: root, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: join(root, "cfg") };
    const cap = captureIO({ env, projectDir: proj });
    expect(
      await main(["add", run.runId, "alice", "--brief", "cli brief", "--project", proj], cap.io),
    ).toBe(4);
    const board = readBoard(run.runDir, 0, opts);
    expect(board.map((message) => ({ channel: message.channel, text: message.text }))).toEqual([
      { channel: "main", text: "@alice cli brief" },
    ]);
    expect(readBoardForChannel(run.runDir, "main", 0, opts).map((m) => m.text)).toEqual([
      "@alice cli brief",
    ]);
    expect(getMember(run.runDir, "alice", opts).channels).toEqual([]);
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
