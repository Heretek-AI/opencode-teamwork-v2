// opencode-teamwork — Bounded massive-proof tournament engine & explicit opt-in routing
//
// Zero runtime dependencies. Uses erasable TypeScript only (compatible with
// Node 22/24/26 `--experimental-strip-types`).
//
// Security & containment:
//   * CANDIDATE_ID strict single-segment allowlist (no `/`, `\`, `.`, `..`)
//   * Segment-wise `lstatSync` symlink refusal + `realpathSync` containment
//   * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` bounded reads (lstat fallback), with
//     post-open `/proc/self/fd` containment on Linux via ./safe-fs.mjs (ADR 0004)
//   * Null-prototype dictionaries (`nullMap`) preventing prototype collisions
//   * Control-character / line-separator stripping (`clean`, `cleanBlock`)

import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { assertPinnedWritePolicy, readWithinBounded, writeFileAtomicWithin } from "./safe-fs.mjs"
import type { SafeFsRead } from "./safe-fs.mjs"
import { BUDGET_HALT_PCT, budgetPercent } from "./budget.ts"
import { clean, cleanBlock } from "./text-utils.ts"

const TOURNAMENT_LIMITS = {
  MAX_LEVELS: 4,
  MAX_WIDTH: 8,
  MAX_CANDIDATES: 64,
  MAX_ITERATIONS: 32,
  MAX_REFUTATIONS: 8,
  MIN_UNIT_COST_USD: 0.05,
  DEFAULT_UNIT_COST_USD: 0.25,
  DEFAULT_LEVELS: 2,
  DEFAULT_WIDTH: 4,
  DEFAULT_CANDIDATES: 16,
  DEFAULT_ITERATIONS: 4,
  DEFAULT_PASS_THRESHOLD: 70,
} as const

const CANDIDATE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"])

export const TOURNAMENT_ACTIVE_PHASES = new Set([
  "PROPOSE",
  "FALSIFY_PRUNE",
  "MERGE",
  "REFEREE_SCORE",
  "VICTORY_AUDIT",
])
const TOURNAMENT_TERMINAL_PHASES = new Set(["COMPLETED", "FAILED", "CANCELLED", "BUDGET_HALTED"])
export const TOURNAMENT_PHASES = new Set([...TOURNAMENT_ACTIVE_PHASES, ...TOURNAMENT_TERMINAL_PHASES])

type TournamentPhase =
  | "PROPOSE"
  | "FALSIFY_PRUNE"
  | "MERGE"
  | "REFEREE_SCORE"
  | "VICTORY_AUDIT"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "BUDGET_HALTED"

type CandidateStatus = "proposed" | "survives" | "weakened" | "pruned" | "merged" | "winner"
type RefutationVerdict = "SURVIVES" | "WEAKENED" | "FALSIFIED"
type RefereeVerdict = "PASS" | "NEEDS_REVISION" | "FAIL"

export interface TournamentConfig {
  levels: number
  branchingFactor: number
  maxCandidates: number
  maxIterations: number
  passScoreThreshold: number
  unitCostUsd: number
}

export interface BudgetEstimate {
  proposeCalls: number
  mergeCalls: number
  falsifyCalls: number
  refereeCalls: number
  victoryAuditCalls: number
  dispatchesPerIteration: number
  estimatedMinUsd: number
  estimatedMaxUsd: number
  unitCostUsd: number
  budgetUsd: number
  existingSpentUsd: number
  remainingUsd: number
  spentPct: number
  sufficient: boolean
  refusalReason?: string
}

interface RefutationEntry {
  agent: string
  verdict: RefutationVerdict
  reason: string
  counterexample?: string
  at: string
}

interface CandidateNode {
  id: string
  iteration: number
  level: number
  parentIds: string[]
  agent: string
  status: CandidateStatus
  summary: string
  proofSketch: string
  refutations: RefutationEntry[]
  score: number | null
  rubric: { soundness: number; completeness: number; clarity: number } | null
  refereeVerdict: RefereeVerdict | null
  refereeNotes?: string
  prunedReason?: string
  createdAt: string
  updatedAt: string
}

interface RankedCandidate {
  rank: number
  id: string
  iteration: number
  level: number
  status: CandidateStatus
  score: number | null
  refereeVerdict: RefereeVerdict | null
  survivalsCount: number
  refutationsCount: number
  agent: string
}

type CancellationTrigger = "signal" | "explicit" | "budget_exhausted"

interface TournamentVerdict {
  version: 1
  sessionId: string
  status: "PASS" | "FAIL" | "PARTIAL"
  verdict: "ACCEPT" | "REJECT" | "PARTIAL"
  refereeAgent: string | null
  phase: TournamentPhase
  winnerId: string | null
  summary: string
  trigger?: CancellationTrigger
  reason?: string
  totalCandidates: number
  survivingCandidates: number
  iterationsCompleted: number
  rankedCandidates: RankedCandidate[]
  generatedAt: string
}

interface CancellationRecord {
  reason: string
  trigger: CancellationTrigger
  cancelledBy: string | null
  cancelledAt: string
}

interface TournamentManifest {
  version: 1
  sessionId: string
  phase: TournamentPhase
  iteration: number
  currentLevel: number
  optInProof: {
    explicitFlag: boolean
    explicitRequestSignal: boolean
    recordedAt: string
  }
  config: TournamentConfig
  budgetEstimate: BudgetEstimate
  candidates: Record<string, CandidateNode>
  rankedCandidates: RankedCandidate[]
  verdict: TournamentVerdict | null
  cancelled: CancellationRecord | null
  createdAt: string
  updatedAt: string
}

interface TournamentRouteResult {
  route: string
  topology: string
  massiveProofOptIn: boolean
  lemmaMode: boolean
  routingReason: string
  reason: string
  signals: {
    documentReview: boolean
    leanExplicit: boolean
    leanBareMention: boolean
    mathProofIntent: boolean
    explicitLargeTeamOptIn: boolean
    negatedLargeTeam: boolean
  }
}

export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
export const MAX_REPORT_BYTES = 2 * 1024 * 1024

/**
 * The one read cap for `verify/report-<taskId>.json` across `final_verify`,
 * the strict wave and the victory audit. Before 0.13.1 `final_verify` parsed a
 * report at 8 MiB but hashed it at 512 KiB, so a report between those sizes
 * produced a `null` digest for a PASS artifact.
 */
export const MAX_VERIFIER_REPORT_BYTES = 1024 * 1024

function nullMap<T = any>(src?: unknown): Record<string, T> {
  const out: Record<string, T> = Object.create(null)
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const k of Object.keys(src as object)) {
      if (RESERVED_KEYS.has(k)) continue
      out[k] = (src as Record<string, T>)[k]
    }
  }
  return out
}

function isSafeCandidateId(id: unknown): id is string {
  return typeof id === "string" && !RESERVED_KEYS.has(id) && CANDIDATE_ID.test(id)
}

/**
 * Task ids are used as single filesystem path segments (worktree dirs, report
 * filenames, handoff filenames) and inside git branch names. This is the one
 * allowlist every writer uses: a conservative single-segment token, with `.`
 * and `..` explicitly refused.
 */
export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function isSafeTaskId(id: unknown): id is string {
  return typeof id === "string" && TASK_ID.test(id) && id !== "." && id !== ".."
}

function ownHas(obj: unknown, key: string): boolean {
  return !!obj && typeof obj === "object" && Object.hasOwn(obj, key)
}

// ---------------------------------------------------------------------------
// Containment & Symlink-Safe File I/O
// ---------------------------------------------------------------------------

/** Resolve and validate the run root itself: a real, accessible directory. */
function resolveRunReal(run: string): { ok: true; runReal: string } | { ok: false; error: string } {
  try {
    const st = lstatSync(run)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: "refused: run directory is missing or is a symlink" }
    }
    return { ok: true, runReal: realpathSync(run) }
  } catch {
    return { ok: false, error: "refused: run directory is not accessible" }
  }
}

/** Check one path segment: symlink refusal, directory validation, or absent-suffix stop. */
function checkRunSegment(
  cur: string,
  seg: string,
  isLast: boolean,
): { error?: string; next: string; stop?: boolean } {
  const next = join(cur, seg)
  try {
    const st = lstatSync(next)
    if (st.isSymbolicLink()) {
      return { error: `refused: symlink detected at "${clean(seg, 64)}"`, next }
    }
    if (!isLast && !st.isDirectory()) {
      return { error: `refused: intermediate path "${clean(seg, 64)}" is not a directory`, next }
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      // Remaining segments do not exist yet; verify last existing parent stays inside runReal.
      return { next, stop: true }
    }
    return { error: `refused: unable to inspect path segment "${clean(seg, 64)}"`, next }
  }
  return { next }
}

/** Walk every segment from the run root down, refusing symlinks and escapes. */
function checkRunSegments(runResolved: string, segments: string[]): { ok: true } | { ok: false; error: string } {
  let cur = runResolved
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg === "." || seg === "..") {
      return { ok: false, error: `refused: invalid path segment "${clean(seg, 32)}"` }
    }
    const checked = checkRunSegment(cur, seg, i === segments.length - 1)
    if (checked.error) return { ok: false, error: checked.error }
    cur = checked.next
    if (checked.stop) break
  }
  return { ok: true }
}

/** lstat the target parent: null when absent, error when not resolvable. */
function statTargetParent(parentDir: string): { stat: ReturnType<typeof lstatSync> | null } | { error: string } {
  try {
    return { stat: lstatSync(parentDir) }
  } catch (err: any) {
    if (err?.code !== "ENOENT") return { error: "refused: target parent is not resolvable" }
    return { stat: null }
  }
}

/** Realpath containment of an existing target parent; error or null. */
function checkParentRealpath(runReal: string, parentDir: string): string | null {
  try {
    const parentReal = realpathSync(parentDir)
    const relParent = relative(runReal, parentReal)
    if (relParent.startsWith("..") || isAbsolute(relParent)) {
      return "refused: target parent escapes run realpath"
    }
  } catch {
    return "refused: target parent is not resolvable"
  }
  return null
}

/** The target's parent must be a real directory inside the run realpath. */
function checkTargetParent(runReal: string, resolvedTarget: string): { ok: true } | { ok: false; error: string } {
  const parentDir = dirname(resolvedTarget)
  // Only ENOENT means "absent": a dangling symlink at the parent must be
  // refused, and existsSync() would follow it and report false.
  const parentRes = statTargetParent(parentDir)
  if ("error" in parentRes) return { ok: false, error: parentRes.error }
  if (!parentRes.stat) return { ok: true }
  const parentStat = parentRes.stat
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { ok: false, error: "refused: target parent is not a directory" }
  }
  const realpathError = checkParentRealpath(runReal, parentDir)
  if (realpathError) return { ok: false, error: realpathError }
  return { ok: true }
}

/** An existing target must be a non-symlink inside the run realpath. */
function checkExistingTarget(runReal: string, resolvedTarget: string): { ok: true } | { ok: false; error: string } {
  try {
    const st = lstatSync(resolvedTarget)
    if (st.isSymbolicLink()) {
      return { ok: false, error: `refused: target "${basename(resolvedTarget)}" is a symlink` }
    }
    const targetReal = realpathSync(resolvedTarget)
    const relTarget = relative(runReal, targetReal)
    if (!relTarget || relTarget.startsWith("..") || isAbsolute(relTarget)) {
      return { ok: false, error: "refused: target escapes run realpath" }
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      return { ok: false, error: `refused: target "${basename(resolvedTarget)}" is unreadable` }
    }
  }
  return { ok: true }
}

/**
 * Verify that `targetPath` stays strictly inside `run` both lexically and
 * physically, refusing any symlink along every segment from `run` down to
 * `targetPath`.
 */
