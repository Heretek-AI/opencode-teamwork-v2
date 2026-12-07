// subagent-hooks.ts — subagent dispatch tracking + builder-only idle guard.
//
// Tracks `subagent` tool dispatches (`execute.before` / `execute.after`) into
// the exported `trackedSubagents` Map, which `index.ts` hands to
// `teamwork_run({ action: "status" })` via `setSubagentTracker` /
// `deps.tracker`.
//
// The `experimental.idle` anti-pause guardrail nudges (at most
// `MAX_IDLE_NUDGES = 2` per session) ONLY active builder/tester leaf roles —
// `team/implementer`, `team/test-writer`, `team/optimizer-worker`,
// `team/proof-worker` — when `background.length === 0`. It never nudges
// read-only roles, interviewers, `team/sentinel`, route orchestrators
// (`team/*-orchestrator`), or `team/optimizer`.
//
// The eligibility predicate is a local, explicit allowlist
// (`IDLE_ELIGIBLE_ROLES`). A run directory is active for the 1.0.0 store when
// `ORIGINAL_REQUEST.md` or `.meta.json` exists as a regular non-symlink file
// inside it (and `.meta.json` does not mark `status: "done"` / `"closed"`).
// There is no `state.json` phase check and no handoff-index check in 1.0.0.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { lstatSync } from "node:fs"
import { join } from "node:path"
import { readRegularBounded } from "../../lib/safe-read.mjs"
import type { FencedSessionInfo } from "./permissions.ts"

/**
 * Maximum number of synthetic continuations admitted per session before letting
 * the session go idle. Resets whenever the session shows real tool progress.
 */
export const MAX_IDLE_NUDGES = 2
export const MAX_TOTAL_IDLE_NUDGES = 3

/**
 * The ONLY roles the idle guard may nudge. Explicit local allowlist: every
 * other `team/*` role (read-only leaves, interviewers, `team/sentinel`,
 * `team/*-orchestrator`, `team/optimizer`) is exempt by default.
 */
export const IDLE_ELIGIBLE_ROLES: readonly string[] = Object.freeze([
  "team/implementer",
  "team/test-writer",
  "team/optimizer-worker",
  "team/proof-worker",
])

/** Backwards-compatible alias for the builder/tester idle allowlist. */
export const BUILDER_IDLE_ROLES: readonly string[] = IDLE_ELIGIBLE_ROLES

const BUILDER_SET = new Set<string>(IDLE_ELIGIBLE_ROLES)

const MAX_TRACKED_SESSIONS = 256
const MAX_PENDING_DISPATCHES = 128
const MAX_FENCED_SESSIONS = 512
const MAX_NOOP_STREAK = 3
const MAX_NO_PROGRESS_TURNS = 10

function isNoopCommandText(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === "true" || trimmed === ":") return true
  const ampIdx = trimmed.indexOf("&&")
  if (ampIdx === -1) return false
  const left = trimmed.slice(0, ampIdx).trim()
  const right = trimmed.slice(ampIdx + 2).trim()
  if (right !== "true" && right !== ":") return false
  if (!left.startsWith("cd ") || left.includes(";") || left.includes("&") || left.includes("\n")) return false
  return left.slice(3).trim().length > 0
}

/** True only for the four builder/tester roles the idle guard may nudge. */
export function isIdleEligibleRole(agent: unknown): boolean {
  if (typeof agent !== "string") return false
  return BUILDER_SET.has(agent.trim())
}

type TrackedSubagentStatus =
  | "running"
  | "waiting"
  | "idle"
  | "completed"
  | "failed"
  | "stalled"
  | "stop-requested"
  | "cancelled"
  | "stop-unresponsive"
  | "superseded"

type TrackedSubagent = {
  childSessionID: string
  parentSessionID: string
  runPath?: string
  agent: string
  description: string
  dispatchedAt: number
  lastActivityAt: number
  status: TrackedSubagentStatus
  idleNudges: number
  totalIdleNudges: number
  stalled: boolean
  noopStreak: number
  noProgressTurns: number
  progressEpoch: number
  lastTurnMessageId?: string
  hadArtifactWrite: boolean
  hadCodeOrFileEdit: boolean
  reportedPeerSend: boolean
  stopRequestedAt?: number
  supersededBy?: string
}

