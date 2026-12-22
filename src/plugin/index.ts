/**
 * OpenCode plugin entry — proven shape from GROUND_TRUTH §9:
 * default export is a plain object `{ id, setup(ctx) }` (never a callable),
 * tools register via `ctx.tool.transform(editor => …)` with
 * `editor.add({ name, description, input, options, execute })`.
 * Effective tool id = `<namespace>_<name>` (`teamwork_ping`, `teamwork_board_post`, …).
 * Types are local/minimal on purpose: zero runtime deps, no `@opencode/*` import.
 *
 * Core seam (Team1, `src/core/index.ts`): this module imports the store API
 * positionally — `createRun(projectDir, { goal? })`, `listRuns(projectDir)`,
 * `loadRun(runDir)`, `resolveRunDir(projectDir, runId)`,
 * `appendBoardMessage(runDir, { from, text })`, `readBoard(runDir, sinceSeq)`,
 * `readBoardForMember(runDir, member, sinceSeq)` (visibility, not wake),
 * `wakesMember(message, member)`, `messagesFor(member, runDir, sinceSeq)`
 * (wake-filtered), `writeView(runDir, view)`,
 * `writePlan(runDir, plan)`, plus `RunError` / `isValidRunId`. If Team1's
 * exports change shape, only the call sites wrapped by `runDirFor` and the
 * tool bodies below need reconciliation.
 *
 * Failure posture: every tool `execute` validates its input (the host strips
 * unknown properties, so schema `additionalProperties: false` alone is not
 * enough) and converts any failure — invalid input, `RunError`, or an
 * unexpected throw — into `{ content: [{ type: "text", text: "ERROR: …" }] }`
 * instead of throwing into the host.
 *
 * Tier 3C park/binding (§3.3): `board_wait` is a blocking long-poll
 * (250ms polls, ≤55s per call, `timeoutMs=0` = one snapshot) returning
 * `{outcome, messages, headSeq}` JSON; registered members first-touch
 * bind to the execute session and carry best-effort delivery receipts
 * in `members.json` (binding refusals are hard errors; receipt writes
 * never fail a delivery). See the Tier 3C helpers below.
 *
 * Tier 3D1 swarm lifecycle (§3.4, Q2/Q3/Q6): `swarm_add` (fan-out,
 * fork-context injection, declared binding), `swarm_status`,
 * `swarm_kill` (land guard + interrupt→wait→workspace→remove),
 * `swarm_model`/`swarm_models`, `swarm_title`, `swarm_channel` run
 * over a guarded host seam (`ctx.session.*` / `ctx.model.*` via
 * `safeGet`; absence yields ERROR content, never a setup throw).
 * Every session this process binds (declared or first-touch) is
 * remembered in-process so both spawn hooks deny spawn tools from
 * bound member sessions regardless of agent name (#243-residual):
 * same-process only — a binding made by another process joins the
 * set only when this plugin next binds/touches that session (no
 * filesystem scans in hooks, by design).
 *
 * Hooks: `permission.evaluate` and `tool.execute.before` handlers are
 * registered best-effort at every registrar shape the host may expose, under
 * the host's canonical SHORT names — `permission.hook("evaluate")` and
 * `tool.hook("execute.before")` on v2.6.6 (the long `"tool.execute.before"`
 * name throws there, #196) — plus plausible fallback shapes
 * (`ctx.tool.execute.before`, `ctx.hook("evaluate"|"execute.before")`), each
 * isolated so one registrar failure cannot break `setup` (but is loud via
 * the guarded `[teamwork] WARN` signal, #169). The returned `hooks` record
 * keeps the long-name keys for compatibility. Deny here is a best-effort
 * mutation (`effect: "deny"` / `denied: true`) on the event object, read
 * back to verify it took effect; whether the live host honours that
 * mutation is unverified (GROUND_TRUTH §9: deny mutation not exercised in
 * the spike) — see `markDenied`. `board_post` authorship fails closed on
 * unknown/object/sharded agent identities (#168), and subagent-spawn tools
 * are denied for swarm subagent-role agents (worker/narrator/monitor/
 * verifier, #243). Coordinator and primary/default sessions may spawn —
 * a coordinator-only gate broke the host depth-2 contract for every
 * non-swarm session (real-runtime E2E regression, `Permission denied:
 * subagent` on a default-agent root spawn); host `subagent_depth` bounds
 * nesting, and Tier-3 member-session binding will deny spawns from actual
 * member sessions regardless of the agent-config name they run under.
 *
 * Never-throw invariant (#149/#150/#163/#199): `setup` and both hook
 * handlers tolerate any host object shape — missing/nullish context,
 * throwing getters/proxies, throwing registrars/editors, malformed events —
 * via guarded access (`safeGet`) and per-section isolation. Degraded tool
 * registration is loud, not silent: setup emits a
 * `[teamwork] WARN: tool registration degraded: …` line through
 * `ctx.log.warn/error` when callable, else `console.warn` (v2.6.6 exposes
 * no `ctx.log` and surfaces plugin `console.warn` under `--print-logs`);
 * successful registration emits `[teamwork] registered N tools` on the same
 * channel so the host-drift smoke can assert positive evidence (#201).
 */
import {
  CHANNEL_PATTERN,
  ID_PATTERN,
  MAX_BOARD_TEXT_BYTES,
  MAX_GOAL_BYTES,
  MAX_PLAN_BYTES,
  MEMBER_PATTERN,
  VIEW_KINDS,
  VIEW_SEVERITIES,
  VIEW_STATES,
  addMember,
  appendBoardMessage,
  archiveChannel,
  bindMemberSession,
  boundedEcho,
  createChannel,
  createMemberWorkspace,
  createRun,
  getMember,
  isValidRunId,
  listMembers,
  listRuns,
  loadMembers,
  loadRun,
  markMemberKilled,
  memberBySession,
  messagesFor,
  readBoard,
  readBoardForMember,
  refreshMemberWorkspace,
  removeMemberWorkspace,
  resolveRunDir,
  RunError,
  subscribeMember,
  unsubscribeMember,
  updateMember,
  wakesMember,
  writePlan,
  writeView,
  type MemberModelRef,
  type MemberRecord,
  type MemberWorkspace,
  type UpdateMemberPatch,
  type WorkspaceMode,
} from "../core/index.js";

export interface PingInput {
  message?: string;
}

export interface ToolContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: ToolContent[];
}

/** Optional context the host may pass as the second `execute` argument (§9). */
export interface ToolCallContext {
  agent?: unknown;
  sessionID?: unknown;
  [key: string]: unknown;
}

/**
 * JSON Schema accepted by the host for a tool input (#157). Deliberately a
 * loose recursive shape: schemas mirror core constraints (runId/member
 * patterns, sinceSeq minimum, text caps, view/plan required lists) without
 * trying to encode the full recursive core validators — core enforcement in
 * the execute bodies remains the invariant, the schema is advisory.
 */
export interface ToolInputSchema {
  type?: string | string[];
  description?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  minItems?: number;
  maxItems?: number;
  minProperties?: number;
  required?: string[];
  properties?: Record<string, ToolInputSchema>;
  items?: ToolInputSchema;
  additionalProperties?: boolean | ToolInputSchema;
  enum?: readonly string[];
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: {
    type: "object";
    properties: Record<string, ToolInputSchema>;
    required?: string[];
    additionalProperties?: boolean;
  };
  options: { namespace: string; codemode: boolean };
  execute: (input: Record<string, unknown>, callCtx?: ToolCallContext) => Promise<ToolResult>;
}

export interface ToolEditor {
  namespace: (ns: { name: string; description: string }) => void;
  add: (tool: ToolDefinition) => void;
}

/** Event objects handed to the hook handlers (§9 key lists); all keys optional. */
export type HookEvent = Record<string, unknown>;

export type HookHandler = (event: HookEvent) => void;

export interface PluginContext {
  location?: { directory?: unknown; cwd?: unknown };
  cwd?: unknown;
  tool: {
    transform: (fn: (editor: ToolEditor) => void) => void;
    execute?: { before?: unknown };
    hook?: unknown;
  };
  permission?: { hook?: unknown };
  hook?: unknown;
  log?: unknown;
  /** Host session API (§3.4 proven surface); read only through the guarded accessor below. */
  session?: unknown;
  /** Host model API (§Q6); read only through the guarded accessor below. */
  model?: unknown;
}

/** Cleanup returned from `setup`; also carries the handlers for hosts that read hooks off the return value. */
export interface SetupCleanup {
  (): string[];
  hooks: Record<string, HookHandler>;
}

const READ_ONLY_SHELL_AGENTS: ReadonlySet<string> = new Set(["narrator", "monitor"]);
const VIEW_WRITE_AGENTS: ReadonlySet<string> = new Set(["narrator", "coordinator"]);
const PLAN_WRITE_AGENTS: ReadonlySet<string> = new Set(["coordinator"]);
/** Standing roles whose board authorship is bound to their own name (#113). */
const STANDING_ROLE_AGENTS: ReadonlySet<string> = new Set(["coordinator", "narrator", "monitor", "verifier"]);
/** Subagent-mode swarm agents that must never spawn further subagents (#243). */
const SWARM_SUBAGENT_ROLES: ReadonlySet<string> = new Set(["worker", "narrator", "monitor", "verifier"]);

class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Guarded host property read: returns `undefined` for nullish sources and
 * for throwing getters/proxies instead of propagating into the host
 * (#150/#199). Every read of a host-supplied object in setup/hooks goes
 * through here.
 */
function safeGet(source: unknown, key: string): unknown {
  try {
    if (source === null || source === undefined) return undefined;
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function jsonResult(value: unknown): ToolResult {
  return textResult(JSON.stringify(value));
}

function errorMessage(error: unknown): string {
  if (error instanceof RunError) return error.message;
  if (error instanceof Error) return error.message;
  return typeof error === "string" && error.trim() !== "" ? error : "unknown error";
}

/**
 * Final bound on any ERROR text returned to the host (#159): user-controlled
 * fragments are already capped at their source via core `boundedEcho`; this
 * caps the whole line (512 chars, CR/LF escaped) so no unforeseen unbounded
 * error message can flood the model context. Normal diagnostics are shorter
 * and pass through unchanged.
 */
function capErrorText(message: string): string {
  const escaped = message.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  return escaped.length > 512 ? `${escaped.slice(0, 511)}…` : escaped;
}

function errorResult(error: unknown): ToolResult {
  const message = capErrorText(errorMessage(error));
  return textResult(message.startsWith("ERROR:") ? message : `ERROR: ${message}`);
}

/** Run `fn`, converting any throw into fail-closed ERROR content (never throws into the host). */
async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    return errorResult(error);
  }
}

/**
 * Operator-visible signal for degraded/registered tool setup (#201):
 * prefer `ctx.log.warn/error` (info: `ctx.log.info/debug/warn/error`) when
 * callable; otherwise `console.warn` — the channel v2.6.6 surfaces under
 * `--print-logs` (its ctx has no `log`, probed live). Logging itself must
 * never throw into the host, so every candidate is guarded and delivery
 * failures are only recorded locally.
 */
function loudSignal(hostCtx: unknown, level: "warn" | "info", message: string): void {
  const boundedMessage = capErrorText(message);
  const failures: string[] = [];
  try {
    const logObj = safeGet(hostCtx, "log");
    const candidates = level === "warn" ? ["warn", "error"] : ["info", "debug", "warn", "error"];
    for (const name of candidates) {
      const fn = safeGet(logObj, name);
      if (typeof fn !== "function") continue;
      try {
        (fn as (msg: string) => unknown).call(logObj, boundedMessage);
        return;
      } catch (error) {
        failures.push(errorMessage(error));
      }
    }
    try {
      console.warn(boundedMessage);
    } catch (error) {
      failures.push(errorMessage(error));
    }
  } catch (error) {
    failures.push(errorMessage(error));
  }
  void failures;
}

function requireInputObject(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new InputError("input must be an object");
  return input;
}

function assertAllowedKeys(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input).sort((a, b) => a.localeCompare(b))) {
    if (!allowed.includes(key)) throw new InputError(`unexpected input field: ${boundedEcho(key)}`);
  }
}

