#!/usr/bin/env node
// @heretek-ai/opencode-teamwork-v2 — installer CLI (1.0.0 slim)
//
//   opencode-teamwork init      pick models + install agents + register plugin
//   opencode-teamwork models    pick models + reinstall agents (no config edit)
//   opencode-teamwork runs      list XDG teamwork runs for this project
//   opencode-teamwork clean     prune git worktrees for finished runs
//   opencode-teamwork doctor    diagnose config, agents, host version and depth
//   opencode-teamwork help

import {
  PACKAGE_NAME,
  TEAM_AGENTS,
  resolveConfigDir,
  writeModelMap,
  installAgents,
  registerPlugin,
  currentModels,
  readModelMapVersion,
  inspectInstalledAgents,
  pruneLegacyAgents,
} from "../lib/team.mjs"
import { detectAvailableModels, pickModels, applyOverrides } from "../lib/picker.mjs"
import { listTeamworkRuns, pruneTeamworkWorktrees } from "../lib/runs.mjs"
import { runDoctor, nextSteps, checkOpencodeVersion, checkSubagentDepth, checkAgentHygiene } from "../lib/doctor.mjs"

// Echo a user-supplied value in an error message: control characters and
// Unicode bidi/directional overrides become "?", and the value is capped, so
// a hostile argv cannot inject escapes, reorder text, or bloat stderr.
function safeEcho(value, max = 64) {
  const shown = String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/g, "?")
  return shown.length > max ? `${shown.slice(0, max)}...` : shown
}

const HELP = `@heretek-ai/opencode-teamwork-v2

Usage: opencode-teamwork <command> [options]

Commands:
  init       Pick a model for each team agent, install agents, register the plugin
  models     Same as init but never edits opencode.json
  runs       List XDG teamwork runs for this project (--json for raw data)
  clean      Prune git worktrees for finished runs (--all, --session, --force)
  doctor     Diagnose config, agents, model sync, host version and worktree health
  help       Show this help

Options:
  -y, --yes              Accept current/default models without prompting
      --all <model>      Use one model for every agent (e.g. anthropic/claude-sonnet-4-5)
      --model <id>=<m>   Override one agent (repeatable), id may omit the "team/" prefix
      --session <id>     Target a specific run id (for clean)
      --json             Print doctor or runs output as raw JSON
      --force            With clean: remove a worktree even when its run is still active
      --reason <text>    Recorded reason for a forced clean
      --no-register      Don't touch opencode.json(c)
      --refresh          Overwrite agent prompt bodies with the shipped versions
                         (keeps your model choices; backs up the old files)
      --prune            Back up and remove legacy v0.x agent files
      --config-dir <dir> Override the OpenCode config directory
      --dry-run          Print what would change without writing files
  -h, --help             Show this help
`

// Boolean CLI flags: token -> [option key, value].
const BOOLEAN_FLAGS = new Map([
  ["-y", ["yes", true]],
  ["--yes", ["yes", true]],
  ["--no-register", ["register", false]],
  ["--dry-run", ["dryRun", true]],
  ["--refresh", ["refresh", true]],
  ["--prune", ["prune", true]],
  ["--json", ["json", true]],
  ["--force", ["force", true]],
  ["-h", ["help", true]],
  ["--help", ["help", true]],
])

// Value CLI flags: token -> option key taking the next argv word.
const VALUE_FLAGS = new Map([
  ["--config-dir", "configDir"],
  ["--reason", "reason"],
])

function parseModelAssignment(options, pair) {
  const eq = pair.indexOf("=")
  if (eq <= 0) {
    console.warn(`Ignoring malformed --model "${safeEcho(pair)}" (expected id=provider/model)`)
    return
  }
  const id = pair.slice(0, eq).trim()
  const value = pair.slice(eq + 1).trim()
  if (!value) {
    console.warn(`Ignoring --model "${safeEcho(id)}" with an empty value (expected id=provider/model)`)
    return
  }
  if (!isProviderModelToken(value)) {
    console.warn(`Ignoring invalid --model value "${safeEcho(value)}" for "${safeEcho(id)}" (expected provider/model, e.g. anthropic/claude-sonnet-4-5)`)
    return
  }
  options.assignments[id] = value
}

// A token that looks like a flag is never consumed as a value: `clean --all
// --force` leaves `--force` alone instead of swallowing it as the --all model,
// and `clean --all --reason test` keeps `test` as the reason instead of
// reinterpreting it as a positional --session filter.
function isFlagToken(token) {
  return typeof token === "string" && token.startsWith("-") && token.length > 1
}