export function ensureSafeRunSubpath(
  run: string,
  targetPath: string,
): { ok: true; path: string; runReal: string } | { ok: false; error: string } {
  const runRes = resolveRunReal(run)
  if (!runRes.ok) return runRes
  const runReal = runRes.runReal

  const resolvedTarget = resolve(targetPath)
  const rel = relative(resolve(run), resolvedTarget)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, error: `refused: path escapes run directory (${clean(targetPath, 120)})` }
  }

  const segments = rel.split(/[\\/]/).filter(Boolean)
  const segRes = checkRunSegments(resolve(run), segments)
  if (!segRes.ok) return segRes

  const parentRes = checkTargetParent(runReal, resolvedTarget)
  if (!parentRes.ok) return parentRes

  const targetRes = checkExistingTarget(runReal, resolvedTarget)
  if (!targetRes.ok) return targetRes

  return { ok: true, path: resolvedTarget, runReal }
}

type BoundedReadResult =
  | { status: "ok"; text: string; bytes?: Buffer }
  | { status: "absent" }
  | { status: "error"; error: string }

function toBoundedResult(r: SafeFsRead, file: string, maxBytes: number): BoundedReadResult {
  if (r.status === "ok") return { status: "ok", text: r.text, ...(r.bytes ? { bytes: r.bytes } : {}) }
  if (r.status === "absent") return { status: "absent" }
  if (r.status === "oversize") {
    return { status: "error", error: `refused: "${basename(file)}" exceeds ${maxBytes} byte read cap` }
  }
  return { status: "error", error: r.message }
}

export function readBoundedRunFile(run: string, targetPath: string, maxBytes: number): BoundedReadResult {
  const check = ensureSafeRunSubpath(run, targetPath)
  if (!check.ok) return { status: "error", error: check.error }
  // ADR 0004: exact order open -> fstat -> regular -> size -> fd containment ->
  // read. On Linux the opened fd's real path must stay under runReal.
  return toBoundedResult(readWithinBounded(check.runReal, check.path, maxBytes), check.path, maxBytes)
}

export function readBoundedRunJson<T = any>(
  run: string,
  targetPath: string,
  maxBytes: number,
): { status: "ok"; value: T } | { status: "absent" } | { status: "error"; error: string } {
  const res = readBoundedRunFile(run, targetPath, maxBytes)
  if (res.status !== "ok") return res
  try {
    const parsed = JSON.parse(res.text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "error", error: `refused: "${basename(targetPath)}" is not a JSON object` }
    }
    return { status: "ok", value: parsed as T }
  } catch {
    return { status: "error", error: `refused: "${basename(targetPath)}" is malformed JSON` }
  }
}

const RUN_MANIFEST_FILE = "run.manifest.json"
const MAX_SIGNED_MANIFEST_BYTES = 64 * 1024
const manifestRootIdentityCache = new Map<
  string,
  { mtimeMs: number; size: number; identity: { dev: number; ino: number } | null }
>()
// Once a run is observed to have a signed root identity, a later missing
// manifest at the old path is a fail-closed condition (the run root was renamed
// or removed under us), not "a new run".
const knownRootIdentities = new Map<string, { dev: number; ino: number }>()

function refuseRunRootIdentity(run: string): never {
  const err: any = new Error(
    `refused: [identity-changed] the run root "${basename(run)}" no longer matches the (dev, ino) recorded in the signed run.manifest.json; the control-plane write is not trusted`,
  )
  err.reason = "identity-changed"
  err.code = "EREFUSED"
  throw err
}

/** The on-disk root must still match the signed manifest identity. */
function refuseUnlessRunRootMatches(key: string, identity: { dev: number; ino: number }): void {
  let rootStat
  try {
    rootStat = lstatSync(key)
  } catch {
    refuseRunRootIdentity(key)
  }
  if (rootStat.isSymbolicLink() || rootStat.dev !== identity.dev || rootStat.ino !== identity.ino) {
    refuseRunRootIdentity(key)
  }
}
/** Read (and cache by manifest mtime/size) the signed run-root identity. */
function readManifestIdentity(
  key: string,
  manifestPath: string,
): { dev: number; ino: number } | null {
  const res = readBoundedRunJson<any>(key, manifestPath, MAX_SIGNED_MANIFEST_BYTES)
  const raw = res.status === "ok" ? res.value?.runRootIdentity : undefined
  if (raw && Number.isFinite(raw.dev) && Number.isFinite(raw.ino) && raw.dev !== 0 && raw.ino !== 0) {
    return { dev: raw.dev, ino: raw.ino }
  }
  return null
}

function cachedManifestRootIdentity(
  key: string,
  manifestPath: string,
  manifestStat: { mtimeMs: number; size: number },
): { dev: number; ino: number } | null {
  const cached = manifestRootIdentityCache.get(key)
  if (cached && cached.mtimeMs === manifestStat.mtimeMs && cached.size === manifestStat.size) {
    return cached.identity
  }
  const identity = readManifestIdentity(key, manifestPath)
  manifestRootIdentityCache.set(key, {
    mtimeMs: manifestStat.mtimeMs,
    size: manifestStat.size,
    identity,
  })
  return identity
}

/**
 * ADR 0013: a signed manifest records the run-root `(dev, ino)` at plan time.
 * Re-check it before a control-plane write. A renamed/replaced root fails
 * closed; a legacy/unsigned manifest (no field) is a no-op. The read is bounded
 * and cached by the manifest's mtime/size, so a re-plan re-reads naturally.
 */
export function assertRunRootIdentity(run: string): void {
  const key = resolve(run)
  const manifestPath = join(key, RUN_MANIFEST_FILE)
  let manifestStat
  try {
    manifestStat = lstatSync(manifestPath)
  } catch {
    if (knownRootIdentities.has(key)) refuseRunRootIdentity(key)
    return
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    if (knownRootIdentities.has(key)) refuseRunRootIdentity(key)
    return
  }
  const identity = cachedManifestRootIdentity(key, manifestPath, manifestStat)
  if (identity) knownRootIdentities.set(key, identity)
  if (!identity) return
  refuseUnlessRunRootMatches(key, identity)
}

export function writeSafeRunFile(run: string, targetPath: string, content: string): void {
  // The policy is resolved here (not only inside the lock path) so an unlocked
  // writer such as `tournament/candidates/<id>.json` is covered in a fresh
  // process, before any path or manifest check.
  assertPinnedWritePolicy(run)
  assertRunRootIdentity(run)
  // Keep the path-level policy and its exact error text: `ensureSafeRunSubpath`
  // refuses symlinks/escapes before any syscall and is the documented contract
  // for this writer.
  const check = ensureSafeRunSubpath(run, targetPath)
  if (!check.ok) throw new Error(check.error)
  // ADR 0010: the write itself is pinned. The destination's parent directory is
  // opened once and every create/mkdir/rename/lstat is expressed relative to
  // that descriptor, so an intermediate directory swapped for a symlink after
  // the path check cannot redirect the bytes. Missing parent segments are
  // created one validated segment at a time (no recursive mkdir by path).
  writeFileAtomicWithin(run, relative(resolve(run), check.path), content)
}

export function writeSafeRunJson(run: string, targetPath: string, value: unknown): void {
  writeSafeRunFile(run, targetPath, JSON.stringify(value, null, 2) + "\n")
}

// ---------------------------------------------------------------------------
// Explicit Opt-In Detection & Priority-Ordered Routing
// ---------------------------------------------------------------------------

/**
 * Mask fenced code blocks (```...```, ~~~...~~~) and Markdown inline code spans
 * (`...`, ``...``, ```...```) into spaces using CommonMark backtick-run-length
 * matching so code/quoted examples cannot accidentally trigger routing.
 */
function isLineStart(s: string, idx: number): boolean {
  let p = idx - 1
  let indent = 0
  while (p >= 0 && (s[p] === " " || s[p] === "\t")) {
    indent += s[p] === "\t" ? 4 : 1
    if (indent > 3) return false
    p--
  }
  return p < 0 || s[p] === "\n"
}

/** True when only spaces/tabs remain before the end of the current line. */
function onlySpacesToLineEnd(s: string, from: number): boolean {
  for (let j = from; j < s.length; j++) {
    if (s[j] === "\n" || s[j] === "\r") return true
    if (s[j] !== " " && s[j] !== "\t") return false
  }
  return true
}

function hasBacktickBeforeNewline(s: string, from: number): boolean {
  for (let j = from; j < s.length; j++) {
    if (s[j] === "\n" || s[j] === "\r") return false
    if (s[j] === "`") return true
  }
  return false
}

function countRunAt(s: string, idx: number, ch: string): number {
  let n = 0
  while (idx + n < s.length && s[idx + n] === ch) n++
  return n
}

function lineBreakLengthAt(s: string, k: number): number {
  if (s[k] === "\n") return 1
  if (s[k] === "\r" && s[k + 1] === "\n") return 2
  return 0
}

function isBlankLineAfter(s: string, k: number): boolean {
  const open = lineBreakLengthAt(s, k)
  if (open === 0) return false
  let p = k + open
  while (p < s.length && (s[p] === " " || s[p] === "\t")) p++
  return p < s.length && lineBreakLengthAt(s, p) > 0
}

function consumeTildeFence(s: string, i: number): number {
  const n = countRunAt(s, i, "~")
  let k = i + n
  while (k < s.length) {
    if (s[k] === "~") {
      const run = countRunAt(s, k, "~")
      // CommonMark: a closing fence is a line of its own, same marker family,
      // at least as long as the opener, with no trailing info text.
      if (run >= n && isLineStart(s, k) && onlySpacesToLineEnd(s, k + run)) return k + run
      k += run
    } else {
      k++
    }
  }
  return s.length
}

/** Close condition for a backtick span: exact-length inline code, or a CommonMark fence close. */
function isBacktickClose(s: string, k: number, run: number, isFence: boolean, n: number): boolean {
  if (!isFence) return run === n
  return run >= n && isLineStart(s, k) && onlySpacesToLineEnd(s, k + run)
}

function consumeBacktickSpan(s: string, i: number, out: string[]): number {
  const n = countRunAt(s, i, "`")
  const isFence = n >= 3 && isLineStart(s, i) && !hasBacktickBeforeNewline(s, i + n)
  let k = i + n
  while (k < s.length) {
    if (!isFence && isBlankLineAfter(s, k)) break
    if (s[k] === "`") {
      const run = countRunAt(s, k, "`")
      if (isBacktickClose(s, k, run, isFence, n)) {
        out.push(" ")
        return k + run
      }
      k += run
    } else {
      k++
    }
  }
  if (isFence) {
    out.push(" ")
    return s.length
  }
  out.push(s.slice(i, i + n))
  return i + n
}

export function maskCodeAndQuotes(text: string): string {
  const s = typeof text === "string" ? text : ""
  const out: string[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "~" && s.startsWith("~~~", i)) {
      out.push(" ")
      i = consumeTildeFence(s, i)
    } else if (ch === "`") {
      i = consumeBacktickSpan(s, i, out)
    } else {
      out.push(ch)
      i++
    }
  }
  return out.join("")
}

/**
 * Mask double-quoted and curly-quoted prose for *consent* detection only. A
 * request that merely quotes an example ("the docs say \"use a proof
 * tournament\"") must not opt in; an unquoted affirmative request still does.
 * Not applied globally: quoting only matters where a phrase grants authority.
 */
