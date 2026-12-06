// tools/run.ts — `teamwork_run` (init | info | status | list).
//
// The run lifecycle primitive for 1.0.0. `init` delegates to `run-store.ts`,
// which is the only module allowed to create `<XDG_DATA_HOME>/opencode/teamwork`
// directories; this tool never builds a run path itself. `info`/`status` return
// run paths, and `status` additionally reports live tracked subagent states.
//
// Subagent tracking is INJECTED. M4 must not import the staged-red
// `subagent-hooks.ts`; instead a caller (M5's `index.ts`) passes the tracker it
// gets from `registerSubagentAndIdleHooks`, or registers one later with
// `setSubagentTracker`. With no tracker wired the registry is empty, so the
// module is unit-testable on its own.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { basename, join } from "node:path"
import {
  appendFollowUp,
  createRun,
  formatAttachedInputsBlock,
  inspectAttachedInputs,
  listRuns,
  resolveRun,
} from "../run-store.ts"
import { fenceSession, trackedSubagents } from "../subagent-hooks.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite } from "./util.ts"

/** One live subagent as reported to `teamwork_run status`. */
type TrackedSubagentState = {
  id: string
  agent?: string
  status?: string
  sessionId?: string
  parentSessionId?: string
  runId?: string
  runPath?: string
  updatedAt?: string
  hadArtifactWrite?: boolean
  stopRequestedAt?: number
  supersededBy?: string
}

/** Minimal tracker the status action consumes. */
type SubagentTracker = {
  snapshot: () => TrackedSubagentState[]
}

type RunToolDeps = {
  root: string
  /** Injected tracker, or the Map exported by `subagent-hooks.ts` (M5). */
  tracker?: SubagentTracker | Map<string, Record<string, unknown>>
  /** Plugin context for live session status queries and lifecycle interrupts. */
  ctx?: any
}

type RunMeta = {
  runId?: string
  rootSessionId?: string | null
  budgetUsd?: number
  inputs?: string[]
  createdAt?: string
  updatedAt?: string
}

const RUN_ACTIONS = ["init", "info", "status", "list", "followUp", "stop"]
/** ORIGINAL_REQUEST.md is bounded; refuse an oversized request before writing. */
const MAX_REQUEST = 20_000
const MAX_INPUTS = 20
const STOP_UNRESPONSIVE_MS = 15_000
const SESSION_LOOKUP_TIMEOUT_MS = 3_000
const WRITER_ROLES = new Set([
  "team/implementer",
  "team/test-writer",
  "team/optimizer-worker",
  "team/proof-worker",
])
const DELIVERABLE_ROLES = new Set([
  ...WRITER_ROLES,
  "team/swe-orchestrator",
  "team/optimizer",
  "team/doc-orchestrator",
  "team/lemma-orchestrator",
  "team/tournament-orchestrator",
])

/** Run id -> root OpenCode session id bound in this process. */
const boundRootSessions = new Map<string, string | null>()

/** Process-wide tracker for callers that cannot pass one at registration. */
let registeredTracker: SubagentTracker | undefined

/** Register (or clear) the subagent tracker used by `teamwork_run status`. */
export function setSubagentTracker(tracker: SubagentTracker | Map<string, Record<string, unknown>> | undefined): void {
  registeredTracker = tracker ? normalizeTracker(tracker) : undefined
}

function resolveActivityMs(record: Record<string, unknown>): number | undefined {
  if (typeof record.lastActivityAt === "number") return record.lastActivityAt
  if (typeof record.dispatchedAt === "number") return record.dispatchedAt
  return undefined
}

