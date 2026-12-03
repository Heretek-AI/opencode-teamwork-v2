// lib/run-common.mjs — shared pure helpers for the READ-ONLY run readers
//
// lib/export.mjs and lib/timeline.mjs read the same run directory layout under
// the same containment rules. The helpers below are the logic previously
// duplicated verbatim in both readers, extracted so the two views cannot
// drift: record guards, event predicates, duration/size formatting, run-root
// symlink refusal, and the verify/report path gate.
//
// The per-reader diagnostics shapes stay local (export uses `{ file, message }`
// warnings; timeline uses `{ file, kind, message }`), so this module never
// builds a diagnostic: pushReadDiag takes the reader's own builders.
//
// Zero runtime dependencies. Node >= 18. No writes, no network, no clock
// reads; the only filesystem touch is runRootIsLink's lstatSync symlink probe,
// exactly as the readers did before.

import { lstatSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { readBoundedWithin } from "./bounded-read.mjs"

// A task id becomes a path segment (verify/report-<id>.json): one safe
// segment only. Shared with the report path gate below.
const TASK_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// Own-property read: never reaches Object.prototype (e.g. a task id "constructor").
function own(obj, key) {
  return isRecord(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function parseTs(value) {
  if (typeof value !== "string") return Number.NaN
  return Date.parse(value)
}

function mib(bytes) {
  const v = bytes / (1024 * 1024)
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

function fmtDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "unknown"
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rem = Math.round(seconds - minutes * 60)
  return `${minutes}m ${String(rem).padStart(2, "0")}s`
}

// True when .opencode or .opencode/teamwork is a symlink: nothing under it may
// be read (the engine refuses the same layout).
function runRootIsLink(projectRoot) {
  for (const p of [join(projectRoot, ".opencode"), join(projectRoot, ".opencode", "teamwork")]) {
    try {
      if (lstatSync(p).isSymbolicLink()) return true
    } catch {}
  }
  return false
}

function isValidTaskId(taskId) {
  return typeof taskId === "string" && TASK_ID.test(taskId) && !taskId.includes("..")
}

// Validate a task id and assert that the report path it names stays inside
// the run directory. Returns the report path, or null if the id is refused.
function reportPathFor(runDir, taskId) {
  if (!isValidTaskId(taskId)) return null
  const file = join(runDir, "verify", `report-${taskId}.json`)
  const rel = relative(resolve(runDir), resolve(file))
  if (!rel || isAbsolute(rel) || rel.startsWith("..")) return null
  return file
}

// True for a JSON-lines entry worth keeping: a record with a string event and
// a parseable timestamp.
function isUsableEvent(obj) {
  return isRecord(obj) && typeof obj.event === "string" && !Number.isNaN(parseTs(obj.ts))
}

/**
 * Read one JSON-lines run file (events.jsonl) through the bounded reader,
 * triage oversize/unreadable with the reader's own diagnostics, and map each
 * surviving object through `toRow`. Readers supply their row shape.
 */
function readJsonLines(runReal, runDir, file, maxBytes, diags, oversizeDiag, unreadableDiag, toRow) {
  const r = readBoundedWithin(runReal, join(runDir, file), maxBytes)
  if (pushReadDiag(diags, file, r, oversizeDiag, unreadableDiag)) return []
  return parseJsonLines(r.text).map(toRow)
}

// Parse JSON-lines text into usable event objects, skipping blank lines and
// truncated/corrupt lines. Readers map the survivors into their own row shape.
function parseJsonLines(text) {
  const out = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue // truncated or corrupt line
    }
    if (!isUsableEvent(obj)) continue
    out.push(obj)
  }
  return out
}

function strField(value) {
  return typeof value === "string" ? value : null
}

// The event fields both readers keep. Readers add their own extras (export
// keeps `worktree`) on top of this base.
function baseEventFields(obj) {
  return {
    ts: obj.ts,
    tsMs: parseTs(obj.ts),
    // Monotonic per events.jsonl; null on legacy lines written before seq existed.
    seq: Number.isInteger(obj.seq) && obj.seq > 0 ? obj.seq : null,
    event: obj.event,
    taskId: strField(obj.taskId),
    to: strField(obj.to),
    round: numberOrNull(obj.round),
    agent: strField(obj.agent),
    // Provenance of agent (explicit | session | plan); null on legacy / actorless lines.
    agentSource: obj.agentSource === "explicit" || obj.agentSource === "session" || obj.agentSource === "plan" ? obj.agentSource : null,
    branch: strField(obj.branch),
  }
}

/**
 * Triage one bounded read for the run readers. Pushes the reader's own
 * oversize/unreadable diagnostic and reports whether the caller should return
 * its empty value instead of continuing with `r.text`.
 *
 * Returns true when the caller must return early (oversize, unreadable, or
 * any other non-ok status such as absent); false when `r.text` is readable.
 */
function pushReadDiag(diags, label, r, oversizeDiag, unreadableDiag) {
  if (r.status === "oversize") {
    diags.push(oversizeDiag(label, r))
    return true
  }
  if (r.status === "unreadable") {
    diags.push(unreadableDiag(label))
    return true
  }
  return r.status !== "ok"
}

export {
  baseEventFields,
  fmtDuration,
  isRecord,
  isValidTaskId,
  mib,
  numberOrNull,
  own,
  parseTs,
  pushReadDiag,
  readJsonLines,
  reportPathFor,
  runRootIsLink,
}