function maskQuotedExamples(text: string): string {
  const s = typeof text === "string" ? text : ""
  let out = ""
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '"' || ch === "“" || ch === "”") {
      const closer = ch === "“" ? "”" : '"'
      const end = s.indexOf(closer, i + 1)
      if (end !== -1) {
        out += " ".repeat(end - i + 1)
        i = end + 1
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

const MATH_PROOF_WORD_RE =
  /\b(?:prove|disprove|conjecture|theorem|lemma|corollary|proposition)\b/i
const MATH_PROOF_PHRASE_RE =
  /\b(?:open\s+problem|(?:math(?:ematical)?|normal|formal)\s+proof|proof\s+search)\b|[∀∃⊢]/i

const MASSIVE_PROOF_PHRASE_RE =
  /\b(?:massive[- ]?proof(?:-swarm)?|massively\s+parallel(?:\s+proof)?|large[- ]team\s+(?:proof|tournament)|proof\s+tournament|tournament\s+search)\b/i
const LARGE_TEAM_SIZE_RE = /\b(?:(?:very|extremely)\s+large\s+team|very\s+many\s+agents|100\+?\s*searchers)\b/i

// Negation guard for massive-proof opt-in. Assembled from named tables so each
// concept (negation, verb, article, target) can be read and extended
// independently. The joined pattern is intentionally byte-identical to the
// previously audited literal; routing behavior is pinned by the
// classifyTournamentRoute assertions in scripts/test-engine.mjs.
const NEGATION_WORDS = String.raw`do\s+not|don'?t|never|without|no|avoid|skip|not`
const NEGATION_VERBS = String.raw`using|running|spinning\s+up|triggering|enabling|trying|use|run|spin\s+up|trigger|enable|try|want\s+to\s+(?:use|run|spin\s+up|trigger|enable|try)|want`
const NEGATION_ARTICLES = String.raw`a|an|the`
const NEGATED_TEAM_TARGETS = String.raw`massive[- ]?proof(?:-swarm)?|(?:very\s+|extremely\s+)?large[- ]?team(?:\s+(?:proof|tournament))?|(?:very\s+)?big\s+team|massively\s+parallel(?:\s+proof)?|(?:proof\s+)?tournament(?:\s+search)?|100\+?\s*searchers|very\s+many\s+agents`
const NEGATED_LARGE_TEAM_RE = new RegExp(
  `\\b(?:${NEGATION_WORDS})\\s+(?:(?:${NEGATION_VERBS})\\s+)?(?:(?:${NEGATION_ARTICLES})\\s+)?(?:${NEGATED_TEAM_TARGETS})\\b`,
  "i",
)

function hasMathProofIntent(proseOnly: string): boolean {
  return MATH_PROOF_WORD_RE.test(proseOnly) || MATH_PROOF_PHRASE_RE.test(proseOnly)
}

function hasExplicitLargeTeamOptIn(proseOnly: string): boolean {
  return MASSIVE_PROOF_PHRASE_RE.test(proseOnly) || LARGE_TEAM_SIZE_RE.test(proseOnly)
}

function hasNegatedLargeTeam(proseOnly: string): boolean {
  return NEGATED_LARGE_TEAM_RE.test(proseOnly)
}

export function hasExplicitMassiveProofOptIn(text: string): boolean {
  // Only unquoted prose can grant consent; quoted examples are documentation.
  const proseOnly = maskQuotedExamples(maskCodeAndQuotes(text))
  return hasMathProofIntent(proseOnly) && hasExplicitLargeTeamOptIn(proseOnly) && !hasNegatedLargeTeam(proseOnly)
}

const REVIEW_DELIVERABLE_RE =
  /\b(?:review\s+(?:(?:this|the|my|our)\s+)?(?:pull\s+request|pr|diff|patch|commit|code|codebase|branch|mr))\b/i
const DELIVERABLE_REVIEW_RE = /\b(?:(?:code|pr|pull\s+request)\s+review)\b/i

const DOC_INPUT_EXT_RE = /\.(?:md|markdown|txt|pdf|rst|adoc|docx|tex)$/i
const SUPPLIED_DOC_WORD_RE =
  /\b(?:this\s+(?:paper|document|doc|spec|specification|report|article|manuscript|draft)|attached\s+(?:paper|document|doc|report)|supplied\s+(?:paper|document|doc|report))\b/i
const SUPPLIED_DOC_FILE_RE = /[^\s]\.(?:md|markdown|txt|pdf|rst|adoc|docx)\b/i
const DOC_REVIEW_DELIVERABLE_RE =
  /\b(?:review|summarize|summarise|critique|analyze|analyse|what\s+does\s+this\s+(?:paper|document|doc|report)\s+say)\b/i

// "Lean" the language must be a real token, not the ordinary adjective in
// "lean manufacturing": accept a capitalised `Lean` or an explicit
// `in/using/with/via lean`, and require a proof word within 80 chars in either
// direction (which still spans a newline, unlike the old same-line lookahead).
const LEAN_STRONG_RE = /\b(?:lean\s*4|lean4|lake\s+build|mathlib)\b/i
const LEAN_LANGUAGE_TOKEN_RE = /\bLean\b|\b(?:[Ii]n|[Uu]sing|[Ww]ith|[Vv]ia)\s+lean\b/
const LEAN_PROOF_WORD_RE = /\b(?:prove|disprove|formalize|formalise|verify|theorem|lemma|proof)\b/i
function hasExplicitLeanProveIntent(proseOnly: string): boolean {
  if (LEAN_STRONG_RE.test(proseOnly)) return true
  const token = LEAN_LANGUAGE_TOKEN_RE.exec(proseOnly)
  if (token?.index === undefined) return false
  const before = proseOnly.slice(Math.max(0, token.index - 80), token.index)
  const after = proseOnly.slice(token.index + token[0].length, token.index + token[0].length + 80)
  return LEAN_PROOF_WORD_RE.test(before) || LEAN_PROOF_WORD_RE.test(after)
}
// Bare `.lean` mention guard. Assembled from named parts so the prefix/stem/
// suffix contract can be read independently. The joined pattern matches exactly
// the previously audited literal (the `\[` escape is dropped: inside a
// character class `[` needs no escape); routing behavior is pinned by the
// classifyTournamentRoute assertions in scripts/test-engine.mjs.
const LEAN_BARE_EXT_RE = new RegExp(
  String.raw`(?:^|[\s"'([])` + "[^\\s\"'`]+" + String.raw`\.lean(?:$|[\s"')\].,:;!?])`,
  "i",
)
const ITERATIVE_LOOP_RE = /\b(?:fix\s+(?:the\s+)?bug|test[- ]driven|tdd|tight\s+loop)\b/i
const ITERATIVE_SINGLE_RE = /\b(?:single\s+(?:file|module)|unit\s+test)\b/i

/** Normalize the route input union into raw text, file inputs, and doc flag. */
function normalizeTournamentInput(input: string | { request?: string; inputs?: string[]; hasDocument?: boolean; cwd?: string }): {
  raw: string
  inputs: string[]
  hasDocFlag: boolean
} {
  if (typeof input === "string") return { raw: input, inputs: [], hasDocFlag: false }
  const arrayInputs = Array.isArray(input?.inputs) ? input.inputs.map(String) : []
  return { raw: String(input?.request ?? ""), inputs: arrayInputs, hasDocFlag: input?.hasDocument === true }
}

type TournamentSignals = TournamentRouteResult["signals"]

/** Document-input routing: supplied document plus review/critique deliverable. */
function detectTournamentDocSignal(
  proseOnly: string,
  inputs: string[],
  hasDocFlag: boolean,
): { documentReview: boolean } {
  const hasDocInput = hasDocFlag || inputs.some((x) => DOC_INPUT_EXT_RE.test(x.trim()))
  const hasSuppliedDoc =
    hasDocInput || SUPPLIED_DOC_WORD_RE.test(proseOnly) || SUPPLIED_DOC_FILE_RE.test(proseOnly)
  const isPrCodeReview = REVIEW_DELIVERABLE_RE.test(proseOnly) || DELIVERABLE_REVIEW_RE.test(proseOnly)
  const hasReviewDeliverable = DOC_REVIEW_DELIVERABLE_RE.test(proseOnly)
  const isSolvePrompt = /\b(?:prove|disprove|solve)\s+(?:this|the)\s+(?:conjecture|theorem|lemma|open\s+problem)\b/i.test(proseOnly)
  return { documentReview: hasSuppliedDoc && hasReviewDeliverable && !isPrCodeReview && !isSolvePrompt }
}

/** Lean routing: explicit Lean proof intent vs a bare `.lean` mention. */
function detectTournamentLeanSignals(proseOnly: string, inputs: string[]): { leanExplicit: boolean; leanBareMention: boolean } {
  const leanExplicit =
    hasExplicitLeanProveIntent(proseOnly) &&
    !/^\s*(?:format|lint|style|rename|indent)\b/i.test(proseOnly.trim()) &&
    !/\b(?:format|lint|style)\s+(?:only|check|this)?\b/i.test(proseOnly)
  return {
    leanExplicit,
    leanBareMention: !leanExplicit && (LEAN_BARE_EXT_RE.test(proseOnly) || inputs.some((x) => /\.lean$/i.test(x.trim()))),
  }
}

/** Gather every routing signal from the masked prose and declared inputs. */
function gatherTournamentSignals(raw: string, inputs: string[], hasDocFlag: boolean): { proseOnly: string; signals: TournamentSignals } {
  const proseOnly = maskCodeAndQuotes(raw)

  const mathProofIntent = hasMathProofIntent(proseOnly)
  const consentOnly = maskQuotedExamples(proseOnly)
  const explicitLargeTeamOptIn = hasExplicitLargeTeamOptIn(consentOnly)
  const negatedLargeTeam = hasNegatedLargeTeam(consentOnly)
  const { documentReview } = detectTournamentDocSignal(proseOnly, inputs, hasDocFlag)
  const { leanExplicit, leanBareMention } = detectTournamentLeanSignals(proseOnly, inputs)

  return {
    proseOnly,
    signals: {
      documentReview,
      leanExplicit,
      leanBareMention,
      mathProofIntent,
      explicitLargeTeamOptIn,
      negatedLargeTeam,
    },
  }
}

/** Build one priority-branch result; every non-default route shares this shape. */
function tournamentRouteResult(
  route: string,
  massiveProofOptIn: boolean,
  lemmaMode: boolean,
  routingReason: string,
  reason: string,
  signals: TournamentSignals,
): TournamentRouteResult {
  return { route, topology: route, massiveProofOptIn, lemmaMode, routingReason, reason, signals }
}

/** Priorities 4-6 plus the distributed-coding default. */
function routeTournamentFallback(
  proseOnly: string,
  signals: TournamentSignals,
): TournamentRouteResult {
  const { mathProofIntent, negatedLargeTeam } = signals
  // Priority 4: proof
  if (mathProofIntent) {
    return tournamentRouteResult(
      "proof",
      false,
      false,
      negatedLargeTeam ? "math/proof intent with explicit large-team opt-out" : "math/proof intent without explicit large-team opt-in",
      "Priority 4: math/proof intent without explicit large-team opt-in routes to proof.",
      signals,
    )
  }

  // Priority 5: small-focused / iterative-coding
  if (/\b(?:single\s+small\s+fix|rename\s+this|tweak\s+this\s+one\s+function|one[- ]line\s+fix|typo)\b/i.test(proseOnly)) {
    return tournamentRouteResult(
      "small-focused",
      false,
      false,
      "small focused single-change task",
      "Priority 5: small focused change routes to small-focused.",
      signals,
    )
  }

  if (ITERATIVE_LOOP_RE.test(proseOnly) || ITERATIVE_SINGLE_RE.test(proseOnly)) {
    return tournamentRouteResult(
      "iterative-coding",
      false,
      false,
      "iterative single-module/test-driven coding task",
      "Priority 5: iterative coding task routes to iterative-coding.",
      signals,
    )
  }

  // Priority 6: distributed-coding default
  return tournamentRouteResult(
    "distributed-coding",
    false,
    false,
    "default general/distributed coding route",
    "Priority 6: general/multi-file coding default routes to distributed-coding.",
    signals,
  )
}

export function classifyTournamentRoute(
  input: string | { request?: string; inputs?: string[]; hasDocument?: boolean; cwd?: string },
  _root?: string,
): TournamentRouteResult {
  const { raw, inputs, hasDocFlag } = normalizeTournamentInput(input)
  const { proseOnly, signals } = gatherTournamentSignals(raw, inputs, hasDocFlag)
  const { documentReview, leanExplicit, leanBareMention, mathProofIntent, explicitLargeTeamOptIn, negatedLargeTeam } =
    signals

  // Priority 1: document-review
  if (documentReview) {
    return tournamentRouteResult(
      "document-review",
      false,
      false,
      "supplied document with review/critique deliverable",
      "Priority 1: supplied document + review/critique deliverable routes to document-review.",
      signals,
    )
  }

  // Priority 2: Explicit Lean / .lean guard (never massive-proof)
  if (leanExplicit) {
    return tournamentRouteResult(
      "proof",
      false,
      true,
      "explicit Lean 4 proof/formalization request (lemmaMode: true)",
      "Priority 2: explicit Lean 4 proof request routes to proof (lemmaMode: true; never massive-proof).",
      signals,
    )
  }
  if (leanBareMention) {
    return tournamentRouteResult(
      "distributed-coding",
      false,
      false,
      "bare .lean formatting/lint/non-proving task",
      "Priority 2: bare .lean non-proving task routes to distributed-coding (never massive-proof).",
      signals,
    )
  }

  // Priority 3: massive-proof (explicit opt-in ONLY)
  if (mathProofIntent && explicitLargeTeamOptIn && !negatedLargeTeam) {
    return tournamentRouteResult(
      "massive-proof",
      true,
      false,
      "math/proof intent with explicit large-team/tournament opt-in",
      "Priority 3: explicit large-team/tournament opt-in with math/proof intent routes to massive-proof.",
      signals,
    )
  }

  return routeTournamentFallback(proseOnly, signals)
}

// ---------------------------------------------------------------------------
// Config Validation & Budget Estimation
// ---------------------------------------------------------------------------

/** Range violation for a numeric config field (integer-aware). */
function isOutOfRangeNumber(val: number, min: number, max: number, integer: boolean): boolean {
  return !Number.isFinite(val) || val < min || val > max || (integer && !Number.isInteger(val))
}

/** Resolve the width alias pair: only one of branchingFactor/width, or identical values. */
function resolveTournamentWidths(
  obj: Record<string, unknown>,
): { rawWidth: unknown } | { ok: false; error: string } {
  if (
    obj.branchingFactor !== undefined &&
    obj.width !== undefined &&
    obj.branchingFactor !== obj.width
  ) {
    return { ok: false, error: "branchingFactor and width disagree; provide only one or identical values" }
  }
  return { rawWidth: obj.branchingFactor !== undefined ? obj.branchingFactor : obj.width }
}

/** Validated numeric field: fallback when absent, error string when out of range. */
function checkTournamentNum(
  name: string,
  val: unknown,
  fallback: number,
  min: number,
  max: number,
  integer: boolean,
  rangeText: string,
): number | string {
  if (val === undefined || val === null) return fallback
  if (typeof val !== "number" || isOutOfRangeNumber(val, min, max, integer)) {
    return `${name} must be ${integer ? "an integer" : "a finite number"} ${rangeText} (got ${clean(val, 32)})`
  }
  return val
}

/** Integer tournament fields: levels, width, candidates, iterations. */
function checkTournamentInts(
  obj: Record<string, unknown>,
  rawWidth: unknown,
): { levels: number; branchingFactor: number; maxCandidates: number; maxIterations: number } | { ok: false; error: string } {
  const levels = checkTournamentNum("levels", obj.levels, TOURNAMENT_LIMITS.DEFAULT_LEVELS, 1, TOURNAMENT_LIMITS.MAX_LEVELS, true, `in [1, ${TOURNAMENT_LIMITS.MAX_LEVELS}]`)
  if (typeof levels === "string") return { ok: false, error: levels }
  const branchingFactor = checkTournamentNum(
    "branchingFactor",
    rawWidth,
    TOURNAMENT_LIMITS.DEFAULT_WIDTH,
    1,
    TOURNAMENT_LIMITS.MAX_WIDTH,
    true,
    `in [1, ${TOURNAMENT_LIMITS.MAX_WIDTH}]`,
  )
  if (typeof branchingFactor === "string") return { ok: false, error: branchingFactor }
  const maxCandidates = checkTournamentNum(
    "maxCandidates",
    obj.maxCandidates,
    TOURNAMENT_LIMITS.DEFAULT_CANDIDATES,
    1,
    TOURNAMENT_LIMITS.MAX_CANDIDATES,
    true,
    `in [1, ${TOURNAMENT_LIMITS.MAX_CANDIDATES}]`,
  )
  if (typeof maxCandidates === "string") return { ok: false, error: maxCandidates }
  const maxIterations = checkTournamentNum(
    "maxIterations",
    obj.maxIterations,
    TOURNAMENT_LIMITS.DEFAULT_ITERATIONS,
    1,
    TOURNAMENT_LIMITS.MAX_ITERATIONS,
    true,
    `in [1, ${TOURNAMENT_LIMITS.MAX_ITERATIONS}]`,
  )
  if (typeof maxIterations === "string") return { ok: false, error: maxIterations }
  return { levels, branchingFactor, maxCandidates, maxIterations }
}

/** Decimal tournament fields: unit cost and pass threshold. */
function checkTournamentDecimals(
  obj: Record<string, unknown>,
): { unitCostUsd: number; passScoreThreshold: number } | { ok: false; error: string } {
  const unitCostUsd = checkTournamentNum(
    "unitCostUsd",
    obj.unitCostUsd,
    TOURNAMENT_LIMITS.DEFAULT_UNIT_COST_USD,
    TOURNAMENT_LIMITS.MIN_UNIT_COST_USD,
    Number.POSITIVE_INFINITY,
    false,
    `>= ${TOURNAMENT_LIMITS.MIN_UNIT_COST_USD}`,
  )
  if (typeof unitCostUsd === "string") return { ok: false, error: unitCostUsd }
  const passScoreThreshold = checkTournamentNum(
    "passScoreThreshold",
    obj.passScoreThreshold,
    TOURNAMENT_LIMITS.DEFAULT_PASS_THRESHOLD,
    0,
    100,
    false,
    "in [0, 100]",
  )
  if (typeof passScoreThreshold === "string") return { ok: false, error: passScoreThreshold }
  return { unitCostUsd, passScoreThreshold }
}

function validateTournamentConfig(
  raw?: unknown,
): { ok: true; config: TournamentConfig } | { ok: false; error: string } {
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    return { ok: false, error: "tournament config must be a plain object" }
  }
  const obj = (raw ?? {}) as Record<string, unknown>

  const widthRes = resolveTournamentWidths(obj)
  if ("error" in widthRes) return widthRes
  const intsRes = checkTournamentInts(obj, widthRes.rawWidth)
  if ("error" in intsRes) return intsRes
  const decimalsRes = checkTournamentDecimals(obj)
  if ("error" in decimalsRes) return decimalsRes

  return {
    ok: true,
    config: {
      levels: intsRes.levels,
      branchingFactor: intsRes.branchingFactor,
      maxCandidates: intsRes.maxCandidates,
      maxIterations: intsRes.maxIterations,
      passScoreThreshold: decimalsRes.passScoreThreshold,
      unitCostUsd: decimalsRes.unitCostUsd,
    },
  }
}

export function tournamentConfigsEqual(a: TournamentConfig, b: TournamentConfig): boolean {
  return (
    a.levels === b.levels &&
    a.branchingFactor === b.branchingFactor &&
    a.maxCandidates === b.maxCandidates &&
    a.maxIterations === b.maxIterations &&
    a.passScoreThreshold === b.passScoreThreshold &&
    a.unitCostUsd === b.unitCostUsd
  )
}

export function resolveAndValidateTournamentConfig(
  tournamentInput: unknown,
  boundsInput: unknown,
): { ok: true; config: TournamentConfig } | { ok: false; error: string; conflict?: boolean } {
  if (tournamentInput !== undefined && boundsInput !== undefined) {
    const tRes = validateTournamentConfig(tournamentInput)
    if (!tRes.ok) return tRes
    const bRes = validateTournamentConfig(boundsInput)
    if (!bRes.ok) return bRes
    if (!tournamentConfigsEqual(tRes.config, bRes.config)) {
      return { ok: false, error: "pass either tournament or tournamentBounds, not conflicting values", conflict: true }
    }
    return tRes
  }
  return validateTournamentConfig(tournamentInput ?? boundsInput)
}

function roundUsd(n: number): number {
  return Math.round(n * 100) / 100
}

/** Level-by-level merge plan: how many merges fit under the candidate cap. */
function planMergeCalls(config: TournamentConfig, width: number): { mergeCalls: number; totalSlots: number } {
  let mergeCalls = 0
  let nodes = width
  let totalSlots = width
  for (let lvl = 1; lvl < config.levels; lvl++) {
    if (nodes <= 1 || totalSlots >= config.maxCandidates) break
    const merged = Math.min(Math.ceil(nodes / 2), config.maxCandidates - totalSlots)
    if (merged <= 0) break
    mergeCalls += merged
    totalSlots += merged
    nodes = merged
  }
  return { mergeCalls, totalSlots }
}

/** Refusal reason when the budget cannot cover the tournament, if any. */
function budgetRefusalReason(args: {
  budget: number
  spentPct: number
  remainingUsd: number
  estimatedMinUsd: number
  estimatedCompletionUsd: number
  dispatchCapUsd: number
}): string | undefined {
  const { budget, spentPct, remainingUsd, estimatedMinUsd, estimatedCompletionUsd, dispatchCapUsd } = args
  if (budget <= 0) {
    return "massive-proof tournament requires a positive budgetUsd (> 0)"
  }
  if (spentPct >= BUDGET_HALT_PCT) {
    return `existing spend is already ${spentPct}% of $${budget} (>= ${BUDGET_HALT_PCT}% halt threshold)`
  }
  if (remainingUsd < estimatedMinUsd) {
    return `insufficient remaining budget ($${remainingUsd.toFixed(2)} < minimum 1-iteration estimate $${estimatedMinUsd.toFixed(2)})`
  }
  if (estimatedCompletionUsd > dispatchCapUsd) {
    return `budget cannot reach the last required action before the ${BUDGET_HALT_PCT}% dispatch halt (estimated completion $${estimatedCompletionUsd.toFixed(2)} > ${BUDGET_HALT_PCT}% cap $${dispatchCapUsd.toFixed(2)} of $${budget})`
  }
  return undefined
}

export function estimateTournamentBudget(
  config: TournamentConfig,
  existingSpentUsd = 0,
  budgetUsd = 20,
): BudgetEstimate {
  const spent = typeof existingSpentUsd === "number" && Number.isFinite(existingSpentUsd) && existingSpentUsd >= 0
    ? existingSpentUsd
    : 0
  const budget = typeof budgetUsd === "number" && Number.isFinite(budgetUsd) ? budgetUsd : -1

  const w = Math.min(config.branchingFactor, config.maxCandidates)
  const proposeCalls = w
  const { mergeCalls } = planMergeCalls(config, w)
  const falsifyCalls = proposeCalls + mergeCalls
  const dispatchesPerIteration = proposeCalls + falsifyCalls + mergeCalls
  const refereeCalls = 1
  const victoryAuditCalls = 1

  const estimatedMinUsd = roundUsd((dispatchesPerIteration + refereeCalls + victoryAuditCalls) * config.unitCostUsd)
  // Every iteration that reaches scoring gets one referee call (max case), while
  // the victory audit happens only once.
  const estimatedMaxUsd = roundUsd(
    (dispatchesPerIteration * config.maxIterations + config.maxIterations + victoryAuditCalls) * config.unitCostUsd,
  )

  const remainingUsd = roundUsd(budget - spent)
  const spentPct = budget > 0 ? budgetPercent(spent, budget) : 100
  // Dispatch halts at >= BUDGET_HALT_PCT of budget, so a budget is only
  // sufficient when the estimated completion (including the final audit) still
  // fits under that cap.
  const dispatchCapUsd = budget > 0 ? roundUsd(budget * (BUDGET_HALT_PCT / 100)) : 0
  const estimatedCompletionUsd = roundUsd(spent + estimatedMinUsd)

  const refusalReason = budgetRefusalReason({
    budget,
    spentPct,
    remainingUsd,
    estimatedMinUsd,
    estimatedCompletionUsd,
    dispatchCapUsd,
  })

  return {
    proposeCalls,
    mergeCalls,
    falsifyCalls,
    refereeCalls,
    victoryAuditCalls,
    dispatchesPerIteration,
    estimatedMinUsd,
    estimatedMaxUsd,
    unitCostUsd: config.unitCostUsd,
    budgetUsd: budget,
    existingSpentUsd: spent,
    remainingUsd,
    spentPct,
    sufficient: refusalReason === undefined,
    ...(refusalReason ? { refusalReason } : {}),
  }
}

// ---------------------------------------------------------------------------
// Deterministic Candidate Comparator & Ranking
// ---------------------------------------------------------------------------

function verdictRank(v: RefereeVerdict | null): number {
  if (v === "PASS") return 3
  if (v === "NEEDS_REVISION") return 2
  if (v === null) return 1
  return 0 // FAIL
}

function finiteScoreOf(c: CandidateNode): number {
  return typeof c.score === "number" && Number.isFinite(c.score) ? c.score : -1
}

function compareCandidateIds(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function survivalsCountOf(c: CandidateNode): number {
  return Array.isArray(c.refutations) ? c.refutations.filter((r) => r.verdict === "SURVIVES").length : 0
}

export function compareCandidates(a: CandidateNode, b: CandidateNode): number {
  const prunedA = a.status === "pruned" ? 1 : 0
  const prunedB = b.status === "pruned" ? 1 : 0
  if (prunedA !== prunedB) return prunedA - prunedB

  const vA = verdictRank(a.refereeVerdict)
  const vB = verdictRank(b.refereeVerdict)
  if (vA !== vB) return vB - vA

  const sA = finiteScoreOf(a)
  const sB = finiteScoreOf(b)
  if (sA !== sB) return sB - sA

  const survA = survivalsCountOf(a)
  const survB = survivalsCountOf(b)
  if (survA !== survB) return survB - survA

  if (a.level !== b.level) return b.level - a.level

  return compareCandidateIds(a.id, b.id)
}

function rankCandidates(candidatesMap: Record<string, CandidateNode>): RankedCandidate[] {
  const list: CandidateNode[] = []
  for (const key of Object.keys(candidatesMap)) {
    if (RESERVED_KEYS.has(key)) continue
    const c = candidatesMap[key]
    if (c && typeof c === "object") list.push(c)
  }
  list.sort(compareCandidates)
  return list.map((c, idx) => ({
    rank: idx + 1,
    id: c.id,
    iteration: c.iteration,
    level: c.level,
    status: c.status,
    score: c.score,
    refereeVerdict: c.refereeVerdict,
    survivalsCount: survivalsCountOf(c),
    refutationsCount: Array.isArray(c.refutations) ? c.refutations.length : 0,
    agent: c.agent,
  }))
}

// ---------------------------------------------------------------------------
// Manifest & Report Helpers
// ---------------------------------------------------------------------------

export function tournamentDir(run: string): string {
  return join(run, "tournament")
}

export function manifestPathOf(run: string): string {
  return join(run, "tournament", "manifest.json")
}

function verdictPathOf(run: string): string {
  return join(run, "tournament", "verdict.json")
}

export function reportPathOf(run: string): string {
  return join(run, "TOURNAMENT_REPORT.md")
}

function validRankedCandidates(value: unknown, allowEmpty = false): boolean {
  if (!Array.isArray(value)) return false
  if (value.length === 0) return allowEmpty
  return value.every(
    (r: any) => !!r && typeof r === "object" && typeof r.id === "string" && r.id.length > 0 && typeof r.rank === "number" && Number.isFinite(r.rank),
  )
}

/** A COMPLETED phase is a claim of evidence: rankings and verdict must be valid. */
function validateCompletedManifest(m: TournamentManifest): string | null {
  if (m.phase !== "COMPLETED") return null
  if (!validRankedCandidates(m.rankedCandidates)) {
    return "refused: completed tournament/manifest.json has no valid rankedCandidates"
  }
  const v: any = m.verdict
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.status !== "string" ||
    typeof v.verdict !== "string" ||
    !validRankedCandidates(v.rankedCandidates)
  ) {
    return "refused: completed tournament/manifest.json has no valid verdict"
  }
  return null
}

/** Shared persist tail for the state-transition verbs. */
function finalizeTransition(run: string, manifest: TournamentManifest, now: string): void {
  manifest.rankedCandidates = rankCandidates(manifest.candidates)
  manifest.updatedAt = now
  writeTournamentManifest(run, manifest)
}

export function readTournamentManifest(
  run: string,
): { status: "ok"; manifest: TournamentManifest } | { status: "absent" } | { status: "error"; error: string } {
  const res = readBoundedRunJson<TournamentManifest>(run, manifestPathOf(run), MAX_MANIFEST_BYTES)
  if (res.status === "absent") return { status: "absent" }
  if (res.status === "error") return { status: "error", error: res.error }
  const m = res.value
  if (!m || typeof m !== "object" || !TOURNAMENT_PHASES.has(m.phase) || !m.config) {
    return { status: "error", error: "refused: tournament/manifest.json has invalid schema" }
  }
  const completedError = validateCompletedManifest(m)
  if (completedError) {
    return { status: "error", error: completedError }
  }
  m.candidates = nullMap<CandidateNode>(m.candidates)
  return { status: "ok", manifest: m }
}

export function readTournamentVerdict(
  run: string,
): { status: "ok"; verdict: TournamentVerdict } | { status: "absent" } | { status: "error"; error: string } {
  const res = readBoundedRunJson<TournamentVerdict>(run, verdictPathOf(run), MAX_MANIFEST_BYTES)
  if (res.status === "absent") return { status: "absent" }
  if (res.status === "error") return { status: "error", error: res.error }
  const v = res.value
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.status !== "string" ||
    typeof v.verdict !== "string" ||
    !validRankedCandidates(v.rankedCandidates, true)
  ) {
    return { status: "error", error: "refused: tournament/verdict.json has invalid schema" }
  }
  return { status: "ok", verdict: v }
}

