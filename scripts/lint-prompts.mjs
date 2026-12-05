#!/usr/bin/env node
// Prompt/agent linter for @heretek-ai/opencode-teamwork-v2.
//
// Guards the invariants we keep breaking by hand:
//   * one canonical artifact root (the XDG run dir)
//   * one canonical topology enum (parsed from docs/ARTIFACTS.md)
//   * the exact 26-agent 1.0.0 roster, with valid frontmatter
//   * no `mode: primary` on any dispatched subagent
//   * frontmatter permissions in the host list-shape, consistent with
//     plugins/opencode-teamwork/permissions.ts (READ_ONLY + SPEC_ONLY)
//   * tool references limited to the 4 gap-bridge tools
//   * no duplicated "run-time reminder" blocks / self-referential "agent file"
//   * no stale references (Antigravity, defaults.ts, agent.team/*)
//   * no `effect: ask` (would stall a dispatched run)
//   * every command template consumes $ARGUMENTS
//
// Usage: node scripts/lint-prompts.mjs   (exit 1 on any violation)

import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, basename } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const agentsDir = join(root, "agents", "team")
const pluginFile = join(root, "plugins", "opencode-teamwork", "index.ts")
const artifactsFile = join(root, "docs", "ARTIFACTS.md")
const permissionsFile = join(root, "plugins", "opencode-teamwork", "permissions.ts")

const errors = []
const fail = (file, msg) => errors.push(`${basename(file)}: ${msg}`)

const agents = readdirSync(agentsDir).filter((f) => f.endsWith(".md"))
const read = (p) => readFileSync(p, "utf8")

// The exact 26-agent 1.0.0 roster: 10 core + swe_team (M6), 8 duo_discover,
// 3 document-review, 2 LEMMA, 3 tournament (M7).
const EXPECTED_AGENTS = [
  "sentinel.md",
  "interviewer.md",
  "dependency.md",
  "swe-orchestrator.md",
  "spec-miner.md",
  "spec-reviewer.md",
  "implementer.md",
  "test-writer.md",
  "reviewer.md",
  "challenger.md",
  "optimizer.md",
  "optimizer-clarifier.md",
  "optimizer-bootstrapper.md",
  "optimizer-analyst.md",
  "optimizer-worker.md",
  "optimizer-evaluator.md",
  "optimizer-critic.md",
  "optimizer-victory-auditor.md",
  "doc-orchestrator.md",
  "doc-reviewer.md",
  "doc-synthesizer.md",
  "lemma-orchestrator.md",
  "proof-worker.md",
  "tournament-orchestrator.md",
  "proposer.md",
  "referee.md",
]

// Route orchestrators dispatch via subagent, so they must not deny it.
const ORCHESTRATORS = new Set([
  "sentinel.md",
  "swe-orchestrator.md",
  "optimizer.md",
  "doc-orchestrator.md",
  "lemma-orchestrator.md",
  "tournament-orchestrator.md",
])

{
  const expected = new Set(EXPECTED_AGENTS)
  const found = new Set(agents)
  for (const f of EXPECTED_AGENTS) {
    if (!found.has(f)) errors.push(`agents/team/${f} is missing from the 26-agent roster`)
  }
  for (const f of agents) {
    if (!expected.has(f)) fail(join(agentsDir, f), "not in the 26-agent 1.0.0 roster (remove or add to EXPECTED_AGENTS)")
  }
}

// Canonical topologies, parsed from docs/ARTIFACTS.md so there is one source.
// The table lives in the level-2 "Topologies" section; scoping the parse to that
// section keeps unrelated documentation tables (feedbackLog fields, plan inputs,
// …) from being mistaken for topologies.
const EXPECTED_TOPOLOGIES = [
  "small-focused",
  "iterative-coding",
  "distributed-coding",
  "proof",
  "massive-proof",
  "document-review",
]