type PendingDispatch = {
  parentSessionID: string
  callerAgent: string
  targetAgent: string
  description: string
  startedAt: number
}

type SubagentHookDeps = {
  runForSession: (ctx: any, root: string, sessionID: string | undefined) => string | undefined | Promise<string | undefined>
  isActiveRun?: (runPath: string) => boolean
}

/**
 * Live subagent states, keyed by child session id. Exported so `index.ts` can
 * hand it to `teamwork_run({ action: "status" })`; `registerSubagentAndIdleHooks`
 * below writes into this same instance.
 */
export const trackedSubagents: Map<string, TrackedSubagent> = new Map()

/**
 * Sessions stopped or superseded by a run coordinator. Checked by
 * `permissions.ts` to hard-deny edits/shell/webfetch/subagent calls.
 */
export const fencedSessions: Map<string, FencedSessionInfo> = new Map()

export function fenceSession(sessionID: string, info: FencedSessionInfo): void {
  if (!sessionID) return
  if (fencedSessions.has(sessionID)) fencedSessions.delete(sessionID)
  fencedSessions.set(sessionID, info)
  if (fencedSessions.size <= MAX_FENCED_SESSIONS) return
  // Evict only terminal sessions so active fenced sessions never lose their fence.
  for (const key of fencedSessions.keys()) {
    if (fencedSessions.size <= MAX_FENCED_SESSIONS) break
    const t = trackedSubagents.get(key)
    if (!t || t.status === "cancelled" || t.status === "completed" || t.status === "failed") {
      fencedSessions.delete(key)
    }
  }
}

export function isSessionFenced(sessionID: string): FencedSessionInfo | undefined {
  if (!sessionID) return undefined
  return fencedSessions.get(sessionID)
}

/**
 * `lstat` a candidate run file: `true` only for a regular file reached without
 * following a symlink. A missing path (`ENOENT`) is simply absent; any other
 * filesystem error also counts as absent (fail-closed: never nudge on doubt).
 */
function isRegularNonSymlinkFile(candidate: string): boolean {
  let stat: ReturnType<typeof lstatSync> | undefined
  try {
    stat = lstatSync(candidate)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false
    return false
  }
  if (!stat) return false
  return !stat.isSymbolicLink() && stat.isFile()
}

/** True when `.meta.json` marks the run finished (`status: done/closed`). */
function metaMarksRunClosed(runPath: string): boolean {
  const metaPath = join(runPath, ".meta.json")
  const res = readRegularBounded(metaPath, 64 * 1024)
  if (res.status !== "ok") return false
  try {
    const parsed = JSON.parse(res.text)
    const status = typeof parsed?.status === "string" ? parsed.status.trim().toLowerCase() : ""
    return status === "done" || status === "closed"
  } catch {
    return false
  }
}

/**
 * 1.0.0 active-run check: the directory holds `ORIGINAL_REQUEST.md` or
 * `.meta.json` as a regular non-symlink file, and `.meta.json` does not mark
 * the run `done`/`closed`.
 */
export function isActiveRunDir(runPath: string): boolean {
  if (typeof runPath !== "string" || !runPath) return false
  if (metaMarksRunClosed(runPath)) return false
  return (
    isRegularNonSymlinkFile(join(runPath, "ORIGINAL_REQUEST.md")) ||
    isRegularNonSymlinkFile(join(runPath, ".meta.json"))
  )
}

/**
 * True only for real builder progress: a completed tool call that does work or
 * reports back. `subagent` dispatch bookkeeping never counts (it would mask a
 * stalled parent that merely spawned a child), read-only/lifecycle
 * `teamwork_*` queries never count, and `teamwork_peer` counts only for
 * `action: "send"` (the 1.0.0 report-back channel).
 */