function writeTournamentManifest(run: string, manifest: TournamentManifest): void {
  writeSafeRunJson(run, manifestPathOf(run), manifest)
}

export function initTournamentManifest(opts: {
  run: string
  sessionId: string
  config: TournamentConfig
  budgetEstimate: BudgetEstimate
  explicitFlag: boolean
  explicitRequestSignal: boolean
  now?: string
}): TournamentManifest {
  const now = opts.now ?? new Date().toISOString()
  const manifest: TournamentManifest = {
    version: 1,
    sessionId: clean(opts.sessionId, 64),
    phase: "PROPOSE",
    iteration: 1,
    currentLevel: 0,
    optInProof: {
      explicitFlag: opts.explicitFlag,
      explicitRequestSignal: opts.explicitRequestSignal,
      recordedAt: now,
    },
    config: opts.config,
    budgetEstimate: opts.budgetEstimate,
    candidates: nullMap<CandidateNode>(),
    rankedCandidates: [],
    verdict: null,
    cancelled: null,
    createdAt: now,
    updatedAt: now,
  }
  writeTournamentManifest(opts.run, manifest)
  return manifest
}

function renderTournamentReportMd(manifest: TournamentManifest, verdict: TournamentVerdict): string {
  const lines: string[] = [
    `# Tournament Report — ${clean(manifest.sessionId, 64)}`,
    "",
    `- **Phase:** ${manifest.phase}`,
    `- **Status:** ${verdict.status} (${verdict.verdict})`,
    `- **Iterations completed:** ${verdict.iterationsCompleted}`,
    `- **Candidates:** ${verdict.totalCandidates} total (${verdict.survivingCandidates} surviving)`,
    `- **Winner:** ${verdict.winnerId ?? "none"}`,
    `- **Referee:** ${verdict.refereeAgent ?? "none"}`,
    `- **Generated at:** ${verdict.generatedAt}`,
  ]
  if (manifest.cancelled) {
    lines.push(
      `- **Cancellation trigger:** ${manifest.cancelled.trigger}`,
      `- **Cancellation reason:** ${clean(manifest.cancelled.reason, 300)}`,
    )
  }
  lines.push("", "## Summary", "", cleanBlock(verdict.summary, 1500), "", "## Ranked Candidates", "")
  if (verdict.rankedCandidates.length === 0) {
    lines.push("_No candidates were proposed._")
  } else {
    lines.push(
      "| Rank | Candidate | Iteration | Level | Status | Referee Verdict | Score | Survivals |",
      "|---:|---|---:|---:|---|---|---:|---:|",
    )
    for (const r of verdict.rankedCandidates) {
      lines.push(
        `| ${r.rank} | ${clean(r.id, 64)} | ${r.iteration} | ${r.level} | ${r.status} | ${r.refereeVerdict ?? "—"} | ${r.score ?? "—"} | ${r.survivalsCount} |`,
      )
    }
  }
  lines.push("")
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// State Transitions
// ---------------------------------------------------------------------------

function candidatesAt(manifest: TournamentManifest, iteration: number, level: number): CandidateNode[] {
  const out: CandidateNode[] = []
  for (const k of Object.keys(manifest.candidates)) {
    const c = manifest.candidates[k]
    if (c?.iteration === iteration && c.level === level) out.push(c)
  }
  return out
}

function totalCandidateCount(manifest: TournamentManifest): number {
  return Object.keys(manifest.candidates).length
}

/** Phase-gate shared by the state-transition verbs; null when allowed. */
function requirePhase(manifest: TournamentManifest, phase: TournamentPhase, verb: string): string | null {
  return manifest.phase !== phase ? `refused: cannot ${verb} during phase ${manifest.phase} (expected ${phase})` : null
}

/** `team/<role>` agent allowlist shared by propose/falsify/merge/score/audit. */
function cleanAgentName(agent: unknown, fallback: string): string {
  return agent !== undefined && agent !== null ? clean(agent, 64).trim() : fallback
}

function duplicateCandidateError(manifest: TournamentManifest, id: string): string | null {
  return ownHas(manifest.candidates, id) ? `refused: candidateId "${id}" already exists` : null
}

const FALSIFY_STATUS: Record<RefutationVerdict, CandidateStatus> = {
  FALSIFIED: "pruned",
  WEAKENED: "weakened",
  SURVIVES: "survives",
}

/** Round-advancement policy after a falsification: merge, score, or next round. */
function advancePhaseAfterFalsify(manifest: TournamentManifest, nodesHere: CandidateNode[]): void {
  const survivors = nodesHere.filter((n) => n.status === "survives" || n.status === "weakened")
  const total = totalCandidateCount(manifest)
  if (survivors.length > 1 && manifest.currentLevel + 1 < manifest.config.levels && total < manifest.config.maxCandidates) {
    manifest.phase = "MERGE"
  } else if (survivors.length >= 1) {
    manifest.phase = "REFEREE_SCORE"
  } else if (manifest.iteration < manifest.config.maxIterations && total < manifest.config.maxCandidates) {
    manifest.iteration += 1
    manifest.currentLevel = 0
    manifest.phase = "PROPOSE"
  } else {
    manifest.phase = "REFEREE_SCORE"
  }
}

function writeCandidateArtifacts(run: string, cand: CandidateNode): void {
  writeSafeRunJson(run, join(tournamentDir(run), "candidates", `${cand.id}.json`), cand)
  const md = [
    `# Candidate ${cand.id}`,
    "",
    `- **Iteration:** ${cand.iteration}`,
    `- **Level:** ${cand.level}`,
    `- **Agent:** ${cand.agent}`,
    `- **Status:** ${cand.status}`,
    `- **Parents:** ${cand.parentIds.length ? cand.parentIds.join(", ") : "none"}`,
    "",
    "## Summary",
    "",
    cand.summary,
    "",
    "## Proof Sketch",
    "",
    cand.proofSketch,
    "",
  ].join("\n")
  writeSafeRunFile(run, join(tournamentDir(run), "candidates", `${cand.id}.md`), md)
}

/** Propose identity: safe id, unused id, and an allowed proposer agent. */
function validateProposeIdentity(
  manifest: TournamentManifest,
  input: { candidateId: unknown; agent?: unknown },
): { id: string; agent: string } | { ok: false; error: string } {
  if (!isSafeCandidateId(input.candidateId)) {
    return {
      ok: false,
      error: `refused: invalid candidateId "${clean(input.candidateId, 32)}" (must match ${CANDIDATE_ID})`,
    }
  }
  const duplicateError = duplicateCandidateError(manifest, input.candidateId)
  if (duplicateError) return { ok: false, error: duplicateError }
  const agent = cleanAgentName(input.agent, "team/proposer")
  if (agent !== "team/proposer" && agent !== "team/proof-worker") {
    return { ok: false, error: `refused: propose requires agent team/proposer or team/proof-worker (got "${agent}")` }
  }
  return { id: input.candidateId, agent }
}

/** Advance out of PROPOSE once the level or run is full, or the round closes. */
function closeProposeRound(
  manifest: TournamentManifest,
  atLevel0Count: number,
  total: number,
  closeRound: unknown,
): void {
  if (
    atLevel0Count + 1 >= manifest.config.branchingFactor ||
    total + 1 >= manifest.config.maxCandidates ||
    closeRound === true
  ) {
    manifest.phase = "FALSIFY_PRUNE"
  }
}

export function proposeCandidate(
  run: string,
  manifest: TournamentManifest,
  input: { candidateId: unknown; summary?: unknown; proofSketch?: unknown; agent?: unknown; closeRound?: boolean },
): { ok: true; candidate: CandidateNode; manifest: TournamentManifest } | { ok: false; error: string } {
  const phaseError = requirePhase(manifest, "PROPOSE", "propose")
  if (phaseError) return { ok: false, error: phaseError }
  const identityRes = validateProposeIdentity(manifest, input)
  if ("error" in identityRes) return identityRes
  const { id, agent } = identityRes

  const total = totalCandidateCount(manifest)
  if (total >= manifest.config.maxCandidates) {
    return { ok: false, error: `refused: maxCandidates cap (${manifest.config.maxCandidates}) reached` }
  }

  const atLevel0 = candidatesAt(manifest, manifest.iteration, 0)
  if (atLevel0.length >= manifest.config.branchingFactor) {
    return {
      ok: false,
      error: `refused: branchingFactor (${manifest.config.branchingFactor}) reached for iteration ${manifest.iteration}`,
    }
  }

  const summary = clean(input.summary, 500).trim()
  if (!summary) {
    return { ok: false, error: "refused: summary is required for propose" }
  }
  const proofSketch = cleanBlock(input.proofSketch ?? summary, 4000)
  const now = new Date().toISOString()

  const cand: CandidateNode = {
    id,
    iteration: manifest.iteration,
    level: 0,
    parentIds: [],
    agent,
    status: "proposed",
    summary,
    proofSketch,
    refutations: [],
    score: null,
    rubric: null,
    refereeVerdict: null,
    createdAt: now,
    updatedAt: now,
  }

  manifest.candidates[id] = cand
  writeCandidateArtifacts(run, cand)

  closeProposeRound(manifest, atLevel0.length, total, input.closeRound)
  finalizeTransition(run, manifest, now)
  return { ok: true, candidate: cand, manifest }
}

/** Falsify target: known candidate at the current iteration and level, not pruned. */
function validateFalsifyTarget(
  manifest: TournamentManifest,
  input: { candidateId: unknown },
): { id: string; cand: CandidateNode } | { ok: false; error: string } {
  if (!isSafeCandidateId(input.candidateId)) {
    return { ok: false, error: `refused: invalid candidateId "${clean(input.candidateId, 32)}"` }
  }
  const id = input.candidateId
  if (!ownHas(manifest.candidates, id)) {
    return { ok: false, error: `refused: candidate "${id}" not found` }
  }
  const cand = manifest.candidates[id]
  if (cand.iteration !== manifest.iteration || cand.level !== manifest.currentLevel) {
    return {
      ok: false,
      error: `refused: candidate "${id}" is at (iter=${cand.iteration}, level=${cand.level}), expected (iter=${manifest.iteration}, level=${manifest.currentLevel})`,
    }
  }
  if (cand.status === "pruned") {
    return { ok: false, error: `refused: candidate "${id}" is already pruned` }
  }
  return { id, cand }
}

/** Falsify reason and optional counterexample, normalized and bounded. */
function resolveFalsifyReason(
  input: { verdict: unknown; reason?: unknown; counterexample?: unknown },
  verdict: string,
): { reason: string; counterexample?: string } {
  const reason = clean(input.reason ?? verdict, 500).trim()
  const counterexample =
    typeof input.counterexample === "string" && input.counterexample.trim()
      ? cleanBlock(input.counterexample, 1000)
      : undefined
  return { reason, counterexample }
}

/** Record one refutation, advance status, and persist the candidate artifacts. */
function appendFalsifierRefutation(
  run: string,
  manifest: TournamentManifest,
  id: string,
  cand: CandidateNode,
  agent: string,
  verdict: RefutationVerdict,
  reason: string,
  counterexample: string | undefined,
  now: string,
): void {
  cand.refutations.push({
    agent,
    verdict,
    reason,
    ...(counterexample ? { counterexample } : {}),
    at: now,
  })
  cand.status = FALSIFY_STATUS[verdict] ?? "survives"
  if (verdict === "FALSIFIED") cand.prunedReason = clean(reason, 200)
  cand.updatedAt = now

  writeCandidateArtifacts(run, cand)
  writeSafeRunJson(run, join(tournamentDir(run), "critiques", `${id}-falser.json`), {
    candidateId: id,
    iteration: cand.iteration,
    level: cand.level,
    refutations: cand.refutations,
    status: cand.status,
    updatedAt: now,
  })
}

export function falsifyCandidate(
  run: string,
  manifest: TournamentManifest,
  input: {
    candidateId: unknown
    verdict: unknown
    reason?: unknown
    counterexample?: unknown
    agent?: unknown
  },
): { ok: true; candidate: CandidateNode; manifest: TournamentManifest } | { ok: false; error: string } {
  const falsifyPhaseError = requirePhase(manifest, "FALSIFY_PRUNE", "falsify")
  if (falsifyPhaseError) return { ok: false, error: falsifyPhaseError }
  const targetRes = validateFalsifyTarget(manifest, input)
  if ("error" in targetRes) return targetRes
  const { id, cand } = targetRes

  const agent = cleanAgentName(input.agent, "team/falsifier")
  if (agent !== "team/falsifier") {
    return { ok: false, error: `refused: falsify requires agent team/falsifier (got "${agent}")` }
  }

  const verdict = clean(input.verdict, 32).trim().toUpperCase()
  if (verdict !== "SURVIVES" && verdict !== "WEAKENED" && verdict !== "FALSIFIED") {
    return { ok: false, error: `refused: invalid falsifier verdict "${verdict}" (expected SURVIVES | WEAKENED | FALSIFIED)` }
  }
  if (cand.refutations.length >= TOURNAMENT_LIMITS.MAX_REFUTATIONS) {
    return { ok: false, error: `refused: max refutations (${TOURNAMENT_LIMITS.MAX_REFUTATIONS}) reached for "${id}"` }
  }

  const { reason, counterexample } = resolveFalsifyReason(input, verdict)
  const now = new Date().toISOString()
  appendFalsifierRefutation(run, manifest, id, cand, agent, verdict, reason, counterexample, now)

  // Check whether every node at (iteration, currentLevel) has been falsified >= 1 time.
  const nodesHere = candidatesAt(manifest, manifest.iteration, manifest.currentLevel)
  const allChecked = nodesHere.length > 0 && nodesHere.every((n) => n.refutations.length >= 1)
  if (allChecked) {
    advancePhaseAfterFalsify(manifest, nodesHere)
  }

  finalizeTransition(run, manifest, now)
  return { ok: true, candidate: cand, manifest }
}

/** De-duplicate and validate merge parent ids: >= 2 distinct, well-formed. */
function dedupeParentIds(input: { parentIds: unknown }): { ok: true; parents: string[] } | { ok: false; error: string } {
  if (!Array.isArray(input.parentIds) || input.parentIds.length < 2) {
    return { ok: false, error: "refused: merge requires at least 2 parentIds" }
  }
  const uniqueParents: string[] = []
  for (const rawPid of input.parentIds) {
    if (!isSafeCandidateId(rawPid)) {
      return { ok: false, error: `refused: invalid parentId "${clean(rawPid, 32)}"` }
    }
    if (!uniqueParents.includes(rawPid)) uniqueParents.push(rawPid)
  }
  if (uniqueParents.length < 2) {
    return { ok: false, error: "refused: merge requires at least 2 distinct parentIds" }
  }
  return { ok: true, parents: uniqueParents }
}

/** Validate one merge parent: known, current-level, and not pruned. */
function validateMergeParent(pid: string, manifest: TournamentManifest): string | null {
  if (!ownHas(manifest.candidates, pid)) {
    return `refused: parent candidate "${pid}" not found`
  }
  const p = manifest.candidates[pid]
  if (p.iteration !== manifest.iteration || p.level !== manifest.currentLevel) {
    return `refused: parent "${pid}" is at (iter=${p.iteration}, level=${p.level}), expected (iter=${manifest.iteration}, level=${manifest.currentLevel})`
  }
  if (p.status === "pruned") {
    return `refused: cannot merge pruned candidate "${pid}"`
  }
  return null
}

/** Advance out of MERGE once enough merges landed or the level closes. */
function advanceMergePhase(
  manifest: TournamentManifest,
  nextLevel: number,
  mergesAtNext: number,
  expectedMerges: number,
  newTotal: number,
  closeLevel: unknown,
): void {
  if (mergesAtNext >= expectedMerges || newTotal >= manifest.config.maxCandidates || closeLevel === true) {
    manifest.currentLevel = nextLevel
    manifest.phase = "FALSIFY_PRUNE"
  }
}
/** Validate merge parents: >= 2 distinct, live candidates at the current level. */
function resolveMergeParents(
  input: { parentIds: unknown },
  manifest: TournamentManifest,
): { ok: true; parents: string[] } | { ok: false; error: string } {
  const deduped = dedupeParentIds(input)
  if (!deduped.ok) return deduped
  const uniqueParents = deduped.parents

  for (const pid of uniqueParents) {
    const parentError = validateMergeParent(pid, manifest)
    if (parentError) return { ok: false, error: parentError }
  }
  return { ok: true, parents: uniqueParents }
}

export function mergeCandidates(
  run: string,
  manifest: TournamentManifest,
  input: {
    candidateId: unknown
    parentIds: unknown
    summary?: unknown
    proofSketch?: unknown
    agent?: unknown
    closeLevel?: boolean
  },
): { ok: true; candidate: CandidateNode; manifest: TournamentManifest } | { ok: false; error: string } {
  const mergePhaseError = requirePhase(manifest, "MERGE", "merge")
  if (mergePhaseError) return { ok: false, error: mergePhaseError }
  if (!isSafeCandidateId(input.candidateId)) {
    return { ok: false, error: `refused: invalid candidateId "${clean(input.candidateId, 32)}"` }
  }
  const id = input.candidateId
  const mergeDuplicateError = duplicateCandidateError(manifest, id)
  if (mergeDuplicateError) return { ok: false, error: mergeDuplicateError }

  const agent = cleanAgentName(input.agent, "team/synthesizer")
  if (agent !== "team/synthesizer") {
    return { ok: false, error: `refused: merge requires agent team/synthesizer (got "${agent}")` }
  }

  const total = totalCandidateCount(manifest)
  if (total >= manifest.config.maxCandidates) {
    return { ok: false, error: `refused: maxCandidates cap (${manifest.config.maxCandidates}) reached` }
  }

  const parentsRes = resolveMergeParents(input, manifest)
  if (!parentsRes.ok) return parentsRes
  const uniqueParents = parentsRes.parents

  const summary = clean(input.summary, 500).trim()
  if (!summary) {
    return { ok: false, error: "refused: summary is required for merge" }
  }
  const proofSketch = cleanBlock(input.proofSketch ?? summary, 4000)
  const nextLevel = manifest.currentLevel + 1
  const now = new Date().toISOString()

  const merged: CandidateNode = {
    id,
    iteration: manifest.iteration,
    level: nextLevel,
    parentIds: uniqueParents,
    agent,
    status: "merged",
    summary,
    proofSketch,
    refutations: [],
    score: null,
    rubric: null,
    refereeVerdict: null,
    createdAt: now,
    updatedAt: now,
  }

  manifest.candidates[id] = merged
  writeCandidateArtifacts(run, merged)
  writeSafeRunJson(run, join(tournamentDir(run), "merges", `L${nextLevel}-${id}.json`), {
    candidateId: id,
    iteration: manifest.iteration,
    level: nextLevel,
    parentIds: uniqueParents,
    agent,
    summary,
    createdAt: now,
  })

  const survivorsAtCurrent = candidatesAt(manifest, manifest.iteration, manifest.currentLevel).filter(
    (c) => c.status === "survives" || c.status === "weakened",
  )
  const expectedMerges = Math.ceil(survivorsAtCurrent.length / 2)
  const mergesAtNext = candidatesAt(manifest, manifest.iteration, nextLevel)
  const newTotal = total + 1
  advanceMergePhase(manifest, nextLevel, mergesAtNext.length, expectedMerges, newTotal, input.closeLevel)

  finalizeTransition(run, manifest, now)
  return { ok: true, candidate: merged, manifest }
}

/** Clamp one rubric component to [0, 100]; error string when not a finite number. */
function clampRubricComponent(v: unknown, name: string): number | string {
  if (typeof v !== "number" || !Number.isFinite(v)) return `refused: ${name} must be a finite number`
  return Math.max(0, Math.min(100, v))
}

/** Referee verdicts are a closed set; normalize or reject. */
function parseRefereeVerdict(entry: Record<string, unknown>): { ok: true; verdict: RefereeVerdict } | { ok: false; error: string } {
  const verdict = clean(entry.verdict, 32).trim().toUpperCase()
  if (verdict !== "PASS" && verdict !== "NEEDS_REVISION" && verdict !== "FAIL") {
    return { ok: false, error: `refused: invalid referee verdict "${verdict}" (expected PASS | NEEDS_REVISION | FAIL)` }
  }
  return { ok: true, verdict: verdict as RefereeVerdict }
}

/** Validate one score entry: object shape with a known candidate id. */
function validateScoreEntry(
  item: unknown,
  manifest: TournamentManifest,
): { entry: Record<string, unknown>; cid: string } | { ok: false; error: string } {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, error: "refused: each score entry must be an object" }
  }
  const entry = item as Record<string, unknown>
  const cid = entry.candidateId
  if (!isSafeCandidateId(cid) || !ownHas(manifest.candidates, cid)) {
    return { ok: false, error: `refused: candidate "${clean(cid, 32)}" not found` }
  }
  return { entry, cid }
}

