// tools/util.ts — small shared helpers for the four 1.0.0 gap-bridge tools.
//
// Why this exists: `run.ts`, `peer.ts`, and `worktree.ts` all need the same two
// primitives — a containment predicate that compares path *components*, and an
// atomic temp-file-then-rename write that never leaves a partial artifact.
// `run-store.ts` keeps its private copies; this module is the shared one for
// the tool layer so the semantics cannot drift.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies:
// importable by Node's native type stripping.
//
// Security posture:
// - `isContained`/`isWithin` compare whole path components. A sibling named
//   `..xdg` is inside the parent; only a real `..` component escapes. This is
//   deliberately NOT `relative(...).startsWith("..")`, which rejects safe
//   siblings and is the failure mode the run already fixed in `run-store.ts`.
// - `realpathAllowMissing` canonicalizes the nearest existing ancestor so an
//   absent directory can still be compared against a trust root before it is
//   created.
// - `atomicWrite` writes with `O_EXCL` in the target directory and renames into
//   place, so a reader never observes a partial file and two writers cannot
//   interleave.

import { randomBytes } from "node:crypto"
import { realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { realpathSync as realpathNativeSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"

/** Normalize separators for comparison: Windows git emits `/`, Node `\`. */
function normSep(p: string): string {
  return sep === "\\" ? p.replaceAll("/", "\\") : p
}

/**
 * True when two paths denote the same location. On Windows both sides are
 * canonicalized with realpath first: git prints `/` paths while Node
 * realpaths use `\`, and temp dirs carry 8.3 short names (`RUNNER~1`) that
 * only realpath expands to the long form. Falls back to normalized lexical
 * comparison when a path cannot be resolved.
 */
export function samePath(a: string, b: string): boolean {
  const x = normSep(a)
  const y = normSep(b)
  if (process.platform === "win32") {
    // realpathSync throws on a missing/junctioned component; fall back to the
    // nearest-existing-ancestor canonical form instead of lexical compare so
    // 8.3 short names (RUNNER~1) still expand to the long form git reports.
    // fs.realpath.native expands 8.3 names; plain realpathSync keeps RUNNER~1.
    const canon = (v: string): string => {
      try { return realpathNativeSync(v) } catch { return realpathAllowMissing(v) }
    }
    return canon(x).toLowerCase() === canon(y).toLowerCase()
  }
  return x === y
}

/** True when `child` is a strict descendant of `parent` (component-aware). */
export function isContained(child: string, parent: string): boolean {
  const rel = relative(normSep(parent), normSep(child))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** True when `child` is `parent` or a strict descendant of it. */
export function isWithin(child: string, parent: string): boolean {
  return samePath(child, parent) || isContained(child, parent)
}


/**
 * Canonical path for a target that may not exist yet: realpath the nearest
 * existing ancestor and re-append the missing segments.
 */
export function realpathAllowMissing(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    const parent = dirname(target)
    if (parent === target) return target
    return join(realpathAllowMissing(parent), basename(target))
  }
}

/**
 * Write `content` to `target` atomically: a uniquely named temp file in the
 * same directory is written with `O_EXCL` and then renamed over the target.
 * The caller is responsible for proving that `target` is inside its run root.
 */
export function atomicWrite(target: string, content: string, mode: number): void {
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" })
    renameSync(tmp, target)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // best effort: the original error is the one worth surfacing
    }
    throw err
  }
}