function isRealToolProgress(event: any): boolean {
  if (event?.status !== "completed") return false
  const tool = typeof event.tool === "string" ? event.tool : ""
  if (!tool || tool === "subagent") return false
  if (tool === "teamwork_peer") {
    const action = typeof event.input?.action === "string" ? event.input.action.trim() : ""
    return action === "send"
  }
  if (tool === "teamwork_run" || tool === "teamwork_cost" || tool === "teamwork_worktree") return false
  return true
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function extractChildSessionID(event: any): string | undefined {
  const fromMeta = event?.result?.metadata?.sessionID
  if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim()
  const fromOutput = event?.result?.output?.sessionID
  if (typeof fromOutput === "string" && fromOutput.trim()) return fromOutput.trim()
  return undefined
}

function isNoopShellEvent(event: any): boolean {
  const tool = typeof event?.tool === "string" ? event.tool : ""
  if (tool !== "shell" && tool !== "bash") return false
  const cmd = typeof event?.input?.command === "string" ? event.input.command : ""
  return isNoopCommandText(cmd)
}

function handleFencedActivity(sessionID: string, tracked: TrackedSubagent | undefined, ctx: any): void {
  if (tracked) {
    tracked.status = "stop-unresponsive"
    tracked.stalled = true
    tracked.idleNudges = MAX_IDLE_NUDGES
  }
  if (typeof ctx?.session?.interrupt === "function") {
    Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {})
  }
}