function applySingleScoreItem(item: unknown, manifest: TournamentManifest, run: string, now: string): string | null {
  const validRes = validateScoreEntry(item, manifest)
  if ("error" in validRes) return validRes.error
  const { entry, cid } = validRes
  const soundness = clampRubricComponent(entry.soundness, "soundness")
  if (typeof soundness === "string") return soundness
  const completeness = clampRubricComponent(entry.completeness, "completeness")
  if (typeof completeness === "string") return completeness
  const clarity = clampRubricComponent(entry.clarity, "clarity")
  if (typeof clarity === "string") return clarity

  const verdictRes = parseRefereeVerdict(entry)
  if (!verdictRes.ok) return verdictRes.error
  const verdict = verdictRes.verdict

  const cand = manifest.candidates[cid]
  cand.rubric = { soundness, completeness, clarity }
  cand.score = Math.round((0.5 * soundness + 0.35 * completeness + 0.15 * clarity) * 100) / 100
  cand.refereeVerdict = verdict
  if (typeof entry.notes === "string" && entry.notes.trim()) {
    cand.refereeNotes = clean(entry.notes, 500)
  }
  cand.updatedAt = now
  writeCandidateArtifacts(run, cand)
  return null
}

/** Duplicate ids inside one scores batch are a caller bug; report the first. */
function findDuplicateScoreId(scores: unknown[]): string | null {
  const seenScoreIds = new Set<string>()
  for (const item of scores) {
    const cid = item && typeof item === "object" && !Array.isArray(item) ? (item as any).candidateId : undefined
    if (typeof cid === "string") {
      if (seenScoreIds.has(cid)) return cid
      seenScoreIds.add(cid)
    }
  }
  return null
}

