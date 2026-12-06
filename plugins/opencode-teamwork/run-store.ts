// run-store.ts — outside-repo XDG run directory store.
//
// All Teamwork run state lives outside the target git repository at
// `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`, where `projectKey`
// is a 12-char sha256 prefix of the target root's realpath. Nothing this module
// writes ever appears under the repo root, so runs cannot pollute git status,
// diffs, or packaging.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies:
// importable by Node's native type stripping.
//
// Security posture:
// - `teamworkDataDir()` is the trust root. It is canonicalized with `realpath`
//   and `<dataDir>/<projectKey>` is `lstat`-checked: a symlink or a non-directory
//   there is refused before any run work, so a planted project-dir link cannot
//   redefine the containment root or write through into the target repository.
// - `RUN_ID` is a strict allowlist regex; `..`, absolute ids, and separators
//   are refused before touching the filesystem.
// - `resolveRun` refuses symlinked run dirs and re-checks containment with
//   `realpath` so a swapped directory cannot escape `<dataDir>/<projectKey>`.
// - `ORIGINAL_REQUEST.md` is written through a uniquely named temp file in the
//   same directory and renamed into place, so a reader never sees a partial
//   file and concurrent writers cannot interleave.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { clean } from "./text-utils.ts"

/** Canonical run-directory name: `YYYYMMDD-HHMMSS-<suffix>`. */
export const RUN_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,32}$/

/** The four run artifacts an `agy` `swe_team` run owns. */
export const RUN_FILES = Object.freeze({
  request: "ORIGINAL_REQUEST.md",
  spec: "SPEC.md",
  peers: "PEERS.md",
  gateResult: "GATE_RESULT.md",
})

type RunPaths = {
  request: string
  spec: string
  peers: string
  gateResult: string
}

type RunRef = {
  runId: string
  runDir: string
  paths: RunPaths
}

type RunListEntry = RunRef & {
  hasSpec: boolean
  hasPeers: boolean
  hasGateResult: boolean
}

/** `<XDG_DATA_HOME|~/.local/share>/opencode/teamwork`. Read from env per call. */
export function teamworkDataDir(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "opencode", "teamwork")
}

/** 12-char lowercase sha256 prefix of `realpathSync(root)`. */
export function projectKey(root: string): string {
  const real = realpathSync(root)
  return createHash("sha256").update(real).digest("hex").slice(0, 12)
}

function runPaths(runDir: string): RunPaths {
  return {
    request: join(runDir, RUN_FILES.request),
    spec: join(runDir, RUN_FILES.spec),
    peers: join(runDir, RUN_FILES.peers),
    gateResult: join(runDir, RUN_FILES.gateResult),
  }
}

function runRef(runId: string, runDir: string): RunRef {
  return { runId, runDir, paths: runPaths(runDir) }
}

/** `lstat` without following symlinks; `undefined` when the path is absent. */
function lstatOrNull(target: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined
    throw err
  }
}

/**
 * Canonical path for a target that may not exist yet: realpath the nearest
 * existing ancestor and re-append the missing segments. Used to compare the
 * (possibly absent) data directory against the repo root before creating it.
 */
function realpathAllowMissing(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    const parent = dirname(target)
    if (parent === target) return target
    return join(realpathAllowMissing(parent), basename(target))
  }
}

// fs.realpathSync.native expands 8.3 names; plain keeps RUNNER~1.
const realpathNativeSync: (p: string) => string =
  (realpathSync as unknown as { native: (p: string) => string }).native

/** Normalize separators: Windows git emits `/`, Node realpaths use `\`. */
function normSep(p: string): string {
  return sep === "\\" ? p.replaceAll("/", "\\") : p
}

/** Windows case/separator-insensitive equality (git `/` vs Node `\`, 8.3 names). */
function samePath(a: string, b: string): boolean {
  const x = normSep(a)
  const y = normSep(b)
  const canon = (v: string): string => {
    try { return realpathNativeSync(v) } catch { return realpathAllowMissing(v) }
  }
  const cx = canon(x)
  const cy = canon(y)
  if (process.platform === "win32") return cx.toLowerCase() === cy.toLowerCase()
  return cx === cy
}