function requireRunId(input: Record<string, unknown>): string {
  const runId = input["runId"];
  if (!isValidRunId(runId)) throw new InputError(`invalid runId: ${boundedEcho(runId)}`);
  return runId;
}

function requireNonEmptyString(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new InputError(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new InputError(`${field} must be a string`);
  return value;
}

function requireSinceSeq(input: Record<string, unknown>, field = "sinceSeq"): number {
  const value = input[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new InputError(`${field} must be a non-negative integer`);
  }
  return value;
}

function optionalSinceSeq(input: Record<string, unknown>): number | undefined {
  if (input["sinceSeq"] === undefined) return undefined;
  return requireSinceSeq(input);
}

function requireObjectField(input: Record<string, unknown>, field: string): Record<string, unknown> {
  const value = input[field];
  if (!isRecord(value)) throw new InputError(`${field} must be an object`);
  return value;
}

/** Project dir for store calls: `ctx.location.directory` first, then fallbacks. */
function resolveCwd(ctx: unknown): string {
  const location = safeGet(ctx, "location");
  const candidates: unknown[] = [
    safeGet(location, "directory"),
    safeGet(location, "cwd"),
    safeGet(ctx, "cwd"),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
  }
  return process.cwd();
}

/** Resolve + load a run dir for `runId` under the ctx project (fail-closed via core). */
function runDirFor(ctx: unknown, runId: string): string {
  const runDir = resolveRunDir(resolveCwd(ctx), runId);
  loadRun(runDir);
  return runDir;
}

function asString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value !== "") return value;
  }
  return "";
}

/** Best-effort agent string from an event / call context of unknown shape; never throws (#150/#163). */
function agentOf(source: unknown): string {
  try {
    if (!isRecord(source)) return "";
    const info = safeGet(source, "info");
    return asString(
      safeGet(source, "agent"),
      isRecord(info) ? safeGet(info, "agent") : undefined,
    );
  } catch {
    return "";
  }
}

/**
 * Raw host agent value (string, object-shaped, or absent) from an event /
 * call context; never throws. `undefined` means no agent field was found
 * at any probed location — distinct from a present-but-malformed value,
 * which callers such as board_post (#168) must refuse.
 */
function rawAgentValue(source: unknown): unknown {
  try {
    if (!isRecord(source)) return undefined;
    const direct = safeGet(source, "agent");
    if (direct !== undefined) return direct;
    const info = safeGet(source, "info");
    if (isRecord(info)) {
      const nested = safeGet(info, "agent");
      if (nested !== undefined) return nested;
    }
    return safeGet(source, "agentName");
  } catch {
    return undefined;
  }
}

/**
 * Tier 3C park/binding helpers (§3.3, §Q1/Q3).
 *
 * First-touch binding: a member added to the registry (Tier 3A
 * `members.json`) binds to the host session that first touches it via
 * `board_wait`/`board_post`, reading `sessionID`/`agent` from the execute
 * ctx (proven fields, §Q3) through `safeGet` — unit fakes and odd host
 * shapes may carry anything. A member NOT in the registry (or no
 * `members.json` at all) keeps the legacy posture: no binding, no error
 * (pre-3D1 compat — coordinator-declared binding via `swarm_add` is the
 * strong path and lands in Tier 3D1). A bound live member claimed by a
 * DIFFERENT session is a hard ERROR (never a silent rebind); a killed
 * member is a hard ERROR for `board_post` and the `killed` park outcome
 * for `board_wait`. Receipt/state bookkeeping (`lastReadSeq`,
 * `lastPostSeq`, `parkedSinceSeq`, `waiting`/`working`) is best-effort:
 * the board is the source of truth, so a receipt write failure (io, or a
 * kill racing the write) never fails a wake delivery or an appended
 * post — only the binding refusal above is hard. When the execute ctx
 * carries no usable `sessionID`, binding (and the mismatch check) is
 * skipped: there is nothing to bind to, and `board_read` visibility is
 * never gated on binding either way.
 */

/** Poll cadence + per-call cap for the blocking `board_wait` park (§3.3). */
const BOARD_WAIT_POLL_MS = 250;
const BOARD_WAIT_DEFAULT_TIMEOUT_MS = 25_000;
const BOARD_WAIT_MAX_TIMEOUT_MS = 55_000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Host `AbortSignal`-shaped value from the execute ctx (§Q1): checked in
 * the park loop each poll. All reads go through `safeGet`, so a missing
 * or throwing `signal` simply reads as not-aborted.
 */
function callAborted(callCtx: unknown): boolean {
  const signal = safeGet(callCtx, "signal");
  return safeGet(signal, "aborted") === true;
}

/** Execute-ctx `sessionID` (proven field, §Q3); null when absent/misshapen. Never throws. */
function callSessionID(callCtx: unknown): string | null {
  const direct = safeGet(callCtx, "sessionID");
  if (typeof direct === "string" && direct.trim() !== "") return direct;
  const info = safeGet(callCtx, "info");
  const nested = safeGet(info, "sessionID");
  return typeof nested === "string" && nested.trim() !== "" ? nested : null;
}

/** Execute-ctx host agent name for binding records; undefined when unusable. Never throws. */
function callAgentName(callCtx: unknown): string | undefined {
  const agent = agentOf(callCtx);
  return agent.trim() === "" ? undefined : agent;
}

/**
 * Fresh registry record for a member name (normalized like core's wake
 * compare), or null when the member is not registered. Reads
 * `members.json` on every call: a corrupt registry fails closed here
 * exactly as it does in core's registry-derived `messagesFor`.
 */
function registryMember(runDir: string, memberRaw: string): MemberRecord | null {
  const key = memberRaw.trim().replace(/^@+/, "").toLowerCase();
  if (key === "") return null;
  const found = loadMembers(runDir).members.find((member) => member.name === key);
  return found ?? null;
}

/**
 * Best-effort registry patch (receipts/state): failures are recorded in
 * `failures` and swallowed by design (see the section comment) — the
 * caller's board delivery/post already happened and must not fail on
 * bookkeeping. Binding refusals are NOT routed through here.
 */
function bestEffortUpdateMember(
  runDir: string,
  name: string,
  patch: UpdateMemberPatch,
  failures: string[],
): void {
  try {
    updateMember(runDir, name, patch);
  } catch (error) {
    failures.push(errorMessage(error));
  }
}

/**
 * Session IDs this process has bound to swarm members (3D1,
 * #243-residual): populated on every successful `bindMemberSession`
 * this process performs — `swarm_add` declared binds and 3C
 * first-touch binds both route through here. Both hook handlers deny
 * spawn tools/actions when the event session belongs to this set,
 * regardless of agent name (a member running under agent `general`
 * must still not spawn). Same-process limitation, honestly: the set
 * is memory-only, so a binding made by another process (e.g. a
 * second `opencode` process sharing the run store) is denied only
 * after this plugin next binds/touches that session; scanning
 * `members.json` inside hooks was explicitly rejected (hook latency
 * + fs in a hot path). Registration is a `Set.add`, so repeated
 * `tool.transform` fires (R7, observed 6×) stay idempotent.
 */
const boundMemberSessionIDs = new Set<string>();

function registerBoundSessionID(sessionID: unknown): void {
  if (typeof sessionID === "string" && sessionID.trim() !== "") boundMemberSessionIDs.add(sessionID);
}

/** Execute-ctx sessionID for hook events (direct / `info` / nested `session` record shapes). Never throws. */
function eventSessionID(event: unknown): string | null {
  const direct = callSessionID(event);
  if (direct !== null) return direct;
  const sessionObj = safeGet(event, "session");
  if (isRecord(sessionObj)) {
    const nested = safeGet(sessionObj, "id") ?? safeGet(sessionObj, "sessionID");
    if (typeof nested === "string" && nested.trim() !== "") return nested;
  }
  const info = safeGet(event, "info");
  const infoSession = isRecord(info) ? safeGet(info, "session") : undefined;
  if (isRecord(infoSession)) {
    const nested = safeGet(infoSession, "id") ?? safeGet(infoSession, "sessionID");
    if (typeof nested === "string" && nested.trim() !== "") return nested;
  }
  return null;
}

/**
 * First-touch session binding for `board_wait`/`board_post` (§Q3 fallback
 * path). `killedPolicy: "error"` (posts) refuses a killed member with
 * ERROR content; `"outcome"` (waits) reports it via the return value so
 * the park loop answers with the `killed` outcome instead. A different
 * live session claiming the member is always a hard ERROR. Returns the
 * post-bind record (null for legacy unregistered members).
 */
function applyFirstTouchBinding(
  runDir: string,
  memberRaw: string,
  callCtx: unknown,
  killedPolicy: "error" | "outcome",
): { member: MemberRecord | null; killed: boolean } {
  const member = registryMember(runDir, memberRaw);
  if (member === null) {
    return { member: null, killed: false };
  }
  if (member.state === "killed") {
    if (killedPolicy === "error") {
      throw new InputError(`member ${boundedEcho(member.name)} is killed`);
    }
    return { member, killed: true };
  }
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) {
    return { member, killed: false };
  }
  if (member.sessionID === null) {
    const bound = bindMemberSession(runDir, member.name, sessionID, callAgentName(callCtx));
    registerBoundSessionID(bound.sessionID);
    return { member: bound, killed: false };
  }
  if (member.sessionID !== sessionID) {
    throw new InputError(
      `member ${member.name} is bound to a different session; revive the bound session or kill/re-add via coordinator (Tier 3D1)`,
    );
  }
  if (member.agent === null) {
    const agent = callAgentName(callCtx);
    if (agent !== undefined) {
      const refreshed = bindMemberSession(runDir, member.name, sessionID, agent);
      registerBoundSessionID(refreshed.sessionID);
      return { member: refreshed, killed: false };
    }
  }
  // Already-bound session verified by this process: remember it for
  // the #243-residual spawn denial even though no bind write was needed.
  registerBoundSessionID(sessionID);
  return { member, killed: false };
}

/** `board_wait` timeout: absent = the 25s default; otherwise an integer in [0, 55000]. */
function optionalTimeoutMs(input: Record<string, unknown>): number {
  const value = input["timeoutMs"];
  if (value === undefined) return BOARD_WAIT_DEFAULT_TIMEOUT_MS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > BOARD_WAIT_MAX_TIMEOUT_MS
  ) {
    throw new InputError(
      `timeoutMs must be an integer between 0 and ${BOARD_WAIT_MAX_TIMEOUT_MS}: ${boundedEcho(value)}`,
    );
  }
  return value;
}

/**
 * Tier 3D1 swarm lifecycle helpers (§3.4).
 *
 * Host seam: the setup ctx carries the proven session/model APIs
 * (§Q5a/Q6: `ctx.session.{create,prompt,wait,get,context,interrupt,
 * remove,switchModel}`, `ctx.model.{list,default}` — all single-object
 * args). Every read goes through `safeGet` and every candidate is
 * validated as a function before use; absence/misshape makes the
 * affected tool return `ERROR: host session API unavailable…` content
 * (`guard` converts the throw) while `setup`/`registerTools` never
 * throw. Host errors are echoed only through `boundedEcho`.
 */

/** One validated host session/model function, called with its owner as `this`. */
type HostFn = (arg?: unknown) => Promise<unknown>;

