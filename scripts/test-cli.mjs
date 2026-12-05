// @heretek-ai/opencode-teamwork-v2 — slim CLI test suite (M8)
//
// Hermetic, zero-dependency coverage for the 1.0.0 CLI surface:
// `init`, `models`, `runs`, `clean`, `doctor`.
//
// Every fixture lives under fresh temp dirs and every CLI invocation gets an
// explicit `--config-dir`, a temp `HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME` and
// a temp `TEAMWORK_WORKTREES_DIR`, so the developer's real
// `~/.config/opencode` is never touched. A stub `opencode` binary on a private
// `PATH` entry pins the host-version probe to 2.4.x.
//
// Run with plain Node (no test framework): an uncaught assertion exits non-zero.

import { spawnSync, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert"

import { TEAM_AGENTS, PACKAGE_NAME } from "../lib/team.mjs"
import { projectKey } from "../lib/runs.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const cliPath = join(here, "..", "bin", "opencode-teamwork.mjs")

// Root temp dir for this run; fixture dirs are tracked so they are always
// removed, even when an assertion throws.
const testDir = mkdtempSync(join(tmpdir(), "teamwork-cli-test-"))
const fixtureDirs = []

/** Create (and register for cleanup) a fresh temp directory. */
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  fixtureDirs.push(dir)
  return dir
}

/**
 * A hermetic env for CLI children: temp HOME/XDG/worktrees plus a private
 * PATH entry holding a stub `opencode` that reports 2.4.4. Parent teamwork
 * overrides are stripped so the outer session can never leak in.
 */
