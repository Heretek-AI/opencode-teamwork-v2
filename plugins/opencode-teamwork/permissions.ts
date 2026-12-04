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

import { realpathSync } from "node:fs"
import { basename, isAbsolute, relative, resolve } from "node:path"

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

function realish(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function isContained(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

/**
 * A spec-only edit is allowed only when every target resolves inside one of the
 * active run directories *and* names one of the allowed spec artifacts. Symlinks
 * are resolved, so a link to an outside file is denied.
 */
function specEditAllowed(resources: unknown, activeRunDirs: readonly string[]): boolean {
  const paths = resourcePaths(resources)
  if (paths.length === 0 || activeRunDirs.length === 0) return false
  return paths.every((resource) => {
    const logical = resolve(resource)
    if (!SPEC_ONLY_FILE_SET.has(basename(logical))) return false
    const realParentDirs = activeRunDirs.map((dir) => realish(dir))
    return realParentDirs.some((dir) => isContained(realish(logical), dir))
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
 * Register the `evaluate` hook. Feature-detected so a host without
 * `ctx.permission.hook` continues loading; the agent prompts still carry the
 * same policy as a second layer.
 */
export async function registerPermissionHooks(
  ctx: PermissionContext,
  getActiveRunDirs: ActiveRunDirsProvider,
): Promise<void> {
  if (typeof ctx?.permission?.hook !== "function") return
  await ctx.permission.hook("evaluate", (ev: PermissionEvaluation) => evaluatePermission(ev, getActiveRunDirs))
}
