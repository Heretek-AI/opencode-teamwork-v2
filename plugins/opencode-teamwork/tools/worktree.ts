// tools/worktree.ts — `teamwork_worktree` (setup | diff | merge | cleanup).
//
// Deterministic git-worktree isolation for a run. Worktrees never live inside
// the target repository: the base is `${TEAMWORK_WORKTREES_DIR}` when set, else
// `<xdgData>/opencode/teamwork-worktrees`, and each run gets
// `<base>/<runId>/{sentinel,<taskId>,verifier-<taskId>}`.
//
// Ported from the legacy `tools.ts` git helpers with the containment made
// component-aware (a sibling named `..repo` is inside the base; only a real
// `..` escapes) and with the target-path checks run BEFORE any mkdir / rmSync /
// `git worktree add`.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { resolveTrustedExecutable } from "../../../lib/exec-path.mjs"
import { resolveRun, teamworkDataDir } from "../run-store.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite, isContained, isWithin, realpathAllowMissing, samePath } from "./util.ts"

const WORKTREE_ACTIONS = ["setup", "diff", "merge", "cleanup"]
const ROLES = ["sentinel", "worker", "verifier"]
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_BOOTSTRAP_BYTES = 16_384
const MAX_BOOTSTRAP_ENTRIES = 32
const MAX_BOOTSTRAP_PATH_LEN = 256

/** Worktree base: env override, else `<xdgData>/opencode/teamwork-worktrees`. */
export function teamworkWorktreesDir(): string {
  const override = process.env.TEAMWORK_WORKTREES_DIR?.trim()
  if (override) return resolve(override)
  return join(dirname(teamworkDataDir()), "teamwork-worktrees")
}

type GitResult = { stdout: string; stderr: string; code: number }

function execGit(args: string[], cwd: string): GitResult {
  const gitBin = resolveTrustedExecutable("git")
  if (!gitBin) return { stdout: "", stderr: "git executable not found", code: 1 }
  try {
    // Canonicalize cwd: on Windows the caller passes the 8.3 short-name temp
    // path (RUNNER~1) while git resolves its own cwd to the long name, so
    // --show-toplevel and realpathSync(target) diverged. Realpathing the cwd
    // up front keeps both sides in the same (long) form.
    let gitCwd = cwd
    if (process.platform === "win32") {
      try { gitCwd = realpathSync(cwd) } catch { gitCwd = cwd }
    }
    return {
      stdout: execFileSync(gitBin, args, { cwd: gitCwd, encoding: "utf8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }).trim(),
      stderr: "",
      code: 0,
    }
  } catch (err: any) {
    return {
      stdout: String(err?.stdout ?? "").trim(),
      stderr: String(err?.stderr ?? err?.message ?? "").trim(),
      code: typeof err?.status === "number" ? err.status : 1,
    }
  }
}

function containmentError(parent: string, child: string): string | undefined {
  if (!isContained(resolve(child), resolve(parent))) return "refused: target path escapes the worktrees base"
  return undefined
}

/**
 * Prove every existing component from `base` down to `target` is a real
 * directory, so a pre-planted `<base>/<runId>` (or deeper) symlink cannot
 * redirect a mkdir/rmSync/git call at a victim. Mirrors the M3
 * `canonicalProjectDir` trust-root pattern:
 *
 * - `base` is the trust anchor and may itself be a symlink chosen by the
 *   operator; it is resolved with `realpathAllowMissing`.
 * - Every component *under* the base is lstat-checked. A symlink or a
 *   non-directory is refused before any filesystem mutation.
 * - Missing trailing components are allowed (they are about to be created),
 *   but the nearest existing ancestor must have passed and the canonicalized
 *   target must still be contained in the canonical base.
 */
function validateBaseDirectory(resolvedBase: string): string | undefined {
  if (!existsSync(resolvedBase)) return undefined
  const realBase = realpathAllowMissing(resolvedBase)
  let baseStat
  try {
    baseStat = lstatSync(realBase)
  } catch {
    return "refused: the worktrees base is not accessible"
  }
  return baseStat.isDirectory() ? undefined : "refused: the worktrees base is not a directory"
}

function validateRelativeComponents(resolvedBase: string, rel: string): string | undefined {
  let current = resolvedBase
  for (const part of rel.split(sep)) {
    if (!part) return "refused: target path has an empty component"
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      return undefined
    }
    if (stat.isSymbolicLink()) return "refused: a worktree path component is a symlink"
    if (!stat.isDirectory()) return "refused: a worktree path component is not a directory"
  }
  return undefined
}

function sealedPathError(base: string, target: string): string | undefined {
  const resolvedBase = resolve(base)
  const resolvedTarget = resolve(target)
  if (!samePath(resolvedTarget, resolvedBase) && !isContained(resolvedTarget, resolvedBase)) {
    return "refused: target path escapes the worktrees base"
  }
  const rel = relative(resolvedBase, resolvedTarget)
  if (rel === "") return undefined
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return "refused: target path escapes the worktrees base"
  }

  const baseErr = validateBaseDirectory(resolvedBase)
  if (baseErr) return baseErr
  const compErr = validateRelativeComponents(resolvedBase, rel)
  if (compErr) return compErr

  const realBase = realpathAllowMissing(resolvedBase)
  const realTarget = realpathAllowMissing(resolvedTarget)
  if (!isWithin(realTarget, realBase)) {
    return "refused: target path escapes the worktrees base"
  }
  return undefined
}

