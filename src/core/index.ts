/**
 * Core domain for the greenfield rebuild (GROUND_TRUTH §4.1, §5, §8, §11).
 *
 * Run store layout (all paths confined to the XDG data home):
 *   <XDG_DATA_HOME|~/.local/share>/opencode/teamwork/<projectKey>/<runId>/
 *     run.json     { runId, projectDir, createdAt, goal? }
 *     board.jsonl  one JSON BoardMessage per line, seq starting at 1
 *     view.json    narrator view (§8), written atomically via tmp+rename
 *     plan.json    coordinator plan (§8), written atomically via tmp+rename
 *
 * projectKey rule: canonicalize the project dir with `realpathSync.native`
 * when it exists (lexical `resolve` otherwise); lowercase it; collapse every
 * run of characters outside `[a-z0-9]` to a single `-`; trim leading/trailing
 * `-` (falling back to `project`); truncate to 31 chars; append `-` plus the
 * first 8 hex chars of the SHA-256 of the canonical path. The suffix keeps
 * distinct paths that slugify alike (e.g. `a/b` vs `a-b`) apart. The result
 * always matches `^[a-z0-9-]{1,40}$`.
 *
 * Containment: store components from the XDG base downwards are `lstat`-checked
 * (symlinks refused), and any existing run dir must realpath-resolve inside the
 * canonical store root. Escapes (`..`, wrong root, symlinked components or
 * files) fail closed with {@link RunError} before any read/write.
 *
 * Wake rule (§4.1): a waiting member wakes only on messages mentioning its own
 * name, a `@prefix` of its (possibly sharded, e.g. `name-1`) name, or `@all`.
 * Mentions are a doorbell, not a CC list. Authors never wake themselves.
 *
 * Models (§5): the model roster is runtime-governed. This module encodes no
 * model ids, tiers, or aliases; {@link assertModelAvailable} only checks a
 * runtime-supplied allowance number.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const VERSION = "0.1.0";

/** Run/thread ids per GROUND_TRUTH §8: `^[a-z0-9-]{1,40}$`. */
export const ID_PATTERN = /^[a-z0-9-]{1,40}$/;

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
  | "invalid_board_message"
  | "containment"
  | "symlink"
  | "not_found"
  | "already_exists"
  | "quota_exhausted"
  | "io";

/** Typed fail-closed error for every validation/containment refusal. */
export class RunError extends Error {
  readonly code: RunErrorCode;

  constructor(code: RunErrorCode, message: string) {
    super(message);
    this.name = "RunError";
    this.code = code;
  }
}