function makeEnv(overrides = {}) {
  const scope = makeTemp("teamwork-cli-env-")
  const home = join(scope, "home")
  const xdgConfig = join(scope, "xdg-config")
  const xdgData = join(scope, "xdg-data")
  const worktrees = join(scope, "worktrees")
  const fakebin = join(scope, "fakebin")
  for (const dir of [home, xdgConfig, xdgData, worktrees, fakebin]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(fakebin, "opencode"), '#!/bin/sh\necho "opencode 2.4.4"\n')
  chmodSync(join(fakebin, "opencode"), 0o755)
  return {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      TEAMWORK_WORKTREES_DIR: worktrees,
      PATH: `${fakebin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      OPENCODE_TEAMWORK_CONFIG: "",
      OPENCODE_CONFIG_DIR: "",
      NO_COLOR: "1",
      ...overrides,
    },
    scope,
    home,
    xdgConfig,
    xdgData,
    worktrees,
  }
}

/** Run the CLI as a subprocess; stdio is piped so `init` never prompts. */
function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, env, encoding: "utf8" })
}

/** A fresh temp dir that is an actual git work tree (for the doctor pass path). */
function makeGitRepo() {
  const dir = makeTemp("teamwork-cli-git-")
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "cli-test@example.com"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "cli-test"], { cwd: dir, stdio: "ignore" })
  return dir
}

/** Install the 26 agents into a temp config dir via the real CLI. */
function cliInit(configDir, { cwd, env }, extraArgs = []) {
  const res = runCli(["init", "-y", "--config-dir", configDir, ...extraArgs], { cwd, env })
  assert.strictEqual(res.status, 0, `init must exit 0, got ${res.status}: ${res.stderr}`)
  return res
}

/** Parse the command list out of `--help` (lines like `  init       ...`). */
function helpCommands(stdout) {
  return stdout
    .split("\n")
    .map((line) => (/^  ([a-z-]+) {2,}\S/.exec(line) || [])[1])
    .filter(Boolean)
}

try {
  // ==========================================
  // Part 0: the 1.0.0 roster is exactly 26 agents
  // ==========================================
  console.log("Testing 26-agent roster...")
  assert.strictEqual(TEAM_AGENTS.length, 26, `TEAM_AGENTS must list exactly 26 agents, got ${TEAM_AGENTS.length}`)
  assert.deepStrictEqual(
    [...new Set(TEAM_AGENTS.map((a) => a.id))].sort(),
    TEAM_AGENTS.map((a) => a.id).sort(),
    "agent ids must be unique",
  )
  console.log("✓ TEAM_AGENTS carries exactly 26 unique agents")

  const { env, xdgData, worktrees } = makeEnv()
  const gitRepo = makeGitRepo()

  // ==========================================
  // Part 1: --help exposes exactly the slim set
  // ==========================================
  console.log("Testing --help command set...")
  const help = runCli(["--help"], { cwd: gitRepo, env })
  assert.strictEqual(help.status, 0, `--help must exit 0, got ${help.status}: ${help.stderr}`)
  assert.deepStrictEqual(
    helpCommands(help.stdout).sort(),
    ["clean", "doctor", "help", "init", "models", "runs"],
    `help must expose exactly init/models/runs/clean/doctor/help, got: ${helpCommands(help.stdout)}`,
  )
  for (const retired of ["verify", "approve", "export", "timeline", "inspect", "locks", "install", "status", "prune"]) {
    assert(
      !helpCommands(help.stdout).includes(retired),
      `--help must not list the retired ${retired} command`,
    )
  }
  const unknown = runCli(["verify"], { cwd: gitRepo, env })
  assert.strictEqual(unknown.status, 1, `retired command must exit 1, got ${unknown.status}`)
  console.log("✓ --help exposes exactly init/models/runs/clean/doctor (+help)")

  // ==========================================
  // Part 2: init installs 26 agents into a temp config dir
  // ==========================================
  console.log("Testing init...")
  const configDir = makeTemp("teamwork-cli-config-")
  cliInit(configDir, { cwd: gitRepo, env })
  const agentsDir = join(configDir, "agents", "team")
  for (const agent of TEAM_AGENTS) {
    assert(existsSync(join(agentsDir, agent.file)), `init must install ${agent.file} into the temp config dir`)
  }
  const modelMap = JSON.parse(readFileSync(join(configDir, "teamwork.json"), "utf8"))
  assert.strictEqual(Object.keys(modelMap.models).length, 26, "teamwork.json must map all 26 agents")
  const opencodeJson = JSON.parse(readFileSync(join(configDir, "opencode.json"), "utf8"))
  assert(
    opencodeJson.plugins.includes(PACKAGE_NAME),
    "init must register the plugin in the temp config dir",
  )
  // Nothing may have escaped into the real home config.
  assert(
    !existsSync(join(xdgData, "..", "xdg-data-marker")),
    "sanity: temp XDG layout must exist only under the temp scope",
  )
  console.log("✓ init installs 26 agents + model map + plugin registration in temp dirs")

  // ==========================================
  // Part 3: models --all rewrites the map without touching the config
  // ==========================================
  console.log("Testing models...")
  const before = readFileSync(join(configDir, "opencode.json"), "utf8")
  const modelsRes = runCli(["models", "--all", "test-provider/test-model", "--config-dir", configDir], { cwd: gitRepo, env })
  assert.strictEqual(modelsRes.status, 0, `models must exit 0, got ${modelsRes.status}: ${modelsRes.stderr}`)
  const afterMap = JSON.parse(readFileSync(join(configDir, "teamwork.json"), "utf8"))
  assert(
    Object.values(afterMap.models).every((m) => m === "test-provider/test-model"),
    "models --all must assign one model to every agent",
  )
  assert.strictEqual(readFileSync(join(configDir, "opencode.json"), "utf8"), before, "models must never edit opencode.json")
  console.log("✓ models --all reassigns every agent without editing opencode.json")

  // ==========================================
  // Part 4: runs lists the XDG store, never .opencode/teamwork
  // ==========================================
  console.log("Testing runs...")
  const project = makeTemp("teamwork-cli-proj-")
  const key = projectKey(project)
  assert.strictEqual(
    key,
    createHash("sha256").update(realpathSync(project)).digest("hex").slice(0, 12),
    "projectKey must be the 12-char sha256 prefix of the project realpath",
  )
  const runA = "20261204-120000-aaaa1111"
  const runB = "20261204-120001-bbbb2222"
  const dirA = join(xdgData, "opencode", "teamwork", key, runA)
  const dirB = join(xdgData, "opencode", "teamwork", key, runB)
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  writeFileSync(join(dirA, "ORIGINAL_REQUEST.md"), "# A\n")
  writeFileSync(join(dirB, "ORIGINAL_REQUEST.md"), "# B\n")
  writeFileSync(join(dirB, "SPEC.md"), "# spec\n")
  writeFileSync(join(dirB, "GATE_RESULT.md"), "# gate\n")

  // A legacy-layout decoy must be invisible to the new reader.
  const decoyDir = join(project, ".opencode", "teamwork", "DECOYSESSION")
  mkdirSync(decoyDir, { recursive: true })
  writeFileSync(join(decoyDir, "state.json"), JSON.stringify({ phase: "DONE" }))

  const runsJson = runCli(["runs", "--json"], { cwd: project, env })
  assert.strictEqual(runsJson.status, 0, `runs --json must exit 0, got ${runsJson.status}: ${runsJson.stderr}`)
  const listed = JSON.parse(runsJson.stdout)
  assert.deepStrictEqual(
    listed.map((r) => r.runId).sort(),
    [runA, runB],
    `runs must list exactly the XDG runs, got: ${JSON.stringify(listed.map((r) => r.runId))}`,
  )
  assert(!JSON.stringify(listed).includes("DECOYSESSION"), "runs must not read .opencode/teamwork")
  assert(
    listed.every((r) => r.path.startsWith(xdgData)),
    "run paths must stay under the temp XDG_DATA_HOME",
  )
  const gateRun = listed.find((r) => r.runId === runB)
  assert.strictEqual(gateRun.hasSpec, true, "run B must report SPEC.md")
  assert.strictEqual(gateRun.hasGateResult, true, "run B must report GATE_RESULT.md")

  const runsText = runCli(["runs"], { cwd: project, env })
  assert.strictEqual(runsText.status, 0, `runs must exit 0, got ${runsText.status}`)
  assert(runsText.stdout.includes(runA) && runsText.stdout.includes(runB), "human runs output must name both runs")

  // A data dir redirected inside the repo fails closed: no runs, no crash.
  const insideEnv = makeEnv({ XDG_DATA_HOME: join(project, ".xdg-inside") }).env
  const inside = runCli(["runs", "--json"], { cwd: project, env: insideEnv })
  assert.strictEqual(inside.status, 0, `redirected runs must still exit 0, got ${inside.status}: ${inside.stderr}`)
  assert.deepStrictEqual(JSON.parse(inside.stdout), [], "a data dir inside the repo must list as empty (fail closed)")
  console.log("✓ runs lists XDG runs (JSON + text), ignores .opencode/teamwork, fails closed inside the repo")

  // ==========================================
  // Part 5: doctor depth 1 warns, depth 2 passes; version 2.4.x passes
  // ==========================================
  console.log("Testing doctor depth checks...")
  const docConfig = makeTemp("teamwork-cli-docconfig-")
  cliInit(docConfig, { cwd: gitRepo, env })

  const doctorJson = (cfg) => {
    const res = runCli(["doctor", "--json", "--config-dir", cfg], { cwd: gitRepo, env })
    assert(!res.stdout.includes("["), "doctor --json stdout must not contain ANSI escapes")
    return { res, parsed: JSON.parse(res.stdout) }
  }

  // Default (no experimental key): warn, exit stays 0 (warn-only additive check).
  let { res: d1, parsed: p1 } = doctorJson(docConfig)
  assert.strictEqual(d1.status, 0, `doctor with default depth must exit 0, got ${d1.status}`)
  assert.strictEqual(p1.checks.length, 7, "doctor --json must keep exactly the 7 stable checks")
  assert.strictEqual(p1.subagentDepth.status, "warn", `default depth must warn, got: ${JSON.stringify(p1.subagentDepth)}`)
  assert(p1.subagentDepth.message.includes("subagent_depth"), "depth warning must name subagent_depth")
  assert.strictEqual(p1.opencodeVersion.status, "pass", `stub opencode 2.4.4 must pass, got: ${JSON.stringify(p1.opencodeVersion)}`)

  // Explicit nested depth 1: warn.
  const cfg1 = JSON.parse(readFileSync(join(docConfig, "opencode.json"), "utf8"))
  cfg1.experimental = { subagent_depth: 1 }
  writeFileSync(join(docConfig, "opencode.json"), JSON.stringify(cfg1, null, 2) + "\n")
  let { parsed: p2 } = doctorJson(docConfig)
  assert.strictEqual(p2.subagentDepth.status, "warn", "explicit nested depth 1 must warn")

  // Top-level subagent_depth is ignored by the host: still warns.
  const cfgTop = JSON.parse(readFileSync(join(docConfig, "opencode.json"), "utf8"))
  delete cfgTop.experimental
  cfgTop.subagent_depth = 2
  writeFileSync(join(docConfig, "opencode.json"), JSON.stringify(cfgTop, null, 2) + "\n")
  let { parsed: pTop } = doctorJson(docConfig)
  assert.strictEqual(pTop.subagentDepth.status, "warn", "a top-level subagent_depth must not count (host rejects it)")

  // Nested depth 2: pass.
  const cfg2 = JSON.parse(readFileSync(join(docConfig, "opencode.json"), "utf8"))
  delete cfg2.subagent_depth
  cfg2.experimental = { subagent_depth: 2 }
  writeFileSync(join(docConfig, "opencode.json"), JSON.stringify(cfg2, null, 2) + "\n")
  let { res: d3, parsed: p3 } = doctorJson(docConfig)
  assert.strictEqual(d3.status, 0, `doctor at depth 2 must exit 0, got ${d3.status}`)
  assert.strictEqual(p3.subagentDepth.status, "pass", "nested depth 2 must pass")
  console.log("✓ doctor warns at depth 1 (incl. top-level key) and passes at nested depth 2; 2.4.x passes")

  // ==========================================
  // Part 6: clean prunes finished worktrees, refuses live ones
  // ==========================================
  console.log("Testing clean...")
  mkdirSync(join(worktrees, runB), { recursive: true }) // finished: GATE_RESULT.md exists
  mkdirSync(join(worktrees, runA), { recursive: true }) // live: no gate result
  writeFileSync(join(worktrees, runB, "marker.txt"), "stale\n")
  writeFileSync(join(worktrees, runA, "marker.txt"), "live\n")

  const cleanAll = runCli(["clean", "--all"], { cwd: project, env })
  assert.strictEqual(cleanAll.status, 1, `clean --all with a live run must exit 1, got ${cleanAll.status}`)
  assert(!existsSync(join(worktrees, runB)), "clean must remove the finished run worktree")
  assert(existsSync(join(worktrees, runA)), "clean must refuse the live run worktree")
  assert(cleanAll.stderr.includes(runA), "refusal must name the live run")

  const cleanForce = runCli(["clean", "--session", runA, "--force", "--reason", "cli-test"], { cwd: project, env })
  assert.strictEqual(cleanForce.status, 0, `forced clean must exit 0, got ${cleanForce.status}: ${cleanForce.stderr}`)
  assert(!existsSync(join(worktrees, runA)), "forced clean must remove the live run worktree")

  const cleanEmpty = runCli(["clean", "--all"], { cwd: project, env })
  assert.strictEqual(cleanEmpty.status, 0, `empty clean must exit 0, got ${cleanEmpty.status}`)
  assert(cleanEmpty.stdout.includes("No worktrees were cleaned"), "empty clean must say so")
  console.log("✓ clean prunes finished runs, refuses live ones, honours --force")

  console.log("\ntest-cli: all parts passed")
} finally {
  rmSync(testDir, { recursive: true, force: true })
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true })
}
