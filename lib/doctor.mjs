// @heretek-ai/opencode-teamwork-v2 — diagnostic engine
//
// Dependency-free health check shared by the `opencode-teamwork doctor` CLI and
// the plugin. It inspects the resolved OpenCode config directory, the installed
// `team/*` agents, the model map and the local git/worktree environment and
// returns a stable, ordered report:
//
//   { ok, checks: [{ name, status: "pass"|"warn"|"fail", message }] }
//
// The seven check names and their order are a fixed contract — never omit,
// rename or reorder them. `ok` is true only when no check failed.
//
// Nothing here mutates state or calls process.exit(); exit codes are the CLI's
// job. Shell probes go through execFileSync with a fixed argv array and never
// interpolate a shell string (see SECURITY notes below).

import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { resolveTrustedExecutable } from "./exec-path.mjs"
import {
  TEAM_AGENTS,
  PACKAGE_NAME,
  resolveConfigDir,
  findConfigFile,
  stripJsonComments,
  readModelFromFile,
  readRawModelMap,
  modelMapPath,
  inspectInstalledAgents,
} from "./team.mjs"

/** The stable, ordered set of check names reported by runDoctor(). */
export const CHECK_NAMES = [
  "config_file",
  "plugin_registration",
  "agents_installed",
  "model_sync",
  "git_installed",
  "git_repository",
  "worktrees_dir",
]

// One advisory command per check. Only the first non-pass check is reported, so
// the user always gets a single next action rather than a wall of suggestions.
const NEXT_STEP_BY_CHECK = {
  config_file: `opencode plugin add ${PACKAGE_NAME}`,
  plugin_registration: `opencode plugin add ${PACKAGE_NAME}`,
  agents_installed: "opencode-teamwork init",
  model_sync: "opencode-teamwork models",
  git_installed: "Install git (https://git-scm.com/downloads)",
  git_repository: "git init",
  worktrees_dir: "Set TEAMWORK_WORKTREES_DIR to a writable directory",
}

/**
 * Advice for the first non-pass check; purely additive to the seven-check
 * report. Returns a single-element array with one command, or [] when every
 * check passed. Later failures are deliberately ignored once the first is
 * matched, so the user fixes the environment one step at a time.
 *
 * @param {Array<{ name: string, status: "pass"|"warn"|"fail" }>} checks
 * @returns {string[]}
 */
export function nextSteps(checks) {
  if (!Array.isArray(checks)) return []
  const first = checks.find((check) => check && check.status !== "pass")
  if (!first) return []
  const step = NEXT_STEP_BY_CHECK[first.name]
  return step ? [step] : []
}

// --- path safety ------------------------------------------------------------
//
// Every file we touch must stay inside the resolved config dir. Paths are
// always built with resolve()/join() from a trusted root and then verified with
// a relative() containment test so `..` traversal cannot escape. When the
// target exists we additionally compare realpath()s to reject symlink escapes.

/** True when `target` is `root` itself or nested inside it (both absolute). */
function isWithin(root, target) {
  const rel = relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Resolve `segments` under `root`, returning undefined if it escapes root. */
function containedJoin(root, ...segments) {
  const base = resolve(root)
  const target = resolve(base, ...segments)
  return isWithin(base, target) ? target : undefined
}

/**
 * existsSync for a path that must remain inside `root`. When the path exists we
 * resolve symlinks and re-check containment so a symlinked agent file cannot
 * point outside the config dir.
 */
function safeExists(file, root) {
  if (!file) return false
  try {
    const realFile = realpathSync(file)
    const realRoot = realpathSync(root)
    return isWithin(realRoot, realFile) && existsSync(realFile)
  } catch {
    // Missing path (or missing root): fall back to a plain existence check.
    return existsSync(file)
  }
}

// --- individual checks ------------------------------------------------------

function checkConfigFile({ configDir }) {
  const file = findConfigFile(configDir)
  if (file) return { status: "pass", message: `Found ${file}` }
  return {
    status: "warn",
    message: `No opencode.json(c) in ${configDir} — it would be created on next install`,
  }
}

function teamworkEntryValue(entry) {
  if (typeof entry === "string") return entry
  if (entry && typeof entry === "object") return entry.package
  return undefined
}

function isTeamworkEntry(entry) {
  const value = teamworkEntryValue(entry)
  return typeof value === "string" && value.includes("opencode-teamwork")
}

function checkPluginRegistration({ configDir }) {
  const file = findConfigFile(configDir)
  if (!file) {
    return { status: "warn", message: `No config file in ${configDir} — plugin not registered yet` }
  }

  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    return { status: "warn", message: `Could not read ${file}: ${error?.message || error}` }
  }

  let data
  try {
    data = JSON.parse(stripJsonComments(raw))
  } catch (error) {
    return { status: "warn", message: `Could not parse ${file}: ${error?.message || error}` }
  }

  const plugins = Array.isArray(data?.plugins) ? data.plugins : []
  const entry = plugins.find(isTeamworkEntry)
  if (entry !== undefined) {
    return { status: "pass", message: `Plugin registered in ${file}` }
  }
  return { status: "warn", message: `${file} does not register an opencode-teamwork plugin` }
}

