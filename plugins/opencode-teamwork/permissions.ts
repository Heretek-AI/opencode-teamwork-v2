// permissions.ts — role-based capability denials for the OpenCode 2.4.x
// `ctx.permission.hook("evaluate")` gate.
//
// Two cohorts are enforced in code so the guarantee does not depend on a model
// honouring prose in its prompt:
//
// - `READ_ONLY_LEAF_ROLES` may never `edit` or dispatch `subagent`.
// - `SPEC_ONLY_ROLES` may never dispatch `subagent`, and may only `edit` the
//   three spec artifacts inside the *active* XDG run directory; any other repo
//   file is denied.
//
// The hook is deterministic: it sets `effect = "deny"` with an explanatory
// `message` and never produces `"ask"`. Allowed actions leave the evaluation
// untouched so the host's own policy still applies.
//
// Erasable TypeScript only, no runtime dependencies.

import { lstatSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"

/** Fresh-context or analysis roles that must never write or delegate. */
export const READ_ONLY_LEAF_ROLES: readonly string[] = Object.freeze([
  "spec-reviewer",
  "reviewer",
  "challenger",
  "interviewer",
  "dependency",
  "optimizer-analyst",
  "optimizer-critic",
  "optimizer-evaluator",
  "optimizer-victory-auditor",
  "doc-reviewer",
  "proposer",
  "referee",
])

/** Roles that may write only the spec artifacts inside the active run dir. */
export const SPEC_ONLY_ROLES: readonly string[] = Object.freeze(["spec-miner", "optimizer-clarifier"])

/** Files `SPEC_ONLY_ROLES` may create/modify inside the active run directory. */
export const SPEC_ONLY_FILES: readonly string[] = Object.freeze([
  "SPEC.md",
  "TARGET_SPEC.json",
  "BASELINE_METRICS.json",
])

/** Every depth-2 leaf role: read-only + spec-only + writable builders. */
export const ALL_LEAF_ROLES: readonly string[] = Object.freeze([
  ...READ_ONLY_LEAF_ROLES,
  ...SPEC_ONLY_ROLES,
  "implementer",
  "test-writer",
  "doc-synthesizer",
  "optimizer-bootstrapper",
  "optimizer-worker",
  "proof-worker",
])

/** All 26 valid v1.0.0 `team/*` agent names (without the `team/` prefix). */
const VALID_TEAM_ROLES: readonly string[] = Object.freeze([
  ...ALL_LEAF_ROLES,
  "sentinel",
  "swe-orchestrator",
  "optimizer",
  "doc-orchestrator",
  "lemma-orchestrator",
  "tournament-orchestrator",
])

const READ_ONLY_SET = new Set(READ_ONLY_LEAF_ROLES)
const SPEC_ONLY_SET = new Set(SPEC_ONLY_ROLES)
const SPEC_ONLY_FILE_SET = new Set(SPEC_ONLY_FILES)
const ALL_LEAF_SET = new Set(ALL_LEAF_ROLES)
const VALID_TEAM_SET = new Set(VALID_TEAM_ROLES)

const DENIED_ACTIONS = new Set(["edit", "subagent"])
const FENCED_ACTIONS = new Set(["edit", "shell", "webfetch", "subagent"])

type PermissionEvaluation = {
  sessionID?: string
  agent?: string
  action?: string
  resources?: unknown
  effect?: string
  message?: string
  [key: string]: unknown
}

type PermissionHook = (ev: PermissionEvaluation) => unknown

type PermissionContext = {
  permission?: {
    hook?: (name: string, fn: PermissionHook) => unknown
  }
  session?: {
    get?: (args: { sessionID?: string }) => unknown
  }
}

/** Returns the run directories the session may write spec artifacts into. */
type ActiveRunDirsProvider = (
  sessionID: string | undefined,
) => readonly string[] | undefined | Promise<readonly string[] | undefined>

export type FencedSessionInfo = {
  runId: string
  stoppedAt: number
  reason?: string
  supersededBy?: string
}

type PermissionHookOptions = {
  isSessionFenced?: (sessionID: string) => FencedSessionInfo | undefined
}

/** `team/reviewer` and `reviewer` both map to `reviewer`. */
function normalizeRole(agent: unknown): string | undefined {
  if (typeof agent !== "string") return undefined
  const trimmed = agent.trim()
  if (!trimmed) return undefined
  return trimmed.startsWith("team/") ? trimmed.slice("team/".length) : trimmed
}

function deny(ev: PermissionEvaluation, reason: string): void {
  ev.effect = "deny"
  ev.message = reason.startsWith("team/") ? reason : `teamwork permissions: ${reason}`
}

// fs.realpathSync.native expands 8.3 names; plain keeps RUNNER~1.
const realpathNativeSync: (p: string) => string =
  (realpathSync as unknown as { native: (p: string) => string }).native

function normSep(p: string): string {
  return sep === "\\" ? p.replaceAll("/", "\\") : p
}

function samePath(a: string, b: string): boolean {
  const x = normSep(a)
  const y = normSep(b)
  const canon = (v: string): string => {
    try { return realpathNativeSync(v) } catch { return v }
  }
  const cx = canon(x)
  const cy = canon(y)
  if (process.platform === "win32") return cx.toLowerCase() === cy.toLowerCase()
  return cx === cy
}

function isContained(child: string, parent: string): boolean {
  const rel = relative(normSep(parent), normSep(child))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function childPath(parent: string, name: string): string {
  return parent.endsWith(sep) ? parent + name : parent + sep + name
}

type LstatKind = "missing" | "symlink" | "other" | "unknown"

/**
 * Split a path into components on the **platform** separator only.
 *
 * On POSIX a backslash is an ordinary filename character, so treating it as a
 * separator would make the guard walk a different path than the kernel: e.g.
 * `R/evil\SPEC.md` is one component the kernel resolves (through a symlink)
 * while a `[\\/]` split would see `evil` + `SPEC.md` and walk a safe missing
 * file. Node accepts both separators on Windows, so there we keep both.
 */
function splitPathParts(value: string): string[] {
  return value.split(sep === "\\" ? /[\\/]/ : "/")
}

/** Classify a path with `lstat` (never follows the final component). */
function lstatKind(target: string): LstatKind {
  try {
    return lstatSync(target).isSymbolicLink() ? "symlink" : "other"
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unknown"
  }
}

/**
 * Canonicalize an active run dir without trusting it.
 *
 * Requirement: a symlinked active run dir must be refused outright. We check
 * `lstat` (the dir itself is not a link) *and* that the lexical normal form
 * matches `realpath` (no symlinked ancestor). `undefined` denies.
 */
function canonicalRunDir(dir: string): string | undefined {
  try {
    if (lstatSync(dir).isSymbolicLink()) return undefined
    const real = realpathSync(dir)
    if (!statSync(real).isDirectory()) return undefined
    if (resolve(dir) !== real) return undefined
    return real
  } catch {
    return undefined
  }
}

/**
 * Split a host-supplied resource path into raw components **without**
 * normalizing it.
 *
 * This is deliberately done before any `resolve()`/`normalize()`: those
 * collapse `..` lexically, so `R/evil/../SPEC.md` (with `evil -> repo/src`)
 * would look like `R/SPEC.md`, the walk would see no symlink, and the kernel
 * would still resolve `evil` first and write into the repo root. Rejecting the
 * raw `.`/`..`/empty segments up front closes that class.
 *
 * Fail-closed: returns `undefined` unless the string is an absolute POSIX path
 * with no dot, dot-dot, or empty component.
 */
function splitRawResource(raw: string): string[] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  if (raw.includes("\0")) return undefined
  // Absolute on the host platform (POSIX `/...`, Windows `C:\...`); anything
  // relative is refused.
  if (!isAbsolute(raw)) return undefined
  // Platform separator only: a backslash is a real character on POSIX.
  const parts = splitPathParts(raw)
  // Windows drive letter ("C:") is part of the prefix and is kept in the
  // segments so it compares equal to the canonical run dir's split.
  const drivePrefix = sep === "\\" && /^[A-Za-z]:$/.test(parts[0])
  if (parts[0] !== "" && !drivePrefix) return undefined
  const start = drivePrefix ? 0 : 1
  const segments: string[] = []
  for (let i = start; i < parts.length; i += 1) {
    const segment = parts[i]
    if (segment === "" || segment === "." || segment === "..") return undefined
    segments.push(segment)
  }
  return segments.length > 0 ? segments : undefined
}

/** Keys on a host resource object that may name another path to validate. */
const PATH_LIKE_KEYS = new Set([
  "path",
  "file",
  "filepath",
  "filename",
  "resource",
  "resources",
  "uri",
  "url",
  "target",
  "dest",
  "destination",
  "source",
  "src",
  "dst",
  "dir",
  "directory",
])

function isPathLikeKey(key: string): boolean {
  return PATH_LIKE_KEYS.has(key.toLowerCase())
}

/** True when an object/array value names a path anywhere inside it. */
function containsPathLikeKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPathLikeKey)
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => isPathLikeKey(key) || containsPathLikeKey(entry),
    )
  }
  return false
}

