/**
 * Core domain for the greenfield rebuild (GROUND_TRUTH §4.1, §5, §8, §11).
 *
 * Run store layout (all paths confined to the XDG data home):
 *   <XDG_DATA_HOME|~/.local/share>/opencode/teamwork/<projectKey>/<runId>/
 *     run.json     { runId, projectDir, createdAt, goal? }
 *     board.jsonl  one JSON BoardMessage per line, seq starting at 1
 *     view.json    narrator view (§8), written atomically via tmp+rename
 *     plan.json    coordinator plan (§8), written atomically via tmp+rename
 *     members.json member registry (§3.1 Tier 3A), written atomically
 *
 * projectKey rule: canonicalize the project dir with `realpathSync.native`
 * when it exists (lexical `resolve` otherwise); lowercase it; collapse every
 * run of characters outside `[a-z0-9]` to a single `-`; trim leading/trailing
 * `-` (falling back to `project`); truncate the slug to 23 chars; append `-`
 * plus the first 16 hex chars (64-bit) of the SHA-256 of the canonical path
 * (#310: the legacy 32-bit suffix collided under birthday search, sharing
 * one store between distinct projects). The suffix keeps distinct paths
 * that slugify alike (e.g. `a/b` vs `a-b`) apart. The result always matches
 * `^[a-z0-9-]{1,40}$`. Tier 3B v2 (#183): inside a git checkout the same
 * slug+hash rule is applied to the canonical git common dir's parent (the
 * main checkout path), so main checkouts and linked worktrees share one
 * store key; non-repos keep the canonical-dir rule. Listing/resolve dual-read the legacy stores
 * (v1 checkout-dir and v2 git-parent keys, both old 31-char slug + 8-hex suffix; #750 in a repo
 * the v1 key set also covers every linked worktree listed by the repository) while new writes use
 * the wide key; {@link listRunsDetailed} also flags a run whose record `projectDir` does not key
 * back to the store segment it was found under. Runs also pin HEAD/branch/dirty into
 * `run.json` at creation and on {@link pinRunHead} (#186).
 *
 * Containment: a run dir must be exactly
 * `<canonical XDG base>/opencode/teamwork/<projectKey>/<runId>` (options or
 * the `$XDG_DATA_HOME` default, #166); missing paths canonicalize through
 * their longest existing ancestor (#167). Store components from the XDG base
 * downwards are `lstat`-checked (symlinks refused), and file reads go
 * through `O_NOFOLLOW` fds pinned by dev+ino `fstat` (#165). Escapes (`..`,
 * wrong root, symlinked components or files) fail closed with
 * {@link RunError} before any read/write. Everything the store creates is
 * owner-only: directories `0700`, files `0600` (#174).
 *
 * Wake rule (§4.1): a waiting member wakes only on messages mentioning its own
 * name, a `@prefix` of its (possibly sharded, e.g. `name-1`) name, `@all`, or
 * a `@#channel` addressed to a subscribed channel. Mentions are a doorbell,
 * not a CC list. Authors never wake themselves. VISIBILITY IS NOT WAKE:
 * {@link readBoardForMember} returns every post after a seq (peer briefs are
 * visible by `#seq` reference), while {@link messagesFor} is the wake-filtered
 * doorbell view. Interim channel contract: `channel` is the post's home
 * channel (default `"main"`) and `channels` are `@#channel` targets addressed
 * in the text/explicit routing. Tier 3A owns subscriptions in
 * `members.json`: stored member `channels` are explicit subscriptions only
 * and `"main"` is always an implicit additional read-view at wake time
 * (see the member-registry section below); the explicit wake-options form
 * stays for compat and wins over the registry when passed.
 *
 * Models (§5): the model roster is runtime-governed. This module encodes no
 * model ids, tiers, or aliases; {@link assertModelAvailable} only checks a
 * runtime-supplied allowance number.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync, readlinkSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync, type Stats, symlinkSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const VERSION = "1.6.0";

/** Run/thread ids per GROUND_TRUTH §8: `^[a-z0-9-]{1,40}$`. */
export const ID_PATTERN = /^[a-z0-9-]{1,40}$/;

/**
 * Persisted-payload ceilings (#153), aligned with the §8 view cap of 64KiB.
 * `VIEW_MAX_BYTES` is EXCLUSIVE (GT §8: view serialized length must be
 * <64KB) and measures the WRITTEN pretty serialization in both
 * validateView and writeView (#423); `MAX_PLAN_BYTES` is an INCLUSIVE
 * maximum on the same WRITTEN pretty serialization in both validatePlan
 * and writePlan (#614). `MAX_BOARD_TEXT_BYTES`/`MAX_GOAL_BYTES` are INCLUSIVE maxima on
 * persisted JSON-escaped string bytes (#752: JSON.stringify UTF-8 content without quotes, escapes
 * count); cap+1 refused. Core enforcement is the invariant;
 * plugin/CLI schemas only mirror them.
 */
export const VIEW_MAX_BYTES = 64 * 1024;
export const MAX_PLAN_BYTES = 64 * 1024;
export const MAX_BOARD_TEXT_BYTES = 64 * 1024;
export const MAX_GOAL_BYTES = 64 * 1024;

/**
 * Board-message collection ceilings (#623): the #153 text byte cap bounds
 * only `text`, while the persisted board line also serializes `mentions`
 * and `channels` arrays. Explicit `mentions` and derived mention/channel
 * lists are capped by count (same fail-closed style as the #410 registry
 * caps; 64 mirrors MAX_MEMBER_CHANNELS) so a single post cannot bypass the
 * 64KB payload ceiling via an oversized array. INCLUSIVE maxima: exactly
 * at cap is accepted, cap+1 is refused with `invalid_board_message`.
 */
export const MAX_BOARD_MENTIONS = 64;
export const MAX_BOARD_CHANNELS = 64;

/**
 * Member-registry ceilings (#410), same fail-closed style as the #153
 * payload caps above: every other persisted payload is byte-capped, so
 * `members.json` fields are too — they are re-parsed on hot paths
 * (wake derivation, status) for the run's whole lifetime. String caps
 * are INCLUSIVE maxima on persisted JSON-escaped string bytes (#752, like
 * MAX_BOARD_TEXT_BYTES/MAX_GOAL_BYTES); name patterns carry their own 24-char
 * length bounds (MEMBER_PATTERN / CHANNEL_PATTERN agy 1.6.4 parity bound).
 */
export const MAX_REGISTRY_STRING_BYTES = 1024;
/** Run-record projectDir/branch compatibility bound (paths and git refs can exceed registry caps). */
const MAX_RUN_RECORD_PATH_BYTES = MAX_GOAL_BYTES;
export const MAX_CHANNEL_TOPIC_BYTES = 1024;
export const MAX_MEMBER_CHANNELS = 64;
export const MAX_REGISTRY_MEMBERS = 1024;
export const MAX_REGISTRY_CHANNELS = 256;

export function isValidRunId(id: unknown): id is string {
  return typeof id === "string" && ID_PATTERN.test(id);
}

export type RunErrorCode =
  | "invalid_run_id"
  | "invalid_project_dir"
  | "invalid_input"
  | "invalid_json"
  | "invalid_view"
  | "invalid_plan"
  | "invalid_request"
  | "invalid_progress"
  | "invalid_session"
  | "invalid_board_message"
  | "invalid_member"
  | "containment"
  | "symlink"
  | "not_found"
  | "already_exists"
  | "quota_exhausted"
  | "io";

/** Hard ceiling for any {@link RunError} message (#159): see the constructor. */
const RUN_ERROR_MESSAGE_LIMIT = 512;

/** Echo limit for user-controlled fragments embedded in error messages (#159). */
const ERROR_ECHO_LIMIT = 200;

/**
 * Bound a user-controlled value echoed into an error message (#159): at most
 * `ERROR_ECHO_LIMIT` chars plus a `…` marker when truncated, with embedded
 * CR/LF escaped so a rejected value cannot forge log/error lines. Short
 * values pass through unchanged. Never throws, even for values whose
 * `String(...)` conversion throws (null-prototype objects). Callers in
 * plugin/CLI reuse this helper for the same fragments.
 */
export function boundedEcho(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : String(value);
  } catch {
    return "<unprintable>";
  }
  const escaped = text.replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`);
  return escaped.length > ERROR_ECHO_LIMIT ? `${escaped.slice(0, ERROR_ECHO_LIMIT)}…` : escaped;
}

function capRunErrorMessage(message: string): string {
  const escaped = message.replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`);
  return escaped.length > RUN_ERROR_MESSAGE_LIMIT
    ? `${escaped.slice(0, RUN_ERROR_MESSAGE_LIMIT - 1)}…`
    : escaped;
}

/** Typed fail-closed error for every validation/containment refusal. */
export class RunError extends Error {
  readonly code: RunErrorCode;
  /**
   * True when the failing write had ALREADY published its target (for
   * example a post-rename directory fsync failure): callers may surface the
   * durability error without rolling back the published state. Defaults to
   * false for every pre-publication failure.
   */
  readonly published: boolean;

  constructor(code: RunErrorCode, message: string, published = false) {
    // Belt-and-braces bound (#159): fragment sites use {@link boundedEcho},
    // and this cap guarantees no RunError message — including interpolated
    // paths — can flood a caller with unbounded user input. Messages at or
    // under the limit (every normal diagnostic) are unchanged.
    super(capRunErrorMessage(message));
    this.name = "RunError";
    this.code = code;
    this.published = published;
  }
}

function fail(code: RunErrorCode, message: string): never {
  throw new RunError(code, message);
}

/** A post-publication failure: the target write already landed before this error. */
function failPublished(code: RunErrorCode, message: string): never {
  throw new RunError(code, message, true);
}

/**
 * Safe `RunError` classification (#595): `instanceof` invokes a thrown
 * value's Proxy `getPrototypeOf` trap and throws on a revoked Proxy (or a
 * trap throwing anything), so classification itself must never throw.
 * Returns false when the check fails, treating that value as a non-RunError
 * caught error for the caller's coded fail-closed path.
 */
function isRunError(error: unknown): error is RunError {
  try {
    return error instanceof RunError;
  } catch {
    return false;
  }
}

/**
 * Never throws, for any caught/thrown value (#595). `instanceof` itself
 * throws on a revoked Proxy, a hostile `message` getter can throw anything,
 * and `String(...)` throws on null-prototype objects — any of those would
 * escape the `assertJsonValue` catch and break the coded RunError contract.
 * Normal Error messages and strings pass through; every failure degrades to
 * the fixed "unknown error" placeholder.
 */
function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) {
      const message = error.message;
      return typeof message === "string" ? message : "unknown error";
    }
    return typeof error === "string" ? error : String(error);
  } catch {
    return "unknown error";
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Store paths: XDG base, projectKey, containment
// ---------------------------------------------------------------------------

/**
 * Store location options. `dataDir`/`xdgDataHome` name the XDG data home
 * itself (the directory that gains `/opencode/teamwork/...`), defaulting to
 * `$XDG_DATA_HOME` or `~/.local/share`.
 */
export interface StoreOptions {
  dataDir?: string;
  xdgDataHome?: string;
}

function xdgDataHome(options?: StoreOptions): string {
  // #319: an empty/blank value at ANY layer (explicit option, env) means
  // "unset" and falls through to the next source, ending at the default
  // `~/.local/share` — `XDG_DATA_HOME=` must not hard-break commands the
  // unset form serves fine. A relative value fails closed instead of
  // resolving against cwd (the same command from another cwd must never
  // silently address a different store). Non-string options are a caller
  // bug and fail exactly as before.
  const candidates: readonly unknown[] = [
    ownStoreOption(options, "dataDir"),
    ownStoreOption(options, "xdgDataHome"),
    process.env["XDG_DATA_HOME"],
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    if (typeof candidate !== "string") {
      fail("invalid_input", "XDG data home must be a non-empty path");
    }
    const value = candidate.trim();
    if (value === "") continue;
    if (!isAbsolute(value)) {
      fail("invalid_input", `XDG data home must be an absolute path: ${boundedEcho(value)}`);
    }
    return resolve(value);
  }
  const home = homedir();
  // #1048: the implicit ~/.local/share default must obey the same absolute
  // path rule as an explicit value; a relative ambient HOME must never
  // resolve the store against cwd.
  if (!isAbsolute(home)) {
    fail("invalid_input", `HOME must be an absolute path: ${boundedEcho(home)}`);
  }
  return resolve(join(home, ".local", "share"));
}

/**
 * Canonicalize a path that may not exist yet (#167): resolve the longest
 * existing ancestor with `realpathSync.native`, append the missing tail, and
 * re-check that the tail cannot escape the canonical ancestor. A purely
 * lexical fallback would silently follow a symlinked ancestor above a
 * missing base and report a run dir under a path that is not where files
 * actually land.
 */
function isMissingPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function canonicalizeExistingAncestor(current: string, missing: readonly string[], original: string): string {
  const canonical = realpathSync.native(current);
  const result = missing.length === 0 ? canonical : join(canonical, ...missing);
  assertCanonicalResultContained(canonical, result, original);
  return result;
}

function assertCanonicalResultContained(canonical: string, result: string, original: string): void {
  const rel = relative(canonical, result);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail("containment", `path escapes its canonical ancestor: ${original}`);
  }
}

export function canonicalIfExists(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return canonicalizeExistingAncestor(current, missing, path);
    } catch (error) {
      if (error instanceof RunError) throw error;
      if (!isMissingPathError(error)) {
        return fail("io", `cannot canonicalize path ${path}: ${errorMessage(error)}`);
      }
      const parent = dirname(current);
      if (parent === current) {
        return fail("io", `cannot canonicalize path ${path}: ${errorMessage(error)}`);
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** Absolute `<xdg>/opencode/teamwork` root (not created). */
export function storeRootPath(options?: StoreOptions): string {
  const base = canonicalIfExists(xdgDataHome(options));
  return join(base, "opencode", "teamwork");
}

function trimHyphensStart(value: string): string {
  let start = 0;
  while (start < value.length && value[start] === "-") start += 1;
  return value.slice(start);
}

function trimHyphensEnd(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "-") end -= 1;
  return value.slice(0, end);
}

/**
 * Sanitized slug of a canonical path (rule in the module header): slugified
 * canonical path, truncated, plus a hex-char SHA-256 suffix of that path.
 * Defaults are the legacy v1/v2 shape (31-char slug, 8-hex suffix); the wide
 * v3 write key passes (23, 16) so the total stays within the 40-char cap.
 */
function projectKeyFromCanonical(canonical: string, slugChars = 31, suffixChars = 8): string {
  const slugRaw = trimHyphensEnd(
    trimHyphensStart(canonical.toLowerCase().replace(/[^a-z0-9]+/g, "-")),
  );
  const slug = trimHyphensEnd((slugRaw === "" ? "project" : slugRaw).slice(0, slugChars));
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, suffixChars);
  return `${slug}-${suffix}`;
}

/** Wide v3 key material (#310): 23-char slug + 16-hex (64-bit) suffix. */
function wideProjectKeyFromCanonical(canonical: string): string {
  return projectKeyFromCanonical(canonical, 23, 16);
}

/**
 * Legacy (v1) project key: the slug rule applied to the canonicalized
 * project/checkout dir itself. Retained for dual-read of stores written
 * before Tier 3B (#183); new writes use the v2 key below.
 */
function legacyProjectKeyForProjectDir(projectDir: string): string {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_project_dir", "projectDir must be a non-empty string");
  }
  return projectKeyFromCanonical(canonicalIfExists(projectDir));
}

// ---------------------------------------------------------------------------
// Git argv seam (Tier 3B, §3.2): argv arrays only, never a shell (AGENTS §5)
// ---------------------------------------------------------------------------

/** Hard budget for every git invocation spawned by core (CLI-probe discipline). */
const GIT_TIMEOUT_MS = 30_000;

/**
 * Upper bound on buffered git output per spawn (#431). The largest
 * legitimate core output is `git status --porcelain` on a dirty tree: at
 * ~20 bytes per entry the spawnSync default (1MiB) breaks at ~50k dirty
 * paths, collapsing `createRun` into a causeless io rollback (issue
 * evidence: a 3MiB status failed the pin). 16MiB covers on the order of
 * 800k dirty entries while keeping the in-memory buffer bounded; output
 * past the cap still fails closed as `io` (ENOBUFS), never truncated
 * silently.
 */
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Overall git-time budget for one compound core operation (#432). The
 * budget equals the existing per-call ceiling (30s): a healthy
 * `createRun` issues 6 fast probes (3 of them the identical common-dir
 * probe), so no operation is newly cut off on a call that would have
 * succeeded within one per-call budget — what disappears is only the
 * unbounded sum across repeated probes and best-effort cleanup legs,
 * each of which formerly restarted a fresh 30s clock (issue evidence:
 * 3 identical probes = 90s under a hanging git). All core operations
 * are synchronous, so a module-level deadline stack is safe: nested
 * operations take the earlier deadline and restore the outer one.
 */
const GIT_OPERATION_DEADLINE_MS = 30_000;

let activeGitDeadlineMs: number | null = null;
let gitOperationDeadlineForTestMs: number | null = null;

/**
 * Test-only seam: shorten the #432 compound git deadline so the
 * overall-deadline regression test does not spend a real 30s waiting
 * for a hanging fake git. Pass null to restore the production 30s budget.
 * Reachable only from in-process code, never ambient env or project files.
 */
export function setGitOperationDeadlineForTest(ms: number | null): void {
  if (ms !== null && (!Number.isFinite(ms) || ms <= 0)) {
    throw new RangeError("git operation deadline must be a positive finite number of ms");
  }
  gitOperationDeadlineForTestMs = ms;
}

function withGitDeadline<T>(fn: () => T): T {
  const deadlineMs = Date.now() + (gitOperationDeadlineForTestMs ?? GIT_OPERATION_DEADLINE_MS);
  const previous = activeGitDeadlineMs;
  activeGitDeadlineMs = previous === null ? deadlineMs : Math.min(previous, deadlineMs);
  try {
    return fn();
  } finally {
    activeGitDeadlineMs = previous;
  }
}

interface GitRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** `ENOENT` when no git binary is reachable, `ETIMEDOUT` on budget expiry. */
  spawnErrorCode?: string;
  signal: string | null;
}

let cachedGitPath: string | null | undefined;
let cachedGitVersionPath: string | undefined;
let cachedGitSupportsConfigEnvPairs: boolean | undefined;

function currentUid(): number {
  return typeof process.geteuid === "function" ? process.geteuid() : -1;
}

function currentGid(): number {
  return typeof process.getgid === "function" ? process.getgid() : -1;
}

function isWorldWritable(mode: number): boolean {
  return (mode & 0o002) !== 0;
}

function canonicalTmpRoot(): string | null {
  try {
    return realpathSync.native(tmpdir());
  } catch {
    const t = tmpdir();
    return t === "" ? null : t;
  }
}

function isAtOrUnderDir(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root + sep);
}

/**
 * Every component from `/` down to `dir` (already canonical) is owned by
 * root or the current euid and none is world-writable. A shadow dir in a
 * world-writable ancestor (e.g. under the sticky system temp dir) fails
 * here even when the shadow dir itself is owner-only.
 */
function pathComponentsClean(dir: string): boolean {
  const uid = currentUid();
  const clean = (p: string): boolean => {
    try {
      const s = statSync(p);
      if (uid >= 0 && s.uid !== 0 && s.uid !== uid) return false;
      return !isWorldWritable(s.mode);
    } catch {
      return false;
    }
  };
  if (!clean(sep)) return false;
  let cur: string = sep;
  for (const part of dir.split(sep)) {
    if (part === "") continue;
    cur = join(cur, part);
    if (!clean(cur)) return false;
  }
  return true;
}

/** Well-known system bin dirs that need no ownership-shape inference. */
const SYSTEM_BIN_DIRS: ReadonlySet<string> = new Set([
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/opt/local/bin",
  "/opt/.linuxbrew/bin",
]);

const LINUXBREW_BIN_RE = /^\/(?:home|Users)\/[^/]+\/\.linuxbrew\/(?:bin|sbin)$/;

let cachedAccountHome: string | null | undefined;

function passwdHomeForUid(line: string, uid: number): string | null {
  const fields = line.split(":");
  if (fields.length < 7) return null;
  if (fields[2] !== String(uid)) return null;
  const home = fields[5];
  if (home === undefined || home === "" || !isAbsolute(home)) return null;
  return home;
}

/**
 * Parse the real account home for `uid` from `/etc/passwd` (#531). Never
 * consults HOME or `os.userInfo().homedir` (Bun 1.4.4 honors ambient HOME),
 * so an attacker-controlled HOME cannot relocate the user-home trust class.
 */
function accountHomeFromPasswd(uid: number): string | null {
  let content: string;
  try {
    content = readFileSync("/etc/passwd", "utf8");
  } catch {
    return null;
  }
  for (const line of content.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const home = passwdHomeForUid(line, uid);
    if (home !== null) return home;
  }
  return null;
}

const GETENT_CANDIDATES: readonly string[] = ["/usr/bin/getent", "/bin/getent"];

/**
 * Fallback account-home lookup via absolute `getent` (#531): argv only,
 * minimal fixed environment (no ambient HOME/PATH), fixed timeout.
 */
function accountHomeFromGetent(uid: number): string | null {
  for (const candidate of GETENT_CANDIDATES) {
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") continue;
      return null;
    }
    if (!stats.isFile() || (stats.mode & 0o111) === 0) continue;
    const result = spawnSync(candidate, ["passwd", String(uid)], {
      env: { LC_ALL: "C", LANG: "C" },
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
      shell: false,
    });
    if (result.error !== undefined || result.status !== 0) continue;
    const line = String(result.stdout ?? "").split("\n")[0] ?? "";
    const home = passwdHomeForUid(line, uid);
    if (home !== null) return home;
  }
  return null;
}

function resolveAccountHomeCanonical(): string | null {
  const uid = currentUid();
  if (uid < 0) return null;
  const raw = accountHomeFromPasswd(uid) ?? accountHomeFromGetent(uid);
  if (raw === null) return null;
  try {
    return realpathSync.native(raw);
  } catch {
    return null;
  }
}

function accountHomeCanonical(): string | null {
  if (cachedAccountHome !== undefined) return cachedAccountHome;
  cachedAccountHome = resolveAccountHomeCanonical();
  return cachedAccountHome;
}

/**
 * A PATH directory earns trust (per-#342) only when ALL hold: canonical
 * dir owned by root/current user, not world-writable (group-writable
 * only by the user's own group), no world-writable/foreign-owned
 * ancestor, never inside the system temp dir — AND it matches a trust
 * class: root-owned system dirs, the well-known system/Homebrew bins,
 * Linuxbrew homes (`/home/<user>/.linuxbrew/bin`), or user bin dirs
 * directly under the REAL account home (`<seg>/bin|sbin|shims`,
 * `.local/share/<seg>/shims`, #531 — anchored on /etc/passwd/getent, not
 * ambient HOME). A trojan shadow dir (temp dir, project checkout,
 * world/foreign-writable dir) matches no class and is skipped. If the
 * real account home cannot be determined, user-home classes are disabled
 * (fail closed) while root/system classes stay trusted.
 */
function trustedBinDirStatsTrusted(uid: number, gid: number, stats: Stats): boolean {
  if (uid >= 0 && stats.uid !== 0 && stats.uid !== uid) return false;
  if (isWorldWritable(stats.mode)) return false;
  return (stats.mode & 0o020) === 0 || gid < 0 || stats.gid === gid;
}

function isAccountHomeBinSubpath(rel: string): boolean {
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  if (/^[^/]+\/(?:bin|sbin|shims)$/.test(rel)) return true;
  return /^\.local\/share\/[^/]+\/shims$/.test(rel);
}

function trustedBinDirLocationClass(canonicalDir: string, stats: Stats): boolean {
  if (stats.uid === 0 && (stats.mode & 0o022) === 0) return true;
  if (SYSTEM_BIN_DIRS.has(canonicalDir)) return true;
  if (LINUXBREW_BIN_RE.test(canonicalDir)) return true;
  const homeCanon = accountHomeCanonical();
  if (homeCanon === null) return false;
  return isAccountHomeBinSubpath(relative(homeCanon, canonicalDir));
}

function trustedBinDir(canonicalDir: string): boolean {
  let stats;
  try {
    stats = statSync(canonicalDir);
  } catch {
    return false;
  }
  if (!stats.isDirectory()) return false;
  if (!trustedBinDirStatsTrusted(currentUid(), currentGid(), stats)) return false;
  const tmpRoot = canonicalTmpRoot();
  if (tmpRoot !== null && isAtOrUnderDir(canonicalDir, tmpRoot)) return false;
  if (!pathComponentsClean(canonicalDir)) return false;
  return trustedBinDirLocationClass(canonicalDir, stats);
}

/**
 * A `bin/<name>` symlink may legitimately resolve inside the same install
 * prefix (Homebrew `../Cellar/<pkg>/<ver>/bin`, npm-global `lib/.../bin`):
 * allow the resolved dir when it sits under that prefix with clean
 * components and outside the temp root. A symlink into an unrelated
 * location (e.g. a temp-dir trojan) is rejected.
 */
function underInstallPrefix(resolvedDir: string, binDir: string): boolean {
  const base = basename(binDir);
  const prefix = base === "bin" || base === "sbin" ? dirname(binDir) : binDir;
  if (!(resolvedDir === prefix || resolvedDir.startsWith(prefix + sep))) return false;
  const tmpRoot = canonicalTmpRoot();
  if (tmpRoot !== null && isAtOrUnderDir(resolvedDir, tmpRoot)) return false;
  return pathComponentsClean(resolvedDir);
}

/**
 * Resolve a bare executable name to an absolute, canonical path in a
 * TRUSTED PATH directory (#342; shared by core git and the CLI version
 * probe, #347). Absolute PATH entries only (a relative entry resolves
 * against the caller's cwd — attacker-controllable); the candidate dir
 * must pass {@link trustedBinDir}; the resolved file must be a regular
 * executable owned by root/current user and not writable by group/world
 * (beyond the user's own group). Symlinked candidates are accepted only
 * when the resolved dir is itself trusted or stays inside the same
 * install prefix — the old "non-symlink accepted" claim was dead code
 * post-realpath and is replaced by this enforced rule. Entries failing
 * any leg are skipped in PATH order; `null` when none qualify (callers
 * fail closed — never spawn by bare name, never fall back to PATH trust).
 * Residual: installs in custom prefixes outside the trust classes are
 * not found (fail-closed ENOENT, not silent misrouting).
 */
function isBareExecutableName(name: unknown): name is string {
  if (typeof name !== "string") return false;
  return !(name === "" || name === "." || name === ".." || name.includes(sep) || basename(name) !== name);
}

function resolvePathCandidate(
  dir: string,
  name: string,
): { resolved: string; canonicalDir: string } | null {
  try {
    return {
      resolved: realpathSync.native(join(dir, name)),
      canonicalDir: realpathSync.native(dir),
    };
  } catch {
    return null;
  }
}

function trustedExecutableStats(resolved: string, uid: number, gid: number): boolean {
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch {
    return false;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) return false;
  if ((stats.mode & 0o111) === 0) return false;
  if (uid >= 0 && stats.uid !== 0 && stats.uid !== uid) return false;
  if (isWorldWritable(stats.mode)) return false;
  return (stats.mode & 0o020) === 0 || gid < 0 || stats.gid === gid;
}

function resolvedExecutableDirTrusted(resolved: string, canonicalDir: string): boolean {
  const resolvedDir = dirname(resolved);
  if (resolvedDir === canonicalDir) return true;
  return trustedBinDir(resolvedDir) || underInstallPrefix(resolvedDir, canonicalDir);
}

export function resolveTrustedExecutable(
  name: string,
  pathEnv: string | undefined = process.env["PATH"],
): string | null {
  if (!isBareExecutableName(name)) return null;
  if (pathEnv === undefined || pathEnv === "") return null;
  const uid = currentUid();
  const gid = currentGid();
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = resolvePathCandidate(dir, name);
    if (candidate === null) continue;
    if (!trustedExecutableStats(candidate.resolved, uid, gid)) continue;
    if (!trustedBinDir(candidate.canonicalDir)) continue;
    if (!resolvedExecutableDirTrusted(candidate.resolved, candidate.canonicalDir)) continue;
    return candidate.resolved;
  }
  return null;
}

/**
 * Resolve `git` to an absolute, verified-executable path ONCE (S4036 as
 * hardened by #342): never spawn by PATH name. `null` (unavailable) is
 * cached too — a git binary appearing mid-process is not picked up
 * (documented).
 */
function resolveGitPath(): string | null {
  if (cachedGitPath !== undefined) return cachedGitPath;
  cachedGitPath = resolveTrustedExecutable("git");
  return cachedGitPath;
}

/**
 * Test seam (#342): override the cached git executable with an explicit
 * absolute path (fake-git wrappers in child-process tests, which PATH
 * shadows can no longer reach). Reachable only from in-process code —
 * never from ambient env or project files. Pass `null` to force
 * "git unavailable"; pass a path before the first core git spawn.
 */
export function setGitPathForTest(path: string | null): void {
  cachedGitPath = path;
  cachedGitVersionPath = undefined;
  cachedGitSupportsConfigEnvPairs = undefined;
}

/**
 * Env allowlist for core git spawns (#317): a core spawn inherits ONLY
 * the variables git needs to locate its subcommands/helpers. Everything
 * else is dropped, so ambient host env can neither redirect a core
 * invocation at another repository nor supply config that executes code
 * through a routine pin/survey/workspace op. Dropped families include:
 * the location vars this list replaced (GIT_DIR/GIT_WORK_TREE/
 * GIT_INDEX_FILE/GIT_OBJECT_DIRECTORY/GIT_ALTERNATE_OBJECT_DIRECTORIES/
 * GIT_COMMON_DIR/GIT_NAMESPACE — observed live via `git push` hook env
 * redirecting git at the OUTER repo regardless of cwd); the config-exec
 * family (GIT_CONFIG_GLOBAL/GIT_CONFIG_SYSTEM, GIT_CONFIG_COUNT with
 * per-key GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n pairs, GIT_CONFIG_PARAMETERS) which can
 * set core.hooksPath/core.fsmonitor to ambient scripts; GIT_TEMPLATE_DIR
 * (planted hooks copied into clones); GIT_EXEC_PATH, the GIT_CEILING_
 * and GIT_TRACE families, and loader variables such as LD_PRELOAD.
 * Identity vars (the GIT_AUTHOR and GIT_COMMITTER families) are
 * intentionally NOT inherited: no core
 * spawn creates commits, so identity never affects a core outcome.
 * HOME/XDG_CONFIG_HOME likewise stay out, so no ambient global config
 * file is consulted — callers pass explicit `-C`/cwd instead.
 *
 * PATH is forwarded only through {@link trustedGitPathEnv} (#529): the
 * allowlist NAME stays ["PATH"] (#351 pins the list), but the inherited
 * value is filtered to absolute entries whose canonical directory passes
 * {@link trustedBinDir}, so a repo-configured filter/helper (e.g.
 * filter.lfs.process = git-lfs filter-process) cannot be shadowed by a
 * writable/temp PATH entry ahead of the real helper.
 */
export const GIT_ENV_ALLOWLIST: readonly string[] = ["PATH"];

/**
 * Filter the inherited PATH for core git spawns (#529): keep absolute
 * entries whose canonical directory passes {@link trustedBinDir}, dropping
 * duplicates and preserving PATH order. A temp/evil shadow dir is skipped;
 * when no entry survives the variable is omitted (fail closed).
 */
function trustedGitPathEnv(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of raw.split(delimiter)) {
    if (entry === "" || !isAbsolute(entry)) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(entry);
    } catch {
      continue;
    }
    if (!trustedBinDir(canonical)) continue;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    kept.push(canonical);
  }
  return kept.length === 0 ? undefined : kept.join(delimiter);
}

function scrubbedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const name of GIT_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value === undefined) continue;
    if (name === "PATH") {
      const filtered = trustedGitPathEnv(value);
      if (filtered !== undefined) env[name] = filtered;
      continue;
    }
    env[name] = value;
  }
  // Deterministic (English) git diagnostics (#392); also disable repo-local
  // replace refs and .git/info/grafts for every core git spawn (#1076).
  env["LC_ALL"] = "C";
  env["LANGUAGE"] = "C";
  env["GIT_NO_REPLACE_OBJECTS"] = "1"; env["GIT_GRAFT_FILE"] = "/dev/null";
  return env;
}

/**
 * Config hardening for EVERY core git spawn (#528/#708/#1071): repo-local
 * `.git/config` can point hooksPath/fsmonitor at scripts, declare filter.*
 * commands, or define configured hooks (`hook.<name>.event`/`command`),
 * which ignore core.hooksPath. `-c` overrides only; no protocol.allow=never
 * (#527). Repo-local filters/hooks are neutralized per repo in
 * filterSafetyConfigArgs (#708/#926/#987/#1071); replace refs off (#1076).
 */
const GIT_SAFETY_CONFIG_ARGS: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false", "-c", "core.useReplaceRefs=false", "--no-replace-objects", "-c", "advice.graftFileDeprecated=false",
];

type GitConfigEnvPairsProbe = "supported" | "unsupported" | "failed" | "timeout";

/**
 * GIT_CONFIG_COUNT/KEY_n/VALUE_n env config pairs require Git >= 2.31;
 * older binaries silently ignore them, so filter overrides would not apply.
 * Probe `git --version` once per resolved git path and fail closed on
 * unreadable/unparseable versions (#926 follow-up). The probe runs inside
 * the caller's remaining compound budget (#970) and only definitive
 * version results are cached, so a transient timeout/signal/error cannot
 * poison every later filter-bearing git call until process restart.
 */
function gitSupportsConfigEnvPairs(
  gitPath: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): GitConfigEnvPairsProbe {
  if (cachedGitVersionPath === gitPath && cachedGitSupportsConfigEnvPairs !== undefined) {
    return cachedGitSupportsConfigEnvPairs ? "supported" : "unsupported";
  }
  try {
    const result = spawnSync(gitPath, ["--version"], {
      env,
      timeout: timeoutMs,
      maxBuffer: 4096,
      killSignal: "SIGKILL",
      encoding: "utf8",
      shell: false,
    });
    if (result.error !== undefined) {
      return errorCode(result.error) === "ETIMEDOUT" ? "timeout" : "failed";
    }
    if (result.status !== 0 || result.signal !== null) return "failed";
    const stdout = typeof result.stdout === "string" ? result.stdout : "";
    const match = /^git version (\d+)\.(\d+)/.exec(stdout);
    if (match === null) return "failed";
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const supported = major > 2 || (major === 2 && minor >= 31);
    cachedGitVersionPath = gitPath;
    cachedGitSupportsConfigEnvPairs = supported;
    return supported ? "supported" : "unsupported";
  } catch {
    return "failed";
  }
}

function gitSpawnErrorResult(spawnErrorCode: string): GitRunResult {
  return { status: null, stdout: "", stderr: "", signal: null, spawnErrorCode };
}

function applyExtraGitEnv(
  env: Record<string, string | undefined>,
  extraEnv: Readonly<Record<string, string>> | undefined,
): GitRunResult | null {
  if (extraEnv === undefined) return null;
  // Internal-only extra env (#526): only literal GIT_INDEX_FILE
  // (absolute) is accepted; any other key fails closed.
  for (const key of Object.keys(extraEnv)) {
    if (key !== "GIT_INDEX_FILE") return gitSpawnErrorResult("EINVAL");
  }
  const indexFile = extraEnv["GIT_INDEX_FILE"];
  if (indexFile === undefined) return null;
  if (!isAbsolute(indexFile)) return gitSpawnErrorResult("EINVAL");
  env["GIT_INDEX_FILE"] = indexFile;
  return null;
}

function configEnvProbeFailure(
  gitPath: string,
  env: Record<string, string | undefined>,
): GitRunResult | null {
  if (activeGitDeadlineMs !== null) {
    const remainingBeforeProbe = activeGitDeadlineMs - Date.now();
    if (remainingBeforeProbe <= 0) return gitSpawnErrorResult("ETIMEDOUT");
    const probeTimeoutMs = Math.min(GIT_TIMEOUT_MS, remainingBeforeProbe);
    const probe = gitSupportsConfigEnvPairs(gitPath, env, probeTimeoutMs);
    if (probe === "timeout") return gitSpawnErrorResult("ETIMEDOUT");
    if (activeGitDeadlineMs - Date.now() <= 0) return gitSpawnErrorResult("ETIMEDOUT");
    if (probe !== "supported") return gitSpawnErrorResult("ENOTSUP");
    return null;
  }
  if (gitSupportsConfigEnvPairs(gitPath, env, GIT_TIMEOUT_MS) !== "supported") {
    return gitSpawnErrorResult("ENOTSUP");
  }
  return null;
}

function effectiveGitTimeout(): number | GitRunResult {
  if (activeGitDeadlineMs === null) return GIT_TIMEOUT_MS;
  const remainingMs = activeGitDeadlineMs - Date.now();
  if (remainingMs <= 0) return gitSpawnErrorResult("ETIMEDOUT");
  return Math.min(GIT_TIMEOUT_MS, remainingMs);
}

function normalizeGitSpawnResult(result: ReturnType<typeof spawnSync>): GitRunResult {
  const spawnErr = result.error as NodeJS.ErrnoException | undefined;
  const out: GitRunResult = {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    signal: result.signal ?? null,
  };
  if (spawnErr?.code !== undefined) out.spawnErrorCode = spawnErr.code;
  return out;
}

function executeGitSpawn(
  gitPath: string,
  argv: readonly string[],
  cwd: string | undefined,
  env: Record<string, string | undefined>,
  timeoutMs: number,
  input: string | Buffer | undefined,
): GitRunResult {
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(gitPath, argv, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      killSignal: "SIGKILL",
      encoding: "utf8",
      shell: false, ...(input === undefined ? {} : { input }),
    });
  } catch (error) {
    // spawnSync throws synchronously only for invalid arguments (incl. a
    // non-string argv entry); every ordinary spawn failure is reported on
    // the result object below. Surface it as an io-shaped result instead.
    return gitSpawnErrorResult(errorCode(error) ?? "EINVAL");
  }
  return normalizeGitSpawnResult(result);
}

function runGit(
  args: readonly string[],
  cwd?: string,
  extraEnv?: Readonly<Record<string, string>>, input?: string | Buffer,
): GitRunResult {
  const gitPath = resolveGitPath();
  if (gitPath === null) return gitSpawnErrorResult("ENOENT");
  const env = scrubbedGitEnv();
  const extraEnvError = applyExtraGitEnv(env, extraEnv);
  if (extraEnvError !== null) return extraEnvError;
  // Overall deadline (#432) is checked after the config survey so survey
  // time counts against the compound budget; a spent budget fails closed
  // as ETIMEDOUT without spawning. The survey itself runs through the
  // same deadline via runGit's normal timeout path. The version probe
  // (#970) is bounded by the remaining budget and re-checked so it can
  // neither overrun the compound deadline nor spawn with a spent budget.
  const safety = filterSafetyConfigArgs(args, cwd);
  if (!safety.ok) return safety.result;
  if (safety.configOverrides.length > 0) {
    const probeError = configEnvProbeFailure(gitPath, env);
    if (probeError !== null) return probeError;
  }
  applyGitConfigOverrides(env, safety.configOverrides);
  const timeoutMs = effectiveGitTimeout();
  if (typeof timeoutMs !== "number") return timeoutMs;
  return executeGitSpawn(gitPath, [...safety.args, ...args], cwd, env, timeoutMs, input);
}

export interface WorktreeState {
  root: string;
  /** null before the first commit. */
  head: string | null;
  /** Every file that differs from the commit or is new, with its `worktreeFileMark`. */
  files: Map<string, string>;
}

/** Above this size a file is told apart by size and times instead of by content. Only the change time cannot be set back. */
const WORKTREE_HASH_MAX_BYTES = 8 * 1024 * 1024;

/** Starts the mark of a file whose content is unknown, so that two such marks prove nothing. */
const UNREAD_MARK = "unread ";

/** Looks at what it opened, not at the path again, so a file swapped for a pipe meanwhile cannot hang the host. */
export function worktreeFileMark(path: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd);
    if (stats.isDirectory()) return nestedWorktreeMark(path);
    if (!stats.isFile()) return "other";
    const mode = stats.mode & 0o111 ? "x" : "-";
    if (stats.size > WORKTREE_HASH_MAX_BYTES) return `${mode} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`;
    return `${mode} ${createHash("sha256").update(readFileSync(fd)).digest("hex")}`;
  } catch (error) {
    const code = errorCode(error) ?? "";
    if (code === "ELOOP") return linkMark(path);
    if (isMissingPathError(error)) return "missing";
    // Windows opens no directory.
    return code === "EISDIR" ? nestedWorktreeMark(path) : UNREAD_MARK + code;
  } finally {
    if (fd !== null) closeSyncGuarded(fd);
  }
}

function linkMark(path: string): string {
  try {
    return `link ${readlinkSync(path)}`;
  } catch (error) {
    return UNREAD_MARK + (errorCode(error) ?? "");
  }
}

/** git lists a submodule or another repository inside this one as a single entry. */
function nestedWorktreeMark(path: string): string {
  const state = existsSync(join(path, ".git")) ? readWorktree(path) : "directory";
  if (state === "directory") return state;
  if (typeof state === "string") return UNREAD_MARK + state;
  const unread = [...state.files.values()].find((mark) => mark.startsWith(UNREAD_MARK));
  if (unread !== undefined) return unread;
  return `repository ${createHash("sha256").update(JSON.stringify([state.head, ...state.files])).digest("hex")}`;
}

/** The files of a folder's git working tree as they are now, or why they cannot be read. Ignored files are left out. */
export function readWorktree(dir: string): WorktreeState | string {
  const top = runGit(["rev-parse", "--show-toplevel"], dir);
  if (top.status !== 0) return isNotAGitRepository(top.stderr) ? "not a git repository" : "git cannot read it";
  const root = top.stdout.replace(/\r?\n$/, "");
  const head = runGit(["rev-parse", "--verify", "--quiet", "HEAD"], root);
  const noCommitYet = head.status === 1 && head.stderr.trim() === "";
  if (head.status !== 0 && !noCommitYet) return "git cannot read its last commit";
  const status = runGit(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"], root);
  if (status.status !== 0) return "git status failed";
  const index = runGit(["ls-files", "-v", "-z"], root);
  if (index.status !== 0) return "git cannot list its files";
  const names = status.stdout.split("\0").map((entry) => entry.slice(3));
  // Status leaves out files marked "assume unchanged" (a small letter) or "skip worktree" (S), changed or not.
  for (const entry of index.stdout.split("\0")) if (/^[a-zS] /.test(entry)) names.push(entry.slice(2));
  const files = new Map<string, string>();
  for (const name of names) if (name !== "") files.set(name, worktreeFileMark(join(root, name)));
  return { root, head: noCommitYet ? null : gitFirstLine(head), files };
}

/** The files that differ between two states of one working tree, sorted, or why they cannot be listed. */
export function changedFiles(before: WorktreeState, after: WorktreeState): string[] | string {
  const changed = new Set<string>();
  for (const name of [...before.files.keys(), ...after.files.keys()]) {
    if (before.files.get(name) !== after.files.get(name)) changed.add(name);
  }
  if (before.head !== after.head && after.head !== null) {
    const range = before.head === null ? ["ls-tree", "-r", "--name-only", "-z", after.head] : ["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", before.head, after.head];
    const commits = runGit(range, after.root);
    if (commits.status !== 0) return "git cannot compare the commits";
    for (const name of commits.stdout.split("\0")) if (name !== "") changed.add(name);
  }
  return [...changed].sort((left, right) => left.localeCompare(right));
}

/** Files whose content could not be read in one of the states, sorted: nobody knows whether they changed. */
export function unreadFiles(before: WorktreeState, after: WorktreeState): string[] {
  const unread = [...before.files, ...after.files].filter(([, mark]) => mark.startsWith(UNREAD_MARK)).map(([name]) => name);
  return [...new Set(unread)].sort((left, right) => left.localeCompare(right));
}

/** Trimmed first line of git stdout, or "" when the run produced none. */
function gitFirstLine(result: GitRunResult): string {
  return result.stdout.split("\n")[0]?.trim() ?? "";
}

/** True when git's stderr is its genuine not-a-repo verdict (LC_ALL=C, above). */
function isNotAGitRepository(stderr: string): boolean {
  return stderr.toLowerCase().includes("not a git repository");
}

/**
 * #536: git 2.56.1 emits the SAME "not a git repository" stderr for a
 * genuine non-repo and for a `.git` directory it cannot read (chmod 000)
 * or a corrupt repo marker. Before treating that verdict as a non-repo,
 * lstat every ancestor (including the target) for a `.git` entry or a
 * bare-repository marker triple (HEAD + objects + refs). A marker that
 * exists while git failed to discover it means the probe is broken, not
 * that the directory is a plain non-repo: fail closed with
 * RunError("io") instead of flipping project identity. An EACCES/IO error
 * inspecting a marker is likewise fail-closed io.
 */
function isMarkerMissingError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function assertNoGitEntryMarker(gitEntry: string): void {
  try {
    lstatSync(gitEntry);
    fail(
      "io",
      `git reported not a git repository but ${boundedEcho(gitEntry)} exists (unreadable or corrupt repository metadata)`,
    );
  } catch (error) {
    if (error instanceof RunError) throw error;
    if (!isMarkerMissingError(error)) {
      fail("io", `cannot inspect repository marker ${boundedEcho(gitEntry)}: ${errorMessage(error)}`);
    }
  }
}

function bareRepositoryMarkerPresent(marker: string): boolean {
  try {
    lstatSync(marker);
    return true;
  } catch (error) {
    if (!isMarkerMissingError(error)) {
      fail("io", `cannot inspect repository marker ${boundedEcho(marker)}: ${errorMessage(error)}`);
    }
    return false;
  }
}

function assertNoBareRepositoryMarkers(current: string): void {
  const bareEntries = [join(current, "HEAD"), join(current, "objects"), join(current, "refs")];
  let barePresent = 0;
  for (const marker of bareEntries) {
    if (bareRepositoryMarkerPresent(marker)) barePresent += 1;
  }
  if (barePresent === bareEntries.length) {
    fail(
      "io",
      `git reported not a git repository but ${boundedEcho(current)} has bare-repository markers (unreadable or corrupt repository metadata)`,
    );
  }
}

function assertNoRepositoryMarkerOnNotARepoVerdict(startDir: string): void {
  let current = startDir;
  for (;;) {
    assertNoGitEntryMarker(join(current, ".git"));
    assertNoBareRepositoryMarkers(current);
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * Canonical git common dir for `projectDir` (Tier 3B, §Q4d/#183): runs
 * `git -C <dir> rev-parse --git-common-dir` as an argv array, resolves a
 * relative answer against `dir`, and canonicalizes with
 * `realpathSync.native`. Main checkouts answer `.git`, linked worktrees the
 * main checkout's absolute `.git`, and subdirectories a path like `../.git`
 * — all canonicalize to the one common dir. Returns `null` ONLY when the
 * dir is missing/not a directory or git itself delivers the genuine
 * not-a-repo verdict (non-zero exit whose stderr says so). Every other git
 * outcome — missing binary (`ENOENT`), spawn error, timeout, death by
 * signal, any other non-zero exit (e.g. safe.directory / corrupt `.git`),
 * an empty answer, or an answer that does not resolve to a real path —
 * is a broken identity probe and fails closed with `RunError("io")`
 * (#392): collapsing it to `null` silently flipped linked-worktree runs
 * to the v1 store key (invisible to status) and dropped HEAD pins.
 * Hygiene-only callers (workspace exclude) catch and degrade on their own.
 */
export function gitCommonDirFor(projectDir: string): string | null {
  if (typeof projectDir !== "string" || projectDir.trim() === "") return null;
  const resolved = resolve(projectDir);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    // Missing, not-a-directory and unreadable dirs all have no common dir.
    return null;
  }
  if (!stats.isDirectory()) return null;
  const result = runGit(["-C", resolved, "rev-parse", "--git-common-dir"]);
  if (result.spawnErrorCode !== undefined || result.signal !== null || result.status !== 0) {
    if (
      result.spawnErrorCode === undefined &&
      result.signal === null &&
      result.status !== 0 &&
      isNotAGitRepository(result.stderr)
    ) {
      const markerStart = canonicalIfExists(resolved);
      assertNoRepositoryMarkerOnNotARepoVerdict(markerStart);
      return null;
    }
    return failGitIo(`git rev-parse --git-common-dir failed in ${boundedEcho(resolved)}`, result);
  }
  const answer = result.stdout.trim();
  if (answer === "") {
    return fail("io", `git rev-parse --git-common-dir returned no path in ${boundedEcho(resolved)}`);
  }
  const target = isAbsolute(answer) ? answer : resolve(resolved, answer);
  try {
    return realpathSync.native(target);
  } catch {
    // A rev-parse answer that does not resolve to a real path is a broken
    // repo (corrupt `.git` pointer), not a genuine not-a-repo.
    return fail(
      "io",
      `git common dir does not resolve to a real path in ${boundedEcho(resolved)}: ${boundedEcho(answer)}`,
    );
  }
}

/**
 * Key material path for a project (#183, design §Q4d): when `projectDir` is
 * inside a git checkout, the canonical git common dir's parent — the main
 * checkout path for a standard `.git` dir (the common dir itself for a bare
 * repo, whose common dir *is* the repo root) — so every linked worktree of
 * the same repo keys alike. Genuine non-repo dirs key on themselves; a
 * broken git probe (incl. a missing git binary) throws `io` instead of
 * silently changing identity (#392).
 */
function projectKeyInputFor(projectDir: string): string {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_project_dir", "projectDir must be a non-empty string");
  }
  const canonical = canonicalIfExists(projectDir);
  const commonDir = gitCommonDirFor(canonical);
  if (commonDir !== null) {
    return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
  }
  return canonical;
}

/**
 * Project key (wide v3, #310): the v2 key-input rule above with a 64-bit
 * SHA-256 suffix (23-char slug + 16 hex), replacing the legacy 32-bit
 * suffix that birthday-collided distinct projects into one shared store.
 * The result always stays `^[a-z0-9-]{1,40}$`. New writes use this key;
 * listing/resolve dual-read the legacy keys (see {@link projectStoreKeys}).
 */
export function projectKeyForProjectDir(projectDir: string): string {
  return wideProjectKeyFromCanonical(projectKeyInputFor(projectDir));
}

/**
 * Per-project persisted workflow spawn-depth provenance (#557): created
 * workflow/swarm sessions mapped to their plugin-accounted depth. Stored
 * under the canonical store as `<store>/<projectKey>/workflow-depths.json`
 * so a fresh plugin process still refuses budget-busting spawns from a
 * session whose workflow already settled. Missing file = empty map;
 * symlinks, corrupt JSON, oversize or malformed entries fail closed with
 * RunError — never a silent empty map.
 */
const MAX_WORKFLOW_DEPTHS_BYTES = 256 * 1024;
const MAX_WORKFLOW_DEPTH_ENTRIES = 4096;
const WORKFLOW_DEPTH_ACTIVE_FILE = "workflow-depth-active.json";
const MAX_WORKFLOW_DEPTH_ACTIVE_ENTRIES = 4096;
const MAX_WORKFLOW_DEPTH_ACTIVE_BYTES = 256 * 1024;
const MAX_WORKFLOW_DEPTH_KEY_BYTES = 1024;
const MAX_WORKFLOW_DEPTH_VALUE = 1_000_000;

interface WorkflowStoreFile {
  base: string;
  filePath: string;
}

/**
 * Resolve the canonical store base and a per-project workflow artifact path
 * once. `projectKeyForProjectDir` probes git, so callers must not recompute
 * the path (or canonicalize the base) repeatedly inside one operation: a
 * workflow session's depth/active writes would spawn git several times per
 * created session.
 */
function workflowStoreFile(
  projectDir: string,
  fileName: string,
  options?: StoreOptions,
): WorkflowStoreFile {
  const base = canonicalIfExists(xdgDataHome(options));
  const key = projectKeyForProjectDir(projectDir);
  return {
    base,
    filePath: join(base, "opencode", "teamwork", key, fileName),
  };
}

function validateWorkflowDepthEntry(
  sessionID: unknown,
  depth: unknown,
  filePath: string,
  code: RunErrorCode,
): { sessionID: string; depth: number } {
  if (
    typeof sessionID !== "string" ||
    sessionID.trim() === "" ||
    persistedJsonStringBytes(sessionID) > MAX_WORKFLOW_DEPTH_KEY_BYTES ||
    hasControlChars(sessionID)
  ) {
    fail(code, `workflow depth session id is invalid in ${filePath}`);
  }
  if (
    typeof depth !== "number" ||
    !Number.isSafeInteger(depth) ||
    depth < 0 ||
    depth > MAX_WORKFLOW_DEPTH_VALUE
  ) {
    fail(code, `workflow depth value for ${boundedEcho(sessionID)} is invalid in ${filePath}`);
  }
  return { sessionID, depth };
}

/** Load persisted workflow session depths for a project; missing file = `{}`. */
export function loadWorkflowSessionDepths(
  projectDir: string,
  options?: StoreOptions,
): Record<string, number> {
  const { base, filePath } = workflowStoreFile(projectDir, "workflow-depths.json", options);
  return aliasLegacyTrimmedWorkflowDepthKeys(loadWorkflowSessionDepthsAt(base, filePath));
}

function loadWorkflowSessionDepthsAt(
  base: string,
  filePath: string,
): Record<string, number> {
  assertNoSymlinkComponents(base, filePath);
  let content: string;
  try {
    content = readTextNoFollow(filePath);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") {
      return Object.create(null) as Record<string, number>;
    }
    throw error;
  }
  if (byteLength(content) > MAX_WORKFLOW_DEPTHS_BYTES) {
    fail("invalid_json", `workflow-depths.json exceeds the ${MAX_WORKFLOW_DEPTHS_BYTES}-byte cap: ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    fail("invalid_json", `invalid JSON in ${filePath}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    fail("invalid_json", `workflow-depths.json must contain an object: ${filePath}`);
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_WORKFLOW_DEPTH_ENTRIES) {
    fail("invalid_json", `workflow-depths.json exceeds the ${MAX_WORKFLOW_DEPTH_ENTRIES}-entry cap: ${filePath}`);
  }
  const out = Object.create(null) as Record<string, number>;
  for (const [sessionID, depth] of entries) {
    const validated = validateWorkflowDepthEntry(sessionID, depth, filePath, "invalid_json");
    out[validated.sessionID] = validated.depth;
  }
  return out;
}

function normalizeWorkflowDepthsForWrite(
  depths: ReadonlyMap<string, number> | Record<string, number>,
  filePath: string,
): Record<string, number> {
  const entries: Array<[string, number]> =
    depths instanceof Map ? [...depths.entries()] : Object.entries(depths as Record<string, number>);
  if (entries.length > MAX_WORKFLOW_DEPTH_ENTRIES) {
    fail("invalid_input", `workflow depth map exceeds the ${MAX_WORKFLOW_DEPTH_ENTRIES}-entry cap`);
  }
  const out = Object.create(null) as Record<string, number>;
  for (const [sessionID, depth] of entries) {
    const validated = validateWorkflowDepthEntry(sessionID, depth, filePath, "invalid_input");
    out[validated.sessionID] = validated.depth;
  }
  return out;
}

function loadWorkflowDepthActiveIDsAt(
  base: string,
  filePath: string,
): Set<string> {
  assertNoSymlinkComponents(base, filePath);
  let content: string;
  try {
    content = readTextNoFollow(filePath);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return new Set<string>();
    throw error;
  }
  if (byteLength(content) > MAX_WORKFLOW_DEPTH_ACTIVE_BYTES) {
    fail("invalid_json", `${WORKFLOW_DEPTH_ACTIVE_FILE} exceeds the ${MAX_WORKFLOW_DEPTH_ACTIVE_BYTES}-byte cap: ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    fail("invalid_json", `invalid JSON in ${filePath}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    fail("invalid_json", `${WORKFLOW_DEPTH_ACTIVE_FILE} must contain an object: ${filePath}`);
  }
  const record = parsed as Record<string, unknown>, version = ownField(record, "version"), active = ownField(record, "active");
  if (version !== 1 || !Array.isArray(active)) {
    fail("invalid_json", `${WORKFLOW_DEPTH_ACTIVE_FILE} has an unsupported shape: ${filePath}`);
  }
  const raw = active as unknown[];
  if (raw.length > MAX_WORKFLOW_DEPTH_ACTIVE_ENTRIES) {
    fail("invalid_json", `${WORKFLOW_DEPTH_ACTIVE_FILE} exceeds the ${MAX_WORKFLOW_DEPTH_ACTIVE_ENTRIES}-entry cap: ${filePath}`);
  }
  const out = new Set<string>();
  for (const entry of raw) {
    out.add(validateWorkflowDepthEntry(entry, 0, filePath, "invalid_json").sessionID);
  }
  return out;
}

function saveWorkflowDepthActiveIDsAt(
  base: string,
  filePath: string,
  active: ReadonlySet<string>,
): void {
  ensureDirectoryWithin(base, dirname(filePath));
  assertNoSymlinkComponents(base, filePath);
  if (active.size > MAX_WORKFLOW_DEPTH_ACTIVE_ENTRIES) {
    fail("invalid_input", `${WORKFLOW_DEPTH_ACTIVE_FILE} exceeds the ${MAX_WORKFLOW_DEPTH_ACTIVE_ENTRIES}-entry cap`);
  }
  const serialized = `${JSON.stringify({ version: 1, active: [...active].sort(compareCodeUnits) }, null, 2)}\n`;
  if (byteLength(serialized) > MAX_WORKFLOW_DEPTH_ACTIVE_BYTES) {
    fail("invalid_input", `${WORKFLOW_DEPTH_ACTIVE_FILE} exceeds the ${MAX_WORKFLOW_DEPTH_ACTIVE_BYTES}-byte cap`);
  }
  writeTextAtomic(filePath, serialized);
}

/**
 * Mark or clear a session's persisted workflow-liveness marker. Plugin
 * workflow/swarm creates mark sessions active before depth persistence;
 * settle/unload/discard clears only after the session is no longer
 * tracked. A second process pruning at cap protects marked IDs even
 * when the session has no registry member binding (inherit workflows).
 */
/**
 * Project-wide lock serializing activity-marker load→modify→save across
 * plugin processes (#669 CR): a dedicated lock file beside the marker,
 * using the same acquire/release primitive as board locks. The marker
 * directory is ensured first (the lock file lives inside it).
 */
function withWorkflowDepthActiveLockAt<T>(
  base: string,
  filePath: string,
  operation: () => T,
): T {
  ensureDirectoryWithin(base, dirname(filePath));
  assertNoSymlinkComponents(base, filePath);
  const lockPath = `${filePath}.lock`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    assertBoardLockOwned(lock, lockPath); return operation();
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

export function setWorkflowSessionDepthActive(
  projectDir: string,
  sessionID: string,
  active: boolean,
  options?: StoreOptions,
): void {
  const { base, filePath } = workflowStoreFile(projectDir, WORKFLOW_DEPTH_ACTIVE_FILE, options);
  const validated = validateWorkflowDepthEntry(sessionID, 0, filePath, "invalid_input");
  withWorkflowDepthActiveLockAt(base, filePath, () => {
    const current = loadWorkflowDepthActiveIDsAt(base, filePath);
    if (active) current.add(validated.sessionID);
    else current.delete(validated.sessionID);
    saveWorkflowDepthActiveIDsAt(base, filePath, current);
  });
}

/** Persist a complete workflow session-depth map for a project (atomic, owner-only). */
export function saveWorkflowSessionDepths(
  projectDir: string,
  depths: ReadonlyMap<string, number> | Record<string, number>,
  options?: StoreOptions,
): void {
  const { base, filePath } = workflowStoreFile(projectDir, "workflow-depths.json", options);
  const normalized = normalizeWorkflowDepthsForWrite(depths, filePath);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  if (byteLength(serialized) > MAX_WORKFLOW_DEPTHS_BYTES) {
    fail("invalid_input", `workflow depth map exceeds the ${MAX_WORKFLOW_DEPTHS_BYTES}-byte cap`);
  }
  withWorkflowDepthsLockAt(base, filePath, () => {
    writeWorkflowDepthsFileUnlocked(base, filePath, normalized);
  });
}

/**
 * Durable pending host-session removals for one run (#657 P3): a direct
 * (non-workflow) `swarm_add` discard whose `session.remove` failed must
 * survive plugin unload so a later setup can retry it — process-local
 * workflow pending sets cannot cover that path. Stored as
 * `<runDir>/pending-session-removals.json` (`{version:1, pending:[ids]}`),
 * mutated under the board lock like the member registry. Missing file =
 * empty; corrupt/oversize/malformed content fails closed, never a silent
 * empty queue.
 */
const PENDING_SESSION_REMOVALS_FILE = "pending-session-removals.json";
const MAX_PENDING_SESSION_REMOVALS = 1024;
const MAX_PENDING_SESSION_REMOVALS_BYTES = 1024 * 1024;

function pendingSessionRemovalsFilePath(dir: string): string {
  return join(dir, PENDING_SESSION_REMOVALS_FILE);
}

function parsePendingSessionRemovals(raw: unknown, filePath: string): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_json", `pending-session-removals.json must contain an object: ${filePath}`);
  }
  const record = raw as Record<string, unknown>, version = ownField(record, "version"), pending = ownField(record, "pending");
  if (version !== 1 || !Array.isArray(pending)) {
    fail("invalid_json", `pending-session-removals.json has an unsupported shape: ${filePath}`);
  }
  const pendingRaw = pending as unknown[];
  if (pendingRaw.length > MAX_PENDING_SESSION_REMOVALS) {
    fail(
      "invalid_json",
      `pending-session-removals.json exceeds the ${MAX_PENDING_SESSION_REMOVALS}-entry cap: ${filePath}`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of pendingRaw) {
    const validated = validateWorkflowDepthEntry(entry, 0, filePath, "invalid_json");
    if (!seen.has(validated.sessionID)) {
      seen.add(validated.sessionID);
      out.push(validated.sessionID);
    }
  }
  return out;
}

function loadPendingSessionRemovalsUnlocked(dir: string): string[] {
  const filePath = pendingSessionRemovalsFilePath(dir);
  let content: string;
  try {
    content = readTextNoFollow(filePath);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return [];
    throw error;
  }
  if (byteLength(content) > MAX_PENDING_SESSION_REMOVALS_BYTES) {
    fail(
      "invalid_json",
      `pending-session-removals.json exceeds the ${MAX_PENDING_SESSION_REMOVALS_BYTES}-byte cap: ${filePath}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    fail("invalid_json", `invalid JSON in ${filePath}`);
  }
  return parsePendingSessionRemovals(parsed, filePath);
}

/** Pending host-session removals queued durably for a run (missing file = `[]`). */
export function listPendingSessionRemovals(runDir: string, options?: StoreOptions): string[] {
  const dir = assertContainedRunDir(runDir, options);
  return loadPendingSessionRemovalsUnlocked(dir);
}

function mutatePendingSessionRemovals(
  dir: string,
  mutator: (pending: string[]) => string[],
): string[] {
  return withBoardLock(dir, (lock, lockPath) => {
    const updated = mutator(loadPendingSessionRemovalsUnlocked(dir));
    const serialized = `${JSON.stringify({ version: 1, pending: updated }, null, 2)}\n`;
    if (byteLength(serialized) > MAX_PENDING_SESSION_REMOVALS_BYTES) {
      fail(
        "invalid_input",
        `pending session removals for ${dir} would exceed the ${MAX_PENDING_SESSION_REMOVALS_BYTES}-byte cap; existing queue left unchanged`,
      );
    }
    assertBoardLockOwned(lock, lockPath);
    writeTextAtomic(pendingSessionRemovalsFilePath(dir), serialized);
    return updated;
  });
}

/** Queue a host-session removal durably for retry after unload/reload (idempotent). */
export function recordPendingSessionRemoval(
  runDir: string,
  sessionID: string,
  options?: StoreOptions,
): string[] {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateWorkflowDepthEntry(
    sessionID,
    0,
    pendingSessionRemovalsFilePath(dir),
    "invalid_input",
  );
  return mutatePendingSessionRemovals(dir, (pending) => {
    if (pending.includes(validated.sessionID)) return pending;
    if (pending.length >= MAX_PENDING_SESSION_REMOVALS) {
      fail(
        "invalid_input",
        `pending session removals for ${dir} exceed the ${MAX_PENDING_SESSION_REMOVALS}-entry cap`,
      );
    }
    return [...pending, validated.sessionID];
  });
}

/** Drop one queued removal after it succeeds (idempotent; empty queue stays `[]`). */
export function clearPendingSessionRemoval(
  runDir: string,
  sessionID: string,
  options?: StoreOptions,
): string[] {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateWorkflowDepthEntry(
    sessionID,
    0,
    pendingSessionRemovalsFilePath(dir),
    "invalid_input",
  );
  return mutatePendingSessionRemovals(dir, (pending) =>
    pending.filter((id) => id !== validated.sessionID),
  );
}

/**
 * Sessions whose depth provenance must never be pruned (#657 P3): bound
 * to a live (non-killed) member in any run of the project, queued for a
 * durable pending removal, plus caller-supplied in-process protections
 * (the plugin's bound/depth/workflow sets, invisible to the store).
 * Corrupt run entries make deadness unprovable — fail closed rather than
 * prune an entry that might be bound in an unscannable registry.
 */
function workflowDepthProtectedSessionIDs(
  projectDir: string,
  options: StoreOptions | undefined,
  extraProtected: Iterable<string> | undefined,
): Set<string> {
  const listing = listRunsDetailed(projectDir, options);
  if (listing.corrupt.length > 0) {
    const first = listing.corrupt[0] as { runId: string; code: string };
    fail(
      "invalid_input",
      `cannot prove workflow depth entries dead: corrupt run ${first.runId} (${first.code}) in the project store`,
    );
  }
  const protectedIDs = new Set<string>();
  for (const id of extraProtected ?? []) {
    if (typeof id === "string" && id !== "") protectedIDs.add(id);
  }
  const activeFile = workflowStoreFile(projectDir, WORKFLOW_DEPTH_ACTIVE_FILE, options);
  for (const id of loadWorkflowDepthActiveIDsAt(activeFile.base, activeFile.filePath)) protectedIDs.add(id);
  for (const run of listing.runs) {
    for (const member of listMembers(run.runDir, options)) {
      if (member.state !== "killed" && member.sessionID !== null) {
        // Preserve legacy raw depth keys as well as normalized keys until the
        // depth map itself is migrated to trimmed session IDs.
        protectedIDs.add(member.sessionID);
        protectedIDs.add(member.sessionID.trim());
      }
    }
    for (const id of listPendingSessionRemovals(run.runDir, options)) protectedIDs.add(id);
  }
  return protectedIDs;
}

/**
 * Record one created session's spawn depth (read-modify-write, fail-closed),
 * serialized under the per-project workflow-depths lock (#720) so concurrent
 * writers never lose entries. At the entry cap, provably-dead entries (not
 * bound to a live member, not pending removal, not protected) are pruned
 * first (#657 P3); bound/pending sessions are never pruned. When no dead
 * entries exist the write still refuses, naming the store file and remedy.
 */
export function saveWorkflowSessionDepth(
  projectDir: string,
  sessionID: string,
  depth: number,
  options?: StoreOptions,
  protectedSessionIDs?: Iterable<string>,
): void {
  const { base, filePath } = workflowStoreFile(projectDir, "workflow-depths.json", options);
  const validated = validateWorkflowDepthEntry(sessionID, depth, filePath, "invalid_input");
  withWorkflowDepthsLockAt(base, filePath, () => {
    const current = loadWorkflowSessionDepthsAt(base, filePath);
    const isNew = !(validated.sessionID in current);
    if (isNew && Object.keys(current).length >= MAX_WORKFLOW_DEPTH_ENTRIES) {
      let protectedIDs: Set<string>; try {
        protectedIDs = workflowDepthProtectedSessionIDs(projectDir, options, protectedSessionIDs);
      } catch (error) {
        fail(
          "invalid_input",
          `workflow depth map exceeds the ${MAX_WORKFLOW_DEPTH_ENTRIES}-entry cap and dead entries could not be proven prunable (${errorMessage(error)}); remedy: repair or remove the corrupt runs in the project store, or remove ${filePath} manually`,
        );
      }
      protectedIDs.add(validated.sessionID);
      for (const id of Object.keys(current)) if (!protectedIDs.has(id)) delete current[id];
      if (Object.keys(current).length >= MAX_WORKFLOW_DEPTH_ENTRIES) {
        fail(
          "invalid_input",
          `workflow depth map exceeds the ${MAX_WORKFLOW_DEPTH_ENTRIES}-entry cap and every remaining entry is bound to a live member or pending removal; remedy: kill bound members (swarm_kill) or let pending removals drain, or remove ${filePath} manually`,
        );
      }
    }
    current[validated.sessionID] = validated.depth;
    writeWorkflowDepthsFileUnlocked(base, filePath, prepareWorkflowDepthsForWrite(current, filePath));
  });
}

/**
 * All store keys for a project, write key (wide v3) first, then the legacy
 * v2 (git-parent, 31+8) and v1 (checkout-dir, 31+8) keys, de-duplicated.
 * Listing/resolve enumerate every entry; creation writes only to the first
 * and refuses runIds already present under any key.
 * #750: inside a git repo, the legacy v1 key set also covers every linked
 * worktree listed by the repository (repositoryLegacyV1Keys, deterministic
 * sorted order), so a v1 store keyed on a linked worktree path stays
 * visible and unshadowable from the main checkout. Genuine non-repos keep
 * the historical [wide v3, legacy v2, legacy v1] derivation; broken git
 * probes fail closed io before any key is returned. The write key is always
 * first for createRun; legacy keys are read/collision-check only.
 */
function projectStoreKeys(projectDir: string): string[] {
  if (typeof projectDir !== "string" || projectDir.trim() === "") fail("invalid_project_dir", "projectDir must be a non-empty string");
  const canonical = canonicalIfExists(projectDir);
  const commonDir = gitCommonDirFor(canonical);
  if (commonDir === null) return [...new Set([wideProjectKeyFromCanonical(canonical), projectKeyFromCanonical(canonical), legacyProjectKeyForProjectDir(projectDir)])];
  const keyInput = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
  const keys = [wideProjectKeyFromCanonical(keyInput), projectKeyFromCanonical(keyInput), ...repositoryLegacyV1Keys(canonical, keyInput, commonDir)];
  return [...new Set(keys)];
}

/** Existence probe for store paths: ENOENT/ENOTDIR are "absent", not errors. */
function pathExistsLstat(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return fail("io", `cannot inspect path ${path}: ${errorMessage(error)}`);
  }
}

/** Exported for the #404 per-layer containment pin (sole-barrier test seam). */
export function assertInside(parent: string, target: string, what: string): void {
  const rel = relative(parent, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail("containment", `${what} escapes its root: ${target}`);
  }
}

/**
 * Refuse if any existing component of `target` at/below `base` is a symlink.
 * Stops at the first missing component (deeper components cannot exist).
 * `base` must already be canonical when it exists.
 */
function assertNoSymlinkComponents(base: string, target: string): void {
  const rel = relative(base, target);
  if (rel === "") return;
  assertInside(base, target, "path");
  let current = base;
  for (const part of rel.split(sep)) {
    if (part === "" || part === ".") continue;
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      fail("io", `cannot inspect path component ${current}: ${errorMessage(error)}`);
    }
    if (stats.isSymbolicLink()) {
      fail("symlink", `refusing symlinked path component: ${current}`);
    }
  }
}

/** Owner-only permissions for everything the store creates (#174). */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function chmodDirOwnerOnly(dir: string): void {
  try {
    chmodSync(dir, DIR_MODE);
  } catch (error) {
    fail("io", `cannot set directory permissions on ${dir}: ${errorMessage(error)}`);
  }
}

function ensureDirectoryWithin(base: string, dir: string): void {
  assertNoSymlinkComponents(base, dir);
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    fail("io", `cannot create directory ${dir}: ${errorMessage(error)}`);
  }
  assertNoSymlinkComponents(base, dir);
  // mkdir modes are umask-masked (#174): chmod every store-owned component
  // below the base explicitly. Components are symlink-checked above, and
  // nothing at/above the base (or outside the store) is touched.
  const rel = relative(base, dir);
  if (rel !== "") {
    let current = base;
    for (const part of rel.split(sep)) {
      if (part === "" || part === ".") continue;
      current = join(current, part);
      chmodDirOwnerOnly(current);
    }
  }
  const realDir = canonicalIfExists(dir);
  const realBase = canonicalIfExists(base);
  assertInside(realBase, realDir, "directory");
}

function canonicalProjectDir(projectDir: string): string {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_project_dir", "projectDir must be a non-empty string");
  }
  const resolved = resolve(projectDir);
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      fail("not_found", `project dir does not exist: ${boundedEcho(resolved)}`);
    }
    fail("io", `cannot inspect project dir ${boundedEcho(resolved)}: ${errorMessage(error)}`);
  }
  if (!stats.isSymbolicLink() && !stats.isDirectory()) {
    fail("invalid_project_dir", `project dir is not a directory: ${boundedEcho(resolved)}`);
  }
  const canonical = canonicalIfExists(resolved);
  let realStats;
  try {
    realStats = statSync(canonical);
  } catch (error) {
    fail("io", `cannot inspect project dir ${boundedEcho(resolved)}: ${errorMessage(error)}`);
  }
  if (!realStats.isDirectory()) {
    fail("invalid_project_dir", `project dir is not a directory: ${boundedEcho(resolved)}`);
  }
  return canonical;
}

/**
 * Generated run id: `run-<base36 time>-<16 hex>`; always §8-valid. The
 * suffix carries 64-bit entropy (#311: the legacy 24-bit suffix collided
 * under same-millisecond bursts, and creation never retried).
 */
export function generateRunId(): string {
  const id = `run-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
  if (!isValidRunId(id)) fail("io", `generated invalid run id: ${id}`);
  return id;
}

/**
 * Resolve `<store>/<projectKey>/<runId>` for a project/run without creating
 * anything. Invalid run ids (including `../` escapes) are refused.
 *
 * Tier 3B dual-read (#183): the v2 store path wins when it exists, else the
 * legacy v1 store path when it exists, else the v2 path is returned
 * (preserving the historical not-yet-created contract: callers such as
 * `createRun` create exactly there).
 */
export function resolveRunDir(
  projectDir: string,
  runId: string,
  options?: StoreOptions,
): string {
  if (!isValidRunId(runId)) {
    fail("invalid_run_id", `invalid run id: ${boundedEcho(runId)}`);
  }
  const base = canonicalIfExists(xdgDataHome(options));
  const keys = withGitDeadline(() => projectStoreKeys(projectDir));
  let v2RunDir = "";
  for (const key of keys) {
    const candidate = join(base, "opencode", "teamwork", key, runId);
    if (v2RunDir === "") v2RunDir = candidate;
    assertNoSymlinkComponents(base, candidate); // #574/#864: refuse before any existence probe
    if (pathExistsLstat(candidate) && runCandidateIsDirectory(base, candidate)) return candidate;
  }
  return v2RunDir;
}

function parseRunDirSegments(resolved: string): string[] {
  const segments = resolved.split(sep).filter((part) => part.length > 0);
  if (segments.length < 4) {
    fail("containment", `runDir is not a store run dir: ${boundedEcho(resolved)}`);
  }
  const runIdSegment = segments.at(-1);
  const keySegment = segments.at(-2);
  const teamworkSegment = segments.at(-3);
  const opencodeSegment = segments.at(-4);
  if (opencodeSegment !== "opencode" || teamworkSegment !== "teamwork") {
    fail(
      "containment",
      `runDir must end with opencode/teamwork/<projectKey>/<runId>: ${boundedEcho(resolved)}`,
    );
  }
  if (runIdSegment === undefined || !isValidRunId(runIdSegment)) {
    fail("invalid_run_id", `invalid run id segment in runDir: ${boundedEcho(resolved)}`);
  }
  if (keySegment === undefined || !ID_PATTERN.test(keySegment)) {
    fail("containment", `invalid projectKey segment in runDir: ${boundedEcho(resolved)}`);
  }
  return segments;
}

function assertTailComponentsUnsymlinked(segments: string[], lexicalBase: string, canonicalBase: string): void {
  // #1161: lstat every lexical component outside the trusted base prefix.
  let current: string = sep;
  for (const part of segments) {
    current = join(current, part);
    if (isSameOrAncestorPath(current, lexicalBase) || isSameOrAncestorPath(current, canonicalBase)) continue;
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") break;
      fail("io", `cannot inspect path component ${current}: ${errorMessage(error)}`);
    }
    if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked path component: ${current}`);
  }
}

function assertRunDirIsRealDirectory(resolved: string): void {
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") fail("not_found", `run dir does not exist: ${boundedEcho(resolved)}`);
    fail("io", `cannot inspect runDir ${boundedEcho(resolved)}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked run dir: ${boundedEcho(resolved)}`);
  if (!stats.isDirectory()) fail("containment", `runDir is not a directory: ${boundedEcho(resolved)}`);
}

/**
 * Validate an existing run dir (#166): it must be exactly
 * `<base>/opencode/teamwork/<projectKey>/<runId>`, where `<base>` is the
 * canonical XDG data home resolved from `options` (dataDir/xdgDataHome) or,
 * with no options, the default `$XDG_DATA_HOME`/`~/.local/share` base — a
 * tail-shaped look-alike dir anywhere else on disk is refused. Symlink
 * components in the base..runDir chain (and in the caller's lexical tail)
 * are refused, and the final component must be a real directory. Returns
 * the resolved absolute path.
 */
export function assertContainedRunDir(runDir: string, options?: StoreOptions): string {
  if (typeof runDir !== "string" || runDir.trim() === "") {
    fail("invalid_input", "runDir must be a non-empty string");
  }
  const resolved = resolve(runDir);
  const segments = parseRunDirSegments(resolved);
  const base = canonicalIfExists(xdgDataHome(options));
  const canonicalResolved = canonicalIfExists(resolved);
  const canonicalSegments = parseRunDirSegments(canonicalResolved);
  const keySegment = canonicalSegments.at(-2);
  const runIdSegment = canonicalSegments.at(-1);
  if (keySegment === undefined || runIdSegment === undefined) {
    fail("containment", `runDir escapes its root: ${boundedEcho(resolved)}`);
  }
  const expected = join(base, "opencode", "teamwork", keySegment, runIdSegment);
  if (canonicalResolved !== expected) {
    fail("containment", `runDir escapes its root: ${boundedEcho(resolved)}`);
  }
  assertNoSymlinkComponents(base, canonicalResolved);
  assertTailComponentsUnsymlinked(segments, resolve(xdgDataHome(options)), base);
  assertRunDirIsRealDirectory(resolved);
  return resolved;
}

/** Refuse a symlinked/non-regular file; a missing file is allowed. */
function assertFileSafe(filePath: string): void {
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    fail("io", `cannot inspect file ${filePath}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked file: ${filePath}`);
  if (!stats.isFile()) fail("invalid_input", `not a regular file: ${filePath}`);
}

/**
 * Close `fd` without ever throwing (#442): a close failure must never
 * mask the primary error in flight at a `finally` site, nor turn a
 * completed read/write/ownership check into a reported failure (the
 * sharp case: a board append that landed but whose `closeSync` threw,
 * reported as io failure and retried into a duplicate post). Callers
 * whose outcome is already determined by the primary work discard the
 * result; callers that must surface a failed close fold the returned
 * message into their primary error report. Returns the failure
 * message, or undefined when the close succeeded.
 */
function closeSyncGuarded(fd: number): string | undefined {
  try {
    closeSync(fd);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * Open a regular file for reading without following symlinks (#165
 * read-side TOCTOU): a SINGLE `openSync` with `O_NOFOLLOW` (a symlink at
 * the path is refused at open time, ELOOP → `symlink`) followed by
 * `fstatSync` on the opened fd confirming a regular file — never a
 * stat-by-path followed by a read-by-path, so there is no check/use
 * window for a swapped-in link or file to exploit. The caller owns the
 * fd and reads from it (never re-opens by pathname); a missing file
 * fails `not_found`, matching the historical read-path codes/messages.
 * `O_NONBLOCK` is load-bearing (#379): a plain blocking `O_RDONLY` open
 * of a FIFO waits forever for a writer, so the `fstat` regular-file
 * guard would never execute — the nonblocking open returns at once and
 * the guard refuses the FIFO as `invalid_input`. Regular files are
 * unaffected by the flag.
 */
function openRegularFileNoFollow(filePath: string): number {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (errorCode(error) === "ELOOP") fail("symlink", `refusing symlinked file: ${filePath}`);
    if (errorCode(error) === "ENOENT") fail("not_found", `file does not exist: ${filePath}`);
    return fail("io", `cannot read ${filePath}: ${errorMessage(error)}`);
  }
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile()) fail("invalid_input", `not a regular file: ${filePath}`);
  } catch (error) {
    let closeFailed = false;
    let closeError: unknown;
    try {
      closeSync(fd);
    } catch (cleanupError) {
      closeFailed = true;
      closeError = cleanupError;
    }
    if (closeFailed) {
      fail("io", `cannot read ${filePath}: ${errorMessage(error)}; close failed: ${errorMessage(closeError)}`);
    }
    throw error;
  }
  return fd;
}

/** Read a whole utf8 file through an `O_NOFOLLOW` fd (#165); never re-opens by path (#748 strict UTF-8). */
function readTextNoFollow(filePath: string, invalidUtf8Code: RunErrorCode = "invalid_json"): string {
  const fd = openRegularFileNoFollow(filePath);
  try {
    return decodeUtf8TextOrFail(readFileSync(fd), invalidUtf8Code, filePath);
  } catch (error) {
    if (error instanceof RunError) throw error;
    if (errorCode(error) === "ENOENT") fail("not_found", `file does not exist: ${filePath}`);
    return fail("io", `cannot read ${filePath}: ${errorMessage(error)}`);
  } finally {
    // #442: outcome already determined; close failure must not mask it.
    closeSyncGuarded(fd);
  }
}

/**
 * Read a whole file as raw bytes through an `O_NOFOLLOW` fd (#576):
 * quarantine paths must preserve corrupt bytes verbatim without a UTF-8
 * decode/encode round trip.
 */
function readBytesNoFollow(filePath: string): Buffer {
  const fd = openRegularFileNoFollow(filePath);
  try {
    return readFileSync(fd);
  } catch (error) {
    if (errorCode(error) === "ENOENT") fail("not_found", `file does not exist: ${filePath}`);
    return fail("io", `cannot read ${filePath}: ${errorMessage(error)}`);
  } finally {
    closeSyncGuarded(fd);
  }
}

// ---------------------------------------------------------------------------
// Atomic writes (tmp file in the same dir + rename)
// ---------------------------------------------------------------------------

/**
 * Age after which an atomic-write tmp sibling becomes sweepable when its
 * writer cannot be proven alive (#309): since #309 the embedded writer
 * pid is checked first, so age alone never deletes a paused live
 * writer's temp.
 */
const ATOMIC_TMP_STALE_MS = 60_000;

/**
 * Remove orphaned `<target>.tmp-*` siblings left by a SIGKILL mid atomic
 * write (#231), except `liveTmpPath` (the temp this call is about to
 * rename) and any sibling younger than {@link ATOMIC_TMP_STALE_MS}: a
 * fresh sibling may belong to ANOTHER process mid-write (atomic writes
 * that do not take the board lock — e.g. run initialization — still
 * race each other here), and deleting it would fail that writer's
 * chmod/rename. #309: a sibling whose name embeds another process's pid
 * is spared at ANY age unless that pid is proven dead (`kill(pid, 0)`
 * ESRCH, the same proof as stale-lock reclaim) — a writer SIGSTOPed or
 * GC-paused past the age gate is still live and its temp is not orphaned.
 * Same-pid siblings are this process's own stranded temps (writes are
 * synchronous, so none can be mid-flight during this call) and sweep by
 * age as before; unparsable-pid siblings also sweep by age only.
 * Symlinks are unlinked, never followed; directories are left alone.
 */
interface AtomicTempEntry {
  name: string;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

function quarantineArtifactBaseNames(fileBase: string): Set<string> {
  // #577: quarantine writes target a fresh random sibling
  // `<artifact>.quarantine-<pid>-<hex>.log`, so a SIGKILL between tmp create
  // and rename leaves `<artifact>.quarantine-<pid>-<hex>.log.tmp-...`.
  // Match those siblings against the artifact basename as well as the
  // exact filePath basename so a later artifact/quarantine write sweeps them.
  const baseNames = new Set<string>([fileBase]);
  const quarantineTarget = /^(.+)\.quarantine-\d+-[0-9a-f]+\.log$/.exec(fileBase);
  if (quarantineTarget?.[1] !== undefined) baseNames.add(quarantineTarget[1]);
  return baseNames;
}

function positiveSafePid(digits: string): number | null {
  const pid = Number(digits);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function embeddedWriterPid(name: string, baseNames: ReadonlySet<string>): number | null {
  for (const base of baseNames) {
    const tmpPrefix = `${base}.tmp-`;
    if (name.startsWith(tmpPrefix)) {
      const pidMatch = /^(\d+)-/.exec(name.slice(tmpPrefix.length));
      if (pidMatch?.[1] === undefined) return null;
      return positiveSafePid(pidMatch[1]);
    }
    if (name.startsWith(`${base}.quarantine-`)) {
      const match = /^\d+-[0-9a-f]+\.log\.tmp-(\d+)-[0-9a-f]+$/.exec(
        name.slice(base.length + ".quarantine-".length),
      );
      if (match?.[1] === undefined) return null;
      return positiveSafePid(match[1]);
    }
  }
  return null;
}

function isAtomicTempName(name: string, baseNames: ReadonlySet<string>): boolean {
  for (const base of baseNames) {
    if (name.startsWith(`${base}.tmp-`)) return true;
    if (
      name.startsWith(`${base}.quarantine-`) &&
      /^\d+-[0-9a-f]+\.log\.tmp-\d+-[0-9a-f]+$/.test(
        name.slice(base.length + ".quarantine-".length),
      )
    ) {
      return true;
    }
  }
  return false;
}

function sweepStaleAtomicTempEntry(
  dir: string,
  entry: AtomicTempEntry,
  baseNames: ReadonlySet<string>,
  liveName: string,
  staleBefore: number,
): void {
  if (entry.name === liveName) return;
  if (!isAtomicTempName(entry.name, baseNames)) return;
  // #309: spare a temp whose embedded writer pid is another process
  // that cannot be proven dead — age alone does not orphan it.
  const writerPid = embeddedWriterPid(entry.name, baseNames);
  if (writerPid !== null && writerPid !== process.pid && !isPidProvenDead(writerPid)) return;
  if (!entry.isFile() && !entry.isSymbolicLink()) return;
  const stalePath = join(dir, entry.name);
  let mtimeMs: number;
  try {
    mtimeMs = lstatSync(stalePath).mtimeMs;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
    fail("io", `cannot inspect stale temp file ${stalePath}: ${errorMessage(error)}`);
  }
  if (mtimeMs >= staleBefore) return;
  try {
    rmSync(stalePath, { force: true });
  } catch (error) {
    fail("io", `cannot remove stale temp file ${stalePath}: ${errorMessage(error)}`);
  }
}

function sweepStaleAtomicTemps(filePath: string, liveTmpPath: string): void {
  const dir = dirname(filePath);
  const liveName = basename(liveTmpPath);
  const baseNames = quarantineArtifactBaseNames(basename(filePath));
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    fail("io", `cannot sweep stale temp files in ${dir}: ${errorMessage(error)}`);
  }
  const staleBefore = Date.now() - ATOMIC_TMP_STALE_MS;
  for (const entry of entries) {
    sweepStaleAtomicTempEntry(dir, entry, baseNames, liveName, staleBefore);
  }
}

/** In-process-only test hook: force {@link fsyncDirectorySync} to fail for a dir. */
let directoryFsyncFailureHookForTest: ((dirPath: string) => boolean) | null = null;

/**
 * Test seam: deterministically inject a directory-fsync failure for a chosen
 * path (returning true from `hook` throws the same `io` error a real fsync
 * failure produces). In-process only — never reachable from ambient env or
 * project files. Pass `null` to reset; tests must restore it in `finally`.
 */
export function setDirectoryFsyncFailureHookForTest(
  hook: ((dirPath: string) => boolean) | null,
): void {
  directoryFsyncFailureHookForTest = hook;
}

/**
 * fsync a directory so a rename inside it is power-loss durable (#304):
 * without this the rename itself can vanish on OS crash even though the
 * renamed file's bytes were synced. Fails closed (`io`) when the sync
 * cannot be proven — durability is part of the write contract. Every
 * call site invokes this AFTER the atomic rename/link has published the
 * target, so all failures here are marked `published: true` (#7): callers
 * must surface the durability error without rolling back the published
 * state.
 */
function fsyncDirectorySync(dirPath: string): void {
  if (directoryFsyncFailureHookForTest?.(dirPath) === true) {
    failPublished("io", `cannot fsync directory ${dirPath}: injected directory fsync failure`);
  }
  let fd: number;
  try {
    fd = openSync(dirPath, fsConstants.O_RDONLY);
  } catch (error) {
    return failPublished("io", `cannot fsync directory ${dirPath}: ${errorMessage(error)}`);
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    return failPublished("io", `cannot fsync directory ${dirPath}: ${errorMessage(error)}`);
  } finally {
    closeSyncGuarded(fd);
  }
}

function writeTextAtomic(filePath: string, content: string): void {
  writeBytesAtomic(filePath, Buffer.from(content, "utf8"));
}

function closeFailedWriteFd(
  filePath: string,
  tmpPath: string,
  tmpFd: number,
  writeError: unknown,
): void {
  try {
    closeSync(tmpFd);
  } catch (closeError) {
    // Best-effort fd cleanup: the write error below stays authoritative,
    // but a failed close is reported alongside it, never swallowed.
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      fail(
        "io",
        `cannot write ${filePath} (${errorMessage(writeError)}); close failed: ${errorMessage(closeError)}; cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    fail("io", `cannot write ${filePath} (${errorMessage(writeError)}); close failed: ${errorMessage(closeError)}`);
  }
}

function failAtomicWriteCleanup(filePath: string, tmpPath: string, writeError: unknown): never {
  try {
    rmSync(tmpPath, { force: true });
  } catch (cleanupError) {
    fail(
      "io",
      `cannot write ${filePath} (${errorMessage(writeError)}); cleanup failed: ${errorMessage(cleanupError)}`,
    );
  }
  return fail("io", `cannot write ${filePath}: ${errorMessage(writeError)}`);
}

function sweepTempsBeforePublish(filePath: string, tmpPath: string): void {
  // Sweep tmp orphans stranded by killed writers (#231) before publishing;
  // the live temp above is excluded by name.
  try {
    sweepStaleAtomicTemps(filePath, tmpPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      fail(
        "io",
        `cannot write ${filePath} (${errorMessage(error)}); cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    if (error instanceof RunError) throw error;
    fail("io", `cannot write ${filePath}: ${errorMessage(error)}`);
  }
}

function writeBytesAtomic(filePath: string, content: Buffer): void {
  assertFileSafe(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let tmpFd: number | undefined;
  try {
    tmpFd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      FILE_MODE,
    );
    writeAllSync(tmpFd, content);
    fchmodSync(tmpFd, FILE_MODE);
    // #304: the tmp file's bytes must be durable BEFORE the rename
    // publishes them — tmp+rename alone is only process-crash atomic.
    fsyncSync(tmpFd);
    // #442: hand ownership to the close BEFORE attempting it, so a
    // throwing close is reported once (as the primary write error by
    // the catch below) instead of a masking second close attempt on
    // the same fd. The tmp file is not yet renamed/published, so
    // reporting the failure (and cleaning up) is correct here.
    const closingFd = tmpFd;
    tmpFd = undefined;
    closeSync(closingFd);
  } catch (error) {
    if (tmpFd !== undefined) closeFailedWriteFd(filePath, tmpPath, tmpFd, error);
    failAtomicWriteCleanup(filePath, tmpPath, error);
  }
  sweepTempsBeforePublish(filePath, tmpPath);
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      fail(
        "io",
        `cannot rename ${tmpPath} to ${filePath} (${errorMessage(error)}); cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    fail("io", `cannot rename ${tmpPath} to ${filePath}: ${errorMessage(error)}`);
  }
  // #304: sync the directory so the rename itself survives a power loss.
  // (If this fails the file is already published; the error is marked
  // published=true and still surfaces rather than claiming a durability
  // the write cannot prove, #7.)
  fsyncDirectorySync(dirname(filePath));
}

/**
 * #580: exclusive atomic publish for create-time artifacts (board, members,
 * run.json). Writes+fsyncs a tmp sibling, then publishes via hard link
 * (which fails EEXIST rather than replacing an existing target) and unlinks
 * the temp. A successor's published files are never overwritten, and
 * run.json stays atomic so SIGKILL mid-create still leaves no published
 * record (#446).
 */
function publishTempByHardLink(tmpPath: string, filePath: string): void {
  try {
    linkSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      fail(
        "io",
        `cannot publish ${filePath} (${errorMessage(error)}); cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    if (errorCode(error) === "EEXIST") {
      fail("already_exists", `refusing to overwrite existing ${filePath}`);
    }
    fail("io", `cannot publish ${filePath}: ${errorMessage(error)}`);
  }
}

function writeBytesAtomicExclusive(filePath: string, content: Buffer, afterLink?: () => void): void {
  assertFileSafe(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let tmpFd: number | undefined;
  try {
    tmpFd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      FILE_MODE,
    );
    writeAllSync(tmpFd, content);
    fchmodSync(tmpFd, FILE_MODE);
    fsyncSync(tmpFd);
    const closingFd = tmpFd;
    tmpFd = undefined;
    const closeFailure = closeSyncGuarded(closingFd);
    if (closeFailure !== undefined) {
      throw new Error(`close failed: ${closeFailure}`);
    }
  } catch (error) {
    if (tmpFd !== undefined) closeSyncGuarded(tmpFd);
    failAtomicWriteCleanup(filePath, tmpPath, error);
  }
  sweepTempsBeforePublish(filePath, tmpPath);
  publishTempByHardLink(tmpPath, filePath);
  if (afterLink !== undefined) runAfterLinkCallback(afterLink, tmpPath);
  try {
    rmSync(tmpPath, { force: true });
  } catch (error) {
    failPublished("io", `cannot remove published temp ${tmpPath}: ${errorMessage(error)}`);
  }
  fsyncDirectorySync(dirname(filePath));
}
function writeJsonAtomicExclusive(filePath: string, value: unknown, afterLink?: () => void): void {
  writeBytesAtomicExclusive(filePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"), afterLink);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function byteLength(content: string): number {
  return new TextEncoder().encode(content).length;
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

/** Contents of `run.json`. */
export interface RunRecord {
  runId: string;
  projectDir: string;
  createdAt: string;
  goal?: string;
  /** Coordinator-set run title (#334, agy swarm title property); absent until `swarm_title`/`setRunTitle` sets it. */
  title?: string;
  /** Pinned `HEAD` sha at pin time (#186, Tier 3B); absent outside a repo or on an unborn HEAD. */
  headSha?: string;
  /** Pinned current branch at pin time (#186); absent when detached/unborn-unnamed. */
  branch?: string;
  /** Working-tree dirty flag at pin time (#186, `status --porcelain` non-empty; `false` for bare repos, which have no work tree, #338). */
  dirty?: boolean;
  /**
   * Operator-declared workflow model tiers (Tier 3D2, §3.4/R6): tier name
   * (e.g. `flash_lite`) → model ref. Consumed by `workflow_run` tier
   * resolution; written only via {@link setWorkflowTier} (Tier 3E CLI/plugin
   * surface owns calling it). Absent = no tiers declared.
   */
  workflowTiers?: Record<string, MemberModelRef>;
  /** Opt-in best-effort worker MCP isolation for this run (#1349, default false). */
  isolateWorkers?: boolean;
}

/** The pinned-head fields {@link pinRunHead} surveys and persists (#186). */
export interface RunHeadPin {
  headSha?: string;
  branch?: string;
  dirty?: boolean;
}

/** A loaded/created run: the record plus its on-disk dir. */
export interface RunHandle extends RunRecord {
  runDir: string;
}

export interface CreateRunOptions extends StoreOptions {
  runId?: string;
  goal?: string;
  now?: Date | string;
  /** Opt-in worker MCP isolation persisted on run.json (#1349). */
  isolateWorkers?: boolean;
  /**
   * Generated-id source when `runId` is absent (test seam, same pattern as
   * `now`): supplies each candidate id, including collision retries.
   * Ignored when an explicit `runId` is given (explicit ids never retry).
   */
  runIdGenerator?: () => string;
}

function assertRunRecordObject(raw: unknown, runDir: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_json", `run.json in ${runDir} is not an object`);
  }
  return raw as Record<string, unknown>;
}

function parseRunRecordGoal(goal: unknown, runDir: string): string | undefined {
  if (goal === undefined) return undefined;
  if (typeof goal !== "string") fail("invalid_json", `run.json goal is invalid in ${runDir}`);
  if (persistedJsonStringBytes(goal) > MAX_GOAL_BYTES && byteLength(goal) > MAX_GOAL_BYTES) fail("invalid_json", `run.json goal exceeds the ${MAX_GOAL_BYTES}-byte cap in ${runDir}`); // #1118 legacy raw-byte read tolerance
  return goal;
}

function parseRunRecordTitle(title: unknown, runDir: string): string | undefined {
  if (title === undefined) return undefined;
  // Legacy titles written before #840 measured raw UTF-8 bytes (so JSON
  // escaping could push the persisted form past MAX_GOAL_BYTES). Keep the
  // read-path bound compatible with both writers; new writes enforce the
  // persisted-JSON byte cap in setRunTitle.
  if (typeof title !== "string" || title.trim() === "" || hasControlChars(title) || byteLength(title) > MAX_GOAL_BYTES) fail("invalid_json", `run.json title must be a non-empty, control-character-free string within the ${MAX_GOAL_BYTES}-byte raw UTF-8 cap in ${runDir}`);
  return title;
}

function parseRunRecordRegistryString(value: unknown, field: string, runDir: string): string | undefined {
  if (value === undefined) return undefined;
  const failure = registryStringFailure(value, field);
  if (failure !== null) fail("invalid_json", `${failure} in ${runDir}`);
  return value as string;
}

function parseRunRecordBranch(branch: unknown, runDir: string): string | undefined {
  if (branch === undefined) return undefined;
  const failure = runRecordPathStringFailure(branch, "run.json branch");
  if (failure !== null) fail("invalid_json", `${failure} in ${runDir}`);
  return branch as string;
}

function parseRunRecordDirty(dirty: unknown, runDir: string): boolean | undefined {
  if (dirty === undefined) return undefined;
  if (typeof dirty !== "boolean") fail("invalid_json", `run.json dirty is invalid in ${runDir}`);
  return dirty;
}

function parseRunRecordIsolateWorkers(raw: unknown, runDir: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") fail("invalid_json", `run.json isolateWorkers is invalid in ${runDir}`);
  return raw;
}

function parseWorkflowTierRef(tier: string, ref: unknown, runDir: string): MemberModelRef {
  // #1026: inherit is the reserved caller-session alias (#727); a stored
  // entry would be dead/shadowed, so read fails closed like the write path.
  if (tier === "inherit") {
    fail("invalid_json", `run.json workflowTiers tier name "inherit" is reserved in ${runDir}`);
  }
  if (!WORKFLOW_TIER_PATTERN.test(tier)) {
    fail("invalid_json", `run.json workflowTiers tier name is invalid: ${boundedEcho(tier)} in ${runDir}`);
  }
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) {
    fail("invalid_json", `run.json workflowTiers.${tier} is invalid in ${runDir}`);
  }
  const refRecord = ref as Record<string, unknown>;
  const refId = ownField(refRecord, "id");
  const providerID = ownField(refRecord, "providerID");
  const idFailure = registryStringFailure(refId, "workflowTiers.id");
  if (idFailure !== null) fail("invalid_json", `run.json ${idFailure} in ${runDir}`);
  const providerFailure = registryStringFailure(providerID, "workflowTiers.providerID");
  if (providerFailure !== null) fail("invalid_json", `run.json ${providerFailure} in ${runDir}`);
  const parsedRef: MemberModelRef = {
    id: refId as string,
    providerID: providerID as string,
  };
  const variant = ownField(refRecord, "variant");
  if (variant !== undefined) {
    const variantFailure = registryStringFailure(variant, "workflowTiers.variant");
    if (variantFailure !== null) fail("invalid_json", `run.json ${variantFailure} in ${runDir}`);
    parsedRef.variant = variant as string;
  }
  return parsedRef;
}

function parseRunRecordWorkflowTiers(raw: unknown, runDir: string): Record<string, MemberModelRef> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_json", `run.json workflowTiers is invalid in ${runDir}`);
  }
  const tiers: Record<string, MemberModelRef> = {};
  for (const [tier, ref] of Object.entries(raw as Record<string, unknown>)) {
    tiers[tier] = parseWorkflowTierRef(tier, ref, runDir);
  }
  return tiers;
}

function parseRunRecord(raw: unknown, runDir: string): RunRecord {
  const record = assertRunRecordObject(raw, runDir);
  const runId = ownField(record, "runId");
  const projectDir = ownField(record, "projectDir");
  const createdAt = ownField(record, "createdAt");
  const goal = ownField(record, "goal");
  if (!isValidRunId(runId)) fail("invalid_json", `run.json runId is invalid in ${runDir}`);
  const segments = resolve(runDir).split(sep).filter((part) => part.length > 0);
  if (runId !== segments.at(-1)) {
    fail("invalid_json", `run.json runId does not match its directory in ${runDir}`);
  }
  const projectDirFailure = runRecordPathStringFailure(projectDir, "run.json projectDir");
  if (projectDirFailure !== null) fail("invalid_json", `${projectDirFailure} in ${runDir}`);
  const createdAtFailure = registryStringFailure(createdAt, "run.json createdAt");
  if (createdAtFailure !== null) fail("invalid_json", `${createdAtFailure} in ${runDir}`);
  // Null-prototype record so absent optional fields never resolve through
  // Object.prototype (prototype pollution must not fabricate run fields).
  const out = Object.assign(Object.create(null) as object, {
    runId,
    projectDir: projectDir as string,
    createdAt: createdAt as string,
  }) as RunRecord;
  const parsedGoal = parseRunRecordGoal(goal, runDir);
  if (parsedGoal !== undefined) out.goal = parsedGoal;
  // #334/#872: title absent is fine; present must match setRunTitle (#613).
  const parsedTitle = parseRunRecordTitle(ownField(record, "title"), runDir);
  if (parsedTitle !== undefined) out.title = parsedTitle;
  // Tier 3B pins (#186): absent is fine; present-but-wrong-type is
  // invalid_json, consistent with every other run.json field. #972: the
  // persisted pin strings obey the shared registry-string rules too
  // (non-empty, single-line/control-free, bounded bytes).
  const headSha = parseRunRecordRegistryString(ownField(record, "headSha"), "run.json headSha", runDir);
  if (headSha !== undefined) out.headSha = headSha;
  const branch = parseRunRecordBranch(ownField(record, "branch"), runDir);
  if (branch !== undefined) out.branch = branch;
  const dirty = parseRunRecordDirty(ownField(record, "dirty"), runDir);
  if (dirty !== undefined) out.dirty = dirty;
  // Tier 3D2 workflow tiers (§3.4): absent is fine; present must be a
  // record of model refs under the SAME shape rules setWorkflowTier
  // enforces (#566): tier keys match WORKFLOW_TIER_PATTERN and
  // id/providerID/variant pass the shared registry-string bounds, so a
  // tampered/corrupt run.json cannot smuggle newline/control chars, empty
  // variants, or arbitrary tier names into tier resolution or
  // `tiers --list`. Failures stay invalid_json like every other field.
  const workflowTiers = parseRunRecordWorkflowTiers(ownField(record, "workflowTiers"), runDir);
  if (workflowTiers !== undefined) out.workflowTiers = workflowTiers;
  const isolateWorkers = parseRunRecordIsolateWorkers(ownField(record, "isolateWorkers"), runDir);
  if (isolateWorkers !== undefined) out.isolateWorkers = isolateWorkers;
  return out;
}

function readJsonFile(filePath: string): unknown {
  const content = readTextNoFollow(filePath);
  try {
    return JSON.parse(content) as unknown;
  } catch {
    // No parser detail in the message (#174): V8 JSON errors quote a
    // snippet of the input, which must never echo file contents.
    fail("invalid_json", `invalid JSON in ${filePath}`);
  }
}

function resolveCreateRunId(options?: CreateRunOptions): string {
  const explicitRunId = ownCreateRunField(options, "runId"), generator = ownCreateRunField(options, "runIdGenerator");
  const runId = explicitRunId ?? (typeof generator === "function" ? (generator as () => string)() : undefined) ?? generateRunId();
  if (!isValidRunId(runId)) { fail("invalid_run_id", `invalid run id: ${boundedEcho(runId)}`); }
  return runId;
}

function validateGoalOption(options?: CreateRunOptions): void {
  const goal = ownCreateRunField(options, "goal");
  if (goal !== undefined && typeof goal !== "string") {
    fail("invalid_input", "goal must be a string when provided");
  }
  if (goal !== undefined) {
    // #153/#752: goal payload cap on persisted JSON-escaped string bytes.
    const goalBytes = persistedJsonStringBytes(goal);
    if (goalBytes > MAX_GOAL_BYTES) {
      fail("invalid_input", `goal must be at most ${MAX_GOAL_BYTES} bytes (persisted JSON string bytes, got ${goalBytes})`);
    }
  }
  const isolateWorkers = ownCreateRunField(options, "isolateWorkers");
  if (isolateWorkers !== undefined && typeof isolateWorkers !== "boolean") {
    fail("invalid_input", "isolateWorkers must be a boolean when provided");
  }
}

function resolveCreatedAt(options?: CreateRunOptions): string {
  const now = ownCreateRunField(options, "now");
  if (now instanceof Date && !Number.isFinite(now.getTime())) fail("invalid_input", "now must be a valid Date or non-empty string");
  const createdAt =
    now instanceof Date ? now.toISOString() : (now ?? new Date().toISOString());
  if (typeof createdAt !== "string" || createdAt.trim() === "") {
    fail("invalid_input", "now must be a Date or non-empty string");
  }
  // #10/#756: clocks persist verbatim into run.json/members.json, so validate
  // them with the same registry-string rules as every other persisted string.
  const failure = registryStringFailure(createdAt, "now");
  if (failure !== null) fail("invalid_input", failure);
  return createdAt;
}

function makeRunRecord(
  runId: string,
  canonicalProject: string,
  createdAt: string,
  options?: CreateRunOptions,
): RunRecord {
  const record: RunRecord = { runId, projectDir: canonicalProject, createdAt };
  const goal = ownCreateRunField(options, "goal"); if (goal !== undefined) record.goal = goal as string;
  const isolateWorkers = ownCreateRunField(options, "isolateWorkers");
  if (isolateWorkers !== undefined) record.isolateWorkers = isolateWorkers as boolean;
  return record;
}

function refuseExistingRunDir(runDir: string): never {
  let existing;
  try {
    existing = lstatSync(runDir);
  } catch {
    fail("already_exists", `run already exists: ${runDir}`);
  }
  if (existing.isSymbolicLink()) fail("symlink", `refusing symlinked run dir: ${runDir}`);
  return fail("already_exists", `run already exists: ${runDir}`);
}

/**
 * Creator marker for mid-create orphans (#308): written into the fresh
 * run dir immediately after mkdir and removed during the `run.json` publish
 * step (#743/#1114): the hard link publishes `run.json` first and the
 * verified marker is then removed before the publish directory fsync.
 */
const CREATE_OWNER_FILE = "create-owner";
const CREATE_ORPHAN_GRACE_MS = 60_000;
const CREATE_ORPHAN_RECHECK_MS = 100;
/** #578: rename-aside orphan trash sibling name (`<runId>.orphan-<pid>-<12hex>`). */
const ORPHAN_TRASH_NAME_PATTERN = /^([a-z0-9-]{1,40})\.orphan-(\d+)-([0-9a-f]{12})$/;

function writeCreateOwnerMarker(runDir: string): string {
  const markerPath = join(runDir, CREATE_OWNER_FILE);
  const token = boardLockToken();
  let fd: number | undefined;
  try {
    fd = openSync(
      markerPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      FILE_MODE,
    );
    writeAllSync(fd, Buffer.from(token, "utf8"));
    fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) closeSyncGuarded(fd);
    fail("io", `cannot write create-owner marker ${markerPath}: ${errorMessage(error)}`);
  }
  closeSyncGuarded(fd);
  return token;
}

interface OrphanSnapshot {
  dev: number;
  ino: number;
  mtimeMs: number;
  entries: string[];
  marker: string | null;
  history: boolean;
}

/**
 * Identity+content snapshot of a candidate orphan dir, or null when it
 * is missing, symlinked, not a directory, unreadable, or its marker is
 * present-but-unreadable/symlinked — all never-reapable states.
 */
function orphanSnapshot(runDir: string): OrphanSnapshot | null {
  let stats;
  try {
    stats = lstatSync(runDir);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
  let entries: string[];
  try {
    entries = readdirSync(runDir).sort();
  } catch {
    return null;
  }
  let marker: string | null = null;
  if (entries.includes(CREATE_OWNER_FILE)) {
    try {
      marker = readTextNoFollow(join(runDir, CREATE_OWNER_FILE));
    } catch (error) {
      if (error instanceof RunError && error.code === "not_found") marker = null;
      else return null;
    }
  }
  return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, entries, marker, history: orphanHasPublishedHistory(runDir, entries) };
}

/**
 * An orphan holds only createRun's own initialization files and never a
 * published `run.json`; anything else (operator files, a live run) is
 * not reapable. Allowlisted names are necessary, never sufficient: the
 * caller still requires proven orphanhood (a valid dead creator marker,
 * or an empty marker-less dir) AND no published history (#743), so a
 * published run missing `run.json` is preserved (#573).
 */
function orphanEntriesReapable(entries: readonly string[]): boolean {
  return entries.every(
    (name) =>
      name !== "run.json" &&
      (name === "board.jsonl" ||
        name === "members.json" ||
        name === CREATE_OWNER_FILE ||
        name === "board.jsonl.lock" ||
        name.startsWith("board.jsonl.quarantine-") ||
        /\.tmp-\d+-[0-9a-f]+$/.test(name)),
  );
}

/** In-process-only test hook fired after rename-aside and before re-verification. */
let orphanReapAfterRenameHookForTest: ((runDir: string, trashPath: string) => void) | null = null;

/**
 * Test seam: invoked immediately after {@link tryReapOrphanRunDir} renames a
 * candidate orphan aside (`renameSync(runDir, trashPath)`) and before the
 * moved snapshot is re-verified. In-process only — never reachable from
 * ambient env or project files. Pass `null` to reset; tests must restore it
 * in `finally`.
 */
export function setOrphanReapAfterRenameHookForTest(
  hook: ((runDir: string, trashPath: string) => void) | null,
): void {
  orphanReapAfterRenameHookForTest = hook;
}

/**
 * Reap a SIGKILL-mid-create orphan dir (#308) iff orphanhood is proven:
 * no `run.json`, only initialization files (or nothing), no published
 * history (empty board, coordinator-only/absent members, #743), AND either:
 * - a present creator marker is a complete `<pid>:<hex>` token whose pid
 *   is proven dead (`kill(pid, 0)` ESRCH — own/live pid, EPERM, malformed
 *   or ambiguous markers are never reaped), or
 * - no marker exists AND the dir is empty, aged past
 *   {@link CREATE_ORPHAN_GRACE_MS} and stable across a recheck (a kill
 *   between mkdir and marker write).
 * A valid dead marker never authorizes deleting published history (#743);
 * a marker-less/malformed dir with board/members history is not an orphan
 * (#573). Race-safe (#224): renamed aside and re-verified incl. history
 * before deletion; on mismatch renamed back, reoccupied paths preserve the
 * moved copy (never recursively deleted, #8) as `.preserve`/`.preserved-`
 * so listings keep it, and the reap fails closed (`io`) naming it — never
 * split-brain: unpublished dirs hold no posts, creator files stay. Caller
 * has containment-verified `runDir`; new callers assertNoSymlinkComponents
 * first.
 */
function orphanMarkerTokenState(
  snap: OrphanSnapshot,
): { ok: true; markerToken: string | null } | { ok: false } {
  if (!snap.entries.includes(CREATE_OWNER_FILE)) return { ok: true, markerToken: null };
  if (snap.marker === null) return { ok: false };
  const markerPid = parseLockTokenPid(snap.marker);
  // Malformed marker: ambiguous, fail closed (#573).
  if (markerPid === null) return { ok: false };
  if (markerPid === process.pid) return { ok: false };
  if (!isPidProvenDead(markerPid)) {
    // A live creator owns this dir — age never overrides pid proof.
    return { ok: false };
  }
  return { ok: true, markerToken: snap.marker };
}

function markerlessOrphanStillStable(runDir: string, snap1: OrphanSnapshot): boolean {
  // Only an empty marker-less dir proves a kill between mkdir and the
  // marker write; any board/members file could be published history
  // whose run.json went missing (#573), so fail closed preserving it.
  if (snap1.entries.length > 0) return false;
  if (Date.now() - snap1.mtimeMs < CREATE_ORPHAN_GRACE_MS) return false;
  spinBoardLockWait(CREATE_ORPHAN_RECHECK_MS);
  const snap2 = orphanSnapshot(runDir);
  if (snap2 === null) return false;
  return (
    snap2.dev === snap1.dev &&
    snap2.ino === snap1.ino &&
    snap2.mtimeMs === snap1.mtimeMs &&
    snap2.entries.length === 0 &&
    snap2.entries.join("\n") === snap1.entries.join("\n") &&
    snap2.marker === snap1.marker
  );
}

function movedOrphanMatches(
  trashPath: string,
  moved: OrphanSnapshot | null,
  original: OrphanSnapshot,
  markerToken: string | null,
): boolean {
  if (moved === null) return false;
  if (!orphanEntriesReapable(moved.entries)) return false;
  if (moved.history !== original.history) return false;
  if (!orphanLockReapable(trashPath)) return false;
  if (moved.entries.join("\n") !== original.entries.join("\n")) return false;
  return markerToken === null || moved.marker === markerToken;
}

function tryReapOrphanRunDir(runDir: string): boolean {
  const snap1 = orphanSnapshot(runDir);
  if (snap1 === null) return false;
  if (!orphanEntriesReapable(snap1.entries)) return false;
  if (snap1.history) return false;
  if (!orphanLockReapable(runDir)) return false;
  const markerState = orphanMarkerTokenState(snap1);
  if (!markerState.ok) return false;
  const markerToken = markerState.markerToken;
  if (markerToken === null && !markerlessOrphanStillStable(runDir, snap1)) return false;
  const trashPath = `${runDir}.orphan-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(runDir, trashPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    fail("io", `cannot reap orphan run dir ${runDir}: ${errorMessage(error)}`);
  }
  orphanReapAfterRenameHookForTest?.(runDir, trashPath);
  const moved = orphanSnapshot(trashPath);
  if (movedOrphanMatches(trashPath, moved, snap1, markerToken)) {
    try {
      rmSync(trashPath, { recursive: true, force: true });
    } catch (error) {
      fail("io", `cannot remove reaped orphan run dir ${trashPath}: ${errorMessage(error)}`);
    }
    return true;
  }
  // Contents changed under us (a creator resumed): restore the pathname
  // when free. If a fresh dir already reoccupies it, NEVER recursively
  // delete the mismatched moved dir (#8): preserve it intact and fail
  // loudly with its path so an operator can reconcile the two trees.
  try {
    renameSync(trashPath, runDir);
  } catch (restoreError) {
    preserveMismatchedOrphanDir(runDir, trashPath, restoreError);
  }
  return false;
}

/**
 * Reap a proven mid-create orphan for a contained run dir (#308): returns
 * true iff an orphan (no `run.json`, initialization files only, no
 * published history — empty board, coordinator-only/absent members, #743 —
 * dead marker or empty marker-less dir aged + stable) was removed. Published
 * runs (incl. missing `run.json` with history, #573), live/malformed
 * markers, symlinks, and dirs holding unknown files return false untouched.
 * After a reap, `createRun` with the same id succeeds (no `already_exists`).
 */
export function reapOrphanRunDir(runDir: string, options?: StoreOptions): boolean {
  const dir = assertContainedRunDir(runDir, options);
  return tryReapOrphanRunDir(dir);
}

function createRunDirOnce(runDir: string): void {
  mkdirSync(runDir, { mode: DIR_MODE });
  chmodDirOwnerOnly(runDir);
}

function mkdirRunDir(runDir: string): void {
  try {
    createRunDirOnce(runDir);
  } catch (error) {
    if (error instanceof RunError) throw error;
    if (errorCode(error) !== "EEXIST") {
      fail("io", `cannot create run dir ${runDir}: ${errorMessage(error)}`);
    }
    // #308: a proven mid-create orphan does not brick the runId —
    // reap it and retry the mkdir once; anything else refuses as before.
    if (!tryReapOrphanRunDir(runDir)) refuseExistingRunDir(runDir);
    try {
      createRunDirOnce(runDir);
    } catch (retryError) {
      if (retryError instanceof RunError) throw retryError;
      if (errorCode(retryError) === "EEXIST") refuseExistingRunDir(runDir);
      fail("io", `cannot create run dir ${runDir}: ${errorMessage(retryError)}`);
    }
  }
}

interface CreateDirOwnership {
  dev: number;
  ino: number;
  markerToken: string | null;
  markerRemoved: boolean;
}

/**
 * #580: verify the run dir we just mkdir'd is still the fresh empty
 * directory we created (a paused creator resuming after its dir was reaped
 * and replaced by a published successor must fail closed, never write into
 * or delete the successor). Captures dev+ino ownership identity.
 */
function claimFreshRunDir(runDir: string): CreateDirOwnership {
  let stats;
  try {
    stats = lstatSync(runDir);
  } catch (error) {
    fail("io", `cannot inspect run dir ${runDir} after mkdir: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked run dir: ${runDir}`);
  if (!stats.isDirectory()) fail("containment", `run dir is not a directory: ${runDir}`);
  let entries: string[];
  try {
    entries = readdirSync(runDir);
  } catch (error) {
    fail("io", `cannot inspect run dir ${runDir} after mkdir: ${errorMessage(error)}`);
  }
  if (entries.length > 0) {
    fail("already_exists", `run dir ${runDir} was replaced by another creator during creation`);
  }
  return { dev: stats.dev, ino: stats.ino, markerToken: null, markerRemoved: false };
}

function runDirIdentityMatches(runDir: string, ownership: CreateDirOwnership): boolean {
  let stats;
  try {
    stats = lstatSync(runDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    fail("io", `cannot inspect run dir ${runDir}: ${errorMessage(error)}`);
  }
  return (
    !stats.isSymbolicLink() &&
    stats.isDirectory() &&
    stats.dev === ownership.dev &&
    stats.ino === ownership.ino
  );
}

/** #580: fail closed when the runDir dev+ino is no longer the one we created. */
function assertRunDirIdentity(
  runDir: string,
  ownership: CreateDirOwnership,
  stage: string,
): void {
  if (!runDirIdentityMatches(runDir, ownership)) {
    fail("already_exists", `run dir ${runDir} changed ownership ${stage} during creation`);
  }
}

/** #580 defense in depth: the create window must hold only our expected entries. */
function assertRunDirOnlyEntries(
  runDir: string,
  allowed: readonly string[],
  stage: string,
): void {
  let entries: string[];
  try {
    entries = readdirSync(runDir);
  } catch (error) {
    fail("io", `cannot inspect run dir ${runDir} ${stage}: ${errorMessage(error)}`);
  }
  for (const entry of entries) {
    if (!allowed.includes(entry)) {
      fail(
        "already_exists",
        `run dir ${runDir} contains foreign entry ${boundedEcho(entry)} ${stage} during creation`,
      );
    }
  }
}

/**
 * #580: remove ONLY the create-owner marker file when its content matches
 * our token (never a directory, never following a symlink). Used to clean
 * up a marker that raced into a successor's directory without touching
 * any of the successor's state.
 */
function removeOwnedMarkerIfToken(runDir: string, token: string): boolean {
  let dirStats;
  try {
    dirStats = lstatSync(runDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    fail("io", `cannot inspect run dir ${runDir}: ${errorMessage(error)}`);
  }
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return false;
  const markerPath = join(runDir, CREATE_OWNER_FILE);
  let markerStats;
  try {
    markerStats = lstatSync(markerPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    fail("io", `cannot inspect create-owner marker ${markerPath}: ${errorMessage(error)}`);
  }
  if (markerStats.isSymbolicLink() || !markerStats.isFile()) return false;
  let content: string;
  try {
    content = readTextNoFollow(markerPath);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return false;
    fail("io", `cannot read create-owner marker ${markerPath}: ${errorMessage(error)}`);
  }
  if (content !== token) return false;
  try {
    rmSync(markerPath, { force: true });
  } catch (error) {
    fail("io", `cannot remove create-owner marker ${markerPath}: ${errorMessage(error)}`);
  }
  return true;
}

/**
 * #580: re-verify dev+ino ownership, our create-owner marker token, and
 * that no run.json has appeared before publishing this creator's record.
 */
function assertRunDirOwnedForPublish(runDir: string, ownership: CreateDirOwnership): void {
  assertRunDirIdentity(runDir, ownership, "before publishing");
  const token = ownership.markerToken;
  if (token === null) fail("io", `create-owner marker missing during creation of ${runDir}`);
  let marker: string;
  try {
    marker = readTextNoFollow(join(runDir, CREATE_OWNER_FILE));
  } catch (error) {
    fail("io", `create-owner marker lost during creation of ${runDir}: ${errorMessage(error)}`);
  }
  if (marker !== token) {
    fail("already_exists", `create-owner marker changed during creation of ${runDir}`);
  }
  let published = false;
  try {
    lstatSync(join(runDir, "run.json"));
    published = true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      fail("io", `cannot inspect run.json during creation of ${runDir}: ${errorMessage(error)}`);
    }
  }
  if (published) {
    fail("already_exists", `run dir ${runDir} was published by another creator during creation`);
  }
}

/**
 * #580: failure cleanup removes the run dir only when dev+ino identity
 * matches our marker token (or pre-marker fresh state, or #743 marker
 * already removed before publish). If identity differs, remove only our
 * token-verified marker; never touch a foreign dir, run.json, or unknown entries.
 */
function createDirMarkerStillOurs(runDir: string, ownership: CreateDirOwnership): boolean {
  if (ownership.markerRemoved || ownership.markerToken === null) return true;
  try {
    return readTextNoFollow(join(runDir, CREATE_OWNER_FILE)) === ownership.markerToken;
  } catch {
    return false;
  }
}

function createDirOnlyOwnedEntries(entries: readonly string[], ownership: CreateDirOwnership): boolean {
  // Never delete a directory holding a published run.json or any
  // entry outside the create-time artifacts/tmp names (#580).
  const createArtifacts = new Set([CREATE_OWNER_FILE, "board.jsonl", "members.json"]);
  const hasForeignEntry = entries.some(
    (name) =>
      !createArtifacts.has(name) &&
      !/\.tmp-\d+-[0-9a-f]+$/.test(name),
  );
  if (hasForeignEntry || entries.includes("run.json")) return false;
  if (ownership.markerRemoved && entries.includes(CREATE_OWNER_FILE)) return false;
  return !(ownership.markerToken === null && !ownership.markerRemoved && entries.some((name) => name !== CREATE_OWNER_FILE));
}

function createDirContentsOurs(runDir: string, ownership: CreateDirOwnership): boolean {
  if (!createDirMarkerStillOurs(runDir, ownership)) return false;
  let entries: string[];
  try {
    entries = readdirSync(runDir);
  } catch {
    return false;
  }
  return createDirOnlyOwnedEntries(entries, ownership);
}

function removeOwnedCreateDir(
  runDir: string,
  ownership: CreateDirOwnership,
  originalError: unknown,
): boolean {
  if (runDirIdentityMatches(runDir, ownership) && createDirContentsOurs(runDir, ownership)) {
    try {
      rmSync(runDir, { recursive: true, force: true });
      return true;
    } catch (cleanupError) {
      fail(
        "io",
        `createRun failed (${errorMessage(originalError)}); cleanup of ${runDir} failed: ${errorMessage(cleanupError)}`,
      );
    }
  }
  if (ownership.markerToken !== null && !ownership.markerRemoved) {
    try { removeOwnedMarkerIfToken(runDir, ownership.markerToken); } catch (cleanupError) { if (!pathExistsLstat(join(runDir, "run.json"))) throw cleanupError; }
  }
  return false;
}

/**
 * Initialize the unpublished run dir: board + member registry only.
 * `run.json` is the publish marker and is written LAST by
 * {@link createRunInner} (#446) — after the HEAD pin survey — so a
 * SIGKILL anywhere during creation leaves a dir with no `run.json`,
 * which `listRunsDetailed` surfaces as a corrupt `not_found` entry
 * instead of a complete, healthy-looking orphan run. Creation is
 * exclusive (#580): existing successor board/members files fail closed
 * instead of being replaced. Failures propagate to `createRunAttempt`'s
 * ownership-guarded cleanup.
 */
function initializeRunDir(runDir: string, base: string, createdAt: string): void {
  assertInside(canonicalIfExists(join(base, "opencode", "teamwork")), canonicalIfExists(runDir), "runDir");
  // Initialize the board BEFORE publishing run.json (CodeRabbit #111): once
  // run.json exists the run is discoverable/loadable, and a concurrent
  // post must never be erased by creator board initialization.
  writeBytesAtomicExclusive(join(runDir, "board.jsonl"), Buffer.alloc(0));
  // Tier 3A: the fresh dir gets its member registry (main channel plus
  // the trusted coordinator record, so stall detection can see the
  // actual coordinator) before run.json publishes it; no board lock is
  // needed on a fresh dir.
  writeJsonAtomicExclusive(join(runDir, "members.json"), initialMembersFile(createdAt));
}

/**
 * Create a run under the store: writes `run.json`
 * (`{runId, projectDir, createdAt, goal?, headSha?, branch?, dirty?}` — the
 * pin fields come from the best-effort Tier 3B survey, taken BEFORE the
 * atomic publish so a killed create never leaves a healthy-looking
 * orphan, #446) and an empty `board.jsonl`. Refuses an existing run id
 * and any symlinked store component.
 */
export function createRun(projectDir: string, options?: CreateRunOptions): RunHandle {
  return withGitDeadline(() => createRunInner(projectDir, options));
}

/** Bounded generated-id attempts (#311): a collision retries with a fresh id. */
const GENERATED_RUN_ID_ATTEMPTS = 5;

function createRunInner(projectDir: string, options?: CreateRunOptions): RunHandle {
  const canonicalProject = canonicalProjectDir(projectDir);
  const projectDirFailure = runRecordPathStringFailure(canonicalProject, "projectDir");
  if (projectDirFailure !== null) fail("invalid_input", projectDirFailure);
  validateGoalOption(options);
  const createdAt = resolveCreatedAt(options);
  // #311: only GENERATED ids retry — an explicit caller-chosen runId that
  // collides must surface already_exists unchanged (never silently mint a
  // different run than the caller asked for). #1272: own property only.
  const attempts = ownCreateRunField(options, "runId") !== undefined ? 1 : GENERATED_RUN_ID_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const runId = resolveCreateRunId(options);
    try {
      return createRunAttempt(canonicalProject, runId, createdAt, options);
    } catch (error) {
      if (
        attempt + 1 < attempts &&
        error instanceof RunError &&
        error.code === "already_exists"
      ) {
        continue;
      }
      throw error;
    }
  }
  return fail("io", "createRun exhausted generated run id attempts");
}

function refuseDualKeyRunConflicts(
  canonicalProject: string,
  base: string,
  runDir: string,
  runId: string,
): void {
  // Dual-key existence (#183 stores): a runId already present under a
  // legacy key must refuse as already_exists instead of shadowing it with
  // a fresh write-key run — unless that dir is a proven mid-create
  // orphan (#308), which is reaped first. The write-key dir itself keeps
  // the mkdir EEXIST path below. Containment (#574): symlinked dual-key
  // store components are refused BEFORE any existence probe or orphan
  // reap follows them out of the store.
  for (const storeKey of projectStoreKeys(canonicalProject)) {
    const dualKeyDir = join(base, "opencode", "teamwork", storeKey, runId);
    if (dualKeyDir === runDir) continue;
    assertNoSymlinkComponents(base, dualKeyDir);
    if (pathExistsLstat(dualKeyDir) && !tryReapOrphanRunDir(dualKeyDir)) {
      refuseExistingRunDir(dualKeyDir);
    }
  }
}

function applyRunHeadSurvey(record: RunRecord, canonicalProject: string): void {
  // Tier 3B (#186): survey HEAD/branch/dirty BEFORE publishing run.json.
  // surveyRunHead itself swallows the not-a-repo case (returns null:
  // pin nothing) and the unborn-HEAD case (fields absent), so creation
  // in a plain temp dir never fails on git; a git status io failure
  // inside a real repo still fails creation and rolls back. The pin
  // fields ride along in the single atomic run.json publish below —
  // no second read-modify-write after the run is already discoverable.
  const survey = surveyRunHead(canonicalProject);
  if (survey === null) return;
  if (survey.headSha !== undefined) record.headSha = survey.headSha;
  if (survey.branch !== undefined) record.branch = survey.branch;
  if (survey.dirty !== undefined) record.dirty = survey.dirty;
}

function failCreatedRunAttempt(
  runDir: string,
  ownership: CreateDirOwnership | null,
  error: unknown,
): never {
  const removed = ownership !== null && removeOwnedCreateDir(runDir, ownership, error);
  // #758: rolled-back intermediate artifact fsync errors no longer claim
  // published=true; cleanup failures from removeOwnedCreateDir throw above.
  if (error instanceof RunError) throw error.published && (removed || !pathExistsLstat(join(runDir, "run.json"))) ? new RunError(error.code, error.message, false) : error;
  return fail("io", `cannot initialize run ${runDir}: ${errorMessage(error)}`);
}

function createRunAttempt(
  canonicalProject: string,
  runId: string,
  createdAt: string,
  options?: CreateRunOptions,
): RunHandle {
  const base = canonicalIfExists(xdgDataHome(options));
  const key = projectKeyForProjectDir(canonicalProject);
  const projectStore = join(base, "opencode", "teamwork", key);
  const runDir = join(projectStore, runId);
  assertInside(base, runDir, "runDir");
  ensureDirectoryWithin(base, projectStore);
  refuseDualKeyRunConflicts(canonicalProject, base, runDir, runId);

  const record = makeRunRecord(runId, canonicalProject, createdAt, options);
  // #229: if creation fails after *we* created the run dir, remove that dir
  // and rethrow the original error, so a caught failure never strands an
  // orphan consuming the runId. A pre-existing dir (mkdir EEXIST) is never
  // touched: it was not created by us. (A SIGKILL cannot run cleanup at
  // all; #446: run.json publishes LAST, after the pin survey, so a killed
  // create leaves an unpublished dir that surfaces as a corrupt
  // `not_found` entry via listRunsDetailed — never a healthy run. Such
  // orphans carry the create-owner marker (#308) and are reaped by
  // reapOrphanRunDir / a later createRun once proven dead; until then
  // they surface as corrupt entries via listRunsDetailed.)
  let ownership: CreateDirOwnership | null = null;
  try {
    mkdirRunDir(runDir);
    // #580: a creator paused inside/after mkdir may resume after its dir
    // was reaped and replaced by a published successor. Claim ownership
    // only when the dir is still fresh+empty; non-empty fails closed
    // before any marker/init write and before cleanup ownership exists.
    ownership = claimFreshRunDir(runDir);
    // #580: re-verify ownership immediately before writing the marker and
    // again before initializing artifacts; a paused creator resuming into
    // a successor's dir fails closed and cleanup removes only a
    // token-verified marker if one raced into the foreign dir.
    assertRunDirIdentity(runDir, ownership, "before writing create-owner marker");
    assertRunDirOnlyEntries(runDir, [], "before writing create-owner marker");
    // #308+#446+#743 combined: owner marker first (orphan reaping evidence),
    // board/members init WITHOUT run.json, survey, remove verified marker,
    // then atomic publish last (never a dead marker on a published run).
    ownership.markerToken = writeCreateOwnerMarker(runDir);
    assertRunDirIdentity(runDir, ownership, "before initializing run dir");
    assertRunDirOnlyEntries(
      runDir,
      [CREATE_OWNER_FILE],
      "before initializing run dir",
    );
    initializeRunDir(runDir, base, record.createdAt);
    applyRunHeadSurvey(record, canonicalProject);
    // #580: re-verify dev+ino ownership/marker token/no published run.json.
    assertRunDirOwnedForPublish(runDir, ownership);
    const markerToken = ownership.markerToken;
    // #743/#1114: keep the verified marker until the hard link publishes
    // run.json, then remove it before the publish fsync (SIGKILL before the
    // link leaves the dead marker behind; a published run has no marker).
    writeJsonAtomicExclusive(join(runDir, "run.json"), record, () => removePublishMarkerAndOwn(runDir, markerToken, ownership));
  } catch (error) {
    return failCreatedRunAttempt(runDir, ownership, error);
  }

  return { ...record, runDir };
}

/** Load and validate `run.json` from an existing contained run dir. */
export function loadRun(runDir: string, options?: StoreOptions): RunHandle {
  const dir = assertContainedRunDir(runDir, options);
  const record = parseRunRecord(readJsonFile(join(dir, "run.json")), dir);
  return Object.assign(Object.create(null) as object, record, { runDir: dir }) as RunHandle;
}

const GIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

/**
 * True when `dir` is a bare repository (#338): `git status` cannot run
 * there ("must be run in a work tree"), but HEAD/branch survey and
 * worktree/clone sources are valid from a bare root. Probe failures
 * fail closed with the caller's action context.
 */
function isBareRepository(dir: string, action: string): boolean {
  const result = runGit(["-C", dir, "rev-parse", "--is-bare-repository"]);
  if (!gitOk(result)) return failGitIo(action, result);
  return isBareRepositoryVerdict(dir, action, gitFirstLine(result) === "true");
}

/**
 * Survey HEAD/branch/dirty in `projectDir` via git argv (#186). Returns
 * `null` only for a genuine non-repo / missing dir: the caller treats
 * that as "pin nothing". A broken git probe throws `io` from
 * `gitCommonDirFor` (#392) — never a silent unpin. Inside a repo, an
 * unborn HEAD (`rev-parse HEAD` failing) and a detached HEAD (empty
 * `branch --show-current`) simply leave those fields absent; a failing
 * `status --porcelain` is an io error (fail-closed), as is any spawn
 * error/timeout/signal on any survey leg. Bare repos (#338) skip the
 * status leg (no work tree exists to survey) and pin `dirty: false`.
 */
/** Survey under the shared overall git deadline (#432). */
function surveyRunHead(projectDir: string): RunHeadPin | null {
  return withGitDeadline(() => surveyRunHeadInner(projectDir));
}

function surveyRunHeadInner(projectDir: string): RunHeadPin | null {
  const target = resolve(projectDir);
  if (gitCommonDirFor(target) === null) return null;
  const pin: RunHeadPin = {};
  const head = runGit(["-C", target, "rev-parse", "HEAD"]);
  if (head.spawnErrorCode !== undefined || head.signal !== null) {
    fail("io", `git rev-parse HEAD failed in ${boundedEcho(target)}: ${boundedEcho(head.stderr.trim())}`);
  }
  if (head.status === 0) {
    const sha = gitFirstLine(head).toLowerCase();
    if (GIT_SHA_PATTERN.test(sha)) pin.headSha = sha;
  }
  const branchResult = runGit(["-C", target, "branch", "--show-current"]);
  if (branchResult.spawnErrorCode !== undefined || branchResult.signal !== null) {
    fail("io", `git branch --show-current failed in ${boundedEcho(target)}: ${boundedEcho(branchResult.stderr.trim())}`);
  }
  if (branchResult.status === 0) {
    const branch = gitFirstLine(branchResult);
    if (branch !== "") pin.branch = branch;
  }
  if (isBareRepository(target, `git rev-parse --is-bare-repository failed in ${boundedEcho(target)}`)) {
    pin.dirty = false;
    return pin;
  }
  const statusResult = runGit(worktreeStatusArgs(target, false));
  if (statusResult.spawnErrorCode !== undefined || statusResult.signal !== null || statusResult.status !== 0) {
    fail(
      "io",
      `git status --porcelain failed in ${boundedEcho(target)} (exit ${statusResult.status ?? "unknown"}${statusResult.spawnErrorCode !== undefined ? ", " + statusResult.spawnErrorCode : ""}): ${boundedEcho(statusResult.stderr.trim())}`,
    );
  }
  pin.dirty = statusResult.stdout.trim() !== "";
  return pin;
}

/**
 * Locked `run.json` read-modify-write under the board lock (Tier 3A
 * pattern): the mutator sees the parsed record and returns its
 * replacement; the write is atomic and ownership re-verified first.
 */
function mutateRunRecord(dir: string, mutator: (record: RunRecord) => RunRecord): RunRecord {
  const boardPath = join(dir, "board.jsonl");
  const lockPath = `${boardPath}.lock`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    const current = parseRunRecord(readJsonFile(join(dir, "run.json")), dir);
    const updated = mutator(current);
    assertBoardLockOwned(lock, lockPath);
    writeJsonAtomic(join(dir, "run.json"), updated);
    return updated;
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

/**
 * Pin the run's HEAD/branch/dirty into `run.json` (#186, Tier 3B): surveys
 * the run record's `projectDir` with git argv and persists the result
 * atomically under the board lock. A non-repo project returns `{}` and
 * writes nothing (fields stay absent); an unborn HEAD leaves `headSha`
 * absent while branch/dirty still pin. Read the pin back via
 * {@link loadRun}.
 */
export function pinRunHead(runDir: string, options?: StoreOptions): RunHeadPin {
  const dir = assertContainedRunDir(runDir, options);
  const handle = loadRun(dir, options);
  const survey = surveyRunHead(handle.projectDir);
  if (survey === null) return {};
  if (survey.branch !== undefined) {
    const branchFailure = runRecordPathStringFailure(survey.branch, "branch");
    if (branchFailure !== null) fail("invalid_input", branchFailure);
  }
  mutateRunRecord(dir, (record) => {
    const updated: RunRecord = { ...record };
    if (survey.headSha !== undefined) updated.headSha = survey.headSha;
    else delete updated.headSha;
    if (survey.branch !== undefined) updated.branch = survey.branch;
    else delete updated.branch;
    if (survey.dirty !== undefined) updated.dirty = survey.dirty;
    else delete updated.dirty;
    return updated;
  });
  return survey;
}

/**
 * A store entry that looks like a run (valid runId name) but whose
 * `run.json` cannot be loaded (#154): `code` is the `RunError` code and
 * `error` its message. Symlinked entries are reported with code `symlink`
 * and are never followed.
 */
export interface CorruptRun {
  runDir: string;
  runId: string;
  code: string;
  error: string;
}

export interface RunListing {
  runs: RunHandle[];
  corrupt: CorruptRun[];
}

/**
 * #578: sweep crash-leftover `<runId>.orphan-<pid>-<12hex>` rename-aside
 * trash dirs in a project store. Only dead-owner (ESRCH) or own-pid trash
 * is removed; live other-pid trash is skipped so a concurrent reaper is
 * never disturbed. Symlinked/non-directory/unreadable entries are never
 * followed or deleted (corrupt entries instead). #8: a sibling `.preserve`
 * marker means operator evidence — never swept; probe io errors stay corrupt.
 */
function sweepOrphanTrashDir(projectStore: string, name: string): CorruptRun | null {
  const match = ORPHAN_TRASH_NAME_PATTERN.exec(name);
  if (match === null) return null;
  const baseRunId = match[1];
  const pidText = match[2];
  if (baseRunId === undefined || !isValidRunId(baseRunId) || pidText === undefined) return null;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid !== process.pid && !isPidProvenDead(pid)) return null;
  const trashPath = join(projectStore, name);
  const preserved = orphanTrashPreserveCheck(trashPath, baseRunId);
  if (preserved !== null) return preserved === "skip" ? null : preserved;
  let stats;
  try {
    stats = lstatSync(trashPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
    return {
      runDir: trashPath,
      runId: baseRunId,
      code: "io",
      error: `cannot inspect orphan trash entry ${trashPath}: ${errorMessage(error)}`,
    };
  }
  if (stats.isSymbolicLink()) {
    return {
      runDir: trashPath,
      runId: baseRunId,
      code: "symlink",
      error: `refusing symlinked orphan trash entry: ${trashPath}`,
    };
  }
  if (!stats.isDirectory()) {
    return {
      runDir: trashPath,
      runId: baseRunId,
      code: "invalid_trash",
      error: `orphan trash entry is not a directory: ${trashPath}`,
    };
  }
  try {
    rmSync(trashPath, { recursive: true, force: true });
  } catch (error) {
    return {
      runDir: trashPath,
      runId: baseRunId,
      code: "io",
      error: `cannot remove orphan trash entry ${trashPath}: ${errorMessage(error)}`,
    };
  }
  return null;
}

/**
 * All runs for a project plus the corrupt entries among them (#154),
 * runs sorted by `createdAt` then `runId` (same as {@link listRuns}),
 * corrupt entries sorted by `runId`. A run whose `run.json` is missing or
 * invalid (`not_found`/`invalid_json`/invalid-record) becomes a
 * {@link CorruptRun} entry instead of being silently dropped; a symlinked
 * entry with a valid runId name becomes `{ code: "symlink" }` and is never
 * followed. Per-entry `loadRun` failures of any `RunError` code (including
 * a symlinked `run.json` file, refused as `symlink`) are likewise isolated
 * as corrupt entries — one bad entry must never hide the valid runs
 * (#172). A missing project store yields empty lists; a symlinked project
 * store dir is refused.
 */
export function listRunsDetailed(projectDir: string, options?: StoreOptions): RunListing {
  // #599: the whole listing (including project-key git common-dir probes)
  // shares the #432 overall git deadline so repeated probes cannot stack
  // unbounded per-call budgets.
  return withGitDeadline(() => listRunsDetailedInner(projectDir, options));
}

interface RunStoreEntry {
  name: string;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

function corruptRunEntry(runDir: string, runId: string, code: string, error: string): CorruptRun {
  return { runDir, runId, code, error };
}

function storeKeysForRunRecord(
  cache: Map<string, string[] | null>,
  recordProjectDir: string,
): string[] | null {
  const cached = cache.get(recordProjectDir);
  if (cached !== undefined) return cached;
  const computed = recordProjectStoreKeys(recordProjectDir);
  cache.set(recordProjectDir, computed);
  return computed;
}

function loadListedRunEntry(
  candidate: string,
  runId: string,
  key: string,
  storeKeysForRecord: (recordProjectDir: string) => string[] | null,
  options?: StoreOptions,
): RunHandle | CorruptRun {
  try {
    const handle = loadRun(candidate, options);
    const recordKeys = storeKeysForRecord(handle.projectDir);
    if (recordKeys !== null && !recordKeys.includes(key)) {
      return corruptRunEntry(
        candidate,
        runId,
        "project_mismatch",
        `run record projectDir does not match its store key (${boundedEcho(candidate)})`,
      );
    }
    return handle;
  } catch (error) {
    // Per-entry isolation (#172): any RunError loading this one run
    // (invalid_json, not_found, symlink run.json, containment, io)
    // becomes a corrupt entry; only unexpected non-RunError throws escape.
    if (error instanceof RunError) {
      return corruptRunEntry(candidate, runId, error.code, error.message);
    }
    throw error;
  }
}

interface RunStoreEntryContext {
  projectStore: string;
  storeIndex: number;
  key: string;
  seenRunIds: Set<string>;
  storeKeysForRecord: (recordProjectDir: string) => string[] | null;
  runs: RunHandle[];
  corrupt: CorruptRun[];
  options: StoreOptions | undefined;
}

function handleRunStoreEntry(entry: RunStoreEntry, context: RunStoreEntryContext): void {
  const {
    projectStore,
    storeIndex,
    key,
    seenRunIds,
    storeKeysForRecord,
    runs,
    corrupt,
    options,
  } = context;
  const trashIssue = sweepOrphanTrashDir(projectStore, entry.name);
  if (trashIssue !== null) {
    corrupt.push(trashIssue);
    return;
  }
  if (!isValidRunId(entry.name)) return;
  const candidate = join(projectStore, entry.name);
  if (storeIndex > 0 && seenRunIds.has(entry.name)) {
    corrupt.push(
      corruptRunEntry(
        candidate,
        entry.name,
        "duplicate_store",
        `duplicate runId in legacy store (${boundedEcho(candidate)}); write-key entry wins`,
      ),
    );
    return;
  }
  if (entry.isSymbolicLink()) {
    seenRunIds.add(entry.name);
    corrupt.push(corruptRunEntry(candidate, entry.name, "symlink", `refusing symlinked run entry: ${candidate}`));
    return;
  }
  // #746: a stray non-directory entry (e.g. regular file) is corrupt
  // state in its own right and must surface as such; it must NOT enter
  // seenRunIds, or it would falsely mark a valid legacy run with the
  // same runId as duplicate_store and silently hide it.
  if (!entry.isDirectory()) {
    corrupt.push(
      corruptRunEntry(candidate, entry.name, "invalid_input", `run entry is not a directory: ${candidate}`),
    );
    return;
  }
  seenRunIds.add(entry.name);
  const loaded = loadListedRunEntry(candidate, entry.name, key, storeKeysForRecord, options);
  if ("code" in loaded) {
    corrupt.push(loaded);
    return;
  }
  runs.push(loaded);
}

function listRunsDetailedInner(projectDir: string, options?: StoreOptions): RunListing {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_project_dir", "projectDir must be a non-empty string");
  }
  const canonicalProject = canonicalIfExists(resolve(projectDir));
  const base = canonicalIfExists(xdgDataHome(options));
  // Dual-read (#183, widened #310, linked worktrees #750): enumerate the
  // wide write-key store first, then the legacy v2/v1 stores (identical
  // keys enumerated once). Collision rule (deterministic): when the same
  // runId exists in several stores, the write-key entry wins and later
  // copies surface as corrupt entries with code "duplicate_store" — never
  // silently dropped, never double-listed as a run. A valid-runId
  // non-directory entry surfaces corrupt (invalid_input) without entering
  // the seen set, so it cannot hide a valid legacy run (#746). A loaded
  // record whose projectDir does not key back to its store segment
  // surfaces as "project_mismatch" (#310).
  const keys = projectStoreKeys(canonicalProject);
  const runs: RunHandle[] = [];
  const corrupt: CorruptRun[] = [];
  const seenRunIds = new Set<string>();
  // #310 defense in depth: a loaded record whose `projectDir` does not key
  // back to the store segment it was found under is a foreign/planted run
  // sharing this store — surface it as corrupt instead of listing it as
  // this project's. Key computation for the record's project is cached;
  // a record project whose git probe now fails (broken repo) or that no
  // longer exists (removed linked checkout, #9) skips the check (null)
  // rather than hiding an otherwise-loadable run.
  // #599: seed the cache with the canonical project's keys so a normal run
  // (record projectDir === canonical project) needs no second git probe.
  const recordKeyCache = new Map<string, string[] | null>([[canonicalProject, keys]]);
  const storeKeysForRecord = (recordProjectDir: string): string[] | null =>
    storeKeysForRunRecord(recordKeyCache, recordProjectDir);
  for (let storeIndex = 0; storeIndex < keys.length; storeIndex += 1) {
    const key = keys[storeIndex] as string;
    const projectStore = join(base, "opencode", "teamwork", key);
    assertNoSymlinkComponents(base, projectStore);
    let entries;
    try {
      entries = readdirSync(projectStore, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      fail("io", `cannot list runs in ${projectStore}: ${errorMessage(error)}`);
    }
    const entryContext: RunStoreEntryContext = {
      projectStore,
      storeIndex,
      key,
      seenRunIds,
      storeKeysForRecord,
      runs,
      corrupt,
      options,
    };
    for (const entry of entries) {
      handleRunStoreEntry(entry, entryContext);
    }
  }
  runs.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
    return 0;
  });
  corrupt.sort((a, b) => compareCodeUnits(a.runId, b.runId));
  return { runs, corrupt };
}

/**
 * All runs for a project, sorted by `createdAt` then `runId`. Symlinked
 * entries and non-run entries are skipped without following links; a missing
 * project store yields `[]`. A symlinked project store dir is refused.
 * Runs with a missing/invalid `run.json` are silently dropped here; callers
 * needing corrupt-run visibility must use {@link listRunsDetailed}.
 */
export function listRuns(projectDir: string, options?: StoreOptions): RunHandle[] {
  return listRunsDetailed(projectDir, options).runs;
}

// ---------------------------------------------------------------------------
// Board: append/read, doorbell wake rule, done posts (§4.1)
// ---------------------------------------------------------------------------

export type BoardMessageKind = "message" | "done";

export interface BoardMessage {
  seq: number;
  from: string;
  text: string;
  mentions: string[];
  /** Home channel this post belongs to (default `"main"`; legacy lines parse as `"main"`). */
  channel: string;
  /** `@#channel` targets addressed in the text / explicit routing (member mentions excluded). */
  channels: string[];
  kind: BoardMessageKind;
}

export interface BoardMessageInput {
  from: string;
  text: string;
  mentions?: readonly string[];
  /** Home channel for this post (default `"main"`); validated as a channel name on write. */
  channel?: string;
  kind?: BoardMessageKind;
  /**
   * Internal/plugin use (#1348): stopped member names whose direct mentions
   * are permitted on this write (for auto-resume). Stopped members only;
   * unknown/killed/error mentions still fail closed. Never persisted.
   */
  allowInactiveMentions?: readonly string[];
}

/**
 * Interim wake options (Tier 3A's member registry will own subscriptions):
 * `mentionsOnly` defaults to `true` (only @mentions/@all/@#channel wake);
 * `subscribedChannels` defaults to `["main"]`.
 */
export interface WakesMemberOptions {
  mentionsOnly?: boolean;
  subscribedChannels?: readonly string[];
  /** Standing-role all-channel view (#587): @#channel wakes on any active channel. */
  allChannels?: boolean;
  /** Registry channel records (#587/#634) for addressed-channel existence/archive checks. */
  channels?: readonly { name: string; archived?: boolean }[];
}

// New member names are short lowercase agy 1.6.3 names (#251/#633): a leading
// lowercase letter or digit, then lowercase letters/digits/hyphens/underscores,
// at most 24 chars total. Channel names start with a lowercase letter and use
// only lowercase letters/digits/hyphens, at most 24 chars total.
// Enforced on NEW validated inputs (write path) via requireMemberName; the
// read/parse path is legacy-tolerant (see parseBoardMessage) and wake
// comparisons normalize case/@ instead of re-validating stored names.
export const MEMBER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

function normalizeMemberName(raw: string): string {
  // #382: strip ALL leading `@` (not one) so `@@alice` normalizes to
  // `alice` identically at every layer — write path, stored-mention
  // parse, and wakesMember candidates — matching normalizeWakeIdentity.
  return raw.trim().replace(/^@+/, "");
}

/**
 * Lenient identity normalization for wake comparisons (member lookup and
 * author compare): trim, strip ALL leading `@`, lowercase. This is a
 * comparison key, not a new-name registration, so legacy uppercase stored
 * authors (`Alice`, `@alice`, ` alice `) compare equal to member `alice`
 * (#241) instead of bypassing own-post exclusion or bricking the read path.
 */
function normalizeWakeIdentity(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

/**
 * Wake-target validation: an empty/blank member fails `invalid_input`
 * (never a silent wake-on-everything, #155 class); any other string is a
 * normalized comparison key (see normalizeWakeIdentity).
 */
function requireWakeMember(raw: unknown): string {
  if (typeof raw !== "string") fail("invalid_input", "member must be a non-empty string");
  const target = normalizeWakeIdentity(raw);
  if (target === "") fail("invalid_input", "member must be a non-empty string");
  return target;
}

function requireMemberName(raw: unknown, what: string): string {
  if (typeof raw !== "string") fail("invalid_board_message", `${what} must be a string`);
  const name = normalizeMemberName(raw);
  if (!MEMBER_PATTERN.test(name)) {
    fail("invalid_board_message", `${what} is not a valid member name: ${boundedEcho(raw)}`);
  }
  return name;
}

/** Channel-name validation for NEW writes (invalid names fail `invalid_board_message`). */
function requireChannelName(raw: unknown, what: string): string {
  if (typeof raw !== "string") fail("invalid_board_message", `${what} must be a string`);
  const name = raw.trim().replace(/^@#/, "");
  if (!CHANNEL_PATTERN.test(name)) {
    fail("invalid_board_message", `${what} is not a valid channel name: ${boundedEcho(raw)}`);
  }
  return name;
}

/** Comparison form for a channel name (stored/subscribed values): trim, strip `@+#`/`@`/`#`, lowercase. */
function normalizeChannelForCompare(raw: string): string {
  return raw.trim().replace(/^@+#/, "").replace(/^[@#]/, "").toLowerCase();
}

/** Strip JSONC comments/trailing commas (#1169); strings preserved. */
export function stripJsoncSyntax(text: string): string {
  const input = (text.codePointAt(0) ?? Number.NaN) === 0xfeff ? text.slice(1) : text;
  const noComments = input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (t) => (t.startsWith('"') ? t : " "));
  return noComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (t) => (t.startsWith('"') ? t : ""));
}

const CODE_FENCE_LINE = /^[ \t>]*(`{3,}(?=[^`]*$)|~{3,})/;
/** A fence at the end of a line of text, as in `@name ```ts`. */
const CODE_FENCE_AFTER_TEXT = /^(.*\s)(`{3,})[^\s`]*[ \t]*$/;

/**
 * Closed fenced code blocks: how much of each of their lines is still text.
 * An unclosed fence is plain text, so a forgotten one hides nobody's name.
 * One inside a `> ` quote ends with the quote, closed or not.
 */
function fencedCodeLines(lines: readonly string[]): Map<number, number> {
  const fenced = new Map<number, number>();
  let open: { fence: string; line: number; textLength: number; quoted: boolean } | null = null;
  const close = (from: { line: number; textLength: number }, last: number): void => {
    for (let at = from.line; at <= last; at += 1) fenced.set(at, at === from.line ? from.textLength : 0);
  };
  for (const [index, line] of lines.entries()) {
    const quoted = /^[ \t]*>/.test(line);
    if (open?.quoted === true && !quoted) {
      close(open, index - 1);
      open = null;
    }
    if (open === null) {
      const afterText = CODE_FENCE_AFTER_TEXT.exec(line);
      const fence = CODE_FENCE_LINE.exec(line)?.[1];
      if (fence !== undefined) open = { fence, line: index, textLength: 0, quoted };
      else if (afterText !== null) open = { fence: afterText[2] ?? "", line: index, textLength: afterText[1]?.length ?? 0, quoted };
      continue;
    }
    if (quoted !== open.quoted) continue;
    const text = line.replace(/^[ \t>]*/, "").trimEnd();
    if (text.length < open.fence.length || text !== open.fence.charAt(0).repeat(text.length)) continue;
    close(open, index);
    open = null;
  }
  return fenced;
}

/** The line with each `code span` blanked; a span ends at a backtick run as long as the one that opened it. */
function withoutCodeSpans(line: string): string {
  const runs = [...line.matchAll(/`+/g)];
  let out = "";
  let from = 0;
  let index = 0;
  while (index < runs.length) {
    const open = runs[index];
    if (open === undefined) break;
    let closeIndex = index + 1;
    while (closeIndex < runs.length && runs[closeIndex]?.[0].length !== open[0].length) closeIndex += 1;
    const close = runs[closeIndex];
    if (close === undefined) {
      index += 1;
      continue;
    }
    out += `${line.slice(from, open.index)} `;
    from = close.index + close[0].length;
    index = closeIndex + 1;
  }
  return out + line.slice(from);
}

/** The text a reader takes as said, without quoted code: names in a pasted example or log address nobody. */
export function withoutQuotedCode(text: string): string {
  if (!/[`~]/.test(text)) return text;
  const lines = text.split("\n");
  const fenced = fencedCodeLines(lines);
  return lines.map((line, index) => withoutCodeSpans(line.slice(0, fenced.get(index)))).join("\n");
}

/**
 * Member `@mentions` found in free text, normalized lowercase, de-duplicated
 * in first-seen order; `@all` is preserved as `"all"`. `@#channel` targets
 * are NOT member mentions (see {@link channelsFromText}).
 *
 * #382 boundary rule (§4.1 doorbell = standalone `@name` tokens only): the
 * `@` run must not be preceded by an email-local-part character
 * (`[A-Za-z0-9._%+\-@]`) and the token must not be followed by `.`+letter
 * (domain-shaped). `user@alice.com`, `user@example.com`, and `@alice.com`
 * therefore produce NO mention (previously they false-woke `alice` /
 * `example`), while `@@alice` still parses as `alice` (all leading `@`
 * stripped, one normalization at every layer; trailing hyphens too (#656:
 * `@alice-` → `alice`, so a persisted mention is always addressable and a
 * literal `alice-` member is still prefix-reached). Only tokens matching
 * {@link MEMBER_PATTERN} survive — the same filter the write path applies in `collectMentionsAndChannels` — so agy-valid handles wake, overlong never do.
 */
export function mentionsFromText(text: string): string[] {
  const out: string[] = [];
  for (const match of withoutQuotedCode(text).matchAll(/(?:^|[^\p{L}\p{Decimal_Number}._%+\-@])@+([\p{L}\p{Decimal_Number}][\p{L}\p{Decimal_Number}_-]*)(?![\p{L}\p{Decimal_Number}_-])(?!\.\p{L})/gu)) {
    const name = match[1];
    if (name === undefined) continue;
    const normalized = trimHyphensEnd(name.toLowerCase()); // #656: @alice- → alice
    if (!MEMBER_PATTERN.test(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * The text without its `@all` mentions, by the same rule as {@link mentionsFromText}.
 * Only the `@` goes: the word stays, so that `@all-@bob` does not turn into a mention of bob.
 */
export function withoutAllMentions(text: string): string {
  return text.replace(
    /(^|[^\p{L}\p{Decimal_Number}._%+\-@])@+(all-*)(?![\p{L}\p{Decimal_Number}_-])(?!\.\p{L})/giu,
    "$1$2",
  );
}

/** The post that wakes `member`: the text itself when it already mentions them, else with `@member` in front. */
export function doorbellText(member: string, text: string | undefined): string {
  if (text === undefined) return `@${member} wake`;
  const wanted = trimHyphensEnd(member.toLowerCase());
  return mentionsFromText(text).includes(wanted) ? text : `@${member} ${text}`;
}

/** Channels a post addresses. `@#all` and `@#here` are not channels, so they do not count. */
export function addressedChannels(text: string): string[] {
  return channelsFromText(text).filter((channel) => channel !== "all" && channel !== "here");
}

/**
 * `@#channel` targets found in free text, normalized lowercase,
 * de-duplicated in first-seen order. Member `@mentions` are excluded.
 * Same standalone-token boundary as {@link mentionsFromText} (#382), and
 * only {@link CHANNEL_PATTERN} tokens survive.
 */
export function channelsFromText(text: string): string[] {
  const out: string[] = [];
  for (const match of withoutQuotedCode(text).matchAll(/(?:^|[^\p{L}\p{Decimal_Number}._%+\-@])@+#([\p{L}\p{Decimal_Number}][\p{L}\p{Decimal_Number}_-]*)(?![\p{L}\p{Decimal_Number}_-])(?!\.\p{L})/gu)) {
    const name = match[1];
    if (name === undefined) continue;
    const normalized = name.toLowerCase();
    if (!CHANNEL_PATTERN.test(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function parseBoardLine(line: string, index: number, boardPath: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    // No parser detail (#174): V8 JSON errors quote input snippets.
    return fail("invalid_board_message", `invalid JSON on board line ${index + 1} of ${boardPath}`);
  }
}

function boardLineRecord(raw: unknown, index: number, boardPath: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} is not an object`);
  }
  return raw as Record<string, unknown>;
}

function parseBoardMentions(
  record: Record<string, unknown>,
  text: string,
  index: number,
  boardPath: string,
): { mentions: string[]; routedChannels: string[] } {
  // Legacy tolerance on the read path (#251/#241): stored `from` is preserved
  // verbatim (uppercase/`@`-prefixed authors still parse; wake comparisons
  // normalize), and stored channel values are accepted as-is without the
  // write-path CHANNEL_PATTERN check — only their type is structural.
  // Missing fields derive from the text: mentions via mentionsFromText and
  // channels via channelsFromText (agy-shaped lines carry neither). Stored
  // mentions are kept but normalized to lowercase/de-duplicated at parse so
  // legacy uppercase mentions compare case-insensitively, and stored
  // `@#channel` mention entries route into `channels`, not member mentions.
  const rawMentions = ownField(record, "mentions") ?? mentionsFromText(text);
  if (!Array.isArray(rawMentions) || rawMentions.some((mention) => typeof mention !== "string")) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has invalid mentions`);
  }
  const mentions: string[] = [];
  const routedChannels: string[] = [];
  for (const mention of rawMentions as string[]) {
    const trimmed = mention.trim();
    if (/^@+#/.test(trimmed)) {
      const channel = normalizeChannelForCompare(trimmed);
      if (channel !== "" && !routedChannels.includes(channel)) routedChannels.push(channel);
      continue;
    }
    const normalized = trimHyphensEnd(normalizeMemberName(mention).toLowerCase()); // #656
    if (normalized !== "" && !mentions.includes(normalized)) mentions.push(normalized);
  }
  return { mentions, routedChannels };
}

function parseBoardChannels(
  record: Record<string, unknown>,
  text: string,
  routedChannels: readonly string[],
  index: number,
  boardPath: string,
): string[] {
  const rawChannels = ownField(record, "channels");
  let channels: string[];
  if (rawChannels === undefined || rawChannels === null) {
    channels = channelsFromText(text);
  } else {
    if (!Array.isArray(rawChannels) || rawChannels.some((channel) => typeof channel !== "string")) {
      fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has invalid channels`);
    }
    channels = [];
    for (const channel of rawChannels as string[]) {
      const normalized = normalizeChannelForCompare(channel);
      if (normalized !== "" && !channels.includes(normalized)) channels.push(normalized);
    }
  }
  for (const channel of routedChannels) {
    if (!channels.includes(channel)) channels.push(channel);
  }
  return channels;
}

function parseBoardHomeChannel(record: Record<string, unknown>, index: number, boardPath: string): string {
  const rawChannel = ownField(record, "channel");
  if (rawChannel === undefined || rawChannel === null) return "main";
  if (typeof rawChannel === "string" && rawChannel.trim() !== "") return rawChannel;
  return fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has an invalid channel`);
}

function parseBoardKind(record: Record<string, unknown>, index: number, boardPath: string): BoardMessageKind {
  const rawKind = ownField(record, "kind") ?? "message";
  const kind = rawKind === "brief" ? "message" : rawKind;
  if (kind !== "message" && kind !== "done") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has an invalid kind`);
  }
  return kind;
}

function parseBoardMessage(
  record: Record<string, unknown>,
  index: number,
  boardPath: string,
  previousSeq: number,
): BoardMessage {
  const seq = ownField(record, "seq");
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= previousSeq) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has a non-increasing or unsafe seq`);
  }
  // Genuine agy 1.6.1 boards (#249) name the author `agent`, not `from`,
  // and carry `kind: "brief"` briefs plus `time`/`request_id` fields this
  // port does not model (extra fields are ignored). Accept `agent` as an
  // alias for `from`, map `brief` to `message`, and derive mentions from
  // the text when the line carries none.
  const from = ownField(record, "from") ?? ownField(record, "agent");
  if (typeof from !== "string" || from.trim() === "") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has no author`);
  }
  const text = ownField(record, "text");
  if (typeof text !== "string") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has no text`);
  }
  const { mentions, routedChannels } = parseBoardMentions(record, text, index, boardPath);
  const channels = parseBoardChannels(record, text, routedChannels, index, boardPath);
  const channel = parseBoardHomeChannel(record, index, boardPath);
  const kind = parseBoardKind(record, index, boardPath);
  return {
    seq,
    from,
    text,
    mentions,
    channel,
    channels,
    kind,
  };
}

const isBlankBoardLine = (line: string): boolean => /^[ \t\r]*$/.test(line); // #755: JSON whitespace only (NBSP/U+2028/U+FEFF stay torn-tail)
function parseBoardContent(content: string, boardPath: string): BoardMessage[] {
  const messages: BoardMessage[] = [];
  let previousSeq = 0;
  const lines = content.split("\n");
  // #226/#228: an unlocked reader can observe a partially written append.
  // Ignore ONLY an invalid unterminated final line (the torn tail); any
  // newline-terminated invalid line still fails closed exactly as before.
  // #313: that tolerance needs at least one valid message before the tail —
  // a garbage-only unterminated board is corruption, not a healthy empty
  // board, and read-only observers (status/monitor) must fail closed on it
  // instead of reporting messages=0. Writers heal it via repairBoard (#306),
  // which quarantines the dropped line.
  const terminated = content === "" || content.endsWith("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (isBlankBoardLine(line)) continue;
    const isUnterminatedFinalLine = !terminated && index === lines.length - 1;
    let raw: unknown;
    try {
      raw = parseBoardLine(line, index, boardPath);
    } catch (error) {
      if (
        isUnterminatedFinalLine && messages.length > 0 &&
        error instanceof RunError && error.code === "invalid_board_message"
      ) continue;
      throw error;
    }
    // #909: valid-JSON schema/seq failures fail closed like readBoardTail.
    const record = boardLineRecord(raw, index, boardPath);
    const message = parseBoardMessage(record, index, boardPath, previousSeq);
    previousSeq = message.seq;
    messages.push(message);
  }
  return messages;
}

function validateSinceSeq(sinceSeq: number): number {
  if (typeof sinceSeq !== "number" || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
    fail("invalid_input", `sinceSeq must be a non-negative safe integer: ${boundedEcho(sinceSeq)}`);
  }
  return sinceSeq;
}

/**
 * Structured `[done]` completion post (§4.1): the input whose append records
 * `{ kind: "done", mentions: ["coordinator"], text: "[done] <text>" }`.
 * Defaults the author to `coordinator`; pass a worker name for its own post.
 */
export function doneMessage(text: string, from = "coordinator", channel?: string): BoardMessageInput {
  if (typeof text !== "string" || text.trim() === "") {
    fail("invalid_board_message", "done message text must be a non-empty string");
  }
  const author = requireMemberName(from, "done message author");
  const body = text.startsWith("[done]") ? text : `[done] ${text}`;
  // #153/#752: same persistent-payload ceiling as any board post (inclusive
  // cap on persisted JSON-escaped string bytes).
  const bodyBytes = persistedJsonStringBytes(body);
  if (bodyBytes > MAX_BOARD_TEXT_BYTES) {
    fail(
      "invalid_board_message",
      `done message text must be at most ${MAX_BOARD_TEXT_BYTES} bytes (persisted JSON string bytes, got ${bodyBytes})`,
    );
  }
  // #318: an explicit home channel rides along (validated like any write);
  // absent keeps the historical keyless shape (home defaults to "main").
  const homeChannel = channel === undefined ? undefined : requireChannelName(channel, "done message channel");
  return {
    from: author,
    text: body,
    mentions: ["coordinator"],
    kind: "done",
    ...(homeChannel !== undefined ? { channel: homeChannel } : {}),
  };
}

interface ValidatedBoardInput {
  from: string;
  text: string;
  kind: BoardMessageKind;
  /** Explicit entries first, then names found in the text. */
  mentions: string[];
  explicitMentions: number;
  channel?: string;
  channels: string[];
  allowInactiveMentions: string[];
}

/**
 * Union of explicit `mentions` and `@tokens` in the text. Explicit entries
 * are structured caller data and fail closed via requireMemberName /
 * requireChannelName (uppercase or otherwise non-conforming NEW names are
 * rejected, #251); `@#channel` explicit entries route into `channels`, not
 * member mentions. Free-text tokens are already normalized lowercase by
 * mentionsFromText/channelsFromText and are included only when they match
 * the new-name patterns — a stray non-conforming token in prose (e.g. a
 * legacy `alice_1` or a digit-leading handle) is skipped, never a reason to
 * reject an otherwise valid post.
 */
function addBoardChannelWithinCap(channels: string[], channel: string): void {
  if (channels.includes(channel)) return;
  // #623: bound the collected channel list (explicit @# routing plus
  // @#tokens in text share this count) before persisting the array.
  if (channels.length >= MAX_BOARD_CHANNELS) {
    fail(
      "invalid_board_message",
      `message channels must contain at most ${MAX_BOARD_CHANNELS} distinct entries`,
    );
  }
  channels.push(channel);
}

function validateExplicitMentionsShape(explicitMentions: unknown): void {
  if (explicitMentions === undefined) return;
  if (!Array.isArray(explicitMentions)) {
    fail(
      "invalid_board_message",
      `mentions must be an array of member names: ${boundedEcho(explicitMentions)}`,
    );
  }
  // #623: refuse an over-cap explicit array in O(1) BEFORE the
  // de-duplication loop below (which uses `includes`, i.e. O(n²)) and
  // before any board write, so a huge mentions list cannot persist an
  // oversized board line past the 64KB payload ceiling.
  if (explicitMentions.length > MAX_BOARD_MENTIONS) {
    fail(
      "invalid_board_message",
      `mentions must contain at most ${MAX_BOARD_MENTIONS} entries (got ${explicitMentions.length})`,
    );
  }
}

function collectExplicitMentionsList(
  explicitMentions: readonly unknown[],
  mentions: string[],
  channels: string[],
): void {
  for (const raw of explicitMentions) {
    if (typeof raw === "string" && raw.trim().startsWith("@#")) {
      const channel = requireChannelName(raw, "mention channel");
      if (channel !== "all" && channel !== "here") addBoardChannelWithinCap(channels, channel);
      continue;
    }
    const name = trimHyphensEnd(requireMemberName(raw, "mention")); // #656: explicit alice- → alice
    if (mentions.includes(name)) continue;
    if (mentions.length >= MAX_BOARD_MENTIONS) {
      fail(
        "invalid_board_message",
        `mentions must contain at most ${MAX_BOARD_MENTIONS} distinct entries`,
      );
    }
    mentions.push(name);
  }
}

function collectExplicitBoardMentions(
  input: BoardMessageInput,
  mentions: string[],
  channels: string[],
): void {
  // #415: a present non-array mentions (number/object/string/null from a
  // JS caller) fails closed with a coded RunError — never a raw TypeError
  // from iterating it, and a string must not persist per-character.
  // Own-property only: inherited prototype fields are never caller input.
  const explicitMentions = ownField(input, "mentions");
  validateExplicitMentionsShape(explicitMentions);
  if (explicitMentions === undefined) return;
  collectExplicitMentionsList(explicitMentions as readonly unknown[], mentions, channels);
}

function collectTextBoardMentions(text: string, mentions: string[]): void {
  for (const mention of mentionsFromText(text)) {
    if (!MEMBER_PATTERN.test(mention) || mentions.includes(mention)) continue;
    // #623: derived mentions share the same ceiling as explicit ones.
    if (mentions.length >= MAX_BOARD_MENTIONS) {
      fail(
        "invalid_board_message",
        `mentions must contain at most ${MAX_BOARD_MENTIONS} distinct entries`,
      );
    }
    mentions.push(mention);
  }
}

function collectTextBoardChannels(text: string, channels: string[]): void {
  for (const channel of addressedChannels(text)) addBoardChannelWithinCap(channels, channel);
}

function collectMentionsAndChannels(input: BoardMessageInput): { mentions: string[]; explicitMentions: number; channels: string[] } {
  const mentions: string[] = [];
  const channels: string[] = [];
  // Own-property only: inherited prototype fields are never caller input.
  const text = ownField(input, "text");
  if (typeof text !== "string") {
    fail("invalid_board_message", "message text must be a non-empty string");
  }
  collectExplicitBoardMentions(input, mentions, channels);
  const explicitMentions = mentions.length;
  collectTextBoardMentions(text, mentions);
  collectTextBoardChannels(text, channels);
  return { mentions, explicitMentions, channels };
}

function collectAllowInactiveMentions(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail("invalid_board_message", "allowInactiveMentions must be an array");
  const out: string[] = [];
  for (const entry of raw) {
    const name = requireMemberName(entry, "allowInactiveMentions");
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function validateBoardInput(input: BoardMessageInput): ValidatedBoardInput {
  if (typeof input !== "object" || input === null) {
    fail("invalid_board_message", "board message input must be an object");
  }
  const from = requireMemberName(ownField(input, "from"), "message author");
  const text = ownField(input, "text");
  if (typeof text !== "string" || text.trim() === "") {
    fail("invalid_board_message", "message text must be a non-empty string");
  }
  // #153/#752: bound the persisted payload by persisted JSON-escaped string
  // bytes (inclusive), so JSON escaping cannot exceed the cap.
  const textBytes = persistedJsonStringBytes(text);
  if (textBytes > MAX_BOARD_TEXT_BYTES) {
    fail(
      "invalid_board_message",
      `message text must be at most ${MAX_BOARD_TEXT_BYTES} bytes (persisted JSON string bytes, got ${textBytes})`,
    );
  }
  // #415: only an ABSENT kind defaults; null/non-string kinds fail closed
  // like channel:null already did, instead of silently posting "message".
  const rawKind = ownField(input, "kind");
  const kind = rawKind === undefined ? "message" : rawKind;
  if (kind !== "message" && kind !== "done") {
    fail("invalid_board_message", `invalid message kind: ${boundedEcho(rawKind)}`);
  }
  const rawChannel = ownField(input, "channel");
  const channel =
    rawChannel === undefined ? undefined : requireChannelName(rawChannel, "message channel");
  const { mentions, explicitMentions, channels } = collectMentionsAndChannels(input);
  const allowInactiveMentions = collectAllowInactiveMentions(ownField(input, "allowInactiveMentions"));
  // #312: kind "done" is a structured completion signal, not a free-form
  // label — core refuses shapeless done posts so direct core callers
  // cannot forge the [done] completion shape stall/monitor logic trusts.
  // doneMessage() always produces this shape; hand-built done inputs must
  // carry the "[done]" text prefix and a coordinator mention (explicit
  // or @coordinator in text, already collected above).
  if (kind === "done") {
    if (!text.startsWith("[done]")) {
      fail("invalid_board_message", "done message text must start with [done]");
    }
    if (!mentions.includes("coordinator")) {
      fail("invalid_board_message", "done message must mention coordinator");
    }
  }
  return Object.assign(Object.create(null) as object, {
    from,
    text,
    kind,
    mentions,
    explicitMentions,
    ...(channel !== undefined ? { channel } : {}),
    channels,
    allowInactiveMentions,
  }) as ValidatedBoardInput;
}

// Cross-process board lock (CodeRabbit #111 Majors; audit F7; #224/#225/
// #248/#189). O_APPEND alone does not protect seq allocation: two
// processes could mint the same seq and brick the board for later reads.
// The lock is an exclusive-create file carrying a `<pid>:<hex>` ownership
// token; contenders wait (yielding the CPU via Atomics.wait where
// available) up to the deadline and then fail closed.
//
// Stale reclaim (#224): a contender that finds the lock held first tries
// to prove the owner dead — the token must parse completely, be another
// process's pid, and `kill(pid, 0)` must throw ESRCH (pid-reuse-alive and
// EPERM therefore stay "live", never reclaimed). Only a proven-dead lock
// is reclaimed, via rename to a unique sibling trash name followed by a
// token+inode match check on the moved file: a mismatch means we grabbed
// a fresh lock, which is linked back to the lock path (or unlinked as our
// copy if the path is already reoccupied). Ownership is also re-verified
// by token AND inode immediately before the append write (#225).
// Residual race, honestly: pathname locks cannot bind an fd to its path,
// so a lock removed and recreated in the window between the final
// ownership check and the write syscall can still race a successor; the
// re-check shrinks that window to the check-to-write gap but cannot
// eliminate it. A paused-but-alive owner is never reclaimed (pid proof,
// not lock age).
//
// Malformed locks (#302/#435): an empty/garbage lock file carries no pid
// to prove dead, so it is reclaimable only when aged (mtime at least
// MALFORMED_LOCK_GRACE_MS old — a live writer sits between O_EXCL create
// and token write with an empty file, and future mtimes fail closed) and
// stable across a recheck delay (identical dev/ino/size/mtime/ctime/
// content), then moved aside and re-verified like a stale lock above.
// Honest bound: a writer suspended >1s between create and token-write is
// indistinguishable from a crashed one; reclaiming it can cause at worst
// a spurious `io` via assertBoardLockOwned, never split-brain (the
// token+inode re-check before append still guards seq allocation).
// Ownership token written into our lock file; release verifies it before
// unlinking so we never delete another process's fresh lock.
interface BoardLock {
  fd: number;
  token: string;
}

export interface BoardLockStatus {
  state: "none" | "live" | "stale" | "unknown";
  lockPath: string;
  ownerPid: number | null;
}

const LOCK_TOKEN_PATTERN = /^(\d+):([0-9a-fA-F]+)$/;

function parseLockTokenPid(content: string): number | null {
  const match = LOCK_TOKEN_PATTERN.exec(content.trim());
  if (match?.[1] === undefined) return null;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return pid;
}

/** True only when `kill(pid, 0)` proves no such process (ESRCH). */
function isPidProvenDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

interface LockSnapshot {
  token: string;
  pid: number;
  dev: number;
  ino: number;
}

interface OpenedLockSnapshot {
  fd: number;
  snapshot: LockSnapshot;
}

/**
 * Open a lock file with O_NOFOLLOW and return its token+inode snapshot
 * together with the still-open fd, or null when missing, symlinked,
 * non-regular, oversized, unreadable, or carrying no complete token. The
 * caller owns the fd and must close it.
 */
function openLockSnapshotNoFollow(lockPath: string): OpenedLockSnapshot | null {
  let fd: number;
  try {
    fd = openSync(
      lockPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    // Missing/unreadable/malformed/symlinked lock: unknown, never proven stale.
    return null;
  }
  try {
    const stats = fstatSync(fd);
    const token = readBoundedLockToken(fd, stats.isFile(), stats.size);
    const pid = parseLockTokenPid(token);
    if (pid === null) {
      closeSyncGuarded(fd);
      return null;
    }
    return { fd, snapshot: { token, pid, dev: stats.dev, ino: stats.ino } };
  } catch {
    // Unreadable lock contents: unknown, never proven stale.
    closeSyncGuarded(fd);
    return null;
  }
}

/**
 * Token+inode snapshot of a lock file, or null when missing, symlinked,
 * non-regular, oversized, unreadable, or carrying no complete token. A
 * non-null snapshot is necessary (never sufficient) for stale proof.
 */
function readLockSnapshot(lockPath: string): LockSnapshot | null {
  const opened = openLockSnapshotNoFollow(lockPath);
  if (opened === null) return null;
  closeSyncGuarded(opened.fd);
  return opened.snapshot;
}

const MALFORMED_LOCK_GRACE_MS = 1000;
const MALFORMED_LOCK_RECHECK_MS = 100;

interface MalformedLockSnapshot {
  content: Buffer;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface OpenedMalformedLockSnapshot {
  fd: number;
  snapshot: MalformedLockSnapshot;
}

/**
 * Open a malformed lock file and return its snapshot together with the
 * still-open fd. `O_NOFOLLOW|O_NONBLOCK` refuses symlinks without blocking
 * on FIFOs; the opened fd's `fstat` rejects non-regular files. Oversized
 * regular files (#1317) are malformed candidates identified by bounded
 * identity only (dev/ino/size/mtime/ctime plus a 4096-byte bounded prefix
 * read positionally) — never an unbounded read and never a token parse,
 * so the ordinary malformed grace + stability double-observation in
 * {@link reclaimMalformedLockByPath} governs them exactly like aged
 * garbage at or below the cap. The caller owns the fd and must close it.
 */
function openMalformedLockSnapshotNoFollow(lockPath: string): OpenedMalformedLockSnapshot | null {
  let fd: number;
  try {
    fd = openSync(
      lockPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    // Missing/unreadable/malformed/symlinked lock: unknown, never reclaimed.
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      closeSyncGuarded(fd);
      return null;
    }
    if (stats.size > 4096) {
      // #1317: a legitimate token/tombstone is <100 bytes, so an oversized
      // regular file can never be a live writer's token (including a
      // dead-pid token padded past the cap). Snapshot only a bounded
      // prefix; size/mtime/ctime in the snapshot pin the rest of identity
      // across the stability recheck and the moved-file verification.
      const prefix = Buffer.alloc(4096);
      let read = 0;
      while (read < prefix.length) {
        const n = readSync(fd, prefix, read, prefix.length - read, read);
        if (n <= 0) break;
        read += n;
      }
      if (read !== prefix.length) {
        closeSyncGuarded(fd);
        return null;
      }
      return {
        fd,
        snapshot: {
          content: prefix,
          dev: stats.dev,
          ino: stats.ino,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          ctimeMs: stats.ctimeMs,
        },
      };
    }
    const content = readFileSync(fd);
    if (parseLockTokenPid(content.toString("utf8")) !== null) {
      closeSyncGuarded(fd);
      return null;
    }
    return {
      fd,
      snapshot: {
        content,
        dev: stats.dev,
        ino: stats.ino,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
      },
    };
  } catch {
    // Unreadable lock contents: unknown, never reclaimed.
    closeSyncGuarded(fd);
    return null;
  }
}

/**
 * Snapshot of a malformed lock file (empty/garbage, no complete
 * `pid:hex` token; oversized regular files snapshot by bounded prefix
 * identity per #1317), or null when missing, symlinked, non-regular,
 * unreadable, or carrying a valid token. A non-null snapshot
 * is necessary (never sufficient) for malformed-lock reclaim.
 */
function readMalformedLockSnapshot(lockPath: string): MalformedLockSnapshot | null {
  const opened = openMalformedLockSnapshotNoFollow(lockPath);
  if (opened === null) return null;
  closeSyncGuarded(opened.fd);
  return opened.snapshot;
}

function malformedLockSnapshotsEqual(
  a: MalformedLockSnapshot,
  b: MalformedLockSnapshot,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.content.equals(b.content)
  );
}

function lockStatusByPath(lockPath: string): BoardLockStatus {
  let stats;
  try {
    stats = lstatSync(lockPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { state: "none", lockPath, ownerPid: null };
    return { state: "unknown", lockPath, ownerPid: null };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return { state: "unknown", lockPath, ownerPid: null };
  }
  // #1051: a complete released tombstone (#935) is provably not held by
  // any writer; report it as effectively absent so status stays healthy
  // and orphan reap is not permanently vetoed.
  if (readReleasedLockSnapshot(lockPath) !== null) {
    return { state: "none", lockPath, ownerPid: null };
  }
  const snapshot = readLockSnapshot(lockPath);
  if (snapshot === null) return { state: "unknown", lockPath, ownerPid: null };
  const { pid } = snapshot;
  if (pid === process.pid) return { state: "live", lockPath, ownerPid: pid };
  let alive: boolean | null;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "EPERM") alive = true;
    else if (code === "ESRCH") alive = false;
    else alive = null;
  }
  if (alive === null) return { state: "unknown", lockPath, ownerPid: pid };
  return { state: alive ? "live" : "stale", lockPath, ownerPid: pid };
}

/**
 * Report the board lock state for a contained run dir (#189/#248):
 * `stale` only when a complete `pid:hex` token parses, the pid is not
 * ours, and `kill(pid, 0)` throws ESRCH. Alive (including pid-reuse and
 * EPERM) is `live`; missing is `none`; anything unprovable is `unknown`.
 */
export function boardLockStatus(runDir: string, options?: StoreOptions): BoardLockStatus {
  const dir = assertContainedRunDir(runDir, options);
  return lockStatusByPath(join(dir, "board.jsonl.lock"));
}

/**
 * Race-safe malformed-lock reclaim by path (#302): an empty/garbage lock
 * is removed only when aged past the writer grace window (mtime only;
 * future mtimes fail closed) and stable across the recheck delay, then
 * moved aside and re-verified against the second snapshot before unlink.
 * On mismatch (a fresh lock was grabbed) link the file back to the lock
 * path, or unlink our copy when the path is already reoccupied.
 */
function reclaimMalformedLockByPath(lockPath: string): boolean {
  const snap1 = readMalformedLockSnapshot(lockPath);
  if (snap1 === null) return false;
  if (Date.now() - snap1.mtimeMs < MALFORMED_LOCK_GRACE_MS) return false;
  spinBoardLockWait(MALFORMED_LOCK_RECHECK_MS);
  const snap2 = readMalformedLockSnapshot(lockPath);
  if (snap2 === null || !malformedLockSnapshotsEqual(snap1, snap2)) return false;
  const trashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  // Re-verify immediately before moving (#1055): the pathname must still
  // name the snap2 inode/content. A live successor acquired between the
  // snapshot and the rename must never be moved aside by this reclaimer.
  const opened = openMalformedLockSnapshotNoFollow(lockPath);
  if (opened === null) return false;
  try {
    if (!malformedLockSnapshotsEqual(opened.snapshot, snap2)) return false;
    try {
      renameSync(lockPath, trashPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      fail("io", `cannot reclaim stale board lock ${lockPath}: ${errorMessage(error)}`);
    }
    const moved = readMalformedLockSnapshot(trashPath);
    // rename itself bumps ctimeMs, so the moved-file check compares every
    // field except ctime (dev+ino+size+mtime+content still pin identity);
    // the snap1/snap2 stability check above does include ctimeMs.
    const matches =
      moved !== null &&
      moved.dev === opened.snapshot.dev &&
      moved.ino === opened.snapshot.ino &&
      moved.size === opened.snapshot.size &&
      moved.mtimeMs === opened.snapshot.mtimeMs &&
      moved.content.equals(opened.snapshot.content);
    if (matches) {
      try {
        rmSync(trashPath, { force: true });
      } catch (error) {
        fail("io", `cannot remove reclaimed board lock ${trashPath}: ${errorMessage(error)}`);
      }
      return true;
    }
    restoreOrDropMovedLock(trashPath, lockPath);
    return false;
  } finally {
    closeSyncGuarded(opened.fd);
  }
}

/**
 * Race-safe stale-lock reclaim by path (#224): rename the lock to a unique
 * sibling trash name, verify the moved file's token+inode match the dead
 * token captured, and only then unlink the trash. On mismatch (a fresh
 * lock was grabbed) link the file back to the lock path, or unlink our
 * copy when the path is already reoccupied. Returns true iff a proven
 * stale lock was removed; never touches a live/fresh lock.
 */
function reclaimStaleLockByPath(lockPath: string): boolean {
  const captured = readLockSnapshot(lockPath);
  if (captured === null) return reclaimReleasedOrMalformedLock(lockPath);
  if (captured.pid === process.pid || !isPidProvenDead(captured.pid)) return false;
  const trashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  // Re-verify immediately before moving (#1055): the pathname must still
  // name the captured stale inode+token. A live successor acquired between
  // the snapshot and the rename must never be moved aside by this reclaimer.
  const opened = openLockSnapshotNoFollow(lockPath);
  if (opened === null) return false;
  try {
    const current = opened.snapshot;
    if (
      current.token !== captured.token ||
      current.pid !== captured.pid ||
      current.dev !== captured.dev ||
      current.ino !== captured.ino
    ) {
      return false;
    }
    try {
      renameSync(lockPath, trashPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      fail("io", `cannot reclaim stale board lock ${lockPath}: ${errorMessage(error)}`);
    }
    const moved = readLockSnapshot(trashPath);
    const matches =
      moved !== null &&
      moved.token === opened.snapshot.token &&
      moved.dev === opened.snapshot.dev &&
      moved.ino === opened.snapshot.ino;
    if (matches) {
      try {
        rmSync(trashPath, { force: true });
      } catch (error) {
        fail("io", `cannot remove reclaimed board lock ${trashPath}: ${errorMessage(error)}`);
      }
      return true;
    }
    restoreOrDropMovedLock(trashPath, lockPath);
    return false;
  } finally {
    closeSyncGuarded(opened.fd);
  }
}

/**
 * Reclaim a proven-stale board lock for a contained run dir (#224/#248),
 * or an aged+stable malformed (empty/garbage) lock (#302). Returns true
 * iff such a lock was removed (see {@link reclaimStaleLockByPath}).
 */
export function recoverStaleBoardLock(runDir: string, options?: StoreOptions): boolean {
  const dir = assertContainedRunDir(runDir, options);
  return reclaimStaleLockByPath(join(dir, "board.jsonl.lock"));
}

function boardLockToken(): string {
  return `${process.pid}:${randomBytes(16).toString("hex")}`;
}

const LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

function spinBoardLockWait(ms = 10): void {
  // Yield briefly without busy-spinning (CodeRabbit #111). Atomics.wait is
  // unavailable on some host threads (e.g. Bun main thread restrictions);
  // fall back to a short bounded spin there. Either way the acquire
  // deadline bounds total wait.
  try {
    Atomics.wait(LOCK_WAIT_CELL, 0, 0, ms);
  } catch {
    const spinUntil = Date.now() + ms;
    while (Date.now() < spinUntil) {
      // Intentionally empty spin body; deadline bounds the loop.
    }
  }
}

function handleBoardLockContention(lockPath: string, lockDeadline: number): void {
  if (Date.now() > lockDeadline) {
    fail("io", `timed out acquiring board lock ${lockPath}`);
  }
  spinBoardLockWait();
}

/**
 * #578: sweep crash-leftover `<lockPath>.stale-<pid>-<12hex>` rename-aside
 * trash files beside a lock path. Only dead-owner (ESRCH) or own-pid trash
 * is removed; live other-pid trash is skipped. Symlinked/non-regular or
 * unreadable trash fails closed and is never followed.
 */
function staleLockTrashPid(name: string, prefix: string): number | null {
  if (!name.startsWith(prefix)) return null;
  const match = /^(\d+)-([0-9a-f]{12})$/.exec(name.slice(prefix.length));
  if (match?.[1] === undefined) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function sweepStaleLockTrashEntry(dir: string, prefix: string, entryName: string): void {
  const pid = staleLockTrashPid(entryName, prefix);
  if (pid === null) return;
  if (pid !== process.pid && !isPidProvenDead(pid)) return;
  const trashPath = join(dir, entryName);
  let stats;
  try {
    stats = lstatSync(trashPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
    fail("io", `cannot inspect stale lock trash ${trashPath}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked stale lock trash: ${trashPath}`);
  if (!stats.isFile()) fail("invalid_input", `stale lock trash is not a regular file: ${trashPath}`);
  try {
    rmSync(trashPath, { force: true });
  } catch (error) {
    fail("io", `cannot remove stale lock trash ${trashPath}: ${errorMessage(error)}`);
  }
}

function sweepStaleLockTrash(lockPath: string): void {
  const dir = dirname(lockPath);
  const prefix = `${basename(lockPath)}.stale-`;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
    fail("io", `cannot sweep stale lock trash in ${dir}: ${errorMessage(error)}`);
  }
  for (const entry of entries) {
    sweepStaleLockTrashEntry(dir, prefix, entry.name);
  }
}

let boardLockWaitDeadlineForTestMs: number | null = null;

/**
 * Test-only seam: shorten the board-lock acquisition deadline so the #572
 * starvation regression test can prove non-starvation with a small writer
 * pool instead of 100 contended OS processes. Pass null to restore 10s.
 */
export function setBoardLockWaitDeadlineForTest(ms: number | null): void {
  if (ms !== null && (!Number.isFinite(ms) || ms <= 0)) {
    throw new RangeError("board lock wait deadline must be a positive finite number of ms");
  }
  boardLockWaitDeadlineForTestMs = ms;
}

function boardLockFdIdentity(fd: number): { dev: number; ino: number } | null {
  try {
    const fdStats = fstatSync(fd);
    return fdStats.isFile() ? { dev: fdStats.dev, ino: fdStats.ino } : null;
  } catch {
    // Unreadable fd identity: skip cleanup rather than risk deleting
    // a successor's fresh lock.
    return null;
  }
}

function writeBoardLockToken(fd: number, token: string, lockPath: string): void {
  try {
    // Write the ownership token immediately after O_EXCL create, before
    // other syscalls widen the empty-lock window under CPU contention.
    writeAllSync(fd, Buffer.from(token, "utf8"));
    fchmodSync(fd, FILE_MODE);
    // #304: a power loss must not leave an empty lock token behind a
    // supposedly-held lock; sync the token before publishing it.
    fsyncSync(fd);
  } catch (writeError) {
    // #442: a failing close must not mask the write error (nor skip
    // the lock-file cleanup) — fold it into the primary report.
    // #1049: capture our inode identity before closing so cleanup can
    // remove only our own lock, never a successor that reclaimed the
    // path while this write stalled.
    const identity = boardLockFdIdentity(fd);
    const closeFailure = closeSyncGuarded(fd);
    if (identity !== null) {
      removeOwnedBoardLockPath(lockPath, identity.dev, identity.ino, () => true);
    }
    const closeSuffix = closeFailure !== undefined ? `; close failed: ${closeFailure}` : "";
    fail(
      "io",
      `cannot write board lock ${lockPath}: ${errorMessage(writeError)}${closeSuffix}`,
    );
  }
}

function handleBoardLockAcquireConflict(lockPath: string, lockDeadline: number): void {
  // Fail fast on symlink/non-regular lock (#936); reclaim dead-owner
  // locks immediately (#224); live owners wait to deadline below.
  if (!isBoardLockPresentRegular(lockPath)) return;
  if (reclaimStaleLockByPath(lockPath)) return;
  handleBoardLockContention(lockPath, lockDeadline);
}

function acquireBoardLock(lockPath: string, noFollow: number): BoardLock {
  sweepStaleLockTrash(lockPath);
  const lockDeadline = Date.now() + (boardLockWaitDeadlineForTestMs ?? 10_000);
  for (;;) {
    const token = boardLockToken();
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          noFollow |
          (fsConstants.O_NONBLOCK ?? 0),
        FILE_MODE,
      );
      writeBoardLockToken(fd, token, lockPath);
      return { fd, token };
    } catch (error) {
      if (error instanceof RunError) throw error;
      if (errorCode(error) !== "EEXIST") {
        fail("io", `cannot acquire board lock ${lockPath}: ${errorMessage(error)}`);
      }
      handleBoardLockAcquireConflict(lockPath, lockDeadline);
    }
  }
}

function removeOwnedBoardLockPath(
  lockPath: string,
  fdDev: number,
  fdIno: number,
  contentMatches: (content: string) => boolean,
): void {
  // Remove only our own lock inode (#968/#973/#1049): rename the pathname
  // aside to a private trash name, then verify the moved inode is still ours
  // before unlinking it. A waiter may reclaim our lock and let a successor
  // acquire lockPath between the check and the rename; the post-rename
  // identity check catches that and restores the moved successor instead of
  // deleting it. Never unlink lockPath by pathname. Best-effort only — callers
  // must never mask the primary outcome on failure.
  try {
    const trashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
    const pathStats = lstatSync(lockPath);
    const stillOurs =
      !pathStats.isSymbolicLink() &&
      pathStats.isFile() &&
      pathStats.dev === fdDev &&
      pathStats.ino === fdIno;
    if (!stillOurs || !contentMatches(readTextNoFollow(lockPath))) return;
    renameSync(lockPath, trashPath);
    try {
      const movedStats = lstatSync(trashPath);
      const movedOurs =
        !movedStats.isSymbolicLink() &&
        movedStats.isFile() &&
        movedStats.dev === fdDev &&
        movedStats.ino === fdIno &&
        contentMatches(readTextNoFollow(trashPath));
      if (movedOurs) {
        rmSync(trashPath, { force: true });
        return;
      }
      restoreOrDropMovedLock(trashPath, lockPath);
    } catch {
      // Best-effort cleanup after a mismatched move: never mask the caller.
      return;
    }
  } catch {
    // Lock already gone (operator cleanup, incl. stale reclaim), unreadable,
    // or rename raced: nothing safe left to remove.
    return;
  }
}

function assertBoardLockOwned(lock: BoardLock, lockPath: string): void {
  // Ownership check before append (CodeRabbit #111; #225): token text AND
  // inode identity — the pathname must still name our fd's file. If our
  // lock file was removed/replaced underneath us, appending would race
  // another writer minting the same seq. The pathname is read through an
  // O_NOFOLLOW fd (#165), never re-opened following a swapped symlink.
  let fdStats;
  try {
    fdStats = fstatSync(lock.fd);
  } catch (error) {
    return fail("io", `board lock lost before append (${lockPath}): ${errorMessage(error)}`);
  }
  let opened: number;
  try {
    opened = openRegularFileNoFollow(lockPath);
  } catch (error) {
    return fail("io", `board lock lost before append (${lockPath}): ${errorMessage(error)}`);
  }
  try {
    const openedStats = fstatSync(opened);
    if (!openedStats.isFile() || openedStats.dev !== fdStats.dev || openedStats.ino !== fdStats.ino) {
      fail("io", `board lock ownership lost before append: ${lockPath}`);
    }
    let current: string;
    try {
      current = readFileSync(opened, "utf8");
    } catch (error) {
      return fail("io", `board lock lost before append (${lockPath}): ${errorMessage(error)}`);
    }
    if (current !== lock.token) {
      fail("io", `board lock ownership lost before append: ${lockPath}`);
    }
  } finally {
    // #442: the ownership verdict (success or the fail above) is the
    // reported outcome; closing the probe fd must not mask it.
    closeSyncGuarded(opened);
  }
}

function releaseBoardLock(lock: BoardLock, lockPath: string): void {
  let fdDev: number | undefined;
  let fdIno: number | undefined;
  try {
    const fdStats = fstatSync(lock.fd);
    fdDev = fdStats.dev;
    fdIno = fdStats.ino;
    if (fdStats.isFile()) markBoardLockReleased(lock.fd, lock.token);
  } catch {
    // Unreadable fd identity: skip unlinking below rather than risk
    // deleting a successor's lock. fdDev/fdIno stay undefined, which the
    // release check below treats as "not ours to remove".
    fdDev = undefined;
    fdIno = undefined;
  }
  // #442: release must never throw into a caller's finally and mask the
  // append/mutation outcome it is releasing after (see catches below).
  closeSyncGuarded(lock.fd);
  if (fdDev === undefined || fdIno === undefined) return;
  // #968/#973: unlink our own released lock only via rename-aside + inode
  // verification; a partial or failed tombstone write still leaves the
  // original inode ours to remove safely.
  removeOwnedBoardLockPath(lockPath, fdDev, fdIno, (content) =>
    isOwnLockOrReleasedToken(content, lock.token),
  );
}

/**
 * Run `operation` under the board lock for a contained run dir (#305):
 * the same lock serialization domain as board appends and registry
 * mutations, so artifact writers (view/plan) never race an append or a
 * registry write mid-publish. The operation must not call another
 * locking op (it would deadlock against our own lock file).
 */
function withBoardLock<T>(dir: string, operation: (lock: BoardLock, lockPath: string) => T): T {
  const boardPath = join(dir, "board.jsonl");
  const lockPath = `${boardPath}.lock`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    return operation(lock, lockPath);
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

function writeAllSync(fd: number, encoded: Buffer): void {
  // Complete-write loop (CodeRabbit #111): writeSync may return short
  // counts without throwing; success requires every byte written.
  let written = 0;
  while (written < encoded.length) {
    const n = writeSync(fd, encoded, written, encoded.length - written);
    if (n <= 0) throw new Error(`writeSync returned ${n} at offset ${written}`);
    written += n;
  }
}

function rollbackPartialAppend(fd: number | undefined, originalSize: number | undefined): boolean {
  if (fd === undefined || originalSize === undefined) return false;
  try {
    ftruncateSync(fd, originalSize);
    // #304: the truncation itself must be durable, or a power loss can
    // resurrect the rolled-back partial append.
    fsyncSync(fd);
    return true;
  } catch {
    // Best-effort rollback failed; the io error reported by the caller
    // still fails closed. Reported via the return value, not thrown, so
    // it cannot mask that error.
    return false;
  }
}

interface BoardFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface BoardTail extends BoardFileIdentity {
  seq: number;
  needsSeparator: boolean;
  truncateTo?: number;
}

interface BoardTailSegment {
  text: string;
  byteStart: number;
  terminated: boolean;
  index: number;
  utf8Valid: boolean; // false only for unterminated invalid-UTF-8 final segment (#748)
}

/** Count '\n' bytes in `[0, byteOffset)`; only used to correct line numbers on the fail-closed error path. */
function countNewlinesBefore(fd: number, byteOffset: number): number {
  let count = 0;
  let pos = 0;
  const buf = Buffer.alloc(64 * 1024);
  while (pos < byteOffset) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, byteOffset - pos), pos);
    if (n <= 0) break;
    for (let i = 0; i < n; i += 1) {
      if (buf[i] === 10) count += 1;
    }
    pos += n;
  }
  return count;
}

function rethrowBoardTailLineError(fd: number, segment: BoardTailSegment, error: unknown): never {
  if (error instanceof RunError && error.code === "invalid_board_message") {
    const accurate = countNewlinesBefore(fd, segment.byteStart);
    if (accurate !== segment.index) {
      fail(
        "invalid_board_message",
        error.message.replace(`board line ${segment.index + 1} of`, `board line ${accurate + 1} of`),
      );
    }
  }
  throw error;
}

function parseTailSegment(
  fd: number,
  boardPath: string,
  segment: BoardTailSegment,
  previousSeq: number,
): BoardMessage {
  try {
    const record = boardLineRecord(
      parseBoardLine(segment.text, segment.index, boardPath),
      segment.index,
      boardPath,
    );
    return parseBoardMessage(record, segment.index, boardPath, previousSeq);
  } catch (error) {
    rethrowBoardTailLineError(fd, segment, error);
  }
}

/**
 * Tail-only seq allocation state (#227): reads a window starting 64KiB
 * before EOF, expanding until the final two non-empty lines are complete
 * in-window, and parses only those lines. A valid unterminated final line
 * needs a `\n` separator before the next append (#226); an unterminated
 * final line that is invalid JSON is a torn partial append to truncate
 * under lock, with seq from the previous line. A newline-terminated
 * invalid final line fails closed. #748: segments are decoded strictly per
 * line; a terminated invalid-UTF-8 line fails `invalid_board_message`, an
 * unterminated invalid-UTF-8 tail is torn-truncated (never kept as a
 * U+FFFD message). Whole-board validation also gates
 * every append (#306) but runs OUTSIDE the board lock via
 * `validateBoardForAppend` (#572); under lock the append verifies this
 * file identity/tail and any valid extension, so the lock is never held
 * across an O(n) whole-board parse.
 * #748 strictness: decodeBoardTailWindow decodes complete in-window raw
 * segments (partial head discarded so split multibyte cannot false-fail);
 * terminated invalid UTF-8 fails closed, only unterminated invalid is torn.
 */
function openBoardReadFd(boardPath: string, noFollow: number): number {
  // Single open + fd fstat (#165, CodeQL js/file-system-race): O_NOFOLLOW
  // refuses a symlink at the path at open time (ELOOP -> symlink) and the
  // fd fstat must confirm a regular file; reads then use only the fd, so
  // there is no stat-by-path -> read-by-path window to swap into.
  try {
    // O_NONBLOCK (#379): a FIFO board must fail the fstat guard below at
    // once, never block this open waiting for a writer.
    return openSync(boardPath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errorCode(error) === "ELOOP") fail("symlink", `refusing symlinked file: ${boardPath}`);
    if (errorCode(error) === "ENOENT") fail("not_found", `board missing: ${boardPath}`);
    return fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
  }
}

function boardFileIdentityFromStats(stats: Stats): BoardFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  };
}

function readBoardTailSegments(fd: number, size: number, boardPath: string): BoardTailSegment[] {
  let windowBytes = 64 * 1024;
  for (;;) {
    const start = Math.max(0, size - windowBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const windowBuf = buf.subarray(0, read);
    // The first in-window segment is partial when the window starts
    // mid-file; decode only complete segments strictly (#748) and treat
    // only JSON whitespace as blank so Unicode-whitespace lines stay
    // readable (#755).
    const segments = decodeBoardTailWindow(fd, windowBuf, start, boardPath);
    if (start === 0 || segments.length >= 2) return segments;
    windowBytes *= 2;
  }
}

function parseUnterminatedBoardTail(
  fd: number,
  boardPath: string,
  prev: BoardTailSegment | undefined,
  last: BoardTailSegment,
  identity: BoardFileIdentity,
): BoardTail {
  let rawLast: unknown;
  try {
    rawLast = JSON.parse(last.text) as unknown;
  } catch {
    // Torn partial append: heal by truncating this line under lock and
    // allocating from the previous line's seq.
    let prevSeq = 0;
    if (prev !== undefined) prevSeq = parseTailSegment(fd, boardPath, prev, 0).seq;
    return { seq: prevSeq, needsSeparator: false, truncateTo: last.byteStart, ...identity };
  }
  let prevSeq = 0;
  if (prev !== undefined) prevSeq = parseTailSegment(fd, boardPath, prev, 0).seq;
  try {
    const record = boardLineRecord(rawLast, last.index, boardPath);
    const message = parseBoardMessage(record, last.index, boardPath, prevSeq);
    return { seq: message.seq, needsSeparator: true, ...identity };
  } catch (error) {
    rethrowBoardTailLineError(fd, last, error);
  }
}

function readBoardTail(boardPath: string, noFollow: number): BoardTail {
  const fd = openBoardReadFd(boardPath, noFollow);
  try {
    const fdStats = fstatSync(fd);
    if (!fdStats.isFile()) fail("invalid_input", `not a regular file: ${boardPath}`);
    const identity = boardFileIdentityFromStats(fdStats);
    if (fdStats.size === 0) return { seq: 0, needsSeparator: false, ...identity };
    const segments = readBoardTailSegments(fd, fdStats.size, boardPath);
    if (segments.length === 0) return { seq: 0, needsSeparator: false, ...identity };
    const last = segments.at(-1);
    const prev = segments.at(-2);
    if (last === undefined) return { seq: 0, needsSeparator: false, ...identity };
    if (!last.utf8Valid) return invalidUtf8TornTail(fd, boardPath, prev, last, identity);
    if (last.terminated) {
      const message = parseTailSegment(fd, boardPath, last, 0);
      return { seq: message.seq, needsSeparator: false, ...identity };
    }
    return parseUnterminatedBoardTail(fd, boardPath, prev, last, identity);
  } finally {
    closeSyncGuarded(fd);
  }
}

function appendMessageToBoard(
  boardPath: string,
  message: BoardMessage,
  tail: BoardTail,
  noFollow: number,
): void {
  let fd: number | undefined;
  let rollbackSize: number | undefined;
  try {
    // No O_CREAT (#230): createRun initializes board.jsonl, so a missing
    // board at append time is corruption to fail closed on, never a
    // silent restart of seq at 1.
    // O_NONBLOCK (#379): a FIFO planted at the board path fails fast
    // (ENXIO with no reader, or the fstat guard with one) instead of
    // blocking the append open forever.
    fd = openSync(
      boardPath,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | noFollow | (fsConstants.O_NONBLOCK ?? 0),
    );
    const fdStats = fstatSync(fd);
    if (!fdStats.isFile()) fail("invalid_input", `not a regular file: ${boardPath}`);
    rollbackSize = fdStats.size;
    if (tail.truncateTo !== undefined) {
      ftruncateSync(fd, tail.truncateTo);
      rollbackSize = tail.truncateTo;
    }
    const prefix = tail.needsSeparator ? "\n" : "";
    writeAllSync(fd, Buffer.from(`${prefix}${JSON.stringify(message)}\n`, "utf8"));
    // #304: an acknowledged post (its seq may already be observed by
    // readers) must be durable before the lock releases — otherwise a
    // power loss loses it and the torn-tail heal reuses its seq for a
    // different message.
    fsyncSync(fd);
  } catch (error) {
    // Roll back a partial append under the lock so the board never keeps
    // a torn record (later reads fail closed on invalid JSON).
    rollbackPartialAppend(fd, rollbackSize);
    if (error instanceof RunError) throw error;
    if (fd === undefined && errorCode(error) === "ENOENT") {
      fail("not_found", `board missing: ${boardPath}`);
    }
    fail("io", `cannot append to board ${boardPath}: ${errorMessage(error)}`);
  } finally {
    // #442 (sharpest case): the write+fsync above already landed (or
    // the primary error is in flight) — a throwing close must neither
    // turn a successful append into a reported failure (retry would
    // duplicate the post at the next seq) nor mask the primary error.
    if (fd !== undefined) closeSyncGuarded(fd);
  }
}

interface BoardAppendSnapshot extends BoardFileIdentity {
  lastSeq: number;
  newlineCount: number;
  endsWithNewline: boolean;
  /** #971: the unterminated final line contains only JSON whitespace. */
  unterminatedBlankTail: boolean;
  reusable: boolean;
}

/**
 * Validate the whole board content outside the board lock (#572) using
 * the same line parser and fail-closed/torn-tail rules as
 * `parseBoardContent`, without retaining the parsed messages. Returns
 * the final seq, newline count for accurate line numbers on appended
 * extensions, whether the content ended at a newline/line boundary, and
 * whether an invalid unterminated torn tail was ignored (such a snapshot
 * is only usable if the file identity is unchanged when locked).
 */
function scanBoardContentLine(
  line: string,
  lineIndex: number,
  boardPath: string,
  previousSeq: number,
  isUnterminatedFinalLine: boolean,
): { lastSeq: number; reusable: boolean } {
  if (isBlankBoardLine(line)) return { lastSeq: previousSeq, reusable: true };
  let raw: unknown;
  try {
    raw = parseBoardLine(line, lineIndex, boardPath);
  } catch (error) {
    if (
      isUnterminatedFinalLine &&
      previousSeq > 0 &&
      error instanceof RunError &&
      error.code === "invalid_board_message"
    ) {
      return { lastSeq: previousSeq, reusable: false };
    }
    throw error;
  }
  const record = boardLineRecord(raw, lineIndex, boardPath);
  const message = parseBoardMessage(record, lineIndex, boardPath, previousSeq);
  return { lastSeq: message.seq, reusable: true };
}

function scanBoardContent(content: string, boardPath: string): Omit<BoardAppendSnapshot, keyof BoardFileIdentity> {
  const endsWithNewline = content === "" || content.endsWith("\n");
  const unterminatedBlankTail =
    !endsWithNewline && isBlankBoardLine(content.slice(content.lastIndexOf("\n") + 1));
  let lastSeq = 0;
  let newlineCount = 0;
  let reusable = true;
  let lineIndex = 0;
  let chunkStart = 0;
  for (;;) {
    const nl = content.indexOf("\n", chunkStart);
    const line = nl === -1 ? content.slice(chunkStart) : content.slice(chunkStart, nl);
    const isUnterminatedFinalLine = nl === -1 && !endsWithNewline;
    const scanned = scanBoardContentLine(line, lineIndex, boardPath, lastSeq, isUnterminatedFinalLine);
    lastSeq = scanned.lastSeq;
    if (!scanned.reusable) reusable = false;
    if (nl === -1) break;
    lineIndex += 1;
    newlineCount += 1;
    chunkStart = nl + 1;
  }
  return { lastSeq, newlineCount, endsWithNewline, unterminatedBlankTail, reusable };
}

/**
 * Read + whole-board-validate the board OUTSIDE the board lock (#572).
 * #748: raw bytes are strictly UTF-8 decoded via decodeBoardTextOrFail;
 * invalid UTF-8 fails closed invalid_board_message (never lossy U+FFFD).
 */
function readBoardSnapshot(boardPath: string, noFollow: number): BoardAppendSnapshot {
  let fd: number;
  try {
    fd = openSync(boardPath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errorCode(error) === "ELOOP") fail("symlink", `refusing symlinked file: ${boardPath}`);
    if (errorCode(error) === "ENOENT") fail("not_found", `board missing: ${boardPath}`);
    fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
  }
  try {
    let content: string;
    let identity: BoardFileIdentity;
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) fail("invalid_input", `not a regular file: ${boardPath}`);
      const buffer = readFileSync(fd);
      const after = fstatSync(fd);
      identity = {
        dev: after.dev,
        ino: after.ino,
        size: buffer.length,
        mtimeMs: after.mtimeMs,
        ctimeMs: after.ctimeMs,
      };
      content = decodeBoardSnapshotText(buffer, boardPath);
    } catch (error) {
      if (error instanceof RunError) throw error;
      fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
    }
    return { ...identity, ...scanBoardContent(content, boardPath) };
  } finally {
    closeSyncGuarded(fd);
  }
}

/**
 * Whole-board validation before taking the board lock (#572). The
 * unlocked read may observe another writer mid-append (most visibly the
 * first line on an empty board); a live lock owner means wait for its
 * write to settle and re-validate. Otherwise confirm once (a lock may
 * have just released) and fail closed with the parser's error.
 */
function validateBoardForAppend(
  boardPath: string,
  lockPath: string,
  noFollow: number,
): BoardAppendSnapshot {
  const deadline = Date.now() + 10_000;
  let confirmations = 0;
  for (;;) {
    try {
      return readBoardSnapshot(boardPath, noFollow);
    } catch (error) {
      if (!(error instanceof RunError && error.code === "invalid_board_message")) throw error;
      const status = lockStatusByPath(lockPath);
      if (status.state === "live" && Date.now() < deadline) {
        spinBoardLockWait(10);
        continue;
      }
      if (confirmations < 1) {
        confirmations += 1;
        spinBoardLockWait(1);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Read a validated board extension range through O_NOFOLLOW, or null if the
 * file identity changed. #748: strict UTF-8 decode, invalid fails closed.
 */
function readBoardExtension(
  boardPath: string,
  start: number,
  length: number,
  expected: BoardFileIdentity,
  noFollow: number,
): string | null {
  let fd: number;
  try {
    fd = openSync(boardPath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errorCode(error) === "ELOOP") fail("symlink", `refusing symlinked file: ${boardPath}`);
    if (errorCode(error) === "ENOENT") fail("not_found", `board missing: ${boardPath}`);
    fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
  }
  try {
    let buffer: Buffer;
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) fail("invalid_input", `not a regular file: ${boardPath}`);
      if (stats.dev !== expected.dev || stats.ino !== expected.ino || stats.size !== expected.size) {
        return null;
      }
      buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = readSync(fd, buffer, read, length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      if (read !== length) return null;
    } catch (error) {
      if (error instanceof RunError) throw error;
      fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
    }
    return decodeBoardTextOrFail(buffer, boardPath);
  } finally {
    closeSyncGuarded(fd);
  }
}

/** Validate lines appended after a reusable snapshot; any corruption fails closed. */
function validateBoardExtension(
  boardPath: string,
  snapshot: BoardAppendSnapshot,
  delta: string,
  expectedSeq: number,
): void {
  let text = delta;
  let lineIndex = snapshot.newlineCount;
  if (!snapshot.endsWithNewline) {
    if (text.startsWith("\n")) {
      text = text.slice(1);
      lineIndex += 1;
    } else if (snapshot.unterminatedBlankTail) {
      // #971: the unterminated final line is JSON-whitespace-only, so the
      // appended message continues that same line (no separator prefix);
      // keep its line index and parse the delta from the line start.
    } else {
      fail("invalid_board_message", `invalid board extension at board line ${lineIndex + 1} of ${boardPath}`);
    }
  }
  if (!text.endsWith("\n")) {
    fail("invalid_board_message", `unterminated board extension at board line ${lineIndex + 1} of ${boardPath}`);
  }
  let previousSeq = snapshot.lastSeq;
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    const line = text.slice(start, nl);
    if (!isBlankBoardLine(line)) {
      const record = boardLineRecord(parseBoardLine(line, lineIndex, boardPath), lineIndex, boardPath);
      const message = parseBoardMessage(record, lineIndex, boardPath, previousSeq);
      previousSeq = message.seq;
    }
    lineIndex += 1;
    start = nl + 1;
  }
  if (previousSeq !== expectedSeq) {
    fail("invalid_board_message", `board tail seq mismatch in ${boardPath}`);
  }
}

/**
 * Verify the validated snapshot still covers the board now that we hold
 * the exclusive lock: exact identity match (including a same-content torn
 * tail), or same inode cleanly extended by valid appended lines. Any
 * other change returns false so the caller releases the lock and
 * re-validates outside it; corrupt extensions throw invalid_board_message.
 */
function boardMatchesSnapshot(
  boardPath: string,
  snapshot: BoardAppendSnapshot,
  tail: BoardTail,
  noFollow: number,
): boolean {
  if (
    tail.dev === snapshot.dev &&
    tail.ino === snapshot.ino &&
    tail.size === snapshot.size &&
    tail.mtimeMs === snapshot.mtimeMs &&
    tail.ctimeMs === snapshot.ctimeMs
  ) {
    return true;
  }
  if (
    !snapshot.reusable ||
    tail.dev !== snapshot.dev ||
    tail.ino !== snapshot.ino ||
    tail.size <= snapshot.size
  ) {
    return false;
  }
  const delta = readBoardExtension(boardPath, snapshot.size, tail.size - snapshot.size, tail, noFollow);
  if (delta === null) return false;
  validateBoardExtension(boardPath, snapshot, delta, tail.seq);
  return true;
}

/**
 * System board authors exempt from the registry check (#312): the
 * plugin-internal posts that must land even when no member record exists
 * for the name — coordinator briefs/notices (also a registered record)
 * and `monitor` alert/quota posts from `monitor_wait` (the monitor
 * member may be registered under a shard name, or not at all on legacy
 * runs). Name-based trust, like coordinator posts always were; every
 * other author must be a live registered member. The plugin's
 * identity/standing-role gates still govern WHO may use these names
 * through the tool surface.
 */
const SYSTEM_BOARD_AUTHORS: ReadonlySet<string> = new Set(["coordinator", "monitor"]);

/**
 * #634: a home channel on a post must exist in the registry and not be
 * archived ("no more posts there"). `"main"` is always present and never
 * archivable. Callers hold the board lock (append path) or the registry
 * mutator lock (add/update member).
 */
function assertOpenBoardChannel(registry: MembersFile, channel: string): void {
  if (channel === "main") return;
  const record = registry.channels.find((entry) => entry.name === channel);
  if (record === undefined) {
    fail("invalid_board_message", `unknown channel: ${channel}`);
  }
  if (record.archived) {
    fail("invalid_board_message", `channel is archived: ${channel}`);
  }
}

function appendUnderLock(
  boardPath: string,
  validated: ValidatedBoardInput,
  snapshot: BoardAppendSnapshot,
  lock: BoardLock,
  lockPath: string,
  noFollow: number,
): BoardMessage | null {
  // Re-verify ownership before allocating seq/writing: fail closed if the
  // lock was removed/replaced while we waited (CodeRabbit #111 Major).
  boardLockOwnershipCheckHookForTest?.(lockPath, "before-seq");
  assertBoardLockOwned(lock, lockPath);
  // #312/#857/#937: registry enforcement under the lock — unregistered/killed/narrator
  // (name or role) authors fail closed; corrupt members.json fails closed (#307).
  const narratorAuthor = validated.from === "narrator" || /^narrator-\d+$/.test(validated.from);
  if (narratorAuthor) fail("invalid_board_message", `board author ${validated.from} is refused: narrator is files-only and must never post to the board`);
  const registry = loadMembersUnlocked(dirname(boardPath));
  const authorRecord = registry.members.find((member) => member.name === validated.from);
  if (authorRecord?.role.trim().toLowerCase() === "narrator") {
    fail("invalid_board_message", `board author ${validated.from} is refused: narrator is files-only and must never post to the board`);
  }
  if (!SYSTEM_BOARD_AUTHORS.has(validated.from)) {
    if (authorRecord === undefined) fail("invalid_board_message", `unregistered board author: ${validated.from}`);
    if (authorRecord.state === "killed") {
      fail("invalid_board_message", `killed member cannot post to the board: ${validated.from}`);
    }
  }
  // #588: absent home channel defaults to the author member's first/home
  // channel (member.channels[0], else "main"). #634: the resolved home
  // channel must exist in the registry and not be archived — checked under
  // the lock before allocating a seq or writing the board.
  const effectiveChannel =
    validated.channel ??
    (authorRecord !== undefined && authorRecord.channels.length > 0 ? authorRecord.channels[0]! : "main");
  resolveRegistryTrailingHyphenMentions(registry, validated.mentions); dropPackageScopes(registry, validated); resolveSentinelMentions(dirname(boardPath), registry, validated.mentions); assertOpenBoardChannel(registry, effectiveChannel); assertAddressedBoardChannels(registry, validated.channels); assertAddressedBoardMentions(registry, validated.mentions, validated.allowInactiveMentions);
  // #306 + #572: appendable must imply readable, but the whole-board
  // validation (same parser/fail-closed semantics as readBoard; torn
  // unterminated tail after valid lines still heals below, garbage-only
  // fails closed per #313 and is healed only via repairBoard) already ran
  // OUTSIDE this lock in validateBoardForAppend. Under lock we only do the
  // O(1)/tail work: read the tail and verify the board is either the exact
  // validated snapshot (including an intentionally torn tail) or a clean
  // append-extension of it. A stale snapshot returns null so the caller
  // releases the lock and re-validates outside it; a corrupt extension
  // throws invalid_board_message here before any write.
  const tail = readBoardTail(boardPath, noFollow);
  if (!boardMatchesSnapshot(boardPath, snapshot, tail, noFollow)) return null;
  const nextSeq = tail.seq + 1;
  if (!Number.isSafeInteger(nextSeq) || nextSeq <= tail.seq) {
    fail("invalid_board_message", `board seq exhausted at ${tail.seq} in ${boardPath}`);
  }
  const message: BoardMessage = {
    seq: nextSeq,
    from: validated.from,
    text: validated.text,
    mentions: validated.mentions,
    channel: effectiveChannel,
    channels: validated.channels,
    kind: validated.kind,
  };
  // Ownership re-verification (token + inode) immediately before the
  // write, after the tail read: fixes #225's duplicate-seq window as far
  // as pathname locks allow (residual check-to-write race documented above).
  boardLockOwnershipCheckHookForTest?.(lockPath, "before-write");
  assertBoardLockOwned(lock, lockPath);
  appendMessageToBoard(boardPath, { ...message, time: new Date().toISOString() } as BoardMessage, tail, noFollow);
  return message;
}

/**
 * Append a message with the next `seq`. Mentions are the union of the
 * explicit `mentions` and any member `@tokens` in `text`; `@#channel`
 * tokens (text or explicit `mentions` entries) route into `channels`, and
 * the post's home `channel` defaults to `"main"`. Refuses symlinked board
 * files (opened with `O_NOFOLLOW|O_APPEND` after an `lstat` check;
 * deliberately no `O_CREAT` — {@link createRun} initializes `board.jsonl`,
 * so a missing board fails closed instead of silently restarting seq at
 * 1) and validates `run.json` via {@link loadRun} first (#230): board
 * appends only ever land in a real, published run. Core also enforces
 * the member registry (#312): the author must be a live registered
 * member (system authors `coordinator`/`monitor` excepted), a corrupt
 * `members.json` fails closed, and `kind: "done"` requires the `[done]`
 * shape (see `validateBoardInput`).
 */
export function appendBoardMessage(
  runDir: string,
  input: BoardMessageInput,
  options?: StoreOptions,
): BoardMessage {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateBoardInput(input);
  // #230: a run whose run.json is missing/corrupt refuses board posts
  // fail-closed; the board APIs never split-brain from loadRun/listRuns.
  loadRun(dir, options);

  const boardPath = join(dir, "board.jsonl");
  assertFileSafe(boardPath);
  try {
    lstatSync(boardPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") fail("not_found", `board missing: ${boardPath}`);
    fail("io", `cannot inspect board ${boardPath}: ${errorMessage(error)}`);
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lockPath = `${boardPath}.lock`;
  let snapshot = validateBoardForAppend(boardPath, lockPath, noFollow);
  for (let attempt = 0; ; attempt += 1) {
    const lock = acquireBoardLock(lockPath, noFollow);
    let outcome: BoardMessage | null;
    try {
      outcome = appendUnderLock(boardPath, validated, snapshot, lock, lockPath, noFollow);
    } finally {
      releaseBoardLock(lock, lockPath);
    }
    if (outcome !== null) return outcome;
    if (attempt >= 7) {
      fail("io", `board changed during append validation: ${boardPath}`);
    }
    // The snapshot went stale while waiting for the lock (e.g. a torn
    // tail was healed or the board was atomically replaced): re-validate
    // outside the lock and retry. Normal concurrent appends extend the
    // snapshot and are handled under lock without a full re-read.
    snapshot = validateBoardForAppend(boardPath, lockPath, noFollow);
  }
}

/**
 * Messages with `seq > sinceSeq` (default 0 = all), in board order.
 * Fail-closed lineage (#434/#323): the run gate ({@link loadRun}) runs
 * first, exactly as appends have always required — a corrupt, missing,
 * or runId-mismatched `run.json` refuses the read instead of serving
 * board content for a run `status` calls corrupt. A missing
 * `board.jsonl` is store damage (`not_found`), never an empty board:
 * {@link createRun} initializes the file before publishing `run.json`,
 * so only a present-but-empty board reads as `[]`.
 */
export function readBoard(runDir: string, sinceSeq = 0, options?: StoreOptions): BoardMessage[] {
  const since = validateSinceSeq(sinceSeq);
  const dir = assertContainedRunDir(runDir, options);
  loadRun(dir, options);
  const boardPath = join(dir, "board.jsonl");
  let content: string;
  try {
    content = decodeBoardSnapshotText(readBytesNoFollow(boardPath), boardPath);
  } catch (error) {
    // A symlinked or swapped board fails closed through the O_NOFOLLOW
    // fd read (#165); a missing board is damage, not an empty board (#160).
    if (error instanceof RunError && error.code === "not_found") {
      fail("not_found", `board missing: ${boardPath}`);
    }
    throw error;
  }
  return parseBoardContent(content, boardPath).filter((message) => message.seq > since);
}

/** Outcome of {@link repairBoard}: lines kept verbatim, lines dropped, and where the dropped lines were quarantined. */
export interface BoardRepairResult {
  kept: number;
  dropped: number;
  /** Path of the quarantine file holding the dropped lines, or null when nothing was dropped. */
  quarantinePath: string | null;
}

/**
 * Heal a corrupt board (#306): under the board lock (after the same
 * {@link loadRun} gate as appends), rewrite `board.jsonl` keeping only
 * the lines that parse as strictly-increasing board messages — in their
 * original bytes and order, seq gaps preserved — and quarantine every
 * dropped line (invalid JSON, non-object, non-increasing seq, invalid
 * fields, torn tail, or invalid UTF-8 #748) verbatim into a sibling
 * `board.jsonl.quarantine-<pid>-<rand>.log` written atomically BEFORE the
 * board rewrite. A healthy board is left byte-identical (no rewrite, no
 * quarantine file). Readers and appends fail closed on corruption until
 * this runs; after it, the board reads and appends normally, with seq
 * allocation continuing from the last kept seq. This is the ONLY heal
 * path — appends never silently drop lines.
 * #748: lines are decoded strictly per line; an invalid-UTF-8 line is
 * dropped (never kept as U+FFFD) and quarantined with its original bytes
 * and terminator, while healthy lines remain byte-verbatim in the rewrite.
 * A valid board therefore never contains invalid UTF-8 after repair.
 */
interface RawBoardLine {
  bytes: Buffer;
  terminated: boolean;
  index: number;
}

function splitRawBoardLines(content: Buffer): RawBoardLine[] {
  const rawLines: RawBoardLine[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  for (let offset = 0; offset < content.length; offset += 1) {
    if (content[offset] !== 0x0a) continue;
    rawLines.push({
      bytes: content.subarray(lineStart, offset),
      terminated: true,
      index: lineIndex,
    });
    lineIndex += 1;
    lineStart = offset + 1;
  }
  if (lineStart < content.length) {
    rawLines.push({
      bytes: content.subarray(lineStart),
      terminated: false,
      index: lineIndex,
    });
  }
  return rawLines;
}

function partitionBoardLines(
  rawLines: readonly RawBoardLine[],
  boardPath: string,
): { keptLines: RawBoardLine[]; droppedLines: RawBoardLine[] } {
  const keptLines: RawBoardLine[] = [];
  const droppedLines: RawBoardLine[] = [];
  let previousSeq = 0;
  for (const rawLine of rawLines) {
    const line = decodeUtf8Strict(rawLine.bytes);
    if (line === null) {
      droppedLines.push(rawLine);
      continue;
    }
    if (isBlankBoardLine(line)) continue;
    try {
      const record = boardLineRecord(
        parseBoardLine(line, rawLine.index, boardPath),
        rawLine.index,
        boardPath,
      );
      const message = parseBoardMessage(record, rawLine.index, boardPath, previousSeq);
      previousSeq = message.seq;
      keptLines.push(rawLine);
    } catch (error) {
      if (error instanceof RunError && error.code === "invalid_board_message") {
        droppedLines.push(rawLine);
        continue;
      }
      throw error;
    }
  }
  return { keptLines, droppedLines };
}

function serializeDroppedBoardLines(droppedLines: readonly RawBoardLine[]): Buffer {
  // #576: preserve each dropped line's original bytes and terminator
  // verbatim (a terminated line keeps its `\n`, an unterminated final
  // line gains none, invalid UTF-8 never passes through U+FFFD).
  const quarantineChunks: Buffer[] = [];
  for (const dropped of droppedLines) {
    quarantineChunks.push(dropped.bytes);
    if (dropped.terminated) quarantineChunks.push(Buffer.from([0x0a]));
  }
  return Buffer.concat(quarantineChunks);
}

function serializeKeptBoardLines(keptLines: readonly RawBoardLine[]): Buffer {
  // Kept lines stay byte-verbatim; rewritten with the historical
  // newline-terminated join behavior.
  const keptChunks: Buffer[] = [];
  for (const kept of keptLines) {
    keptChunks.push(kept.bytes, Buffer.from([0x0a]));
  }
  return Buffer.concat(keptChunks);
}

export function repairBoard(runDir: string, options?: StoreOptions): BoardRepairResult {
  const dir = assertContainedRunDir(runDir, options);
  loadRun(dir, options);
  const boardPath = join(dir, "board.jsonl");
  assertFileSafe(boardPath);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lockPath = `${boardPath}.lock`;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    assertBoardLockOwned(lock, lockPath);
    let content: Buffer;
    try {
      content = readBytesNoFollow(boardPath);
    } catch (error) {
      if (error instanceof RunError && error.code === "not_found") {
        fail("not_found", `board missing: ${boardPath}`);
      }
      throw error;
    }
    const rawLines = splitRawBoardLines(content);
    const { keptLines, droppedLines } = partitionBoardLines(rawLines, boardPath);
    if (droppedLines.length === 0) {
      return { kept: keptLines.length, dropped: 0, quarantinePath: null };
    }
    const quarantinePath = `${boardPath}.quarantine-${process.pid}-${randomBytes(6).toString("hex")}.log`;
    writeBytesAtomic(quarantinePath, serializeDroppedBoardLines(droppedLines));
    assertBoardLockOwned(lock, lockPath);
    writeBytesAtomic(boardPath, serializeKeptBoardLines(keptLines));
    return { kept: keptLines.length, dropped: droppedLines.length, quarantinePath };
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

/** Operator-supplied replacement fields for {@link repairRun} (#307). */
export interface RunRepairInput {
  /** The project the run belongs to (record `projectDir`, canonicalized on write). */
  projectDir: string;
  /** Replacement `createdAt` (Date or ISO string); defaults to now. */
  createdAt?: Date | string;
  /** Replacement `goal?` (capped like `createRun`'s). */
  goal?: string;
}

/** Outcome of {@link repairRun}: whether a record was rebuilt, and where the corrupt bytes were quarantined. */
export interface RunRepairResult {
  restored: boolean;
  /** Path of the quarantine file holding the corrupt `run.json` verbatim, or null when nothing was quarantined. */
  quarantinePath: string | null;
}

/**
 * Heal a corrupt `run.json` (#307, the repairBoard-pattern surface for the
 * run record): under the board lock, quarantine the corrupt bytes verbatim
 * to `run.json.quarantine-<pid>-<rand>.log` atomically BEFORE replacement,
 * then publish a rebuilt record (`runId` from the directory segment,
 * `projectDir`/`createdAt`/`goal` from the operator input — the originals
 * are unrecoverable from corrupt bytes, which is why they are quarantined).
 * A healthy record is left untouched (`restored: false`).
 * #753: a parseable record whose `projectDir` does not key back to the
 * store segment it lives under is corrupt (`project_mismatch`, same rule as
 * {@link listRunsDetailed}); a recorded projectDir that no longer exists
 * (ENOENT/ENOTDIR, e.g. a removed linked checkout) or whose key probe fails
 * is treated as unknown/healthy per #9 and left untouched. A mismatched
 * record heals via this same quarantine-raw-bytes + rebuild path. A MISSING
 * `run.json` fails `not_found`: only an unpublished mid-create orphan
 * (initialization files with a proven dead creator marker, or an empty
 * dir, #308) is adopted by {@link reapOrphanRunDir} + `createRun`; a
 * published run with board/members history is NOT reapable (#573) and its
 * `run.json` must be restored cautiously, never by inventing a record here
 * or routing it into the destructive reap path. Symlink/io corruption
 * fails closed without quarantining; repair via repairMembers after loadRun.
 */
function repairRunInner(
  runDir: string,
  input: RunRepairInput,
  options?: StoreOptions,
): RunRepairResult {
  const dir = assertContainedRunDir(runDir, options);
  if (typeof input !== "object" || input === null) {
    fail("invalid_input", "repairRun input must be an object with a projectDir");
  }
  const projectDirRaw = ownField(input, "projectDir");
  if (typeof projectDirRaw !== "string" || projectDirRaw.trim() === "") {
    fail("invalid_input", "repairRun projectDir must be a non-empty string");
  }
  const canonicalProject = canonicalProjectDir(projectDirRaw);
  const projectDirFailure = runRecordPathStringFailure(canonicalProject, "projectDir");
  if (projectDirFailure !== null) fail("invalid_input", projectDirFailure);
  const storeKey = basename(dirname(dir));
  if (!projectStoreKeys(canonicalProject).includes(storeKey)) {
    fail(
      "invalid_input",
      `repairRun projectDir ${boundedEcho(canonicalProject)} does not own store segment ${boundedEcho(storeKey)} of ${dir}`,
    );
  }
  const goal = ownRepairGoal(input);
  const createdAt = ownRepairCreatedAt(input);
  const runPath = join(dir, "run.json");
  return withBoardLock(dir, (lock, lockPath) => {
    try {
      if (runRecordKeysMatchStore(runPath, dir, storeKey)) return { restored: false, quarantinePath: null };
    } catch (error) {
      if (error instanceof RunError && error.code === "not_found") {
        fail(
          "not_found",
          `run.json missing in ${dir}; restore it if this is a published run (reapOrphanRunDir will refuse history-bearing dirs, #573); only proven mid-create orphans are adopted via reapOrphanRunDir/createRun (#308)`,
        );
      }
      if (!(error instanceof RunError && error.code === "invalid_json")) throw error;
    }
    const raw = readBytesNoFollow(runPath);
    const quarantinePath = `${runPath}.quarantine-${process.pid}-${randomBytes(6).toString("hex")}.log`;
    writeBytesAtomic(quarantinePath, raw);
    assertBoardLockOwned(lock, lockPath);
    const rebuilt: RunRecord = {
      runId: resolve(dir).split(sep).at(-1) as string,
      projectDir: canonicalProject,
      createdAt,
    };
    if (goal !== undefined) rebuilt.goal = goal;
    writeJsonAtomic(runPath, rebuilt);
    return { restored: true, quarantinePath };
  });
}

/**
 * Doorbell test (§4.1): does `message` wake `member`?
 *
 * Signature note: the historical `(message, member)` order is kept for
 * existing 2-arg callers; wake options are the optional third argument.
 *
 * Rules, in order:
 * - Own posts NEVER wake: member and `message.from` are normalized the
 *   same way (trim, strip leading `@`, lowercase), so author variants
 *   `Alice` / `@alice` / ` alice ` / `@@alice` all count as own (#241).
 * - Wake on a member mention: normalized mentions include `"all"` or the
 *   normalized member (exact, or a `@prefix` of a sharded `<prefix>-<n>`
 *   member name). Mentions come from the stored list and `@tokens` in text.
 * - Wake on a channel address (#587): `@#channel` wakes every member
 *   subscribed to that channel from ANY home channel, and standing-role
 *   members with `allChannels` wake on any active channel address; `@#main`
 *   is refused as a channel address (that is `@all`), and an unknown or
 *   archived addressed channel wakes nobody. Channel existence/archive
 *   state comes from `options.channels` when the caller supplies the
 *   registry; direct callers without it keep the subscribed-channel match.
 * - Wake on any post in a subscribed/visible channel when
 *   `mentionsOnly === false` (own posts and archived/unknown home channels
 *   still never wake).
 * Defaults: `mentionsOnly=true`, `subscribedChannels=["main"]`. An
 * empty/blank member fails `invalid_input` (never wake-on-everything).
 *
 * Residual ping-pong (#242/#372): own-exclusion stops an agent waking on
 * its OWN `@all`, but "coordinator posts `@all ack`" legitimately wakes
 * the completed member and that member's `@all` reply legitimately wakes
 * the coordinator. The predicate cannot distinguish a kickoff `@all`
 * from an ack `@all` (and stays a pure, counter-free predicate here);
 * the Tier-3 circuit breaker lives in the plugin's `board_wait` layer
 * (#372: consecutive-@all-only wake budget + identical-episode dedupe,
 * suppressed episodes flagged `breaker:"all-ack-loop"` on timeout).
 */
function collectWakeMentionCandidates(
  mentions: readonly string[] | undefined,
  candidates: Set<string>,
  addressedChannels: Set<string>,
): void {
  for (const mention of mentions ?? []) {
    const trimmed = mention.trim();
    if (/^@+#/.test(trimmed)) {
      const channel = normalizeChannelForCompare(trimmed);
      if (channel !== "") addressedChannels.add(channel);
      continue;
    }
    // #382: stored candidates normalize exactly like wake identities
    // (trim, strip ALL leading `@`, lowercase) so a raw stored `@@alice`
    // wakes `alice` on the direct-API path too, not only via board parse.
    candidates.add(trimHyphensEnd(normalizeWakeIdentity(mention))); // #656: stored alice- → alice
  }
}

function collectWakeChannelCandidates(
  channels: readonly string[] | undefined,
  addressedChannels: Set<string>,
): void {
  for (const channel of channels ?? []) {
    const normalized = normalizeChannelForCompare(channel);
    if (normalized !== "") addressedChannels.add(normalized);
  }
}

function wakeSubscribedChannels(options?: WakesMemberOptions): Set<string> {
  const subscribed = new Set<string>();
  for (const channel of options?.subscribedChannels ?? ["main"]) {
    const normalized = normalizeChannelForCompare(channel);
    if (normalized !== "") subscribed.add(normalized);
  }
  return subscribed;
}

function wakeChannelKnownOpen(channel: string, options?: WakesMemberOptions): boolean {
  if (channel === "main") return true;
  if (options?.channels === undefined) return true;
  const record = options.channels.find((entry) => normalizeChannelForCompare(entry.name) === channel);
  return record !== undefined && record.archived !== true;
}

function wakesOnAddressedChannel(
  addressedChannels: ReadonlySet<string>,
  subscribed: ReadonlySet<string>,
  allChannels: boolean,
  options?: WakesMemberOptions,
): boolean {
  for (const addressed of addressedChannels) {
    if (addressed === "main") continue;
    if (!wakeChannelKnownOpen(addressed, options)) continue;
    if (subscribed.has(addressed) || allChannels) return true;
  }
  return false;
}

export function wakesMember(
  message: Pick<BoardMessage, "text"> & {
    mentions?: readonly string[];
    from?: string;
    channel?: string;
    channels?: readonly string[];
  },
  member: string,
  options?: WakesMemberOptions,
): boolean {
  const target = requireWakeMember(member);
  // Own-post exclusion (#241): normalized author compare, all `@` variants.
  if (message.from !== undefined && normalizeWakeIdentity(message.from) === target) {
    return false;
  }
  const candidates = new Set<string>();
  const addressedChannels = new Set<string>();
  collectWakeMentionCandidates(message.mentions, candidates, addressedChannels);
  for (const mention of mentionsFromText(message.text)) {
    candidates.add(mention);
  }
  collectWakeChannelCandidates(message.channels, addressedChannels);
  for (const channel of channelsFromText(message.text)) {
    addressedChannels.add(channel);
  }
  if (candidates.has("all") || candidates.has(target)) return true;
  for (const candidate of candidates) {
    if (candidate !== "" && target.startsWith(`${candidate}-`)) return true;
  }
  const messageChannel = normalizeChannelForCompare(message.channel ?? "main") || "main";
  const subscribed = wakeSubscribedChannels(options);
  const allChannels = options?.allChannels === true;
  if (wakesOnAddressedChannel(addressedChannels, subscribed, allChannels, options)) return true;
  const mentionsOnly = options?.mentionsOnly ?? true;
  if (mentionsOnly !== false) return false;
  return (subscribed.has(messageChannel) || allChannels) && wakeChannelKnownOpen(messageChannel, options);
}

/**
 * The WAKE-filtered view: messages that wake `member` after `sinceSeq`,
 * excluding the member's own posts. This is what `board_wait` parks on.
 * (Visibility is {@link readBoardForMember} — do not confuse the two, #251.)
 * Call forms: `messagesFor(member, messages, sinceSeq?)`,
 * `messagesFor(member, sinceSeq, runDir)`, or `messagesFor(member, runDir,
 * sinceSeq?)`; the optional fifth argument carries wake options. In the
 * runDir forms with no explicit wake options, wake options are derived
 * from the Tier 3A member registry (legacy defaults when the member is
 * absent from a present registry; missing/corrupt members.json fails
 * closed — `not_found`/`invalid_json`/`invalid_member`, #448).
 */
export function messagesFor(
  member: string,
  messagesOrSinceOrRunDir: readonly BoardMessage[] | number | string,
  sinceSeqOrRunDir: number | string = 0,
  options?: StoreOptions,
  wakeOptions?: WakesMemberOptions,
): BoardMessage[] {
  // Fail fast on a blank member even when there is nothing to filter
  // (filtering an empty list would never call wakesMember).
  requireWakeMember(member);
  let messages: readonly BoardMessage[];
  let sinceSeq: number;
  let runDirForRegistry: string | undefined;
  if (Array.isArray(messagesOrSinceOrRunDir)) {
    messages = messagesOrSinceOrRunDir;
    if (typeof sinceSeqOrRunDir !== "number") {
      fail("invalid_input", "messagesFor(member, messages, sinceSeq) requires a numeric sinceSeq");
    }
    sinceSeq = sinceSeqOrRunDir;
  } else if (typeof messagesOrSinceOrRunDir === "number") {
    if (typeof sinceSeqOrRunDir !== "string") {
      fail("invalid_input", "messagesFor(member, sinceSeq, runDir) requires a runDir string");
    }
    sinceSeq = messagesOrSinceOrRunDir;
    runDirForRegistry = sinceSeqOrRunDir;
    messages = readBoard(sinceSeqOrRunDir, validateSinceSeq(sinceSeq), options);
  } else if (typeof messagesOrSinceOrRunDir === "string") {
    if (typeof sinceSeqOrRunDir !== "number") {
      fail("invalid_input", "messagesFor(member, runDir, sinceSeq) requires a numeric sinceSeq");
    }
    sinceSeq = sinceSeqOrRunDir;
    runDirForRegistry = messagesOrSinceOrRunDir;
    messages = readBoard(messagesOrSinceOrRunDir, validateSinceSeq(sinceSeq), options);
  } else {
    fail("invalid_input", "messagesFor requires (member, messages, sinceSeq?), (member, sinceSeq, runDir), or (member, runDir, sinceSeq?)");
  }
  validateSinceSeq(sinceSeq);
  // Tier 3A registry derivation (runDir forms only): with no explicit wake
  // options, derive them from members.json (absent member in a present
  // registry = legacy defaults mentionsOnly=true/["main"]); a missing
  // (#448 not_found) or corrupt members.json fails closed here via
  // loadMembers. An explicit wakeOptions argument wins and the registry
  // is not consulted. The array form never touches the registry.
  let effectiveWakeOptions = wakeOptions;
  if (effectiveWakeOptions === undefined && runDirForRegistry !== undefined) {
    const registry = loadMembers(runDirForRegistry, options);
    const derived = registryWakeFor(registry, member);
    effectiveWakeOptions = {
      mentionsOnly: derived.mentionsOnly,
      subscribedChannels: derived.subscribedChannels,
      allChannels: derived.allChannels,
      channels: derived.channels,
    };
  }
  // wakesMember performs the normalized own-post exclusion (#241), so this
  // filter needs no separate raw-author compare.
  return messages.filter(
    (message) => message.seq > sinceSeq && wakesMember(message, member, effectiveWakeOptions),
  );
}

/**
 * VISIBILITY read for a run dir (#251 split): returns ALL messages with
 * `seq > sinceSeq`, NOT wake-filtered. A member reading a peer's brief that
 * was addressed to someone else is the canonical case — `#seq` references
 * must resolve for every member. The wake-filtered doorbell view is
 * {@link messagesFor}. The `member` argument is kept for signature
 * compatibility (and validated non-blank) but does not filter the result.
 */
export function readBoardForMember(
  runDir: string,
  member: string,
  sinceSeq = 0,
  options?: StoreOptions,
): BoardMessage[] {
  requireWakeMember(member);
  return readBoard(runDir, validateSinceSeq(sinceSeq), options);
}

/**
 * Channel-scoped visibility read (#318): messages with `seq > sinceSeq`
 * whose HOME channel (`message.channel`, default `"main"`) equals
 * `channel`. The wildcard `"*"` reads every channel (the agy
 * `read_board{channel:"*"}` form). The channel argument is normalized for
 * comparison (trim, `@#`/`@`/`#` strip, lowercase — same leniency as the
 * wake path) and must then be a valid channel name; blank/invalid values
 * fail `invalid_input`. This is a visibility filter over the single
 * global-seq board: seqs stay global, so callers must not advance a
 * global `lastReadSeq` receipt from a channel-filtered max seq (plugin
 * `board_read` honours that by not receipting filtered reads).
 */
export function readBoardForChannel(
  runDir: string,
  channel: string,
  sinceSeq = 0,
  options?: StoreOptions,
): BoardMessage[] {
  if (typeof channel !== "string" || channel.trim() === "") {
    fail("invalid_input", "channel must be a non-empty channel name or \"*\"");
  }
  const since = validateSinceSeq(sinceSeq);
  const messages = readBoard(runDir, since, options);
  const trimmed = channel.trim();
  if (trimmed === "*") return messages;
  const wanted = normalizeChannelForCompare(trimmed);
  if (wanted === "" || !CHANNEL_PATTERN.test(wanted)) {
    fail("invalid_input", `channel is not a valid channel name: ${boundedEcho(channel)}`);
  }
  return messages.filter((message) => normalizeChannelForCompare(message.channel ?? "main") === wanted);
}

// ---------------------------------------------------------------------------
// Member registry: members.json + channels + delivery receipts (Tier 3A, §3.1)
// ---------------------------------------------------------------------------
//
// Error codes for this section: corrupt JSON in members.json fails
// `invalid_json` (same as run.json reads); every other members.json shape
// or member-input validation failure — wrong shape, `version !== 1`,
// unknown/duplicate/killed member, reserved or malformed name, invalid
// patch field/value, unknown or archived channel, refusal to rebind or
// to reuse a killed name — fails `invalid_member`. Containment/symlink/
// io failures keep their existing codes. A MISSING members.json fails
// `not_found` (#448, mirroring the #434 board rule): createRun always
// writes the registry before publishing run.json, so absence is store
// damage, never a healthy-empty registry. A present file with an empty
// members list loads fine; a present-but-corrupt file is never silently
// treated as empty.
//
// Serialization: every mutating op load-modify-writes under the SAME board
// lock core already uses for appends (`<boardPath>.lock`, derived from the
// runDir), writing via the atomic tmp+rename helper. Internal helpers are
// unlocked and must never call another mutating members op while the lock
// is held (that would deadlock against our own lock file). createRun
// writes the initial file directly: the dir is fresh, so no lock exists.
//
// Kill authority (who may kill whom) is NOT enforced here: core records
// `parentMember` for the plugin (Tier 3D1) to enforce; markMemberKilled
// itself only records the kill.

export type MemberState = "waiting" | "working" | "stopped" | "killed" | "error";
export type WorkspaceMode = "inherit" | "share" | "branch";

export interface MemberModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface MemberWorkspace {
  mode: WorkspaceMode;
  path?: string;
  branch?: string;
  baseHead?: string;
  dirtyAtAdd?: boolean;
  /**
   * Last refreshed uncommitted-work state surveyed by
   * `refreshMemberWorkspace` (#332; guard survey also covers
   * skip-worktree modifications and, in fresh share/branch workspaces,
   * ignored files — #663 P3; the inherit project survey covers
   * skip-worktree but not ignored files — #658). Absent on
   * legacy/never-dirty inherit records = unknown. A dirty workspace is
   * never landed: `landMemberWorkspace` reports `landed=false` while
   * dirty even at `commitsAhead=0`, and the plugin kill guard refuses a
   * non-force kill of a dirty workspace.
   */
  dirty?: boolean;
  commitsAhead?: number;
  landed?: boolean;
  /**
   * Workspace HEAD commit sha recorded when `markWorkspaceLanded` marked
   * the workspace landed (#525; member branch tip in branch mode, #663).
   * Refresh revalidates `landed` against the live workspace HEAD (branch
   * tip in branch mode) and remove revalidates the share branch tip
   * against this marker, so later unmerged commits reopen the land guard
   * instead of staying sticky-landed. Absent on legacy records (fails
   * closed: landed:true alone is not trusted).
   */
  landedHead?: string;
  /**
   * Reflog head SHAs an explicit landing acknowledged (#1320 follow-up):
   * a commit amended after landing leaves its pre-amend SHA in the
   * reflog only, and that SHA is not an ancestor of the amended pin —
   * without this record the next refresh would clear the landing and
   * count the acknowledged rewrite twice. Refresh treats reflog SHAs
   * at-or-ancestors of these heads as accounted; later sole-copy
   * reflog commits stay protected. Absent on legacy records.
   */
  landedReflogHeads?: string[];
  /**
   * Owning checkout root the workspace was created under (canonical
   * project dir at creation). Runs resolve across linked worktrees, so
   * creation may happen under a caller checkout different from
   * run.json's projectDir; removal validates against this persisted
   * owner (absent on legacy records = run.json root).
   */
  rootDir?: string;
}

export interface MemberRecord {
  name: string;
  role: string;
  parentMember: string | null;
  state: MemberState;
  sessionID: string | null;
  agent: string | null;
  model: MemberModelRef | null;
  workspace: MemberWorkspace;
  /** Explicit subscriptions only; "main" is implicit at wake/read time. */
  channels: string[];
  mentionsOnly: boolean;
  createdSeq: number;
  lastReadSeq: number;
  lastPostSeq: number | null;
  parkedSinceSeq: number | null;
  /**
   * Operator/coordinator-DECLARED total token allowance for this member's
   * session (Tier 3E, §Q6/Q6c — despite the name it is a declared TOTAL
   * budget, not a remaining balance, and not a host-reported quota: the
   * host exposes no per-model remaining-allowance surface). The monitor
   * warns when the member's cumulative session tokens (session.get
   * extraction, cached tokens included) reach it. Absent = unknown, no
   * warning. Distinct from {@link assertModelAvailable}'s caller-supplied
   * *remaining* number (see its doc).
   */
  quotaRemaining?: number;
  /** Opt-in auto-resume of a stopped bound member on a direct board mention (#1348). */
  autoResume?: boolean;
  /** Number of auto-resume prompts performed so far (#1348, default 0). */
  autoResumeCount?: number;
  /** Maximum auto-resume prompts allowed (#1348, integer 1..20, default 3). */
  maxAutoResumes?: number;
  /** Epoch ms of the last auto-resume prompt for the 5000ms cooldown (#1348). */
  lastAutoResumeAt?: number;
  /** Opt-in per-member worker MCP isolation (#1349, default false). */
  isolated?: boolean;
  /**
   * Set for a person's own conversation that joined the swarm: the agent it
   * ran before. Such a member is let go, never deleted, when it leaves.
   */
  joinedFrom?: string;
  /** Set once such a conversation runs its own agent again. */
  released?: true;
  createdAt: string;
  updatedAt: string;
  killedAt?: string;
}

export interface ChannelRecord {
  name: string;
  topic: string;
  creator: string;
  archived: boolean;
}

export interface MembersFile {
  version: 1;
  members: MemberRecord[];
  channels: ChannelRecord[];
}

/** Store options plus the §createRun clock pattern (`now`, Date or ISO string). */
export interface MembersOptions extends StoreOptions {
  now?: Date | string;
}

/** `bindMemberSession` options: the clock plus an optional role update (#586). */
export interface BindMemberSessionOptions extends MembersOptions {
  role?: string;
}

export interface AddMemberInput {
  name: string;
  role?: string;
  parentMember?: string | null;
  model?: MemberModelRef | null;
  /** Partial/mode-only accepted in 3A; Tier 3B fills the workspace fields. */
  workspace?: Partial<MemberWorkspace>;
  channels?: readonly string[];
  mentionsOnly?: boolean;
  createdSeq?: number;
  sessionID?: string | null;
  agent?: string | null;
  quotaRemaining?: number;
  autoResume?: boolean;
  autoResumeCount?: number;
  maxAutoResumes?: number;
  lastAutoResumeAt?: number;
  isolated?: boolean;
  joinedFrom?: string;
}

export type UpdateMemberPatch = Partial<
  Pick<
    MemberRecord,
    | "state"
    | "model"
    | "channels"
    | "mentionsOnly"
    | "lastReadSeq"
    | "lastPostSeq"
    | "parkedSinceSeq"
    | "workspace"
    | "quotaRemaining"
    | "autoResume"
    | "autoResumeCount"
    | "maxAutoResumes"
    | "lastAutoResumeAt"
    | "isolated"
  >
>;

export interface CreateChannelInput {
  name: string;
  topic?: string;
  creator?: string;
}

const STANDING_ROLE_NAMES: ReadonlySet<string> = new Set(["coordinator", "narrator", "monitor", "verifier"]);

/** Standing role that owns a member name, including verifier/monitor/narrator shards (#605). */
export function standingRoleOfName(name: string): string | null {
  if (STANDING_ROLE_NAMES.has(name)) return name;
  return /^(verifier|monitor|narrator)-\d+$/.exec(name)?.[1] ?? null;
}

/** Role shape, shared with the CLI `add --role` gate (#544): lowercase-led `[a-z0-9-]`, max 32 chars. */
export const ROLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MEMBER_STATES: readonly MemberState[] = ["waiting", "working", "stopped", "killed", "error"];
const WORKSPACE_MODES: readonly WorkspaceMode[] = ["inherit", "share", "branch"];
const RESERVED_MEMBER_NAMES: ReadonlySet<string> = new Set(["all", "coordinator"]);
const RESERVED_CHANNEL_NAMES: ReadonlySet<string> = new Set(["main", "all", "here"]);

/** #633: registration-reserved member names (`all`, `coordinator`, `coordinator-*`). */
export function isReservedMemberName(name: string): boolean {
  return RESERVED_MEMBER_NAMES.has(name) || name.startsWith("coordinator-");
}

/** #633: creation-reserved channel names (`main`, `all`, `here`). */
export function isReservedChannelName(name: string): boolean {
  return RESERVED_CHANNEL_NAMES.has(name);
}

/**
 * #587: standing roles with all-channel visibility/wakes: coordinator,
 * narrator and monitor (by role or standing name form, including fan-out
 * `narrator-N` / `monitor-N` shards).
 */
export function isAllChannelMember(member: Pick<MemberRecord, "name" | "role">): boolean {
  const role = member.role.trim().toLowerCase();
  if (role === "coordinator" || role === "narrator" || role === "monitor") return true;
  const name = member.name.trim().toLowerCase();
  return (
    name === "coordinator" ||
    name === "narrator" ||
    name === "monitor" ||
    /^narrator-\d+$/.test(name) ||
    /^monitor-\d+$/.test(name)
  );
}

const UPDATE_MEMBER_FIELDS: ReadonlySet<string> = new Set([
  "state",
  "model",
  "channels",
  "mentionsOnly",
  "lastReadSeq",
  "lastPostSeq",
  "parkedSinceSeq",
  "workspace",
  "quotaRemaining",
  "autoResume",
  "autoResumeCount",
  "maxAutoResumes",
  "lastAutoResumeAt",
  "isolated",
]);

function failInvalidMember(message: string): never {
  return fail("invalid_member", message);
}

function mainChannelRecord(): ChannelRecord {
  return { name: "main", topic: "", creator: "coordinator", archived: false };
}

/**
 * The trusted coordinator registry record, written by createRun at
 * initialization (internal helper — the public addMember path refuses the
 * reserved name forever). Stall detection (detectStall/monitor_wait)
 * consumes this record's state/receipts so the actual coordinator is a
 * watcher like any other member: `waiting` until it posts (board_post
 * receipt flips it to `working`) or parks in board_wait. It never binds a
 * host session (sessionID stays null; the plugin skips first-touch
 * binding for it), and `swarm_kill` refuses it.
 */
function coordinatorMemberRecord(createdAt: string): MemberRecord {
  return {
    name: "coordinator",
    role: "coordinator",
    parentMember: null,
    state: "waiting",
    sessionID: null,
    agent: null,
    model: null,
    workspace: { mode: "inherit" },
    channels: [],
    mentionsOnly: true,
    createdSeq: 0,
    lastReadSeq: 0,
    lastPostSeq: null,
    parkedSinceSeq: null,
    createdAt,
    updatedAt: createdAt,
  };
}

function initialMembersFile(createdAt: string): MembersFile {
  // #10 defense in depth: a bad clock must never be persisted into
  // members.json even if a future caller bypasses resolveCreatedAt/loadRun.
  const validatedCreatedAt = requireRegistryString(createdAt, "createdAt");
  return {
    version: 1,
    members: [coordinatorMemberRecord(validatedCreatedAt)],
    channels: [mainChannelRecord()],
  };
}

function membersFilePath(dir: string): string {
  return join(dir, "members.json");
}

function requireRegistryMemberName(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !MEMBER_PATTERN.test(raw)) {
    return failInvalidMember(`${what} is not a valid member name: ${boundedEcho(raw)}`);
  }
  return raw;
}

function requireRegistryChannelName(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !CHANNEL_PATTERN.test(raw)) {
    return failInvalidMember(`${what} is not a valid channel name: ${boundedEcho(raw)}`);
  }
  return raw;
}

function requireNonNegativeInt(raw: unknown, what: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    return failInvalidMember(`${what} must be a non-negative safe integer: ${boundedEcho(raw)}`);
  }
  return raw;
}

function requireNullableSeq(raw: unknown, what: string): number | null {
  if (raw === null) return null;
  return requireNonNegativeInt(raw, what);
}

/** C0 controls + DEL + C1 controls (U+0080-U+009F): never valid inside a persisted registry string (#412/#860). */
function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? 0;
    if (code < 32 || (code >= 0x80 && code <= 0x9f) || code === 127) return true;
  }
  return false;
}

/**
 * Shared registry/model-ref string rules (#412/#410/#566): non-empty after
 * trim, single-line (no C0/DEL control chars), and at most
 * {@link MAX_REGISTRY_STRING_BYTES} UTF-8 bytes. Returns the failure
 * message or null when valid, so the member-registry write path
 * (`invalid_member`) and the `run.json` read path (`invalid_json`) enforce
 * the exact same shape under their own failure code.
 */
function boundedRegistryStringFailure(
  raw: unknown,
  what: string,
  maxBytes: number,
): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return `${what} must be a non-empty string`;
  // #412: CR/LF/control characters would forge lines in line-oriented
  // renderings (swarm_status) and leak into host session calls — refused
  // here so every registry string (model refs included) is single-line.
  if (hasControlChars(raw)) {
    return `${what} must not contain control characters: ${boundedEcho(raw)}`;
  }
  // #410/#752: registry strings persist JSON-escaped in members.json and are
  // re-parsed on hot paths — cap them by persisted JSON-escaped string bytes.
  const bytes = persistedJsonStringBytes(raw);
  if (bytes > maxBytes) {
    return `${what} must be at most ${maxBytes} bytes (persisted JSON string bytes, got ${bytes})`;
  }
  return null;
}

function registryStringFailure(raw: unknown, what: string): string | null {
  return boundedRegistryStringFailure(raw, what, MAX_REGISTRY_STRING_BYTES);
}

function runRecordPathStringFailure(raw: unknown, what: string): string | null {
  return boundedRegistryStringFailure(raw, what, MAX_RUN_RECORD_PATH_BYTES);
}

function requireRegistryString(raw: unknown, what: string): string {
  const failure = registryStringFailure(raw, what);
  if (failure !== null) return failInvalidMember(failure);
  return raw as string;
}

function parseModelRef(raw: unknown, what: string): MemberModelRef | null {
  if (raw === null) return null;
  if (!isRecord(raw)) return failInvalidMember(`${what} must be an object or null`);
  const id = requireRegistryString(ownField(raw, "id"), `${what}.id`);
  const providerID = requireRegistryString(ownField(raw, "providerID"), `${what}.providerID`);
  const out: MemberModelRef = Object.assign(Object.create(null) as object, { id, providerID }) as MemberModelRef;
  const variant = ownField(raw, "variant");
  if (variant !== undefined) {
    out.variant = requireRegistryString(variant, `${what}.variant`);
  }
  return out;
}

function readOptionalWorkspaceBoolean(
  raw: Record<string, unknown>,
  key: string,
  what: string,
): boolean | undefined {
  const value = ownField(raw, key);
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") return failInvalidMember(`${what}.${key} must be a boolean`);
  return value;
}

function assignWorkspaceCoreFields(
  raw: Record<string, unknown>,
  what: string,
  out: Partial<MemberWorkspace>,
): void {
  const mode = ownField(raw, "mode");
  if (mode !== undefined) {
    out.mode = requireEnum<WorkspaceMode>("invalid_member", mode, WORKSPACE_MODES, `${what}.mode`);
  }
  const path = ownField(raw, "path");
  if (path !== undefined) out.path = requireRunRecordPathString(path, `${what}.path`);
  const branch = ownField(raw, "branch");
  if (branch !== undefined) out.branch = requireRunRecordPathString(branch, `${what}.branch`);
  const baseHead = ownField(raw, "baseHead");
  if (baseHead !== undefined) out.baseHead = requireRegistryString(baseHead, `${what}.baseHead`);
}

function assignWorkspaceStateFields(
  raw: Record<string, unknown>,
  what: string,
  out: Partial<MemberWorkspace>,
): void {
  const dirtyAtAdd = readOptionalWorkspaceBoolean(raw, "dirtyAtAdd", what);
  if (dirtyAtAdd !== undefined) out.dirtyAtAdd = dirtyAtAdd;
  const dirty = readOptionalWorkspaceBoolean(raw, "dirty", what);
  if (dirty !== undefined) out.dirty = dirty;
  const commitsAhead = ownField(raw, "commitsAhead");
  if (commitsAhead !== undefined) {
    out.commitsAhead = requireNonNegativeInt(commitsAhead, `${what}.commitsAhead`);
  }
  const landed = readOptionalWorkspaceBoolean(raw, "landed", what);
  if (landed !== undefined) out.landed = landed;
}

function parseLandedReflogHeads(
  rawHeads: unknown,
  what: string,
): string[] {
  if (!Array.isArray(rawHeads)) return failInvalidMember(`${what}.landedReflogHeads must be an array`);
  if (rawHeads.length > 100) {
    return failInvalidMember(`${what}.landedReflogHeads must contain at most 100 entries`);
  }
  const heads: string[] = [];
  for (const entry of rawHeads) {
    const head = requireRegistryString(entry, `${what}.landedReflogHeads`);
    if (!GIT_SHA_PATTERN.test(head)) return failInvalidMember(`${what}.landedReflogHeads entry is not a git sha`);
    const lowered = head.toLowerCase();
    if (!heads.includes(lowered)) heads.push(lowered);
  }
  return heads;
}

function assignWorkspaceLandingFields(
  raw: Record<string, unknown>,
  what: string,
  out: Partial<MemberWorkspace>,
): void {
  const landedHead = ownField(raw, "landedHead");
  if (landedHead !== undefined) {
    out.landedHead = requireRegistryString(landedHead, `${what}.landedHead`);
  }
  const rawHeads = ownField(raw, "landedReflogHeads");
  if (rawHeads !== undefined) {
    out.landedReflogHeads = parseLandedReflogHeads(rawHeads, what);
  }
  const rootDir = ownField(raw, "rootDir");
  if (rootDir !== undefined) out.rootDir = requireRunRecordPathString(rootDir, `${what}.rootDir`);
}

function parseWorkspacePresentFields(
  raw: Record<string, unknown>,
  what: string,
): Partial<MemberWorkspace> {
  const out: Partial<MemberWorkspace> = Object.create(null) as Partial<MemberWorkspace>;
  assignWorkspaceCoreFields(raw, what, out);
  assignWorkspaceStateFields(raw, what, out);
  assignWorkspaceLandingFields(raw, what, out);
  return out;
}

function parseWorkspaceInput(raw: unknown): MemberWorkspace {
  if (raw === undefined) return Object.assign(Object.create(null) as object, { mode: "inherit" }) as MemberWorkspace;
  if (!isRecord(raw)) return failInvalidMember("workspace must be an object");
  return Object.assign(Object.create(null) as object, { mode: "inherit", ...parseWorkspacePresentFields(raw, "workspace") }) as MemberWorkspace;
}

function parseStoredWorkspace(raw: unknown, what: string): MemberWorkspace {
  if (!isRecord(raw)) return failInvalidMember(`${what} must be an object`);
  const fields = parseWorkspacePresentFields(raw, what);
  if (fields.mode === undefined) return failInvalidMember(`${what}.mode is required`);
  return Object.assign(Object.create(null) as object, fields) as MemberWorkspace;
}

function parseChannelList(raw: unknown, what: string): string[] {
  if (!Array.isArray(raw)) return failInvalidMember(`${what} must be an array of channel names`);
  if (raw.length > MAX_MEMBER_CHANNELS) {
    return failInvalidMember(`${what} must contain at most ${MAX_MEMBER_CHANNELS} channels (got ${raw.length})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    const name = requireRegistryChannelName(entry, what);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * #634: every channel a member is added/updated with must exist in the
 * registry and not be archived (`"main"` always exists and is allowed).
 * Called inside the registry mutator so a refusal leaves no partial record
 * or change.
 */
function assertMemberChannelsRegistered(registry: MembersFile, channels: readonly string[]): void {
  for (const channel of channels) {
    if (channel === "main") continue;
    const record = registry.channels.find((entry) => entry.name === channel);
    if (record === undefined) {
      return failInvalidMember(`unknown channel: ${channel}`);
    }
    if (record.archived) {
      return failInvalidMember(`channel is archived: ${channel}`);
    }
  }
}

function parseQuotaRemaining(raw: unknown, what: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return failInvalidMember(`${what} must be a finite number >= 0: ${boundedEcho(raw)}`);
  }
  return raw;
}

function parseMaxAutoResumes(raw: unknown, what: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 20) {
    return failInvalidMember(`${what} must be an integer in 1..20: ${boundedEcho(raw)}`);
  }
  return raw;
}

function cloneMember(member: MemberRecord): MemberRecord {
  return Object.assign(Object.create(null) as object, {
    ...member,
    model: member.model === null ? null : (Object.assign(Object.create(null) as object, member.model) as MemberModelRef),
    workspace: Object.assign(Object.create(null) as object, member.workspace) as MemberWorkspace,
    channels: [...member.channels],
  }) as MemberRecord;
}

function applyStoredJoinFields(raw: Record<string, unknown>, member: MemberRecord, what: string): void {
  const joinedFromRaw = ownField(raw, "joinedFrom");
  if (joinedFromRaw !== undefined) {
    if (typeof joinedFromRaw !== "string" || !isAgentName(joinedFromRaw)) failInvalidMember(`${what}.joinedFrom must be an agent name`);
    member.joinedFrom = joinedFromRaw;
  }
  const releasedRaw = ownField(raw, "released");
  if (releasedRaw !== undefined) {
    if (releasedRaw !== true) failInvalidMember(`${what}.released must be true`);
    member.released = true;
  }
}

function applyStoredMemberOptionalFields(raw: Record<string, unknown>, member: MemberRecord, what: string): void {
  const quotaRaw = ownField(raw, "quotaRemaining");
  if (quotaRaw !== undefined) {
    member.quotaRemaining = parseQuotaRemaining(quotaRaw, `${what}.quotaRemaining`);
  }
  const autoResumeRaw = ownField(raw, "autoResume");
  if (autoResumeRaw !== undefined) {
    if (typeof autoResumeRaw !== "boolean") failInvalidMember(`${what}.autoResume must be a boolean`);
    member.autoResume = autoResumeRaw;
  }
  const autoResumeCountRaw = ownField(raw, "autoResumeCount");
  if (autoResumeCountRaw !== undefined) {
    member.autoResumeCount = requireNonNegativeInt(autoResumeCountRaw, `${what}.autoResumeCount`);
  }
  const maxAutoResumesRaw = ownField(raw, "maxAutoResumes");
  if (maxAutoResumesRaw !== undefined) {
    member.maxAutoResumes = parseMaxAutoResumes(maxAutoResumesRaw, `${what}.maxAutoResumes`);
  }
  const lastAutoResumeAtRaw = ownField(raw, "lastAutoResumeAt");
  if (lastAutoResumeAtRaw !== undefined) {
    member.lastAutoResumeAt = requireNonNegativeInt(lastAutoResumeAtRaw, `${what}.lastAutoResumeAt`);
  }
  const isolatedRaw = ownField(raw, "isolated");
  if (isolatedRaw !== undefined) {
    if (typeof isolatedRaw !== "boolean") failInvalidMember(`${what}.isolated must be a boolean`);
    member.isolated = isolatedRaw;
  }
  applyStoredJoinFields(raw, member, what);
  const killedAtRaw = ownField(raw, "killedAt");
  if (killedAtRaw !== undefined) {
    member.killedAt = requireRegistryString(killedAtRaw, `${what}.killedAt`);
  }
}

function parseStoredMember(raw: unknown, index: number, path: string): MemberRecord {
  const what = `members[${index}] in ${path}`;
  if (!isRecord(raw)) return failInvalidMember(`${what} is not an object`);
  const name = requireRegistryMemberName(ownField(raw, "name"), `${what}.name`);
  const roleRaw = ownField(raw, "role");
  // Trusted coordinator record (createRun registers it internally; see
  // coordinatorMemberRecord): the reserved name parses ONLY as the exact
  // coordinator/role-coordinator pair. Public addMember still refuses the
  // reserved names forever (validateAddMemberInput).
  const trustedCoordinator = name === "coordinator" && roleRaw === "coordinator";
  if (isReservedMemberName(name) && !trustedCoordinator) {
    return failInvalidMember(`${what}.name "${name}" is reserved`);
  }
  if (typeof roleRaw !== "string" || !ROLE_PATTERN.test(roleRaw)) {
    return failInvalidMember(`${what}.role is not a valid role: ${boundedEcho(roleRaw)}`);
  }
  const parentRaw = ownField(raw, "parentMember");
  const parentMember =
    parentRaw === null ? null : requireRegistryMemberName(parentRaw, `${what}.parentMember`);
  const state = requireEnum<MemberState>("invalid_member", ownField(raw, "state"), MEMBER_STATES, `${what}.state`);
  const sessionRaw = ownField(raw, "sessionID");
  const sessionID = sessionRaw === null ? null : requireRegistryString(sessionRaw, `${what}.sessionID`);
  const agentRaw = ownField(raw, "agent");
  const agent = agentRaw === null ? null : requireRegistryString(agentRaw, `${what}.agent`);
  const model = parseModelRef(ownField(raw, "model"), `${what}.model`);
  const workspace = parseStoredWorkspace(ownField(raw, "workspace"), `${what}.workspace`);
  const channels = parseChannelList(ownField(raw, "channels"), `${what}.channels`);
  if (typeof ownField(raw, "mentionsOnly") !== "boolean") {
    return failInvalidMember(`${what}.mentionsOnly must be a boolean`);
  }
  const member: MemberRecord = {
    name,
    role: roleRaw,
    parentMember,
    state,
    sessionID,
    agent,
    model,
    workspace,
    channels,
    mentionsOnly: ownField(raw, "mentionsOnly") as boolean,
    createdSeq: requireNonNegativeInt(ownField(raw, "createdSeq"), `${what}.createdSeq`),
    lastReadSeq: requireNonNegativeInt(ownField(raw, "lastReadSeq"), `${what}.lastReadSeq`),
    lastPostSeq: requireNullableSeq(ownField(raw, "lastPostSeq"), `${what}.lastPostSeq`),
    parkedSinceSeq: requireNullableSeq(ownField(raw, "parkedSinceSeq"), `${what}.parkedSinceSeq`),
    createdAt: requireRegistryString(ownField(raw, "createdAt"), `${what}.createdAt`),
    updatedAt: requireRegistryString(ownField(raw, "updatedAt"), `${what}.updatedAt`),
  };
  applyStoredMemberOptionalFields(raw, member, what);
  return Object.assign(Object.create(null) as object, member) as MemberRecord;
}

function parseStoredChannel(raw: unknown, index: number, path: string): ChannelRecord {
  const what = `channels[${index}] in ${path}`;
  if (!isRecord(raw)) return failInvalidMember(`${what} is not an object`);
  const name = requireRegistryChannelName(ownField(raw, "name"), `${what}.name`);
  if (isReservedChannelName(name) && name !== "main") return failInvalidMember(`${what}.name "${name}" is reserved`); // #757
  const topic = ownField(raw, "topic"); if (typeof topic !== "string") return failInvalidMember(`${what}.topic must be a string`);
  if (hasControlChars(topic)) return failInvalidMember(`${what}.topic must not contain control characters`);
  // #1118: legacy pre-#752 writers bounded topics by raw UTF-8 bytes, so
  // the read path accepts that legacy bound (new writes enforce persisted JSON).
  const topicRawBytes = byteLength(topic);
  if (topicRawBytes > MAX_CHANNEL_TOPIC_BYTES) return failInvalidMember(
    `${what}.topic must be at most ${MAX_CHANNEL_TOPIC_BYTES} bytes (UTF-8, got ${topicRawBytes})`,
  );
  const creator = requireRegistryMemberName(ownField(raw, "creator"), `${what}.creator`); // #751: member rules, not channel rules
  if (isReservedMemberName(creator) && creator !== "coordinator") return failInvalidMember(`${what}.creator "${creator}" is reserved`);
  const archived = ownField(raw, "archived"); if (typeof archived !== "boolean") return failInvalidMember(`${what}.archived must be a boolean`);
  if (name === "main" && archived) { return failInvalidMember(`${what}.name "main" cannot be archived`); }
  return { name, topic, creator, archived };
}

function requireRegistryArrayField(
  raw: Record<string, unknown>,
  field: "members" | "channels",
  path: string,
): unknown[] {
  const value = ownField(raw, field);
  if (!Array.isArray(value)) return failInvalidMember(`members.json ${field} must be an array in ${path}`);
  return value;
}

function assertRegistryEntryCap(count: number, max: number, unit: string, path: string): void {
  if (count > max) {
    failInvalidMember(`members.json must contain at most ${max} ${unit} in ${path} (got ${count})`);
  }
}

function validateUniqueRegistryMembers(members: readonly MemberRecord[], path: string): void {
  const seenMembers = new Set<string>();
  const seenLiveSessions = new Set<string>();
  for (const member of members) {
    if (seenMembers.has(member.name)) {
      failInvalidMember(`members.json contains duplicate member "${member.name}" in ${path}`);
    }
    seenMembers.add(member.name);
    // #583/#831/#1070: legacy registries may share a sessionID with a killed
    // tombstone, but at most one LIVE member binding is allowed per session.
    if (member.state === "killed" || member.sessionID === null) continue;
    const normalizedSessionID = member.sessionID.trim();
    if (seenLiveSessions.has(normalizedSessionID)) {
      failInvalidMember(
        `members.json contains duplicate live sessionID binding "${member.sessionID}" in ${path}`,
      );
    }
    seenLiveSessions.add(normalizedSessionID);
  }
}

function parseRegistryChannels(rawChannels: readonly unknown[], path: string): ChannelRecord[] {
  const channels = rawChannels.map((entry, index) => parseStoredChannel(entry, index, path));
  const seenChannels = new Set<string>();
  for (const channel of channels) {
    if (seenChannels.has(channel.name)) {
      failInvalidMember(`members.json contains duplicate channel "${channel.name}" in ${path}`);
    }
    seenChannels.add(channel.name);
  }
  if (!seenChannels.has("main")) {
    failInvalidMember(`members.json is missing the main channel in ${path}`);
  }
  return channels;
}

function parseMembersFile(raw: unknown, path: string): MembersFile {
  if (!isRecord(raw)) return failInvalidMember(`members.json in ${path} is not an object`);
  if (ownField(raw, "version") !== 1) {
    return failInvalidMember(`members.json version must be 1 in ${path}: ${boundedEcho(ownField(raw, "version"))}`);
  }
  const rawMembers = requireRegistryArrayField(raw, "members", path);
  const rawChannels = requireRegistryArrayField(raw, "channels", path);
  assertRegistryEntryCap(rawMembers.length, MAX_REGISTRY_MEMBERS, "members", path);
  assertRegistryEntryCap(rawChannels.length, MAX_REGISTRY_CHANNELS, "channels", path);
  const members = rawMembers.map((entry, index) => parseStoredMember(entry, index, path));
  validateUniqueRegistryMembers(members, path);
  const channels = parseRegistryChannels(rawChannels, path);
  return { version: 1, members, channels };
}

/**
 * Unlocked load: missing file fails `not_found` (#448 — createRun always
 * writes the registry, so absence is damage, mirroring the #434 board
 * rule); corrupt file fails closed. Caller holds containment (and the
 * lock, for writers).
 */
function loadMembersUnlocked(dir: string): MembersFile {
  const path = membersFilePath(dir);
  let content: string;
  try {
    content = readTextNoFollow(path);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") {
      fail("not_found", `members.json missing: ${path}`);
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    // No parser detail (#174): V8 JSON errors quote a snippet of the input.
    fail("invalid_json", `invalid JSON in ${path}`);
  }
  return parseMembersFile(raw, path);
}

/**
 * Locked load-modify-write: gate `run.json` first (#744, invalid_json/not_found refuse before members load), then acquire the board lock, run the unlocked mutator, write atomically iff changed; mutators must not call exported mutating members ops.
 */
function mutateMembers<T>(
  dir: string,
  mutator: (registry: MembersFile) => { value: T; changed: boolean },
  options?: MembersOptions,
): T {
  gateRegistryMutation(dir, options);
  const boardPath = join(dir, "board.jsonl");
  const lockPath = `${boardPath}.lock`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    const registry = loadMembersUnlocked(dir);
    const outcome = mutator(registry);
    if (outcome.changed) {
      assertBoardLockOwned(lock, lockPath);
      writeJsonAtomic(membersFilePath(dir), registry);
    }
    return outcome.value;
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

function findMemberIndex(registry: MembersFile, rawName: unknown): number {
  if (typeof rawName !== "string") return failInvalidMember("member must be a non-empty string");
  const key = normalizeWakeIdentity(rawName);
  if (key === "") return failInvalidMember("member must be a non-empty string");
  return registry.members.findIndex((member) => member.name === key);
}

function requireMemberIndex(registry: MembersFile, rawName: unknown): number {
  const index = findMemberIndex(registry, rawName);
  if (index < 0) return failInvalidMember(`unknown member: ${boundedEcho(rawName)}`);
  return index;
}

/**
 * Registry wake derivation: a found member contributes its `mentionsOnly`,
 * `unique(["main", ...channels])` (stored channels are explicit only;
 * "main" is implicit, never required in the stored list), standing-role
 * all-channel visibility (#587), and the registry channel records so
 * unknown/archived @#channel addresses call nobody. An absent member
 * yields the legacy defaults with `lastReadSeq` 0 — compat for
 * unregistered authors; Tier 3C binding registers before use. (A missing
 * FILE never reaches here: loadMembers fails `not_found`, #448.)
 */
function registryWakeFor(
  registry: MembersFile,
  memberRaw: string,
): {
  mentionsOnly: boolean;
  subscribedChannels: string[];
  lastReadSeq: number;
  allChannels: boolean;
  channels: Array<{ name: string; archived: boolean }>;
} {
  const channels = registry.channels.map((channel) => ({
    name: channel.name,
    archived: channel.archived,
  }));
  const key = normalizeWakeIdentity(memberRaw);
  const member = registry.members.find((entry) => entry.name === key);
  if (member === undefined) {
    return {
      mentionsOnly: true,
      subscribedChannels: ["main"],
      lastReadSeq: 0,
      allChannels: false,
      channels,
    };
  }
  const subscribedChannels = ["main", ...member.channels.filter((channel) => channel !== "main")];
  return {
    mentionsOnly: member.mentionsOnly,
    subscribedChannels,
    lastReadSeq: member.lastReadSeq,
    allChannels: isAllChannelMember(member),
    channels,
  };
}

/**
 * Load and validate `members.json` from a contained run dir. A missing
 * file fails `not_found` (#448: createRun always writes the registry
 * before publishing run.json, so absence is store damage — the #434
 * board rule); a present registry with no members loads normally.
 * Corrupt JSON fails `invalid_json`, wrong shape/version or invalid
 * records fail `invalid_member` — never a silent empty.
 */
export function loadMembers(runDir: string, options?: MembersOptions): MembersFile {
  const dir = assertContainedRunDir(runDir, options);
  return loadMembersUnlocked(dir);
}

/** Outcome of {@link repairMembers}: whether the registry was restored, and where corrupt bytes were quarantined. */
export interface MembersRepairResult {
  restored: boolean;
  /** Path of the quarantine file holding the corrupt `members.json` verbatim, or null when nothing was quarantined. */
  quarantinePath: string | null;
}

/**
 * Heal a corrupt or missing `members.json` (#307, the repairBoard-pattern
 * surface for the registry): under the board lock (same serialization as
 * every registry mutation), quarantine corrupt bytes verbatim to a
 * sibling `members.json.quarantine-<pid>-<rand>.log` written atomically
 * BEFORE the replacement, then publish the initial registry
 * (coordinator + `main` channel, as `createRun` writes) so member
 * lifecycle works again without blind `rm` silently downgrading to an
 * empty registry. Quarantined bindings can be merged back by hand from
 * the quarantine file. A missing file restores the initial registry
 * with no quarantine; a healthy file is left untouched
 * (`restored: false`). Symlink/io corruption fails closed. Gates on
 * {@link loadRun} first — repair a corrupt `run.json` via
 * {@link repairRun} before repairing members.
 */
export function repairMembers(runDir: string, options?: MembersOptions): MembersRepairResult {
  const dir = assertContainedRunDir(runDir, options);
  const record = loadRun(dir, options);
  const membersPath = membersFilePath(dir);
  return withBoardLock(dir, (lock, lockPath) => {
    // Missing is indistinguishable from healthy-empty via the loader
    // (legacy compat), so probe existence explicitly: a missing file
    // restores the initial registry below with no quarantine.
    let present = true;
    try {
      lstatSync(membersPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") present = false;
      else fail("io", `cannot inspect ${membersPath}: ${errorMessage(error)}`);
    }
    let raw: Buffer | null = null;
    if (present) {
      try {
        loadMembersUnlocked(dir);
        return { restored: false, quarantinePath: null };
      } catch (error) {
        if (
          error instanceof RunError &&
          (error.code === "invalid_json" || error.code === "invalid_member")
        ) {
          raw = readBytesNoFollow(membersPath);
        } else {
          throw error;
        }
      }
    }
    let quarantinePath: string | null = null;
    if (raw !== null) {
      quarantinePath = `${membersPath}.quarantine-${process.pid}-${randomBytes(6).toString("hex")}.log`;
      writeBytesAtomic(quarantinePath, raw);
    }
    assertBoardLockOwned(lock, lockPath);
    writeJsonAtomic(membersPath, initialMembersFile(record.createdAt));
    return { restored: true, quarantinePath };
  });
}

/** Members in file (insertion) order. */
export function listMembers(runDir: string, options?: MembersOptions): MemberRecord[] {
  return loadMembers(runDir, options).members.map(cloneMember);
}

/** One member by name (normalized lookup); absent fails `invalid_member`. */
export function getMember(runDir: string, name: string, options?: MembersOptions): MemberRecord {
  const registry = loadMembers(runDir, options);
  return cloneMember(registry.members[requireMemberIndex(registry, name)] as MemberRecord);
}

/** A joined conversation that left belongs to its person again. */
function hasLeft(member: MemberRecord): boolean {
  return member.joinedFrom !== undefined && member.state === "killed";
}

/** The member bound to `sessionID` (live binding preferred), else null. */
export function memberBySession(
  runDir: string,
  sessionID: string,
  options?: MembersOptions,
): MemberRecord | null {
  if (typeof sessionID !== "string" || sessionID.trim() === "") return null;
  const registry = loadMembers(runDir, options);
  const target = sessionID.trim();
  const matches = (member: MemberRecord): boolean =>
    member.sessionID !== null && member.sessionID.trim() === target && !hasLeft(member);
  const live = registry.members.find((member) => matches(member) && member.state !== "killed");
  const found = live ?? registry.members.find((member) => matches(member));
  return found === undefined ? null : cloneMember(found);
}

interface ValidatedAddMemberInput {
  name: string;
  role: string;
  parentMember: string | null;
  model: MemberModelRef | null;
  workspace: MemberWorkspace;
  channels: string[];
  mentionsOnly: boolean;
  createdSeq: number;
  sessionID: string | null;
  agent: string | null;
  quotaRemaining?: number;
  autoResume?: boolean;
  autoResumeCount?: number;
  maxAutoResumes?: number;
  lastAutoResumeAt?: number;
  isolated?: boolean;
  joinedFrom?: string;
}

function isAgentName(value: string): boolean {
  return value.trim() !== "" && !hasControlChars(value) && byteLength(value) <= MAX_REGISTRY_STRING_BYTES;
}

function validateAddMemberInput(input: AddMemberInput): ValidatedAddMemberInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return failInvalidMember("member input must be an object");
  }
  const name = requireRegistryMemberName(ownField(input, "name"), "member name");
  if (isReservedMemberName(name)) {
    return failInvalidMember(`member name "${name}" is reserved`);
  }
  let role = "worker";
  if (ownField(input, "role") !== undefined) {
    if (typeof input.role !== "string" || !ROLE_PATTERN.test(input.role)) {
      return failInvalidMember(`member role is not valid: ${boundedEcho(input.role)}`);
    }
    role = input.role;
  }
  const parentMember =
    ownField(input, "parentMember") === undefined || ownField(input, "parentMember") === null
      ? null
      : requireRegistryMemberName(input.parentMember, "parentMember");
  const sessionID =
    ownField(input, "sessionID") === undefined || ownField(input, "sessionID") === null
      ? null
      : requireRegistryString(input.sessionID, "sessionID").trim();
  const agent =
    ownField(input, "agent") === undefined || ownField(input, "agent") === null ? null : requireRegistryString(input.agent, "agent");
  const validated: ValidatedAddMemberInput = {
    name,
    role,
    parentMember,
    model: ownField(input, "model") === undefined ? null : parseModelRef(ownField(input, "model"), "model"),
    workspace: parseWorkspaceInput(ownField(input, "workspace")),
    channels: ownField(input, "channels") === undefined ? [] : parseChannelList(ownField(input, "channels"), "channels"),
    mentionsOnly: (() => {
      if (ownField(input, "mentionsOnly") === undefined) return true;
      if (typeof ownField(input, "mentionsOnly") !== "boolean") return failInvalidMember("mentionsOnly must be a boolean");
      return ownField(input, "mentionsOnly") as boolean;
    })(),
    createdSeq: ownField(input, "createdSeq") === undefined ? 0 : requireNonNegativeInt(ownField(input, "createdSeq"), "createdSeq"),
    sessionID,
    agent,
  };
  validateAddMemberOptionalFields(input, validated);
  return Object.assign(Object.create(null) as object, validated) as ValidatedAddMemberInput;
}

function validateAddMemberOptionalFields(input: AddMemberInput, validated: ValidatedAddMemberInput): void {
  const quotaRaw = ownField(input, "quotaRemaining");
  if (quotaRaw !== undefined) {
    validated.quotaRemaining = parseQuotaRemaining(quotaRaw, "quotaRemaining");
  }
  const autoResumeRaw = ownField(input, "autoResume");
  if (autoResumeRaw !== undefined) {
    if (typeof autoResumeRaw !== "boolean") failInvalidMember("autoResume must be a boolean");
    validated.autoResume = autoResumeRaw;
  }
  const autoResumeCountRaw = ownField(input, "autoResumeCount");
  if (autoResumeCountRaw !== undefined) {
    validated.autoResumeCount = requireNonNegativeInt(autoResumeCountRaw, "autoResumeCount");
  }
  const maxAutoResumesRaw = ownField(input, "maxAutoResumes");
  if (maxAutoResumesRaw !== undefined) {
    validated.maxAutoResumes = parseMaxAutoResumes(maxAutoResumesRaw, "maxAutoResumes");
  }
  const lastAutoResumeAtRaw = ownField(input, "lastAutoResumeAt");
  if (lastAutoResumeAtRaw !== undefined) {
    validated.lastAutoResumeAt = requireNonNegativeInt(lastAutoResumeAtRaw, "lastAutoResumeAt");
  }
  const isolatedRaw = ownField(input, "isolated");
  if (isolatedRaw !== undefined) {
    if (typeof isolatedRaw !== "boolean") failInvalidMember("isolated must be a boolean");
    validated.isolated = isolatedRaw;
  }
  const joinedFromRaw = ownField(input, "joinedFrom");
  if (joinedFromRaw !== undefined) {
    if (typeof joinedFromRaw !== "string" || !isAgentName(joinedFromRaw)) failInvalidMember("joinedFrom must be an agent name");
    validated.joinedFrom = joinedFromRaw;
  }
}

/**
 * Add a member. Initial state is `"waiting"` (design §3.1 leaves it open;
 * agy members start waiting for their brief). Duplicate live names and
 * previously-killed names (tombstones are retained) are refused. Reserved
 * names `"all"`/`"coordinator"` are refused forever. Stored `channels`
 * are explicit subscriptions only — `"main"` is implicit at wake time.
 */
export function addMember(
  runDir: string,
  input: AddMemberInput,
  options?: MembersOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateAddMemberInput(input);
  const now = resolveCreatedAt(options); const projectDir = validated.sessionID === null ? null : loadRun(dir, options).projectDir;
  const mutate = (): MemberRecord => mutateMembers(dir, (registry) => {
    const existing = registry.members.find((member) => member.name === validated.name);
    if (existing !== undefined) {
      if (existing.state === "killed") {
        return failInvalidMember(`previously-killed member name cannot be reused: ${validated.name}`);
      }
      return failInvalidMember(`member already exists: ${validated.name}`);
    }
    if (
      validated.sessionID !== null &&
      registry.members.some(
        (member) =>
          member.sessionID !== null &&
          !hasLeft(member) &&
          member.sessionID.trim() === validated.sessionID,
      )
    ) {
      return failInvalidMember(`session ${validated.sessionID} is already bound to another member`);
    }
    if (validated.sessionID !== null && projectDir !== null && sessionBoundInOtherRun(projectDir, dir, validated.sessionID, options)) return failInvalidMember(`session ${validated.sessionID} is already bound to another member`);
    if (registry.members.length >= MAX_REGISTRY_MEMBERS) {
      return failInvalidMember(`registry already holds the maximum of ${MAX_REGISTRY_MEMBERS} members`);
    }
    assertMemberChannelsRegistered(registry, validated.channels);
    const record: MemberRecord = {
      name: validated.name,
      role: validated.role,
      parentMember: validated.parentMember,
      state: "waiting",
      sessionID: validated.sessionID,
      agent: validated.agent,
      model: validated.model,
      workspace: validated.workspace,
      channels: validated.channels,
      mentionsOnly: validated.mentionsOnly,
      createdSeq: validated.createdSeq,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: now,
      updatedAt: now,
    };
    if (validated.quotaRemaining !== undefined) record.quotaRemaining = validated.quotaRemaining;
    if (validated.autoResume !== undefined) record.autoResume = validated.autoResume;
    if (validated.autoResumeCount !== undefined) record.autoResumeCount = validated.autoResumeCount;
    if (validated.maxAutoResumes !== undefined) record.maxAutoResumes = validated.maxAutoResumes;
    if (validated.lastAutoResumeAt !== undefined) record.lastAutoResumeAt = validated.lastAutoResumeAt;
    if (validated.isolated !== undefined) record.isolated = validated.isolated;
    if (validated.joinedFrom !== undefined) record.joinedFrom = validated.joinedFrom;
    registry.members.push(record);
    return { value: cloneMember(record), changed: true };
  }, options);
  return validated.sessionID === null ? mutate() : withProjectSessionBindingLock(projectDir as string, options, mutate);
}

function stableValueKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodeUnits)
    .map((key) => `${JSON.stringify(key)}:${stableValueKey(record[key])}`)
    .join(",")}}`;
}

/**
 * Roll back one just-added member registration under the registry lock
 * (#726 CLI `add --brief` atomic rollback): remove only when the stored
 * record still matches `expected` exactly. Unrelated concurrent registry
 * changes are preserved; a concurrently bound/modified record fails closed
 * (`invalid_member`) instead of overwriting another writer's accepted state.
 * Returns true when removed, false when already absent.
 */
export function removeAddedMember(
  runDir: string,
  expected: MemberRecord,
  options?: MembersOptions,
): boolean {
  const dir = assertContainedRunDir(runDir, options);
  const expectedKey = stableValueKey(expected);
  return mutateMembers(dir, (registry) => {
    const index = registry.members.findIndex((member) => member.name === expected.name);
    if (index < 0) return { value: false, changed: false };
    const current = registry.members[index] as MemberRecord;
    if (stableValueKey(current) !== expectedKey) {
      return failInvalidMember(
        `cannot roll back member ${expected.name}: registry record changed after add`,
      );
    }
    registry.members.splice(index, 1);
    return { value: true, changed: true };
  }, options);
}

/**
 * #986: project-wide session-uniqueness scan. A session may bind at most one
 * member record across all runs of the project, including killed tombstones
 * (#831 extended cross-run). The current run is excluded because its registry
 * is already checked under the members lock; a corrupt sibling run is
 * reported/scanned fail-closed (mirrors the plugin's bound-member scan).
 */
function sessionBoundInOtherRun(
  projectDir: string,
  currentRunDir: string,
  boundSessionID: string,
  options?: MembersOptions,
): boolean {
  const listing = listRunsDetailed(projectDir, options);
  const current = resolve(currentRunDir);
  for (const corrupt of listing.corrupt) {
    if (resolve(corrupt.runDir) === current) continue;
    let found: MemberRecord | null = null;
    try {
      found = memberBySession(corrupt.runDir, boundSessionID, options);
    } catch (error) {
      fail(
        "invalid_member",
        `session ${boundedEcho(boundSessionID)} uniqueness check failed closed: corrupt run ${corrupt.runId} (${corrupt.code}): ${errorMessage(error)}`,
      );
    }
    if (found !== null) return true;
  }
  for (const run of listing.runs) {
    if (resolve(run.runDir) === current) continue;
    if (memberBySession(run.runDir, boundSessionID, options) !== null) return true;
  }
  return false;
}

/**
 * Bind a member to a host session (first-touch or coordinator-declared).
 * Idempotent for the same sessionID (and any same agent/role options); a
 * live member bound to a different sessionID refuses rebind, as does a
 * killed member, and the reserved coordinator record refuses role mutation
 * (#969). A session already bound to any other member record (including a
 * killed tombstone, #831) in this run or any other run of the project (#986)
 * refuses binding. An optional `options.role` updates the registry role in
 * the same atomic write (#586), validated against the role pattern.
 */
export function bindMemberSession(
  runDir: string,
  name: string,
  sessionID: string,
  agent?: string | null,
  options?: BindMemberSessionOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const run = loadRun(dir, options);
  const boundSessionID = requireRegistryString(sessionID, "sessionID").trim();
  let boundAgent: string | null | undefined;
  if (agent !== undefined) {
    boundAgent = agent === null ? null : requireRegistryString(agent, "agent");
  }
  let boundRole: string | undefined;
  if (options?.role !== undefined) {
    if (typeof options.role !== "string" || !ROLE_PATTERN.test(options.role)) {
      return failInvalidMember(`role is not a valid role: ${boundedEcho(options.role)}`);
    }
    boundRole = options.role;
  }
  const now = resolveCreatedAt(options);
  return withProjectSessionBindingLock(run.projectDir, options, () => mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (isReservedMemberName(member.name) && boundRole !== undefined && boundRole !== member.role) {
      // #969: the trusted coordinator record parses only as the exact
      // coordinator/role-coordinator pair, so a reserved member's role must
      // never be mutated into an unloadable registry record.
      return failInvalidMember(`cannot change role of reserved member: ${member.name}`);
    }
    if (member.state === "killed") {
      return failInvalidMember(`cannot bind a killed member: ${member.name}`);
    }
    const memberBoundSameSession =
      member.sessionID !== null && member.sessionID.trim() === boundSessionID;
    if (member.sessionID !== null && !memberBoundSameSession) {
      return failInvalidMember(`member ${member.name} is already bound to a different session`);
    }
    if (
      member.sessionID === null &&
      (registry.members.some(
        (other) =>
          other.name !== member.name &&
          other.sessionID !== null &&
          other.sessionID.trim() === boundSessionID,
      ) ||
        sessionBoundInOtherRun(run.projectDir, dir, boundSessionID, options))
    ) {
      return failInvalidMember(`session ${boundSessionID} is already bound to another member`);
    }
    if (
      memberBoundSameSession &&
      (boundAgent === undefined || boundAgent === member.agent) &&
      (boundRole === undefined || boundRole === member.role)
    ) {
      return { value: cloneMember(member), changed: false };
    }
    member.sessionID = boundSessionID;
    if (boundAgent !== undefined) member.agent = boundAgent;
    if (boundRole !== undefined) member.role = boundRole;
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  }, options));
}

interface ValidatedMemberPatch {
  state?: MemberState;
  model?: MemberModelRef | null;
  channels?: string[];
  mentionsOnly?: boolean;
  lastReadSeq?: number;
  lastPostSeq?: number | null;
  parkedSinceSeq?: number | null;
  workspace?: Partial<MemberWorkspace>;
  quotaRemaining?: number;
  clearQuota?: boolean;
  autoResume?: boolean;
  autoResumeCount?: number;
  maxAutoResumes?: number;
  lastAutoResumeAt?: number;
  isolated?: boolean;
}

function validateMemberPatchKeys(patch: UpdateMemberPatch): void {
  for (const key of Object.keys(patch)) {
    if (!UPDATE_MEMBER_FIELDS.has(key)) {
      failInvalidMember(`unknown member patch field: ${boundedEcho(key)}`);
    }
  }
}

function assignBasicMemberPatchFields(patch: UpdateMemberPatch, out: ValidatedMemberPatch): void {
  if (ownField(patch, "state") !== undefined) {
    out.state = requireEnum<MemberState>("invalid_member", patch.state, MEMBER_STATES, "state");
  }
  if (ownField(patch, "model") !== undefined) out.model = parseModelRef(patch.model, "model");
  if (ownField(patch, "channels") !== undefined) out.channels = parseChannelList(patch.channels, "channels");
  if (ownField(patch, "mentionsOnly") !== undefined) {
    if (typeof patch.mentionsOnly !== "boolean") failInvalidMember("mentionsOnly must be a boolean");
    out.mentionsOnly = patch.mentionsOnly;
  }
}

function assignSeqMemberPatchFields(patch: UpdateMemberPatch, out: ValidatedMemberPatch): void {
  if (ownField(patch, "lastReadSeq") !== undefined) {
    out.lastReadSeq = requireNonNegativeInt(patch.lastReadSeq, "lastReadSeq");
  }
  if (ownField(patch, "lastPostSeq") !== undefined) {
    out.lastPostSeq = requireNullableSeq(patch.lastPostSeq, "lastPostSeq");
  }
  if (ownField(patch, "parkedSinceSeq") !== undefined) {
    out.parkedSinceSeq = requireNullableSeq(patch.parkedSinceSeq, "parkedSinceSeq");
  }
}

function assignWorkspaceQuotaPatchFields(patch: UpdateMemberPatch, out: ValidatedMemberPatch): void {
  if (ownField(patch, "workspace") !== undefined) {
    if (!isRecord(patch.workspace)) failInvalidMember("workspace must be an object");
    out.workspace = parseWorkspacePresentFields(patch.workspace, "workspace");
  }
  if (hasKey(patch, "quotaRemaining")) {
    if (patch.quotaRemaining === undefined) out.clearQuota = true;
    else out.quotaRemaining = parseQuotaRemaining(patch.quotaRemaining, "quotaRemaining");
  }
}

function assignAutoResumePatchFields(patch: UpdateMemberPatch, out: ValidatedMemberPatch): void {
  if (ownField(patch, "autoResume") !== undefined) {
    if (typeof patch.autoResume !== "boolean") failInvalidMember("autoResume must be a boolean");
    out.autoResume = patch.autoResume;
  }
  if (ownField(patch, "autoResumeCount") !== undefined) {
    out.autoResumeCount = requireNonNegativeInt(patch.autoResumeCount, "autoResumeCount");
  }
  if (ownField(patch, "maxAutoResumes") !== undefined) {
    out.maxAutoResumes = parseMaxAutoResumes(patch.maxAutoResumes, "maxAutoResumes");
  }
  if (ownField(patch, "lastAutoResumeAt") !== undefined) {
    out.lastAutoResumeAt = requireNonNegativeInt(patch.lastAutoResumeAt, "lastAutoResumeAt");
  }
  if (ownField(patch, "isolated") !== undefined) {
    if (typeof patch.isolated !== "boolean") failInvalidMember("isolated must be a boolean");
    out.isolated = patch.isolated;
  }
}

function validateMemberPatch(patch: UpdateMemberPatch): ValidatedMemberPatch {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    return failInvalidMember("member patch must be an object");
  }
  validateMemberPatchKeys(patch);
  const out: ValidatedMemberPatch = Object.create(null) as ValidatedMemberPatch;
  assignBasicMemberPatchFields(patch, out);
  assignSeqMemberPatchFields(patch, out);
  assignWorkspaceQuotaPatchFields(patch, out);
  assignAutoResumePatchFields(patch, out);
  return out;
}

/**
 * Whitelisted member patch (state/model/channels/mentionsOnly/receipt
 * seqs/workspace/quotaRemaining; workspace merges present fields). Every
 * value is validated fail-closed; unknown fields are refused. `lastReadSeq` is monotonic (#656): a stale write clamps to the stored cursor under the lock while sibling fields still apply.
 * Killed members refuse patches (an empty patch is a no-op read, returned as-is).
 */
function memberPatchHasChanges(validated: ValidatedMemberPatch): boolean {
  return (
    validated.state !== undefined ||
    validated.model !== undefined ||
    validated.channels !== undefined ||
    validated.mentionsOnly !== undefined ||
    validated.lastReadSeq !== undefined ||
    validated.lastPostSeq !== undefined ||
    validated.parkedSinceSeq !== undefined ||
    (validated.workspace !== undefined && Object.keys(validated.workspace).length > 0) ||
    validated.quotaRemaining !== undefined ||
    validated.clearQuota === true ||
    validated.autoResume !== undefined ||
    validated.autoResumeCount !== undefined ||
    validated.maxAutoResumes !== undefined ||
    validated.lastAutoResumeAt !== undefined ||
    validated.isolated !== undefined
  );
}

function applyValidatedMemberFields(member: MemberRecord, validated: ValidatedMemberPatch): MemberState {
  if (validated.state !== undefined) member.state = validated.state;
  if (validated.model !== undefined) member.model = validated.model;
  if (validated.channels !== undefined) member.channels = validated.channels;
  if (validated.mentionsOnly !== undefined) member.mentionsOnly = validated.mentionsOnly;
  if (validated.lastReadSeq !== undefined) member.lastReadSeq = Math.max(member.lastReadSeq, validated.lastReadSeq); // #656: monotonic cursor, clamp under lock
  if (validated.lastPostSeq !== undefined) member.lastPostSeq = validated.lastPostSeq;
  if (validated.parkedSinceSeq !== undefined) member.parkedSinceSeq = validated.parkedSinceSeq;
  if (validated.autoResume !== undefined) member.autoResume = validated.autoResume;
  if (validated.autoResumeCount !== undefined) member.autoResumeCount = validated.autoResumeCount;
  if (validated.maxAutoResumes !== undefined) member.maxAutoResumes = validated.maxAutoResumes;
  if (validated.lastAutoResumeAt !== undefined) member.lastAutoResumeAt = validated.lastAutoResumeAt;
  if (validated.isolated !== undefined) member.isolated = validated.isolated;
  return member.state;
}

function applyValidatedMemberWorkspaceQuota(member: MemberRecord, validated: ValidatedMemberPatch): void {
  if (validated.workspace !== undefined) {
    member.workspace = { ...member.workspace, ...validated.workspace };
  }
  if (validated.clearQuota === true) delete member.quotaRemaining;
  if (validated.quotaRemaining !== undefined) member.quotaRemaining = validated.quotaRemaining;
}

export function updateMember(
  runDir: string,
  name: string,
  patch: UpdateMemberPatch,
  options?: MembersOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateMemberPatch(patch);
  const now = resolveCreatedAt(options);
  return mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (!memberPatchHasChanges(validated)) return { value: cloneMember(member), changed: false };
    if (member.state === "killed") {
      return failInvalidMember(`cannot update a killed member: ${member.name}`);
    }
    if (validated.channels !== undefined) {
      assertMemberChannelsRegistered(registry, validated.channels);
    }
    const nextState = applyValidatedMemberFields(member, validated);
    applyValidatedMemberWorkspaceQuota(member, validated);
    if (nextState === "killed" && member.killedAt === undefined) member.killedAt = now;
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  }, options);
}

/**
 * Record a kill: `state="killed"` + `killedAt`. Idempotent — a repeat kill
 * returns the record with its original `killedAt`. Who may kill whom is
 * plugin/Tier-3D1 authority; core records `parentMember` and does not
 * enforce it here.
 */
export function markMemberKilled(
  runDir: string,
  name: string,
  options?: MembersOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const now = resolveCreatedAt(options);
  return mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (member.state === "killed") return { value: cloneMember(member), changed: false };
    member.state = "killed";
    member.killedAt = now;
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  }, options);
}

/** A joined conversation runs its own agent again: it left, and nothing may touch it on this member's account. */
export function markMemberReleased(runDir: string, name: string, options?: MembersOptions): void {
  const dir = assertContainedRunDir(runDir, options);
  const now = resolveCreatedAt(options);
  mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (member.released === true) return { value: undefined, changed: false };
    member.state = "killed";
    member.killedAt ??= now;
    member.released = true;
    member.updatedAt = now;
    return { value: undefined, changed: true };
  }, options);
}

/** Create a channel; `"main"` (always pre-created) and duplicates refuse. */
export function createChannel(
  runDir: string,
  input: CreateChannelInput,
  options?: MembersOptions,
): ChannelRecord {
  const dir = assertContainedRunDir(runDir, options);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return failInvalidMember("channel input must be an object");
  }
  const name = requireRegistryChannelName(ownField(input, "name"), "channel name");
  const rawTopic = ownField(input, "topic"); const topic = rawTopic === undefined ? "" : (() => {
    if (typeof rawTopic !== "string") return failInvalidMember("channel topic must be a string");
    if (hasControlChars(rawTopic)) return failInvalidMember("channel topic must not contain control characters");
    const topicBytes = persistedJsonStringBytes(rawTopic);
    if (topicBytes > MAX_CHANNEL_TOPIC_BYTES) {
      return failInvalidMember(
        `channel topic must be at most ${MAX_CHANNEL_TOPIC_BYTES} bytes (persisted JSON string bytes, got ${topicBytes})`,
      );
    }
    return rawTopic;
  })();
  const rawCreator = ownField(input, "creator");
  const creator = rawCreator === undefined ? "coordinator" : requireRegistryMemberName(rawCreator, "channel creator");
  return mutateMembers(dir, (registry) => {
    if (isReservedMemberName(creator) && creator !== "coordinator") return failInvalidMember(`channel creator "${creator}" is reserved`);
    if (registry.members.some((member) => member.name === creator && member.state === "killed")) return failInvalidMember(`killed member cannot create a channel: ${creator}`);
    if (!registry.members.some((member) => member.name === creator)) return failInvalidMember(`channel creator is not a registered member: ${creator}`);
    if (registry.channels.some((channel) => channel.name === name)) return failInvalidMember(`channel already exists: ${name}`);
    if (isReservedChannelName(name)) return failInvalidMember(`channel name "${name}" is reserved`);
    if (registry.channels.length >= MAX_REGISTRY_CHANNELS) {
      return failInvalidMember(`registry already holds the maximum of ${MAX_REGISTRY_CHANNELS} channels`);
    }
    const record: ChannelRecord = { name, topic, creator, archived: false };
    registry.channels.push(record);
    return { value: { ...record }, changed: true };
  }, options);
}

/** Archive a channel; `"main"` refuses, unknown channels refuse. Repeat archive is a no-op. */
export function archiveChannel(runDir: string, name: string, options?: MembersOptions): void {
  const dir = assertContainedRunDir(runDir, options);
  const channelName = requireRegistryChannelName(name, "channel name");
  mutateMembers(dir, (registry) => {
    if (channelName === "main") return failInvalidMember("cannot archive the main channel");
    const channel = registry.channels.find((entry) => entry.name === channelName);
    if (channel === undefined) return failInvalidMember(`unknown channel: ${channelName}`);
    if (channel.archived) return { value: undefined, changed: false };
    channel.archived = true;
    return { value: undefined, changed: true };
  }, options);
}

/**
 * Subscribe a member to a channel (explicit stored list). The channel must
 * exist in the registry — `"main"` is always acceptable and records an
 * explicit `"main"` subscription. Archived channels refuse; repeat
 * subscribe is a no-op.
 */
export function subscribeMember(
  runDir: string,
  name: string,
  channel: string,
  options?: MembersOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const channelName = requireRegistryChannelName(channel, "channel name");
  const now = resolveCreatedAt(options);
  return mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (member.state === "killed") return failInvalidMember(`cannot subscribe a killed member: ${member.name}`);
    if (channelName !== "main") {
      const record = registry.channels.find((entry) => entry.name === channelName);
      if (record === undefined) return failInvalidMember(`unknown channel: ${channelName}`);
      if (record.archived) return failInvalidMember(`channel is archived: ${channelName}`);
    }
    if (member.channels.includes(channelName)) return { value: cloneMember(member), changed: false };
    if (member.channels.length >= MAX_MEMBER_CHANNELS) {
      return failInvalidMember(
        `member ${member.name} already subscribes to the maximum of ${MAX_MEMBER_CHANNELS} channels`,
      );
    }
    member.channels.push(channelName);
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  }, options);
}

/**
 * Unsubscribe a member from a channel. `"main"` refuses (it is implicit
 * and always present at wake time); unknown members/channels refuse.
 * Unsubscribing a channel the member is not subscribed to is a no-op.
 */
export function unsubscribeMember(
  runDir: string,
  name: string,
  channel: string,
  options?: MembersOptions,
): MemberRecord {
  const dir = assertContainedRunDir(runDir, options);
  const channelName = requireRegistryChannelName(channel, "channel name");
  const now = resolveCreatedAt(options);
  return mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, name)] as MemberRecord;
    if (member.state === "killed") return failInvalidMember(`cannot unsubscribe a killed member: ${member.name}`);
    if (channelName === "main") {
      return failInvalidMember("cannot unsubscribe from the main channel: main is always implicit");
    }
    const known = registry.channels.some((entry) => entry.name === channelName);
    if (!known && !member.channels.includes(channelName)) {
      return failInvalidMember(`unknown channel: ${channelName}`);
    }
    if (!member.channels.includes(channelName)) return { value: cloneMember(member), changed: false };
    member.channels = member.channels.filter((entry) => entry !== channelName);
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  }, options);
}

/**
 * Undelivered wake set for a member (#184 receipts): messages waking the
 * member (registry-derived wake options) with `seq > member.lastReadSeq`.
 * An absent member in a present registry uses legacy defaults
 * (`mentionsOnly=true`, `["main"]`, `lastReadSeq=0`); a missing (#448
 * `not_found`) or corrupt members.json fails closed.
 */
export function undeliveredFor(
  runDir: string,
  name: string,
  options?: MembersOptions,
): BoardMessage[] {
  requireWakeMember(name);
  const dir = assertContainedRunDir(runDir, options);
  const registry = loadMembersUnlocked(dir);
  const derived = registryWakeFor(registry, name);
  const all = readBoard(dir, 0, options);
  return messagesFor(name, all, derived.lastReadSeq, undefined, {
    mentionsOnly: derived.mentionsOnly,
    subscribedChannels: derived.subscribedChannels,
    allChannels: derived.allChannels,
    channels: derived.channels,
  });
}

// ---------------------------------------------------------------------------
// Member workspaces (Tier 3B, §3.2): inherit/share/branch + landed tracking
// ---------------------------------------------------------------------------
//
// Mechanism is argv git only (design §Q4b/R3: `ctx.worktree.remove` shape is
// unproven, so the proven `git worktree remove` argv path is binding; the
// plugin's `ctx.session.create({location})` distinct-dir binding (R2) and
// projectID stability (R9) belong to Tier 3C/3D1, not to this core layer).
// Workspace root inside the project: `<project>/.teamwork-workspaces/
// <runId>/<member>/` (R8 integrator decision). The root is git-excluded via
// `<gitCommonDir>/info/exclude` — never a tracked `.gitignore` edit — and
// that exclusion is HYGIENE ONLY (untracked-noise suppression): a failed
// exclude write must NOT fail workspace creation (integrator decision), so
// {@link ensureWorkspaceExclude} reports success boolean and callers ignore
// it. Isolation correctness never depends on the exclude entry.
//
// Git failures fail closed as RunError("io", bounded message) with NO
// member-record update. When a git op partially created the workspace dir,
// a best-effort contained cleanup (worktree remove/prune, then a contained
// rm verified against the exact expected parent+basename) runs before the
// error propagates; a pre-existing wsDir is never cleanup-deleted.

/** Options for the workspace operations (store options plus the `now` clock). */
export type WorkspaceOptions = MembersOptions;

const WORKSPACE_EXCLUDE_LINE = ".teamwork-workspaces/";

function failGitIo(action: string, result: GitRunResult): never {
  let detail: string;
  if (result.spawnErrorCode === "ENOENT") detail = "git binary not found (ENOENT)";
  else if (result.spawnErrorCode === "ETIMEDOUT") detail = "git timed out";
  else if (result.spawnErrorCode === "ENOBUFS") detail = "git output exceeded buffer limit (ENOBUFS)";
  else if (result.spawnErrorCode !== undefined) detail = `git spawn failed (${result.spawnErrorCode})`;
  else if (result.signal !== null) detail = `git terminated by signal ${result.signal}`;
  else detail = `git exited ${result.status ?? "unknown"}: ${boundedEcho(result.stderr.trim())}`;
  return fail("io", `${action}: ${detail}`);
}

function gitOk(result: GitRunResult): boolean {
  return result.spawnErrorCode === undefined && result.signal === null && result.status === 0;
}

/**
 * Per-member workspace lifecycle lock (#327/#303): serializes the whole
 * check→git→register sequence of create/refresh/remove for one member
 * across processes. Without it, concurrent duplicate creates raced on
 * unlocked snapshots (`getMember`, `existedBefore`, branch probes):
 * every racer saw "absent", losers failed the branch add, and the
 * stale-snapshot cleanup deleted the winner's just-created worktree
 * (and branch), leaving the persisted member record dangling. Under
 * the lock a duplicate create re-reads the registry and returns the
 * winner's workspace idempotently. Reuses the board-lock primitive
 * (dead-owner stale reclaim included) on a dedicated per-member path
 * inside the run dir — the board lock itself is non-reentrant and is
 * only ever held briefly by the nested `updateMember` calls, so it
 * cannot span the git work. Cross-cluster seam: the lock primitive
 * lives in the core lock/store region (owned by another squad); this
 * helper only calls it on a new path.
 */
function withMemberWorkspaceLock<T>(dir: string, memberName: string, fn: () => T): T {
  const suffix = createHash("sha256").update(memberName).digest("hex").slice(0, 32);
  const lockPath = join(dir, `workspace-${suffix}.lock`);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    assertBoardLockOwned(lock, lockPath); return fn();
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

/**
 * Best-effort `.teamwork-workspaces/` entry in `<gitCommonDir>/info/exclude`
 * (integrator decision: exclude via info/exclude, NOT tracked .gitignore
 * edits). Idempotent; symlinked info dir/exclude file are refused rather
 * than followed; the append itself is `O_NOFOLLOW`. Returns whether the
 * entry is in place — callers must not fail workspace creation on `false`
 * (see the section header: hygiene, not correctness).
 */
function ensureWorkspaceExclude(canonicalProject: string): boolean {
  try {
    const common = gitCommonDirFor(canonicalProject);
    if (common === null) return false;
    const infoDir = join(common, "info");
    let infoStats;
    try {
      infoStats = lstatSync(infoDir);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return false;
      mkdirSync(infoDir, { recursive: true });
      infoStats = lstatSync(infoDir);
    }
    if (infoStats.isSymbolicLink() || !infoStats.isDirectory()) return false;
    const excludePath = join(infoDir, "exclude");
    let content = "";
    try {
      content = readTextNoFollow(excludePath);
    } catch (error) {
      if (error instanceof RunError && error.code === "not_found") {
        content = "";
      } else {
        return false;
      }
    }
    if (isWorkspaceExcludeLinePresent(content)) return true;
    const prefix = content === "" || content.endsWith("\n") ? "" : "\n";
    const fd = openSync(
      excludePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0),
      FILE_MODE,
    );
    try {
      writeAllSync(fd, Buffer.from(`${prefix}${WORKSPACE_EXCLUDE_LINE}\n`, "utf8"));
    } finally {
      closeSyncGuarded(fd);
    }
    return true;
  } catch {
    // Hygiene-only failure (see section header): never fail creation on it.
    return false;
  }
}

function chmodDirBestEffort(dir: string): boolean {
  try {
    chmodSync(dir, DIR_MODE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Contained removal of a workspace dir: the lexical parent must be exactly
 * `expectedParent` and the basename exactly `memberName` before anything is
 * deleted; a symlink top component is unlinked, never followed into its
 * target. Returns false (deleting nothing) on any mismatch/failure.
 */
function removeWorkspaceDirIfContained(
  wsDir: string,
  expectedParent: string,
  memberName: string,
): boolean {
  try {
    const resolved = resolve(wsDir);
    if (dirname(resolved) !== expectedParent || basename(resolved) !== memberName) return false;
    let stats;
    try {
      stats = lstatSync(resolved);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return true;
      return false;
    }
    if (stats.isSymbolicLink()) {
      rmSync(resolved, { force: true });
      return true;
    }
    const canonical = canonicalIfExists(resolved);
    if (dirname(canonical) !== expectedParent || basename(canonical) !== memberName) return false;
    rmSync(resolved, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort cleanup of a wsDir a failed git op partially created (only
 * when the dir did not exist before the op). The original git failure is
 * what propagates; cleanup success/failure never masks it.
 *
 * #535: when wsDir pre-existed, NEVER remove/alter it, but a branch THIS
 * attempt created (`worktree add -b` can create the ref before failing on
 * the occupied path) must still be deleted so the failure leaks no ref and
 * a retry is coherent. A pre-existing branch is never touched
 * (`createdBranch` stays null).
 */
function cleanupPartialWorkspace(
  canonicalProject: string,
  wsDir: string,
  expectedParent: string,
  memberName: string,
  mode: WorkspaceMode,
  existedBefore: boolean,
  createdBranch: string | null,
): boolean {
  let cleaned = false;
  try {
    if (!existedBefore) {
      if (mode === "share") {
        runGit(["-C", canonicalProject, "worktree", "remove", "--force", wsDir]);
        removeWorkspaceDirIfContained(wsDir, expectedParent, memberName);
        runGit(["-C", canonicalProject, "worktree", "prune"]);
      } else {
        cleaned = removeWorkspaceDirIfContained(wsDir, expectedParent, memberName);
      }
    }
    if (mode === "share" && createdBranch !== null) {
      // A branch THIS attempt created (`worktree add -b`) survives worktree
      // removal (or was created before the worktree add failed on an
      // occupied wsDir); delete it with -D (best effort) so same-name
      // retries succeed.
      const deleteResult = runGit(["-C", canonicalProject, "branch", "-D", createdBranch]);
      if (gitOk(deleteResult)) cleaned = true;
    }
    if (!existedBefore && mode === "share") cleaned = true;
    return cleaned;
  } catch {
    return false;
  }
}

/**
 * Whether `wsDir` still appears in the project's `git worktree list`
 * (#1085/#1086): used to verify both the directory AND its worktree
 * registration are gone before a share removal clears the member record.
 * Broader probe failures fail closed io.
 */
function worktreeRegisteredFor(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): boolean {
  const result = runGit(["-C", canonicalProject, "worktree", "list", "--porcelain"]);
  if (!gitOk(result)) {
    return failGitIo(
      `cannot list project worktrees to verify workspace removal for member ${memberName}`,
      result,
    );
  }
  const expected = canonicalIfExists(wsDir);
  for (const rawLine of result.stdout.split("\n")) {
    if (!rawLine.startsWith("worktree ")) continue;
    const listed = rawLine.slice("worktree ".length).replace(/\r$/, "");
    if (listed === "" || !isAbsolute(listed)) continue;
    let canonicalListed: string;
    try {
      canonicalListed = canonicalIfExists(listed);
    } catch (error) {
      if (error instanceof RunError) continue;
      throw error;
    }
    if (canonicalListed === expected) return true;
  }
  return false;
}

/**
 * Verified share-worktree removal (#1085/#1086): `git worktree remove
 * --force` runs BEFORE any recursive rm. If git refuses while the directory
 * still exists (locked worktree, corrupt/moved `.git`, non-worktree
 * directory) the directory contents are preserved and a coded `io` error
 * propagates so cleanup can be retried; the contained rm never deletes
 * unverified contents. Only after git removal succeeds (or the path was
 * already absent) may the contained leftover rm + prune run, and the
 * worktree registration must also be gone before the caller clears the
 * record.
 */
function removeShareWorkspaceVerified(
  canonicalProject: string,
  wsDir: string,
  wsRootParent: string,
  memberName: string,
): void {
  const removeResult = runGit(["-C", canonicalProject, "worktree", "remove", "--force", wsDir]);
  if (!gitOk(removeResult) && pathExistsLstat(wsDir)) {
    failGitIo(`cannot remove share workspace for member ${memberName}`, removeResult);
  }
  const containedRemoved = removeWorkspaceDirIfContained(wsDir, wsRootParent, memberName);
  const pruneResult = runGit(["-C", canonicalProject, "worktree", "prune"]);
  if (!containedRemoved || pathExistsLstat(wsDir)) {
    fail(
      "io",
      `cannot remove share workspace for member ${memberName}: removal incomplete (path remains after worktree remove/prune)`,
    );
  }
  if (worktreeRegisteredFor(canonicalProject, wsDir, memberName)) {
    fail(
      "io",
      `cannot remove share workspace for member ${memberName}: removal incomplete (worktree registration remains)`,
    );
  }
  if (!gitOk(removeResult) && !gitOk(pruneResult)) {
    failGitIo(`cannot remove share workspace for member ${memberName}`, removeResult);
  }
}

/** Tri-state git ref probe: presence/absence are distinct from a probe failure. */
type GitBranchProbe = { state: "present" | "absent" } | { state: "failed"; result: GitRunResult };

/**
 * `rev-parse --verify --quiet` exits 1 for a genuinely absent ref and 128
 * for fatal errors (without --quiet a missing ref also exits 128). Only a
 * clean exit 1 is "absent"; spawn errors, signals, timeouts, and other
 * exits are probe failures that callers must fail closed on. #663 (P3):
 * a BROKEN ref also exits 1, but with a `warning: ignoring broken ref …`
 * on stderr — any output on either stream means the probe did not
 * cleanly establish absence, so it is a failure, never "absent".
 */
function isGitRefAbsent(result: GitRunResult): boolean {
  return (
    result.spawnErrorCode === undefined &&
    result.signal === null &&
    result.status === 1 &&
    result.stdout.trim() === "" &&
    result.stderr.trim() === ""
  );
}

/**
 * Whether `refs/heads/<branch>` already resolves in the project repo
 * (pre-attempt probe for D9 ownership). Tri-state so a probe failure is
 * never collapsed to "branch absent" — callers must fail closed (`io`)
 * before any creation/cleanup that could touch the ref.
 */
function probeGitBranch(canonicalProject: string, branch: string): GitBranchProbe {
  const result = runGit(["-C", canonicalProject, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (gitOk(result)) return { state: "present" };
  if (isGitRefAbsent(result)) return { state: "absent" };
  return { state: "failed", result };
}

/** Current branch checked out in `dir`, or null when not on a branch / not a repo. */
function workspaceBranchOf(dir: string): string | null {
  const result = runGit(["-C", dir, "branch", "--show-current"]);
  if (!gitOk(result)) return null;
  const branch = gitFirstLine(result);
  return branch === "" ? null : branch;
}

/** `git rev-list --count <baseHead>..HEAD` in `wsDir` (adopt-time counting, #324). */
function countCommitsAhead(wsDir: string, baseHead: string, memberName: string, includeLocalRefs: boolean, projectDir: string): number {
  const result = runGit(["-C", wsDir, "rev-list", "--count", ...workspaceAheadRanges(wsDir, baseHead, memberName, includeLocalRefs, projectDir)]);
  if (!gitOk(result)) {
    return failGitIo(`cannot count adopted commits for member ${memberName}`, result);
  }
  const text = gitFirstLine(result);
  if (!/^\d+$/.test(text)) {
    return fail("io", `cannot count adopted commits for member ${memberName}: invalid rev-list count: ${boundedEcho(text)}`);
  }
  return Number(text);
}

/** Tri-state tip probe: genuine absence vs an unreadable/probe-failed ref. */
type ShareBranchTip =
  | { state: "present"; sha: string }
  | { state: "absent" }
  | { state: "failed" };

/**
 * Tip sha of `refs/heads/<branch>` in the project repo, or a non-present
 * state distinguishing genuine absence from a probe failure (fatal exit,
 * spawn error, timeout/signal, or malformed sha output). Callers must
 * preserve the branch on `failed`, never treat it as absent.
 */
function shareBranchTip(canonicalProject: string, branch: string): ShareBranchTip {
  const result = runGit([
    "-C",
    canonicalProject,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}^{commit}`,
  ]);
  if (!gitOk(result)) return { state: isGitRefAbsent(result) ? "absent" : "failed" };
  const sha = gitFirstLine(result).toLowerCase();
  return GIT_SHA_PATTERN.test(sha) ? { state: "present", sha } : { state: "failed" };
}

/**
 * Whether a share branch may be deleted on workspace removal (#324
 * semantics, chosen deliberately): delete only when the step cannot
 * destroy the sole copy of member work — the branch is genuinely absent,
 * its tip is exactly the recorded baseHead (no commits were added), the
 * coordinator marked the workspace landed, or its tip is already an
 * ancestor of the project HEAD. A probe failure (fatal exit, spawn error,
 * timeout/signal, malformed tip) leaves the tip unknown and PRESERVES the
 * branch. Otherwise the branch is PRESERVED and a later same-name create
 * adopts it (see createMemberWorkspaceInner); blindly `-D`-ing on remove
 * would compound the dirty-work loss (#332). This governs only ref
 * retention after the worktree itself is removed; it never decides the
 * worktree's fate.
 */
function shareBranchSafeToDelete(
  canonicalProject: string,
  branch: string,
  landed: boolean | undefined,
  landedHead: string | undefined,
  baseHead: string | undefined,
): boolean {
  const tip = shareBranchTip(canonicalProject, branch);
  // Genuinely absent: nothing to preserve (the branch -D is a no-op).
  if (tip.state === "absent") return true;
  // Probe failure or malformed tip: branch state is unknown, so preserve it.
  if (tip.state === "failed") return false;
  // #525: landed alone is never trusted. Only when the recorded landed
  // tip marker still equals the live branch tip is the branch known to
  // hold only already-landed work; otherwise fall through to the
  // baseHead/ancestor checks so new unmerged commits preserve the branch.
  if (landed === true && tip.sha === landedHead?.toLowerCase()) return true;
  if (baseHead !== undefined && GIT_SHA_PATTERN.test(baseHead) && tip.sha === baseHead.toLowerCase()) return true;
  const ancestor = runGit(["-C", canonicalProject, "merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]);
  return ancestor.spawnErrorCode === undefined && ancestor.signal === null && ancestor.status === 0;
}

/**
 * Delete the share branch when {@link shareBranchSafeToDelete} allows.
 * Best-effort like other cleanup legs: a failed delete preserves the
 * branch, and recreate-adopt (#324) recovers from the preserved ref —
 * a spurious leak is recoverable, destroyed commits are not.
 */
function deleteShareBranchIfSafe(
  canonicalProject: string,
  branch: string,
  landed: boolean | undefined,
  landedHead: string | undefined,
  baseHead: string | undefined,
): void {
  if (!shareBranchSafeToDelete(canonicalProject, branch, landed, landedHead, baseHead)) return;
  runGit(["-C", canonicalProject, "branch", "-D", branch]);
}

function runIdFromRunDir(dir: string): string {
  const runId = parseRunDirSegments(dir).at(-1);
  if (runId === undefined) {
    return fail("containment", `runDir has no runId segment: ${boundedEcho(dir)}`);
  }
  return runId;
}

/**
 * Canonical worktree roots known to the trusted run repository (#534, #771):
 * the canonical run projectDir plus every listed worktree that independently
 * re-verifies as a worktree of the same repository (forged/stale entries are
 * excluded; probe spawn/signal faults fail closed).
 *
 * #1256: independent re-verification covers both sides of worktree metadata —
 * a main worktree must carry a real `.git` directory matching the common dir,
 * while a linked worktree's absolute git dir must live directly under
 * `<commonDir>/worktrees/<id>` with its `.git` file and admin `gitdir`
 * back-pointer canonicalizing to each other (#1254/#1256). A forged marker
 * or admin back-pointer is excluded and nested independent repositories are
 * rejected by common-dir identity.
 */
function repositoryWorktreeRoots(canonicalRunProject: string, memberName: string): string[] {
  const projectCommonDir = gitCommonDirFor(canonicalRunProject);
  if (projectCommonDir === null) return [canonicalRunProject];
  const result = runGit(["-C", canonicalRunProject, "worktree", "list", "--porcelain"]);
  if (!gitOk(result)) {
    return failGitIo(`cannot list project worktrees to validate workspace root for member ${memberName}`, result);
  }
  const roots = new Set<string>([canonicalRunProject]);
  for (const rawLine of result.stdout.split("\n")) {
    if (!rawLine.startsWith("worktree ")) continue;
    const listed = rawLine.slice("worktree ".length).replace(/\r$/, "");
    if (listed === "" || !isAbsolute(listed)) continue;
    let canonicalListed: string;
    try { canonicalListed = canonicalIfExists(listed); } catch (error) {
      if (error instanceof RunError) continue;
      throw error;
    }
    if (!verifyListedProjectWorktreeRoot(canonicalListed, projectCommonDir, `cannot verify listed project worktree for member ${memberName}`)) continue;
    roots.add(canonicalListed);
  }
  return [...roots];
}

/**
 * Resolve and validate the member's persisted workspace root against the
 * run's trusted repository (#534). Absent rootDir = canonical run
 * projectDir (legacy records). A present rootDir must be absolute and
 * equal to or inside a checkout/worktree of the same repository (e.g. a
 * linked worktree rootDir allowed); anything else fails `invalid_member`
 * before any git op or deletion. The validated canonical root is used for
 * both stored-path validation and pathless crash-orphan recovery.
 *
 * #1254/#1256: validation is repository-identity based, not merely lexical —
 * the root's git common dir must equal the run repository's common dir, its
 * checkout top-level must be one of the independently verified worktree
 * roots, and a root carrying its own `.git` marker must itself be a verified
 * root. That rejects nested foreign repositories and forged `.git` metadata
 * inside the project tree, not just paths lexically outside it.
 */
function validatedWorkspaceRoot(member: MemberRecord, canonicalRunProject: string): string {
  const rawRoot = member.workspace.rootDir;
  if (rawRoot === undefined) return canonicalRunProject;
  if (!isAbsolute(rawRoot)) {
    return failInvalidMember(
      `member ${member.name} workspace rootDir is not absolute: ${boundedEcho(rawRoot)}`,
    );
  }
  const canonicalRoot = canonicalIfExists(rawRoot);
  if (canonicalRoot === canonicalRunProject) return canonicalRoot;
  if (!allowedWorkspaceProjectRoot(canonicalRoot, canonicalRunProject, member.name)) {
    return failInvalidMember(
      `member ${member.name} workspace rootDir escapes the run project's repository: ${boundedEcho(rawRoot)}`,
    );
  }
  return canonicalRoot;
}

/**
 * Verify a stored workspace path against the exact
 * `<validatedRoot>/.teamwork-workspaces/<runId>/<member>` shape.
 * Refreshed/removed workspaces must satisfy this before any git op or
 * deletion runs against the path — a tampered `members.json` path outside
 * the validated root fails `invalid_member`. The expected path is built
 * lexically under the already-canonical validated root and never
 * canonicalized itself: a leaf or ancestor symlink at the expected path
 * must be rejected instead of resolving both sides to the same foreign
 * target. The stored path must both normalize lexically to expected (no
 * alias/`..` paths) and canonicalize (following symlinks) to expected.
 */
function storedWorkspacePath(member: MemberRecord, runId: string, validatedRoot: string): string {
  const stored = member.workspace.path;
  if (stored === undefined) {
    return failInvalidMember(`member ${member.name} has no workspace path`);
  }
  if (!isAbsolute(stored)) {
    return failInvalidMember(
      `member ${member.name} workspace path is not absolute: ${boundedEcho(stored)}`,
    );
  }
  const expected = join(validatedRoot, ".teamwork-workspaces", runId, member.name);
  if (resolve(stored) !== expected) {
    return failInvalidMember(
      `member ${member.name} workspace path escapes its .teamwork-workspaces root: ${boundedEcho(stored)}`,
    );
  }
  if (canonicalIfExists(stored) !== expected) {
    return failInvalidMember(
      `member ${member.name} workspace path is symlinked or escapes its .teamwork-workspaces root: ${boundedEcho(stored)}`,
    );
  }
  return expected;
}

/**
 * Whether `path` is excluded by the repo's sparse-checkout patterns
 * (#749: last matching pattern wins; a plain pattern INCLUDES and `!`
 * EXCLUDES; unmatched paths default to excluded/omitted while sparse
 * checkout is enabled). Reads `<gitDir>/info/sparse-checkout` via
 * `rev-parse --git-dir` (worktree aware through the common dir would need
 * `--git-common-dir`; the per-worktree info file is the one git itself
 * consults for sparse patterns in linked worktrees). Missing/unreadable
 * pattern file or a git probe failure fails closed as "not excluded" —
 * callers treat that as modified, never clean. Pattern matching follows
 * gitignore-like sparse semantics: leading `/` or a middle `/` anchors at
 * the root, otherwise single-segment patterns match basenames at any depth;
 * trailing `/` matches only ancestor directories (never the file itself);
 * non-dirOnly patterns matching an ancestor directory apply to descendants;
 * `*`/`?`/`[...]` use the bounded per-segment matcher. Backslash escapes
 * (`\#`, `\!`, `\ `, `\*`, …) match the literal escaped character (#1318):
 * the raw-line comment/negation checks below run before unescaping, so a
 * leading `\#`/`\!` is a literal, and the glob tokenizer resolves `\x`
 * to literal `x` exactly once.
 */
function sparseCheckoutEnabled(cwd: string): boolean {
  // #669 CR: retained patterns are inert when sparse checkout is
  // disabled (`git sparse-checkout disable` keeps the file) — only an
  // effectively-enabled sparse checkout can make an omission clean.
  const enabled = runGit(["-C", cwd, "config", "--get", "core.sparseCheckout"]);
  if (!gitOk(enabled)) return false;
  const flag = gitFirstLine(enabled).trim().toLowerCase();
  return flag === "true" || flag === "1" || flag === "yes" || flag === "on";
}

function sparseCheckoutGitDir(cwd: string): string | null {
  const gitDirResult = runGit(["-C", cwd, "rev-parse", "--git-dir"]);
  if (!gitOk(gitDirResult)) return null;
  const gitDirRaw = gitFirstLine(gitDirResult);
  if (gitDirRaw === "") return null;
  return isAbsolute(gitDirRaw) ? gitDirRaw : join(cwd, gitDirRaw);
}

interface SparsePattern {
  negated: boolean;
  pat: string;
  anchored: boolean;
  dirOnly: boolean;
}

function stripSparseTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0;
    for (let index = end - 2; index >= 0 && line[index] === "\\"; index -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function parseSparsePatternLine(rawLine: string): SparsePattern | null {
  // #1083: git sparse patterns treat leading whitespace literally — a
  // leading-space " !/x" is NOT a negation. Strip only a trailing CR
  // (CRLF) and unescaped trailing spaces (gitignore syntax); tabs and
  // leading whitespace stay significant. Never trimStart or whole-trim.
  let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  line = stripSparseTrailingSpaces(line);
  if (line === "" || line.startsWith("#")) return null;
  const negated = line.startsWith("!");
  const pattern = negated ? line.slice(1) : line;
  if (pattern === "") return null;
  const leadingSlash = pattern.startsWith("/");
  const trimmed = leadingSlash ? pattern.slice(1) : pattern;
  const dirOnly = trimmed.endsWith("/");
  const patCore = dirOnly ? trimmed.slice(0, -1) : trimmed;
  if (patCore === "") return null;
  return {
    negated,
    pat: patCore,
    anchored: leadingSlash || patCore.includes("/"),
    dirOnly,
  };
}

function parseSparsePatterns(content: string): SparsePattern[] {
  const patterns: SparsePattern[] = [];
  for (const rawLine of content.split("\n")) {
    const pattern = parseSparsePatternLine(rawLine);
    if (pattern !== null) patterns.push(pattern);
  }
  return patterns;
}

function sparsePatternSubjectMatches(pattern: SparsePattern, subject: string): boolean {
  if (pattern.anchored) return globPathMatches(pattern.pat, subject);
  const subjectSegments = subject.split("/");
  const base = subjectSegments.at(-1) ?? subject;
  return globSegmentMatches(pattern.pat, base);
}

function sparsePatternExcludes(cwd: string, path: string): boolean {
  if (!sparseCheckoutEnabled(cwd)) return false;
  const gitDir = sparseCheckoutGitDir(cwd);
  if (gitDir === null) return false;
  let content: string;
  try {
    content = readTextNoFollow(join(gitDir, "info", "sparse-checkout"));
  } catch {
    return false;
  }
  const patterns = parseSparsePatterns(content);
  // Fail closed when sparse checkout is enabled but no readable pattern
  // rules exist: never launder an omission without an include rule.
  if (patterns.length === 0) return false;
  // Sparse-checkout polarity is inverted vs .gitignore: paths unmatched by
  // any pattern are excluded/omitted while sparse checkout is enabled.
  let excluded = true;
  const segments = path.split("/");
  const ancestorDirs: string[] = [];
  for (let end = 1; end < segments.length; end += 1) {
    ancestorDirs.push(segments.slice(0, end).join("/"));
  }
  for (const pattern of patterns) {
    // A trailing-`/` pattern matches only directory prefixes (never the
    // file path itself); other patterns match the file or any ancestor
    // directory so a directory match applies to all descendants.
    const subjects = pattern.dirOnly ? ancestorDirs : [path, ...ancestorDirs];
    const matched = subjects.some((subject) => sparsePatternSubjectMatches(pattern, subject));
    // Plain pattern INCLUDES (excluded=false), `!` pattern EXCLUDES
    // (excluded=true). Last match wins.
    if (matched) excluded = pattern.negated;
  }
  return excluded;
}

/**
 * Whether any skip-worktree or assume-unchanged file's worktree content
 * differs from its index blob (#663 P3, S11; #709). Those bits are
 * deliberate git invisibility — `git status`/`ls-files` hide the edit —
 * so compare content directly: `ls-files -v -s -z` tags each entry
 * with its index sha and flag (`S` = skip-worktree; lowercase =
 * assume-unchanged: `h` assume-unchanged, `s` both). A missing/unreadable
 * file or sha mismatch is changed sole-copy content (except skip-worktree
 * sparse omissions below); spawn/timeout faults fail closed (io).
 */
interface SkipWorktreeEntry {
  skipWorktree: boolean;
  indexMode: string;
  indexSha: string;
  path: string;
}

function parseSkipWorktreeEntry(entry: string): SkipWorktreeEntry | "modified" | null {
  const tag = entry[0] as string;
  const skipWorktree = tag === "S" || tag === "s";
  if (!skipWorktree && !(tag >= "a" && tag <= "z")) return null;
  // Entry shape: `<tag> <mode> <index-sha> <stage>\t<path>` (-z: unquoted).
  const tab = entry.indexOf("\t");
  if (tab < 0) return "modified";
  const fields = entry.slice(2, tab).split(" ");
  const indexMode = fields[0] ?? "";
  const indexSha = (fields[1] ?? "").toLowerCase();
  const path = entry.slice(tab + 1);
  if (path === "" || !GIT_SHA_PATTERN.test(indexSha)) return "modified";
  return { skipWorktree, indexMode, indexSha, path };
}

function lstatWorkspacePathOrNull(cwd: string, path: string, action: string): Stats | null {
  try {
    return lstatSync(join(cwd, path));
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      fail(
        "io",
        `${action}: cannot inspect workspace path ${boundedEcho(path)}: ${errorMessage(error)}`,
      );
    }
    return null;
  }
}

function skipWorktreeEntryModified(
  cwd: string,
  action: string,
  entry: SkipWorktreeEntry,
): boolean {
  const stats = lstatWorkspacePathOrNull(cwd, entry.path, action);
  const hash = hashWorktreeEntryForCompare(cwd, entry.path, entry.indexMode, stats);
  if (hash.spawnErrorCode !== undefined || hash.signal !== null) return failGitIo(action, hash);
  if (!gitOk(hash)) {
    // A sparse-checkout omission is also skip-worktree but deliberately
    // absent from the worktree; the sparse pattern file is the authority
    // for missing entries (excluded -> clean; included/missing -> deleted).
    // Assume-unchanged-only (`h`) entries have no sparse omission excuse.
    // Non-sparse repos have no exclusion, so hash failures stay modified.
    if (stats === null && entry.skipWorktree && sparsePatternExcludes(cwd, entry.path)) return false;
    return true;
  }
  if (stats === null) return true;
  // #713: compare the tracked index mode against the worktree owner-exec
  // bit even when core.fileMode=false hides chmod-only changes from
  // porcelain (skip-worktree/assume-unchanged entries especially).
  // #713/#1023: match index mode/type (exec bit; symlink mode 120000).
  if (!worktreeModeMatches(entry.indexMode, stats)) return true;
  return gitFirstLine(hash).toLowerCase() !== entry.indexSha;
}

function skipWorktreeModified(cwd: string, action: string): boolean {
  const result = runGit(["-C", cwd, "ls-files", "-v", "-s", "-z"]);
  if (!gitOk(result)) return failGitIo(action, result);
  for (const entry of result.stdout.split("\0")) {
    if (entry === "") continue;
    const parsed = parseSkipWorktreeEntry(entry);
    if (parsed === null) continue;
    if (parsed === "modified") return true;
    if (skipWorktreeEntryModified(cwd, action, parsed)) return true;
  }
  return false;
}

/**
 * Dirty survey behind the land/kill guards (#332, extended #663 P3):
 * porcelain dirt short-circuits; otherwise skip-worktree modifications
 * count, and — for fresh member workspaces only (`includeIgnored`) —
 * ignored files count too. A share worktree / branch clone starts
 * without ignored files (seeding excludes them, a clone never copies
 * them), so an ignored file found there is member-created sole-copy
 * WIP; the accepted tradeoff is that member build outputs veto a
 * non-force kill (force remains available). The project survey for
 * inherit members passes `includeIgnored: false`: the project tree is
 * not fresh, ignored build artifacts are ubiquitous there, and an
 * inherit kill deletes nothing (#658). Bare repos have no work tree
 * to survey (#338).
 */
function guardDirty(cwd: string, action: string, includeIgnored: boolean): boolean {
  if (isBareRepository(cwd, action)) return false;
  if (porcelainDirty(cwd, action)) return true;
  if (skipWorktreeModified(cwd, action)) return true;
  if (includeIgnored && ignoredPresent(cwd, action)) return true;
  return false;
}

function gitHeadSha(cwd: string, action: string): string {
  const result = runGit(["-C", cwd, "rev-parse", "HEAD"]);
  if (!gitOk(result)) return failGitIo(action, result);
  const sha = gitFirstLine(result).toLowerCase();
  if (!GIT_SHA_PATTERN.test(sha)) {
    return fail("io", `${action}: unexpected HEAD output: ${boundedEcho(gitFirstLine(result))}`);
  }
  return sha;
}

/**
 * Whether the workspace HEAD commit is already contained in the project
 * HEAD (#524). Used by refresh to auto-detect a merged branch as landed.
 * A non-zero `merge-base --is-ancestor` exit (unmerged branch, including
 * exit 128 when an isolated branch clone's object is absent from the
 * project) is conservatively false — not an error. Spawn/signal/timeout
 * failures fail closed (io), never collapse to landed.
 */
function workspaceHeadContainedInProject(
  runDir: string,
  wsDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): boolean {
  const wsHead = gitHeadSha(
    wsDir,
    `cannot read workspace HEAD to check land state for member ${memberName}`,
  );
  return shaContainedInProject(runDir, wsHead, memberName, options);
}

/** Whether `sha` is already contained in the project HEAD (#663 branch-tip leg). */
function shaContainedInProject(
  runDir: string,
  sha: string,
  memberName: string,
  options?: WorkspaceOptions,
): boolean {
  const handle = loadRun(runDir, options);
  const projectDir = canonicalProjectDir(handle.projectDir);
  const result = runGit(["-C", projectDir, "merge-base", "--is-ancestor", sha, "HEAD"]);
  if (result.spawnErrorCode !== undefined || result.signal !== null) {
    return failGitIo(`cannot check land state for member ${memberName}`, result);
  }
  return result.status === 0;
}

/**
 * Replace a member's whole workspace record under the board lock. Used by
 * removal to CLEAR fields (`{mode}` only): `updateMember`'s workspace
 * patch merges present fields and cannot clear path/branch/etc., so
 * removal needs this wholesale replacement. Unlike `updateMember` it also
 * applies to killed members — post-kill workspace cleanup (Tier 3D1's
 * kill protocol) must be able to clear the record of a tombstoned member.
 */
function replaceMemberWorkspace(
  dir: string,
  memberName: string,
  workspace: MemberWorkspace,
  options?: WorkspaceOptions,
): MemberRecord {
  const now = resolveCreatedAt(options);
  return mutateMembers(dir, (registry) => {
    const member = registry.members[requireMemberIndex(registry, memberName)] as MemberRecord;
    member.workspace = { ...workspace };
    member.updatedAt = now;
    return { value: cloneMember(member), changed: true };
  });
}

/**
 * Create (or idempotently return) a member's workspace (§3.2):
 * - `inherit`: no git; records `{mode, path: <canonical project>}`.
 * - `share`: `git worktree add -b teamwork/<runId>/<member> <wsDir> HEAD`
 *   in the project, seeded from the project's current working tree
 *   (uncommitted/staged/untracked files via a temp index, #526; bare
 *   sources skip seeding and crash-orphan adoption keeps the preserved
 *   checkout); `baseHead` is the new worktree's HEAD and `dirtyAtAdd` the
 *   project's porcelain state surveyed BEFORE the add.
 * - `branch`: `git clone --no-local --no-hardlinks <project> <wsDir>`
 *   (fully isolated object store, no alternates, #527), then
 *   `checkout -b teamwork/<runId>/<member>` inside the clone; same survey. Deliberate parity divergence (#1260): pinned agy 1.6.4 fork code routes `branch` to the git-worktree backend with WIP seeding while its prompt/schema text still says isolated clone; repo `branch` intentionally stays an isolated clone without parent WIP seeding (workaround: use `share` mode or commit parent WIP first).
 *
 * The member must exist and be live; `projectDir` is canonicalized with
 * {@link canonicalProjectDir} semantics (missing dir fails `not_found`)
 * and must be the run's recorded project or a worktree of the same
 * repository — a foreign-repo `projectDir` fails `invalid_member` before
 * any git mutation (#663 P2, #534). Idempotence: a member already holding
 * a workspace path returns it unchanged when mode+path match this
 * request, and fails `invalid_member` otherwise; a path-present
 * share/branch record without `baseHead` fails closed (`io`) instead of
 * returning an uncountable workspace (#663 P2). Git failures fail closed
 * (`io`) with no record update and a
 * best-effort cleanup of any partially created wsDir. A post-publication
 * failure after `members.json` lands (`RunError.published`, #7) propagates
 * WITHOUT cleanup so the published workspace checkout/branch survive.
 * A crash-orphaned
 * checkout/branch with no record is adopted instead of wedging (#324):
 * `baseHead` is then the project HEAD surveyed now and `commitsAhead`
 * counts the preserved commits.
 */
export function createMemberWorkspace(
  runDir: string,
  projectDir: string,
  memberName: string,
  mode: WorkspaceMode,
  options?: WorkspaceOptions,
): MemberWorkspace {
  // Serialize per member across processes (#327/#303): lock first (the
  // deadline starts only once this call actually runs), canonical
  // member name from the registry record so aliases serialize together.
  const dir = assertContainedRunDir(runDir, options);
  const member = getMember(dir, memberName, options);
  return withMemberWorkspaceLock(dir, member.name, () =>
    withGitDeadline(() => createMemberWorkspaceInner(runDir, projectDir, memberName, mode, options)),
  );
}

/**
 * #581 + #11: verify a pre-existing branch-mode wsDir is a crash-orphaned
 * isolated clone of the project — a git work tree rooted at wsDir whose
 * origin points at canonicalProject AND whose git common dir is its own
 * `.git` inside wsDir (never the project's common dir as a linked
 * worktree would be, and never any other foreign common dir), never
 * arbitrary user data or a share worktree. Probe faults fail closed as
 * `io`; non-clone directories return false so the caller refuses.
 */
function verifiedWorktreeTopLevel(wsDir: string, memberName: string): string | null {
  const action = `cannot probe existing workspace path for member ${memberName}`;
  const inside = runGit(["-C", wsDir, "rev-parse", "--is-inside-work-tree"]);
  if (inside.spawnErrorCode !== undefined || inside.signal !== null) return failGitIo(action, inside);
  if (!gitOk(inside) || gitFirstLine(inside) !== "true") return null;
  const top = runGit(["-C", wsDir, "rev-parse", "--show-toplevel"]);
  if (top.spawnErrorCode !== undefined || top.signal !== null) return failGitIo(action, top);
  if (!gitOk(top)) return null;
  try {
    const canonicalTop = canonicalIfExists(gitFirstLine(top));
    return canonicalTop === wsDir ? canonicalTop : null;
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

function originIsProjectOrCloneRoot(
  wsDir: string,
  canonicalProject: string,
  memberName: string,
): boolean {
  const origin = runGit(["-C", wsDir, "config", "--get", "remote.origin.url"]);
  if (origin.spawnErrorCode !== undefined || origin.signal !== null) {
    return failGitIo(`cannot probe existing workspace path for member ${memberName}`, origin);
  }
  if (!gitOk(origin)) return false;
  const originUrl = gitFirstLine(origin);
  if (originUrl === "") return false;
  let canonicalOrigin: string;
  if (originUrl === canonicalProject) canonicalOrigin = canonicalProject;
  else if (isAbsolute(originUrl)) {
    try { canonicalOrigin = canonicalIfExists(originUrl); } catch (error) { if (error instanceof RunError) { return false; } throw error; }
  } else return false;
  const cloneRoot = checkoutRootForWorktree(canonicalProject);
  return canonicalOrigin === canonicalProject || canonicalOrigin === cloneRoot;
}

function canonicalWorkspaceGitMarker(wsDir: string): string | null {
  try {
    return canonicalIfExists(join(wsDir, ".git"));
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

function isCrashOrphanBranchClone(
  canonicalProject: string,
  wsDir: string,
  memberName: string, requireDeletionSafety = false,
): boolean {
  if (verifiedWorktreeTopLevel(wsDir, memberName) === null) return false;
  if (!originIsProjectOrCloneRoot(wsDir, canonicalProject, memberName)) return false;
  // #11: kind check — an isolated clone's common dir is its own `.git`
  // inside wsDir, distinct from the canonical project's common dir. A
  // linked (share) worktree shares the project's common dir and fails.
  const wsCommonDir = gitCommonDirFor(wsDir);
  const projectCommonDir = gitCommonDirFor(canonicalProject);
  if (wsCommonDir === null || projectCommonDir === null) return false;
  if (wsCommonDir === projectCommonDir) return false;
  if (wsCommonDir !== canonicalWorkspaceGitMarker(wsDir)) return false;
  return requireDeletionSafety ? branchCloneObjectsContainedInProject(canonicalProject, wsDir, memberName) : branchCloneRootInProject(canonicalProject, wsDir, memberName);
}

/**
 * #11: verify a pre-existing share-mode wsDir is a genuine linked worktree
 * of the canonical project before adopting it — a checkout on the member
 * branch alone is not proof (a foreign repo or an isolated branch clone
 * can sit on that branch). Requires an inside-work-tree probe, a
 * top-level that canonicalizes exactly to wsDir (plain dirs inside the
 * project also resolve the project common dir, so this check is
 * essential), and a non-null git common dir equal to the canonical
 * project's. Probe faults fail closed as `io`; verified non-matches
 * return false so the caller refuses the dir untouched.
 */
function isProjectLinkedWorktree(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): boolean {
  if (verifiedWorktreeTopLevel(wsDir, memberName) === null) return false;
  const wsCommonDir = gitCommonDirFor(wsDir);
  const projectCommonDir = gitCommonDirFor(canonicalProject);
  if (wsCommonDir === null || projectCommonDir === null) return false;
  if (wsCommonDir !== projectCommonDir) return false;
  return verifyRegisteredLinkedWorktreeRoot(wsDir, projectCommonDir, `cannot verify linked worktree for member ${memberName}`);
}

function assertWorkspaceModeValid(mode: unknown): void {
  if (typeof mode !== "string" || !(WORKSPACE_MODES as readonly string[]).includes(mode)) {
    failInvalidMember(`invalid workspace mode: ${boundedEcho(mode)}`);
  }
}

function assertWorkspaceProjectAllowed(
  canonicalProject: string,
  canonicalRunProject: string,
  memberName: string,
): void {
  // #663 (P2): the caller checkout must be the run's recorded project or a
  // worktree of the same repository (#534 — the same validation
  // refresh/remove apply via validatedWorkspaceRoot against the trusted
  // run project). A foreign-repo projectDir fails invalid_member BEFORE
  // any worktree/branch/exclude mutation; previously it persisted a
  // foreign rootDir that refresh/remove then refused forever (a permanent
  // cross-repo wedge). The run project itself skips the git listing so
  // non-repo runs keep their existing behavior (share/branch fail io at
  // the git legs, inherit needs no git).
  if (canonicalProject === canonicalRunProject) return;
  if (!allowedWorkspaceProjectRoot(canonicalProject, canonicalRunProject, memberName)) {
    failInvalidMember(
      `member ${memberName} workspace projectDir escapes the run project's repository: ${boundedEcho(canonicalProject)}`,
    );
  }
}

function validateExistingMemberWorkspaceForCreate(
  member: MemberRecord,
  mode: WorkspaceMode,
  copyBranch: boolean,
  canonicalRunProject: string,
  runId: string,
): void {
  if (member.workspace.mode !== mode) {
    failInvalidMember(
      `member ${member.name} already has a workspace (mode ${member.workspace.mode}); refusing different mode/path`,
    );
  }
  // #712: validate persisted owner root and stored path like refresh/remove
  // before the idempotent return (symlinked/foreign paths fail
  // invalid_member); legitimate workspaces under an owning checkout still return.
  const validatedRoot = validatedWorkspaceRoot(member, canonicalRunProject);
  if (mode === "inherit") {
    validatedInheritWorkspacePath(member, validatedRoot);
    return;
  }
  storedWorkspacePath(member, runId, validatedRoot);
  // #663 (P2): a path-present share/branch record without baseHead has
  // an unknown ahead-count; returning it as-is would let refresh/land
  // report commitsAhead=0 and launder sole-copy commits into a kill.
  // Fail closed (io), mirroring refresh.
  if (member.workspace.baseHead === undefined && !copyBranch) {
    fail(
      "io",
      `cannot create workspace for member ${member.name}: existing workspace record has a path but no baseHead`,
    );
  }
}

function assertWorkspacePathExact(wsDir: string): void {
  if (canonicalIfExists(wsDir) !== wsDir) {
    fail("containment", `workspace path escapes its root: ${boundedEcho(wsDir)}`);
  }
}

function ensureWorkspaceParentDirectory(canonicalProject: string, wsRootParent: string): void {
  try {
    assertNoSymlinkComponents(canonicalProject, wsRootParent);
    mkdirSync(wsRootParent, { recursive: true, mode: DIR_MODE });
    assertNoSymlinkComponents(canonicalProject, wsRootParent);
  } catch (error) {
    if (error instanceof RunError) throw error;
    fail("io", `cannot create workspace parent ${wsRootParent}: ${errorMessage(error)}`);
  }
}

interface WorkspaceCreateContext {
  canonicalProject: string;
  wsDir: string;
  wsRootParent: string;
  memberName: string;
  mode: WorkspaceMode;
  existedBefore: boolean;
  branch: string;
  createdBranch: string | null;
  adoptedExisting: boolean;
  seededFromParent: boolean;
}

function collectNestedUntrackedRepos(canonicalProject: string, memberName: string): string[] {
  // #1080: plain `git add -A` fails on an untracked nested Git
  // repository with no commit checked out. Match agy 1.6.3: list
  // untracked non-ignored entries (ls-files omits non-regular
  // entries like FIFOs and reports nested repositories as directory
  // entries ending in "/") and exclude those nested repo dirs from
  // the snapshot while keeping symlinks and all other WIP.
  const othersResult = runGitWithWorktree(
    canonicalProject,
    [...WORKTREE_CONFIG_OVERRIDE_ARGS, "ls-files", "--others", "--exclude-standard", "-z"],
  );
  if (!gitOk(othersResult)) {
    failGitIo(`cannot snapshot project working tree for member ${memberName}`, othersResult);
  }
  const nestedRepos: string[] = [];
  for (const entry of othersResult.stdout.split("\0")) {
    if (entry !== "" && entry.endsWith("/")) nestedRepos.push(entry.slice(0, -1));
  }
  return nestedRepos;
}

function writeSeedPathspecFile(
  seedTempDir: string,
  nestedRepos: readonly string[],
  memberName: string,
): string {
  const pathspecFile = join(seedTempDir, "pathspec");
  const pathspecs = [
    ".",
    ...nestedRepos.map((nested) => `:(exclude,literal)${nested}`),
  ];
  const pathspecFd = openSync(pathspecFile, "wx", 0o600);
  let pathspecWriteFailure: string | undefined;
  try {
    writeAllSync(pathspecFd, Buffer.from(`${pathspecs.join("\0")}\0`, "utf8"));
  } catch (error) {
    pathspecWriteFailure = errorMessage(error);
  }
  const closeDetail = closeSyncGuarded(pathspecFd);
  if (pathspecWriteFailure !== undefined) {
    const closeSuffix = closeDetail !== undefined ? `; close failed: ${closeDetail}` : "";
    fail(
      "io",
      `cannot snapshot project working tree for member ${memberName}: cannot write seed pathspec: ${pathspecWriteFailure}${closeSuffix}`,
    );
  }
  if (closeDetail !== undefined) {
    fail(
      "io",
      `cannot snapshot project working tree for member ${memberName}: cannot write seed pathspec: close failed: ${closeDetail}`,
    );
  }
  return pathspecFile;
}

function runSeedGitAdd(
  canonicalProject: string,
  seedEnv: { GIT_INDEX_FILE: string },
  nestedRepos: readonly string[],
  seedTempDir: string,
  memberName: string,
): void {
  let addResult: GitRunResult;
  if (nestedRepos.length === 0) {
    addResult = runGitWithWorktree(canonicalProject, [...WORKTREE_CONFIG_OVERRIDE_ARGS, "add", "-A"], seedEnv);
  } else {
    const pathspecFile = writeSeedPathspecFile(seedTempDir, nestedRepos, memberName);
    addResult = runGitWithWorktree(
      canonicalProject,
      [...WORKTREE_CONFIG_OVERRIDE_ARGS, "add", "-A", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"],
      seedEnv,
    );
  }
  if (!gitOk(addResult)) {
    failGitIo(`cannot snapshot project working tree for member ${memberName}`, addResult);
  }
}

function snapshotProjectTreeWithTempDir(canonicalProject: string, memberName: string): string {
  let seedTempDir: string | null = null;
  try {
    const tempDir = mkdtempSync(join(tmpdir(), "teamwork-seed-"));
    seedTempDir = tempDir;
    const seedEnv = { GIT_INDEX_FILE: join(tempDir, "index") };
    copyProjectIndexForSeed(canonicalProject, seedEnv.GIT_INDEX_FILE, memberName);
    const nestedRepos = collectNestedUntrackedRepos(canonicalProject, memberName);
    runSeedGitAdd(canonicalProject, seedEnv, nestedRepos, tempDir, memberName);
    const treeResult = runGit(["-C", canonicalProject, "write-tree"], undefined, seedEnv);
    if (!gitOk(treeResult)) {
      failGitIo(`cannot snapshot project working tree for member ${memberName}`, treeResult);
    }
    const tree = gitFirstLine(treeResult).toLowerCase();
    if (!GIT_SHA_PATTERN.test(tree)) {
      fail(
        "io",
        `cannot snapshot project working tree for member ${memberName}: invalid tree sha: ${boundedEcho(gitFirstLine(treeResult))}`,
      );
    }
    return tree;
  } finally {
    if (seedTempDir !== null) rmSync(seedTempDir, { recursive: true, force: true });
  }
}

function snapshotProjectWorkingTreeForSeed(canonicalProject: string, memberName: string): string | null {
  // #526: agy parity — a fresh share worktree starts from the project's
  // current files including uncommitted/staged/untracked WIP. Snapshot
  // the working tree through a temp index OUTSIDE the project so the
  // project's own index is untouched, then seed the new worktree after
  // `worktree add` (bare sources have no work tree to snapshot).
  if (
    isBareRepository(
      canonicalProject,
      `cannot survey project repository type before creating workspace for member ${memberName}`,
    )
  ) {
    return null;
  }
  return snapshotProjectTreeWithTempDir(canonicalProject, memberName);
}

function assertProjectLinkedWorktreeForCreate(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): void {
  // #11: a checkout on our branch is not enough — adopt only a genuine
  // linked worktree of this project; any clone/foreign/plain dir is
  // refused untouched (`invalid_input`) before adoption or removal.
  if (!isProjectLinkedWorktree(canonicalProject, wsDir, memberName)) {
    fail(
      "invalid_input",
      `workspace path already exists and is not a linked worktree of this project for member ${memberName}: ${boundedEcho(wsDir)}`,
    );
  }
}

function createFreshShareWorkspace(ctx: WorkspaceCreateContext, branchExistedBefore: boolean): void {
  const seedTree = snapshotProjectWorkingTreeForSeed(ctx.canonicalProject, ctx.memberName);
  const result = runGitWithWorktree(ctx.canonicalProject, ["worktree", "add", "-b", ctx.branch, ctx.wsDir, "HEAD"]);
  if (!gitOk(result)) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      branchExistedBefore ? null : ctx.branch,
    );
    failGitIo(`cannot create share workspace for member ${ctx.memberName}`, result);
  }
  ctx.createdBranch = ctx.branch;
  if (seedTree === null) return;
  const readResult = runGitWithWorktree(ctx.wsDir, ["read-tree", "-u", "--reset", seedTree]);
  if (!gitOk(readResult)) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      ctx.createdBranch,
    );
    failGitIo(`cannot seed share workspace for member ${ctx.memberName}`, readResult);
  }
  const resetResult = runGitWithWorktree(ctx.wsDir, ["reset", "-q"]);
  if (!gitOk(resetResult)) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      ctx.createdBranch,
    );
    failGitIo(`cannot seed share workspace for member ${ctx.memberName}`, resetResult);
  }
  ctx.seededFromParent = true;
}

function setupShareWorkspace(ctx: WorkspaceCreateContext): void {
  // Branch ownership for failed-creation cleanup: only a branch this
  // attempt created may be deleted. For share, probe existence before the
  // `worktree add -b` so a failed add that nevertheless created the branch
  // cleans up, while a pre-existing branch is always preserved.
  //
  // Crash-orphan adoption (#324): a kill between the git work and the
  // record persist (or a prior remove that preserved an unlanded branch)
  // leaves wsDir/branch behind with no record. Retrying create must
  // recover, not wedge forever on "branch already exists": when wsDir
  // already is a checkout of our branch, adopt it in place; when only
  // the branch survives, add the worktree on the EXISTING branch
  // (createdBranch stays null so failure cleanup preserves the ref and
  // its commits). An adopted workspace bases `baseHead` on the project
  // HEAD surveyed now, so commitsAhead honestly counts the preserved
  // commits as ahead instead of falsely reporting them landed.
  const branchProbe = probeGitBranch(ctx.canonicalProject, ctx.branch);
  if (branchProbe.state === "failed") {
    failGitIo(`cannot probe existing share branch for member ${ctx.memberName}`, branchProbe.result);
  }
  const branchExistedBefore = branchProbe.state === "present";
  if (ctx.existedBefore && workspaceBranchOf(ctx.wsDir) === ctx.branch) {
    assertProjectLinkedWorktreeForCreate(ctx.canonicalProject, ctx.wsDir, ctx.memberName);
    ctx.adoptedExisting = true;
    return;
  }
  if (branchExistedBefore && !ctx.existedBefore) {
    const result = runGitWithWorktree(ctx.canonicalProject, ["worktree", "add", ctx.wsDir, ctx.branch]);
    if (!gitOk(result)) {
      cleanupPartialWorkspace(
        ctx.canonicalProject,
        ctx.wsDir,
        ctx.wsRootParent,
        ctx.memberName,
        ctx.mode,
        ctx.existedBefore,
        null,
      );
      failGitIo(`cannot adopt share branch for member ${ctx.memberName}`, result);
    }
    ctx.adoptedExisting = true;
    return;
  }
  createFreshShareWorkspace(ctx, branchExistedBefore);
}

function assertCrashOrphanBranchCloneForCreate(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): void {
  if (!isCrashOrphanBranchClone(canonicalProject, wsDir, memberName)) {
    fail(
      "invalid_input",
      `workspace path already exists and is not a crash-orphaned clone for member ${memberName}: ${boundedEcho(wsDir)}`,
    );
  }
}

function setupBranchWorkspace(ctx: WorkspaceCreateContext): void {
  if (ctx.existedBefore && workspaceBranchOf(ctx.wsDir) === ctx.branch) {
    // Branch-mode crash orphan: clone+checkout landed, record did not.
    // #11: adopt only a verified isolated clone of this project; a
    // share-style worktree or foreign repo on the same branch is refused
    // untouched before any checkout or removal.
    assertCrashOrphanBranchCloneForCreate(ctx.canonicalProject, ctx.wsDir, ctx.memberName);
    ctx.adoptedExisting = true;
    return;
  }
  if (ctx.existedBefore) {
    // #581: branch-mode crash orphan killed after clone landed on the
    // default/another branch but before `checkout -b` / record persist.
    // Adopt only a verified clone of this project; arbitrary user data
    // fails closed untouched.
    assertCrashOrphanBranchCloneForCreate(ctx.canonicalProject, ctx.wsDir, ctx.memberName);
    const adoptResult = runGit(["-C", ctx.wsDir, "checkout", "-b", ctx.branch]);
    if (!gitOk(adoptResult)) {
      failGitIo(`cannot adopt orphaned branch workspace for member ${ctx.memberName}`, adoptResult);
    }
    ctx.adoptedExisting = true;
    return;
  }
  ctx.canonicalProject = checkoutRootForWorktree(ctx.canonicalProject);
  // #527: full isolated local clone (no alternates, no hardlinks) so the
  // workspace object store survives source reset/reflog-expire/gc. Deliberate parity divergence (#1260): agy 1.6.4 fork code routes `branch` to the git-worktree backend with WIP seeding while its prompt/schema text still says isolated clone; repo `branch` stays an isolated clone without parent WIP seeding (workaround: use `share` mode or commit parent WIP first).
  const cloneResult = runGit(["clone", "--no-local", "--no-hardlinks", ctx.canonicalProject, ctx.wsDir]);
  if (!gitOk(cloneResult)) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      null,
    );
    failGitIo(`cannot clone branch workspace for member ${ctx.memberName}`, cloneResult);
  }
  const checkoutResult = runGit(["-C", ctx.wsDir, "checkout", "-b", ctx.branch]);
  if (!gitOk(checkoutResult)) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      null,
    );
    failGitIo(`cannot create branch workspace for member ${ctx.memberName}`, checkoutResult);
  }
  // Branch-mode cleanup needs no branch deletion: the branch lives only
  // inside the clone, which the contained rm removes with the dir.
}

interface CreatedWorkspaceSurvey {
  baseHead: string;
  commitsAhead: number;
  dirty: boolean;
}

function surveyCreatedWorkspaceHead(ctx: WorkspaceCreateContext): CreatedWorkspaceSurvey {
  let baseHead: string;
  let commitsAhead = 0;
  let dirty = false;
  try {
    baseHead = ctx.adoptedExisting
      ? gitHeadSha(ctx.canonicalProject, `cannot read project HEAD to adopt orphaned workspace for member ${ctx.memberName}`)
      : gitHeadSha(ctx.wsDir, `cannot read HEAD in new workspace for member ${ctx.memberName}`);
    if (ctx.adoptedExisting) {
      commitsAhead = countCommitsAhead(ctx.wsDir, baseHead, ctx.memberName, ctx.mode === "branch", ctx.canonicalProject);
      dirty = porcelainDirty(ctx.wsDir, `cannot survey adopted workspace status for member ${ctx.memberName}`);
    } else if (ctx.seededFromParent) {
      dirty = porcelainDirty(ctx.wsDir, `cannot survey seeded workspace status for member ${ctx.memberName}`);
    }
  } catch (error) {
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      ctx.createdBranch,
    );
    throw error;
  }
  return { baseHead, commitsAhead, dirty };
}

function persistCreatedWorkspace(
  dir: string,
  ctx: WorkspaceCreateContext,
  dirtyAtAdd: boolean,
  survey: CreatedWorkspaceSurvey,
  recordRootDir: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  try {
    const updated = updateMember(
      dir,
      ctx.memberName,
      {
        workspace: {
          mode: ctx.mode,
          path: ctx.wsDir,
          branch: ctx.branch,
          baseHead: survey.baseHead,
          dirtyAtAdd,
          dirty: survey.dirty,
          commitsAhead: survey.commitsAhead,
          landed: false,
          rootDir: recordRootDir,
        },
      },
      options,
    );
    return { ...updated.workspace };
  } catch (error) {
    // #7: a post-publication failure (e.g. post-rename directory fsync)
    // means members.json already references this workspace checkout/branch
    // — never clean up published state; propagate the durability error.
    if (error instanceof RunError && error.published) throw error;
    // The workspace exists on disk but must not half-register: clean it up
    // best-effort and propagate the persistence failure unchanged.
    cleanupPartialWorkspace(
      ctx.canonicalProject,
      ctx.wsDir,
      ctx.wsRootParent,
      ctx.memberName,
      ctx.mode,
      ctx.existedBefore,
      ctx.createdBranch,
    );
    throw error;
  }
}

function createMemberWorkspaceInner(
  runDir: string,
  projectDir: string,
  memberName: string,
  mode: WorkspaceMode,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const dir = assertContainedRunDir(runDir, options);
  const runId = runIdFromRunDir(dir);
  const member = getMember(dir, memberName, options);
  assertWorkspaceModeValid(mode);
  if (member.state === "killed") {
    failInvalidMember(`cannot create a workspace for killed member: ${member.name}`);
  }
  const canonicalProject = canonicalProjectDir(projectDir);
  const canonicalRunProject = canonicalProjectDir(loadRun(dir, options).projectDir);
  const copyBranch = mode === "branch" && gitCommonDirFor(canonicalRunProject) === null;
  assertWorkspaceProjectAllowed(canonicalProject, canonicalRunProject, member.name);
  const wsRootParent = join(canonicalProject, ".teamwork-workspaces", runId);
  const expectedPath =
    mode === "inherit" ? canonicalProject : join(wsRootParent, member.name);
  const existingPath = member.workspace.path;
  if (existingPath !== undefined) {
    validateExistingMemberWorkspaceForCreate(member, mode, copyBranch, canonicalRunProject, runId);
    return { ...member.workspace };
  }
  if (mode === "inherit") {
    const updated = updateMember(
      dir,
      member.name,
      { workspace: { mode, path: canonicalProject, rootDir: canonicalProject } },
      options,
    );
    return { ...updated.workspace };
  }

  const wsDir = expectedPath;
  const recordRootDir = canonicalProject;
  // Containment re-verified before ANY git op: no symlinked component below
  // the project, and the canonical wsDir is exactly the expected path.
  assertNoSymlinkComponents(canonicalProject, wsDir);
  assertWorkspacePathExact(wsDir);
  // Hygiene exclude before the dirty survey so the workspace root itself
  // never counts as project dirt. Non-fatal by integrator decision.
  ensureWorkspaceExclude(canonicalProject);
  const dirtyAtAdd = copyBranch ? false : porcelainDirty(
    canonicalProject,
    `cannot survey project status before creating workspace for member ${member.name}`,
  );
  const existedBefore = pathExistsLstat(wsDir);
  ensureWorkspaceParentDirectory(canonicalProject, wsRootParent);
  assertWorkspacePathExact(wsDir);
  // Non-VCS branch workspaces are isolated directory copies (#1261).
  if (copyBranch) {
    return createNonGitBranchWorkspaceRecord({
      dir,
      memberName: member.name,
      mode,
      wsDir,
      canonicalProject,
      wsRootParent,
      existedBefore,
      options,
    });
  }

  const ctx: WorkspaceCreateContext = {
    canonicalProject,
    wsDir,
    wsRootParent,
    memberName: member.name,
    mode,
    existedBefore,
    branch: `teamwork/${runId}/${member.name}`,
    createdBranch: null,
    adoptedExisting: false,
    seededFromParent: false,
  };
  if (mode === "share") setupShareWorkspace(ctx);
  else setupBranchWorkspace(ctx);
  const survey = surveyCreatedWorkspaceHead(ctx);
  chmodDirBestEffort(ctx.wsDir);
  // Hygiene exclude again after success (idempotent; still non-fatal).
  ensureWorkspaceExclude(ctx.canonicalProject);
  return persistCreatedWorkspace(dir, ctx, dirtyAtAdd, survey, recordRootDir, options);
}

/**
 * Refresh a share/branch workspace's `commitsAhead`, `dirty`, and
 * `landed` (§3.2): `git rev-list --count <baseHead>..HEAD` plus a
 * porcelain survey inside the workspace (a path-present record with an
 * absent `baseHead` fails closed `io` — the ahead-count is unknown and
 * must never read as 0/landed, #663 P2 cf. #525; a
 * recorded-but-unreachable baseHead fails `io`). A
 * clean workspace whose HEAD is already an ancestor of the project HEAD
 * auto-sets `landed` (#524). In branch and share modes the count is the
 * union over HEAD and the member branch tip (`teamwork/<runId>/<member>`),
 * and landed revalidation/auto-land require the branch tip contained too —
 * detaching HEAD or switching branches must not hide sole-copy branch
 * commits from the land guard (#663/#711). Persists via
 * `updateMember` and returns the workspace record. For `inherit` the
 * project tree is surveyed for dirty edits instead (#658; ignored files
 * excluded) and a clean, previously-unsurveyed inherit record returns
 * unchanged. The stored path is shape-checked against the exact
 * `.teamwork-workspaces/<runId>/<member>` root first.
 */
export function refreshMemberWorkspace(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const dir = assertContainedRunDir(runDir, options);
  const member = getMember(dir, memberName, options);
  return withMemberWorkspaceLock(dir, member.name, () =>
    withGitDeadline(() => refreshMemberWorkspaceInner(runDir, memberName, options)),
  );
}

function refreshInheritMemberWorkspace(
  dir: string,
  member: MemberRecord,
  options?: WorkspaceOptions,
): MemberWorkspace {
  // #658 (P3): inherit is the project tree itself, so the dirty veto
  // must survey it — returning the record unsurveyed read as clean
  // (landed:true) and a non-force kill flagged the member despite
  // dirty edits. Survey the validated workspace root (run project or
  // its persisted linked-worktree root, #534) with porcelain +
  // skip-worktree dirt, never ignored files (see guardDirty). A
  // non-git project has no dirty state to survey and returns the
  // record unchanged, as does a clean survey with no stale dirty
  // flag — the legacy inherit record shape is preserved.
  const handle = loadRun(dir, options);
  const canonicalRunProject = canonicalProjectDir(handle.projectDir);
  if (gitCommonDirFor(canonicalRunProject) === null) return { ...member.workspace };
  const surveyRoot = validatedWorkspaceRoot(member, canonicalRunProject);
  const dirty = guardDirty(
    surveyRoot,
    `cannot survey project status for inherit member ${member.name}`,
    false,
  );
  if (!dirty && member.workspace.dirty !== true) {
    // Pathless inherit records stay untouched on disk but report clean.
    return member.workspace.path === undefined
      ? { ...member.workspace, dirty: false }
      : { ...member.workspace };
  }
  const surveyed: MemberWorkspace = { ...member.workspace, dirty };
  if (dirty) surveyed.landed = false;
  // #552: killed members refuse registry patches — return the fresh
  // survey read-only.
  if (member.state === "killed") return surveyed;
  const updated = updateMember(dir, member.name, { workspace: surveyed }, options);
  return { ...updated.workspace };
}

interface WorkspaceAheadScan {
  wsDir: string;
  branchRepo: string;
  isSharedWorkspace: boolean;
  baseHead: string;
  derivedBranch: string;
  aheadRanges: string[];
  branchTipSha: string | undefined;
  branchRef: string | undefined;
  wsHeadSha: string | undefined;
  extraBranchRefs: Array<{ ref: string; tipSha: string }>;
}

function initWorkspaceAheadScan(
  member: MemberRecord,
  dir: string,
  canonicalRunProject: string,
  wsDir: string,
): WorkspaceAheadScan {
  const baseHead = member.workspace.baseHead;
  if (baseHead === undefined) {
    // #663 (P2): a path-present share/branch record without baseHead has
    // an unknown ahead-count — without baseHead there is nothing to count
    // from (the branch tip alone cannot count ahead). Fail closed (io)
    // like #525's landedHead-missing precedent; never refresh the count
    // to 0, which land/the kill guard would read as landed and destroy
    // sole-copy branch commits.
    fail(
      "io",
      `cannot refresh workspace for member ${member.name}: workspace record has a path but no baseHead`,
    );
  }
  if (!GIT_SHA_PATTERN.test(baseHead)) {
    failInvalidMember(
      `member ${member.name} workspace baseHead is not a git sha: ${boundedEcho(baseHead)}`,
    );
  }
  // #1078: in share mode the member branch ref lives in the shared canonical
  // project repository; probe and count against it rather than wsDir so a
  // replaced workspace clone cannot hide the project's unmerged branch tip.
  // Branch-mode clones keep their isolated refs inside wsDir.
  const isSharedWorkspace = member.workspace.mode === "share";
  const branchRepo = isSharedWorkspace ? canonicalRunProject : wsDir;
  const derivedBranch = `teamwork/${runIdFromRunDir(dir)}/${member.name}`;
  const scan: WorkspaceAheadScan = {
    wsDir,
    branchRepo,
    isSharedWorkspace,
    baseHead,
    derivedBranch,
    aheadRanges: [],
    branchTipSha: undefined,
    branchRef: undefined,
    wsHeadSha: undefined,
    extraBranchRefs: [],
  };
  // #663/#711: in branch and share modes the member branch tip must not be
  // hidden by a detached/switched HEAD (share reaches the shared ref via the
  // linked common dir). Union baseHead..HEAD and baseHead..<branch>; failed probe -> io.
  // #1074: isolated branch clones also count all local branch/tag/stash refs.
  // #1320: bounded HEAD/derived-branch reflog entries count too (below).
  if (isSharedWorkspace) {
    scan.wsHeadSha = gitHeadSha(
      wsDir,
      `cannot read workspace HEAD to refresh workspace for member ${member.name}`,
    );
    scan.aheadRanges.push(`${baseHead}..${scan.wsHeadSha}`);
  } else {
    scan.aheadRanges.push(`${baseHead}..HEAD`);
  }
  const tip = shareBranchTip(branchRepo, derivedBranch);
  if (tip.state === "failed") {
    fail("io", `cannot read member branch tip to refresh workspace for member ${member.name}`);
  }
  if (tip.state === "present") {
    scan.branchTipSha = tip.sha;
    scan.branchRef = derivedBranch;
    scan.aheadRanges.push(`${baseHead}..refs/heads/${derivedBranch}`);
  }
  if (member.workspace.mode === "branch") {
    for (const localRef of branchCloneLocalRefs(wsDir, member.name, canonicalRunProject)) {
      if (localRef.ref === `refs/heads/${derivedBranch}`) continue;
      scan.aheadRanges.push(`${baseHead}..${localRef.tipSha}`);
      scan.extraBranchRefs.push(localRef);
    }
  }
  return scan;
}

function countWorkspaceAheadRanges(
  branchRepo: string,
  aheadRanges: readonly string[],
  memberName: string,
): number {
  const countResult = runGit([
    "-C",
    branchRepo,
    "rev-list",
    "--count",
    ...aheadRanges,
  ]);
  if (!gitOk(countResult)) {
    failGitIo(`cannot refresh workspace for member ${memberName}`, countResult);
  }
  const countText = gitFirstLine(countResult);
  if (!/^\d+$/.test(countText)) {
    fail("io", `cannot refresh workspace for member ${memberName}: invalid rev-list count: ${boundedEcho(countText)}`);
  }
  return Number(countText);
}

function workspaceReflogShas(scan: WorkspaceAheadScan, member: MemberRecord): Set<string> {
  // #1320: reflog-only sole-copy commits (detach-at-base + branch reset
  // strands a commit in HEAD/derived-branch reflogs only) must count
  // ahead-of-base and veto landed like extra local refs, in both modes.
  const shas = new Set<string>();
  for (const sha of reflogEntryShas(scan.wsDir, "HEAD", member.name)) shas.add(sha);
  if (scan.branchTipSha !== undefined) {
    for (const sha of reflogEntryShas(scan.branchRepo, `refs/heads/${scan.derivedBranch}`, member.name)) {
      shas.add(sha);
    }
  }
  return shas;
}

function accountedWorkspaceReflogTips(
  settledHeadSha: string,
  scan: WorkspaceAheadScan,
  member: MemberRecord,
): string[] {
  // Candidates already accounted for by base/HEAD/branch-tip/landed pin,
  // or still owned by a canonical project ref (#1248 identity), are
  // skipped so normal merged/landed/checkout-tag flows do not regress.
  const accountedTips: string[] = [settledHeadSha];
  if (scan.branchTipSha !== undefined) accountedTips.push(scan.branchTipSha);
  const landedPin = member.workspace.landedHead?.toLowerCase();
  if (landedPin !== undefined && GIT_SHA_PATTERN.test(landedPin)) accountedTips.push(landedPin);
  // #1320 follow-up: reflog heads an explicit landing acknowledged
  // (e.g. the pre-amend SHA) are accounted like the pin itself, so
  // an amended-and-landed commit is not double-counted or un-landed.
  for (const head of member.workspace.landedReflogHeads ?? []) {
    if (GIT_SHA_PATTERN.test(head)) accountedTips.push(head.toLowerCase());
  }
  return accountedTips;
}

function addWorkspaceReflogAheadRanges(
  scan: WorkspaceAheadScan,
  member: MemberRecord,
  canonicalRunProject: string,
  reflogShas: ReadonlySet<string>,
  accountedTips: readonly string[],
): void {
  const baseHeadLower = scan.baseHead.toLowerCase();
  let projectTips: string[] | undefined;
  let ownHistory: WorktreeHistory | undefined;
  let outsideTips: string[] | undefined;
  for (const sha of reflogShas) {
    const action = `cannot check reflog containment to refresh workspace for member ${member.name}`;
    if (shaIsAncestorInRepo(scan.branchRepo, sha, baseHeadLower, action)) continue;
    if (accountedTips.some((tip) => shaIsAncestorInRepo(scan.branchRepo, sha, tip, action))) continue;
    if (scan.isSharedWorkspace) ownHistory ??= sharedWorktreeHistory(scan.wsDir, member.name);
    let vouchingTips: string[];
    if (ownHistory?.created.has(sha) === true) {
      outsideTips ??= projectTipsOutsideWorktree(canonicalRunProject, ownHistory, member.name);
      vouchingTips = outsideTips;
    } else {
      projectTips ??= projectRefTipShas(canonicalRunProject, member.name);
      vouchingTips = projectTips;
    }
    if (tipContainedInAnyProjectRef(canonicalRunProject, sha, vouchingTips, member.name)) continue;
    scan.aheadRanges.push(`${scan.baseHead}..${sha}`);
    if (!scan.extraBranchRefs.some((entry) => entry.tipSha === sha)) {
      scan.extraBranchRefs.push({ ref: `reflog-${sha}`, tipSha: sha });
    }
  }
}

function countWorkspaceAheadWithReflogs(
  scan: WorkspaceAheadScan,
  member: MemberRecord,
  canonicalRunProject: string,
): number {
  // Primary ranges count first so their failure surface (#1258 bad-object
  // revision ranges) is preserved ahead of the reflog probe below.
  let commitsAhead = countWorkspaceAheadRanges(scan.branchRepo, scan.aheadRanges, member.name);
  const reflogShas = workspaceReflogShas(scan, member);
  if (reflogShas.size === 0) return commitsAhead;
  const settledHeadSha =
    scan.wsHeadSha ??
    gitHeadSha(scan.wsDir, `cannot read workspace HEAD to refresh workspace for member ${member.name}`);
  scan.wsHeadSha = settledHeadSha;
  const accountedTips = accountedWorkspaceReflogTips(settledHeadSha, scan, member);
  const rangesBeforeReflog = scan.aheadRanges.length;
  addWorkspaceReflogAheadRanges(scan, member, canonicalRunProject, reflogShas, accountedTips);
  if (scan.aheadRanges.length > rangesBeforeReflog) {
    commitsAhead = countWorkspaceAheadRanges(scan.branchRepo, scan.aheadRanges, member.name);
  }
  return commitsAhead;
}

function gitParentSha(repo: string, sha: string): string | undefined {
  const res = runGit(["-C", repo, "rev-parse", `${sha}^`]);
  if (!gitOk(res)) return undefined;
  const text = res.stdout.trim().toLowerCase();
  return GIT_SHA_PATTERN.test(text) ? text : undefined;
}

function reflogRewriteAcknowledgesLanding(
  member: MemberRecord,
  landedHead: string,
  headSha: string,
  headContainedInTip: boolean,
  scan: WorkspaceAheadScan,
): boolean {
  // CR (PR #1325): an amend rewrites the tip/HEAD off the pin; when
  // the pre-rewrite SHA (the pin) is an acknowledged reflog head
  // and the new tip shares the pin's parent (one rewrite, no new
  // divergent work), the explicit landing still holds. A later
  // commit on top has a different parent chain and vetoes below.
  const pin = landedHead.toLowerCase();
  const acknowledged = new Set((member.workspace.landedReflogHeads ?? []).map((h) => h.toLowerCase()));
  if (!acknowledged.has(pin) || scan.branchTipSha === undefined || scan.branchTipSha === pin) return false;
  const rewriteAction = `cannot check reflog rewrite to refresh workspace for member ${member.name}`;
  const pinParent = gitParentSha(scan.branchRepo, pin);
  const tipParent = gitParentSha(scan.branchRepo, scan.branchTipSha);
  const headIsTipOrBehind = scan.isSharedWorkspace
    ? headSha === scan.branchTipSha ||
      shaIsAncestorInRepo(scan.branchRepo, headSha, scan.branchTipSha, rewriteAction)
    : headContainedInTip;
  return pinParent !== undefined && pinParent === tipParent && headIsTipOrBehind;
}

function explicitWorkspaceLanded(
  member: MemberRecord,
  wsDir: string,
  canonicalRunProject: string,
  scan: WorkspaceAheadScan,
): boolean {
  // #524/#525: a clean workspace whose HEAD commit is already contained in
  // the project HEAD (e.g. its branch was merged) counts as landed without
  // an explicit mark. An explicit landed:true is revalidated against the
  // persisted landedHead tip marker: marker missing (legacy) or mismatch
  // (new unmerged commits after marking) reopens landed=false, after which
  // the ancestry check above may still auto-land clean contained work.
  if (member.workspace.landed !== true || member.workspace.landedHead === undefined) return false;
  const landedHead = member.workspace.landedHead;
  const headSha = scan.wsHeadSha ?? gitHeadSha(
    wsDir,
    `cannot read workspace HEAD to revalidate land state for member ${member.name}`,
  );
  if (scan.branchTipSha === undefined || scan.branchRef === undefined) {
    return headSha === landedHead.toLowerCase();
  }
  // #663/#711 branch and share modes: the explicit-land pin is the
  // member branch tip. Landed holds only while the tip still equals the
  // pin AND HEAD has no commits beyond the tip (detaching to an
  // ancestor is fine; a new divergent commit on detached HEAD reopens
  // the guard). #1078: share mode compares against the branch ref in
  // the canonical project repository, not inside wsDir.
  const beyond = scan.isSharedWorkspace
    ? runGit(["-C", canonicalRunProject, "merge-base", "--is-ancestor", headSha, `refs/heads/${scan.branchRef}`])
    : runGit(["-C", wsDir, "merge-base", "--is-ancestor", "HEAD", `refs/heads/${scan.branchRef}`]);
  if (beyond.spawnErrorCode !== undefined || beyond.signal !== null) {
    failGitIo(`cannot revalidate land state for member ${member.name}`, beyond);
  }
  let landed = scan.branchTipSha === landedHead.toLowerCase() && beyond.status === 0;
  if (!landed && member.workspace.landedReflogHeads !== undefined) {
    landed = reflogRewriteAcknowledgesLanding(member, landedHead, headSha, beyond.status === 0, scan);
  }
  return landed;
}

function autoDetectedWorkspaceLanded(
  dir: string,
  wsDir: string,
  member: MemberRecord,
  branchTipSha: string | undefined,
  options?: WorkspaceOptions,
): boolean {
  let landed = workspaceHeadContainedInProject(dir, wsDir, member.name, options);
  if (landed && branchTipSha !== undefined) {
    // #663/#711: detached HEAD at baseHead is trivially contained; the member
    // branch tip must be contained in the project too (share mode included).
    landed = shaContainedInProject(dir, branchTipSha, member.name, options);
  }
  return landed;
}

function refreshMemberWorkspaceInner(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const dir = assertContainedRunDir(runDir, options);
  const member = getMember(dir, memberName, options);
  if (member.workspace.mode === "inherit") {
    return refreshInheritMemberWorkspace(dir, member, options);
  }
  // #533: a pathless share/branch record is legitimate before workspace
  // creation (e.g. CLI `add --workspace share|branch`). There is no
  // workspace to survey/refresh: treat it as a no-op like inherit. This
  // also keeps landMemberWorkspace at {landed:true, commitsAhead:0} so
  // CLI non-force kill agrees with the plugin pathless kill behavior.
  if (member.workspace.path === undefined) return { ...member.workspace };
  const handle = loadRun(dir, options);
  const canonicalRunProject = canonicalProjectDir(handle.projectDir);
  const validatedRoot = validatedWorkspaceRoot(member, canonicalRunProject);
  const wsDir = storedWorkspacePath(member, runIdFromRunDir(dir), validatedRoot);
  if (member.workspace.mode === "branch" && gitCommonDirFor(canonicalRunProject) === null) {
    return refreshNonGitBranchCopyWorkspace(dir, member, validatedRoot, wsDir, options);
  }
  const scan = initWorkspaceAheadScan(member, dir, canonicalRunProject, wsDir);
  const commitsAhead = countWorkspaceAheadWithReflogs(scan, member, canonicalRunProject);
  // Uncommitted work is member work too (#332): survey the guard dirt
  // state alongside the commit count so land/kill guards can refuse to
  // destroy dirty trees. #663 (P3): the guard survey also sees
  // skip-worktree modifications and ignored sole-copy files in this
  // fresh workspace, which porcelain alone hides. Fails closed (io)
  // like the rev-list leg.
  const dirty = guardDirty(wsDir, `cannot survey workspace status for member ${member.name}`, true);
  let landed = explicitWorkspaceLanded(member, wsDir, canonicalRunProject, scan);
  if (!dirty && !landed && commitsAhead > 0) {
    landed = autoDetectedWorkspaceLanded(dir, wsDir, member, scan.branchTipSha, options);
  }
  // #1074/#1247: extra local ref tips must also be contained under an explicit-land pin.
  landed = branchExtraRefsContainedInProject(dir, landed, scan.extraBranchRefs, member.name, options);
  // #552: killed members refuse registry patches (updateMember), but a
  // leftover workspace still needs an accurate land-guard refresh before a
  // non-force kill may remove it — return the fresh survey read-only.
  if (member.state === "killed") {
    return { ...member.workspace, commitsAhead, dirty, landed };
  }
  const updated = updateMember(
    dir,
    member.name,
    { workspace: { ...member.workspace, commitsAhead, dirty, landed } },
    options,
  );
  return { ...updated.workspace };
}

/**
 * Land check (§3.2): refreshes `commitsAhead`, `dirty`, and `landed`, then
 * `landed := !dirty && ((workspace.landed === true) || commitsAhead === 0)`.
 * `refreshMemberWorkspace` auto-sets `landed` when a clean workspace HEAD
 * is already contained in project HEAD (#524) and persists it alongside
 * the counters; explicit landing after cherry-pick/unmerged commits is
 * {@link markWorkspaceLanded} (CLI `land`). Dirty work vetoes landed even
 * when the coordinator previously marked it: uncommitted edits are not
 * captured by any cherry-pick/merge of commits (#332).
 */
export function landMemberWorkspace(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): { landed: boolean; commitsAhead: number } {
  const refreshed = refreshMemberWorkspace(runDir, memberName, options);
  const commitsAhead = refreshed.commitsAhead ?? 0;
  const dirty = refreshed.dirty === true;
  return { landed: !dirty && (refreshed.landed === true || commitsAhead === 0), commitsAhead };
}

/**
 * Mark a workspace landed and refresh `commitsAhead`/`dirty` (#524; CLI
 * `land` surface). Needed after cherry-pick or for an unmerged branch whose
 * commits are not ancestors of project HEAD; merged branches are already
 * auto-landed by refresh. Returns the workspace record.
 */
function workspaceLandingHead(
  refreshed: MemberWorkspace,
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): string | undefined {
  // #525: bind landed:true to the workspace HEAD sha so later unmerged commits
  // reopen the guard. #663/#711 branch and share modes pin the member branch
  // tip instead — marking while HEAD is detached at baseHead must not launder
  // sole-copy branch commits, and refresh revalidates against that same tip.
  if (refreshed.mode === "inherit" || refreshed.path === undefined) return undefined;
  if (refreshed.mode === "branch" && pathExistsLstat(join(refreshed.path, DIR_COPY_MARKER))) {
    return undefined;
  }
  if (refreshed.branch !== undefined) {
    // #1078: share-mode branch refs live in the shared canonical project
    // repository; probe there rather than inside the workspace dir.
    const branchRepo = refreshed.mode === "share"
      ? canonicalProjectDir(loadRun(runDir, options).projectDir)
      : refreshed.path;
    const tip = shareBranchTip(branchRepo, refreshed.branch);
    if (tip.state === "failed") {
      fail("io", `cannot read member branch tip to mark landed for member ${memberName}`);
    }
    return tip.state === "present"
      ? tip.sha
      : gitHeadSha(refreshed.path, `cannot read workspace HEAD to mark landed for member ${memberName}`);
  }
  return gitHeadSha(
    refreshed.path,
    `cannot read workspace HEAD to mark landed for member ${memberName}`,
  );
}

function markAcknowledgedLandingReflogHeads(
  refreshed: MemberWorkspace,
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): string[] {
  // #1320 follow-up: this explicit landing acknowledges the reflog
  // heads observable now, so a later amend's pre-rewrite SHA cannot
  // clear the landing or double-count. Refresh unions prior records.
  const markWsPath = refreshed.path;
  const markBranchRepo = refreshed.mode === "share" || markWsPath === undefined
    ? canonicalProjectDir(loadRun(runDir, options).projectDir)
    : markWsPath;
  const acknowledged = new Set<string>((refreshed.landedReflogHeads ?? []).map((h) => h.toLowerCase()));
  if (markWsPath !== undefined) {
    for (const sha of reflogEntryShas(markWsPath, "HEAD", memberName)) acknowledged.add(sha.toLowerCase());
  }
  if (refreshed.branch !== undefined) {
    for (const sha of reflogEntryShas(markBranchRepo, `refs/heads/${refreshed.branch}`, memberName)) {
      acknowledged.add(sha.toLowerCase());
    }
  }
  return [...acknowledged].slice(0, 100);
}

function applyMarkedHomeWorkspacePatch(
  refreshed: MemberWorkspace,
  landedHead: string | undefined,
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const workspacePatch: MemberWorkspace = { ...refreshed, landed: true };
  if (landedHead !== undefined) {
    workspacePatch.landedHead = landedHead;
    workspacePatch.landedReflogHeads = markAcknowledgedLandingReflogHeads(refreshed, runDir, memberName, options);
  } else {
    delete workspacePatch.landedHead;
    delete workspacePatch.landedReflogHeads;
  }
  const updated = updateMember(
    runDir,
    memberName,
    { workspace: workspacePatch },
    options,
  );
  return { ...updated.workspace };
}

export function markWorkspaceLanded(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const refreshed = refreshMemberWorkspace(runDir, memberName, options);
  const landedHead = workspaceLandingHead(refreshed, runDir, memberName, options);
  return applyMarkedHomeWorkspacePatch(refreshed, landedHead, runDir, memberName, options);
}

/**
 * Remove a member workspace (§3.2): `inherit` is a no-op success with NO
 * record change. `share` runs `git worktree remove --force` (argv) plus a
 * contained leftover rm and `worktree prune`; `branch` removes the clone
 * dir with a contained recursive rm. The stored path is tamper-checked
 * first: its canonical parent must equal the expected
 * `<owner>/.teamwork-workspaces/<runId>` exactly (owner = the persisted
 * `workspace.rootDir` when present, else `loadRun(runDir).projectDir`,
 * canonicalized) and its basename must be the member name, else
 * `invalid_member` and nothing is deleted. The record is cleared to
 * `{mode}` only (wholesale replacement — see
 * {@link replaceMemberWorkspace}) AFTER removal is verified (directory
 * absent via lstat); on failure the path is retained and a coded `io`
 * error propagates so cleanup can be retried.
 *
 * Share-branch lifecycle (#324): after a verified share removal the
 * `teamwork/<runId>/<member>` branch is deleted only when safe (tip ==
 * baseHead, marked landed, or already an ancestor of project HEAD —
 * see {@link shareBranchSafeToDelete}); an unlanded branch is preserved
 * so its commits survive, and a later create adopts it. A pathless
 * record (crash between git work and persist, or post-remove state)
 * recovers instead of wedging on "has no workspace path": an orphan at
 * the expected path is removed with the same verified legs, and the
 * branch rule above applies; only a record with neither path, orphan
 * dir, nor branch fails `invalid_member`.
 */
export function removeMemberWorkspace(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): void {
  const dir = assertContainedRunDir(runDir, options);
  const member = getMember(dir, memberName, options);
  withMemberWorkspaceLock(dir, member.name, () =>
    withGitDeadline(() => removeMemberWorkspaceInner(runDir, memberName, options)),
  );
}

function pathlessShareBranchExists(
  member: MemberRecord,
  canonicalProject: string,
  branch: string,
): boolean {
  if (member.workspace.mode !== "share") return false;
  const branchProbe = probeGitBranch(canonicalProject, branch);
  if (branchProbe.state === "failed") {
    failGitIo(`cannot probe preserved share branch for member ${member.name}`, branchProbe.result);
  }
  return branchProbe.state === "present";
}

function removePathlessRecoveryWorkspaceDir(
  member: MemberRecord,
  canonicalProject: string,
  expectedWs: string,
  wsRootParent: string,
): void {
  if (member.workspace.mode === "share") {
    // #1082: pathless recovery deletes only a directory that
    // independently re-verifies as a linked worktree of this project;
    // arbitrary user data at the expected path is refused untouched.
    if (!isProjectLinkedWorktree(canonicalProject, expectedWs, member.name)) {
      fail(
        "invalid_input",
        `workspace path exists and is not a linked worktree of this project for member ${member.name}: ${boundedEcho(expectedWs)}`,
      );
    }
    removeShareWorkspaceVerified(canonicalProject, expectedWs, wsRootParent, member.name);
    return;
  }
  // #1082: pathless recovery deletes only a directory that
  // independently re-verifies as a crash-orphaned isolated clone;
  // arbitrary user data at the expected path is refused untouched.
  if (!isCrashOrphanBranchClone(canonicalProject, expectedWs, member.name, true)) {
    fail(
      "invalid_input",
      `workspace path exists and is not a crash-orphaned clone for member ${member.name}: ${boundedEcho(expectedWs)}`,
    );
  }
  const containedRemoved = removeWorkspaceDirIfContained(expectedWs, wsRootParent, member.name);
  if (!containedRemoved || pathExistsLstat(expectedWs)) {
    fail("io", `cannot remove branch workspace for member ${member.name}: removal incomplete (path remains)`);
  }
}

function recoverPathlessMemberWorkspace(
  dir: string,
  member: MemberRecord,
  runId: string,
  canonicalProject: string,
  wsRootParent: string,
  options?: WorkspaceOptions,
): void {
  // Pathless recovery (#324): crash-orphaned dir/branch at the exact
  // expected path, or a preserved unlanded branch from a prior remove.
  // Recover with the same verified legs instead of wedging forever.
  const expectedWs = join(wsRootParent, member.name);
  const branch = `teamwork/${runId}/${member.name}`;
  const wsExists = pathExistsLstat(expectedWs);
  const branchExists = pathlessShareBranchExists(member, canonicalProject, branch);
  if (!wsExists && !branchExists) {
    failInvalidMember(`member ${member.name} has no workspace path to remove`);
  }
  assertNoSymlinkComponents(canonicalProject, expectedWs);
  if (wsExists) {
    removePathlessRecoveryWorkspaceDir(member, canonicalProject, expectedWs, wsRootParent);
  }
  if (member.workspace.mode === "share") {
    deleteShareBranchIfSafe(
      canonicalProject,
      branch,
      member.workspace.landed,
      member.workspace.landedHead,
      member.workspace.baseHead,
    );
  }
  replaceMemberWorkspace(dir, member.name, { mode: member.workspace.mode }, options);
}

function removeStoredMemberWorkspace(
  member: MemberRecord,
  canonicalProject: string,
  runId: string,
  wsRootParent: string,
): void {
  const canonicalStored = storedWorkspacePath(member, runId, canonicalProject);
  assertNoSymlinkComponents(canonicalProject, canonicalStored);
  // Verified removal: the stored path is cleared ONLY after the directory
  // is confirmed absent and the removal legs succeeded. On failure the
  // record keeps its path and a coded io error propagates, so the caller
  // can retry cleanup instead of stranding the directory.
  if (member.workspace.mode === "share") {
    // #1085/#1086: git removal runs before any contained rm; a locked or
    // corrupt-repo refusal preserves the directory, registration and record.
    removeShareWorkspaceVerified(canonicalProject, canonicalStored, wsRootParent, member.name);
    // Branch lifecycle (#324): the worktree is gone and verified; delete
    // the branch only when it cannot hold the sole copy of member work.
    // Only the exact derived branch name is ever deleted.
    const derivedBranch = `teamwork/${runId}/${member.name}`;
    if (member.workspace.branch === derivedBranch) {
      deleteShareBranchIfSafe(
        canonicalProject,
        derivedBranch,
        member.workspace.landed,
        member.workspace.landedHead,
        member.workspace.baseHead,
      );
    }
    return;
  }
  const containedRemoved = removeWorkspaceDirIfContained(canonicalStored, wsRootParent, member.name);
  if (!containedRemoved || pathExistsLstat(canonicalStored)) {
    fail("io", `cannot remove branch workspace for member ${member.name}: removal incomplete (path remains)`);
  }
}

function removeMemberWorkspaceInner(
  runDir: string,
  memberName: string,
  options?: WorkspaceOptions,
): void {
  const dir = assertContainedRunDir(runDir, options);
  const member = getMember(dir, memberName, options);
  if (member.workspace.mode === "inherit") return;
  const stored = member.workspace.path;
  const runId = runIdFromRunDir(dir);
  const handle = loadRun(dir, options);
  // #534: owning checkout must be the run's canonical project root or a
  // checkout/worktree of the same repository (validated against the trusted
  // run project's `git worktree list`, never by running git in the
  // untrusted persisted rootDir). A tampered/foreign rootDir fails
  // invalid_member before any git op or deletion.
  const canonicalRunProject = canonicalProjectDir(handle.projectDir);
  const canonicalProject = validatedWorkspaceRoot(member, canonicalRunProject);
  const wsRootParent = join(canonicalProject, ".teamwork-workspaces", runId);
  if (stored === undefined) {
    recoverPathlessMemberWorkspace(dir, member, runId, canonicalProject, wsRootParent, options);
    return;
  }
  removeStoredMemberWorkspace(member, canonicalProject, runId, wsRootParent);
  replaceMemberWorkspace(dir, member.name, { mode: member.workspace.mode }, options);
}

/**
 * Verify an inherit workspace path against its validated root (#712):
 * inherit records point at the checkout itself (`path` canonicalizes exactly
 * to the validated repository root whose `rootDir` re-verified), so a
 * symlinked/foreign stored path fails `invalid_member` before the idempotent
 * create return.
 */
function validatedInheritWorkspacePath(member: MemberRecord, validatedRoot: string): string {
  const stored = member.workspace.path;
  if (stored === undefined) {
    return failInvalidMember(`member ${member.name} has no workspace path`);
  }
  if (!isAbsolute(stored)) {
    return failInvalidMember(
      `member ${member.name} workspace path is not absolute: ${boundedEcho(stored)}`,
    );
  }
  if (resolve(stored) !== validatedRoot || canonicalIfExists(stored) !== validatedRoot) {
    return failInvalidMember(
      `member ${member.name} workspace path escapes its root or is symlinked: ${boundedEcho(stored)}`,
    );
  }
  return validatedRoot;
}

function porcelainDirty(cwd: string, action: string): boolean {
  // Bare project (#338): no work tree exists to be dirty, and worktree
  // add / isolated clone from a bare root remain valid sources.
  if (isBareRepository(cwd, action)) return false;
  // #530: override repo-local status.showUntrackedFiles=no so untracked
  // WIP cannot be hidden from the #332 dirty-work land/kill guards.
  // #713: override repo-local core.fileMode=false so chmod-only WIP is
  // visible to the dirty survey instead of being hidden from land/kill.
  // #1077: force core.symlinks=true so symlink/regular-file type changes
  // are visible despite a repo-local core.symlinks=false override.
  // #1075: --ignore-submodules=none overrides diff.ignoreSubmodules=all,
  // submodule.<name>.ignore=all and tracked .gitmodules ignore=all.
  // #1072/#1073: pin --work-tree to cwd to neutralize repo-local
  // core.worktree redirection and spoofed core.bare=true.
  const result = runGit(worktreeStatusArgs(cwd, false));
  if (!gitOk(result)) return failGitIo(action, result);
  return result.stdout.trim() !== "";
}

/**
 * Stage-0 gitlink paths from `cwd`'s index (#1251): discovered from the
 * index rather than `.gitmodules` so untrusted submodule config cannot hide
 * an initialized nested checkout. Malformed or path-escaping entries fail
 * closed.
 */
function indexSubmodulePaths(cwd: string, action: string): string[] {
  const result = runGit(["-C", cwd, "ls-files", "--stage", "-z"]);
  if (!gitOk(result)) return failGitIo(action, result);
  const paths: string[] = [];
  for (const entry of result.stdout.split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) {
      return fail(
        "io",
        `${action}: malformed git index entry listing submodules: ${boundedEcho(entry)}`,
      );
    }
    const fields = entry.slice(0, tab).split(" ");
    if (fields[0] !== "160000" || fields[2] !== "0") continue;
    const subPath = entry.slice(tab + 1);
    const segments = subPath.split("/");
    if (
      subPath === "" ||
      isAbsolute(subPath) ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return fail("io", `${action}: invalid submodule path in git index: ${boundedEcho(subPath)}`);
    }
    paths.push(subPath);
  }
  return paths;
}

/**
 * Whether any ignored file is present in `cwd` or in an initialized
 * submodule beneath it (#663 P3, S10; #1251): the porcelain survey shows
 * clean for `!!` ignored paths, and a superproject survey emits no `!!`
 * line for ignored files inside initialized submodules. `--ignored=matching`
 * collapses ignored directories to one line, so the answer is an existence
 * check, not a full enumeration. Initialized submodules (a real directory
 * at an index gitlink with a `.git` file/dir marker, contained under its
 * superproject root) are surveyed recursively with the same hardened args;
 * uninitialized gitlinks are skipped. Probe failures fail closed.
 */
function lsSubmoduleDirOrNull(root: string, subPath: string, action: string): Stats | null {
  try {
    const stats = lstatSync(join(root, subPath));
    return stats.isDirectory() ? stats : null;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return fail(
      "io",
      `${action}: cannot inspect submodule path ${boundedEcho(subPath)}: ${errorMessage(error)}`,
    );
  }
}

function hasSubmoduleGitMarker(root: string, subPath: string, action: string): boolean {
  try {
    const marker = lstatSync(join(root, subPath, ".git"));
    return marker.isDirectory() || marker.isFile();
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return fail(
      "io",
      `${action}: cannot inspect submodule git marker ${boundedEcho(subPath)}: ${errorMessage(error)}`,
    );
  }
}

function initializedSubmoduleDir(root: string, subPath: string, action: string): string | null {
  if (lsSubmoduleDirOrNull(root, subPath, action) === null) return null;
  if (!hasSubmoduleGitMarker(root, subPath, action)) return null;
  const canonicalSub = canonicalIfExists(join(root, subPath));
  if (canonicalSub === root || !isAtOrUnderDir(canonicalSub, root)) return null;
  return canonicalSub;
}

function ignoredPresent(cwd: string, action: string): boolean {
  const pending = [cwd];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    const root = checkoutRootForWorktree(dir);
    if (visited.has(root)) continue;
    visited.add(root);
    const result = runGit(worktreeStatusArgs(root, true));
    if (!gitOk(result)) return failGitIo(action, result);
    if (result.stdout.split("\n").some((line) => line.startsWith("!! "))) return true;
    for (const subPath of indexSubmodulePaths(root, action)) {
      const subDir = initializedSubmoduleDir(root, subPath, action);
      if (subDir !== null) pending.push(subDir);
    }
  }
  return false;
}

interface GlobClassToken {
  kind: "class";
  negated: boolean;
  ranges: Array<readonly [number, number]>;
  chars: number[];
}

type GlobToken =
  | { kind: "star" }
  | { kind: "any" }
  | { kind: "literal"; value: number }
  | GlobClassToken;

/**
 * Parse one bounded `[...]` character class starting at `start` (never
 * regex). Supports `[!...]`/`[^...]` negation, `a-z` ranges, and a literal
 * leading `]`. Returns null for an unclosed class so the caller treats `[`
 * as a literal character. Linear in the pattern length.
 */
function parseGlobClass(
  pattern: string,
  start: number,
): { token: GlobClassToken; next: number } | null {
  let index = start + 1;
  let negated = false;
  if (index < pattern.length && (pattern[index] === "!" || pattern[index] === "^")) {
    negated = true;
    index += 1;
  }
  const ranges: Array<readonly [number, number]> = [];
  const chars: number[] = [];
  let hasMembers = false;
  while (index < pattern.length) {
    const ch = pattern[index] as string;
    if (ch === "]" && hasMembers) {
      return { token: { kind: "class", negated, ranges, chars }, next: index + 1 };
    }
    hasMembers = true;
    const rangeEnd = index + 2;
    if (
      pattern[index + 1] === "-" &&
      rangeEnd < pattern.length &&
      pattern[rangeEnd] !== "]"
    ) {
      const startCode = pattern.codePointAt(index)!;
      const endCode = pattern.codePointAt(rangeEnd)!;
      if (startCode <= endCode) {
        ranges.push([startCode, endCode]);
        index = rangeEnd + 1;
        continue;
      }
    }
    chars.push(pattern.codePointAt(index)!);
    index += 1;
  }
  return null;
}

function tokenizeGlobBracket(
  pattern: string,
  index: number,
  lastClosingBracket: number,
): { token: GlobToken; next: number } {
  const parsed = index >= lastClosingBracket ? null : parseGlobClass(pattern, index);
  if (parsed === null) {
    return { token: { kind: "literal", value: pattern.codePointAt(index)! }, next: index + 1 };
  }
  return parsed;
}

function tokenizeGlobSegment(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  // Once past the last `]` no later `[` can begin a closed class; avoid
  // rescanning the remaining suffix for every unclosed `[` (quadratic DoS).
  const lastClosingBracket = pattern.lastIndexOf("]");
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index] as string;
    if (ch === "\\" && index + 1 < pattern.length) {
      // #1318 gitignore escape: `\x` matches literal x (covers \# \! `\ `
      // \* \? \[ \\). A trailing lone backslash falls through as a literal.
      tokens.push({ kind: "literal", value: pattern.codePointAt(index + 1)! });
      index += 2;
    } else if (ch === "*") {
      // Collapse consecutive stars within one segment.
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      index += 1;
    } else if (ch === "?") {
      tokens.push({ kind: "any" });
      index += 1;
    } else if (ch === "[") {
      const parsed = tokenizeGlobBracket(pattern, index, lastClosingBracket);
      tokens.push(parsed.token);
      index = parsed.next;
    } else {
      tokens.push({ kind: "literal", value: pattern.codePointAt(index)! });
      index += 1;
    }
  }
  return tokens;
}

function globClassMatches(token: GlobClassToken, code: number): boolean {
  let matched = false;
  for (const range of token.ranges) {
    if (code >= range[0] && code <= range[1]) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    for (const literal of token.chars) {
      if (code === literal) {
        matched = true;
        break;
      }
    }
  }
  return token.negated ? !matched : matched;
}

/**
 * Bounded glob matcher for one path segment (never regex): tokenized
 * two-pointer wildcard match with `*`/`?`/`[...]` backtracking to the last
 * star only — O(n·m) worst case on segment lengths, no catastrophic
 * backtracking regardless of pattern (`*a*a*…b` vs 48×`a` stays linear-
 * ish). `**` is treated as consecutive stars within the segment.
 */
function globTokensMatch(tokens: readonly GlobToken[], text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = -1;
  while (t < text.length) {
    const token = tokens[p];
    const code = text.codePointAt(t)!;
    if (token?.kind === "star") {
      starP = p;
      starT = t;
      p += 1;
    } else if (
      token !== undefined &&
      (token.kind === "any" ||
        (token.kind === "literal" && token.value === code) ||
        (token.kind === "class" && globClassMatches(token, code)))
    ) {
      p += 1;
      t += 1;
    } else if (starP !== -1) {
      p = starP + 1;
      starT += 1;
      t = starT;
    } else {
      return false;
    }
  }
  while (p < tokens.length && tokens[p]?.kind === "star") p += 1;
  return p === tokens.length;
}

function globSegmentMatches(pattern: string, text: string): boolean {
  return globTokensMatch(tokenizeGlobSegment(pattern), text);
}

/**
 * Segment-wise glob match of `pattern` against `subject` (both `/`-joined).
 * `**` segments span zero+ whole segments. Iterative DP memoizes prefix
 * states so repeated `**` segments stay polynomial (#1084: O(pattern
 * segments × subject segments × globSegment cost), never exponential
 * backtracking).
 */
function applyGlobDoubleStar(dp: boolean[], requireOne: boolean): void {
  // A trailing `/**` matches contents INSIDE the base directory, not the
  // base itself: require at least one subject segment for a final `**`.
  // Non-final `**` spans zero or more whole segments (e.g. `a/**/b`).
  let reached = false;
  for (let si = 0; si < dp.length; si += 1) {
    const prior = dp[si] === true;
    if (requireOne) {
      dp[si] = reached;
    } else {
      reached = reached || prior;
      dp[si] = reached;
    }
    reached = reached || prior;
  }
}

function applyGlobSegmentPattern(
  dp: readonly boolean[],
  tokens: readonly GlobToken[],
  sSegs: readonly string[],
): boolean[] {
  const next: boolean[] = new Array<boolean>(sSegs.length + 1).fill(false);
  for (let si = 0; si < sSegs.length; si += 1) {
    if (dp[si] === true && globTokensMatch(tokens, sSegs[si] as string)) next[si + 1] = true;
  }
  return next;
}

function globPathMatches(pattern: string, subject: string): boolean {
  const pSegs = pattern.split("/");
  const sSegs = subject.split("/");
  const tokenized = pSegs.map((seg) => (seg === "**" ? null : tokenizeGlobSegment(seg)));
  // dp[si] is true when the processed pattern prefix matches the first si
  // subject segments.
  let dp: boolean[] = new Array<boolean>(sSegs.length + 1).fill(false);
  dp[0] = true;
  for (let pi = 0; pi < tokenized.length; pi += 1) {
    const tokens = tokenized[pi];
    if (tokens === undefined) continue;
    if (tokens === null) {
      applyGlobDoubleStar(dp, pi === tokenized.length - 1);
      continue;
    }
    dp = applyGlobSegmentPattern(dp, tokens, sSegs);
  }
  return dp[sSegs.length] === true;
}

let filterSurveyDepth = 0;
const GIT_FILTER_CONFIG_VARS: ReadonlySet<string> = new Set(["clean", "smudge", "process", "required"]);
function invalidGitConfigSurvey(): GitRunResult {
  return { status: null, stdout: "", stderr: "", signal: null, spawnErrorCode: "EINVAL" };
}
/**
 * Build the `-c` safety prefix and env-based config overrides for one core
 * git spawn (#528/#708/#926/#987/#1071): survey config scopes through runGit
 * (never runs filters/hooks), then override each non-system filter key with
 * the trusted system value or a neutral one via GIT_CONFIG_COUNT/KEY_n/VALUE_n
 * so filter subsection names containing `=` (or an empty subsection) cannot
 * bypass override parsing. Every non-system configured hook friendly-name is
 * disabled via `hook.<name>.enabled=false` (configured hooks are independent
 * of `core.hooksPath`).
 */
function collectConfigSurveyDirArgs(args: readonly string[]): string[] {
  const dirArgs: string[] = [];
  for (let index = 0; index + 1 < args.length && args[index] === "-C"; index += 2) {
    dirArgs.push(args[index] as string, args[index + 1] as string);
  }
  return dirArgs;
}

function surveyGitConfig(dirArgs: readonly string[], cwd: string | undefined): GitRunResult {
  filterSurveyDepth += 1;
  try {
    return runGit([...dirArgs, "config", "--list", "--show-scope", "-z"], cwd);
  } finally {
    filterSurveyDepth -= 1;
  }
}

interface GitConfigSurvey {
  trustedSystem: Map<string, Map<string, string>>;
  untrustedKeys: Map<string, Set<string>>;
  untrustedHookNames: Set<string>;
}

function recordFilterConfigEntry(
  key: string,
  scope: string,
  record: string,
  newline: number,
  survey: GitConfigSurvey,
): void {
  const lastDot = key.lastIndexOf(".");
  // `filter..clean` (empty subsection) has lastDot === "filter.".length;
  // only a missing subsection separator (lastDot < length) is skipped.
  if (lastDot < "filter.".length) return;
  const filterName = key.slice("filter.".length, lastDot);
  const variable = key.slice(lastDot + 1).toLowerCase();
  if (!GIT_FILTER_CONFIG_VARS.has(variable)) return;
  if (scope === "system") {
    const values = survey.trustedSystem.get(filterName) ?? new Map<string, string>();
    // Git's valueless config records are implicit boolean true for
    // boolean keys (`required`) and empty strings otherwise; absent
    // separator is valid (`[fetch]\nprune`), never an EINVAL survey error.
    const implicitValue = variable === "required" ? "true" : "";
    const value = newline === -1 ? implicitValue : record.slice(newline + 1);
    values.set(variable, value);
    survey.trustedSystem.set(filterName, values);
    return;
  }
  const variables = survey.untrustedKeys.get(filterName) ?? new Set<string>();
  variables.add(variable);
  survey.untrustedKeys.set(filterName, variables);
}

function recordHookConfigEntry(key: string, survey: GitConfigSurvey): void {
  const lastDot = key.lastIndexOf(".");
  if (lastDot < "hook.".length) return;
  survey.untrustedHookNames.add(key.slice("hook.".length, lastDot));
}

function parseGitConfigSurvey(tokens: readonly string[]): GitConfigSurvey | null {
  const survey: GitConfigSurvey = {
    trustedSystem: new Map<string, Map<string, string>>(),
    untrustedKeys: new Map<string, Set<string>>(),
    untrustedHookNames: new Set<string>(),
  };
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const scope = tokens[index] as string;
    const record = tokens[index + 1] as string;
    const newline = record.indexOf("\n");
    const key = newline === -1 ? record : record.slice(0, newline);
    if (key === "") return null;
    if (key.startsWith("filter.")) {
      recordFilterConfigEntry(key, scope, record, newline, survey);
      continue;
    }
    if (key.startsWith("hook.") && scope !== "system") {
      recordHookConfigEntry(key, survey);
    }
  }
  return survey;
}

function buildGitConfigOverrides(survey: GitConfigSurvey): Array<readonly [string, string]> {
  const configOverrides: Array<readonly [string, string]> = [];
  for (const [filterName, variables] of survey.untrustedKeys) {
    const trusted = survey.trustedSystem.get(filterName);
    for (const variable of variables) {
      const trustedValue = trusted?.get(variable);
      const replacement = trustedValue ?? (variable === "required" ? "false" : "");
      configOverrides.push([`filter.${filterName}.${variable}`, replacement]);
    }
  }
  for (const hookName of survey.untrustedHookNames) {
    // Configured hooks fire independently of core.hooksPath; disabling the
    // friendly-name via the command-scope override wins over every file scope.
    configOverrides.push([`hook.${hookName}.enabled`, "false"]);
  }
  return configOverrides;
}

function filterSafetyConfigArgs(
  args: readonly string[],
  cwd: string | undefined,
):
  | { ok: true; args: readonly string[]; configOverrides: readonly (readonly [string, string])[] }
  | { ok: false; result: GitRunResult } {
  if (filterSurveyDepth > 0) {
    return { ok: true, args: GIT_SAFETY_CONFIG_ARGS, configOverrides: [] };
  }
  const dirArgs = collectConfigSurveyDirArgs(args);
  if (dirArgs.length === 0 && cwd === undefined) {
    return { ok: true, args: GIT_SAFETY_CONFIG_ARGS, configOverrides: [] };
  }
  const probe = surveyGitConfig(dirArgs, cwd);
  if (probe.spawnErrorCode !== undefined || probe.signal !== null || probe.status !== 0) {
    return { ok: false, result: probe };
  }
  // -z shape: <scope>\0<key>\n<value>\0 repeated; reject surprises fail-closed.
  const tokens = probe.stdout.split("\0");
  if (tokens.at(-1) !== "" || (tokens.length - 1) % 2 !== 0) {
    return { ok: false, result: invalidGitConfigSurvey() };
  }
  const survey = parseGitConfigSurvey(tokens);
  if (survey === null) return { ok: false, result: invalidGitConfigSurvey() };
  return { ok: true, args: GIT_SAFETY_CONFIG_ARGS, configOverrides: buildGitConfigOverrides(survey) };
}

/**
 * Apply surveyed filter overrides via GIT_CONFIG_COUNT/KEY_n/VALUE_n (#926)
 * so keys containing `=` (e.g. `filter.a=b.clean`) are passed verbatim
 * without `-c <key>=<value>` splitting at the first `=`.
 */
function applyGitConfigOverrides(
  env: Record<string, string | undefined>,
  configOverrides: readonly (readonly [string, string])[],
): void {
  if (configOverrides.length === 0) return;
  env["GIT_CONFIG_COUNT"] = String(configOverrides.length);
  for (let index = 0; index < configOverrides.length; index += 1) {
    const pair = configOverrides[index] as readonly [string, string];
    env[`GIT_CONFIG_KEY_${String(index)}`] = pair[0];
    env[`GIT_CONFIG_VALUE_${String(index)}`] = pair[1];
  }
}

// ---------------------------------------------------------------------------
// Artifacts: view.json (§8 narrator) and plan.json (§8 coordinator)
// ---------------------------------------------------------------------------

export const VIEW_STATES = ["queued", "active", "blocked", "review", "done", "failed"] as const;
export type ViewState = (typeof VIEW_STATES)[number];
export const VIEW_KINDS = ["decision", "failure", "review", "stuck", "quota", "error", "fyi"] as const;
export type ViewKind = (typeof VIEW_KINDS)[number];
export const VIEW_SEVERITIES = ["high", "med", "low"] as const;
export type ViewSeverity = (typeof VIEW_SEVERITIES)[number];

export interface ViewPhase {
  label: string;
  index: number;
  total: number;
}

export interface ViewThread {
  id: string;
  state?: ViewState;
  [key: string]: unknown;
}

export interface ViewArtifact {
  version: number | string;
  as_of_seq: number;
  updated_at: string;
  headline: string;
  phase: ViewPhase;
  attention: Array<Record<string, unknown>>;
  workstreams: Array<Record<string, unknown>>;
  milestones: Array<Record<string, unknown>>;
  risks: Array<Record<string, unknown>>;
  goal: string;
  running_summary: string;
  threads: ViewThread[];
  reel?: { frames: Array<string | Record<string, unknown>> };
  feedback_ack?: { through_seq: number; text: string };
  now?: Record<string, string>;
}

/** Alias matching the §8 artifact name. */
export type View = ViewArtifact;

export interface PlanGoal {
  title: string;
  line: string;
}

export type PlanThreadTasks = string | string[] | Record<string, string>;

export interface PlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: PlanThreadTasks;
}

export interface Plan {
  goal: PlanGoal;
  tasks: Record<string, string>;
  threads: PlanThread[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function ownField(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
}

function requireKeys(code: RunErrorCode, record: Record<string, unknown>, keys: readonly string[], what: string): void {
  const missing = keys.filter((key) => !hasKey(record, key));
  if (missing.length > 0) fail(code, `${what} ${missingKeysText(missing)}`);
}

function missingKeysText(missing: readonly string[]): string {
  return `is missing required key ${missing.map((key) => `"${key}"`).join(", ")}`;
}

/** Everything wrong with the keys of one object, or null. Naming one key per call costs a model one call per key. */
function closedKeysProblem(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  what: string,
): string | null {
  const missing = required.filter((key) => !hasKey(record, key));
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key)).sort(compareCodeUnits);
  const problems: string[] = [];
  if (missing.length > 0) problems.push(missingKeysText(missing));
  if (unknown.length > 0) {
    const shown = unknown.slice(0, 20).map((key) => boundedEcho(key)).join(", ");
    problems.push(`has unknown key ${shown} (known: ${[...allowed].join(", ")})`);
  }
  return problems.length === 0 ? null : `${what} ${problems.join(" and ")}`;
}

/**
 * Closed-shape gate (#421): the §8-enumerated objects (view top/phase/reel,
 * plan top/goal/thread) must carry EXACTLY their enumerated keys — unknown
 * keys fail closed instead of persisting verbatim. Free-form descriptive
 * interiors with no §8 enumeration (view list items, view threads, reel
 * frame objects) stay open but type-checked by their validators.
 */
function requireExactKeys(
  code: RunErrorCode,
  record: Record<string, unknown>,
  keys: readonly string[],
  what: string,
): void {
  requireClosedKeys(code, record, keys, [], what);
}

function requireClosedKeys(
  code: RunErrorCode,
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  what: string,
): void {
  const problem = closedKeysProblem(record, required, optional, what);
  if (problem !== null) fail(code, problem);
}

function requireString(code: RunErrorCode, value: unknown, what: string, nonEmpty = false): string {
  if (typeof value !== "string" || (nonEmpty && value.trim() === "")) {
    fail(code, `${what} must be ${nonEmpty ? "a non-empty " : "a "}string`);
  }
  return value;
}

function requireId(code: RunErrorCode, value: unknown, what: string): string {
  if (!isValidRunId(value)) fail(code, `${what} must match ^[a-z0-9-]{1,40}$`);
  return value;
}

function requireEnum<T extends string>(
  code: RunErrorCode,
  value: unknown,
  allowed: readonly T[],
  what: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    fail(code, `${what} must be one of ${allowed.join(" | ")}`);
  }
  return value as T;
}

/**
 * #1150: `JSON.stringify` drops non-enumerable own properties and invokes a
 * callable `toJSON` (own or inherited) that rewrites the persisted value.
 * Strict loss-free validation rejects both before serialization; array
 * `length` is the single intrinsic non-enumerable property allowed.
 */
function assertLossFreeOwnProperties(
  current: object,
  isArray: boolean,
  notSerializable: (detail: string) => never,
): void {
  for (const name of Object.getOwnPropertyNames(current)) {
    if (isArray && name === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (!descriptor?.enumerable) {
      notSerializable(`non-enumerable own property "${boundedEcho(name)}"`);
    }
  }
  const toJson = (current as { toJSON?: unknown }).toJSON;
  if (typeof toJson === "function") notSerializable("callable toJSON");
}

function assertLossFreeArrayIndices(
  current: readonly unknown[],
  notSerializable: (detail: string) => never,
): void {
  for (const key of Object.keys(current)) {
    const index = Number(key);
    if (!Number.isInteger(index) || String(index) !== key || index < 0 || index >= current.length) {
      notSerializable("array with non-index properties");
    }
  }
}

function assertJsonArrayShape(
  current: readonly unknown[],
  notSerializable: (detail: string) => never,
): void {
  if (Object.getOwnPropertySymbols(current).length > 0) {
    notSerializable("symbol-keyed properties");
  }
  assertLossFreeOwnProperties(current, true, notSerializable);
  assertLossFreeArrayIndices(current, notSerializable);
}

function assertJsonObjectShape(
  current: object,
  notSerializable: (detail: string) => never,
): void {
  if (Object.getOwnPropertySymbols(current).length > 0) {
    notSerializable("symbol-keyed properties");
  }
  const proto = Object.getPrototypeOf(current) as unknown;
  if (proto !== Object.prototype && proto !== null) notSerializable("non-plain object");
  assertLossFreeOwnProperties(current, false, notSerializable);
}

/**
 * Strict loss-free JSON-value check for artifact inputs (#162): rejects
 * BigInt/circular/non-plain values and every value `JSON.stringify` would
 * silently drop or rewrite (`undefined`, functions, symbols, non-finite
 * numbers, sparse-array holes, symbol-keyed or non-index properties,
 * non-enumerable own properties and callable `toJSON`).
 * Iterative (explicit stack + ancestor set), so deeply nested input cannot
 * overflow the call stack, and shared non-circular references are accepted.
 * Any raw throw (throwing getter/proxy) is converted to a coded RunError.
 */
interface JsonValueWalkState {
  ancestors: Set<object>;
  stack: Array<{ value: unknown; exit: boolean }>;
}

function processJsonValueFrame(
  state: JsonValueWalkState,
  frame: { value: unknown; exit: boolean },
  notSerializable: (detail: string) => never,
): void {
  if (frame.exit) {
    state.ancestors.delete(frame.value as object);
    return;
  }
  const current = frame.value;
  if (current === null || typeof current === "string" || typeof current === "boolean") return;
  if (typeof current === "number") {
    if (!Number.isFinite(current)) notSerializable("non-finite number");
    return;
  }
  if (typeof current !== "object") {
    notSerializable(`unsupported type ${typeof current}`);
    return;
  }
  const obj = current as object;
  if (state.ancestors.has(obj)) notSerializable("cyclic structure");
  if (Array.isArray(current)) {
    assertJsonArrayShape(current, notSerializable);
    state.ancestors.add(current);
    state.stack.push({ value: current, exit: true });
    for (let index = current.length - 1; index >= 0; index -= 1) {
      state.stack.push({ value: current[index], exit: false });
    }
    return;
  }
  assertJsonObjectShape(obj, notSerializable);
  state.ancestors.add(obj);
  state.stack.push({ value: current, exit: true });
  for (const entryValue of Object.values(obj)) state.stack.push({ value: entryValue, exit: false });
}

function assertJsonValue(value: unknown, code: RunErrorCode, what: string): void {
  const notSerializable: (detail: string) => never = (detail) =>
    fail(code, `${what} is not JSON-serializable: ${detail}`);
  try {
    const state: JsonValueWalkState = {
      ancestors: new Set<object>(),
      stack: [{ value, exit: false }],
    };
    while (state.stack.length > 0) {
      const frame = state.stack.pop() as { value: unknown; exit: boolean };
      processJsonValueFrame(state, frame, notSerializable);
    }
  } catch (error) {
    if (isRunError(error)) throw error;
    fail(code, `${what} is not JSON-serializable: ${boundedEcho(errorMessage(error))}`);
  }
}

/**
 * Exact UTF-8 byte length of `JSON.stringify(text)` without materializing
 * the escaped string. Mirrors well-formed `JSON.stringify` escaping:
 * short escapes are 2 bytes, other C0 controls and lone surrogates become
 * 6-byte `\uXXXX`, a surrogate pair is emitted raw as 4 UTF-8 bytes, and
 * any other code unit is raw UTF-8 (1–3 bytes).
 */
const JSON_SHORT_ESCAPE_CODES: ReadonlySet<number> = new Set([
  0x22,
  0x5c,
  0x08,
  0x09,
  0x0a,
  0x0c,
  0x0d,
]);

/** Bytes one code point takes inside a JSON string; `codePoint` is a lone surrogate or a whole character. */
function jsonCodePointByteLength(codePoint: number): { bytes: number; step: number } {
  if (codePoint > 0xffff) return { bytes: 4, step: 1 };
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return { bytes: 6, step: 0 };
  if (codePoint < 0x80) return { bytes: 1, step: 0 };
  if (codePoint < 0x800) return { bytes: 2, step: 0 };
  return { bytes: 3, step: 0 };
}

function jsonStringByteLength(text: string): number {
  let bytes = 2;
  for (let index = 0; index < text.length; index += 1) {
    const codePoint = text.codePointAt(index)!;
    if (JSON_SHORT_ESCAPE_CODES.has(codePoint)) {
      bytes += 2;
      continue;
    }
    if (codePoint < 0x20) {
      bytes += 6;
      continue;
    }
    const encoded = jsonCodePointByteLength(codePoint);
    bytes += encoded.bytes;
    index += encoded.step;
  }
  return bytes;
}

/**
 * Exact byte length of the serialization {@link serializeJsonWithinLimit}
 * would measure, computed formulaically with an iterative walk (#654):
 * compact overhead per entry/element, or — for the pretty form — each
 * newline + 2-space indent level per entry/element plus the closing
 * newline + indent, and the trailing newline. No serialized string is
 * materialized, so a deeply nested input cannot amplify into an
 * O(depth²) pretty string before the size gate refuses it; work stays
 * proportional to the input the caller already built. Strictness mirrors
 * {@link assertJsonValue} (the walk re-reads properties, so a value that
 * changed between the two walks still fails closed coded, never raw),
 * and any raw throw is converted to the artifact's RunError code.
 */
function jsonPrimitiveByteLength(
  current: unknown,
  notSerializable: (detail: string) => never,
): number | undefined {
  if (current === null) return 4;
  if (typeof current === "string") return jsonStringByteLength(current);
  if (typeof current === "boolean") return current ? 4 : 5;
  if (typeof current === "number") {
    if (!Number.isFinite(current)) notSerializable("non-finite number");
    return JSON.stringify(current).length;
  }
  return undefined;
}

function jsonArrayContainerBytes(count: number, depth: number, pretty: boolean): number {
  if (count === 0) return 2;
  if (pretty) return 2 + (1 + 2 * depth) + count * (1 + 2 * (depth + 1)) + (count - 1);
  return 2 + (count - 1);
}

function jsonObjectContainerBytes(count: number, depth: number, pretty: boolean): number {
  if (count === 0) return 2;
  // Pretty per entry: newline + indent(depth+1) + key + ": " ;
  // compact per entry: key + ":".
  if (pretty) return 2 + (1 + 2 * depth) + (count - 1) + count * (1 + 2 * (depth + 1) + 2);
  return 2 + (count - 1) + count;
}

type JsonSizeFrame =
  | { kind: "enter"; value: unknown; depth: number }
  | { kind: "exit"; value: object };

interface JsonSizeWalkState {
  total: number;
  pretty: boolean;
  ancestors: Set<object>;
  stack: JsonSizeFrame[];
  notSerializable: (detail: string) => never;
}

function processJsonSizeFrame(state: JsonSizeWalkState, frame: JsonSizeFrame): void {
  if (frame.kind === "exit") {
    state.ancestors.delete(frame.value);
    return;
  }
  const current = frame.value;
  const depth = frame.depth;
  const primitiveBytes = jsonPrimitiveByteLength(current, state.notSerializable);
  if (primitiveBytes !== undefined) {
    state.total += primitiveBytes;
    return;
  }
  if (typeof current !== "object") {
    state.notSerializable(`unsupported type ${typeof current}`);
    return;
  }
  const obj = current as object;
  if (state.ancestors.has(obj)) state.notSerializable("cyclic structure");
  if (Array.isArray(current)) {
    assertJsonArrayShape(current, state.notSerializable);
    const count = current.length;
    state.total += jsonArrayContainerBytes(count, depth, state.pretty);
    if (count === 0) return;
    state.ancestors.add(obj);
    state.stack.push({ kind: "exit", value: obj });
    for (let index = count - 1; index >= 0; index -= 1) {
      state.stack.push({ kind: "enter", value: current[index], depth: depth + 1 });
    }
    return;
  }
  assertJsonObjectShape(obj, state.notSerializable);
  const keys = Object.keys(obj);
  const count = keys.length;
  state.total += jsonObjectContainerBytes(count, depth, state.pretty);
  if (count === 0) return;
  for (const key of keys) state.total += jsonStringByteLength(key);
  state.ancestors.add(obj);
  state.stack.push({ kind: "exit", value: obj });
  for (let index = count - 1; index >= 0; index -= 1) {
    state.stack.push({
      kind: "enter",
      value: (obj as Record<string, unknown>)[keys[index] as string],
      depth: depth + 1,
    });
  }
}

function exactSerializedByteLength(
  value: unknown,
  code: RunErrorCode,
  what: string,
  pretty: boolean,
): number {
  const notSerializable: (detail: string) => never = (detail) =>
    fail(code, `${what} is not JSON-serializable: ${detail}`);
  try {
    const state: JsonSizeWalkState = {
      total: pretty ? 1 : 0,
      pretty,
      ancestors: new Set<object>(),
      stack: [{ kind: "enter", value, depth: 0 }],
      notSerializable,
    };
    while (state.stack.length > 0) {
      const frame = state.stack.pop() as JsonSizeFrame;
      processJsonSizeFrame(state, frame);
    }
    return state.total;
  } catch (error) {
    if (isRunError(error)) throw error;
    fail(code, `${what} is not JSON-serializable: ${boundedEcho(errorMessage(error))}`);
  }
}

/**
 * Serialize an artifact input under its byte cap (#153/#162). Runs the strict
 * JSON-value check BEFORE any property reads in the shape validators, so
 * non-object, BigInt, circular, and getter-throwing inputs fail closed with
 * the artifact's RunError code instead of a raw TypeError. `exclusiveMax`
 * keeps the §8 view rule (serialized bytes must be <64KB); plan uses the
 * inclusive {@link MAX_PLAN_BYTES} maximum. `pretty` measures the WRITTEN
 * (2-space + trailing newline) serialization so validator acceptance
 * predicts write acceptance (#423). The exact byte length is computed
 * BEFORE any stringify (#654) and over-cap inputs refuse with the same
 * message as before, so a pretty string is only ever materialized when
 * the exact length is already within the cap.
 */
function serializeJsonWithinLimit(
  value: unknown,
  code: RunErrorCode,
  what: string,
  maxBytes: number,
  exclusiveMax: boolean,
  pretty = false,
): void {
  assertJsonValue(value, code, what);
  const exactBytes = exactSerializedByteLength(value, code, what, pretty);
  if (exclusiveMax ? exactBytes >= maxBytes : exactBytes > maxBytes) {
    fail(
      code,
      exclusiveMax
        ? `${what} must be <64KB (written ${exactBytes} bytes)`
        : `${what} must be at most ${maxBytes} bytes (serialized ${exactBytes} bytes)`,
    );
  }
  let serialized: string | undefined;
  try {
    serialized = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  } catch (error) {
    fail(code, `${what} is not JSON-serializable: ${boundedEcho(errorMessage(error))}`);
  }
  if (serialized === undefined) fail(code, `${what} is not JSON-serializable`);
  const bytes = byteLength(serialized);
  if (exclusiveMax ? bytes >= maxBytes : bytes > maxBytes) {
    fail(
      code,
      exclusiveMax
        ? `${what} must be <64KB (written ${bytes} bytes)`
        : `${what} must be at most ${maxBytes} bytes (serialized ${bytes} bytes)`,
    );
  }
}

function serializeViewWithinLimit(view: unknown): void {
  // #423: the view cap measures the written pretty form (same bytes
  // writeView re-checks), so validateView acceptance is writable.
  serializeJsonWithinLimit(view, "invalid_view", "view", VIEW_MAX_BYTES, true, true);
}

/** Pretty-write serialization for a validated artifact; never leaks a raw throw (#162). */
function stringifyArtifactForWrite(value: unknown, code: RunErrorCode, what: string): string {
  try {
    return `${JSON.stringify(value, null, 2)}\n`;
  } catch (error) {
    return fail(code, `${what} is not JSON-serializable: ${boundedEcho(errorMessage(error))}`);
  }
}

/**
 * Single snapshot for artifact writes (#654): parse the exact string
 * {@link stringifyArtifactForWrite} produced and re-validate that plain
 * snapshot; write paths persist and return the snapshot, never the
 * caller's (possibly getter-backed) object again. A mutating getter that
 * swaps a value between validation and serialization therefore either
 * fails coded here (invalid serialized form) or persists only the
 * validated serialized form — it can never sneak a corrupt artifact past
 * the validator. Written bytes are the exact snapshotted string, so
 * honest inputs stay byte-identical to the direct pretty serialization.
 */
function validatedArtifactSnapshot(
  content: string,
  code: RunErrorCode,
  what: string,
  validate: (value: unknown) => unknown,
): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    return fail(code, `${what} is not JSON-serializable: ${boundedEcho(errorMessage(error))}`);
  }
  return validate(parsed);
}

/** Code-unit (UTF-16) key order: deterministic across hosts/locales (no localeCompare). */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * #582: canonical JSON serialization for semantic compare-and-swap:
 * object keys are recursively sorted, arrays keep their order. Validated
 * artifact values are strict JSON (see assertJsonValue), so every value
 * has a loss-free JSON representation.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareCodeUnits);
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return fail("invalid_plan", "plan is not JSON-serializable");
  }
  return serialized;
}

function validateViewVersion(view: Record<string, unknown>): void {
  const version = view["version"];
  if (
    !(typeof version === "string" && version.trim() !== "") &&
    !(typeof version === "number" && Number.isFinite(version))
  ) {
    fail("invalid_view", "view.version must be a non-empty string or a finite number");
  }
}

function validateViewScalars(view: Record<string, unknown>): void {
  validateViewVersion(view);
  const asOfSeq = view["as_of_seq"];
  if (typeof asOfSeq !== "number" || !Number.isSafeInteger(asOfSeq) || asOfSeq < 0) {
    fail("invalid_view", "view.as_of_seq must be a non-negative safe integer");
  }
  requireString("invalid_view", view["updated_at"], "view.updated_at", true);
  requireString("invalid_view", view["headline"], "view.headline", true);
  requireString("invalid_view", view["goal"], "view.goal");
  requireString("invalid_view", view["running_summary"], "view.running_summary");
}

function validateViewPhase(view: Record<string, unknown>): void {
  const phase = view["phase"];
  if (!isRecord(phase)) fail("invalid_view", "view.phase must be an object");
  requireExactKeys("invalid_view", phase, ["label", "index", "total"], "view.phase");
  requireString("invalid_view", phase["label"], "view.phase.label", true);
  const phaseIndex = phase["index"];
  const phaseTotal = phase["total"];
  if (typeof phaseIndex !== "number" || !Number.isSafeInteger(phaseIndex) || phaseIndex < 0) {
    fail("invalid_view", "view.phase.index must be a non-negative safe integer");
  }
  if (typeof phaseTotal !== "number" || !Number.isSafeInteger(phaseTotal) || phaseTotal < 1) {
    fail("invalid_view", "view.phase.total must be a safe integer >= 1");
  }
  if (phaseIndex > phaseTotal) fail("invalid_view", "view.phase.index must not exceed view.phase.total");
}

function validateViewOptionalFields(item: Record<string, unknown>, what: string): void {
  if (hasKey(item, "state")) requireEnum("invalid_view", item["state"], VIEW_STATES, `${what} state`);
  if (hasKey(item, "kind")) requireEnum("invalid_view", item["kind"], VIEW_KINDS, `${what} kind`);
  if (hasKey(item, "severity")) {
    requireEnum("invalid_view", item["severity"], VIEW_SEVERITIES, `${what} severity`);
  }
}

function validateViewItemList(value: unknown, what: string): void {
  if (!Array.isArray(value)) fail("invalid_view", `${what} must be an array`);
  for (const item of value) {
    if (!isRecord(item)) fail("invalid_view", `${what} items must be objects`);
    if (hasKey(item, "id")) requireId("invalid_view", item["id"], `${what} item id`);
    validateViewOptionalFields(item, `${what} item`);
  }
}

function validateViewLists(view: Record<string, unknown>): void {
  validateViewItemList(view["attention"], "view.attention");
  validateViewItemList(view["workstreams"], "view.workstreams");
  validateViewItemList(view["milestones"], "view.milestones");
  validateViewItemList(view["risks"], "view.risks");
}

function validateViewThreads(view: Record<string, unknown>): void {
  const threads = view["threads"];
  if (!Array.isArray(threads) || threads.length < 1 || threads.length > 6) {
    fail("invalid_view", "view.threads must contain 1-6 entries");
  }
  const seenIds = new Set<string>();
  for (const thread of threads) {
    if (!isRecord(thread)) fail("invalid_view", "view.threads items must be objects");
    const id = requireId("invalid_view", ownField(thread, "id"), "view thread id");
    // #164: thread ids key downstream state, so they must be unique.
    if (seenIds.has(id)) fail("invalid_view", `view.threads contains duplicate thread id "${id}"`);
    seenIds.add(id);
    validateViewOptionalFields(thread, "view thread");
  }
}

/**
 * §8 id rule over the whole document (#188 audit): any `id` present anywhere
 * in the view (phase, reel frames, nested extras — not only list/thread
 * items) must match `^[a-z0-9-]{1,40}$`. Runs after the strict JSON gate, so
 * the document is acyclic; the walk is iterative regardless.
 *
 * Uniqueness (#422, residual of #164): ids key downstream state in ONE
 * namespace across attention/workstreams/milestones/risks/threads/reel
 * frames, so any duplicate `id` anywhere in the view fails closed instead
 * of shadowing another entry (threads were already checked above).
 */
function recordViewNodeId(node: Record<string, unknown>, seenIds: Set<string>): void {
  if (!hasKey(node, "id")) return;
  const id = requireId("invalid_view", node["id"], "view id");
  if (seenIds.has(id)) fail("invalid_view", `view contains duplicate id "${id}"`);
  seenIds.add(id);
}

function validateViewAllIds(view: Record<string, unknown>): void {
  const seenIds = new Set<string>();
  // #995: `now` is a member-name -> status-text map, not artifact records;
  // its keys (e.g. a live member named "id") must not enter the id walk.
  const stack: unknown[] = [];
  for (const [key, entryValue] of Object.entries(view)) {
    if (key === "now") continue;
    stack.push(entryValue);
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (!isRecord(current)) continue;
    recordViewNodeId(current, seenIds);
    for (const entryValue of Object.values(current)) stack.push(entryValue);
  }
}

function validateViewFeedbackAck(view: Record<string, unknown>): void {
  if (!hasKey(view, "feedback_ack")) return;
  const ack = view["feedback_ack"];
  if (!isRecord(ack)) fail("invalid_view", "view.feedback_ack must be an object");
  requireExactKeys("invalid_view", ack, ["through_seq", "text"], "view.feedback_ack");
  const throughSeq = ack["through_seq"];
  if (typeof throughSeq !== "number" || !Number.isSafeInteger(throughSeq) || throughSeq < 0) {
    fail("invalid_view", "view.feedback_ack.through_seq must be a non-negative safe integer");
  }
  requireString("invalid_view", ack["text"], "view.feedback_ack.text", true);
}

function validateViewNow(view: Record<string, unknown>): void {
  if (!hasKey(view, "now")) return;
  const now = view["now"];
  if (!isRecord(now)) fail("invalid_view", "view.now must be an object");
  const memberNames = Object.keys(now);
  if (memberNames.length === 0) fail("invalid_view", "view.now must contain at least one member entry");
  for (const memberName of memberNames) {
    if (!MEMBER_PATTERN.test(memberName)) {
      fail("invalid_view", `view.now has invalid member key ${boundedEcho(memberName)}`);
    }
    requireString("invalid_view", now[memberName], `view.now[${boundedEcho(memberName)}]`, true);
  }
}

function validateViewReel(view: Record<string, unknown>): void {
  if (!hasKey(view, "reel")) return;
  const reel = view["reel"];
  if (!isRecord(reel)) fail("invalid_view", "view.reel must be an object");
  requireExactKeys("invalid_view", reel, ["frames"], "view.reel");
  const frames = reel["frames"];
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 24) {
    fail("invalid_view", "view.reel.frames must contain 2-24 entries");
  }
  // #421: frames are descriptive entries — strings or objects (both are
  // shipped fixture styles). Scalars/null/arrays are not frames.
  for (const frame of frames) {
    if (typeof frame !== "string" && !isRecord(frame)) {
      fail("invalid_view", "view.reel.frames entries must be strings or objects");
    }
  }
}

/**
 * Validate a §8 narrator view: closed top level (12 required keys plus the
 * optional host SKILL fields `reel`, `feedback_ack`, `now`; #421/#516),
 * closed phase (and reel when present), types, `threads[1-6]`,
 * `reel.frames[2-24]` (string/object entries), enums (`state`/`kind`/
 * `severity`) wherever present on nested items, the §8 id regex + global
 * uniqueness wherever an `id` appears (#422), and <64KB written serialized.
 * Throws {@link RunError} `invalid_view` fail-closed; returns the typed view.
 */
export function validateView(view: unknown): ViewArtifact {
  serializeViewWithinLimit(view);
  if (!isRecord(view)) fail("invalid_view", "view must be an object");
  requireClosedKeys(
    "invalid_view",
    view,
    [
      "version",
      "as_of_seq",
      "updated_at",
      "headline",
      "phase",
      "attention",
      "workstreams",
      "milestones",
      "risks",
      "goal",
      "running_summary",
      "threads",
    ],
    ["reel", "feedback_ack", "now"],
    "view",
  );
  validateViewScalars(view);
  validateViewPhase(view);
  validateViewLists(view);
  validateViewThreads(view);
  validateViewFeedbackAck(view);
  validateViewNow(view);
  validateViewReel(view);
  validateViewAllIds(view);
  return view as unknown as ViewArtifact;
}

/**
 * Stored `as_of_seq` for the monotonicity gate in {@link writeView}
 * (#305): `undefined` when no view exists yet. A present-but-corrupt
 * stored view fails closed (`invalid_view`) — the gate cannot prove the
 * incoming seq is not a regression, so it must never silently
 * overwrite corruption.
 */
function readStoredViewSeq(viewPath: string): number | undefined {
  let content: string;
  try {
    content = readTextNoFollow(viewPath, "invalid_view");
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return undefined;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    return fail("invalid_view", `stored view.json at ${viewPath} is corrupt; refusing to overwrite it`);
  }
  try {
    return validateView(raw).as_of_seq;
  } catch {
    return fail("invalid_view", `stored view.json at ${viewPath} is corrupt; refusing to overwrite it`);
  }
}

/**
 * Validate then atomically write `view.json` into a contained run dir,
 * under the board lock (#305). Monotonicity: the incoming `as_of_seq`
 * must be >= the stored view's `as_of_seq` (equal rewrites of the same
 * snapshot are allowed); a stale writer finishing late fails
 * `invalid_view` instead of regressing the published view. A corrupt
 * stored view fails closed rather than being overwritten.
 */
export function writeView(runDir: string, view: unknown, options?: StoreOptions): ViewArtifact {
  const dir = assertContainedRunDir(runDir, options);
  const inputChecked = validateView(view);
  const content = stringifyArtifactForWrite(inputChecked, "invalid_view", "view");
  const writtenBytes = byteLength(content);
  if (writtenBytes >= VIEW_MAX_BYTES) {
    fail("invalid_view", `view must be <64KB (written ${writtenBytes} bytes)`);
  }
  // #654: re-validate the serialized snapshot; seq/return below read it,
  // never the caller's object again.
  const validated = validatedArtifactSnapshot(content, "invalid_view", "view", (value) =>
    validateView(value),
  ) as ViewArtifact;
  // #575: same published-run gate as board appends/reads — refuse corrupt
  // or unpublished orphan dirs before taking the board lock or writing.
  loadRun(dir, options);
  // #745: fail closed when board.jsonl is missing/corrupt before writing view.json.
  readBoard(dir, 0, options);
  const viewPath = join(dir, "view.json");
  return withBoardLock(dir, (lock, lockPath) => {
    const storedSeq = readStoredViewSeq(viewPath);
    if (storedSeq !== undefined && validated.as_of_seq < storedSeq) {
      fail(
        "invalid_view",
        `stale view: as_of_seq ${validated.as_of_seq} is behind stored as_of_seq ${storedSeq}; refusing to regress view.json`,
      );
    }
    assertBoardLockOwned(lock, lockPath);
    writeTextAtomic(viewPath, content);
    return validated;
  });
}

/**
 * Load and validate the stored `view.json` (#448): absent (never written
 * by the narrator yet) returns `undefined`; present-but-corrupt fails
 * `invalid_view`. Unlike `members.json`/`board.jsonl` — create-time
 * artifacts whose absence is `not_found` damage (#434/#448) —
 * `view.json` is written on demand, so absence is legitimate; a
 * present artifact must never read as healthy-empty.
 */
export function loadView(runDir: string, options?: StoreOptions): ViewArtifact | undefined {
  const dir = assertContainedRunDir(runDir, options);
  const viewPath = join(dir, "view.json");
  let content: string;
  try {
    content = readTextNoFollow(viewPath, "invalid_view");
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return undefined;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    return fail("invalid_view", `stored view.json at ${viewPath} is corrupt`);
  }
  return validateView(raw);
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

/**
 * Plan task keys are member names by contract (§8 `tasks{member:task}`):
 * the same MEMBER_PATTERN rule enforced for every other new member name
 * (#419) — traversal-like, control-char, oversized, or otherwise
 * non-conforming keys fail closed instead of persisting verbatim.
 */
function requirePlanTaskMemberKey(member: string, what: string): void {
  if (!MEMBER_PATTERN.test(member)) {
    fail("invalid_plan", `${what} key is not a valid member name: ${boundedEcho(member)}`);
  }
}

function validatePlanThreadTasks(value: unknown, what: string): void {
  if (typeof value === "string") {
    if (value.trim() === "") fail("invalid_plan", `${what} must be a non-empty string`);
    return;
  }
  if (Array.isArray(value)) {
    if (
      value.length === 0 ||
      value.some((task) => typeof task !== "string" || task.trim() === "")
    ) {
      fail("invalid_plan", `${what} must be a non-empty array of non-empty strings`);
    }
    return;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      fail("invalid_plan", `${what} must be a non-empty member->task object with non-empty string values`);
    }
    for (const [member, task] of entries) {
      requirePlanTaskMemberKey(member, what);
      if (typeof task !== "string" || task.trim() === "") {
        fail("invalid_plan", `${what} must be a non-empty member->task object with non-empty string values`);
      }
    }
    return;
  }
  fail("invalid_plan", `${what} must be a string, string array, or member->task object`);
}

/**
 * Validate a §8 coordinator plan: `goal.title` a non-empty string of 4-8 words
 * (§8 verbatim title range; audit F11), `goal.line`
 * a non-empty string of at most 12 words, `tasks` a non-empty
 * member->non-empty-string record, and `threads[1-6]` each
 * with a unique §8-valid `id`, non-empty `title`/`goal`, and non-vacuous
 * `tasks`; the whole document must be loss-free JSON within
 * {@link MAX_PLAN_BYTES} when serialized in the WRITTEN pretty form
 * (2-space indent + trailing newline, #423/#614). Throws
 * {@link RunError} `invalid_plan` fail-closed; returns the typed plan.
 */
export function validatePlan(plan: unknown): Plan {
  // #153/#162/#614: strict JSON + size gate BEFORE any property reads,
  // mirroring validateView — non-objects still fail as "plan must be an
  // object" below, while BigInt/circular/getter-throwing and oversize
  // inputs fail here with invalid_plan instead of a raw TypeError from the
  // write path. Measures the WRITTEN pretty form so validator acceptance
  // predicts writePlan acceptance.
  serializeJsonWithinLimit(plan, "invalid_plan", "plan", MAX_PLAN_BYTES, false, true);
  if (!isRecord(plan)) fail("invalid_plan", "plan must be an object");
  requireExactKeys("invalid_plan", plan, ["goal", "tasks", "threads"], "plan");

  const goal = plan["goal"];
  if (!isRecord(goal)) fail("invalid_plan", "plan.goal must be an object");
  requireExactKeys("invalid_plan", goal, ["title", "line"], "plan.goal");
  const title = requireString("invalid_plan", goal["title"], "plan.goal.title", true);
  const titleWords = wordCount(title);
  if (titleWords < 4 || titleWords > 8) {
    fail("invalid_plan", "plan.goal.title must be 4-8 words");
  }
  // #161: an empty goal line is vacuous (0 words passes a bare ≤12 check);
  // require a non-empty string, then the §8 ≤12-word ceiling.
  const line = requireString("invalid_plan", goal["line"], "plan.goal.line", true);
  if (wordCount(line) > 12) fail("invalid_plan", "plan.goal.line must be at most 12 words");

  const tasks = plan["tasks"];
  if (!isRecord(tasks)) fail("invalid_plan", "plan.tasks must be a member->task object");
  const taskEntries = Object.entries(tasks);
  if (taskEntries.length === 0) {
    fail("invalid_plan", "plan.tasks must be a non-empty member->task object");
  }
  for (const [member, task] of taskEntries) {
    requirePlanTaskMemberKey(member, "plan.tasks");
    if (typeof task !== "string" || task.trim() === "") {
      fail(
        "invalid_plan",
        `plan.tasks["${boundedEcho(member)}"] must be a non-empty string`,
      );
    }
  }

  const threads = plan["threads"];
  if (!Array.isArray(threads) || threads.length < 1 || threads.length > 6) {
    fail("invalid_plan", "plan.threads must contain 1-6 entries");
  }
  const seenThreadIds = new Set<string>();
  for (const thread of threads) {
    if (!isRecord(thread)) fail("invalid_plan", "plan.threads items must be objects");
    requireExactKeys("invalid_plan", thread, ["id", "title", "goal", "tasks"], "plan thread");
    const threadId = requireId("invalid_plan", thread["id"], "plan thread id");
    // #164: thread ids key downstream state, so they must be unique.
    if (seenThreadIds.has(threadId)) {
      fail("invalid_plan", `plan.threads contains duplicate thread id "${threadId}"`);
    }
    seenThreadIds.add(threadId);
    requireString("invalid_plan", thread["title"], "plan thread title", true);
    requireString("invalid_plan", thread["goal"], "plan thread goal", true);
    validatePlanThreadTasks(thread["tasks"], "plan thread tasks");
  }

  return plan as unknown as Plan;
}

/** Options for {@link writePlan}: store options plus an optional compare-and-swap expectation (#305). */
export interface WritePlanOptions extends StoreOptions {
  /**
   * When given, the write proceeds only if the stored plan is exactly
   * this plan (compared as canonical validated serializations): a
   * writer holding a stale base fails `invalid_plan` loudly instead of
   * silently overwriting a newer plan. Absent stored plan also refuses.
   * When omitted, writes serialize under the board lock as
   * last-writer-wins (plans carry no version/monotonic field).
   */
  expectedPlan?: unknown;
}

/**
 * Validate then atomically write `plan.json` into a contained run dir,
 * under the board lock (#305) so concurrent writers serialize instead
 * of racing the rename. With `options.expectedPlan`, the write is a
 * compare-and-swap against the stored plan and stale writers fail
 * `invalid_plan`; without it, the locked write is last-writer-wins.
 */
export function writePlan(runDir: string, plan: unknown, options?: WritePlanOptions): Plan {
  const dir = assertContainedRunDir(runDir, options);
  const inputChecked = validatePlan(plan);
  const content = stringifyArtifactForWrite(inputChecked, "invalid_plan", "plan");
  const writtenBytes = byteLength(content);
  if (writtenBytes > MAX_PLAN_BYTES) {
    fail("invalid_plan", `plan must be at most ${MAX_PLAN_BYTES} bytes (written ${writtenBytes} bytes)`);
  }
  // #654: re-validate the serialized snapshot; the compare-and-swap below
  // and the return read it, never the caller's object again.
  const validated = validatedArtifactSnapshot(content, "invalid_plan", "plan", (value) =>
    validatePlan(value),
  ) as Plan;
  // #575: same published-run gate as board appends/reads — refuse corrupt
  // or unpublished orphan dirs before taking the board lock or writing.
  loadRun(dir, options);
  // #745: fail closed when board.jsonl is missing/corrupt before writing plan.json.
  readBoard(dir, 0, options);
  const planPath = join(dir, "plan.json");
  return withBoardLock(dir, (lock, lockPath) => {
    if (options?.expectedPlan !== undefined) {
      // #654: snapshot the CAS expectation the same way as the write
      // itself, so canonicalJson compares plain validated data only.
      const expectedChecked = validatePlan(options.expectedPlan);
      const expectedContent = stringifyArtifactForWrite(expectedChecked, "invalid_plan", "plan");
      const expected = validatedArtifactSnapshot(expectedContent, "invalid_plan", "plan", (value) =>
        validatePlan(value),
      ) as Plan;
      let storedRaw: unknown;
      try {
        const storedContent = readTextNoFollow(planPath, "invalid_plan");
        try {
          storedRaw = JSON.parse(storedContent) as unknown;
        } catch {
          return fail("invalid_plan", `stored plan.json at ${planPath} is corrupt; refusing CAS overwrite`);
        }
      } catch (error) {
        if (error instanceof RunError && error.code === "not_found") {
          return fail("invalid_plan", "plan CAS failed: no stored plan.json to compare against expectedPlan");
        }
        throw error;
      }
      let stored: Plan;
      try {
        stored = validatePlan(storedRaw);
      } catch {
        return fail("invalid_plan", `stored plan.json at ${planPath} is corrupt; refusing CAS overwrite`);
      }
      if (canonicalJson(stored) !== canonicalJson(expected)) {
        fail(
          "invalid_plan",
          "plan CAS mismatch: stored plan.json does not match expectedPlan; refusing to overwrite a newer plan",
        );
      }
    }
    assertBoardLockOwned(lock, lockPath);
    writeTextAtomic(planPath, content);
    return validated;
  });
}

/**
 * Load and validate the stored `plan.json` (#448): absent (never written
 * by the coordinator yet) returns `undefined`; present-but-corrupt
 * fails `invalid_plan`. Absence is legitimate for this on-demand
 * artifact; a present-but-corrupt plan must never read as healthy.
 */
export function loadPlan(runDir: string, options?: StoreOptions): Plan | undefined {
  const dir = assertContainedRunDir(runDir, options);
  const planPath = join(dir, "plan.json");
  let content: string;
  try {
    content = readTextNoFollow(planPath, "invalid_plan");
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return undefined;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    return fail("invalid_plan", `stored plan.json at ${planPath} is corrupt`);
  }
  return validatePlan(raw);
}

// ---------------------------------------------------------------------------
// Quota refusal (§5: runtime-governed roster; no model ids encoded here)
// ---------------------------------------------------------------------------

export interface ModelAvailabilityInput {
  /** Allowance reported by the runtime caller for the model it picked. */
  quotaRemaining: number;
  /** Permit proceeding on credits when the regular allowance is exhausted. */
  useCredits?: boolean;
  /** Same permit, named for callers that probe credit availability first. */
  creditsAvailable?: boolean;
}

/**
 * Refuse when the runtime-supplied allowance is exhausted (`<= 0`), unless a
 * credits flag permits proceeding. Encodes no roster (§5): the caller owns
 * model selection; this only gates on the number it reports.
 *
 * Naming note (Tier 3E, §Q6): `quotaRemaining` here is a caller-reported
 * REMAINING allowance (tokens/credits left), whereas
 * `MemberRecord.quotaRemaining` is an operator-DECLARED TOTAL token budget
 * for one member session that the monitor compares against cumulative
 * spend. The two are deliberately kept distinct: this gate stays a pure
 * remaining-number check (no host quota surface exists to feed it from —
 * §Q6c BLOCKED), and the 3E monitor warning path consumes the declared
 * total directly instead of routing through this function.
 */
export function assertModelAvailable(input: ModelAvailabilityInput): void {
  if (typeof input !== "object" || input === null) {
    fail("invalid_input", "model availability input must be an object");
  }
  const remaining = ownField(input, "quotaRemaining");
  if (typeof remaining !== "number" || Number.isNaN(remaining) || !Number.isFinite(remaining)) {
    fail("invalid_input", `quotaRemaining must be a finite number: ${boundedEcho(remaining)}`);
  }
  if (
    remaining <= 0 &&
    ownField(input, "useCredits") !== true &&
    ownField(input, "creditsAvailable") !== true
  ) {
    fail("quota_exhausted", `model quota exhausted (quotaRemaining=${remaining})`);
  }
}

// ---------------------------------------------------------------------------
// Monitor stall detection + workflow tiers (Tier 3E-A, §3.5/Q7/R6)
// ---------------------------------------------------------------------------

/**
 * Pure stall-detection input (§3.5): the registry members, the whole board,
 * the last coordinator `[done]` seq, and optionally the registry channel
 * records (#747). `channels` mirrors `registry.channels` from members.json
 * so the pure wake probe applies the #587/#634 channel existence/archive
 * rules; absent means no non-main channel is known open (fail-closed:
 * unknown/archived `@#channel` addresses wake nobody, as `messagesFor`
 * with an empty registry channel list).
 */
export interface StallContext {
  members: MemberRecord[];
  board: BoardMessage[];
  /** Last seq with `from === "coordinator"` and `kind === "done"`, or null when none was posted. */
  doneSeq: number | null;
  /** Registry channel records (#587/#634) for addressed-channel wake checks; absent = only `main` known open. */
  channels?: readonly { name: string; archived?: boolean }[];
}

export type StallCause = "unaddressed-result" | "unanswered-mention" | "chain" | "idle" | "hung";

/**
 * Default staleness bound for the `hung` cause (#344): a `working` member
 * whose registry `updatedAt` is older than this relative to `options.now`
 * no longer masks a stall. 10 minutes of zero receipt updates is far
 * beyond a park slice (25s) or any board_wait call (≤55s); the monitor
 * alert is advisory, so a rare false positive on a legitimately long
 * silent turn costs one alert, while a hang previously masked forever.
 */
export const DETECT_STALL_WORKING_STALE_MS = 600_000;

export interface StallReport {
  stalled: boolean;
  cause?: StallCause;
  /** Member names that can act to break the stall; present iff `stalled`. */
  waitingOn?: string[];
  /** Board seqs evidencing the stall; NEVER empty when `stalled` (idle falls back to `[headSeq]`, 0 on an empty board). */
  citeSeqs: number[];
  /** Head seq the stall has persisted since: defined as `min(citeSeqs)` when stalled, else null. */
  sinceSeq: number | null;
  /** One-line human summary (cause + names, no seqs — stable across re-alert ticks so `changed` detection works). */
  summary: string;
}

/** Re-alert reasons returned by {@link nextMonitorAlert} (§3.5, agy swarm_monitor). */
export type MonitorAlertReason = "changed" | "three-ticks" | "not-stalled" | "alert-cap" | "waiting-ticks";

const STALLED_WATCHER_STATES: ReadonlySet<MemberState> = new Set(["waiting", "stopped", "error"]);

/**
 * Wake options for one watcher, derived from its registry record plus the
 * registry channel records (#587/#634/#747): same derivation as
 * `messagesFor`. `channels` defaults fail-closed to an empty registry
 * channel list (only `main` known open) so unknown/archived `@#channel`
 * addresses never count as wakes.
 */
function stallWakeOptions(
  member: MemberRecord,
  channels: readonly { name: string; archived?: boolean }[] = [],
): WakesMemberOptions {
  const subscribedChannels = ["main"];
  for (const channel of member.channels) {
    if (channel !== "main" && !subscribedChannels.includes(channel)) subscribedChannels.push(channel);
  }
  return {
    mentionsOnly: member.mentionsOnly,
    subscribedChannels,
    allChannels: isAllChannelMember(member),
    channels,
  };
}

/** Total `wakesMember` probe for the pure scan: a blank/unusual member name simply never wakes. */
function stallWakes(
  message: BoardMessage,
  member: MemberRecord,
  channels: readonly { name: string; archived?: boolean }[] = [],
): boolean {
  try {
    return wakesMember(message, member.name, stallWakeOptions(member, channels));
  } catch {
    return false;
  }
}

/**
 * Pure stall detection (§3.5/Q7, fixes #187/#212/#245, #344): deterministic,
 * no I/O. `options.now` (ISO string) is used ONLY for the `hung` cause: a
 * `working` watcher with no receipt update for longer than
 * `options.workingStaleMs` (default {@link DETECT_STALL_WORKING_STALE_MS})
 * relative to `now` is treated as hung instead of masking the stall
 * forever. An unparsable `updatedAt`, or one further than the stale
 * window in the future, is likewise hung (#1321); near-future receipts
 * within the window still read as working. Without a parseable `now`,
 * behavior is exactly the pre-#344 scan (any `working` watcher masks).
 * The report carries no timestamp.
 *
 * Stall ⇔ watchers non-empty ∧ every watcher is `waiting|stopped|error` ∧
 * the job is not finished, where live = `state !== "killed"`, watchers =
 * live members excluding `role === "monitor"` — the coordinator (role or
 * name) is a watcher like any other (#187: its being asleep with unread
 * posts is the canonical stall) — and finished ⇔ `doneSeq !== null` at the
 * board head (`headSeq === doneSeq`; a post-`[done]` head means new work,
 * so the stall is re-evaluated against posts after `doneSeq`).
 *
 * Cause classification scans the evidence window (posts with
 * `seq > (doneSeq ?? 0)`, excluding posts authored by `monitor` — the
 * monitor's own `[stall]`/`[quota]`/`[error]` alerts are never evidence,
 * which also keeps summaries stable across alert ticks), in this priority:
 * 1. `chain` — conservative wait-graph heuristic: two watchers whose EACH
 *    latest window post wakes the other (A's last post addresses B and B's
 *    last post addresses A, neither having posted since that post).
 *    Addresses follow {@link wakesMember} with the registry channel state
 *    from `input.channels` (#747).
 *    Cites both seqs; `waitingOn` = the pair.
 * 2. `unanswered-mention` — a post waking a `waiting|stopped` watcher
 *    with no later post FROM that watcher. Cites each such watcher's
 *    latest unanswered seq; `waitingOn` = those watchers.
 * 3. `unaddressed-result` — the newest window posts (the contiguous tail
 *    from the head back to the first post that wakes any watcher) reach
 *    NO watcher per {@link wakesMember}, while at least one watcher's
 *    `lastReadSeq` lags the head. Cites the whole tail;
 *    `waitingOn` = the lagging coordinator when there is one, else all
 *    watchers.
 * 4. `idle` — none of the above. Cites `[headSeq]`; `waitingOn` = all
 *    watchers.
 *
 * Honest limits: mentionsOnly=false watchers wake on any subscribed-
 * channel post, so plain results rarely strand them; `chain` only sees
 * mutual latest-post addressing (deeper wait cycles read as
 * `unanswered-mention`); a watcher that READ a mention without posting
 * still counts as unanswered (board scan cannot see reads, only posts —
 * `lastReadSeq` is used only by the unaddressed lag check).
 */
function isMonitorIdentity(name: string): boolean {
  return name === "monitor" || /^monitor-\d+$/.test(name);
}

function isMonitorMemberRecord(member: Pick<MemberRecord, "name" | "role">): boolean {
  return member.role.trim().toLowerCase() === "monitor" || isMonitorIdentity(member.name.trim().toLowerCase());
}

function isMonitorBoardPost(
  message: BoardMessage,
  memberByNormName: ReadonlyMap<string, MemberRecord>,
): boolean {
  const author = normalizeWakeIdentity(message.from);
  if (isMonitorIdentity(author)) return true;
  const member = memberByNormName.get(author);
  return member !== undefined && isMonitorMemberRecord(member);
}

function resolveStallWorkingStaleMs(options?: { now?: string; workingStaleMs?: number }): number {
  if (
    options?.workingStaleMs !== undefined &&
    Number.isFinite(options.workingStaleMs) &&
    options.workingStaleMs >= 0
  ) {
    return options.workingStaleMs;
  }
  return DETECT_STALL_WORKING_STALE_MS;
}

function isHungWorkingMember(member: MemberRecord, nowMs: number, staleMs: number): boolean {
  if (member.state !== "working" || !Number.isFinite(nowMs)) return false;
  const updatedMs = Date.parse(member.updatedAt);
  // #1321: an unparsable receipt is no receipt — hung, never masking.
  // A receipt further than the stale window in the FUTURE (clock set
  // forward at write time, then back) likewise cannot mask forever;
  // near-future receipts within the window still read as working.
  if (!Number.isFinite(updatedMs)) return true;
  return nowMs - updatedMs > staleMs || updatedMs - nowMs > staleMs;
}

function stalledReport(
  cause: StallCause,
  waitingOn: string[],
  citeSeqs: number[],
  summary: string,
): StallReport {
  return {
    stalled: true,
    cause,
    waitingOn,
    citeSeqs,
    sinceSeq: Math.min(...citeSeqs),
    summary,
  };
}

function reportHungStall(hung: readonly MemberRecord[], headSeq: number): StallReport {
  // 0. hung (#344): no fresh working watcher, but stale-working ones exist.
  const waitingOn = hung.map((member) => member.name);
  const cites = hung
    .map((member) => member.lastPostSeq)
    .filter((seq): seq is number => seq !== null);
  return stalledReport(
    "hung",
    waitingOn,
    cites.length > 0 ? cites : [headSeq],
    `stalled (hung): ${waitingOn.join(", ")} marked working with stale registry receipts (no fresh update)`,
  );
}

function mutualChainPair(
  a: MemberRecord,
  b: MemberRecord,
  latestPostByAuthor: ReadonlyMap<string, BoardMessage>,
  channels: readonly { name: string; archived?: boolean }[],
): { lastA: BoardMessage; lastB: BoardMessage } | null {
  const lastA = latestPostByAuthor.get(normalizeWakeIdentity(a.name));
  const lastB = latestPostByAuthor.get(normalizeWakeIdentity(b.name));
  if (lastA === undefined || lastB === undefined) return null;
  if (!stallWakes(lastA, b, channels) || !stallWakes(lastB, a, channels)) return null;
  return { lastA, lastB };
}

function findChainStall(
  watchers: readonly MemberRecord[],
  latestPostByAuthor: ReadonlyMap<string, BoardMessage>,
  channels: readonly { name: string; archived?: boolean }[],
): StallReport | null {
  // 1. chain: mutual latest-post addressing between two watchers.
  for (let i = 0; i < watchers.length; i += 1) {
    for (let j = i + 1; j < watchers.length; j += 1) {
      const a = watchers[i];
      const b = watchers[j];
      if (a === undefined || b === undefined) continue;
      const pair = mutualChainPair(a, b, latestPostByAuthor, channels);
      if (pair === null) continue;
      const citeSeqs = [pair.lastA.seq, pair.lastB.seq].sort((x, y) => x - y);
      return stalledReport(
        "chain",
        [a.name, b.name],
        citeSeqs,
        `stalled (chain): ${a.name} and ${b.name} each addressed the other last and neither has posted since`,
      );
    }
  }
  return null;
}

function latestUnansweredMentionSeq(
  watcher: MemberRecord,
  lastOwnSeq: number,
  windowPosts: readonly BoardMessage[],
  channels: readonly { name: string; archived?: boolean }[],
): number | null {
  let latest: number | null = null;
  for (const message of windowPosts) {
    if (message.seq > lastOwnSeq && stallWakes(message, watcher, channels)) latest = message.seq;
  }
  return latest;
}

function findUnansweredMentionStall(
  watchers: readonly MemberRecord[],
  windowPosts: readonly BoardMessage[],
  lastPostSeqByAuthor: ReadonlyMap<string, number>,
  channels: readonly { name: string; archived?: boolean }[],
): StallReport | null {
  // 2. unanswered-mention: woken waiting/stopped watcher with no later post from them.
  const unanswered: Array<{ member: MemberRecord; seq: number }> = [];
  for (const watcher of watchers) {
    if (watcher.state !== "waiting" && watcher.state !== "stopped") continue;
    const lastOwnSeq = lastPostSeqByAuthor.get(normalizeWakeIdentity(watcher.name)) ?? -1;
    const latest = latestUnansweredMentionSeq(watcher, lastOwnSeq, windowPosts, channels);
    if (latest !== null) unanswered.push({ member: watcher, seq: latest });
  }
  if (unanswered.length === 0) return null;
  const waitingOn = unanswered.map((entry) => entry.member.name);
  const citeSeqs = unanswered.map((entry) => entry.seq).sort((x, y) => x - y);
  const mentions = waitingOn.map((name) => `@${name}`).join(", ");
  return stalledReport(
    "unanswered-mention",
    waitingOn,
    citeSeqs,
    `stalled (unanswered-mention): ${mentions} mentioned with no reply post`,
  );
}

function isCoordinatorWatcher(watcher: MemberRecord): boolean {
  return watcher.role.trim().toLowerCase() === "coordinator" ||
    normalizeWakeIdentity(watcher.name) === "coordinator";
}

function findUnaddressedResultStall(
  watchers: readonly MemberRecord[],
  windowPosts: readonly BoardMessage[],
  headSeq: number,
  channels: readonly { name: string; archived?: boolean }[],
): StallReport | null {
  // 3. unaddressed-result: newest posts reach nobody and a watcher's receipts lag the head.
  const tail: BoardMessage[] = [];
  for (let index = windowPosts.length - 1; index >= 0; index -= 1) {
    const message = windowPosts[index];
    if (message === undefined) continue;
    if (watchers.some((watcher) => stallWakes(message, watcher, channels))) break;
    tail.unshift(message);
  }
  const lagging = watchers.filter((watcher) => watcher.lastReadSeq < headSeq);
  if (tail.length === 0 || lagging.length === 0) return null;
  const coordinator = watchers.find(isCoordinatorWatcher);
  const waitingOn =
    coordinator !== undefined && coordinator.lastReadSeq < headSeq
      ? [coordinator.name]
      : watchers.map((watcher) => watcher.name);
  return stalledReport(
    "unaddressed-result",
    waitingOn,
    tail.map((message) => message.seq),
    `stalled (unaddressed-result): newest posts reached no watcher; waiting on ${waitingOn.join(", ")}`,
  );
}

export function detectStall(
  input: StallContext,
  options?: { now?: string; workingStaleMs?: number },
): StallReport {
  const own = <K extends keyof StallContext>(key: K): StallContext[K] | undefined =>
    Object.hasOwn(input, key) ? input[key] : undefined;
  const members = own("members") ?? [];
  const board = [...(own("board") ?? [])].sort((a, b) => a.seq - b.seq);
  const channels = own("channels") ?? [];
  const memberByNormName = new Map<string, MemberRecord>();
  for (const member of members) memberByNormName.set(normalizeWakeIdentity(member.name), member);
  // #868: monitor posts are never stall evidence, so they must not move the
  // head used for [done] detection, lagging receipts, or idle citation.
  const nonMonitorBoard = board.filter((message) => !isMonitorBoardPost(message, memberByNormName));
  const headSeq = nonMonitorBoard.length > 0 ? (nonMonitorBoard.at(-1)?.seq ?? 0) : 0;
  const doneSeq = own("doneSeq") ?? null;
  const finished = doneSeq !== null && headSeq === doneSeq;

  const live = members.filter((member) => member.state !== "killed");
  const watchers = live.filter((member) => !isMonitorMemberRecord(member));

  if (watchers.length === 0) {
    return { stalled: false, citeSeqs: [], sinceSeq: null, summary: "not stalled: no live non-monitor members" };
  }
  if (finished) {
    return {
      stalled: false,
      citeSeqs: [],
      sinceSeq: null,
      summary: `not stalled: job finished at #${doneSeq}`,
    };
  }
  // #344 hung-working: stale `working` receipts stop masking (see doc).
  const nowMs = options?.now !== undefined ? Date.parse(options.now) : Number.NaN;
  const staleMs = resolveStallWorkingStaleMs(options);
  const hung = watchers.filter((member) => isHungWorkingMember(member, nowMs, staleMs));
  const working = watchers.find(
    (member) => !STALLED_WATCHER_STATES.has(member.state) && !isHungWorkingMember(member, nowMs, staleMs),
  );
  if (working !== undefined) {
    return {
      stalled: false,
      citeSeqs: [],
      sinceSeq: null,
      summary: `not stalled: ${working.name} is ${working.state}`,
    };
  }

  const windowPosts = nonMonitorBoard.filter((message) => message.seq > (doneSeq ?? 0));

  const latestPostByAuthor = new Map<string, BoardMessage>();
  const lastPostSeqByAuthor = new Map<string, number>();
  for (const message of windowPosts) {
    const author = normalizeWakeIdentity(message.from);
    latestPostByAuthor.set(author, message);
    lastPostSeqByAuthor.set(author, message.seq);
  }

  if (hung.length > 0) return reportHungStall(hung, headSeq);
  const chainReport = findChainStall(watchers, latestPostByAuthor, channels);
  if (chainReport !== null) return chainReport;
  const mentionReport = findUnansweredMentionStall(
    watchers,
    windowPosts,
    lastPostSeqByAuthor,
    channels,
  );
  if (mentionReport !== null) return mentionReport;
  const unaddressedReport = findUnaddressedResultStall(watchers, windowPosts, headSeq, channels);
  if (unaddressedReport !== null) return unaddressedReport;

  // 4. idle: everyone waiting/stopped/error, no board evidence of a specific cause.
  const waitingOn = watchers.map((watcher) => watcher.name);
  return stalledReport(
    "idle",
    waitingOn,
    [headSeq],
    `stalled (idle): every live non-monitor member is waiting, stopped, or in error (${waitingOn.join(", ")})`,
  );
}

/**
 * Monitor re-alert gate (§3.5, agy swarm_monitor): alert iff the report is
 * stalled AND (`changed` OR at least 3 ticks since the last alert) AND
 * fewer than 3 alerts were already sent for this stall. Reason precedence
 * (documented): `not-stalled` > `alert-cap` > `changed` > `three-ticks` >
 * `waiting-ticks` (the no-alert wait state).
 */
export function nextMonitorAlert(input: {
  report: StallReport;
  ticksSinceAlert: number;
  alertsForStall: number;
  changed: boolean;
}): { alert: boolean; reason: MonitorAlertReason } {
  if (!input.report.stalled) return { alert: false, reason: "not-stalled" };
  if (input.alertsForStall >= 3) return { alert: false, reason: "alert-cap" };
  if (input.changed) return { alert: true, reason: "changed" };
  if (input.ticksSinceAlert >= 3) return { alert: true, reason: "three-ticks" };
  return { alert: false, reason: "waiting-ticks" };
}

/** Workflow tier name shape (Tier 3E-A, §3.5/R6): lowercase-led `[a-z0-9_-]`, max 32 chars (#620), e.g. `flash_lite`. */
export const WORKFLOW_TIER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Set or clear one operator-declared workflow tier in `run.json`
 * (`workflowTiers`, §3.4/R6 — the write surface 3D2's tier resolution
 * consumes and the 3E CLI codes against). `ref === null` clears the tier;
 * the `workflowTiers` key itself is deleted when the map becomes empty.
 * Returns a copy of the stored ref, or null on clear.
 *
 * Validation (all `invalid_member`, the member-registry validation code —
 * tier/ref shape failures are member-model-ref failures, not run-shape
 * failures): `tier` must match {@link WORKFLOW_TIER_PATTERN}; `ref` must be
 * a `{id, providerID[, variant]}` object of non-empty strings (extra keys
 * are stripped, mirroring `run.json` parsing). Unknown/corrupt runs
 * propagate {@link loadRun} errors (`not_found`/`invalid_json`/…) before
 * any write. The read-modify-write runs under the board lock via the
 * `pinRunHead` pattern ({@link mutateRunRecord}).
 */
export function setWorkflowTier(
  runDir: string,
  tier: string,
  ref: MemberModelRef | null,
  options?: StoreOptions,
): MemberModelRef | null {
  if (typeof tier !== "string" || !WORKFLOW_TIER_PATTERN.test(tier)) {
    fail("invalid_member", `workflow tier is not a valid tier name: ${boundedEcho(tier)}`);
  }
  // #727: "inherit" is the reserved caller-session model alias resolved
  // before workflowTiers lookup in the plugin, so declaring it would create
  // an unreachable, silently shadowed tier entry.
  if (tier === "inherit") {
    fail(
      "invalid_member",
      `workflow tier name "inherit" is reserved: inherit is the caller-session model alias and cannot be declared`,
    );
  }
  let stored: MemberModelRef | null = null;
  if (ref !== null) {
    const parsed = parseModelRef(ref, "workflow tier model ref");
    if (parsed === null) fail("invalid_member", "workflow tier model ref must be an object or null");
    stored = parsed;
  }
  const dir = assertContainedRunDir(runDir, options);
  loadRun(dir, options);
  mutateRunRecord(dir, (record) => {
    const tiers: Record<string, MemberModelRef> = { ...record.workflowTiers };
    const next: RunRecord = { ...record };
    if (stored === null) delete tiers[tier];
    else tiers[tier] = { ...stored };
    if (Object.keys(tiers).length === 0) delete next.workflowTiers;
    else next.workflowTiers = tiers;
    return next;
  });
  return stored === null ? null : { ...stored };
}

/**
 * Set (or clear, with null/empty) the persisted run title in `run.json`
 * (#334 — agy's swarm title property, returned by status). The title is
 * queryable state, unlike a `[title]` board post. Validation: a set
 * title must be a non-empty, control-character-free string within the
 * goal byte cap (#613: C0/DEL would forge line-oriented status output);
 * clearing deletes the key. The read-modify-write runs under the board
 * lock via {@link mutateRunRecord}; corrupt/missing runs propagate load
 * errors.
 */
export function setRunTitle(runDir: string, title: string | null, options?: StoreOptions): string | null {
  if (title !== null && (typeof title !== "string" || title.trim() === "")) {
    fail("invalid_input", "run title must be a non-empty string (or null to clear)");
  }
  if (title !== null && hasControlChars(title)) {
    fail("invalid_input", `run title must not contain control characters: ${boundedEcho(title)}`);
  }
  if (title !== null) {
    const titleBytes = persistedJsonStringBytes(title);
    if (titleBytes > MAX_GOAL_BYTES) {
      fail(
        "invalid_input",
        `run title must be at most ${MAX_GOAL_BYTES} bytes (persisted JSON string bytes, got ${titleBytes})`,
      );
    }
  }
  const dir = assertContainedRunDir(runDir, options);
  loadRun(dir, options);
  mutateRunRecord(dir, (record) => {
    const next: RunRecord = { ...record };
    if (title === null) delete next.title;
    else next.title = title;
    return next;
  });
  return title;
}

/**
 * #8: keep a mismatched moved orphan dir out of the auto-swept `.orphan-`
 * trash namespace after its restore rename failed. A sibling `.preserve`
 * marker makes sweepOrphanTrashDir skip it; if the marker write fails
 * before publication, rename the dir to a non-swept `.preserved-` sibling.
 * Never deletes the dir and never swallows either failure.
 */
function preserveMismatchedOrphanDir(runDir: string, trashPath: string, restoreError: unknown): never {
  const preserveMarker = `${trashPath}.preserve`;
  let preservedPath = trashPath;
  let preservationNote = "";
  try {
    writeBytesAtomic(preserveMarker, Buffer.from("preserved mismatched orphan reap trash\n", "utf8"));
  } catch (markerError) {
    if (markerError instanceof RunError && markerError.published) {
      preservationNote = `; preserve marker published but sync failed: ${errorMessage(markerError)}`;
    } else {
      const renamedPath = `${runDir}.preserved-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(trashPath, renamedPath);
        preservedPath = renamedPath;
        preservationNote = `; marker write failed (${errorMessage(markerError)}), moved out of auto-sweep namespace`;
      } catch (renameError) {
        fail(
          "io",
          `cannot restore orphan run dir ${runDir} after reap mismatch: preserved moved dir ${trashPath} left untouched; marker write failed (${errorMessage(markerError)}); rename out of auto-sweep namespace failed (${errorMessage(renameError)}): ${errorMessage(restoreError)}`,
        );
      }
    }
  }
  fail(
    "io",
    `cannot restore orphan run dir ${runDir} after reap mismatch: preserved moved dir ${preservedPath}${preservationNote}: ${errorMessage(restoreError)}`,
  );
}

/** #8: check a trash dir's `.preserve` marker: skip, io corrupt entry, or absent (null). */
function orphanTrashPreserveCheck(
  trashPath: string,
  baseRunId: string,
): CorruptRun | "skip" | null {
  const preserveMarker = `${trashPath}.preserve`;
  try {
    lstatSync(preserveMarker);
    return "skip";
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return {
        runDir: trashPath,
        runId: baseRunId,
        code: "io",
        error: `cannot inspect orphan trash preserve marker ${preserveMarker}: ${errorMessage(error)}`,
      };
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// P2 core-store helpers (#720, #743, #768, #793) appended after cited ranges
// ---------------------------------------------------------------------------

/**
 * Project-wide lock serializing workflow-depth map writes across plugin
 * processes (#720): a dedicated lock file beside workflow-depths.json using
 * the same acquire/release primitive as board locks. Mirrors
 * withWorkflowDepthActiveLockAt: directory + symlink containment are enforced
 * from the canonical XDG base before the lock file is created.
 */
function withWorkflowDepthsLockAt<T>(
  base: string,
  filePath: string,
  operation: () => T,
): T {
  return withWorkflowDepthActiveLockAt(base, filePath, operation);
}

function prepareWorkflowDepthsForWrite(
  depths: ReadonlyMap<string, number> | Record<string, number>,
  filePath: string,
): Record<string, number> {
  const normalized = normalizeWorkflowDepthsForWrite(depths, filePath);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  if (byteLength(serialized) > MAX_WORKFLOW_DEPTHS_BYTES) {
    fail("invalid_input", `workflow depth map exceeds the ${MAX_WORKFLOW_DEPTHS_BYTES}-byte cap`);
  }
  return normalized;
}

function writeWorkflowDepthsFileUnlocked(
  base: string,
  filePath: string,
  normalized: Record<string, number>,
): void {
  assertNoSymlinkComponents(base, filePath);
  writeJsonAtomic(filePath, normalized);
}

/** True only while the coordinator record matches the fresh createRun shape. */
function coordinatorIsInitialRecord(member: MemberRecord | undefined): boolean {
  if (member === undefined) return false;
  const expected = coordinatorMemberRecord(member.createdAt);
  return (
    member.name === expected.name &&
    member.role === expected.role &&
    member.parentMember === expected.parentMember &&
    member.state === expected.state &&
    member.sessionID === expected.sessionID &&
    member.agent === expected.agent &&
    member.model === expected.model &&
    Object.keys(member.workspace).length === 1 &&
    member.workspace.mode === expected.workspace.mode &&
    member.channels.length === 0 &&
    member.mentionsOnly === expected.mentionsOnly &&
    member.createdSeq === expected.createdSeq &&
    member.lastReadSeq === expected.lastReadSeq &&
    member.lastPostSeq === expected.lastPostSeq &&
    member.parkedSinceSeq === expected.parkedSinceSeq &&
    member.updatedAt === expected.updatedAt &&
    member.killedAt === undefined &&
    member.quotaRemaining === undefined
  );
}

/** True only while the channel registry equals the fresh createRun main-only shape. */
function channelsAreInitial(channels: readonly ChannelRecord[]): boolean {
  if (channels.length !== 1) return false;
  const only = channels[0];
  const main = mainChannelRecord();
  if (only === undefined) return false;
  return (
    only.name === main.name &&
    only.topic === main.topic &&
    only.creator === main.creator &&
    only.archived === main.archived
  );
}

/**
 * #743/#865: true when `runDir` holds published history that a dead creator
 * marker must never authorize deleting — any `board.jsonl.quarantine-*`
 * file, a non-empty (or non-regular/unreadable) `board.jsonl`, or a
 * `members.json` that is unreadable/corrupt, has channels beyond the default
 * unarchived `main` channel, differs from the fresh coordinator record, or
 * lists any member beyond that coordinator. Absent/empty board, absent
 * registry, and the initial coordinator+main registry are the fresh
 * mid-create orphan shape.
 */
function orphanHasPublishedHistory(runDir: string, entries: readonly string[]): boolean {
  if (entries.some((name) => name.startsWith("board.jsonl.quarantine-"))) return true;
  const boardPath = join(runDir, "board.jsonl");
  let boardFd: number | undefined;
  try {
    boardFd = openSync(
      boardPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return true;
  }
  if (boardFd !== undefined) {
    const fd = boardFd;
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > 0) return true;
    } catch {
      return true;
    } finally {
      closeSyncGuarded(fd);
    }
  }
  try {
    const registry = loadMembersUnlocked(runDir);
    return (
      registry.members.length !== 1 ||
      !coordinatorIsInitialRecord(registry.members[0]) ||
      !channelsAreInitial(registry.channels)
    );
  } catch (error) {
    return !(error instanceof RunError && error.code === "not_found");
  }
}

/** In-process-only test hook fired immediately before each board-lock ownership check. */
let boardLockOwnershipCheckHookForTest: ((lockPath: string, stage: "before-seq" | "before-write") => void) | null = null;

/**
 * Test seam: invoked immediately before appendUnderLock's board-lock
 * ownership verification (`"before-seq"` before the pre-seq check,
 * `"before-write"` before the pre-write check after tail read/seq
 * computation). In-process only — never reachable from ambient env or
 * project files. Pass `null` to reset; tests must restore it in `finally`.
 */
export function setBoardLockOwnershipCheckHookForTest(
  hook: ((lockPath: string, stage: "before-seq" | "before-write") => void) | null,
): void {
  boardLockOwnershipCheckHookForTest = hook;
}

// ---------------------------------------------------------------------------
// Internal helpers appended at EOF to keep doc-cited line anchors stable
// ---------------------------------------------------------------------------

/**
 * Canonical legacy v1 keys for a git repo's worktrees (#750): the queried
 * canonical checkout plus every `worktree <path>` entry listed by
 * `git -C <canonical> worktree list --porcelain` (argv only; the key
 * material path is included too for bare repos). Canonicalized and sorted
 * so main and linked-worktree queries produce the same deterministic key
 * order. Broken probes fail closed io via {@link failGitIo}.
 */
function listedLegacyWorktreePath(rawLine: string): string | null {
  if (!rawLine.startsWith("worktree ")) return null;
  const listed = rawLine.slice("worktree ".length).replace(/\r$/, "");
  if (listed === "" || !isAbsolute(listed)) return null;
  try {
    return canonicalIfExists(listed);
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

function repositoryLegacyV1Keys(
  canonical: string,
  keyInput: string,
  knownProjectCommonDir?: string,
): string[] {
  const result = runGit(["-C", canonical, "worktree", "list", "--porcelain"]);
  if (!gitOk(result)) {
    failGitIo(`git worktree list --porcelain failed in ${boundedEcho(canonical)}`, result);
  }
  // #1081: mirror repositoryWorktreeRoots (#771) — never trust worktree
  // paths from git metadata without independently re-verifying them as
  // worktrees of the same repository (top-level equality + shared common
  // dir). A forged .git/worktrees/<id>/gitdir pointing at a foreign repo
  // would otherwise widen this project's legacy v1 key set to expose the
  // foreign project's runs. Probe spawn/signal faults fail closed io.
  const projectCommonDir = knownProjectCommonDir ?? gitCommonDirFor(canonical);
  const paths = new Set<string>([canonical, keyInput]);
  for (const rawLine of result.stdout.split("\n")) {
    const canonicalListed = listedLegacyWorktreePath(rawLine);
    if (canonicalListed === null) continue;
    if (canonicalListed === canonical) {
      paths.add(canonicalListed);
      continue;
    }
    if (projectCommonDir === null) continue;
    if (!verifyListedProjectWorktreeRoot(canonicalListed, projectCommonDir, `cannot verify listed project worktree in ${boundedEcho(canonical)}`)) continue;
    paths.add(canonicalListed);
  }
  return [...paths]
    .sort(compareCodeUnits)
    .map((worktreePath) => projectKeyFromCanonical(worktreePath, 31, 8));
}

/** True only for an existing directory run entry; symlinks refuse, stray files/resolve-skip (#746). */
function runCandidateIsDirectory(base: string, candidate: string): boolean {
  assertNoSymlinkComponents(base, candidate);
  try {
    return lstatSync(candidate).isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    return fail("io", `cannot inspect run dir ${boundedEcho(candidate)}: ${errorMessage(error)}`);
  }
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Strict UTF-8 decode (#748): returns null for any invalid byte sequence
 * (overlongs, lone surrogates, truncated sequences) instead of substituting
 * U+FFFD. `ignoreBOM: true` preserves a leading BOM like
 * `Buffer#toString("utf8")`, so valid persisted payloads decode identically.
 */
function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Strict text decode through a coded fail-closed RunError (#748). */
function decodeUtf8TextOrFail(
  bytes: Uint8Array,
  invalidUtf8Code: RunErrorCode,
  filePath: string,
): string {
  const content = decodeUtf8Strict(bytes);
  if (content === null) fail(invalidUtf8Code, `invalid UTF-8 in ${filePath}`);
  return content;
}

/** Strict board text decode: invalid UTF-8 fails `invalid_board_message` (#748). */
function decodeBoardTextOrFail(bytes: Uint8Array, boardPath: string): string {
  return decodeUtf8TextOrFail(bytes, "invalid_board_message", boardPath);
}

/**
 * Snapshot decode for whole-board prevalidation and readBoard (#748/#867):
 * newline-terminated lines decode strictly (invalid fails closed); an invalid
 * unterminated final line (torn UTF-8 suffix) is replaced with a parse-failing
 * placeholder so it reaches torn-tail tolerance (`reusable=false` after valid
 * posts, fail-closed garbage-only), matching readBoard's torn-tail handling
 * and preserving readBoardTail's truncate-heal.
 */
function decodeBoardSnapshotText(bytes: Uint8Array, boardPath: string): string {
  // Fast path: valid UTF-8 decodes once (large-board validation stays O(n)
  // with one decoder call); only corrupt-byte fallback walks lines.
  const whole = decodeUtf8Strict(bytes);
  if (whole !== null) return whole;
  const parts: string[] = [];
  let start = 0;
  let lineNumber = 1;
  for (;;) {
    const nl = bytes.indexOf(0x0a, start);
    if (nl === -1) break;
    const decoded = decodeUtf8Strict(bytes.subarray(start, nl));
    if (decoded === null) {
      fail("invalid_board_message", `invalid UTF-8 on board line ${lineNumber} of ${boardPath}`);
    }
    parts.push(decoded, "\n");
    start = nl + 1;
    lineNumber += 1;
  }
  if (start < bytes.length) {
    const decoded = decodeUtf8Strict(bytes.subarray(start));
    parts.push(decoded ?? "\u0000");
  }
  return parts.join("");
}

/**
 * Persisted JSON-string payload ceiling measure (#752): UTF-8 bytes of the
 * JSON.stringify-escaped string CONTENT (without the surrounding quotes),
 * via the hoisted exact {@link jsonStringByteLength}. Escaping expansion
 * (`\u00XX`, quotes/backslashes, lone surrogates) counts toward persisted
 * caps, so an accepted string's serialized form stays within the cap.
 */
export function persistedJsonStringBytes(content: string): number {
  return jsonStringByteLength(content) - 2;
}

/**
 * Store keys for a persisted run record's `projectDir`, or null when the
 * mismatch check cannot observe an identity (#9/#310): a recorded project
 * dir that no longer exists (ENOENT/ENOTDIR, e.g. a removed linked checkout)
 * is treated as unknown, and a key computation that fails with a coded
 * RunError (broken git probe) is likewise null rather than hiding an
 * otherwise-loadable run. Shared by {@link listRunsDetailed} and
 * {@link repairRun} (#753).
 */
function recordProjectStoreKeys(recordProjectDir: string): string[] | null {
  try {
    lstatSync(recordProjectDir);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
  }
  try {
    return projectStoreKeys(recordProjectDir);
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

/** True when the stored run record is healthy for this store segment (#753; parse errors propagate). */
function runRecordKeysMatchStore(runPath: string, dir: string, storeKey: string): boolean {
  const existing = parseRunRecord(readJsonFile(runPath), dir);
  const recordKeys = recordProjectStoreKeys(existing.projectDir);
  return recordKeys === null || recordKeys.includes(storeKey);
}

/**
 * Decode complete in-window tail segments strictly per line (#748): the
 * partial head when the window starts mid-file is discarded before decode
 * so a split multibyte sequence cannot false-fail; terminated invalid UTF-8
 * fails closed, an unterminated invalid final segment is returned marked
 * `utf8Valid: false` for torn-tail truncation, and blank lines are skipped.
 */
function decodeBoardTailWindow(
  fd: number,
  windowBuf: Buffer,
  start: number,
  boardPath: string,
): BoardTailSegment[] {
  const rawPieces: Array<{
    bytes: Buffer;
    byteStart: number;
    terminated: boolean;
    index: number;
  }> = [];
  let segStart = 0;
  let ordinal = 0;
  for (let i = 0; i < windowBuf.length; i += 1) {
    if (windowBuf[i] === 10) {
      rawPieces.push({
        bytes: windowBuf.subarray(segStart, i),
        byteStart: start + segStart,
        terminated: true,
        index: ordinal,
      });
      ordinal += 1;
      segStart = i + 1;
    }
  }
  if (segStart < windowBuf.length) {
    rawPieces.push({
      bytes: windowBuf.subarray(segStart),
      byteStart: start + segStart,
      terminated: false,
      index: ordinal,
    });
  }
  const completeRaw = start > 0 ? rawPieces.slice(1) : rawPieces;
  const segments: BoardTailSegment[] = [];
  for (const raw of completeRaw) {
    const decoded = decodeUtf8Strict(raw.bytes);
    if (decoded === null) {
      if (raw.terminated) {
        const lineNumber = countNewlinesBefore(fd, raw.byteStart) + 1;
        fail("invalid_board_message", `invalid UTF-8 on board line ${lineNumber} of ${boardPath}`);
      }
      segments.push({
        text: "",
        byteStart: raw.byteStart,
        terminated: raw.terminated,
        index: raw.index,
        utf8Valid: false,
      });
      continue;
    }
    if (isBlankBoardLine(decoded)) continue;
    segments.push({
      text: decoded,
      byteStart: raw.byteStart,
      terminated: raw.terminated,
      index: raw.index,
      utf8Valid: true,
    });
  }
  return segments;
}

/** Torn-tail result for an unterminated invalid-UTF-8 final line (#748). */
function invalidUtf8TornTail(
  fd: number,
  boardPath: string,
  prev: BoardTailSegment | undefined,
  last: BoardTailSegment,
  identity: BoardFileIdentity,
): BoardTail {
  let prevSeq = 0;
  if (prev !== undefined) prevSeq = parseTailSegment(fd, boardPath, prev, 0).seq;
  return { seq: prevSeq, needsSeparator: false, truncateTo: last.byteStart, ...identity };
}

/** #744 publication gate for registry mutations: corrupt/missing run.json refuses before members.json. */
function gateRegistryMutation(dir: string, options?: MembersOptions): void {
  if (options !== undefined) {
    loadRun(dir, options);
  } else {
    parseRunRecord(readJsonFile(join(dir, "run.json")), dir);
  }
}

/**
 * True when a candidate orphan holds no board lock or only a proven stale one.
 * A live holder (or any unproven/unknown lock state) vetoes the reap (#866).
 */
function orphanLockReapable(runDir: string): boolean {
  const status = lockStatusByPath(join(runDir, "board.jsonl.lock"));
  return status.state === "none" || status.state === "stale";
}

/** Bounded lock token read (#869): oversized/non-regular lock files never parse as a token. */
function readBoundedLockToken(fd: number, isFile: boolean, size: number): string {
  if (!isFile || size > 4096) return "";
  return readFileSync(fd, "utf8").trim();
}

const RELEASED_LOCK_PREFIX = "released:";
const RELEASED_LOCK_TOKEN_PATTERN = /^released:([1-9]\d*):([0-9a-f]{32})$/;

function isReleasedLockToken(content: string): boolean {
  if (!content.startsWith(RELEASED_LOCK_PREFIX)) return false;
  const match = RELEASED_LOCK_TOKEN_PATTERN.exec(content);
  if (match?.[1] === undefined) return false;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0;
}

function isOwnLockOrReleasedToken(content: string, token: string): boolean {
  const released = `${RELEASED_LOCK_PREFIX}${token}`;
  if (content === token || content === released) return true;
  // #973: a partial tombstone pwrite overlays a prefix of `released:<token>`
  // onto offset 0 of the original token without truncating. Accept every
  // reachable partial state (length still token.length with a token suffix,
  // or an extended prefix of the tombstone) while rejecting foreign content.
  if (content.length === token.length) {
    for (let written = 1; written <= token.length; written += 1) {
      if (
        content.startsWith(released.slice(0, written)) &&
        content.slice(written) === token.slice(written)
      ) {
        return true;
      }
    }
    return false;
  }
  if (content.length > token.length && content.length < released.length) {
    return released.startsWith(content);
  }
  return false;
}

function writeAllAtZeroSync(fd: number, encoded: Buffer): void {
  // Complete pwrite loop from offset 0 (#935) so overwriting a live lock
  // token with its longer released tombstone never truncates to empty bytes.
  let written = 0;
  while (written < encoded.length) {
    const n = writeSync(fd, encoded, written, encoded.length - written, written);
    if (n <= 0) throw new Error(`writeSync returned ${n} at offset ${written}`);
    written += n;
  }
}

/**
 * Best-effort released tombstone write (#935) while `lock.fd` is still open.
 * Never throws into {@link releaseBoardLock} or masks the caller's outcome.
 */
function markBoardLockReleased(fd: number, token: string): void {
  try {
    writeAllAtZeroSync(fd, Buffer.from(`${RELEASED_LOCK_PREFIX}${token}`, "utf8"));
  } catch {
    // Best-effort tombstone write: releaseBoardLock still closes the fd and
    // checks the pathname before unlinking without masking the caller outcome.
    return;
  }
}

interface ReleasedLockSnapshot {
  token: string;
  dev: number;
  ino: number;
  mtimeMs: number;
}

interface OpenedReleasedLockSnapshot {
  fd: number;
  snapshot: ReleasedLockSnapshot;
}

/**
 * Open a lock file already marked `released:<pid>:<32hex>` by its owner
 * and return its snapshot together with the still-open fd. `O_NOFOLLOW|
 * O_NONBLOCK` refuses symlinks/FIFOs without blocking and the opened fd's
 * `fstat` rejects non-regular files. The caller owns the fd and must close it.
 */
function openReleasedLockSnapshotNoFollow(lockPath: string): OpenedReleasedLockSnapshot | null {
  let fd: number;
  try {
    fd = openSync(
      lockPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    // Missing/unreadable/symlinked lock: not a proven released tombstone.
    return null;
  }
  try {
    const stats = fstatSync(fd);
    const token = readBoundedLockToken(fd, stats.isFile(), stats.size);
    if (!isReleasedLockToken(token)) {
      closeSyncGuarded(fd);
      return null;
    }
    return {
      fd,
      snapshot: { token, dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs },
    };
  } catch {
    // Unreadable lock contents: not a proven released tombstone.
    closeSyncGuarded(fd);
    return null;
  }
}

/**
 * Snapshot of a lock file already marked `released:<pid>:<32hex>` by its
 * owner during {@link releaseBoardLock} (#935), or null otherwise.
 */
function readReleasedLockSnapshot(lockPath: string): ReleasedLockSnapshot | null {
  const opened = openReleasedLockSnapshotNoFollow(lockPath);
  if (opened === null) return null;
  closeSyncGuarded(opened.fd);
  return opened.snapshot;
}

/**
 * If a moved lock at `trashPath` carries a `released:<pid>:<32hex>` tombstone
 * (#935), drop it and return true so reclaim never resurrects it via linkSync.
 */
function dropReleasedMovedLock(trashPath: string): boolean {
  if (readReleasedLockSnapshot(trashPath) === null) return false;
  try {
    rmSync(trashPath, { force: true });
  } catch (error) {
    fail("io", `cannot remove released board lock ${trashPath}: ${errorMessage(error)}`);
  }
  return true;
}

/**
 * On mismatch after moving a candidate lock to `trashPath`, drop it if its
 * owner already wrote a released tombstone (#935); otherwise restore its
 * pathname or drop our copy if the path is already reoccupied.
 */
function restoreOrDropMovedLock(trashPath: string, lockPath: string): void {
  if (dropReleasedMovedLock(trashPath)) return;
  try {
    linkSync(trashPath, lockPath);
  } catch (linkError) {
    try {
      rmSync(trashPath, { force: true });
    } catch (unlinkError) {
      fail(
        "io",
        `cannot restore board lock ${lockPath} (${errorMessage(linkError)}); removing moved copy failed: ${errorMessage(unlinkError)}`,
      );
    }
    return;
  }
  try {
    rmSync(trashPath, { force: true });
  } catch (error) {
    fail("io", `cannot remove moved board lock copy ${trashPath}: ${errorMessage(error)}`);
  }
}

const RELEASED_LOCK_GRACE_MS = 50;

/**
 * Reclaim a lock carrying a `released:<pid>:<32hex>` tombstone (#935)
 * after a brief grace window so normal owner close+unlink finishes without
 * contending renameSync storms, while avoiding the 1000ms malformed wait.
 * A future mtime (#1316) takes the same grace in real time: the token is
 * the release proof regardless of timestamp skew.
 */
function reclaimReleasedLockByPath(lockPath: string): boolean {
  const captured = readReleasedLockSnapshot(lockPath);
  if (captured === null) return false;
  const nowMs = Date.now();
  if (captured.mtimeMs <= nowMs) {
    if (nowMs - captured.mtimeMs < RELEASED_LOCK_GRACE_MS) return false;
  } else {
    // #1316: a future mtime (clock skew / NTP step-back) must not wedge
    // writers forever behind the age gate. The tombstone token itself is
    // the release proof; apply the grace in real time instead, then let
    // the identity re-verification below confirm the same tombstone is
    // still the pathname's lock before moving it aside.
    spinBoardLockWait(RELEASED_LOCK_GRACE_MS);
  }
  const trashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  // Re-verify immediately before moving: a reclaimer may have already
  // released this tombstone and a live successor acquired lockPath; never
  // move aside a lock that is no longer the captured tombstone.
  const opened = openReleasedLockSnapshotNoFollow(lockPath);
  if (opened === null) return false;
  try {
    const current = opened.snapshot;
    if (
      current.token !== captured.token ||
      current.dev !== captured.dev ||
      current.ino !== captured.ino
    ) {
      return false;
    }
    try {
      renameSync(lockPath, trashPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      fail("io", `cannot reclaim released board lock ${lockPath}: ${errorMessage(error)}`);
    }
    const moved = readReleasedLockSnapshot(trashPath);
    const matches =
      moved !== null &&
      moved.token === opened.snapshot.token &&
      moved.dev === opened.snapshot.dev &&
      moved.ino === opened.snapshot.ino;
    if (matches) {
      try {
        rmSync(trashPath, { force: true });
      } catch (error) {
        fail("io", `cannot remove reclaimed board lock ${trashPath}: ${errorMessage(error)}`);
      }
      return true;
    }
    restoreOrDropMovedLock(trashPath, lockPath);
    return false;
  } finally {
    closeSyncGuarded(opened.fd);
  }
}

function reclaimReleasedOrMalformedLock(lockPath: string): boolean {
  return reclaimReleasedLockByPath(lockPath) || reclaimMalformedLockByPath(lockPath);
}

/**
 * Inspect an existing board lock path without following symlinks (#936).
 * Returns false on ENOENT (caller should retry openSync), true when the
 * path is a regular file, and fails closed on symlinks or non-regular files.
 */
function isBoardLockPresentRegular(lockPath: string): boolean {
  let stats;
  try {
    stats = lstatSync(lockPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    fail("io", `cannot inspect board lock ${lockPath}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked board lock: ${lockPath}`);
  if (!stats.isFile()) fail("invalid_input", `board lock is not a regular file: ${lockPath}`);
  return true;
}

/**
 * Resolve the checkout/worktree root for `dir` by walking up to the nearest
 * `.git` marker (directory or linked-worktree file), or a bare repo's
 * HEAD/objects/refs markers (#1072/#1073). Using the root keeps git's
 * repository-relative paths intact when the caller passed a project
 * subdirectory, while the explicit `--work-tree=<root>` below still
 * neutralizes repo-local `core.worktree` redirection and spoofed
 * `core.bare=true`.
 */
function checkoutMarkerStateAt(current: string): "root-file" | "root-bare" | "fatal" | "none" {
  try {
    const marker = lstatSync(join(current, ".git"));
    if (marker.isDirectory() || marker.isFile()) return "root-file";
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") return "fatal";
  }
  let bare = false;
  try {
    bare =
      pathExistsLstat(join(current, "HEAD")) &&
      pathExistsLstat(join(current, "objects")) &&
      pathExistsLstat(join(current, "refs"));
  } catch {
    bare = false;
  }
  return bare ? "root-bare" : "none";
}

function checkoutRootForWorktree(dir: string): string {
  const resolved = resolve(dir);
  let current = resolved;
  for (;;) {
    const markerState = checkoutMarkerStateAt(current);
    if (markerState === "fatal") return resolved;
    if (markerState === "root-file" || markerState === "root-bare") return canonicalIfExists(current);
    const parent = dirname(current);
    if (parent === current) return resolved;
    current = parent;
  }
}

/** Run a git command in `dir`'s verified checkout root with its work tree pinned there (#1072/#1073). */
function runGitWithWorktree(
  dir: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>,
): GitRunResult {
  const root = checkoutRootForWorktree(dir);
  return runGit(["-C", root, `--work-tree=${root}`, ...args], undefined, extraEnv);
}

/**
 * Worktree status/snapshot config overrides (#713/#1077/#1246/#1249):
 * repo-local core.fileMode=false, core.symlinks=false and
 * core.ignoreCase=true must not hide WIP from the dirty/land/kill survey
 * or drop executable modes, symlinks, or case-colliding untracked files
 * from share seeding.
 */
const WORKTREE_CONFIG_OVERRIDE_ARGS: readonly string[] = [
  "-c",
  "core.fileMode=true",
  "-c",
  "core.symlinks=true",
  "-c",
  "core.ignoreCase=false",
];

/**
 * Worktree status survey args (#530/#709/#713/#1075/#1077/#1072/#1073/#1246):
 * untracked files forced on, fileMode/symlinks forced true, ignoreCase
 * forced false, submodule ignores overridden, and entire checkout root
 * pinned as work tree.
 */
function worktreeStatusArgs(dir: string, includeIgnored: boolean): string[] {
  const root = checkoutRootForWorktree(dir);
  const args = [
    "-C",
    root,
    `--work-tree=${root}`,
    ...WORKTREE_CONFIG_OVERRIDE_ARGS,
    "status",
    "--porcelain",
    "--untracked-files=all",
  ];
  if (includeIgnored) args.push("--ignored=matching");
  args.push("--ignore-submodules=none");
  return args;
}

/**
 * Real bare-repo check behind isBareRepository (#1073): repo-local
 * core.bare=true must not spoof a bare repository for a real worktree
 * checkout. A genuine bare repo's absolute git dir IS the probed directory,
 * while a checkout's git dir is `.git` (or a linked worktree admin dir)
 * underneath/elsewhere.
 */
function isBareRepositoryVerdict(dir: string, action: string, reportedBare: boolean): boolean {
  if (!reportedBare) return false;
  const gitDirResult = runGit(["-C", dir, "rev-parse", "--absolute-git-dir"]);
  if (!gitOk(gitDirResult)) return failGitIo(action, gitDirResult);
  const gitDirRaw = gitFirstLine(gitDirResult);
  if (gitDirRaw === "") {
    return fail("io", `${action}: git rev-parse --absolute-git-dir returned no path`);
  }
  const canonicalGitDir = canonicalIfExists(gitDirRaw);
  const canonicalDir = canonicalIfExists(dir);
  return canonicalGitDir === canonicalDir;
}

/**
 * Check the tracked index mode against the worktree entry type/bits
 * (#713/#927/#1023): regular modes require a regular file with matching
 * owner-exec bit; mode 120000 requires an actual symlink.
 */
function worktreeModeMatches(
  indexMode: string,
  stats: { mode: number | bigint; isFile(): boolean; isSymbolicLink(): boolean },
): boolean {
  if (indexMode === "100644" || indexMode === "100755") {
    const worktreeExecutable = (Number(stats.mode) & 0o100) !== 0;
    return stats.isFile() && worktreeExecutable === (indexMode === "100755");
  }
  if (indexMode === "120000") return stats.isSymbolicLink();
  return true;
}

interface BranchCloneRefEntry {
  ref: string;
  tipSha: string;
  /** Object identity for tags, used to recognize untouched project tag copies. */
  tagIdentity?: string;
}

function parseLocalRefListing(
  stdout: string,
  memberName: string,
  subject: string,
): BranchCloneRefEntry[] {
  const refs: BranchCloneRefEntry[] = [];
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const fields = line.split("\t");
    const ref = fields[0] ?? "";
    const objectSha = (fields[1] ?? "").toLowerCase();
    const objectType = fields[2] ?? "";
    const peeledSha = (fields[3] ?? "").toLowerCase();
    const peeledType = fields[4] ?? "";
    if (ref === "" || !ref.startsWith("refs/")) {
      return fail(
        "io",
        `${subject} for member ${memberName}: invalid ref name: ${boundedEcho(line)}`,
      );
    }
    let tipSha: string;
    if (objectType === "commit") {
      tipSha = objectSha;
    } else if (objectType === "tag" && peeledType === "commit") {
      tipSha = peeledSha;
    } else {
      continue;
    }
    if (!GIT_SHA_PATTERN.test(tipSha)) {
      return fail(
        "io",
        `${subject} for member ${memberName}: invalid ref sha: ${boundedEcho(line)}`,
      );
    }
    const entry: BranchCloneRefEntry = { ref, tipSha };
    if (ref.startsWith("refs/tags/")) {
      entry.tagIdentity = `${objectSha}\t${objectType}\t${peeledSha}\t${peeledType}`;
    }
    refs.push(entry);
  }
  return refs;
}

/**
 * Object identities of the canonical project's tags (#1248): a branch
 * clone copies project tags into its own refs/tags, so an untouched copy
 * of a project tag is project-owned, not a member extra ref.
 */
function projectTagIdentities(projectDir: string, memberName: string): Map<string, string> {
  const result = runGit([
    "-C",
    projectDir,
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)",
    "refs/tags",
  ]);
  if (!gitOk(result)) {
    return failGitIo(
      `cannot list project tags to compare branch workspace refs for member ${memberName}`,
      result,
    );
  }
  const identities = new Map<string, string>();
  for (const entry of parseLocalRefListing(
    result.stdout,
    memberName,
    "cannot list project tags to compare branch workspace refs",
  )) {
    if (entry.tagIdentity !== undefined) identities.set(entry.ref, entry.tagIdentity);
  }
  return identities;
}

/** Whether `ancestorSha` is an ancestor of (or equal to) `descendantSha` in `repoDir`. */
function shaIsAncestorInRepo(
  repoDir: string,
  ancestorSha: string,
  descendantSha: string,
  action: string,
): boolean {
  if (ancestorSha === descendantSha) return true;
  const result = runGit(["-C", repoDir, "merge-base", "--is-ancestor", ancestorSha, descendantSha]);
  if (result.spawnErrorCode !== undefined || result.signal !== null) {
    return failGitIo(action, result);
  }
  return result.status === 0;
}

/**
 * Peeled commit tips of the canonical project's heads/tags/remotes
 * (#1319): a branch clone's `refs/remotes/origin/*` mirror project
 * branches at clone time, so a remote-tracking tip the project still
 * owns (equal to, or an ancestor of, a project ref tip) is a project
 * copy, not member sole-copy work.
 */
function projectRefEntries(projectDir: string, memberName: string): BranchCloneRefEntry[] {
  const result = runGit([
    "-C",
    projectDir,
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)",
    "refs/heads",
    "refs/tags",
    "refs/remotes",
  ]);
  if (!gitOk(result)) {
    return failGitIo(
      `cannot list project refs to compare branch workspace refs for member ${memberName}`,
      result,
    );
  }
  return parseLocalRefListing(
    result.stdout,
    memberName,
    "cannot list project refs to compare branch workspace refs",
  );
}

function projectRefTipShas(projectDir: string, memberName: string): string[] {
  return [...new Set(projectRefEntries(projectDir, memberName).map((entry) => entry.tipSha))];
}

/** What a shared worktree's HEAD reflog says was done in that worktree. */
interface WorktreeHistory {
  /** Commits created there, as opposed to commits it only visited. */
  created: Set<string>;
  /** Branch names it switched to or from. */
  visitedBranches: Set<string>;
}

const REFLOG_SIMPLE_CREATED = /^(?:commit(?: \([a-z]+\))?|cherry-pick|revert|am): /;
const REFLOG_REBASE_CREATED = /^rebase[^:]*\((?:pick|continue|edit|reword|squash|fixup|finish)\): /;

function isReflogCreatedCommit(subject: string): boolean {
  if (REFLOG_SIMPLE_CREATED.test(subject) || REFLOG_REBASE_CREATED.test(subject)) return true;
  const colon = subject.indexOf(": ");
  return colon >= 6 && subject.startsWith("merge ") && !subject.slice(6, colon).includes(":");
}

function sharedWorktreeHistory(wsDir: string, memberName: string): WorktreeHistory {
  const result = runGit(["-C", wsDir, "log", "-g", "--format=%H%x09%gs", "-n", String(REFLOG_SCAN_LIMIT), "HEAD"]);
  if (!gitOk(result)) {
    return failGitIo(`cannot read the worktree history to refresh workspace for member ${memberName}`, result);
  }
  const history: WorktreeHistory = { created: new Set(), visitedBranches: new Set() };
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const subject = line.slice(tab + 1);
    const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(subject);
    if (moved !== null) {
      history.visitedBranches.add(`refs/heads/${moved[1]}`).add(`refs/heads/${moved[2]}`);
    } else if (isReflogCreatedCommit(subject) && !subject.endsWith(": Fast-forward")) {
      history.created.add(line.slice(0, tab).toLowerCase());
    }
  }
  return history;
}

/**
 * Project refs that can vouch for a commit made in a shared worktree. The
 * worktree's branches live in the project repository, so a second branch the
 * worker made is itself a project ref; it only shows where the work sits, not
 * that anyone took it over. The branch the project has checked out always counts.
 */
function projectTipsOutsideWorktree(
  projectDir: string,
  history: WorktreeHistory,
  memberName: string,
): string[] {
  const head = runGit(["-C", projectDir, "symbolic-ref", "--quiet", "HEAD"]);
  const checkedOut = gitOk(head) ? head.stdout.trim() : "";
  const tips = new Set<string>([
    gitHeadSha(projectDir, `cannot read project HEAD to refresh workspace for member ${memberName}`),
  ]);
  for (const entry of projectRefEntries(projectDir, memberName)) {
    const madeThere =
      entry.ref !== checkedOut &&
      (history.visitedBranches.has(entry.ref) || branchStartedAt(projectDir, entry.ref, history.created, memberName));
    if (!madeThere) tips.add(entry.tipSha);
  }
  return [...tips];
}

/** Whether a branch was created on one of the given commits (`git branch keep` in the worktree). */
function branchStartedAt(
  projectDir: string,
  ref: string,
  commits: ReadonlySet<string>,
  memberName: string,
): boolean {
  if (!ref.startsWith("refs/heads/") || commits.size === 0) return false;
  const oldest = reflogEntryShas(projectDir, ref, memberName).at(-1);
  return oldest !== undefined && commits.has(oldest);
}

function tipContainedInAnyProjectRef(
  projectDir: string,
  tipSha: string,
  projectTips: readonly string[],
  memberName: string,
): boolean {
  if (projectTips.includes(tipSha)) return true;
  for (const projectTip of projectTips) {
    if (
      shaIsAncestorInRepo(
        projectDir,
        tipSha,
        projectTip,
        `cannot check project ref containment for member ${memberName}`,
      )
    ) {
      return true;
    }
  }
  return false;
}

const REFLOG_SCAN_LIMIT = 100;

/**
 * Bounded reflog entry shas for one ref (#1320): newest-first distinct
 * commit shas from `git log -g` (argv arrays only, replace objects are
 * disabled for every core spawn per #1076), capped at
 * {@link REFLOG_SCAN_LIMIT} entries so legitimately abandoned pre-base
 * history cannot wedge the land guard forever. A present ref with no
 * reflog file yields no entries; probe failures fail closed.
 */
function reflogEntryShas(repoDir: string, refSpec: string, memberName: string): string[] {
  const result = runGit([
    "-C",
    repoDir,
    "log",
    "-g",
    "--format=%H",
    "-n",
    String(REFLOG_SCAN_LIMIT),
    refSpec,
  ]);
  if (!gitOk(result)) {
    return failGitIo(
      `cannot list reflog entries for ${boundedEcho(refSpec)} to refresh workspace for member ${memberName}`,
      result,
    );
  }
  const seen = new Set<string>();
  const shas: string[] = [];
  for (const line of result.stdout.split("\n")) {
    const sha = line.trim().toLowerCase();
    if (sha === "") continue;
    if (!GIT_SHA_PATTERN.test(sha)) {
      return fail(
        "io",
        `cannot list reflog entries for ${boundedEcho(refSpec)} to refresh workspace for member ${memberName}: invalid reflog sha: ${boundedEcho(line)}`,
      );
    }
    if (seen.has(sha)) continue;
    seen.add(sha);
    shas.push(sha);
  }
  return shas;
}

/**
 * Commit-ish local refs in an isolated branch clone (#1074/#1248/#1319):
 * the clone's object store is destroyed with the workspace directory, so
 * any member local branch, tag, stash or remote-tracking (`refs/remotes/*`)
 * ref may be the sole copy of member commits. Untouched copies of project
 * tags (same ref and tag object identity in the canonical project) and
 * untouched `origin/*` mirrors of project branches (tip equal to or an
 * ancestor of a canonical project ref tip) are excluded — the project
 * still owns them. Returns ref names and peeled commit tips (non-commit
 * tags skipped); probe failures fail closed.
 */
function cloneRefsWithoutProjectTags(
  entries: readonly BranchCloneRefEntry[],
  projectDir: string,
  memberName: string,
): Array<{ ref: string; tipSha: string }> {
  if (!entries.some((entry) => entry.ref.startsWith("refs/tags/"))) {
    return entries.map((entry) => ({ ref: entry.ref, tipSha: entry.tipSha }));
  }
  const projectTags = projectTagIdentities(projectDir, memberName);
  const refs: Array<{ ref: string; tipSha: string }> = [];
  for (const entry of entries) {
    if (entry.ref.startsWith("refs/tags/") && projectTags.get(entry.ref) === entry.tagIdentity) {
      continue;
    }
    refs.push({ ref: entry.ref, tipSha: entry.tipSha });
  }
  return refs;
}

function filterCloneProjectOwnedRemoteRefs(
  refs: Array<{ ref: string; tipSha: string }>,
  projectDir: string,
  memberName: string,
): Array<{ ref: string; tipSha: string }> {
  // #1319: remote-tracking refs count only when the project no longer owns
  // the tip (sole member commits reachable only via refs/remotes/* must
  // count; untouched origin/* mirrors of project branches must not).
  if (!refs.some((entry) => entry.ref.startsWith("refs/remotes/"))) return refs;
  const projectTips = projectRefTipShas(projectDir, memberName);
  return refs.filter(
    (entry) =>
      !entry.ref.startsWith("refs/remotes/") ||
      !tipContainedInAnyProjectRef(projectDir, entry.tipSha, projectTips, memberName),
  );
}

function appendNestedWorktreeHeadRefs(
  refs: Array<{ ref: string; tipSha: string }>,
  wsDir: string,
  memberName: string,
): void {
  // #1257: nested linked worktrees inside the clone record their HEAD only in
  // `.git/worktrees/<id>/HEAD`; `git worktree list --porcelain` reports those
  // commit tips so sole-copy commits cannot hide from the land/kill guard.
  const worktreeList = runGit(["-C", wsDir, "worktree", "list", "--porcelain"]);
  if (!gitOk(worktreeList)) {
    failGitIo(`cannot list nested worktrees in workspace for member ${memberName}`, worktreeList);
  }
  const seenTips = new Set(refs.map((entry) => entry.tipSha));
  let worktreeIndex = 0;
  for (const line of worktreeList.stdout.split("\n")) {
    if (!line.startsWith("HEAD ")) continue;
    worktreeIndex += 1;
    const sha = line.slice("HEAD ".length).trim().toLowerCase();
    if (/^0+$/.test(sha)) continue;
    if (!GIT_SHA_PATTERN.test(sha)) {
      fail(
        "io",
        `cannot list nested worktrees in workspace for member ${memberName}: invalid HEAD sha: ${boundedEcho(line)}`,
      );
    }
    if (seenTips.has(sha)) continue;
    seenTips.add(sha);
    refs.push({ ref: `worktree-head-${worktreeIndex}`, tipSha: sha });
  }
}

function branchCloneLocalRefs(
  wsDir: string,
  memberName: string,
  projectDir: string,
): Array<{ ref: string; tipSha: string }> {
  const result = runGit([
    "-C",
    wsDir,
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)",
    "refs/heads",
    "refs/tags",
    "refs/stash",
    "refs/remotes",
  ]);
  if (!gitOk(result)) {
    failGitIo(`cannot list local refs in workspace for member ${memberName}`, result);
  }
  const entries = parseLocalRefListing(
    result.stdout,
    memberName,
    "cannot list local refs in workspace",
  );
  const refs = filterCloneProjectOwnedRemoteRefs(
    cloneRefsWithoutProjectTags(entries, projectDir, memberName),
    projectDir,
    memberName,
  );
  appendNestedWorktreeHeadRefs(refs, wsDir, memberName);
  return refs;
}

/**
 * Rev-list count ranges for `baseHead..HEAD` plus, for isolated branch
 * clones, every member local branch/tag/stash ref so sole-copy commits on
 * another local ref are not counted as zero (#1074/#1248).
 */
function workspaceAheadRanges(
  wsDir: string,
  baseHead: string,
  memberName: string,
  includeLocalRefs: boolean,
  projectDir: string,
): string[] {
  const ranges = [`${baseHead}..HEAD`];
  if (includeLocalRefs) {
    for (const localRef of branchCloneLocalRefs(wsDir, memberName, projectDir)) {
      ranges.push(`${baseHead}..${localRef.tipSha}`);
    }
  }
  return ranges;
}

/**
 * Auto-land containment guard (#1074): when `landed` already holds for HEAD
 * and the member branch tip, every extra local-ref tip in an isolated branch
 * clone must also be contained in project HEAD.
 */
function branchExtraRefsContainedInProject(
  dir: string,
  landed: boolean,
  extraBranchRefs: ReadonlyArray<{ ref: string; tipSha: string }>,
  memberName: string,
  options?: WorkspaceOptions,
): boolean {
  if (!landed) return false;
  for (const extraRef of extraBranchRefs) {
    if (!shaContainedInProject(dir, extraRef.tipSha, memberName, options)) return false;
  }
  return true;
}

/**
 * #1112: agy 1.6.4 `board.CheckChannelMentions` refuses text-addressed
 * `@#main` (that is `@all`) and unknown/archived `@#channel` targets before
 * the post lands. Checked under the board lock against the current registry
 * so a concurrent create/archive is honoured and nothing is written on
 * refusal. Reserved `@#all`/`@#here` are filtered at collection; `main` is
 * kept so it fails closed here.
 */
function assertAddressedBoardChannels(registry: MembersFile, channels: readonly string[]): void {
  for (const channel of channels) {
    if (channel === "main") {
      fail("invalid_board_message", "@#main is everyone; write @all");
    }
    const record = registry.channels.find((entry) => entry.name === channel);
    if (record === undefined) {
      fail("invalid_board_message", `@#${channel} addressed nobody (unknown channel)`);
    }
    if (record.archived) {
      fail("invalid_board_message", `@#${channel} addressed nobody (archived channel)`);
    }
  }
}

function isShardMemberFor(mention: string, memberName: string): boolean {
  return memberName.startsWith(`${mention}-`);
}

/** Whether a post's mentions address this member: by name, by the name of its shard group, or `@all`. */
export function mentionsMember(mentions: readonly string[], memberName: string): boolean {
  return mentions.some((mention) => mention === "all" || mention === memberName || isShardMemberFor(mention, memberName));
}

/**
 * #1113: agy 1.6.4 `board.CheckMemberMentions` refuses directly addressed
 * unknown, inactive, or killed member names before the post lands. Mentions
 * are checked against the current registry under the board lock; `@all` is
 * the universal address and sharded `name-N` members accept their `@name`
 * prefix, matching wake semantics. Inactive covers stopped/error states.
 */
function assertAddressedBoardMentions(
  registry: MembersFile,
  mentions: readonly string[],
  allowInactiveMentions: readonly string[] = [],
): void {
  const membersFor = (mention: string): MemberRecord[] =>
    registry.members.filter((member) => member.name === mention || isShardMemberFor(mention, member.name));
  // System board authors (coordinator/monitor) may be absent from legacy
  // records (#370) or shells; keep them addressable when no record exists,
  // while a present killed/inactive record still refuses below.
  const unknown = mentions.filter(
    (mention) => mention !== "all" && !SYSTEM_BOARD_AUTHORS.has(mention) && membersFor(mention).length === 0,
  );
  if (unknown.length > 0) {
    // All at once: one refusal per name makes an agent send a long report again for each.
    fail(
      "invalid_board_message",
      `@${unknown.join(", @")} addressed nobody (unknown member); name a swarm member or @all (wrap placeholders in backticks to quote them)`,
    );
  }
  for (const mention of mentions) {
    if (mention === "all") continue;
    const matching = membersFor(mention);
    if (matching.length === 0) continue;
    const active = matching.some(
      (member) => member.state !== "killed" && member.state !== "stopped" && member.state !== "error",
    );
    if (active) continue;
    if (
      allowInactiveMentions.includes(mention) &&
      matching.every((member) => member.state === "stopped")
    ) {
      continue;
    }
    const reason = matching.some((member) => member.state === "killed") ? "killed" : "inactive";
    fail(
      "invalid_board_message",
      `@${mention} addressed nobody (${reason} member); name a swarm member or @all (wrap placeholders in backticks to quote them)`,
    );
  }
}

/**
 * #1111: project-wide serialization for cross-run session binding. The
 * per-run board lock cannot serialize a check that scans sibling runs of the
 * same project, so binding entry points take this lock (under the canonical
 * write-key project store, shared across legacy/current generations) outside
 * the target run's registry lock. The dot-prefixed name is not a valid runId,
 * so listRunsDetailed and orphan sweeps ignore the lock path.
 */
function withProjectSessionBindingLock<T>(projectDir: string, options: StoreOptions | undefined, operation: () => T): T {
  // One shared Git deadline covers lock-key derivation (projectStoreKeys
  // probes Git) and the binding operation it serializes.
  return withGitDeadline(() => {
    const base = canonicalIfExists(xdgDataHome(options));
    const projectStore = join(base, "opencode", "teamwork", projectStoreKeys(projectDir)[0] ?? fail("io", "cannot derive project store key for the session-binding lock"));
    ensureDirectoryWithin(base, projectStore);
    const lockPath = join(projectStore, ".session-binding.lock");
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const lock = acquireBoardLock(lockPath, noFollow);
    try {
      assertBoardLockOwned(lock, lockPath);
      return operation();
    } finally {
      releaseBoardLock(lock, lockPath);
    }
  });
}

/** #1143: own-property goal read/validation for repairRun. */
function ownRepairGoal(input: RunRepairInput): string | undefined {
  const goal = ownField(input, "goal");
  if (goal === undefined) return undefined;
  if (typeof goal !== "string") fail("invalid_input", "goal must be a string when provided");
  validateGoalOption({ goal });
  return goal;
}

/** #1143: own-property createdAt read/validation for repairRun. */
function ownRepairCreatedAt(input: RunRepairInput): string {
  const createdAtRaw = ownField(input, "createdAt");
  if (
    createdAtRaw !== undefined &&
    typeof createdAtRaw !== "string" &&
    !(createdAtRaw instanceof Date)
  ) {
    fail("invalid_input", "now must be a Date or non-empty string");
  }
  return createdAtRaw === undefined ? resolveCreatedAt() : resolveCreatedAt({ now: createdAtRaw });
}

/** #1175: legacy pre-#974 padded depth keys also match trimmed lookups. */
function aliasLegacyTrimmedWorkflowDepthKeys(
  depths: Record<string, number>,
): Record<string, number> {
  let aliased: Record<string, number> | null = null;
  for (const [sessionID, depth] of Object.entries(depths)) {
    const trimmed = sessionID.trim();
    if (trimmed === "" || trimmed === sessionID || Object.hasOwn(depths, trimmed)) continue;
    aliased ??= Object.assign(Object.create(null) as object, depths) as Record<string, number>;
    const existing = aliased[trimmed];
    aliased[trimmed] = existing === undefined ? depth : Math.max(existing, depth);
  }
  return aliased ?? depths;
}

/** #1272: createRun options are read only through own properties. */
function ownCreateRunField(
  options: CreateRunOptions | undefined,
  key: keyof CreateRunOptions,
): unknown {
  if (typeof options !== "object" || options === null) return undefined;
  return ownField(options, key);
}

/** #1161: true when `ancestor` is `descendant` or one of its ancestors. */
function isSameOrAncestorPath(ancestor: string, descendant: string): boolean {
  const rel = relative(ancestor, descendant);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** #1114: run the post-link callback, cleaning the temp on failure. */
function runAfterLinkCallback(afterLink: () => void, tmpPath: string): void {
  try {
    afterLink();
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      failPublished(
        "io",
        `${errorMessage(error)}; cleanup of published temp ${tmpPath} failed: ${errorMessage(cleanupError)}`,
      );
    }
    if (error instanceof RunError) throw new RunError(error.code, error.message, true);
    throw new RunError("io", errorMessage(error), true);
  }
}

/** #1114: remove the verified marker after the run.json link, before fsync. */
function removePublishMarkerAndOwn(
  runDir: string,
  markerToken: string | null,
  ownership: CreateDirOwnership | null,
): void {
  if (markerToken === null || !removeOwnedMarkerIfToken(runDir, markerToken)) {
    failPublished("io", `cannot remove create-owner marker during creation of ${runDir}: marker not confirmed as ours`);
  }
  if (ownership !== null) ownership.markerRemoved = true;
}

/** #1117: member-workspace paths/refs use the run-record path cap. */
function requireRunRecordPathString(raw: unknown, what: string): string {
  const failure = runRecordPathStringFailure(raw, what);
  if (failure !== null) return failInvalidMember(failure);
  return raw as string;
}

/** #1122: compound repairRun git probes share the single #432 deadline. */
export function repairRun(
  runDir: string,
  input: RunRepairInput,
  options?: StoreOptions,
): RunRepairResult {
  return withGitDeadline(() => repairRunInner(runDir, input, options));
}

/** #1272: store options are read only through own properties. */
function ownStoreOption(
  options: StoreOptions | undefined,
  key: keyof StoreOptions,
): unknown {
  if (typeof options !== "object" || options === null) return undefined;
  return ownField(options, key);
}

/**
 * #1185: resolve trailing-hyphen-normalized mentions back to the unique
 * registered trailing-hyphen member name (e.g. `alice` -> `alice-`) before
 * the #1113 addressed-mention check and persistence. Exact names always win;
 * ambiguous/missing candidates stay unchanged so fail-closed checks apply.
 */
function resolveRegistryTrailingHyphenMentions(registry: MembersFile, mentions: string[]): void {
  for (let i = 0; i < mentions.length; i += 1) {
    const mention = mentions[i];
    if (mention === undefined) continue;
    if (registry.members.some((member) => member.name === mention)) continue;
    const matches = registry.members.filter(
      (member) => member.name !== mention && trimHyphensEnd(member.name) === mention,
    );
    const only = matches[0];
    if (matches.length === 1 && only !== undefined) mentions[i] = only.name;
  }
}

/** `@scope/name` in the text is a package, not somebody, unless it is a member, stands alone elsewhere, or was addressed explicitly. */
function dropPackageScopes(registry: MembersFile, { text, mentions, explicitMentions }: ValidatedBoardInput): void {
  const alone = mentionsFromText(text.replace(/@([\w-]+)\/(?=\w)/g, " "));
  const people = mentions.filter(
    (name, index) =>
      index < explicitMentions ||
      alone.includes(name) ||
      SYSTEM_BOARD_AUTHORS.has(name) ||
      registry.members.some((member) => member.name === name || isShardMemberFor(name, member.name)) ||
      !text.toLowerCase().includes(`@${name}/`),
  );
  mentions.splice(0, mentions.length, ...people);
}

/**
 * In a /teamwork run the person's conversation is on the board as
 * `coordinator`, while the team and every panel call it the Sentinel.
 */
function isSentinelName(runDir: string, registry: MembersFile, name: string): boolean {
  return (
    (name === "sentinel" || name === "sentinel-1") &&
    !registry.members.some((member) => member.name === name) &&
    pathExistsLstat(join(runDir, "teamwork", "request.json"))
  );
}

function resolveSentinelMentions(runDir: string, registry: MembersFile, mentions: string[]): void {
  const resolved = mentions.map((name) => (isSentinelName(runDir, registry, name) ? "coordinator" : name));
  mentions.splice(0, mentions.length, ...new Set(resolved));
}

/** The name under which a member posts: its own, or the board's name for the Sentinel. */
export function boardAuthorName(runDir: string, name: string): string {
  return isSentinelName(runDir, loadMembers(runDir), name) ? "coordinator" : name;
}

// ---------------------------------------------------------------------------
// R3 P3 core-git helpers (appended at EOF to keep doc-cited line anchors stable)
// ---------------------------------------------------------------------------

/** Exact exclude entry presence, preserving leading whitespace (#1259/#1083). */
function isWorkspaceExcludeLinePresent(content: string): boolean {
  for (const rawLine of content.split("\n")) {
    let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let end = line.length;
    while (end > 0 && line[end - 1] === " ") {
      let backslashes = 0;
      for (let index = end - 2; index >= 0 && line[index] === "\\"; index -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 === 1) break;
      end -= 1;
    }
    line = line.slice(0, end);
    if (line === WORKSPACE_EXCLUDE_LINE) return true;
  }
  return false;
}

/** Hash a worktree entry for skip-worktree/assume-unchanged comparison (#1253). */
function hashWorktreeEntryForCompare(
  cwd: string,
  path: string,
  indexMode: string,
  stats: ReturnType<typeof lstatSync> | null,
): GitRunResult {
  if (indexMode === "120000" && stats?.isSymbolicLink() === true) {
    let target: Buffer;
    try {
      target = readlinkSync(join(cwd, path), { encoding: "buffer" });
    } catch (error) {
      return { status: null, stdout: "", stderr: "", signal: null, spawnErrorCode: errorCode(error) ?? "EIO" };
    }
    return runGit(["-C", cwd, "hash-object", "--stdin"], undefined, undefined, target);
  }
  return runGit(["-C", cwd, "hash-object", "--", path]);
}

function locateProjectIndexPath(root: string, memberName: string): string {
  const result = runGit(["-C", root, "rev-parse", "--git-path", "index"]);
  if (!gitOk(result)) {
    failGitIo(`cannot locate project index to snapshot working tree for member ${memberName}`, result);
  }
  const raw = gitFirstLine(result);
  if (raw === "") {
    fail("io", `cannot locate project index to snapshot working tree for member ${memberName}: empty path`);
  }
  return isAbsolute(raw) ? raw : resolve(root, raw);
}

function openProjectIndexSource(realIndex: string, memberName: string): number | null {
  try {
    return openSync(realIndex, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") {
      fail("io", `project index is not a regular file for member ${memberName}: ${boundedEcho(realIndex)}`);
    }
    fail("io", `cannot open project index for member ${memberName}: ${errorMessage(error)}`);
  }
}

function copyFdContents(srcFd: number, dstFd: number): void {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const bytes = readSync(srcFd, buffer, 0, buffer.length, null);
    if (bytes <= 0) break;
    writeAllSync(dstFd, buffer.subarray(0, bytes));
  }
}

/** Copy the project's real index into the seed temp index (#1262). */
function copyProjectIndexForSeed(
  canonicalProject: string,
  seedIndexPath: string,
  memberName: string,
): void {
  const root = checkoutRootForWorktree(canonicalProject);
  const realIndex = locateProjectIndexPath(root, memberName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    const opened = openProjectIndexSource(realIndex, memberName);
    if (opened === null) return;
    srcFd = opened;
    const srcStats = fstatSync(srcFd);
    if (!srcStats.isFile()) {
      fail("io", `project index is not a regular file for member ${memberName}: ${boundedEcho(realIndex)}`);
    }
    dstFd = openSync(
      seedIndexPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      FILE_MODE,
    );
    copyFdContents(srcFd, dstFd);
  } catch (error) {
    if (error instanceof RunError) throw error;
    fail(
      "io",
      `cannot copy project index to snapshot working tree for member ${memberName}: ${errorMessage(error)}`,
    );
  } finally {
    if (srcFd !== undefined) closeSyncGuarded(srcFd);
    if (dstFd !== undefined) closeSyncGuarded(dstFd);
  }
}

/** lstat-based marker kind without following symlinks (#1256). */
function lstatGitMarkerKind(path: string): "none" | "directory" | "file" | "other" {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "none";
    return fail("io", `cannot inspect repository marker ${boundedEcho(path)}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) return "other";
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  return "other";
}

/** Read a `gitdir: <path>` pointer file without following symlinks (#1256). */
function readGitdirPointer(filePath: string): string | null {
  if (lstatGitMarkerKind(filePath) !== "file") return null;
  let content: string;
  try {
    content = readTextNoFollow(filePath);
  } catch {
    return null;
  }
  const line = (content.split("\n")[0] ?? "").replace(/\r$/, "");
  if (!line.startsWith("gitdir: ")) return null;
  const target = line.slice("gitdir: ".length).trim();
  return target === "" ? null : target;
}

/** Admin worktree `gitdir` back-pointer file: raw absolute worktree `.git` path. */
function readWorktreeBackPointer(filePath: string): string | null {
  if (lstatGitMarkerKind(filePath) !== "file") return null;
  let content: string;
  try {
    content = readTextNoFollow(filePath);
  } catch {
    return null;
  }
  const line = (content.split("\n")[0] ?? "").replace(/\r$/, "").trim();
  return line === "" ? null : line;
}

function canonicalResolvedPath(base: string, target: string): string | null {
  const raw = isAbsolute(target) ? target : resolve(base, target);
  try {
    return canonicalIfExists(raw);
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

function probeAbsoluteGitDir(listed: string, action: string): string | null {
  const result = runGit(["-C", listed, "rev-parse", "--absolute-git-dir"]);
  if (result.spawnErrorCode !== undefined || result.signal !== null) return failGitIo(action, result);
  if (!gitOk(result)) return null;
  const raw = gitFirstLine(result);
  if (raw === "") return null;
  return canonicalResolvedPath(listed, raw);
}

function verifyMainWorktreeRoot(listed: string, projectCommonDir: string): boolean {
  const markerPath = join(listed, ".git");
  if (lstatGitMarkerKind(markerPath) !== "directory") return false;
  return canonicalResolvedPath(listed, markerPath) === projectCommonDir;
}

function verifyLinkedWorktreeWithGitDir(
  listed: string,
  gitDir: string,
  projectCommonDir: string,
): boolean {
  const worktreesDir = join(projectCommonDir, "worktrees");
  if (dirname(gitDir) !== worktreesDir) return false;
  if (lstatGitMarkerKind(worktreesDir) !== "directory") return false;
  if (lstatGitMarkerKind(gitDir) !== "directory") return false;
  const markerPath = join(listed, ".git");
  if (lstatGitMarkerKind(markerPath) !== "file") return false;
  const markerTarget = readGitdirPointer(markerPath);
  if (markerTarget === null || canonicalResolvedPath(listed, markerTarget) !== gitDir) return false;
  const backPointerPath = join(gitDir, "gitdir");
  if (lstatGitMarkerKind(backPointerPath) !== "file") return false;
  const backTarget = readWorktreeBackPointer(backPointerPath);
  if (backTarget === null) return false;
  return canonicalResolvedPath(gitDir, backTarget) === canonicalResolvedPath(listed, markerPath);
}

function verifyRegisteredLinkedWorktreeRoot(
  listed: string,
  projectCommonDir: string,
  action: string,
): boolean {
  const gitDir = probeAbsoluteGitDir(listed, action);
  if (gitDir === null || gitDir === projectCommonDir) return false;
  return verifyLinkedWorktreeWithGitDir(listed, gitDir, projectCommonDir);
}

function verifyProjectWorktreeRoot(
  listed: string,
  projectCommonDir: string,
  action: string,
): boolean {
  const gitDir = probeAbsoluteGitDir(listed, action);
  if (gitDir === null) return false;
  if (gitDir === projectCommonDir) return verifyMainWorktreeRoot(listed, projectCommonDir);
  return verifyLinkedWorktreeWithGitDir(listed, gitDir, projectCommonDir);
}

function verifyListedProjectWorktreeRoot(
  listed: string,
  projectCommonDir: string,
  action: string,
): boolean {
  const top = runGit(["-C", listed, "rev-parse", "--show-toplevel"]);
  if (top.spawnErrorCode !== undefined || top.signal !== null) return failGitIo(action, top);
  if (!gitOk(top)) return false;
  const topRaw = gitFirstLine(top);
  if (topRaw === "") return false;
  const canonicalTop = canonicalResolvedPath(listed, topRaw);
  if (canonicalTop === null || canonicalTop !== listed) return false;
  const listedCommonDir = gitCommonDirFor(listed);
  if (listedCommonDir === null || listedCommonDir !== projectCommonDir) return false;
  return verifyProjectWorktreeRoot(listed, projectCommonDir, action);
}

/** Whether `candidate` is the run project or a verified repository root/subdir (#1254/#1256). */
function allowedWorkspaceProjectRoot(
  candidate: string,
  canonicalRunProject: string,
  memberName: string,
): boolean {
  if (candidate === canonicalRunProject) return true;
  const projectCommonDir = gitCommonDirFor(canonicalRunProject);
  const candidateCommonDir = gitCommonDirFor(candidate);
  if (candidateCommonDir !== projectCommonDir) return false;
  const allowedRoots = repositoryWorktreeRoots(canonicalRunProject, memberName);
  if (!allowedRoots.some((root) => isAtOrUnderDir(candidate, root))) return false;
  if (projectCommonDir === null) return true;
  const top = runGit(["-C", candidate, "rev-parse", "--show-toplevel"]);
  if (top.spawnErrorCode !== undefined || top.signal !== null) {
    return failGitIo(`cannot verify workspace project root for member ${memberName}`, top);
  }
  if (!gitOk(top)) return false;
  const topRaw = gitFirstLine(top);
  if (topRaw === "") return false;
  const canonicalTop = canonicalResolvedPath(candidate, topRaw);
  return canonicalTop !== null && allowedRoots.includes(canonicalTop);
}

function workspaceCloneIsClean(wsDir: string, memberName: string): boolean {
  const status = runGit(worktreeStatusArgs(wsDir, false));
  if (status.spawnErrorCode !== undefined || status.signal !== null) {
    failGitIo(`cannot survey existing workspace path for member ${memberName}`, status);
  }
  return gitOk(status) && status.stdout.trim() === "";
}

function workspaceCloneRefShas(wsDir: string, memberName: string): string[] | null {
  const refs = runGit(["-C", wsDir, "for-each-ref", "--format=%(objectname)"]);
  if (refs.spawnErrorCode !== undefined || refs.signal !== null) {
    failGitIo(`cannot list refs in existing workspace path for member ${memberName}`, refs);
  }
  if (!gitOk(refs)) return null;
  const objectShas: string[] = [];
  for (const line of refs.stdout.split("\n")) {
    const sha = line.trim().toLowerCase();
    if (sha === "") continue;
    if (!GIT_SHA_PATTERN.test(sha)) return null;
    objectShas.push(sha);
  }
  return objectShas;
}

function appendExistingWorkspaceCloneHead(
  wsDir: string,
  memberName: string,
  objectShas: string[],
): void {
  const head = runGit(["-C", wsDir, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.spawnErrorCode !== undefined || head.signal !== null) {
    failGitIo(`cannot read existing workspace HEAD for member ${memberName}`, head);
  }
  if (gitOk(head)) {
    const sha = gitFirstLine(head).toLowerCase();
    if (GIT_SHA_PATTERN.test(sha)) objectShas.push(sha);
  }
}

function projectHeadReachable(canonicalProject: string, memberName: string): boolean {
  const projectHead = runGit(["-C", canonicalProject, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (projectHead.spawnErrorCode !== undefined || projectHead.signal !== null) {
    failGitIo(`cannot read project HEAD to verify workspace clone for member ${memberName}`, projectHead);
  }
  return gitOk(projectHead);
}

/** #1255: an unrelated repo with the project as origin URL still lacks project objects. */
function branchCloneObjectsContainedInProject(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): boolean {
  if (!workspaceCloneIsClean(wsDir, memberName)) return false;
  const objectShas = workspaceCloneRefShas(wsDir, memberName);
  if (objectShas === null) return false;
  appendExistingWorkspaceCloneHead(wsDir, memberName, objectShas);
  const projectHeadOk = projectHeadReachable(canonicalProject, memberName);
  if (projectHeadOk && objectShas.length === 0) return false;
  if (objectShas.length === 0) return true;
  const uniqueShas = [...new Set(objectShas)];
  const check = runGit(
    ["-C", canonicalProject, "cat-file", "--batch-check"],
    undefined,
    undefined,
    `${uniqueShas.join("\n")}\n`,
  );
  if (check.spawnErrorCode !== undefined || check.signal !== null) {
    failGitIo(`cannot verify workspace clone objects for member ${memberName}`, check);
  }
  if (!gitOk(check)) return false;
  const lines = check.stdout.split("\n").filter((line) => line !== "");
  if (lines.length !== uniqueShas.length) return false;
  return lines.every((line) => !line.endsWith(" missing"));
}

const DIR_COPY_MARKER = ".jetski-dircopy";
const DIR_COPY_MAX_ENTRIES = 100_000;
const DIR_COPY_MAX_BYTES = 4 * 1024 * 1024 * 1024;

interface DirCopyStats {
  entries: number;
  bytes: number;
}

function scanDirCopyLimits(dir: string, top: boolean): DirCopyStats {
  let entries = 0;
  let bytes = 0;
  const names = readdirSync(dir);
  for (const name of names) {
    if (top && (name === ".teamwork-workspaces" || name === DIR_COPY_MARKER)) continue;
    entries += 1;
    const entryPath = join(dir, name);
    let stats;
    try {
      stats = lstatSync(entryPath);
    } catch (error) {
      return fail("io", `cannot inspect workspace entry ${boundedEcho(entryPath)}: ${errorMessage(error)}`);
    }
    if (stats.isSymbolicLink()) {
      bytes += Buffer.byteLength(readlinkSync(entryPath));
    } else if (stats.isDirectory()) {
      const nested = scanDirCopyLimits(entryPath, false);
      entries += nested.entries;
      bytes += nested.bytes;
    } else if (stats.isFile()) {
      bytes += stats.size;
    }
    if (entries > DIR_COPY_MAX_ENTRIES || bytes > DIR_COPY_MAX_BYTES) break;
  }
  return { entries, bytes };
}

function copyDirectoryChildren(sourcePath: string, destPath: string): void {
  for (const name of readdirSync(sourcePath)) {
    copyDirEntryNoFollow(join(sourcePath, name), join(destPath, name));
  }
}

function copyOpenFailureEntry(sourcePath: string, destPath: string, error: unknown): void {
  const code = errorCode(error);
  if (code === "ELOOP") {
    symlinkSync(readlinkSync(sourcePath), destPath);
    return;
  }
  if (code === "EISDIR") {
    mkdirSync(destPath, { mode: 0o755 });
    copyDirectoryChildren(sourcePath, destPath);
    return;
  }
  fail("io", `cannot inspect workspace entry ${boundedEcho(sourcePath)}: ${errorMessage(error)}`);
}

function copyOpenedFileEntry(sourceFd: number, destPath: string, mode: number): void {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const out = openSync(
    destPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
    mode,
  );
  try {
    fchmodSync(out, mode);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytes = readSync(sourceFd, buffer, 0, buffer.length, null);
      if (bytes <= 0) break;
      writeAllSync(out, buffer.subarray(0, bytes));
    }
  } finally {
    closeSyncGuarded(out);
  }
}

function copyDirEntryNoFollow(sourcePath: string, destPath: string): void {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    try {
      fd = openSync(sourcePath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
    } catch (error) {
      copyOpenFailureEntry(sourcePath, destPath, error);
      return;
    }
    const fstats = fstatSync(fd);
    if (fstats.isDirectory()) {
      closeSyncGuarded(fd);
      fd = undefined;
      mkdirSync(destPath, { mode: fstats.mode & 0o777 });
      chmodSync(destPath, fstats.mode & 0o777);
      copyDirectoryChildren(sourcePath, destPath);
      return;
    }
    if (!fstats.isFile()) return;
    copyOpenedFileEntry(fd, destPath, fstats.mode & 0o777);
  } catch (error) {
    if (error instanceof RunError) throw error;
    fail("io", `cannot copy workspace entry ${boundedEcho(sourcePath)}: ${errorMessage(error)}`);
  } finally {
    if (fd !== undefined) closeSyncGuarded(fd);
  }
}

function createNonGitBranchCopy(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): void {
  try {
    const limits = scanDirCopyLimits(canonicalProject, true);
    if (limits.entries > DIR_COPY_MAX_ENTRIES || limits.bytes > DIR_COPY_MAX_BYTES) {
      fail(
        "invalid_input",
        `workspace ${boundedEcho(canonicalProject)} is too large to branch by copying (${limits.entries} entries, ${limits.bytes} bytes; limits ${DIR_COPY_MAX_ENTRIES} entries, ${DIR_COPY_MAX_BYTES} bytes); put it under version control to branch it`,
      );
    }
    mkdirSync(wsDir, { mode: DIR_MODE });
    for (const name of readdirSync(canonicalProject)) {
      if (name === ".teamwork-workspaces" || name === DIR_COPY_MARKER) continue;
      copyDirEntryNoFollow(join(canonicalProject, name), join(wsDir, name));
    }
    const markerFd = openSync(
      join(wsDir, DIR_COPY_MARKER),
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      FILE_MODE,
    );
    closeSyncGuarded(markerFd);
  } catch (error) {
    if (error instanceof RunError) throw error;
    return fail("io", `cannot copy workspace for member ${memberName}: ${errorMessage(error)}`);
  }
  chmodDirBestEffort(wsDir);
}

interface ComparedDirEntry {
  kind: "symlink" | "directory" | "file" | "other" | "error";
  fd?: number;
  size?: number;
  mode?: number;
  target?: string;
}

/** Open a directory entry without following symlinks; fstat classifies the opened fd. */
function openComparedDirEntry(path: string): ComparedDirEntry {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") {
      try {
        return { kind: "symlink", target: readlinkSync(path) };
      } catch {
        return { kind: "error" };
      }
    }
    if (code === "EISDIR") return { kind: "directory" };
    return { kind: "error" };
  }
  try {
    const stats = fstatSync(fd);
    if (stats.isDirectory()) {
      closeSyncGuarded(fd);
      return { kind: "directory", mode: stats.mode & 0o777 };
    }
    if (stats.isFile()) return { kind: "file", fd, size: stats.size, mode: stats.mode & 0o777 };
    closeSyncGuarded(fd);
    return { kind: "other" };
  } catch {
    if (fd !== undefined) closeSyncGuarded(fd);
    return { kind: "error" };
  }
}

function comparedFileContentsDiffer(sourceFd: number, copyFd: number): boolean {
  const sourceBuffer = Buffer.allocUnsafe(64 * 1024);
  const copyBuffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const sourceBytes = readSync(sourceFd, sourceBuffer, 0, sourceBuffer.length, null);
    const copyBytes = readSync(copyFd, copyBuffer, 0, copyBuffer.length, null);
    if (sourceBytes !== copyBytes) return true;
    if (sourceBytes <= 0) return false;
    if (!sourceBuffer.subarray(0, sourceBytes).equals(copyBuffer.subarray(0, copyBytes))) return true;
  }
}

function comparedDirEntryPairDiffers(sourcePath: string, copyPath: string): boolean {
  const sourceEntry = openComparedDirEntry(sourcePath);
  const copyEntry = openComparedDirEntry(copyPath);
  try {
    if (sourceEntry.kind === "error" || copyEntry.kind === "error") return true;
    if (sourceEntry.kind !== copyEntry.kind) return true;
    if (sourceEntry.kind === "symlink") return sourceEntry.target !== copyEntry.target;
    if (sourceEntry.kind === "directory") {
      if (sourceEntry.mode !== copyEntry.mode) return true;
      return compareDirContents(sourcePath, copyPath, false);
    }
    if (sourceEntry.kind !== "file") return false;
    if (sourceEntry.mode !== copyEntry.mode || sourceEntry.size !== copyEntry.size) return true;
    if (sourceEntry.fd === undefined || copyEntry.fd === undefined) return true;
    return comparedFileContentsDiffer(sourceEntry.fd, copyEntry.fd);
  } catch {
    return true;
  } finally {
    if (sourceEntry.fd !== undefined) closeSyncGuarded(sourceEntry.fd);
    if (copyEntry.fd !== undefined) closeSyncGuarded(copyEntry.fd);
  }
}

function compareDirContents(sourceDir: string, copyDir: string, top: boolean): boolean {
  const sourceNames = readdirSync(sourceDir)
    .filter((name) => !(top && (name === ".teamwork-workspaces" || name === DIR_COPY_MARKER)))
    .sort();
  const copyNames = readdirSync(copyDir)
    .filter((name) => !(top && name === DIR_COPY_MARKER))
    .sort();
  if (sourceNames.length !== copyNames.length) return true;
  for (let index = 0; index < sourceNames.length; index += 1) {
    const sourceName = sourceNames[index] as string;
    if (sourceName !== copyNames[index]) return true;
    if (
      comparedDirEntryPairDiffers(
        join(sourceDir, sourceName),
        join(copyDir, copyNames[index] as string),
      )
    ) {
      return true;
    }
  }
  return false;
}

function nonGitBranchCopyDirty(canonicalProject: string, wsDir: string): boolean {
  try {
    return compareDirContents(canonicalProject, wsDir, true);
  } catch (error) {
    return fail("io", `cannot survey non-git workspace for dirty state: ${errorMessage(error)}`);
  }
}

function refreshNonGitBranchCopyWorkspace(
  dir: string,
  member: MemberRecord,
  sourceRoot: string,
  wsDir: string,
  options?: WorkspaceOptions,
): MemberWorkspace {
  const dirty = nonGitBranchCopyDirty(sourceRoot, wsDir);
  const surveyed: MemberWorkspace = { ...member.workspace, commitsAhead: 0, dirty };
  if (dirty) surveyed.landed = false;
  if (member.state === "killed") return surveyed;
  const updated = updateMember(dir, member.name, { workspace: surveyed }, options);
  return { ...updated.workspace };
}

function createNonGitBranchWorkspaceRecord(input: {
  dir: string;
  memberName: string;
  mode: WorkspaceMode;
  wsDir: string;
  canonicalProject: string;
  wsRootParent: string;
  existedBefore: boolean;
  options: WorkspaceOptions | undefined;
}): MemberWorkspace {
  const { dir, memberName, mode, wsDir, canonicalProject, wsRootParent, existedBefore, options } = input;
  if (existedBefore) {
    return fail(
      "invalid_input",
      `workspace path already exists for member ${memberName}: ${boundedEcho(wsDir)}`,
    );
  }
  try {
    createNonGitBranchCopy(canonicalProject, wsDir, memberName);
    const updated = updateMember(
      dir,
      memberName,
      {
        workspace: {
          mode,
          path: wsDir,
          dirtyAtAdd: false,
          dirty: false,
          commitsAhead: 0,
          landed: false,
          rootDir: canonicalProject,
        },
      },
      options,
    );
    return { ...updated.workspace };
  } catch (error) {
    if (error instanceof RunError && error.published) throw error;
    cleanupPartialWorkspace(canonicalProject, wsDir, wsRootParent, memberName, mode, existedBefore, null);
    throw error;
  }
}

/**
 * #1255 adoption leg: a genuine clone may hold dirty WIP or workspace-only
 * commits, so adoption checks shared project ancestry (root commits exist in
 * the project) instead of the stricter clean/object-containment deletion
 * guard used by pathless removal.
 */
function branchCloneRootInProject(
  canonicalProject: string,
  wsDir: string,
  memberName: string,
): boolean {
  const head = runGit(["-C", wsDir, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.spawnErrorCode !== undefined || head.signal !== null) {
    return failGitIo(`cannot read existing workspace HEAD for member ${memberName}`, head);
  }
  if (!gitOk(head)) return true;
  const roots = runGit(["-C", wsDir, "rev-list", "--max-parents=0", "--max-count=64", "HEAD"]);
  if (roots.spawnErrorCode !== undefined || roots.signal !== null) {
    return failGitIo(`cannot read existing workspace roots for member ${memberName}`, roots);
  }
  if (!gitOk(roots)) return false;
  const shas = roots.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (shas.length === 0) return true;
  if (!shas.every((sha) => GIT_SHA_PATTERN.test(sha))) return false;
  const check = runGit(
    ["-C", canonicalProject, "cat-file", "--batch-check"],
    undefined,
    undefined,
    `${shas.join("\n")}\n`,
  );
  if (check.spawnErrorCode !== undefined || check.signal !== null) {
    return failGitIo(`cannot verify workspace clone ancestry for member ${memberName}`, check);
  }
  if (!gitOk(check)) return false;
  const lines = check.stdout.split("\n").filter((line) => line !== "");
  return lines.length === shas.length && lines.every((line) => !line.endsWith(" missing"));
}

export interface FirstTouchBindingInput {
  member: string;
  sessionID: string;
  agent?: string | null | undefined;
}

/**
 * #1270/#1283 review: atomically validate first-touch session binding, append
 * the board message, and persist the binding under the project session-binding
 * lock. Concurrent sessions for the same unbound member serialize here so the
 * loser fails before appending; a failing append (e.g. corrupt board) leaves
 * the registry untouched.
 */
export function appendBoardMessageWithFirstTouchBinding(
  runDir: string,
  input: BoardMessageInput,
  binding: FirstTouchBindingInput,
  options?: StoreOptions,
): { message: BoardMessage; member: MemberRecord } {
  const dir = assertContainedRunDir(runDir, options);
  const run = loadRun(dir, options);
  const memberName = requireRegistryMemberName(binding.member, "member");
  const boundSessionID = requireRegistryString(binding.sessionID, "sessionID").trim();
  if (boundSessionID === "") return failInvalidMember("sessionID must be non-empty");
  let boundAgent: string | null | undefined;
  if (binding.agent !== undefined) {
    boundAgent = binding.agent === null ? null : requireRegistryString(binding.agent, "agent");
  }
  const now = resolveCreatedAt(options);
  const validateBinding = (registry: MembersFile): MemberRecord => {
    const member = registry.members.find((entry) => entry.name === memberName);
    if (member === undefined) return failInvalidMember(`member not found: ${memberName}`);
    if (member.state === "killed") return failInvalidMember(`cannot bind a killed member: ${memberName}`);
    const sameSession = member.sessionID !== null && member.sessionID.trim() === boundSessionID;
    if (member.sessionID !== null && !sameSession) {
      return failInvalidMember(`member ${memberName} is already bound to a different session`);
    }
    if (member.sessionID === null) {
      const takenInRun = registry.members.some(
        (other) =>
          other.name !== memberName &&
          other.sessionID !== null &&
          other.sessionID.trim() === boundSessionID,
      );
      if (takenInRun || sessionBoundInOtherRun(run.projectDir, dir, boundSessionID, options)) {
        return failInvalidMember(`session ${boundSessionID} is already bound to another member`);
      }
    }
    return member;
  };
  return withProjectSessionBindingLock(run.projectDir, options, () => {
    validateBinding(loadMembers(dir, options));
    const message = appendBoardMessage(dir, input, options);
    const member = mutateMembers(dir, (registry) => {
      const current = validateBinding(registry);
      const sameSession = current.sessionID !== null && current.sessionID.trim() === boundSessionID;
      if (sameSession && (boundAgent === undefined || boundAgent === current.agent)) {
        return { value: cloneMember(current), changed: false };
      }
      current.sessionID = boundSessionID;
      if (boundAgent !== undefined) current.agent = boundAgent;
      current.updatedAt = now;
      return { value: cloneMember(current), changed: true };
    }, options);
    return { message, member };
  });
}

// ---------------------------------------------------------------------------
// File-backed XDG control queue (CLI ↔ live plugin, #1344)
// ---------------------------------------------------------------------------

/** Request id shape accepted for control queue filenames (#1344). */
export const CONTROL_REQUEST_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;
/** Heartbeat age after which a plugin lock is stale (#1344). */
export const CONTROL_HEARTBEAT_STALE_MS = 15_000;
/** Payload ceiling for control requests/heartbeats/responses (#1344). */
export const CONTROL_PAYLOAD_MAX_BYTES = 65_536;

export const CONTROL_OPS = ["kill", "add", "post", "wake", "workflow"] as const;
export type ControlOp = (typeof CONTROL_OPS)[number];

export interface ControlHeartbeat {
  version: 1;
  pid: number;
  sessionId: string;
  token: string;
  updatedAt: number;
}

export interface ControlHeartbeatInput {
  pid?: number;
  sessionId: string;
  token: string;
  updatedAt?: number;
}

export interface ControlRequest {
  version: 1;
  id: string;
  op: ControlOp;
  args: Record<string, unknown>;
  createdAt: number;
}

export interface ControlRequestInput {
  id?: string;
  op: ControlOp;
  args?: Record<string, unknown>;
  createdAt?: number;
}

export interface ControlResponse {
  version: 1;
  id: string;
  ok: boolean;
  exitCode: number;
  output: string;
  error?: string;
  completedAt: number;
}

export interface ControlResponseInput {
  version?: 1;
  id: string;
  ok: boolean;
  exitCode: number;
  output: string;
  error?: string;
  completedAt?: number;
}

export interface ControlWaitOptions extends StoreOptions {
  maxAgeMs?: number;
}

function requireControlRequestId(raw: unknown, what = "control request id"): string {
  if (typeof raw !== "string" || !CONTROL_REQUEST_ID_PATTERN.test(raw)) {
    return fail("invalid_input", `${what} must match ${CONTROL_REQUEST_ID_PATTERN.source}: ${boundedEcho(raw)}`);
  }
  return raw;
}

function requireControlString(raw: unknown, what: string): string {
  if (typeof raw !== "string" || raw.trim() === "" || hasControlChars(raw) || raw.length > 256) {
    return fail("invalid_input", `${what} must be a non-empty control-free string (max 256 chars)`);
  }
  return raw;
}

function requireControlTimestamp(raw: unknown, what: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    return fail("invalid_input", `${what} must be a non-negative safe integer`);
  }
  return raw;
}

function requireControlOp(raw: unknown): ControlOp {
  if (typeof raw !== "string" || !(CONTROL_OPS as readonly string[]).includes(raw)) {
    return fail("invalid_input", `control op must be one of ${CONTROL_OPS.join("|")}: ${boundedEcho(raw)}`);
  }
  return raw as ControlOp;
}

function normalizeControlArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return fail("invalid_input", "control request args must be an object");
  return raw;
}

function validateControlHeartbeat(raw: unknown): ControlHeartbeat | null {
  if (!isRecord(raw) || raw["version"] !== 1) return null;
  const pid = raw["pid"];
  const sessionId = raw["sessionId"];
  const token = raw["token"];
  const updatedAt = raw["updatedAt"];
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof sessionId !== "string" ||
    sessionId.trim() === "" ||
    typeof token !== "string" ||
    token.trim() === "" ||
    typeof updatedAt !== "number" ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt < 0
  ) {
    return null;
  }
  return { version: 1, pid, sessionId, token, updatedAt };
}

function validateStoredControlRequest(raw: unknown, expectedId: string): ControlRequest {
  if (!isRecord(raw) || raw["version"] !== 1) {
    fail("invalid_json", `control request ${expectedId} has invalid version`);
  }
  const id = raw["id"];
  if (id !== expectedId) fail("invalid_json", `control request id does not match its filename: ${expectedId}`);
  const op = raw["op"];
  if (typeof op !== "string" || !(CONTROL_OPS as readonly string[]).includes(op)) {
    fail("invalid_json", `control request ${expectedId} has invalid op`);
  }
  const args = raw["args"];
  if (!isRecord(args)) fail("invalid_json", `control request ${expectedId} has invalid args`);
  const createdAt = raw["createdAt"];
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    fail("invalid_json", `control request ${expectedId} has invalid createdAt`);
  }
  return { version: 1, id, op: op as ControlOp, args, createdAt };
}

function validateStoredControlResponse(raw: unknown, expectedId: string): ControlResponse {
  if (!isRecord(raw) || raw["version"] !== 1) {
    fail("invalid_json", `control response ${expectedId} has invalid version`);
  }
  if (raw["id"] !== expectedId) {
    fail("invalid_json", `control response id does not match its filename: ${expectedId}`);
  }
  const ok = raw["ok"];
  const exitCode = raw["exitCode"];
  const output = raw["output"];
  const error = raw["error"];
  const completedAt = raw["completedAt"];
  if (
    typeof ok !== "boolean" ||
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode) ||
    typeof output !== "string" ||
    (error !== undefined && typeof error !== "string") ||
    typeof completedAt !== "number" ||
    !Number.isSafeInteger(completedAt) ||
    completedAt < 0
  ) {
    fail("invalid_json", `control response ${expectedId} has invalid fields`);
  }
  const response: ControlResponse = { version: 1, id: expectedId, ok, exitCode, output, completedAt };
  if (error !== undefined) response.error = error;
  return response;
}

function controlRootPath(runDir: string, options?: StoreOptions): { dir: string; controlDir: string } {
  const dir = assertContainedRunDir(runDir, options);
  return { dir, controlDir: join(dir, "control") };
}

function lstatControlDir(path: string): "missing" | "dir" {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return "missing";
    if (code === "ENOTDIR") fail("containment", `control path component is not a directory: ${boundedEcho(path)}`);
    return fail("io", `cannot inspect control path ${boundedEcho(path)}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked control path: ${boundedEcho(path)}`);
  if (!stats.isDirectory()) fail("containment", `control path is not a directory: ${boundedEcho(path)}`);
  return "dir";
}

function ensureControlDirPath(path: string): void {
  if (lstatControlDir(path) === "dir") {
    try {
      chmodSync(path, DIR_MODE);
    } catch (error) {
      fail("io", `cannot secure control directory ${boundedEcho(path)}: ${errorMessage(error)}`);
    }
    return;
  }
  try {
    mkdirSync(path, { mode: DIR_MODE });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      fail("io", `cannot create control directory ${boundedEcho(path)}: ${errorMessage(error)}`);
    }
  }
  if (lstatControlDir(path) !== "dir") fail("containment", `control path is not a directory: ${boundedEcho(path)}`);
  try {
    chmodSync(path, DIR_MODE);
  } catch (error) {
    fail("io", `cannot secure control directory ${boundedEcho(path)}: ${errorMessage(error)}`);
  }
}

function controlSubdir(
  runDir: string,
  options: StoreOptions | undefined,
  sub: "requests" | "responses" | undefined,
  create: boolean,
): string | null {
  const { controlDir } = controlRootPath(runDir, options);
  const paths = sub === undefined ? [controlDir] : [controlDir, join(controlDir, sub)];
  for (const path of paths) {
    if (lstatControlDir(path) === "missing") {
      if (!create) return null;
      ensureControlDirPath(path);
    }
  }
  return paths.at(-1) ?? controlDir;
}

function readControlJson(filePath: string): unknown {
  let fd: number;
  try {
    fd = openRegularFileNoFollow(filePath);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return null;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (stats.size > CONTROL_PAYLOAD_MAX_BYTES) {
      fail("invalid_input", `control payload exceeds ${CONTROL_PAYLOAD_MAX_BYTES} bytes: ${boundedEcho(filePath)}`);
    }
    const bytes = readFileSync(fd);
    if (bytes.byteLength > CONTROL_PAYLOAD_MAX_BYTES) {
      fail("invalid_input", `control payload exceeds ${CONTROL_PAYLOAD_MAX_BYTES} bytes: ${boundedEcho(filePath)}`);
    }
    const text = decodeUtf8TextOrFail(bytes, "invalid_json", filePath);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      fail("invalid_json", `invalid JSON in ${boundedEcho(filePath)}`);
    }
  } catch (error) {
    if (error instanceof RunError) throw error;
    fail("io", `cannot read ${boundedEcho(filePath)}: ${errorMessage(error)}`);
  } finally {
    closeSyncGuarded(fd);
  }
}

function cleanupControlTemp(filePath: string, tmpPath: string, primaryError: unknown): never {
  let cleanupFailure: string | undefined;
  try {
    rmSync(tmpPath, { force: true });
  } catch (cleanupError) {
    cleanupFailure = errorMessage(cleanupError);
  }
  if (primaryError instanceof RunError) throw primaryError;
  if (cleanupFailure !== undefined) {
    fail("io", `cannot write ${boundedEcho(filePath)} (${errorMessage(primaryError)}); cleanup failed: ${cleanupFailure}`);
  }
  fail("io", `cannot write ${boundedEcho(filePath)}: ${errorMessage(primaryError)}`);
}

function controlWriteJson(filePath: string, value: unknown): void {
  assertFileSafe(filePath);
  const encoded = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  if (encoded.byteLength > CONTROL_PAYLOAD_MAX_BYTES) {
    fail("invalid_input", `control payload exceeds ${CONTROL_PAYLOAD_MAX_BYTES} bytes`);
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      FILE_MODE,
    );
    writeAllSync(fd, encoded);
    fchmodSync(fd, FILE_MODE);
    fsyncSync(fd);
    const closingFd = fd;
    fd = undefined;
    const closeFailure = closeSyncGuarded(closingFd);
    if (closeFailure !== undefined) throw new Error(`close failed: ${closeFailure}`);
  } catch (error) {
    if (fd !== undefined) closeSyncGuarded(fd);
    cleanupControlTemp(filePath, tmpPath, error);
  }
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    cleanupControlTemp(filePath, tmpPath, error);
  }
  fsyncDirectorySync(dirname(filePath));
}

function controlPidLiveness(pid: number): boolean | null {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return null;
  }
}

/** Write/update the live plugin heartbeat in `<runDir>/control/plugin.lock` (#1344). */
export function writeControlHeartbeat(
  runDir: string,
  info: ControlHeartbeatInput,
  options?: StoreOptions,
): void {
  if (!isRecord(info)) return fail("invalid_input", "control heartbeat info must be an object");
  const sessionId = requireControlString(info.sessionId, "heartbeat sessionId");
  const token = requireControlString(info.token, "heartbeat token");
  const pid = info.pid ?? process.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    fail("invalid_input", "heartbeat pid must be a positive safe integer");
  }
  const updatedAt = info.updatedAt === undefined ? Date.now() : requireControlTimestamp(info.updatedAt, "heartbeat updatedAt");
  const controlDir = controlSubdir(runDir, options, undefined, true) as string;
  const heartbeat: ControlHeartbeat = { version: 1, pid, sessionId, token, updatedAt };
  controlWriteJson(join(controlDir, "plugin.lock"), heartbeat);
}

/** Clear the plugin heartbeat only when its token matches (#1344). */
export function clearControlHeartbeat(runDir: string, token: string, options?: StoreOptions): void {
  const requiredToken = requireControlString(token, "heartbeat token");
  const controlDir = controlSubdir(runDir, options, undefined, false);
  if (controlDir === null) return;
  const lockPath = join(controlDir, "plugin.lock");
  const raw = readControlJson(lockPath);
  if (raw === null) return;
  const heartbeat = validateControlHeartbeat(raw);
  if (heartbeat?.token !== requiredToken) return;
  try {
    lstatSync(lockPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    fail("io", `cannot inspect control heartbeat ${boundedEcho(lockPath)}: ${errorMessage(error)}`);
  }
  try {
    rmSync(lockPath, { force: true });
  } catch (error) {
    fail("io", `cannot clear control heartbeat ${boundedEcho(lockPath)}: ${errorMessage(error)}`);
  }
}

/** Read the live plugin heartbeat, ignoring stale/dead-PID locks (#1344). */
export function readLiveControlHeartbeat(runDir: string, options?: ControlWaitOptions): ControlHeartbeat | null {
  const maxAgeMs = options?.maxAgeMs ?? CONTROL_HEARTBEAT_STALE_MS;
  if (typeof maxAgeMs !== "number" || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    fail("invalid_input", "control heartbeat maxAgeMs must be a finite number >= 0");
  }
  const controlDir = controlSubdir(runDir, options, undefined, false);
  if (controlDir === null) return null;
  let raw: unknown;
  try {
    raw = readControlJson(join(controlDir, "plugin.lock"));
  } catch (error) {
    if (error instanceof RunError && error.code === "invalid_json") return null;
    throw error;
  }
  if (raw === null) return null;
  const heartbeat = validateControlHeartbeat(raw);
  if (heartbeat === null) return null;
  if (Date.now() - heartbeat.updatedAt > maxAgeMs) return null;
  if (controlPidLiveness(heartbeat.pid) === false) return null;
  return heartbeat;
}

/** Atomically enqueue a control request under `<runDir>/control/requests/` (#1344). */
export function enqueueControlRequest(
  runDir: string,
  req: ControlRequestInput,
  options?: StoreOptions,
): ControlRequest {
  if (!isRecord(req)) return fail("invalid_input", "control request must be an object");
  const id = req.id === undefined ? `req-${randomBytes(8).toString("hex")}` : requireControlRequestId(req.id);
  const op = requireControlOp(req.op);
  const args = normalizeControlArgs(req.args);
  const createdAt = req.createdAt === undefined ? Date.now() : requireControlTimestamp(req.createdAt, "request createdAt");
  const request: ControlRequest = { version: 1, id, op, args, createdAt };
  const requestsDir = controlSubdir(runDir, options, "requests", true) as string;
  controlWriteJson(join(requestsDir, `${id}.json`), request);
  return request;
}

export interface ListControlRequestsOptions extends StoreOptions {
  /** Told about each request that cannot be used, which is then skipped. Without it the first one throws. */
  onUnusable?: (reqId: string, error: unknown) => void;
}

function readPendingControlRequestEntry(
  requestsDir: string,
  entryName: string,
  onUnusable?: ListControlRequestsOptions["onUnusable"],
): ControlRequest | null {
  if (!entryName.endsWith(".json")) return null;
  const id = entryName.slice(0, -".json".length);
  if (!CONTROL_REQUEST_ID_PATTERN.test(id)) return null;
  try {
    const raw = readControlJson(join(requestsDir, entryName));
    return raw === null ? null : validateStoredControlRequest(raw, id);
  } catch (error) {
    if (onUnusable === undefined) throw error;
    onUnusable(id, error);
    return null;
  }
}

/** List pending control requests in enqueue order (#1344); malformed tmp files ignored. */
export function listPendingControlRequests(
  runDir: string,
  options?: ListControlRequestsOptions,
): ControlRequest[] {
  const requestsDir = controlSubdir(runDir, options, "requests", false);
  if (requestsDir === null) return [];
  let entries;
  try {
    entries = readdirSync(requestsDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    fail("io", `cannot list control requests: ${errorMessage(error)}`);
  }
  const requests: ControlRequest[] = [];
  for (const entry of entries) {
    const parsed = readPendingControlRequestEntry(requestsDir, entry.name, options?.onUnusable);
    if (parsed !== null) requests.push(parsed);
  }
  requests.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  return requests;
}

/**
 * Atomically claim (rename aside + remove) one pending request before execution
 * so two pollers cannot run it twice (#1344); null when absent/already claimed.
 */
export function claimControlRequest(
  runDir: string,
  reqId: string,
  options?: StoreOptions,
): ControlRequest | null {
  const id = requireControlRequestId(reqId);
  const requestsDir = controlSubdir(runDir, options, "requests", false);
  if (requestsDir === null) return null;
  const requestPath = join(requestsDir, `${id}.json`);
  let stats;
  try {
    stats = lstatSync(requestPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    fail("io", `cannot inspect control request ${boundedEcho(requestPath)}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked control request: ${boundedEcho(requestPath)}`);
  if (!stats.isFile()) fail("invalid_input", `control request is not a regular file: ${boundedEcho(requestPath)}`);
  const claimedPath = `${requestPath}.claimed-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(requestPath, claimedPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    fail("io", `cannot claim control request ${boundedEcho(requestPath)}: ${errorMessage(error)}`);
  }
  try {
    const raw = readControlJson(claimedPath);
    if (raw === null) return null;
    return validateStoredControlRequest(raw, id);
  } finally {
    rmSync(claimedPath, { force: true });
  }
}

/** Remove one request file without reading it; a symlink is unlinked, never followed. */
export function discardControlRequest(runDir: string, reqId: string, options?: StoreOptions): void {
  const id = requireControlRequestId(reqId);
  const requestsDir = controlSubdir(runDir, options, "requests", false);
  if (requestsDir === null) return;
  const requestPath = join(requestsDir, `${id}.json`);
  try {
    rmSync(requestPath, { force: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    fail("io", `cannot remove control request ${boundedEcho(requestPath)}: ${errorMessage(error)}`);
  }
}

/**
 * Atomically withdraw a still-pending control request (#1344): claims (renames
 * aside + removes) it through the same primitive the plugin poller uses.
 * Returns true only when this call withdrew the request; false means absent
 * or already claimed by the plugin (outcome must not be duplicated).
 */
export function withdrawControlRequest(
  runDir: string,
  reqId: string,
  options?: StoreOptions,
): boolean {
  return claimControlRequest(runDir, reqId, options) !== null;
}

/** Longest start of `text` that fits `maxBytes` once written as JSON, plus how much is missing. */
function shortenControlText(text: string, maxBytes: number): string {
  if (jsonStringByteLength(text) <= maxBytes) return text;
  const total = Buffer.byteLength(text, "utf8");
  const notice = `\n[shortened: the full text is ${total} bytes, more than a command-line answer can carry]`;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonStringByteLength(text.slice(0, middle) + notice) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low).toWellFormed() + notice;
}

/** Atomically write a control response under `<runDir>/control/responses/` (#1344). */
export function writeControlResponse(
  runDir: string,
  resp: ControlResponseInput,
  options?: StoreOptions,
): void {
  if (!isRecord(resp)) return fail("invalid_input", "control response must be an object");
  const id = requireControlRequestId(resp.id, "control response id");
  if (typeof resp.ok !== "boolean") fail("invalid_input", "control response ok must be a boolean");
  if (typeof resp.exitCode !== "number" || !Number.isSafeInteger(resp.exitCode)) {
    fail("invalid_input", "control response exitCode must be a safe integer");
  }
  if (typeof resp.output !== "string") fail("invalid_input", "control response output must be a string");
  if (resp.error !== undefined && typeof resp.error !== "string") {
    fail("invalid_input", "control response error must be a string when present");
  }
  const completedAt = resp.completedAt === undefined ? Date.now() : requireControlTimestamp(resp.completedAt, "response completedAt");
  const response: ControlResponse = {
    version: 1,
    id,
    ok: resp.ok,
    exitCode: resp.exitCode,
    output: resp.output,
    completedAt,
  };
  if (resp.error !== undefined) response.error = resp.error;
  // The request has already run, so an answer that is too long is shortened:
  // refusing it would leave the command line waiting for work that is done.
  const textBudget = CONTROL_PAYLOAD_MAX_BYTES - 1_024;
  if (response.error !== undefined) response.error = shortenControlText(response.error, textBudget / 2);
  response.output = shortenControlText(
    response.output,
    textBudget - (response.error === undefined ? 0 : jsonStringByteLength(response.error)),
  );
  const responsesDir = controlSubdir(runDir, options, "responses", true) as string;
  controlWriteJson(join(responsesDir, `${id}.json`), response);
}

/** Poll for a control response until timeoutMs elapses; null on timeout (#1344). */
export async function waitForControlResponse(
  runDir: string,
  reqId: string,
  timeoutMs: number,
  options?: StoreOptions,
): Promise<ControlResponse | null> {
  const id = requireControlRequestId(reqId);
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    fail("invalid_input", "control wait timeoutMs must be a finite number >= 0");
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const responsesDir = controlSubdir(runDir, options, "responses", false);
    if (responsesDir !== null) {
      const raw = readControlJson(join(responsesDir, `${id}.json`));
      if (raw !== null) return validateStoredControlResponse(raw, id);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(50, remaining));
    });
  }
}

// ---------------------------------------------------------------------------
// /teamwork Sentinel pipeline artifacts, state machine and ownership map
// ---------------------------------------------------------------------------

/**
 * Execution paths. General, Iterative, Document, Math/Proof and Math/Proof
 * (Large Team) are the documented ones (antigravity.google/docs/teamwork);
 * Lean and Optimizer are extra. The two legacy routes are selected only by
 * naming their exact TypeName in the request.
 */
export const TEAMWORK_ROUTE_IDS = [
  "document",
  "lean",
  "proof-large",
  "proof",
  "optimizer",
  "general",
  "iterative",
  "swe-light",
  "swe-project",
] as const;
export type TeamworkRouteId = (typeof TEAMWORK_ROUTE_IDS)[number];

export interface TeamworkRouteDefinition {
  readonly id: TeamworkRouteId;
  readonly typeName: string;
  readonly legacy: boolean;
  readonly requiresPreflight: boolean;
  readonly requiresVictoryAudit: boolean;
  readonly workspaceOverride?: "inherit";
  readonly description: string;
}

export const TEAMWORK_ROUTES: readonly TeamworkRouteDefinition[] = [
  {
    id: "document",
    typeName: "teamwork_document",
    legacy: false,
    requiresPreflight: true,
    requiresVictoryAudit: true,
    description: "Document Review",
  },
  {
    id: "lean",
    typeName: "teamwork_lean",
    legacy: false,
    requiresPreflight: true,
    requiresVictoryAudit: true,
    description: "Formal Math / Lean 4 (LEMMA)",
  },
  {
    id: "proof-large",
    typeName: "teamwork_proof",
    legacy: false,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "Math/Proof (Large Team)",
  },
  {
    id: "proof",
    typeName: "teamwork_pipeline",
    legacy: false,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "Math/Proof",
  },
  {
    id: "optimizer",
    typeName: "teamwork_optimizer",
    legacy: false,
    requiresPreflight: true,
    requiresVictoryAudit: true,
    workspaceOverride: "inherit",
    description: "Codebase Optimization",
  },
  {
    id: "general",
    typeName: "teamwork_orchestrator",
    legacy: false,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "General",
  },
  {
    id: "iterative",
    typeName: "teamwork_iterative",
    legacy: false,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "Iterative coding",
  },
  {
    id: "swe-light",
    typeName: "teamwork_swe",
    legacy: true,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "SWE Light (legacy opt-in)",
  },
  {
    id: "swe-project",
    typeName: "teamwork_legacy_orchestrator",
    legacy: true,
    requiresPreflight: false,
    requiresVictoryAudit: true,
    description: "SWE Project (legacy opt-in)",
  },
];

const TEAMWORK_ROUTE_BY_ID = new Map<string, TeamworkRouteDefinition>(
  TEAMWORK_ROUTES.map((route) => [route.id, route]),
);
const TEAMWORK_ROUTE_BY_TYPE = new Map<string, TeamworkRouteDefinition>(
  TEAMWORK_ROUTES.map((route) => [route.typeName, route]),
);
const TEAMWORK_ROUTE_BY_LOWER_TYPE = new Map<string, TeamworkRouteDefinition>(
  TEAMWORK_ROUTES.map((route) => [route.typeName.toLowerCase(), route]),
);

export function teamworkRouteById(id: unknown): TeamworkRouteDefinition | undefined {
  return typeof id === "string" ? TEAMWORK_ROUTE_BY_ID.get(id) : undefined;
}

export function teamworkRouteByTypeName(typeName: unknown): TeamworkRouteDefinition | undefined {
  if (typeof typeName !== "string") return undefined;
  return TEAMWORK_ROUTE_BY_TYPE.get(typeName) ?? TEAMWORK_ROUTE_BY_LOWER_TYPE.get(typeName.toLowerCase());
}

/** "do NOT use teamwork_swe" names a route to rule it out. */
const TEAMWORK_REFUSAL_HEADS = new Set(["not", "never", "dont", "don't", "don’t", "without", "avoid", "no"]);
const TEAMWORK_REFUSAL_PAIRS = new Set(["instead of", "rather than"]);
const TEAMWORK_REFUSAL_FILLERS = new Set([
  "use", "using", "run", "running", "pick", "choose", "select", "want", "the", "a", "any", "legacy", "old", "route", "with",
]);
const TRAILING_QUOTE_OR_PAREN = /["'`(]+$/;

function trailingWordToken(raw: string): string {
  const match = /[\w'’]+$/.exec(raw);
  return match === null ? "" : match[0];
}

function endsWithTeamworkRefusal(before: string): boolean {
  const trimmed = before.replace(TRAILING_QUOTE_OR_PAREN, "");
  if (!/\s$/.test(trimmed)) return false;
  const tokens = trimmed.trimEnd().split(/\s+/);
  let index = tokens.length - 1;
  while (index >= 0 && TEAMWORK_REFUSAL_FILLERS.has(tokens[index] ?? "")) index -= 1;
  if (index < 0) return false;
  const token = trailingWordToken(tokens[index] ?? "");
  if (TEAMWORK_REFUSAL_HEADS.has(token)) return true;
  if (index >= 1) {
    const prev = trailingWordToken(tokens[index - 1] ?? "");
    if (TEAMWORK_REFUSAL_PAIRS.has(`${prev} ${token}`)) return true;
  }
  return false;
}

/** True when the request names the route as a whole word and does not rule it out. */
function requestAsksForRoute(rawRequest: string, route: TeamworkRouteDefinition): boolean {
  const lower = rawRequest.toLowerCase();
  const name = route.typeName.toLowerCase();
  const isNamePart = (char: string): boolean => /[\w-]/.test(char);
  for (let at = lower.indexOf(name); at >= 0; at = lower.indexOf(name, at + name.length)) {
    if (isNamePart(lower.charAt(at - 1)) || /^-?\w/.test(lower.slice(at + name.length, at + name.length + 2))) continue;
    if (!endsWithTeamworkRefusal(lower.slice(0, at))) return true;
  }
  return false;
}

function teamworkLegacyMentioned(rawRequest: string): TeamworkRouteDefinition | null {
  return TEAMWORK_ROUTES.find((route) => route.legacy && requestAsksForRoute(rawRequest, route)) ?? null;
}

const TEAMWORK_ROUTE_SIGNAL_ORDER: readonly TeamworkRouteId[] = [
  // First: "keep it small" is an instruction about the run, not its subject.
  "iterative",
  "document",
  "lean",
  "proof-large",
  "proof",
  "optimizer",
];

const TEAMWORK_ROUTE_SIGNALS: Record<Exclude<TeamworkRouteId, "general" | "swe-light" | "swe-project">, readonly RegExp[]> = {
  iterative: [/\bkeep\s+(?:it|this)\s+(?:small|focused)\b/i, /\bteamwork_iterative\b/i],
  document: [/\bdocument(?:ation)?\s+review\b/i, /\b(?:review|critique)\s+(?:(?:the|this|my|our)\s+)?(?:design\s+)?(?:docs?|paper)\b/i, /\bteamwork_document\b/i],
  lean: [/\blean\s*4\b/i, /\blemma\b/i, /\bformal\s+math\b/i, /\bteamwork_lean\b/i],
  "proof-large": [/\blarge[-\s]+team\b/i, /\bteam\s+proof\b/i, /\bteamwork_proof\b/i],
  proof: [
    /\bmath(?:ematical|ematics|s)?\s*(?:proof|proofs|problem|problems|theorem|theorems|conjecture|conjectures|olympiad)\b/i,
    /\bmath(?:ematical|ematics|s)?\s*\/\s*(?:proof|proofs|problem|problems|theorem|theorems|conjecture|conjectures|olympiad)\b/i,
    /\bmath(?:ematical|ematics|s)?\s+and\s+(?:proof|proofs|problem|problems|theorem|theorems|conjecture|conjectures|olympiad)\b/i,
    /\bmathematics\b/i,
    /\bprove\b/i,
    /\btheorem\b/i,
    /\bformal\s+proof\b/i,
    /\bteamwork_pipeline\b/i,
  ],
  optimizer: [/\boptimi[sz](?:e[drs]?|ing|ations?)\b/i, /\bperformance\s+benchmark\b/i, /\bteamwork_optimizer\b/i],
};

/**
 * Deterministic route selection (H10): legacy routes win only when their
 * exact TypeName is named in the request; otherwise the current route table
 * is matched in a fixed priority order with General as the default.
 */
function resolveExplicitTeamworkRoute(explicitRoute: unknown): TeamworkRouteDefinition {
  const selected =
    typeof explicitRoute === "string"
      ? (teamworkRouteById(explicitRoute) ?? teamworkRouteByTypeName(explicitRoute))
      : undefined;
  if (selected === undefined) {
    fail("invalid_input", `unknown teamwork route: ${boundedEcho(explicitRoute)}`);
  }
  if (selected.legacy) {
    fail("invalid_input", `legacy route ${selected.typeName} may only be selected by naming it explicitly in the request`);
  }
  return selected;
}

function matchedTeamworkRouteBySignal(rawRequest: string): TeamworkRouteDefinition | undefined {
  for (const routeId of TEAMWORK_ROUTE_SIGNAL_ORDER) {
    const signals = TEAMWORK_ROUTE_SIGNALS[routeId as keyof typeof TEAMWORK_ROUTE_SIGNALS];
    if (signals.some((signal) => signal.test(rawRequest))) {
      const route = TEAMWORK_ROUTE_BY_ID.get(routeId);
      if (route !== undefined) return route;
    }
  }
  return undefined;
}

export function selectTeamworkRoute(rawRequest: string, explicitRoute?: unknown): TeamworkRouteDefinition {
  if (typeof rawRequest !== "string" || rawRequest.trim() === "") {
    fail("invalid_input", "teamwork request text must be a non-empty string");
  }
  const legacy = teamworkLegacyMentioned(rawRequest);
  if (legacy !== null) return legacy;
  if (explicitRoute !== undefined) return resolveExplicitTeamworkRoute(explicitRoute);
  const signalRoute = matchedTeamworkRouteBySignal(rawRequest);
  if (signalRoute !== undefined) return signalRoute;
  const general = TEAMWORK_ROUTE_BY_ID.get("general");
  if (general === undefined) fail("io", "teamwork route table is missing the general route");
  return general;
}

export const TEAMWORK_INTEGRITY_MODES = ["development", "demo", "benchmark"] as const;
export type TeamworkIntegrityMode = (typeof TEAMWORK_INTEGRITY_MODES)[number];

export interface TeamworkShortcutAnswers {
  copyOssCore?: boolean;
  prebuiltCoreLibraries?: boolean;
  externalDelegation?: boolean;
  readTestSource?: boolean;
}

export interface TeamworkIntegrityResolution {
  readonly mode: TeamworkIntegrityMode;
  readonly shortcuts: Required<TeamworkShortcutAnswers>;
  readonly forbidden: string[];
}

const TEAMWORK_FORBIDDEN_DEVELOPMENT = [
  "fabricated command outputs or test results",
  "facade or stub implementations presented as complete work",
];
const TEAMWORK_FORBIDDEN_DEMO = [
  "copying core logic from existing or open-source implementations",
  "using pre-built libraries or frameworks for core logic",
  "delegating core work to external scripts, tools or services",
  "reading test source to reverse-engineer expected behavior",
];
const TEAMWORK_FORBIDDEN_BENCHMARK = [
  "using non-stdlib dependencies for core logic (strictly standard library only)",
  "mocked, skipped or deleted tests instead of real command execution",
  "copying existing implementations instead of building from scratch",
];

export function forbiddenShortcutsForIntegrityMode(mode: TeamworkIntegrityMode): readonly string[] {
  if (mode === "development") return [...TEAMWORK_FORBIDDEN_DEVELOPMENT];
  if (mode === "demo") return [...TEAMWORK_FORBIDDEN_DEVELOPMENT, ...TEAMWORK_FORBIDDEN_DEMO];
  return [...TEAMWORK_FORBIDDEN_DEVELOPMENT, ...TEAMWORK_FORBIDDEN_DEMO, ...TEAMWORK_FORBIDDEN_BENCHMARK];
}

const DELEGATION_NEGATION =
  /\b(?:must not|do not|don't|don’t|never|without|no|(?<!\b(?:not|don't|don’t|never) )(?:forbid|prohibit|ban)(?:s|den|ed|ned)?)(?: any| all)? (?:external(?:ly)? |outside )?delegat(?:e|ion|ing)\b/gi;
const DELEGATION_TO_PHRASE = /^(?: [\w-]+){0,4}? to /i;
const EXTERNAL_DELEGATION_TARGET =
  /^(?:[\w-]+ ){0,2}(?:external|outside|third[- ]party|third[- ]parties|other|tool|tools|script|scripts|service|services|library|libraries|api|apis)\b/i;
const NO_EXTERNAL_TOOLING = /\bno external (?:script|scripts|tool|tools|service|services)\b/i;

// "do not delegate to juniors" is about people, not about outside tools.
function requestForbidsExternalDelegation(requestText: string): boolean {
  const normalized = requestText.replace(/\s+/g, " ");
  if (NO_EXTERNAL_TOOLING.test(normalized)) return true;
  DELEGATION_NEGATION.lastIndex = 0;
  let match = DELEGATION_NEGATION.exec(normalized);
  while (match !== null) {
    const tail = normalized.slice(match.index + match[0].length);
    const toMatch = DELEGATION_TO_PHRASE.exec(tail);
    if (toMatch === null) return true;
    if (EXTERNAL_DELEGATION_TARGET.test(tail.slice(toMatch[0].length))) return true;
    match = DELEGATION_NEGATION.exec(normalized);
  }
  return false;
}

/**
 * H04 deterministic mapping: none of (a)-(d) -> development; some -> demo;
 * all four -> benchmark. Floors: "from scratch" lifts to at least demo, and
 * explicitly forbidding delegation lifts to benchmark.
 */
export function resolveTeamworkIntegrity(
  answers: TeamworkShortcutAnswers | undefined,
  requestText = "",
): TeamworkIntegrityResolution {
  const shortcuts: Required<TeamworkShortcutAnswers> = {
    copyOssCore: answers?.copyOssCore === true,
    prebuiltCoreLibraries: answers?.prebuiltCoreLibraries === true,
    externalDelegation: answers?.externalDelegation === true,
    readTestSource: answers?.readTestSource === true,
  };
  const selected = [
    shortcuts.copyOssCore,
    shortcuts.prebuiltCoreLibraries,
    shortcuts.externalDelegation,
    shortcuts.readTestSource,
  ].filter(Boolean).length;
  let mode: TeamworkIntegrityMode = "development";
  if (selected === 4) mode = "benchmark";
  else if (selected > 0) mode = "demo";
  const fromScratch = /\bfrom[\s-]+scratch\b/i.test(requestText);
  const forbidsDelegation = requestForbidsExternalDelegation(requestText);
  if (fromScratch && mode === "development") mode = "demo";
  if (forbidsDelegation || (fromScratch && shortcuts.externalDelegation)) mode = "benchmark";
  return { mode, shortcuts, forbidden: [...forbiddenShortcutsForIntegrityMode(mode)] };
}

export function sanitizeTeamworkProjectName(projectName: string): string {
  const raw = String(projectName ?? "").trim().toLowerCase();
  const parts: string[] = [];
  let current = "";
  for (const ch of raw) {
    const alnum = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (alnum) {
      current += ch;
      continue;
    }
    if (current !== "") {
      parts.push(current);
      current = "";
    }
  }
  if (current !== "") parts.push(current);
  const slug = parts.join("_").slice(0, 64);
  return slug === "" ? "project" : slug;
}

/** H11 default new-project directory: lowercase `~/teamwork_projects/<project_name>`. */
export function defaultTeamworkProjectDir(projectName: string, homeDir: string = homedir()): string {
  if (typeof homeDir !== "string" || !isAbsolute(homeDir)) {
    fail("invalid_input", "homeDir must be an absolute path");
  }
  return join(resolve(homeDir), "teamwork_projects", sanitizeTeamworkProjectName(projectName));
}

export interface TeamworkProjectDirOptions {
  homeDir?: string;
}

/** Create/validate a new-project directory under `~/teamwork_projects` with symlink checks. */
export function ensureTeamworkProjectDir(
  projectNameOrPath: string,
  options: TeamworkProjectDirOptions = {},
): string {
  const home = options.homeDir ?? homedir();
  if (typeof home !== "string" || !isAbsolute(home)) {
    fail("invalid_input", "homeDir must be an absolute path");
  }
  const resolvedHome = resolve(home);
  const base = join(resolvedHome, "teamwork_projects");
  const requested = String(projectNameOrPath ?? "").trim();
  if (requested === "") fail("invalid_input", "project directory name must be non-empty");
  const target = isAbsolute(requested)
    ? resolve(requested)
    : defaultTeamworkProjectDir(requested, resolvedHome);
  const relToBase = relative(base, target);
  if (
    relToBase === "" ||
    relToBase === ".." ||
    relToBase.startsWith(`..${sep}`) ||
    isAbsolute(relToBase)
  ) {
    // Explicit existing project directories outside the default base are allowed
    // only when they are already real directories (checked below).
    if (isAbsolute(requested)) {
      assertNoSymlinkPathComponents(resolve(requested), "teamwork project workspace");
    } else {
      fail("containment", `teamwork project directory escapes ${base}: ${boundedEcho(target)}`);
    }
  } else {
    assertNoSymlinkPathComponents(target, "teamwork project workspace");
  }
  try {
    mkdirSync(target, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    fail("io", `cannot create teamwork project directory ${target}: ${errorMessage(error)}`);
  }
  assertNoSymlinkPathComponents(target, "teamwork project workspace");
  const canonical = canonicalIfExists(target);
  let stats;
  try {
    stats = statSync(canonical);
  } catch (error) {
    fail("io", `cannot inspect teamwork project directory ${target}: ${errorMessage(error)}`);
  }
  if (!stats.isDirectory()) fail("invalid_input", `teamwork project workspace is not a directory: ${target}`);
  return canonical;
}

/** lstat-check every existing component of an absolute path for symlinks. */
function assertNoSymlinkPathComponents(absolutePath: string, what: string): void {
  if (!isAbsolute(absolutePath)) fail("containment", `${what} must be an absolute path`);
  const resolved = resolve(absolutePath);
  const parts = resolved.split(sep).filter((part) => part.length > 0);
  let current: string = sep;
  for (const part of parts) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (errorCode(error) === "ENOENT") break;
      fail("io", `cannot inspect ${what} component ${current}: ${errorMessage(error)}`);
    }
    if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked ${what} component: ${current}`);
    if (!stats.isDirectory() && current !== resolved) {
      fail("invalid_input", `${what} component is not a directory: ${current}`);
    }
  }
}

/** Validate an explicit project workspace path: absolute, control-free, no symlinks. */
export function validateTeamworkProjectWorkspace(workspace: unknown): string {
  if (typeof workspace !== "string" || workspace.trim() === "") {
    fail("invalid_input", "projectWorkspace must be a non-empty absolute path");
  }
  if (hasControlChars(workspace)) fail("invalid_input", "projectWorkspace must not contain control characters");
  if (!isAbsolute(workspace)) fail("containment", "projectWorkspace must be an absolute path");
  assertNoSymlinkPathComponents(workspace, "teamwork project workspace");
  return resolve(workspace);
}

export const TEAMWORK_MAX_ARTIFACT_BYTES = 256 * 1024;
export const TEAMWORK_MAX_REQUEST_BYTES = 256 * 1024;
export const TEAMWORK_MAX_PLAN_BYTES = 256 * 1024;
/** One verdict's evidence. Every verdict stays in progress.json, so this is well below that file's cap. */
export const TEAMWORK_MAX_EVIDENCE_BYTES = 64 * 1024;
/** Scope, and each objective or acceptance criterion. */
export const TEAMWORK_MAX_LINE_BYTES = 4096;
/** Milestone, workstream and route ids. */
export const TEAMWORK_MAX_ID_CHARS = 40;
/** Holds every gate verdict of a run with its evidence. */
export const TEAMWORK_MAX_PROGRESS_BYTES = 1024 * 1024;
export const TEAMWORK_MAX_SESSIONS_BYTES = 256 * 1024;
export const TEAMWORK_MAX_REPAIR_ITERATIONS = 32;
export const TEAMWORK_MAX_DEPTH = 3;
export const TEAMWORK_MAX_OWNED_PATHS = 128;
export const TEAMWORK_MAX_MILESTONES = 64;
export const TEAMWORK_MAX_WORKSTREAMS = 64;

export const TEAMWORK_PHASES = [
  "scoping",
  "awaiting_approval",
  "executing",
  "verifying",
  "rotating",
  "final_audit",
  "completed",
  "failed",
  "aborted",
] as const;
export type TeamworkPhase = (typeof TEAMWORK_PHASES)[number];

export const TEAMWORK_MILESTONE_STATES = [
  "pending",
  "in_progress",
  "verifying",
  "passed",
  "failed",
  "blocked",
] as const;
export type TeamworkMilestoneState = (typeof TEAMWORK_MILESTONE_STATES)[number];

export const TEAMWORK_ROLES = [
  "sentinel",
  "interviewer",
  "orchestrator",
  "spec_miner",
  "spec_reviewer",
  "test_writer",
  "implementer",
  "reviewer",
  "challenger",
  "critic",
  "auditor",
  "victory_auditor",
  "dependency",
  "explorer",
  "worker",
] as const;
export type TeamworkRole = (typeof TEAMWORK_ROLES)[number];

export const TEAMWORK_READ_ONLY_ROLES: ReadonlySet<TeamworkRole> = new Set<TeamworkRole>([
  "sentinel",
  "interviewer",
  "orchestrator",
  "spec_miner",
  "spec_reviewer",
  "reviewer",
  "challenger",
  "critic",
  "auditor",
  "dependency",
  "explorer",
]);

export const TEAMWORK_GATES = [
  "test_writer",
  "reviewer",
  "challenger",
  "critic",
  "auditor",
  "victory_auditor",
  "dependency",
  "final_gate",
] as const;
export type TeamworkGateName = (typeof TEAMWORK_GATES)[number];

export const TEAMWORK_GATE_VERDICTS = [
  "PASS",
  "FAIL",
  "INTEGRITY VIOLATION",
  "VICTORY CONFIRMED",
  "VICTORY REJECTED",
] as const;
export type TeamworkGateVerdict = (typeof TEAMWORK_GATE_VERDICTS)[number];

const TEAMWORK_GATE_SET: ReadonlySet<string> = new Set(TEAMWORK_GATES);
const TEAMWORK_VERDICT_SET: ReadonlySet<string> = new Set(TEAMWORK_GATE_VERDICTS);
const TEAMWORK_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface TeamworkRequestArtifact {
  version: 1;
  runId: string;
  goal: string;
  rawRequest: string;
  promptDraft: string;
  scope: string;
  objectives: string[];
  acceptanceCriteria: string[];
  shortcuts: Required<TeamworkShortcutAnswers>;
  integrityMode: TeamworkIntegrityMode;
  forbidden: string[];
  projectWorkspace: string;
  existingProject: boolean;
  route: TeamworkRouteId;
  skipInterview: boolean;
  approved: boolean;
  approvedAt: string | null;
  approvalToken: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamworkRequestDraftInput {
  runId: string;
  goal: string;
  rawRequest: string;
  scope?: string;
  objectives?: string[];
  acceptanceCriteria?: string[];
  shortcuts?: TeamworkShortcutAnswers;
  projectWorkspace: string;
  existingProject?: boolean;
  route?: string;
  skipInterview?: boolean;
  now?: string;
}

export interface TeamworkMilestone {
  id: string;
  title: string;
  description: string;
  state: TeamworkMilestoneState;
  workerTracks: string[];
  dependsOn: string[];
}

export interface TeamworkWorkstream {
  trackId: string;
  role: TeamworkRole;
  title: string;
  milestoneId: string;
  active: boolean;
}

export interface TeamworkProjectPlan {
  version: 1;
  runId: string;
  route: TeamworkRouteId;
  executionPath: string;
  integrityMode: TeamworkIntegrityMode;
  goal: string;
  workspace: string;
  milestones: TeamworkMilestone[];
  workstreams: TeamworkWorkstream[];
  ownership: Record<string, string[]>;
  dependencyGraph: Record<string, string[]>;
  activeGeneration: number;
  updatedAt: string;
}

export interface TeamworkMilestoneProgress {
  state: TeamworkMilestoneState;
  attempts: number;
}

export interface TeamworkGateVerdictRecord {
  milestoneId: string;
  gate: TeamworkGateName;
  verdict: TeamworkGateVerdict;
  mode: TeamworkIntegrityMode;
  evidence: string;
  treeHash?: string;
  at: string;
}

export interface TeamworkFinalAuditRecord {
  gate: "victory_auditor" | "final_gate";
  verdict: "PASS" | "FAIL";
  mode: TeamworkIntegrityMode;
  evidence: string;
  at: string;
}

export interface TeamworkProgressArtifact {
  version: 1;
  runId: string;
  phase: TeamworkPhase;
  activeMilestone: string | null;
  milestones: Record<string, TeamworkMilestoneProgress>;
  generation: number;
  repairIterations: number;
  deadEnds: string[];
  gateVerdicts: TeamworkGateVerdictRecord[];
  finalAudit: TeamworkFinalAuditRecord | null;
  updatedAt: string;
}

export interface TeamworkSessionRecord {
  sessionID: string;
  role: TeamworkRole;
  agentId: string;
  depth: number;
  generation: number;
  workspace: string;
  ownedPaths: string[];
  readOnly: boolean;
  scratchDir: string;
  milestoneId: string | null;
  createdAt: string;
  retired: boolean;
}

export interface TeamworkSessionMap {
  version: 1;
  runId: string;
  sessions: Record<string, TeamworkSessionRecord>;
  updatedAt: string;
}

function teamworkTimestamp(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "" || hasControlChars(value) || byteLength(value) > 128) {
    fail("invalid_input", `${what} must be a non-empty single-line timestamp string`);
  }
  return value;
}

function teamworkOptionalTimestampOrNull(value: unknown, what: string): string | null {
  if (value === null) return null;
  return teamworkTimestamp(value, what);
}

function teamworkStringArray(
  code: RunErrorCode,
  value: unknown,
  what: string,
  options: { maxItems?: number; allowEmpty?: boolean; itemMaxBytes?: number } = {},
): string[] {
  const maxItems = options.maxItems ?? 128;
  const itemMaxBytes = options.itemMaxBytes ?? 4096;
  if (!Array.isArray(value)) fail(code, `${what} must be an array of strings`);
  if (value.length > maxItems) fail(code, `${what} must contain at most ${maxItems} entries`);
  if (options.allowEmpty === false && value.length === 0) fail(code, `${what} must not be empty`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") fail(code, `${what} items must be non-empty strings`);
    if (hasControlChars(item) && !item.includes("\n") && !item.includes("\t")) {
      fail(code, `${what} items must not contain control characters`);
    }
    if (byteLength(item) > itemMaxBytes) fail(code, `${what} item exceeds ${itemMaxBytes} bytes`);
    out.push(item);
  }
  return out;
}

function teamworkText(
  code: RunErrorCode,
  value: unknown,
  what: string,
  nonEmpty: boolean,
  maxBytes = TEAMWORK_MAX_ARTIFACT_BYTES,
): string {
  if (typeof value !== "string" || (nonEmpty && value.trim() === "")) {
    fail(code, `${what} must be ${nonEmpty ? "a non-empty " : "a "}string`);
  }
  if (byteLength(value) > maxBytes) fail(code, `${what} exceeds the ${maxBytes}-byte cap`);
  return value;
}

function requireBooleanField(code: RunErrorCode, value: unknown, what: string): boolean {
  if (typeof value !== "boolean") fail(code, `${what} must be a boolean`);
  return value;
}

function normalizeTeamworkOwnedPath(raw: unknown, code: RunErrorCode, what: string): string {
  if (typeof raw !== "string" || raw.trim() === "") fail(code, `${what} must be a non-empty relative path`);
  if (hasControlChars(raw)) fail(code, `${what} must not contain control characters`);
  if (raw.includes("\\")) fail(code, `${what} must use forward slashes: ${boundedEcho(raw)}`);
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) fail(code, `${what} must be relative to the project workspace`);
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") fail(code, `${what} must not contain .. segments`);
    parts.push(part);
  }
  if (parts.length === 0) fail(code, `${what} must name a path inside the project workspace`);
  const normalized = parts.join("/");
  if (byteLength(normalized) > 1024) fail(code, `${what} exceeds 1024 bytes`);
  return normalized;
}

/**
 * Whether two owned paths can be the same file or folder. Letter case is
 * ignored everywhere: on macOS and Windows `src/Foo.ts` is `src/foo.ts`.
 */
export function teamworkPathsOverlap(left: string, right: string): boolean {
  const a = left.normalize("NFC").toLowerCase();
  const b = right.normalize("NFC").toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function validateTeamworkOwnershipDisjointness(
  code: RunErrorCode,
  workstreams: readonly TeamworkWorkstream[],
  ownership: Record<string, string[]>,
): void {
  const activeTracks = workstreams.filter((ws) => ws.active).map((ws) => ws.trackId);
  for (let i = 0; i < activeTracks.length; i += 1) {
    for (let j = i + 1; j < activeTracks.length; j += 1) {
      const left = ownership[activeTracks[i] as string] ?? [];
      const right = ownership[activeTracks[j] as string] ?? [];
      for (const a of left) {
        for (const b of right) {
          if (teamworkPathsOverlap(a, b)) {
            fail(
              code,
              `ownership conflict: active workers ${activeTracks[i]} (${a}) and ${activeTracks[j]} (${b}) own overlapping paths`,
            );
          }
        }
      }
    }
  }
}

function validateTeamworkRequestObject(raw: unknown, what: string): TeamworkRequestArtifact {
  const code: RunErrorCode = "invalid_request";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireExactKeys(
    code,
    raw,
    [
      "version",
      "runId",
      "goal",
      "rawRequest",
      "promptDraft",
      "scope",
      "objectives",
      "acceptanceCriteria",
      "shortcuts",
      "integrityMode",
      "forbidden",
      "projectWorkspace",
      "existingProject",
      "route",
      "skipInterview",
      "approved",
      "approvedAt",
      "approvalToken",
      "createdAt",
      "updatedAt",
    ],
    what,
  );
  if (raw["version"] !== 1) fail(code, `${what}.version must be 1`);
  const runId = requireId(code, raw["runId"], `${what}.runId`);
  const goal = teamworkText(code, raw["goal"], `${what}.goal`, true, MAX_GOAL_BYTES);
  const rawRequest = teamworkText(code, raw["rawRequest"], `${what}.rawRequest`, true, TEAMWORK_MAX_REQUEST_BYTES);
  const promptDraft = teamworkText(code, raw["promptDraft"], `${what}.promptDraft`, false, TEAMWORK_MAX_REQUEST_BYTES);
  const scope = teamworkText(code, raw["scope"], `${what}.scope`, false, TEAMWORK_MAX_LINE_BYTES);
  const objectives = teamworkStringArray(code, raw["objectives"], `${what}.objectives`, { maxItems: 64, itemMaxBytes: 4096 });
  const acceptanceCriteria = teamworkStringArray(code, raw["acceptanceCriteria"], `${what}.acceptanceCriteria`, {
    maxItems: 64,
    itemMaxBytes: 4096,
  });
  const shortcutsRaw = raw["shortcuts"];
  if (!isRecord(shortcutsRaw)) fail(code, `${what}.shortcuts must be an object`);
  requireExactKeys(
    code,
    shortcutsRaw,
    ["copyOssCore", "prebuiltCoreLibraries", "externalDelegation", "readTestSource"],
    `${what}.shortcuts`,
  );
  const shortcuts: Required<TeamworkShortcutAnswers> = {
    copyOssCore: requireBooleanField(code, shortcutsRaw["copyOssCore"], `${what}.shortcuts.copyOssCore`),
    prebuiltCoreLibraries: requireBooleanField(code, shortcutsRaw["prebuiltCoreLibraries"], `${what}.shortcuts.prebuiltCoreLibraries`),
    externalDelegation: requireBooleanField(code, shortcutsRaw["externalDelegation"], `${what}.shortcuts.externalDelegation`),
    readTestSource: requireBooleanField(code, shortcutsRaw["readTestSource"], `${what}.shortcuts.readTestSource`),
  };
  const integrityMode = requireEnum(code, raw["integrityMode"], TEAMWORK_INTEGRITY_MODES, `${what}.integrityMode`);
  const forbidden = teamworkStringArray(code, raw["forbidden"], `${what}.forbidden`, { maxItems: 32, itemMaxBytes: 512, allowEmpty: false });
  const projectWorkspace = validateTeamworkProjectWorkspace(raw["projectWorkspace"]);
  const existingProject = requireBooleanField(code, raw["existingProject"], `${what}.existingProject`);
  const routeId = requireEnum(code, raw["route"], TEAMWORK_ROUTE_IDS, `${what}.route`);
  const skipInterview = requireBooleanField(code, raw["skipInterview"], `${what}.skipInterview`);
  const approved = requireBooleanField(code, raw["approved"], `${what}.approved`);
  const approvedAt = teamworkOptionalTimestampOrNull(raw["approvedAt"], `${what}.approvedAt`);
  const approvalToken = raw["approvalToken"] === null
    ? null
    : teamworkText(code, raw["approvalToken"], `${what}.approvalToken`, true, 512);
  if (approved && (approvedAt === null || approvalToken === null)) {
    fail(code, `${what} approved request requires approvedAt and approvalToken`);
  }
  if (!approved && (approvedAt !== null || approvalToken !== null)) {
    fail(code, `${what} unapproved request must have null approvedAt and approvalToken`);
  }
  if (approved && acceptanceCriteria.length === 0) {
    fail(code, `${what} approved request requires at least one acceptance criterion`);
  }
  const createdAt = teamworkTimestamp(raw["createdAt"], `${what}.createdAt`);
  const updatedAt = teamworkTimestamp(raw["updatedAt"], `${what}.updatedAt`);
  return {
    version: 1,
    runId,
    goal,
    rawRequest,
    promptDraft,
    scope,
    objectives,
    acceptanceCriteria,
    shortcuts,
    integrityMode,
    forbidden,
    projectWorkspace,
    existingProject,
    route: routeId,
    skipInterview,
    approved,
    approvedAt,
    approvalToken,
    createdAt,
    updatedAt,
  };
}

export function validateTeamworkRequest(request: unknown): TeamworkRequestArtifact {
  return validateTeamworkRequestObject(request, "teamwork request");
}

export function buildTeamworkPromptDraft(input: {
  goal: string;
  scope: string;
  objectives: readonly string[];
  acceptanceCriteria: readonly string[];
  forbidden: readonly string[];
  integrityMode: TeamworkIntegrityMode;
  projectWorkspace: string;
}): string {
  const lines: string[] = [input.goal.trim(), ""];
  if (input.scope.trim() !== "") lines.push(input.scope.trim());
  if (input.projectWorkspace.trim() !== "") lines.push(`Working directory: ${input.projectWorkspace}`);
  lines.push(`Integrity mode: ${input.integrityMode}`, "The team must NOT:");
  for (const item of input.forbidden) lines.push(`- ${item}`);
  lines.push("", "## Requirements");
  if (input.objectives.length === 0) {
    lines.push("### R1.", input.goal.trim());
  } else {
    input.objectives.forEach((objective, index) => {
      lines.push(`### R${index + 1}.`, objective.trim());
    });
  }
  lines.push("", "## Acceptance Criteria");
  if (input.acceptanceCriteria.length === 0) {
    lines.push("- [ ] Complete the stated goal with verifiable evidence.");
  } else {
    for (const criterion of input.acceptanceCriteria) lines.push(`- [ ] ${criterion.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

export function buildTeamworkRequestDraft(input: TeamworkRequestDraftInput): TeamworkRequestArtifact {
  const now = input.now ?? new Date().toISOString();
  const route =
    input.route === undefined
      ? selectTeamworkRoute(input.rawRequest)
      : (teamworkRouteById(input.route) ?? teamworkRouteByTypeName(input.route));
  if (route === undefined) fail("invalid_input", `unknown teamwork route: ${boundedEcho(input.route)}`);
  if (route.legacy && !requestAsksForRoute(input.rawRequest, route)) {
    fail("invalid_input", `legacy route ${route.typeName} requires explicit opt-in by exact TypeName`);
  }
  const integrity = resolveTeamworkIntegrity(input.shortcuts, `${input.rawRequest}\n${input.goal}`);
  const scope = input.scope ?? route.description;
  const skipInterview = input.skipInterview === true;
  const objectives = input.objectives ?? (skipInterview ? [input.goal] : []);
  const acceptanceCriteria =
    input.acceptanceCriteria ?? (skipInterview ? [`Complete the request with verifiable evidence: ${input.goal}`] : []);
  const promptDraft = buildTeamworkPromptDraft({
    goal: input.goal,
    scope,
    objectives,
    acceptanceCriteria,
    forbidden: integrity.forbidden,
    integrityMode: integrity.mode,
    projectWorkspace: input.projectWorkspace,
  });
  return {
    version: 1,
    runId: input.runId,
    goal: input.goal,
    rawRequest: input.rawRequest,
    promptDraft,
    scope,
    objectives,
    acceptanceCriteria,
    shortcuts: integrity.shortcuts,
    integrityMode: integrity.mode,
    forbidden: [...integrity.forbidden],
    projectWorkspace: validateTeamworkProjectWorkspace(input.projectWorkspace),
    existingProject: input.existingProject === true,
    route: route.id,
    skipInterview,
    approved: false,
    approvedAt: null,
    approvalToken: null,
    createdAt: now,
    updatedAt: now,
  };
}

function teamworkArtifactDir(runDir: string, options: StoreOptions | undefined, create: boolean): string | null {
  const dir = assertContainedRunDir(runDir, options);
  const tdir = join(dir, "teamwork");
  assertNoSymlinkComponents(dir, tdir);
  if (!create) {
    if (!pathExistsLstat(tdir)) return null;
    return tdir;
  }
  ensureDirectoryWithin(dir, tdir);
  return tdir;
}

function teamworkWriteJson(filePath: string, value: unknown): void {
  assertFileSafe(filePath);
  const content = `${JSON.stringify(value, null, 2)}\n`;
  writeTextAtomic(filePath, content);
}

function teamworkWriteText(filePath: string, content: string): void {
  assertFileSafe(filePath);
  writeTextAtomic(filePath, content);
}

function teamworkReadJsonOptional(filePath: string, invalidCode: RunErrorCode, what: string): unknown {
  let content: string;
  try {
    content = readTextNoFollow(filePath, invalidCode);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return undefined;
    throw error;
  }
  try {
    return JSON.parse(content) as unknown;
  } catch {
    fail(invalidCode, `stored ${what} is corrupt: ${filePath}`);
  }
}

function renderRequestMarkdown(request: TeamworkRequestArtifact): string {
  const lines = [
    `# Original User Request`,
    "",
    request.rawRequest.trim(),
    "",
    `## Prompt Draft`,
    "",
    request.promptDraft.trim(),
    "",
    `Integrity mode: ${request.integrityMode}`,
    `Approved: ${request.approved ? "yes" : "no"}`,
  ];
  if (request.approvedAt !== null) lines.push(`Approved at: ${request.approvedAt}`);
  lines.push(`Working directory: ${request.projectWorkspace}`);
  return `${lines.join("\n")}\n`;
}

export function loadTeamworkRequest(runDir: string, options?: StoreOptions): TeamworkRequestArtifact | undefined {
  const tdir = teamworkArtifactDir(runDir, options, false);
  if (tdir === null) return undefined;
  const raw = teamworkReadJsonOptional(join(tdir, "request.json"), "invalid_request", "teamwork request.json");
  if (raw === undefined) return undefined;
  return validateTeamworkRequest(raw);
}

/**
 * Write the Phase 1 request artifact. Once approved, the artifact is
 * immutable: any differing rewrite fails closed (`invalid_request`).
 */
export function writeTeamworkRequest(
  runDir: string,
  request: unknown,
  options?: StoreOptions,
): TeamworkRequestArtifact {
  const validated = validateTeamworkRequest(request);
  const handle = loadRun(runDir, options);
  if (validated.runId !== handle.runId) {
    fail("invalid_request", `request.runId ${validated.runId} does not match run ${handle.runId}`);
  }
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  const requestPath = join(tdir, "request.json");
  const existingRaw = teamworkReadJsonOptional(requestPath, "invalid_request", "teamwork request.json");
  if (existingRaw !== undefined) {
    const existing = validateTeamworkRequest(existingRaw);
    if (existing.approved && canonicalJson(existing) !== canonicalJson(validated)) {
      fail("invalid_request", "approved teamwork request is immutable; create a new run for a different request");
    }
  }
  if (byteLength(`${JSON.stringify(validated, null, 2)}\n`) > TEAMWORK_MAX_REQUEST_BYTES) {
    fail("invalid_request", `teamwork request exceeds the ${TEAMWORK_MAX_REQUEST_BYTES}-byte cap`);
  }
  teamworkWriteJson(requestPath, validated);
  const reqMd = renderRequestMarkdown(validated);
  teamworkWriteText(join(tdir, "ORIGINAL_REQUEST.md"), reqMd);
  teamworkWriteText(join(tdir, "REQUEST.md"), reqMd);
  teamworkWriteText(join(tdir, "prompt_draft.md"), `${validated.promptDraft.trim()}\n`);
  return validated;
}

/** Identifies exactly this draft, so an approval can name what the person read. */
export function teamworkRequestRevision(request: TeamworkRequestArtifact): string {
  return createHash("sha256").update(canonicalJson(request)).digest("hex").slice(0, 24);
}

/** Explicit single-confirmation approval: records timestamp + token, immutable after. */
export function approveTeamworkRequest(
  runDir: string,
  options?: StoreOptions & { approvalToken?: string; now?: string },
): TeamworkRequestArtifact {
  const existing = loadTeamworkRequest(runDir, options);
  if (existing === undefined) fail("not_found", "teamwork request.json does not exist; write a request draft first");
  if (existing.approved) return existing;
  if (existing.acceptanceCriteria.length === 0) {
    fail("invalid_request", "cannot approve request without at least one acceptance criterion");
  }
  const now = options?.now ?? new Date().toISOString();
  const token =
    options?.approvalToken !== undefined && options.approvalToken.trim() !== ""
      ? options.approvalToken
      : `tw-${randomBytes(12).toString("hex")}`;
  if (token.startsWith("skip-interview-") && existing.skipInterview !== true) {
    fail("invalid_request", "skip approval token requires the verified leading [skip-interview] request parameter");
  }
  const approved: TeamworkRequestArtifact = {
    ...existing,
    approved: true,
    approvedAt: teamworkTimestamp(now, "approvedAt"),
    approvalToken: token,
    updatedAt: teamworkTimestamp(now, "updatedAt"),
  };
  return writeTeamworkRequest(runDir, approved, options);
}

const TEAMWORK_MILESTONE_KEYS = ["id", "title", "description", "state", "workerTracks", "dependsOn"] as const;
const TEAMWORK_WORKSTREAM_KEYS = ["trackId", "role", "title", "milestoneId", "active"] as const;
const TEAMWORK_PLAN_KEYS = [
  "version",
  "runId",
  "route",
  "executionPath",
  "integrityMode",
  "goal",
  "workspace",
  "milestones",
  "workstreams",
  "ownership",
  "dependencyGraph",
  "activeGeneration",
  "updatedAt",
] as const;

/** The keys of the plan and of every entry in it, so one answer names everything to correct. */
function requirePlanKeys(code: RunErrorCode, plan: Record<string, unknown>): void {
  const problems = [closedKeysProblem(plan, TEAMWORK_PLAN_KEYS, [], "teamwork plan")];
  for (const [field, keys] of [["milestones", TEAMWORK_MILESTONE_KEYS], ["workstreams", TEAMWORK_WORKSTREAM_KEYS]] as const) {
    const entries = plan[field];
    if (!Array.isArray(entries)) continue;
    entries.slice(0, TEAMWORK_MAX_WORKSTREAMS).forEach((entry: unknown, index) => {
      if (isRecord(entry)) problems.push(closedKeysProblem(entry, keys, [], `teamwork plan.${field}[${index}]`));
    });
  }
  const found = problems.filter((problem) => problem !== null);
  if (found.length > 0) fail(code, found.join("; "));
}

function validateTeamworkMilestone(raw: unknown, what: string): TeamworkMilestone {
  const code: RunErrorCode = "invalid_plan";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireExactKeys(code, raw, TEAMWORK_MILESTONE_KEYS, what);
  const id = requireId(code, raw["id"], `${what}.id`);
  const title = teamworkText(code, raw["title"], `${what}.title`, true, 1024);
  const description = teamworkText(code, raw["description"], `${what}.description`, false, 4096);
  const state = requireEnum(code, raw["state"], TEAMWORK_MILESTONE_STATES, `${what}.state`);
  const workerTracks = teamworkStringArray(code, raw["workerTracks"], `${what}.workerTracks`, { maxItems: 64, itemMaxBytes: 40 });
  for (const track of workerTracks) {
    if (!isValidRunId(track)) fail(code, `${what}.workerTracks contains invalid track id ${boundedEcho(track)}`);
  }
  const dependsOn = teamworkStringArray(code, raw["dependsOn"], `${what}.dependsOn`, { maxItems: 64, itemMaxBytes: 40 });
  for (const dep of dependsOn) {
    if (!isValidRunId(dep)) fail(code, `${what}.dependsOn contains invalid milestone id ${boundedEcho(dep)}`);
  }
  return { id, title, description, state, workerTracks, dependsOn };
}

function validateTeamworkWorkstream(raw: unknown, what: string): TeamworkWorkstream {
  const code: RunErrorCode = "invalid_plan";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireExactKeys(code, raw, TEAMWORK_WORKSTREAM_KEYS, what);
  const trackId = requireId(code, raw["trackId"], `${what}.trackId`);
  const role = requireEnum(code, raw["role"], TEAMWORK_ROLES, `${what}.role`);
  const title = teamworkText(code, raw["title"], `${what}.title`, true, 1024);
  const milestoneId = requireId(code, raw["milestoneId"], `${what}.milestoneId`);
  const active = requireBooleanField(code, raw["active"], `${what}.active`);
  return { trackId, role, title, milestoneId, active };
}

/** Milestones that wait for each other, directly or in a ring, would never start. */
function assertMilestonesCanStart(code: RunErrorCode, milestones: readonly TeamworkMilestone[]): void {
  let waiting = [...milestones];
  for (;;) {
    const ids = new Set(waiting.map((milestone) => milestone.id));
    const blocked = waiting.filter((milestone) => milestone.dependsOn.some((dep) => ids.has(dep)));
    if (blocked.length === 0) return;
    if (blocked.length === waiting.length) {
      fail(code, `milestones ${blocked.map((milestone) => milestone.id).join(", ")} wait for each other, so none of them can start`);
    }
    waiting = blocked;
  }
}

function validateTeamworkMilestoneList(
  code: RunErrorCode,
  raw: unknown,
): { milestones: TeamworkMilestone[]; milestoneIds: Set<string> } {
  if (!Array.isArray(raw)) fail(code, "teamwork plan.milestones must be an array");
  const milestones = raw.map((m, i) => validateTeamworkMilestone(m, `teamwork plan.milestones[${i}]`));
  if (milestones.length === 0 || milestones.length > TEAMWORK_MAX_MILESTONES) {
    fail(code, `teamwork plan.milestones must contain 1-${TEAMWORK_MAX_MILESTONES} entries`);
  }
  const milestoneIds = new Set<string>();
  for (const milestone of milestones) {
    if (milestoneIds.has(milestone.id)) fail(code, `duplicate milestone id ${milestone.id}`);
    milestoneIds.add(milestone.id);
  }
  for (const milestone of milestones) {
    for (const dep of milestone.dependsOn) {
      if (dep === milestone.id) fail(code, `milestone ${milestone.id} cannot depend on itself`);
      if (!milestoneIds.has(dep)) fail(code, `milestone ${milestone.id} depends on unknown milestone ${dep}`);
    }
  }
  assertMilestonesCanStart(code, milestones);
  return { milestones, milestoneIds };
}

function validateTeamworkWorkstreamList(
  code: RunErrorCode,
  raw: unknown,
  milestoneIds: ReadonlySet<string>,
): { workstreams: TeamworkWorkstream[]; trackIds: Set<string> } {
  if (!Array.isArray(raw)) fail(code, "teamwork plan.workstreams must be an array");
  const workstreams = raw.map((w, i) => validateTeamworkWorkstream(w, `teamwork plan.workstreams[${i}]`));
  if (workstreams.length === 0 || workstreams.length > TEAMWORK_MAX_WORKSTREAMS) {
    fail(code, `teamwork plan.workstreams must contain 1-${TEAMWORK_MAX_WORKSTREAMS} entries`);
  }
  const trackIds = new Set<string>();
  for (const ws of workstreams) {
    if (trackIds.has(ws.trackId)) fail(code, `duplicate workstream trackId ${ws.trackId}`);
    trackIds.add(ws.trackId);
    if (!milestoneIds.has(ws.milestoneId)) {
      fail(code, `workstream ${ws.trackId} references unknown milestone ${ws.milestoneId}`);
    }
  }
  return { workstreams, trackIds };
}

function validateMilestoneWorkerTracks(
  code: RunErrorCode,
  milestones: readonly TeamworkMilestone[],
  trackIds: ReadonlySet<string>,
): void {
  for (const milestone of milestones) {
    for (const track of milestone.workerTracks) {
      if (!trackIds.has(track)) fail(code, `milestone ${milestone.id} references unknown workerTrack ${track}`);
    }
  }
}

function validateOwnershipTrack(
  code: RunErrorCode,
  trackId: string,
  rawPaths: unknown,
  trackIds: ReadonlySet<string>,
): string[] {
  if (!trackIds.has(trackId)) fail(code, `teamwork plan.ownership contains unknown trackId ${boundedEcho(trackId)}`);
  if (!Array.isArray(rawPaths)) fail(code, `teamwork plan.ownership.${trackId} must be an array`);
  if (rawPaths.length > TEAMWORK_MAX_OWNED_PATHS) {
    fail(code, `teamwork plan.ownership.${trackId} exceeds ${TEAMWORK_MAX_OWNED_PATHS} paths`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawPath of rawPaths) {
    const path = normalizeTeamworkOwnedPath(rawPath, code, `teamwork plan.ownership.${trackId}`);
    if (seen.has(path)) fail(code, `teamwork plan.ownership.${trackId} lists duplicate path ${path}`);
    seen.add(path);
    normalized.push(path);
  }
  return normalized;
}

function validateOwnershipMap(
  code: RunErrorCode,
  raw: unknown,
  workstreams: readonly TeamworkWorkstream[],
  trackIds: ReadonlySet<string>,
): Record<string, string[]> {
  if (!isRecord(raw)) fail(code, "teamwork plan.ownership must be an object mapping trackId -> ownedPaths[]");
  const ownership: Record<string, string[]> = {};
  for (const [trackId, rawPaths] of Object.entries(raw)) {
    ownership[trackId] = validateOwnershipTrack(code, trackId, rawPaths, trackIds);
  }
  for (const ws of workstreams) {
    if (!Object.hasOwn(ownership, ws.trackId)) {
      fail(code, `teamwork plan.ownership is missing workstream ${ws.trackId}`);
    }
  }
  validateTeamworkOwnershipDisjointness(code, workstreams, ownership);
  return ownership;
}

function sameEntries(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((entry) => b.has(entry));
}

function validatePlanDependencyGraph(
  code: RunErrorCode,
  raw: unknown,
  milestones: readonly TeamworkMilestone[],
  milestoneIds: ReadonlySet<string>,
): Record<string, string[]> {
  if (!isRecord(raw)) fail(code, "teamwork plan.dependencyGraph must be an object");
  const dependencyGraph: Record<string, string[]> = {};
  for (const [id, rawDeps] of Object.entries(raw)) {
    if (!milestoneIds.has(id)) fail(code, `teamwork plan.dependencyGraph contains unknown milestone ${boundedEcho(id)}`);
    const deps = teamworkStringArray(code, rawDeps, `teamwork plan.dependencyGraph.${id}`, { maxItems: 64, itemMaxBytes: 40 });
    for (const dep of deps) {
      if (!milestoneIds.has(dep)) fail(code, `dependencyGraph.${id} references unknown milestone ${boundedEcho(dep)}`);
    }
    dependencyGraph[id] = deps;
  }
  for (const milestone of milestones) {
    const stated = dependencyGraph[milestone.id];
    if (stated === undefined || !Object.hasOwn(dependencyGraph, milestone.id)) {
      dependencyGraph[milestone.id] = [...milestone.dependsOn];
    } else if (!sameEntries(stated, milestone.dependsOn)) {
      fail(code, `dependencyGraph.${milestone.id} [${stated.join(", ")}] contradicts its dependsOn [${milestone.dependsOn.join(", ")}]; leave dependencyGraph out`);
    }
  }
  return dependencyGraph;
}

export function validateTeamworkPlan(plan: unknown): TeamworkProjectPlan {
  const code: RunErrorCode = "invalid_plan";
  if (!isRecord(plan)) fail(code, "teamwork plan must be an object");
  requirePlanKeys(code, plan);
  if (plan["version"] !== 1) fail(code, "teamwork plan.version must be 1");
  const runId = requireId(code, plan["runId"], "teamwork plan.runId");
  const route = requireEnum(code, plan["route"], TEAMWORK_ROUTE_IDS, "teamwork plan.route");
  const executionPath = teamworkText(code, plan["executionPath"], "teamwork plan.executionPath", true, 128);
  const integrityMode = requireEnum(code, plan["integrityMode"], TEAMWORK_INTEGRITY_MODES, "teamwork plan.integrityMode");
  const goal = teamworkText(code, plan["goal"], "teamwork plan.goal", true, MAX_GOAL_BYTES);
  const workspace = validateTeamworkProjectWorkspace(plan["workspace"]);
  const { milestones, milestoneIds } = validateTeamworkMilestoneList(code, plan["milestones"]);
  const { workstreams, trackIds } = validateTeamworkWorkstreamList(code, plan["workstreams"], milestoneIds);
  validateMilestoneWorkerTracks(code, milestones, trackIds);
  const ownership = validateOwnershipMap(code, plan["ownership"], workstreams, trackIds);
  const dependencyGraph = validatePlanDependencyGraph(code, plan["dependencyGraph"], milestones, milestoneIds);
  const activeGeneration = plan["activeGeneration"];
  if (typeof activeGeneration !== "number" || !Number.isSafeInteger(activeGeneration) || activeGeneration < 1) {
    fail(code, "teamwork plan.activeGeneration must be an integer >= 1");
  }
  const updatedAt = teamworkTimestamp(plan["updatedAt"], "teamwork plan.updatedAt");
  return {
    version: 1,
    runId,
    route,
    executionPath,
    integrityMode,
    goal,
    workspace,
    milestones,
    workstreams,
    ownership,
    dependencyGraph,
    activeGeneration,
    updatedAt,
  };
}

function renderProjectPlanMarkdown(plan: TeamworkProjectPlan): string {
  const lines = [
    `# Project Plan`,
    "",
    `Route: ${plan.route} (${plan.executionPath})`,
    `Integrity mode: ${plan.integrityMode}`,
    `Workspace: ${plan.workspace}`,
    `Generation: ${plan.activeGeneration}`,
    "",
    "## Milestones",
  ];
  for (const milestone of plan.milestones) {
    lines.push(`- ${milestone.id}: ${milestone.title} [${milestone.state}] tracks=${milestone.workerTracks.join(",") || "-"} dependsOn=${milestone.dependsOn.join(",") || "-"}`);
  }
  lines.push("", "## Workstreams");
  for (const ws of plan.workstreams) {
    lines.push(`- ${ws.trackId}: ${ws.title} role=${ws.role} milestone=${ws.milestoneId} active=${ws.active} ownedPaths=${(plan.ownership[ws.trackId] ?? []).join(",") || "-"}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderPeersMarkdown(plan: TeamworkProjectPlan): string {
  const lines = ["# Peers", "", "| track | role | milestone | active | owned files |", "| --- | --- | --- | --- | --- |"];
  for (const ws of plan.workstreams) {
    lines.push(`| ${ws.trackId} | ${ws.role} | ${ws.milestoneId} | ${ws.active ? "yes" : "no"} | ${(plan.ownership[ws.trackId] ?? []).join(", ") || "-"} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function loadTeamworkPlan(runDir: string, options?: StoreOptions): TeamworkProjectPlan | undefined {
  const tdir = teamworkArtifactDir(runDir, options, false);
  if (tdir === null) return undefined;
  const raw = teamworkReadJsonOptional(join(tdir, "project-plan.json"), "invalid_plan", "teamwork project-plan.json");
  if (raw === undefined) return undefined;
  return validateTeamworkPlan(raw);
}

/** What the gates of a milestone judged: its task and who writes which files. */
function milestoneWork(plan: TeamworkProjectPlan, milestoneId: string): string {
  const { title, description } = plan.milestones.find((entry) => entry.id === milestoneId) ?? {};
  const tracks = plan.workstreams
    .filter((ws) => ws.milestoneId === milestoneId)
    .map((ws) => [ws.trackId, ws.role, ws.title, [...(plan.ownership[ws.trackId] ?? [])].sort((a, b) => a.localeCompare(b))] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify([title, description, tracks]);
}

function loadPreviousPlanForReconcile(
  runDir: string,
  options?: StoreOptions,
): { plan: TeamworkProjectPlan | undefined; invalidLegacy: boolean } {
  try {
    return { plan: loadTeamworkPlan(runDir, options), invalidLegacy: false };
  } catch (error) {
    if (error instanceof RunError && error.code === "invalid_plan") {
      return { plan: undefined, invalidLegacy: true };
    }
    throw error;
  }
}

function reworkedMilestoneIds(
  previous: { plan: TeamworkProjectPlan | undefined; invalidLegacy: boolean },
  plan: TeamworkProjectPlan,
  milestoneIds: ReadonlySet<string>,
): Set<string> {
  if (previous.invalidLegacy) return new Set(milestoneIds);
  if (previous.plan === undefined) return new Set();
  const prevPlan = previous.plan;
  return new Set(
    prevPlan.milestones
      .map((milestone) => milestone.id)
      .filter((id) => milestoneIds.has(id) && milestoneWork(prevPlan, id) !== milestoneWork(plan, id)),
  );
}

function reconcileMilestoneStates(
  plan: TeamworkProjectPlan,
  existingProgress: TeamworkProgressArtifact,
  reworked: ReadonlySet<string>,
): { milestones: Record<string, TeamworkMilestoneProgress>; changed: boolean } {
  const milestones: Record<string, TeamworkMilestoneProgress> = {};
  const verdictMilestones = new Set(existingProgress.gateVerdicts.map((verdict) => verdict.milestoneId));
  let changed = false;
  for (const milestone of plan.milestones) {
    const existing = existingProgress.milestones[milestone.id];
    if (existing === undefined) {
      milestones[milestone.id] = { state: "pending", attempts: 0 };
      changed = true;
    } else if (reworked.has(milestone.id) && (existing.state !== "pending" || verdictMilestones.has(milestone.id))) {
      milestones[milestone.id] = { state: "pending", attempts: existing.attempts };
      changed = true;
    } else {
      milestones[milestone.id] = existing;
    }
  }
  return { milestones, changed };
}

function reconcileTeamworkProgressForPlan(
  runDir: string,
  existingProgress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan,
  options?: StoreOptions,
): TeamworkProgressArtifact {
  if (isTerminalTeamworkPhase(existingProgress.phase)) {
    fail("invalid_plan", `plan replacement refused: run is terminal (${existingProgress.phase})`);
  }
  const milestoneIds = new Set(plan.milestones.map((milestone) => milestone.id));
  const removed = Object.keys(existingProgress.milestones).some((id) => !milestoneIds.has(id));
  const reworked = reworkedMilestoneIds(loadPreviousPlanForReconcile(runDir, options), plan, milestoneIds);
  const { milestones, changed: statesChanged } = reconcileMilestoneStates(plan, existingProgress, reworked);
  const kept =
    existingProgress.activeMilestone !== null && milestoneIds.has(existingProgress.activeMilestone)
      ? existingProgress.activeMilestone
      : (plan.milestones[0]?.id ?? null);
  const reopened = plan.milestones.find((milestone) => reworked.has(milestone.id) && milestones[milestone.id]?.state === "pending");
  const currentActive = kept !== null && milestones[kept]?.state === "passed" && reopened !== undefined ? reopened.id : kept;
  let changed = removed || statesChanged || currentActive !== existingProgress.activeMilestone;
  const nextPhase = changed && existingProgress.phase === "final_audit" ? "verifying" : existingProgress.phase;
  if (nextPhase !== existingProgress.phase) changed = true;
  const reconciled: TeamworkProgressArtifact = {
    ...existingProgress,
    phase: nextPhase,
    milestones,
    activeMilestone: currentActive,
    // A dropped milestone that comes back later is judged again.
    gateVerdicts: existingProgress.gateVerdicts.filter((verdict) => milestoneIds.has(verdict.milestoneId) && !reworked.has(verdict.milestoneId)),
    finalAudit: changed ? null : existingProgress.finalAudit,
    updatedAt: changed ? plan.updatedAt : existingProgress.updatedAt,
  };
  validateTeamworkProgress(reconciled);
  validateTeamworkProgressInvariants(runDir, reconciled, options, plan);
  return reconciled;
}

export function writeTeamworkPlan(
  runDir: string,
  plan: unknown,
  options?: StoreOptions,
): TeamworkProjectPlan {
  const validated = validateTeamworkPlan(plan);
  const handle = loadRun(runDir, options);
  if (validated.runId !== handle.runId) fail("invalid_plan", `plan.runId ${validated.runId} does not match run ${handle.runId}`);
  const request = loadTeamworkRequest(runDir, options);
  if (request?.approved !== true) {
    fail("invalid_input", "teamwork plan write refused: Phase 1 request is not approved (hard approval gate)");
  }
  if (validated.route !== request.route) {
    fail("invalid_plan", `plan route ${validated.route} does not match approved request route ${request.route}`);
  }
  if (validated.route === "iterative" && validated.milestones.length !== 1) {
    fail("invalid_plan", "the iterative route is for one self-contained change: plan exactly one milestone");
  }
  if (validated.integrityMode !== request.integrityMode) {
    fail("invalid_plan", `plan integrityMode ${validated.integrityMode} does not match approved request ${request.integrityMode}`);
  }
  if (validated.workspace !== request.projectWorkspace) {
    fail("invalid_plan", "plan workspace does not match approved request projectWorkspace");
  }
  const existingProgress = loadTeamworkProgress(runDir, options);
  const reconciledProgress =
    existingProgress === undefined
      ? undefined
      : reconcileTeamworkProgressForPlan(runDir, existingProgress, validated, options);
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  if (byteLength(`${JSON.stringify(validated, null, 2)}\n`) > TEAMWORK_MAX_PLAN_BYTES) {
    fail("invalid_plan", `teamwork plan exceeds the ${TEAMWORK_MAX_PLAN_BYTES}-byte cap`);
  }
  teamworkWriteJson(join(tdir, "project-plan.json"), validated);
  teamworkWriteText(join(tdir, "PROJECT_PLAN.md"), renderProjectPlanMarkdown(validated));
  teamworkWriteText(join(tdir, "PEERS.md"), renderPeersMarkdown(validated));
  if (reconciledProgress !== undefined) {
    writeTeamworkProgress(runDir, reconciledProgress, options);
  }
  return validated;
}

function validateTeamworkGateVerdictRecord(raw: unknown, what: string): TeamworkGateVerdictRecord {
  const code: RunErrorCode = "invalid_progress";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireClosedKeys(
    code,
    raw,
    ["milestoneId", "gate", "verdict", "mode", "evidence", "at"],
    ["treeHash"],
    what,
  );
  const milestoneId = requireId(code, raw["milestoneId"], `${what}.milestoneId`);
  const gate = requireEnum(code, raw["gate"], TEAMWORK_GATES, `${what}.gate`);
  const verdict = requireEnum(code, raw["verdict"], TEAMWORK_GATE_VERDICTS, `${what}.verdict`);
  const mode = requireEnum(code, raw["mode"], TEAMWORK_INTEGRITY_MODES, `${what}.mode`);
  const evidence = teamworkText(code, raw["evidence"], `${what}.evidence`, true, TEAMWORK_MAX_ARTIFACT_BYTES);
  const at = teamworkTimestamp(raw["at"], `${what}.at`);
  const record: TeamworkGateVerdictRecord = { milestoneId, gate, verdict, mode, evidence, at };
  if (raw["treeHash"] !== undefined) {
    record.treeHash = teamworkText(code, raw["treeHash"], `${what}.treeHash`, true, 256);
  }
  return record;
}

function validateTeamworkFinalAudit(raw: unknown, what: string): TeamworkFinalAuditRecord {
  const code: RunErrorCode = "invalid_progress";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireExactKeys(code, raw, ["gate", "verdict", "mode", "evidence", "at"], what);
  const gate = requireEnum(code, raw["gate"], ["victory_auditor", "final_gate"] as const, `${what}.gate`);
  const verdict = requireEnum(code, raw["verdict"], ["PASS", "FAIL"] as const, `${what}.verdict`);
  const mode = requireEnum(code, raw["mode"], TEAMWORK_INTEGRITY_MODES, `${what}.mode`);
  const evidence = teamworkText(code, raw["evidence"], `${what}.evidence`, true, TEAMWORK_MAX_ARTIFACT_BYTES);
  const at = teamworkTimestamp(raw["at"], `${what}.at`);
  return { gate, verdict, mode, evidence, at };
}

function validateProgressMilestones(
  code: RunErrorCode,
  raw: unknown,
): Record<string, TeamworkMilestoneProgress> {
  if (!isRecord(raw)) fail(code, "teamwork progress.milestones must be an object");
  const milestones: Record<string, TeamworkMilestoneProgress> = {};
  for (const [id, rawEntry] of Object.entries(raw)) {
    if (!isValidRunId(id)) fail(code, `invalid milestone id in progress: ${boundedEcho(id)}`);
    if (!isRecord(rawEntry)) fail(code, `progress.milestones.${id} must be an object`);
    requireExactKeys(code, rawEntry, ["state", "attempts"], `progress.milestones.${id}`);
    const state = requireEnum(code, rawEntry["state"], TEAMWORK_MILESTONE_STATES, `progress.milestones.${id}.state`);
    const attempts = rawEntry["attempts"];
    if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > 1000) {
      fail(code, `progress.milestones.${id}.attempts must be an integer 0..1000`);
    }
    milestones[id] = { state, attempts };
  }
  return milestones;
}

function validateProgressGateVerdicts(code: RunErrorCode, raw: unknown): TeamworkGateVerdictRecord[] {
  if (!Array.isArray(raw)) fail(code, "teamwork progress.gateVerdicts must be an array");
  if (raw.length > 512) fail(code, "teamwork progress.gateVerdicts exceeds 512 entries");
  return raw.map((v, i) => validateTeamworkGateVerdictRecord(v, `teamwork progress.gateVerdicts[${i}]`));
}

export function validateTeamworkProgress(progress: unknown): TeamworkProgressArtifact {
  const code: RunErrorCode = "invalid_progress";
  if (!isRecord(progress)) fail(code, "teamwork progress must be an object");
  requireExactKeys(
    code,
    progress,
    [
      "version",
      "runId",
      "phase",
      "activeMilestone",
      "milestones",
      "generation",
      "repairIterations",
      "deadEnds",
      "gateVerdicts",
      "finalAudit",
      "updatedAt",
    ],
    "teamwork progress",
  );
  if (progress["version"] !== 1) fail(code, "teamwork progress.version must be 1");
  const runId = requireId(code, progress["runId"], "teamwork progress.runId");
  const phase = requireEnum(code, progress["phase"], TEAMWORK_PHASES, "teamwork progress.phase");
  const activeMilestoneRaw = progress["activeMilestone"];
  const activeMilestone =
    activeMilestoneRaw === null ? null : requireId(code, activeMilestoneRaw, "teamwork progress.activeMilestone");
  const milestones = validateProgressMilestones(code, progress["milestones"]);
  const generation = progress["generation"];
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    fail(code, "teamwork progress.generation must be an integer >= 1");
  }
  const repairIterations = progress["repairIterations"];
  if (
    typeof repairIterations !== "number" ||
    !Number.isSafeInteger(repairIterations) ||
    repairIterations < 0 ||
    repairIterations > TEAMWORK_MAX_REPAIR_ITERATIONS
  ) {
    fail(code, `teamwork progress.repairIterations must be an integer 0..${TEAMWORK_MAX_REPAIR_ITERATIONS}`);
  }
  const deadEnds = teamworkStringArray(code, progress["deadEnds"], "teamwork progress.deadEnds", { maxItems: 128, itemMaxBytes: 2048 });
  const gateVerdicts = validateProgressGateVerdicts(code, progress["gateVerdicts"]);
  const finalAuditRaw = progress["finalAudit"];
  const finalAudit = finalAuditRaw === null ? null : validateTeamworkFinalAudit(finalAuditRaw, "teamwork progress.finalAudit");
  const updatedAt = teamworkTimestamp(progress["updatedAt"], "teamwork progress.updatedAt");
  return {
    version: 1,
    runId,
    phase,
    activeMilestone,
    milestones,
    generation,
    repairIterations,
    deadEnds,
    gateVerdicts,
    finalAudit,
    updatedAt,
  };
}

function renderProgressMarkdown(progress: TeamworkProgressArtifact): string {
  const lines = [
    `# Progress`,
    "",
    `Phase: ${progress.phase}`,
    `Active milestone: ${progress.activeMilestone ?? "-"}`,
    `Orchestrator generation: ${progress.generation}`,
    `Repair iterations: ${progress.repairIterations}/${TEAMWORK_MAX_REPAIR_ITERATIONS}`,
    "",
    "## Milestones",
  ];
  for (const [id, entry] of Object.entries(progress.milestones)) {
    lines.push(`- ${id}: ${entry.state} attempts=${entry.attempts}`);
  }
  if (progress.finalAudit !== null) {
    lines.push("", `## Final audit`, `${progress.finalAudit.gate}: ${progress.finalAudit.verdict} (mode ${progress.finalAudit.mode})`, "", progress.finalAudit.evidence);
  }
  if (progress.deadEnds.length > 0) {
    lines.push("", "## Dead ends");
    for (const deadEnd of progress.deadEnds) lines.push(`- ${deadEnd}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderBriefingMarkdown(
  request: TeamworkRequestArtifact | undefined,
  progress: TeamworkProgressArtifact,
): string {
  const lines = [
    "# Briefing",
    "",
    "## Mission",
    request?.goal ?? "(no approved request yet)",
    "## Project Status",
    `phase=${progress.phase} milestone=${progress.activeMilestone ?? "-"} generation=${progress.generation}`,
    "## Artifact Index",
    "- request.json / ORIGINAL_REQUEST.md / prompt_draft.md",
    "- project-plan.json / PROJECT_PLAN.md / PEERS.md",
    "- progress.json / progress.md",
    "- GATE_RESULT.md / handoff.md / BRIEFING.md",
  ];
  if (request !== undefined) {
    lines.push(`## Integrity Mode`, request.integrityMode, "", ...request.forbidden.map((item) => `- must NOT: ${item}`));
  }
  return `${lines.join("\n")}\n`;
}

function teamworkRequiredGatesForRoute(routeId: TeamworkRouteId): readonly TeamworkGateName[] {
  switch (routeId) {
    case "general":
      return ["test_writer", "reviewer", "challenger", "auditor"];
    case "iterative":
      return ["test_writer", "reviewer"];
    case "optimizer":
      return ["test_writer", "auditor"];
    case "swe-light":
    case "swe-project":
      return ["reviewer", "challenger", "auditor"];
    case "document":
    case "lean":
    case "proof-large":
    case "proof":
      return ["auditor"];
  }
}

export function teamworkRequiredGates(route: TeamworkRouteId): readonly TeamworkGateName[] {
  return teamworkRequiredGatesForRoute(route);
}

function resolveFinalAuditRequestedGate(route: TeamworkRouteDefinition): "victory_auditor" | "final_gate" {
  return route.requiresVictoryAudit ? "victory_auditor" : "final_gate";
}

function normalizeFinalAuditVerdict(verdict: TeamworkGateVerdict): "PASS" | "FAIL" {
  if (verdict === "PASS" || verdict === "VICTORY CONFIRMED") return "PASS";
  return "FAIL";
}

function assertMilestoneStates(plan: TeamworkProjectPlan, progress: TeamworkProgressArtifact): void {
  for (const milestone of plan.milestones) {
    if (!Object.hasOwn(progress.milestones, milestone.id)) {
      fail("invalid_progress", `progress is missing milestone state for ${milestone.id}`);
    }
  }
  for (const id of Object.keys(progress.milestones)) {
    if (!plan.milestones.some((milestone) => milestone.id === id)) {
      fail("invalid_progress", `progress contains unknown milestone ${id}`);
    }
  }
}

function validateProgressApproval(request: TeamworkRequestArtifact | undefined, progress: TeamworkProgressArtifact): void {
  const phaseNeedsApproval =
    progress.phase !== "scoping" &&
    progress.phase !== "awaiting_approval" &&
    progress.phase !== "aborted" &&
    progress.phase !== "failed";
  if (phaseNeedsApproval && !request?.approved) {
    fail("invalid_progress", `phase ${progress.phase} refused: Phase 1 request is not approved`);
  }
}

function validateCompletedProgress(
  progress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan,
  request: TeamworkRequestArtifact | undefined,
): void {
  for (const milestone of plan.milestones) {
    if (progress.milestones[milestone.id]?.state !== "passed" || !milestonePassedByGates(plan.route, progress, milestone.id)) {
      fail("invalid_progress", `completed requires milestone ${milestone.id} in state passed with passing route gate records`);
    }
  }
  const finalAudit = progress.finalAudit;
  if (finalAudit?.verdict !== "PASS") {
    fail("invalid_progress", "completed requires a recorded final audit PASS verdict with verbatim evidence");
  }
  if (request?.integrityMode !== finalAudit.mode) {
    fail("invalid_progress", "completed final audit mode must match the approved request integrity mode");
  }
  const route = teamworkRouteById(plan.route);
  if (route === undefined) return;
  const expectedGate = resolveFinalAuditRequestedGate(route);
  if (finalAudit.gate !== expectedGate) {
    fail(
      "invalid_progress",
      `completed requires final audit gate ${expectedGate} for route ${route.id} (got ${finalAudit.gate})`,
    );
  }
}

/** Validate state-machine invariants that every persisted write must obey. */
function validateTeamworkProgressInvariants(
  runDir: string,
  progress: TeamworkProgressArtifact,
  options?: StoreOptions,
  planOverride?: TeamworkProjectPlan,
): void {
  const handle = loadRun(runDir, options);
  if (progress.runId !== handle.runId) {
    fail("invalid_progress", `progress.runId ${progress.runId} does not match run ${handle.runId}`);
  }
  const request = loadTeamworkRequest(runDir, options);
  const plan = planOverride ?? loadTeamworkPlan(runDir, options);
  if (plan !== undefined) assertMilestoneStates(plan, progress);
  validateProgressApproval(request, progress);
  const planRequired =
    progress.phase === "verifying" || progress.phase === "final_audit" || progress.phase === "completed";
  if (planRequired && plan === undefined) fail("invalid_progress", `phase ${progress.phase} requires a project plan`);
  validateProgressFinalAuditState(progress, plan);
  if (progress.phase === "completed" && plan !== undefined) {
    validateCompletedProgress(progress, plan, request);
  }
}

function validateProgressFinalAuditState(
  progress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan | undefined,
): void {
  if (progress.phase === "final_audit" && plan !== undefined && !allMilestonesVerified(plan, progress)) {
    fail("invalid_progress", "final_audit requires all milestones passed with passing route gate records");
  }
  const hasStalePass =
    progress.finalAudit?.verdict === "PASS" &&
    progress.phase !== "final_audit" &&
    progress.phase !== "completed";
  if (hasStalePass) {
    fail("invalid_progress", "final audit PASS requires final_audit or completed phase (stale audit evidence refused)");
  }
}

function renderDeadEndsMarkdown(deadEnds: readonly string[]): string {
  const body = deadEnds.length === 0 ? ["(none)"] : deadEnds.map((item) => "- " + item);
  return ["# Dead Ends", "", ...body].join("\n") + "\n";
}

function writeProgressArtifacts(
  runDir: string,
  tdir: string,
  progress: TeamworkProgressArtifact,
  options?: StoreOptions,
): void {
  if (byteLength(`${JSON.stringify(progress, null, 2)}\n`) > TEAMWORK_MAX_PROGRESS_BYTES) {
    fail("invalid_progress", `teamwork progress exceeds the ${TEAMWORK_MAX_PROGRESS_BYTES}-byte cap`);
  }
  teamworkWriteJson(join(tdir, "progress.json"), progress);
  const md = renderProgressMarkdown(progress);
  teamworkWriteText(join(tdir, "PROGRESS.md"), md);
  teamworkWriteText(join(tdir, "progress.md"), md);
  const request = loadTeamworkRequest(runDir, options);
  teamworkWriteText(join(tdir, "BRIEFING.md"), renderBriefingMarkdown(request, progress));
  teamworkWriteText(join(tdir, "DEAD_ENDS.md"), renderDeadEndsMarkdown(progress.deadEnds));
}

export function loadTeamworkProgress(runDir: string, options?: StoreOptions): TeamworkProgressArtifact | undefined {
  const tdir = teamworkArtifactDir(runDir, options, false);
  if (tdir === null) return undefined;
  const raw = teamworkReadJsonOptional(join(tdir, "progress.json"), "invalid_progress", "teamwork progress.json");
  if (raw === undefined) return undefined;
  return validateTeamworkProgress(raw);
}

function assertTeamworkProgressPhaseWritable(
  runDir: string,
  validated: TeamworkProgressArtifact,
  options?: StoreOptions,
): void {
  const existing = loadTeamworkProgress(runDir, options);
  if (existing === undefined || !isTerminalTeamworkPhase(existing.phase)) return;
  if (validated.phase !== existing.phase) {
    fail("invalid_progress", `terminal phase ${existing.phase} cannot transition to ${validated.phase}`);
  }
}

export function writeTeamworkProgress(
  runDir: string,
  progress: unknown,
  options?: StoreOptions,
): TeamworkProgressArtifact {
  const validated = validateTeamworkProgress(progress);
  validateTeamworkProgressInvariants(runDir, validated, options);
  assertTeamworkProgressPhaseWritable(runDir, validated, options);
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  writeProgressArtifacts(runDir, tdir, validated, options);
  return validated;
}

export interface CreateTeamworkProgressInput {
  runId: string;
  phase?: TeamworkPhase;
  plan?: TeamworkProjectPlan;
  now?: string;
}

function initialMilestoneProgress(plan: TeamworkProjectPlan): Record<string, TeamworkMilestoneProgress> {
  const out: Record<string, TeamworkMilestoneProgress> = {};
  for (const milestone of plan.milestones) {
    out[milestone.id] = { state: "pending", attempts: 0 };
  }
  return out;
}

export function createTeamworkProgress(input: CreateTeamworkProgressInput): TeamworkProgressArtifact {
  const phase = input.phase ?? "scoping";
  const now = input.now ?? new Date().toISOString();
  const milestones =
    input.plan === undefined
      ? {}
      : initialMilestoneProgress(input.plan);
  const firstMilestone = input.plan?.milestones[0]?.id ?? null;
  const progress: TeamworkProgressArtifact = {
    version: 1,
    runId: input.runId,
    phase,
    activeMilestone: firstMilestone,
    milestones,
    generation: 1,
    repairIterations: 0,
    deadEnds: [],
    gateVerdicts: [],
    finalAudit: null,
    updatedAt: now,
  };
  return validateTeamworkProgress(progress);
}

function isTerminalTeamworkPhase(phase: TeamworkPhase): boolean {
  return phase === "completed" || phase === "failed" || phase === "aborted";
}

const TEAMWORK_PHASE_TRANSITIONS: Record<TeamworkPhase, readonly TeamworkPhase[]> = {
  scoping: ["awaiting_approval", "executing", "failed", "aborted"],
  awaiting_approval: ["executing", "failed", "aborted"],
  executing: ["verifying", "rotating", "failed", "aborted"],
  verifying: ["executing", "rotating", "final_audit", "failed", "aborted"],
  rotating: ["executing", "verifying", "failed", "aborted"],
  final_audit: ["completed", "executing", "failed", "aborted"],
  completed: [],
  failed: [],
  aborted: [],
};

export function transitionTeamworkPhase(
  runDir: string,
  nextPhase: TeamworkPhase,
  options?: StoreOptions & { now?: string },
): TeamworkProgressArtifact {
  const current = loadTeamworkProgress(runDir, options);
  if (current === undefined) fail("not_found", "teamwork progress.json does not exist");
  if (current.phase === nextPhase) return current;
  if (!TEAMWORK_PHASE_TRANSITIONS[current.phase].includes(nextPhase)) {
    fail("invalid_progress", `illegal teamwork phase transition ${current.phase} -> ${nextPhase}`);
  }
  const next: TeamworkProgressArtifact = {
    ...current,
    phase: nextPhase,
    finalAudit: nextPhase === "final_audit" || nextPhase === "completed" ? current.finalAudit : null,
    updatedAt: options?.now ?? new Date().toISOString(),
  };
  const request = loadTeamworkRequest(runDir, options);
  if (nextPhase === "executing" && request?.approved !== true) {
    fail("invalid_progress", "Phase 2 execution refused: Phase 1 request is not approved");
  }
  if (nextPhase === "final_audit") {
    const plan = loadTeamworkPlan(runDir, options);
    if (plan === undefined || !allMilestonesVerified(plan, next)) {
      fail("invalid_progress", "final_audit requires all milestones passed with passing route gate records");
    }
  }
  return writeTeamworkProgress(runDir, next, options);
}

export interface TeamworkGateInput {
  milestoneId?: string;
  gate: TeamworkGateName;
  verdict: TeamworkGateVerdict;
  evidence: string;
  mode?: TeamworkIntegrityMode;
  treeHash?: string;
  at?: string;
}

export interface TeamworkGateResult {
  progress: TeamworkProgressArtifact;
  milestonePassed: boolean;
  repairCapReached: boolean;
  oscillationDetected: boolean;
  integrityViolation: boolean;
}

function latestVerdictsForMilestone(
  progress: TeamworkProgressArtifact,
  milestoneId: string,
): Map<TeamworkGateName, TeamworkGateVerdictRecord> {
  const latest = new Map<TeamworkGateName, TeamworkGateVerdictRecord>();
  for (const record of progress.gateVerdicts) {
    if (record.milestoneId === milestoneId) latest.set(record.gate, record);
  }
  return latest;
}

function isFailingGateVerdict(verdict: TeamworkGateVerdict): boolean {
  return verdict === "FAIL" || verdict === "INTEGRITY VIOLATION" || verdict === "VICTORY REJECTED";
}

function lastGateVerdictIndex(
  progress: TeamworkProgressArtifact,
  milestoneId: string,
  gate?: TeamworkGateName,
): number {
  for (let index = progress.gateVerdicts.length - 1; index >= 0; index -= 1) {
    const record = progress.gateVerdicts[index];
    if (record?.milestoneId !== milestoneId) continue;
    if (gate === undefined || record.gate === gate) return index;
  }
  return -1;
}

function milestonePassedByGates(
  routeId: TeamworkRouteId,
  progress: TeamworkProgressArtifact,
  milestoneId: string,
): boolean {
  const latest = latestVerdictsForMilestone(progress, milestoneId);
  const required = teamworkRequiredGatesForRoute(routeId);
  const lastFailureIndex = (() => {
    for (let index = progress.gateVerdicts.length - 1; index >= 0; index -= 1) {
      const record = progress.gateVerdicts[index];
      if (record?.milestoneId !== milestoneId) continue;
      if (isFailingGateVerdict(record.verdict)) return index;
    }
    return -1;
  })();
  const treeHashes = new Set<string>();
  let hasTreeHash = false;
  let missingTreeHash = false;
  for (const gate of required) {
    const record = latest.get(gate);
    if (record?.verdict !== "PASS") return false;
    if (lastGateVerdictIndex(progress, milestoneId, gate) <= lastFailureIndex) return false;
    if (record.treeHash === undefined) missingTreeHash = true;
    else {
      hasTreeHash = true;
      treeHashes.add(record.treeHash);
    }
  }
  if (treeHashes.size > 1 || (hasTreeHash && missingTreeHash)) return false;
  for (const record of latest.values()) {
    if (isFailingGateVerdict(record.verdict)) return false;
  }
  return true;
}

function allMilestonesVerified(plan: TeamworkProjectPlan, progress: TeamworkProgressArtifact): boolean {
  return plan.milestones.every(
    (milestone) =>
      progress.milestones[milestone.id]?.state === "passed" &&
      milestonePassedByGates(plan.route, progress, milestone.id),
  );
}

/** The same finding came up before, also when another one came in between. */
function sameAsEarlierVerdict(
  progress: TeamworkProgressArtifact,
  milestoneId: string,
  gate: TeamworkGateName,
  verdict: TeamworkGateVerdict,
  evidence: string,
): boolean {
  return progress.gateVerdicts.some(
    (previous) =>
      previous.milestoneId === milestoneId &&
      previous.gate === gate &&
      previous.verdict === verdict &&
      previous.evidence.trim() === evidence.trim(),
  );
}

function resolveGateMilestoneId(
  progress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan,
  requested: string | undefined,
): string {
  const milestoneId = requested ?? progress.activeMilestone ?? plan.milestones[0]?.id ?? null;
  if (milestoneId === null || !plan.milestones.some((milestone) => milestone.id === milestoneId)) {
    fail("invalid_input", `unknown milestone for gate verdict: ${boundedEcho(requested ?? "<active>")}`);
  }
  return milestoneId;
}

function addDeadEndOnce(progress: TeamworkProgressArtifact, message: string): void {
  if (!progress.deadEnds.includes(message)) progress.deadEnds.push(message);
}

function finalizeGatePhase(
  progress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan,
  isFail: boolean,
  repairCapReached: boolean,
  milestoneEntry: TeamworkMilestoneProgress,
): void {
  const allPassed = allMilestonesVerified(plan, progress);
  if (isFail && repairCapReached) {
    milestoneEntry.state = "blocked";
    progress.phase = "failed";
    return;
  }
  if (progress.phase === "failed" || progress.phase === "completed" || progress.phase === "aborted") return;
  progress.phase = allPassed ? "final_audit" : "verifying";
}

interface AppliedGateVerdict {
  updated: TeamworkProgressArtifact;
  milestonePassed: boolean;
  repairCapReached: boolean;
  oscillationDetected: boolean;
  integrityViolation: boolean;
}

function applyGateVerdictToProgress(
  previousProgress: TeamworkProgressArtifact,
  plan: TeamworkProjectPlan,
  input: TeamworkGateInput,
  verdictRecord: TeamworkGateVerdictRecord,
  milestoneId: string,
  at: string,
): AppliedGateVerdict {
  const updated: TeamworkProgressArtifact = {
    ...previousProgress,
    gateVerdicts: [...previousProgress.gateVerdicts, verdictRecord],
    finalAudit: null,
    updatedAt: at,
  };
  const milestoneEntry = updated.milestones[milestoneId] as TeamworkMilestoneProgress;
  const isFail = input.verdict !== "PASS" && input.verdict !== "VICTORY CONFIRMED";
  const isIntegrityViolation = input.verdict === "INTEGRITY VIOLATION";
  if (isFail) {
    milestoneEntry.state = "failed";
    milestoneEntry.attempts += 1;
    updated.repairIterations = Math.min(TEAMWORK_MAX_REPAIR_ITERATIONS, updated.repairIterations + 1);
  }
  const oscillationDetected =
    isFail && sameAsEarlierVerdict(previousProgress, milestoneId, input.gate, input.verdict, input.evidence);
  if (oscillationDetected) {
    addDeadEndOnce(
      updated,
      `oscillation on ${milestoneId}/${input.gate}: repeated ${input.verdict} — ${input.evidence.trim().slice(0, 240)}`,
    );
  }
  if (isIntegrityViolation) {
    addDeadEndOnce(
      updated,
      `INTEGRITY VIOLATION on ${milestoneId}/${input.gate}: milestone failed; rollback required — ${input.evidence.trim().slice(0, 240)}`,
    );
  }
  const repairCapReached = updated.repairIterations >= TEAMWORK_MAX_REPAIR_ITERATIONS;
  const milestonePassed = !isFail && milestonePassedByGates(plan.route, updated, milestoneId);
  if (milestonePassed) {
    milestoneEntry.state = "passed";
  } else if (!isFail) {
    milestoneEntry.state = "verifying";
  }
  updated.activeMilestone = milestoneId;
  finalizeGatePhase(updated, plan, isFail, repairCapReached, milestoneEntry);
  return { updated, milestonePassed, repairCapReached, oscillationDetected, integrityViolation: isIntegrityViolation };
}

export function recordTeamworkGateVerdict(
  runDir: string,
  input: TeamworkGateInput,
  options?: StoreOptions & { now?: string },
): TeamworkGateResult {
  const progress = loadTeamworkProgress(runDir, options);
  if (progress === undefined) fail("not_found", "teamwork progress.json does not exist");
  const plan = loadTeamworkPlan(runDir, options);
  if (plan === undefined) fail("invalid_progress", "gate verdict requires a project plan");
  if (progress.phase === "completed" || progress.phase === "failed" || progress.phase === "aborted") {
    fail("invalid_progress", `gate verdict refused: run is terminal (${progress.phase})`);
  }
  const request = loadTeamworkRequest(runDir, options);
  if (request?.approved !== true) {
    fail("invalid_progress", "gate verdict refused: Phase 1 request is not approved");
  }
  if (!TEAMWORK_GATE_SET.has(input.gate)) fail("invalid_input", `unknown gate ${boundedEcho(input.gate)}`);
  if (!TEAMWORK_VERDICT_SET.has(input.verdict)) fail("invalid_input", `unknown gate verdict ${boundedEcho(input.verdict)}`);
  if (input.mode !== undefined && input.mode !== request.integrityMode) {
    fail("invalid_input", `gate verdict mode ${input.mode} does not match recorded integrity mode ${request.integrityMode}`);
  }
  const evidence = teamworkText("invalid_input", input.evidence, "gate verdict evidence", true, TEAMWORK_MAX_EVIDENCE_BYTES);
  const milestoneId = resolveGateMilestoneId(progress, plan, input.milestoneId);
  const at = options?.now ?? input.at ?? new Date().toISOString();
  const verdictRecord = validateTeamworkGateVerdictRecord(
    {
      milestoneId,
      gate: input.gate,
      verdict: input.verdict,
      mode: request.integrityMode,
      evidence,
      at,
      ...(input.treeHash === undefined ? {} : { treeHash: input.treeHash }),
    },
    "gate verdict",
  );
  const applied = applyGateVerdictToProgress(progress, plan, input, verdictRecord, milestoneId, at);
  const written = writeTeamworkProgress(runDir, applied.updated, options);
  return {
    progress: written,
    milestonePassed: applied.milestonePassed,
    repairCapReached: applied.repairCapReached,
    oscillationDetected: applied.oscillationDetected,
    integrityViolation: applied.integrityViolation,
  };
}

export interface TeamworkFinalAuditInput {
  gate?: "victory_auditor" | "final_gate";
  verdict: TeamworkGateVerdict | "PASS" | "FAIL";
  evidence: string;
  mode?: TeamworkIntegrityMode;
  at?: string;
}

export function recordTeamworkFinalAudit(
  runDir: string,
  input: TeamworkFinalAuditInput,
  options?: StoreOptions & { now?: string },
): TeamworkProgressArtifact {
  const progress = loadTeamworkProgress(runDir, options);
  if (progress === undefined) fail("not_found", "teamwork progress.json does not exist");
  if (progress.phase === "completed" || progress.phase === "failed" || progress.phase === "aborted") {
    fail("invalid_progress", `final audit refused: run is terminal (${progress.phase})`);
  }
  const plan = loadTeamworkPlan(runDir, options);
  if (plan === undefined) fail("invalid_progress", "final audit requires a project plan");
  const request = loadTeamworkRequest(runDir, options);
  if (request?.approved !== true) fail("invalid_progress", "final audit refused: request is not approved");
  if (!allMilestonesVerified(plan, progress)) {
    fail("invalid_progress", "final audit requires all milestones passed with passing route gate records");
  }
  const route = teamworkRouteById(plan.route);
  if (route === undefined) fail("invalid_progress", `unknown plan route ${plan.route}`);
  const expectedGate = resolveFinalAuditRequestedGate(route);
  const requestedGate = input.gate ?? expectedGate;
  if (requestedGate !== expectedGate) {
    fail("invalid_input", `route ${route.id} requires final audit gate ${expectedGate} (got ${requestedGate})`);
  }
  if (input.mode !== undefined && input.mode !== request.integrityMode) {
    fail("invalid_input", `final audit mode ${input.mode} does not match recorded integrity mode ${request.integrityMode}`);
  }
  const normalizedVerdict = normalizeFinalAuditVerdict(input.verdict as TeamworkGateVerdict);
  const evidence = teamworkText("invalid_input", input.evidence, "final audit evidence", true, TEAMWORK_MAX_EVIDENCE_BYTES);
  const at = options?.now ?? input.at ?? new Date().toISOString();
  const finalAudit: TeamworkFinalAuditRecord = {
    gate: expectedGate,
    verdict: normalizedVerdict,
    mode: request.integrityMode,
    evidence,
    at,
  };
  const updated: TeamworkProgressArtifact = {
    ...progress,
    phase: normalizedVerdict === "PASS" ? "final_audit" : "executing",
    finalAudit,
    updatedAt: at,
  };
  const written = writeTeamworkProgress(runDir, updated, options);
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  const gateResult = `# Gate Result\n\nGate: ${expectedGate}\nVerdict: ${normalizedVerdict}\nMode: ${request.integrityMode}\n\n${evidence}\n`;
  teamworkWriteText(join(tdir, "GATE_RESULT.md"), gateResult);
  return written;
}

export function completeTeamworkRun(
  runDir: string,
  options?: StoreOptions & { now?: string },
): TeamworkProgressArtifact {
  const progress = loadTeamworkProgress(runDir, options);
  if (progress === undefined) fail("not_found", "teamwork progress.json does not exist");
  if (progress.phase === "failed" || progress.phase === "aborted") {
    fail("invalid_progress", `cannot complete teamwork run in terminal phase ${progress.phase}`);
  }
  if (progress.finalAudit?.verdict !== "PASS") {
    fail("invalid_progress", "cannot mark teamwork run completed without a recorded final audit PASS verdict");
  }
  const next: TeamworkProgressArtifact = {
    ...progress,
    phase: "completed",
    updatedAt: options?.now ?? new Date().toISOString(),
  };
  return writeTeamworkProgress(runDir, next, options);
}

export interface TeamworkRotationResult {
  progress: TeamworkProgressArtifact;
  plan: TeamworkProjectPlan;
  generation: number;
  handoffPath: string;
}

/** Deterministic milestone-orchestrator rotation: increments generation, writes artifact-only handoff. */
export function rotateTeamworkOrchestrator(
  runDir: string,
  options?: StoreOptions & { now?: string; expectedGeneration?: number },
): TeamworkRotationResult {
  const progress = loadTeamworkProgress(runDir, options);
  if (progress === undefined) fail("not_found", "teamwork progress.json does not exist");
  const plan = loadTeamworkPlan(runDir, options);
  if (plan === undefined) fail("invalid_progress", "orchestrator rotation requires a project plan");
  const request = loadTeamworkRequest(runDir, options);
  if (request?.approved !== true) fail("invalid_progress", "orchestrator rotation refused: request is not approved");
  if (progress.phase === "completed" || progress.phase === "failed" || progress.phase === "aborted") {
    fail("invalid_progress", `orchestrator rotation refused: run is ${progress.phase}`);
  }
  if (options?.expectedGeneration !== undefined && options.expectedGeneration !== progress.generation) {
    fail("invalid_input", `orchestrator rotation expected generation ${options.expectedGeneration}, found ${progress.generation}`);
  }
  const nextGeneration = progress.generation + 1;
  const now = options?.now ?? new Date().toISOString();
  const updatedPlan: TeamworkProjectPlan = {
    ...plan,
    activeGeneration: nextGeneration,
    updatedAt: now,
  };
  const validatedPlan = writeTeamworkPlan(runDir, updatedPlan, options);
  const updatedProgress: TeamworkProgressArtifact = {
    ...progress,
    generation: nextGeneration,
    phase: "rotating",
    finalAudit: null,
    updatedAt: now,
  };
  const writtenProgress = writeTeamworkProgress(runDir, updatedProgress, options);
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  const handoffContent = [
    "# Handoff",
    "",
    `Generation: ${nextGeneration}`,
    `Phase: ${writtenProgress.phase}`,
    `Active milestone: ${writtenProgress.activeMilestone ?? "-"}`,
    `Route: ${validatedPlan.route} (${validatedPlan.executionPath})`,
    `Integrity mode: ${validatedPlan.integrityMode}`,
    `Workspace: ${validatedPlan.workspace}`,
    "",
    "## Artifacts",
    "- request.json / ORIGINAL_REQUEST.md / prompt_draft.md",
    "- project-plan.json / PROJECT_PLAN.md / PEERS.md",
    "- progress.json / progress.md",
    "",
    "The successor Orchestrator starts from these artifacts only; no prior chat transcript is carried across the rotation.",
    "",
  ].join("\n");
  const handoffPath = join(tdir, "handoff.md");
  teamworkWriteText(handoffPath, handoffContent);
  return { progress: writtenProgress, plan: validatedPlan, generation: nextGeneration, handoffPath };
}

/**
 * Take back a rotation whose successor never started. Verdicts recorded in
 * between stay, and so does a plan change: with a milestone open again, the
 * final audit it interrupted no longer stands.
 */
export function undoTeamworkRotation(runDir: string, before: TeamworkProgressArtifact, options?: StoreOptions): void {
  const plan = loadTeamworkPlan(runDir, options);
  const progress = loadTeamworkProgress(runDir, options);
  if (plan === undefined || progress?.generation !== before.generation + 1) return;
  const now = new Date().toISOString();
  const stands = before.phase !== "final_audit" || allMilestonesVerified(plan, progress);
  const resumed = stands ? { phase: before.phase, finalAudit: before.finalAudit } : { phase: "verifying" as const, finalAudit: null };
  writeTeamworkPlan(runDir, { ...plan, activeGeneration: before.generation, updatedAt: now }, options);
  writeTeamworkProgress(
    runDir,
    {
      ...progress,
      generation: before.generation,
      ...(progress.phase === "rotating" ? resumed : {}),
      updatedAt: now,
    },
    options,
  );
}

function validateTeamworkSessionRecord(raw: unknown, what: string): TeamworkSessionRecord {
  const code: RunErrorCode = "invalid_session";
  if (!isRecord(raw)) fail(code, `${what} must be an object`);
  requireExactKeys(
    code,
    raw,
    [
      "sessionID",
      "role",
      "agentId",
      "depth",
      "generation",
      "workspace",
      "ownedPaths",
      "readOnly",
      "scratchDir",
      "milestoneId",
      "createdAt",
      "retired",
    ],
    what,
  );
  const sessionID = teamworkText(code, raw["sessionID"], `${what}.sessionID`, true, 256);
  if (hasControlChars(sessionID)) fail(code, `${what}.sessionID must not contain control characters`);
  const role = requireEnum(code, raw["role"], TEAMWORK_ROLES, `${what}.role`);
  const agentIdRaw = raw["agentId"];
  if (typeof agentIdRaw !== "string" || !TEAMWORK_AGENT_ID_PATTERN.test(agentIdRaw)) {
    fail(code, `${what}.agentId is invalid`);
  }
  const depth = raw["depth"];
  if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0 || depth > TEAMWORK_MAX_DEPTH) {
    fail(code, `${what}.depth must be an integer 0..${TEAMWORK_MAX_DEPTH}`);
  }
  const generation = raw["generation"];
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    fail(code, `${what}.generation must be an integer >= 0`);
  }
  const workspace = validateTeamworkProjectWorkspace(raw["workspace"]);
  if (!Array.isArray(raw["ownedPaths"])) fail(code, `${what}.ownedPaths must be an array`);
  if (raw["ownedPaths"].length > TEAMWORK_MAX_OWNED_PATHS) {
    fail(code, `${what}.ownedPaths exceeds ${TEAMWORK_MAX_OWNED_PATHS} entries`);
  }
  const ownedPaths = raw["ownedPaths"].map((path) => normalizeTeamworkOwnedPath(path, code, `${what}.ownedPaths`));
  const readOnly = requireBooleanField(code, raw["readOnly"], `${what}.readOnly`);
  const scratchDir = teamworkText(code, raw["scratchDir"], `${what}.scratchDir`, true, 4096);
  if (!isAbsolute(scratchDir)) fail(code, `${what}.scratchDir must be absolute`);
  if (hasControlChars(scratchDir)) fail(code, `${what}.scratchDir must not contain control characters`);
  const milestoneIdRaw = raw["milestoneId"];
  const milestoneId = milestoneIdRaw === null ? null : requireId(code, milestoneIdRaw, `${what}.milestoneId`);
  const createdAt = teamworkTimestamp(raw["createdAt"], `${what}.createdAt`);
  const retired = requireBooleanField(code, raw["retired"], `${what}.retired`);
  return {
    sessionID,
    role,
    agentId: agentIdRaw,
    depth,
    generation,
    workspace,
    ownedPaths,
    readOnly,
    scratchDir: resolve(scratchDir),
    milestoneId,
    createdAt,
    retired,
  };
}

export function validateTeamworkSessionMap(map: unknown): TeamworkSessionMap {
  const code: RunErrorCode = "invalid_session";
  if (!isRecord(map)) fail(code, "teamwork session map must be an object");
  requireExactKeys(code, map, ["version", "runId", "sessions", "updatedAt"], "teamwork session map");
  if (map["version"] !== 1) fail(code, "teamwork session map.version must be 1");
  const runId = requireId(code, map["runId"], "teamwork session map.runId");
  const sessionsRaw = map["sessions"];
  if (!isRecord(sessionsRaw)) fail(code, "teamwork session map.sessions must be an object");
  const sessions: Record<string, TeamworkSessionRecord> = {};
  for (const [sessionID, raw] of Object.entries(sessionsRaw)) {
    const record = validateTeamworkSessionRecord(raw, `teamwork session ${boundedEcho(sessionID)}`);
    if (record.sessionID !== sessionID) {
      fail(code, `session map key ${boundedEcho(sessionID)} does not match record sessionID ${boundedEcho(record.sessionID)}`);
    }
    sessions[sessionID] = record;
  }
  if (Object.keys(sessions).length > 1024) fail(code, "teamwork session map exceeds 1024 entries");
  const updatedAt = teamworkTimestamp(map["updatedAt"], "teamwork session map.updatedAt");
  return { version: 1, runId, sessions, updatedAt };
}

export function loadTeamworkSessionMap(runDir: string, options?: StoreOptions): TeamworkSessionMap | undefined {
  const tdir = teamworkArtifactDir(runDir, options, false);
  if (tdir === null) return undefined;
  const raw = teamworkReadJsonOptional(join(tdir, "sessions.json"), "invalid_session", "teamwork sessions.json");
  if (raw === undefined) return undefined;
  return validateTeamworkSessionMap(raw);
}

export function writeTeamworkSessionMap(
  runDir: string,
  map: unknown,
  options?: StoreOptions,
): TeamworkSessionMap {
  const validated = validateTeamworkSessionMap(map);
  const handle = loadRun(runDir, options);
  if (validated.runId !== handle.runId) fail("invalid_session", `session map runId ${validated.runId} does not match run ${handle.runId}`);
  const tdir = teamworkArtifactDir(runDir, options, true) as string;
  if (byteLength(`${JSON.stringify(validated, null, 2)}\n`) > TEAMWORK_MAX_SESSIONS_BYTES) {
    fail("invalid_session", `teamwork session map exceeds the ${TEAMWORK_MAX_SESSIONS_BYTES}-byte cap`);
  }
  teamworkWriteJson(join(tdir, "sessions.json"), validated);
  return validated;
}

function ensureTeamworkSessionMap(runDir: string, options?: StoreOptions): TeamworkSessionMap {
  const handle = loadRun(runDir, options);
  const existing = loadTeamworkSessionMap(runDir, options);
  return existing ?? { version: 1, runId: handle.runId, sessions: {}, updatedAt: new Date().toISOString() };
}

export function registerTeamworkSession(
  runDir: string,
  record: unknown,
  options?: StoreOptions & { now?: string },
): TeamworkSessionMap {
  const validated = validateTeamworkSessionRecord(record, "teamwork session");
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    const map = ensureTeamworkSessionMap(dir, options);
    const updated: TeamworkSessionMap = {
      ...map,
      sessions: { ...map.sessions, [validated.sessionID]: validated },
      updatedAt: options?.now ?? new Date().toISOString(),
    };
    return writeTeamworkSessionMap(dir, updated, options);
  });
}

export function retireTeamworkSession(
  runDir: string,
  sessionID: string,
  options?: StoreOptions & { now?: string },
): TeamworkSessionMap {
  if (typeof sessionID !== "string" || sessionID.trim() === "") fail("invalid_input", "sessionID must be non-empty");
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    const map = ensureTeamworkSessionMap(dir, options);
    const existing = map.sessions[sessionID];
    if (existing === undefined) fail("not_found", `teamwork session not found: ${boundedEcho(sessionID)}`);
    const updated: TeamworkSessionMap = {
      ...map,
      sessions: { ...map.sessions, [sessionID]: { ...existing, retired: true } },
      updatedAt: options?.now ?? new Date().toISOString(),
    };
    return writeTeamworkSessionMap(dir, updated, options);
  });
}

/** Per-agent scratch directories live under the XDG run dir, never the project root. */
export function teamworkScratchDir(runDir: string, agentId: string, options?: StoreOptions): string {
  if (typeof agentId !== "string" || !TEAMWORK_AGENT_ID_PATTERN.test(agentId)) {
    fail("invalid_input", `invalid teamwork agent id for scratch dir: ${boundedEcho(agentId)}`);
  }
  const dir = assertContainedRunDir(runDir, options);
  const scratchRoot = join(dir, "scratch");
  ensureDirectoryWithin(dir, scratchRoot);
  const agentDir = join(scratchRoot, agentId);
  assertInside(scratchRoot, agentDir, "teamwork scratch dir");
  ensureDirectoryWithin(dir, agentDir);
  return agentDir;
}

/** Read/write a contained file inside a per-agent scratch directory (O_NOFOLLOW). */
export function teamworkScratchPath(
  runDir: string,
  agentId: string,
  relativeFile: string,
  options?: StoreOptions,
): string {
  const agentDir = teamworkScratchDir(runDir, agentId, options);
  const validated = normalizeTeamworkOwnedPath(relativeFile, "invalid_input", "scratch file");
  const target = join(agentDir, ...validated.split("/"));
  assertInside(agentDir, target, "teamwork scratch file");
  assertNoSymlinkComponents(agentDir, target);
  return target;
}

export function writeTeamworkScratchFile(
  runDir: string,
  agentId: string,
  relativeFile: string,
  content: string,
  options?: StoreOptions,
): string {
  if (typeof content !== "string") fail("invalid_input", "scratch content must be a string");
  if (byteLength(content) > TEAMWORK_MAX_ARTIFACT_BYTES) {
    fail("invalid_input", `scratch file exceeds ${TEAMWORK_MAX_ARTIFACT_BYTES} bytes`);
  }
  const target = teamworkScratchPath(runDir, agentId, relativeFile, options);
  const parent = dirname(target);
  const agentDir = teamworkScratchDir(runDir, agentId, options);
  if (parent !== agentDir) {
    assertInside(agentDir, parent, "teamwork scratch parent");
    ensureDirectoryWithin(agentDir, parent);
  }
  teamworkWriteText(target, content);
  return target;
}

export function readTeamworkScratchFile(
  runDir: string,
  agentId: string,
  relativeFile: string,
  options?: StoreOptions,
): string | undefined {
  const target = teamworkScratchPath(runDir, agentId, relativeFile, options);
  try {
    return readTextNoFollow(target, "invalid_input");
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return undefined;
    throw error;
  }
}

/** Exact H03 request-parameter parsing: only a bracket at the start is considered. */
export function parseTeamworkRequestInput(rawRequest: string): {
  skipInterview: boolean;
  goal: string;
  rawRequest: string;
} {
  if (typeof rawRequest !== "string" || rawRequest.trim() === "") {
    fail("invalid_input", "teamwork request must be a non-empty string");
  }
  const trimmedStart = rawRequest.replace(/^\s+/, "");
  if (trimmedStart.startsWith("[")) {
    const close = trimmedStart.indexOf("]");
    if (close > 0) {
      const inside = trimmedStart.slice(1, close).trim();
      if (inside === "skip-interview" || inside.startsWith("skip-interview ")) {
        const rest = trimmedStart.slice(close + 1).trim();
        return { skipInterview: true, goal: rest === "" ? rawRequest.trim() : rest, rawRequest };
      }
    }
  }
  return { skipInterview: false, goal: rawRequest.trim(), rawRequest };
}

// ---------------------------------------------------------------------------
// Conversation ownership and post times (live board, `/swarm`, `/teamwork`)
// ---------------------------------------------------------------------------

export type RunConversationMode = "swarm" | "teamwork";

/** The host conversation that started a run and acts as its coordinator or Sentinel. */
export interface RunConversation {
  version: 1;
  runId: string;
  mode: RunConversationMode;
  sessionID: string;
}

const RUN_CONVERSATION_FILE = "conversation.json";

/** Record which conversation owns a run. Overwrites: a later conversation may take a run over. */
export function writeRunConversation(
  runDir: string,
  input: { mode: RunConversationMode; sessionID: string },
  options?: StoreOptions,
): RunConversation {
  const dir = assertContainedRunDir(runDir, options);
  const sessionID = input.sessionID.trim();
  if (sessionID === "" || hasControlChars(sessionID) || byteLength(sessionID) > MAX_REGISTRY_STRING_BYTES) {
    fail("invalid_input", `invalid conversation session id: ${boundedEcho(input.sessionID)}`);
  }
  const record: RunConversation = { version: 1, runId: loadRun(dir, options).runId, mode: input.mode, sessionID };
  const target = join(dir, RUN_CONVERSATION_FILE);
  writeJsonAtomic(target, record);
  return record;
}

/** The owning conversation, or null for runs started without one (CLI, headless, older versions). */
export function loadRunConversation(runDir: string, options?: StoreOptions): RunConversation | null {
  const dir = assertContainedRunDir(runDir, options);
  const target = join(dir, RUN_CONVERSATION_FILE);
  let raw: unknown;
  try {
    raw = readJsonFile(target);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return null;
    throw error;
  }
  const record = raw as Partial<RunConversation> | null;
  if (
    record === null ||
    typeof record !== "object" ||
    record.version !== 1 ||
    typeof record.runId !== "string" ||
    typeof record.sessionID !== "string" ||
    (record.mode !== "swarm" && record.mode !== "teamwork")
  ) {
    fail("invalid_input", `invalid conversation record: ${target}`);
  }
  return { version: 1, runId: record.runId, mode: record.mode, sessionID: record.sessionID };
}

/**
 * One OpenCode process. After a crash or a reboot another program can get its
 * number, so the time the process started is part of its identity.
 */
export interface HostProcess {
  pid: number;
  /** Null where the system does not tell. */
  stamp: string | null;
}

/** Newest post addressed to a member, the newest one it was given or read, and who wakes it. */
export interface PostDelivery {
  newest: number;
  read: number;
  host: HostProcess;
}

/** Which of a session's turns still has to be reported, and who does it. */
export interface ReportDelivery extends HostProcess {
  /** Grows with every turn; a report that arrives must not settle the one after it. */
  turn?: number;
}

/**
 * What the plugin still has to hand over in a run, and which host process does
 * it. Reports and wake-ups are watched in memory; after a restart the next
 * host picks them up from here.
 */
export interface RunDelivery {
  version: 1;
  posts: Record<string, PostDelivery>;
  /** Sessions whose report nobody has received yet. */
  reports: Record<string, ReportDelivery>;
  /** Set once nothing could move the run any more. */
  stall?: RunStall;
}

/** How often a run that nothing could move was woken without a change. */
export interface RunStall {
  /** The saved progress it stopped at; any later progress ends the stall. */
  key: string;
  attempts: number;
  /** Milliseconds since the epoch of the last attempt. */
  at: number;
  /** What of the last attempt did not get out, so that only this is repeated. */
  undelivered?: StallNotice[];
}

/** A stall is told to an agent or the person, and, once waking did not help, to the board. */
export type StallNotice = "message" | "post";
const STALL_NOTICES: readonly StallNotice[] = ["message", "post"];

export interface RunDeliveryChange {
  /** A member's cursors, which only move forward. `wakes`: this process delivers the posts between them. */
  post?: { name: string; newest: number; read: number; wakes: boolean };
  /** This process reports for the session. */
  pending?: string;
  /** The report of this turn arrived, or nobody waits for it any more. */
  settled?: { sessionID: string; turn: number };
}

const RUN_DELIVERY_FILE = "delivery.json";

function processStamp(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name before the last ")" may hold spaces; the start time is field 22.
      const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return started === undefined ? null : `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${started}`;
    } catch {
      return null; // It ended just now, or /proc is hidden from us.
    }
  }
  if (process.platform === "win32") return null;
  const listed = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, env: { LC_ALL: "C", TZ: "UTC" } });
  return listed.status === 0 && listed.stdout.trim() !== "" ? listed.stdout.trim() : null;
}

let ownProcess: HostProcess | null = null;

function thisProcess(): HostProcess {
  ownProcess ??= { pid: process.pid, stamp: processStamp(process.pid) };
  return ownProcess;
}

/** Whether another live process does this, so this one must not. */
export function hostedElsewhere(host: HostProcess): boolean {
  if (host.pid === process.pid || isPidProvenDead(host.pid)) return false;
  const stamp = processStamp(host.pid);
  return stamp === null || host.stamp === null || stamp === host.stamp;
}

function isHostProcess(raw: unknown): raw is HostProcess {
  const { pid, stamp } = (raw ?? {}) as Partial<HostProcess>;
  return Number.isSafeInteger(pid) && Number(pid) > 0 && (stamp === null || typeof stamp === "string");
}

function isReportDelivery(raw: unknown): raw is ReportDelivery {
  return isHostProcess(raw) && ((raw as ReportDelivery).turn === undefined || Number.isSafeInteger((raw as ReportDelivery).turn));
}

function isPostDelivery(raw: unknown): raw is PostDelivery {
  const { newest, read, host } = (raw ?? {}) as Partial<PostDelivery>;
  return Number.isSafeInteger(newest) && Number.isSafeInteger(read) && isHostProcess(host);
}

function isRecordOf<T>(raw: unknown, holds: (value: unknown) => value is T): raw is Record<string, T> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.values(raw).every(holds);
}

function isRunStall(raw: unknown): raw is RunStall {
  const { key, attempts, at } = (raw ?? {}) as Partial<RunStall>;
  return typeof key === "string" && Number.isSafeInteger(attempts) && Number.isSafeInteger(at);
}

function parseRunDelivery(raw: unknown): RunDelivery | null {
  const { version, posts, reports, stall } = (raw ?? {}) as Partial<RunDelivery>;
  if (version !== 1 || !isRecordOf(posts, isPostDelivery) || !isRecordOf(reports, isReportDelivery)) return null;
  if (stall !== undefined && !isRunStall(stall)) return null;
  return { version, posts, reports, ...(stall === undefined ? {} : { stall }) };
}

/** Null for runs in which nobody was ever watched. */
export function loadRunDelivery(runDir: string, options?: StoreOptions): RunDelivery | null {
  const target = join(assertContainedRunDir(runDir, options), RUN_DELIVERY_FILE);
  let raw: unknown;
  try {
    raw = readJsonFile(target);
  } catch (error) {
    if (error instanceof RunError && error.code === "not_found") return null;
    throw error;
  }
  return parseRunDelivery(raw) ?? fail("invalid_input", `invalid delivery record: ${target}`);
}

/** Several host processes may serve one run, so each change is merged under the run's lock. */
export function updateRunDelivery(runDir: string, change: RunDeliveryChange, options?: StoreOptions): RunDelivery {
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    const previous = loadRunDelivery(dir, options);
    const next: RunDelivery = { version: 1, posts: { ...previous?.posts }, reports: { ...previous?.reports }, ...(previous?.stall === undefined ? {} : { stall: previous.stall }) };
    const { post, pending, settled } = change;
    if (post !== undefined) {
      const known = next.posts[post.name];
      next.posts[post.name] = {
        newest: Math.max(post.newest, known?.newest ?? 0),
        read: Math.max(post.read, known?.read ?? 0),
        host: post.wakes || known === undefined ? thisProcess() : known.host,
      };
    }
    if (pending !== undefined) next.reports[pending] = { ...thisProcess(), turn: Math.max(Date.now(), (next.reports[pending]?.turn ?? 0) + 1) };
    if (settled !== undefined) {
      const { sessionID, turn } = settled;
      if ((next.reports[sessionID]?.turn ?? 0) === turn) delete next.reports[sessionID];
    }
    if (JSON.stringify(previous) !== JSON.stringify(next)) writeJsonAtomic(join(dir, RUN_DELIVERY_FILE), next);
    return next;
  });
}

/**
 * Takes over what a stopped host process left behind. Several hosts can start
 * at once, so only the first that still finds the process it read gets it.
 */
export function claimRunDelivery(runDir: string, kind: "posts" | "reports", key: string, from: HostProcess, options?: StoreOptions): boolean {
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    const delivery = loadRunDelivery(dir, options);
    if (delivery === null) return false;
    const entry = delivery[kind][key];
    if (entry === undefined) return false;
    const owner = "host" in entry ? entry.host : entry;
    if (owner.pid !== from.pid || owner.stamp !== from.stamp) return false;
    Object.assign(owner, thisProcess());
    writeJsonAtomic(join(dir, RUN_DELIVERY_FILE), delivery);
    return true;
  });
}

const RUN_WATCH_FILE = "watch.json";

/**
 * Whether another live host process was looking after this run first; if not,
 * this one does from now on. In a file of its own: writing it is no progress.
 */
export function watchedElsewhere(runDir: string, options?: StoreOptions): boolean {
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    let watcher: unknown;
    try {
      watcher = readJsonFile(join(dir, RUN_WATCH_FILE));
    } catch (error) {
      if (!(error instanceof RunError)) throw error; // missing or damaged: written again below
    }
    if (isHostProcess(watcher)) {
      if (watcher.pid === process.pid && watcher.stamp === thisProcess().stamp) return false;
      if (hostedElsewhere(watcher)) return true;
    }
    writeJsonAtomic(join(dir, RUN_WATCH_FILE), thisProcess());
    return false;
  });
}

/** Part of the last attempt did not get out; the next one repeats that part. */
export function refundStallAttempt(runDir: string, key: string, undelivered: StallNotice[], options?: StoreOptions): void {
  const dir = assertContainedRunDir(runDir, options);
  withBoardLock(dir, () => {
    const delivery = loadRunDelivery(dir, options);
    if (delivery?.stall?.key !== key) return;
    delivery.stall.undelivered = undelivered;
    writeJsonAtomic(join(dir, RUN_DELIVERY_FILE), delivery);
  });
}

/**
 * Counts one more attempt to move a run that stopped at `key`, and returns its
 * number and what to send: the same number again while part of it did not get
 * out, and then only that part. Null when
 * it is too early for the next one, each waiting twice as long as the one
 * before, or when `limit` attempts were made. Under the run's lock, so that of
 * several hosts only one acts.
 */
export function claimStallAttempt(runDir: string, key: string, waitMs: number, limit: number, options?: StoreOptions): { attempt: number; send: readonly StallNotice[] } | null {
  const dir = assertContainedRunDir(runDir, options);
  return withBoardLock(dir, () => {
    const delivery: RunDelivery = loadRunDelivery(dir, options) ?? { version: 1, posts: {}, reports: {} };
    const known: RunStall = delivery.stall?.key === key ? delivery.stall : { key, attempts: 0, at: 0 };
    const left = STALL_NOTICES.filter((notice) => known.undelivered?.includes(notice));
    const again = left.length > 0;
    if ((known.attempts >= limit && !again) || Date.now() - known.at < waitMs * 2 ** known.attempts) return null;
    const attempt = again ? known.attempts : known.attempts + 1;
    delivery.stall = { key, attempts: attempt, at: Date.now() };
    writeJsonAtomic(join(dir, RUN_DELIVERY_FILE), delivery);
    return { attempt, send: again ? left : STALL_NOTICES };
  });
}

/**
 * Post times by seq. The append path stamps `time` on each board line (as
 * agy boards do); {@link readBoard} keeps its stable message shape, and lines
 * written by older versions are simply absent here.
 */
export function readBoardTimes(runDir: string, options?: StoreOptions): Map<number, string> {
  const dir = assertContainedRunDir(runDir, options);
  const times = new Map<number, string>();
  for (const line of readTextNoFollow(join(dir, "board.jsonl")).split("\n")) {
    if (line.trim() === "") continue;
    let entry: { seq?: unknown; time?: unknown } | null;
    try {
      entry = JSON.parse(line) as { seq?: unknown; time?: unknown } | null;
    } catch {
      break; // torn tail: readBoard owns the fail-closed verdict
    }
    if (entry === null || typeof entry.seq !== "number" || typeof entry.time !== "string") continue;
    if (Number.isFinite(Date.parse(entry.time))) times.set(entry.seq, entry.time);
  }
  return times;
}

/**
 * Runs whose approved `/teamwork` workspace is `workspaceDir`, newest first.
 * Specialist sessions work inside that workspace, which is usually another
 * project than the one that started the run, so the project key alone cannot
 * find the run from there. A damaged run is skipped: it belongs to some other
 * project's listing, which reports it. An unreadable directory is skipped too,
 * and handed to `onUnreadable` because the wanted run may be inside.
 */
export function teamworkRunDirsForWorkspace(
  workspaceDir: string,
  options?: StoreOptions,
  onUnreadable?: (dir: string, error: unknown) => void,
): string[] {
  const root = storeRootPath(options);
  const wanted = canonicalIfExists(workspaceDir);
  const found: Array<{ runDir: string; createdAt: string }> = [];
  const directories = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name))
        .map((entry) => join(dir, entry.name));
    } catch (error) {
      onUnreadable?.(dir, error);
      return [];
    }
  };
  if (!pathExistsLstat(root)) return [];
  for (const runDir of directories(root).flatMap(directories)) {
    try {
      if (!pathExistsLstat(join(runDir, "teamwork", "request.json"))) continue;
      const request = loadTeamworkRequest(runDir, options);
      if (request === undefined || canonicalIfExists(request.projectWorkspace) !== wanted) continue;
      found.push({ runDir, createdAt: request.createdAt });
    } catch (error) {
      if (!(error instanceof RunError)) onUnreadable?.(runDir, error);
    }
  }
  return found.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).map((entry) => entry.runDir);
}