function checkAgentsInstalled({ configDir }) {
  const targetDir = containedJoin(configDir, "agents", "team")
  const missing = []
  for (const agent of TEAM_AGENTS) {
    const file = targetDir ? containedJoin(targetDir, agent.file) : undefined
    if (!safeExists(file, configDir)) missing.push(agent.id)
  }

  if (!missing.length) {
    return { status: "pass", message: `All ${TEAM_AGENTS.length} team agents installed in ${targetDir}` }
  }
  return {
    status: "fail",
    message: `Missing ${missing.length}/${TEAM_AGENTS.length} agents: ${missing.join(", ")}`,
  }
}

function checkModelSync({ configDir }) {
  const raw = readRawModelMap(configDir)
  const entries = Object.entries(raw).filter(([, value]) => value)
  if (!existsSync(modelMapPath(configDir)) || !entries.length) {
    return { status: "pass", message: "No teamwork.json overrides to compare" }
  }

  const targetDir = containedJoin(configDir, "agents", "team")
  const disagreeing = []
  for (const [id, expected] of entries) {
    const agent = TEAM_AGENTS.find((a) => a.id === id)
    if (!agent || !targetDir) continue
    const file = containedJoin(targetDir, agent.file)
    if (!safeExists(file, configDir)) continue
    const actual = readModelFromFile(file)
    if (actual !== expected) {
      disagreeing.push(`${id} (file: ${actual || "none"}, teamwork.json: ${expected})`)
    }
  }

  if (!disagreeing.length) {
    return { status: "pass", message: `teamwork.json matches installed agents (${entries.length} entries)` }
  }
  return {
    status: "warn",
    message: `Model mismatch for ${disagreeing.length} agent(s): ${disagreeing.join("; ")}`,
  }
}

// SECURITY: the only shell probe allowed here. Fixed argv, no shell, no
// interpolation, no user input — `git --version` and nothing else.
function checkGitInstalled() {
  const gitBin = resolveTrustedExecutable("git")
  if (!gitBin) return { status: "fail", message: "git was not found on PATH" }
  try {
    execFileSync(gitBin, ["--version"], { stdio: "ignore" })
    return { status: "pass", message: "git is available on PATH" }
  } catch {
    return { status: "fail", message: "git was not found on PATH" }
  }
}

// SECURITY: same discipline as checkGitInstalled — execFileSync + fixed argv.
function checkGitRepository({ cwd }) {
  const gitBin = resolveTrustedExecutable("git")
  if (!gitBin) return { status: "warn", message: `${cwd} is not inside a git work tree` }
  try {
    execFileSync(gitBin, ["rev-parse", "--is-inside-work-tree"], { cwd, stdio: "ignore" })
    return { status: "pass", message: `${cwd} is inside a git work tree` }
  } catch {
    return { status: "warn", message: `${cwd} is not inside a git work tree` }
  }
}

/** `<XDG_DATA_HOME|~/.local/share>/opencode/teamwork`. Read from env per call. */
function teamworkDataDir() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "opencode", "teamwork")
}

/** Worktree base: env override, else `<xdgData>/opencode/teamwork-worktrees`. */
function teamworkWorktreesDir() {
  const override = process.env.TEAMWORK_WORKTREES_DIR?.trim()
  if (override) return resolve(override)
  return join(dirname(teamworkDataDir()), "teamwork-worktrees")
}

function checkWorktreesDir() {
  const configured = process.env.TEAMWORK_WORKTREES_DIR?.trim()
  let dir
  try {
    dir = teamworkWorktreesDir()
  } catch (error) {
    return { status: "warn", message: `Could not resolve worktrees directory: ${error?.message || error}` }
  }
  if (!dir) return { status: "warn", message: "Could not resolve worktrees directory" }

  const exists = existsSync(dir)
  const source = configured ? " (from TEAMWORK_WORKTREES_DIR)" : ""
  return {
    status: "pass",
    message: `${dir}${source} — ${exists ? "exists" : "will be created on first run"}`,
  }
}

const PROBES = {
  config_file: checkConfigFile,
  plugin_registration: checkPluginRegistration,
  agents_installed: checkAgentsInstalled,
  model_sync: checkModelSync,
  git_installed: checkGitInstalled,
  git_repository: checkGitRepository,
  worktrees_dir: checkWorktreesDir,
}

// --- additive CLI-only checks (M8) ------------------------------------------
//
// `runDoctor()` keeps its stable seven-check contract above. The two checks
// below are reported separately by the CLI (human text + additive `--json`
// keys) so the seven-check order, the `nextSteps` mapping and the exit-code
// contract stay untouched:
//
// - `opencode_version`: the plugin peer is `@opencode/plugin@^2.4`.
// - `subagent_depth`: nested Sentinel -> worker dispatch needs
//   `experimental.subagent_depth >= 2` (host default is 1). A top-level
//   `subagent_depth` key is rejected by the host and never counts.