// Text of the level-2 "Topologies" section, up to the next level-2 heading.
function topologySection(md) {
  const heading = /^##[ \t]+Topologies[ \t]*$/m.exec(md)
  if (!heading) return null
  const rest = md.slice(heading.index + heading[0].length)
  const next = /^##[ \t]+\S/m.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

let canonical = []
if (!existsSync(artifactsFile)) {
  errors.push("docs/ARTIFACTS.md is missing")
} else {
  const md = read(artifactsFile)
  const section = topologySection(md)
  if (section === null) {
    errors.push("docs/ARTIFACTS.md: topology section not found")
  } else {
    canonical = [...section.matchAll(/^\| `([a-z][a-z-]+)` \|/gm)].map((m) => m[1])
    if (canonical.length < 6) errors.push(`docs/ARTIFACTS.md: expected >=6 topologies, found ${canonical.length}`)

    // The parsed set must be exactly the canonical six. This catches a misparse
    // with a message about the document, not about the agent prompts.
    const found = new Set(canonical)
    const missing = EXPECTED_TOPOLOGIES.filter((t) => !found.has(t))
    const extra = [...found].filter((t) => !EXPECTED_TOPOLOGIES.includes(t))
    const duplicates = canonical.filter((t, i) => canonical.indexOf(t) !== i)
    if (missing.length) errors.push(`docs/ARTIFACTS.md: topology section missing canonical topologies: ${missing.join(", ")}`)
    if (extra.length) errors.push(`docs/ARTIFACTS.md: topology section has unknown entries: ${extra.join(", ")}`)
    if (duplicates.length) errors.push(`docs/ARTIFACTS.md: topology section has duplicate entries: ${duplicates.join(", ")}`)
  }
}

const LEGACY = ["large-swarm", "doc-review", "long-proof", "massive-proof-swarm"]
const FORBIDDEN = [
  ["Antigravity", "attribution removed; describe behavior, don't name-drop"],
  ["defaults.ts", "stale path — models live in agent frontmatter / teamwork.json"],
  ["agent.team/*", "stale V1 config key"],
  ["run-time reminder", "duplicated prompt block"],
  ["are in your agent file", "self-referential instruction"],
  ["in your agent file", "self-referential instruction"],
  [".teamwork-runs", "old artifact root"],
  ["<run-id>", "old id terminology"],
  ["# SYSTEM PROMPT PROTECTION", "injected once by session.context, never duplicated per file"],
  ["/home/", "machine-local absolute path"],
  ["/Users/", "machine-local absolute path"],
]

// Deleted v0.x tools: the 1.0.0 surface exposes only the 4 gap-bridge tools.
const DELETED_TOOLS = [
  "teamwork_plan",
  "teamwork_next",
  "teamwork_task",
  "teamwork_status",
  "teamwork_handoff",
  "teamwork_wave",
  "teamwork_claim",
  "teamwork_report",
  "teamwork_evidence",
  "teamwork_final",
  "teamwork_approve",
  "teamwork_verify",
  "teamwork_export",
  "teamwork_timeline",
  "teamwork_locks",
  "teamwork_lemma",
  "teamwork_tournament",
  "teamwork_document",
  "teamwork_route",
  "teamwork_budget",
  "teamwork_preflight",
  "teamwork_recover",
]
const ALLOWED_TOOLS = new Set([
  "teamwork_run",
  "teamwork_peer",
  "teamwork_worktree",
  "teamwork_cost",
])

// Role cohorts, parsed from permissions.ts so the linter and the hook share
// one source of truth instead of a duplicated list.
function parseRoleList(source, name) {
  const m = new RegExp(String.raw`export const ${name}[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\)`).exec(source)
  if (!m) {
    errors.push(`plugins/opencode-teamwork/permissions.ts: ${name} not found`)
    return []
  }
  return [...m[1].matchAll(/"([a-z-]+)"/g)].map((x) => x[1])
}

const permissionsSource = existsSync(permissionsFile) ? read(permissionsFile) : ""
if (!existsSync(permissionsFile)) errors.push("plugins/opencode-teamwork/permissions.ts is missing")
const READ_ONLY_ROLES = parseRoleList(permissionsSource, "READ_ONLY_LEAF_ROLES")
const SPEC_ONLY_ROLES = parseRoleList(permissionsSource, "SPEC_ONLY_ROLES")
const ROSTER_IDS = new Set(EXPECTED_AGENTS.map((f) => f.replace(/\.md$/, "")))

// Parse the list-shape permissions block into [{ action, resource, effect }].
// Returns null when the block is not a YAML list (map-shape is rejected).
function parsePermissions(frontmatter) {
  const lines = frontmatter.split("\n")
  const start = lines.findIndex((l) => /^permissions:\s*$/.test(l))
  if (start === -1) return null
  const entries = []
  let current = null
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break // next top-level key ends the block
    if (/^\s*$/.test(line)) continue
    const item = /^\s*-\s*action:\s*(\S+)\s*$/.exec(line)
    if (item) {
      current = { action: item[1] }
      entries.push(current)
      continue
    }
    const kv = /^\s+(resource|effect):\s*(\S.*)$/.exec(line)
    if (kv && current) {
      current[kv[1]] = kv[2].trim().replace(/^"|"$/g, "")
      continue
    }
    // Any other indented key (e.g. a map-shape `edit:` entry) is not list-shape.
    const stray = /^\s{2,}(\S+):/.exec(line)
    if (stray && !["action", "resource", "effect"].includes(stray[1])) return null
  }
  return entries
}