function normalizeTracker(source: SubagentTracker | Map<string, Record<string, unknown>>): SubagentTracker {
  if (source instanceof Map) {
    return {
      snapshot: () =>
        [...source.entries()].map(([key, value]) => {
          const record = value && typeof value === "object" ? value : {}
          const child = typeof record.childSessionID === "string" ? record.childSessionID : undefined
          const session = typeof record.sessionId === "string" ? record.sessionId : undefined
          const activityMs = resolveActivityMs(record)
          let status = typeof record.status === "string" ? record.status : undefined
          if (!status && typeof record.stalled === "boolean") {
            status = record.stalled ? "stalled" : "active"
          }
          if (typeof record.handoffRecorded === "boolean" && record.handoffRecorded) {
            status = "handoff"
          }
          return {
            id: child || session || key,
            ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
            ...(status ? { status } : {}),
            ...(child ? { sessionId: child } : {}),
            ...(typeof record.parentSessionID === "string" ? { parentSessionId: record.parentSessionID } : {}),
            ...(typeof record.runId === "string" ? { runId: record.runId } : {}),
            ...(typeof record.runPath === "string" ? { runPath: record.runPath } : {}),
            ...(activityMs ? { updatedAt: new Date(activityMs).toISOString() } : {}),
            ...(typeof record.hadArtifactWrite === "boolean" ? { hadArtifactWrite: record.hadArtifactWrite } : {}),
            ...(typeof record.stopRequestedAt === "number" ? { stopRequestedAt: record.stopRequestedAt } : {}),
            ...(typeof record.supersededBy === "string" ? { supersededBy: record.supersededBy } : {}),
          }
        }),
    }
  }
  if (typeof source.snapshot === "function") {
    return {
      snapshot: () => {
        const entries = source.snapshot()
        return Array.isArray(entries) ? entries : []
      },
    }
  }
  return { snapshot: () => [] }
}

function activeTracker(deps: RunToolDeps): SubagentTracker {
  if (deps.tracker) return normalizeTracker(deps.tracker)
  return registeredTracker ?? { snapshot: () => [] }
}

/** `.meta.json` is bounded; oversized metadata is refused, never parsed. */
const MAX_META_BYTES = 64 * 1024

function readMeta(runDir: string): RunMeta | undefined {
  const file = join(runDir, ".meta.json")
  // Windows has no O_NOFOLLOW; refuse symlinks and non-files via lstat before opening.
  if (!fsConstants.O_NOFOLLOW) {
    try {
      const lst = lstatSync(file)
      if (lst.isSymbolicLink() || !lst.isFile()) return undefined
    } catch {
      return undefined
    }
  }
  let fd: number | undefined
  try {
    // Open by descriptor (O_NOFOLLOW) instead of lstat-then-readFile by name:
    // a planted symlink fails closed with ELOOP instead of redirecting the
    // read into an arbitrary file (or another run's budget/session binding).
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  } catch {
    // Absent (ENOENT), symlink (ELOOP), FIFO, or unreadable: no metadata.
    return undefined
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return undefined
    if (stat.size > MAX_META_BYTES) return undefined
    // Cap the read even if the file grows between fstat and read.
    const buf = Buffer.alloc(Math.min(stat.size, MAX_META_BYTES) + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n === 0) break
      total += n
    }
    if (total > MAX_META_BYTES) return undefined
    const parsed = JSON.parse(Buffer.from(buf.subarray(0, total)).toString("utf8"))
    return parsed && typeof parsed === "object" ? (parsed as RunMeta) : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort: the (absent) metadata is what matters
      }
    }
  }
}

function writeMeta(
  runDir: string,
  runId: string,
  rootSessionId: string | null,
  createdAt?: string,
  extra?: { inputs?: string[]; budgetUsd?: number },
): void {
  const now = new Date().toISOString()
  const meta: RunMeta = {
    runId,
    rootSessionId,
    ...(typeof extra?.budgetUsd === "number" ? { budgetUsd: extra.budgetUsd } : {}),
    ...(Array.isArray(extra?.inputs) && extra.inputs.length > 0 ? { inputs: extra.inputs } : {}),
    createdAt: createdAt ?? now,
    updatedAt: now,
  }
  atomicWrite(join(runDir, ".meta.json"), JSON.stringify(meta, null, 2) + "\n", 0o600)
}

function boundRootSession(runId: string, runDir: string): string | null {
  if (boundRootSessions.has(runId)) return boundRootSessions.get(runId) ?? null
  return readMeta(runDir)?.rootSessionId ?? null
}