/** Prove the worktree base is outside the target repository before any write. */
function assertBaseOutsideRoot(base: string, root: string): string | undefined {
  const realRoot = realpathSync(root)
  const realBase = realpathAllowMissing(base)
  if (isWithin(realBase, realRoot)) {
    return "refused: the worktrees base is inside the target repository"
  }
  return undefined
}

function assertTaskId(taskId: unknown): string | undefined {
  if (typeof taskId !== "string" || !TASK_ID.test(taskId) || taskId.includes("..")) return undefined
  return taskId
}

/**
 * The merge target is only ever `<base>/<runId>/sentinel`, and it must be a
 * real git worktree root reached without a symlink. There is deliberately no
 * fallback to the user's checkout.
 */
function verifiedSentinel(base: string, runWorktreesDir: string): { path?: string; error?: string } {
  const sentinelDir = join(runWorktreesDir, "sentinel")
  const seal = sealedPathError(base, sentinelDir)
  if (seal) return { error: seal }
  const escape = containmentError(runWorktreesDir, sentinelDir)
  if (escape) return { error: `${escape} (sentinel worktree)` }

  let stat
  try {
    stat = lstatSync(sentinelDir)
  } catch {
    return { error: `refused: sentinel worktree is missing at ${sentinelDir}; run setup with role "sentinel" first` }
  }
  if (stat.isSymbolicLink()) return { error: "refused: sentinel worktree path is a symlink" }
  if (!stat.isDirectory()) return { error: "refused: sentinel worktree path is not a directory" }

  try {
    const baseReal = realpathSync(runWorktreesDir)
    const sentinelReal = realpathSync(sentinelDir)
    if (!isContained(sentinelReal, baseReal)) return { error: "refused: sentinel worktree escapes the worktrees base" }
    const top = execGit(["rev-parse", "--show-toplevel"], sentinelDir)
    if (top.code !== 0) {
      return { error: `refused: sentinel worktree root check failed: ${top.stderr || top.stdout || "git rev-parse failed"}` }
    }
    if (!samePath(top.stdout, sentinelReal)) {
      return { error: `refused: sentinel worktree path is not the worktree root (git: ${top.stdout}, expected: ${sentinelReal})` }
    }
  } catch {
    return { error: "refused: sentinel worktree path is not resolvable" }
  }

  const inside = execGit(["rev-parse", "--is-inside-work-tree"], sentinelDir)
  if (inside.code !== 0 || inside.stdout !== "true") return { error: "refused: sentinel worktree path is not a git worktree" }
  return { path: sentinelDir }
}

/**
 * Prepare an existing worktree target: refuse a symlink or non-directory, and
 * remove a stale non-git directory only after the caller re-proves containment.
 */
function prepareTarget(target: string, runWorktreesDir: string): string | undefined {
  if (!existsSync(target)) return undefined
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return "refused: worktree target is a symlink"
  if (!stat.isDirectory()) return "refused: worktree target is not a directory"
  const check = execGit(["rev-parse", "--is-inside-work-tree"], target)
  if (check.code === 0 && check.stdout === "true") return undefined
  const escape = containmentError(runWorktreesDir, target)
  if (escape) return escape
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    return "refused: could not clear the stale worktree target"
  }
  // NOTE: no `git worktree prune` here. `runWorktreesDir` is not a git cwd,
  // so pruning against it is a no-op; the registered-but-deleted case is
  // pruned against the repo root (`deps.root`) before `git worktree add`.
  return undefined
}

function addWorktree(
  target: string,
  branch: string,
  createBranch: boolean,
  startPoint: string | undefined,
  label: string,
  repoRoot: string,
): string | undefined {
  const args = createBranch
    ? ["worktree", "add", "-b", branch, target, ...(startPoint ? [startPoint] : [])]
    : ["worktree", "add", target, branch]
  const res = execGit(args, repoRoot)
  if (res.code === 0) return undefined
  return `Error creating ${label} worktree: ${res.stderr || res.stdout || "git worktree add failed"}`
}