function fail(code: RunErrorCode, message: string): never {
  throw new RunError(code, message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  const raw =
    options?.dataDir ??
    options?.xdgDataHome ??
    process.env["XDG_DATA_HOME"] ??
    join(homedir(), ".local", "share");
  if (typeof raw !== "string" || raw.trim() === "") {
    fail("invalid_input", "XDG data home must be a non-empty path");
  }
  return resolve(raw);
}

/** Canonicalize a path that exists; return it lexically resolved if absent. */
function canonicalIfExists(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return resolve(path);
    return fail("io", `cannot canonicalize path ${path}: ${errorMessage(error)}`);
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
 * Sanitized slug of the canonical project dir (rule in the module header):
 * slugified canonical path, truncated, plus an 8-hex-char SHA-256 suffix.
 */
export function projectKeyForProjectDir(projectDir: string): string {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_project_dir", "projectDir must be a non-empty string");
  }
  const canonical = canonicalIfExists(projectDir);
  const slugRaw = trimHyphensEnd(
    trimHyphensStart(canonical.toLowerCase().replace(/[^a-z0-9]+/g, "-")),
  );
  const slug = trimHyphensEnd((slugRaw === "" ? "project" : slugRaw).slice(0, 31));
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${suffix}`;
}

function assertInside(parent: string, target: string, what: string): void {
  const rel = relative(parent, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail("containment", `${what} escapes its root: ${target}`);
  }
}

/**
 * Refuse if any existing component of `target` at/below `base` is a symlink.
 * Stops at the first missing component (deeper components cannot exist).
 * `base` must already be canonical when it exists.
 */
function assertNoSymlinkComponents(base: string, target: string): void {
  assertInside(base, target, "path");
  const rel = relative(base, target);
  if (rel === "") return;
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

function ensureDirectoryWithin(base: string, dir: string): void {
  assertNoSymlinkComponents(base, dir);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    fail("io", `cannot create directory ${dir}: ${errorMessage(error)}`);
  }
  assertNoSymlinkComponents(base, dir);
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
      fail("not_found", `project dir does not exist: ${resolved}`);
    }
    fail("io", `cannot inspect project dir ${resolved}: ${errorMessage(error)}`);
  }
  if (!stats.isSymbolicLink() && !stats.isDirectory()) {
    fail("invalid_project_dir", `project dir is not a directory: ${resolved}`);
  }
  const canonical = canonicalIfExists(resolved);
  let realStats;
  try {
    realStats = statSync(canonical);
  } catch (error) {
    fail("io", `cannot inspect project dir ${resolved}: ${errorMessage(error)}`);
  }
  if (!realStats.isDirectory()) {
    fail("invalid_project_dir", `project dir is not a directory: ${resolved}`);
  }
  return canonical;
}

/** Generated run id: `run-<base36 time>-<6 hex>`; always §8-valid. */
export function generateRunId(): string {
  const id = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  if (!isValidRunId(id)) fail("io", `generated invalid run id: ${id}`);
  return id;
}

/**
 * Resolve `<store>/<projectKey>/<runId>` for a project/run without creating
 * anything. Invalid run ids (including `../` escapes) are refused.
 */
export function resolveRunDir(
  projectDir: string,
  runId: string,
  options?: StoreOptions,
): string {
  if (!isValidRunId(runId)) {
    fail("invalid_run_id", `invalid run id: ${String(runId)}`);
  }
  const base = canonicalIfExists(xdgDataHome(options));
  const key = projectKeyForProjectDir(projectDir);
  const runDir = join(base, "opencode", "teamwork", key, runId);
  assertNoSymlinkComponents(base, runDir);
  return runDir;
}

function parseRunDirSegments(resolved: string): string[] {
  const segments = resolved.split(sep).filter((part) => part.length > 0);
  if (segments.length < 4) {
    fail("containment", `runDir is not a store run dir: ${resolved}`);
  }
  const runIdSegment = segments.at(-1);
  const keySegment = segments.at(-2);
  const teamworkSegment = segments.at(-3);
  const opencodeSegment = segments.at(-4);
  if (opencodeSegment !== "opencode" || teamworkSegment !== "teamwork") {
    fail(
      "containment",
      `runDir must end with opencode/teamwork/<projectKey>/<runId>: ${resolved}`,
    );
  }
  if (runIdSegment === undefined || !isValidRunId(runIdSegment)) {
    fail("invalid_run_id", `invalid run id segment in runDir: ${resolved}`);
  }
  if (keySegment === undefined || !ID_PATTERN.test(keySegment)) {
    fail("containment", `invalid projectKey segment in runDir: ${resolved}`);
  }
  return segments;
}

function hasExplicitStoreOptions(options?: StoreOptions): boolean {
  return options?.dataDir !== undefined || options?.xdgDataHome !== undefined;
}

function runDirExists(resolved: string): boolean {
  try {
    lstatSync(resolved);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    return fail("io", `cannot inspect runDir ${resolved}: ${errorMessage(error)}`);
  }
}

function assertStoreRootRunDir(resolved: string, options?: StoreOptions): void {
  const base = canonicalIfExists(xdgDataHome(options));
  const expectedRoot = join(base, "opencode", "teamwork");
  assertInside(expectedRoot, resolved, "runDir");
  assertNoSymlinkComponents(base, resolved);
  if (runDirExists(resolved)) {
    assertInside(canonicalIfExists(expectedRoot), canonicalIfExists(resolved), "runDir");
  }
}

function assertTailComponentsUnsymlinked(segments: string[]): void {
  const tailStart = segments.length - 4;
  let current = `${sep}${segments.slice(0, tailStart).join(sep)}`;
  for (const part of segments.slice(tailStart)) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (errorCode(error) === "ENOENT") break;
      fail("io", `cannot inspect path component ${current}: ${errorMessage(error)}`);
    }
    if (stats.isSymbolicLink()) {
      fail("symlink", `refusing symlinked path component: ${current}`);
    }
  }
}

function assertRunDirIsRealDirectory(resolved: string): void {
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") fail("not_found", `run dir does not exist: ${resolved}`);
    fail("io", `cannot inspect runDir ${resolved}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink", `refusing symlinked run dir: ${resolved}`);
  if (!stats.isDirectory()) fail("containment", `runDir is not a directory: ${resolved}`);
}

/**
 * Validate an existing run dir: structural tail
 * `.../opencode/teamwork/<projectKey>/<runId>`, no symlinked store components,
 * real directory. With store options the dir must also sit under that store
 * root and realpath-resolve inside it. Returns the resolved absolute path.
 */
export function assertContainedRunDir(runDir: string, options?: StoreOptions): string {
  if (typeof runDir !== "string" || runDir.trim() === "") {
    fail("invalid_input", "runDir must be a non-empty string");
  }
  const resolved = resolve(runDir);
  const segments = parseRunDirSegments(resolved);
  if (hasExplicitStoreOptions(options)) {
    assertStoreRootRunDir(resolved, options);
  } else {
    assertTailComponentsUnsymlinked(segments);
  }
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

// ---------------------------------------------------------------------------
// Atomic writes (tmp file in the same dir + rename)
// ---------------------------------------------------------------------------

function writeTextAtomic(filePath: string, content: string): void {
  assertFileSafe(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupError) {
      fail(
        "io",
        `cannot write ${filePath} (${errorMessage(error)}); cleanup failed: ${errorMessage(cleanupError)}`,
      );
    }
    fail("io", `cannot write ${filePath}: ${errorMessage(error)}`);
  }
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
}

/** A loaded/created run: the record plus its on-disk dir. */
export interface RunHandle extends RunRecord {
  runDir: string;
}

export interface CreateRunOptions extends StoreOptions {
  runId?: string;
  goal?: string;
  now?: Date | string;
}

function parseRunRecord(raw: unknown, runDir: string): RunRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_json", `run.json in ${runDir} is not an object`);
  }
  const record = raw as Record<string, unknown>;
  const runId = record["runId"];
  const projectDir = record["projectDir"];
  const createdAt = record["createdAt"];
  const goal = record["goal"];
  if (!isValidRunId(runId)) fail("invalid_json", `run.json runId is invalid in ${runDir}`);
  const segments = resolve(runDir).split(sep).filter((part) => part.length > 0);
  if (runId !== segments.at(-1)) {
    fail("invalid_json", `run.json runId does not match its directory in ${runDir}`);
  }
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    fail("invalid_json", `run.json projectDir is invalid in ${runDir}`);
  }
  if (typeof createdAt !== "string" || createdAt.trim() === "") {
    fail("invalid_json", `run.json createdAt is invalid in ${runDir}`);
  }
  const out: RunRecord = { runId, projectDir, createdAt };
  if (goal !== undefined) {
    if (typeof goal !== "string") fail("invalid_json", `run.json goal is invalid in ${runDir}`);
    out.goal = goal;
  }
  return out;
}