type ParsedResources = { ok: boolean; paths: string[] }

/**
 * Extract *every* path-like value from the host's `resources` shape.
 *
 * Fail-closed for unknown/empty shapes. An object may carry several path-like
 * keys (`path`, `uri`, ...); all of them are collected so the caller validates
 * every one — never only the first key. Non-path string metadata (`content`,
 * `diff`, ...) is ignored.
 */
function visitResourceObject(
  record: Record<string, unknown>,
  addString: (value: string) => void,
  markBad: () => void,
): void {
  let recognized = 0
  for (const [key, entry] of Object.entries(record)) {
    if (isPathLikeKey(key)) {
      recognized += 1
      if (typeof entry === "string") addString(entry)
      else markBad()
      continue
    }
    // Defence in depth: the host sends flat string arrays, so a nested
    // object naming a path under a non-path key is never legitimate; deny
    // rather than silently ignore a second path.
    if (containsPathLikeKey(entry)) markBad()
  }
  if (recognized === 0) markBad()
}


function parseResourcePaths(resources: unknown): ParsedResources {
  const paths: string[] = []
  let ok = true

  const addString = (value: string): void => {
    if (value.trim().length === 0) {
      ok = false
      return
    }
    paths.push(value)
  }

  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      addString(value)
      return
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        ok = false
        return
      }
      for (const item of value) visit(item)
      return
    }
    if (value && typeof value === "object") {
      visitResourceObject(value as Record<string, unknown>, addString, () => {
        ok = false
      })
      return
    }
    ok = false
  }

  if (resources === undefined || resources === null) return { ok: false, paths }
  visit(resources)
  if (paths.length === 0) ok = false
  return { ok, paths }
}