/**
 * A verifier must coexist with the worker that owns the task branch. Git
 * refuses a second checkout of the same branch, so the verifier is attached
 * detached at the worker branch (or at the run base before the worker exists).
 */
function addDetachedWorktree(target: string, ref: string, label: string, repoRoot: string): string | undefined {
  const res = execGit(["worktree", "add", "--detach", target, ref], repoRoot)
  if (res.code === 0) return undefined
  return `Error creating ${label} worktree: ${res.stderr || res.stdout || "git worktree add --detach failed"}`
}

/**
 * The ref a verifier worktree must be detached at: the worker branch when it
 * exists (so the verifier reads the worker's tree), otherwise the run base
 * (or the repo HEAD before the base branch is created).
 */
function resolveVerifierRef(repoRoot: string, branch: string, baseBranch: string): string {
  if (execGit(["rev-parse", "--verify", branch], repoRoot).code === 0) return branch
  if (execGit(["rev-parse", "--verify", baseBranch], repoRoot).code === 0) return baseBranch
  return "HEAD"
}

/** Resolve `ref` to a commit SHA in `repoRoot`, or `undefined` when unresolvable. */
function resolveRefSha(repoRoot: string, ref: string): string | undefined {
  const res = execGit(["rev-parse", ref], repoRoot)
  return res.code === 0 && res.stdout ? res.stdout : undefined
}

type ExistingWorktree = {
  branch: string
  head?: string
  detached: boolean
}

/**
 * Inspect a target that already exists. Returns `undefined` unless it is the
 * root of a real git worktree, so a plain directory or a subdirectory of some
 * other worktree is never mistaken for a ready target.
 */
function existingWorktreeState(target: string): ExistingWorktree | undefined {
  const inside = execGit(["rev-parse", "--is-inside-work-tree"], target)
  if (inside.code !== 0 || inside.stdout !== "true") return undefined
  try {
    const top = execGit(["rev-parse", "--show-toplevel"], target)
    if (top.code !== 0 || !samePath(top.stdout, target)) return undefined
  } catch {
    return undefined
  }
  const branchRes = execGit(["rev-parse", "--abbrev-ref", "HEAD"], target)
  if (branchRes.code !== 0 || !branchRes.stdout) return undefined
  const headRes = execGit(["rev-parse", "HEAD"], target)
  return {
    branch: branchRes.stdout,
    head: headRes.code === 0 ? headRes.stdout : undefined,
    detached: branchRes.stdout === "HEAD",
  }
}

/**
 * Register `teamwork_worktree`. `deps.root` is the target repository root and
 * every run id is resolved through `run-store.ts`.
 */
type SetupPlan = {
  target: string
  branch: string
  expectedBranch: string
  startPoint?: string
  detachRef?: string
  label: string
}

function buildSetupPlan(
  input: any,
  root: string,
  runId: string,
  runWorktreesDir: string,
  baseBranch: string,
): { plan?: SetupPlan; error?: string } {
  const role = typeof input?.role === "string" ? clean(input.role, 16).toLowerCase() : "worker"
  if (!ROLES.includes(role)) return { error: `Error: role must be one of ${ROLES.join(" | ")}.` }

  if (role === "sentinel") {
    return {
      plan: {
        target: join(runWorktreesDir, "sentinel"),
        branch: baseBranch,
        expectedBranch: baseBranch,
        label: "sentinel",
      },
    }
  }

  const taskId = assertTaskId(input?.taskId)
  if (!taskId) return { error: "Error: taskId is required (a safe single path segment) for worker/verifier setup." }
  if (taskId.toLowerCase() === "sentinel" || taskId.toLowerCase().startsWith("verifier-")) {
    return { error: `Error: taskId "${taskId}" is reserved (it collides with a role worktree directory).` }
  }

  const target = join(runWorktreesDir, role === "verifier" ? `verifier-${taskId}` : taskId)
  const branch = `teamwork/${runId}-${taskId}`
  const label = `${role} (${taskId})`
  if (role === "verifier") {
    return {
      plan: {
        target,
        branch,
        expectedBranch: "detached",
        detachRef: resolveVerifierRef(root, branch, baseBranch),
        label,
      },
    }
  }

  const hasBase = execGit(["rev-parse", "--verify", baseBranch], root).code === 0
  return {
    plan: {
      target,
      branch,
      expectedBranch: branch,
      startPoint: hasBase ? baseBranch : "HEAD",
      label,
    },
  }
}