function byRun(entry: TrackedSubagentState, runId: string): boolean {
  if (typeof entry.runId === "string") return entry.runId === runId
  if (typeof entry.runPath === "string" && entry.runPath.trim()) {
    let trimmed = entry.runPath
    while (trimmed.length > 0 && (trimmed.at(-1) === "/" || trimmed.at(-1) === "\\")) trimmed = trimmed.slice(0, -1)
    return basename(trimmed) === runId
  }
  // A tracker that records neither field is assumed to belong to the single
  // in-process run; this keeps M4 useful before M5 adds runPath tagging.
  return true
}

function fileExistsNoFollow(target: string): boolean {
  try {
    const st = lstatSync(target)
    return !st.isSymbolicLink() && st.isFile()
  } catch {
    return false
  }
}

function formatTracked(entries: TrackedSubagentState[]): string {
  if (entries.length === 0) return "Tracked subagents: none."
  const lines = entries.map((entry) => {
    const agent = entry.agent ? clean(entry.agent, 64) : "unknown-agent"
    const status = entry.status ? clean(entry.status, 32) : "unknown"
    const session = entry.sessionId ? clean(entry.sessionId, 64) : entry.id
    const when = entry.updatedAt ? ` @ ${clean(entry.updatedAt, 32)}` : ""
    const note =
      (status === "idle" || status === "completed") &&
      entry.hadArtifactWrite === false &&
      entry.agent &&
      DELIVERABLE_ROLES.has(entry.agent)
        ? " [no-artifact-progress]"
        : ""
    return `  - ${clean(entry.id, 64)} [${agent}] ${status}${note}: ${session}${when}`
  })
  const runningWriters = entries.filter(
    (entry) => entry.agent && WRITER_ROLES.has(entry.agent) && entry.status === "running",
  )
  const dupWarn =
    runningWriters.length > 1
      ? `\nWarning: ${runningWriters.length} writer sessions currently running (${runningWriters.map((w) => w.sessionId || w.id).join(", ")}) — ensure disjoint worktrees or stop superseded writers.`
      : ""
  return `Tracked subagents (${entries.length}):\n${lines.join("\n")}${dupWarn}`
}

function pathsLine(paths: { request: string; spec: string; peers: string; gateResult: string }): string {
  const tag = (p: string): string => (fileExistsNoFollow(p) ? "exists" : "planned")
  return [
    `  request: ${paths.request} (${tag(paths.request)})`,
    `  spec: ${paths.spec} (${tag(paths.spec)})`,
    `  peers: ${paths.peers} (${tag(paths.peers)})`,
    `  gateResult: ${paths.gateResult} (${tag(paths.gateResult)})`,
  ].join("\n")
}

function toIsoTime(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString()
  }
  if (typeof value === "string" && value.trim()) return value.trim()
  return undefined
}

function deriveReconciledStatus(
  entry: TrackedSubagentState,
  info: any,
  isBusy: boolean,
  hasIdle: boolean,
): string | undefined {
  const stopTimedOut = Boolean(entry.stopRequestedAt && Date.now() - entry.stopRequestedAt > STOP_UNRESPONSIVE_MS)
  if (entry.supersededBy) return isBusy && stopTimedOut ? "stop-unresponsive" : "superseded"
  if (entry.stopRequestedAt) {
    if (isBusy && stopTimedOut) return "stop-unresponsive"
    return isBusy ? entry.status : "cancelled"
  }
  if (info.outcome === "failed") return "failed"
  if (info.outcome === "interrupted") return "cancelled"
  if (info.outcome === "succeeded") return isBusy ? "running" : "completed"
  if (isBusy) return "running"
  if (hasIdle && (entry.status === "running" || entry.status === "active" || !entry.status)) return "idle"
  return entry.status
}

