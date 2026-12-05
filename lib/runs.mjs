// lib/runs.mjs — XDG run-store readers shared by the CLI and tests.
//
// All Teamwork run state lives outside the target git repository at
// `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`, where `projectKey`
// is the 12-char sha256 prefix of the target root's realpath. This module is
// the dependency-free (.mjs, Node >= 18) mirror of the path logic in
// `plugins/opencode-teamwork/run-store.ts`: the two files intentionally
// duplicate the three tiny helpers (`teamworkDataDir`, `projectKey`,
// containment) instead of importing `.ts` from `.mjs`, which would break
// plain-Node consumers.
//
// Security posture (mirrors run-store.ts):
// - `teamworkDataDir()` is the trust root. A data directory located inside the
//   target repository is refused fail-closed with zero reads.
// - `<projectKey>` entries that are symlinks or non-directories are skipped,
//   never followed; run dirs are re-checked with realpath containment.
// - `RUN_ID` is a strict allowlist; `..`, absolute ids and separators never
//   reach the filesystem.
// - This module never reads `.opencode/teamwork` as a run store.

import { createHash } from "node:crypto"
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { execFileSync } from "node:child_process"
import { readBoundedWithin } from "./bounded-read.mjs"
import { resolveTrustedExecutable } from "./exec-path.mjs"

/** Canonical run-directory name: `YYYYMMDD-HHMMSS-<suffix>`. */
export const RUN_ID = /^[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,32}$/

/** Legacy/worktree entry names (old session ids as well as RUN_IDs). */
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/

/** The run artifacts an XDG run dir may carry. */
export const RUN_FILES = Object.freeze({
  request: "ORIGINAL_REQUEST.md",
  spec: "SPEC.md",
  peers: "PEERS.md",
  gateResult: "GATE_RESULT.md",
})

const MAX_META_BYTES = 64 * 1024

/** `<XDG_DATA_HOME|~/.local/share>/opencode/teamwork`. Read from env per call. */
export function teamworkDataDir() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "opencode", "teamwork")
}

/** 12-char lowercase sha256 prefix of `realpathSync(root)`. */
export function projectKey(root) {
  const real = realpathSync(root)
  return createHash("sha256").update(real).digest("hex").slice(0, 12)
}

/**
 * Canonical path for a target that may not exist yet: realpath the nearest
 * existing ancestor and re-append the missing segments. Used to compare the
 * (possibly absent) data directory against the repo root before touching it.
 */
function realpathAllowMissing(target) {
  try {
    return realpathSync(target)
  } catch {
    // Manual parent split to avoid importing dirname/basename.
    const idx = target.replace(/[/\\]+$/, "").search(/[/\\][^/\\]*$/)
    if (idx < 0) return target
    const parent = target.slice(0, idx) || (isAbsolute(target) ? sep : ".")
    if (parent === target) return target
    return join(realpathAllowMissing(parent), target.slice(idx + 1))
  }
}