function advanceDetachedVerifier(plan: SetupPlan, state: { head?: string }, root: string): { content: string } | undefined {
  const wantRef = plan.detachRef ?? "HEAD"
  const wantSha = resolveRefSha(root, wantRef)
  if (!wantSha || !state.head || state.head === wantSha) return undefined
  const advanced = execGit(["checkout", "--detach", wantRef], plan.target)
  if (advanced.code !== 0) {
    return {
      content:
        `refused: ${plan.target} is detached at ${state.head} but ${wantRef} is at ${wantSha}; ` +
        `could not advance it: ${advanced.stderr || advanced.stdout || "git checkout --detach failed"}`,
    }
  }
  return {
    content:
      `${plan.label} worktree already ready at: ${plan.target}\n` +
      `Branch: ${wantRef} (detached, refreshed ${state.head.slice(0, 12)} -> ${wantSha.slice(0, 12)})`,
  }
}

function formatBootstrapSummary(result: { applied: number; skipped: number; warnings: string[] }): string {
  if (result.applied === 0 && result.skipped === 0 && result.warnings.length === 0) return ""
  const parts: string[] = []
  if (result.applied > 0 || result.skipped > 0) {
    parts.push(`Bootstrap: ${result.applied} applied, ${result.skipped} existing`)
  }
  if (result.warnings.length > 0) {
    const warningLines = result.warnings.map((w) => `  - ${w}`).join("\n")
    parts.push(`Bootstrap warnings:\n${warningLines}`)
  }
  return `\n${parts.join("\n")}`
}

type BootstrapManifest = {
  symlinks: string[]
  copies: string[]
}

function normalizeManifestRelPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_BOOTSTRAP_PATH_LEN) return undefined
  if (trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/")) return undefined
  const parts = trimmed.split("/")
  if (parts.some((p) => !p || p === "." || p === "..")) return undefined
  return parts.join("/")
}

function formatRejectedManifestItem(item: unknown): string {
  if (typeof item === "string") return item
  try {
    return JSON.stringify(item) ?? typeof item
  } catch {
    return typeof item
  }
}

function parseBootstrapList(raw: unknown, label: string, warnings: string[]): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    warnings.push(`${label} must be an array`)
    return []
  }
  if (raw.length > MAX_BOOTSTRAP_ENTRIES) {
    warnings.push(`${label} exceeds ${MAX_BOOTSTRAP_ENTRIES} entries; truncating`)
  }
  const out: string[] = []
  for (const item of raw.slice(0, MAX_BOOTSTRAP_ENTRIES)) {
    const norm = normalizeManifestRelPath(item)
    if (!norm) {
      warnings.push(`refused invalid ${label} path: ${clean(formatRejectedManifestItem(item), 64)}`)
      continue
    }
    out.push(norm)
  }
  return out
}

function readWorktreeBootstrap(repoRoot: string): { manifest?: BootstrapManifest; warnings: string[] } {
  const warnings: string[] = []
  const dotOpencode = join(repoRoot, ".opencode")
  try {
    const dirStat = lstatSync(dotOpencode)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { warnings: ["refused: .opencode must be a regular directory to read teamwork-worktree.json"] }
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return { warnings }
    return { warnings: [`refused: could not stat .opencode (${clean(err?.message, 80)})`] }
  }

  const manifestPath = join(dotOpencode, "teamwork-worktree.json")
  let fd: number | undefined
  let rawText: string
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    fd = openSync(manifestPath, flags)
    const st = fstatSync(fd)
    if (!st.isFile()) return { warnings: ["refused: .opencode/teamwork-worktree.json is not a regular file"] }
    if (st.size > MAX_BOOTSTRAP_BYTES) {
      return { warnings: [`refused: .opencode/teamwork-worktree.json exceeds ${MAX_BOOTSTRAP_BYTES} bytes`] }
    }
    const buf = Buffer.alloc(st.size)
    readSync(fd, buf, 0, st.size, 0)
    rawText = buf.toString("utf8")
  } catch (err: any) {
    if (err?.code === "ENOENT") return { warnings }
    return { warnings: [`refused: could not read .opencode/teamwork-worktree.json (${clean(err?.message, 80)})`] }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }

  let parsed: any
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { warnings: ["refused: .opencode/teamwork-worktree.json is not valid JSON"] }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { warnings: ["refused: .opencode/teamwork-worktree.json must be a JSON object"] }
  }
  const unknown = Object.keys(parsed).filter((k) => k !== "symlinks" && k !== "copies")
  if (unknown.length > 0) {
    warnings.push(`ignored unknown teamwork-worktree.json key(s): ${unknown.join(", ")}`)
  }
  const symlinks = parseBootstrapList(parsed.symlinks, "symlinks", warnings)
  const copies = parseBootstrapList(parsed.copies, "copies", warnings)
  return { manifest: { symlinks, copies }, warnings }
}