// Split `--flag=value` into ["--flag", "value"]; bare tokens yield undefined.
function splitFlagValue(arg) {
  if (typeof arg === "string" && arg.startsWith("--")) {
    const eq = arg.indexOf("=")
    if (eq > 2) return [arg.slice(0, eq), arg.slice(eq + 1)]
  }
  return [arg, undefined]
}

// `provider/model` token: no whitespace and a slash with a character on each
// side. Mirrors the picker check so `--all` is rejected before any write.
function isProviderModelToken(value) {
  const text = String(value ?? "")
  if (text.length < 3 || /\s/.test(text)) return false
  return text.slice(1, -1).includes("/")
}

// Take an explicit `--flag=value` or the next argv word, unless the next word
// is missing or itself looks like a flag. Returns undefined and records an
// exit-2 error instead of consuming the flag.
function takeValue(rest, flag, inlineValue, errors) {
  if (inlineValue !== undefined) return inlineValue
  const next = rest[0]
  if (next === undefined || isFlagToken(next)) {
    errors.push(
      "Missing value for " + flag + " (expected a value, got " + (next === undefined ? "nothing" : '"' + safeEcho(next) + '"') + ")",
    )
    return undefined
  }
  return rest.shift()
}

function handleAllFlag(options, command, rest, arg, inlineValue, errors) {
  // `clean --all` is a boolean prune switch: it never consumes the next
  // token. `init`/`models --all` need a provider/model value instead, and
  // a bare or malformed `--all` is an exit-2 error reported before any
  // write (a bare boolean must never be persisted as an agent model).
  if (command !== "init" && command !== "models") {
    if (inlineValue !== undefined) console.warn(`Ignoring value for "${safeEcho(arg)}"`)
    options.all = true
    return
  }
  const value = takeValue(rest, arg, inlineValue, errors)
  if (value === undefined) return
  if (!isProviderModelToken(value)) {
    errors.push(`Invalid value for --all: "${safeEcho(value)}" (expected provider/model, e.g. anthropic/claude-sonnet-4-5)`)
    return
  }
  options.all = value
}

function applyValueFlag(options, arg, rest, inlineValue, errors) {
  const value = takeValue(rest, arg, inlineValue, errors)
  if (value !== undefined) options[VALUE_FLAGS.get(arg)] = value
}

function handleFlagToken(options, command, rest, raw, errors) {
  const [arg, inlineValue] = splitFlagValue(raw)
  if (BOOLEAN_FLAGS.has(arg)) {
    if (inlineValue !== undefined) console.warn(`Ignoring value for boolean flag "${safeEcho(arg)}"`)
    const [key, value] = BOOLEAN_FLAGS.get(arg)
    options[key] = value
    return
  }
  if (VALUE_FLAGS.has(arg)) {
    applyValueFlag(options, arg, rest, inlineValue, errors)
    return
  }
  if (arg === "--session" || arg === "--model") {
    const val = takeValue(rest, arg, inlineValue, errors)
    if (val === undefined) return
    if (arg === "--session") options.session = val
    else parseModelAssignment(options, val)
    return
  }
  if (arg === "--all") {
    handleAllFlag(options, command, rest, arg, inlineValue, errors)
    return
  }
  if (arg && !options.session && command === "clean" && !arg.startsWith("-")) {
    options.session = arg
    return
  }
  if (arg) console.warn(`Ignoring unknown argument: ${safeEcho(arg)}`)
}

function parseArgs(argv) {
  const options = { command: undefined, yes: false, all: undefined, assignments: {}, register: true, dryRun: false, refresh: false, prune: false, configDir: undefined, session: undefined, json: false, help: false, force: false }
  const errors = []
  const rest = [...argv]
  options.command = rest.shift()
  while (rest.length) {
    handleFlagToken(options, options.command, rest, rest.shift(), errors)
  }
  return { options, errors }
}

function isInteractive(options) {
  return !options.yes && Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY)
}

function printRegistrationSummary(registration) {
  if (!registration) return
  if (registration.status === "added") {
    console.log(`Plugin     : added "${registration.entry}" to ${registration.file}`)
  } else if (registration.status === "already") {
    console.log(`Plugin     : already configured (${registration.entry}) in ${registration.file}`)
  } else if (registration.status === "commented") {
    console.log(`Plugin     : ${registration.file} has comments — not rewriting it. Add "${PACKAGE_NAME}" to "plugins" manually.`)
  } else if (registration.status === "symlink") {
    console.log(`Plugin     : ${registration.file} is a symlink — refusing to rewrite it. Add "${PACKAGE_NAME}" to "plugins" manually.`)
  } else if (registration.status === "unparsed") {
    console.log(`Plugin     : could not parse ${registration.file} — add "${PACKAGE_NAME}" to "plugins" manually`)
  }
}