function readJsonFile(filePath: string): unknown {
  assertFileSafe(filePath);
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") fail("not_found", `file does not exist: ${filePath}`);
    fail("io", `cannot read ${filePath}: ${errorMessage(error)}`);
  }
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    fail("invalid_json", `invalid JSON in ${filePath}: ${errorMessage(error)}`);
  }
}

function resolveCreateRunId(options?: CreateRunOptions): string {
  const runId = options?.runId ?? generateRunId();
  if (!isValidRunId(runId)) fail("invalid_run_id", `invalid run id: ${String(runId)}`);
  return runId;
}

function validateGoalOption(options?: CreateRunOptions): void {
  if (options?.goal !== undefined && typeof options.goal !== "string") {
    fail("invalid_input", "goal must be a string when provided");
  }
}

function resolveCreatedAt(options?: CreateRunOptions): string {
  const createdAt =
    options?.now instanceof Date ? options.now.toISOString() : (options?.now ?? new Date().toISOString());
  if (typeof createdAt !== "string" || createdAt.trim() === "") {
    fail("invalid_input", "now must be a Date or non-empty string");
  }
  return createdAt;
}

function makeRunRecord(
  runId: string,
  canonicalProject: string,
  createdAt: string,
  options?: CreateRunOptions,
): RunRecord {
  const record: RunRecord = { runId, projectDir: canonicalProject, createdAt };
  if (options?.goal !== undefined) record.goal = options.goal;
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

function mkdirRunDir(runDir: string): void {
  try {
    mkdirSync(runDir);
  } catch (error) {
    if (errorCode(error) === "EEXIST") refuseExistingRunDir(runDir);
    fail("io", `cannot create run dir ${runDir}: ${errorMessage(error)}`);
  }
}

function rollbackFailedCreate(runDir: string, error: unknown): never {
  try {
    rmSync(runDir, { recursive: true, force: true });
  } catch (cleanupError) {
    fail(
      "io",
      `createRun failed (${errorMessage(error)}); cleanup of ${runDir} failed: ${errorMessage(cleanupError)}`,
    );
  }
  if (error instanceof RunError) throw error;
  return fail("io", `cannot initialize run ${runDir}: ${errorMessage(error)}`);
}

function initializeRunDir(runDir: string, base: string, record: RunRecord): void {
  try {
    assertInside(canonicalIfExists(join(base, "opencode", "teamwork")), canonicalIfExists(runDir), "runDir");
    // Initialize the board BEFORE publishing run.json (CodeRabbit #111): once
    // run.json exists the run is discoverable/loadable, and a concurrent
    // post must never be erased by creator board initialization.
    writeTextAtomic(join(runDir, "board.jsonl"), "");
    writeJsonAtomic(join(runDir, "run.json"), record);
  } catch (error) {
    rollbackFailedCreate(runDir, error);
  }
}

/**
 * Create a run under the store: writes `run.json`
 * (`{runId, projectDir, createdAt, goal?}`) and an empty `board.jsonl`.
 * Refuses an existing run id and any symlinked store component.
 */
export function createRun(projectDir: string, options?: CreateRunOptions): RunHandle {
  const canonicalProject = canonicalProjectDir(projectDir);
  const runId = resolveCreateRunId(options);
  validateGoalOption(options);
  const createdAt = resolveCreatedAt(options);

  const base = canonicalIfExists(xdgDataHome(options));
  const key = projectKeyForProjectDir(canonicalProject);
  const projectStore = join(base, "opencode", "teamwork", key);
  const runDir = join(projectStore, runId);
  assertInside(base, runDir, "runDir");
  ensureDirectoryWithin(base, projectStore);

  const record = makeRunRecord(runId, canonicalProject, createdAt, options);
  mkdirRunDir(runDir);
  initializeRunDir(runDir, base, record);

  return { ...record, runDir };
}

/** Load and validate `run.json` from an existing contained run dir. */
export function loadRun(runDir: string, options?: StoreOptions): RunHandle {
  const dir = assertContainedRunDir(runDir, options);
  const record = parseRunRecord(readJsonFile(join(dir, "run.json")), dir);
  return { ...record, runDir: dir };
}

/**
 * All runs for a project, sorted by `createdAt` then `runId`. Symlinked
 * entries and non-run entries are skipped without following links; a missing
 * project store yields `[]`. A symlinked project store dir is refused.
 */
export function listRuns(projectDir: string, options?: StoreOptions): RunHandle[] {
  const canonicalProject = canonicalIfExists(resolve(projectDir));
  const base = canonicalIfExists(xdgDataHome(options));
  const key = projectKeyForProjectDir(canonicalProject);
  const projectStore = join(base, "opencode", "teamwork", key);
  assertNoSymlinkComponents(base, projectStore);
  let entries;
  try {
    entries = readdirSync(projectStore, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    fail("io", `cannot list runs in ${projectStore}: ${errorMessage(error)}`);
  }
  const runs: RunHandle[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!isValidRunId(entry.name)) continue;
    const candidate = join(projectStore, entry.name);
    try {
      runs.push(loadRun(candidate, options));
    } catch (error) {
      if (error instanceof RunError && (error.code === "invalid_json" || error.code === "not_found")) {
        continue;
      }
      throw error;
    }
  }
  runs.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
    return 0;
  });
  return runs;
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
  kind: BoardMessageKind;
}