for (const file of EXPECTED_AGENTS) {
  const path = join(agentsDir, file)
  if (!existsSync(path)) continue // already reported above
  const text = read(path)

  // Frontmatter
  const fm = text.match(/^---\n([\s\S]*?)\n---/)
  if (!fm) { fail(path, "missing frontmatter"); continue }
  for (const key of ["description", "mode", "model", "permissions"]) {
    if (!new RegExp(`^${key}:`, "m").test(fm[1])) fail(path, `frontmatter missing '${key}'`)
  }

  // Mode: only the sentinel may run outside subagent dispatch.
  const mode = /^mode:\s*(\S+)\s*$/m.exec(fm[1])?.[1]
  if (mode !== "subagent" && !(file === "sentinel.md" && mode === "all")) {
    fail(path, `mode must be 'subagent' (orchestrators included), got '${mode}'`)
  }

  // Permissions must be the host list-shape, with a valid effect per entry.
  const perms = parsePermissions(fm[1])
  if (perms === null || perms.length === 0) {
    fail(path, "permissions must be the host list-shape ('- action: ...' entries), not map-shape")
  } else {
    const effectOf = {}
    for (const entry of perms) {
      if (!entry.action || !entry.resource || !entry.effect) {
        fail(path, "permissions entry missing action/resource/effect")
        continue
      }
      if (!["allow", "deny"].includes(entry.effect)) {
        fail(path, `permissions entry '${entry.action}' has non-host effect '${entry.effect}'`)
      }
      effectOf[entry.action] = entry.effect
    }

    const base = file.replace(/\.md$/, "")
    if (READ_ONLY_ROLES.includes(base)) {
      if (effectOf.edit !== "deny") fail(path, `READ_ONLY role must carry 'edit: deny' per permissions.ts`)
      if (effectOf.subagent !== "deny") fail(path, `READ_ONLY role must carry 'subagent: deny' per permissions.ts`)
    }
    if (SPEC_ONLY_ROLES.includes(base)) {
      if (effectOf.subagent !== "deny") fail(path, `SPEC_ONLY role must carry 'subagent: deny' per permissions.ts`)
    }
    if (ORCHESTRATORS.has(file) && effectOf.subagent === "deny") {
      fail(path, "orchestrator must not deny 'subagent' (it dispatches leaf workers)")
    }
  }

  // Forbidden references
  for (const [needle, why] of FORBIDDEN) {
    if (text.includes(needle)) fail(path, `contains '${needle}' (${why})`)
  }

  // Tool references are limited to the 4 gap-bridge tools.
  for (const token of text.matchAll(/teamwork_[a-z_]+/g)) {
    if (!ALLOWED_TOOLS.has(token[0])) fail(path, `references '${token[0]}' (only teamwork_run/peer/worktree/cost exist in 1.0.0)`)
  }
  for (const tool of DELETED_TOOLS) {
    if (text.includes(tool)) fail(path, `names deleted v0.x tool '${tool}'`)
  }

  // Agent cross-references must resolve to the 26-agent roster.
  for (const ref of text.matchAll(/\bteam\/([a-z-]+)\b/g)) {
    if (!ROSTER_IDS.has(ref[1])) fail(path, `references 'team/${ref[1]}' outside the 26-agent roster`)
  }

  // Legacy topology names allowed only on an alias-mapping line (contains '→').
  // Word-boundaried so agent ids like team/doc-reviewer do not false-positive.
  for (const line of text.split("\n")) {
    if (line.includes("→")) continue
    for (const legacy of LEGACY) {
      if (new RegExp(String.raw`\b${legacy}\b`).test(line)) fail(path, `uses legacy topology '${legacy}'`)
    }
  }

  // No dispatched agent may block on 'ask' (would stall the run).
  if (/effect:\s*ask/.test(text)) {
    fail(path, "uses 'effect: ask' but runs dispatched (would stall the run)")
  }
}

