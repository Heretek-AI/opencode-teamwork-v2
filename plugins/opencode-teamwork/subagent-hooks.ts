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
// (`BUILDER_IDLE_ROLES`). This module deliberately does NOT import the deleted
// v0.x `handoff.ts`.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { clean } from "./text-utils.ts"

/**
 * Maximum number of synthetic continuations admitted per session before letting
 * the session go idle. Resets whenever the session completes a real tool call.
 */
export const MAX_IDLE_NUDGES = 2

/**
 * The ONLY roles the idle guard may nudge. Explicit local allowlist: every
 * other `team/*` role (read-only leaves, interviewers, `team/sentinel`,
 * `team/*-orchestrator`, `team/optimizer`) is exempt by default.
 */
export const BUILDER_IDLE_ROLES: readonly string[] = Object.freeze([
  "team/implementer",
  "team/test-writer",
  "team/optimizer-worker",
  "team/proof-worker",
])

const BUILDER_SET = new Set<string>(BUILDER_IDLE_ROLES)

const MAX_TRACKED_SESSIONS = 256
const MAX_PENDING_DISPATCHES = 128

const ACTIVE_PHASES = new Set([
  "LOAD_SPEC",
  "WORKTREE_INIT",
  "DAG_BUILD",
  "DISPATCH",
  "SECURITY_AUDIT",
  "FINAL_VERIFICATION",
  "MERGE",
])

/** True only for the four builder/tester roles the idle guard may nudge. */
export function isIdleEligibleRole(agent: unknown): boolean {
  if (typeof agent !== "string") return false
  return BUILDER_SET.has(agent.trim())
}

type TrackedSubagent = {
  childSessionID: string
  parentSessionID: string
  runPath?: string
  agent: string
  description: string
  dispatchedAt: number
  handoffRecorded: boolean
  idleNudges: number
  stalled: boolean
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
  readRunPhase?: (runPath: string) => string | undefined
  hasRecentHandoff?: (runPath: string, agent: string, sinceMs: number, childSessionID?: string) => boolean
}

/**
 * Live subagent states, keyed by child session id. Exported so `index.ts` can
 * hand it to `teamwork_run({ action: "status" })`; `registerSubagentAndIdleHooks`
 * below writes into this same instance.
 */
export const trackedSubagents: Map<string, TrackedSubagent> = new Map()

function defaultReadRunPhase(runPath: string): string | undefined {
  try {
    const p = join(runPath, "state.json")
    if (!existsSync(p)) return undefined
    const parsed = JSON.parse(readFileSync(p, "utf8"))
    return typeof parsed?.phase === "string" ? parsed.phase : undefined
  } catch {
    return undefined
  }
}

function parseEntryTimestamp(rawTs: unknown): number {
  if (typeof rawTs === "string") return Date.parse(rawTs)
  if (typeof rawTs === "number") return rawTs
  return Number.NaN
}

function readHandoffEntries(runPath: string): any[] {
  const p = join(runPath, "handoffs", "index.json")
  if (!existsSync(p)) return []
  const parsed = JSON.parse(readFileSync(p, "utf8"))
  if (Array.isArray(parsed?.entries)) return parsed.entries
  if (Array.isArray(parsed?.handoffs)) return parsed.handoffs
  return []
}

function entryMatchesChild(entry: any, agent: string, normalizedChildId: string): boolean {
  if (entry?.agent !== agent) return false
  if (!normalizedChildId) return true
  const rawId = entry.agentSessionId
  const entrySessionId = typeof rawId === "string" ? clean(rawId, 64).trim() : ""
  return entrySessionId === normalizedChildId
}