function resolveContainedSource(repoRoot: string, realRepoRoot: string, rel: string): { realSrc?: string; error?: string } {
  let current = repoRoot
  for (const part of rel.split("/")) {
    current = join(current, part)
    try {
      lstatSync(current)
    } catch {
      return { error: `missing bootstrap source "${rel}"` }
    }
  }
  try {
    const realSrc = realpathSync.native(current)
    if (!isContained(realSrc, realRepoRoot)) {
      return { error: `refused bootstrap source "${rel}": escapes repository root` }
    }
    return { realSrc }
  } catch {
    return { error: `unresolvable bootstrap source "${rel}"` }
  }
}

function checkDestAncestors(worktreeTarget: string, rel: string): string | undefined {
  const parts = rel.split("/")
  let current = worktreeTarget
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    let st
    try {
      st = lstatSync(current)
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined
      return `refused bootstrap destination "${rel}": ancestor unreadable`
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return `refused bootstrap destination "${rel}": ancestor is a symlink or non-directory`
    }
  }
  return undefined
}

function checkExistingBootstrapDest(
  kind: "symlink" | "copy",
  rel: string,
  realSrc: string,
  dest: string,
): { exists: boolean; skipped?: boolean; warning?: string } {
  let existingStat: ReturnType<typeof lstatSync>
  try {
    existingStat = lstatSync(dest)
  } catch (err: any) {
    if (err?.code === "ENOENT") return { exists: false }
    return { exists: true, warning: `refused bootstrap destination "${rel}": stat failed` }
  }
  if (kind === "symlink" && existingStat.isSymbolicLink()) {
    try {
      if (samePath(readlinkSync(dest), realSrc)) return { exists: true, skipped: true }
    } catch { /* fall through */ }
  }
  if (kind === "copy") return { exists: true, skipped: true }
  return { exists: true, warning: `skipped bootstrap ${kind} "${rel}": destination already exists` }
}

function checkNestedCopySymlink(entryPath: string, realRepoRoot: string, rel: string): string | undefined {
  try {
    const resolved = realpathSync.native(entryPath)
    if (!isWithin(resolved, realRepoRoot)) {
      return `refused bootstrap copy "${rel}": nested symlink resolves outside repository root`
    }
    return undefined
  } catch {
    return `refused bootstrap copy "${rel}": unresolvable nested symlink`
  }
}

function validateCopyTreeSymlinks(srcPath: string, realRepoRoot: string, rel: string): string | undefined {
  let st
  try {
    st = lstatSync(srcPath)
  } catch {
    return `refused bootstrap copy "${rel}": source unreadable`
  }
  if (st.isSymbolicLink()) return checkNestedCopySymlink(srcPath, realRepoRoot, rel)
  if (!st.isDirectory()) return undefined
  for (const entry of readdirSync(srcPath, { withFileTypes: true })) {
    const childPath = join(srcPath, entry.name)
    if (entry.isSymbolicLink()) {
      const err = checkNestedCopySymlink(childPath, realRepoRoot, rel)
      if (err) return err
    } else if (entry.isDirectory()) {
      const err = validateCopyTreeSymlinks(childPath, realRepoRoot, rel)
      if (err) return err
    }
  }
  return undefined
}

function copyAtomically(realSrc: string, dest: string, rel: string): string | undefined {
  const tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    cpSync(realSrc, tmp, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true })
    renameSync(tmp, dest)
    return undefined
  } catch (err: any) {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    return `failed bootstrap copy "${rel}": ${clean(err?.message, 120)}`
  }
}

function applySingleBootstrapEntry(
  kind: "symlink" | "copy",
  rel: string,
  repoRoot: string,
  realRepoRoot: string,
  worktreeTarget: string,
  realTarget: string,
): { applied?: boolean; skipped?: boolean; warning?: string } {
  const src = resolveContainedSource(repoRoot, realRepoRoot, rel)
  if (!src.realSrc) return { warning: src.error }
  const ancestorErr = checkDestAncestors(worktreeTarget, rel)
  if (ancestorErr) return { warning: ancestorErr }

  if (kind === "copy") {
    const nestedErr = validateCopyTreeSymlinks(src.realSrc, realRepoRoot, rel)
    if (nestedErr) return { warning: nestedErr }
  }

  const dest = join(worktreeTarget, ...rel.split("/"))
  if (!isContained(dest, realTarget) && !isContained(dest, worktreeTarget)) {
    return { warning: `refused bootstrap destination "${rel}": escapes worktree` }
  }

  const existing = checkExistingBootstrapDest(kind, rel, src.realSrc, dest)
  if (existing.exists) return { skipped: existing.skipped, warning: existing.warning }

  mkdirSync(dirname(dest), { recursive: true })
  if (kind === "symlink") {
    symlinkSync(src.realSrc, dest)
    return { applied: true }
  }
  const copyErr = copyAtomically(src.realSrc, dest, rel)
  if (copyErr) return { warning: copyErr }
  return { applied: true }
}