function withTimeout<T>(promise: Promise<T>, ms = SESSION_LOOKUP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session lookup timed out")), ms)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

async function safeSessionGet(ctx: any, sessionID: string): Promise<any> {
  if (typeof ctx?.session?.get !== "function") return undefined
  return withTimeout(Promise.resolve(ctx.session.get({ sessionID })))
}

async function reconcileSingleEntry(ctx: any, entry: TrackedSubagentState): Promise<TrackedSubagentState> {
  const sid = entry.sessionId || entry.id
  if (!sid) return entry
  let info: any
  try {
    info = await safeSessionGet(ctx, sid)
  } catch {
    return entry
  }
  if (!info || typeof info !== "object") return entry
  const time = info.time && typeof info.time === "object" ? info.time : {}
  const busy = typeof time.busy === "number" ? time.busy : Date.parse(String(time.busy ?? ""))
  const idle = typeof time.idle === "number" ? time.idle : Date.parse(String(time.idle ?? ""))
  const isBusy = Number.isFinite(busy) && (!Number.isFinite(idle) || busy > idle)
  const updated = toIsoTime(time.updated) || toIsoTime(time.idle) || entry.updatedAt
  const status = deriveReconciledStatus(entry, info, isBusy, Number.isFinite(idle))
  return { ...entry, status, ...(updated ? { updatedAt: updated } : {}) }
}

async function reconcileTrackedEntries(ctx: any, entries: TrackedSubagentState[]): Promise<TrackedSubagentState[]> {
  if (typeof ctx?.session?.get !== "function" || entries.length === 0) return entries
  return Promise.all(entries.map((entry) => reconcileSingleEntry(ctx, entry)))
}

async function resolveParentSessionId(
  current: string,
  ctx: any,
  entries: TrackedSubagentState[],
): Promise<string | undefined> {
  const tracked = entries.find((e) => (e.sessionId || e.id) === current)
  if (tracked?.parentSessionId) return tracked.parentSessionId
  try {
    const info = await safeSessionGet(ctx, current)
    if (typeof info?.parentID === "string" && info.parentID) return info.parentID
    if (typeof info?.fork?.sessionID === "string" && info.fork.sessionID) return info.fork.sessionID
  } catch {
    // fall through
  }
  return undefined
}

async function isDescendantOf(
  targetId: string,
  ancestorId: string,
  ctx: any,
  entries: TrackedSubagentState[],
): Promise<boolean> {
  if (!targetId || !ancestorId || targetId === ancestorId) return false
  const visited = new Set<string>()
  let current = targetId
  for (let depth = 0; depth < 16; depth += 1) {
    if (visited.has(current)) return false
    visited.add(current)
    const parent = await resolveParentSessionId(current, ctx, entries)
    if (!parent) return false
    if (parent === ancestorId) return true
    current = parent
  }
  return false
}

async function discoverLiveChildren(parent: string, ctx: any): Promise<string[]> {
  if (typeof ctx?.session?.list !== "function") return []
  try {
    const listed = await withTimeout(Promise.resolve(ctx.session.list({ parentID: parent })))
    const rawItems = Array.isArray(listed) ? listed : (listed as any)?.items
    const items = Array.isArray(rawItems) ? rawItems : []
    return items
      .map((item: any) => (typeof item?.id === "string" ? item.id : undefined))
      .filter((cid: string | undefined): cid is string => Boolean(cid))
  } catch {
    return []
  }
}

function collectManifestChildren(
  frontier: readonly string[],
  entries: readonly TrackedSubagentState[],
  seen: Set<string>,
  result: string[],
  nextFrontier: string[],
): void {
  for (const parent of frontier) {
    for (const entry of entries) {
      const child = entry.sessionId || entry.id
      if (child && !seen.has(child) && entry.parentSessionId === parent) {
        seen.add(child)
        result.push(child)
        nextFrontier.push(child)
      }
    }
  }
}

async function expandDescendantLevel(
  frontier: string[],
  entries: readonly TrackedSubagentState[],
  ctx: any,
  seen: Set<string>,
  result: string[],
): Promise<void> {
  if (frontier.length === 0 || result.length >= 128) return
  const nextFrontier: string[] = []
  collectManifestChildren(frontier, entries, seen, result, nextFrontier)
  const liveLists = await Promise.all(frontier.map((parent) => discoverLiveChildren(parent, ctx)))
  for (const ids of liveLists) {
    for (const cid of ids) {
      if (!seen.has(cid) && result.length < 128) {
        seen.add(cid)
        result.push(cid)
        nextFrontier.push(cid)
      }
    }
  }
  if (nextFrontier.length > 0 && result.length < 128) {
    await expandDescendantLevel(nextFrontier, entries, ctx, seen, result)
  }
}

async function collectAllDescendants(
  rootTarget: string,
  entries: TrackedSubagentState[],
  ctx: any,
): Promise<string[]> {
  const result = [rootTarget]
  const seen = new Set<string>(result)
  await expandDescendantLevel([rootTarget], entries, ctx, seen, result)
  return result
}

function handleInitAction(input: any, context: any, deps: RunToolDeps): { content: string } {
  const request = typeof input?.request === "string" ? input.request : ""
  if (!request.trim()) return { content: "Error: request is required for action init." }
  if ([...request].length > MAX_REQUEST) {
    return { content: `Error: request exceeds ${MAX_REQUEST} characters.` }
  }
  const rawInputs = Array.isArray(input?.inputs) ? input.inputs : []
  const sessionId = typeof context?.sessionID === "string" && context.sessionID.trim() ? context.sessionID : undefined
  try {
    const attached = inspectAttachedInputs(deps.root, rawInputs)
    const fullRequest = request + formatAttachedInputsBlock(attached)
    const ref = createRun(deps.root, fullRequest, sessionId)
    const existing = readMeta(ref.runDir)
    const rootSessionId = sessionId ?? existing?.rootSessionId ?? null
    writeMeta(ref.runDir, ref.runId, rootSessionId, existing?.createdAt, {
      inputs: attached.map((item) => item.resolvedPath),
      budgetUsd: existing?.budgetUsd,
    })
    boundRootSessions.set(ref.runId, rootSessionId)
    return {
      content:
        `Initialized run ${ref.runId} at ${ref.runDir}\n` +
        `Root session: ${rootSessionId ?? "(none)"}\n` +
        (attached.length > 0 ? `Attached inputs: ${attached.length}\n` : "") +
        `Paths:\n${pathsLine(ref.paths)}`,
    }
  } catch (err: any) {
    return { content: `Error: could not initialize run: ${clean(err?.message, 200)}` }
  }
}

function handleListAction(deps: RunToolDeps): { content: string } {
  try {
    const runs = listRuns(deps.root)
    if (runs.length === 0) return { content: "No Teamwork runs for this project." }
    const lines = runs.map((run) => {
      const flags = [
        run.hasSpec ? "SPEC" : "",
        run.hasPeers ? "PEERS" : "",
        run.hasGateResult ? "GATE_RESULT" : "",
      ].filter(Boolean)
      return "  " + run.runId + (flags.length ? " (" + flags.join(", ") + ")" : "")
    })
    return { content: `Runs (${runs.length}, newest first):\n${lines.join("\n")}` }
  } catch (err: any) {
    return { content: `Error: could not list runs: ${clean(err?.message, 200)}` }
  }
}

function handleFollowUpAction(
  input: any,
  context: any,
  deps: RunToolDeps,
  ref: { runId: string; runDir: string; paths: { request: string; spec: string; peers: string; gateResult: string } },
  meta: RunMeta | undefined,
  rootSession: string | null,
): { content: string } {
  const callerId = typeof context?.sessionID === "string" && context.sessionID.trim() ? context.sessionID.trim() : undefined
  if (rootSession && callerId && callerId !== rootSession) {
    return {
      content: `Error: followUp may only be called by the run root session (${clean(rootSession, 64)}), not ${clean(callerId, 64)}.`,
    }
  }
  const request = typeof input?.request === "string" ? input.request : ""
  if (!request.trim()) return { content: "Error: request is required for action followUp." }
  if ([...request].length > MAX_REQUEST) {
    return { content: `Error: request exceeds ${MAX_REQUEST} characters.` }
  }
  const rawInputs = Array.isArray(input?.inputs) ? input.inputs : []
  let attached
  try {
    attached = inspectAttachedInputs(deps.root, rawInputs)
  } catch (err: any) {
    return { content: `Error: invalid attached inputs: ${clean(err?.message, 200)}` }
  }
  let appended
  try {
    appended = appendFollowUp(ref.runDir, request, attached)
  } catch (err: any) {
    return { content: `Error: could not append follow-up: ${clean(err?.message, 200)}` }
  }
  let metaWarning = ""
  try {
    const mergedInputs = [...new Set([...(meta?.inputs ?? []), ...attached.map((i) => i.resolvedPath)])]
    writeMeta(ref.runDir, ref.runId, rootSession, meta?.createdAt, {
      inputs: mergedInputs,
      budgetUsd: meta?.budgetUsd,
    })
  } catch (err: any) {
    metaWarning = ` (warning: .meta.json update failed: ${clean(err?.message, 120)})`
  }
  return {
    content:
      `Appended follow-up to ${ref.paths.request} at ${appended.timestamp} (${appended.bytes} bytes)` +
      (attached.length > 0 ? ` with ${attached.length} attached input(s)` : "") +
      `.${metaWarning}`,
  }
}

async function interruptAndFenceOne(
  sid: string,
  runId: string,
  now: number,
  reason: string | undefined,
  supersedeBy: string | undefined,
  ctx: any,
): Promise<{ sid: string; didInterrupt: boolean }> {
  fenceSession(sid, {
    runId,
    stoppedAt: now,
    ...(reason ? { reason } : {}),
    ...(supersedeBy ? { supersededBy: supersedeBy } : {}),
  })
  let didInterrupt = false
  if (typeof ctx?.session?.interrupt === "function") {
    try {
      await ctx.session.interrupt({ sessionID: sid })
      didInterrupt = true
    } catch {
      // session already completed or unreachable; fence remains active
    }
  }
  const live = trackedSubagents.get(sid)
  if (live) {
    live.stopRequestedAt = now
    live.lastActivityAt = now
    if (supersedeBy) live.supersededBy = supersedeBy
    // Keep stop-requested until reconcileTrackedEntries observes idle/interrupted.
    live.status = supersedeBy ? "superseded" : "stop-requested"
  }
  return { sid, didInterrupt }
}

async function handleStopAction(
  input: any,
  context: any,
  deps: RunToolDeps,
  runId: string,
  rootSession: string | null,
  runEntries: TrackedSubagentState[],
): Promise<{ content: string }> {
  const targetSessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : ""
  if (!targetSessionId) return { content: "Error: sessionId is required for action stop." }
  if (!rootSession) return { content: "Error: run has no bound rootSessionId; cannot authorize descendant stop." }
  if (targetSessionId === rootSession) return { content: "Error: cannot stop the run's root session itself." }

  const isRunDescendant = await isDescendantOf(targetSessionId, rootSession, deps.ctx, runEntries)
  if (!isRunDescendant) {
    return {
      content: `Error: session ${clean(targetSessionId, 64)} is not a descendant of run root ${clean(rootSession, 64)}.`,
    }
  }
  const callerId = typeof context?.sessionID === "string" && context.sessionID.trim() ? context.sessionID.trim() : undefined
  if (callerId && callerId !== rootSession) {
    const callerIsAncestor = await isDescendantOf(targetSessionId, callerId, deps.ctx, runEntries)
    if (!callerIsAncestor) {
      return {
        content: `Error: caller ${clean(callerId, 64)} is neither the run root nor an ancestor of ${clean(targetSessionId, 64)}.`,
      }
    }
  }

  const reason = typeof input?.reason === "string" && input.reason.trim() ? clean(input.reason.trim(), 200) : undefined
  const supersedeBy =
    typeof input?.supersedeBy === "string" && input.supersedeBy.trim() ? clean(input.supersedeBy.trim(), 128) : undefined
  const targets = await collectAllDescendants(targetSessionId, runEntries, deps.ctx)
  const now = Date.now()
  const outcomes = await Promise.all(
    targets.map((sid) => interruptAndFenceOne(sid, runId, now, reason, supersedeBy, deps.ctx)),
  )

  // Re-check once for any child dispatched while the stop was in flight.
  const freshEntries = activeTracker(deps)
    .snapshot()
    .filter((entry) => byRun(entry, runId))
  const lateTargets = (await collectAllDescendants(targetSessionId, freshEntries, deps.ctx)).filter(
    (sid) => !targets.includes(sid),
  )
  const lateOutcomes =
    lateTargets.length > 0
      ? await Promise.all(lateTargets.map((sid) => interruptAndFenceOne(sid, runId, now, reason, supersedeBy, deps.ctx)))
      : []
  const allOutcomes = [...outcomes, ...lateOutcomes]
  const allTargets = [...targets, ...lateTargets]
  const interrupted = allOutcomes.filter((o) => o.didInterrupt).map((o) => o.sid)
  const fencedOnly = allOutcomes.filter((o) => !o.didInterrupt).map((o) => o.sid)

  return {
    content:
      `Stopped/fenced ${allTargets.length} session(s) in run ${runId}: ${allTargets.join(", ")}` +
      (interrupted.length ? `\n  interrupted: ${interrupted.join(", ")}` : "") +
      (fencedOnly.length ? `\n  fenced (interrupt unavailable/completed): ${fencedOnly.join(", ")}` : "") +
      (supersedeBy ? `\n  supersededBy: ${supersedeBy}` : ""),
  }
}

/**
 * Register `teamwork_run` on an editor. `deps.root` is the target repo root;
 * `deps.tracker` is optional and overrides any process-wide tracker.
 */
export function registerRunTool(editor: any, deps: RunToolDeps): void {
  editor.add({
    name: "run",
    options: { namespace: "teamwork", codemode: false },
    description:
      "Manage a Teamwork run's XDG directory: init (create ORIGINAL_REQUEST.md and bind the root session), info (paths + metadata), status (paths + live tracked subagents), list (runs newest-first), followUp (append timestamped section to ORIGINAL_REQUEST.md), stop (run-scoped interrupt + fence for a descendant session).",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: RUN_ACTIONS, description: "init | info | status | list | followUp | stop" },
        runId: { type: "string", description: "Run id returned by init (required for info/status/followUp/stop)." },
        request: { type: "string", maxLength: MAX_REQUEST, description: "Verbatim request text (required for init and followUp)." },
        inputs: {
          type: "array",
          items: { type: "string", maxLength: 512 },
          maxItems: MAX_INPUTS,
          description: "Optional file paths (e.g. large spec docs) to attach by reference on init or followUp.",
        },
        sessionId: { type: "string", maxLength: 128, description: "Descendant session ID to stop/cancel (required for stop)." },
        reason: { type: "string", maxLength: 200, description: "Optional reason for stopping the session." },
        supersedeBy: { type: "string", maxLength: 128, description: "Optional replacement session ID that supersedes the stopped session." },
      },
      required: ["action"],
      additionalProperties: false,
    }),
    execute: async (input: any, context: any) => {
      const action = clean(input?.action, 16)
      if (!RUN_ACTIONS.includes(action)) {
        return { content: `Error: unknown action "${action}". Allowed: ${RUN_ACTIONS.join(" | ")}` }
      }
      if (action === "init") return handleInitAction(input, context, deps)
      if (action === "list") return handleListAction(deps)

      const runId = typeof input?.runId === "string" ? input.runId : ""
      if (!runId) return { content: `Error: runId is required for action ${action}.` }

      let ref
      try {
        ref = resolveRun(deps.root, runId)
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }

      const meta = readMeta(ref.runDir)
      const rootSession = boundRootSession(ref.runId, ref.runDir) ?? meta?.rootSessionId ?? null
      if (action === "info") {
        return {
          content:
            `Run ${ref.runId} at ${ref.runDir}\n` +
            `Root session: ${rootSession ?? "(none)"}\n` +
            `Budget: $${typeof meta?.budgetUsd === "number" ? meta.budgetUsd : 20}\n` +
            `Created: ${meta?.createdAt ?? "(unknown)"}\n` +
            `Paths:\n${pathsLine(ref.paths)}`,
        }
      }
      if (action === "followUp") return handleFollowUpAction(input, context, deps, ref, meta, rootSession)

      const runEntries = activeTracker(deps)
        .snapshot()
        .filter((entry) => byRun(entry, ref.runId))
      if (action === "stop") return handleStopAction(input, context, deps, ref.runId, rootSession, runEntries)

      const tracked = await reconcileTrackedEntries(deps.ctx, runEntries)
      return {
        content:
          `Run ${ref.runId} status at ${ref.runDir}\n` +
          `Root session: ${rootSession ?? "(none)"}\n` +
          `${formatTracked(tracked)}\n` +
          `Paths:\n${pathsLine(ref.paths)}`,
      }
    },
  })
}
