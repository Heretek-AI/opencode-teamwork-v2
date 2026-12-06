// tools/cost.ts — `teamwork_cost` (report | budget).
//
// Reads real spend from OpenCode's own session database instead of trusting a
// self-reported number. The database path is resolved exactly like the CLI:
// `OPENCODE_DB` wins, otherwise the channel-specific file
// (`opencode-<channel>.db`, or `opencode.db` for unscoped channels) is looked
// for under the XDG data roots. `OPENCODE_CHANNEL`/`ctx.app.channel` selects
// the channel; the filename `opencode.db` is never hardcoded as the only
// candidate.
//
// Aggregation runs a recursive `session_v2` query over the root session and
// every descendant, first with `node:sqlite`, then with the `sqlite3` CLI, then
// with a `ctx.session.get` single-session fallback. A manual `addUsd` amount is
// persisted in `<runDir>/costs.json` so a caller without database access still
// gets an honest, additive total.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { resolveTrustedExecutable } from "../../../lib/exec-path.mjs"
import { readRegularBounded } from "../../../lib/safe-read.mjs"
import { resolveRun } from "../run-store.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite } from "./util.ts"

const BUDGET_HALT_PCT = 80
const DEFAULT_BUDGET_USD = 20
/** Hard ceiling for a manual amount / total. Keeps JSON finite and honest. */
const MAX_USD = 1_000_000

/** Only ids matching this allowlist may reach a database query. */
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function validSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id)
}

function safeSessionIds(ids: unknown[]): string[] {
  const out: string[] = []
  for (const id of ids) if (validSessionId(id) && !out.includes(id)) out.push(id)
  return out
}

type TokenUsage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

type SessionUsageItem = {
  id: string
  parentId?: string
  agent?: string
  cost: number
  tokens: TokenUsage
}

type TreeUsageResult = {
  sessions: SessionUsageItem[]
  source: string
}

/** Coerce a database value to a finite, non-negative number (never `Infinity`/`NaN`). */
function finiteNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function normalizeTokens(tokens: any): TokenUsage {
  return {
    input: finiteNumber(tokens?.input),
    output: finiteNumber(tokens?.output),
    reasoning: finiteNumber(tokens?.reasoning),
    cache: { read: finiteNumber(tokens?.cache?.read), write: finiteNumber(tokens?.cache?.write) },
  }
}

/**
 * Collapse a session list to one row per id, preserving first-seen order.
 *
 * A recursive CTE anchored at every id in `rootIds` returns a shared
 * descendant once per anchor (root -> child -> grand with `[child, root]`
 * yields the grandchild twice). Summing those rows double-counts both cost and
 * tokens, so the union of the subtrees is materialized by id before any sum.
 */
function dedupeSessions(sessions: SessionUsageItem[]): SessionUsageItem[] {
  const seen = new Set<string>()
  const out: SessionUsageItem[] = []
  for (const session of sessions) {
    if (seen.has(session.id)) continue
    seen.add(session.id)
    out.push(session)
  }
  return out
}

/** Channel from `OPENCODE_CHANNEL` (env wins), then `ctx.app.channel`; absent means the "local" build. */
function opencodeChannel(ctx: any): string {
  const fromEnv = typeof process.env.OPENCODE_CHANNEL === "string" ? process.env.OPENCODE_CHANNEL.trim() : ""
  if (fromEnv) return fromEnv
  const channel = typeof ctx?.app?.channel === "string" ? ctx.app.channel.trim() : ""
  return channel || "local"
}

const UNSCOPED_CHANNELS = new Set(["latest", "dev", "beta", "next", "prod"])

function channelSafe(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "-")
}

/** `packages/cli/src/database-path.ts` databasePath(). */
function opencodeDatabaseFilename(channel: string): string {
  const disable =
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" || process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  return UNSCOPED_CHANNELS.has(channel) || disable ? "opencode.db" : `opencode-${channelSafe(channel)}.db`
}