/** True when `child` is `parent` or lies beneath it. */
function isWithin(child: string, parent: string): boolean {
  return samePath(child, parent) || isContained(child, parent)
}

/**
 * Canonicalize and validate `<realDataDir>/<projectKey(root)>`.
 *
 * `teamworkDataDir()` is the trust root: a `<projectKey>` entry that is a
 * symlink or not a plain directory is refused (throws) rather than allowed to
 * redefine the containment root. When `create` is true the data dir and the
 * project dir are created here (never recursively through an existing link);
 * otherwise a missing project dir yields `undefined`.
 */
function canonicalProjectDir(root: string, create: boolean): string | undefined {
  const realRoot = realpathSync(root)
  const dataDir = teamworkDataDir()

  // Never write runs inside the target repository, even before `mkdir`: a
  // redirected XDG_DATA_HOME under `root` must fail closed with zero writes.
  if (isWithin(realpathAllowMissing(dataDir), realRoot)) {
    throw new Error("run-store: refused data directory located inside the target repository")
  }

  if (create) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  if (!existsSync(dataDir)) return undefined

  // The canonical trust root: every project/run path must stay inside it.
  const realData = realpathSync(teamworkDataDir())
  if (isWithin(realData, realRoot)) {
    throw new Error("run-store: refused data directory located inside the target repository")
  }
  const projectDir = join(realData, projectKey(root))

  const existing = lstatOrNull(projectDir)
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("run-store: refused project dir that is a symlink")
    if (!existing.isDirectory()) throw new Error("run-store: refused project dir that is not a directory")
    if (!isContained(realpathSync(projectDir), realData)) {
      throw new Error("run-store: refused project dir that escapes the data directory")
    }
    return projectDir
  }

  if (!create) return undefined

  // Create exactly one level under the canonical data root and re-check that
  // what appeared is a real directory still inside `<dataDir>`.
  mkdirSync(projectDir, { mode: 0o700 })
  const created = lstatSync(projectDir)
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error("run-store: refused project dir that is a symlink")
  }
  if (!isContained(realpathSync(projectDir), realData)) {
    throw new Error("run-store: refused project dir that escapes the data directory")
  }
  return projectDir
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0")
}

/** `YYYYMMDD-HHMMSS-<8 hex>` in UTC; matches `RUN_ID`. */
function newRunId(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  return `${date}-${time}-${randomBytes(4).toString("hex")}`
}

/**
 * Create a new run directory with mode `0o700` and write the request verbatim.
 * Retries on the (astronomically unlikely) run-id collision.
 */
export function createRun(root: string, requestText: string, sessionId?: string): RunRef {
  if (typeof requestText !== "string") throw new Error("run-store: requestText must be a string")

  const projectDir = canonicalProjectDir(root, true)
  if (!projectDir) throw new Error("run-store: could not create the project directory")

  let runId = ""
  let runDir = ""
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = newRunId()
    const candidateDir = join(projectDir, candidate)
    try {
      mkdirSync(candidateDir, { mode: 0o700 })
      runId = candidate
      runDir = candidateDir
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        lastError = err
        continue
      }
      throw err
    }
  }
  if (!runDir) throw new Error(`run-store: could not allocate a unique run id: ${lastError instanceof Error ? lastError.message : "unknown error"}`)

  // mkdir mode is subject to umask; pin it explicitly.
  chmodSync(runDir, 0o700)

  const paths = runPaths(runDir)
  atomicWrite(paths.request, requestText, 0o600)

  if (typeof sessionId === "string" && sessionId.trim()) {
    atomicWrite(
      join(runDir, ".meta.json"),
      JSON.stringify({ runId, rootSessionId: sessionId, createdAt: new Date().toISOString() }, null, 2) + "\n",
      0o600,
    )
  }

  return runRef(runId, runDir)
}

/** Temp-file-then-rename in the same directory; the target is never partial. */
function atomicWrite(target: string, content: string, mode: number): void {
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" })
    renameSync(tmp, target)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw err
  }
}