export interface BoardMessageInput {
  from: string;
  text: string;
  mentions?: readonly string[];
  kind?: BoardMessageKind;
}

const MEMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function normalizeMemberName(raw: string): string {
  return raw.trim().replace(/^@/, "");
}

function requireMemberName(raw: unknown, what: string): string {
  if (typeof raw !== "string") fail("invalid_board_message", `${what} must be a string`);
  const name = normalizeMemberName(raw);
  if (!MEMBER_PATTERN.test(name)) {
    fail("invalid_board_message", `${what} is not a valid member name: ${String(raw)}`);
  }
  return name;
}

/** `@mentions` found in free text, in first-seen order, de-duplicated. */
export function mentionsFromText(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)) {
    const name = match[1];
    if (name !== undefined && !out.includes(name)) out.push(name);
  }
  return out;
}

function parseBoardLine(line: string, index: number, boardPath: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    return fail(
      "invalid_board_message",
      `invalid JSON on board line ${index + 1} of ${boardPath}: ${errorMessage(error)}`,
    );
  }
}

function boardLineRecord(raw: unknown, index: number, boardPath: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} is not an object`);
  }
  return raw as Record<string, unknown>;
}

function parseBoardMessage(
  record: Record<string, unknown>,
  index: number,
  boardPath: string,
  previousSeq: number,
): BoardMessage {
  const seq = record["seq"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq <= previousSeq) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has a non-increasing seq`);
  }
  const from = record["from"];
  if (typeof from !== "string" || from.trim() === "") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has no author`);
  }
  const text = record["text"];
  if (typeof text !== "string") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has no text`);
  }
  const mentions = record["mentions"] ?? [];
  if (!Array.isArray(mentions) || mentions.some((mention) => typeof mention !== "string")) {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has invalid mentions`);
  }
  const kind = record["kind"] ?? "message";
  if (kind !== "message" && kind !== "done") {
    fail("invalid_board_message", `board line ${index + 1} of ${boardPath} has an invalid kind`);
  }
  return {
    seq,
    from,
    text,
    mentions: mentions.filter((mention): mention is string => typeof mention === "string"),
    kind,
  };
}

function parseBoardContent(content: string, boardPath: string): BoardMessage[] {
  const messages: BoardMessage[] = [];
  let previousSeq = 0;
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const record = boardLineRecord(parseBoardLine(line, index, boardPath), index, boardPath);
    const message = parseBoardMessage(record, index, boardPath, previousSeq);
    previousSeq = message.seq;
    messages.push(message);
  }
  return messages;
}

function validateSinceSeq(sinceSeq: number): number {
  if (typeof sinceSeq !== "number" || !Number.isInteger(sinceSeq) || sinceSeq < 0) {
    fail("invalid_input", `sinceSeq must be a non-negative integer: ${String(sinceSeq)}`);
  }
  return sinceSeq;
}

/**
 * Structured `[done]` completion post (§4.1): the input whose append records
 * `{ kind: "done", mentions: ["coordinator"], text: "[done] <text>" }`.
 * Defaults the author to `coordinator`; pass a worker name for its own post.
 */
export function doneMessage(text: string, from = "coordinator"): BoardMessageInput {
  if (typeof text !== "string" || text.trim() === "") {
    fail("invalid_board_message", "done message text must be a non-empty string");
  }
  const author = requireMemberName(from, "done message author");
  const body = text.startsWith("[done]") ? text : `[done] ${text}`;
  return { from: author, text: body, mentions: ["coordinator"], kind: "done" };
}

interface ValidatedBoardInput {
  from: string;
  text: string;
  kind: BoardMessageKind;
  mentions: string[];
}

function collectMentions(input: BoardMessageInput): string[] {
  const mentions: string[] = [];
  const addMention = (raw: string): void => {
    const name = requireMemberName(raw, "mention");
    if (!mentions.includes(name)) mentions.push(name);
  };
  for (const mention of input.mentions ?? []) addMention(mention);
  for (const mention of mentionsFromText(input.text)) addMention(mention);
  return mentions;
}

function validateBoardInput(input: BoardMessageInput): ValidatedBoardInput {
  if (typeof input !== "object" || input === null) {
    fail("invalid_board_message", "board message input must be an object");
  }
  const from = requireMemberName(input.from, "message author");
  if (typeof input.text !== "string" || input.text.trim() === "") {
    fail("invalid_board_message", "message text must be a non-empty string");
  }
  const kind = input.kind ?? "message";
  if (kind !== "message" && kind !== "done") {
    fail("invalid_board_message", `invalid message kind: ${String(input.kind)}`);
  }
  return { from, text: input.text, kind, mentions: collectMentions(input) };
}

// Cross-process board lock (CodeRabbit #111 Majors; audit F7). O_APPEND
// alone does not protect seq allocation: two processes could mint the same
// seq and brick the board for later reads. The lock is an exclusive-create
// file carrying a random ownership token; contenders wait (yielding the
// CPU via Atomics.wait where available) up to the deadline and then fail
// closed. There is deliberately NO age-based stale reclamation: lock age
// cannot prove the owner exited (a paused owner resuming later would
// double-allocate), and rename-based reclaim is not replacement-safe
// (a second contender can rename a fresh lock). A crashed owner's lock
// therefore blocks appends until an operator removes it — fail-closed
// beats corrupt.
// Ownership token written into our lock file; release verifies it before
// unlinking so we never delete another process's fresh lock.
interface BoardLock {
  fd: number;
  token: string;
}

function boardLockToken(): string {
  return `${process.pid}:${randomBytes(16).toString("hex")}`;
}

const LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

function spinBoardLockWait(): void {
  // Yield ~10ms without busy-spinning (CodeRabbit #111). Atomics.wait is
  // unavailable on some host threads (e.g. Bun main thread restrictions);
  // fall back to a short bounded spin there. Either way the acquire
  // deadline bounds total wait.
  try {
    Atomics.wait(LOCK_WAIT_CELL, 0, 0, 10);
  } catch {
    const spinUntil = Date.now() + 10;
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

function acquireBoardLock(lockPath: string, noFollow: number): BoardLock {
  const lockDeadline = Date.now() + 10_000;
  for (;;) {
    const token = boardLockToken();
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      );
      try {
        writeFileSync(fd, token);
      } catch (writeError) {
        closeSync(fd);
        rmSync(lockPath, { force: true });
        fail("io", `cannot write board lock ${lockPath}: ${errorMessage(writeError)}`);
      }
      return { fd, token };
    } catch (error) {
      if (error instanceof RunError) throw error;
      if (errorCode(error) !== "EEXIST") {
        fail("io", `cannot acquire board lock ${lockPath}: ${errorMessage(error)}`);
      }
      handleBoardLockContention(lockPath, lockDeadline);
    }
  }
}

function assertBoardLockOwned(lock: BoardLock, lockPath: string): void {
  // Ownership check before append (CodeRabbit #111): if our lock file was
  // removed/replaced underneath us, appending would race another writer.
  let current: string;
  try {
    current = readFileSync(lockPath, "utf8");
  } catch (error) {
    fail("io", `board lock lost before append (${lockPath}): ${errorMessage(error)}`);
  }
  if (current !== lock.token) {
    fail("io", `board lock ownership lost before append: ${lockPath}`);
  }
}

function releaseBoardLock(lock: BoardLock, lockPath: string): void {
  closeSync(lock.fd);
  // Unlink only if the file still carries our token; never delete a
  // successor's fresh lock.
  try {
    if (readFileSync(lockPath, "utf8") === lock.token) rmSync(lockPath, { force: true });
  } catch {
    // Lock already gone (operator cleanup); nothing to release.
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

function rollbackPartialAppend(fd: number | undefined, originalSize: number | undefined): void {
  if (fd === undefined || originalSize === undefined) return;
  try {
    ftruncateSync(fd, originalSize);
  } catch {
    // Best-effort rollback; the io error reported by the caller still fails closed.
  }
}

function appendMessageToBoard(boardPath: string, flags: number, message: BoardMessage): void {
  let fd: number | undefined;
  let originalSize: number | undefined;
  try {
    fd = openSync(boardPath, flags);
    originalSize = fstatSync(fd).size;
    writeAllSync(fd, Buffer.from(`${JSON.stringify(message)}\n`, "utf8"));
  } catch (error) {
    // Roll back a partial append under the lock so the board never keeps
    // a torn record (later reads fail closed on invalid JSON).
    rollbackPartialAppend(fd, originalSize);
    fail("io", `cannot append to board ${boardPath}: ${errorMessage(error)}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function appendUnderLock(
  dir: string,
  boardPath: string,
  flags: number,
  validated: ValidatedBoardInput,
  options: StoreOptions | undefined,
  lock: BoardLock,
  lockPath: string,
): BoardMessage {
  // Re-verify ownership immediately before allocating the seq and writing:
  // if the lock file was removed/replaced while we waited, fail closed
  // instead of racing the successor (CodeRabbit #111 Major).
  assertBoardLockOwned(lock, lockPath);
  const existing = readBoard(dir, 0, options);
  const last = existing.at(-1);
  const message: BoardMessage = {
    seq: last === undefined ? 1 : last.seq + 1,
    from: validated.from,
    text: validated.text,
    mentions: validated.mentions,
    kind: validated.kind,
  };
  appendMessageToBoard(boardPath, flags, message);
  return message;
}

/**
 * Append a message with the next `seq`. Mentions are the union of the
 * explicit `mentions` and any `@tokens` in `text`. Refuses symlinked board
 * files (opened with `O_NOFOLLOW|O_APPEND|O_CREAT` after an `lstat` check).
 */
export function appendBoardMessage(
  runDir: string,
  input: BoardMessageInput,
  options?: StoreOptions,
): BoardMessage {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateBoardInput(input);

  const boardPath = join(dir, "board.jsonl");
  assertFileSafe(boardPath);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollow;
  const lockPath = `${boardPath}.lock`;
  const lock = acquireBoardLock(lockPath, noFollow);
  try {
    return appendUnderLock(dir, boardPath, flags, validated, options, lock, lockPath);
  } finally {
    releaseBoardLock(lock, lockPath);
  }
}

/** Messages with `seq > sinceSeq` (default 0 = all), in board order. */
export function readBoard(runDir: string, sinceSeq = 0, options?: StoreOptions): BoardMessage[] {
  const since = validateSinceSeq(sinceSeq);
  const dir = assertContainedRunDir(runDir, options);
  const boardPath = join(dir, "board.jsonl");
  assertFileSafe(boardPath);
  let content: string;
  try {
    content = readFileSync(boardPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    fail("io", `cannot read board ${boardPath}: ${errorMessage(error)}`);
  }
  return parseBoardContent(content, boardPath).filter((message) => message.seq > since);
}

/**
 * Doorbell test (§4.1): does `message` wake `member`? True for `@all`, an
 * exact `@member` mention, or a `@prefix` mention where the member is a
 * sharded `<prefix>-<suffix>` name (e.g. `@name` wakes `name-1`). Mentions
 * come from both the stored list and `@tokens` in the text. Comparison is
 * case-insensitive; any other mention does not wake the member.
 */
export function wakesMember(
  message: Pick<BoardMessage, "text"> & { mentions?: readonly string[] },
  member: string,
): boolean {
  const target = requireMemberName(member, "member").toLowerCase();
  const candidates = new Set<string>();
  for (const mention of message.mentions ?? []) {
    candidates.add(normalizeMemberName(mention).toLowerCase());
  }
  for (const mention of mentionsFromText(message.text)) {
    candidates.add(mention.toLowerCase());
  }
  if (candidates.has("all")) return true;
  for (const candidate of candidates) {
    if (candidate === target) return true;
    if (candidate !== "" && target.startsWith(`${candidate}-`)) return true;
  }
  return false;
}

/**
 * Messages that wake `member` after `sinceSeq`, excluding the member's own
 * posts. Call forms: `messagesFor(member, messages, sinceSeq?)`,
 * `messagesFor(member, sinceSeq, runDir)`, or `messagesFor(member, runDir,
 * sinceSeq?)`.
 */
export function messagesFor(
  member: string,
  messagesOrSinceOrRunDir: readonly BoardMessage[] | number | string,
  sinceSeqOrRunDir: number | string = 0,
): BoardMessage[] {
  const target = requireMemberName(member, "member").toLowerCase();
  let messages: readonly BoardMessage[];
  let sinceSeq: number;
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
    messages = readBoard(sinceSeqOrRunDir, validateSinceSeq(sinceSeq));
  } else if (typeof messagesOrSinceOrRunDir === "string") {
    if (typeof sinceSeqOrRunDir !== "number") {
      fail("invalid_input", "messagesFor(member, runDir, sinceSeq) requires a numeric sinceSeq");
    }
    sinceSeq = sinceSeqOrRunDir;
    messages = readBoard(messagesOrSinceOrRunDir, validateSinceSeq(sinceSeq));
  } else {
    fail("invalid_input", "messagesFor requires (member, messages, sinceSeq?), (member, sinceSeq, runDir), or (member, runDir, sinceSeq?)");
  }
  validateSinceSeq(sinceSeq);
  return messages.filter(
    (message) =>
      message.seq > sinceSeq &&
      message.from.toLowerCase() !== target &&
      wakesMember(message, member),
  );
}

/** Wake-filtered board read for a run dir. */
export function readBoardForMember(
  runDir: string,
  member: string,
  sinceSeq = 0,
  options?: StoreOptions,
): BoardMessage[] {
  return messagesFor(member, readBoard(runDir, validateSinceSeq(sinceSeq), options), sinceSeq);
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
  [key: string]: unknown;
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
  reel: { frames: unknown[]; [key: string]: unknown };
  [key: string]: unknown;
}

/** Alias matching the §8 artifact name. */
export type View = ViewArtifact;

export interface PlanGoal {
  title: string;
  line: string;
  [key: string]: unknown;
}

export type PlanThreadTasks = string | string[] | Record<string, string>;

export interface PlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: PlanThreadTasks;
  [key: string]: unknown;
}