function defaultHasRecentHandoff(
  runPath: string,
  agent: string,
  sinceMs: number,
  childSessionID?: string,
): boolean {
  try {
    const entries = readHandoffEntries(runPath)
    const normalizedChildId = childSessionID ? clean(childSessionID, 64).trim() : ""
    for (const entry of entries) {
      if (!entryMatchesChild(entry, agent, normalizedChildId)) continue
      const rawTs = entry.generatedAt ?? entry.recordedAt ?? entry.createdAt ?? entry.timestamp
      const ts = parseEntryTimestamp(rawTs)
      // Allow a small clock/ordering slack (5s) in case of coarse timestamps;
      // entries without a parseable timestamp are treated conservatively as recorded.
      if (!Number.isFinite(ts) || ts >= sinceMs - 5_000) return true
    }
    return false
  } catch {
    return false
  }
}

function extractResultText(result: any): string {
  const content = result?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("")
}

function isHandoffRecordedResult(result: any): boolean {
  return extractResultText(result).trim().startsWith("Handoff recorded:")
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

/** True when the completed handoff tool call was actually persisted. */
function persistedHandoff(
  event: any,
  tracked: TrackedSubagent,
  sessionID: string,
  hasRecentHandoff: NonNullable<SubagentHookDeps["hasRecentHandoff"]>,
): boolean {
  if (event.tool !== "teamwork_handoff") return false
  if (!isHandoffRecordedResult(event?.result)) return false
  if (!tracked.runPath) return true
  return hasRecentHandoff(tracked.runPath, tracked.agent, tracked.dispatchedAt, sessionID)
}

function recordToolProgress(
  event: any,
  sessionID: string,
  hasRecentHandoff: NonNullable<SubagentHookDeps["hasRecentHandoff"]>,
): void {
  if (!sessionID || event?.status !== "completed") return
  const tracked = trackedSubagents.get(sessionID)
  if (tracked) {
    tracked.idleNudges = 0
    tracked.stalled = false
    if (persistedHandoff(event, tracked, sessionID, hasRecentHandoff)) tracked.handoffRecorded = true
  }
}

function upsertTrackedSubagent(info: {
  childSessionID: string
  parentSessionID: string
  runPath?: string
  agent: string
  description: string
  dispatchedAt: number
}): void {
  const existing = trackedSubagents.get(info.childSessionID)
  if (existing) {
    existing.agent = info.agent
    existing.parentSessionID = info.parentSessionID
    existing.runPath = info.runPath ?? existing.runPath
    existing.description = info.description || existing.description
    existing.dispatchedAt = info.dispatchedAt
    existing.handoffRecorded = false
    existing.idleNudges = 0
    existing.stalled = false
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
      handoffRecorded: false,
      idleNudges: 0,
      stalled: false,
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
  readRunPhase: (runPath: string) => string | undefined,
): Promise<string | undefined> {
  let runPath = tracked?.runPath
  if (!runPath) {
    try {
      runPath = await deps.runForSession(ctx, root, sessionID)
    } catch {}
  }
  if (!runPath) return undefined
  const phase = readRunPhase(runPath)
  if (!phase || !ACTIVE_PHASES.has(phase.toUpperCase())) return undefined
  return runPath
}

async function handleTrackedChildIdle(
  ctx: any,
  sessionID: string,
  runPath: string,
  tracked: TrackedSubagent,
  hasRecentHandoff: NonNullable<SubagentHookDeps["hasRecentHandoff"]>,
): Promise<void> {
  if (tracked.handoffRecorded || hasRecentHandoff(runPath, tracked.agent, tracked.dispatchedAt, sessionID)) {
    tracked.handoffRecorded = true
    tracked.stalled = false
    return
  }
  if (tracked.idleNudges >= MAX_IDLE_NUDGES) {
    tracked.stalled = true
    return
  }
  tracked.idleNudges += 1
  try {
    await ctx.session.synthetic({
      sessionID,
      text:
        `[teamwork idle-guard ${tracked.idleNudges}/${MAX_IDLE_NUDGES}] ` +
        `You stopped without reporting back to the run coordinator. If you still have edits, commands, or verification ` +
        `steps to perform, execute them now in this turn (do not emit a narration-only reply without a tool call). ` +
        `If your task is finished or blocked, report your evidence and caveats to the coordinator before finishing.`,
    })
  } catch {
    // Fail-open: never crash session idle handling.
  }
}

/**
 * Registers OpenCode V2.4.x `subagent` tool hooks (`execute.before` /
 * `execute.after`) and the `experimental.idle` anti-pause guardrail.
 *
 * Scoped strictly to `team/*` agents during an active Teamwork run so normal
 * `build`/`plan` sessions are completely untouched. The idle guard nudges
 * ONLY the `BUILDER_IDLE_ROLES` allowlist; coordinators (`team/sentinel`,
 * `team/*-orchestrator`, `team/optimizer`) and read-only roles are never
 * nudged.
 */
export async function registerSubagentAndIdleHooks(
  ctx: any,
  root: string,
  deps: SubagentHookDeps,
): Promise<{
  trackedSubagents: Map<string, TrackedSubagent>
}> {
  const pendingDispatches = new Map<string, PendingDispatch>()

  const readRunPhase = deps.readRunPhase ?? defaultReadRunPhase
  const hasRecentHandoff = deps.hasRecentHandoff ?? defaultHasRecentHandoff

  if (typeof ctx?.tool?.hook === "function") {
    await ctx.tool.hook("execute.before", (event: any) => {
      if (event?.tool !== "subagent") return
      const input = event?.input
      if (!input || typeof input !== "object") return
      const targetAgent = typeof input.agent === "string" ? input.agent.trim() : ""
      const callerAgent = typeof event?.agent === "string" ? event.agent.trim() : ""
      const callId = typeof event?.id === "string" ? event.id : undefined
      const parentSessionID = typeof event?.sessionID === "string" ? event.sessionID : ""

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
    })

    await ctx.tool.hook("execute.after", async (event: any) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
      recordToolProgress(event, sessionID, hasRecentHandoff)

      if (event?.tool !== "subagent") return
      const callId = typeof event?.id === "string" ? event.id : undefined
      const pending = callId ? pendingDispatches.get(callId) : undefined
      if (callId) pendingDispatches.delete(callId)

      if (event?.status !== "completed") return
      const childSessionID = extractChildSessionID(event)
      if (!childSessionID) return

      const inputAgent = typeof event?.input?.agent === "string" ? event.input.agent.trim() : ""
      const targetAgent = pending?.targetAgent || inputAgent
      if (!targetAgent.startsWith("team/")) return

      const parentSessionID = pending?.parentSessionID || sessionID
      let runPath: string | undefined
      try {
        runPath = await deps.runForSession(ctx, root, parentSessionID)
      } catch {}

      upsertTrackedSubagent({
        childSessionID,
        parentSessionID,
        runPath,
        agent: targetAgent,
        description: pending?.description ?? "",
        dispatchedAt: pending?.startedAt ?? Date.now(),
      })
    })
  }

  // Anti-pause guardrail using OpenCode V2.4.x `experimental.idle`.
  // Feature-detected so hosts without `experimental.idle` or `session.synthetic`
  // continue loading cleanly.
  if (typeof ctx?.session?.hook === "function" && typeof ctx?.session?.synthetic === "function") {
    await ctx.session.hook("experimental.idle", async (event: any) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
      if (!sessionID) return
      if (Array.isArray(event?.background) && event.background.length > 0) return

      // Only builder/tester leaf roles are ever eligible. Coordinators
      // (team/sentinel, team/*-orchestrator, team/optimizer), read-only roles,
      // and interviewers fall through here and are never nudged.
      const tracked = trackedSubagents.get(sessionID)
      const agent = await resolveTeamAgent(ctx, sessionID, tracked)
      if (!isIdleEligibleRole(agent)) return

      const runPath = await resolveActiveRunPath(ctx, root, sessionID, tracked, deps, readRunPhase)
      if (!runPath) return

      if (tracked) {
        await handleTrackedChildIdle(ctx, sessionID, runPath, tracked, hasRecentHandoff)
      }
    })
  }

  return { trackedSubagents }
}