function printHygieneSummary(prune, hygiene) {
  if (prune?.pruned?.length) {
    console.log(`Pruned     : ${prune.pruned.length} legacy v0.x agent(s): ${prune.pruned.join(", ")}`)
    if (prune.backupDir) console.log(`Prune bak  : ${prune.backupDir}`)
  }
  if (hygiene?.legacy?.length) {
    console.warn(`Warning    : ${hygiene.legacy.length} legacy v0.x agent file(s) remain in ${hygiene.targetDir}: ${hygiene.legacy.join(", ")}. Run \`opencode-teamwork init --prune\`.`)
  }
  if (hygiene?.stalePrompts?.length) {
    console.warn(
      `Warning    : ${hygiene.stalePrompts.length} installed agent prompt(s) still reference removed v0.x tools (${hygiene.stalePrompts.map((s) => s.file).join(", ")}). Run \`opencode-teamwork init --refresh --prune\`.`,
    )
  }
}

function printSummary(configDir, models, install, registration, { init = false, prune, hygiene } = {}) {
  const changed = install.created.length + install.updated.length
  console.log("")
  console.log(`Config dir : ${configDir}`)
  console.log(`Agents     : ${TEAM_AGENTS.length} (${install.created.length} created, ${install.updated.length} updated, ${install.unchanged.length} unchanged)`)
  if (install.backupDir) console.log(`Backups    : ${install.backupDir}`)
  if (install.missing.length) console.log(`Missing    : ${install.missing.join(", ")}`)
  printHygieneSummary(prune, hygiene)
  printRegistrationSummary(registration)
  console.log("\nModel assignment:")
  for (const agent of TEAM_AGENTS) console.log(`  ${agent.id.padEnd(20)} ${models[agent.id]}`)
  if (changed === 0 && !registration) console.log("\nNothing changed.")
  console.log("\nRestart OpenCode (or run `opencode reload`) to pick up the changes.")
  if (init) {
    console.log("\nNext steps:")
    console.log("  opencode-teamwork models")
    console.log("  /teamwork  (in OpenCode)")
  }
}

async function run(options, { register, init = false }) {
  const configDir = resolveConfigDir(options.configDir)
  const priorVersion = readModelMapVersion(configDir)
  const isPreV1Upgrade = typeof priorVersion === "string" && priorVersion.startsWith("0.")
  const current = currentModels(configDir)

  let models = current
  if (isInteractive(options)) {
    const available = await detectAvailableModels()
    models = await pickModels({ current, available })
  }
  models = applyOverrides(models, { all: options.all, assignments: options.assignments })

  const install = installAgents({ configDir, models, dryRun: options.dryRun, refresh: options.refresh === true })
  const shouldPrune = options.prune === true || isPreV1Upgrade
  const prune = shouldPrune ? pruneLegacyAgents({ configDir, dryRun: options.dryRun }) : undefined
  if (!options.dryRun) writeModelMap(configDir, models)
  const hygiene = inspectInstalledAgents(configDir)
  const registration = register ? registerPlugin({ configDir, dryRun: options.dryRun }) : undefined

  printSummary(configDir, models, install, registration, { init, prune, hygiene })
}

// JSON.stringify escapes C0 only; escape DEL and C1 (incl. 0x9b CSI) too so
// no raw control byte from a run file can reach the terminal.
function printSanitizedJson(value) {
  const json = JSON.stringify(value, null, 2).replace(
    /[\x7f-\x9f]/g,
    (c) => String.raw`\u` + (c.codePointAt(0) ?? 0).toString(16).padStart(4, "0"),
  )
  console.log(json)
}

function runsCommand(options) {
  const runs = listTeamworkRuns(process.cwd())
  if (options.json) {
    printSanitizedJson(runs.map(({ mtime, ...rest }) => rest))
    return
  }
  if (!runs.length) {
    console.log("No Teamwork runs found in the XDG run store.")
    return
  }

  console.log(`Teamwork Runs (${runs.length}):\n`)
  console.log(
    "RUN ID".padEnd(28) +
    "SPEC".padEnd(8) +
    "PEERS".padEnd(8) +
    "GATE".padEnd(8) +
    "UPDATED",
  )
  console.log("-".repeat(80))

  for (const r of runs) {
    console.log(
      r.runId.padEnd(28) +
      (r.hasSpec ? "yes".padEnd(8) : "-- ".padEnd(8)) +
      (r.hasPeers ? "yes".padEnd(8) : "-- ".padEnd(8)) +
      (r.hasGateResult ? "yes".padEnd(8) : "-- ".padEnd(8)) +
      r.updatedAt,
    )
  }
}

