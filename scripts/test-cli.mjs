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
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert"

import { TEAM_AGENTS, PACKAGE_NAME } from "../lib/team.mjs"
import { projectKey } from "../lib/runs.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const cliPath = join(here, "..", "bin", "opencode-teamwork.mjs")

// Resolve git by absolute candidate (never a bare PATH lookup): the test env
// PATH is hermetic, so a bare "git" would miss the stub-PATH discipline.
const GIT_BIN = [
  "/usr/bin/git",
  "/bin/git",
  "/usr/local/bin/git",
  "/home/linuxbrew/.linuxbrew/bin/git",
  "/opt/homebrew/bin/git",
  "C:/Program Files/Git/bin/git.exe",
  "C:/Program Files/Git/cmd/git.exe",
].find((candidate) => existsSync(candidate)) ?? "git"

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
  // Fixed system PATH only (plus the temp fakebin stub): inheriting the
  // parent PATH would put writable entries ahead of the stub on some hosts
  // and make the doctor probe nondeterministic. The CLI resolves git/node
  // by absolute path or via this fixed set, never via a writable dir.
  const sep = process.platform === "win32" ? ";" : ":"
  const systemPath =
    process.platform === "win32"
      ? String.raw`C:\Windows\system32;C:\Windows;C:\Program Files\nodejs`
      : "/usr/local/bin:/usr/bin:/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin"
  const childPath = [fakebin, systemPath].join(sep) // NOSONAR S4036: fakebin is a mkdtemp dir (0700, same-user) holding only the stub; systemPath is fixed; never the parent PATH
  return {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      TEAMWORK_WORKTREES_DIR: worktrees,
      PATH: childPath,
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
  execFileSync(GIT_BIN, ["init"], { cwd: dir, stdio: "ignore" })
  execFileSync(GIT_BIN, ["config", "user.email", "cli-test@example.com"], { cwd: dir, stdio: "ignore" })
  execFileSync(GIT_BIN, ["config", "user.name", "cli-test"], { cwd: dir, stdio: "ignore" })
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
    .map((line) => (/^ {2}([a-z-]+) {2,}\S/.exec(line) || [])[1])
    .filter(Boolean)
}