/** The top rank passes when it is unpruned, referee-PASS, and meets threshold. */
function scoreTopPasses(top: RankedCandidate | undefined, passScoreThreshold: number): boolean {
  return (
    !!top &&
    top.status !== "pruned" &&
    top.refereeVerdict === "PASS" &&
    typeof top.score === "number" &&
    top.score >= passScoreThreshold
  )
}

/** Advance out of REFEREE_SCORE: victory audit, or the next propose round. */
function advancePhaseAfterScoring(
  manifest: TournamentManifest,
  topPasses: boolean,
  finalize: unknown,
): void {
  const total = totalCandidateCount(manifest)
  if (
    topPasses ||
    manifest.iteration >= manifest.config.maxIterations ||
    total >= manifest.config.maxCandidates ||
    finalize === true
  ) {
    manifest.phase = "VICTORY_AUDIT"
  } else {
    manifest.iteration += 1
    manifest.currentLevel = 0
    manifest.phase = "PROPOSE"
  }
}

export function scoreCandidates(
  run: string,
  manifest: TournamentManifest,
  input: {
    scores: unknown
    agent?: unknown
    finalize?: boolean
  },
): { ok: true; manifest: TournamentManifest } | { ok: false; error: string } {
  const scorePhaseError = requirePhase(manifest, "REFEREE_SCORE", "score")
  if (scorePhaseError) return { ok: false, error: scorePhaseError }
  const agent = cleanAgentName(input.agent, "team/referee")
  if (agent !== "team/referee") {
    return { ok: false, error: `refused: score requires agent team/referee (got "${agent}")` }
  }

  if (!Array.isArray(input.scores) || input.scores.length === 0) {
    return { ok: false, error: "refused: scores must be a non-empty array" }
  }
  const candidateCount = totalCandidateCount(manifest)
  const duplicateScoreId = findDuplicateScoreId(input.scores)
  if (duplicateScoreId !== null) {
    return { ok: false, error: `refused: duplicate candidateId "${clean(duplicateScoreId, 32)}" in scores batch` }
  }
  if (input.scores.length > candidateCount) {
    return {
      ok: false,
      error: `refused: scores batch (${input.scores.length}) exceeds the number of tournament candidates (${candidateCount})`,
    }
  }

  const now = new Date().toISOString()
  for (const item of input.scores) {
    const err = applySingleScoreItem(item, manifest, run, now)
    if (err) return { ok: false, error: err }
  }

  manifest.rankedCandidates = rankCandidates(manifest.candidates)
  const topPasses = scoreTopPasses(manifest.rankedCandidates[0], manifest.config.passScoreThreshold)

  advancePhaseAfterScoring(manifest, topPasses, input.finalize)

  finalizeTransition(run, manifest, now)
  return { ok: true, manifest }
}