function hostFn(ctx: unknown, ownerKey: string, name: string): HostFn | undefined {
  const owner = safeGet(ctx, ownerKey);
  const fn = safeGet(owner, name);
  if (typeof fn !== "function") return undefined;
  const callable = fn as (arg?: unknown) => unknown;
  return async (arg?: unknown) => callable.call(owner, arg);
}

function requireHostSessionFn(ctx: unknown, name: string): HostFn {
  const fn = hostFn(ctx, "session", name);
  if (fn === undefined) {
    throw new InputError(`host session API unavailable: ctx.session.${name} is not a function`);
  }
  return fn;
}

function requireHostModelFn(ctx: unknown, name: string): HostFn {
  const fn = hostFn(ctx, "model", name);
  if (fn === undefined) {
    throw new InputError(`host model API unavailable: ctx.model.${name} is not a function`);
  }
  return fn;
}

/** Bounded one-line rendering of a host/core failure for step details. */
function detailText(error: unknown): string {
  return boundedEcho(errorMessage(error));
}

/**
 * Caller-bound registry member for an execute ctx, or null when the ctx
 * carries no usable sessionID. A corrupt registry throws through to the
 * surrounding `guard` (ERROR content) rather than silently downgrading
 * authority derivation to coordinator-only checks.
 */
function callerBoundMember(runDir: string, callCtx: unknown): MemberRecord | null {
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) return null;
  return memberBySession(runDir, sessionID);
}

function isCoordinatorAgent(callCtx: unknown): boolean {
  return agentOf(callCtx).trim().toLowerCase() === "coordinator";
}

/** Model ref validation shared by `swarm_add`/`swarm_model` (core `parseModelRef` mirror). */
function validateModelRef(value: unknown, field = "model"): MemberModelRef {
  if (!isRecord(value)) throw new InputError(`${field} must be an object with id and providerID`);
  assertAllowedKeys(value, ["id", "providerID", "variant"]);
  const id = requireNonEmptyString(value, "id");
  const providerID = requireNonEmptyString(value, "providerID");
  const out: MemberModelRef = { id, providerID };
  if (value["variant"] !== undefined) out.variant = requireNonEmptyString(value, "variant");
  return out;
}

function optionalModelRef(input: Record<string, unknown>): MemberModelRef | undefined {
  if (input["model"] === undefined) return undefined;
  return validateModelRef(input["model"]);
}

/** Workspace mode: `"inherit"|"share"|"branch"` string or `{mode}` object; default inherit. */
function parseWorkspaceMode(value: unknown): WorkspaceMode {
  if (value === undefined) return "inherit";
  const rawMode = typeof value === "string" ? value : isRecord(value) ? safeGet(value, "mode") : undefined;
  if (isRecord(value)) assertAllowedKeys(value, ["mode"]);
  if (rawMode === undefined) return "inherit";
  if (rawMode === "inherit" || rawMode === "share" || rawMode === "branch") return rawMode;
  throw new InputError(`workspace mode must be inherit, share, or branch: ${boundedEcho(rawMode)}`);
}

function optionalChannels(input: Record<string, unknown>): string[] | undefined {
  const value = input["channels"];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new InputError("channels must be an array of channel names");
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !CHANNEL_PATTERN.test(entry)) {
      throw new InputError(`channels entries must match ${CHANNEL_PATTERN.source}: ${boundedEcho(entry)}`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/** Fan-out count: `tasks`/`n` integer aliases in [1, 16]; both present must agree. */
function parseFanoutCount(input: Record<string, unknown>): number {
  let count = 1;
  let seen = false;
  for (const field of ["tasks", "n"]) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 16) {
      throw new InputError(`${field} must be an integer between 1 and 16: ${boundedEcho(value)}`);
    }
    if (seen && value !== count) throw new InputError("tasks and n must agree when both are given");
    count = value;
    seen = true;
  }
  return count;
}

const ROLE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Role agent for `session.create`: same-named agents pass through unchanged (host validates loudly). */
function roleAgentForRole(role: string): string {
  return role;
}

/** Text of one host `context()` message across the proven shapes (string / text / payload / content parts). */
function contextMessageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!isRecord(message)) return "";
  const payload = safeGet(message, "payload");
  if (isRecord(payload)) {
    const payloadText = safeGet(payload, "text");
    if (typeof payloadText === "string") return payloadText;
  }
  const directText = safeGet(message, "text");
  if (typeof directText === "string") return directText;
  const collectParts = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (!Array.isArray(value)) return "";
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isRecord(part)) return "";
        const partText = safeGet(part, "text");
        if (typeof partText === "string") return partText;
        const partContent = safeGet(part, "content");
        return typeof partContent === "string" ? partContent : "";
      })
      .filter((part) => part !== "")
      .join("");
  };
  const fromContent = collectParts(safeGet(message, "content"));
  if (fromContent !== "") return fromContent;
  return collectParts(safeGet(message, "parts"));
}

/** Fork tail: last 20 context messages, text-joined, capped at 32KB (keeps the tail). */
function forkContextTail(raw: unknown): string {
  if (!Array.isArray(raw)) throw new InputError("host session API unavailable: ctx.session.context did not return an array");
  const texts = raw.slice(-20).map((message) => contextMessageText(message)).filter((text) => text.trim() !== "");
  const joined = texts.join("\n");
  return joined.length > 32_768 ? joined.slice(-32_768) : joined;
}

/** `session.create` result id (`{id}` proven; `{sessionID}` tolerated). */
function createdSessionID(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim() !== "") return raw;
  if (!isRecord(raw)) return null;
  const id = safeGet(raw, "id") ?? safeGet(raw, "sessionID");
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

/** Time-set test for host `time.busy/idle` (timestamp number or boolean when present). */
function hostTimeIsSet(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (value === false || value === 0 || value === "") return false;
  return true;
}

interface ParsedSessionGet {
  busy: boolean | null;
  idle: boolean | null;
  tokensTotal: number | null;
  modelID: string | null;
  outcome: string | null;
}

/** Defensive parse of a `session.get` record; misshapen fields degrade to null, never throw. */
function parseSessionGet(raw: unknown): ParsedSessionGet {
  const parsed: ParsedSessionGet = { busy: null, idle: null, tokensTotal: null, modelID: null, outcome: null };
  if (!isRecord(raw)) return parsed;
  const time = safeGet(raw, "time");
  if (isRecord(time)) {
    parsed.busy = hostTimeIsSet(safeGet(time, "busy"));
    parsed.idle = hostTimeIsSet(safeGet(time, "idle"));
  }
  const tokens = safeGet(raw, "tokens");
  if (typeof tokens === "number" && Number.isFinite(tokens)) {
    parsed.tokensTotal = tokens;
  } else if (isRecord(tokens)) {
    let total: number | null = null;
    for (const key of ["input", "output", "reasoning"]) {
      const value = safeGet(tokens, key);
      if (typeof value === "number" && Number.isFinite(value)) total = (total ?? 0) + value;
    }
    parsed.tokensTotal = total;
  }
  const model = safeGet(raw, "model");
  if (typeof model === "string" && model.trim() !== "") {
    parsed.modelID = model;
  } else if (isRecord(model)) {
    const modelID = safeGet(model, "id");
    if (typeof modelID === "string" && modelID.trim() !== "") parsed.modelID = modelID;
  }
  const outcome = safeGet(raw, "outcome");
  if (typeof outcome === "string" && outcome.trim() !== "") parsed.outcome = outcome;
  return parsed;
}

/** Host schema fragments for swarm tools (model object, channel/member names). */
function modelSchema(): ToolInputSchema {
  return {
    type: "object",
    description: "Model reference: {id, providerID} required strings, optional variant. Never hardcoded by the plugin.",
    required: ["id", "providerID"],
    properties: {
      id: { type: "string", minLength: 1 },
      providerID: { type: "string", minLength: 1 },
      variant: { type: "string", minLength: 1 },
    },
    additionalProperties: false,
  };
}

function channelNameSchema(description: string): ToolInputSchema {
  return { type: "string", pattern: CHANNEL_PATTERN.source, minLength: 1, description };
}

function workspaceModeSchema(): ToolInputSchema {
  return {
    type: "object",
    description: "Workspace selection {mode: inherit|share|branch} (a bare mode string is also accepted); default inherit.",
    properties: { mode: { type: "string", enum: ["inherit", "share", "branch"] } },
    additionalProperties: false,
  };
}

/** Best-effort tool name from a `tool.execute.before` event (§9 keys); never throws (#150/#163). */
function toolNameOf(event: unknown): string {
  try {
    if (!isRecord(event)) return "";
    const info = safeGet(event, "info");
    const tool = safeGet(event, "tool");
    return asString(
      typeof tool === "string" ? tool : undefined,
      isRecord(tool) ? asString(safeGet(tool, "name"), safeGet(tool, "id")) : undefined,
      safeGet(event, "name"),
      isRecord(info) ? asString(safeGet(info, "name"), safeGet(info, "tool"), safeGet(info, "id")) : undefined,
    );
  } catch {
    return "";
  }
}

function agentTokens(agent: string): string[] {
  return agent
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== "");
}

/**
 * Allow-gate for view_write: exact (case-insensitive) agent match only.
 * Token-substring matching (F4 audit) let e.g. `worker-coordinator` pass.
 * Deny paths (read-only shell) keep token matching in the safe direction.
 */
function isViewWriteAgent(agent: string): boolean {
  return VIEW_WRITE_AGENTS.has(agent.trim().toLowerCase());
}

/** Allow-gate for plan_write: exact coordinator only (§8 artifact), fail closed (#113). */
function isPlanWriteAgent(agent: string): boolean {
  return PLAN_WRITE_AGENTS.has(agent.trim().toLowerCase());
}

/**
 * Board-post identity gate (#168, superseding the #113 binding):
 * - unknown/empty agent, or a non-string (object-shaped) agent value:
 *   REFUSED — authorship must never default/fail open;
 * - a sharded/lookalike identity containing a standing-role token
 *   (`narrator-1`, `team/monitor`, `worker-coordinator`): REFUSED;
 * - an exact standing role (coordinator/narrator/monitor/verifier,
 *   case-insensitive): bound — must post as itself;
 * - any other named identity (`worker`, a member name, a member shard):
 *   unconstrained, so worker instance member names (@alice wake routing)
 *   keep working.
 * Integrity hygiene against confused-model authorship, not a security
 * boundary — board.jsonl remains directly FS-writable.
 */
function assertBoardPostIdentity(from: string, source: unknown): void {
  const raw = rawAgentValue(source);
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InputError("board_post denied: unknown agent identity");
  }
  const identity = raw.trim();
  const lower = identity.toLowerCase();
  const roleToken = agentTokens(identity).find((token) => STANDING_ROLE_AGENTS.has(token));
  if (roleToken !== undefined && lower !== roleToken) {
    throw new InputError(
      `board_post denied: agent ${boundedEcho(identity)} is not a bound standing-role identity`,
    );
  }
  // #238: the narrator is files-only (GT §4.1) — it may board_read and
  // view_write, but never post, even as itself. Frontmatter denies this
  // too, but custom-tool actions may not be permission-checked by the
  // host, so the tool itself refuses (mirroring the view/plan gates).
  if (lower === "narrator") {
    throw new InputError("board_post denied: narrator is files-only and must never post to the board");
  }
  if (STANDING_ROLE_AGENTS.has(lower)) {
    const author = from.trim().replace(/^@/, "").toLowerCase();
    if (author !== lower) {
      throw new InputError(
        `board_post denied: agent ${lower} must post as ${lower}, not ${author === "" ? "<empty>" : boundedEcho(author)}`,
      );
    }
  }
}