function isContained(child: string, parent: string): boolean {
  // Exact boundary: a sibling component whose name merely begins with ".."
  // (for example `<root>/..xdg`) is still inside `parent`; only the whole
  // component `..` and a leading `../` escape.
  const rel = relative(normSep(parent), normSep(child))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** True when `target` is an existing regular file reached without following a link. */
function isRegularFile(target: string): boolean {
  try {
    return lstatSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * Resolve a run directory, refusing anything that is not a plain child directory
 * of `<dataDir>/<projectKey>`. Throws on any violation.
 */
export function resolveRun(root: string, runId: string): RunRef {
  const label = clean(runId, 40)
  if (typeof runId !== "string" || !RUN_ID.test(runId)) {
    throw new Error(`run-store: refused invalid run id "${label}"`)
  }
  if (isAbsolute(runId) || runId.includes("..") || runId.includes("/") || runId.includes("\\") || runId.includes("\0")) {
    throw new Error("run-store: refused run id that escapes the project directory")
  }

  const projectDir = canonicalProjectDir(root, false)
  if (!projectDir) throw new Error(`run-store: run "${label}" does not exist`)
  const runDir = join(projectDir, runId)

  let stat
  try {
    stat = lstatSync(runDir)
  } catch {
    throw new Error(`run-store: run "${label}" does not exist`)
  }
  if (stat.isSymbolicLink()) throw new Error("run-store: refused run dir that is a symlink")
  if (!stat.isDirectory()) throw new Error("run-store: refused run path that is not a directory")

  // Containment baseline is the canonical data dir as well as the project dir,
  // so a run cannot escape either root even if the project dir were retargeted.
  const realData = realpathSync(teamworkDataDir())
  const realProject = realpathSync(projectDir)
  const realRun = realpathSync(runDir)
  if (!isContained(realProject, realData) || !isContained(realRun, realProject) || !isContained(realRun, realData)) {
    throw new Error("run-store: refused run dir that escapes the data directory")
  }

  return runRef(runId, runDir)
}

/**
 * List existing runs newest-first. Run ids embed a sortable UTC timestamp, so a
 * descending id sort is chronological. Symlinked entries are skipped.
 */
export function listRuns(root: string): RunListEntry[] {
  let projectDir: string | undefined
  try {
    projectDir = canonicalProjectDir(root, false)
  } catch {
    // A tampered project dir (symlink, non-directory, or escape) is never
    // enumerated; refuse to list rather than follow it.
    return []
  }
  if (!projectDir) return []

  // Containment baseline for enumeration is the canonical data dir, not only
  // the project dir, so a retargeted project dir cannot leak foreign runs.
  let realData: string
  try {
    realData = realpathSync(teamworkDataDir())
  } catch {
    return []
  }

  const entries: RunListEntry[] = []
  for (const name of readdirSync(projectDir)) {
    if (!RUN_ID.test(name)) continue
    const runDir = join(projectDir, name)
    let stat
    try {
      stat = lstatSync(runDir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue // skips symlinks and files
    let realRun: string
    try {
      realRun = realpathSync(runDir)
    } catch {
      continue
    }
    if (!isContained(realRun, realData)) continue
    entries.push({
      ...runRef(name, runDir),
      // Non-follow flags: a symlinked SPEC.md/PEERS.md/GATE_RESULT.md is not
      // evidence that the artifact exists, so only regular files count.
      hasSpec: isRegularFile(join(runDir, RUN_FILES.spec)),
      hasPeers: isRegularFile(join(runDir, RUN_FILES.peers)),
      hasGateResult: isRegularFile(join(runDir, RUN_FILES.gateResult)),
    })
  }

  entries.sort((a, b) => {
    if (a.runId < b.runId) return 1
    if (a.runId > b.runId) return -1
    return 0
  })
  return entries
}

type AttachedInput = {
  path: string
  resolvedPath: string
  bytes: number
  lines: number
}

const MAX_ATTACHED_INPUTS = 20
const MAX_REQUEST_FILE_BYTES = 200 * 1024

/**
 * Validate and stat attached input files (e.g. large spec/prompt files).
 * Resolves relative paths against `root`, refuses symlinks and non-files.
 */
function countLinesAccurate(file: string, size: number): number {
  if (size === 0) return 0
  let fd: number | undefined
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const chunkSize = 64 * 1024
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, size))
    let lines = 0
    let lastByte = 0x0a
    let n: number
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      for (let i = 0; i < n; i += 1) {
        if (buf[i] === 0x0a) lines += 1
      }
      lastByte = buf[n - 1]
    }
    return lastByte === 0x0a ? lines : lines + 1
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function inspectSingleInput(realRoot: string, raw: unknown): AttachedInput {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    throw new Error("run-store: invalid attached input path")
  }
  const trimmed = raw.trim()
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(realRoot, trimmed)
  const st = lstatOrNull(candidate)
  if (!st) throw new Error(`run-store: attached input not found: ${clean(raw, 80)}`)
  if (st.isSymbolicLink()) throw new Error(`run-store: refused symlinked input: ${clean(raw, 80)}`)
  if (!st.isFile()) throw new Error(`run-store: attached input is not a regular file: ${clean(raw, 80)}`)
  const real = realpathSync(candidate)
  const lines = countLinesAccurate(real, st.size)
  return { path: trimmed, resolvedPath: real, bytes: st.size, lines }
}

export function inspectAttachedInputs(root: string, inputs: readonly string[]): AttachedInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0) return []
  if (inputs.length > MAX_ATTACHED_INPUTS) {
    throw new Error(`run-store: at most ${MAX_ATTACHED_INPUTS} attached inputs allowed`)
  }
  const realRoot = realpathSync(root)
  return inputs.map((raw) => inspectSingleInput(realRoot, raw))
}