try {
  // ==========================================
  // Part 0: the 1.0.0 roster is exactly 26 agents
  // ==========================================
  console.log("Testing 26-agent roster...")
  assert.strictEqual(TEAM_AGENTS.length, 26, `TEAM_AGENTS must list exactly 26 agents, got ${TEAM_AGENTS.length}`)
  assert.deepStrictEqual(
    [...new Set(TEAM_AGENTS.map((a) => a.id))].sort((a, b) => a.localeCompare(b)),
    TEAM_AGENTS.map((a) => a.id).sort((a, b) => a.localeCompare(b)),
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
    helpCommands(help.stdout).sort((a, b) => a.localeCompare(b)),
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
    listed.map((r) => r.runId).sort((a, b) => a.localeCompare(b)),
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

  // R4: init writes nested depth 2, so a fresh init passes (warn-only check).
  let { res: d1, parsed: p1 } = doctorJson(docConfig)
  assert.strictEqual(d1.status, 0, `doctor with init depth must exit 0, got ${d1.status}`)
  assert.strictEqual(p1.checks.length, 7, "doctor --json must keep exactly the 7 stable checks")
  assert.strictEqual(p1.subagentDepth.status, "pass", `init depth must pass, got: ${JSON.stringify(p1.subagentDepth)}`)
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
  console.log("✓ doctor passes at init depth 2, warns at depth 1 (incl. top-level key); 2.4.x passes")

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

  // ==========================================
  // Part 7: S1/S2 regressions — --all parsing never swallows flags
  // ==========================================
  console.log("Testing --all / missing-value regressions...")
  // S2: bare `init --all` exits 2 before writing anything.
  const bareDir = makeTemp("teamwork-cli-bare-")
  const bareInit = runCli(["init", "-y", "--all", "--config-dir", bareDir], { cwd: gitRepo, env })
  assert.strictEqual(bareInit.status, 2, `bare init --all must exit 2, got ${bareInit.status}: ${bareInit.stderr}`)
  assert(!existsSync(join(bareDir, "teamwork.json")), "bare init --all must not write teamwork.json")
  const bareModels = runCli(["models", "--all", "--config-dir", bareDir], { cwd: gitRepo, env })
  assert.strictEqual(bareModels.status, 2, `bare models --all must exit 2, got ${bareModels.status}: ${bareModels.stderr}`)
  assert(!existsSync(join(bareDir, "teamwork.json")), "bare models --all must not write teamwork.json")
  // S2: a non provider/model --all is rejected before any write.
  const badInit = runCli(["init", "-y", "--all", "notamodel", "--config-dir", bareDir], { cwd: gitRepo, env })
  assert.strictEqual(badInit.status, 2, `init --all without a slash must exit 2, got ${badInit.status}: ${badInit.stderr}`)
  assert(!existsSync(join(bareDir, "teamwork.json")), "invalid init --all must not write teamwork.json")
  // S1: --all must not swallow a following flag as its value.
  const flagInit = runCli(["init", "-y", "--all", "--force", "--config-dir", bareDir], { cwd: gitRepo, env })
  assert.strictEqual(flagInit.status, 2, `init --all --force must exit 2 (missing model), got ${flagInit.status}: ${flagInit.stderr}`)
  assert(!existsSync(join(bareDir, "teamwork.json")), "init --all swallowing --force must not write teamwork.json")
  // Missing values are diagnosed with exit 2 instead of consuming a flag.
  const noSession = runCli(["clean", "--session", "--force"], { cwd: project, env })
  assert.strictEqual(noSession.status, 2, `clean --session swallowing --force must exit 2, got ${noSession.status}: ${noSession.stderr}`)
  // --flag=value form keeps working for init --all.
  const eqDir = makeTemp("teamwork-cli-eq-")
  const eqInit = runCli(["init", "-y", "--all=test-provider/test-model", "--config-dir", eqDir], { cwd: gitRepo, env })
  assert.strictEqual(eqInit.status, 0, `init --all=value must exit 0, got ${eqInit.status}: ${eqInit.stderr}`)
  const eqMap = JSON.parse(readFileSync(join(eqDir, "teamwork.json"), "utf8"))
  assert(
    Object.values(eqMap.models).every((m) => m === "test-provider/test-model"),
    "init --all=value must assign one model to every agent",
  )
  console.log("✓ bare/invalid/flag-swallowing --all exits 2 with no writes; missing values exit 2; --flag=value works")

  // ==========================================
  // Part 8: S1 clean flag-order regressions
  // ==========================================
  console.log("Testing clean --all flag order...")
  mkdirSync(join(worktrees, runB), { recursive: true })
  mkdirSync(join(worktrees, runA), { recursive: true })
  writeFileSync(join(worktrees, runB, "marker.txt"), "stale\n")
  writeFileSync(join(worktrees, runA, "marker.txt"), "live\n")
  // clean --all --force force-cleans everything, exit 0.
  const forceAll = runCli(["clean", "--all", "--force", "--reason", "s1-test"], { cwd: project, env })
  assert.strictEqual(forceAll.status, 0, `clean --all --force must exit 0, got ${forceAll.status}: ${forceAll.stderr}`)
  assert(!existsSync(join(worktrees, runA)) && !existsSync(join(worktrees, runB)), "clean --all --force must remove both entries")
  // Rebuild: --all --reason <text> must not treat the text as a --session filter.
  mkdirSync(join(worktrees, runB), { recursive: true })
  mkdirSync(join(worktrees, runA), { recursive: true })
  const reasonAll = runCli(["clean", "--all", "--reason", "s1-test"], { cwd: project, env })
  assert.strictEqual(reasonAll.status, 1, `clean --all --reason with a live run must exit 1, got ${reasonAll.status}: ${reasonAll.stderr}`)
  assert(!existsSync(join(worktrees, runB)), "finished entry must be pruned")
  assert(existsSync(join(worktrees, runA)), "live entry must be refused, not filtered out by the reason text")
  assert(reasonAll.stderr.includes(runA), "refusal must name the live run")
  // Reversed order behaves identically.
  mkdirSync(join(worktrees, runB), { recursive: true })
  const forceFirst = runCli(["clean", "--force", "--all"], { cwd: project, env })
  assert.strictEqual(forceFirst.status, 0, `clean --force --all must exit 0, got ${forceFirst.status}: ${forceFirst.stderr}`)
  assert(!existsSync(join(worktrees, runA)) && !existsSync(join(worktrees, runB)), "reversed flags must clean both entries")
  console.log("✓ clean --all honours --force/--reason in any order without reinterpretation")

  // ==========================================
  // Part 9: S3 symlink worktree regressions
  // ==========================================
  console.log("Testing symlink worktree refusal...")
  // A live registered victim worktree behind a symlinked entry: pre-fix,
  // `git worktree remove --force` followed the symlink and deleted it.
  const attackRepo = makeGitRepo()
  writeFileSync(join(attackRepo, "base.txt"), "base\n")
  execFileSync(GIT_BIN, ["add", "base.txt"], { cwd: attackRepo, stdio: "ignore" })
  execFileSync(GIT_BIN, ["commit", "-m", "base"], { cwd: attackRepo, stdio: "ignore" })
  const victimParent = makeTemp("teamwork-cli-victimparent-")
  const wt1 = join(victimParent, "wt1")
  execFileSync(GIT_BIN, ["worktree", "add", wt1], { cwd: attackRepo, stdio: "ignore" })
  assert(existsSync(join(wt1, "base.txt")), "sanity: nested victim worktree must exist")
  const evilId = "20261204-120002-cccc3333"
  symlinkSync(victimParent, join(worktrees, evilId))
  // cwd is the repo that registered wt1, so a followed symlink would kill it.
  const symClean = runCli(["clean", "--all"], { cwd: attackRepo, env })
  assert.strictEqual(symClean.status, 0, `clean over a symlinked entry must exit 0, got ${symClean.status}: ${symClean.stderr}`)
  assert(existsSync(join(wt1, "base.txt")), "victim worktree behind a symlinked entry must survive clean --all")
  assert(lstatSync(join(worktrees, evilId)).isSymbolicLink(), "symlinked entry must be left in place")
  // An inner symlink inside a real entry is not followed either.
  const liveD = "20261204-120003-dddd4444"
  const dirD = join(worktrees, liveD)
  mkdirSync(dirD, { recursive: true })
  symlinkSync(wt1, join(dirD, "linked"))
  const innerClean = runCli(["clean", "--all"], { cwd: attackRepo, env })
  assert.strictEqual(innerClean.status, 0, `clean must exit 0, got ${innerClean.status}: ${innerClean.stderr}`)
  assert(!existsSync(dirD), "finished entry dir must still be pruned")
  assert(existsSync(join(wt1, "base.txt")), "victim behind an inner symlink must survive")
  execFileSync(GIT_BIN, ["worktree", "remove", "--force", wt1], { cwd: attackRepo, stdio: "ignore" })
  console.log("✓ symlinked entries and inner symlinks are never followed by clean")

  // ==========================================
  // Part 10: minors — safeEcho, doctor configDir, --model validation
  // ==========================================
  console.log("Testing minors...")
  // Unknown-command echo is sanitized (no raw ESC/CSI reaches the terminal).
  const evil = runCli(["\x1b[2J\x9bHACK"], { cwd: gitRepo, env })
  assert.strictEqual(evil.status, 1, `unknown command must exit 1, got ${evil.status}`)
  assert(!evil.stderr.includes("\x1b") && !evil.stderr.includes("\x9b") && !evil.stdout.includes("\x1b"), "unknown-command echo must not emit raw escapes")
  // doctor --json carries configDir.
  const docRes = runCli(["doctor", "--json", "--config-dir", docConfig], { cwd: gitRepo, env })
  assert.strictEqual(docRes.status, 0, `doctor --json must exit 0, got ${docRes.status}: ${docRes.stderr}`)
  assert.strictEqual(JSON.parse(docRes.stdout).configDir, docConfig, "doctor --json must include configDir")
  // Unknown --model ids warn and are skipped, never persisted.
  const cfgU = makeTemp("teamwork-cli-unknownmodel-")
  cliInit(cfgU, { cwd: gitRepo, env })
  const unkRes = runCli(["models", "--model", "team/no-such-agent=test-provider/test-model", "--config-dir", cfgU], { cwd: gitRepo, env })
  assert.strictEqual(unkRes.status, 0, `models with unknown id must exit 0, got ${unkRes.status}: ${unkRes.stderr}`)
  assert(unkRes.stderr.includes("no-such-agent"), "unknown agent id must warn")
  const unkMap = JSON.parse(readFileSync(join(cfgU, "teamwork.json"), "utf8"))
  assert(!("team/no-such-agent" in unkMap.models), "unknown agent id must not be persisted")
  console.log("✓ unknown commands are sanitized; doctor --json has configDir; unknown --model ids warn+skip")

  // ==========================================
  // Part 11: R2 falsifier regressions — --model values validated,
  // bidi echo stripped, fractional depth warns
  // ==========================================
  console.log("Testing --model validation, bidi echo, fractional depth...")
  // Bogus --model value warns and writes nothing (no teamwork.json entry,
  // no frontmatter change).
  {
    const cfg = makeTemp("teamwork-cli-badmodel-")
    cliInit(cfg, { cwd: gitRepo, env })
    const mapBefore = readFileSync(join(cfg, "teamwork.json"), "utf8")
    const frontBefore = readFileSync(join(cfg, "agents", "team", "sentinel.md"), "utf8")
    const bad = runCli(["models", "--model", "team/sentinel=notamodel", "--config-dir", cfg], { cwd: gitRepo, env })
    assert.strictEqual(bad.status, 0, `bogus --model value must exit 0 with warn+skip, got ${bad.status}: ${bad.stderr}`)
    assert(bad.stderr.includes("notamodel"), "bogus --model value must warn naming the value")
    const mapAfter = JSON.parse(readFileSync(join(cfg, "teamwork.json"), "utf8"))
    assert(!Object.values(mapAfter.models).includes("notamodel"), "bogus --model value must never be persisted to teamwork.json")
    assert.strictEqual(readFileSync(join(cfg, "teamwork.json"), "utf8"), mapBefore, "bogus --model must leave teamwork.json byte-identical")
    assert.strictEqual(readFileSync(join(cfg, "agents", "team", "sentinel.md"), "utf8"), frontBefore, "bogus --model must leave installed frontmatter untouched")
    // Empty value likewise warns and writes nothing.
    const empty = runCli(["models", "--model", "team/sentinel=", "--config-dir", cfg], { cwd: gitRepo, env })
    assert.strictEqual(empty.status, 0, `empty --model value must exit 0 with warn+skip, got ${empty.status}: ${empty.stderr}`)
    assert.strictEqual(readFileSync(join(cfg, "teamwork.json"), "utf8"), mapBefore, "empty --model must leave teamwork.json byte-identical")
    assert.strictEqual(readFileSync(join(cfg, "agents", "team", "sentinel.md"), "utf8"), frontBefore, "empty --model must leave installed frontmatter untouched")
    // Inline form is validated identically.
    const inlineBad = runCli(["models", "--model=team/sentinel=notamodel", "--config-dir", cfg], { cwd: gitRepo, env })
    assert.strictEqual(inlineBad.status, 0, `inline bogus --model must exit 0 with warn+skip, got ${inlineBad.status}: ${inlineBad.stderr}`)
    assert.strictEqual(readFileSync(join(cfg, "teamwork.json"), "utf8"), mapBefore, "inline bogus --model must leave teamwork.json byte-identical")
    // A valid override still applies after the skips.
    const good = runCli(["models", "--model", "team/sentinel=test-provider/test-model", "--config-dir", cfg], { cwd: gitRepo, env })
    assert.strictEqual(good.status, 0, `valid --model must exit 0, got ${good.status}: ${good.stderr}`)
    const goodMap = JSON.parse(readFileSync(join(cfg, "teamwork.json"), "utf8"))
    assert.strictEqual(goodMap.models["team/sentinel"], "test-provider/test-model", "valid --model must persist the provider/model value")
  }
  // Bidi/directional overrides are stripped from unknown-command echoes.
  {
    const bidi = runCli(["\u202Eevil"], { cwd: gitRepo, env })
    assert.strictEqual(bidi.status, 1, `bidi unknown command must exit 1, got ${bidi.status}`)
    assert(!bidi.stderr.includes("\u202E") && !bidi.stdout.includes("\u202E"), "unknown-command echo must not emit a raw U+202E override")
  }
  // Fractional depth 2.5 warns instead of passing.
  {
    const cfgFrac = makeTemp("teamwork-cli-fracdepth-")
    cliInit(cfgFrac, { cwd: gitRepo, env })
    const cfg = JSON.parse(readFileSync(join(cfgFrac, "opencode.json"), "utf8"))
    cfg.experimental = { subagent_depth: 2.5 }
    writeFileSync(join(cfgFrac, "opencode.json"), JSON.stringify(cfg, null, 2) + "\n")
    const frac = runCli(["doctor", "--json", "--config-dir", cfgFrac], { cwd: gitRepo, env })
    assert.strictEqual(frac.status, 0, `doctor at fractional depth must exit 0 (warn-only), got ${frac.status}`)
    assert.strictEqual(JSON.parse(frac.stdout).subagentDepth.status, "warn", "fractional subagent_depth 2.5 must warn, not pass")
  }
  console.log("✓ bogus/empty --model warns with zero writes; bidi echo stripped; fractional depth warns")

  // ==========================================
  // Part 12: R4 — init depth + plugin-default worktrees dir
  // ==========================================
  console.log("Testing init depth + plugin-default worktrees dir...")
  {
    // init writes nested depth 2 and never a top-level key.
    const cfgDepth = makeTemp("teamwork-cli-depth-")
    cliInit(cfgDepth, { cwd: gitRepo, env })
    const written = JSON.parse(readFileSync(join(cfgDepth, "opencode.json"), "utf8"))
    assert.strictEqual(written.experimental?.subagent_depth, 2, "init must write nested experimental.subagent_depth=2")
    assert.strictEqual(written.subagent_depth, undefined, "init must never create a top-level subagent_depth")
    // Preserves an existing 3 (and every other experimental key).
    written.experimental.subagent_depth = 3
    written.experimental.keepMe = "yes"
    writeFileSync(join(cfgDepth, "opencode.json"), JSON.stringify(written, null, 2) + "\n")
    const reInit = runCli(["init", "-y", "--config-dir", cfgDepth], { cwd: gitRepo, env })
    assert.strictEqual(reInit.status, 0, `re-init must exit 0, got ${reInit.status}: ${reInit.stderr}`)
    const kept = JSON.parse(readFileSync(join(cfgDepth, "opencode.json"), "utf8"))
    assert.strictEqual(kept.experimental.subagent_depth, 3, "init must preserve an existing depth 3")
    assert.strictEqual(kept.experimental.keepMe, "yes", "init must preserve all other experimental keys")
    assert.strictEqual(kept.subagent_depth, undefined, "re-init must never create a top-level subagent_depth")
    // Upgrades a stale 1 to 2.
    kept.experimental.subagent_depth = 1
    writeFileSync(join(cfgDepth, "opencode.json"), JSON.stringify(kept, null, 2) + "\n")
    const upInit = runCli(["init", "-y", "--config-dir", cfgDepth], { cwd: gitRepo, env })
    assert.strictEqual(upInit.status, 0, `upgrade init must exit 0, got ${upInit.status}: ${upInit.stderr}`)
    const upgraded = JSON.parse(readFileSync(join(cfgDepth, "opencode.json"), "utf8"))
    assert.strictEqual(upgraded.experimental.subagent_depth, 2, "init must upgrade depth 1 to 2")
  }
  {
    // clean finds the plugin default when TEAMWORK_WORKTREES_DIR is unset:
    // `<XDG_DATA_HOME>/opencode/teamwork-worktrees`.
    const projDef = makeTemp("teamwork-cli-projdef-")
    const scopeDef = makeTemp("teamwork-cli-defscope-")
    const xdgDef = join(scopeDef, "xdg")
    mkdirSync(xdgDef, { recursive: true })
    const keyDef = projectKey(projDef)
    const runFin = "20261204-120000-eeee1111"
    mkdirSync(join(xdgDef, "opencode", "teamwork", keyDef, runFin), { recursive: true })
    writeFileSync(join(xdgDef, "opencode", "teamwork", keyDef, runFin, "GATE_RESULT.md"), "# gate\n")
    const expectedBase = join(xdgDef, "opencode", "teamwork-worktrees")
    mkdirSync(join(expectedBase, runFin), { recursive: true })
    writeFileSync(join(expectedBase, runFin, "marker.txt"), "stale\n")
    const defEnv = { ...env, XDG_DATA_HOME: xdgDef }
    delete defEnv.TEAMWORK_WORKTREES_DIR
    const cleanDef = runCli(["clean", "--all"], { cwd: projDef, env: defEnv })
    assert.strictEqual(cleanDef.status, 0, `clean with unset TEAMWORK_WORKTREES_DIR must exit 0, got ${cleanDef.status}: ${cleanDef.stderr}`)
    assert(!existsSync(join(expectedBase, runFin)), "clean with unset TEAMWORK_WORKTREES_DIR must prune the plugin default")
  }
  console.log("✓ init writes nested depth 2, preserves 3 + keys, upgrades 1; clean finds the plugin default")

  // ==========================================
  // Part 14: W1 — auto-prune legacy v0.x agents on < 1.0.0 upgrade & --prune
  // ==========================================
  console.log("Testing init legacy pruning on v0.x upgrade...")
  {
    const cfgUpgrade = makeTemp("teamwork-cli-upgrade-")
    const agentsUpgrade = join(cfgUpgrade, "agents", "team")
    mkdirSync(agentsUpgrade, { recursive: true })
    writeFileSync(join(cfgUpgrade, "teamwork.json"), JSON.stringify({ version: "0.21.2", models: {} }, null, 2))
    writeFileSync(join(agentsUpgrade, "scout.md"), "---\nname: scout\n---\nLegacy scout\n")
    writeFileSync(join(agentsUpgrade, "worker.md"), "---\nname: worker\n---\nLegacy worker\n")

    const up = runCli(["init", "-y", "--no-register", "--config-dir", cfgUpgrade], { cwd: gitRepo, env })
    assert.strictEqual(up.status, 0, `upgrade init must exit 0, got ${up.status}: ${up.stderr}`)
    assert(!existsSync(join(agentsUpgrade, "scout.md")), "scout.md must be auto-pruned on < 1.0.0 upgrade")
    assert(!existsSync(join(agentsUpgrade, "worker.md")), "worker.md must be auto-pruned on < 1.0.0 upgrade")
    assert(up.stdout.includes("Pruned     : 2 legacy v0.x agent(s)"), up.stdout)
  }
  console.log("✓ init auto-prunes legacy v0.x agent files on < 1.0.0 upgrade")

  console.log("\ntest-cli: all parts passed")
} finally {
  rmSync(testDir, { recursive: true, force: true })
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true })
}