/**
 * Whether raw components name an allowed spec artifact inside one active run
 * dir, walking each **unresolved** component from the canonical run dir.
 *
 * - The raw segment prefix must equal the run dir's real segments (no lexical
 *   `..` shortcut survives, because `splitRawResource` already rejected dots).
 * - Every intermediate component must exist as a real directory (`lstat`).
 * - The final component must not be a symlink. A missing final target is
 *   allowed (it is the file about to be created) only when the parent walk
 *   proved real and contained.
 * - An existing final target must realpath-contain in the run dir and must not
 *   be a hardlink (`nlink > 1`) redirecting to another file.
 */
function isAllowedFinalSpecTarget(next: string, realRun: string): boolean {
  const kind = lstatKind(next)
  if (kind === "symlink" || kind === "unknown") return false
  if (kind === "missing") return true

  let info
  try {
    info = lstatSync(next)
  } catch {
    return false
  }
  if (info.nlink > 1) return false
  if (!info.isFile() && !info.isDirectory()) return false
  try {
    const realTarget = realpathSync(next)
    return samePath(realTarget, realRun) || isContained(realTarget, realRun)
  } catch {
    return false
  }
}

function isRealDirectorySegment(next: string): boolean {
  if (lstatKind(next) !== "other") return false
  try {
    return statSync(next).isDirectory()
  } catch {
    return false
  }
}

function resourceAllowedInRun(rawSegments: string[], dir: string): boolean {
  const realRun = canonicalRunDir(dir)
  if (!realRun) return false

  const runSegments = splitPathParts(realRun).filter((segment) => segment.length > 0)
  if (rawSegments.length <= runSegments.length) return false
  if (runSegments.some((seg, i) => rawSegments[i] !== seg)) return false

  const components = rawSegments.slice(runSegments.length)
  const finalName = components.at(-1) ?? ""
  if (!SPEC_ONLY_FILE_SET.has(finalName)) return false

  let current = realRun
  for (const segment of components.slice(0, -1)) {
    const next = childPath(current, segment)
    if (!isRealDirectorySegment(next)) return false
    current = next
  }
  return isAllowedFinalSpecTarget(childPath(current, finalName), realRun)
}

/**
 * A spec-only edit is allowed only when every path-like resource value names
 * one of the allowed spec artifacts inside one of the active run directories,
 * under the fail-closed raw-segment walk in `resourceAllowedInRun`.
 */
function specEditAllowed(resources: unknown, activeRunDirs: readonly string[]): boolean {
  if (activeRunDirs.length === 0) return false
  const parsed = parseResourcePaths(resources)
  if (!parsed.ok) return false
  return parsed.paths.every((raw) => {
    const segments = splitRawResource(raw)
    if (!segments) return false
    return activeRunDirs.some((dir) => resourceAllowedInRun(segments, dir))
  })
}