/**
 * Read the nested `experimental.subagent_depth` from the active config file.
 * The host default is 1; a top-level `subagent_depth` key is ignored.
 *
 * @returns {{ depth: number, source: string }}
 */
function readSubagentDepth(configDir) {
  const fallback = (source) => ({ depth: 1, source })
  const file = findConfigFile(configDir)
  if (!file) return fallback("default 1 (no config file)")
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    return fallback(`default 1 (could not read ${file}: ${error?.message || error})`)
  }
  let data
  try {
    data = JSON.parse(stripJsonComments(raw))
  } catch (error) {
    return fallback(`default 1 (could not parse ${file}: ${error?.message || error})`)
  }
  const experimental = data?.experimental
  const nested = experimental && typeof experimental === "object" ? experimental.subagent_depth : undefined
  if (typeof nested === "number" && Number.isFinite(nested)) {
    return { depth: nested, source: `experimental.subagent_depth in ${file}` }
  }
  if (data?.subagent_depth !== undefined) {
    return fallback(`default 1 (top-level subagent_depth in ${file} is ignored by the host; nest it under "experimental")`)
  }
  return fallback(`default 1 (no experimental.subagent_depth in ${file})`)
}

/**
 * Warn-only depth check: depth 1 rejects nested dispatch with
 * "Subagent depth limit reached (1)", depth >= 2 allows it.
 */
export function checkSubagentDepth(configDir) {
  const { depth, source } = readSubagentDepth(configDir)
  // Only an integer depth >= 2 unlocks nested dispatch; a fractional value
  // like 2.5 never fully enables a second level, so it must warn.
  if (Number.isInteger(depth) && depth >= 2) {
    return { name: "subagent_depth", status: "pass", message: `Nested subagents allowed (depth ${depth}; ${source})` }
  }
  return {
    name: "subagent_depth",
    status: "warn",
    message: `Subagent depth is ${depth} (${source}) — nested dispatch needs "experimental": { "subagent_depth": 2 }`,
  }
}

/** Warn-only host check: the plugin peer range is `@opencode/plugin@^2.4`. */
export function checkOpencodeVersion() {
  const opencodeBin = resolveTrustedExecutable("opencode")
  if (!opencodeBin) {
    return { name: "opencode_version", status: "warn", message: "opencode not found on PATH — could not verify host is 2.4.x" }
  }
  let out
  try {
    out = execFileSync(opencodeBin, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  } catch {
    return { name: "opencode_version", status: "warn", message: `could not run ${opencodeBin} --version` }
  }
  const verMatch = /\d{1,10}\.\d{1,10}\.\d{1,10}/.exec(out)
  const match = verMatch ? verMatch[0].split(".") : null
  if (match?.[0] === "2" && match[1] === "4") {
    return { name: "opencode_version", status: "pass", message: `OpenCode ${verMatch[0]} (2.4.x) via ${opencodeBin}` }
  }
  const shown = ((verMatch?.[0] ?? out.slice(0, 40)) || "unknown").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/g, "?")
  return {
    name: "opencode_version",
    status: "warn",
    message: `OpenCode version ${shown} is not 2.4.x (plugin peer is @opencode/plugin@^2.4)`,
  }
}

/** Warn-only additive check: orphaned legacy agents or stale v0.x prompt tool tokens. */
export function checkAgentHygiene(configDir) {
  const { legacy, customOrphaned, stalePrompts } = inspectInstalledAgents(configDir)
  const parts = []
  if (legacy.length > 0) parts.push(`${legacy.length} legacy v0.x agent file(s): ${legacy.join(", ")}`)
  if (stalePrompts.length > 0) {
    parts.push(
      `${stalePrompts.length} stale prompt(s) referencing removed tools: ${stalePrompts.map((s) => s.file).join(", ")}`,
    )
  }
  if (customOrphaned.length > 0) {
    parts.push(`${customOrphaned.length} non-roster file(s): ${customOrphaned.join(", ")}`)
  }
  if (parts.length === 0) {
    return { name: "agent_hygiene", status: "pass", message: "No legacy agent files or stale prompt tool references" }
  }
  return {
    name: "agent_hygiene",
    status: "warn",
    message: `${parts.join("; ")} — run "opencode-teamwork init --refresh --prune"`,
  }
}

/**
 * Run every diagnostic check and return the stable report object.
 *
 * @param {{ configDir?: string, cwd?: string }} [options]
 * @returns {{ ok: boolean, checks: Array<{ name: string, status: "pass"|"warn"|"fail", message: string }> }}
 */
export function runDoctor({ configDir, cwd } = {}) {
  const resolvedConfigDir = resolve(configDir || resolveConfigDir())
  const resolvedCwd = resolve(cwd || process.cwd())
  const context = { configDir: resolvedConfigDir, cwd: resolvedCwd }

  const checks = CHECK_NAMES.map((name) => {
    try {
      const result = PROBES[name](context)
      return { name, status: result.status, message: result.message }
    } catch (error) {
      // A probe must never take down the whole runner.
      return { name, status: "warn", message: `probe threw: ${error?.message || error}` }
    }
  })

  return { ok: checks.every((check) => check.status !== "fail"), checks }
}