export interface Plan {
  goal: PlanGoal;
  tasks: Record<string, string>;
  threads: PlanThread[];
  [key: string]: unknown;
}

const VIEW_MAX_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function requireKeys(code: RunErrorCode, record: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const key of keys) {
    if (!hasKey(record, key)) fail(code, `${what} is missing required key "${key}"`);
  }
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

function serializeViewWithinLimit(view: unknown): void {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(view);
  } catch (error) {
    fail("invalid_view", `view is not JSON-serializable: ${errorMessage(error)}`);
  }
  if (serialized === undefined) fail("invalid_view", "view is not JSON-serializable");
  if (byteLength(serialized) >= VIEW_MAX_BYTES) {
    fail("invalid_view", `view must be <64KB (serialized ${byteLength(serialized)} bytes)`);
  }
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
  if (typeof asOfSeq !== "number" || !Number.isInteger(asOfSeq) || asOfSeq < 0) {
    fail("invalid_view", "view.as_of_seq must be a non-negative integer");
  }
  requireString("invalid_view", view["updated_at"], "view.updated_at", true);
  requireString("invalid_view", view["headline"], "view.headline");
  requireString("invalid_view", view["goal"], "view.goal");
  requireString("invalid_view", view["running_summary"], "view.running_summary");
}

function validateViewPhase(view: Record<string, unknown>): void {
  const phase = view["phase"];
  if (!isRecord(phase)) fail("invalid_view", "view.phase must be an object");
  requireKeys("invalid_view", phase, ["label", "index", "total"], "view.phase");
  requireString("invalid_view", phase["label"], "view.phase.label");
  const phaseIndex = phase["index"];
  const phaseTotal = phase["total"];
  if (typeof phaseIndex !== "number" || !Number.isInteger(phaseIndex) || phaseIndex < 0) {
    fail("invalid_view", "view.phase.index must be a non-negative integer");
  }
  if (typeof phaseTotal !== "number" || !Number.isInteger(phaseTotal) || phaseTotal < 1) {
    fail("invalid_view", "view.phase.total must be an integer >= 1");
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
  for (const thread of threads) {
    if (!isRecord(thread)) fail("invalid_view", "view.threads items must be objects");
    requireId("invalid_view", thread["id"], "view thread id");
    validateViewOptionalFields(thread, "view thread");
  }
}

function validateViewReel(view: Record<string, unknown>): void {
  const reel = view["reel"];
  if (!isRecord(reel)) fail("invalid_view", "view.reel must be an object");
  requireKeys("invalid_view", reel, ["frames"], "view.reel");
  const frames = reel["frames"];
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 24) {
    fail("invalid_view", "view.reel.frames must contain 2-24 entries");
  }
}

