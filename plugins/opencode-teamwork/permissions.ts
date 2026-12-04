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
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Fresh-context or analysis roles that must never write or delegate. */
export const READ_ONLY_LEAF_ROLES: readonly string[] = Object.freeze([
  "spec-reviewer",
  "reviewer",
  "challenger",
  "interviewer",
  "dependency",
  "optimizer-analyst",
  "optimizer-critic",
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

const READ_ONLY_SET = new Set(READ_ONLY_LEAF_ROLES)
const SPEC_ONLY_SET = new Set(SPEC_ONLY_ROLES)
const SPEC_ONLY_FILE_SET = new Set(SPEC_ONLY_FILES)

const DENIED_ACTIONS = new Set(["edit", "subagent"])

export type PermissionEvaluation = {
  sessionID?: string
  agent?: string
  action?: string
  resources?: unknown
  effect?: "allow" | "deny" | "ask" | string
  message?: string
  [key: string]: unknown
}

export type PermissionHook = (ev: PermissionEvaluation) => unknown

export type PermissionContext = {
  permission?: {
    hook?: (name: string, fn: PermissionHook) => unknown
  }
}

/** Returns the run directories the session may write spec artifacts into. */
export type ActiveRunDirsProvider = (
  sessionID: string | undefined,
) => readonly string[] | undefined | Promise<readonly string[] | undefined>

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

/** Pull string paths out of the host's `resources` shape without trusting one. */
function resourcePaths(resources: unknown): string[] {
  const out: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.trim()) out.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value && typeof value === "object") {
      for (const key of ["path", "file", "resource", "uri", "target"]) {
        const candidate = (value as Record<string, unknown>)[key]
        if (typeof candidate === "string" && candidate.trim()) {
          out.push(candidate)
          return
        }
      }
    }
  }
  visit(resources)
  return out
}

function isContained(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

/** Realpath an active run dir; `undefined` unless it resolves to a real directory. */
function realRunDir(dir: string): string | undefined {
  try {
    const real = realpathSync(dir)
    return statSync(real).isDirectory() ? real : undefined
  } catch {
    return undefined
  }
}

type LstatKind = "missing" | "symlink" | "other" | "unknown"

/** Classify a path with `lstat` (never follows the final component). */
function lstatKind(target: string): LstatKind {
  try {
    return lstatSync(target).isSymbolicLink() ? "symlink" : "other"
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unknown"
  }
}

/**
 * Reject any symlink in the components from `base` down to and including
 * `targetDir`. A missing or unreadable component is rejected too (fail closed).
 */
function pathHasSymlink(base: string, targetDir: string): boolean {
  if (targetDir === base) return false
  const rel = relative(base, targetDir)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return true
  let current = base
  for (const segment of rel.split(/[\\/]+/)) {
    if (!segment) continue
    current = join(current, segment)
    if (lstatKind(current) !== "other") return true
  }
  return false
}

/**
 * Whether `logical` is an allowed spec artifact relative to one active run dir.
 *
 * Fail-closed: the run dir must realpath to a real directory; the target's
 * parent must be symlink-free and realpath-contained in the run dir; the final
 * component must not be a symlink (even one resolving inside the run dir, which
 * closes the `SPEC.md -> PEERS.md` confused-deputy case); and an existing target
 * must also realpath-contain. A *missing* target is allowed only when its real
 * parent is contained in the run dir.
 */
function targetAllowedByRun(logical: string, dir: string): boolean {
  const realRun = realRunDir(dir)
  if (!realRun) return false

  const targetDir = dirname(logical)
  const logicalDir = resolve(dir)

  // Walk the host-provided literal path when it is lexically under the active
  // dir, so a symlinked component is seen even when it resolves back inside.
  let base: string
  if (targetDir === logicalDir || isContained(targetDir, logicalDir)) base = logicalDir
  else if (targetDir === realRun || isContained(targetDir, realRun)) base = realRun
  else return false

  if (pathHasSymlink(base, targetDir)) return false

  // Resolve the target's parent; a missing target has a real, contained parent.
  let realParent: string
  try {
    realParent = realpathSync(dirname(logical))
  } catch {
    return false
  }
  if (realParent !== realRun && !isContained(realParent, realRun)) return false

  const finalKind = lstatKind(logical)
  if (finalKind === "symlink" || finalKind === "unknown") return false

  // Existing target: require realpath containment as well.
  if (finalKind === "other") {
    let realTarget: string
    try {
      realTarget = realpathSync(logical)
    } catch {
      return false
    }
    if (realTarget !== realRun && !isContained(realTarget, realRun)) return false
  }
  return true
}

/**
 * A spec-only edit is allowed only when every target names one of the allowed
 * spec artifacts and is contained in one of the active run directories under
 * the fail-closed checks in `targetAllowedByRun`.
 */
function specEditAllowed(resources: unknown, activeRunDirs: readonly string[]): boolean {
  const paths = resourcePaths(resources)
  if (paths.length === 0 || activeRunDirs.length === 0) return false
  return paths.every((resource) => {
    const logical = resolve(resource)
    if (!SPEC_ONLY_FILE_SET.has(basename(logical))) return false
    return activeRunDirs.some((dir) => targetAllowedByRun(logical, dir))
  })
}

async function evaluatePermission(ev: PermissionEvaluation, getActiveRunDirs: ActiveRunDirsProvider): Promise<void> {
  if (!ev || typeof ev !== "object") return
  const role = normalizeRole(ev.agent)
  if (!role) return
  const action = typeof ev.action === "string" ? ev.action : ""

  if (READ_ONLY_SET.has(role)) {
    if (DENIED_ACTIONS.has(action)) {
      deny(ev, `team/${role} is read-only and may not use "${action}".`)
    }
    return
  }

  if (SPEC_ONLY_SET.has(role)) {
    if (action === "subagent") {
      deny(ev, `team/${role} may not dispatch subagents.`)
      return
    }
    if (action === "edit") {
      const activeRunDirs = (await getActiveRunDirs(ev.sessionID)) ?? []
      if (!specEditAllowed(ev.resources, activeRunDirs)) {
        deny(
          ev,
          `team/${role} may only edit ${SPEC_ONLY_FILES.join(", ")} inside the active run directory.`,
        )
      }
    }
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
): Promise<void> {
  if (typeof ctx?.permission?.hook !== "function") {
    throw new TypeError("teamwork: permission API unavailable — refusing to load without the read-only guardrail")
  }
  await ctx.permission.hook("evaluate", (ev: PermissionEvaluation) => evaluatePermission(ev, getActiveRunDirs))
}
