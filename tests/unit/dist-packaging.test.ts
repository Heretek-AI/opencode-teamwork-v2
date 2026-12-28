import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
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
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * #394: the shipped `dist/` entries must load standalone — copied ALONE
 * into a fresh directory with nothing else around (no sibling `dist/core`,
 * no `src/`, no package.json). The plugin header documents exactly this
 * contract: the entry may be "copied alone into `.opencode/plugins/` as
 * one bundle". Pre-fix, `bun run build` was plain `tsc` output whose
 * plugin/cli entries import `../core/index.js`, so a lone copy died at
 * import with a bare module-resolution error before `setup()` could run,
 * and no test loaded `dist/` at all.
 *
 * This suite builds via the real `bun run build` script, copies ONLY the
 * single shipped file per entry into an isolated temp dir, and loads it
 * there in a fresh `bun` subprocess (argv arrays only, no shell).
 */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const DIST_PLUGIN = join(REPO_ROOT, "dist", "plugin", "index.js");
const DIST_CLI = join(REPO_ROOT, "dist", "cli", "index.js");

let scratch = "";
let alonePlugin = "";
let aloneCli = "";
let projectDir = "";
let xdgDataHome = "";

interface CapturedRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function npmArgv(args: readonly string[]): readonly string[] {
  // Run npm's JS CLI under the current Bun runtime when the npm shim on
  // PATH resolves to a JavaScript entrypoint, so the packaging checks do
  // not require an undeclared Node on PATH (#1198).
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

beforeAll(() => {
  const build = runCaptured(["bun", "run", "build"]);
  expectRunOk(build, "bun run build");
  expect(existsSync(DIST_PLUGIN)).toBe(true);
  expect(existsSync(DIST_CLI)).toBe(true);

  scratch = mkdtempSync(join(tmpdir(), "teamwork-dist-packaging-"));
  // Plugin alone in its own dir; CLI alone in its own dir. Neither dir
  // contains core/, src/, or a package.json — a lone copy must not
  // resolve anything outside the single file.
  const pluginDir = join(scratch, "plugin-alone");
  const cliDir = join(scratch, "cli-alone");
  projectDir = join(scratch, "project");
  xdgDataHome = join(scratch, "xdg-data");
  alonePlugin = join(pluginDir, "teamwork.js");
  aloneCli = join(cliDir, "cli.js");
  // copyFileSync needs the parent dirs to exist first.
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

describe("shipped dist entries load standalone (#394)", () => {
  test("dist/plugin/index.js copied alone imports and registers the 19 tools (as a set) with teamwork namespace + codemode:false (#406/#407/#416)", () => {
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
    // Exact inventory + registration options on the SHIPPED bundle
    // (#407 bundle leg; the src fake-editor twin lives in
    // tests/e2e/e2e.test.ts). A renamed/dropped tool or a codemode flip
    // in src/plugin fails here after the beforeAll rebuild. #416: the
    // inventory is compared as a SET (plus a no-duplicates size check) —
    // registration order is not part of the host contract.
    const bundledNames = summary.tools.map((tool) => tool.name);
    expect(new Set(bundledNames).size).toBe(bundledNames.length);
    expect(new Set(bundledNames)).toEqual(new Set([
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
    ]));
    for (const tool of summary.tools) {
      expect(tool.namespace).toBe("teamwork");
      expect(tool.codemode).toBe(false);
    }
  }, 60_000);

  test("dist/plugin/index.js copied alone executes the shipped ping tool (#637)", () => {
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

  test("package.json exports.default + bin resolve to the shipped dist entries and execute (#406)", () => {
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
    // CodeQL js/file-system-race: no existsSync(resolvedBin) check before
    // use — the single open below IS the existence proof (ENOENT fails
    // the test), and fstat + first-line read share that one descriptor.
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
    // The bin entry keeps its bun shebang in the shipped bundle.
    expect(binFirstLine).toBe("#!/usr/bin/env bun");
    // #451: the shipped bin must be executable AS SHIPPED (mode 755 from
    // the build, so it also lands executable in the npm tarball). Mode
    // 644 made direct execution fail EACCES before main() ever ran; only
    // npm install's chmod masked it.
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
    expect(directExec.stdout.trim()).toBe("1.2.0");
    // Execute the exports.default target in place (not the alone copy):
    // a layout/import regression confined to dist/ fails here.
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
    // Execute the bin target in place.
    const version = runCaptured(["bun", resolvedBin, "--version"], {
      env: { XDG_DATA_HOME: xdgDataHome },
    });
    expectRunOk(version, "exports bin --version");
    expect(version.stdout.trim()).toBe("1.2.0");
  }, 60_000);

  test("package.json main/types fallback + exports.types exist and build emits declarations (#283/#279)", () => {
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
    // The build emits a .d.ts beside every shipped .js and the tarball
    // whitelist ships them (plugin types may reference core types).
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
    // #279: the prepack build gate is not weaker than the typecheck gate.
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

  // #646: the #401 exit-code contract (usage 2, runtime 1, monitor stall 3,
  // success 0) must hold for the SHIPPED dist CLI, not only the src entry:
  // stripping the top-level `process.exit(await main())` glue from the
  // bundled dist output otherwise kept the whole suite green while shell
  // exit codes became 0. Run the copied-alone dist artifact.
  test("dist/cli/index.js copied alone preserves OS exit codes: success 0, usage 2, runtime 1, stall 3 (#646)", () => {
    const projectDir = join(scratch, "exit-project");
    const xdg = join(scratch, "exit-xdg");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const env = { XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };

    const version = runCaptured(["bun", aloneCli, "--version"], { cwd: projectDir, env });
    expect(version.status, `dist CLI --version expected exit 0; stdout=${version.stdout} stderr=${version.stderr}`).toBe(0);
    expect(version.stdout.trim()).toBe("1.2.0");

    const usage = runCaptured(["bun", aloneCli, "bogus-a5-cmd"], { cwd: projectDir, env });
    expect(
      usage.status,
      `dist CLI usage error expected exit 2; stdout=${usage.stdout} stderr=${usage.stderr}`,
    ).toBe(2);
    expect(usage.stderr).toContain("Usage:");

    const runtime = runCaptured(["bun", aloneCli, "board", "no-such-run"], { cwd: projectDir, env });
    expect(
      runtime.status,
      `dist CLI runtime error expected exit 1; stdout=${runtime.stdout} stderr=${runtime.stderr}`,
    ).toBe(1);
    expect(runtime.stderr).toStartWith("ERROR:");

    const created = runCaptured(["bun", aloneCli, "run", "create", "dist exit stall"], {
      cwd: projectDir,
      env,
    });
    expect(
      created.status,
      `dist CLI run create expected exit 0; stdout=${created.stdout} stderr=${created.stderr}`,
    ).toBe(0);
    const runIdLine = created.stdout.split("\n").find((line) => line.startsWith("runId: "));
    if (!runIdLine) {
      throw new Error(`dist CLI run create printed no runId line: stdout=${created.stdout} stderr=${created.stderr}`);
    }
    const runId = runIdLine.slice("runId: ".length).trim();

    const stall = runCaptured(["bun", aloneCli, "monitor", runId], { cwd: projectDir, env });
    expect(
      stall.status,
      `dist CLI monitor stall expected exit 3; stdout=${stall.stdout} stderr=${stall.stderr}`,
    ).toBe(3);
    expect(stall.stdout).toContain("stall: idle waitingOn=coordinator");
  }, 120_000);

  // #418/#645: pin the PACKED artifact laurels — the tarball must carry the
  // bin entry with its bun shebang in mode 0755 (scripts/build.mjs sets
  // 0755), and the unpacked bin must DIRECTLY EXECUTE as shipped. Assert the
  // unpacked mode and execute without a test-side chmod repair so a
  // 0644-tarball regression fails here EACCES/in-mode instead of passing.
  test("packed tarball carries bin with shebang in 0755 mode; unpacked bin directly executes --version (#418/#645)", () => {
    const packDir = join(scratch, "pack");
    const unpackDir = join(scratch, "unpacked");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(unpackDir, { recursive: true });
    const pack = runCaptured(npmArgv(["pack", "--pack-destination", packDir]));
    expectRunOk(pack, "npm pack");
    const tarballName = readdirSync(packDir).find((entry) => entry.endsWith(".tgz"));
    if (!tarballName) throw new Error(`npm pack produced no tarball in ${packDir}; stdout:\n${pack.stdout}`);
    const tarball = join(packDir, tarballName);
    const listing = runCaptured(["tar", "-tzf", tarball]);
    expectRunOk(listing, "tar -tzf packed tarball");
    expect(listing.stdout).toContain("package/dist/cli/index.js");
    const unpack = runCaptured(["tar", "-xzf", tarball, "-C", unpackDir]);
    expectRunOk(unpack, "unpack packed tarball");
    const unpackedBin = join(unpackDir, "package", "dist", "cli", "index.js");
    // CodeQL js/file-system-race: one open, then fstat + read from the fd —
    // no exists/stat-then-read window between check and use.
    const binFd = openSync(unpackedBin, "r");
    let firstLine: string;
    try {
      // #645: assert the tarball's unpacked mode BEFORE any execution and
      // execute directly without a chmod repair. scripts/build.mjs emits 0755.
      const unpackedMode = fstatSync(binFd).mode & 0o777;
      expect(unpackedMode, `packed tarball bin mode expected 0755, got ${unpackedMode.toString(8)}`).toBe(0o755);
      const head = Buffer.alloc(64);
      const readCount = readSync(binFd, head, 0, head.length, 0);
      firstLine = head.toString("utf8", 0, readCount).split("\n")[0] ?? "";
    } finally {
      closeSync(binFd);
    }
    expect(firstLine).toBe("#!/usr/bin/env bun");
    const viaBun = runCaptured(["bun", unpackedBin, "--version"], { env: { XDG_DATA_HOME: xdgDataHome } });
    expectRunOk(viaBun, "unpacked bin via bun --version");
    expect(viaBun.stdout.trim()).toBe("1.2.0");
    // DIRECT exec of the unpacked artifact through its shebang (no chmod).
    const direct = runCaptured([unpackedBin, "--version"], { env: { XDG_DATA_HOME: xdgDataHome } });
    expectRunOk(direct, "unpacked bin direct exec --version");
    expect(direct.stdout.trim()).toBe("1.2.0");
  }, 180_000);

  // #505: npm pack runs prepack+prepare (scripts/build.mjs) BEFORE it
  // writes the `--json` report, so build stdout is prepended to the JSON
  // stream and breaks JSON.parse ("Bundled 2 modules..." before `[`).
  // Build progress must stay on stderr, leaving stdout empty.
  test("#505: scripts/build.mjs keeps stdout empty and routes build progress to stderr", () => {
    const build = runCaptured([process.execPath, "scripts/build.mjs"], { cwd: REPO_ROOT });
    expectRunOk(build, "bun scripts/build.mjs (#505)");
    expect(build.stdout).toBe("");
    expect(build.stderr).toContain("Bundled");
    expect(build.stderr).toContain("build: ok");
  }, 120_000);

  // #505/#779: the exact packaging guard from .github/workflows/ci.yml
  // must see pure JSON on stdout, the exact 21-file tarball set, every
  // runtime dependency field empty/absent, and the pinned devDependencies.
  test("#505: npm pack --dry-run --json emits pure JSON with the exact 21-file set, empty runtime dependency fields and pinned devDependencies", () => {
    const pack = runCaptured(npmArgv(["pack", "--dry-run", "--json"]), { cwd: REPO_ROOT });
    expectRunOk(pack, "npm pack --dry-run --json (#505)");
    const parsed = JSON.parse(pack.stdout) as Array<{ files?: Array<{ path: string }> }>;
    expect(Array.isArray(parsed)).toBe(true);
    const paths = (parsed[0]?.files ?? []).map((file) => file.path).sort();
    const expected = [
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
      "dist/cli/index.d.ts",
      "dist/cli/index.js",
      "dist/core/index.d.ts",
      "dist/core/index.js",
      "dist/plugin/index.d.ts",
      "dist/plugin/index.js",
      "docs/GROUND_TRUTH.md",
      "package.json",
      "src/cli/index.ts",
      "src/core/index.ts",
      "src/plugin/index.ts",
    ].sort();
    expect(expected).toHaveLength(21);
    expect(paths).toEqual(expected);
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
      "bundledDependencies",
      "bundleDependencies",
    ] as const) {
      const value = pkg[field];
      if (Array.isArray(value)) {
        expect(value, `${field} must be empty`).toHaveLength(0);
      } else {
        expect(Object.keys((value ?? {}) as Record<string, unknown>), `${field} must be empty or absent`).toEqual(
          [],
        );
      }
    }
    expect(pkg["devDependencies"]).toEqual({
      "@types/bun": "1.4.4",
      "typescript": "7.1.2",
    });
  }, 180_000);

  // #1066: the declared runtime floor and its install-time guard are part
  // of the published contract (#356): engines.bun states the supported Bun
  // floor and preinstall stops node-only installs before the bun-shebang
  // bin dies exit 127. Pin both so deleting or weakening them fails here
  // (the CI packaging guard pins the same fields).
  test("#1066 package.json pins engines.bun and the preinstall bun-floor guard", () => {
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
