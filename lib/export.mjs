// lib/export.mjs — Teamwork run report export (READ-ONLY)
//
// buildExportData(projectRoot, sessionId) reads one run directory and returns a
// plain data object. It never throws: an invalid or missing run yields an object
// whose `error` field is a string.
//
// renderExport(data, { format }) is a pure function of its input. format is
// "markdown" for GitHub-flavoured Markdown; anything else (including undefined)
// renders the single-file offline HTML document.
//
// Zero runtime dependencies. Node >= 18. No writes, no network, no scripts in
// the output, no clock reads.
//
// Security note: this module uses the shared bounded reader in
// ./bounded-read.mjs (which delegates to plugins/opencode-teamwork/safe-fs.mjs)
// and is intentionally not routed through
// plugins/opencode-teamwork/tournament.ts. The run's realpath is resolved once
// per run and every artifact read is checked after open. On Linux with
// /proc/self/fd an intermediate-directory symlink cannot return outside bytes;
// on macOS/Windows that race remains a documented residual risk (ADR 0004).

import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { readBoundedWithin } from "./bounded-read.mjs"
import {
  baseEventFields,
  fmtDuration,
  isRecord,
  isValidTaskId,
  mib,
  numberOrNull,
  own,
  readJsonLines,
  pushReadDiag,
  reportPathFor,
  runRootIsLink,
} from "./run-common.mjs"

const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/
// A task id becomes a path segment (verify/report-<id>.json): one safe segment only.
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
const SEVERITIES = ["critical", "high", "medium", "low"]
const PREFLIGHT_STATUSES = new Set(["READY", "MISSING", "OUTAGE", "SKIPPED"])

const MAX_EVENTS_BYTES = 8 * 1024 * 1024
const MAX_JSON_BYTES = 16 * 1024 * 1024
const MAX_PITFALLS_BYTES = 1 * 1024 * 1024
const MAX_TASKS = 500
const MAX_FINDINGS = 200
const MAX_PITFALLS = 500
const MAX_FATAL = 50
const MAX_TEXT = 4000
const MAX_SHORT = 300
const MAX_PITFALL = 500

const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }

// ------------------------------------------------------------ small helpers
// isRecord/own/numberOrNull live in ./run-common.mjs so the export and
// timeline readers stay a single implementation.

function nonNegInt(value) {
  const n = numberOrNull(value)
  return n !== null && n >= 0 ? Math.floor(n) : 0
}

// Printable text: control characters become spaces, trimmed, capped in length.
// Returns null for values that are not strings or finite numbers.
function txt(value, max = MAX_TEXT) {
  let s
  if (typeof value === "string") s = value
  else if (typeof value === "number" && Number.isFinite(value)) s = String(value)
  else if (typeof value === "boolean") s = String(value)
  else return null
  s = s.replace(CTRL, " ").trim()
  if (s.length > max) s = s.slice(0, max) + "…"
  return s
}

// Non-empty text or null.
function strOrNull(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null
  return txt(value, max) || null
}

// isValidTaskId lives in ./run-common.mjs (shared report path gate).

// Defang absolute URLs in text. The HTML output must contain no http(s) URL at
// all, even when a summary or a pitfall quotes one. "https://" becomes "https[://]".
function defang(s) {
  return s.replace(/https?:\/\//gi, (m) => m.replace("://", "[://]"))
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESC[c])
}

// Escaped HTML text for any dynamic value. Never returns raw user text.
function h(value, fallback = "—", max = MAX_TEXT) {
  const s = txt(value, max)
  return escapeHtml(s ? defang(s) : fallback)
}

