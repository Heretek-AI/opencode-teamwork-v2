import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { clean } from "./text-utils.ts"

/**
 * Maximum number of synthetic continuations admitted per session before letting
 * the session go idle. Resets whenever the session completes a real tool call.
 */
export const MAX_IDLE_NUDGES = 2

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

const HANDOFF_EXEMPT_TEAM_AGENTS = new Set([
  "team/sentinel",
  "team/crafter",
])

export type TrackedSubagent = {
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

export type SubagentHookDeps = {
  runForSession: (ctx: any, root: string, sessionID: string | undefined) => Promise<string | undefined>
  readRunPhase?: (runPath: string) => string | undefined
  hasRecentHandoff?: (runPath: string, agent: string, sinceMs: number, childSessionID?: string) => boolean
}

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

function defaultHasRecentHandoff(
  runPath: string,
  agent: string,
  sinceMs: number,
  childSessionID?: string,
): boolean {
  try {
    const p = join(runPath, "handoffs", "index.json")
    if (!existsSync(p)) return false
    const parsed = JSON.parse(readFileSync(p, "utf8"))
    const entries = Array.isArray(parsed?.entries)
      ? parsed.entries
      : Array.isArray(parsed?.handoffs)
        ? parsed.handoffs
        : []
    const normalizedChildId = childSessionID ? clean(childSessionID, 64).trim() : ""
    for (const entry of entries) {
      if (!entry || entry.agent !== agent) continue
      if (normalizedChildId) {
        const entrySessionId = typeof entry.agentSessionId === "string" ? clean(entry.agentSessionId, 64).trim() : ""
        if (entrySessionId !== normalizedChildId) continue
      }
      const rawTs = entry.generatedAt ?? entry.recordedAt ?? entry.createdAt ?? entry.timestamp
      const ts =
        typeof rawTs === "string"
          ? Date.parse(rawTs)
          : typeof rawTs === "number"
            ? rawTs
            : Number.NaN
      // Allow a small clock/ordering slack (5s) in case of coarse timestamps.
      if (Number.isFinite(ts) && ts >= sinceMs - 5_000) return true
      // If no parseable timestamp is present, conservatively treat an existing
      // matching entry as recorded to avoid false-positive nudges.
      if (!Number.isFinite(ts)) return true
    }
    return false
  } catch {
    return false
  }
}

function extractResultText(result: any): string {
  if (!result) return ""
  if (typeof result.content === "string") return result.content
  if (Array.isArray(result.content)) {
    return result.content
      .map((part: any) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("")
  }
  return ""
}

function isHandoffRecordedResult(result: any): boolean {
  const text = extractResultText(result).trim()
  return text.startsWith("Handoff recorded:")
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

/**
 * Registers OpenCode V2.4.x `subagent` tool hooks (`execute.before` /
 * `execute.after`) and the `experimental.idle` anti-pause guardrail.
 *
 * Scoped strictly to `team/*` agents during an active Teamwork run so normal
 * `build`/`plan` sessions are completely untouched.
 */
export async function registerSubagentAndIdleHooks(
  ctx: any,
  root: string,
  deps: SubagentHookDeps,
): Promise<{
  trackedSubagents: Map<string, TrackedSubagent>
  sentinelIdleNudges: Map<string, number>
}> {
  const pendingDispatches = new Map<string, PendingDispatch>()
  const trackedSubagents = new Map<string, TrackedSubagent>()
  const sentinelIdleNudges = new Map<string, number>()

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
            "prefer an explicit team/* agent (e.g. team/worker, team/verifier, team/scout) so role permissions and prompts load.",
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

      // Any completed tool call on a tracked session represents real forward progress.
      if (sessionID && event?.status === "completed") {
        const tracked = trackedSubagents.get(sessionID)
        if (tracked) {
          tracked.idleNudges = 0
          tracked.stalled = false
          if (event.tool === "teamwork_handoff") {
            const persisted =
              isHandoffRecordedResult(event?.result) &&
              (!tracked.runPath || hasRecentHandoff(tracked.runPath, tracked.agent, tracked.dispatchedAt, sessionID))
            if (persisted) tracked.handoffRecorded = true
          }
        }
        if (sentinelIdleNudges.has(sessionID)) {
          sentinelIdleNudges.set(sessionID, 0)
        }
      }

      if (event?.tool !== "subagent") return
      const callId = typeof event?.id === "string" ? event.id : undefined
      const pending = callId ? pendingDispatches.get(callId) : undefined
      if (callId) pendingDispatches.delete(callId)

      if (event?.status !== "completed") return
      const childSessionID = extractChildSessionID(event)
      if (!childSessionID) return

      const targetAgent =
        pending?.targetAgent ||
        (typeof event?.input?.agent === "string" ? event.input.agent.trim() : "")
      if (!targetAgent.startsWith("team/")) return

      const parentSessionID = pending?.parentSessionID || sessionID
      let runPath: string | undefined
      try {
        runPath = await deps.runForSession(ctx, root, parentSessionID)
      } catch {}

      const existing = trackedSubagents.get(childSessionID)
      if (existing) {
        existing.agent = targetAgent
        existing.parentSessionID = parentSessionID
        existing.runPath = runPath ?? existing.runPath
        existing.description = pending?.description || existing.description
        existing.dispatchedAt = pending?.startedAt ?? Date.now()
        existing.handoffRecorded = false
        existing.idleNudges = 0
        existing.stalled = false
      } else {
        setBounded(
          trackedSubagents,
          childSessionID,
          {
            childSessionID,
            parentSessionID,
            runPath,
            agent: targetAgent,
            description: pending?.description ?? "",
            dispatchedAt: pending?.startedAt ?? Date.now(),
            handoffRecorded: false,
            idleNudges: 0,
            stalled: false,
          },
          MAX_TRACKED_SESSIONS,
        )
      }
    })
  }

  // Anti-pause guardrail using OpenCode V2.4.x `experimental.idle`.
  // Feature-detected so hosts without `experimental.idle` or `session.synthetic`
  // continue loading cleanly.
  if (typeof ctx?.session?.hook === "function" && typeof ctx?.session?.synthetic === "function") {
    await ctx.session.hook("experimental.idle", async (event: any) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
      if (!sessionID) return

      // Never nudge while background subagents/shells are still running; OpenCode's
      // native <background-result> delivery will wake this session automatically.
      if (Array.isArray(event?.background) && event.background.length > 0) return

      const tracked = trackedSubagents.get(sessionID)
      let agent = tracked?.agent
      if (!agent && typeof ctx?.session?.get === "function") {
        try {
          const info = await ctx.session.get({ sessionID })
          if (typeof info?.agent === "string") agent = info.agent
        } catch {}
      }
      if (!agent || !agent.startsWith("team/")) return

      let runPath = tracked?.runPath
      if (!runPath) {
        try {
          runPath = await deps.runForSession(ctx, root, sessionID)
        } catch {}
      }
      if (!runPath) return

      const phase = readRunPhase(runPath)
      if (!phase || !ACTIVE_PHASES.has(phase.toUpperCase())) return

      // Case 1: team/* child subagent trying to go idle without calling teamwork_handoff.
      if (tracked && !HANDOFF_EXEMPT_TEAM_AGENTS.has(agent)) {
        if (tracked.handoffRecorded || hasRecentHandoff(runPath, agent, tracked.dispatchedAt, sessionID)) {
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
              `You stopped without calling teamwork_handoff. If you still have edits, commands, or verification ` +
              `steps to perform, execute them now in this turn (do not emit a narration-only reply without a tool call). ` +
              `If your task is finished or blocked, call teamwork_handoff now with your evidence and caveats before finishing.`,
          })
        } catch {
          // Fail-open: never crash session idle handling.
        }
        return
      }

      // Case 2: team/sentinel going idle with 0 background jobs while a dispatched
      // team/* child subagent died without calling teamwork_handoff.
      if (agent === "team/sentinel") {
        const stalledChildren: TrackedSubagent[] = []
        for (const child of trackedSubagents.values()) {
          if (child.parentSessionID !== sessionID) continue
          if (child.handoffRecorded) continue
          if (child.runPath && hasRecentHandoff(child.runPath, child.agent, child.dispatchedAt, child.childSessionID)) {
            child.handoffRecorded = true
            child.stalled = false
            continue
          }
          if (child.stalled) stalledChildren.push(child)
        }
        if (stalledChildren.length === 0) return

        const nudges = sentinelIdleNudges.get(sessionID) ?? 0
        if (nudges >= MAX_IDLE_NUDGES) return
        setBounded(sentinelIdleNudges, sessionID, nudges + 1, MAX_TRACKED_SESSIONS)

        const summary = stalledChildren
          .map((c) => `${c.agent} (${c.childSessionID}${c.description ? `: ${c.description}` : ""})`)
          .join(", ")
        try {
          await ctx.session.synthetic({
            sessionID,
            text:
              `[teamwork idle-guard ${nudges + 1}/${MAX_IDLE_NUDGES}] ` +
              `No background subagents are running, and the following child subagent(s) stopped without calling ` +
              `teamwork_handoff: ${summary}. A <background-result state="completed"> means the child is IDLE, not still running. ` +
              `Call teamwork_status / teamwork_next now and resume or respawn any unfinished work instead of waiting.`,
          })
        } catch {
          // Fail-open: never crash session idle handling.
        }
      }
    })
  }

  return { trackedSubagents, sentinelIdleNudges }
}