function sanitizeMarkdownCodePath(value: string): string {
  return value.replace(/[`\\\x00-\x1f\x7f]/g, (ch) => (ch === "`" ? "'" : " "))
}

export function formatAttachedInputsBlock(inputs: readonly AttachedInput[]): string {
  if (inputs.length === 0) return ""
  const rows = inputs.map(
    (item) => `- \`${sanitizeMarkdownCodePath(item.resolvedPath)}\` (${item.bytes} bytes, ${item.lines} lines)`,
  )
  return `\n\n## Attached Inputs\n\n${rows.join("\n")}`
}

function handleLockContention(lockPath: string, deadline: number): void {
  const st = lstatOrNull(lockPath)
  if (st?.isSymbolicLink()) throw new Error("run-store: refused symlinked request lock")
  if (st && Date.now() - st.mtimeMs > 10_000) {
    try {
      rmSync(lockPath, { force: true })
      return
    } catch {}
  }
  if (Date.now() >= deadline) throw new Error("run-store: timed out waiting for request lock")
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
}

function acquireRequestLock(lockPath: string): void {
  const deadline = Date.now() + 2000
  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      closeSync(fd)
      return
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err
      handleLockContention(lockPath, deadline)
    }
  }
}

export function appendFollowUp(
  runDir: string,
  text: string,
  inputs: readonly AttachedInput[] = [],
): { bytes: number; timestamp: string } {
  const target = join(runDir, RUN_FILES.request)
  const lockPath = join(runDir, ".request.lock")
  acquireRequestLock(lockPath)
  try {
    if (!fsConstants.O_NOFOLLOW) {
      const st = lstatOrNull(target)
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        throw new Error("run-store: ORIGINAL_REQUEST.md is missing or a symlink")
      }
    }
    let fd: number | undefined
    let existing = ""
    try {
      fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw new Error("run-store: ORIGINAL_REQUEST.md is not a regular file")
      if (stat.size > MAX_REQUEST_FILE_BYTES) {
        throw new Error("run-store: ORIGINAL_REQUEST.md exceeds 200 KB cap")
      }
      const buf = Buffer.alloc(stat.size)
      let total = 0
      while (total < stat.size) {
        const n = readSync(fd, buf, total, stat.size - total, null)
        if (n === 0) break
        total += n
      }
      existing = buf.subarray(0, total).toString("utf8")
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }

    const stamp = new Date().toISOString()
    const block = `\n\n---\n\n## Follow-up (${stamp})\n\n${text.trim()}${formatAttachedInputsBlock(inputs)}\n`
    const next = existing.trimEnd() + block
    if (Buffer.byteLength(next, "utf8") > MAX_REQUEST_FILE_BYTES) {
      throw new Error("run-store: ORIGINAL_REQUEST.md would exceed 200 KB cap")
    }
    atomicWrite(target, next, 0o600)
    return { bytes: Buffer.byteLength(next, "utf8"), timestamp: stamp }
  } finally {
    try {
      rmSync(lockPath, { force: true })
    } catch {}
  }
}