/**
 * Validate a §8 narrator view: required keys, types, `threads[1-6]`,
 * `reel.frames[2-24]`, enums (`state`/`kind`/`severity`) wherever present on
 * nested items, the §8 id regex wherever an `id` appears, and <64KB serialized.
 * Throws {@link RunError} `invalid_view` fail-closed; returns the typed view.
 */
export function validateView(view: unknown): ViewArtifact {
  serializeViewWithinLimit(view);
  if (!isRecord(view)) fail("invalid_view", "view must be an object");
  requireKeys(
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
      "reel",
    ],
    "view",
  );
  validateViewScalars(view);
  validateViewPhase(view);
  validateViewLists(view);
  validateViewThreads(view);
  validateViewReel(view);
  return view as ViewArtifact;
}

/** Validate then atomically write `view.json` into a contained run dir. */
export function writeView(runDir: string, view: unknown, options?: StoreOptions): ViewArtifact {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validateView(view);
  const content = `${JSON.stringify(validated, null, 2)}\n`;
  if (byteLength(content) >= VIEW_MAX_BYTES) {
    fail("invalid_view", `view must be <64KB (written ${byteLength(content)} bytes)`);
  }
  writeTextAtomic(join(dir, "view.json"), content);
  return validated;
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

function validatePlanThreadTasks(value: unknown, what: string): void {
  if (typeof value === "string") {
    if (value.trim() === "") fail("invalid_plan", `${what} must be a non-empty string`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0 || value.some((task) => typeof task !== "string")) {
      fail("invalid_plan", `${what} must be a non-empty array of strings`);
    }
    return;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 || entries.some(([, task]) => typeof task !== "string")) {
      fail("invalid_plan", `${what} must be a non-empty member->task object`);
    }
    return;
  }
  fail("invalid_plan", `${what} must be a string, string array, or member->task object`);
}