function applyWorktreeBootstrap(repoRoot: string, worktreeTarget: string): { applied: number; skipped: number; warnings: string[] } {
  const { manifest, warnings } = readWorktreeBootstrap(repoRoot)
  if (!manifest) return { applied: 0, skipped: 0, warnings }
  const realRepoRoot = realpathSync.native(repoRoot)
  const realTarget = realpathSync.native(worktreeTarget)
  let applied = 0
  let skipped = 0
  for (const rel of manifest.symlinks) {
    const res = applySingleBootstrapEntry("symlink", rel, repoRoot, realRepoRoot, worktreeTarget, realTarget)
    if (res.applied) applied += 1
    if (res.skipped) skipped += 1
    if (res.warning) warnings.push(res.warning)
  }
  for (const rel of manifest.copies) {
    const res = applySingleBootstrapEntry("copy", rel, repoRoot, realRepoRoot, worktreeTarget, realTarget)
    if (res.applied) applied += 1
    if (res.skipped) skipped += 1
    if (res.warning) warnings.push(res.warning)
  }
  return { applied, skipped, warnings }
}

function handleExistingWorktree(plan: SetupPlan, root: string): { content: string } {
  const state = existingWorktreeState(plan.target)
  if (!state) {
    return { content: `refused: ${plan.target} already exists but is not the root of a git worktree` }
  }
  const matches = plan.expectedBranch === "detached" ? state.detached : state.branch === plan.expectedBranch
  if (!matches) {
    const actual = state.detached ? "a detached HEAD" : `branch "${state.branch}"`
    const wanted = plan.expectedBranch === "detached" ? "a detached HEAD" : `branch "${plan.expectedBranch}"`
    return { content: `refused: ${plan.target} already exists on ${actual}, expected ${wanted}` }
  }
  if (plan.expectedBranch === "detached" && state.detached) {
    const advancedResult = advanceDetachedVerifier(plan, state, root)
    if (advancedResult) {
      const boot = formatBootstrapSummary(applyWorktreeBootstrap(root, plan.target))
      return { content: `${advancedResult.content}${boot}` }
    }
  }
  const shown = state.detached ? `${plan.detachRef ?? "HEAD"} (detached)` : state.branch
  const boot = formatBootstrapSummary(applyWorktreeBootstrap(root, plan.target))
  return { content: `${plan.label} worktree already ready at: ${plan.target}\nBranch: ${shown}${boot}` }
}

function handleWorktreeSetup(
  input: any,
  root: string,
  runId: string,
  base: string,
  runWorktreesDir: string,
  baseBranch: string,
): { content: string } {
  const built = buildSetupPlan(input, root, runId, runWorktreesDir, baseBranch)
  if (!built.plan) return { content: built.error! }
  const plan = built.plan

  const guardErr =
    containmentError(runWorktreesDir, plan.target) ||
    sealedPathError(base, plan.target) ||
    prepareTarget(plan.target, runWorktreesDir)
  if (guardErr) return { content: guardErr }

  try {
    mkdirSync(dirname(plan.target), { recursive: true, mode: 0o700 })
  } catch (err: any) {
    return { content: `Error: could not create the worktrees directory: ${clean(err?.message, 160)}` }
  }

  if (!existsSync(plan.target)) execGit(["worktree", "prune"], root)
  if (existsSync(plan.target)) return handleExistingWorktree(plan, root)

  if (plan.expectedBranch === "detached") {
    const failure = addDetachedWorktree(plan.target, plan.detachRef ?? "HEAD", plan.label, root)
    if (failure) return { content: failure }
    const boot = formatBootstrapSummary(applyWorktreeBootstrap(root, plan.target))
    return { content: `${plan.label} worktree ready at: ${plan.target}\nBranch: ${plan.detachRef ?? "HEAD"} (detached)${boot}` }
  }

  const branchExists = execGit(["rev-parse", "--verify", plan.branch], root).code === 0
  const failure = addWorktree(plan.target, plan.branch, !branchExists, plan.startPoint, plan.label, root)
  if (failure) return { content: failure }
  const boot = formatBootstrapSummary(applyWorktreeBootstrap(root, plan.target))
  return {
    content:
      `${plan.label} worktree ready at: ${plan.target}\n` +
      `Branch: ${plan.branch}\n` +
      `Base ref: ${plan.startPoint ?? "(existing branch)"}` +
      boot,
  }
}

