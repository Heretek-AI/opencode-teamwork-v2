import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const DIST_PLUGIN = join(REPO_ROOT, "dist", "plugin", "index.js");
const DIST_CLI = join(REPO_ROOT, "dist", "cli", "index.js");

interface CapturedRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function npmArgv(args: readonly string[]): readonly string[] {
  // Run npm's JS CLI under the current Bun runtime when the npm shim on
  // PATH resolves to a JavaScript entrypoint, so packaging checks do not
  // require an undeclared Node on PATH (#1198).
  const delimiter = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32" ? ["npm.cmd", "npm"] : ["npm"];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      try {
        const target = realpathSync(candidate);
        if (target.endsWith(".js") || target.endsWith(".cjs") || target.endsWith(".mjs")) {
          return [process.execPath, target, ...args];
        }
      } catch {
        continue;
      }
    }
  }
  return ["npm", ...args];
}

function runCaptured(
  argv: readonly string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): CapturedRun {
  const result = spawnSync(argv[0] as string, [...argv.slice(1)], {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function expectRunOk(run: CapturedRun, label: string): void {
  if (run.status !== 0) {
    throw new Error(
      `${label} failed (exit ${run.status})\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
    );
  }
}

const EXPECTED_PACKED_PATHS = [
  "AGENTS.md",
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "agents/coordinator.md",
  "agents/monitor.md",
  "agents/narrator.md",
  "agents/verifier.md",
  "agents/worker.md",
  "agents/teamwork-auditor.md",
  "agents/teamwork-challenger.md",
  "agents/teamwork-critic.md",
  "agents/teamwork-dependency.md",
  "agents/teamwork-explorer.md",
  "agents/teamwork-implementer.md",
  "agents/teamwork-interviewer.md",
  "agents/teamwork-orchestrator.md",
  "agents/teamwork-reviewer.md",
  "agents/teamwork-spec-miner.md",
  "agents/teamwork-spec-reviewer.md",
  "agents/teamwork-test-writer.md",
  "agents/teamwork-victory-auditor.md",
  "agents/teamwork-worker.md",
  "agents/teamwork.md",
  "dist/cli/index.d.ts",
  "dist/cli/index.js",
  "dist/core/index.d.ts",
  "dist/core/index.js",
  "dist/plugin/index.d.ts",
  "dist/plugin/index.js",
  "dist/tui/index.js",
  "docs/GROUND_TRUTH.md",
  "package.json",
  "src/cli/index.ts",
  "src/core/index.ts",
  "src/plugin/index.ts",
  "src/plugin/mention-wake.ts",
  "src/plugin/shared.ts",
  "src/plugin/stall-check.ts",
  "src/plugin/teamwork-plan.ts",
  "src/plugin/teamwork-reports.ts",
  "src/plugin/ui-bridge.ts",
  "src/plugin/ui-contract.ts",
  "src/plugin/verifier-watch.ts",
];

const RUNTIME_DEP_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
] as const;

let scratch = "";
let alonePlugin = "";
let aloneCli = "";
let projectDir = "";
let xdgDataHome = "";

beforeAll(() => {
  const build = runCaptured(["bun", "run", "build"]);
  expectRunOk(build, "bun run build");
  expect(existsSync(DIST_PLUGIN)).toBe(true);
  expect(existsSync(DIST_CLI)).toBe(true);

  scratch = mkdtempSync(join(tmpdir(), "teamwork-dist-packaging-"));
  // Plugin alone in its own dir; CLI alone in its own dir. Neither dir
  // contains core/, src/, or a package.json — a lone copy must not resolve
  // anything outside the single file.
  const pluginDir = join(scratch, "plugin-alone");
  const cliDir = join(scratch, "cli-alone");
  projectDir = join(scratch, "project");
  xdgDataHome = join(scratch, "xdg-data");
  alonePlugin = join(pluginDir, "teamwork.js");
  aloneCli = join(cliDir, "cli.js");
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  copyFileSync(DIST_PLUGIN, alonePlugin);
  copyFileSync(DIST_CLI, aloneCli);
}, 180_000);

afterAll(() => {
  if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
});

describe("shipped dist entries load standalone", () => {
  test("dist/plugin/index.js copied alone imports and registers the 26 tools with teamwork namespace + codemode:false", () => {
    const script = [
      "const mod = await import(process.env.TEAMWORK_DIST_PLUGIN);",
      "const p = mod.default;",
      "const tools = [];",
      "const namespaceNames = [];",
      "const editor = { namespace(ns) { namespaceNames.push(ns && ns.name); }, add(t) { tools.push({ name: t.name, namespace: t.options && t.options.namespace, codemode: t.options && t.options.codemode }); } };",
      "let cleanupType = 'none';",
      "try {",
      "  const cleanup = p.setup({ tool: { transform(fn) { fn(editor); } } });",
      "  cleanupType = typeof cleanup;",
      "} catch (error) {",
      "  console.log(JSON.stringify({ setupError: String(error) }));",
      "  process.exit(3);",
      "}",
      "console.log(JSON.stringify({",
      "  type: typeof p,",
      "  id: p.id,",
      "  setup: typeof p.setup,",
      "  cleanupType,",
      "  namespaceNames,",
      "  tools,",
      "}));",
    ].join("\n");
    const run = runCaptured(["bun", "-e", script], {
      env: { TEAMWORK_DIST_PLUGIN: alonePlugin },
    });
    expectRunOk(run, "import copied-alone dist plugin");
    const lines = run.stdout.trim().split("\n");
    const summary = JSON.parse(lines[lines.length - 1] as string) as {
      type: string;
      id: string;
      setup: string;
      cleanupType: string;
      namespaceNames: unknown[];
      tools: Array<{ name: unknown; namespace: unknown; codemode: unknown }>;
    };
    expect(summary.type).toBe("object");
    expect(summary.id).toBe("opencode-teamwork");
    expect(summary.setup).toBe("function");
    expect(summary.cleanupType).toBe("function");
    expect(summary.namespaceNames).toContain("teamwork");
    const bundledNames = summary.tools.map((tool) => tool.name);
    expect(new Set(bundledNames).size).toBe(bundledNames.length);
    expect(new Set(bundledNames)).toEqual(
      new Set([
        "ping",
        "run_create",
        "run_list",
        "board_post",
        "board_read",
        "board_wait",
        "view_write",
        "plan_write",
        "swarm_add",
        "swarm_status",
        "swarm_kill",
        "swarm_prompt",
        "swarm_model",
        "swarm_models",
        "swarm_title",
        "swarm_channel",
        "monitor_wait",
        "workflow_run",
        "workflow_status",
        "start",
        "interview",
        "plan",
        "spawn",
        "rotate",
        "gate",
        "status",
      ]),
    );
    for (const tool of summary.tools) {
      expect(tool.namespace).toBe("teamwork");
      expect(tool.codemode).toBe(false);
    }
  }, 60_000);

  test("dist/plugin/index.js copied alone executes the shipped ping tool", () => {
    const nonce = "dist-ping-637";
    const script = [
      "const mod = await import(process.env.TEAMWORK_DIST_PLUGIN);",
      "const p = mod.default;",
      "const tools = [];",
      "const editor = { namespace() {}, add(t) { tools.push(t); } };",
      "let setupError = null;",
      "try { p.setup({ tool: { transform(fn) { fn(editor); } } }); } catch (error) { setupError = String(error); }",
      "if (setupError !== null) { console.log(JSON.stringify({ setupError })); process.exit(3); }",
      "const ping = tools.find((t) => t.name === 'ping');",
      "if (!ping) { console.log(JSON.stringify({ missing: 'ping' })); process.exit(4); }",
      "const result = await ping.execute({ message: process.env.TEAMWORK_PING_NONCE });",
      "console.log(JSON.stringify({ setupError, result }));",
    ].join("\n");
    const run = runCaptured(["bun", "-e", script], {
      env: { TEAMWORK_DIST_PLUGIN: alonePlugin, TEAMWORK_PING_NONCE: nonce },
    });
    expectRunOk(run, "execute shipped dist ping copied alone");
    const lines = run.stdout.trim().split("\n");
    const summary = JSON.parse(lines[lines.length - 1] as string) as {
      setupError: unknown;
      result?: { content?: unknown };
    };
    expect(summary.setupError).toBeNull();
    expect(summary.result?.content).toEqual([{ type: "text", text: `pong:${nonce}` }]);
  }, 60_000);

  test("package.json exports.default + bin resolve to the shipped dist entries and execute", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      exports?: Record<string, Record<string, string>>;
      bin?: Record<string, string>;
    };
    const defaultRel = pkg.exports?.["."]?.["default"];
    const binRel = pkg.bin?.["opencode-teamwork"];
    expect(defaultRel).toBe("./dist/plugin/index.js");
    expect(binRel).toBe("./dist/cli/index.js");
    const resolvedPlugin = resolve(REPO_ROOT, defaultRel as string);
    const resolvedBin = resolve(REPO_ROOT, binRel as string);
    expect(resolvedPlugin).toBe(DIST_PLUGIN);
    expect(resolvedBin).toBe(DIST_CLI);
    expect(existsSync(resolvedPlugin)).toBe(true);
    const binFirstLine = ((): string => {
      const fd = openSync(resolvedBin, "r");
      try {
        const head = Buffer.alloc(64);
        const n = readSync(fd, head, 0, head.length, 0);
        return head.toString("utf8", 0, n).split("\n")[0] ?? "";
      } finally {
        closeSync(fd);
      }
    })();
    expect(binFirstLine).toBe("#!/usr/bin/env bun");
    {
      const binFd = openSync(resolvedBin, "r");
      try {
        expect(fstatSync(binFd).mode & 0o777).toBe(0o755);
      } finally {
        closeSync(binFd);
      }
    }
    const directExec = runCaptured([resolvedBin, "--version"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(directExec, "direct exec of shipped bin --version");
    expect(directExec.stdout.trim()).toBe("1.5.1");
    const script = [
      "const mod = await import(process.env.TEAMWORK_DIST_PLUGIN);",
      "const p = mod.default;",
      "console.log(JSON.stringify({ id: p.id, setup: typeof p.setup }));",
    ].join("\n");
    const run = runCaptured(["bun", "-e", script], {
      env: { TEAMWORK_DIST_PLUGIN: resolvedPlugin },
    });
    expectRunOk(run, "import exports.default dist plugin in place");
    const lines = run.stdout.trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1] as string)).toEqual({
      id: "opencode-teamwork",
      setup: "function",
    });
    const version = runCaptured(["bun", resolvedBin, "--version"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(version, "exports bin --version");
    expect(version.stdout.trim()).toBe("1.5.1");
  }, 60_000);

  test("package.json main/types fallback + exports.types exist and build emits declarations", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      main?: string;
      types?: string;
      exports?: Record<string, Record<string, string>>;
      files?: string[];
    };
    expect(pkg.main).toBe("./dist/plugin/index.js");
    expect(pkg.types).toBe("./dist/plugin/index.d.ts");
    const dot = pkg.exports?.["."];
    expect(dot?.["types"]).toBe("./dist/plugin/index.d.ts");
    expect(dot?.["bun"]).toBe("./src/plugin/index.ts");
    expect(dot?.["default"]).toBe("./dist/plugin/index.js");
    for (const rel of [
      "dist/plugin/index.d.ts",
      "dist/core/index.d.ts",
      "dist/cli/index.d.ts",
    ]) {
      expect(pkg.files).toContain(rel);
      const dtsPath = join(REPO_ROOT, rel);
      expect(existsSync(dtsPath)).toBe(true);
      expect(readFileSync(dtsPath, "utf8").length).toBeGreaterThan(0);
    }
    expect(readFileSync(join(REPO_ROOT, "dist/plugin/index.d.ts"), "utf8")).toContain("setup");
    const buildCfg = JSON.parse(readFileSync(join(REPO_ROOT, "tsconfig.build.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    const checkCfg = JSON.parse(readFileSync(join(REPO_ROOT, "tsconfig.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    expect(buildCfg.compilerOptions["exactOptionalPropertyTypes"]).toBe(true);
    expect(buildCfg.compilerOptions["exactOptionalPropertyTypes"]).toBe(
      checkCfg.compilerOptions["exactOptionalPropertyTypes"],
    );
    expect(buildCfg.compilerOptions["declaration"]).toBe(true);
  }, 60_000);

  test("dist/cli/index.js copied alone runs --help", () => {
    const run = runCaptured(["bun", aloneCli, "--help"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(run, "copied-alone dist cli --help");
    expect(run.stdout.startsWith("Usage: opencode-teamwork")).toBe(true);
  }, 60_000);

  test("dist/cli/index.js copied alone creates and lists a run (bundled core loader)", () => {
    const env = { XDG_DATA_HOME: xdgDataHome };
    const create = runCaptured(
      ["bun", aloneCli, "run", "create", "dist packaging probe", "--project", projectDir],
      { cwd: projectDir, env },
    );
    expectRunOk(create, "copied-alone dist cli run create");
    const match = /runId:\s*(\S+)/.exec(create.stdout);
    expect(match).not.toBeNull();
    const runId = (match as RegExpExecArray)[1] as string;
    const status = runCaptured(
      ["bun", aloneCli, "status", "--project", projectDir],
      { cwd: projectDir, env },
    );
    expectRunOk(status, "copied-alone dist cli status");
    expect(status.stdout).toContain(runId);
  }, 60_000);

  test("dist/cli/index.js copied alone preserves OS exit codes: success 0, usage 2, runtime 1, stall 3", () => {
    const exitProject = join(scratch, "exit-project");
    const xdg = join(scratch, "exit-xdg");
    mkdirSync(exitProject, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const env = { XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };

    const version = runCaptured(["bun", aloneCli, "--version"], { cwd: exitProject, env });
    expect(version.status, `stdout=${version.stdout} stderr=${version.stderr}`).toBe(0);
    expect(version.stdout.trim()).toBe("1.5.1");

    const usage = runCaptured(["bun", aloneCli, "bogus-a5-cmd"], { cwd: exitProject, env });
    expect(usage.status, `stdout=${usage.stdout} stderr=${usage.stderr}`).toBe(2);
    expect(usage.stderr).toContain("Usage:");

    const runtime = runCaptured(["bun", aloneCli, "board", "no-such-run"], {
      cwd: exitProject,
      env,
    });
    expect(runtime.status, `stdout=${runtime.stdout} stderr=${runtime.stderr}`).toBe(1);
    expect(runtime.stderr).toStartWith("ERROR:");

    const created = runCaptured(["bun", aloneCli, "run", "create", "dist exit stall"], {
      cwd: exitProject,
      env,
    });
    expect(created.status, `stdout=${created.stdout} stderr=${created.stderr}`).toBe(0);
    const runIdLine = created.stdout.split("\n").find((line) => line.startsWith("runId: "));
    if (!runIdLine) {
      throw new Error(`dist CLI run create printed no runId line: stdout=${created.stdout}`);
    }
    const runId = runIdLine.slice("runId: ".length).trim();

    const stall = runCaptured(["bun", aloneCli, "monitor", runId], { cwd: exitProject, env });
    expect(stall.status, `stdout=${stall.stdout} stderr=${stall.stderr}`).toBe(3);
    expect(stall.stdout).toContain("stall: idle waitingOn=coordinator");
  }, 120_000);

  test("packed tarball carries bin with shebang in 0755 mode; unpacked bin directly executes --version", () => {
    const packDir = join(scratch, "pack");
    const unpackDir = join(scratch, "unpacked");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(unpackDir, { recursive: true });
    const pack = runCaptured(npmArgv(["pack", "--pack-destination", packDir]));
    expectRunOk(pack, "npm pack");
    const tarballName = readdirSync(packDir).find((entry) => entry.endsWith(".tgz"));
    if (!tarballName) throw new Error(`npm pack produced no tarball in ${packDir}`);
    const tarball = join(packDir, tarballName);
    const listing = runCaptured(["tar", "-tzf", tarball]);
    expectRunOk(listing, "tar -tzf packed tarball");
    expect(listing.stdout).toContain("package/dist/cli/index.js");
    const unpack = runCaptured(["tar", "-xzf", tarball, "-C", unpackDir]);
    expectRunOk(unpack, "unpack packed tarball");
    const unpackedBin = join(unpackDir, "package", "dist", "cli", "index.js");
    const binFd = openSync(unpackedBin, "r");
    let firstLine: string;
    try {
      const unpackedMode = fstatSync(binFd).mode & 0o777;
      expect(
        unpackedMode,
        `packed tarball bin mode expected 0755, got ${unpackedMode.toString(8)}`,
      ).toBe(0o755);
      const head = Buffer.alloc(64);
      const readCount = readSync(binFd, head, 0, head.length, 0);
      firstLine = head.toString("utf8", 0, readCount).split("\n")[0] ?? "";
    } finally {
      closeSync(binFd);
    }
    expect(firstLine).toBe("#!/usr/bin/env bun");
    const viaBun = runCaptured(["bun", unpackedBin, "--version"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(viaBun, "unpacked bin via bun --version");
    expect(viaBun.stdout.trim()).toBe("1.5.1");
    const direct = runCaptured([unpackedBin, "--version"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(direct, "unpacked bin direct exec --version");
    expect(direct.stdout.trim()).toBe("1.5.1");
  }, 180_000);

  test("scripts/build.mjs keeps stdout empty and routes build progress to stderr", () => {
    const build = runCaptured([process.execPath, "scripts/build.mjs"], { cwd: REPO_ROOT });
    expectRunOk(build, "bun scripts/build.mjs");
    expect(build.stdout).toBe("");
    expect(build.stderr).toContain("Bundled");
    expect(build.stderr).toContain("build: ok");
  }, 120_000);

  test("every source file that a packed source file imports is packed too", () => {
    const packed = new Set<string>(EXPECTED_PACKED_PATHS);
    const missing: string[] = [];
    for (const file of EXPECTED_PACKED_PATHS.filter((path) => path.startsWith("src/"))) {
      for (const [, target = ""] of readFileSync(join(REPO_ROOT, file), "utf8").matchAll(/ from "(\.[^"]+)\.js"/g)) {
        const imported = join(file, "..", `${target}.ts`).replaceAll("\\", "/");
        if (!packed.has(imported)) missing.push(`${file} imports ${imported}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("npm pack --dry-run --json emits pure JSON with the exact 45-file set, empty runtime dependency fields and pinned devDependencies", () => {
    const pack = runCaptured(npmArgv(["pack", "--dry-run", "--json"]), { cwd: REPO_ROOT });
    expectRunOk(pack, "npm pack --dry-run --json");
    const parsed = JSON.parse(pack.stdout) as Array<{ files?: Array<{ path: string }> }>;
    expect(Array.isArray(parsed)).toBe(true);
    const paths = (parsed[0]?.files ?? []).map((file) => file.path).sort();
    const expected = [...EXPECTED_PACKED_PATHS].sort();
    expect(expected).toHaveLength(45);
    expect(paths).toEqual(expected);
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    for (const field of RUNTIME_DEP_FIELDS) {
      const value = pkg[field];
      if (Array.isArray(value)) {
        expect(value, `${field} must be empty`).toHaveLength(0);
      } else {
        expect(
          Object.keys((value ?? {}) as Record<string, unknown>),
          `${field} must be empty or absent`,
        ).toEqual([]);
      }
    }
    expect(pkg["devDependencies"]).toEqual({
      "@types/bun": "1.4.4",
      typescript: "7.1.2",
    });
  }, 180_000);

  test("both release checks accept the tarball this package really makes, and refuse one with a stray file (#1436)", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "publish.yml"), "utf8");
    const scripts = [...workflow.matchAll(/node <<'NODE'\n([\s\S]*?)\n {10}NODE\n/g)].map((match) => match[1] ?? "");
    const packCheck = scripts.find((script) => script.includes("release-pack: "));
    const tarballCheck = scripts.find((script) => script.includes("verify-release: "));
    if (packCheck === undefined || tarballCheck === undefined) throw new Error("publish.yml has no release checks");
    const temp = join(scratch, "release-temp");
    const release = join(temp, "release");
    mkdirSync(release, { recursive: true });
    const pack = runCaptured(npmArgv(["pack", "--ignore-scripts", "--json", "--pack-destination", release]));
    expectRunOk(pack, "npm pack");
    const listing = join(temp, "pack-release.json");
    writeFileSync(listing, pack.stdout);
    const env = {
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: join(temp, "output"),
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_WORKSPACE: REPO_ROOT,
      GITHUB_REPOSITORY: "Heretek-AI/opencode-teamwork-v2",
    };
    const run = (script: string): CapturedRun => {
      const file = join(temp, "check.cjs");
      writeFileSync(file, script);
      return runCaptured([process.execPath, file], { env });
    };
    expectRunOk(run(packCheck), "release-pack");
    expectRunOk(run(tarballCheck), "verify-release");

    const packed = JSON.parse(pack.stdout) as Array<{ files: Array<{ path: string }> }>;
    packed[0]?.files.push({ path: "secrets.txt" });
    writeFileSync(listing, JSON.stringify(packed));
    const refused = run(packCheck);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("unexpected: secrets.txt");
  }, 60_000);

  test("package.json pins engines.bun and the preinstall bun-floor guard", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      engines?: { bun?: unknown };
      scripts?: Record<string, unknown>;
    };
    expect(pkg.engines?.bun).toBe(">=1.4.4");
    const preinstall = pkg.scripts?.["preinstall"];
    expect(typeof preinstall).toBe("string");
    expect(preinstall).toContain("bun");
    expect(preinstall).toContain("1.4.4");
    expect(preinstall).toContain("requires bun >=1.4.4");
    expect(preinstall).toContain("process.exit(1)");
  });
});