/**
 * Spawn deny-gate (#243): swarm subagent-role agents (worker/narrator/
 * monitor/verifier) must not spawn. Deny-direction token matching (like
 * the read-only shell gate): object-shaped or sharded identities that
 * carry a role token still count. Coordinator and primary/default agents
 * may spawn — host depth config bounds nesting; unbeknownst-agent
 * fail-closed here broke unrelated primary sessions (E2E depth-2).
 */
function isSwarmSubagentRoleAgent(event: unknown): boolean {
  return agentTokensForDeny(event).some((token) => SWARM_SUBAGENT_ROLES.has(token));
}

/**
 * Agent name candidates hidden in string or object-shaped agent values, for
 * DENY-direction matching only (#169): an object `{name:"narrator"}` still
 * proves a read-only session for shell denial, even though the same shape
 * is refused as an allow identity above. Never throws.
 */
function agentNameCandidates(source: unknown): string[] {
  const out: string[] = [];
  const pushValue = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.trim() !== "") out.push(value);
      return;
    }
    if (isRecord(value)) {
      for (const key of ["name", "id", "agent"]) {
        const inner = safeGet(value, key);
        if (typeof inner === "string" && inner.trim() !== "") out.push(inner);
      }
    }
  };
  try {
    if (!isRecord(source)) return out;
    pushValue(safeGet(source, "agent"));
    pushValue(safeGet(source, "agentName"));
    const info = safeGet(source, "info");
    if (isRecord(info)) pushValue(safeGet(info, "agent"));
  } catch {
    return out;
  }
  return out;
}

function agentTokensForDeny(source: unknown): string[] {
  return agentNameCandidates(source).flatMap((candidate) => agentTokens(candidate));
}

/** Shell-like action/tool tokens for the read-only shell denial (#169). */
const SHELL_TOKENS: ReadonlySet<string> = new Set(["shell", "bash", "sh", "powershell", "pwsh"]);

/** Subagent-spawn tool/action tokens (#243): task/subagent/spawn in any compound name. */
const SPAWN_TOKENS: ReadonlySet<string> = new Set(["task", "subagent", "spawn"]);

function valueHintsShell(value: string): boolean {
  return agentTokens(value).some((token) => SHELL_TOKENS.has(token));
}

function isSpawnTool(toolName: string): boolean {
  return agentTokens(toolName).some((token) => SPAWN_TOKENS.has(token));
}

function isViewWriteTool(toolName: string): boolean {
  return toolName === "view_write" || toolName.endsWith("_view_write");
}

function isPlanWriteTool(toolName: string): boolean {
  return toolName === "plan_write" || toolName.endsWith("_plan_write");
}

function isBoardPostTool(toolName: string): boolean {
  return toolName === "board_post" || toolName.endsWith("_board_post");
}

function isBoardWaitTool(toolName: string): boolean {
  return toolName === "board_wait" || toolName.endsWith("_board_wait");
}

function isNarratorAgentString(agent: string): boolean {
  return agent.trim().toLowerCase() === "narrator";
}

/**
 * Narrator detection for DENY-direction hook checks (#238): exact identity
 * via `agentOf`, plus exact candidates hidden in object-shaped agent values
 * (the same extraction the shell denial uses). Never throws.
 */
function eventIsNarrator(event: unknown): boolean {
  if (isNarratorAgentString(agentOf(event))) return true;
  return agentNameCandidates(event).some((candidate) => isNarratorAgentString(candidate));
}

/**
 * Mutate `effect`/`denied` on the event when the host object allows it,
 * then READ BACK to verify the mutation actually took effect (#169). On
 * frozen/non-extensible events or silent set failures the deny is loud
 * (`[teamwork] WARN` through the guarded signal) instead of silently
 * allowing execution. Never throws into the host (#150/#163).
 *
 * Residual limitation, honestly: permission deny mutation was never
 * proven on the live host (GROUND_TRUTH §9 — the spike ran `--auto` with
 * effect `allow` only). The loud signal gives operator visibility; it is
 * not evidence the host honours `effect: "deny"`/`denied: true`.
 */