/** True when `child` is strictly beneath `parent` (whole-component `..` only). */
function isContained(child, parent) {
  const rel = relative(parent, child)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** True when `child` is `parent` itself or lies beneath it. */
function isWithin(child, parent) {
  return child === parent || isContained(child, parent)
}

/**
 * Canonicalize and validate `<realDataDir>/<projectKey(root)>`.
 * Throws when the data directory is located inside the target repository
 * (fail closed, zero writes); returns undefined when the project dir is
 * absent and `create` is false.
 */
function canonicalProjectDir(root, create) {
  const realRoot = realpathSync(root)
  const dataDir = teamworkDataDir()

  // Never read runs from inside the target repository: a redirected
  // XDG_DATA_HOME under `root` fails closed before any read.
  if (isWithin(realpathAllowMissing(dataDir), realRoot)) {
    throw new Error("runs: refused data directory located inside the target repository")
  }

  let realData
  try {
    realData = realpathSync(teamworkDataDir())
  } catch {
    return undefined
  }
  if (isWithin(realData, realRoot)) {
    throw new Error("runs: refused data directory located inside the target repository")
  }
  void create
  const projectDir = join(realData, projectKey(root))

  let existing
  try {
    existing = lstatSync(projectDir)
  } catch (err) {
    if (err?.code === "ENOENT") return undefined
    throw err
  }
  if (existing.isSymbolicLink()) throw new Error("runs: refused project dir that is a symlink")
  if (!existing.isDirectory()) throw new Error("runs: refused project dir that is not a directory")
  if (!isContained(realpathSync(projectDir), realData)) {
    throw new Error("runs: refused project dir that escapes the data directory")
  }
  return projectDir
}

/** True when `target` is an existing regular file reached without following a link. */
function isRegularFile(target) {
  try {
    return lstatSync(target).isFile()
  } catch {
    return false
  }
}

/** Resolve a run directory; null when it is missing, linked, or escaping. */
function runRealOf(projectDir, realData, name) {
  if (!RUN_ID.test(name)) return null
  const runDir = join(projectDir, name)
  let stat
  try {
    stat = lstatSync(runDir)
  } catch {
    return null
  }
  if (!stat.isDirectory()) return null // skips symlinks and files
  let realRun
  try {
    realRun = realpathSync(runDir)
  } catch {
    return null
  }
  if (!isContained(realRun, realData) || !isContained(realRun, realpathSync(projectDir))) return null
  return { runDir, realRun }
}

function filePresence(runDir) {
  const presence = {}
  for (const [key, file] of Object.entries(RUN_FILES)) {
    presence[key] = isRegularFile(join(runDir, file))
  }
  return presence
}

/**
 * List XDG runs for a project root, newest-first (run ids embed a sortable
 * UTC timestamp, so a descending id sort is chronological). A tampered or
 * repo-redirected store lists as empty rather than being followed.
 */
export function listTeamworkRuns(projectRoot = process.cwd()) {
  let projectDir
  try {
    projectDir = canonicalProjectDir(projectRoot, false)
  } catch {
    return []
  }
  if (!projectDir) return []

  let realData
  try {
    realData = realpathSync(teamworkDataDir())
  } catch {
    return []
  }

  let entries
  try {
    entries = readdirSync(projectDir)
  } catch {
    return []
  }

  const runs = []
  for (const name of entries) {
    const resolved = runRealOf(projectDir, realData, name)
    if (!resolved) continue
    const { runDir } = resolved
    let mtime = 0
    try {
      mtime = lstatSync(runDir).mtimeMs
    } catch {}
    const files = filePresence(runDir)
    runs.push({
      runId: name,
      path: runDir,
      hasRequest: files.request,
      hasSpec: files.spec,
      hasPeers: files.peers,
      hasGateResult: files.gateResult,
      updatedAt: new Date(mtime).toISOString(),
      mtime,
    })
  }
  runs.sort((a, b) => (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0))
  return runs
}

/**
 * Inspect one XDG run: metadata (`.meta.json` when present) plus artifact
 * presence. Returns `{ error }` when the run is not resolvable.
 */
export function inspectTeamworkRun(projectRoot = process.cwd(), runId = undefined) {
  const runs = listTeamworkRuns(projectRoot)
  if (!runs.length) return { error: "No Teamwork runs found." }
  const target = runId ? runs.find((r) => r.runId === runId) : runs[0]
  if (!target) return { error: `Run "${runId}" not found.` }

  let meta
  const read = readBoundedWithin(target.path, join(target.path, ".meta.json"), MAX_META_BYTES)
  if (read.status === "ok") {
    try {
      meta = JSON.parse(read.text)
    } catch {
      meta = undefined
    }
  }
  return {
    run: target,
    meta,
    files: {
      request: target.hasRequest,
      spec: target.hasSpec,
      peers: target.hasPeers,
      gateResult: target.hasGateResult,
    },
  }
}

// --- worktree pruning -------------------------------------------------------

/**
 * A worktree entry is finished when its XDG run dir is gone (stale) or
 * carries a GATE_RESULT.md. A run that still exists without a gate result is
 * live and blocks pruning unless `--force` overrides it. Entries that are not
 * RUN_IDs (legacy session ids) have no XDG run to consult and count as
 * finished.
 */
function runIsFinished(projectRoot, entry) {
  if (!RUN_ID.test(entry)) return true
  let projectDir
  try {
    projectDir = canonicalProjectDir(projectRoot, false)
  } catch {
    return false // unreadable store fails closed: not provably finished
  }
  if (!projectDir) return true // no store at all: every entry is stale
  const runDir = join(projectDir, entry)
  let stat
  try {
    stat = lstatSync(runDir)
  } catch {
    return true // run dir gone: stale worktree
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return true
  return isRegularFile(join(runDir, RUN_FILES.gateResult))
}

function removeEntryWorktrees(entryPath, execGit, root) {
  let subdirs
  try {
    subdirs = readdirSync(entryPath)
  } catch {
    return
  }
  for (const sub of subdirs) {
    if (sub === "." || sub === "..") continue
    const subPath = join(entryPath, sub)
    // Never follow a symlink out of the worktrees root: a symlinked child
    // must not reach `git worktree remove`, which would act on the target.
    let stat
    try {
      stat = lstatSync(subPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) continue
    if (!isWithin(subPath, root)) continue
    execGit(["worktree", "remove", "--force", subPath])
  }
}

export function pruneTeamworkWorktrees(projectRoot = process.cwd(), options = {}) {
  const base = process.env.TEAMWORK_WORKTREES_DIR || resolve(projectRoot, "..", ".teamwork-worktrees")
  try {
    if (!lstatSync(base).isDirectory()) return { count: 0, removed: [], refused: [], forced: [] }
  } catch {
    return { count: 0, removed: [], refused: [], forced: [] }
  }

  const execGit = (args) => {
    const gitBin = resolveTrustedExecutable("git")
    if (!gitBin) return ""
    try {
      return execFileSync(gitBin, args, { cwd: projectRoot, encoding: "utf8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }).trim()
    } catch {
      return ""
    }
  }

  const removed = []
  const refused = []
  const forced = []
  try {
    const entries = readdirSync(base)
    for (const entry of entries) {
      if (!SESSION_ID.test(entry)) continue
      if (options.sessionId && entry !== options.sessionId) continue

      const entryPath = join(base, entry)
      // Lstat every entry and never follow a symlink out of the worktrees
      // root (mirrors runRealOf): a symlinked entry is skipped, never pruned,
      // so `git worktree remove` and rmSync can only touch real entry dirs.
      let entryStat
      try {
        entryStat = lstatSync(entryPath)
      } catch {
        continue
      }
      if (entryStat.isSymbolicLink()) continue
      if (!isWithin(entryPath, base)) continue
      const finished = runIsFinished(projectRoot, entry)
      if (!options.all && !options.sessionId && !finished) continue

      if (!finished) {
        const detail = `run ${entry} is still active (no ${RUN_FILES.gateResult} in the XDG run dir)`
        if (options.force !== true) {
          refused.push({ sessionId: entry, reason: detail })
          continue
        }
        forced.push({
          sessionId: entry,
          reason:
            typeof options.reason === "string" && options.reason.trim()
              ? options.reason.trim().slice(0, 200)
              : `--force: ${detail}`,
        })
      }

      removeEntryWorktrees(entryPath, execGit, base)

      try {
        rmSync(entryPath, { recursive: true, force: true })
        removed.push(entry)
      } catch {}
    }
    execGit(["worktree", "prune"])
  } catch {}

  return { count: removed.length, removed, refused, forced }
}