function cleanCommand(options) {
  const res = pruneTeamworkWorktrees(process.cwd(), {
    all: Boolean(options.all),
    sessionId: options.session,
    force: options.force === true,
    ...(options.reason ? { reason: options.reason } : {}),
  })
  if (res.refused.length) {
    for (const entry of res.refused) {
      console.error(`refused: ${entry.sessionId} still has an active run; use --force only after confirming the run is done`)
    }
    process.exitCode = 1
  }
  if (res.forced.length) {
    for (const entry of res.forced) {
      console.error(`WARNING: --force cleaned ${entry.sessionId} despite an active run`)
    }
  }
  if (!res.count) {
    console.log("No worktrees were cleaned.")
  } else {
    console.log(`Cleaned ${res.count} worktree director${res.count === 1 ? "y" : "ies"}: ${res.removed.join(", ")}`)
  }
}

const DOCTOR_INDICATORS = { pass: "[✓]", warn: "[!]", fail: "[✗]" }

function printDoctorChecks(checks) {
  for (const check of checks) {
    const indicator = DOCTOR_INDICATORS[check.status] || DOCTOR_INDICATORS.fail
    console.log(`${indicator} ${check.name.padEnd(20)} ${check.message}`)
  }
}

function printDoctorHuman(report, steps, extras) {
  console.log("opencode-teamwork doctor")
  console.log(`Config dir: ${report.configDir ?? ""}\n`)
  printDoctorChecks(report.checks)
  printDoctorChecks(extras)

  const failed = [...report.checks, ...extras].filter((check) => check.status === "fail").length
  const warned = [...report.checks, ...extras].filter((check) => check.status === "warn").length
  console.log("")
  if (failed === 0 && report.ok) {
    console.log(warned ? `Environment looks healthy (${warned} warning(s)).` : "Environment looks healthy.")
  } else {
    const warnNote = warned ? ` and ${warned} warning(s)` : ""
    console.log(`Environment has ${failed} failing check(s)${warnNote}.`)
  }
  if (steps.length) {
    console.log("\nNext steps:")
    for (const step of steps) console.log(`  → ${step}`)
  }
}

function doctorCommand(options) {
  const configDir = resolveConfigDir(options.configDir)
  const report = runDoctor({ configDir, cwd: process.cwd() })
  const steps = nextSteps(report.checks)
  // Additive M8+ checks: host 2.4.x lineage, nested experimental.subagent_depth,
  // and agent hygiene (legacy v0.x files / stale prompt tool tokens).
  // Warn-only by design — they never change the seven-check exit contract.
  const extras = [checkOpencodeVersion(), checkSubagentDepth(configDir), checkAgentHygiene(configDir)]

  if (options.json) {
    printSanitizedJson({
      configDir,
      ...report,
      nextSteps: steps,
      opencodeVersion: extras[0],
      subagentDepth: extras[1],
      agentHygiene: extras[2],
    })
    process.exitCode = report.ok ? 0 : 1
    return
  }

  printDoctorHuman({ ...report, configDir }, steps, extras)
  process.exitCode = report.ok ? 0 : 1
}

async function main() {
  const { options, errors } = parseArgs(process.argv.slice(2))
  // Missing/invalid values are diagnosed before any command runs, so a bad
  // `--all` can never reach a write. Exit 2 (usage error), not 1.
  if (errors.length) {
    for (const error of errors) console.error(`opencode-teamwork: ${error}`)
    console.error("Run `opencode-teamwork --help` for usage.")
    process.exitCode = 2
    return
  }
  let command = options.command || (options.help ? "help" : "init")
  if (command === "--help" || command === "-h") command = "help"

  if (options.help || command === "help") {
    console.log(HELP)
    return
  }
  if (!["init", "models", "runs", "clean", "doctor"].includes(command)) {
    console.error(`Unknown command: ${safeEcho(command)}\n`)
    console.log(HELP)
    process.exitCode = 1
    return
  }

  if (command === "runs") return runsCommand(options)
  if (command === "clean") return cleanCommand(options)
  if (command === "doctor") return doctorCommand(options)
  if (command === "models") {
    return run(options, { register: false })
  }
  return run(options, { register: options.register, init: true })
}

try {
  await main()
} catch (error) {
  console.error(`@heretek-ai/opencode-teamwork-v2: ${error?.message || error}`)
  process.exitCode = 1
}