function markDenied(event: HookEvent, notes: string[], reason: string, hostCtx?: unknown): void {
  const loudNotApplied = (detail: string): void => {
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: permission deny not applied (${detail}): ${reason} — permission deny mutation was never proven on the live host (GROUND_TRUTH §9); this denial may not be enforced`,
    );
  };
  try {
    if (!isRecord(event) || !Object.isExtensible(event)) {
      notes.push(`deny not applied (event not mutable): ${reason}`);
      loudNotApplied("event not mutable");
      return;
    }
    event["effect"] = "deny";
    event["denied"] = true;
    if (safeGet(event, "effect") !== "deny" || safeGet(event, "denied") !== true) {
      notes.push(`deny not applied (mutation unverified): ${reason}`);
      loudNotApplied("mutation unverified");
      return;
    }
    notes.push(`deny marked: ${reason}`);
  } catch (error) {
    notes.push(`deny failed (${errorMessage(error)}): ${reason}`);
    loudNotApplied(`failed: ${errorMessage(error)}`);
  }
}

/**
 * Host schema fragments (#157), mirroring core exactly where core defines
 * the rule: runId pattern/maxLength come from core `ID_PATTERN`
 * (`^[a-z0-9-]{1,40}$` — never stricter), member pattern from core
 * `MEMBER_PATTERN` (2A lowercase member names). Text maxLength values mirror
 * the core UTF-8 byte caps char-for-char as a generous advisory bound;
 * multibyte enforcement stays in core.
 */
function runIdSchema(): ToolInputSchema {
  return {
    type: "string",
    pattern: ID_PATTERN.source,
    minLength: 1,
    maxLength: 40,
    description: "Run id (^[a-z0-9-]{1,40}$).",
  };
}

function memberSchema(description: string): ToolInputSchema {
  return {
    type: "string",
    pattern: MEMBER_PATTERN.source,
    minLength: 1,
    maxLength: 32,
    description,
  };
}

function sinceSeqSchema(description: string): ToolInputSchema {
  return { type: "integer", minimum: 0, description };
}

function viewEnumFields(): Record<string, ToolInputSchema> {
  return {
    state: { type: "string", enum: [...VIEW_STATES] },
    kind: { type: "string", enum: [...VIEW_KINDS] },
    severity: { type: "string", enum: [...VIEW_SEVERITIES] },
  };
}

/** §8 view top-level required list + scalar/nested shapes (advisory; core validates). */
function viewSchema(): ToolInputSchema {
  const itemList = (): ToolInputSchema => ({
    type: "array",
    items: {
      type: "object",
      properties: {
        id: { type: "string", pattern: ID_PATTERN.source, minLength: 1, maxLength: 40 },
        ...viewEnumFields(),
      },
    },
  });
  return {
    type: "object",
    description: "Narrator view artifact (§8 shape, serialized <64KB); core validator is authoritative.",
    required: [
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
    properties: {
      version: { description: "Non-empty string or finite number." },
      as_of_seq: { type: "integer", minimum: 0 },
      updated_at: { type: "string", minLength: 1 },
      headline: { type: "string" },
      phase: {
        type: "object",
        required: ["label", "index", "total"],
        properties: {
          label: { type: "string" },
          index: { type: "integer", minimum: 0 },
          total: { type: "integer", minimum: 1 },
        },
      },
      attention: itemList(),
      workstreams: itemList(),
      milestones: itemList(),
      risks: itemList(),
      goal: { type: "string", description: "Run goal as a plain string (never a {title,line} object)." },
      running_summary: { type: "string" },
      threads: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", pattern: ID_PATTERN.source, minLength: 1, maxLength: 40 },
            ...viewEnumFields(),
          },
        },
      },
      reel: {
        type: "object",
        required: ["frames"],
        properties: {
          frames: { type: "array", minItems: 2, maxItems: 24 },
        },
      },
    },
  };
}

/** §8 plan top-level required list + scalar shapes (advisory; core validates). */
function planSchema(): ToolInputSchema {
  return {
    type: "object",
    description: `Coordinator plan artifact (§8 shape, serialized at most ${MAX_PLAN_BYTES} bytes); core validator is authoritative.`,
    required: ["goal", "tasks", "threads"],
    properties: {
      goal: {
        type: "object",
        required: ["title", "line"],
        properties: {
          title: { type: "string", minLength: 1, description: "4-8 words." },
          line: { type: "string", minLength: 1, description: "At most 12 words." },
        },
      },
      tasks: {
        type: "object",
        minProperties: 1,
        description: "Non-empty member->non-empty-string record.",
        additionalProperties: { type: "string", minLength: 1 },
      },
      threads: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          required: ["id", "title", "goal", "tasks"],
          properties: {
            id: { type: "string", pattern: ID_PATTERN.source, minLength: 1, maxLength: 40 },
            title: { type: "string", minLength: 1 },
            goal: { type: "string", minLength: 1 },
            tasks: {
              description:
                "Non-empty string, non-empty array of non-empty strings, or non-empty member->non-empty-string record.",
            },
          },
        },
      },
    },
  };
}

function registerTools(ctx: unknown, editor: ToolEditor): void {
  editor.namespace({
    name: "teamwork",
    description: "Teamwork swarm tools: run lifecycle + shared board (§4.1).",
  });

  editor.add({
    name: "ping",
    description: "No-op scaffold tool: replies pong.",
    input: {
      type: "object",
      properties: {
        message: { type: "string", description: "Optional message to echo after pong." },
      },
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["message"]);
        const message = optionalString(record, "message");
        return textResult(message ? `pong:${message}` : "pong");
      }),
  });

  editor.add({
    name: "run_create",
    description: "Create a teamwork run for the current project. Returns { runId, path } as JSON.",
    input: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          maxLength: MAX_GOAL_BYTES,
          description: `Optional run goal recorded in run.json (at most ${MAX_GOAL_BYTES} UTF-8 bytes).`,
        },
      },
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["goal"]);
        const goal = optionalString(record, "goal");
        const handle = createRun(resolveCwd(ctx), goal === undefined ? {} : { goal });
        return jsonResult({ runId: handle.runId, path: handle.runDir });
      }),
  });

  editor.add({
    name: "run_list",
    description: "List runs for the current project. Returns a JSON array of run records.",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, []);
        return jsonResult(listRuns(resolveCwd(ctx)));
      }),
  });

  editor.add({
    name: "board_post",
    description:
      "Append a message to a run's shared board. Mentions in text (@name/@all) are the §4.1 doorbell. Standing-role agents (coordinator/monitor/verifier) must post as themselves (#113); the narrator is files-only and is denied (#238); unknown/sharded agent identities are refused (#168); workers post under their instance member name. Tier 3C first-touch session binding applies to registered authors: an unbound member binds to this session, a different live session is refused, and a killed member cannot post.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        from: { type: "string", minLength: 1, maxLength: 64, description: "Author member name." },
        text: {
          type: "string",
          minLength: 1,
          maxLength: MAX_BOARD_TEXT_BYTES,
          description: `Message text (non-empty, at most ${MAX_BOARD_TEXT_BYTES} UTF-8 bytes).`,
        },
      },
      required: ["runId", "from", "text"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "from", "text"]);
        const runId = requireRunId(record);
        const from = requireNonEmptyString(record, "from");
        const text = requireNonEmptyString(record, "text");
        assertBoardPostIdentity(from, callCtx);
        const runDir = runDirFor(ctx, runId);
        // Tier 3C first-touch binding (§Q3 fallback): registered authors
        // bind/verify against this execute session BEFORE the append —
        // a different live session or a killed member is a hard ERROR
        // here and nothing is appended. Unregistered authors (incl. the
        // reserved coordinator name) keep legacy behavior.
        applyFirstTouchBinding(runDir, from, callCtx, "error");
        const message = appendBoardMessage(runDir, { from, text });
        // Best-effort author receipt: the post already landed, so a
        // registry write failure never fails it (board is truth).
        const postReceiptFailures: string[] = [];
        try {
          if (registryMember(runDir, from) !== null) {
            bestEffortUpdateMember(runDir, from, { lastPostSeq: message.seq, state: "working" }, postReceiptFailures);
          }
        } catch (error) {
          postReceiptFailures.push(errorMessage(error));
        }
        void postReceiptFailures;
        return jsonResult(message);
      }),
  });

  editor.add({
    name: "board_read",
    description:
      "Read board messages after sinceSeq (default 0 = all) as JSON. Visibility is NOT wake-filtered (#251): all posts are returned, including peer briefs. With a non-empty member, each message additionally carries a boolean `wakes` field (does it wake that member, §4.1 doorbell?). An empty/whitespace-only member is treated as absent (#155 split). Tier 3C: reads never bind a session, but a member-filtered read by the bound (or an unbound) session best-effort advances that member's lastReadSeq receipt.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        sinceSeq: sinceSeqSchema("Only messages with seq > sinceSeq."),
        member: memberSchema(
          "Optional member name; when present, annotate each message with `wakes` for that member. Omit to read the whole board.",
        ),
      },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "sinceSeq", "member"]);
        const runId = requireRunId(record);
        const sinceSeq = optionalSinceSeq(record) ?? 0;
        const member = optionalString(record, "member");
        const runDir = runDirFor(ctx, runId);
        // #155/#251 split: board_read is the VISIBILITY view — every post
        // after sinceSeq, for every member (readBoardForMember no longer
        // wake-filters). A present-but-empty/whitespace member is treated
        // as absent (documented): there is no filter left to silently drop,
        // and no `wakes` annotation without a member. A non-empty member is
        // validated by core (e.g. "@" fails invalid_input -> ERROR content)
        // and annotates each message with its wake status for that member.
        if (member === undefined || member.trim() === "") {
          return jsonResult(readBoard(runDir, sinceSeq));
        }
        const messages = readBoardForMember(runDir, member, sinceSeq);
        // Tier 3C read receipt (best-effort, never gates visibility and
        // never binds): advance lastReadSeq only when this session is the
        // member's bound session or the member is still unbound — a read
        // by a different session must not advance someone else's receipt.
        const readReceiptFailures: string[] = [];
        try {
          if (messages.length > 0) {
            const current = registryMember(runDir, member);
            const sessionID = callSessionID(callCtx);
            const sessionMatches =
              current !== null &&
              (current.sessionID === null || (sessionID !== null && sessionID === current.sessionID));
            if (current !== null && sessionMatches) {
              const maxSeq = messages.reduce((max, message) => Math.max(max, message.seq), 0);
              bestEffortUpdateMember(
                runDir,
                member,
                { lastReadSeq: Math.max(current.lastReadSeq, maxSeq) },
                readReceiptFailures,
              );
            }
          }
        } catch (error) {
          readReceiptFailures.push(errorMessage(error));
        }
        void readReceiptFailures;
        return jsonResult(messages.map((message) => ({ ...message, wakes: wakesMember(message, member) })));
      }),
  });

  editor.add({
    name: "board_wait",
    description:
      "Blocking wait (Tier 3C park): long-polls for messages that wake member after sinceSeq (§4.1 doorbell: @own/@prefix/@all/@#channel, never own posts) for up to timeoutMs (default 25000; 0 = single snapshot, the old non-blocking behavior). Returns JSON {outcome, messages, headSeq}: outcome wake (messages non-empty; headSeq is the last returned seq), timeout (deadline; re-call with sinceSeq=headSeq to keep parking — the re-call loop is yours, do not busy-poll board_read instead), killed (member state killed in the registry), or aborted (host AbortSignal). This is the wake-filtered view, unlike board_read visibility. Narrator is denied; empty/missing member yields ERROR content. Registered members first-touch-bind to this session (a different live session is refused).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        member: memberSchema("Waiting member name."),
        sinceSeq: sinceSeqSchema("Only wake on messages with seq > sinceSeq."),
        timeoutMs: {
          type: "integer",
          minimum: 0,
          maximum: BOARD_WAIT_MAX_TIMEOUT_MS,
          description:
            "Park duration in ms (0..55000, default 25000). 0 returns a single immediate snapshot. On outcome timeout, re-call (with sinceSeq=headSeq) to keep parking.",
        },
      },
      required: ["runId", "member", "sinceSeq"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "member", "sinceSeq", "timeoutMs"]);
        const runId = requireRunId(record);
        const member = requireNonEmptyString(record, "member");
        const sinceSeq = requireSinceSeq(record);
        const timeoutMs = optionalTimeoutMs(record);
        // #238: the narrator is files-only (GT §4.1) — it may board_read
        // and view_write, but must not wait on the board either. Denied
        // before any binding or polling (hook Tier 2B mirrors this).
        const rawAgent = rawAgentValue(callCtx);
        if (typeof rawAgent === "string" && rawAgent.trim().toLowerCase() === "narrator") {
          throw new InputError("board_wait denied: narrator is files-only and must not wait on the board");
        }
        const runDir = runDirFor(ctx, runId);
        // Tier 3C first-touch binding (§Q3 fallback), before the loop: an
        // unbound registered member binds to this session; a different
        // live session is a hard ERROR. A killed member is NOT an error
        // here — the loop answers with the killed outcome below.
        const binding = applyFirstTouchBinding(runDir, member, callCtx, "outcome");
        const receiptFailures: string[] = [];
        // Park entry (best-effort): a registered member is now `waiting`,
        // parked at the sinceSeq it is waiting past. Receipt write
        // failures never fail the wait — the board is the source of truth.
        if (binding.member !== null && !binding.killed) {
          bestEffortUpdateMember(runDir, member, { state: "waiting", parkedSinceSeq: sinceSeq }, receiptFailures);
        }
        // Long-poll loop (§3.3): first check is immediate (timeoutMs=0 is
        // exactly one snapshot), then every 250ms until the deadline.
        // Outcome precedence per poll: aborted > killed > wake > timeout.
        // Wake options come from core's registry-derived messagesFor
        // overload (3A); the kill check re-reads the registry each poll
        // (legacy unregistered members skip it). This execute never
        // rejects: guard() converts any failure into ERROR content.
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          if (callAborted(callCtx)) {
            return jsonResult({ outcome: "aborted", messages: [], headSeq: sinceSeq });
          }
          const current = registryMember(runDir, member);
          if (current !== null && current.state === "killed") {
            return jsonResult({ outcome: "killed", messages: [], headSeq: sinceSeq });
          }
          const messages = messagesFor(member, runDir, sinceSeq);
          if (messages.length > 0) {
            const maxSeq = messages.reduce((max, message) => Math.max(max, message.seq), 0);
            if (current !== null) {
              bestEffortUpdateMember(
                runDir,
                member,
                {
                  lastReadSeq: Math.max(current.lastReadSeq, maxSeq),
                  parkedSinceSeq: sinceSeq,
                  state: "working",
                },
                receiptFailures,
              );
            }
            return jsonResult({ outcome: "wake", messages, headSeq: maxSeq });
          }
          const now = Date.now();
          if (now >= deadline) {
            let headSeq = sinceSeq;
            try {
              const board = readBoard(runDir, sinceSeq);
              const last = board[board.length - 1];
              if (last !== undefined) headSeq = last.seq;
            } catch (error) {
              receiptFailures.push(errorMessage(error));
            }
            return jsonResult({ outcome: "timeout", messages: [], headSeq });
          }
          await sleepMs(Math.min(BOARD_WAIT_POLL_MS, deadline - now));
        }
      }),
  });

  editor.add({
    name: "view_write",
    description: "Write the narrator view.json (§8) for a run. Validation is delegated to core; invalid views fail closed.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        view: viewSchema(),
      },
      required: ["runId", "view"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "view"]);
        const runId = requireRunId(record);
        const view = requireObjectField(record, "view");
        const agent = agentOf(callCtx);
        // Fail closed (audit F2): unknown/empty agent is denied, matching the
        // tool.execute.before hook — the tool itself must not depend on it.
        if (!isViewWriteAgent(agent)) {
          throw new InputError(
            `view_write denied for agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)}`,
          );
        }
        writeView(runDirFor(ctx, runId), view);
        return jsonResult({ ok: true, runId });
      }),
  });

  editor.add({
    name: "plan_write",
    description:
      "Write the coordinator plan.json (§8) for a run. Coordinator agent only (fail closed, #113). Validation is delegated to core; invalid plans fail closed.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        plan: planSchema(),
      },
      required: ["runId", "plan"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "plan"]);
        const runId = requireRunId(record);
        const plan = requireObjectField(record, "plan");
        const agent = agentOf(callCtx);
        // Fail closed (#113): plan.json is the coordinator artifact (§8),
        // mirroring the view_write gate — unknown/empty agent is denied.
        if (!isPlanWriteAgent(agent)) {
          throw new InputError(
            `plan_write denied for agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)}`,
          );
        }
        writePlan(runDirFor(ctx, runId), plan);
        return jsonResult({ ok: true, runId });
      }),
  });

  editor.add({
    name: "swarm_add",
    description:
      "Create swarm member(s) and their host sessions (Tier 3D1, §3.4): registers the member, creates its workspace, opens a bound session (declared binding), posts the `@name <brief>` board brief as coordinator, then prompts the session with the brief. Fan out with tasks/n (integer 1..16): names become name-1..name-n. An existing unbound member resumes (retry after a workspace/session.create failure). fork{fromMember|sessionID} prepends the source session's recent context (last 20 messages) to the prompt. Returns JSON {members:[{name,sessionID,workspace,workspaceMode,createdSeq}]} where createdSeq is the brief post seq.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Base member name (fan-out appends -1..-n)."),
        brief: { type: "string", minLength: 1, description: "Brief text posted as `@name <brief>` and prompted to the new session." },
        role: { type: "string", pattern: ROLE_NAME_PATTERN.source, minLength: 1, description: "Agent/role name (default worker); host validates custom agents loudly." },
        model: modelSchema(),
        workspace: workspaceModeSchema(),
        channels: { type: "array", items: channelNameSchema("Subscribed channel name."), description: "Explicit channel subscriptions." },
        tasks: { type: "integer", minimum: 1, maximum: 16, description: "Fan-out count (alias of n)." },
        n: { type: "integer", minimum: 1, maximum: 16, description: "Fan-out count (alias of tasks)." },
        fork: {
          type: "object",
          description: "Optional fork source {fromMember?, sessionID?}; omitted fields fall back to the caller in that order (fromMember member, else caller session).",
          properties: {
            fromMember: memberSchema("Fork source member name."),
            sessionID: { type: "string", minLength: 1, description: "Fork source host session id." },
          },
          additionalProperties: false,
        },
      },
      required: ["runId", "name", "brief"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "name", "brief", "role", "model", "workspace", "channels", "tasks", "n", "fork"]);
        const runId = requireRunId(record);
        const runDir = runDirFor(ctx, runId);
        const baseName = requireNonEmptyString(record, "name");
        if (!MEMBER_PATTERN.test(baseName) || baseName === "all" || baseName === "coordinator") {
          throw new InputError(`name is not a valid member name: ${boundedEcho(baseName)}`);
        }
        const brief = requireNonEmptyString(record, "brief");
        const roleOpt = optionalString(record, "role");
        if (roleOpt !== undefined && !ROLE_NAME_PATTERN.test(roleOpt)) {
          throw new InputError(`role is not a valid role name: ${boundedEcho(roleOpt)}`);
        }
        const modelRef = optionalModelRef(record);
        const workspaceMode = parseWorkspaceMode(record["workspace"]);
        const channels = optionalChannels(record);
        const count = parseFanoutCount(record);
        const memberNames: string[] = [];
        for (let i = 1; i <= count; i += 1) {
          const memberName = count > 1 ? `${baseName}-${i}` : baseName;
          if (!MEMBER_PATTERN.test(memberName)) {
            throw new InputError(`fan-out member name is not valid: ${boundedEcho(memberName)}`);
          }
          memberNames.push(memberName);
        }
        // Fork resolution BEFORE creating anything for any member (§R4):
        // the source context tail is fetched first, so an unresolvable
        // source fails with zero side effects.
        let forkPrefix = "";
        if (record["fork"] !== undefined) {
          const fork = requireObjectField(record, "fork");
          assertAllowedKeys(fork, ["fromMember", "sessionID"]);
          const fromMember = optionalString(fork, "fromMember");
          const forkSessionID = optionalString(fork, "sessionID");
          let sourceSessionID: string | null = null;
          if (forkSessionID !== undefined && forkSessionID.trim() !== "") {
            sourceSessionID = forkSessionID;
          } else if (fromMember !== undefined && fromMember.trim() !== "") {
            let sourceMember: MemberRecord | null = null;
            try {
              sourceMember = getMember(runDir, fromMember);
            } catch (error) {
              throw new InputError(`swarm_add fork source member unresolvable: ${boundedEcho(fromMember)}: ${detailText(error)}`);
            }
            sourceSessionID = sourceMember.sessionID;
            if (sourceSessionID === null) {
              throw new InputError(`swarm_add fork source member is unbound: ${boundedEcho(fromMember)}`);
            }
          } else {
            sourceSessionID = callSessionID(callCtx);
          }
          if (sourceSessionID === null || sourceSessionID.trim() === "") {
            throw new InputError("swarm_add fork source unresolvable: no sessionID given and no caller/fork session available");
          }
          const contextFn = requireHostSessionFn(ctx, "context");
          let rawContext: unknown;
          try {
            rawContext = await contextFn({ sessionID: sourceSessionID });
          } catch (error) {
            throw new InputError(
              `swarm_add fork source unresolvable (session ${boundedEcho(sourceSessionID)}): ${detailText(error)}`,
            );
          }
          const tail = forkContextTail(rawContext);
          if (tail.trim() === "") {
            throw new InputError(`swarm_add fork source produced no context text (session ${boundedEcho(sourceSessionID)})`);
          }
          forkPrefix = `--- forked context (session ${boundedEcho(sourceSessionID)}) ---\n${tail}\n--- end forked context ---\n\n`;
        }
        // Preflight the session functions before any member is created:
        // absence fails clean, while a mid-sequence create *failure*
        // leaves the unbound record for a resume retry (below).
        const createFn = requireHostSessionFn(ctx, "create");
        const promptFn = requireHostSessionFn(ctx, "prompt");
        const callerMember = callerBoundMember(runDir, callCtx);
        const parentMember = callerMember?.name ?? "coordinator";
        const projectDir = resolveCwd(ctx);
        const membersOut: Array<Record<string, unknown>> = [];
        for (const memberName of memberNames) {
          const existing = registryMember(runDir, memberName);
          if (existing !== null && existing.state === "killed") {
            throw new InputError(`member ${memberName} is killed and its name cannot be reused`);
          }
          if (existing !== null && existing.sessionID !== null) {
            throw new InputError(
              `member ${memberName} already exists bound to session ${boundedEcho(existing.sessionID)}; kill it before re-adding a replacement under a fresh name`,
            );
          }
          if (existing === null) {
            try {
              addMember(runDir, {
                name: memberName,
                role: roleOpt ?? "worker",
                parentMember,
                workspace: { mode: workspaceMode },
                ...(modelRef !== undefined ? { model: modelRef } : {}),
                ...(channels !== undefined ? { channels } : {}),
              });
            } catch (error) {
              throw new InputError(`swarm_add addMember step failed for member ${memberName}: ${detailText(error)}`);
            }
          }
          const effectiveRole = roleOpt ?? existing?.role ?? "worker";
          const roleAgent = roleAgentForRole(effectiveRole);
          let workspace: MemberWorkspace;
          try {
            workspace = createMemberWorkspace(runDir, projectDir, memberName, workspaceMode);
          } catch (error) {
            throw new InputError(
              `swarm_add workspace step failed for member ${memberName} (unbound record remains; retry swarm_add to resume): ${detailText(error)}`,
            );
          }
          const wsPath = workspace.path ?? projectDir;
          let sessionID: string;
          try {
            const created = await createFn({
              agent: roleAgent,
              location: { directory: wsPath },
              ...(modelRef !== undefined ? { model: modelRef } : {}),
            });
            const createdID = createdSessionID(created);
            if (createdID === null) throw new Error("session.create returned no session id");
            sessionID = createdID;
          } catch (error) {
            throw new InputError(
              `swarm_add session.create step failed for member ${memberName} (unbound record remains; retry swarm_add to resume): ${detailText(error)}`,
            );
          }
          try {
            bindMemberSession(runDir, memberName, sessionID, roleAgent);
          } catch (error) {
            throw new InputError(
              `swarm_add bind step failed for member ${memberName} session ${boundedEcho(sessionID)}: ${detailText(error)}`,
            );
          }
          registerBoundSessionID(sessionID);
          let briefMessage;
          try {
            briefMessage = appendBoardMessage(runDir, { from: "coordinator", text: `@${memberName} ${brief}` });
          } catch (error) {
            throw new InputError(
              `swarm_add board post step failed for member ${memberName} session ${boundedEcho(sessionID)} (member and session exist): ${detailText(error)}`,
            );
          }
          try {
            await promptFn({ sessionID, text: `${forkPrefix}${brief}` });
          } catch (error) {
            throw new InputError(
              `swarm_add prompt step failed for member ${memberName} session ${boundedEcho(sessionID)} (member and session exist, brief board seq ${briefMessage.seq}): ${detailText(error)}`,
            );
          }
          membersOut.push({
            name: memberName,
            sessionID,
            workspace: wsPath,
            workspaceMode: workspace.mode,
            role: effectiveRole,
            createdSeq: briefMessage.seq,
          });
        }
        return jsonResult({ members: membersOut });
      }),
  });

  editor.add({
    name: "swarm_status",
    description:
      "Render swarm member status (Tier 3D1): one line per member with derived state (killed wins; a busy host session reads working; otherwise the registry state), model, workspace, channels and receipts. Bound-session `session.get` failures degrade that member to unknown values and never fail the whole status.",
    input: {
      type: "object",
      properties: { runId: runIdSchema() },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId"]);
        const runId = requireRunId(record);
        const runDir = runDirFor(ctx, runId);
        const members = listMembers(runDir);
        const getFn = hostFn(ctx, "session", "get");
        let boundCount = 0;
        let killedCount = 0;
        const lines: string[] = [];
        for (const member of members) {
          if (member.sessionID !== null) boundCount += 1;
          if (member.state === "killed") killedCount += 1;
          let parsedGet: ParsedSessionGet | null = null;
          if (member.sessionID !== null && getFn !== undefined) {
            try {
              parsedGet = parseSessionGet(await getFn({ sessionID: member.sessionID }));
            } catch {
              parsedGet = null;
            }
          }
          let derivedState: string = member.state;
          if (member.state !== "killed" && parsedGet !== null && parsedGet.busy === true && parsedGet.idle !== true) {
            derivedState = "working";
          }
          const modelText = member.model?.id ?? parsedGet?.modelID ?? "inherit";
          const workspaceText = member.workspace.path ?? member.workspace.mode;
          const channelsText = member.channels.length > 0 ? member.channels.join(",") : "-";
          const parkedText = member.parkedSinceSeq === null ? "-" : String(member.parkedSinceSeq);
          const sessionText = member.sessionID === null ? "unbound" : "bound";
          const tokensText =
            parsedGet !== null && parsedGet.tokensTotal !== null ? String(parsedGet.tokensTotal) : "unknown";
          lines.push(
            `${member.name} role=${member.role} state=${derivedState} model=${modelText} workspace=${workspaceText} channels=${channelsText} lastReadSeq=${member.lastReadSeq} parkedSinceSeq=${parkedText} session=${sessionText} tokens=${tokensText}`,
          );
        }
        const header = `runId=${runId} members=${members.length} bound=${boundCount} killed=${killedCount}`;
        return textResult([header, ...lines].join("\n"));
      }),
  });

  editor.add({
    name: "swarm_kill",
    description:
      "Kill a swarm member (Tier 3D1, §Q2): coordinator, or the member that added the target (parentMember), only. Land guard refuses unlanded workspace commits unless force:true. Protocol: mark killed, interrupt the bound session, wait for it to settle, remove the workspace, remove the session, post a [killed] board notice. Repeat kills are idempotent (already-killed JSON, workspace cleanup resumed). Partial host failures still return killed JSON with a detail field.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Member to kill."),
        force: { type: "boolean", description: "Override the unlanded-commits land guard." },
      },
      required: ["runId", "name"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "name", "force"]);
        const runId = requireRunId(record);
        const name = requireNonEmptyString(record, "name");
        const force = record["force"];
        if (force !== undefined && typeof force !== "boolean") {
          throw new InputError(`force must be a boolean: ${boundedEcho(force)}`);
        }
        const runDir = runDirFor(ctx, runId);
        const target = getMember(runDir, name);
        const callerMember = callerBoundMember(runDir, callCtx);
        const authorized =
          isCoordinatorAgent(callCtx) ||
          (callerMember !== null && target.parentMember === callerMember.name);
        if (!authorized) {
          throw new InputError(
            `swarm_kill denied: only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may kill ${target.name}`,
          );
        }
        if (target.state === "killed") {
          let workspaceRemoved = true;
          let detail: string | undefined;
          if (target.workspace.mode !== "inherit" && target.workspace.path !== undefined) {
            try {
              removeMemberWorkspace(runDir, target.name);
              workspaceRemoved = getMember(runDir, target.name).workspace.path === undefined;
              if (!workspaceRemoved) detail = "workspace: path remains after removal";
            } catch (error) {
              workspaceRemoved = false;
              detail = `workspace: ${detailText(error)}`;
            }
          }
          return jsonResult({
            outcome: "killed",
            alreadyKilled: true,
            name: target.name,
            interrupted: false,
            workspaceRemoved,
            ...(detail !== undefined ? { detail } : {}),
          });
        }
        // Land guard (§Q2): refresh commits-ahead before flagging the kill;
        // a refresh failure here fails with ERROR content, member NOT flagged.
        let workspaceNow = target.workspace;
        if (workspaceNow.mode !== "inherit" && workspaceNow.path !== undefined) {
          workspaceNow = refreshMemberWorkspace(runDir, target.name);
        }
        if ((workspaceNow.commitsAhead ?? 0) > 0 && workspaceNow.landed !== true && force !== true) {
          throw new InputError(
            `swarm_kill refused: member ${target.name} has unlanded commits (commitsAhead=${workspaceNow.commitsAhead ?? 0}); land the work first or pass force:true to kill anyway`,
          );
        }
        const marked = markMemberKilled(runDir, target.name);
        const sessionID = marked.sessionID;
        const details: string[] = [];
        let interrupted = false;
        if (sessionID !== null) {
          const interruptFn = hostFn(ctx, "session", "interrupt");
          if (interruptFn === undefined) {
            details.push("interrupt: host session API unavailable");
          } else {
            try {
              const interruptResult = await interruptFn({ sessionID });
              const interruptedValue = isRecord(interruptResult) ? safeGet(interruptResult, "interrupted") : undefined;
              interrupted = typeof interruptedValue === "boolean" ? interruptedValue : true;
            } catch (error) {
              details.push(`interrupt: ${detailText(error)}`);
            }
          }
          const waitFn = hostFn(ctx, "session", "wait");
          if (waitFn === undefined) {
            details.push("wait: host session API unavailable");
          } else {
            try {
              await waitFn({ sessionID });
            } catch (error) {
              details.push(`wait: ${detailText(error)}`);
            }
          }
        }
        let workspaceRemoved = false;
        try {
          removeMemberWorkspace(runDir, target.name);
          workspaceRemoved =
            marked.workspace.mode === "inherit" || getMember(runDir, target.name).workspace.path === undefined;
          if (!workspaceRemoved) details.push("workspace: path remains after removal");
        } catch (error) {
          details.push(`workspace: ${detailText(error)}`);
        }
        if (sessionID !== null) {
          const removeFn = hostFn(ctx, "session", "remove");
          if (removeFn === undefined) {
            details.push("session.remove: host session API unavailable");
          } else {
            try {
              await removeFn({ sessionID });
            } catch (error) {
              details.push(`session.remove: ${detailText(error)}`);
            }
          }
        }
        try {
          appendBoardMessage(runDir, { from: "coordinator", text: `@coordinator [killed] ${target.name}` });
        } catch (error) {
          details.push(`board notice: ${detailText(error)}`);
        }
        return jsonResult({
          outcome: "killed",
          name: target.name,
          interrupted,
          workspaceRemoved,
          sessionID,
          ...(details.length > 0 ? { detail: details.join("; ") } : {}),
        });
      }),
  });

  editor.add({
    name: "swarm_model",
    description:
      "Switch a member's model (Tier 3D1, §Q6): bound members switch only when not busy (session stays the same, conversation kept), then the registry declaration updates; unbound members update the registry only. The coordinator may omit name to switch its own session (no registry row).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Target member (default: caller-bound member, else coordinator self)."),
        model: modelSchema(),
      },
      required: ["runId", "model"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "name", "model"]);
        const runId = requireRunId(record);
        if (record["model"] === undefined) throw new InputError("model is required");
        const modelRef = validateModelRef(record["model"]);
        const nameOpt = optionalString(record, "name");
        if (nameOpt !== undefined && nameOpt.trim() === "") {
          throw new InputError("name must be a non-empty string");
        }
        const runDir = runDirFor(ctx, runId);
        const callerMember = callerBoundMember(runDir, callCtx);
        const targetName = nameOpt ?? callerMember?.name;
        if (targetName === undefined) {
          if (!isCoordinatorAgent(callCtx)) {
            throw new InputError("swarm_model denied: no target member and caller is not the coordinator");
          }
          const selfSessionID = callSessionID(callCtx);
          if (selfSessionID === null) {
            throw new InputError("swarm_model denied: coordinator self-switch requires the caller sessionID");
          }
          const switchFn = requireHostSessionFn(ctx, "switchModel");
          try {
            await switchFn({ sessionID: selfSessionID, model: modelRef });
          } catch (error) {
            throw new InputError(
              `swarm_model self-switch failed for session ${boundedEcho(selfSessionID)}: ${detailText(error)}`,
            );
          }
          return jsonResult({ switched: "coordinator-self", model: modelRef });
        }
        const target = getMember(runDir, targetName);
        if (target.state === "killed") {
          throw new InputError(`swarm_model denied: member ${target.name} is killed`);
        }
        if (target.sessionID !== null) {
          const getFn = requireHostSessionFn(ctx, "get");
          let parsedGet: ParsedSessionGet;
          try {
            parsedGet = parseSessionGet(await getFn({ sessionID: target.sessionID }));
          } catch (error) {
            throw new InputError(
              `swarm_model cannot verify member ${target.name} is not busy (session.get failed): ${detailText(error)}`,
            );
          }
          if (parsedGet.busy === true && parsedGet.idle !== true) {
            throw new InputError(`swarm_model refused: member ${target.name} is busy; wait for it to stop`);
          }
          const switchFn = requireHostSessionFn(ctx, "switchModel");
          try {
            await switchFn({ sessionID: target.sessionID, model: modelRef });
          } catch (error) {
            throw new InputError(
              `swarm_model switchModel failed for member ${target.name} session ${boundedEcho(target.sessionID)}: ${detailText(error)}`,
            );
          }
          try {
            updateMember(runDir, target.name, { model: modelRef });
          } catch (error) {
            throw new InputError(
              `swarm_model switched session ${boundedEcho(target.sessionID)} for member ${target.name} but the registry update failed: ${detailText(error)}`,
            );
          }
          return jsonResult({ switched: target.name, name: target.name, model: modelRef, sessionID: target.sessionID });
        }
        updateMember(runDir, target.name, { model: modelRef });
        return jsonResult({ switched: target.name, name: target.name, model: modelRef, sessionID: null });
      }),
  });

  editor.add({
    name: "swarm_models",
    description:
      "List host models live (Tier 3D1, §Q6): one line per model `providerID/id variants=… quota_remaining=unknown quota_resets=unknown`, plus a `default:` line. No model ids are hardcoded and no quota numbers are fabricated (no host quota surface exists).",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, []);
        const listFn = requireHostModelFn(ctx, "list");
        let rawList: unknown;
        try {
          rawList = await listFn(undefined);
        } catch (error) {
          throw new InputError(`host model API unavailable: ctx.model.list failed: ${detailText(error)}`);
        }
        const entries: unknown[] = Array.isArray(rawList)
          ? rawList
          : isRecord(rawList) && Array.isArray(safeGet(rawList, "data"))
            ? (safeGet(rawList, "data") as unknown[])
            : [];
        if (entries.length === 0) {
          throw new InputError("host model API unavailable: ctx.model.list returned no model records");
        }
        const renderModel = (entry: unknown): string | null => {
          if (!isRecord(entry)) return null;
          const providerID = safeGet(entry, "providerID");
          const id = safeGet(entry, "id") ?? safeGet(entry, "modelID");
          if (typeof providerID !== "string" || providerID.trim() === "" || typeof id !== "string" || id.trim() === "") {
            return null;
          }
          const variantsRaw = safeGet(entry, "variants");
          const variantIDs: string[] = [];
          if (Array.isArray(variantsRaw)) {
            for (const variant of variantsRaw) {
              if (typeof variant === "string" && variant.trim() !== "") variantIDs.push(variant);
              else if (isRecord(variant)) {
                const variantID = safeGet(variant, "id");
                if (typeof variantID === "string" && variantID.trim() !== "") variantIDs.push(variantID);
              }
            }
          }
          return `${providerID}/${id} variants=${variantIDs.length > 0 ? variantIDs.join(",") : "-"} quota_remaining=unknown quota_resets=unknown`;
        };
        const lines: string[] = [];
        for (const entry of entries) {
          const line = renderModel(entry);
          if (line !== null) lines.push(line);
        }
        if (lines.length === 0) {
          throw new InputError("host model API unavailable: ctx.model.list returned no usable model records");
        }
        let defaultText = "unknown";
        const defaultFn = hostFn(ctx, "model", "default");
        if (defaultFn !== undefined) {
          try {
            const rawDefault = await defaultFn(undefined);
            const recordDefault = isRecord(rawDefault) && isRecord(safeGet(rawDefault, "data"))
              ? (safeGet(rawDefault, "data") as Record<string, unknown>)
              : rawDefault;
            if (isRecord(recordDefault)) {
              const providerID = safeGet(recordDefault, "providerID");
              const id = safeGet(recordDefault, "id") ?? safeGet(recordDefault, "modelID");
              if (typeof providerID === "string" && typeof id === "string" && providerID.trim() !== "" && id.trim() !== "") {
                defaultText = `${providerID}/${id}`;
              }
            }
          } catch {
            defaultText = "unknown";
          }
        }
        lines.push(`default: ${defaultText}`);
        return textResult(lines.join("\n"));
      }),
  });

  editor.add({
    name: "swarm_title",
    description:
      "Set the run title as a board post from coordinator with text `[title] <title>` (Tier 3D1); returns JSON {seq}. Coordinator agent only. No run.json field is mutated (honest board-post port of agy's UI title).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        title: { type: "string", minLength: 1, description: "Run title text." },
      },
      required: ["runId", "title"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "title"]);
        const runId = requireRunId(record);
        const title = requireNonEmptyString(record, "title");
        if (!isCoordinatorAgent(callCtx)) {
          const agent = agentOf(callCtx);
          throw new InputError(
            `swarm_title denied: coordinator only (agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)})`,
          );
        }
        const message = appendBoardMessage(runDirFor(ctx, runId), { from: "coordinator", text: `[title] ${title}` });
        return jsonResult({ seq: message.seq });
      }),
  });

  editor.add({
    name: "swarm_channel",
    description:
      "Channel operations (Tier 3D1): op create|subscribe|unsubscribe|list|archive over the member registry. Coordinator may run any op; a bound member may subscribe/unsubscribe only itself (member omitted = caller); list is a read for any caller (mirroring board_read visibility). `name` is the channel name; list returns JSON {channels} including archived flags.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"], description: "Channel operation." },
        name: channelNameSchema("Channel name (required except for list)."),
        topic: { type: "string", description: "Channel topic for create." },
        member: memberSchema("Target member for subscribe/unsubscribe."),
      },
      required: ["runId", "op"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "op", "name", "topic", "member"]);
        const runId = requireRunId(record);
        const op = requireNonEmptyString(record, "op");
        if (op !== "create" && op !== "subscribe" && op !== "unsubscribe" && op !== "list" && op !== "archive") {
          throw new InputError(`op must be create, subscribe, unsubscribe, list, or archive: ${boundedEcho(op)}`);
        }
        const runDir = runDirFor(ctx, runId);
        const coordinator = isCoordinatorAgent(callCtx);
        const callerMember = callerBoundMember(runDir, callCtx);
        if (op === "list") {
          const channels = loadMembers(runDir).channels.map((channel) => ({ ...channel }));
          return jsonResult({ channels });
        }
        const channelName = requireNonEmptyString(record, "name");
        if (!CHANNEL_PATTERN.test(channelName)) {
          throw new InputError(`name is not a valid channel name: ${boundedEcho(channelName)}`);
        }
        if (op === "create" || op === "archive") {
          if (!coordinator) {
            throw new InputError(`swarm_channel ${op} denied: coordinator only`);
          }
          if (op === "create") {
            const topic = optionalString(record, "topic") ?? "";
            const created = createChannel(runDir, { name: channelName, topic, creator: "coordinator" });
            return jsonResult({ op, channel: created.name, record: created });
          }
          archiveChannel(runDir, channelName);
          return jsonResult({ op, channel: channelName, archived: true });
        }
        // subscribe / unsubscribe: coordinator for any member; a bound
        // member only for itself.
        const memberOpt = optionalString(record, "member");
        if (memberOpt !== undefined && memberOpt.trim() === "") {
          throw new InputError("member must be a non-empty string");
        }
        let targetMember: string | undefined;
        if (coordinator) {
          targetMember = memberOpt;
          if (targetMember === undefined) {
            throw new InputError(`swarm_channel ${op} denied: member is required`);
          }
        } else if (callerMember !== null) {
          targetMember = memberOpt ?? callerMember.name;
          if (targetMember !== callerMember.name) {
            throw new InputError(
              `swarm_channel ${op} denied: a member may ${op} only itself (caller ${callerMember.name})`,
            );
          }
        } else {
          throw new InputError(`swarm_channel ${op} denied: coordinator or the subscribing member only`);
        }
        if (op === "subscribe") subscribeMember(runDir, targetMember, channelName);
        else unsubscribeMember(runDir, targetMember, channelName);
        return jsonResult({ op, channel: channelName, member: targetMember });
      }),
  });
}

function permissionEvaluateHandler(notes: string[], hostCtx?: unknown): HookHandler {
  return (event) => {
    try {
      if (!isRecord(event)) return;
      const agent = agentOf(event);
      const display = boundedEcho(agent === "" ? (agentNameCandidates(event)[0] ?? "<unknown>") : agent);
      const action = asString(safeGet(event, "action"));
      const tool = toolNameOf(event);
      // Deny-direction extraction (#169): object-shaped agents and
      // bash/shell.execute/tool-field shell variants must not slip past.
      const readOnly = agentTokensForDeny(event).some((token) => READ_ONLY_SHELL_AGENTS.has(token));
      if (readOnly && (valueHintsShell(action) || valueHintsShell(tool))) {
        markDenied(event, notes, `permission shell denied for read-only agent ${display}`, hostCtx);
      }
      // Spawn denial (#243): swarm subagent-role agents must not spawn.
      // Primary/default/coordinator sessions keep the host spawn contract.
      const spawnAction = isSpawnTool(action) || isSpawnTool(tool);
      if (spawnAction && isSwarmSubagentRoleAgent(event)) {
        markDenied(event, notes, `subagent spawn denied for swarm subagent role agent ${display}`, hostCtx);
      } else if (spawnAction) {
        // #243-residual (3D1): a session this process bound to a member
        // must not spawn regardless of its agent name (e.g. `general`).
        // Missing sessionID in the event falls through to the role rule.
        const boundSessionID = eventSessionID(event);
        if (boundSessionID !== null && boundMemberSessionIDs.has(boundSessionID)) {
          markDenied(
            event,
            notes,
            `subagent spawn denied for bound member session ${boundedEcho(boundSessionID)} (agent ${display})`,
            hostCtx,
          );
        }
      }
    } catch (error) {
      notes.push(`permission.evaluate handler ignored malformed event (${errorMessage(error)})`);
    }
  };
}

function toolExecuteBeforeHandler(notes: string[], hostCtx?: unknown): HookHandler {
  return (event) => {
    try {
      if (!isRecord(event)) return;
      const toolName = toolNameOf(event);
      const agent = agentOf(event);
      const display = boundedEcho(agent === "" ? "<unknown>" : agent);
      // #238: narrator is files-only (GT §4.1) — deny board_post/board_wait
      // in the hook as well as in the tool bodies, because custom-tool
      // actions may not be permission-checked by the host. All other
      // agents keep their existing rules (no general role table here).
      if (isBoardPostTool(toolName) && eventIsNarrator(event)) {
        markDenied(event, notes, `board_post denied for narrator (agent: ${display})`, hostCtx);
      }
      if (isBoardWaitTool(toolName) && eventIsNarrator(event)) {
        markDenied(event, notes, `board_wait denied for narrator (agent: ${display})`, hostCtx);
      }
      if (isViewWriteTool(toolName) && !isViewWriteAgent(agent)) {
        markDenied(
          event,
          notes,
          `view_write requires narrator/coordinator (agent: ${display})`,
          hostCtx,
        );
      }
      if (isPlanWriteTool(toolName) && !isPlanWriteAgent(agent)) {
        markDenied(event, notes, `plan_write requires coordinator (agent: ${display})`, hostCtx);
      }
      // Swarm subagent-role agents must not spawn subagents (#243).
      if (isSpawnTool(toolName) && isSwarmSubagentRoleAgent(event)) {
        markDenied(
          event,
          notes,
          `subagent spawn denied for swarm subagent role agent ${display} (tool ${boundedEcho(toolName)})`,
          hostCtx,
        );
      } else if (isSpawnTool(toolName)) {
        // #243-residual (3D1): bound member sessions never spawn, any agent.
        const boundSessionID = eventSessionID(event);
        if (boundSessionID !== null && boundMemberSessionIDs.has(boundSessionID)) {
          markDenied(
            event,
            notes,
            `subagent spawn denied for bound member session ${boundedEcho(boundSessionID)} (tool ${boundedEcho(toolName)})`,
            hostCtx,
          );
        }
      }
    } catch (error) {
      notes.push(`tool.execute.before handler ignored malformed event (${errorMessage(error)})`);
    }
  };
}

/**
 * Register hooks at every guarded registrar shape the host may expose,
 * under canonical SHORT names (`"evaluate"`, `"execute.before"` — probed
 * live on v2.6.6, #196; the long `"tool.execute.before"` /
 * `"permission.evaluate"` names throw). Every host property read goes
 * through `safeGet`, and each attempt is isolated: a throwing/missing
 * registrar only records a note and never breaks `setup` (never-throw
 * invariant, #149/#150/#163/#199).
 */
function registerHooks(ctx: unknown, notes: string[]): Record<string, HookHandler> {
  const permissionEvaluate = permissionEvaluateHandler(notes, ctx);
  const toolExecuteBefore = toolExecuteBeforeHandler(notes, ctx);
  const attempts: Array<{ label: string; run: () => void }> = [];

  const permissionObj = safeGet(ctx, "permission");
  const permissionHook = safeGet(permissionObj, "hook");
  if (typeof permissionHook === "function") {
    attempts.push({
      label: "permission hook (evaluate)",
      run: () => {
        (permissionHook as (name: string, handler: HookHandler) => unknown).call(
          permissionObj,
          "evaluate",
          permissionEvaluate,
        );
      },
    });
  }

  const toolObj = safeGet(ctx, "tool");
  const toolExecuteObj = safeGet(toolObj, "execute");
  const toolBefore = safeGet(toolExecuteObj, "before");
  if (typeof toolBefore === "function") {
    attempts.push({
      label: "tool.execute.before hook",
      run: () => {
        (toolBefore as (handler: HookHandler) => unknown).call(toolExecuteObj, toolExecuteBefore);
      },
    });
  }

  const toolHook = safeGet(toolObj, "hook");
  if (typeof toolHook === "function") {
    attempts.push({
      label: "tool hook (execute.before)",
      run: () => {
        (toolHook as (name: string, handler: HookHandler) => unknown).call(
          toolObj,
          "execute.before",
          toolExecuteBefore,
        );
      },
    });
  }

  const genericHook = safeGet(ctx, "hook");
  if (typeof genericHook === "function") {
    attempts.push(
      {
        label: "permission hook (evaluate)",
        run: () => {
          (genericHook as (name: string, handler: HookHandler) => unknown).call(
            ctx,
            "evaluate",
            permissionEvaluate,
          );
        },
      },
      {
        label: "tool hook (execute.before)",
        run: () => {
          (genericHook as (name: string, handler: HookHandler) => unknown).call(
            ctx,
            "execute.before",
            toolExecuteBefore,
          );
        },
      },
    );
  }

  for (const attempt of attempts) {
    try {
      attempt.run();
      notes.push(`registered: ${attempt.label}`);
    } catch (error) {
      notes.push(`hook registration failed (${attempt.label}): ${errorMessage(error)}`);
      // Loud, not note-only (#169): a silently hookless plugin must be
      // visible in host logs at setup time, not only at unload.
      loudSignal(
        ctx,
        "warn",
        `[teamwork] WARN: hook registration failed (${attempt.label}): ${errorMessage(error)}`,
      );
    }
  }
  if (attempts.length === 0) {
    notes.push("hook registration degraded: no hook registrar available");
    loudSignal(
      ctx,
      "warn",
      "[teamwork] WARN: hook registration degraded: no hook registrar available on host context (permission/tool hooks not registered)",
    );
  }

  return {
    "permission.evaluate": permissionEvaluate,
    "tool.execute.before": toolExecuteBefore,
  };
}

const plugin = {
  id: "opencode-teamwork",
  // Hardcoded, not imported from package.json: the shipped entry may be
  // loaded as a raw single TS file by the Bun host or copied alone into
  // `.opencode/plugins/` as one bundle, where a relative package.json
  // import would not resolve. A unit test asserts sync with package.json
  // (#209), so drift fails `bun run check` instead of shipping silently.
  version: "0.1.0",
  setup(ctx: PluginContext): SetupCleanup {
    const notes: string[] = [];
    const hostCtx: unknown = ctx;
    // Tools section (isolated): never throws for any host shape (#149/#199).
    // The transform callback is DEFERRED on v2.6.6 (probed live: setup
    // returns with the callback unfired; the host invokes it ~60ms later,
    // once per registration context), so the degraded/registered signal
    // is emitted when the callback completes. Setup-end signals only an
    // unavailable/throwing transform; a transform that accepts the
    // callback but never fires it stays silent here and fails the
    // host-drift smoke's positive-evidence grep (#201) — fail-closed.
    let toolsFailure: string | undefined;
    const recordToolsFailure = (message: string): void => {
      if (toolsFailure === undefined) toolsFailure = message;
      notes.push(`tool registration degraded: ${message}`);
    };
    const emitToolSignal = (detail: string | undefined, count: number): void => {
      if (detail !== undefined || count === 0) {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: tool registration degraded: ${detail ?? "no tools registered"} (registered ${count} tools)`,
        );
      } else {
        loudSignal(hostCtx, "info", `[teamwork] registered ${count} tools`);
      }
    };
    try {
      const toolObj = safeGet(hostCtx, "tool");
      const transform = safeGet(toolObj, "transform");
      if (typeof transform === "function") {
        try {
          (transform as (fn: (editor: ToolEditor) => void) => unknown).call(
            toolObj,
            (editor: ToolEditor) => {
              let localFailure: string | undefined;
              let localRegistered = 0;
              const fail = (message: string): void => {
                if (localFailure === undefined) localFailure = message;
                recordToolsFailure(message);
              };
              // Per-call isolation: a missing/throwing namespace cannot
              // block adds, and one throwing add cannot block the rest.
              const safeEditor: ToolEditor = {
                namespace: (ns) => {
                  const namespaceFn = safeGet(editor, "namespace");
                  if (typeof namespaceFn !== "function") {
                    fail("editor.namespace unavailable");
                    return;
                  }
                  try {
                    (namespaceFn as (ns: { name: string; description: string }) => unknown).call(editor, ns);
                  } catch (error) {
                    fail(`editor.namespace failed: ${errorMessage(error)}`);
                  }
                },
                add: (toolDef) => {
                  const addFn = safeGet(editor, "add");
                  if (typeof addFn !== "function") {
                    fail("editor.add unavailable");
                    return;
                  }
                  try {
                    (addFn as (tool: ToolDefinition) => unknown).call(editor, toolDef);
                    localRegistered += 1;
                  } catch (error) {
                    fail(`editor.add(${toolDef.name}) failed: ${errorMessage(error)}`);
                  }
                },
              };
              try {
                registerTools(hostCtx, safeEditor);
              } catch (error) {
                fail(`registerTools failed: ${errorMessage(error)}`);
              }
              emitToolSignal(localFailure, localRegistered);
            },
          );
        } catch (error) {
          const message = `tool.transform failed: ${errorMessage(error)}`;
          recordToolsFailure(message);
          emitToolSignal(message, 0);
        }
      } else {
        const message = "tool.transform unavailable; no tools registered";
        recordToolsFailure(message);
        emitToolSignal(message, 0);
      }
    } catch (error) {
      const message = `tool registration failed: ${errorMessage(error)}`;
      recordToolsFailure(message);
      emitToolSignal(message, 0);
    }
    // Hooks section (isolated per attempt inside registerHooks).
    let hooks: Record<string, HookHandler> = {};
    try {
      hooks = registerHooks(hostCtx, notes);
    } catch (error) {
      notes.push(`hook registration failed: ${errorMessage(error)}`);
      loudSignal(hostCtx, "warn", `[teamwork] WARN: hook registration failed: ${errorMessage(error)}`);
    }
    const cleanup: SetupCleanup = Object.assign(
      (): string[] => {
        notes.push("cleanup: plugin unloaded");
        return [...notes];
      },
      { hooks },
    );
    return cleanup;
  },
};

export default plugin;