function opencodeRoots(envHome: string, envKey: string, fallback: string): string[] {
  const roots: string[] = []
  const xdg = process.env[envKey]
  if (xdg) roots.push(join(xdg, "opencode"))
  roots.push(join(envHome, fallback, "opencode"), join(envHome, "Library", "Application Support", "opencode"))
  if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, "opencode"))
  roots.push(join(envHome, "AppData", "Local", "opencode"))
  return [...new Set(roots)]
}

/**
 * Resolve the OpenCode database: `OPENCODE_DB` wins (relative values resolve
 * against the data directory, `:memory:` is unusable here), otherwise the
 * channel filename then the plain `opencode.db` across the data roots.
 */
export function getOpencodeDbPath(ctx?: any): string | undefined {
  const home = homedir()
  const dataRoots = opencodeRoots(home, "XDG_DATA_HOME", ".local/share")
  const override = process.env.OPENCODE_DB?.trim()
  if (override) {
    if (override === ":memory:") return undefined
    return isAbsolute(override) ? override : resolve(dataRoots[0], override)
  }
  const channel = opencodeChannel(ctx)
  const names = [...new Set([opencodeDatabaseFilename(channel), "opencode.db"])]
  for (const root of dataRoots) {
    for (const name of names) {
      const candidate = join(root, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // unreadable root: keep looking
      }
    }
  }
  return undefined
}

async function readSessionUsage(
  ctx: any,
  sessionID: string | undefined,
): Promise<{ cost: number; tokens: TokenUsage } | undefined> {
  if (!sessionID || typeof ctx?.session?.get !== "function") return undefined
  try {
    const info = await ctx.session.get({ sessionID })
    if (!info || typeof info.cost !== "number" || !Number.isFinite(info.cost)) return undefined
    return { cost: finiteNumber(info.cost), tokens: normalizeTokens(info.tokens) }
  } catch {
    return undefined
  }
}

/**
 * Read cumulative cost + tokens for a root session and every descendant.
 * Returns `undefined` when no channel can answer.
 */
export async function readSessionTreeUsage(
  ctx: any,
  rootIds: string[],
  fallbackSessionId?: string,
): Promise<TreeUsageResult | undefined> {
  const safeIds = safeSessionIds([...rootIds, ...(fallbackSessionId ? [fallbackSessionId] : [])])
  if (safeIds.length === 0) return undefined

  const dbPath = getOpencodeDbPath(ctx)
  if (dbPath && existsSync(dbPath)) {
    // 1. node:sqlite
    // The recursive walk uses `UNION` (distinct), not `UNION ALL`: a cyclic
    // `session_v2` graph (or two roots sharing a descendant) reaches each
    // identical row once, so the query terminates instead of expanding
    // forever. `dedupeSessions` below is then belt-and-braces.
    try {
      const { DatabaseSync } = await import("node:sqlite")
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const placeholders = safeIds.map(() => "?").join(", ")
        const stmt = db.prepare(`
          WITH RECURSIVE tree AS (
            SELECT id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
            FROM session_v2 WHERE id IN (${placeholders})
            UNION
            SELECT s.id, s.parent_id, s.agent, s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write
            FROM session_v2 s JOIN tree t ON s.parent_id = t.id
          )
          SELECT id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM tree;
        `)
        const rows = stmt.all(...safeIds) as any[]
        if (rows && rows.length > 0) {
          return {
            sessions: dedupeSessions(rows.map((row) => ({
              id: String(row.id),
              parentId: row.parent_id ? String(row.parent_id) : undefined,
              agent: row.agent ? String(row.agent) : undefined,
              cost: finiteNumber(row.cost),
              tokens: {
                input: finiteNumber(row.tokens_input),
                output: finiteNumber(row.tokens_output),
                reasoning: finiteNumber(row.tokens_reasoning),
                cache: { read: finiteNumber(row.tokens_cache_read), write: finiteNumber(row.tokens_cache_write) },
              },
            }))),
            source: "opencode database (node:sqlite)",
          }
        }
      } finally {
        db.close()
      }
    } catch {
      // fall through to the CLI
    }

    // 2. sqlite3 CLI
    try {
      const inClause = safeIds.map((id) => `'${id.replaceAll("'", "''")}'`).join(", ")
      const sql = `
        WITH RECURSIVE tree AS (
          SELECT id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
          FROM session_v2 WHERE id IN (${inClause})
          UNION
          SELECT s.id, s.parent_id, s.agent, s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write
          FROM session_v2 s JOIN tree t ON s.parent_id = t.id
        )
        SELECT id, coalesce(parent_id, ''), coalesce(agent, ''), cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM tree;
      `
      const sqliteBin = resolveTrustedExecutable("sqlite3")
      if (sqliteBin) {
        const raw = execFileSync(sqliteBin, [dbPath, "-separator", "\t", sql], { encoding: "utf8", timeout: 5000 })
        const lines = raw.trim().split("\n").filter(Boolean)
        if (lines.length > 0) {
          return {
            sessions: dedupeSessions(lines.map((line) => {
              const [id, parentId, agent, cost, inp, out, reas, cr, cw] = line.split("\t")
              return {
                id,
                parentId: parentId || undefined,
                agent: agent || undefined,
                cost: finiteNumber(cost),
                tokens: {
                  input: finiteNumber(inp),
                  output: finiteNumber(out),
                  reasoning: finiteNumber(reas),
                  cache: { read: finiteNumber(cr), write: finiteNumber(cw) },
                },
              }
            })),
            source: "opencode database (sqlite3 CLI)",
          }
        }
      }
    } catch {
      // fall through to the client
    }
  }

  // 3. ctx.session.get single-session fallback
  const rawFallbacks = await Promise.all(
    safeIds.map(async (id) => {
      const usage = await readSessionUsage(ctx, id)
      return usage ? { id, cost: usage.cost, tokens: usage.tokens } : undefined
    }),
  )
  const fallback: SessionUsageItem[] = rawFallbacks.filter((x): x is SessionUsageItem => x !== undefined)
  if (fallback.length > 0) return { sessions: dedupeSessions(fallback), source: `opencode session ${safeIds[0]}` }
  return undefined
}

