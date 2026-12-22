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
  ID_PATTERN,
  MAX_BOARD_TEXT_BYTES,
  MAX_GOAL_BYTES,
  MAX_PLAN_BYTES,
  MEMBER_PATTERN,
  VIEW_KINDS,
  VIEW_SEVERITIES,
  VIEW_STATES,
  appendBoardMessage,
  bindMemberSession,
  boundedEcho,
  createRun,
  isValidRunId,
  listRuns,
  loadMembers,
  loadRun,
  messagesFor,
  readBoard,
  readBoardForMember,
  resolveRunDir,
  RunError,
  updateMember,
  wakesMember,
  writePlan,
  writeView,
  type MemberRecord,
  type UpdateMemberPatch,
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
      return { member: refreshed, killed: false };
    }
  }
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
      if (isSwarmSubagentRoleAgent(event) && (isSpawnTool(action) || isSpawnTool(tool))) {
        markDenied(event, notes, `subagent spawn denied for swarm subagent role agent ${display}`, hostCtx);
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