// Escaped GFM text for table cells and list items. Backslash-escapes the
// characters that would otherwise start Markdown markup or HTML.
function md(value, fallback = "—", max = MAX_TEXT) {
  const s = txt(value, max)
  if (!s) return fallback
  return s.replace(/[\\`*_[\]<>|~!&]/g, String.raw`\$&`)
}

function int(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a"
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

function fmtUsd(value) {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : "n/a"
}

// fmtDuration/parseTs/mib/runRootIsLink/isValidTaskId live in ./run-common.mjs
// so the export and timeline readers stay a single implementation.

// ------------------------------------------------------------ bounded reads
// readBounded lives in ./bounded-read.mjs so the export and timeline readers
// stay a single implementation.

function isRealDir(p) {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

// runRootIsLink lives in ./run-common.mjs (shared with the timeline reader).

function oversizeDiag(label, r) {
  return { file: label, message: `${label} exceeds the ${mib(r.cap)} MiB read cap (${mib(r.size)} MiB); it was not read` }
}

function unreadableDiag(label, why = "is not a regular file; it was not read") {
  return { file: label, message: `${label} ${why}` }
}

// Read and parse one JSON object. Absent is silent. Oversize, unreadable or
// malformed files return null and record a warning.
function readJson(runReal, file, label, diags) {
  const r = readBoundedWithin(runReal, file, MAX_JSON_BYTES)
  if (pushReadDiag(diags, label, r, oversizeDiag, unreadableDiag)) return null
  try {
    const value = JSON.parse(r.text)
    if (isRecord(value)) return value
  } catch {}
  diags.push({ file: label, message: `${label} is not a JSON object; it was ignored` })
  return null
}

// A verify/report-<taskId>.json read. Refuses invalid ids, a symlinked or absent
// verify/ directory, and any path that would not stay inside the run directory.
function reportFor(runReal, runDir, taskId, verifyOk, diags) {
  if (!verifyOk) return null
  const file = reportPathFor(runDir, taskId)
  if (file === null) return null
  return readJson(runReal, file, `verify/report-${taskId}.json`, diags)
}

function readPitfalls(runReal, runDir, diags) {
  const r = readBoundedWithin(runReal, join(runDir, "pitfalls.md"), MAX_PITFALLS_BYTES)
  if (pushReadDiag(diags, "pitfalls.md", r, oversizeDiag, unreadableDiag)) return []
  const out = []
  for (const line of r.text.split(/\r?\n/)) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith("- ")) continue
    const entry = strOrNull(trimmed.slice(2), MAX_PITFALL)
    if (entry) out.push(entry)
    if (out.length >= MAX_PITFALLS) break
  }
  return out
}

// Parse events.jsonl; skip lines that are not usable event objects.
function readEvents(runReal, runDir, diags) {
  return readJsonLines(runReal, runDir, "events.jsonl", MAX_EVENTS_BYTES, diags, oversizeDiag, unreadableDiag, (obj) => ({
    ...baseEventFields(obj),
    worktree: typeof obj.worktree === "string" ? obj.worktree : null,
  }))
}

// A finite, non-negative token bucket, or null. Only known fields are copied.
function sanitizeTokenBucket(bucket) {
  if (!isRecord(bucket) || !isRecord(bucket.cache)) return null
  const vals = [bucket.input, bucket.output, bucket.reasoning, bucket.cache.read, bucket.cache.write].map((v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null,
  )
  if (vals.includes(null)) return null
  const [input, output, reasoning, read, write] = vals
  return { input, output, reasoning, cache: { read, write } }
}

function normStatus(value) {
  if (typeof value !== "string") return null
  const v = value.trim().toUpperCase()
  return v === "PASS" || v === "FAIL" ? v : null
}

// ------------------------------------------------------------ data model

function errorData(sessionId, error, diags = []) {
  return {
    error,
    sessionId,
    topology: "unknown",
    phase: "UNKNOWN",
    status: "INCOMPLETE",
    timing: "unknown",
    startedAt: null,
    endedAt: null,
    durationMs: null,
    budgetUsd: null,
    budgetSource: null,
    spentUsd: 0,
    tokens: null,
    tasks: [],
    totals: { tasks: 0, passed: 0, failed: 0, blocked: 0, pending: 0, rounds: 0 },
    unattributed: [],
    security: null,
    finalReport: null,
    terms: { integrityMode: null, preflight: null, finalVerdict: null },
    pitfalls: [],
    warnings: diags.map((d) => d.message),
  }
}

/**
 * Build the export data for one Teamwork run. Never throws.
 * @param {string} projectRoot  Project root containing .opencode/teamwork/
 * @param {string} sessionId    Run id (validated against the session allowlist)
 */
export function buildExportData(projectRoot, sessionId) {
  const id = typeof sessionId === "string" && SESSION_ID.test(sessionId) ? sessionId : null
  try {
    if (typeof projectRoot !== "string" || !projectRoot) return errorData(null, "projectRoot must be a non-empty string")
    if (id === null) {
      return errorData(null, "invalid session id: must match ^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$")
    }
    return buildRun(projectRoot, id)
  } catch {
    return errorData(id, "unexpected error while reading the run; nothing was exported")
  }
}

// Probe an expected-but-not-real directory: silent when absent, diagnostic
// when a symlink or a non-directory squats the path. Never throws.
function probeDir(dir, diags, { symlinkLabel, symlinkDetail, otherDetail } = {}) {
  try {
    const st = lstatSync(dir)
    if (st.isSymbolicLink()) diags.push(unreadableDiag(symlinkLabel, `is a symlink; ${symlinkDetail}`))
    else if (otherDetail) diags.push(unreadableDiag(symlinkLabel, otherDetail))
    return true
  } catch {
    return false
  }
}

function readTournamentInputs(runReal, runDir, tourDir, diags) {
  const tourOk = isRealDir(tourDir)
  let tourUnreadable = false
  if (!tourOk) {
    tourUnreadable = probeDir(tourDir, diags, {
      symlinkLabel: "tournament/",
      symlinkDetail: "tournament state was not read",
      otherDetail: "is not a directory; tournament state was not read",
    })
  }
  const diagsBeforeTour = diags.length
  const tManifest = tourOk ? readJson(runReal, join(tourDir, "manifest.json"), "tournament/manifest.json", diags) : null
  const tVerdict = tourOk ? readJson(runReal, join(tourDir, "verdict.json"), "tournament/verdict.json", diags) : null
  if (diags.length > diagsBeforeTour) tourUnreadable = true
  return { tournament: buildTournament(tManifest, tVerdict), tourUnreadable, hasManifest: !!tManifest }
}

function readLemmaInput(runReal, runDir, lemmaDir, diags) {
  if (!isRealDir(lemmaDir)) {
    probeDir(lemmaDir, diags, {
      symlinkLabel: "lemma/",
      symlinkDetail: "lemma artifacts were not read",
    })
    return null
  }
  const manifest = readJson(runReal, join(lemmaDir, "manifest.json"), "lemma/manifest.json", diags)
  const rev = readJson(runReal, join(lemmaDir, "formalization-review.json"), "lemma/formalization-review.json", diags)
  if (manifest || rev) return buildLemmaExport(manifest, rev)
  return null
}

// Run-level timing: events when present, otherwise unknown.
function deriveRunTiming(events, state) {
  if (!events.length) {
    return { startedAt: null, endedAt: strOrNull(state.updatedAt, 80), durationMs: null, timing: "unknown" }
  }
  return {
    startedAt: events[0].ts,
    endedAt: events.at(-1).ts,
    durationMs: events.at(-1).tsMs - events[0].tsMs,
    timing: "events",
  }
}

// Task ids: plan order, then state order, then event-only ids.
function collectTaskIds(planTasks, stateTasks, eventsByTask) {
  const idSet = new Set()
  const taskIds = []
  const addId = (x) => {
    if (typeof x !== "string" || !x || idSet.has(x)) return
    idSet.add(x)
    taskIds.push(x)
  }
  for (const t of planTasks) addId(t.id)
  for (const k of Object.keys(stateTasks)) addId(k)
  for (const k of eventsByTask.keys()) addId(k)
  return { taskIds, idSet }
}

function buildRun(projectRoot, id) {
  const diags = []
  if (runRootIsLink(projectRoot)) {
    return errorData(id, ".opencode/teamwork is a symlink; nothing was read")
  }
  const runDir = join(projectRoot, ".opencode", "teamwork", id)
  if (!isRealDir(runDir)) return errorData(id, `no Teamwork run "${id}" under .opencode/teamwork`)
  let runReal
  try {
    runReal = realpathSync(runDir)
  } catch {
    return errorData(id, `Teamwork run "${id}" is not resolvable`)
  }

  const plan = readJson(runReal, join(runDir, "plan.dag.json"), "plan.dag.json", diags)
  const state = readJson(runReal, join(runDir, "state.json"), "state.json", diags)
  if (!plan || !state) {
    return errorData(id, "plan.dag.json and state.json are required; one is missing or not a JSON object", diags)
  }
  const costs = readJson(runReal, join(runDir, "costs.json"), "costs.json", diags) || {}
  const events = readEvents(runReal, runDir, diags)

  const verifyDir = join(runDir, "verify")
  const verifyOk = isRealDir(verifyDir)
  if (!verifyOk) {
    probeDir(verifyDir, diags, {
      symlinkLabel: "verify/",
      symlinkDetail: "verify reports were not read",
    })
  }
  const audit = verifyOk ? readJson(runReal, join(verifyDir, "security-audit.json"), "verify/security-audit.json", diags) : null
  const final = verifyOk ? readJson(runReal, join(verifyDir, "final.json"), "verify/final.json", diags) : null
  const { tournament, tourUnreadable, hasManifest } = readTournamentInputs(runReal, runDir, join(runDir, "tournament"), diags)
  const pitfalls = readPitfalls(runReal, runDir, diags)
  const lemma = readLemmaInput(runReal, runDir, join(runDir, "lemma"), diags)

  const { startedAt, endedAt, durationMs, timing } = deriveRunTiming(events, state)

  // ---- task ids: plan order, then state order, then event-only ids
  const planTasks = Array.isArray(plan.tasks) ? plan.tasks.filter(isRecord) : []
  const planById = new Map()
  for (const t of planTasks) if (typeof t.id === "string" && !planById.has(t.id)) planById.set(t.id, t)
  const stateTasks = isRecord(state.tasks) ? state.tasks : {}
  const eventsByTask = new Map()
  for (const ev of events) {
    if (ev.event !== "task_transition" || ev.taskId === null) continue
    if (!eventsByTask.has(ev.taskId)) eventsByTask.set(ev.taskId, [])
    eventsByTask.get(ev.taskId).push(ev)
  }
  const { taskIds, idSet } = collectTaskIds(planTasks, stateTasks, eventsByTask)

  const tasks = taskIds.slice(0, MAX_TASKS).map((taskId) =>
    buildTask(taskId, {
      runDir,
      runReal,
      verifyOk,
      diags,
      costs,
      stateTask: own(stateTasks, taskId),
      planTask: planById.get(taskId) ?? null,
      transitions: eventsByTask.get(taskId) || [],
    }),
  )
  if (taskIds.length > MAX_TASKS) diags.push({ file: "state.json", message: `only the first ${MAX_TASKS} tasks were exported` })

  // ---- cost buckets that are not tasks
  const byTask = isRecord(costs.byTask) ? costs.byTask : {}
  const unattributed = []
  for (const key of Object.keys(byTask)) {
    if (idSet.has(key) && isValidTaskId(key)) continue
    unattributed.push({ bucket: strOrNull(key, 80) ?? "—", costUsd: numberOrNull(byTask[key]) ?? 0 })
  }

  const topology = strOrNull(plan.topology, MAX_SHORT) ?? "unknown"
  const security = buildSecurity(audit)
  const finalReport = buildFinal(final)
  const terms = buildTerms(plan, state, final)
  const status = overallStatus(tasks, security, finalReport, tournament, {
    topology,
    tournamentUnreadable: tourUnreadable,
    hasTournamentManifest: hasManifest,
  })

  const totals = {
    ...countTaskOutcomes(tasks),
    pending: 0,
    rounds: tasks.reduce((sum, t) => sum + (t.rounds || 0), 0),
  }
  totals.pending = totals.tasks - totals.passed - totals.failed - totals.blocked

  return {
    error: null,
    sessionId: id,
    topology,
    phase: strOrNull(state.phase, MAX_SHORT) ?? "UNKNOWN",
    status,
    timing,
    startedAt,
    endedAt,
    durationMs,
    budgetUsd: numberOrNull(costs.budgetUsd),
    budgetSource: strOrNull(costs.budgetSource, MAX_SHORT),
    spentUsd: numberOrNull(costs.spentUsd) ?? 0,
    tokens: sanitizeTokenBucket(costs.tokens),
    tasks,
    totals,
    unattributed,
    security,
    finalReport,
    terms,
    ...(tournament ? { tournament } : {}),
    pitfalls,
    warnings: diags.map((d) => d.message),
    ...(lemma ? { lemma } : {}),
  }
}

// Event-derived timing and identities for one task, or null without events.
function deriveTaskEvents(transitions) {
  if (!transitions.length) return null
  const startIdx = 0
  let endIdx = transitions.length - 1
  for (let i = 0; i < transitions.length; i++) {
    if (transitions[i].to === "verified_pass" || transitions[i].to === "blocked") endIdx = i
  }
  let rounds = 0
  let workerAgent = null
  let verifierAgent = null
  let branch = null
  let worktree = null
  for (const t of transitions) {
    if (t.round !== null && t.round > rounds) rounds = t.round
    if (t.agent && (t.to === "worker_active" || t.to === "worker_done")) workerAgent = t.agent
    if (t.agent && (t.to === "verifier_active" || t.to === "verified_pass" || t.to === "verified_fail")) verifierAgent = t.agent
    if (t.branch) branch = t.branch
    if (t.worktree) worktree = t.worktree
  }
  return {
    startedAt: transitions[startIdx].ts,
    endedAt: transitions[endIdx].ts,
    durationMs: transitions[endIdx].tsMs - transitions[startIdx].tsMs,
    rounds,
    workerAgent,
    verifierAgent,
    branch,
    worktree,
  }
}

function deriveTaskChecks(verification, report) {
  let checksPassed = numberOrNull(verification?.passedChecks)
  let checksTotal = numberOrNull(verification?.totalChecks)
  if (checksTotal === null && Array.isArray(report?.checks)) {
    const checks = report.checks.filter(isRecord)
    checksTotal = checks.length
    checksPassed = checks.filter((c) => c.passed === true).length
  }
  return { checksPassed, checksTotal }
}

function deriveTaskFatal(verification, report) {
  const fatal = []
  if (Array.isArray(verification?.fatalFindings)) {
    for (const f of verification.fatalFindings) {
      const s = strOrNull(f, MAX_TEXT)
      if (s) fatal.push(s)
    }
  }
  if (Array.isArray(report?.fatalFindings)) {
    for (const f of report.fatalFindings) {
      if (!isRecord(f)) continue
      const s = [strOrNull(f.where, MAX_SHORT), strOrNull(f.why, MAX_TEXT), strOrNull(f.fix, MAX_TEXT)].filter(Boolean).join(" — ")
      if (s) fatal.push(s)
    }
  }
  return fatal
}

function buildTask(taskId, ctx) {
  const { runDir, runReal, verifyOk, diags, costs, stateTask, planTask, transitions } = ctx
  const valid = isValidTaskId(taskId)
  const report = reportFor(runReal, runDir, taskId, verifyOk, diags)
  const ev = deriveTaskEvents(transitions)

  const status = strOrNull(stateTask?.status, MAX_SHORT) ?? strOrNull(planTask?.status, MAX_SHORT) ?? "pending"

  const verification = isRecord(stateTask?.verification) ? stateTask.verification : null
  const { checksPassed, checksTotal } = deriveTaskChecks(verification, report)
  const fatal = deriveTaskFatal(verification, report)

  const tokenBuckets = isRecord(costs.byTaskTokens) ? costs.byTaskTokens : {}
  const costBuckets = isRecord(costs.byTask) ? costs.byTask : {}

  const note = [
    ev ? null : "no events.jsonl entries for this task; start and duration unknown",
    valid ? null : "task id failed validation; its verify report was not read",
  ]
    .filter(Boolean)
    .join("; ")

  return {
    id: taskId,
    valid,
    status,
    workerAgent: ev?.workerAgent ?? strOrNull(planTask?.agent, MAX_SHORT),
    verifierAgent: strOrNull(report?.verifierAgent, MAX_SHORT) ?? ev?.verifierAgent ?? null,
    verifierModel: strOrNull(report?.verifierModel, MAX_SHORT),
    rounds: Math.max(numberOrNull(stateTask?.round) ?? 0, numberOrNull(planTask?.round) ?? 0, ev?.rounds ?? 0),
    branch: strOrNull(stateTask?.branch, MAX_SHORT) ?? ev?.branch ?? null,
    worktree: strOrNull(stateTask?.worktree, MAX_SHORT) ?? ev?.worktree ?? null,
    summary: strOrNull(stateTask?.summary) ?? null,
    feedback: strOrNull(stateTask?.feedback) ?? strOrNull(report?.feedbackForWorker) ?? null,
    fatalFindings: fatal.slice(0, MAX_FATAL),
    verificationStatus: normStatus(verification?.status) ?? normStatus(report?.status),
    checksPassed,
    checksTotal,
    startedAt: ev?.startedAt ?? null,
    endedAt: ev ? ev.endedAt : strOrNull(stateTask?.updatedAt, 80),
    durationMs: ev ? ev.durationMs : null,
    costUsd: Object.hasOwn(costBuckets, taskId) ? numberOrNull(costBuckets[taskId]) : null,
    tokens: Object.hasOwn(tokenBuckets, taskId) ? sanitizeTokenBucket(tokenBuckets[taskId]) : null,
    note: note || null,
  }
}

function buildSecurity(raw) {
  if (!raw) return null
  const findings = Array.isArray(raw.findings)
    ? raw.findings
        .filter(isRecord)
        .slice(0, MAX_FINDINGS)
        .map(normalizeFinding)
    : []
  const counts = { critical: 0, high: 0, medium: 0, low: 0 }
  if (isRecord(raw.severityCounts) && SEVERITIES.some((k) => numberOrNull(raw.severityCounts[k]) !== null)) {
    for (const k of SEVERITIES) counts[k] = nonNegInt(raw.severityCounts[k])
  } else {
    for (const f of findings) {
      const k = f.severity.toLowerCase()
      if (SEVERITIES.includes(k)) counts[k]++
    }
  }
  return {
    status: normStatus(raw.status),
    timestamp: strOrNull(raw.timestamp, 80),
    summary: strOrNull(raw.summary, MAX_TEXT),
    counts,
    findings,
  }
}

function buildFinal(raw) {
  if (!raw) return null
  let checksPassed = numberOrNull(raw.passedChecks)
  let checksTotal = numberOrNull(raw.totalChecks)
  if (checksTotal === null && Array.isArray(raw.checks)) {
    const checks = raw.checks.filter(isRecord)
    checksTotal = checks.length
    checksPassed = checks.filter((c) => c.passed === true).length
  }
  return {
    status: normStatus(raw.status),
    timestamp: strOrNull(raw.timestamp, 80),
    summary: strOrNull(raw.summary, MAX_TEXT),
    checksPassed,
    checksTotal,
  }
}

function buildLemmaExport(manifest, rev) {
  const rawNodes = isRecord(manifest?.nodes) ? Object.entries(manifest.nodes) : []
  const nodes = rawNodes
    .filter(([, n]) => isRecord(n))
    .slice(0, MAX_TASKS)
    .map(([id, n]) => normalizeLemmaNode(n, id))
  return {
    phase: strOrNull(manifest?.phase, 32),
    formalizationRounds: nonNegInt(manifest?.formalizationRounds),
    preSearchVerdict: strOrNull(rev?.preSearch?.verdict, 32),
    preSearchNotes: strOrNull(rev?.preSearch?.notes, MAX_TEXT),
    finalVerdict: strOrNull(rev?.final?.verdict, 32),
    finalNotes: strOrNull(rev?.final?.notes, MAX_TEXT),
    nodes,
  }
}

// plan.dag.json.preflight: a known status and an explicit bypass flag, or null.
function buildPreflightTerms(raw) {
  if (!isRecord(raw)) return null
  const status = typeof raw.status === "string" ? raw.status.trim().toUpperCase() : ""
  if (!PREFLIGHT_STATUSES.has(status)) return null
  return { status, bypassed: raw.bypassed === true }
}

// verify/final.json provenance. `stamped` mirrors the engine's definition: a
// usable generatedBy.session, generatedAt and evidence object. A report without
// those is a legacy hand-written verdict and is shown as UNSTAMPED.
//
// The export cannot verify HMACs (it has no key), so `artifactAuth` is envelope
// presence only: "signed" when verify/final.json carries an `_auth` object,
// "unsigned" otherwise. The handoff gate is read back from the recorded
// `handoffs` / `evidence.handoffs` fields; a report that contradicts them (a
// reported PASS with required-but-unmet handoffs) is marked so the reader can
// see the engine would reject it.
function describeFinalHandoffs(raw) {
  if (isRecord(raw?.handoffs)) {
    const mode = strOrNull(raw.handoffs.mode, 16)
    const status = strOrNull(raw.handoffs.status, 32)
    const label = strOrNull(raw.handoffs.label, MAX_SHORT)
    if (mode === "skip" || status === "SKIPPED (explicit)" || status === "SKIPPED") {
      return { mode: "skip", status: "SKIPPED (explicit)", label: label ?? "SKIPPED (explicit)" }
    }
    if (status) return { mode: "required", status, label: label ?? `required (${status})` }
    return null
  }
  const evidence = isRecord(raw?.evidence) && isRecord(raw.evidence.handoffs) ? raw.evidence.handoffs : null
  const mode = strOrNull(evidence?.mode, 16)
  const top = strOrNull(raw?.handoffs, 64)
  const evidenceStatus = strOrNull(evidence?.status, 32)
  const status = evidenceStatus ?? top
  if (mode === "skip" || status === "SKIPPED" || (top && top.startsWith("SKIPPED"))) {
    const topReason = top && top.includes(":") ? strOrNull(top.slice(top.indexOf(":") + 1).trim(), 500) : null
    const reason = strOrNull(evidence?.reason, 500) ?? topReason
    return {
      mode: "skip",
      status: "SKIPPED (explicit)",
      label: reason ? `SKIPPED (explicit): ${reason}` : "SKIPPED (explicit)",
    }
  }
  if (status) return { mode: "required", status, label: `required (${status})` }
  return null
}

function buildFinalVerdict(raw) {
  if (!isRecord(raw)) return null
  const by = isRecord(raw.generatedBy) ? raw.generatedBy : null
  const agent = strOrNull(by?.agent, MAX_SHORT)
  const session = strOrNull(by?.session, MAX_SHORT)
  const generatedAt = strOrNull(raw.generatedAt, 80)
  const stamped =
    typeof raw.stamped === "boolean" ? raw.stamped : !!session && !!generatedAt && isRecord(raw.evidence)
  const handoffs = describeFinalHandoffs(raw)
  return {
    status: strOrNull(raw.status, 32),
    stamped,
    generatedBy: by ? { agent, session } : null,
    generatedAt,
    integrityMode: strOrNull(raw.integrityMode, 32),
    victory: strOrNull(raw.victory, 700),
    handoffs,
    artifactAuth: isRecord(raw._auth) || raw.artifactAuth === "signed" ? "signed" : "unsigned",
    engineConsistent:
      typeof raw.engineConsistent === "boolean"
        ? raw.engineConsistent
        : !(handoffs?.mode === "required" && handoffs.status !== "PASS"),
  }
}

function buildTerms(plan, state, final) {
  return {
    integrityMode: strOrNull(plan.integrityMode, 32) ?? strOrNull(state.integrityMode, 32) ?? null,
    preflight: buildPreflightTerms(plan.preflight),
    finalVerdict: final ? buildFinalVerdict(final) : null,
  }
}

// Guard terms supplied by a hand-built data object; already-derived terms keep
// their computed `stamped` flag instead of being re-derived without evidence.
function sanitizeTerms(raw) {
  if (!isRecord(raw)) return { integrityMode: null, preflight: null, finalVerdict: null }
  return {
    integrityMode: strOrNull(raw.integrityMode, 32),
    preflight: buildPreflightTerms(raw.preflight),
    finalVerdict: buildFinalVerdict(raw.finalVerdict),
  }
}

// Shared normalizers: the build* functions sanitize raw run files while
// normalize() re-sanitizes a stored export object; both must agree field by
// field, so the per-record shapes live here.

function countTaskOutcomes(tasks) {
  return {
    tasks: tasks.length,
    passed: tasks.filter((t) => t.status === "verified_pass").length,
    failed: tasks.filter((t) => t.status === "verified_fail").length,
    blocked: tasks.filter((t) => t.status === "blocked").length,
  }
}

function normalizeFinding(f) {
  return {
    id: strOrNull(f.id, 80) ?? "—",
    severity: strOrNull(f.severity, 32) ?? "—",
    location: strOrNull(f.location, MAX_SHORT),
    description: strOrNull(f.description, MAX_TEXT) ?? "—",
  }
}

function normalizeLemmaNode(n, fallbackId = undefined) {
  return {
    id: strOrNull(n.id ?? fallbackId, MAX_SHORT) ?? "—",
    parentId: strOrNull(n.parentId, MAX_SHORT),
    depth: nonNegInt(n.depth),
    status: strOrNull(n.status, 32) ?? "pending",
    attempts: nonNegInt(n.attempts),
    verifiedRound: numberOrNull(n.verifiedRound),
  }
}

function normalizeRankedCandidate(r, i) {
  return {
    rank: nonNegInt(r.rank) || i + 1,
    id: strOrNull(r.id, MAX_SHORT) ?? "—",
    iteration: nonNegInt(r.iteration),
    level: nonNegInt(r.level),
    status: strOrNull(r.status, 32) ?? "unknown",
    score: numberOrNull(r.score),
    refereeVerdict: strOrNull(r.refereeVerdict, 32),
    survivalsCount: nonNegInt(r.survivalsCount),
  }
}

function pickVerdict(rawVerdict, m) {
  if (isRecord(rawVerdict)) return rawVerdict
  if (isRecord(m.verdict)) return m.verdict
  return {}
}

function pickRankedRaw(v, m) {
  if (Array.isArray(v.rankedCandidates)) return v.rankedCandidates
  if (Array.isArray(m.rankedCandidates)) return m.rankedCandidates
  return []
}

function buildTournament(rawManifest, rawVerdict) {
  if (!isRecord(rawManifest) && !isRecord(rawVerdict)) return null
  const m = isRecord(rawManifest) ? rawManifest : {}
  const v = pickVerdict(rawVerdict, m)
  const candObj = isRecord(m.candidates) ? m.candidates : {}
  const candList = Object.keys(candObj)
    .map((k) => own(candObj, k))
    .filter(isRecord)
  const rankedRaw = pickRankedRaw(v, m)
  const rankedCandidates = rankedRaw
    .filter(isRecord)
    .slice(0, 64)
    .map(normalizeRankedCandidate)
  const cancelled = isRecord(m.cancelled) ? m.cancelled : null
  const totalCandidates = candList.length || nonNegInt(v.totalCandidates) || rankedCandidates.length
  const survivingCandidates = candList.length
    ? candList.filter((c) => c.status !== "pruned").length
    : nonNegInt(v.survivingCandidates)
  return {
    phase: strOrNull(m.phase, 32) ?? strOrNull(v.phase, 32) ?? "UNKNOWN",
    iteration: nonNegInt(m.iteration) || nonNegInt(v.iterationsCompleted),
    maxIterations: nonNegInt(m.config?.maxIterations),
    currentLevel: nonNegInt(m.currentLevel),
    levels: nonNegInt(m.config?.levels),
    totalCandidates,
    survivingCandidates,
    winnerId: strOrNull(v.winnerId, MAX_SHORT),
    verdictStatus: strOrNull(v.status, 32),
    verdictDecision: strOrNull(v.verdict, 32),
    refereeAgent: strOrNull(v.refereeAgent, MAX_SHORT),
    summary: strOrNull(v.summary, MAX_TEXT),
    cancelledTrigger: strOrNull(cancelled?.trigger ?? v.trigger, 32),
    cancelledReason: strOrNull(cancelled?.reason ?? v.reason, MAX_TEXT),
    rankedCandidates,
  }
}

function sanitizeTournament(raw) {
  if (!isRecord(raw)) return null
  return {
    phase: strOrNull(raw.phase, 32) ?? "UNKNOWN",
    iteration: nonNegInt(raw.iteration),
    maxIterations: nonNegInt(raw.maxIterations),
    currentLevel: nonNegInt(raw.currentLevel),
    levels: nonNegInt(raw.levels),
    totalCandidates: nonNegInt(raw.totalCandidates),
    survivingCandidates: nonNegInt(raw.survivingCandidates),
    winnerId: strOrNull(raw.winnerId, MAX_SHORT),
    verdictStatus: strOrNull(raw.verdictStatus, 32),
    verdictDecision: strOrNull(raw.verdictDecision, 32),
    refereeAgent: strOrNull(raw.refereeAgent, MAX_SHORT),
    summary: strOrNull(raw.summary, MAX_TEXT),
    cancelledTrigger: strOrNull(raw.cancelledTrigger, 32),
    cancelledReason: strOrNull(raw.cancelledReason, MAX_TEXT),
    rankedCandidates: arr(raw.rankedCandidates)
      .filter(isRecord)
      .slice(0, 64)
      .map(normalizeRankedCandidate),
  }
}

// PASS only when every task verified, the audit did not FAIL, and nothing is blocked
// or failed. FAIL on any hard failure. Anything else is INCOMPLETE.
function overallStatus(tasks, security, finalReport, tournament = null, opts = {}) {
  const { topology = null, tournamentUnreadable = false, hasTournamentManifest = true } = opts
  const anyBad = tasks.some((t) => t.status === "blocked" || t.status === "verified_fail")
  const secFail = !!security && (security.status === "FAIL" || security.counts.critical > 0 || security.counts.high > 0)
  if (anyBad || secFail || finalReport?.status === "FAIL") return "FAIL"
  if (tournamentUnreadable) return "INCOMPLETE"
  if (tournament && tournament.phase !== "COMPLETED") {
    if (tournament.phase === "FAILED") return "FAIL"
    return "INCOMPLETE"
  }
  if (
    (topology === "massive-proof" || topology === "massive-proof-swarm") &&
    (!tournament || !hasTournamentManifest || tournament.phase !== "COMPLETED")
  ) {
    return "INCOMPLETE"
  }
  if (finalReport?.status === "PASS") return "PASS"
  if (tasks.length > 0 && tasks.every((t) => t.status === "verified_pass") && (!security || security.status === "PASS")) return "PASS"
  return "INCOMPLETE"
}

// ------------------------------------------------------------ rendering

const BADGE = {
  PASS: ["b-pass", "PASS"],
  FAIL: ["b-fail", "FAIL"],
  BLOCKED: ["b-blocked", "BLOCKED"],
  INCOMPLETE: ["b-wait", "INCOMPLETE"],
}

function badgeLabel(status) {
  if (status === "verified_pass") return "PASS"
  if (status === "verified_fail") return "FAIL"
  if (status === "blocked") return "BLOCKED"
  return String(status ?? "pending").replaceAll("_", " ").toUpperCase()
}

function badgeClass(label) {
  if (BADGE[label]) return BADGE[label][0]
  if (label === "PENDING") return "b-wait"
  return "b-other"
}

function badgeHtml(label) {
  const text = h(label, "UNKNOWN", MAX_SHORT)
  return `<span class="badge ${badgeClass(label)}">${text}</span>`
}

function taskStatusLabel(task) {
  return badgeLabel(task.status)
}

const CSS = `:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1b1f24;--muted:#5b6470;--card:#fff;--line:#d8dde3;--code:#eef1f4;--pass:#15803d;--fail:#b91c1c;--block:#b45309;--wait:#475569;--info:#1d4ed8}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9aa4af;--card:#161b22;--line:#30363d;--code:#21262d;--pass:#3fb950;--fail:#f85149;--block:#d29922;--wait:#8b949e;--info:#58a6ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 4px}
h2{font-size:17px;margin:28px 0 10px;border-bottom:1px solid var(--line);padding-bottom:6px}
h4{margin:10px 0 4px;font-size:13px;color:var(--muted)}
.sub{color:var(--muted);margin:0 0 16px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);padding:1px 5px;border-radius:4px;word-break:break-all}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}
.warn{border-left:4px solid var(--block)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px 20px;margin:0}
.grid dt{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
.grid dd{margin:2px 0 0;font-weight:500;overflow-wrap:anywhere}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.03em;color:#fff;white-space:nowrap}
.b-pass{background:var(--pass)}.b-fail{background:var(--fail)}.b-blocked{background:var(--block)}.b-wait{background:var(--wait)}.b-other{background:var(--info)}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:break-word}
th{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;background:var(--code);white-space:nowrap}
tr:last-child td{border-bottom:0}
.tasks{min-width:760px}
.tasks th:first-child,.tasks td:first-child{width:100%;min-width:240px}
.tasks th:not(:first-child),.tasks td:not(:first-child){white-space:nowrap}
.num{text-align:right;white-space:nowrap}
.muted{color:var(--muted)}
details{margin-top:6px}
summary{cursor:pointer;color:var(--info)}
.txt{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--code);padding:8px;border-radius:6px;margin:4px 0}
.sev td{text-align:center;font-size:18px;font-weight:600}
ul{padding-left:20px;margin:6px 0}
li{margin:4px 0;overflow-wrap:anywhere}
footer{margin-top:32px;color:var(--muted);font-size:12px}
@media print{body{background:#fff;color:#000}.card,table{box-shadow:none;border-color:#999}.wrap{max-width:none}details{page-break-inside:avoid}details[open]{display:block}summary{color:#000}}`

function fmtTokensHtml(t) {
  if (!t) return "n/a"
  return `in ${int(t.input)} · out ${int(t.output)} · reasoning ${int(t.reasoning)} · cache read ${int(t.cache.read)} / write ${int(t.cache.write)}`
}

function fmtTokensMd(t) {
  if (!t) return "n/a"
  return `in ${int(t.input)} / out ${int(t.output)} / reasoning ${int(t.reasoning)} / cache read ${int(t.cache.read)} / write ${int(t.cache.write)}`
}

function preflightLabel(preflight) {
  if (!preflight) return "not recorded"
  return preflight.bypassed ? `${preflight.status} (bypassed)` : preflight.status
}

function verdictActors(v) {
  return [v.generatedBy?.agent, v.generatedBy?.session].filter((x) => typeof x === "string" && x)
}

function finalVerdictHtml(v) {
  if (!v) return `<span class="muted">not produced</span>`
  if (!v.stamped) return `<span class="badge b-blocked">UNSTAMPED</span> <span class="muted">(legacy verdict)</span>`
  const who = verdictActors(v)
  const by = who.length ? h(who.join(" / "), "unknown", MAX_SHORT) : "unknown"
  const auth = v.artifactAuth === "signed" ? "" : ` · <span class="badge b-blocked">UNSIGNED</span>`
  const at = v.generatedAt ? ` at ${h(v.generatedAt, "", 80)}` : ""
  return `stamped by ${by}${at}${auth}`
}

function artifactAuthHtml(v) {
  if (!v) return `<span class="muted">unknown</span>`
  if (v.artifactAuth === "signed") return `signed <span class="muted">(envelope present; not verified)</span>`
  return `<span class="badge b-blocked">unsigned</span> <span class="muted">(no _auth envelope)</span>`
}

function finalVerdictMd(v) {
  if (!v) return "not produced"
  if (!v.stamped) return "UNSTAMPED (legacy)"
  const who = verdictActors(v)
  const by = who.length ? who.map((x) => md(x, "", MAX_SHORT)).join(" / ") : "unknown"
  const auth = v.artifactAuth === "signed" ? "" : " · **UNSIGNED**"
  const at = v.generatedAt ? ` at ${md(v.generatedAt, "", 80)}` : ""
  return `stamped by ${by}${at}${auth}`
}

function artifactAuthMd(v) {
  if (!v) return "unknown"
  if (v.artifactAuth === "signed") return "signed (envelope present; not verified)"
  return "**unsigned** (no _auth envelope)"
}

function taskChecksHtml(t) {
  if (t.checksTotal === null) return "n/a"
  return `${int(t.checksPassed ?? 0)}/${int(t.checksTotal)}`
}

function taskNoteHtml(t) {
  if (!t.note) return ""
  return `<br><span class="muted">${h(t.note, "", MAX_TEXT)}</span>`
}

function taskVerifierModelHtml(t) {
  if (!t.verifierModel) return ""
  return `<br><span class="muted">${h(t.verifierModel, "", MAX_SHORT)}</span>`
}

function fatalItemHtml(f) {
  return `<li>${h(f, "", MAX_TEXT)}</li>`
}

function taskFatalHtml(t) {
  if (!t.fatalFindings.length) return ""
  return `<h4>Fatal findings</h4><ul>${t.fatalFindings.map(fatalItemHtml).join("")}</ul>`
}

function taskRowHtml(t) {
  const label = taskStatusLabel(t)
  return `<tr>
<td><strong>${h(t.id, "—", MAX_SHORT)}</strong>${taskNoteHtml(t)}
<details><summary>Feedback &amp; summary</summary>
<h4>Summary</h4><div class="txt">${h(t.summary, "none recorded")}</div>
<h4>Feedback</h4><div class="txt">${h(t.feedback, "none")}</div>
${taskFatalHtml(t)}
<h4>Branch</h4><div class="txt">${h(t.branch, "n/a", MAX_SHORT)}</div>
<h4>Worktree</h4><div class="txt">${h(t.worktree, "n/a", MAX_SHORT)}</div>
</details></td>
<td>${badgeHtml(label)}</td>
<td>${h(t.workerAgent, "unknown", MAX_SHORT)}</td>
<td>${h(t.verifierAgent, "unknown", MAX_SHORT)}${taskVerifierModelHtml(t)}</td>
<td class="num">${int(t.rounds)}</td>
<td>${fmtDuration(t.durationMs)}</td>
<td class="num">${fmtUsd(t.costUsd)}</td>
<td class="num">${taskChecksHtml(t)}</td>
</tr>`
}

function renderHtmlTasks(out, d) {
  out.push(`<h2>Tasks</h2>`, `<div class="scroll"><table class="tasks"><thead><tr><th>Task</th><th>Status</th><th>Worker</th><th>Verifier</th><th class="num">Rounds</th><th>Duration</th><th class="num">Cost</th><th class="num">Checks</th></tr></thead><tbody>`)
  if (!d.tasks.length) out.push(`<tr><td colspan="8" class="muted">No tasks recorded.</td></tr>`)
  for (const t of d.tasks) out.push(taskRowHtml(t))
  out.push(`</tbody></table></div>`)
}

function findingRowHtml(f) {
  return `<tr><td>${h(f.id)}</td><td>${h(f.severity)}</td><td>${h(f.location, "—", MAX_SHORT)}</td><td>${h(f.description)}</td></tr>`
}

function renderHtmlSecurity(out, d) {
  out.push(`<h2>Security audit</h2><section class="card">`)
  if (!d.security) {
    out.push(`<p>Pre-merge status: ${badgeHtml("NOT RUN")}</p><p class="muted">No verify/security-audit.json was found.</p>`, `</section>`)
    return
  }
  const s = d.security
  const sLabel = s.status ?? "UNKNOWN"
  out.push(`<p>Pre-merge status: ${badgeHtml(sLabel)} <span class="muted">${h(s.timestamp, "", 80)}</span></p>`, `<div class="scroll"><table class="sev"><thead><tr><th>Critical</th><th>High</th><th>Medium</th><th>Low</th></tr></thead><tbody><tr><td>${int(s.counts.critical)}</td><td>${int(s.counts.high)}</td><td>${int(s.counts.medium)}</td><td>${int(s.counts.low)}</td></tr></tbody></table></div>`)
  if (s.summary) out.push(`<p>${h(s.summary)}</p>`)
  if (s.findings.length) {
    out.push(`<div class="scroll"><table><thead><tr><th>ID</th><th>Severity</th><th>Location</th><th>Description</th></tr></thead><tbody>`)
    for (const f of s.findings) out.push(findingRowHtml(f))
    out.push(`</tbody></table></div>`)
  } else {
    out.push(`<p class="muted">No findings recorded.</p>`)
  }
  out.push(`</section>`)
}

function finalReportChecks(f) {
  const checks = f.checksPassed === null ? "n/a" : int(f.checksPassed)
  const total = f.checksTotal === null ? "n/a" : int(f.checksTotal)
  return { checks, total }
}

function renderHtmlFinalReport(out, d) {
  if (!d.finalReport) return
  const f = d.finalReport
  const { checks, total } = finalReportChecks(f)
  const summary = f.summary ? `<p>${h(f.summary)}</p>` : ""
  out.push(`<h2>Final verification</h2><section class="card"><p>Status: ${badgeHtml(f.status ?? "UNKNOWN")} · checks ${checks}/${total}</p>${summary}</section>`)
}

function lemmaNodeRowHtml(n) {
  const verifiedRound = n.verifiedRound === null ? "—" : int(n.verifiedRound)
  return `<tr><td>${h(n.id, "—", MAX_SHORT)}</td><td>${h(n.parentId, "root", MAX_SHORT)}</td><td class="num">${int(n.depth)}</td><td>${badgeHtml(badgeLabel(n.status))}</td><td class="num">${int(n.attempts)}</td><td class="num">${verifiedRound}</td></tr>`
}

function renderHtmlLemma(out, d) {
  if (!d.lemma) return
  const l = d.lemma
  out.push(
    `<h2>LEMMA formal proof</h2><section class="card"><dl class="grid">`,
    `<div><dt>LEMMA phase</dt><dd>${h(l.phase, "unknown", 32)}</dd></div>`,
    `<div><dt>Formalization pre-search</dt><dd>${h(l.preSearchVerdict, "not recorded", 32)}</dd></div>`,
    `<div><dt>Formalization final</dt><dd>${h(l.finalVerdict, "not recorded", 32)}</dd></div>`,
    `<div><dt>Lemma nodes</dt><dd>${l.nodes.length}</dd></div>`,
    `</dl>`,
  )
  if (l.preSearchNotes) out.push(`<p><strong>Pre-search notes:</strong> ${h(l.preSearchNotes)}</p>`)
  if (l.finalNotes) out.push(`<p><strong>Final notes:</strong> ${h(l.finalNotes)}</p>`)
  if (l.nodes.length) {
    out.push(`<div class="scroll"><table><thead><tr><th>Node</th><th>Parent</th><th class="num">Depth</th><th>Status</th><th class="num">Attempts</th><th class="num">Verified Round</th></tr></thead><tbody>`)
    for (const n of l.nodes) out.push(lemmaNodeRowHtml(n))
    out.push(`</tbody></table></div>`)
  }
  out.push(`</section>`)
}

function tournamentScoreHtml(r) {
  if (r.score === null) return "—"
  return h(String(r.score), "—", 16)
}

function candidateRowHtml(r) {
  return `<tr><td class="num">${int(r.rank)}</td><td><code>${h(r.id, "—", MAX_SHORT)}</code></td><td class="num">${int(r.iteration)}</td><td class="num">${int(r.level)}</td><td>${h(r.status, "unknown", 32)}</td><td>${h(r.refereeVerdict, "—", 32)}</td><td class="num">${tournamentScoreHtml(r)}</td><td class="num">${int(r.survivalsCount)}</td></tr>`
}

function renderHtmlTournament(out, d) {
  if (!d.tournament) return
  const tr = d.tournament
  out.push(`<h2>Tournament</h2><section class="card">`)
  if (tr.phase !== "COMPLETED" || tr.cancelledReason) {
    const reason = tr.cancelledReason ? `: ${h(tr.cancelledReason)}` : ""
    out.push(`<div class="card warn"><p><strong>Partial / halted tournament (${h(tr.phase, "UNKNOWN", 32)})</strong>${reason}</p></div>`)
  }
  const verdictDetail = tr.verdictDecision ? ` <span class="muted">(${h(tr.verdictDecision, "", 32)})</span>` : ""
  out.push(`<dl class="grid">
<div><dt>Tournament Phase</dt><dd>${h(tr.phase, "UNKNOWN", 32)}</dd></div>
<div><dt>Verdict</dt><dd>${badgeHtml(tr.verdictStatus ?? "UNKNOWN")}${verdictDetail}</dd></div>
<div><dt>Winner</dt><dd>${h(tr.winnerId, "none", MAX_SHORT)}</dd></div>
<div><dt>Candidates</dt><dd>${int(tr.totalCandidates)} total · ${int(tr.survivingCandidates)} surviving</dd></div>
</dl>`)
  if (tr.summary) out.push(`<p>${h(tr.summary)}</p>`)
  if (tr.rankedCandidates.length) {
    out.push(`<div class="scroll"><table><thead><tr><th class="num">Rank</th><th>Candidate</th><th class="num">Iter</th><th class="num">Level</th><th>Status</th><th>Referee</th><th class="num">Score</th><th class="num">Survivals</th></tr></thead><tbody>`)
    for (const r of tr.rankedCandidates) out.push(candidateRowHtml(r))
    out.push(`</tbody></table></div>`)
  } else {
    out.push(`<p class="muted">No ranked candidates recorded.</p>`)
  }
  out.push(`</section>`)
}

function pitfallItemHtml(p) {
  return `<li>${h(p, "", MAX_PITFALL)}</li>`
}

function renderHtmlCosts(out, d) {
  out.push(`<h2>Pitfalls</h2><section class="card">`)
  if (d.pitfalls.length) {
    out.push(`<ul>${d.pitfalls.map(pitfallItemHtml).join("")}</ul>`)
  } else {
    out.push(`<p class="muted">No pitfalls recorded.</p>`)
  }
  out.push(`</section>`)
  if (!d.unattributed.length) return
  out.push(`<h2>Other cost buckets</h2><div class="scroll"><table><thead><tr><th>Bucket</th><th class="num">Cost</th></tr></thead><tbody>`)
  for (const u of d.unattributed) out.push(`<tr><td>${h(u.bucket, "—", 80)}</td><td class="num">${fmtUsd(u.costUsd)}</td></tr>`)
  out.push(`</tbody></table></div>`)
}

function timingLineHtml(d) {
  if (d.timing === "events") return `${h(d.startedAt, "unknown", 80)} → ${h(d.endedAt, "unknown", 80)}`
  return `timing unknown (no events.jsonl); last update ${h(d.endedAt, "unknown", 80)}`
}

function budgetLineHtml(d) {
  if (!d.budgetSource) return ""
  return ` <span class="muted">(${h(d.budgetSource, "", MAX_SHORT)})</span>`
}

function renderHtmlSummary(out, d) {
  const timingLine = timingLineHtml(d)
  out.push(`<section class="card" aria-label="Summary"><dl class="grid">
<div><dt>Session ID</dt><dd><code>${h(d.sessionId, "unknown", MAX_SHORT)}</code></dd></div>
<div><dt>Topology</dt><dd>${h(d.topology, "unknown", MAX_SHORT)}</dd></div>
<div><dt>Status</dt><dd>${badgeHtml(d.status)}</dd></div>
<div><dt>Phase</dt><dd>${h(d.phase, "UNKNOWN", MAX_SHORT)}</dd></div>
<div><dt>Duration</dt><dd>${fmtDuration(d.durationMs)}<br><span class="muted">${timingLine}</span></dd></div>
<div><dt>Budget vs spent</dt><dd>${fmtUsd(d.budgetUsd)} budget · ${fmtUsd(d.spentUsd)} spent${budgetLineHtml(d)}</dd></div>
<div><dt>Total tokens</dt><dd>${fmtTokensHtml(d.tokens)}</dd></div>
<div><dt>Tasks</dt><dd>${d.totals.tasks} total · ${d.totals.passed} passed · ${d.totals.failed} failed · ${d.totals.blocked} blocked · ${d.totals.pending} open</dd></div>
</dl></section>`)
}

function consistencyHtml(v) {
  if (!v || v.engineConsistent) return ""
  const detail = h(`reported ${v.status ?? "UNKNOWN"} but handoffs are ${v.handoffs?.status ?? "not recorded"}`, "", MAX_SHORT)
  return `<div><dt>Consistency</dt><dd><span class="badge b-blocked">ENGINE WOULD REJECT</span> <span class="muted">${detail}</span></dd></div>`
}

function renderHtmlTerms(out, d) {
  out.push(`<h2>Run terms</h2><section class="card" aria-label="Run terms"><dl class="grid">
<div><dt>Integrity mode</dt><dd>${h(d.terms.integrityMode, "not recorded", 32)}</dd></div>
<div><dt>Preflight</dt><dd>${h(preflightLabel(d.terms.preflight), "not recorded", MAX_SHORT)}</dd></div>
<div><dt>Final verdict</dt><dd>${finalVerdictHtml(d.terms.finalVerdict)}</dd></div>
<div><dt>Victory</dt><dd>${h(d.terms.finalVerdict?.victory, "not recorded", 700)}</dd></div>
<div><dt>Handoff gate</dt><dd>${h(d.terms.finalVerdict?.handoffs?.label, "not recorded", MAX_SHORT)}</dd></div>
<div><dt>Artifact authenticity</dt><dd>${artifactAuthHtml(d.terms.finalVerdict)}</dd></div>
${consistencyHtml(d.terms.finalVerdict)}
</dl></section>`)
}

function warningItemHtml(w) {
  return `<li>${h(w, "", MAX_SHORT)}</li>`
}

function renderHtml(d) {
  const title = d.error ? "Teamwork run report (error)" : `Teamwork run ${h(d.sessionId, "unknown", MAX_SHORT)}`
  const out = []
  out.push(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${CSS}</style>
</head>
<body>
<main class="wrap">
<header>
<h1>${title}</h1>
<p class="sub">Offline Teamwork run report, generated read-only from the run directory.</p>
</header>`)

  if (d.error) {
    out.push(`<section class="card warn"><h2>Export refused</h2><p>${h(d.error, "unknown error")}</p></section>`)
  } else {
    renderHtmlSummary(out, d)
    renderHtmlTerms(out, d)
    renderHtmlTasks(out, d)
    renderHtmlSecurity(out, d)
    renderHtmlFinalReport(out, d)
    renderHtmlLemma(out, d)
    renderHtmlTournament(out, d)
    renderHtmlCosts(out, d)
  }

  if (d.warnings.length) {
    out.push(`<h2>Warnings</h2><section class="card warn"><ul>${d.warnings.map(warningItemHtml).join("")}</ul></section>`)
  }

  out.push(`<footer>Generated by opencode-teamwork export. Single file: no scripts, no external resources.</footer>
</main>
</body>
</html>
`)
  return out.join("\n")
}

function mdChecks(t) {
  if (t.checksTotal === null) return "n/a"
  return `${int(t.checksPassed ?? 0)}/${int(t.checksTotal)}`
}

function taskRowMd(t) {
  return `| ${md(t.id, "—", MAX_SHORT)} | ${md(taskStatusLabel(t), "UNKNOWN", MAX_SHORT)} | ${md(t.workerAgent, "unknown", MAX_SHORT)} | ${md(t.verifierAgent, "unknown", MAX_SHORT)} | ${int(t.rounds)} | ${fmtDuration(t.durationMs)} | ${fmtUsd(t.costUsd)} | ${mdChecks(t)} |`
}

function renderMarkdownTasks(out, d) {
  out.push("## Tasks", "")
  out.push("| Task | Status | Worker | Verifier | Rounds | Duration | Cost | Checks |", "|---|---|---|---|---:|---:|---:|---:|")
  if (!d.tasks.length) out.push("| _none_ |  |  |  |  |  |  |  |")
  for (const t of d.tasks) out.push(taskRowMd(t))
  out.push("")
}

function checklistRoundMd(t, done) {
  if (!done) return ""
  return ` (round ${int(t.rounds)})`
}

function renderMarkdownChecklist(out, d) {
  out.push("## Acceptance checklist", "")
  if (!d.tasks.length) out.push("- [ ] No tasks recorded")
  for (const t of d.tasks) {
    const done = t.status === "verified_pass"
    out.push(`- [${done ? "x" : " "}] ${md(t.id, "—", MAX_SHORT)}: ${md(taskStatusLabel(t), "UNKNOWN", MAX_SHORT)}${checklistRoundMd(t, done)}`)
  }
  const secPass = d.security?.status === "PASS"
  out.push(`- [${secPass ? "x" : " "}] Security audit gate: ${md(d.security?.status, "NOT RUN", MAX_SHORT)}`)
  out.push("")
}

function renderMarkdownTaskDetails(out, d) {
  out.push("## Task details", "")
  if (!d.tasks.length) out.push("_No task details._", "")
  for (const t of d.tasks) {
    out.push(
      `### ${md(t.id, "—", MAX_SHORT)}`,
      "",
      `- **Branch:** ${md(t.branch, "n/a", MAX_SHORT)}`,
      `- **Summary:** ${md(t.summary, "none recorded")}`,
      `- **Feedback:** ${md(t.feedback, "none")}`,
    )
    if (t.verifierModel) out.push(`- **Verifier model:** ${md(t.verifierModel, "", MAX_SHORT)}`)
    if (t.tokens) out.push(`- **Tokens:** ${fmtTokensMd(t.tokens)}`)
    if (t.note) out.push(`- **Note:** ${md(t.note, "", MAX_TEXT)}`)
    for (const f of t.fatalFindings) out.push(`- **Fatal:** ${md(f, "", MAX_TEXT)}`)
    out.push("")
  }
}

function findingMd(f) {
  return `- **${md(f.id, "—", 80)}** (${md(f.severity, "—", 32)}) at ${md(f.location, "—", MAX_SHORT)}: ${md(f.description)}`
}

function renderMarkdownSecurity(out, d) {
  out.push("## Security audit", "")
  if (!d.security) {
    out.push("Pre-merge status: **NOT RUN** (no verify/security-audit.json).", "")
    return
  }
  const s = d.security
  const timestamp = s.timestamp ? ` (${md(s.timestamp, "", 80)})` : ""
  out.push(`Pre-merge status: **${md(s.status, "UNKNOWN", MAX_SHORT)}**${timestamp}`, "")
  out.push("| Critical | High | Medium | Low |", "|---:|---:|---:|---:|")
  out.push(`| ${int(s.counts.critical)} | ${int(s.counts.high)} | ${int(s.counts.medium)} | ${int(s.counts.low)} |`, "")
  if (s.summary) out.push(md(s.summary), "")
  if (s.findings.length) {
    for (const f of s.findings) out.push(findingMd(f))
  } else {
    out.push("_No findings recorded._")
  }
  out.push("")
}

function renderMarkdownVerdict(out, d) {
  if (!d.finalReport) return
  const f = d.finalReport
  const { checks, total } = finalReportChecks(f)
  out.push("## Final verification", "")
  out.push(`Status: **${md(f.status, "UNKNOWN", MAX_SHORT)}**, checks ${checks}/${total}`, "")
  if (f.summary) out.push(md(f.summary), "")
}

function lemmaNodeRowMd(n) {
  const verifiedRound = n.verifiedRound === null ? "—" : int(n.verifiedRound)
  return `| ${md(n.id, "—", MAX_SHORT)} | ${md(n.parentId, "root", MAX_SHORT)} | ${int(n.depth)} | ${md(n.status, "pending", 32)} | ${int(n.attempts)} | ${verifiedRound} |`
}

function renderMarkdownLemma(out, d) {
  if (!d.lemma) return
  const l = d.lemma
  out.push(
    "## LEMMA formal proof",
    "",
    `- **Phase:** ${md(l.phase, "unknown", 32)}`,
    `- **Formalization pre-search:** ${md(l.preSearchVerdict, "not recorded", 32)}`,
    `- **Formalization final:** ${md(l.finalVerdict, "not recorded", 32)}`,
  )
  if (l.preSearchNotes) out.push(`- **Pre-search notes:** ${md(l.preSearchNotes)}`)
  if (l.finalNotes) out.push(`- **Final notes:** ${md(l.finalNotes)}`)
  out.push("")
  if (!l.nodes.length) return
  out.push("| Node | Parent | Depth | Status | Attempts | Verified Round |", "|---|---|---:|---|---:|---:|")
  for (const n of l.nodes) out.push(lemmaNodeRowMd(n))
  out.push("")
}

function candidateRowMd(r) {
  const score = r.score === null ? "—" : md(String(r.score), "—", 16)
  return `| ${int(r.rank)} | ${md(r.id, "—", MAX_SHORT)} | ${int(r.iteration)} | ${int(r.level)} | ${md(r.status, "unknown", 32)} | ${md(r.refereeVerdict, "—", 32)} | ${score} | ${int(r.survivalsCount)} |`
}

function renderMarkdownTournament(out, d) {
  if (!d.tournament) return
  const tr = d.tournament
  out.push("## Tournament", "")
  if (tr.phase !== "COMPLETED" || tr.cancelledReason) {
    out.push(`> **Partial / halted (${md(tr.phase, "UNKNOWN", 32)}):** ${md(tr.cancelledReason, "tournament incomplete")}`, "")
  }
  const verdictDetail = tr.verdictDecision ? ` (${md(tr.verdictDecision, "", 32)})` : ""
  out.push(
    `- **Phase:** ${md(tr.phase, "UNKNOWN", 32)}`,
    `- **Verdict:** ${md(tr.verdictStatus, "UNKNOWN", 32)}${verdictDetail}`,
    `- **Winner:** ${md(tr.winnerId, "none", MAX_SHORT)}`,
    `- **Candidates:** ${int(tr.totalCandidates)} total, ${int(tr.survivingCandidates)} surviving`,
    "",
  )
  if (tr.summary) out.push(md(tr.summary), "")
  if (!tr.rankedCandidates.length) return
  out.push("| Rank | Candidate | Iter | Level | Status | Referee | Score | Survivals |", "|---:|---|---:|---:|---|---|---:|---:|")
  for (const r of tr.rankedCandidates) out.push(candidateRowMd(r))
  out.push("")
}

function renderMarkdownConsistency(out, d) {
  const v = d.terms.finalVerdict
  if (!v || v.engineConsistent) return
  out.push(
    `- **Consistency:** **ENGINE WOULD REJECT** — reported ${md(v.status, "UNKNOWN", MAX_SHORT)} but handoffs are ${md(v.handoffs?.status, "not recorded", MAX_SHORT)}`,
  )
}

function mdDurationLine(d) {
  if (d.timing === "events") return ` (${md(d.startedAt, "unknown", 80)} → ${md(d.endedAt, "unknown", 80)})`
  return " (timing unknown: no events.jsonl)"
}

function mdBudgetLine(d) {
  if (!d.budgetSource) return ""
  return ` (${md(d.budgetSource, "", MAX_SHORT)})`
}

function renderMarkdownSummary(out, d) {
  out.push(
    `# Teamwork run report: ${md(d.sessionId, "unknown", MAX_SHORT)}`,
    "",
    "## Summary",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Session ID | ${md(d.sessionId, "unknown", MAX_SHORT)} |`,
    `| Topology | ${md(d.topology, "unknown", MAX_SHORT)} |`,
    `| Status | **${md(d.status, "UNKNOWN", MAX_SHORT)}** |`,
    `| Phase | ${md(d.phase, "UNKNOWN", MAX_SHORT)} |`,
    `| Duration | ${fmtDuration(d.durationMs)}${mdDurationLine(d)} |`,
    `| Budget | ${fmtUsd(d.budgetUsd)}${mdBudgetLine(d)} |`,
    `| Spent | ${fmtUsd(d.spentUsd)} |`,
    `| Total tokens | ${fmtTokensMd(d.tokens)} |`,
    `| Tasks | ${d.totals.tasks} total, ${d.totals.passed} passed, ${d.totals.failed} failed, ${d.totals.blocked} blocked, ${d.totals.pending} open |`,
    "",
  )
}

function renderMarkdownTerms(out, d) {
  out.push(
    "## Run terms",
    "",
    `- **Integrity mode:** ${md(d.terms.integrityMode, "not recorded", 32)}`,
    `- **Preflight:** ${md(preflightLabel(d.terms.preflight), "not recorded", MAX_SHORT)}`,
    `- **Final verdict:** ${finalVerdictMd(d.terms.finalVerdict)}`,
    `- **Victory:** ${md(d.terms.finalVerdict?.victory, "not recorded", 700)}`,
    `- **Handoff gate:** ${md(d.terms.finalVerdict?.handoffs?.label, "not recorded", MAX_SHORT)}`,
    `- **Artifact authenticity:** ${artifactAuthMd(d.terms.finalVerdict)}`,
  )
  renderMarkdownConsistency(out, d)
  out.push("")
}

function renderMarkdown(d) {
  const out = []
  if (d.error) {
    out.push("# Teamwork run report", "", `> **Error:** ${md(d.error, "unknown error")}`, "")
    for (const w of d.warnings) out.push(`- ${md(w, "", MAX_SHORT)}`)
    return out.join("\n") + "\n"
  }

  renderMarkdownSummary(out, d)
  renderMarkdownTerms(out, d)

  renderMarkdownTasks(out, d)
  renderMarkdownChecklist(out, d)
  renderMarkdownTaskDetails(out, d)
  renderMarkdownSecurity(out, d)
  renderMarkdownVerdict(out, d)
  renderMarkdownLemma(out, d)
  renderMarkdownTournament(out, d)

  out.push("## Pitfalls", "")
  if (d.pitfalls.length) {
    for (const p of d.pitfalls) out.push(`- ${md(p, "", MAX_PITFALL)}`)
  } else {
    out.push("_No pitfalls recorded._")
  }
  out.push("")

  if (d.warnings.length) {
    out.push("## Warnings", "")
    for (const w of d.warnings) out.push(`- ${md(w, "", MAX_SHORT)}`)
    out.push("")
  }

  return out.join("\n")
}

/**
 * Render export data as one document. Pure: no I/O, no clock.
 * format "markdown" gives GitHub-flavoured Markdown; anything else (including
 * undefined) gives the single-file HTML document.
 * @param {object} data     From buildExportData (or an error object)
 * @param {{format?: string}} [options]
 * @returns {string}
 */
export function renderExport(data, options = {}) {
  const format = options?.format === "markdown" ? "markdown" : "html"
  const d = isRecord(data) ? normalize(data) : errorData(null, "no export data was provided")
  return format === "markdown" ? renderMarkdown(d) : renderHtml(d)
}

// Guard the shape so a hand-built data object cannot break the renderers.
function normalize(data) {
  if (data.error) {
    return { ...errorData(strOrNull(data.sessionId, MAX_SHORT), txt(data.error, MAX_SHORT) ?? "unknown error"), warnings: arr(data.warnings).map((w) => txt(w, MAX_SHORT)).filter(Boolean) }
  }
  const tasks = arr(data.tasks).filter(isRecord).map((t) => ({
    id: strOrNull(t.id, MAX_SHORT) ?? "—",
    valid: isValidTaskId(t.id),
    status: strOrNull(t.status, MAX_SHORT) ?? "pending",
    workerAgent: strOrNull(t.workerAgent, MAX_SHORT),
    verifierAgent: strOrNull(t.verifierAgent, MAX_SHORT),
    verifierModel: strOrNull(t.verifierModel, MAX_SHORT),
    rounds: nonNegInt(t.rounds),
    branch: strOrNull(t.branch, MAX_SHORT),
    worktree: strOrNull(t.worktree, MAX_SHORT),
    summary: strOrNull(t.summary),
    feedback: strOrNull(t.feedback),
    fatalFindings: arr(t.fatalFindings).map((f) => strOrNull(f)).filter(Boolean).slice(0, MAX_FATAL),
    checksPassed: numberOrNull(t.checksPassed),
    checksTotal: numberOrNull(t.checksTotal),
    startedAt: strOrNull(t.startedAt, 80),
    endedAt: strOrNull(t.endedAt, 80),
    durationMs: numberOrNull(t.durationMs),
    costUsd: numberOrNull(t.costUsd),
    tokens: sanitizeTokenBucket(t.tokens),
    note: strOrNull(t.note),
  }))
  const sec = isRecord(data.security) ? data.security : null
  const fin = isRecord(data.finalReport) ? data.finalReport : null
  const totals = isRecord(data.totals) ? data.totals : {}
  return {
    error: null,
    sessionId: strOrNull(data.sessionId, MAX_SHORT),
    topology: strOrNull(data.topology, MAX_SHORT) ?? "unknown",
    phase: strOrNull(data.phase, MAX_SHORT) ?? "UNKNOWN",
    status: strOrNull(data.status, MAX_SHORT) ?? "INCOMPLETE",
    timing: data.timing === "events" ? "events" : "unknown",
    startedAt: strOrNull(data.startedAt, 80),
    endedAt: strOrNull(data.endedAt, 80),
    durationMs: numberOrNull(data.durationMs),
    budgetUsd: numberOrNull(data.budgetUsd),
    budgetSource: strOrNull(data.budgetSource, MAX_SHORT),
    spentUsd: numberOrNull(data.spentUsd) ?? 0,
    tokens: sanitizeTokenBucket(data.tokens),
    tasks,
    totals: {
      ...countTaskOutcomes(tasks),
      pending: 0,
      rounds: nonNegInt(totals.rounds),
    },
    unattributed: arr(data.unattributed)
      .filter(isRecord)
      .map((u) => ({ bucket: strOrNull(u.bucket, 80) ?? "—", costUsd: numberOrNull(u.costUsd) ?? 0 })),
    security: sec
      ? {
          status: normStatus(sec.status),
          timestamp: strOrNull(sec.timestamp, 80),
          summary: strOrNull(sec.summary),
          counts: {
            critical: nonNegInt(sec.counts?.critical),
            high: nonNegInt(sec.counts?.high),
            medium: nonNegInt(sec.counts?.medium),
            low: nonNegInt(sec.counts?.low),
          },
          findings: arr(sec.findings)
            .filter(isRecord)
            .slice(0, MAX_FINDINGS)
            .map(normalizeFinding),
        }
      : null,
    finalReport: fin
      ? {
          status: normStatus(fin.status),
          timestamp: strOrNull(fin.timestamp, 80),
          summary: strOrNull(fin.summary),
          checksPassed: numberOrNull(fin.checksPassed),
          checksTotal: numberOrNull(fin.checksTotal),
        }
      : null,
    terms: sanitizeTerms(data.terms),
    ...(data.tournament ? { tournament: sanitizeTournament(data.tournament) } : {}),
    pitfalls: arr(data.pitfalls).map((p) => strOrNull(p, MAX_PITFALL)).filter(Boolean).slice(0, MAX_PITFALLS),
    warnings: arr(data.warnings).map((w) => txt(w, MAX_SHORT)).filter(Boolean),
    ...(isRecord(data.lemma)
      ? {
          lemma: {
            phase: strOrNull(data.lemma.phase, 32),
            formalizationRounds: nonNegInt(data.lemma.formalizationRounds),
            preSearchVerdict: strOrNull(data.lemma.preSearchVerdict, 32),
            preSearchNotes: strOrNull(data.lemma.preSearchNotes, MAX_TEXT),
            finalVerdict: strOrNull(data.lemma.finalVerdict, 32),
            finalNotes: strOrNull(data.lemma.finalNotes, MAX_TEXT),
            nodes: arr(data.lemma.nodes)
              .filter(isRecord)
              .slice(0, MAX_TASKS)
              .map((n) => normalizeLemmaNode(n)),
          },
        }
      : {}),
  }
}

function arr(value) {
  return Array.isArray(value) ? value : []
}