type CostsFile = {
  runId?: string
  manualUsd?: number
  byTask?: Record<string, number>
  updatedAt?: string
}

/** Byte cap for the small JSON run artifacts read by the cost tool. */
const META_BYTES = 1024 * 1024

/**
 * Read a JSON run artifact without following a final-component symlink and
 * without blocking on a FIFO: `O_NOFOLLOW` turns a symlinked `.meta.json`
 * (or `costs.json`) into a refusal instead of a spoofed budget, and
 * `O_NONBLOCK` + the fstat regular-file check refuses a FIFO before any byte
 * is read. Any refusal, oversize, or unparseable content is `undefined`, so a
 * planted artifact can only hide a total, never spoof or hang on one.
 */
function readJsonArtifact(file: string): any {
  try {
    const result = readRegularBounded(file, META_BYTES)
    if (result.status !== "ok") return undefined
    const parsed = JSON.parse(result.text)
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

function readCostsFile(runDir: string): CostsFile | undefined {
  return readJsonArtifact(join(runDir, "costs.json"))
}

function budgetPercent(spent: number, budget: number): number {
  if (budget <= 0 || Number.isNaN(budget) || !Number.isFinite(spent)) return 0
  return Math.floor((spent / budget) * 100)
}

function round4(value: number): number {
  return Math.round(value * 1e4) / 1e4
}

/**
 * Register `teamwork_cost`. `deps.root` is the repo root used to resolve an
 * optional `runId`; `deps.ctx` is the plugin context used for `ctx.app.channel`
 * and the `ctx.session.get` fallback.
 */
export function registerCostTool(editor: any, deps: { root: string; ctx?: any }): void {
  editor.add({
    name: "cost",
    options: { namespace: "teamwork", codemode: false },
    description:
      "Report real spend (and optionally the budget) across an OpenCode session tree, read from the OpenCode database resolved via OPENCODE_DB / OPENCODE_CHANNEL. Falls back to a persisted manual addUsd when no database or client cost is available. Manual addUsd is additive but NOT compare-and-swap: two concurrent calls read the same base and the last writer wins, so concurrent addUsd calls can lose an increment.",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: ["report", "budget"], description: "report | budget" },
        runId: { type: "string", description: "Optional run id; its .meta.json supplies the root session and budget." },
        sessionId: { type: "string", description: "Optional root OpenCode session id to aggregate." },
        addUsd: {
          type: "number",
          minimum: 0,
          maximum: MAX_USD,
          description: "Manual spend to record when the database/client is unavailable (finite, 0..MAX_USD).",
        },
        taskId: { type: "string", maxLength: 64, description: "Optional task bucket for a manual addUsd." },
        budgetUsd: {
          type: "number",
          minimum: 0,
          maximum: MAX_USD,
          description: "Budget override (default: run .meta.json budget, else $20).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    }),
    execute: async (input: any, context: any) => {
      const action = clean(input?.action, 16)
      if (action !== "report" && action !== "budget") {
        return { content: `Error: unknown action "${action}". Allowed: report | budget` }
      }

      let ref: { runId: string; runDir: string; paths: any } | undefined
      if (typeof input?.runId === "string" && input.runId) {
        try {
          ref = resolveRun(deps.root, input.runId)
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
      }

      let meta: any
      if (ref) {
        meta = readJsonArtifact(join(ref.runDir, ".meta.json"))
      }

      const taskId = typeof input?.taskId === "string" ? input.taskId : ""
      if (taskId && (!TASK_ID.test(taskId) || taskId.includes(".."))) {
        return { content: `Error: invalid task id "${clean(taskId, 32)}".` }
      }

      // A malformed/negative/over-large override or metadata budget falls back
      // to the default rather than producing an infinite or nonsense percent.
      let budget = DEFAULT_BUDGET_USD
      if (
        typeof input?.budgetUsd === "number" &&
        Number.isFinite(input.budgetUsd) &&
        input.budgetUsd >= 0 &&
        input.budgetUsd <= MAX_USD
      ) {
        budget = input.budgetUsd
      } else if (
        typeof meta?.budgetUsd === "number" &&
        Number.isFinite(meta.budgetUsd) &&
        meta.budgetUsd >= 0 &&
        meta.budgetUsd <= MAX_USD
      ) {
        budget = meta.budgetUsd
      }

      const callSession = typeof context?.sessionID === "string" ? context.sessionID : undefined
      // The calling session is only a query root when nothing explicit scopes
      // the query: an explicit input.sessionId or a bound meta.rootSessionId
      // means the caller's own spend must not leak into the reported total.
      const hasExplicitScope =
        (typeof input?.sessionId === "string" && input.sessionId.trim() !== "") ||
        (typeof meta?.rootSessionId === "string" && meta.rootSessionId.trim() !== "")
      const roots: string[] = []
      if (typeof input?.sessionId === "string" && input.sessionId) roots.push(input.sessionId)
      if (!hasExplicitScope && callSession) roots.push(callSession)
      if (typeof meta?.rootSessionId === "string" && meta.rootSessionId) roots.push(meta.rootSessionId)

      const tree = await readSessionTreeUsage(deps.ctx, roots, hasExplicitScope ? undefined : callSession)
      const treeSessions = tree?.sessions ?? []
      const treeCost = round4(treeSessions.reduce((sum, session) => sum + (Number(session.cost) || 0), 0))
      const tokenTotal: TokenUsage = treeSessions.reduce(
        (sum, session) => ({
          input: sum.input + session.tokens.input,
          output: sum.output + session.tokens.output,
          reasoning: sum.reasoning + session.tokens.reasoning,
          cache: {
            read: sum.cache.read + session.tokens.cache.read,
            write: sum.cache.write + session.tokens.cache.write,
          },
        }),
        { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      )

      const costs = ref ? readCostsFile(ref.runDir) : undefined
      const persisted =
        typeof costs?.manualUsd === "number" && Number.isFinite(costs.manualUsd)
          ? Math.min(Math.max(costs.manualUsd, 0), MAX_USD)
          : 0
      let manualUsd = persisted
      const byTask: Record<string, number> = costs?.byTask ? { ...costs.byTask } : {}

      // addUsd is honored for both `report` and `budget` (it is bookkeeping, not
      // a query mode). The value is validated here as well as in the schema
      // because execute() is called directly in tests and by some hosts.
      let addUsd: number | undefined
      if (input?.addUsd !== undefined) {
        if (typeof input.addUsd !== "number" || !Number.isFinite(input.addUsd)) {
          return { content: "Error: addUsd must be a finite number." }
        }
        if (input.addUsd < 0) return { content: "Error: addUsd must be non-negative." }
        if (input.addUsd > MAX_USD) {
          return { content: `Error: addUsd exceeds the $${MAX_USD} per-call limit.` }
        }
        addUsd = input.addUsd
      }
      if (addUsd !== undefined) {
        // Read-modify-write on costs.json. Storage has no CAS, so two
        // concurrent addUsd calls can both start from the same persisted value:
        // the update is additive against a snapshot but the last writer wins,
        // and one increment may be lost. Callers that need strict accounting
        // must serialize their addUsd calls.
        const next = round4(manualUsd + addUsd)
        if (!Number.isFinite(next) || next > MAX_USD) {
          return { content: `Error: total manual spend would exceed the $${MAX_USD} bound.` }
        }
        if (ref) {
          manualUsd = next
          const bucket = taskId || "_unattributed"
          const prior = Number.isFinite(byTask[bucket]) ? byTask[bucket] : 0
          byTask[bucket] = round4(prior + addUsd)
          try {
            atomicWrite(
              join(ref.runDir, "costs.json"),
              JSON.stringify(
                { runId: ref.runId, manualUsd, byTask, updatedAt: new Date().toISOString() },
                null,
                2,
              ) + "\n",
              0o600,
            )
          } catch (err: any) {
            return { content: `Error: could not persist manual cost: ${clean(err?.message, 160)}` }
          }
        } else {
          // No run to persist into: report the amount for this call only.
          manualUsd = next
        }
      }

      const spent = round4(treeCost + manualUsd)
      const pct = budgetPercent(spent, budget)
      const source = tree
        ? `opencode session tree (${treeSessions.length} sessions, via ${tree.source})`
        : "manual (client unavailable)"

      const unpricedSessions = treeSessions.filter((session) => {
        const totalTok =
          session.tokens.input +
          session.tokens.output +
          session.tokens.reasoning +
          session.tokens.cache.read +
          session.tokens.cache.write
        return session.cost === 0 && totalTok > 0
      })

      const shouldHalt = budget > 0 && spent >= (budget * BUDGET_HALT_PCT) / 100
      const warn = shouldHalt
        ? `\n⚠ ${pct}% of budget used — advisory: halt non-essential workers and ask the user.`
        : ""
      const unpricedNote =
        unpricedSessions.length > 0
          ? `\nNote: ${unpricedSessions.length} session(s) had non-zero tokens at $0 reported cost (unpriced/free model or routing group) — 80% USD budget warning is unavailable for unpriced sessions.`
          : ""
      const taskBreakdown = Object.entries(byTask)
        .map(([key, value]) => `    ${clean(key, 64)}: $${value}`)
        .join("\n")
      const taskLine = taskBreakdown ? `\nPer-task:\n${taskBreakdown}` : ""
      const remaining = budget > 0 ? round4(Math.max(0, budget - spent)) : 0
      const spentSummary =
        unpricedSessions.length > 0
          ? `$${spent} priced + ${unpricedSessions.length} unpriced session(s) (${tokenTotal.input} in / ${tokenTotal.output} out tokens)`
          : `$${spent} (${pct}%)`
      const budgetLine =
        action === "budget"
          ? `Budget: $${budget} · spent: ${spentSummary} · remaining: $${remaining}`
          : `Budget: $${budget} · spent: ${spentSummary}`

      const tokenLine =
        treeSessions.length > 0
          ? `\nTokens: input ${tokenTotal.input}, output ${tokenTotal.output}, reasoning ${tokenTotal.reasoning}, cache read ${tokenTotal.cache.read}, cache write ${tokenTotal.cache.write}`
          : ""

      return { content: `${budgetLine}${warn}${unpricedNote}${taskLine}\n(source: ${source})${tokenLine}` }
    },
  })
}