/**
 * Validate a §8 coordinator plan: `goal.title` a non-empty string of 4-8 words
 * (§8 verbatim title range; audit F11), `goal.line`
 * at most 12 words, `tasks` a member->string record, and `threads[1-6]` each
 * with a §8-valid `id`, non-empty `title`/`goal`, and `tasks`. Throws
 * {@link RunError} `invalid_plan` fail-closed; returns the typed plan.
 */
export function validatePlan(plan: unknown): Plan {
  if (!isRecord(plan)) fail("invalid_plan", "plan must be an object");
  requireKeys("invalid_plan", plan, ["goal", "tasks", "threads"], "plan");

  const goal = plan["goal"];
  if (!isRecord(goal)) fail("invalid_plan", "plan.goal must be an object");
  requireKeys("invalid_plan", goal, ["title", "line"], "plan.goal");
  const title = requireString("invalid_plan", goal["title"], "plan.goal.title", true);
  const titleWords = wordCount(title);
  if (titleWords < 4 || titleWords > 8) {
    fail("invalid_plan", "plan.goal.title must be 4-8 words");
  }
  const line = requireString("invalid_plan", goal["line"], "plan.goal.line");
  if (wordCount(line) > 12) fail("invalid_plan", "plan.goal.line must be at most 12 words");

  const tasks = plan["tasks"];
  if (!isRecord(tasks)) fail("invalid_plan", "plan.tasks must be a member->task object");
  for (const [member, task] of Object.entries(tasks)) {
    if (typeof task !== "string") fail("invalid_plan", `plan.tasks["${member}"] must be a string`);
  }

  const threads = plan["threads"];
  if (!Array.isArray(threads) || threads.length < 1 || threads.length > 6) {
    fail("invalid_plan", "plan.threads must contain 1-6 entries");
  }
  for (const thread of threads) {
    if (!isRecord(thread)) fail("invalid_plan", "plan.threads items must be objects");
    requireKeys("invalid_plan", thread, ["id", "title", "goal", "tasks"], "plan thread");
    requireId("invalid_plan", thread["id"], "plan thread id");
    requireString("invalid_plan", thread["title"], "plan thread title", true);
    requireString("invalid_plan", thread["goal"], "plan thread goal", true);
    validatePlanThreadTasks(thread["tasks"], "plan thread tasks");
  }

  return plan as Plan;
}

/** Validate then atomically write `plan.json` into a contained run dir. */
export function writePlan(runDir: string, plan: unknown, options?: StoreOptions): Plan {
  const dir = assertContainedRunDir(runDir, options);
  const validated = validatePlan(plan);
  writeJsonAtomic(join(dir, "plan.json"), validated);
  return validated;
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
 */
export function assertModelAvailable(input: ModelAvailabilityInput): void {
  if (typeof input !== "object" || input === null) {
    fail("invalid_input", "model availability input must be an object");
  }
  const remaining = input.quotaRemaining;
  if (typeof remaining !== "number" || Number.isNaN(remaining) || !Number.isFinite(remaining)) {
    fail("invalid_input", `quotaRemaining must be a finite number: ${String(remaining)}`);
  }
  if (remaining <= 0 && input.useCredits !== true && input.creditsAvailable !== true) {
    fail("quota_exhausted", `model quota exhausted (quotaRemaining=${remaining})`);
  }
}