/** Resolve the audit winner: explicit winnerId, else the top unpruned rank. */
function resolveAuditWinner(
  manifest: TournamentManifest,
  winnerId: unknown,
): { ok: true; winnerId: string | null } | { ok: false; error: string } {
  if (winnerId !== undefined && winnerId !== null && winnerId !== "") {
    if (!isSafeCandidateId(winnerId) || !ownHas(manifest.candidates, winnerId)) {
      return { ok: false, error: `refused: winnerId "${clean(winnerId, 32)}" not found` }
    }
    return { ok: true, winnerId }
  }
  const firstNonPruned = manifest.rankedCandidates.find((c) => c.status !== "pruned")
  return { ok: true, winnerId: firstNonPruned ? firstNonPruned.id : null }
}

/** A PASS audit requires a live winner that met the referee bar. */
function validatePassWinner(
  manifest: TournamentManifest,
  winnerId: string | null,
  survivingCandidates: number,
): string | null {
  if (!winnerId || survivingCandidates === 0) {
    return "refused: cannot audit tournament as PASS when all candidates were falsified or none survived"
  }
  const winNode = manifest.candidates[winnerId]
  if (!winNode || winNode.status === "pruned") {
    return `refused: cannot designate pruned candidate "${winnerId}" as PASS winner`
  }
  if (
    winNode.refereeVerdict !== "PASS" ||
    typeof winNode.score !== "number" ||
    winNode.score < manifest.config.passScoreThreshold
  ) {
    return `refused: winner "${winnerId}" must have refereeVerdict === "PASS" and score >= ${manifest.config.passScoreThreshold}`
  }
  return null
}

/** Build the audit verdict object from the ranked manifest. */
function buildAuditVerdict(
  manifest: TournamentManifest,
  verdictStr: string,
  agent: string,
  winnerId: string | null,
  totalCandidates: number,
  survivingCandidates: number,
  summary: string,
  now: string,
): TournamentVerdict {
  return {
    version: 1,
    sessionId: manifest.sessionId,
    status: verdictStr as "PASS" | "FAIL",
    verdict: verdictStr === "PASS" ? "ACCEPT" : "REJECT",
    refereeAgent: agent,
    phase: manifest.phase,
    winnerId: verdictStr === "PASS" ? winnerId : null,
    summary,
    totalCandidates,
    survivingCandidates,
    iterationsCompleted: manifest.iteration,
    rankedCandidates: manifest.rankedCandidates,
    generatedAt: now,
  }
}