function handleWorktreeDiff(root: string, runId: string, taskId: string, baseBranch: string): { content: string } {
  const branch = `teamwork/${runId}-${taskId}`
  if (execGit(["rev-parse", "--verify", branch], root).code !== 0) {
    return { content: `Error: branch "${branch}" not found.` }
  }
  const hasBase = execGit(["rev-parse", "--verify", baseBranch], root).code === 0
  const baseRef = hasBase ? baseBranch : "HEAD"
  const stat = execGit(["diff", "--stat", `${baseRef}..${branch}`], root).stdout
  const diff = execGit(["diff", "--no-color", `${baseRef}..${branch}`], root).stdout
  const bounded = diff.length > 200000 ? diff.slice(0, 200000) + "\n…(diff truncated)" : diff
  return { content: `Diff for ${taskId} (${baseRef}..${branch}):\n${stat || "No changes."}\n\n${bounded}` }
}

function writeConflictArtifact(
  runDir: string,
  taskId: string,
  runId: string,
  baseBranch: string,
  branch: string,
  conflictingFiles: string[],
): string | undefined {
  try {
    const synthesisDir = join(runDir, "synthesis")
    if (!existsSync(synthesisDir)) mkdirSync(synthesisDir, { mode: 0o700 })
    if (lstatSync(synthesisDir).isSymbolicLink()) return undefined
    const conflictArtifact = join(synthesisDir, `conflict-${taskId}.json`)
    atomicWrite(
      conflictArtifact,
      JSON.stringify(
        {
          taskId,
          runId,
          baseBranch,
          incomingBranch: branch,
          conflictingFiles: conflictingFiles.slice(0, 64),
          timestamp: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      0o600,
    )
    return conflictArtifact
  } catch {
    return undefined
  }
}

function handleMergeConflict(
  mergeRes: { stdout: string; stderr: string },
  sentinelPath: string,
  runDir: string,
  taskId: string,
  runId: string,
  baseBranch: string,
  branch: string,
): { content: string } {
  const conflictingFiles = mergeRes.stdout
    .split("\n")
    .filter((line) => line.includes("CONFLICT"))
    .map((line) => clean(line.replace(/CONFLICT\s*\([^)]*\):\s*/, ""), 120))
  execGit(["merge", "--abort"], sentinelPath)
  const afterAbort = execGit(["status", "--porcelain"], sentinelPath)
  const sentinelState =
    afterAbort.code === 0 && !afterAbort.stdout
      ? "the sentinel worktree is clean"
      : `sentinel worktree status after abort: ${afterAbort.stdout || afterAbort.stderr || "(unreadable)"}`
  const conflictArtifact = writeConflictArtifact(runDir, taskId, runId, baseBranch, branch, conflictingFiles)
  return {
    content:
      "MERGE CONFLICT for task " + taskId + " into " + baseBranch + ":\n" +
      (conflictingFiles.join("\n") || mergeRes.stderr || mergeRes.stdout) +
      "\n(The merge was aborted; " + sentinelState + ".)" +
      (conflictArtifact ? "\nConflict artifact: " + conflictArtifact : ""),
  }
}

function handleWorktreeMerge(
  root: string,
  ref: { runId: string; runDir: string },
  base: string,
  runWorktreesDir: string,
  taskId: string,
  baseBranch: string,
): { content: string } {
  const branch = `teamwork/${ref.runId}-${taskId}`
  const sentinel = verifiedSentinel(base, runWorktreesDir)
  if (!sentinel.path) return { content: sentinel.error }
  if (execGit(["rev-parse", "--verify", branch], root).code !== 0) {
    return { content: `Error: branch "${branch}" not found.` }
  }
  const sentinelBranch = execGit(["rev-parse", "--abbrev-ref", "HEAD"], sentinel.path)
  if (sentinelBranch.code !== 0 || sentinelBranch.stdout !== baseBranch) {
    return {
      content: `Error: sentinel worktree is on "${sentinelBranch.stdout || "(unknown)"}", not ${baseBranch}; refusing to merge.`,
    }
  }
  const beforeHead = execGit(["rev-parse", "HEAD"], sentinel.path)
  if (beforeHead.code !== 0 || !beforeHead.stdout) {
    return { content: "Error: could not read the sentinel worktree HEAD before merging." }
  }
  const mergeRes = execGit(["merge", "--no-ff", branch, "-m", `Merge task ${taskId} (${branch})`], sentinel.path)
  if (mergeRes.code !== 0) {
    return handleMergeConflict(mergeRes, sentinel.path, ref.runDir, taskId, ref.runId, baseBranch, branch)
  }
  const afterHead = execGit(["rev-parse", "HEAD"], sentinel.path)
  if (afterHead.code !== 0 || !afterHead.stdout || afterHead.stdout === beforeHead.stdout) {
    return {
      content: `No merge applied: ${branch} is already contained in ${baseBranch} (base ref unchanged at ${beforeHead.stdout.slice(0, 12)}).`,
    }
  }
  return { content: `Merged ${branch} into ${baseBranch}.\n${mergeRes.stdout}` }
}

function removeRunWorktreeEntry(entry: string, runWorktreesDir: string, root: string): boolean {
  const target = join(runWorktreesDir, entry)
  if (containmentError(runWorktreesDir, target)) return false
  let stat
  try {
    stat = lstatSync(target)
  } catch {
    return false
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  return execGit(["worktree", "remove", "--force", target], root).code === 0
}

function handleWorktreeCleanup(root: string, runId: string, base: string, runWorktreesDir: string): { content: string } {
  const cleanupSeal = sealedPathError(base, runWorktreesDir)
  if (cleanupSeal) return { content: cleanupSeal }
  if (!existsSync(runWorktreesDir)) return { content: `No worktrees to clean up for run ${runId}.` }
  const runDirStat = lstatSync(runWorktreesDir)
  if (runDirStat.isSymbolicLink()) return { content: "refused: the run's worktrees directory is a symlink" }
  if (!runDirStat.isDirectory()) return { content: "refused: the run's worktrees path is not a directory" }

  execGit(["worktree", "prune"], root)
  let removed = 0
  for (const entry of readdirSync(runWorktreesDir)) {
    if (removeRunWorktreeEntry(entry, runWorktreesDir, root)) removed += 1
  }
  execGit(["worktree", "prune"], root)

  if (!containmentError(base, runWorktreesDir)) {
    try {
      rmSync(runWorktreesDir, { recursive: true, force: true })
    } catch {
      // leaving an empty directory is harmless; the worktrees are gone
    }
  }
  return { content: `Cleaned up ${removed} worktree(s) for run ${runId} at ${runWorktreesDir}.` }
}


export function registerWorktreeTool(editor: any, deps: { root: string }): void {
  editor.add({
    name: "worktree",
    options: { namespace: "teamwork", codemode: { pinned: true } },
    description:
      "Create, diff, merge and clean up run worktrees outside the repository. Setup creates a sentinel base worktree or isolated worker/verifier worktrees; merge only ever writes into the run's sentinel worktree; cleanup is bounded to the run's directory.",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: WORKTREE_ACTIONS, description: "setup | diff | merge | cleanup" },
        runId: { type: "string", description: "Run id from teamwork_run init." },
        role: { type: "string", enum: ROLES, description: "Role for setup: sentinel | worker | verifier." },
        taskId: { type: "string", maxLength: 64, description: "Task id for worker/verifier setup, diff and merge." },
      },
      required: ["action", "runId"],
      additionalProperties: false,
    }),
    execute: (input: any) => {
      const action = clean(input?.action, 16)
      if (!WORKTREE_ACTIONS.includes(action)) {
        return { content: `Error: unknown action "${action}". Allowed: ${WORKTREE_ACTIONS.join(" | ")}` }
      }

      let ref
      try {
        ref = resolveRun(deps.root, typeof input?.runId === "string" ? input.runId : "")
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }
      const runId = ref.runId

      const isGit = execGit(["rev-parse", "--is-inside-work-tree"], deps.root)
      if (isGit.code !== 0 || isGit.stdout !== "true") {
        return { content: "Skipped worktree operation: the project root is not a git repository." }
      }

      const base = teamworkWorktreesDir()
      const outside = assertBaseOutsideRoot(base, deps.root)
      if (outside) return { content: outside }

      const runWorktreesDir = join(base, runId)
      const escape = containmentError(base, runWorktreesDir)
      if (escape) return { content: escape }

      const baseBranch = `teamwork/base-${runId}`
      if (action === "setup") return handleWorktreeSetup(input, deps.root, runId, base, runWorktreesDir, baseBranch)
      if (action === "cleanup") return handleWorktreeCleanup(deps.root, runId, base, runWorktreesDir)

      const taskId = assertTaskId(input?.taskId)
      if (!taskId) return { content: `Error: taskId is required for ${action}.` }
      if (action === "diff") return handleWorktreeDiff(deps.root, runId, taskId, baseBranch)
      return handleWorktreeMerge(deps.root, ref, base, runWorktreesDir, taskId, baseBranch)
    },
  })
}