// Plugin: commands must consume $ARGUMENTS and not use old paths
const plugin = read(pluginFile)
if (plugin.includes(".teamwork-runs")) fail(pluginFile, "old artifact root")
const argCount = (plugin.match(/\$ARGUMENTS/g) || []).length
const cmdCount = (plugin.match(/name:\s*"/g) || []).length
if (argCount < 1) fail(pluginFile, "no $ARGUMENTS substitution found")
if (argCount < cmdCount - 1) fail(pluginFile, `only ${argCount} $ARGUMENTS for ~${cmdCount} commands`)

// The sentinel routes to every active route, so it must name them all.
{
  const text = read(join(agentsDir, "sentinel.md"))
  for (const route of ["swe_team", "duo_discover", "Document Review", "LEMMA", "Tournament"]) {
    if (!text.includes(route)) fail(join(agentsDir, "sentinel.md"), `does not route to '${route}'`)
  }
}

// Guardrail invariants (see docs/GUARDRAILS.md)
if (!existsSync(join(root, "docs", "GUARDRAILS.md"))) errors.push("docs/GUARDRAILS.md is missing")

// Containment + permission-hook invariants live in run-store.ts and
// permissions.ts since the 1.0.0 split (tools.ts was deleted). Both files must
// exist; a missing file is a loud failure, not a silent skip.
const runStoreFile = join(root, "plugins", "opencode-teamwork", "run-store.ts")
for (const required of [runStoreFile, permissionsFile]) {
  if (!existsSync(required)) fail(required, "required 1.0.0 containment file is missing")
}
if (existsSync(runStoreFile)) {
  const t = read(runStoreFile)
  if (!/sessionId/.test(t)) fail(runStoreFile, "no session-id binding found")
  if (!/relative\(/.test(t) || !/startsWith\(/.test(t)) fail(runStoreFile, "no path-containment check found")
  if (!/realpathSync\(/.test(t)) fail(runStoreFile, "no realpath containment check (symlink escape)")
  if (!/lstatSync\(/.test(t)) fail(runStoreFile, "no lstat check (symlinked run dir)")
}
if (existsSync(permissionsFile)) {
  const p = read(permissionsFile)
  if (!/relative\(/.test(p) || !/startsWith\(/.test(p)) fail(permissionsFile, "no path-containment check found")
  if (!/realpathSync\(/.test(p)) fail(permissionsFile, "no realpath containment check (symlink escape)")
  if (!/lstatSync\(/.test(p)) fail(permissionsFile, "no lstat check (symlinked run dir)")
  if (!/permission\?\.hook|permission\.hook/.test(p)) fail(permissionsFile, "no permission hook found")
}

// No unquoted session-id / command substitution in a git command (injection).
// Scans the agent files AND the plugin's command templates.
const shellScanFiles = [...EXPECTED_AGENTS.map((f) => join(agentsDir, f)), pluginFile]
for (const path of shellScanFiles) {
  if (!existsSync(path)) continue
  // Join backslash line-continuations so a split command can't slip through.
  for (const line of read(path).replace(/\\\r?\n/g, " ").split("\n")) {
    if (!/\bgit\s/.test(line)) continue
    if (line.includes("<session-id>")) fail(path, "unquoted <session-id> in a git command (command-injection risk)")
    if (line.includes("$(")) fail(path, "command substitution in a git command")
  }
}

if (errors.length) {
  console.error(`✗ prompt lint failed (${errors.length}):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`✓ prompt lint passed (${EXPECTED_AGENTS.length} agents, ${canonical.length} topologies)`)
