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
import { createRun, listRuns, resolveRun } from "../run-store.ts"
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
}

/** Minimal tracker the status action consumes. */
type SubagentTracker = {
  snapshot: () => TrackedSubagentState[]
}

type RunToolDeps = {
  root: string
  /** Injected tracker, or the Map exported by `subagent-hooks.ts` (M5). */
  tracker?: SubagentTracker | Map<string, Record<string, unknown>>
}

type RunMeta = {
  runId?: string
  rootSessionId?: string | null
  budgetUsd?: number
  createdAt?: string
  updatedAt?: string
}

const RUN_ACTIONS = ["init", "info", "status", "list"]
/** ORIGINAL_REQUEST.md is bounded; refuse an oversized request before writing. */
const MAX_REQUEST = 20_000

/** Run id -> root OpenCode session id bound in this process. */
const boundRootSessions = new Map<string, string | null>()

/** Process-wide tracker for callers that cannot pass one at registration. */
let registeredTracker: SubagentTracker | undefined

/** Register (or clear) the subagent tracker used by `teamwork_run status`. */
export function setSubagentTracker(tracker: SubagentTracker | Map<string, Record<string, unknown>> | undefined): void {
  registeredTracker = tracker ? normalizeTracker(tracker) : undefined
}

function normalizeTracker(source: SubagentTracker | Map<string, Record<string, unknown>>): SubagentTracker {
  if (source instanceof Map) {
    return {
      snapshot: () =>
        [...source.entries()].map(([key, value]) => {
          const record = value && typeof value === "object" ? value : {}
          const child = typeof record.childSessionID === "string" ? record.childSessionID : undefined
          const session = typeof record.sessionId === "string" ? record.sessionId : undefined
          return {
            id: child || session || key,
            ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
            ...(typeof record.status === "string" ? { status: record.status } : {}),
            ...(child ? { sessionId: child } : {}),
            ...(typeof record.parentSessionID === "string" ? { parentSessionId: record.parentSessionID } : {}),
            ...(typeof record.runId === "string" ? { runId: record.runId } : {}),
            ...(typeof record.runPath === "string" ? { runPath: record.runPath } : {}),
            ...(typeof record.dispatchedAt === "number" ? { updatedAt: new Date(record.dispatchedAt).toISOString() } : {}),
            ...(typeof record.stalled === "boolean" ? { status: record.stalled ? "stalled" : "active" } : {}),
            ...(typeof record.handoffRecorded === "boolean" && record.handoffRecorded ? { status: "handoff" } : {}),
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

function writeMeta(runDir: string, runId: string, rootSessionId: string | null, createdAt?: string): void {
  const now = new Date().toISOString()
  const meta: RunMeta = {
    runId,
    rootSessionId,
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

function formatTracked(entries: TrackedSubagentState[]): string {
  if (entries.length === 0) return "Tracked subagents: none."
  const lines = entries.map((entry) => {
    const agent = entry.agent ? clean(entry.agent, 64) : "unknown-agent"
    const status = entry.status ? clean(entry.status, 32) : "unknown"
    const session = entry.sessionId ? clean(entry.sessionId, 64) : entry.id
    const when = entry.updatedAt ? ` @ ${clean(entry.updatedAt, 32)}` : ""
    return `  - ${clean(entry.id, 64)} [${agent}] ${status}: ${session}${when}`
  })
  return `Tracked subagents (${entries.length}):\n${lines.join("\n")}`
}

function pathsLine(paths: { request: string; spec: string; peers: string; gateResult: string }): string {
  return [
    `  request: ${paths.request}`,
    `  spec: ${paths.spec}`,
    `  peers: ${paths.peers}`,
    `  gateResult: ${paths.gateResult}`,
  ].join("\n")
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
      "Manage a Teamwork run's XDG directory: init (create ORIGINAL_REQUEST.md and bind the root session), info (paths + metadata), status (paths + live tracked subagents), list (runs newest-first).",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: RUN_ACTIONS, description: "init | info | status | list" },
        runId: { type: "string", description: "Run id returned by init (required for info/status)." },
        request: { type: "string", maxLength: MAX_REQUEST, description: "Verbatim request text (required for init)." },
      },
      required: ["action"],
      additionalProperties: false,
    }),
    execute: (input: any, context: any) => {
      const action = clean(input?.action, 16)
      if (!RUN_ACTIONS.includes(action)) {
        return { content: `Error: unknown action "${action}". Allowed: ${RUN_ACTIONS.join(" | ")}` }
      }

      if (action === "init") {
        const request = typeof input?.request === "string" ? input.request : ""
        if (!request.trim()) return { content: "Error: request is required for action init." }
        if ([...request].length > MAX_REQUEST) {
          return { content: `Error: request exceeds ${MAX_REQUEST} characters.` }
        }
        const sessionId = typeof context?.sessionID === "string" && context.sessionID.trim() ? context.sessionID : undefined
        try {
          const ref = createRun(deps.root, request, sessionId)
          // Always bind the root session (even when absent) so `.meta.json` is
          // the single source of truth for a later `status`/`cost` call.
          const existing = readMeta(ref.runDir)
          const rootSessionId = sessionId ?? existing?.rootSessionId ?? null
          writeMeta(ref.runDir, ref.runId, rootSessionId, existing?.createdAt)
          boundRootSessions.set(ref.runId, rootSessionId)
          return {
            content:
              `Initialized run ${ref.runId} at ${ref.runDir}\n` +
              `Root session: ${rootSessionId ?? "(none)"}\n` +
              `Paths:\n${pathsLine(ref.paths)}`,
          }
        } catch (err: any) {
          return { content: `Error: could not initialize run: ${clean(err?.message, 200)}` }
        }
      }

      if (action === "list") {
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

      // status
      const tracked = activeTracker(deps)
        .snapshot()
        .filter((entry) => byRun(entry, ref.runId))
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