/** Persist the audit verdict, report, and manifest. */
function commitAuditVerdict(
  run: string,
  manifest: TournamentManifest,
  verdictObj: TournamentVerdict,
  now: string,
): void {
  manifest.verdict = verdictObj
  manifest.updatedAt = now
  writeSafeRunJson(run, verdictPathOf(run), verdictObj)
  writeSafeRunFile(run, reportPathOf(run), renderTournamentReportMd(manifest, verdictObj))
  writeTournamentManifest(run, manifest)
}

export function auditTournament(
  run: string,
  manifest: TournamentManifest,
  input: { verdict: unknown; summary?: unknown; winnerId?: unknown; agent?: unknown },
): { ok: true; verdict: TournamentVerdict; manifest: TournamentManifest } | { ok: false; error: string } {
  const auditPhaseError = requirePhase(manifest, "VICTORY_AUDIT", "audit")
  if (auditPhaseError) return { ok: false, error: auditPhaseError }
  const agent = cleanAgentName(input.agent, "team/referee")
  if (agent !== "team/referee") {
    return { ok: false, error: `refused: audit requires agent team/referee (got "${agent}")` }
  }

  const verdictStr = clean(input.verdict, 16).trim().toUpperCase()
  if (verdictStr !== "PASS" && verdictStr !== "FAIL") {
    return { ok: false, error: `refused: invalid audit verdict "${verdictStr}" (expected PASS | FAIL)` }
  }

  manifest.rankedCandidates = rankCandidates(manifest.candidates)
  const winnerRes = resolveAuditWinner(manifest, input.winnerId)
  if (!winnerRes.ok) return winnerRes
  const winnerId: string | null = winnerRes.winnerId

  const totalCandidates = totalCandidateCount(manifest)
  const survivingCandidates = manifest.rankedCandidates.filter((c) => c.status !== "pruned").length

  if (verdictStr === "PASS") {
    const passError = validatePassWinner(manifest, winnerId, survivingCandidates)
    if (passError) {
      return { ok: false, error: passError }
    }
    const winNode = manifest.candidates[winnerId as string]
    winNode.status = "winner"
    winNode.updatedAt = new Date().toISOString()
    writeCandidateArtifacts(run, winNode)
    manifest.rankedCandidates = rankCandidates(manifest.candidates)
  }

  const now = new Date().toISOString()
  manifest.phase = verdictStr === "PASS" ? "COMPLETED" : "FAILED"
  const summary = clean(input.summary ?? (verdictStr === "PASS" ? `Winner ${winnerId} passed audit.` : "Tournament failed victory audit."), 1500)

  const verdictObj = buildAuditVerdict(
    manifest,
    verdictStr,
    agent,
    winnerId,
    totalCandidates,
    survivingCandidates,
    summary,
    now,
  )

  commitAuditVerdict(run, manifest, verdictObj, now)
  return { ok: true, verdict: verdictObj, manifest }
}

// ---------------------------------------------------------------------------
// Unified Idempotent Cancellation & Partial-Report Finalizer
// ---------------------------------------------------------------------------

/** Summary, trigger, reason, and winner for a fresh partial verdict. */
function partialVerdictParties(
  manifest: TournamentManifest,
  opts: { trigger: CancellationTrigger; reason: string },
): { summary: string; trigger: CancellationTrigger; reason: string; winnerId: string | null } {
  return {
    summary: manifest.cancelled?.reason ?? opts.reason,
    trigger: manifest.cancelled?.trigger ?? opts.trigger,
    reason: manifest.cancelled?.reason ?? opts.reason,
    winnerId: manifest.rankedCandidates[0]?.id ?? null,
  }
}

/** Fresh partial verdict from the manifest when no verdict was written to disk. */
function buildFreshPartialVerdict(
  manifest: TournamentManifest,
  opts: { trigger: CancellationTrigger; reason: string },
): TournamentVerdict {
  const parties = partialVerdictParties(manifest, opts)
  return (
    manifest.verdict ?? {
      version: 1,
      sessionId: manifest.sessionId,
      status: "PARTIAL",
      verdict: "PARTIAL",
      refereeAgent: null,
      phase: manifest.phase,
      winnerId: parties.winnerId,
      summary: parties.summary,
      trigger: parties.trigger,
      reason: parties.reason,
      totalCandidates: totalCandidateCount(manifest),
      survivingCandidates: manifest.rankedCandidates.filter((c) => c.status !== "pruned").length,
      iterationsCompleted: manifest.iteration,
      rankedCandidates: manifest.rankedCandidates,
      generatedAt: manifest.updatedAt,
    }
  )
}

/** Rebuild the partial verdict from disk or manifest when already finalized. */
function fallbackPartialVerdict(
  run: string,
  manifest: TournamentManifest,
  opts: { trigger: CancellationTrigger; reason: string },
): { verdict: TournamentVerdict; fromDisk: boolean } {
  const existingVerdict = readTournamentVerdict(run)
  if (existingVerdict.status === "ok") return { verdict: existingVerdict.verdict, fromDisk: true }
  return { verdict: buildFreshPartialVerdict(manifest, opts), fromDisk: false }
}

/** Repair the interrupted.md checkpoint; preserves the original timestamp. */
function repairInterruptedFile(
  run: string,
  manifest: TournamentManifest,
  fallbackVerdict: TournamentVerdict,
  interruptedPath: string,
  opts: { trigger: CancellationTrigger; reason: string },
): void {
  const interruptedRes = readBoundedRunFile(run, interruptedPath, MAX_REPORT_BYTES)
  if (interruptedRes.status !== "ok" || !interruptedRes.text.trim()) {
    const cancelledAt = manifest.cancelled?.cancelledAt ?? fallbackVerdict.generatedAt
    writeSafeRunFile(
      run,
      interruptedPath,
      `# Interrupted Run — ${clean(manifest.sessionId, 64)}\n\n- **Phase:** ${manifest.phase}\n- **Trigger:** ${manifest.cancelled?.trigger ?? opts.trigger}\n- **Reason:** ${clean(manifest.cancelled?.reason ?? opts.reason, 300)}\n- **Recorded:** ${cancelledAt}\n- **Partial report:** TOURNAMENT_REPORT.md\n`,
    )
  }
}

/** Repair the state.json checkpoint, preserving the original timestamp. */
function repairPartialState(
  run: string,
  manifest: TournamentManifest,
  fallbackVerdict: TournamentVerdict,
  statePath: string,
): void {
  const stateRes = readBoundedRunJson<any>(run, statePath, MAX_MANIFEST_BYTES)
  if (stateRes.status === "ok") {
    if (stateRes.value?.phase !== "PRESENT_PARTIAL") {
      stateRes.value.phase = "PRESENT_PARTIAL"
      stateRes.value.updatedAt = fallbackVerdict.generatedAt
      writeSafeRunJson(run, statePath, stateRes.value)
    }
  } else if (stateRes.status === "absent") {
    writeSafeRunJson(run, statePath, {
      version: 1,
      sessionId: manifest.sessionId,
      phase: "PRESENT_PARTIAL",
      tasks: {},
      updatedAt: fallbackVerdict.generatedAt,
    })
  }
}
/**
 * Repair a retry that previously saved the manifest but failed before writing
 * the checkpoint/artifacts. Preserves the original cancellation reason and
 * timestamp (manifest.cancelled / fallbackVerdict.generatedAt).
 */
function repairPartialCheckpoints(
  run: string,
  manifest: TournamentManifest,
  fallbackVerdict: TournamentVerdict,
  verdictFromDisk: boolean,
  reportFile: string,
  opts: { trigger: CancellationTrigger; reason: string },
): void {
  const interruptedPath = join(run, "interrupted.md")
  const statePath = join(run, "state.json")
  if (!verdictFromDisk) {
    writeSafeRunJson(run, verdictPathOf(run), fallbackVerdict)
  }
  const reportRes = readBoundedRunFile(run, reportFile, MAX_REPORT_BYTES)
  if (reportRes.status !== "ok" || !reportRes.text.trim()) {
    writeSafeRunFile(run, reportFile, renderTournamentReportMd(manifest, fallbackVerdict))
  }
  repairInterruptedFile(run, manifest, fallbackVerdict, interruptedPath, opts)
  repairPartialState(run, manifest, fallbackVerdict, statePath)
}

/** All control-plane targets must be inside the run before any write. */
function assertTransitionTargets(run: string, targets: string[]): void {
  for (const target of targets) {
    const check = ensureSafeRunSubpath(run, target)
    if (!check.ok) throw new Error(check.error)
  }
}

export function finalizeTournamentPartial(
  run: string,
  manifest: TournamentManifest,
  opts: {
    trigger: CancellationTrigger
    reason: string
    phase: "CANCELLED" | "BUDGET_HALTED"
    cancelledBy?: string | null
  },
): { manifest: TournamentManifest; verdict: TournamentVerdict; alreadyFinalized: boolean; reportPath: string } {
  const reportFile = reportPathOf(run)

  // Idempotent: do not overwrite an already cancelled/halted run's timestamps.
  if (manifest.phase === "CANCELLED" || manifest.phase === "BUDGET_HALTED") {
    const already = fallbackPartialVerdict(run, manifest, opts)
    repairPartialCheckpoints(run, manifest, already.verdict, already.fromDisk, reportFile, opts)
    return { manifest, verdict: already.verdict, alreadyFinalized: true, reportPath: reportFile }
  }

  const now = new Date().toISOString()
  const reason = clean(opts.reason || "Tournament halted before completion", 300)
  const ranked = rankCandidates(manifest.candidates)
  const survivingCount = ranked.filter((c) => c.status !== "pruned").length
  const bestNonPruned = ranked.find((c) => c.status !== "pruned")

  manifest.phase = opts.phase
  manifest.rankedCandidates = ranked
  manifest.cancelled = {
    reason,
    trigger: opts.trigger,
    cancelledBy: opts.cancelledBy ? clean(opts.cancelledBy, 64) : null,
    cancelledAt: now,
  }

  const verdictObj: TournamentVerdict = {
    version: 1,
    sessionId: manifest.sessionId,
    status: "PARTIAL",
    verdict: "PARTIAL",
    refereeAgent: null,
    phase: opts.phase,
    winnerId: bestNonPruned?.id ?? null,
    summary: `Partial tournament result (${opts.phase}): ${reason}`,
    trigger: opts.trigger,
    reason,
    totalCandidates: totalCandidateCount(manifest),
    survivingCandidates: survivingCount,
    iterationsCompleted: manifest.iteration,
    rankedCandidates: ranked,
    generatedAt: now,
  }

  manifest.verdict = verdictObj
  manifest.updatedAt = now

  const reportMd = renderTournamentReportMd(manifest, verdictObj)
  const interruptedPath = join(run, "interrupted.md")
  const statePath = join(run, "state.json")
  assertTransitionTargets(run, [verdictPathOf(run), reportFile, interruptedPath, manifestPathOf(run), statePath])
  writeSafeRunJson(run, verdictPathOf(run), verdictObj)
  writeSafeRunFile(run, reportFile, reportMd)
  writeSafeRunFile(
    run,
    interruptedPath,
    `# Interrupted Run — ${clean(manifest.sessionId, 64)}\n\n- **Phase:** ${opts.phase}\n- **Trigger:** ${opts.trigger}\n- **Reason:** ${reason}\n- **Recorded:** ${now}\n- **Partial report:** TOURNAMENT_REPORT.md\n`,
  )
  writeTournamentManifest(run, manifest)

  // Update state.json phase to PRESENT_PARTIAL safely.
  const stateRes = readBoundedRunJson<any>(run, statePath, MAX_MANIFEST_BYTES)
  if (stateRes.status === "ok") {
    const state = stateRes.value
    state.phase = "PRESENT_PARTIAL"
    state.updatedAt = now
    writeSafeRunJson(run, statePath, state)
  }

  return { manifest, verdict: verdictObj, alreadyFinalized: false, reportPath: reportFile }
}