function tripDeadlockGuard(
  sessionID: string,
  tracked: TrackedSubagent,
  ctx: any,
  reason: string,
): void {
  const epoch = tracked.progressEpoch
  tracked.stalled = true
  tracked.status = "stalled"
  tracked.idleNudges = MAX_IDLE_NUDGES
  console.warn(`[opencode-teamwork] session ${sessionID} (${tracked.agent}) stalled: ${reason}`)
  if (typeof ctx?.session?.interrupt === "function" && tracked.progressEpoch === epoch) {
    Promise.resolve(ctx.session.interrupt({ sessionID })).catch((err) => {
      console.warn(
        `[opencode-teamwork] interrupt failed for stalled session ${sessionID}: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }
}

function advanceNoProgressTurn(
  sessionID: string,
  tracked: TrackedSubagent,
  ctx: any,
  event: any,
): void {
  const msgId = typeof event?.messageID === "string" && event.messageID ? event.messageID : undefined
  if (msgId && tracked.lastTurnMessageId === msgId) return
  if (msgId) tracked.lastTurnMessageId = msgId
  tracked.noProgressTurns += 1
  if (tracked.noProgressTurns >= MAX_NO_PROGRESS_TURNS) {
    tripDeadlockGuard(sessionID, tracked, ctx, `noProgressTurns=${tracked.noProgressTurns}`)
  }
}

function handleNoopActivity(sessionID: string, tracked: TrackedSubagent | undefined, ctx: any, event: any): void {
  if (!tracked) return
  tracked.noopStreak += 1
  if (tracked.noopStreak >= MAX_NOOP_STREAK) {
    tripDeadlockGuard(sessionID, tracked, ctx, `noopStreak=${tracked.noopStreak}`)
    return
  }
  advanceNoProgressTurn(sessionID, tracked, ctx, event)
}

function isSuccessfulPeerSend(event: any): boolean {
  if (event?.input?.action !== "send") return false
  const out = typeof event?.result?.content === "string" ? event.result.content.trim() : ""
  return !out.startsWith("Error:") && !out.startsWith("refused:")
}

function isArtifactModifyingTool(tool: string, event: any): boolean {
  if (tool === "edit" || tool === "write") return true
  if (tool === "teamwork_peer") return isSuccessfulPeerSend(event)
  return tool === "shell" || tool === "bash"
}

function markParentArtifactWrite(parentSessionID: string | undefined): void {
  let current = parentSessionID
  for (let depth = 0; depth < 8 && current; depth += 1) {
    const parent = trackedSubagents.get(current)
    if (!parent) break
    parent.hadArtifactWrite = true
    current = parent.parentSessionID
  }
}

function updateProgressCounters(tracked: TrackedSubagent, tool: string, realProgress: boolean, peerSend: boolean): void {
  if (realProgress) {
    tracked.noopStreak = 0
    // Only reset idleNudges on actual file edits or peer completion reports,
    // not on read-only checks or shell verification commands.
    if (tool === "edit" || tool === "write" || peerSend) {
      tracked.idleNudges = 0
    }
  }
  if (tool === "edit" || tool === "write") {
    tracked.hadCodeOrFileEdit = true
    tracked.reportedPeerSend = false
  }
  if (peerSend) tracked.reportedPeerSend = true
}

function recordToolProgress(event: any, sessionID: string, ctx?: any): void {
  if (!sessionID) return
  const tracked = trackedSubagents.get(sessionID)
  if (tracked) tracked.lastActivityAt = Date.now()

  if (isSessionFenced(sessionID)) {
    handleFencedActivity(sessionID, tracked, ctx)
    return
  }
  if (isNoopShellEvent(event)) {
    handleNoopActivity(sessionID, tracked, ctx, event)
    return
  }
  if (!tracked || event?.status !== "completed") return

  const realProgress = isRealToolProgress(event)
  const tool = typeof event.tool === "string" ? event.tool : ""
  const peerSend = tool === "teamwork_peer" && isSuccessfulPeerSend(event)
  updateProgressCounters(tracked, tool, realProgress, peerSend)

  if (realProgress && isArtifactModifyingTool(tool, event)) {
    tracked.stalled = false
    tracked.noProgressTurns = 0
    tracked.progressEpoch += 1
    if (tracked.status === "idle" || tracked.status === "stalled" || tracked.status === "waiting") {
      tracked.status = "running"
    }
    tracked.hadArtifactWrite = true
    markParentArtifactWrite(tracked.parentSessionID)
    return
  }

  advanceNoProgressTurn(sessionID, tracked, ctx, event)
}

function upsertTrackedSubagent(info: {
  childSessionID: string
  parentSessionID: string
  runPath?: string
  agent: string
  description: string
  dispatchedAt: number
  status?: TrackedSubagentStatus
}): void {
  const existing = trackedSubagents.get(info.childSessionID)
  if (existing) {
    existing.agent = info.agent
    existing.parentSessionID = info.parentSessionID
    existing.runPath = info.runPath ?? existing.runPath
    existing.description = info.description || existing.description
    existing.dispatchedAt = info.dispatchedAt
    existing.lastActivityAt = info.dispatchedAt
    existing.status = info.status ?? "running"
    existing.idleNudges = 0
    existing.stalled = false
    existing.noopStreak = 0
    existing.noProgressTurns = 0
    existing.progressEpoch += 1
    existing.lastTurnMessageId = undefined
    existing.hadCodeOrFileEdit = false
    existing.reportedPeerSend = false
    return
  }
  setBounded(
    trackedSubagents,
    info.childSessionID,
    {
      childSessionID: info.childSessionID,
      parentSessionID: info.parentSessionID,
      runPath: info.runPath,
      agent: info.agent,
      description: info.description,
      dispatchedAt: info.dispatchedAt,
      lastActivityAt: info.dispatchedAt,
      status: info.status ?? "running",
      idleNudges: 0,
      totalIdleNudges: 0,
      stalled: false,
      noopStreak: 0,
      noProgressTurns: 0,
      progressEpoch: 0,
      hadArtifactWrite: false,
      hadCodeOrFileEdit: false,
      reportedPeerSend: false,
    },
    MAX_TRACKED_SESSIONS,
  )
}

async function resolveTeamAgent(ctx: any, sessionID: string, tracked?: TrackedSubagent): Promise<string | undefined> {
  let agent = tracked?.agent
  if (!agent && typeof ctx?.session?.get === "function") {
    try {
      const info = await ctx.session.get({ sessionID })
      if (typeof info?.agent === "string") agent = info.agent
    } catch {}
  }
  return agent?.startsWith("team/") ? agent : undefined
}

async function resolveActiveRunPath(
  ctx: any,
  root: string,
  sessionID: string,
  tracked: TrackedSubagent | undefined,
  deps: SubagentHookDeps,
  isActiveRun: (runPath: string) => boolean,
): Promise<string | undefined> {
  let runPath = tracked?.runPath
  if (!runPath) {
    try {
      runPath = await deps.runForSession(ctx, root, sessionID)
    } catch {}
  }
  if (!runPath) return undefined
  if (!isActiveRun(runPath)) return undefined
  return runPath
}

async function handleTrackedChildIdle(
  ctx: any,
  sessionID: string,
  tracked: TrackedSubagent,
): Promise<void> {
  if (isSessionFenced(sessionID) || tracked.status === "cancelled" || tracked.status === "superseded") {
    return
  }
  if (tracked.hadCodeOrFileEdit && tracked.reportedPeerSend) {
    tracked.status = "idle"
    return
  }
  if (tracked.idleNudges >= MAX_IDLE_NUDGES || tracked.totalIdleNudges >= MAX_TOTAL_IDLE_NUDGES) {
    tracked.stalled = true
    tracked.status = "stalled"
    return
  }
  tracked.idleNudges += 1
  tracked.totalIdleNudges += 1
  try {
    await ctx.session.synthetic({
      sessionID,
      text:
        `[teamwork idle-guard ${tracked.idleNudges}/${MAX_IDLE_NUDGES}] ` +
        `If you still have edits, commands, or verification steps to perform, execute them now in this turn ` +
        `(do not emit a narration-only reply without a tool call). ` +
        `If your task is already finished or blocked, report your concise completion summary (files changed, check results, caveats) and finish.`,
    })
  } catch {
    // Fail-open: never crash session idle handling.
  }
}

/**
 * Registers OpenCode V2.4.x `subagent` tool hooks (`execute.before` /
 * `execute.after`) and the `experimental.idle` anti-pause guardrail.
 *
 * Scoped strictly to `team/*` agents during an active 1.0.0 Teamwork run so
 * normal `build`/`plan` sessions are completely untouched. The idle guard
 * nudges ONLY the `IDLE_ELIGIBLE_ROLES` allowlist; coordinators
 * (`team/sentinel`, `team/*-orchestrator`, `team/optimizer`) and read-only
 * roles are never nudged.
 */
async function handleSubagentDispatchAfter(
  event: any,
  sessionID: string,
  pendingDispatches: Map<string, PendingDispatch>,
  ctx: any,
  root: string,
  deps: SubagentHookDeps,
): Promise<void> {
  if (event?.tool !== "subagent") return
  const callId = typeof event?.id === "string" ? event.id : undefined
  const pending = callId ? pendingDispatches.get(callId) : undefined
  if (callId) pendingDispatches.delete(callId)

  const childSessionID = extractChildSessionID(event)
  if (!childSessionID) return

  const inputAgent = typeof event?.input?.agent === "string" ? event.input.agent.trim() : ""
  const targetAgent = pending?.targetAgent || inputAgent
  if (!targetAgent.startsWith("team/")) return

  const parentSessionID = pending?.parentSessionID || sessionID
  let runPath = trackedSubagents.get(parentSessionID)?.runPath
  if (!runPath) {
    try {
      runPath = await deps.runForSession(ctx, root, parentSessionID)
    } catch {}
  }

  upsertTrackedSubagent({
    childSessionID,
    parentSessionID,
    runPath,
    agent: targetAgent,
    description: pending?.description ?? "",
    dispatchedAt: pending?.startedAt ?? Date.now(),
    status: event?.status === "completed" ? "running" : "failed",
  })
}

const MUTATING_TEAMWORK_ACTIONS: Record<string, ReadonlySet<string>> = {
  teamwork_run: new Set(["init", "followUp", "stop"]),
  teamwork_peer: new Set(["register", "send"]),
  teamwork_worktree: new Set(["setup", "merge", "cleanup"]),
}

function isMutatingToolCall(tool: string, input: any): boolean {
  if (tool === "edit" || tool === "write" || tool === "shell" || tool === "bash" || tool === "webfetch" || tool === "subagent") {
    return true
  }
  const allowed = MUTATING_TEAMWORK_ACTIONS[tool]
  if (!allowed) return false
  const action = typeof input?.action === "string" ? input.action.trim() : ""
  return allowed.has(action)
}

function enforceFencedSession(callerSessionID: string, event: any, ctx: any): void {
  if (!callerSessionID || !isSessionFenced(callerSessionID)) return
  const tracked = trackedSubagents.get(callerSessionID)
  if (tracked) {
    tracked.status = "stop-unresponsive"
    tracked.lastActivityAt = Date.now()
  }
  if (typeof ctx?.session?.interrupt === "function") {
    Promise.resolve(ctx.session.interrupt({ sessionID: callerSessionID })).catch(() => {})
  }
  const toolName = typeof event?.tool === "string" ? event.tool : ""
  if (isMutatingToolCall(toolName, event?.input)) {
    throw new Error(`teamwork: session ${callerSessionID} is fenced; mutating tool "${toolName}" refused.`)
  }
}

function handleBeforeExecuteHook(event: any, pendingDispatches: Map<string, PendingDispatch>, ctx: any): void {
  const parentSessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
  enforceFencedSession(parentSessionID, event, ctx)
  if (event?.tool !== "subagent") return
  const input = event?.input
  if (!input || typeof input !== "object") return
  const targetAgent = typeof input.agent === "string" ? input.agent.trim() : ""
  const callerAgent = typeof event?.agent === "string" ? event.agent.trim() : ""
  const callId = typeof event?.id === "string" ? event.id : undefined

  if (callerAgent === "team/sentinel" && targetAgent === "general") {
    console.warn(
      "[opencode-teamwork] team/sentinel dispatched subagent with agent=\"general\"; " +
        "prefer an explicit team/* agent (e.g. team/implementer, team/test-writer) so role permissions and prompts load.",
    )
  }

  if (callId && parentSessionID && targetAgent) {
    setBounded(
      pendingDispatches,
      callId,
      {
        parentSessionID,
        callerAgent,
        targetAgent,
        description: typeof input.description === "string" ? input.description : "",
        startedAt: Date.now(),
      },
      MAX_PENDING_DISPATCHES,
    )
  }
}

function hasActiveTrackedChildren(parentSessionID: string): boolean {
  for (const entry of trackedSubagents.values()) {
    if (entry.parentSessionID !== parentSessionID) continue
    if (entry.status === "running" || entry.status === "waiting") return true
  }
  return false
}

function updateTrackedStatusOnIdle(tracked: TrackedSubagent | undefined, hasBackground: boolean): void {
  if (!tracked) return
  tracked.lastActivityAt = Date.now()
  const st = tracked.status
  if (st !== "running" && st !== "stop-requested" && st !== "waiting" && st !== "idle") return
  if (tracked.stopRequestedAt) {
    tracked.status = "cancelled"
    return
  }
  tracked.status = hasBackground ? "waiting" : "idle"
}

async function handleIdleHook(
  event: any,
  ctx: any,
  root: string,
  deps: SubagentHookDeps,
  isActiveRun: (dir: string) => boolean,
): Promise<void> {
  const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
  if (!sessionID) return

  const tracked = trackedSubagents.get(sessionID)
  const agent = await resolveTeamAgent(ctx, sessionID, tracked)
  const hasHostBackground = Array.isArray(event?.background) && event.background.length > 0
  const hasBackground = hasHostBackground || (!isIdleEligibleRole(agent) && hasActiveTrackedChildren(sessionID))

  // Update tracked status before returning for background work so parents
  // awaiting live children are marked "waiting" rather than "idle"/"running".
  updateTrackedStatusOnIdle(tracked, hasBackground)
  if (hasBackground) return

  if (!isIdleEligibleRole(agent)) return

  const runPath = await resolveActiveRunPath(ctx, root, sessionID, tracked, deps, isActiveRun)
  if (!runPath || !tracked) return

  await handleTrackedChildIdle(ctx, sessionID, tracked)
}


export async function registerSubagentAndIdleHooks(
  ctx: any,
  root: string,
  deps: SubagentHookDeps,
): Promise<{
  trackedSubagents: Map<string, TrackedSubagent>
}> {
  const pendingDispatches = new Map<string, PendingDispatch>()

  const isActiveRun = deps.isActiveRun ?? isActiveRunDir

  if (typeof ctx?.tool?.hook === "function") {
    await ctx.tool.hook("execute.before", (event: any) => handleBeforeExecuteHook(event, pendingDispatches, ctx))
    await ctx.tool.hook("execute.after", async (event: any) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
      recordToolProgress(event, sessionID, ctx)
      await handleSubagentDispatchAfter(event, sessionID, pendingDispatches, ctx, root, deps)
    })
  }

  // Anti-pause guardrail using OpenCode V2.4.x `experimental.idle`.
  // Feature-detected so hosts without `experimental.idle` or `session.synthetic`
  // continue loading cleanly.
  if (typeof ctx?.session?.hook === "function" && typeof ctx?.session?.synthetic === "function") {
    await ctx.session.hook("experimental.idle", (event: any) =>
      handleIdleHook(event, ctx, root, deps, isActiveRun),
    )
  }

  return { trackedSubagents }
}