describe("package.json Bun-only scripts", () => {
  test("lint/build/preinstall/prepare/prepack/typecheck invoke bun, not node", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};
    for (const name of ["lint", "build", "preinstall", "prepare", "prepack", "typecheck"]) {
      const value = scripts[name];
      expect(typeof value, `scripts.${name}`).toBe("string");
      expect(String(value), `scripts.${name}`).not.toMatch(/(^|[;&|]\s*|\s)node(\s|$)/);
    }
    expect(scripts["lint"]).toBe("bun scripts/lint.mjs");
    expect(scripts["build"]).toBe("bun scripts/build.mjs");
    expect(scripts["prepare"]).toBe("bun scripts/build.mjs");
    expect(scripts["prepack"]).toBe("bun scripts/build.mjs");
    expect(String(scripts["typecheck"])).toContain("bun");
  });
});

const PREINSTALL_ERROR =
  "opencode-teamwork-v2 requires bun >=1.4.4 on PATH: its opencode-teamwork bin runs under a bun shebang and dies exit 127 on node-only machines. Install bun from https://bun.sh and retry.";

function runPreinstallWithVersion(version: string): CapturedRun {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, unknown>;
  };
  const script = pkg.scripts?.["preinstall"];
  if (typeof script !== "string" || script === "") {
    throw new Error("package.json scripts.preinstall must be a non-empty string");
  }
  const dir = mkdtempSync(join(tmpdir(), "teamwork-preinstall-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const fakeBun = join(binDir, "bun");
    const realBun = process.execPath;
    writeFileSync(
      fakeBun,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' ${JSON.stringify(version)}
  exit 0
fi
exec "$TEAMWORK_REAL_BUN" "$@"
`,
    );
    chmodSync(fakeBun, 0o755);
    const result = spawnSync("sh", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        TEAMWORK_REAL_BUN: realBun,
      },
      encoding: "utf8",
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("preinstall semver floor guard", () => {
  test("accepts floor and above versions including prerelease and build suffixes", () => {
    for (const version of [
      "1.4.4",
      "1.4.5",
      "2.0.0",
      "1.4.5-canary.1",
      "1.4.4+build.1",
      "2.0.0-rc.1",
      "1.4.4+meta",
      "1.5.0-alpha.1",
    ]) {
      const run = runPreinstallWithVersion(version);
      expect(run.status, `version ${version} stderr=${run.stderr}`).toBe(0);
      expect(run.stderr, `version ${version}`).toBe("");
    }
  });

  test("rejects below-floor and malformed versions with original message and exit 1", () => {
    for (const version of [
      "1.4.3",
      "1.4.4-canary.1",
      "1.4.4-rc.1",
      "1.5",
      "v1.4.4",
      "1.4.4.0",
      "1.4.4.",
      "01.4.4",
      "1.5.04",
      "1.4.4e0",
    ]) {
      const run = runPreinstallWithVersion(version);
      expect(run.status, `version ${version} stderr=${run.stderr}`).toBe(1);
      expect(run.stderr, `version ${version}`).toContain(PREINSTALL_ERROR);
    }
  });
});

function extractPackagingGuardScript(ciYml: string): string {
  const marker = "node -e '";
  const markerAt = ciYml.indexOf(marker);
  if (markerAt === -1) {
    throw new Error("could not locate node -e ' packaging guard in .github/workflows/ci.yml");
  }
  const lineStart = ciYml.lastIndexOf("\n", markerAt) + 1;
  const indentPrefix = ciYml.slice(lineStart, markerAt);
  const rawLines = ciYml.slice(markerAt + marker.length).split("\n");
  const bodyLines: string[] = [];
  let closed = false;
  for (const rawLine of rawLines) {
    if (rawLine.trim() === "'") {
      closed = true;
      break;
    }
    bodyLines.push(
      rawLine.startsWith(indentPrefix) ? rawLine.slice(indentPrefix.length) : rawLine,
    );
  }
  if (!closed) throw new Error("could not locate closing single quote for CI packaging guard");
  const script = bodyLines.join("\n");
  if (!script.includes("pack.json") || !script.includes("package.json")) {
    throw new Error("extracted CI packaging guard script is missing expected file reads");
  }
  return script;
}

function isEmptyRuntimeDepField(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0;
  return false;
}

function runPackagingGuardFixture(
  script: string,
  packageJson: Record<string, unknown>,
): CapturedRun {
  const root = mkdtempSync(join(tmpdir(), "teamwork-pack-guard-"));
  try {
    writeFileSync(
      join(root, "pack.json"),
      JSON.stringify([{ files: EXPECTED_PACKED_PATHS.map((path) => ({ path })) }]),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify(packageJson, null, 2) + "\n");
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: root },
      timeout: 15_000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function clonePackageJson(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function updateDevDependencies(
  pkg: Record<string, unknown>,
  update: (deps: Record<string, string>) => void,
): void {
  const current = pkg["devDependencies"];
  const deps: Record<string, string> =
    typeof current === "object" && current !== null && !Array.isArray(current)
      ? { ...(current as Record<string, string>) }
      : {};
  update(deps);
  pkg["devDependencies"] = deps;
}

describe("CI packaging guard fixture contract", () => {
  const ciYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const guardScript = extractPackagingGuardScript(ciYml);
  const basePackage = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
  ) as Record<string, unknown>;

  test("current package.json keeps runtime dependency fields empty/absent and exact devDependency pins", () => {
    expect(EXPECTED_PACKED_PATHS).toHaveLength(45);
    for (const field of RUNTIME_DEP_FIELDS) {
      const value = basePackage[field];
      expect(
        isEmptyRuntimeDepField(value),
        `${field} must be empty or absent, got ${JSON.stringify(value)}`,
      ).toBe(true);
    }
    expect(basePackage["devDependencies"]).toEqual({
      "@types/bun": "1.4.4",
      typescript: "7.1.2",
    });
  });

  test("CI packaging guard accepts the clean package fixture and empty runtime dependency containers", () => {
    const clean = runPackagingGuardFixture(guardScript, clonePackageJson(basePackage));
    expect(clean.status, `stdout=${clean.stdout} stderr=${clean.stderr}`).toBe(0);
    const pkg = clonePackageJson(basePackage);
    pkg["dependencies"] = {};
    pkg["optionalDependencies"] = {};
    pkg["peerDependencies"] = {};
    pkg["bundledDependencies"] = [];
    pkg["bundleDependencies"] = [];
    const emptyContainers = runPackagingGuardFixture(guardScript, pkg);
    expect(
      emptyContainers.status,
      `stdout=${emptyContainers.stdout} stderr=${emptyContainers.stderr}`,
    ).toBe(0);
  });

  const mutations: Array<[string, (pkg: Record<string, unknown>) => void]> = [
    [
      "optionalDependencies",
      (pkg) => {
        pkg["optionalDependencies"] = { "left-pad": "1.3.0" };
      },
    ],
    [
      "peerDependencies",
      (pkg) => {
        pkg["peerDependencies"] = { "left-pad": "1.3.0" };
      },
    ],
    [
      "bundledDependencies",
      (pkg) => {
        pkg["bundledDependencies"] = ["left-pad"];
      },
    ],
    [
      "bundleDependencies",
      (pkg) => {
        pkg["bundleDependencies"] = ["left-pad"];
      },
    ],
    [
      "non-empty dependencies",
      (pkg) => {
        pkg["dependencies"] = { "left-pad": "1.3.0" };
      },
    ],
    [
      "extra devDependency",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          deps["left-pad"] = "1.3.0";
        });
      },
    ],
    [
      "wrong devDependency version",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          deps["typescript"] = "7.1.1";
        });
      },
    ],
    [
      "missing devDependency",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          delete deps["typescript"];
        });
      },
    ],
    [
      "missing engines.bun",
      (pkg) => {
        delete pkg["engines"];
      },
    ],
    [
      "wrong engines.bun floor",
      (pkg) => {
        pkg["engines"] = { bun: ">=1.0.0" };
      },
    ],
    [
      "weakened preinstall guard",
      (pkg) => {
        const scripts = pkg["scripts"];
        if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
          pkg["scripts"] = { ...(scripts as Record<string, unknown>), preinstall: "echo ok" };
        }
      },
    ],
  ];

  for (const [label, mutate] of mutations) {
    test(`CI packaging guard rejects ${label}`, () => {
      const pkg = clonePackageJson(basePackage);
      mutate(pkg);
      const run = runPackagingGuardFixture(guardScript, pkg);
      expect(
        run.status,
        `expected CI packaging guard to reject ${label}; stdout=${run.stdout} stderr=${run.stderr}`,
      ).not.toBe(0);
      expect(run.status).not.toBeNull();
    });
  }
});