function collectResourceStrings(resources: unknown): string[] {
  const out: string[] = []
  const visit = (val: unknown): void => {
    if (typeof val === "string") {
      if (val.trim()) out.push(val.trim())
    } else if (Array.isArray(val)) {
      for (const item of val) visit(item)
    } else if (val && typeof val === "object") {
      for (const entry of Object.values(val as Record<string, unknown>)) {
        if (typeof entry === "string" && entry.trim()) out.push(entry.trim())
      }
    }
  }
  visit(resources)
  return out
}

function checkFencedPermission(
  ev: PermissionEvaluation,
  action: string,
  options?: PermissionHookOptions,
): boolean {
  if (
    typeof ev.sessionID !== "string" ||
    !ev.sessionID ||
    !FENCED_ACTIONS.has(action) ||
    typeof options?.isSessionFenced !== "function"
  ) {
    return false
  }
  const fenced = options.isSessionFenced(ev.sessionID)
  if (!fenced) return false
  const detail = fenced.supersededBy
    ? `superseded by ${fenced.supersededBy}`
    : fenced.reason || "stopped by run coordinator"
  deny(ev, `session ${ev.sessionID} is fenced (${detail}); "${action}" is denied.`)
  return true
}

function denyUnknownTeamSubagent(ev: PermissionEvaluation): boolean {
  for (const target of collectResourceStrings(ev.resources)) {
    if (!target.startsWith("team/")) continue
    const targetRole = target.slice("team/".length)
    if (!VALID_TEAM_SET.has(targetRole)) {
      deny(
        ev,
        `unknown/legacy agent "${target}" is not in the v1.0.0 roster; run "opencode-teamwork init --refresh --prune" and restart OpenCode.`,
      )
      return true
    }
  }
  return false
}

async function resolveCallerRole(ev: PermissionEvaluation, ctx?: PermissionContext): Promise<string | undefined> {
  const direct = normalizeRole(ev.agent)
  if (direct) return direct
  if (typeof ctx?.session?.get !== "function" || typeof ev.sessionID !== "string" || !ev.sessionID) {
    return undefined
  }
  try {
    const info = (await ctx.session.get({ sessionID: ev.sessionID })) as { agent?: unknown } | null | undefined
    return normalizeRole(info?.agent)
  } catch {
    return undefined
  }
}

async function evaluateSpecOnlyRole(
  ev: PermissionEvaluation,
  role: string,
  action: string,
  getActiveRunDirs: ActiveRunDirsProvider,
): Promise<void> {
  if (action === "subagent") {
    deny(ev, `team/${role} may not dispatch subagents.`)
    return
  }
  if (action === "edit") {
    const activeRunDirs = (await getActiveRunDirs(ev.sessionID)) ?? []
    if (!specEditAllowed(ev.resources, activeRunDirs)) {
      deny(ev, `team/${role} may only edit ${SPEC_ONLY_FILES.join(", ")} inside the active run directory.`)
    }
  }
}

async function evaluatePermission(
  ev: PermissionEvaluation,
  getActiveRunDirs: ActiveRunDirsProvider,
  ctx?: PermissionContext,
  options?: PermissionHookOptions,
): Promise<void> {
  if (!ev || typeof ev !== "object") return
  const action = typeof ev.action === "string" ? ev.action : ""
  if (checkFencedPermission(ev, action, options)) return
  if (action === "subagent" && denyUnknownTeamSubagent(ev)) return

  const role = await resolveCallerRole(ev, ctx)
  if (!role) return

  if (READ_ONLY_SET.has(role)) {
    if (DENIED_ACTIONS.has(action)) deny(ev, `team/${role} is read-only and may not use "${action}".`)
    return
  }
  if (SPEC_ONLY_SET.has(role)) {
    await evaluateSpecOnlyRole(ev, role, action, getActiveRunDirs)
    return
  }
  if (ALL_LEAF_SET.has(role) && action === "subagent") {
    deny(ev, `team/${role} may not dispatch subagents.`)
  }
}

/**
 * Register the `evaluate` hook. Fail-closed: when the host exposes no
 * `ctx.permission.hook`, registration throws so the plugin refuses to load
 * rather than silently dropping the leaf-role guardrail (matching `tools.ts`
 * and `docs/GUARDRAILS.md`). The agent prompts carry the same policy as a
 * second layer, never as the only one.
 */
export async function registerPermissionHooks(
  ctx: PermissionContext,
  getActiveRunDirs: ActiveRunDirsProvider,
  options?: PermissionHookOptions,
): Promise<void> {
  if (typeof ctx?.permission?.hook !== "function") {
    throw new TypeError("teamwork: permission API unavailable — refusing to load without the read-only guardrail")
  }
  await ctx.permission.hook("evaluate", (ev: PermissionEvaluation) =>
    evaluatePermission(ev, getActiveRunDirs, ctx, options),
  )
}
