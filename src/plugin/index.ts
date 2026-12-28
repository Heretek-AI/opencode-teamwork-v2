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
 * the in-process set is only a fast path — on a miss the hooks scan
 * the project registries so another process's binding still denies;
 * scan errors fail closed and deny spawn (#325).
 *
 * Tier 3D2 dynamic workflow (§3.4b, Q5/R1, GT §4.2): `workflow_run`
 * executes a coordinator-authored declarative JSON spec in this process
 * (data only — no code evaluation; see `runWorkflowSpec`): steps (`log,
 * phase, sleep, call, agent, agentMany, budget, tokens_used, trajectory,
 * bindings, return`) and JSON expressions are walked by fixed TypeScript
 * over the guarded host session seam, so nothing the coordinator
 * supplied is ever evaluated as code (unlike a shell command);
 * `allowCode:true` is always rejected — JS evaluation was removed for
 * S1523 and specs are declarative only. `workflow_status` polls the
 * process-local record. Spec failures are returned as
 * `{status:"failed", …}` JSON (never thrown into the host); tool-level
 * misuse is `ERROR:` content. Workflow records are per-setup and
 * process-local — status is lost on setup cleanup/plugin unload/host restart.
 *
 * Tier 3E-A monitor/quota/effort (§3.5/Q6/Q7, #187/#212/#213/#235/#245/#252/
 * #560/#603):
 * `monitor_wait` park-slice loop over core `detectStall` (posts at most one
 * `[stall]` alert per `nextMonitorAlert` rules, dormant on done/no-live/
 * quiet ticks only while nobody is working (#603); alert state is
 * process-local per runId like workflow records); declared-allowance
 * `[quota]` warnings and `[error]` outcome posts from the same slices,
 * whose per-member `session.get` scan is parallel and bounded by the
 * remaining call budget (#560) (`MemberRecord.quotaRemaining` = operator-
 * declared TOTAL token budget, §Q6c host quota is unknown); `effort` on
 * `swarm_add`/`swarm_model` resolves to a verified model `variant` via the
 * live `ctx.model.list()` roster; `board_post{kind:"done"}` wires core's
 * structured done post end-to-end.
 *
 * Hooks: `permission.evaluate` and `tool.execute.before` handlers are
 * registered best-effort at the registrar shapes the host may expose, under
 * the host's canonical SHORT names — `permission.hook("evaluate")` and
 * `tool.hook("execute.before")` on v2.6.6 — plus plausible fallback shapes
 * (`ctx.tool.execute.before`, `ctx.hook("evaluate"|"execute.before")`), each
 * isolated so one registrar failure cannot break `setup` (but is loud via
 * the guarded `[teamwork] WARN` signal, #169). Registration is
 * first-success-wins per handler (#292): a multi-shape host cannot
 * double-register an identity. The long names are NOT registration names
 * on v2.6.6 (#288): `"tool.execute.before"` throws there (#196), while
 * `"permission.evaluate"` is silently dead (no name validation; it
 * registers under a key that never fires). The returned `hooks` record is
 * a test seam only (#289): v2.6.6 never inspects it (only the callable
 * cleanup runs at unload), so it is keyed by the SHORT canonical names,
 * with the long descriptive names retained as aliases for existing test
 * consumers. Deny here mutates
 * (`effect: "deny"` / `denied: true`) the event object; read-back
 * verifies it only on `permission.evaluate` — on
 * `tool.execute.before` the host discards both fields (copy-back is
 * tool/input only), so that deny is loud-unverified by construction
 * (#286) — see `markDenied`. Live-host verdict (2026-12-22 Tier B1
 * probe, GROUND_TRUTH §9, v2.6.6): the `permission.evaluate` mutation IS
 * honoured (narrator shell permission-rejected under allow-all
 * frontmatter; worker-identity control executed), but the
 * `tool.execute.before` mutation was observed NOT blocking custom-tool
 * execution in the same probe (the tool body ran and its own gate denied)
 * — execute.before denies are defence-in-depth, and the tool-body gates
 * of teamwork-owned tools are the enforcement on that surface (the hook
 * name-matches broader sets such as `other_board_post`/host `subagent`,
 * which carry no teamwork body gate). `board_post` authorship fails closed on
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
 * Because v2.6.6 defers the transform callback past setup-end, an
 * accepted-but-never-fired callback is signalled by a bounded watchdog
 * (`TEAMWORK_TRANSFORM_WATCHDOG_MS`, default 5000ms) and deterministically
 * at cleanup/unload if it still never fired (#438/#287) — never by a
 * fabricated synchronous claim at setup-end.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve as resolvePath } from "node:path";
import {
  CHANNEL_PATTERN,
  ID_PATTERN,
  MAX_BOARD_CHANNELS,
  MAX_BOARD_MENTIONS,
  MAX_BOARD_TEXT_BYTES,
  MAX_CHANNEL_TOPIC_BYTES,
  MAX_GOAL_BYTES,
  MAX_MEMBER_CHANNELS,
  MAX_PLAN_BYTES,
  MAX_REGISTRY_STRING_BYTES,
  MEMBER_PATTERN,
  VIEW_KINDS,
  VIEW_SEVERITIES,
  VIEW_STATES,
  addMember,
  appendBoardMessage, appendBoardMessageWithFirstTouchBinding,
  assertModelAvailable,
  archiveChannel,
  bindMemberSession,
  boundedEcho,
  channelsFromText,
  clearPendingSessionRemoval,
  createChannel,
  createMemberWorkspace,
  createRun,
  detectStall,
  doneMessage,
  getMember,
  isAllChannelMember,
  isReservedMemberName,
  isValidRunId,
  listMembers,
  listPendingSessionRemovals,
  listRunsDetailed,
  loadMembers,
  loadRun,
  loadWorkflowSessionDepths,
  markMemberKilled,
  memberBySession,
  mentionsFromText,
  persistedJsonStringBytes,
  messagesFor,
  nextMonitorAlert,
  readBoard,
  readBoardForChannel,
  recordPendingSessionRemoval,
  refreshMemberWorkspace,
  removeMemberWorkspace,
  resolveRunDir,
  RunError,
  saveWorkflowSessionDepth,
  setWorkflowSessionDepthActive,
  setRunTitle,
  subscribeMember,
  unsubscribeMember,
  updateMember,
  wakesMember,
  writePlan,
  writeView,
  type BoardMessage,
  type ChannelRecord,
  type MemberModelRef,
  type MemberRecord,
  type MemberWorkspace,
  type StallReport,
  type UpdateMemberPatch,
  type WakesMemberOptions,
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
 * loose recursive shape: schemas mirror core constraints where they are
 * char-expressible (runId/member/role patterns and caps, sinceSeq minimum,
 * view/plan required lists) and, for byte-capped fields, declare the core
 * persisted JSON string byte cap as the schema character cap — schema
 * `maxLength` counts characters while runtime counts persisted JSON string
 * bytes (JSON escaping expands quotes/backslashes 2x and lone surrogates up
 * to 6x), and characters ≤ persisted bytes, so the schema never rejects
 * runtime-valid input (descriptions say so); escaped/multibyte values may
 * still be refused at execute. Core enforcement in the execute bodies
 * remains the invariant, the schema is advisory.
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

/**
 * Cleanup returned from `setup` (the callable runs at unload on v2.6.6).
 * `hooks` is a test seam only (#289): the host never reads it there, so
 * its keys are the SHORT canonical registration names (`evaluate`,
 * `execute.before`), with long descriptive aliases retained for existing
 * test consumers — the long names must never be used to register.
 */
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
/** swarm_status frontmatter denials (#659): verifier keeps swarm_status; worker/narrator/monitor do not. */
const SWARM_STATUS_DENIED_ROLES: ReadonlySet<string> = new Set(["worker", "narrator", "monitor"]);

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
 * (#150/#199). Most host reads use this; hook event snapshot/decision
 * helpers read directly inside fail-closed handler try/catch (#664/#821/#957).
 */
function safeGet(source: unknown, key: string): unknown {
  try {
    if (source === null || source === undefined) return undefined;
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * #1313: like `safeGet`, but distinguishes a throwing getter from an absent
 * property. Registration/retention sites use this so a hostile `then`/
 * `dispose` getter is never misread as "absent" (which falsely claimed
 * registration success or silently lost dispose retention).
 */
type SafeGetResult = { threw: true; error: unknown } | { threw: false; value: unknown };

function safeGetStrict(source: unknown, key: string): SafeGetResult {
  try {
    if (source === null || source === undefined) return { threw: false, value: undefined };
    return { threw: false, value: (source as Record<string, unknown>)[key] };
  } catch (error) {
    return { threw: true, error };
  }
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function jsonResult(value: unknown): ToolResult {
  return textResult(JSON.stringify(value));
}

function errorMessage(error: unknown): string {
  // #396: NEVER throws, for any rejection value. `instanceof` itself throws
  // on a revoked Proxy, and a hostile `message` getter can throw anything
  // (a revoked Proxy, or even the error object itself) — either would escape
  // guard's own catch and reject into the host. Every failure path here
  // degrades to the fixed "unknown error" text.
  try {
    if (error instanceof RunError) {
      const message = error.message;
      return typeof message === "string" ? message : "unknown error";
    }
    if (error instanceof Error) {
      const message = error.message;
      return typeof message === "string" ? message : "unknown error";
    }
    return typeof error === "string" && error.trim() !== "" ? error : "unknown error";
  } catch {
    return "unknown error";
  }
}

/** Hostile-safe `error.name` for workflow record rendering (#396, same posture as `errorMessage`). */
function safeErrorName(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.name === "string" && error.name !== "") return error.name;
  } catch {
    return "Error";
  }
  return "Error";
}

/**
 * Final bound on any ERROR text returned to the host (#159): user-controlled
 * fragments are already capped at their source via core `boundedEcho`; this
 * caps the whole line (512 chars, CR/LF escaped) so no unforeseen unbounded
 * error message can flood the model context. Normal diagnostics are shorter
 * and pass through unchanged.
 */
function capErrorText(message: unknown): string {
  const text = typeof message === "string" ? message : "unknown error";
  const escaped = text.replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`);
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
        guardHostLogResult((fn as (msg: string) => unknown).call(logObj, boundedMessage), boundedMessage, failures);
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
  // Terminal channel (#440): every delivery attempt above already
  // failed (log candidates and console.warn); no further visible
  // channel exists, so the collected failures are dropped here by
  // necessity — unlike the receipt/scan callers, which report theirs.
}

function requireInputObject(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new InputError("input must be an object");
  // #699: tool inputs are plain JSON-shaped records only; records with a
  // custom prototype can expose inherited fields past additionalProperties.
  if (!isPlainObjectPrototype(input)) {
    throw new InputError("input must be a plain object");
  }
  return input;
}

function assertAllowedKeys(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input).sort((a, b) => a.localeCompare(b))) {
    if (!allowed.includes(key)) throw new InputError(`unexpected input field: ${boundedEcho(key)}`);
  }
}

function requireRunId(input: Record<string, unknown>): string {
  const runId = Object.hasOwn(input, "runId") ? input["runId"] : undefined;
  if (!isValidRunId(runId)) throw new InputError(`invalid runId: ${boundedEcho(runId)}`);
  return runId;
}

function requireNonEmptyString(input: Record<string, unknown>, field: string): string {
  const value = Object.hasOwn(input, field) ? input[field] : undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new InputError(`${field} must be a non-empty string`);
  }
  return value;
}

/** C0 controls + DEL + C1 controls (U+0080-U+009F): never valid inside a model ref / effort string (#412/#860). */
function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index)!;
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

/** Single-line render for legacy persisted strings with control chars (#613/#860); clean text is unchanged. */
function escapeControlChars(value: string): string {
  if (!hasControlChars(value)) return value;
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index)!;
    out += code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f) ? String.raw`\x${code.toString(16).padStart(2, "0")}` : value.charAt(index);
  }
  return out;
}

/**
 * Member-name gate for NEW caller-supplied identities (#417): the plugin
 * runtime mirrors the declared memberSchema exactly (MEMBER_PATTERN,
 * plus the reserved bare "all" which is not a registrable member), so
 * direct execute / call_tool dispatch cannot bypass the host schema.
 * Core's wake comparison stays lenient for LEGACY STORED names (#241) —
 * this gate applies only to caller fields on board_read/board_wait,
 * never to stored-author comparisons. The coordinator standing identity
 * remains valid (it legitimately waits/reads as itself).
 */
function requireValidMemberName(value: string, field: string): string {
  // #633: reserved SINGLETON identity "coordinator" stays a legitimate
  // read/wait/board_post identity; only registration/spawn refuses it.
  // "all" and coordinator-* are never valid caller member names.
  if (!MEMBER_PATTERN.test(value) || (isReservedMemberName(value) && value !== "coordinator")) {
    throw new InputError(`${field} is not a valid member name: ${boundedEcho(value)}`);
  }
  return value;
}


function requireSinceSeq(input: Record<string, unknown>, field = "sinceSeq"): number {
  const value = Object.hasOwn(input, field) ? input[field] : undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InputError(`${field} must be a non-negative safe integer: ${boundedEcho(value)}`);
  }
  return value;
}

function optionalSinceSeq(input: Record<string, unknown>): number | undefined {
  if (!Object.hasOwn(input, "sinceSeq") || input["sinceSeq"] === undefined) return undefined;
  return requireSinceSeq(input);
}

function requireObjectField(input: Record<string, unknown>, field: string): Record<string, unknown> {
  const value = Object.hasOwn(input, field) ? input[field] : undefined;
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

/**
 * `@all` ack ping-pong breaker (#372, Tier-3 layer — core `wakesMember`
 * stays a pure predicate per its #242 doc). Mechanism: per
 * (runDir, member, caller-session) process-local state counting
 * CONSECUTIVE delivered wake episodes whose every message wakes the
 * member only via `@all` (no direct/prefix mention, no
 * mentionsOnly:false any-post wake in the batch). Legitimate `@all`
 * doorbells are unaffected until the budget trips: the first
 * {@link BOARD_WAIT_MAX_CONSECUTIVE_ALL_WAKES} consecutive `@all`-only
 * episodes deliver normally; after that, further `@all`-only episodes
 * are suppressed (the park keeps polling to its deadline and returns a
 * plain `timeout` whose headSeq cursor has still scanned past them, so
 * the caller does not re-deliver them). A repeated episode with an
 * identical (from, text) signature to the last delivered `@all`-only
 * episode is deduped immediately. Any non-`@all`-only delivered wake
 * (direct mention, channel wake, any-post wake) resets the counter and
 * the dedupe signature — a real kickoff/brief after an ack exchange
 * always wakes. Suppressed episodes never advance receipts.
 */
const BOARD_WAIT_MAX_CONSECUTIVE_ALL_WAKES = 3;

interface AllWakeBreakerState {
  consecutiveAllWakes: number;
  lastAllSignature: string | null;
}

function allWakeBreakerFor(
  setupState: PluginSetupState,
  runDir: string,
  targetKey: string,
  callCtx: unknown,
): AllWakeBreakerState {
  const callerKey = callSessionID(callCtx) ?? agentOf(callCtx) ?? "anonymous";
  const key = `${runDir}::${targetKey}::${callerKey}`;
  let breaker = setupState.allWakeBreakerStates.get(key);
  if (breaker === undefined) {
    breaker = { consecutiveAllWakes: 0, lastAllSignature: null };
    setupState.allWakeBreakerStates.set(key, breaker);
  }
  return breaker;
}

/**
 * Strip standalone `@all` tokens from free text (#488 #13) using the same
 * boundary rule as core `mentionsFromText`, keeping every other mention,
 * `@#channel` address and surrounding text untouched.
 */
function stripAllMentionsFromText(text: string): string {
  return text.replace(
    /(^|[^a-z0-9._%+\-@])@+all(?![a-z0-9_-])(?!\.[a-z])/gi,
    "$1",
  );
}

/**
 * True when `message` wakes `targetKey` only through its `@all` doorbell
 * (#372 classification, channel/any-post aware per #488 #13). The message
 * with `@all` removed is re-tested through core `wakesMember` with the same
 * effective wake options the poll used: an independent direct/prefix
 * mention, `@#channel` subscription or mentionsOnly:false any-post route
 * makes it a real wake (so the breaker resets), not an all-only ping.
 */
function isAllOnlyWake(
  message: BoardMessage,
  targetKey: string,
  wakeOptions?: WakesMemberOptions,
): boolean {
  const mentions = (message.mentions ?? []).filter((mention) => {
    const trimmed = mention.trim();
    if (trimmed.startsWith("@#")) return true;
    return trimmed.replace(/^@+/, "").toLowerCase() !== "all";
  });
  const withoutAll = {
    text: stripAllMentionsFromText(message.text),
    mentions,
    from: message.from,
    channel: message.channel,
    channels: message.channels,
  };
  return !wakesMember(withoutAll, targetKey, wakeOptions);
}

function allWakeEpisodeSignature(messages: readonly BoardMessage[]): string {
  return messages.map((message) => `${message.from}\u0000${message.text}`).join("\u0001");
}

/**
 * Maximum delay a single `setTimeout` honours: beyond 2^31-1 ms the
 * runtime clamps/overflows and fires ~immediately (with a warning), so
 * an unbounded sleep silently becomes no sleep (#444).
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Host `AbortSignal`-shaped value from the execute ctx (§Q1): checked in
 * the park loop each poll. All reads go through `safeGet`, so a missing
 * or throwing `signal` simply reads as not-aborted.
 */
function callAborted(callCtx: unknown): boolean {
  const signal = safeGet(callCtx, "signal");
  return safeGet(signal, "aborted") === true;
}

/** Execute-ctx `sessionID` (proven field, §Q3); trimmed, null when absent/misshapen. Never throws. */
function callSessionID(callCtx: unknown): string | null {
  const direct = safeGet(callCtx, "sessionID");
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  const info = safeGet(callCtx, "info");
  const nested = safeGet(info, "sessionID");
  return typeof nested === "string" && nested.trim() !== "" ? nested.trim() : null;
}

/** Compare session IDs after the same trim normalization callers apply (#823/CR). */
function sameSessionID(left: string | null | undefined, right: string | null | undefined): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalizedLeft = left.trim();
  return normalizedLeft !== "" && normalizedLeft === right.trim();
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

/** Member record + registry channels in one locked read (wake derivation, #587). */
function registryMemberEntry(
  runDir: string,
  memberRaw: string,
): { member: MemberRecord | null; channels: ChannelRecord[] } {
  const registry = loadMembers(runDir);
  const key = memberRaw.trim().replace(/^@+/, "").toLowerCase();
  const member =
    key === "" ? null : (registry.members.find((entry) => entry.name === key) ?? null);
  return { member, channels: registry.channels };
}

/**
 * Registry-derived wake options for one member record (same derivation as
 * core's registryWakeFor): stored channels are explicit subscriptions with
 * `"main"` implicit, standing roles see every channel (#587), and the
 * registry channel records gate unknown/archived @#channel addresses.
 * Null (unregistered) yields undefined = legacy defaults at the
 * wakesMember call site.
 */
function wakeOptionsOfMember(
  member: MemberRecord | null,
  channels?: readonly ChannelRecord[],
): WakesMemberOptions | undefined {
  if (member === null) return undefined;
  const subscribedChannels = ["main"];
  for (const channel of member.channels) {
    if (channel !== "main" && !subscribedChannels.includes(channel)) subscribedChannels.push(channel);
  }
  return {
    mentionsOnly: member.mentionsOnly,
    subscribedChannels,
    allChannels: isAllChannelMember(member),
    ...(channels !== undefined
      ? { channels: channels.map(({ name, archived }) => ({ name, archived })) }
      : {}),
  };
}

/**
 * Operator-visible report for collected best-effort failures (#440):
 * receipts/quota scans must never fail the delivery they ride along
 * with (the board/session is truth), but a failure list that is merely
 * voided is invisible — a persistently failing scan left zero trace.
 * Failures surface through the {@link loudSignal} channel; callers'
 * outcomes are unchanged.
 */
function reportBestEffortFailures(ctx: unknown, context: string, failures: readonly string[]): void {
  if (failures.length === 0) return;
  const shown = failures.slice(0, 3).join("; ");
  const suffix = failures.length > 3 ? ` (+${failures.length - 3} more)` : "";
  loudSignal(ctx, "warn", `[teamwork] WARN: ${context} best-effort failures (delivery unaffected): ${shown}${suffix}`);
}

/**
 * Best-effort registry patch (receipts/state): failures are recorded in
 * `failures` and swallowed by design (see the section comment) — the
 * caller's board delivery/post already happened and must not fail on
 * bookkeeping. Binding refusals are NOT routed through here. Callers
 * surface the collected failures via {@link reportBestEffortFailures}.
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
 * #585/#1020: append a coordinator-authored board post and refresh the
 * coordinator's author receipt (lastPostSeq/state=working) exactly like
 * `board_post` and CLI `post`/`wake`/`add --brief`. Used by plugin surfaces
 * that post as the registered coordinator (swarm_title, swarm_add briefs,
 * swarm_kill notices) so monitor_wait/detectStall see a fresh working
 * receipt instead of reporting an immediate false stall. The post already
 * landed; receipt failures are best-effort and reported loudly.
 */
function appendCoordinatorBoardMessage(
  ctx: unknown,
  runDir: string,
  post: { text: string; channel?: string },
): BoardMessage {
  const message = appendBoardMessage(runDir, {
    from: "coordinator",
    text: post.text,
    ...(post.channel !== undefined ? { channel: post.channel } : {}),
  });
  const failures: string[] = [];
  try {
    if (registryMember(runDir, "coordinator") !== null) {
      bestEffortUpdateMember(
        runDir,
        "coordinator",
        { lastPostSeq: message.seq, state: "working" },
        failures,
      );
    }
  } catch (error) {
    failures.push(errorMessage(error));
  }
  reportBestEffortFailures(ctx, "coordinator board post receipt", failures);
  return message;
}

/**
 * Per-setup process-local state (#818/#997): every `plugin.setup(ctx)`
 * owns its own workflow records, bound-session cache, spawn-depth map,
 * monitor alert state, swarm-add completion set, and wake-breaker state.
 * A setup (its project/location) can never read or cancel another setup's
 * workflow records, reused caches, or wipe them when it unloads/cleans up.
 * Workflow records remain process-local (lost on unload — documented).
 */
interface PluginSetupState {
  workflowRecords: Map<string, WorkflowRecord>;
  workflowRetiringRecords: Set<WorkflowRecord>;
  workflowSessionRemovals: Map<string, Promise<WorkflowSessionRemovalOutcome>>;
  workflowWaitControllers: Set<AbortController>;
  /**
   * Session IDs this setup bound to swarm members (3D1, #243-residual):
   * populated on every successful `bindMemberSession` (declared `swarm_add`
   * binds and 3C first-touch binds). Both hook handlers deny spawn
   * tools/actions when the event session belongs here regardless of agent
   * name. #325: fast path only — on a miss, spawn-denial checks scan the
   * project registries (`boundMemberInAnyRun`) so another process's binding
   * still denies. Killed sessions are forgotten via `unregisterBoundSessionID`.
   * Registration is a `Set.add`, so repeated `tool.transform` fires stay
   * idempotent.
   */
  boundMemberSessionIDs: Set<string>;
  workflowSessionDepths: Map<string, number>;
  monitorRunStates: Map<string, MonitorRunState>;
  completedSwarmAddKeys: Set<string>;
  allWakeBreakerStates: Map<string, AllWakeBreakerState>;
}

const liveSetupStates = new Set<PluginSetupState>();

function createSetupState(): PluginSetupState {
  const state: PluginSetupState = {
    workflowRecords: new Map(),
    workflowRetiringRecords: new Set(),
    workflowSessionRemovals: new Map(),
    workflowWaitControllers: new Set(),
    boundMemberSessionIDs: new Set(),
    workflowSessionDepths: new Map(),
    monitorRunStates: new Map(),
    completedSwarmAddKeys: new Set(),
    allWakeBreakerStates: new Map(),
  };
  liveSetupStates.add(state);
  return state;
}

/**
 * Host `subagent_depth` budget is config-gated (#558, GROUND_TRUTH §9):
 * resolved per spawn call from host config sources (#1169): global dir
 * (`OPENCODE_CONFIG_DIR` else `$XDG_CONFIG_HOME/opencode` / ~/.config),
 * opencode.json(c), `OPENCODE_CONFIG`, project ancestor opencode.json(c) and
 * `.opencode/opencode.json(c)` (far->near, project overrides global), and
 * `OPENCODE_CONFIG_CONTENT`; JSONC + symlinks followed like CLI/host (#1202).
 * Last own experimental object wins (absent depth -> 2, #1169).
 *
 * Plugin-side spawn-depth accounting (#322/#557): `session.create` is
 * parentless (no parentID field in the proven shape), so the host depth
 * walk never sees teamwork-created sessions. Each session this process
 * creates via `workflow_run`/`swarm_add` is recorded at caller-depth + 1
 * in memory AND persisted per project via core (workflow-depths.json) so a
 * fresh process still refuses budget-busting spawns from sessions whose
 * workflow already settled. Bound swarm members are denied outright (see
 * `assertSpawnAllowed`), so in practice the depth map binds workflow-created
 * children. Persisted provenance is never deleted by settle/unload
 * cleanup; at the 4096-entry cap only provably-dead entries (not bound
 * to a live member, not pending removal) are pruned (#657 P3).
 */
const DEFAULT_HOST_SUBAGENT_DEPTH = 2;
function spawnDepthOfSession(setupState: PluginSetupState, sessionID: string | null): number {
  return sessionID === null ? 0 : (setupState.workflowSessionDepths.get(sessionID) ?? 0);
}
function configErrnoCode(error: unknown): string | undefined {
  try {
    if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  } catch { return undefined; }
}
function envPathValue(name: string): string | null {
  const raw = process.env[name];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}
function resolvedEnvPath(name: string, projectDir: string): string | null {
  const value = envPathValue(name);
  if (value === null) return null;
  return isAbsolute(value) ? value : resolvePath(projectDir, value);
}
function globalOpencodeConfigDir(projectDir: string): string {
  // #1169: OPENCODE_CONFIG_DIR replaces global dir; blank/relative XDG_CONFIG_HOME -> ~/.config (#328); relative HOME fails closed (#1048).
  const configured = resolvedEnvPath("OPENCODE_CONFIG_DIR", projectDir);
  if (configured !== null) return configured;
  const raw = process.env["XDG_CONFIG_HOME"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed !== "" && isAbsolute(trimmed)) return join(trimmed, "opencode");
  const hostHome = homedir();
  if (!isAbsolute(hostHome)) throw new Error("HOME must be an absolute path (a relative HOME must never resolve against cwd)");
  return join(hostHome, ".config", "opencode");
}
/** Strip JSONC comments/trailing commas (#1169); strings preserved. */
function stripJsoncSyntax(text: string): string {
  const input = (text.codePointAt(0) ?? Number.NaN) === 0xfeff ? text.slice(1) : text;
  const noComments = input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (t) => (t.startsWith('"') ? t : " "));
  return noComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (t) => (t.startsWith('"') ? t : ""));
}
function readSubagentDepthFromConfigText(content: string, sourceLabel: string): { hasExperimental: boolean; depth: number | undefined } {
  let parsed: unknown;
  try { parsed = JSON.parse(stripJsoncSyntax(content)) as unknown; } catch { throw new Error(`invalid JSON in config ${boundedEcho(sourceLabel)}`); }
  if (!isRecord(parsed)) throw new Error(`config root is not an object: ${boundedEcho(sourceLabel)}`);
  const experimental = Object.hasOwn(parsed, "experimental") ? parsed["experimental"] : undefined;
  if (experimental === undefined) return { hasExperimental: false, depth: undefined };
  if (!isRecord(experimental)) throw new Error(`config experimental is not an object: ${boundedEcho(sourceLabel)}`);
  const depth = Object.hasOwn(experimental, "subagent_depth") ? experimental["subagent_depth"] : undefined;
  if (depth === undefined) return { hasExperimental: true, depth: undefined };
  if (typeof depth !== "number" || !Number.isFinite(depth) || !Number.isInteger(depth) || depth < 0) throw new Error(`config experimental.subagent_depth is invalid: ${boundedEcho(depth)} in ${boundedEcho(sourceLabel)}`);
  return { hasExperimental: true, depth };
}
/** Read depth from one config file (#558): O_NONBLOCK fd + fstat guard; symlinks followed (#1202). */
function readSubagentDepthFromConfig(filePath: string): { hasExperimental: boolean; depth: number | undefined } | undefined {
  let fd: number;
  try { fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)); } catch (error) {
    const code = configErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Error(`cannot open config ${boundedEcho(filePath)}: ${detailText(error)}`);
  }
  let content: string | undefined; let failure: string | undefined;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) failure = `config is not a regular file: ${boundedEcho(filePath)}`;
    else content = readFileSync(fd, "utf8");
  } catch (error) { failure = `cannot read config ${boundedEcho(filePath)}: ${detailText(error)}`; }
  try { closeSync(fd); } catch (error) { failure ??= `cannot close config ${boundedEcho(filePath)}: ${detailText(error)}`; }
  if (failure !== undefined) throw new Error(failure);
  if (content === undefined) throw new Error(`config could not be read: ${boundedEcho(filePath)}`);
  return readSubagentDepthFromConfigText(content, filePath);
}
/** Ancestor directories of the project, nearest first, matching host discovery (#1169). */
function projectConfigSearchDirs(projectDir: string): string[] {
  const dirs: string[] = [];
  let current = resolvePath(projectDir);
  while (!dirs.includes(current)) {
    dirs.push(current);
    const parent = resolvePath(current, "..");
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}
/** Ordered host-valid config sources (#1169): global dir, OPENCODE_CONFIG, project direct files then .opencode files (far->near). */
function collectSpawnDepthConfigPaths(projectDir: string): string[] {
  const paths: string[] = [];
  const push = (configPath: string): void => { if (!paths.some((existing) => normalize(existing) === normalize(configPath))) paths.push(configPath); };
  const globalDir = globalOpencodeConfigDir(projectDir);
  for (const name of ["opencode.json", "opencode.jsonc"]) push(join(globalDir, name));
  const explicit = resolvedEnvPath("OPENCODE_CONFIG", projectDir);
  if (explicit !== null) push(explicit);
  const dirs = projectConfigSearchDirs(projectDir).reverse().filter((dir) => normalize(dir) !== normalize(globalDir));
  for (const dir of dirs) for (const name of ["opencode.json", "opencode.jsonc"]) push(join(dir, name));
  for (const dir of dirs) for (const name of ["opencode.json", "opencode.jsonc"]) push(join(dir, ".opencode", name));
  return paths;
}
/** Resolve the effective host spawn-depth budget for a project (#558/#1169). */
function resolveSubagentDepthBudget(projectDir: string): number {
  let depth: number | undefined;
  for (const configPath of collectSpawnDepthConfigPaths(projectDir)) { const doc = readSubagentDepthFromConfig(configPath); if (doc?.hasExperimental) depth = doc.depth; }
  const inline = process.env["OPENCODE_CONFIG_CONTENT"];
  if (typeof inline === "string" && inline.trim() !== "") { const doc = readSubagentDepthFromConfigText(inline, "OPENCODE_CONFIG_CONTENT"); if (doc.hasExperimental) depth = doc.depth; }
  return depth ?? DEFAULT_HOST_SUBAGENT_DEPTH;
}

/**
 * Workflow nesting depth propagated through `call_tool` (#329): a
 * workflow script can `$call`/call `workflow_run` recursively, and the
 * registry dispatch passes the caller's ctx unchanged (same sessionID,
 * depth 0), so session-depth accounting alone never sees the nesting.
 * `wfCallTool` re-enters the nested `workflow_run` execute under an
 * AsyncLocalStorage scope of `rt.callerDepth + 1`; this workflow's own
 * execution likewise runs under its effective depth. `assertSpawnAllowed`
 * takes the max of session depth, persisted depth provenance, and this
 * inherited depth, so recursion is refused at the config-gated host
 * `subagent_depth` budget exactly like a directly spawned child would be.
 */
const workflowNestingDepth = new AsyncLocalStorage<number>();

function inheritedWorkflowDepth(): number {
  return workflowNestingDepth.getStore() ?? 0;
}

/**
 * Swarm-add completions recorded by this setup (#388): key
 * `<runDir> <member> <sessionID> <briefSeq>` for members whose brief was
 * posted AND whose prompt was delivered. A fan-out retry that finds a
 * bound member with a matching brief post consults this set: recorded
 * members resume without a duplicate prompt; unrecorded ones (prompt-step
 * failure, or a prior process) are re-prompted exactly once on retry.
 */
function swarmAddCompletionKey(runDir: string, memberName: string, sessionID: string, briefSeq: number): string {
  return `${runDir} ${memberName} ${sessionID} ${briefSeq}`;
}

function registerBoundSessionID(
  setupState: PluginSetupState,
  sessionID: unknown,
  memberName?: string,
): void {
  // Coordinator bindings are never cached as denied members: the trusted
  // coordinator record keeps spawn/run_create authority, and caching its
  // session would make assertNotBoundMemberSession / the spawn gate
  // reject it as an ordinary bound member (#669 CR).
  if (memberName === "coordinator") return;
  if (typeof sessionID === "string" && sessionID.trim() !== "") {
    setupState.boundMemberSessionIDs.add(sessionID.trim());
  }
}

/**
 * Forget a session this setup bound (#325): called on swarm_kill (every
 * killed member incl. descendants), so the bound set does not accumulate
 * dead session IDs across kills. (In-memory workflow spawn-depth entries
 * are dropped too; per-project persisted provenance #557 stays on disk —
 * settle cleanup never deletes it.) The registry scan below remains the
 * cross-process binding authority regardless.
 */
function unregisterBoundSessionID(setupState: PluginSetupState, sessionID: unknown): void {
  if (typeof sessionID === "string" && sessionID.trim() !== "") {
    setupState.boundMemberSessionIDs.delete(sessionID.trim());
    setupState.workflowSessionDepths.delete(sessionID.trim());
  }
}

/** Execute-ctx sessionID for hook events (direct / `info` / nested `session` record shapes); trimmed. Never throws. */
function eventSessionID(event: unknown): string | null {
  const direct = callSessionID(event);
  if (direct !== null) return direct;
  const nestedSessionID = (record: Record<string, unknown>): string | null => {
    const id = safeGet(record, "id");
    if (typeof id === "string" && id.trim() !== "") return id.trim();
    const sessionID = safeGet(record, "sessionID");
    if (typeof sessionID === "string" && sessionID.trim() !== "") return sessionID.trim();
    return null;
  };
  const sessionObj = safeGet(event, "session");
  if (isRecord(sessionObj)) {
    const nested = nestedSessionID(sessionObj);
    if (nested !== null) return nested;
  }
  const info = safeGet(event, "info");
  const infoSession = isRecord(info) ? safeGet(info, "session") : undefined;
  if (isRecord(infoSession)) {
    const nested = nestedSessionID(infoSession);
    if (nested !== null) return nested;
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
  setupState: PluginSetupState,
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
  // The trusted coordinator record never binds a host session: the
  // coordinator session must stay spawn-capable (swarm_add/workflow), and
  // binding it would put it in the bound-member spawn-denial set. Its
  // receipts still update via the best-effort patches at the call sites.
  if (member.name === "coordinator") {
    return { member, killed: false };
  }
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) {
    return { member, killed: false };
  }
  if (member.sessionID === null) {
    const bound = bindMemberSession(runDir, member.name, sessionID, callAgentName(callCtx));
    registerBoundSessionID(setupState, bound.sessionID, bound.name);
    return { member: bound, killed: false };
  }
  if (!sameSessionID(member.sessionID, sessionID)) {
    throw new InputError(
      `member ${member.name} is bound to a different session; revive the bound session or kill/re-add via coordinator (Tier 3D1)`,
    );
  }
  if (member.agent === null) {
    const agent = callAgentName(callCtx);
    if (agent !== undefined) {
      const refreshed = bindMemberSession(runDir, member.name, sessionID, agent);
      registerBoundSessionID(setupState, refreshed.sessionID, refreshed.name);
      return { member: refreshed, killed: false };
    }
  }
  // Already-bound session verified by this process: remember it for
  // the #243-residual spawn denial even though no bind write was needed.
  registerBoundSessionID(setupState, sessionID, member.name);
  return { member, killed: false };
}

/** `board_wait` timeout: absent = the 25s default; otherwise an integer in [0, 55000]. */
function optionalTimeoutMs(input: Record<string, unknown>): number {
  const value = Object.hasOwn(input, "timeoutMs") ? input["timeoutMs"] : undefined;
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
 * Tier 3E-A monitor helpers (§3.5/Q6/Q7, #187/#212/#245/#252).
 *
 * `monitor_wait` re-runs core `detectStall` once per park slice (≤25s
 * slices inside one call, 250ms input-change polls between slices) and
 * posts at most one `[stall]` alert per `nextMonitorAlert` decision.
 * Alert/quiet/quota-warning state is process-local per runId (like the
 * 3D2 workflow records): lost on plugin unload/host restart, and a fresh
 * process re-alerts from scratch — documented, no persistence invented.
 * A stall "episode" (summary + its 3-alert budget) resets when the
 * summary changes or a slice finds the swarm not stalled.
 *
 * Quota semantics (§Q6c degraded design): `MemberRecord.quotaRemaining`
 * is an operator/coordinator-DECLARED total token allowance for that
 * member's session (core doc) — never a host-reported remaining balance
 * (no host surface exists). Each slice, bound members with a declared
 * allowance are metered through the guarded `session.get` seam using the
 * 3D2 `tokenSnapshotOf` extraction (cache-excluded); cumulative tokens
 * reaching the declared total posts one `[quota]` warning per
 * member+allowance. A session `outcome` string containing "error" posts
 * one `[error]` notice per member (labelled by what it is, not quota).
 * The seam-caution get/post failures here never fail the slice: they are
 * recorded locally and retried next slice (warned keys are only set after
 * a post lands). The per-member `session.get` calls run in parallel and
 * are bounded by the monitor_wait call budget (#560).
 */

/** Park slice length inside one `monitor_wait` call (§3.5: ≤55s calls, 25s slices). */
const MONITOR_SLICE_MS = 25_000;
/** Quiet slices in a row (no stall, nobody working) before `monitor_wait` goes dormant (#603). */
const MONITOR_QUIET_TICKS = 5;
/**
 * #560: `timeoutMs=0` is one immediate slice whose deadline is already
 * spent; the quota/error scan still runs so instant hosts post in one call,
 * but a hung `session.get` is bounded to this short grace instead of the
 * 30s default host timeout.
 */
const MONITOR_IMMEDIATE_SCAN_GRACE_MS = 100;

interface MonitorRunState {
  ticksSinceAlert: number;
  alertsForStall: number;
  lastSummary: string;
  quietStreak: number;
  /**
   * Input signature (board head + every member's state/updatedAt, see
   * `monitorSignature`) the current quiet episode is pinned to; null = no
   * quiet episode. #371: receipt/board CHURN changes this signature every
   * slice, so a churning run can never accumulate quiet ticks — previously
   * only the board head was pinned, so receipt-only churn (updatedAt
   * bumps breaking every 25s slice early) collapsed 5 nominal quiet ticks
   * into ~1.25s and parked the watchdog dormant on an ACTIVE run.
   */
  quietSignature: string | null;
  /** Warned keys: `quota:<member>:<declaredAllowance>` for quota, `error:<member>` for error outcomes. */
  warnedQuota: Set<string>;
}

/** Per-setup monitor state by runId+caller (#361 keying; lost on unload). */
function monitorStateFor(
  setupState: PluginSetupState,
  runId: string,
  callerKey: string,
): MonitorRunState {
  const key = `${runId}::${callerKey}`;
  let state = setupState.monitorRunStates.get(key);
  if (state === undefined) {
    state = {
      ticksSinceAlert: 0,
      alertsForStall: 0,
      lastSummary: "",
      quietStreak: 0,
      quietSignature: null,
      warnedQuota: new Set<string>(),
    };
    setupState.monitorRunStates.set(key, state);
  }
  return state;
}

/**
 * #370: NO synthesized coordinator. Legacy runs (created before createRun
 * registered the trusted coordinator record) simply have no coordinator
 * watcher in the stall input — the verdict rests on the real member
 * registry + board only, exactly as agents/monitor.md describes
 * ("deterministic core stall check (member registry + board)").
 * The previous board-head heuristic fabricated state AND epoch
 * (1970-01-01) timestamps: a coordinator whose post was the board head
 * read `working` (with a #344-hung epoch receipt, masking or falsely
 * hanging the verdict), while any other post — or no post, e.g. a
 * coordinator actively calling swarm_add — read `waiting` and falsely
 * contributed to a stall. Both directions were wrong; absence is the
 * honest legacy input. New runs carry the real coordinator record and
 * are unaffected. `detectStall` itself is unchanged (pure function).

/** Last coordinator `[done]` seq on the board (stall `doneSeq`, §3.5), or null. */
function monitorDoneSeq(board: readonly BoardMessage[]): number | null {
  let doneSeq: number | null = null;
  for (const message of board) {
    const author = message.from.trim().replace(/^@+/, "").toLowerCase();
    if (author === "coordinator" && message.kind === "done") doneSeq = message.seq;
  }
  return doneSeq;
}

/**
 * #868/#884/#959: monitor record definition shared with core `detectStall` —
 * a member whose name is `monitor` or matches `/^monitor-\d+$/` is a monitor
 * record regardless of its declared role, and monitor records/posts are never
 * live non-monitor watchers or stall evidence.
 */
function monitorNormName(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

function isMonitorIdentityName(name: string): boolean {
  const normalized = monitorNormName(name);
  return normalized === "monitor" || /^monitor-\d+$/.test(normalized);
}

function isMonitorMemberRecord(member: Pick<MemberRecord, "name" | "role">): boolean {
  return member.role.trim().toLowerCase() === "monitor" || isMonitorIdentityName(member.name);
}

/** Non-monitor board head seq (#868/#916), excluding monitor identities and monitor-role records. */
function monitorNonMonitorHeadSeq(board: readonly BoardMessage[], members: readonly MemberRecord[]): number {
  const memberByNormName = new Map<string, MemberRecord>();
  for (const member of members) memberByNormName.set(monitorNormName(member.name), member);
  let maxSeq = 0;
  for (const message of board) {
    const author = monitorNormName(message.from);
    if (isMonitorIdentityName(author)) continue;
    const member = memberByNormName.get(author);
    if (member !== undefined && isMonitorMemberRecord(member)) continue;
    if (message.seq > maxSeq) maxSeq = message.seq;
  }
  return maxSeq;
}

/** Slice-change signature: board head + every member's state/updatedAt (§3.5 poll-break rule). */
function monitorSignature(members: readonly MemberRecord[], headSeq: number): string {
  return JSON.stringify([headSeq, members.map((member) => [member.name, member.state, member.updatedAt])]);
}

/**
 * Per-slice quota/error scan (see the section comment). Posts land via core
 * `appendBoardMessage` as `monitor`; the monitor's own posts are excluded
 * from `detectStall` evidence, so they never churn the reported stall summary.
 *
 * #560: per-member `session.get` calls run in parallel, each bounded by
 * `scanBudgetMs` and the host-call timeout, so one hung member cannot multiply
 * the call budget by N. Warnings post in member order after all gets settle;
 * failures are collected and surfaced via `reportBestEffortFailures`.
 *
 * #565/#739: the scan is abort- and done-aware — an aborted call stops before
 * host reads and posting; a coordinator `[done]` landing at the board head
 * during the awaited gets suppresses all quota/error posts and error-state
 * writes so monitor's own post never moves the head past `doneSeq`.
 * #1151: assertAuthority() runs after every await and before each monitor
 * board post or membership state write, so denials throw before mutation.
 */
interface MonitorScanTarget {
  member: MemberRecord;
  sessionID: string;
  declared: number | undefined;
  quotaKey: string | null;
  mustWarnQuota: boolean;
  mustWarnError: boolean;
}

interface MonitorScanResult {
  target: MonitorScanTarget;
  rawGet: unknown;
  failure: string | null;
}

interface MonitorScanRun {
  callCtx: unknown;
  runDir: string;
  state: MonitorRunState;
  headSeq: number;
  assertAuthority: () => void;
  scanResults: MonitorScanResult[];
  failures: string[];
}

function buildMonitorScanTargets(
  members: readonly MemberRecord[],
  state: MonitorRunState,
): MonitorScanTarget[] {
  const targets: MonitorScanTarget[] = [];
  for (const member of members) {
    if (member.sessionID === null || member.state === "killed") continue;
    const declared = member.quotaRemaining;
    const quotaKey = declared !== undefined ? `quota:${member.name}:${declared}` : null;
    const errorKey = `error:${member.name}`;
    const mustWarnQuota = declared !== undefined && quotaKey !== null && !state.warnedQuota.has(quotaKey);
    const mustWarnError = !state.warnedQuota.has(errorKey);
    if (!mustWarnQuota && !mustWarnError) continue;
    targets.push({
      member,
      sessionID: member.sessionID,
      declared,
      quotaKey,
      mustWarnQuota,
      mustWarnError,
    });
  }
  return targets;
}

async function scanMonitorTargets(
  getFn: (arg: { sessionID: string }) => unknown,
  targets: MonitorScanTarget[],
): Promise<MonitorScanResult[]> {
  return Promise.all(
    targets.map(async (target) => {
      try {
        const rawGet: unknown = await getFn({ sessionID: target.sessionID });
        return { target, rawGet, failure: null as string | null };
      } catch (error) {
        return { target, rawGet: undefined as unknown, failure: detailText(error) };
      }
    }),
  );
}

function monitorDoneAtScanEnd(
  runDir: string,
  freshBoard: ReturnType<typeof readBoard>,
  freshDoneSeq: number | null,
): boolean {
  if (freshDoneSeq === null) return false;
  return monitorNonMonitorHeadSeq(freshBoard, loadMembers(runDir).members) === freshDoneSeq;
}

function collectScanFailures(scanResults: MonitorScanResult[], failures: string[]): void {
  for (const result of scanResults) {
    if (result.failure !== null) failures.push(result.failure);
  }
}

function recordMonitorMemberError(
  runDir: string,
  memberName: string,
  failures: string[],
): void {
  try {
    updateMember(runDir, memberName, { state: "error" });
  } catch (updateError) {
    failures.push(detailText(updateError));
  }
}

function warnQuotaIfReached(run: MonitorScanRun, result: MonitorScanResult): void {
  const { member, declared, quotaKey, mustWarnQuota } = result.target;
  if (!mustWarnQuota || quotaKey === null || declared === undefined) return;
  if (run.state.warnedQuota.has(quotaKey)) return;
  const spent = tokenSnapshotOf(isRecord(result.rawGet) ? safeGet(result.rawGet, "tokens") : undefined).total;
  if (spent < declared) return;
  run.assertAuthority();
  try {
    appendBoardMessage(run.runDir, {
      from: "monitor",
      text: `@${member.name} [quota] declared allowance ${declared} tokens reached (operator-declared; host quota unknown) #${run.headSeq}`,
    });
    run.state.warnedQuota.add(quotaKey);
  } catch (error) {
    run.failures.push(detailText(error));
  }
}

function warnErrorOutcomeIfNeeded(run: MonitorScanRun, result: MonitorScanResult): void {
  const { member, mustWarnError } = result.target;
  const errorKey = `error:${member.name}`;
  if (!mustWarnError || run.state.warnedQuota.has(errorKey)) return;
  const outcome = parseSessionGet(result.rawGet).outcome;
  if (!outcome?.toLowerCase().includes("error")) return;
  run.assertAuthority();
  try {
    appendBoardMessage(run.runDir, {
      from: "monitor",
      text: `@${member.name} [error] session outcome=${boundedEcho(outcome)}`,
    });
    // #344 producer: an error outcome writes the registry error state so
    // later slices (and status) see a stalled watcher instead of a
    // perpetually "working" one. Best-effort: a registry failure is
    // recorded and retried next slice via the un-warned key only when the
    // whole block did not land — here the board post landed, so a failed
    // write is logged, not fatal.
    run.assertAuthority();
    recordMonitorMemberError(run.runDir, member.name, run.failures);
    run.state.warnedQuota.add(errorKey);
  } catch (error) {
    run.failures.push(detailText(error));
  }
}

function processMonitorScanResults(run: MonitorScanRun): void {
  for (const result of run.scanResults) {
    if (monitorCallAborted(run.callCtx)) return;
    if (result.failure !== null) {
      run.failures.push(result.failure);
      continue;
    }
    warnQuotaIfReached(run, result);
    warnErrorOutcomeIfNeeded(run, result);
  }
}

async function monitorQuotaScan(input: {
  ctx: unknown;
  callCtx: unknown;
  runDir: string;
  state: MonitorRunState;
  members: readonly MemberRecord[];
  headSeq: number;
  scanBudgetMs: number;
  assertAuthority: () => void;
}): Promise<void> {
  const { ctx, callCtx, runDir, state, members, headSeq, scanBudgetMs, assertAuthority } = input;
  if (monitorCallAborted(callCtx)) return;
  const getTimeoutMs = Math.min(scanBudgetMs, hostCallTimeoutMs("get"));
  if (getTimeoutMs <= 0) return;
  const getFn = hostFn(ctx, "session", "get", getTimeoutMs);
  if (getFn === undefined) return;
  const targets = buildMonitorScanTargets(members, state);
  const failures: string[] = [];
  const scanResults = await scanMonitorTargets(getFn, targets);
  if (monitorCallAborted(callCtx)) return;
  assertAuthority();
  // #739: the awaited scan reads may have raced a coordinator [done] landing
  // at the board head. Stop before any notice post or member error-state
  // update (surface collected get failures), so the monitor never pushes the
  // head past doneSeq and dormant(done) remains reachable.
  const freshBoard = readBoard(runDir, 0);
  const freshDoneSeq = monitorDoneSeq(freshBoard);
  // #960: compare the NON-monitor board head against doneSeq, matching
  // detectStall/monitor_wait — a monitor post landing during the scan must
  // not defeat the #739 post-done guard.
  if (monitorDoneAtScanEnd(runDir, freshBoard, freshDoneSeq)) {
    collectScanFailures(scanResults, failures);
    reportBestEffortFailures(ctx, "monitor quota/error scan", failures);
    return;
  }
  processMonitorScanResults({
    callCtx,
    runDir,
    state,
    headSeq,
    assertAuthority,
    scanResults,
    failures,
  });
  // #440: surface scan failures (session.get, alert post, registry
  // write) instead of voiding them — a persistently failing scan is
  // now visible in the log while the tick outcome is unchanged.
  reportBestEffortFailures(ctx, "monitor quota/error scan", failures);
}
interface QuotaGateInput {
  quotaRemaining?: number;
  useCredits?: boolean;
  creditsAvailable?: boolean;
}

/**
 * Caller-supplied quota gate input (#337): the host exposes NO quota
 * surface (GT §9/§11 BLOCKED), so the only honest remaining-allowance
 * numbers are ones the caller (coordinator/operator) supplies itself.
 * Absent = unknown/degraded, gate not applied — never a fabricated number.
 */
function optionalQuotaGate(record: Record<string, unknown>): QuotaGateInput {
  const out: QuotaGateInput = {};
  const remaining = Object.hasOwn(record, "quotaRemaining") ? record["quotaRemaining"] : undefined;
  if (remaining !== undefined) {
    if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
      throw new InputError(`quotaRemaining must be a finite number: ${boundedEcho(remaining)}`);
    }
    // #617: mirror the declared schema minimum 0 and swarm_add's explicit
    // check; a negative remaining allowance is invalid caller input, never
    // a value credits flags may authorize.
    if (remaining < 0) {
      throw new InputError(`quotaRemaining must be a finite number >= 0: ${boundedEcho(remaining)}`);
    }
    out.quotaRemaining = remaining;
  }
  for (const key of ["useCredits", "creditsAvailable"] as const) {
    const value = Object.hasOwn(record, key) ? record[key] : undefined;
    if (value !== undefined) {
      if (typeof value !== "boolean") throw new InputError(`${key} must be a boolean: ${boundedEcho(value)}`);
      out[key] = value;
    }
  }
  return out;
}

/** Apply the caller-supplied quota gate via core `assertModelAvailable` (#337). */
function assertQuotaGate(gate: QuotaGateInput, toolName: string): void {
  const quotaRemaining = Object.hasOwn(gate, "quotaRemaining") ? gate.quotaRemaining : undefined;
  // Own-property reads: polluted Object.prototype must not leak into the gate.
  if (quotaRemaining === undefined) return;
  const useCredits = Object.hasOwn(gate, "useCredits") && gate.useCredits === true;
  const creditsAvailable = Object.hasOwn(gate, "creditsAvailable") && gate.creditsAvailable === true;
  try {
    assertModelAvailable({ quotaRemaining, useCredits, creditsAvailable });
  } catch (error) {
    throw new InputError(`${toolName} refused: ${detailText(error)} (host quota surface unavailable — remaining allowance is caller-supplied only, #337)`);
  }
}

/** `effort` input: absent = undefined; otherwise a trimmed non-empty string (`swarm_add`/`swarm_model`, #235). */
function optionalEffort(input: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(input, "effort") || input["effort"] === undefined) return undefined;
  const effort = requireNonEmptyString(input, "effort").trim();
  // #412: effort becomes a model variant — control chars (incl. CR/LF)
  // would forge swarm_status lines and leak into host session calls.
  if (hasControlChars(effort)) {
    throw new InputError(`effort must not contain control characters: ${boundedEcho(effort)}`);
  }
  return effort;
}

/** Host `ctx.model.list()` entries across the proven envelopes (bare array or `{data:[...]}`). */
function modelListEntries(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && Array.isArray(safeGet(raw, "data"))) return safeGet(raw, "data") as unknown[];
  return [];
}

/** Variant ids of one `model.list()` entry: string entries or `{id}` records (mirrors `swarm_models`). */
function variantIDsOfEntry(entry: unknown): string[] {
  if (!isRecord(entry)) return [];
  const variantsRaw = safeGet(entry, "variants");
  const out: string[] = [];
  if (Array.isArray(variantsRaw)) {
    for (const variant of variantsRaw) {
      if (typeof variant === "string" && variant.trim() !== "") out.push(variant);
      else if (isRecord(variant)) {
        const variantID = safeGet(variant, "id");
        if (typeof variantID === "string" && variantID.trim() !== "") out.push(variantID);
      }
    }
  }
  return out;
}

/** The host default model as a ref (`ctx.model.default()`, envelope-unwrapped), or null when unresolvable. */
async function defaultModelRef(ctx: unknown): Promise<MemberModelRef | null> {
  const defaultFn = hostFn(ctx, "model", "default");
  if (defaultFn === undefined) return null;
  let raw: unknown;
  try {
    raw = await defaultFn(undefined);
  } catch {
    return null;
  }
  const recordDefault =
    isRecord(raw) && isRecord(safeGet(raw, "data")) ? (safeGet(raw, "data") as Record<string, unknown>) : raw;
  return extractModelRef(recordDefault);
}

/**
 * Effort → variant resolution (#235, §Q6): verifies `effort` against the
 * LIVE `ctx.model.list()` roster for `base` (match on providerID +
 * id/modelID) and returns `{...base, variant: effort}`. Failures are loud
 * `InputError`s: a conflicting explicit variant, no usable model list
 * (`cannot verify effort variant without model list`), the model missing
 * from the roster, or the effort not among the model's listed variants
 * (naming the effort and the available variants). No variant ids are ever
 * hardcoded — the roster is runtime-governed (GT §5).
 */
/**
 * Caller (coordinator) model at add-time (#330): the calling session's
 * model via `session.get` (same extraction as workflow `inherit`), with
 * the newest-assistant context-model fallback. Null when unresolvable
 * (no caller sessionID, get unavailable/failing, no usable model) — the
 * caller then falls back to the host default explicitly, never silently.
 * `extractModelRef` is declared below (function hoisting).
 */
async function callerModelRef(ctx: unknown, callCtx: unknown): Promise<MemberModelRef | null> {
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) return null;
  // #664: inherit-lookup failures are loud, never silent. A thrown
  // session.get/context (or a hostile context shape) that leaves the
  // inherit unresolvable falls back to the host default at create-time,
  // but that fallback is flagged with a WARN naming the failure — the
  // doc promise above ("explicitly, never silently"). A successful
  // inherit (including via the context fallback) stays silent.
  const failures: string[] = [];
  const getFn = hostFn(ctx, "session", "get");
  if (getFn !== undefined) {
    let ref: MemberModelRef | null = null;
    try {
      const raw = await getFn({ sessionID });
      ref = extractModelRef(isRecord(raw) ? safeGet(raw, "model") : undefined);
    } catch (error) {
      failures.push(`session.get: ${detailText(error)}`);
      ref = null;
    }
    if (ref !== null) return ref;
  }
  const contextFn = hostFn(ctx, "session", "context");
  if (contextFn !== undefined) {
    let rawContext: unknown;
    try {
      rawContext = await contextFn({ sessionID });
    } catch (error) {
      failures.push(`session.context: ${detailText(error)}`);
      rawContext = undefined;
    }
    try {
      if (Array.isArray(rawContext)) {
        for (let index = rawContext.length - 1; index >= 0; index -= 1) {
          const message = rawContext[index];
          if (!isRecord(message)) continue;
          const ref = extractModelRef(safeGet(message, "model"));
          if (ref !== null) return ref;
        }
      }
    } catch (error) {
      failures.push(`session.context shape: ${detailText(error)}`);
    }
  }
  if (failures.length > 0) {
    loudSignal(
      ctx,
      "warn",
      `[teamwork] WARN: swarm_add caller model inherit lookup failed (${failures.join("; ")}): member will fall back to the host default model instead of the caller model (#664)`,
    );
  }
  return null;
}

/**
 * Base model ref for an explicit effort (#488 #14): when the caller did not
 * supply a model, an inherited/declared/default base's stored variant is
 * discarded before effort verification (the caller supplied only effort, not
 * model.variant); an explicitly supplied model keeps its variant so
 * `applyEffortVariant` still rejects a contradictory model.variant + effort.
 */
function effortBaseRef(base: MemberModelRef, explicitModel: boolean): MemberModelRef {
  return explicitModel ? base : { id: base.id, providerID: base.providerID };
}

async function applyEffortVariant(
  ctx: unknown,
  base: MemberModelRef,
  effort: string,
  tool: string,
): Promise<MemberModelRef> {
  if (Object.hasOwn(base, "variant") && base.variant !== undefined && base.variant !== effort) {
    throw new InputError(
      `${tool} effort conflict: model variant ${boundedEcho(base.variant)} differs from effort ${boundedEcho(effort)}; pass one or the other`,
    );
  }
  const listFn = hostFn(ctx, "model", "list");
  if (listFn === undefined) {
    throw new InputError("cannot verify effort variant without model list: ctx.model.list is not a function");
  }
  let rawList: unknown;
  try {
    rawList = await listFn(undefined);
  } catch (error) {
    throw new InputError(`cannot verify effort variant without model list: ctx.model.list failed: ${detailText(error)}`);
  }
  const entries = modelListEntries(rawList);
  if (entries.length === 0) {
    throw new InputError("cannot verify effort variant without model list: ctx.model.list returned no model records");
  }
  const wantedID = `${base.providerID}/${base.id}`;
  let matched: unknown;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const providerID = safeGet(entry, "providerID");
    if (typeof providerID === "string" && providerID.trim() !== "" && providerID !== base.providerID) continue;
    const entryID = safeGet(entry, "id");
    const entryModelID = safeGet(entry, "modelID");
    if (entryID === base.id || entryModelID === base.id || entryID === wantedID || entryModelID === wantedID) {
      matched = entry;
      break;
    }
  }
  const modelText = `${base.providerID}/${base.id}`;
  if (matched === undefined) {
    throw new InputError(
      `${tool} effort ${boundedEcho(effort)} cannot be verified for model ${modelText}: model not found in ctx.model.list`,
    );
  }
  const available = variantIDsOfEntry(matched);
  if (!available.includes(effort)) {
    throw new InputError(
      `${tool} effort ${boundedEcho(effort)} is not a variant of model ${modelText} (available variants: ${available.length > 0 ? available.join(",") : "none"})`,
    );
  }
  // #979: the effort-resolved variant is appended after explicit model-ref
  // validation (#839); re-validate the completed ref so the persisted JSON
  // string byte cap fails before any host switchModel/create/registry write.
  return validateModelRef({ ...base, variant: effort }, "model");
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

/** Best-effort late-resolve hook for host calls that settle after their timeout (#488 #12). */
type HostLateResolve = (value: unknown) => void | Promise<void>;

/**
 * Host-call timeouts (#390): every host session/model await goes through
 * `hostFn` (plus `tool.call` in workflow `call_tool`), and a hung host call
 * previously wedged the tool call — and, in `parallel`, the first-failure
 * `allSettled` — forever. Control-plane calls (create/prompt/get/context/
 * interrupt/remove/switchModel/list/default) must return promptly: 30s.
 * `wait` awaits a whole agent turn, so its bound is generous (600s) but
 * still finite. `TEAMWORK_HOST_TIMEOUT_MS` (integer 1..600000) overrides
 * both bounds when set (operator/test knob); invalid values fall back to
 * the defaults above so a typo can never unbound the calls.
 */
const HOST_CALL_TIMEOUT_MS = 30_000;
const HOST_WAIT_TIMEOUT_MS = 600_000;

function hostCallTimeoutMs(method: string): number {
  const raw = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= HOST_WAIT_TIMEOUT_MS) return parsed;
  }
  return method === "wait" ? HOST_WAIT_TIMEOUT_MS : HOST_CALL_TIMEOUT_MS;
}

/** #962: scheduling/posting grace over a valid park duration for host `tool.call`. */
const PARK_TOOL_CALL_GRACE_MS = 1_000;

/**
 * #962: `call_tool` to a valid park tool (`board_wait`/`monitor_wait`,
 * documented timeoutMs 0..55000) must outlive the requested park: the host
 * tool.call bound is at least the requested park plus grace — never the 30s
 * control-plane deadline or a shorter TEAMWORK_HOST_TIMEOUT_MS override.
 * Non-park tools keep the control-plane bound; invalid timeoutMs values are
 * rejected by the tool itself and fall back to the default park duration.
 */
function hostToolCallTimeoutMs(bareName: string, callArgs: Record<string, unknown>): number {
  const base = hostCallTimeoutMs("call");
  if (bareName !== "board_wait" && bareName !== "monitor_wait") return base;
  const requested = Object.hasOwn(callArgs, "timeoutMs") ? callArgs["timeoutMs"] : undefined;
  const parkMs =
    typeof requested === "number" &&
    Number.isInteger(requested) &&
    requested >= 0 &&
    requested <= BOARD_WAIT_MAX_TIMEOUT_MS
      ? requested
      : BOARD_WAIT_DEFAULT_TIMEOUT_MS;
  return Math.max(base, parkMs + PARK_TOOL_CALL_GRACE_MS);
}

/**
 * Race a host call against its deadline. The underlying promise may settle
 * later; its late rejection is absorbed. On a late resolution the optional
 * `onLateResolve` hook runs best-effort (e.g. removing a session.create
 * result the caller never learned about after a timeout, #488 #12) and its
 * own failure is reported loudly, never as an unhandled rejection. The
 * caller always settles within the bound with a `timed out` error that
 * existing step wrappers surface through `detailText`.
 */
async function withHostTimeout<T>(
  call: () => Promise<T> | T,
  label: string,
  timeoutMs: number,
  onLateResolve?: (value: T) => void | Promise<void>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  return await new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    void Promise.resolve()
      .then(call)
      .then(
        (value) => {
          if (timedOut) {
            if (onLateResolve !== undefined) {
              void Promise.resolve()
                .then(() => onLateResolve(value))
                .catch((error: unknown) => {
                  console.warn(`[teamwork] WARN: ${label} late cleanup failed: ${detailText(error)}`);
                });
            }
            return;
          }
          if (timer !== undefined) clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (timedOut) return;
          if (timer !== undefined) clearTimeout(timer);
          reject(error);
        },
      );
  });
}

function hostFn(
  ctx: unknown,
  ownerKey: string,
  name: string,
  timeoutMs?: number,
  onLateResolve?: HostLateResolve,
): HostFn | undefined {
  const owner = safeGet(ctx, ownerKey);
  const fn = safeGet(owner, name);
  if (typeof fn !== "function") return undefined;
  const callable = fn as (arg?: unknown) => unknown;
  // #390: every call through this seam is deadline-bounded (see above).
  // #560: an internal caller may pass a tighter bound (the monitor scan
  // uses the remaining monitor_wait budget); omit it for the default.
  const boundMs = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : hostCallTimeoutMs(name);
  return async (arg?: unknown) =>
    withHostTimeout(() => callable.call(owner, arg), `host ${ownerKey}.${name}`, boundMs, onLateResolve);
}

/**
 * Kill-path `session.wait` bound (#340 remainder of #390): the 600s agent
 * *turn* bound is right for workflow `agent` waits but wrong after
 * `interrupt` in `swarm_kill` — a hung wait there blocked workspace/session
 * cleanup for up to 10 minutes. After a successful interrupt the host turn
 * settles in well under a second (GT §9 spike), so the kill wait gets a
 * short grace deadline instead: `TEAMWORK_KILL_WAIT_TIMEOUT_MS` (integer
 * 1..600000) wins, then the operator `TEAMWORK_HOST_TIMEOUT_MS` override,
 * then a 10s default. On timeout the caller records a `wait:` detail and
 * proceeds to workspace/session removal regardless.
 */
const HOST_KILL_WAIT_TIMEOUT_MS = 10_000;

function parseTimeoutEnvMs(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= HOST_WAIT_TIMEOUT_MS ? parsed : undefined;
}

function killWaitTimeoutMs(): number {
  return (
    parseTimeoutEnvMs(process.env["TEAMWORK_KILL_WAIT_TIMEOUT_MS"]) ??
    parseTimeoutEnvMs(process.env["TEAMWORK_HOST_TIMEOUT_MS"]) ??
    HOST_KILL_WAIT_TIMEOUT_MS
  );
}

/** `session.wait` deadline-bounded for kill/cleanup paths (#340), not agent turns. */
function hostKillWaitFn(ctx: unknown): HostFn | undefined {
  const owner = safeGet(ctx, "session");
  const fn = safeGet(owner, "wait");
  if (typeof fn !== "function") return undefined;
  const callable = fn as (arg?: unknown) => unknown;
  return async (arg?: unknown) =>
    withHostTimeout(() => callable.call(owner, arg), "host session.wait (kill)", killWaitTimeoutMs());
}

function requireHostSessionFn(ctx: unknown, name: string, onLateResolve?: HostLateResolve): HostFn {
  const fn = hostFn(ctx, "session", name, undefined, onLateResolve);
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

/**
 * Cross-process bound-member lookup (#325): scan every run registry
 * under `projectDir` for a member bound to `sessionID`. Corrupt/missing
 * `run.json` entries are not dropped silently: their registries are
 * scanned directly, and a corrupt entry holding this binding (or whose
 * registry cannot be scanned) fails closed with an Error naming the
 * corrupt run (#596). A clean corrupt-entry miss continues to the valid
 * runs; valid-run scan failures propagate. Callers decide: hooks fail
 * closed, tool-body gates propagate to the surrounding guard as ERROR.
 */
function boundMemberInAnyRun(projectDir: string, sessionID: string): MemberRecord | null {
  const listing = listRunsDetailed(projectDir);
  for (const corrupt of listing.corrupt) {
    let found: MemberRecord | null = null;
    try {
      found = memberBySession(corrupt.runDir, sessionID);
    } catch (error) {
      throw new Error(
        `bound-member registry scan failed closed: corrupt run ${corrupt.runId} (${corrupt.code}): ${detailText(error)}`,
      );
    }
    if (found !== null) {
      throw new Error(
        `bound-member registry scan failed closed: corrupt run ${corrupt.runId} (${corrupt.code}) contains bound session ${boundedEcho(sessionID)}`,
      );
    }
  }
  for (const run of listing.runs) {
    const found = memberBySession(run.runDir, sessionID);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Effective bound member for a caller session (#655): the claimed run's
 * registry first (`callerBoundMember`), then the project-wide scan
 * (`boundMemberInAnyRun`) — mirrors the `assertSpawnAllowed` fallthrough
 * so a session bound to a non-coordinator member in ANY run of this
 * project is settled by its binding over a claimed `coordinator` agent
 * name on the non-spawn coordinator gates. Null when unbound. Corrupt
 * registries throw through to the surrounding guard (fail closed),
 * exactly like the spawn path.
 */
function effectiveBoundMember(
  setupState: PluginSetupState,
  runDir: string,
  callCtx: unknown,
  projectDir: string,
): MemberRecord | null {
  const caller = callerBoundMember(runDir, callCtx);
  if (caller !== null) return caller;
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) return null;
  const foreign = boundMemberInAnyRun(projectDir, sessionID);
  if (foreign !== null) registerBoundSessionID(setupState, foreign.sessionID, foreign.name);
  return foreign;
}

/**
 * Parent-authority binding (#669 CR): parentMember grants are scoped to
 * the TARGET run — a session bound to a same-named member in another run
 * must never inherit this run's parent authority by name collision.
 * Project-wide effective binding (above) is only for vetoing claimed
 * coordinator authority; grants come from here.
 */
function targetRunBoundMember(runDir: string, callCtx: unknown): MemberRecord | null {
  return callerBoundMember(runDir, callCtx);
}

/**
 * Hook spawn-denial verdict for a session (#325): the process-local set
 * first, then the registry scan (a binding from another process must
 * deny in a fresh process too). A scan failure denies fail-closed for
 * spawn actions only — loud, never silent. A scan hit is remembered in
 * the set. Never throws into the host.
 */
function hookSessionIsBoundMember(
  setupState: PluginSetupState,
  hostCtx: unknown,
  sessionID: string,
): boolean {
  if (setupState.boundMemberSessionIDs.has(sessionID)) return true;
  try {
    const found = boundMemberInAnyRun(resolveCwd(hostCtx), sessionID);
    if (found !== null) {
      registerBoundSessionID(setupState, found.sessionID, found.name);
      // #975: the trusted coordinator record keeps spawn/run_create authority
      // (matches registerBoundSessionID and assertSpawnAllowed's foreign.name
      // exemption); only non-coordinator bindings deny hook spawns.
      return found.name !== "coordinator";
    }
  } catch (error) {
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: bound-member registry scan failed (${detailText(error)}): denying spawn fail-closed`,
    );
    return true;
  }
  return false;
}

function isCoordinatorAgent(callCtx: unknown): boolean {
  return agentOf(callCtx).trim().toLowerCase() === "coordinator";
}

/**
 * Frontmatter-mirror body gate (#659): the shipped subagent frontmatter
 * denies `ping`/`run_create`/`run_list`/`swarm_models`/`workflow_status`
 * outright for every subagent role and `swarm_status` for worker/narrator/
 * monitor (verifier keeps it), but frontmatter is offering-layer only — a
 * permissive-agent bound session reaching the tool body executed freely.
 * Deny-direction like {@link isSwarmSubagentRoleAgent}: positively
 * identified denied roles (tokens see through object/slashed/sharded
 * shapes) are refused; coordinator, unknown/no-agent (legacy/test seam),
 * and other primary agents pass, so unrelated primary sessions keep working.
 */
function assertNotDeniedByFrontmatter(
  toolName: string,
  callCtx: unknown,
  deniedRoles: ReadonlySet<string>,
): void {
  if (agentTokensForDeny(callCtx).some((token) => deniedRoles.has(token))) {
    const agent = agentOf(callCtx);
    throw new InputError(
      `${toolName} denied: agent ${agent === "" ? "<unknown>" : boundedEcho(agent)} may not call ${toolName} (frontmatter deny, body gate #659)`,
    );
  }
}

/** True when a bound member legitimately owns a standing role (#655/#766/#833). */
function boundMemberOwnsStandingRole(member: MemberRecord, role: string): boolean {
  if (role === "coordinator") return member.name === "coordinator";
  if (role !== "monitor" && role !== "verifier" && role !== "narrator") return false;
  // #833: exact standing-role value only — no hyphen tokenization of member.role.
  return member.role.trim().toLowerCase() === role;
}

/**
 * Bound-session veto for the no-runDir tools (#659/#655/#742): a session
 * this process bound to a (non-coordinator) swarm member gains nothing by
 * claiming a permitted agent name — the binding is the authority. The
 * process-local set is the fast path; on a cache miss with a projectDir
 * the project registries are scanned (#325/#550 precedent) so a binding
 * made by another process (or before plugin reload) still denies. Scan
 * failures propagate as ERROR (fail closed); a trusted coordinator-record
 * binding keeps authority.
 */
function assertNotBoundMemberSession(
  setupState: PluginSetupState,
  toolName: string,
  callCtx: unknown,
  projectDir?: string,
): void {
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) return;
  if (setupState.boundMemberSessionIDs.has(sessionID)) {
    throw new InputError(
      `${toolName} denied: bound member session ${boundedEcho(sessionID)} may not call ${toolName}; the binding is the authority (body gate #659)`,
    );
  }
  if (projectDir === undefined) return;
  const found = boundMemberInAnyRun(projectDir, sessionID);
  if (found === null) return;
  registerBoundSessionID(setupState, found.sessionID, found.name);
  if (found.name !== "coordinator") {
    throw new InputError(
      `${toolName} denied: bound member session ${boundedEcho(sessionID)} may not call ${toolName}; the binding is the authority (body gate #659)`,
    );
  }
}

/**
 * Spawn gate for the teamwork spawn surfaces (`swarm_add`, `workflow_run`)
 * — #322. The permission/`tool.execute.before` hooks deny bound-member and
 * swarm-role spawns by tool token, but `teamwork_swarm_add` /
 * `teamwork_workflow_run` carry no spawn token and the execute.before deny
 * mutation is not honoured for custom-tool execution on v2.6.6
 * (GROUND_TRUTH §9), so the tool bodies must enforce the same denial:
 * - a caller session bound to a non-coordinator registry member is denied
 *   regardless of its claimed agent name (the binding is the authority);
 *   without a runDir, this process's bound-session set is the fallback;
 * - an unbound swarm subagent-role caller (worker/narrator/monitor/
 *   verifier, deny-direction tokens like the hooks) is denied;
 * - a caller already at the config-gated host `subagent_depth` budget
 *   (plugin-accounted in memory for workflow-created sessions, plus
 *   per-project persisted provenance #557) is denied.
 * Returns the caller spawn depth (0 for a fresh primary/coordinator
 * session). A corrupt registry or unreadable depth config/depth registry
 * throws through to the surrounding guard (ERROR content) — fail closed,
 * never coordinator.
 */
function assertSpawnAllowed(
  setupState: PluginSetupState,
  runDir: string | undefined,
  callCtx: unknown,
  toolName: string,
  projectDir: string,
): number {
  const sessionID = callSessionID(callCtx);
  let runDirBindingMissed = true;
  if (runDir !== undefined) {
    const caller = callerBoundMember(runDir, callCtx);
    if (caller !== null) {
      runDirBindingMissed = false;
      if (caller.name !== "coordinator") {
        throw new InputError(
          `${toolName} spawn denied: bound member ${caller.name} (session ${boundedEcho(sessionID ?? "")}) must not spawn sessions; only the coordinator may spawn swarm/workflow sessions`,
        );
      }
    }
  }
  // #550: a miss in the claimed run's registry must fall through to the
  // process-local bound set and the project-wide registry scan — a bound
  // member passing a different valid runId must still be denied.
  if (runDirBindingMissed) {
    if (sessionID !== null && setupState.boundMemberSessionIDs.has(sessionID)) {
      throw new InputError(
        `${toolName} spawn denied: bound member session ${boundedEcho(sessionID)} must not spawn sessions; only the coordinator may spawn swarm/workflow sessions`,
      );
    }
    if (sessionID !== null) {
      // #325/#550: scan this project's registries so a binding made by
      // another process (empty set in this process) still denies even when
      // the caller supplied a runId for a different run. Scan failures
      // propagate (corrupt registry = fail closed, exactly like
      // callerBoundMember above).
      const foreign = boundMemberInAnyRun(projectDir, sessionID);
      if (foreign !== null) {
        registerBoundSessionID(setupState, foreign.sessionID, foreign.name);
        if (foreign.name !== "coordinator") {
          throw new InputError(
            `${toolName} spawn denied: bound member ${foreign.name} (session ${boundedEcho(sessionID)}) must not spawn sessions; only the coordinator may spawn swarm/workflow sessions`,
          );
        }
      }
    }
  }
  if (isSwarmSubagentRoleAgent(callCtx)) {
    throw new InputError(
      `${toolName} spawn denied: swarm subagent role agent ${boundedEcho(agentOf(callCtx) || "<unknown>")} must not spawn sessions`,
    );
  }
  // #329: the caller's effective depth is the max of its plugin-accounted
  // session depth, any inherited workflow nesting (call_tool recursion
  // reuses the caller session, so session depth alone reads 0 there), and
  // its per-project persisted depth provenance (#557, fresh-process gate).
  let persistedDepth = 0;
  if (sessionID !== null) {
    try {
      persistedDepth = loadWorkflowSessionDepths(projectDir)[sessionID] ?? 0;
    } catch (error) {
      throw new InputError(
        `${toolName} spawn denied: workflow depth registry unreadable for project: ${detailText(error)}`,
      );
    }
  }
  let depthBudget: number;
  try {
    depthBudget = resolveSubagentDepthBudget(projectDir);
  } catch (error) {
    throw new InputError(
      `${toolName} spawn denied: host subagent_depth config unreadable: ${detailText(error)}`,
    );
  }
  const depth = Math.max(spawnDepthOfSession(setupState, sessionID), persistedDepth, inheritedWorkflowDepth());
  if (depth >= depthBudget) {
    throw new InputError(
      `${toolName} spawn denied: caller session depth ${depth} reached the host subagent_depth budget (${depthBudget}); creating another session would exceed the depth budget`,
    );
  }
  return depth;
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

/** Fork tail: last 20 context messages, text-joined, capped at 32,768 UTF-8 BYTES (keeps the tail, whole characters only). */
function forkContextTail(raw: unknown): string {
  if (!Array.isArray(raw)) throw new InputError("host session API unavailable: ctx.session.context did not return an array");
  const texts = raw.slice(-20).map((message) => contextMessageText(message)).filter((text) => text.trim() !== "");
  const joined = texts.join("\n");
  const encoder = new TextEncoder();
  if (encoder.encode(joined).length <= 32_768) return joined;
  const chars = Array.from(joined);
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const charBytes = encoder.encode(chars[start - 1] as string).length;
    if (bytes + charBytes > 32_768) break;
    bytes += charBytes;
    start -= 1;
  }
  return chars.slice(start).join("");
}

/** `session.create` result id (`{id}` proven; `{sessionID}` tolerated); trimmed (#974). */
function createdSessionID(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed !== "" ? trimmed : null;
  }
  if (!isRecord(raw)) return null;
  const id = safeGet(raw, "id") ?? safeGet(raw, "sessionID");
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  return trimmed !== "" ? trimmed : null;
}

/** Fetch and cap a fork source's context tail into the prompt prefix (zero side effects on failure). */
async function fetchForkPrefix(sourceSessionID: string | null, ctx: unknown): Promise<string> {
  if (sourceSessionID === null || sourceSessionID.trim() === "") {
    throw new InputError("swarm_add fork source unresolvable: no sessionID given and no caller/fork session available");
  }
  const contextFn = requireHostSessionFn(ctx, "context");
  let rawContext: unknown;
  try {
    rawContext = await contextFn({ sessionID: sourceSessionID.trim() });
  } catch (error) {
    throw new InputError(
      `swarm_add fork source unresolvable (session ${boundedEcho(sourceSessionID)}): ${detailText(error)}`,
    );
  }
  const tail = forkContextTail(rawContext);
  if (tail.trim() === "") {
    throw new InputError(`swarm_add fork source produced no context text (session ${boundedEcho(sourceSessionID)})`);
  }
  return `--- forked context (session ${boundedEcho(sourceSessionID)}) ---\n${tail}\n--- end forked context ---\n\n`;
}

/**
 * Resolve `swarm_add` fork input (#428 object form, #632 roster-string form)
 * to its prompt prefix BEFORE any member/workspace/session creation.
 */
async function resolveForkPrefix(
  forkRaw: unknown,
  runDir: string,
  callCtx: unknown,
  ctx: unknown,
): Promise<string> {
  if (typeof forkRaw === "string") {
    const rosterName = forkRaw.trim();
    if (rosterName === "") {
      throw new InputError("swarm_add fork roster name is empty: pass coordinator or an existing bound member name");
    }
    if (rosterName === "coordinator") {
      return await fetchForkPrefix(callSessionID(callCtx), ctx);
    }
    let sourceMember: MemberRecord | null = null;
    try {
      sourceMember = getMember(runDir, rosterName);
    } catch (error) {
      throw new InputError(
        `swarm_add fork source member unresolvable: ${boundedEcho(rosterName)}: ${detailText(error)}`,
      );
    }
    if (sourceMember.sessionID === null) {
      throw new InputError(
        `swarm_add fork source member unresolvable (member is unbound): ${boundedEcho(rosterName)}`,
      );
    }
    return await fetchForkPrefix(sourceMember.sessionID, ctx);
  }
  if (!isRecord(forkRaw)) {
    throw new InputError(
      `fork must be a roster name string or an object {fromMember?, sessionID?}: ${boundedEcho(forkRaw)}`,
    );
  }
  const fork = forkRaw;
  assertAllowedKeys(fork, ["fromMember", "sessionID"]);
  const fromMember = optionalString(fork, "fromMember");
  const forkSessionID = optionalString(fork, "sessionID")?.trim();
  // #428: fallback to the caller is for OMITTED fields only. A
  // present-but-empty/blank field is invalid input (schema
  // minLength 1) and must fail loudly — never silently fork a
  // different (the caller's) session than the caller named.
  if (forkSessionID?.trim() === "") {
    throw new InputError(
      "swarm_add fork sessionID is present but empty: omit sessionID to fall back, or pass a non-empty session id",
    );
  }
  if (fromMember?.trim() === "") {
    throw new InputError(
      "swarm_add fork fromMember is present but empty: omit fromMember to fall back, or pass a member name",
    );
  }
  // #618: caller-supplied member names mirror the declared memberSchema
  // pattern in the tool body, before any host read/getMember normalization.
  if (fromMember !== undefined) {
    requireValidMemberName(fromMember, "swarm_add fork fromMember");
  }
  let sourceSessionID: string | null = null;
  if (forkSessionID !== undefined && forkSessionID.trim() !== "") {
    // #377: an explicit fork source session must be the caller's
    // own session or a session bound to a member of this run —
    // never an arbitrary foreign session whose context tail would
    // be copied into a member the caller controls.
    const callerSessionID = callSessionID(callCtx);
    let boundSource: MemberRecord | null = null;
    if (forkSessionID !== callerSessionID) {
      try {
        boundSource = memberBySession(runDir, forkSessionID);
      } catch (error) {
        throw new InputError(
          `swarm_add fork source unresolvable (session ${boundedEcho(forkSessionID)}): ${detailText(error)}`,
        );
      }
      if (boundSource === null) {
        throw new InputError(
          `swarm_add fork source session ${boundedEcho(forkSessionID)} is neither the caller session nor a bound member session of this run`,
        );
      }
    }
    sourceSessionID = forkSessionID;
  } else if (fromMember !== undefined && fromMember.trim() !== "") {
    let sourceMember: MemberRecord | null = null;
    try {
      sourceMember = getMember(runDir, fromMember);
    } catch (error) {
      throw new InputError(`swarm_add fork source member unresolvable: ${boundedEcho(fromMember)}: ${detailText(error)}`);
    }
    sourceSessionID = sourceMember.sessionID === null ? null : sourceMember.sessionID.trim();
    if (sourceSessionID === null) {
      throw new InputError(`swarm_add fork source member is unbound: ${boundedEcho(fromMember)}`);
    }
  } else {
    sourceSessionID = callSessionID(callCtx);
  }
  return await fetchForkPrefix(sourceSessionID, ctx);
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

/**
 * Tier 3D2 dynamic workflow (§3.4b, Q5, GT §4.2).
 *
 * `workflow_run` executes a declarative JSON spec (data only — no code
 * evaluation; see runWorkflowSpec) with injected primitives. `agent` maps
 * to the proven host session drive
 * (create → prompt → wait → context last-assistant text → schema finish
 * gate). Records are per-setup process-local state (`PluginSetupState`,
 * isolated per #997): `workflow_status` works only in the setup/process
 * that ran it and is lost on unload/host restart (documented).
 */

/** Script-visible workflow failure (finish gate, tier/workspace/tool errors). */
class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

/**
 * Script-visible `call_tool` permission denial (#346, agy
 * `ToolError.denied=True`): typed so workflow status can distinguish a
 * denial (skip-able policy decision) from a generic tool crash. Surfaced
 * as `{name: "ToolDeniedError", denied: true, message}` in status.
 */
class ToolDeniedError extends WorkflowError {
  readonly denied = true;
  constructor(message: string) {
    super(message);
    this.name = "ToolDeniedError";
  }
}

/**
 * Classify a `call_tool` failure message as a policy denial (#346/#600)
 * rather than a generic crash. Only explicit denial shapes count:
 * - tool-body gates: `board_post denied: ...`, `plan_write denied for ...`,
 *   `swarm_channel create denied: ...`, `workflow_run spawn denied: ...`,
 *   `subagent spawn denied: ...`;
 * - explicit denial tokens such as `ERROR: denied-host`;
 * - hook-style `permission shell denied ...`;
 * - the host permission hook's capitalized `Permission denied: <tool>`.
 * Generic lowercase OS/IO `permission denied` text (e.g. `EACCES:
 * permission denied`, `cannot read board: ...`) stays a generic failure.
 */
function isPolicyDenialText(failureText: string): boolean {
  const text = failureText.trim().replace(/^ERROR:\s*/i, "").trim();
  if (/^Permission denied(?:\b|:)/.test(text)) return true;
  if (/^denied(?:-|:|$)/i.test(text)) return true;
  // Lowercase "permission denied" is the OS/IO phrase, not a policy denial;
  // drop it before matching the explicit "<tool> denied:" / "denied for"
  // and "permission <action> denied" gate shapes below.
  const withoutOsPermissionDenied = text.replace(/\bpermission denied\b/g, "");
  if (/\S\s+denied(?:\s+for\b|:)/.test(withoutOsPermissionDenied)) return true;
  if (/\bpermission\s+[a-z0-9_-]+\s+denied\b/i.test(withoutOsPermissionDenied)) return true;
  return false;
}

/** Script-visible budget breach thrown by `with_budget` (§3.4b). */
class BudgetExceeded extends WorkflowError {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceeded";
  }
}

/**
 * Per-`with_budget`-scope cancellation token, carried by
 * AsyncLocalStorage so the callback's own async continuations keep seeing
 * it after the deadline race rejects and the budget leaves the record:
 * a callback that resumes after its deadline (sleep, model resolution…)
 * and calls a primitive hits {@link assertBudgetScopeActive} and is
 * rejected instead of creating/prompting sessions post-failure. Nested
 * scopes replace the store, so an inner expiry never cancels outer work.
 */
interface BudgetScopeState {
  cancelled: boolean;
  /** Active workflow sleepers woken when the deadline cancels this scope (#555). */
  waiters: Set<() => void>;
  /** Enclosing budget scope (#961): an outer deadline also cancels nested scopes. */
  parent: BudgetScopeState | undefined;
  children: Set<BudgetScopeState>;
  /** Workflow record that opened this with_budget scope. */
  owner: WorkflowRecord;
  maxTokens?: number;
  maxAgents?: number;
  deadlineMs?: number;
  /** Scope-local agent creations charged while this scope is active (#1125). */
  created: number;
  /** Scope-local in-flight slot reservations held between cap check and creation. */
  reserved: number;
  /** Scope-local tokens charged from snapshots recorded while this scope is active (#1125). */
  tokens: TokenSnapshot;
}

const workflowBudgetScope = new AsyncLocalStorage<BudgetScopeState>();

/** Active budget scopes from innermost outward. */
function activeBudgetScopes(): BudgetScopeState[] {
  const scopes: BudgetScopeState[] = [];
  let scope = workflowBudgetScope.getStore();
  while (scope !== undefined) {
    scopes.push(scope);
    scope = scope.parent;
  }
  return scopes;
}

/**
 * Non-throwing probe for an expired/cancelled budget scope (#556/#961):
 * checks the innermost scope and every enclosing scope so an outer
 * with_budget deadline cancels nested inner scopes and their continuations.
 */
function budgetScopeCancelled(): boolean {
  let scope = workflowBudgetScope.getStore();
  while (scope !== undefined) {
    if (scope.cancelled) return true;
    scope = scope.parent;
  }
  return false;
}

function assertBudgetScopeActive(): void {
  if (budgetScopeCancelled()) {
    throw new BudgetExceeded("workflow budget exceeded: max_seconds deadline passed in this with_budget scope (scope cancelled)");
  }
}

function notifyBudgetScopeCancelled(state: BudgetScopeState): void {
  state.cancelled = true;
  const waiters = [...state.waiters];
  state.waiters.clear();
  const children = [...state.children];
  state.children.clear();
  for (const wake of waiters) wake();
  for (const child of children) notifyBudgetScopeCancelled(child);
}

/**
 * Per-`parallel` invocation cancellation token (#1047): the first failure
 * cancels sibling items (and nested scopes) so late session creations are
 * discarded and remaining primitives refuse side effects.
 */
interface ParallelScopeState {
  cancelled: boolean;
  parent: ParallelScopeState | undefined;
  waiters: Set<() => void>;
  children: Set<ParallelScopeState>;
  /** Originating failure captured before sibling-cancellation errors can race it (#1263). */
  primaryError: { value: unknown } | null;
}

const workflowParallelScope = new AsyncLocalStorage<ParallelScopeState>();

function parallelScopeCancelled(): boolean {
  let scope = workflowParallelScope.getStore();
  while (scope !== undefined) {
    if (scope.cancelled) return true;
    scope = scope.parent;
  }
  return false;
}

function notifyParallelScopeCancelled(state: ParallelScopeState): void {
  state.cancelled = true;
  const waiters = [...state.waiters];
  state.waiters.clear();
  const children = [...state.children];
  state.children.clear();
  for (const wake of waiters) wake();
  for (const child of children) notifyParallelScopeCancelled(child);
}

/** #1263: cancel the current parallel sibling scope at the instant a budget breach is detected. */
function notifyActiveParallelScopeCancelled(): void {
  const scope = workflowParallelScope.getStore();
  if (scope === undefined) return;
  notifyParallelScopeCancelled(scope);
}

/** Script size cap for `workflow_run` (inline `script` and `scriptPath` reads). */
const MAX_WORKFLOW_SCRIPT_BYTES = 256 * 1024;
/**
 * Fan-out bounds (#408): one `agentMany`/`parallel` step may fan out to at
 * most 16 concurrent sessions (mirrors the `swarm_add` 1..16 fan-out), and
 * one `workflow_run` call may create at most 64 sessions in total unless an
 * active `with_budget` declares its own `max_agents`. Serialized `args`
 * share the script's 256KiB ceiling.
 */
const MAX_WORKFLOW_AGENT_FANOUT = 16;
const MAX_WORKFLOW_ARGS_BYTES = 256 * 1024;
const DEFAULT_WORKFLOW_MAX_AGENTS = 64;
/** `waitMsBeforeAsync` cap (agy/GT §4.2). */
const MAX_WORKFLOW_WAIT_MS = 10_000;
/**
 * Success-path echo caps (#402): short human/tool strings that flow back
 * into model context verbatim (ping message echo, workflow description)
 * are bounded in schema AND runtime, like every other echoed payload —
 * error text was already capped, these were not. (Workflow `args` shares
 * the script's 256KiB serialized ceiling above, #408.)
 */
const MAX_PING_MESSAGE_CHARS = 1024;
const MAX_WORKFLOW_DESCRIPTION_CHARS = 1024;

/** Dotted/bracketed display path for a nested `args` value (`args.a[0]`). */
function workflowArgsPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/**
 * Strict loss-free JSON snapshot for `workflow_run` `args` (#654): mirrors
 * core's artifact rule — every value `JSON.stringify` would silently drop
 * or rewrite (`undefined`, functions, symbols, BigInt, non-finite numbers,
 * cyclic or non-plain objects, symbol-keyed/non-enumerable properties,
 * sparse arrays) is refused up front with the offending arg path, instead
 * of being rewritten to `null`/dropped or failing late mid-workflow. The
 * iterative single walk reads each property once, builds the validated
 * snapshot itself (the value handed to the workflow), and #846 charges exact
 * compact-JSON bytes while walking so `maxBytes` aborts oversized DAGs.
 */
function snapshotWorkflowArgs(value: unknown, maxBytes: number): unknown {
  const notSerializable = (path: string, detail: string): never => {
    throw new InputError(`args must be a JSON-serializable value at ${path}: ${detail}`);
  };
  let cloned: unknown;
  let currentPath = "args";
  const budget = { used: 0, maxBytes };
  try {
    const ancestors = new Set<object>();
    type ArgsFrame =
      | { kind: "enter"; value: unknown; path: string; assign: (next: unknown) => void }
      | { kind: "exit"; value: object };
    const stack: ArgsFrame[] = [
      {
        kind: "enter",
        value,
        path: "args",
        assign: (next) => {
          cloned = next;
        },
      },
    ];
    while (stack.length > 0) {
      const frame = stack.pop() as ArgsFrame;
      if (frame.kind === "exit") {
        ancestors.delete(frame.value);
        continue;
      }
      currentPath = frame.path;
      const current = frame.value;
      if (current === null || typeof current === "string" || typeof current === "boolean" || typeof current === "number") {
        if (typeof current === "number" && !Number.isFinite(current)) notSerializable(frame.path, "non-finite number");
        chargeWorkflowArgsBytes(budget, workflowArgsScalarBytes(current));
        frame.assign(current);
        continue;
      }
      if (typeof current !== "object") notSerializable(frame.path, `unsupported type ${typeof current}`);
      const obj = current as object;
      if (ancestors.has(obj)) notSerializable(frame.path, "cyclic structure");
      if (Object.getOwnPropertySymbols(current).length > 0) {
        notSerializable(frame.path, "symbol-keyed properties");
      }
      if (Array.isArray(current)) {
        const arrayKeys = Object.keys(current);
        for (const key of arrayKeys) {
          const index = Number(key);
          if (!Number.isInteger(index) || String(index) !== key || index < 0 || index >= current.length) {
            notSerializable(frame.path, "array with non-index properties");
          }
        }
        // #965: every own property name except the standard non-enumerable
        // `length` must be one of the enumerable index keys; otherwise a
        // non-enumerable own property (named or indexed) would be silently
        // dropped from the snapshot (mirrors the object branch below).
        if (Object.getOwnPropertyNames(current).length !== arrayKeys.length + 1) {
          notSerializable(frame.path, "non-enumerable properties");
        }
        chargeWorkflowArgsBytes(budget, 2 + (current.length > 0 ? current.length - 1 : 0));
        const out: unknown[] = [];
        frame.assign(out);
        ancestors.add(obj);
        stack.push({ kind: "exit", value: obj });
        for (let index = current.length - 1; index >= 0; index -= 1) {
          const childPath = `${frame.path}[${index}]`;
          currentPath = childPath;
          const childValue: unknown = current[index];
          const slot = index;
          stack.push({
            kind: "enter",
            value: childValue,
            path: childPath,
            assign: (next) => {
              out[slot] = next;
            },
          });
        }
      } else {
        const proto = Object.getPrototypeOf(current) as unknown;
        if (proto !== Object.prototype && proto !== null) notSerializable(frame.path, "non-plain object");
        const keys = Object.keys(obj);
        if (Object.getOwnPropertyNames(obj).length !== keys.length) {
          notSerializable(frame.path, "non-enumerable properties");
        }
        chargeWorkflowArgsBytes(budget, workflowArgsObjectOverhead(keys));
        const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        frame.assign(out);
        ancestors.add(obj);
        stack.push({ kind: "exit", value: obj });
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index] as string;
          const childPath = workflowArgsPath(frame.path, key);
          currentPath = childPath;
          const childValue: unknown = (obj as Record<string, unknown>)[key];
          stack.push({
            kind: "enter",
            value: childValue,
            path: childPath,
            assign: (next) => {
              out[key] = next;
            },
          });
        }
      }
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`args must be a JSON-serializable value at ${currentPath}: ${detailText(error)}`);
  }
  return cloned;
}

/**
 * #701: find the first non-finite number in a JSON-shaped value so
 * JSON.parse overflow (`1e309` -> Infinity) and script-derived numbers are
 * refused loudly instead of being silently rewritten to null by JSON.stringify.
 * Iterative with cycle protection; returns a bounded-able `$.key[0]` path or
 * null when every number is finite.
 */
function findNonFiniteJsonNumber(value: unknown, rootPath = "$"): string | null {
  type Frame = { value: unknown; path: string };
  const stack: Frame[] = [{ value, path: rootPath }];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const frame = stack.pop() as Frame;
    const current = frame.value;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return frame.path;
      continue;
    }
    if (Array.isArray(current)) {
      if (seen.has(current)) continue;
      seen.add(current);
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current[index], path: `${frame.path}[${index}]` });
      }
      continue;
    }
    if (isRecord(current)) {
      if (seen.has(current)) continue;
      seen.add(current);
      const keys = Object.keys(current);
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index] as string;
        stack.push({ value: current[key], path: workflowArgsPath(frame.path, key) });
      }
    }
  }
  return null;
}

/** #701: throw a coded WorkflowError when a JSON-shaped value has non-finite numbers. */
function assertFiniteJsonNumbers(value: unknown, label: string, rootPath = "$"): void {
  const badPath = findNonFiniteJsonNumber(value, rootPath);
  if (badPath !== null) {
    throw new WorkflowError(`${label} contains a non-finite number at ${boundedEcho(badPath)}`);
  }
}

/** Bounded record arrays: logs keep the last 200, phases the last 100. */
const WORKFLOW_MAX_LOGS = 200;
const WORKFLOW_MAX_PHASES = 100;

interface TokenSnapshot {
  input: number;
  output: number;
  reasoning: number;
  total: number;
}

type WorkflowStatusValue = "running" | "completed" | "failed" | "cancelled";

interface WorkflowRecord {
  workflowId: string;
  status: WorkflowStatusValue;
  /** Set by workflow_status cancel / plugin unload (#333): primitives refuse new work and settle keeps `cancelled`. */
  cancelled: boolean;
  /** Set when the run promise enters settle/finally (#556): late creates must never commit/track. */
  settled: boolean;
  /** Runtime captured at launch so cancel/unload can interrupt+clean up without the launching call (#333). */
  runtime?: WorkflowRuntime;
  /** Parent workflow record when launched via nested `call_tool` (#553). */
  parent: WorkflowRecord | undefined;
  /** Nested workflow children linked from this record (#553). */
  children: Set<WorkflowRecord>;
  /** Swarm members created via nested `swarm_add` during this workflow, reaped on settle (#553). */
  swarmMembers: Array<{ runDir: string; name: string }>;
  result?: unknown;
  error?: { name: string; message: string; denied?: boolean };
  logs: string[];
  phases: string[];
  workspaces: string[];
  /** Ephemeral share/branch member names created by this workflow (#341), reaped on settle. */
  ephemeralMembers: string[];
  sessions: Set<string>;
  createdSessions: Set<string>;
  removedSessions: Set<string>; // #881 confirmed removed; kept in createdSessions for chain budgets (#553).
  /** Cancellation wakeups for active workflow sleeps (#555). */
  cancelWaiters: Set<() => void>;
  /** Durable cleanup state (#559): initialized once from created/member lists, cleared item-by-item only on success. */
  cleanupInitialized: boolean;
  pendingSessionRemovals: Set<string>;
  pendingEphemeralReaps: Set<string>;
  pendingSwarmReaps: Map<string, { runDir: string; name: string }>;
  cleanupInProgress?: Promise<void>;
  /** Synchronous agent-creation reservations held between the cap check and session creation (parallel calls cannot both pass). */
  reservedSessions: number;
  inFlight: Set<string>;
  snapshots: Map<string, TokenSnapshot>;
  callSeq: number;
  promise?: Promise<void>;
}

/** Workflow records live per setup in {@link PluginSetupState.workflowRecords} (process-local, lost on unload — documented). */

/**
 * Active workflow execution context (#553): a workflow script's async
 * execution — including nested `call_tool` registry dispatch — observes its
 * owning record, so nested `workflow_run`/`swarm_add` link into the parent
 * chain and propagate budgets, session tracking, cancellation and cleanup.
 */
const activeWorkflowRecord = new AsyncLocalStorage<WorkflowRecord>();

function currentWorkflowRecord(): WorkflowRecord | undefined {
  return activeWorkflowRecord.getStore();
}

/** Record-to-root workflow chain (cycle-guarded), nearest record first (#553). */
function workflowChain(record: WorkflowRecord): WorkflowRecord[] {
  const chain: WorkflowRecord[] = [];
  const seen = new Set<WorkflowRecord>();
  let current: WorkflowRecord | undefined = record;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = current.parent;
  }
  return chain;
}

/** All nested descendant workflow records, breadth-first, cycle-guarded (#553). */
function workflowDescendants(record: WorkflowRecord): WorkflowRecord[] {
  const descendants: WorkflowRecord[] = [];
  const seen = new Set<WorkflowRecord>();
  const stack = [...record.children];
  while (stack.length > 0) {
    const child = stack.pop();
    if (child === undefined || seen.has(child)) continue;
    seen.add(child);
    descendants.push(child);
    for (const grandchild of child.children) stack.push(grandchild);
  }
  return descendants;
}

/**
 * Track a session on `record` and every ancestor (#553): outer workflow
 * status/cancel report nested sessions and outer cleanup removes them.
 */
function trackWorkflowSession(record: WorkflowRecord, sessionID: string, created: boolean): void {
  for (const owner of workflowChain(record)) {
    owner.sessions.add(sessionID);
    if (created) owner.createdSessions.add(sessionID);
  }
}

function markWorkflowSessionInFlight(record: WorkflowRecord, sessionID: string): void {
  for (const owner of workflowChain(record)) owner.inFlight.add(sessionID);
}

function clearWorkflowSessionInFlight(record: WorkflowRecord, sessionID: string): void {
  for (const owner of workflowChain(record)) owner.inFlight.delete(sessionID);
}

function appendWorkflowLog(record: WorkflowRecord, message: string): void {
  record.logs.push(boundedEcho(message));
  while (record.logs.length > WORKFLOW_MAX_LOGS) record.logs.shift();
}

/** Record a bounded workflow log line AND surface the failure loudly (#559). */
function reportWorkflowFailure(hostCtx: unknown, record: WorkflowRecord, message: string): void {
  appendWorkflowLog(record, message);
  loudSignal(hostCtx, "warn", `[teamwork] WARN: ${message}`);
}

function wakeWorkflowSleepers(record: WorkflowRecord): void {
  const waiters = [...record.cancelWaiters];
  record.cancelWaiters.clear();
  for (const wake of waiters) wake();
}

function markWorkflowCancelled(record: WorkflowRecord): void {
  if (record.status !== "running") return;
  record.cancelled = true;
  record.status = "cancelled";
  record.error = { name: "WorkflowCancelled", message: "workflow cancelled" };
  wakeWorkflowSleepers(record);
}

/**
 * In-process session IDs whose persisted depth provenance must survive a
 * cap prune (#657 P3): bound members, every depth this process has
 * accounted, and everything tracked/pending on live workflow records.
 * Core adds registry-bound and durable-pending-removal IDs on top.
 */
function provenanceProtectedSessionIDs(
  setupState: PluginSetupState,
  extra: readonly string[] = [],
): Set<string> {
  const protectedIDs = new Set<string>(setupState.boundMemberSessionIDs);
  for (const id of setupState.workflowSessionDepths.keys()) protectedIDs.add(id);
  for (const record of setupState.workflowRecords.values()) {
    for (const id of record.sessions) if (!record.removedSessions.has(id)) protectedIDs.add(id);
    for (const id of record.createdSessions) if (!record.removedSessions.has(id)) protectedIDs.add(id);
    for (const id of record.inFlight) protectedIDs.add(id);
    for (const id of record.pendingSessionRemovals) protectedIDs.add(id);
  }
  for (const id of extra) {
    if (id !== "") protectedIDs.add(id);
  }
  return protectedIDs;
}

/** Persist/release the cross-process liveness marker for a depth entry. */
function setWorkflowDepthActiveBestEffort(projectDir: string, sessionID: string, active: boolean): void {
  try {
    setWorkflowSessionDepthActive(projectDir, sessionID, active);
  } catch (error) {
    loudSignal(
      undefined,
      "warn",
      `[teamwork] WARN: workflow depth active marker ${active ? "set" : "clear"} failed for session ${boundedEcho(sessionID)}: ${detailText(error)}`,
    );
  }
}

/**
 * Retry durable pending session removals queued by direct (non-workflow)
 * `swarm_add` discards (#657 P3): enumerated from every run registry
 * under the setup project and retried at setup, cleared per item only on
 * success. Fire-and-forget from `setup` (host setup is synchronous);
 * failures stay queued and surface loudly, never silently.
 */
async function retryPendingSessionRemovals(hostCtx: unknown): Promise<void> {
  let projectDir: string;
  try {
    projectDir = resolveCwd(hostCtx);
  } catch (error) {
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: pending session removal retry skipped: cannot resolve project dir (${detailText(error)})`,
    );
    return;
  }
  let listing: ReturnType<typeof listRunsDetailed>;
  try {
    listing = listRunsDetailed(projectDir);
  } catch (error) {
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: pending session removal retry skipped: cannot list runs (${detailText(error)})`,
    );
    return;
  }
  const removeFn = hostFn(hostCtx, "session", "remove");
  for (const run of pendingRemovalTargets(listing)) {
    let pending: string[];
    try {
      pending = listPendingSessionRemovals(run.runDir);
    } catch (error) {
      loudSignal(
        hostCtx,
        "warn",
        `[teamwork] WARN: pending session removal retry for ${run.corrupt !== undefined ? "corrupt " : ""}run ${boundedEcho(run.runId)} failed to load (${detailText(error)})`,
      );
      continue;
    }
    if (run.corrupt !== undefined && pending.length > 0) warnCorruptRunPendingRetry(hostCtx, run.runId, run.corrupt.code, run.corrupt.error, pending.length);
    for (const sessionID of pending) {
      if (removeFn === undefined) {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: pending session removal retry for ${boundedEcho(sessionID)} failed: host session.remove unavailable (queued durably in run ${boundedEcho(run.runId)})`,
        );
        continue;
      }
      try {
        await removeFn({ sessionID });
      } catch (error) {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: pending session removal retry for ${boundedEcho(sessionID)} failed: ${detailText(error)} (queued durably in run ${boundedEcho(run.runId)})`,
        );
        continue;
      }
      try {
        clearPendingSessionRemoval(run.runDir, sessionID);
      } catch (error) {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: pending session removal for ${boundedEcho(sessionID)} succeeded but clearing its durable record failed: ${detailText(error)}`,
        );
      }
    }
  }
}

/**
 * Idempotent best-effort removal for late/persist-failed sessions
 * (#556/#557/#559). With a workflow `record`, failures stay pending on
 * it for retry; without one (direct coordinator `swarm_add`, #657 P3)
 * failures are queued durably in the run store (`runDir`) so a later
 * setup retries them instead of orphaning the host session silently.
 */
/** Clear a depth-active marker when removal is confirmed or durably queued (#669 CR). */
function clearDepthActiveMarker(hostCtx: unknown, projectDir: string | undefined, sessionID: string): void {
  if (projectDir === undefined) return;
  setWorkflowDepthActiveBestEffort(projectDir, sessionID, false);
}

async function discardWorkflowSession(
  hostCtx: unknown,
  record: WorkflowRecord | undefined,
  sessionID: string,
  label: string,
  runDir?: string,
): Promise<void> {
  const removeFn = hostFn(hostCtx, "session", "remove");
  const logFailure = (reason: string): void => {
    if (record !== undefined) {
      record.pendingSessionRemovals.add(sessionID);
      appendWorkflowLog(record, `${label} remove ${sessionID} failed: ${reason}`);
    } else if (runDir !== undefined) {
      try {
        recordPendingSessionRemoval(runDir, sessionID);
      } catch (error) {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: ${label} remove ${boundedEcho(sessionID)} failed: ${reason}; durable pending-removal record also failed: ${detailText(error)}`,
        );
        return;
      }
      // Durable pending record recorded: core protects the ID via the
      // pending-removal scan, so the active marker may clear (#669 CR).
      clearDepthActiveMarker(hostCtx, resolveCwd(hostCtx), sessionID);
    }
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: ${label} remove ${boundedEcho(sessionID)} failed: ${reason}`,
    );
  };
  if (removeFn === undefined) {
    logFailure("host session.remove unavailable");
    return;
  }
  try {
    await removeFn({ sessionID });
  } catch (error) {
    logFailure(detailText(error));
    return;
  }
  // Confirmed removal (#669 CR): if this session was workflow-owned it is
  // no longer pending anywhere on this record — clear its active marker.
  // (Record-owned pending entries are cleared by cleanupWorkflowInner's
  // loop, which also clears markers on confirmed removal.)
  if (record !== undefined && !record.pendingSessionRemovals.has(sessionID)) {
    clearDepthActiveMarker(hostCtx, record.runtime?.setupLocationDir, sessionID);
  }
  if (record === undefined && runDir !== undefined) {
    clearDepthActiveMarker(hostCtx, resolveCwd(hostCtx), sessionID); // #718: direct confirmed removal releases its active marker
    try {
      clearPendingSessionRemoval(runDir, sessionID);
    } catch (error) {
      loudSignal(
        hostCtx,
        "warn",
        `[teamwork] WARN: ${label} remove ${boundedEcho(sessionID)} succeeded but clearing its durable pending-removal record failed: ${detailText(error)}`,
      );
    }
  }
}
/** Per-setup tool execute registry (#818) for `call_tool`: bare name → execute fn. */
type ToolExecuteRegistry = Map<string, ToolDefinition["execute"]>;

/**
 * Bare tool name from every host-accepted teamwork alias (#624/#625):
 * `teamwork_<name>` (effective namespaced id), dotted `teamwork.<name>`
 * (qualified host alias), or the bare `<name>` itself.
 */
function bareTeamworkToolName(name: string): string {
  if (name.startsWith("teamwork_")) return name.slice("teamwork_".length);
  if (name.startsWith("teamwork.")) return name.slice("teamwork.".length);
  return name;
}

let workflowIdCounter = 0;

interface WorkflowRuntime {
  hostCtx: unknown;
  callCtx: unknown;
  callerSessionID: string | null;
  callerAgent: string | undefined;
  /** Plugin-accounted spawn depth of the workflow caller (#322). */
  callerDepth: number;
  setupLocationDir: string;
  setupState: PluginSetupState; // #997 owning setup's process-local state
  toolExecuteRegistry: ReadonlyMap<string, ToolDefinition["execute"]>; // #818 owning setup's registry
  cwdOpt?: string;
  runId?: string;
  runDir?: string;
}

function workflowStatusPayload(record: WorkflowRecord): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    workflowId: record.workflowId,
    status: record.status,
    phases: [...record.phases],
    logs: record.logs.slice(-100),
    workspaces: [...record.workspaces],
    sessions: [...record.sessions],
  };
  if (record.status === "completed") payload["result"] = record.result ?? null;
  if (record.status === "failed" && record.error !== undefined) payload["error"] = record.error;
  if (record.status === "cancelled") {
    payload["cancelled"] = true;
    if (record.error !== undefined) payload["error"] = record.error;
  }
  return payload;
}

/** Structural JSON-value equality for `const`/`enum` (parsed objects never share references). */
function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, index) => jsonValueEqual(entry, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => Object.hasOwn(b, key) && jsonValueEqual(a[key], b[key]))
    );
  }
  return false;
}

const JSON_SCHEMA_TYPE_NAMES: ReadonlySet<string> = new Set([
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "integer",
  "string",
]);

/** #425/#615/#700/#841: unsupported assertion keywords fail loudly at every walked subschema node. */
const UNSUPPORTED_JSON_SCHEMA_KEYWORDS: readonly string[] = ["$ref", "$dynamicRef", "$recursiveRef", "dependencies", "dependentRequired", "dependentSchemas", "unevaluatedItems", "unevaluatedProperties", "contentSchema"];

/**
 * #700: static keyword-shape validation independent of the reply value.
 * Malformed keyword values (`required: "n"`, `type: 5`, `allOf: []`,
 * `minLength: "3"`, `items: 7`, invalid regexes, non-schema entries, …)
 * must fail the finish gate loudly even when the reply's type would skip
 * the corresponding validation branch. Every known subschema position is
 * walked; booleans are valid schemas (`true` accepts, `false` rejects).
 */
function validateJsonSchemaShape(schema: unknown, rootPath: string): string[] {
  const errors: string[] = [];
  const seen = new Set<object>();
  const maxDepth = 256;
  const failAt = (at: string, message: string): void => {
    errors.push(`${at}: ${message}`);
  };
  function checkSubschema(sub: unknown, at: string, label: string, depth: number): void {
    if (sub === true || sub === false) return;
    if (!isRecord(sub)) {
      failAt(at, `invalid ${label} schema`);
      return;
    }
    walk(sub, at, depth);
  }
  function walk(node: Record<string, unknown>, at: string, depth: number): void {
    if (seen.has(node)) return;
    if (depth > maxDepth) {
      const shortAt = at.length > 80 ? `${at.slice(0, 80)}…` : at;
      failAt(shortAt, `schema nesting exceeds maximum depth ${maxDepth}`);
      return;
    }
    seen.add(node);
    // #841: unsupported assertion keywords fail loudly in every walked subschema.
    for (const keyword of UNSUPPORTED_JSON_SCHEMA_KEYWORDS) {
      if (Object.hasOwn(node, keyword)) failAt(at, `unsupported JSON Schema keyword ${boundedEcho(keyword)}`);
    }
    if (Object.hasOwn(node, "type")) {
      const rawType = node["type"];
      if (typeof rawType === "string") {
        if (!JSON_SCHEMA_TYPE_NAMES.has(rawType)) failAt(at, "type must be a valid JSON type name");
      } else if (Array.isArray(rawType)) {
        if (
          rawType.length === 0 ||
          !rawType.every((entry) => typeof entry === "string" && JSON_SCHEMA_TYPE_NAMES.has(entry))
        ) {
          failAt(at, "type must be a non-empty array of valid JSON type names");
        }
      } else {
        failAt(at, "type must be a string or non-empty array of valid JSON type names");
      }
    }
    if (Object.hasOwn(node, "enum")) {
      const enumValues = node["enum"];
      if (!Array.isArray(enumValues) || enumValues.length === 0) {
        failAt(at, "enum must be a non-empty array");
      }
    }
    if (Object.hasOwn(node, "required")) {
      const required = node["required"];
      if (!Array.isArray(required) || !required.every((entry) => typeof entry === "string")) {
        failAt(at, "required must be an array of strings");
      }
    }
    for (const keyword of ["allOf", "anyOf", "oneOf"]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const branches = node[keyword];
      if (!Array.isArray(branches) || branches.length === 0) {
        failAt(at, `${keyword} must be a non-empty array of schemas`);
        continue;
      }
      branches.forEach((sub, index) => checkSubschema(sub, `${at}.${keyword}[${index}]`, keyword, depth + 1));
    }
    if (Object.hasOwn(node, "pattern")) {
      const pattern = node["pattern"];
      if (typeof pattern !== "string") {
        failAt(at, "pattern must be a string");
      } else {
        try {
          new RegExp(pattern, "u");
        } catch {
          failAt(at, `invalid pattern ${boundedEcho(pattern)}`);
        }
      }
    }
    for (const keyword of [
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
      "minProperties",
      "maxProperties",
      "minContains",
      "maxContains",
    ]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const bound = node[keyword];
      if (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 0) {
        failAt(at, `${keyword} must be a non-negative safe integer`);
      }
    }
    for (const keyword of ["minimum", "maximum"]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const bound = node[keyword];
      if (typeof bound !== "number" || !Number.isFinite(bound)) {
        failAt(at, `${keyword} must be a finite number`);
      }
    }
    if (Object.hasOwn(node, "multipleOf")) {
      const multipleOf = node["multipleOf"];
      if (typeof multipleOf !== "number" || !Number.isFinite(multipleOf) || multipleOf <= 0) {
        failAt(at, "multipleOf must be a positive number");
      }
    }
    for (const keyword of ["exclusiveMinimum", "exclusiveMaximum"]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const bound = node[keyword];
      if (typeof bound !== "boolean" && (typeof bound !== "number" || !Number.isFinite(bound))) {
        failAt(at, `${keyword} must be a finite number or boolean`);
      }
    }
    if (Object.hasOwn(node, "items")) {
      const items = node["items"];
      if (Array.isArray(items)) {
        items.forEach((sub, index) => checkSubschema(sub, `${at}.items[${index}]`, "items", depth + 1));
      } else if (items === true || items === false) {
        // boolean schema accepts/rejects uniformly
      } else if (isRecord(items)) {
        walk(items, `${at}.items`, depth + 1);
      } else {
        failAt(at, "items must be a schema or array of schemas");
      }
    }
    if (Object.hasOwn(node, "prefixItems")) {
      const prefixItems = node["prefixItems"];
      if (!Array.isArray(prefixItems)) {
        failAt(at, "prefixItems must be an array of schemas");
      } else {
        prefixItems.forEach((sub, index) => checkSubschema(sub, `${at}.prefixItems[${index}]`, "prefixItems", depth + 1));
      }
    }
    for (const keyword of [
      "additionalItems",
      "contains",
      "not",
      "if",
      "then",
      "else",
      "propertyNames",
      "additionalProperties",
    ]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const candidate = node[keyword];
      if (candidate === true || candidate === false) continue;
      if (!isRecord(candidate)) {
        failAt(at, `${keyword} must be a boolean or schema`);
      } else {
        walk(candidate, `${at}.${keyword}`, depth + 1);
      }
    }
    if (Object.hasOwn(node, "properties")) {
      const properties = node["properties"];
      if (!isRecord(properties)) {
        failAt(at, "properties must be an object of schemas");
      } else {
        for (const [key, sub] of Object.entries(properties)) {
          checkSubschema(sub, `${at}.properties.${key}`, `properties.${key}`, depth + 1);
        }
      }
    }
    if (Object.hasOwn(node, "patternProperties")) {
      const patternProperties = node["patternProperties"];
      if (!isRecord(patternProperties)) {
        failAt(at, "patternProperties must be an object of schemas");
      } else {
        for (const [pattern, sub] of Object.entries(patternProperties)) {
          try {
            new RegExp(pattern, "u");
          } catch {
            failAt(at, `invalid patternProperties pattern ${boundedEcho(pattern)}`);
          }
          checkSubschema(sub, `${at}.patternProperties[${JSON.stringify(pattern)}]`, "patternProperties", depth + 1);
        }
      }
    }
    for (const keyword of ["$defs", "definitions"]) {
      if (!Object.hasOwn(node, keyword)) continue;
      const defs = node[keyword];
      if (!isRecord(defs)) {
        failAt(at, `${keyword} must be an object of schemas`);
      } else {
        for (const [key, sub] of Object.entries(defs)) {
          checkSubschema(sub, `${at}.${keyword}.${key}`, keyword, depth + 1);
        }
      }
    }
    if (Object.hasOwn(node, "uniqueItems")) {
      if (typeof node["uniqueItems"] !== "boolean") failAt(at, "uniqueItems must be a boolean");
    }
  }
  checkSubschema(schema, rootPath, "root", 0);
  return errors;
}

/**
 * Mini JSON-Schema validator (zero deps, documented subset): type, enum,
 * const, required, properties, patternProperties, propertyNames,
 * min/maxProperties, items (schema/tuple-form), prefixItems,
 * additionalItems, contains (+min/maxContains), additionalProperties
 * (boolean or schema), uniqueItems, min/maxItems, minimum/maximum,
 * exclusiveMinimum/exclusiveMaximum (numeric and draft-07 boolean forms),
 * multipleOf, min/maxLength, pattern (invalid regex fails loudly), not,
 * if/then/else, allOf/anyOf/oneOf (#425), and boolean subschemas
 * (`true` accepts, `false` rejects) at every subschema position (#615).
 * Assertion keywords outside the subset ($ref, $dynamicRef, $recursiveRef,
 * dependencies, dependentRequired, dependentSchemas, unevaluatedItems,
 * unevaluatedProperties) fail loudly instead of being silently ignored;
 * malformed keyword values (non-object properties, non-boolean
 * uniqueItems, etc.) fail loudly too (#601/#615); annotation keywords
 * (title, format, ...) stay inert. Returns violation messages (empty =
 * valid).
 */
function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  shapeChecked = false,
): string[] {
  const errors: string[] = shapeChecked ? [] : validateJsonSchemaShape(schema, path);
  const failAt = (message: string): void => {
    errors.push(`${path}: ${message}`);
  };
  // #615: every subschema position goes through this helper: boolean
  // schemas are valid (`true` accepts any value, `false` rejects every
  // value), records recurse with their own errors, and any other value is
  // a malformed schema that fails loudly instead of being ignored.
  const validateSubschema = (
    candidate: unknown,
    subSchema: unknown,
    subPath: string,
    label: string,
  ): string[] => {
    if (subSchema === true) return [];
    if (subSchema === false) return [`${subPath}: rejected by ${label} false schema`];
    if (isRecord(subSchema)) return validateJsonSchema(candidate, subSchema, subPath, true);
    return [`${subPath}: invalid ${label} schema`];
  };
  const typeOf = (candidate: unknown): string => {
    if (candidate === null) return "null";
    if (Array.isArray(candidate)) return "array";
    if (typeof candidate === "number") return Number.isInteger(candidate) ? "integer" : "number";
    return typeof candidate;
  };
  // #425/#841: unsupported assertion keywords are rejected for every node by
  // the root validateJsonSchemaShape walk above (exercised or not), so the
  // runtime evaluator does not duplicate the check here.
  // #914: read only own schema properties so Object.prototype pollution cannot
  // alter string-form (JSON.parse) finish-gate validation.
  const own = (key: string): unknown => (Object.hasOwn(schema, key) ? schema[key] : undefined);
  const expectedType = own("type");
  if (typeof expectedType === "string" || Array.isArray(expectedType)) {
    const wanted = (Array.isArray(expectedType) ? expectedType : [expectedType]).filter(
      (entry): entry is string => typeof entry === "string",
    );
    const actual = typeOf(value);
    const matches = wanted.some((name) => name === actual || (name === "number" && actual === "integer"));
    if (wanted.length > 0 && !matches) failAt(`expected type ${wanted.join("|")}, got ${actual}`);
  }
  if (Object.hasOwn(schema, "const") && !jsonValueEqual(value, schema["const"])) {
    failAt(`expected const ${boundedEcho(JSON.stringify(schema["const"]))}`);
  }
  const enumValues = own("enum");
  if (Array.isArray(enumValues) && !enumValues.some((entry) => jsonValueEqual(entry, value))) {
    failAt("value is not in enum");
  }
  // #601: pattern syntax is validated whenever the keyword is present,
  // regardless of the value type; an invalid regex is a malformed schema
  // and fails the gate loudly instead of being silently ignored.
  const rawPattern = own("pattern");
  let patternRegex: RegExp | undefined;
  let patternText: string | undefined;
  if (rawPattern !== undefined) {
    if (typeof rawPattern !== "string") {
      failAt("pattern must be a string");
    } else {
      patternText = rawPattern;
      try {
        // #996: JSON Schema regexes are Unicode-aware (code points, not UTF-16 units).
        patternRegex = new RegExp(rawPattern, "u");
      } catch {
        failAt(`invalid pattern ${boundedEcho(rawPattern)}`);
      }
    }
  }
  if (typeof value === "number") {
    const minimum = own("minimum");
    const maximum = own("maximum");
    const exclusiveMinimum = own("exclusiveMinimum");
    const exclusiveMaximum = own("exclusiveMaximum");
    // Draft-07 boolean form: exclusiveMinimum:true tightens minimum.
    if (typeof minimum === "number") {
      if (exclusiveMinimum === true ? value <= minimum : value < minimum) {
        failAt(exclusiveMinimum === true ? `not above minimum ${minimum}` : `below minimum ${minimum}`);
      }
    }
    if (typeof maximum === "number") {
      if (exclusiveMaximum === true ? value >= maximum : value > maximum) {
        failAt(exclusiveMaximum === true ? `not below maximum ${maximum}` : `above maximum ${maximum}`);
      }
    }
    // Modern numeric form (#425).
    if (typeof exclusiveMinimum === "number") {
      if (value <= exclusiveMinimum) failAt(`not above exclusiveMinimum ${exclusiveMinimum}`);
    } else if (exclusiveMinimum !== undefined && typeof exclusiveMinimum !== "boolean") {
      failAt("exclusiveMinimum must be a number");
    }
    if (typeof exclusiveMaximum === "number") {
      if (value >= exclusiveMaximum) failAt(`not below exclusiveMaximum ${exclusiveMaximum}`);
    } else if (exclusiveMaximum !== undefined && typeof exclusiveMaximum !== "boolean") {
      failAt("exclusiveMaximum must be a number");
    }
    const multipleOf = own("multipleOf");
    if (multipleOf !== undefined) {
      if (typeof multipleOf !== "number" || !Number.isFinite(multipleOf) || multipleOf <= 0) {
        failAt("multipleOf must be a positive number");
      } else if (!isExactMultipleOf(value, multipleOf)) {
        failAt(`not a multiple of ${multipleOf}`);
      }
    }
  }
  if (typeof value === "string") {
    const minLength = own("minLength");
    const maxLength = own("maxLength");
    if (
      (typeof minLength === "number" && Number.isInteger(minLength) && minLength >= 0) ||
      (typeof maxLength === "number" && Number.isInteger(maxLength) && maxLength >= 0)
    ) {
      // #721: JSON Schema length counts Unicode code points, not UTF-16 code units.
      const codePointLength = Array.from(value).length;
      if (typeof minLength === "number" && Number.isInteger(minLength) && minLength >= 0 && codePointLength < minLength) {
        failAt(`shorter than minLength ${minLength}`);
      }
      if (typeof maxLength === "number" && Number.isInteger(maxLength) && maxLength >= 0 && codePointLength > maxLength) {
        failAt(`longer than maxLength ${maxLength}`);
      }
    }
    if (patternRegex !== undefined && patternText !== undefined && !patternRegex.test(value)) {
      failAt(`does not match pattern ${boundedEcho(patternText)}`);
    }
  }
  if (Array.isArray(value)) {
    const minItems = own("minItems");
    if (typeof minItems === "number" && value.length < minItems) failAt(`fewer than minItems ${minItems}`);
    const maxItems = own("maxItems");
    if (typeof maxItems === "number" && value.length > maxItems) failAt(`more than maxItems ${maxItems}`);
    // #425: prefixItems (2020-12) and tuple-form items (draft-07) pin the
    // leading positions; a record-form items then applies beyond the prefix.
    const rawPrefixItems = own("prefixItems");
    if (rawPrefixItems !== undefined && !Array.isArray(rawPrefixItems)) {
      failAt("prefixItems must be an array of schemas");
    }
    const rawItems = own("items");
    let prefixSchemas: readonly unknown[] | undefined;
    if (Array.isArray(rawPrefixItems)) prefixSchemas = rawPrefixItems;
    else if (Array.isArray(rawItems)) prefixSchemas = rawItems;
    const prefixLength = prefixSchemas?.length ?? 0;
    if (prefixSchemas !== undefined) {
      value.forEach((entry, index) => {
        const subSchema = prefixSchemas[index];
        if (subSchema !== undefined) {
          errors.push(...validateSubschema(entry, subSchema, `${path}[${index}]`, `items[${index}]`));
        }
      });
    }
    const itemsSchema = rawItems;
    if (!Array.isArray(itemsSchema) && itemsSchema !== undefined) {
      if (itemsSchema !== true && itemsSchema !== false && !isRecord(itemsSchema)) {
        failAt("items must be a schema or array of schemas");
      } else {
        value.forEach((entry, index) => {
          if (index >= prefixLength) {
            errors.push(...validateSubschema(entry, itemsSchema, `${path}[${index}]`, '"items"'));
          }
        });
      }
    }
    const additionalItems = own("additionalItems");
    if (prefixSchemas !== undefined && additionalItems !== undefined) {
      if (additionalItems !== true && additionalItems !== false && !isRecord(additionalItems)) {
        failAt("additionalItems must be a boolean or schema");
      } else if (additionalItems !== true) {
        const beyond = value.slice(prefixLength);
        beyond.forEach((entry, offset) => {
          errors.push(
            ...validateSubschema(entry, additionalItems, `${path}[${prefixLength + offset}]`, '"additionalItems"'),
          );
        });
      }
    }
    const containsSchema = own("contains");
    if (containsSchema !== undefined) {
      if (containsSchema !== true && containsSchema !== false && !isRecord(containsSchema)) {
        failAt('invalid "contains" schema');
      } else {
        const matches = value.filter(
          (entry) => validateSubschema(entry, containsSchema, path, '"contains"').length === 0,
        ).length;
        const rawMinContains = own("minContains");
        const minContains = typeof rawMinContains === "number" ? rawMinContains : 1;
        if (matches < minContains) failAt(`fewer than minContains ${minContains} items match "contains"`);
        const maxContains = own("maxContains");
        if (typeof maxContains === "number" && matches > maxContains) {
          failAt(`more than maxContains ${maxContains} items match "contains"`);
        }
      }
    }
    const uniqueItems = own("uniqueItems");
    if (uniqueItems !== undefined) {
      if (typeof uniqueItems !== "boolean") {
        failAt("uniqueItems must be a boolean");
      } else if (uniqueItems) {
        let duplicate: [number, number] | undefined;
        for (let left = 0; left < value.length && duplicate === undefined; left += 1) {
          for (let right = left + 1; right < value.length; right += 1) {
            if (jsonValueEqual(value[left], value[right])) {
              duplicate = [left, right];
              break;
            }
          }
        }
        if (duplicate !== undefined) {
          failAt(`duplicate items at indexes ${duplicate[0]} and ${duplicate[1]} (uniqueItems)`);
        }
      }
    }
  }
  if (isRecord(value)) {
    const required = own("required");
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !Object.hasOwn(value, key)) {
          failAt(`missing required property ${boundedEcho(key)}`);
        }
      }
    }
    const rawProperties = own("properties");
    let properties: Record<string, unknown> | undefined;
    if (rawProperties !== undefined) {
      if (!isRecord(rawProperties)) failAt("properties must be an object of schemas");
      else properties = rawProperties;
    }
    if (properties !== undefined) {
      for (const [key, subSchema] of Object.entries(properties)) {
        if (Object.hasOwn(value, key)) {
          errors.push(...validateSubschema(value[key], subSchema, `${path}.${key}`, `properties.${key}`));
        }
      }
    }
    // #425: property-count bounds.
    const propertyCount = Object.keys(value).length;
    const minProperties = own("minProperties");
    if (minProperties !== undefined) {
      if (typeof minProperties !== "number" || !Number.isInteger(minProperties) || minProperties < 0) {
        failAt("minProperties must be a non-negative integer");
      } else if (propertyCount < minProperties) {
        failAt(`fewer than minProperties ${minProperties}`);
      }
    }
    const maxProperties = own("maxProperties");
    if (maxProperties !== undefined) {
      if (typeof maxProperties !== "number" || !Number.isInteger(maxProperties) || maxProperties < 0) {
        failAt("maxProperties must be a non-negative integer");
      } else if (propertyCount > maxProperties) {
        failAt(`more than maxProperties ${maxProperties}`);
      }
    }
    const propertyNames = own("propertyNames");
    if (propertyNames !== undefined) {
      if (propertyNames !== true && propertyNames !== false && !isRecord(propertyNames)) {
        failAt("propertyNames must be a schema");
      } else {
        for (const key of Object.keys(value)) {
          if (validateSubschema(key, propertyNames, path, '"propertyNames"').length > 0) {
            failAt(`property name ${boundedEcho(key)} is invalid`);
          }
        }
      }
    }
    // #425: patternProperties — entries whose key matches a pattern are
    // validated by that subschema, and are not "additional" properties.
    const rawPatternProperties = own("patternProperties");
    let patternProperties: Record<string, unknown> | undefined;
    if (rawPatternProperties !== undefined) {
      if (!isRecord(rawPatternProperties)) failAt("patternProperties must be an object of schemas");
      else patternProperties = rawPatternProperties;
    }
    const patternMatchers: Array<{ pattern: string; regex: RegExp | null }> = [];
    if (patternProperties !== undefined) {
      for (const pattern of Object.keys(patternProperties)) {
        let regex: RegExp | null = null;
        try {
          regex = new RegExp(pattern, "u");
        } catch {
          failAt(`invalid patternProperties pattern ${boundedEcho(pattern)}`);
        }
        patternMatchers.push({ pattern, regex });
      }
      for (const [key, entry] of Object.entries(value)) {
        for (const { pattern, regex } of patternMatchers) {
          if (regex?.test(key)) {
            const subSchema = patternProperties[pattern];
            errors.push(
              ...validateSubschema(entry, subSchema, `${path}.${key}`, `patternProperties ${boundedEcho(pattern)}`),
            );
          }
        }
      }
    }
    const isAdditionalKey = (key: string): boolean =>
      (properties === undefined || !Object.hasOwn(properties, key)) &&
      !patternMatchers.some(({ regex }) => regex?.test(key));
    const additional = own("additionalProperties");
    if (additional !== undefined && additional !== true && additional !== false && !isRecord(additional)) {
      failAt("additionalProperties must be a boolean or schema");
    } else if (additional === false) {
      for (const key of Object.keys(value)) {
        if (isAdditionalKey(key)) {
          failAt(`additional property ${boundedEcho(key)} is not allowed`);
        }
      }
    } else if (isRecord(additional)) {
      for (const [key, entry] of Object.entries(value)) {
        if (isAdditionalKey(key)) {
          errors.push(...validateSubschema(entry, additional, `${path}.${key}`, "additionalProperties"));
        }
      }
    }
  }
  const allOf = own("allOf");
  if (Array.isArray(allOf)) {
    for (const subSchema of allOf) {
      errors.push(...validateSubschema(value, subSchema, path, "allOf"));
    }
  }
  const anyOf = own("anyOf");
  if (Array.isArray(anyOf) && anyOf.length > 0) {
    const anyValid = anyOf.some(
      (subSchema) => validateSubschema(value, subSchema, path, "anyOf").length === 0,
    );
    if (!anyValid) failAt("matches no anyOf schema");
  }
  const oneOf = own("oneOf");
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    const validCount = oneOf.filter(
      (subSchema) => validateSubschema(value, subSchema, path, "oneOf").length === 0,
    ).length;
    if (validCount !== 1) failAt(`matches ${validCount} oneOf schemas, expected exactly 1`);
  }
  // #425: `not` — the value must NOT validate against the subschema.
  const notSchema = own("not");
  if (notSchema !== undefined) {
    if (notSchema !== true && notSchema !== false && !isRecord(notSchema)) {
      failAt('invalid "not" schema');
    } else if (validateSubschema(value, notSchema, path, '"not"').length === 0) {
      failAt('matches schema in "not"');
    }
  }
  // #425: if/then/else — then applies when `if` matches, else when it does not.
  const ifSchema = own("if");
  if (ifSchema !== undefined) {
    if (ifSchema !== true && ifSchema !== false && !isRecord(ifSchema)) {
      failAt('invalid "if" schema');
    } else {
      const matches = validateSubschema(value, ifSchema, path, '"if"').length === 0;
      const branch = matches ? own("then") : own("else");
      if (branch !== undefined) {
        errors.push(...validateSubschema(value, branch, path, matches ? '"then"' : '"else"'));
      }
    }
  }
  return errors;
}

/** Parse a script-supplied schema (object or JSON string); undefined = none. */
function parseWorkflowSchema(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let schema: Record<string, unknown>;
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new WorkflowError("agent schema string is not valid JSON");
    }
    if (!isRecord(parsed)) throw new WorkflowError("agent schema must be a JSON Schema object");
    if (findNonFiniteJsonNumber(parsed) !== null) {
      throw new WorkflowError("agent schema contains a non-finite number");
    }
    schema = parsed;
  } else {
    if (!isRecord(raw)) throw new WorkflowError("agent schema must be a JSON Schema object or JSON string");
    schema = raw;
  }
  // #993: static keyword-shape validation runs BEFORE any host side effect
  // (session.create/prompt/wait/context), matching the schema-less #346 gate.
  const shapeErrors = validateJsonSchemaShape(schema, "$");
  if (shapeErrors.length > 0) {
    throw new WorkflowError(`agent schema invalid: ${shapeErrors.slice(0, 3).join("; ")}`);
  }
  return schema;
}

/**
 * Token snapshot extraction from a `session.get().tokens` record
 * (documented rule, cache excluded per GT §8 live-stream semantics):
 * primary — when any of input/output/reasoning (or the `*_tokens`
 * spellings) is numeric, total = their sum and cache fields never add;
 * fallback — a numeric `total`/`total_tokens` minus numeric cache
 * read/write fields when present (clamped at 0), on the assumption an
 * additive total includes cache. A bare numeric tokens value is the total.
 */
function tokenSnapshotOf(rawTokens: unknown): TokenSnapshot {
  const numeric = (...keys: string[]): number | undefined => {
    if (!isRecord(rawTokens)) return undefined;
    for (const key of keys) {
      const value = safeGet(rawTokens, key);
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return undefined;
  };
  if (typeof rawTokens === "number" && Number.isFinite(rawTokens)) {
    return { input: 0, output: 0, reasoning: 0, total: rawTokens };
  }
  const input = numeric("input", "input_tokens") ?? 0;
  const output = numeric("output", "output_tokens") ?? 0;
  const reasoning = numeric("reasoning", "reasoning_tokens") ?? 0;
  const hasBreakdown =
    numeric("input", "input_tokens") !== undefined ||
    numeric("output", "output_tokens") !== undefined ||
    numeric("reasoning", "reasoning_tokens") !== undefined;
  if (hasBreakdown) {
    return { input, output, reasoning, total: input + output + reasoning };
  }
  const totalField = numeric("total", "total_tokens");
  if (totalField !== undefined) {
    const cacheObj = isRecord(rawTokens) ? safeGet(rawTokens, "cache") : undefined;
    let cacheRead = 0;
    let cacheWrite = 0;
    if (isRecord(cacheObj)) {
      const read = safeGet(cacheObj, "read");
      const write = safeGet(cacheObj, "write");
      if (typeof read === "number" && Number.isFinite(read)) cacheRead = read;
      if (typeof write === "number" && Number.isFinite(write)) cacheWrite = write;
    }
    cacheRead += numeric("cache_read", "cache_read_tokens") ?? 0;
    cacheWrite += numeric("cache_write", "cache_write_tokens") ?? 0;
    return { input: 0, output: 0, reasoning: 0, total: Math.max(0, totalField - cacheRead - cacheWrite) };
  }
  return { input: 0, output: 0, reasoning: 0, total: 0 };
}

/** Host session fn or a loud script-visible WorkflowError when absent. */
function wfSessionFn(rt: WorkflowRuntime, name: string, onLateResolve?: HostLateResolve): HostFn {
  const fn = hostFn(rt.hostCtx, "session", name, undefined, onLateResolve);
  if (fn === undefined) {
    throw new WorkflowError(`host session API unavailable: ctx.session.${name} is not a function`);
  }
  return fn;
}

/** Best-effort interrupt + wait for sessions (failures go to the workflow log). */
async function interruptSessionsBestEffort(
  rt: WorkflowRuntime,
  record: WorkflowRecord,
  sessionIDs: Iterable<string>,
): Promise<void> {
  const interruptFn = hostFn(rt.hostCtx, "session", "interrupt");
  // #333/#340: cleanup waits use the short kill deadline, never the 600s agent-turn bound.
  const waitFn = hostKillWaitFn(rt.hostCtx);
  const ids = [...sessionIDs];
  // #1264: fan out per session so N hung host calls cost one bound, not N x bound.
  const failures = await Promise.all(
    ids.map(async (sessionID) => {
      const details: string[] = [];
      if (interruptFn !== undefined) {
        try {
          await interruptFn({ sessionID });
        } catch (error) {
          details.push(`cleanup interrupt ${sessionID} failed: ${detailText(error)}`);
        }
      }
      if (waitFn !== undefined) {
        try {
          await waitFn({ sessionID });
        } catch (error) {
          details.push(`cleanup wait ${sessionID} failed: ${detailText(error)}`);
        }
      }
      return details;
    }),
  );
  for (const details of failures) {
    for (const message of details) reportWorkflowFailure(rt.hostCtx, record, message);
  }
}

async function interruptInFlight(rt: WorkflowRuntime, record: WorkflowRecord): Promise<void> {
  await interruptSessionsBestEffort(rt, record, [...record.inFlight]);
}

/**
 * Refuse new workflow work once cancellation was requested (#333), the
 * workflow settled (#556/#961), or a parallel sibling failed (#1047).
 */
function assertNotCancelled(record: WorkflowRecord): void {
  if (record.cancelled) throw new WorkflowError("workflow cancelled");
  if (record.settled) throw new WorkflowError("workflow settled");
  if (parallelScopeCancelled()) {
    throw new WorkflowError("workflow parallel item cancelled after sibling failure");
  }
}

/**
 * #554 reuse ownership: opts.sessionID may name only the caller's own
 * session, a session created by this workflow chain (createdSessions on
 * record/ancestors), or a member-bound session of the workflow's own run
 * (runId/runDir registry via core memberBySession). No runId/runDir means
 * bound-member lookup is unavailable and not allowed. Registry read errors
 * fail closed visibly.
 */
function assertReusableSessionOwned(record: WorkflowRecord, rt: WorkflowRuntime, sessionID: string): void {
  if (rt.callerSessionID !== null && sessionID === rt.callerSessionID) return;
  for (const owner of workflowChain(record)) {
    if (owner.createdSessions.has(sessionID)) return;
  }
  let runDir = rt.runDir;
  if (runDir === undefined && rt.runId !== undefined) {
    try {
      runDir = wfRunDir(rt);
    } catch (error) {
      throw new WorkflowError(
        `agent opts.sessionID ${boundedEcho(sessionID)} cannot resolve workflow run registry: ${detailText(error)}`,
      );
    }
  }
  if (runDir !== undefined) {
    let bound: MemberRecord | null;
    try {
      bound = memberBySession(runDir, sessionID);
    } catch (error) {
      throw new WorkflowError(
        `agent opts.sessionID ${boundedEcho(sessionID)} bound-member registry lookup failed: ${detailText(error)}`,
      );
    }
    if (bound !== null) return;
  }
  throw new WorkflowError(
    `agent opts.sessionID ${boundedEcho(sessionID)} is not owned by this workflow: it is neither the caller session nor a workflow-created session nor a member-bound session of the workflow run`,
  );
}

/**
 * #737: race a pending workflow primitive (e.g. `call_tool` parked in
 * `board_wait`) against record cancellation and the active budget-scope
 * deadline, mirroring sleepWorkflow (#555). Cancellation rejects promptly so
 * the run's finally-cleanup removes tracked sessions without waiting out the
 * nested tool's own timeout; listeners are always removed on settle.
 */
function makeSettledFinisher(cleanup: () => void): {
  finish: (settle: () => void) => void;
  isSettled: () => boolean;
} {
  let settled = false;
  return {
    finish: (settle: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    },
    isSettled: (): boolean => settled,
  };
}

function makeWorkflowCancelHandlers(
  finish: (settle: () => void) => void,
  reject: (reason: unknown) => void,
): { onRecordCancel: () => void; onScopeCancel: () => void; onParallelCancel: () => void } {
  return {
    onRecordCancel: (): void => {
      finish(() => reject(new WorkflowError("workflow cancelled")));
    },
    onScopeCancel: (): void => {
      finish(() =>
        reject(
          new BudgetExceeded(
            "workflow budget exceeded: max_seconds deadline passed in this with_budget scope (scope cancelled)",
          ),
        ),
      );
    },
    onParallelCancel: (): void => {
      finish(() => reject(new WorkflowError("workflow parallel item cancelled after sibling failure")));
    },
  };
}

function raceWorkflowCancellation<T>(record: WorkflowRecord, operation: () => Promise<T> | T): Promise<T> {
  assertBudgetScopeActive();
  assertNotCancelled(record);
  const scope = workflowBudgetScope.getStore();
  const parallelScope = workflowParallelScope.getStore();
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      record.cancelWaiters.delete(onRecordCancel);
      if (scope !== undefined) scope.waiters.delete(onScopeCancel);
      if (parallelScope !== undefined) parallelScope.waiters.delete(onParallelCancel);
    };
    const { finish } = makeSettledFinisher(cleanup);
    const { onRecordCancel, onScopeCancel, onParallelCancel } = makeWorkflowCancelHandlers(
      finish,
      reject,
    );
    record.cancelWaiters.add(onRecordCancel);
    if (scope !== undefined) scope.waiters.add(onScopeCancel);
    if (parallelScope !== undefined) parallelScope.waiters.add(onParallelCancel);
    Promise.resolve()
      .then(operation)
      .then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
  });
}

/**
 * Cancel a running workflow (#333): flag first (primitives refuse new
 * work, sleepers wake, settle keeps `cancelled` instead of completed/failed),
 * then interrupt in-flight and workflow-created sessions so waits settle and
 * tracked children are promptly interrupted; the run's own finally-cleanup
 * removes sessions and reaps ephemeral workspaces. Cancellation cascades to
 * nested workflow children (#553). Returns false when the record had
 * already settled.
 */
async function cancelWorkflowRecord(rt: WorkflowRuntime, record: WorkflowRecord): Promise<boolean> {
  if (record.status !== "running") return false;
  markWorkflowCancelled(record);
  // #553: cascade cancellation to nested workflow children and interrupt
  // their in-flight/created sessions alongside this record's own.
  const descendants = workflowDescendants(record);
  for (const child of descendants) markWorkflowCancelled(child);
  const sessions = new Set<string>();
  for (const candidate of [record, ...descendants]) {
    for (const sessionID of candidate.inFlight) sessions.add(sessionID);
    for (const sessionID of candidate.createdSessions) if (!candidate.removedSessions.has(sessionID)) sessions.add(sessionID);
  }
  // Interrupt-only (no follow-up wait): the in-flight agent's own wait
  // settles from the interrupt on the host, and the run's finally-cleanup
  // removes the sessions. Awaiting a second wait here could re-pend on
  // the just-ended turn and stall the cancel call itself.
  const interruptFn = hostFn(rt.hostCtx, "session", "interrupt");
  if (interruptFn !== undefined) {
    // #1264: dispatch all interrupts concurrently so a hung host
    // session.interrupt costs one host-call bound, not N x bound.
    const failures = await Promise.all(
      [...sessions].map(async (sessionID) => {
        try {
          await interruptFn({ sessionID });
          return null;
        } catch (error) {
          return `cancel interrupt ${sessionID} failed: ${detailText(error)}`;
        }
      }),
    );
    for (const failure of failures) {
      if (failure !== null) reportWorkflowFailure(rt.hostCtx, record, failure);
    }
  }
  return true;
}

/** True when a non-running record still has cleanup work to retry (#559). */
function workflowHasPendingCleanup(record: WorkflowRecord): boolean {
  if (record.pendingSessionRemovals.size > 0) return true;
  if (record.pendingEphemeralReaps.size > 0) return true;
  if (record.pendingSwarmReaps.size > 0) return true;
  if (!record.cleanupInitialized) {
    return (
      [...record.createdSessions].some((id) => !record.removedSessions.has(id)) ||
      record.ephemeralMembers.length > 0 ||
      record.swarmMembers.length > 0
    );
  }
  return false;
}

/**
 * Plugin unload (#333/#559): cancel every still-running workflow (wake
 * sleepers synchronously, interrupt sessions, pending creates cleaned on
 * resolution), schedule retry cleanup for settled records with pending
 * session/workspace/member work, then clear ALL process-local state so
 * nothing leaks for the process life. Persisted depth provenance stays on
 * disk (#557). Bound *swarm* member sessions are registry-backed
 * (members.json) and survive a reload by design; ephemeral workflow members
 * are reaped via cleanupWorkflow. Cleanup is fire-and-forget async because
 * the host cleanup signature is synchronous (`(): string[]`); async errors
 * are logged loudly, never swallowed.
 */
function cancelWorkflowsForUnload(setupState: PluginSetupState): number {
  let cancelled = 0;
  for (const record of setupState.workflowRecords.values()) {
    const rt = record.runtime;
    if (record.status === "running" && rt !== undefined) {
      cancelled += 1;
      setupState.workflowRetiringRecords.add(record);
      void cancelWorkflowRecord(rt, record)
        .then(() => record.promise)
        .catch((error: unknown) => {
          const message = `unload cancel failed for workflow ${record.workflowId}: ${detailText(error)}`;
          appendWorkflowLog(record, message);
          loudSignal(rt.hostCtx, "warn", `[teamwork] WARN: ${message}`);
        })
        .finally(() => {
          setupState.workflowRetiringRecords.delete(record);
        });
      continue;
    }
    if (rt !== undefined && workflowHasPendingCleanup(record)) {
      setupState.workflowRetiringRecords.add(record);
      void cleanupWorkflow(rt, record)
        .catch((error: unknown) => {
          const message = `unload cleanup retry failed for workflow ${record.workflowId}: ${detailText(error)}`;
          appendWorkflowLog(record, message);
          loudSignal(rt.hostCtx, "warn", `[teamwork] WARN: ${message}`);
        })
        .finally(() => {
          setupState.workflowRetiringRecords.delete(record);
        });
    }
  }
  for (const controller of setupState.workflowWaitControllers) controller.abort();
  setupState.workflowWaitControllers.clear();
  for (const projectDir of new Set([...setupState.workflowRecords.values()].flatMap((record) => {
    const dirs: string[] = [];
    if (record.runtime !== undefined) dirs.push(record.runtime.setupLocationDir);
    return dirs;
  }))) {
    const activeIDs = new Set<string>();
    for (const record of setupState.workflowRecords.values()) {
      if (record.runtime?.setupLocationDir !== projectDir) continue;
      for (const id of record.sessions) activeIDs.add(id);
      for (const id of record.createdSessions) activeIDs.add(id);
      for (const id of record.inFlight) activeIDs.add(id);
      for (const id of record.pendingSessionRemovals) activeIDs.add(id);
    }
    for (const id of setupState.workflowSessionDepths.keys()) activeIDs.add(id);
    const pendingIDs = new Set<string>();
    for (const record of setupState.workflowRecords.values()) {
      if (record.runtime?.setupLocationDir !== projectDir) continue;
      for (const id of record.pendingSessionRemovals) pendingIDs.add(id);
    }
    for (const id of activeIDs) {
      if (!pendingIDs.has(id)) setWorkflowDepthActiveBestEffort(projectDir, id, false);
    }
  }
  setupState.workflowRecords.clear();
  setupState.boundMemberSessionIDs.clear();
  setupState.workflowSessionDepths.clear();
  setupState.monitorRunStates.clear();
  setupState.completedSwarmAddKeys.clear();
  setupState.allWakeBreakerStates.clear();
  return cancelled;
}

/**
 * Workflow settle cleanup (§3.4b, #341/#554/#559): interrupt anything still
 * in flight, remove only workflow-CREATED sessions best-effort (reused
 * caller/bound sessions stay alive and bound), then reap pending ephemeral
 * share/branch workspaces and swarm members. Durable pending sets are
 * initialized once from created/member lists and items are cleared only on
 * success; failures stay pending with a bounded log line so a retry
 * (workflow_status cancel:true or unload sweep) can retry without re-doing
 * completed items or touching reused sessions. Explicit-path and inherit
 * workspaces are never touched; created paths stay in result payload history.
 */
async function cleanupWorkflow(rt: WorkflowRuntime, record: WorkflowRecord): Promise<void> {
  const existing = record.cleanupInProgress;
  if (existing !== undefined) {
    await existing;
    return;
  }
  let started: Promise<void> | undefined;
  started = cleanupWorkflowInner(rt, record).finally(() => {
    if (record.cleanupInProgress === started) delete record.cleanupInProgress;
  });
  record.cleanupInProgress = started;
  await started;
}

async function cleanupWorkflowInner(rt: WorkflowRuntime, record: WorkflowRecord): Promise<void> {
  if (!record.cleanupInitialized) {
    record.cleanupInitialized = true;
    for (const sessionID of record.createdSessions) if (!record.removedSessions.has(sessionID)) record.pendingSessionRemovals.add(sessionID);
    for (const memberName of record.ephemeralMembers) record.pendingEphemeralReaps.add(memberName);
    for (const member of record.swarmMembers) {
      record.pendingSwarmReaps.set(`${member.runDir}\u0000${member.name}`, {
        runDir: member.runDir,
        name: member.name,
      });
    }
  }
  // #553: cancel any still-running nested workflow children first so they
  // cannot create more sessions after the outer settle.
  for (const child of workflowDescendants(record)) {
    if (child.status !== "running" || child.runtime === undefined) continue;
    try {
      await cancelWorkflowRecord(child.runtime, child);
    } catch (error) {
      reportWorkflowFailure(rt.hostCtx, record, `cleanup cancel nested ${child.workflowId} failed: ${detailText(error)}`);
    }
  }
  await interruptInFlight(rt, record);
  if (record.pendingSessionRemovals.size > 0) {
    const removeFn = hostFn(rt.hostCtx, "session", "remove");
    if (removeFn === undefined) {
      reportWorkflowFailure(rt.hostCtx, record, "cleanup remove failed: host session.remove unavailable");
    } else {
      const ids = [...record.pendingSessionRemovals];
      // #1264: issue removals concurrently so a hung session.remove costs
      // one host-call bound rather than one per tracked session.
      const outcomes = await Promise.all(
        ids.map(async (sessionID) => {
          if (record.removedSessions.has(sessionID)) {
            return { sessionID, kind: "already-removed" as const };
          }
          const outcome = await removeWorkflowSessionOnce(rt, removeFn, sessionID);
          if (outcome.ok) { markWorkflowSessionRemoved(rt, record, sessionID); return { sessionID, kind: "removed" as const }; }
          return { sessionID, kind: "failed" as const, reason: outcome.reason };
        }),
      );
      for (const outcome of outcomes) {
        if (outcome.kind === "already-removed") {
          record.pendingSessionRemovals.delete(outcome.sessionID);
        } else if (outcome.kind === "removed") {
          // confirmed removals were published in the per-session success path.
          setWorkflowDepthActiveBestEffort(rt.setupLocationDir, outcome.sessionID, false);
        } else {
          reportWorkflowFailure(rt.hostCtx, record, `cleanup remove ${outcome.sessionID} failed: ${outcome.reason}`);
        }
      }
    }
  }
  if (record.pendingEphemeralReaps.size > 0) {
    let runDir: string | undefined;
    try {
      runDir = wfRunDir(rt);
    } catch (error) {
      reportWorkflowFailure(rt.hostCtx, record, `cleanup ephemeral reaping skipped: ${detailText(error)}`);
    }
    if (runDir !== undefined) {
      for (const memberName of [...record.pendingEphemeralReaps]) {
        try {
          const before = getMember(runDir, memberName);
          if (before.workspace.path !== undefined) removeMemberWorkspace(runDir, memberName);
          const marked = markMemberKilled(runDir, memberName);
          const sid = marked.sessionID ?? before.sessionID;
          if (sid !== null) {
            rt.setupState.boundMemberSessionIDs.delete(sid);
            rt.setupState.workflowSessionDepths.delete(sid);
            if (!record.pendingSessionRemovals.has(sid)) {
              setWorkflowDepthActiveBestEffort(rt.setupLocationDir, sid, false);
            }
          }
          record.pendingEphemeralReaps.delete(memberName);
        } catch (error) {
          reportWorkflowFailure(rt.hostCtx, record, `cleanup reap ephemeral ${memberName} failed: ${detailText(error)}`);
        }
      }
    }
  }
  if (record.pendingSwarmReaps.size > 0) {
    for (const [key, member] of [...record.pendingSwarmReaps.entries()]) {
      try {
        const before = getMember(member.runDir, member.name);
        if (before.workspace.mode !== "inherit" && before.workspace.path !== undefined) {
          removeMemberWorkspace(member.runDir, member.name);
        }
        const marked = markMemberKilled(member.runDir, member.name);
        const sid = marked.sessionID ?? before.sessionID;
        if (sid !== null) {
          unregisterBoundSessionID(rt.setupState, sid);
          rt.setupState.workflowSessionDepths.delete(sid);
          if (!record.pendingSessionRemovals.has(sid)) {
            setWorkflowDepthActiveBestEffort(rt.setupLocationDir, sid, false);
          }
        }
        record.pendingSwarmReaps.delete(key);
      } catch (error) {
        reportWorkflowFailure(rt.hostCtx, record, `cleanup reap swarm member ${member.name} failed: ${detailText(error)}`);
      }
    }
  }
}

type WorkflowSlotAvailability = { allowed: true } | { allowed: false; breach: string };

/**
 * Synchronous creation-cap probe (#408/#553/#1125/#1126): active with_budget
 * scopes enforce their own scope-local max_agents caps; every record from
 * `record` up through ancestors enforces the default per-call cap when it has
 * no active max_agents scope. A nested workflow/swarm_add therefore charges
 * the outer call's scope without pre-scope work consuming it.
 */
function workflowSlotAvailability(record: WorkflowRecord): WorkflowSlotAvailability {
  const scopes = activeBudgetScopes();
  for (const scope of scopes) {
    if (scope.maxAgents === undefined) continue;
    const counted = scope.created + scope.reserved;
    if (counted >= scope.maxAgents) {
      return {
        allowed: false,
        breach: `max_agents=${scope.maxAgents} reached (${scope.created} created)`,
      };
    }
  }
  for (const owner of workflowChain(record)) {
    const ownerHasScopeCap = scopes.some((scope) => scope.owner === owner && scope.maxAgents !== undefined);
    if (ownerHasScopeCap) continue;
    if (owner.createdSessions.size + owner.reservedSessions >= DEFAULT_WORKFLOW_MAX_AGENTS) {
      return { allowed: false, breach: "default" };
    }
  }
  return { allowed: true };
}

/** True when a slot can be reserved synchronously (no await between check/increment). */
function hasAgentSlot(record: WorkflowRecord): boolean {
  return workflowSlotAvailability(record).allowed;
}

interface WorkflowSlotReservation {
  chain: WorkflowRecord[];
  scopes: BudgetScopeState[];
  released: boolean;
}

/**
 * Atomically check and reserve one creation slot across the workflow chain
 * and every active budget scope (#553/#1125/#1126): all ancestors'
 * reservedSessions and active scopes' reserved counts increment
 * synchronously, so concurrent parallel calls across nested workflows/swarm_add
 * cannot both pass the last slot. Release on failure; commit converts the
 * reservation into a tracked created session on every ancestor and charges
 * the active scopes' scope-local created count.
 */
function reserveAgentSlot(record: WorkflowRecord): WorkflowSlotReservation | null {
  if (!hasAgentSlot(record)) return null;
  const chain = workflowChain(record);
  const scopes = activeBudgetScopes();
  for (const owner of chain) owner.reservedSessions += 1;
  for (const scope of scopes) scope.reserved += 1;
  return { chain, scopes, released: false };
}

function releaseAgentSlot(reservation: WorkflowSlotReservation): void {
  if (reservation.released) return;
  reservation.released = true;
  for (const owner of reservation.chain) {
    owner.reservedSessions = Math.max(0, owner.reservedSessions - 1);
  }
  for (const scope of reservation.scopes) {
    scope.reserved = Math.max(0, scope.reserved - 1);
  }
}

function commitAgentSlot(reservation: WorkflowSlotReservation, sessionID: string): void {
  if (reservation.released) return;
  reservation.released = true;
  for (const owner of reservation.chain) {
    owner.reservedSessions = Math.max(0, owner.reservedSessions - 1);
    owner.sessions.add(sessionID);
    owner.createdSessions.add(sessionID);
  }
  for (const scope of reservation.scopes) {
    scope.reserved = Math.max(0, scope.reserved - 1);
    scope.created += 1;
  }
}

/** Resolve a loaded run dir for the workflow (cached; loud WorkflowError). */
function wfRunDir(rt: WorkflowRuntime): string {
  if (rt.runDir !== undefined) return rt.runDir;
  if (rt.runId === undefined) throw new WorkflowError("workflow runId is required for this operation");
  try {
    rt.runDir = runDirFor(rt.hostCtx, rt.runId);
  } catch (error) {
    throw new WorkflowError(`workflow run ${boundedEcho(rt.runId)} is unresolvable: ${detailText(error)}`);
  }
  return rt.runDir;
}

/**
 * Defensive model-ref extraction across proven host shapes: a ref object
 * `{id,providerID,variant?}` (create/context), `{modelID,providerID}`, or
 * a `"provider/model/path"` string (caller `get().model` on the live host
 * — split at the first slash). Returns null when nothing usable is found.
 */
function extractModelRef(raw: unknown): MemberModelRef | null {
  // #412: host-derived refs are unresolvable (null) when any part carries
  // control characters — they must never flow into the registry, a host
  // session.create, or single-line status rendering.
  const fromString = (value: string): MemberModelRef | null => {
    const slash = value.indexOf("/");
    if (slash <= 0 || slash === value.length - 1) return null;
    const providerID = value.slice(0, slash);
    const id = value.slice(slash + 1);
    return providerID.trim() !== "" && id.trim() !== "" && !hasControlChars(providerID) && !hasControlChars(id)
      ? { id, providerID }
      : null;
  };
  if (typeof raw === "string" && raw.trim() !== "") return fromString(raw.trim());
  if (!isRecord(raw)) return null;
  const idValue = safeGet(raw, "id") ?? safeGet(raw, "modelID");
  const providerValue = safeGet(raw, "providerID");
  const id = typeof idValue === "string" && idValue.trim() !== "" ? idValue : undefined;
  const providerID = typeof providerValue === "string" && providerValue.trim() !== "" ? providerValue : undefined;
  if (id !== undefined && providerID !== undefined) {
    if (hasControlChars(id) || hasControlChars(providerID)) return null;
    const variant = safeGet(raw, "variant");
    const ref: MemberModelRef =
      typeof variant === "string" && variant.trim() !== "" && !hasControlChars(variant)
        ? { id, providerID, variant }
        : { id, providerID };
    return ref;
  }
  if (id !== undefined && providerID === undefined) return fromString(id);
  return null;
}

/**
 * Tier resolution (§3.4b/R6): undefined/`"inherit"` = caller session's
 * model via `session.get` (loud failure when unavailable); a tier string resolves through the run's operator-declared `workflowTiers` map
 * (missing tier/runId = loud WorkflowError naming tier + remedy); a ref
 * object passes through validation. No tier id is ever hardcoded (GT §5).
 */
async function resolveTier(rt: WorkflowRuntime, model: unknown): Promise<MemberModelRef> {
  if (model === undefined || model === "inherit") {
    if (rt.callerSessionID === null) {
      throw new WorkflowError(
        'agent model "inherit" cannot resolve: no caller sessionID (run workflow_run from a real session or pass a model ref/tier)',
      );
    }
    const getFn = wfSessionFn(rt, "get");
    let raw: unknown;
    try {
      raw = await getFn({ sessionID: rt.callerSessionID });
    } catch (error) {
      throw new WorkflowError(`agent model "inherit" failed: caller session.get failed: ${detailText(error)}`);
    }
    const callerModel = isRecord(raw) ? safeGet(raw, "model") : undefined;
    const fromGet = extractModelRef(callerModel);
    if (fromGet !== null) return fromGet;
    // Live-host fallback (R1 probe, 2026-12-22): the caller session's
    // `get().model` arrived as a provider/model string, not a ref object.
    // Assistant messages in `context()` carry the proven {id,providerID}
    // ref (§Q6) — scan newest-first for a usable one before failing loud.
    const contextFn = hostFn(rt.hostCtx, "session", "context");
    if (contextFn !== undefined) {
      let rawContext: unknown;
      try {
        rawContext = await contextFn({ sessionID: rt.callerSessionID });
      } catch {
        rawContext = undefined;
      }
      if (Array.isArray(rawContext)) {
        for (let index = rawContext.length - 1; index >= 0; index -= 1) {
          const message = rawContext[index];
          if (!isRecord(message)) continue;
          const ref = extractModelRef(safeGet(message, "model"));
          if (ref !== null) return ref;
        }
      }
    }
    throw new WorkflowError(
      'agent model "inherit" failed: caller session model is not a usable {id,providerID} ref (get().model unusable and no context assistant model found)',
    );
  }
  if (typeof model === "string") {
    if (hasControlChars(model)) throw new WorkflowError(`agent model tier ${boundedEcho(model)} must not contain control characters`);
    if (rt.runId === undefined) {
      throw new WorkflowError(
        `agent model tier ${boundedEcho(model)} requires runId on workflow_run (tiers resolve from the run's workflowTiers map); remedy: pass runId, declare workflowTiers.${model} in run.json (Tier 3E surface), or pass a model ref object`,
      );
    }
    let tiers: Record<string, MemberModelRef> | undefined;
    try {
      tiers = loadRun(wfRunDir(rt)).workflowTiers;
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError(`agent model tier ${boundedEcho(model)} failed loading run tiers: ${detailText(error)}`);
    }
    // #619: own-property lookup only — prototype members (`constructor`,
    // `toString`, `__proto__`) are undeclared tiers and must fail loudly.
    const ref = tiers !== undefined && Object.hasOwn(tiers, model) ? tiers[model] : undefined;
    if (ref === undefined) {
      throw new WorkflowError(
        `agent model tier ${boundedEcho(model)} is not declared in workflowTiers for run ${boundedEcho(rt.runId)}; remedy: declare workflowTiers.${model} in run.json (Tier 3E surface) or pass a model ref object {id,providerID}`,
      );
    }
    return { ...ref };
  }
  if (isRecord(model)) {
    try {
      return validateModelRef(model, "model");
    } catch (error) {
      throw new WorkflowError(`agent model ref is invalid: ${detailText(error)}`);
    }
  }
  throw new WorkflowError("agent model must be a tier string, \"inherit\", or a model ref object {id,providerID}");
}

/** Assistant test for context messages: role/type when present, else defensive candidate. */
function isAssistantMessage(message: unknown): boolean {
  if (typeof message === "string") return true;
  if (!isRecord(message)) return false;
  const role = safeGet(message, "role");
  if (typeof role === "string") return role.toLowerCase() === "assistant";
  const type = safeGet(message, "type");
  if (typeof type === "string" && type.trim() !== "") {
    const lowered = type.toLowerCase();
    return lowered === "assistant" || lowered === "message";
  }
  return true;
}

/** User message test for current-turn extraction (#723). */
function isUserMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const role = safeGet(message, "role");
  if (typeof role === "string") return role.toLowerCase() === "user";
  const type = safeGet(message, "type");
  if (typeof type === "string") {
    const lowered = type.toLowerCase();
    return lowered === "user" || lowered.startsWith("user_");
  }
  return false;
}

/**
 * Current-turn assistant text in a `context()` messages array (#723): scans
 * backward only to the most recent user message, returning the first
 * assistant message's text even when empty (never a stale earlier turn in a
 * reused session); non-assistant/non-user records are skipped defensively.
 */
function extractLastAssistantText(rawContext: unknown): string {
  if (!Array.isArray(rawContext)) return "";
  for (let index = rawContext.length - 1; index >= 0; index -= 1) {
    const message = rawContext[index];
    if (isUserMessage(message)) return "";
    if (!isAssistantMessage(message)) continue;
    return contextMessageText(message);
  }
  return "";
}

interface AgentOpts {
  role?: string;
  typeName?: string;
  workspace?: string;
  model?: unknown;
  sessionID?: string;
}

function parseAgentOpts(raw: unknown): AgentOpts {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new WorkflowError("agent opts must be an object");
  for (const key of Object.keys(raw)) {
    if (!["role", "type_name", "workspace", "model", "sessionID"].includes(key)) {
      throw new WorkflowError(`agent opts: unknown field ${boundedEcho(key)} (allowed: role, type_name, workspace, model, sessionID)`);
    }
  }
  const out: AgentOpts = {};
  const stringField = (key: string): string | undefined => {
    if (!Object.hasOwn(raw, key)) return undefined;
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") {
      throw new WorkflowError(`agent opts.${key} must be a non-empty string`);
    }
    return value;
  };
  const role = stringField("role");
  if (role !== undefined) out.role = role;
  const typeName = stringField("type_name");
  if (typeName !== undefined) out.typeName = typeName;
  const workspace = stringField("workspace");
  if (workspace !== undefined) out.workspace = workspace;
  const sessionID = stringField("sessionID");
  if (sessionID !== undefined) out.sessionID = sessionID.trim();
  if (Object.hasOwn(raw, "model") && raw["model"] !== undefined) out.model = raw["model"];
  return out;
}

// #1147 standing-role spawn authorization: exact role/shard types require coordinator authority.
function isStandingRoleAgentType(agentType: string): boolean { const lowered = agentType.trim().toLowerCase(); return STANDING_ROLE_AGENTS.has(lowered) || /^(coordinator|monitor|verifier|narrator)-\d+$/.test(lowered); }
function workflowCallerIsCoordinator(rt: WorkflowRuntime): boolean {
  if (isCoordinatorAgent(rt.callCtx)) {
    return true;
  }
  if (rt.callerSessionID === null) {
    return false;
  }
  try {
    const bound =
      rt.runDir !== undefined
        ? effectiveBoundMember(rt.setupState, rt.runDir, rt.callCtx, resolveCwd(rt.hostCtx))
        : boundMemberInAnyRun(resolveCwd(rt.hostCtx), rt.callerSessionID);
    return bound !== null && bound.name === "coordinator";
  } catch (error) {
    throw new WorkflowError(`standing-role caller binding lookup failed: ${detailText(error)}`);
  }
}
/** Normalize a host `tool.call`/registry result to plain text (defensive). */
function toolResultText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (isRecord(raw)) {
    const content = safeGet(raw, "content");
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (typeof part === "string") parts.push(part);
        else if (isRecord(part)) {
          const text = safeGet(part, "text");
          if (typeof text === "string") parts.push(text);
        }
      }
      if (parts.length > 0) return parts.join("\n");
    }
    const output = safeGet(raw, "output");
    if (typeof output === "string") return output;
    if (output !== undefined) {
      try {
        return JSON.stringify(output) ?? "";
      } catch {
        return boundedEcho(output);
      }
    }
  }
  if (raw === undefined || raw === null) return "";
  try {
    return JSON.stringify(raw) ?? "";
  } catch {
    return boundedEcho(raw);
  }
}

/**
 * Build the per-workflow script primitives. `agent()` runs immediately
 * and returns a promise (the JS form of agy's lazy awaitable; multi-turn
 * reuse is via `opts.sessionID`). `parallel` = Promise.all with sibling
 * interrupt on first failure. `pipeline` follows the run-workflow SKILL
 * quote "`pipeline(items, fn)` Promise that calls and awaits `fn(item)`
 * one item at a time; results are in item order" — items are processed
 * strictly sequentially, and multiple stage functions chain per item
 * (each stage receives the previous stage's value and the item index).
 */
function createWorkflowPrimitives(rt: WorkflowRuntime, record: WorkflowRecord) {
  const wfLog = (...args: unknown[]): void => {
    const text = args
      .map((arg) => (typeof arg === "string" ? arg : boundedEcho(toolResultText(arg))))
      .join(" ");
    record.logs.push(boundedEcho(text));
    while (record.logs.length > WORKFLOW_MAX_LOGS) record.logs.shift();
  };

  const wfPhase = (name: unknown): void => {
    if (typeof name !== "string" || name.trim() === "") {
      throw new WorkflowError("phase(name) requires a non-empty string name");
    }
    record.phases.push(boundedEcho(name));
    while (record.phases.length > WORKFLOW_MAX_PHASES) record.phases.shift();
  };

  const resolveWorkspace = (
    opts: AgentOpts,
    agentName: string,
  ): { directory: string; ephemeralMember?: string } => {
    const workspace = opts.workspace;
    if (workspace === undefined || workspace === "inherit") {
      return { directory: rt.cwdOpt ?? rt.setupLocationDir };
    }
    if (workspace === "share" || workspace === "branch") {
      if (rt.runId === undefined) {
        throw new WorkflowError(
          `agent workspace "${workspace}" requires runId on workflow_run (ephemeral members live in the run registry); remedy: pass runId or use "inherit"/an explicit path`,
        );
      }
      const runDir = wfRunDir(rt);
      record.callSeq += 1;
      const id8 = record.workflowId.split("-")[1] ?? "00000000";
      const memberName = `wf-${id8}-${record.callSeq}`;
      const memberRole = ROLE_NAME_PATTERN.test(agentName) ? agentName : "worker";
      try {
        addMember(runDir, {
          name: memberName,
          role: memberRole,
          parentMember: "coordinator",
          workspace: { mode: workspace },
        });
        // Track for settle reaping (#341) even if workspace creation fails
        // below (the member record itself must not be stranded live).
        record.ephemeralMembers.push(memberName);
      } catch (error) {
        throw new WorkflowError(`agent workspace "${workspace}" addMember step failed for ${memberName}: ${detailText(error)}`);
      }
      let wsPath: string;
      try {
        const created = createMemberWorkspace(runDir, resolveCwd(rt.hostCtx), memberName, workspace);
        if (created.path === undefined) throw new Error("createMemberWorkspace returned no path");
        wsPath = created.path;
      } catch (error) {
        throw new WorkflowError(`agent workspace "${workspace}" create step failed for ${memberName}: ${detailText(error)}`);
      }
      record.workspaces.push(wsPath);
      return { directory: wsPath, ephemeralMember: memberName };
    }
    try {
      const stats = statSync(workspace);
      if (!stats.isDirectory()) throw new Error("not a directory");
    } catch (error) {
      throw new WorkflowError(`agent workspace path is not an existing directory: ${boundedEcho(workspace)}: ${detailText(error)}`);
    }
    return { directory: workspace };
  };

  const wfAgent = async (promptArg: unknown, schemaArg?: unknown, optsArg?: unknown): Promise<unknown> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    let schemaRaw = schemaArg;
    let optsRaw = optsArg;
    // Two-arg convenience: agent(prompt, opts) when the second argument
    // carries only opts fields (no schema keywords).
    if (optsRaw === undefined && isRecord(schemaRaw)) {
      const candidate: Record<string, unknown> = schemaRaw;
      const hasOptsKey = ["role", "type_name", "workspace", "model", "sessionID"].some((key) =>
        Object.hasOwn(candidate, key),
      );
      const hasSchemaKey = ["type", "properties", "required", "items", "enum"].some((key) =>
        Object.hasOwn(candidate, key),
      );
      if (hasOptsKey && !hasSchemaKey) {
        optsRaw = candidate;
        schemaRaw = undefined;
      }
    }
    if (typeof promptArg !== "string" || promptArg.trim() === "") {
      throw new WorkflowError("agent(prompt, …) requires a non-empty string prompt");
    }
    const opts = parseAgentOpts(optsRaw);
    // #346 finish gate (agy parity): a schema is REQUIRED for every
    // agent call — schema-less agents fail visibly BEFORE any session is
    // created instead of succeeding on bare last-assistant text. The
    // narrowing to a defined Record<...> is what lets downstream code
    // use the schema unguarded (CodeQL #101/#102).
    const schemaParsed = parseWorkflowSchema(schemaRaw);
    if (schemaParsed === undefined) {
      throw new WorkflowError(
        "agent finish gate: schema is required for every agent call (no finish without a schema; pass a JSON Schema so the reply is parsed and validated)",
      );
    }
    const schema: Record<string, unknown> = schemaParsed;
    const requestedType = opts.typeName ?? opts.role;
    const agentName = requestedType === undefined || requestedType === "self" ? (rt.callerAgent ?? "general") : requestedType;
    const reuseSession = opts.sessionID !== undefined;
    if (!reuseSession && isStandingRoleAgentType(agentName) && !workflowCallerIsCoordinator(rt)) throw new WorkflowError(`agent type ${boundedEcho(agentName)} denied: standing role session; only the coordinator may spawn standing-role sessions (caller agent ${boundedEcho(rt.callerAgent ?? "general")})`);
    // Deadline/token discipline applies to reused sessions too; only the
    // creation cap is skipped for them (reuse creates nothing).
    await checkBudgets(rt, record, "start", { skipAgentCap: true });
    // Reserve a creation slot synchronously (no await between check and
    // increment) so parallel agent() calls cannot both pass max_agents
    // before either session exists. Released on creation failure and in
    // the inFlight finally below. #553: the chain-wide reservation charges
    // every ancestor workflow's slot budget atomically.
    let slotReservation: WorkflowSlotReservation | null = null;
    if (!reuseSession) {
      assertBudgetScopeActive();
      assertNotCancelled(record);
      const reservation = reserveAgentSlot(record);
      if (reservation === null) {
        const availability = workflowSlotAvailability(record);
        if (!availability.allowed && availability.breach !== "default") {
          // #1263: a reserved parallel sibling must abort before creating,
          // committing, or prompting once this breach is detected.
          notifyActiveParallelScopeCancelled();
          await interruptInFlight(rt, record);
          throw new BudgetExceeded(`workflow budget exceeded: ${availability.breach}`);
        }
        // A declared budget cap breaches here as BudgetExceeded; reaching
        // this line means the #408 default per-workflow cap is the binder.
        await checkBudgets(rt, record, "start");
        throw new WorkflowError(
          `workflow agent cap exceeded: default per-workflow cap of ${DEFAULT_WORKFLOW_MAX_AGENTS} sessions reached (wrap fan-out in a budget step with max_agents to govern it explicitly)`,
        );
      }
      slotReservation = reservation;
    }

    let sessionID: string;
    try {
    if (opts.sessionID !== undefined) {
      // Reuse: validate ownership (#554) BEFORE tracking/prompting/in-flight;
      // skip create (and workspace/tier resolution).
      assertReusableSessionOwned(record, rt, opts.sessionID);
      sessionID = opts.sessionID;
      trackWorkflowSession(record, sessionID, false);
    } else {
      const modelRef = await resolveTier(rt, opts.model);
      assertBudgetScopeActive(); assertBudgetDeadlineNotExceeded();
      assertNotCancelled(record);
      const resolved = resolveWorkspace(opts, agentName);
      assertBudgetScopeActive(); assertBudgetDeadlineNotExceeded();
      assertNotCancelled(record);
      const createFn = wfSessionFn(rt, "create", async (created) => {
        const lateID = createdSessionID(created);
        if (lateID === null) {
          reportWorkflowFailure(rt.hostCtx, record, "agent late create after timeout returned no session id");
          return;
        }
        await discardWorkflowSession(rt.hostCtx, record, lateID, "late create after timeout");
      });
      let created: unknown;
      try {
        created = await createFn({
          agent: agentName,
          model: modelRef,
          location: { directory: resolved.directory },
        });
      } catch (error) {
        throw new WorkflowError(`agent session.create failed (agent ${boundedEcho(agentName)}): ${detailText(error)}`);
      }
      const createdID = createdSessionID(created);
      if (createdID === null) throw new WorkflowError("agent session.create returned no session id");
      // #555/#556: a create resolving after cancel/settle/budget-deadline
      // must never commit a slot, enter record.sessions/createdSessions, or
      // prompt; remove the late session immediately (failed remove stays
      // pending on the record for retry).
      if (record.cancelled || record.settled || budgetScopeCancelled() || parallelScopeCancelled()) {
        if (slotReservation !== null) {
          releaseAgentSlot(slotReservation);
          slotReservation = null;
        }
        await discardWorkflowSession(rt.hostCtx, record, createdID, "late create");
        if (record.cancelled) throw new WorkflowError("workflow cancelled");
        if (budgetScopeCancelled()) {
          throw new BudgetExceeded(
            "workflow budget exceeded: max_seconds deadline passed in this with_budget scope (scope cancelled)",
          );
        }
        if (parallelScopeCancelled()) {
          throw new WorkflowError("workflow parallel item cancelled after sibling failure");
        }
        throw new WorkflowError("workflow settled before session creation completed");
      }
      // #557: persist per-project spawn-depth provenance before commit/prompt;
      // a durable write failure is fail-closed (remove the created session).
      const nextDepth = rt.callerDepth + 1;
      setWorkflowDepthActiveBestEffort(rt.setupLocationDir, createdID, true);
      try {
        saveWorkflowSessionDepth(
          rt.setupLocationDir,
          createdID,
          nextDepth,
          undefined,
          provenanceProtectedSessionIDs(
            rt.setupState,
            rt.callerSessionID !== null ? [rt.callerSessionID] : [],
          ),
        );
      } catch (error) {
        if (slotReservation !== null) {
          releaseAgentSlot(slotReservation);
          slotReservation = null;
        }
        await discardWorkflowSession(rt.hostCtx, record, createdID, "depth persistence failed cleanup");
        throw new WorkflowError(
          `workflow depth persistence failed for session ${boundedEcho(createdID)}: ${detailText(error)}`,
        );
      }
      sessionID = createdID;
      // Creation succeeded: the reservation converts to the creation
      // count on every ancestor — release it here so a live session is
      // never counted twice against max_agents. Released exactly once.
      if (slotReservation !== null) {
        commitAgentSlot(slotReservation, sessionID);
        slotReservation = null;
      } else {
        trackWorkflowSession(record, sessionID, true);
      }
      // #322: account this child's spawn depth so a depth-budget caller
      // session cannot reset depth by spawning parentless grandchildren.
      rt.setupState.workflowSessionDepths.set(sessionID, nextDepth);
      setWorkflowDepthActiveBestEffort(rt.setupLocationDir, sessionID, true);
      if (resolved.ephemeralMember !== undefined) {
        const runDir = wfRunDir(rt);
        try {
          bindMemberSession(runDir, resolved.ephemeralMember, sessionID, agentName);
        } catch (error) {
          throw new WorkflowError(
            `agent bind step failed for ephemeral member ${resolved.ephemeralMember} session ${boundedEcho(sessionID)}: ${detailText(error)}`,
          );
        }
        registerBoundSessionID(rt.setupState, sessionID, resolved.ephemeralMember);
      }
    }
    assertBudgetScopeActive();
    assertNotCancelled(record);
    } catch (error) {
      if (slotReservation !== null) {
        releaseAgentSlot(slotReservation);
        slotReservation = null;
      }
      throw error;
    }

    markWorkflowSessionInFlight(record, sessionID);
    try {
      assertBudgetScopeActive(); assertBudgetDeadlineNotExceeded();
      assertNotCancelled(record);
      const promptFn = wfSessionFn(rt, "prompt");
      const promptText = `${promptArg}\nReply with ONLY a JSON value conforming to this JSON Schema:\n${JSON.stringify(schema)}`;
      try {
        await promptFn({ sessionID, text: promptText });
      } catch (error) {
        throw new WorkflowError(`agent prompt step failed (session ${boundedEcho(sessionID)}): ${detailText(error)}`);
      }
      // #555: a cancel during prompt never issues wait/context.
      assertBudgetScopeActive();
      assertNotCancelled(record);
      const waitFn = wfSessionFn(rt, "wait");
      assertBudgetScopeActive();
      assertNotCancelled(record);
      try {
        await waitFn({ sessionID });
      } catch (error) {
        throw new WorkflowError(`agent wait step failed (session ${boundedEcho(sessionID)}): ${detailText(error)}`);
      }
      // #333: a cancel landing during the wait stops this agent here
      // instead of proceeding to context/budget-complete on a dead run.
      assertBudgetScopeActive();
      assertNotCancelled(record);
      // Token snapshot + terminal outcome from the same `get` when present.
      let outcome: string | null = null;
      const getFn = hostFn(rt.hostCtx, "session", "get");
      if (getFn !== undefined) {
        try {
          const rawGet = await getFn({ sessionID });
          if (isRecord(rawGet)) {
            outcome = parseSessionGet(rawGet).outcome;
            if (safeGet(rawGet, "tokens") !== undefined) {
              setWorkflowSnapshot(record, sessionID, tokenSnapshotOf(safeGet(rawGet, "tokens")));
            }
          }
        } catch (error) {
          record.logs.push(boundedEcho(`agent tokens snapshot ${sessionID} failed: ${detailText(error)}`));
        }
      }
      assertBudgetScopeActive();
      assertNotCancelled(record);
      // #657 P3: allowlist gate — the proven host outcome vocabulary is
      // lowercase `succeeded|interrupted`, so only a (normalized)
      // `succeeded` outcome may proceed to context/schema. Every other
      // outcome — interrupted/error in any casing, failed, cancelled,
      // unknown, empty, or absent — fails the agent step coded, instead
      // of falling through to stale context text.
      if (outcome?.trim().toLowerCase() !== "succeeded") {
        throw new WorkflowError(
          `agent session ${boundedEcho(sessionID)} ended with outcome=${outcome ?? "none"} before finishing (finish gate)`,
        );
      }
      const contextFn = wfSessionFn(rt, "context");
      let rawContext: unknown;
      try {
        rawContext = await contextFn({ sessionID });
      } catch (error) {
        throw new WorkflowError(`agent context step failed (session ${boundedEcho(sessionID)}): ${detailText(error)}`);
      }
      assertBudgetScopeActive();
      assertNotCancelled(record);
      const text = extractLastAssistantText(rawContext);
      if (text.trim() === "") {
        throw new WorkflowError(
          `agent returned no assistant text (finish gate: empty context, session ${boundedEcho(sessionID)})`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new WorkflowError(
          `agent reply is not valid JSON (finish gate, session ${boundedEcho(sessionID)}): ${boundedEcho(text)}`,
        );
      }
      // #701: syntactically valid JSON numbers that overflow JS to ±Infinity
      // (e.g. 1e309) are not JSON values and must fail the finish gate,
      // never validate as `number` and silently serialize to null.
      if (findNonFiniteJsonNumber(parsed) !== null) {
        throw new WorkflowError(
          `agent reply contains a non-finite number (finish gate, session ${boundedEcho(sessionID)})`,
        );
      }
      const violations = validateJsonSchema(parsed, schema, "$");
      if (violations.length > 0) {
        throw new WorkflowError(
          `agent reply failed schema validation (finish gate, session ${boundedEcho(sessionID)}): ${violations.slice(0, 3).join("; ")}`,
        );
      }
      await checkBudgets(rt, record, "complete", { skipAgentCap: reuseSession });
      return parsed;
    } finally {
      clearWorkflowSessionInFlight(record, sessionID);
      if (slotReservation !== null) {
        releaseAgentSlot(slotReservation);
        slotReservation = null;
      }
    }
  };

  const wfParallel = async (items: unknown, fn: unknown): Promise<unknown[]> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    if (!Array.isArray(items)) throw new WorkflowError("parallel(items, fn) requires an array of items");
    // #408: concurrent fan-out is bounded per step regardless of caller.
    if (items.length > MAX_WORKFLOW_AGENT_FANOUT) {
      throw new WorkflowError(
        `parallel items exceeds the ${MAX_WORKFLOW_AGENT_FANOUT}-item fan-out cap (got ${items.length})`,
      );
    }
    if (typeof fn !== "function") throw new WorkflowError("parallel(items, fn) requires a function");
    const callItem = fn as (item: unknown, index: number) => unknown;
    const parentParallelScope = workflowParallelScope.getStore();
    const parallelState: ParallelScopeState = {
      cancelled: false,
      parent: parentParallelScope,
      waiters: new Set(),
      children: new Set(),
      primaryError: null,
    };
    if (parentParallelScope !== undefined) {
      parentParallelScope.children.add(parallelState);
      if (parentParallelScope.cancelled) parallelState.cancelled = true;
    }
    const promises = items.map((item, index) =>
      Promise.resolve().then(async () => {
        assertBudgetScopeActive();
        assertNotCancelled(record);
        try {
          return await workflowParallelScope.run(parallelState, () => callItem(item, index));
        } catch (error) {
          if (parallelState.primaryError === null && !isParallelSiblingCancelledError(error)) {
            parallelState.primaryError = { value: error };
          }
          throw error;
        }
      }),
    );
    try {
      return (await Promise.all(promises)) as unknown[];
    } catch (error) {
      // First failure cancels the rest (#1047/#1263): flag the parallel
      // scope for every error (including BudgetExceeded) so siblings
      // awaiting session.create/model/workspace resolution or holding a
      // reservation abort before committing or prompting; interrupt every
      // still-in-flight tracked session and wake cancelled waiters, wait
      // best-effort for all to settle, rethrow the original error unchanged.
      notifyParallelScopeCancelled(parallelState);
      await interruptInFlight(rt, record);
      await Promise.allSettled(promises);
      throw parallelState.primaryError?.value ?? error;
    } finally {
      if (parentParallelScope !== undefined) parentParallelScope.children.delete(parallelState);
    }
  };

  const wfPipeline = async (items: unknown, ...stages: unknown[]): Promise<unknown[]> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    if (!Array.isArray(items)) throw new WorkflowError("pipeline(items, …stages) requires an array of items");
    if (stages.length === 0 || stages.some((stage) => typeof stage !== "function")) {
      throw new WorkflowError("pipeline(items, …stages) requires at least one stage function");
    }
    const results: unknown[] = [];
    for (let index = 0; index < items.length; index += 1) {
      let value: unknown = items[index];
      for (const stage of stages) {
        assertBudgetScopeActive();
        assertNotCancelled(record);
        value = await (stage as (input: unknown, index: number) => unknown)(value, index);
      }
      results.push(value);
    }
    return results;
  };

  const wfTokensUsed = async (..._ignored: unknown[]): Promise<Record<string, number>> => {
    await refreshSnapshots(rt, record);
    assertBudgetScopeActive();
    assertNotCancelled(record);
    let input = 0;
    let output = 0;
    let reasoning = 0;
    let total = 0;
    for (const snapshot of record.snapshots.values()) {
      input += snapshot.input;
      output += snapshot.output;
      reasoning += snapshot.reasoning;
      total += snapshot.total;
    }
    // Cache is excluded by design (GT §8): cache_read_tokens is reported
    // as 0, never measured into the total.
    return {
      input_tokens: input,
      output_tokens: output,
      reasoning_tokens: reasoning,
      cache_read_tokens: 0,
      total_tokens: total,
    };
  };

  const wfWithBudget = async (fnArg: unknown, limitsArg?: unknown): Promise<unknown> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    if (limitsArg !== undefined && !isRecord(limitsArg)) {
      throw new WorkflowError("with_budget(fn, limits) requires a limits object {max_tokens?, max_agents?, max_seconds?|timeout?}");
    }
    // #963: own-key discipline — a null-prototype default and own-property
    // reads so Object.prototype limit keys never leak into the budget.
    const limits: Record<string, unknown> =
      limitsArg ?? (Object.create(null) as Record<string, unknown>);
    for (const key of Object.keys(limits)) {
      if (!["max_tokens", "max_agents", "max_seconds", "timeout"].includes(key)) {
        throw new WorkflowError(`with_budget limits: unknown field ${boundedEcho(key)}`);
      }
    }
    const limitNumber = (key: string): number | undefined => {
      const value = Object.hasOwn(limits, key) ? limits[key] : undefined;
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new WorkflowError(`with_budget limits.${key} must be a non-negative finite number`);
      }
      return value;
    };
    const maxSeconds = limitNumber("max_seconds");
    const timeout = limitNumber("timeout");
    if (maxSeconds !== undefined && timeout !== undefined && maxSeconds !== timeout) {
      throw new WorkflowError("with_budget: set at most one of max_seconds/timeout (they are aliases)");
    }
    const seconds = timeout ?? maxSeconds;
    // #561: a deadline delay beyond the 32-bit setTimeout ceiling overflows
    // and fires ~immediately ("deadline passed" in ms). Refuse it visibly
    // like guarded sleep before any timer is scheduled.
    if (seconds !== undefined) {
      const delayMs = seconds * 1000;
      if (delayMs > MAX_TIMEOUT_MS) {
        throw new WorkflowError(
          `with_budget ${timeout !== undefined ? "timeout" : "max_seconds"} exceeds the maximum supported delay of ${MAX_TIMEOUT_MS}ms (got ${delayMs}ms)`,
        );
      }
    }
    const budgetMaxTokens = limitNumber("max_tokens");
    const budgetMaxAgents = limitNumber("max_agents");
    const deadlineMs = seconds !== undefined ? Date.now() + seconds * 1000 : undefined;
    // The callback runs inside its budget scope (AsyncLocalStorage): limits
    // and scope-local counters live on the scope state itself, so later
    // continuations of the callback and background workflows it launched
    // keep observing this scope after with_budget returns (#961/#1125/#1126).
    // Nested scopes link to their parent so an outer deadline cancels all
    // inner scopes and their sleepers (#961).
    const parentScope = workflowBudgetScope.getStore();
    const scopeState: BudgetScopeState = {
      cancelled: false,
      waiters: new Set(),
      parent: parentScope,
      children: new Set(),
      owner: record,
      created: 0,
      reserved: 0,
      tokens: { input: 0, output: 0, reasoning: 0, total: 0 },
      ...(budgetMaxTokens !== undefined ? { maxTokens: budgetMaxTokens } : {}),
      ...(budgetMaxAgents !== undefined ? { maxAgents: budgetMaxAgents } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    };
    if (parentScope !== undefined) {
      parentScope.children.add(scopeState);
      if (parentScope.cancelled) scopeState.cancelled = true;
    }
    const scope = {
      tokens_used: async (): Promise<Record<string, number>> => {
        await refreshSnapshots(rt, record);
        assertBudgetScopeActive();
        assertNotCancelled(record);
        return scopeTokenPayload(scopeState);
      },
    };
    let fnPromise: Promise<unknown>;
    if (typeof fnArg === "function") {
      const callable = fnArg as (scopeArg: unknown) => unknown;
      fnPromise = Promise.resolve().then(() => workflowBudgetScope.run(scopeState, () => callable(scope)));
    } else if (fnArg !== null && typeof fnArg === "object") {
      fnPromise = Promise.resolve(fnArg as PromiseLike<unknown>);
    } else {
      throw new WorkflowError("with_budget(fn, limits) requires a function or a promise");
    }
    try {
      if (deadlineMs === undefined) {
        const result = await fnPromise;
        await workflowBudgetScope.run(scopeState, () => checkBudgets(rt, record, "complete"));
        return result;
      }
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadlinePromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          fired = true;
          notifyBudgetScopeCancelled(scopeState);
          reject(new BudgetExceeded(`workflow budget exceeded: max_seconds=${seconds} deadline passed`));
        }, Math.max(0, deadlineMs - Date.now()));
      });
      try {
        const result = await Promise.race([fnPromise, deadlinePromise]);
        if (timer !== undefined) clearTimeout(timer);
        await workflowBudgetScope.run(scopeState, () => checkBudgets(rt, record, "complete"));
        return result;
      } catch (error) {
        if (timer !== undefined) clearTimeout(timer);
        if (fired) await interruptInFlight(rt, record);
        throw error;
      }
    } finally {
      if (parentScope !== undefined) parentScope.children.delete(scopeState);
    }
  };

  const wfTrajectory = async (optsArg?: unknown): Promise<unknown[]> => {
    let opts: Record<string, unknown> = {};
    if (optsArg !== undefined) {
      if (!isRecord(optsArg)) throw new WorkflowError("trajectory(opts) requires an object {last?, types?, tools?, min_index?, max_index?}");
      opts = optsArg;
    }
    // #1133: agy trajectory options include inclusive min_index/max_index bounds and last >= 1.
    const allowedFields = ["last", "types", "tools", "min_index", "max_index"];
    for (const key of Object.keys(opts)) if (!allowedFields.includes(key)) throw new WorkflowError(`trajectory opts: unknown field ${boundedEcho(key)} (allowed: ${allowedFields.join(", ")})`);
    // #1132/#914: own-property reads only; inherited Object.prototype options must not filter.
    const ownOpt = (key: string): unknown => (Object.hasOwn(opts, key) ? opts[key] : undefined);
    const stringList = (key: string): string[] | undefined => {
      const value = ownOpt(key);
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new WorkflowError(`trajectory opts.${key} must be an array of strings`);
      return value as string[];
    };
    const types = stringList("types");
    const tools = stringList("tools");
    const integerBound = (key: string, min: number): number | undefined => {
      const value = ownOpt(key);
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
        throw new WorkflowError(`trajectory opts.${key} must be ${min === 1 ? "a positive" : "a non-negative"} integer`);
      }
      return value;
    };
    const last = integerBound("last", 1);
    const minIndex = integerBound("min_index", 0);
    const maxIndex = integerBound("max_index", 0);
    if (rt.callerSessionID === null) throw new WorkflowError("trajectory() requires the caller sessionID (none in this execute context)");
    const contextFn = wfSessionFn(rt, "context");
    let raw: unknown;
    try { raw = await contextFn({ sessionID: rt.callerSessionID }); }
    catch (error) { throw new WorkflowError(`trajectory context step failed: ${detailText(error)}`); }
    if (!Array.isArray(raw)) throw new WorkflowError("trajectory: session.context did not return an array");
    const typeSet = types === undefined ? undefined : new Set(types.map((entry) => entry.toLowerCase()));
    const toolSet = tools === undefined ? undefined : new Set(tools);
    const filtered = raw.filter((message, rawIndex) => {
      const ownIndex = isRecord(message) && Object.hasOwn(message, "index") ? message["index"] : undefined;
      const stepIndex = typeof ownIndex === "number" && Number.isSafeInteger(ownIndex) ? ownIndex : rawIndex;
      if (minIndex !== undefined && stepIndex < minIndex) return false;
      if (maxIndex !== undefined && stepIndex > maxIndex) return false;
      if (typeSet !== undefined) {
        const candidates: string[] = [];
        if (isRecord(message)) {
          for (const key of ["type", "role"]) {
            const value = safeGet(message, key);
            if (typeof value === "string") candidates.push(value.toLowerCase());
          }
        }
        if (!candidates.some((candidate) => typeSet.has(candidate))) return false;
      }
      if (toolSet !== undefined) {
        const names = trajectoryToolNamesOf(message);
        const wanted = new Set<string>();
        for (const tool of toolSet) {
          wanted.add(tool);
          if (tool.startsWith("teamwork_")) wanted.add(tool.slice("teamwork_".length));
          else wanted.add(`teamwork_${tool}`);
        }
        if (!names.some((name) => wanted.has(name))) return false;
      }
      return true;
    });
    if (last === undefined) return filtered;
    return filtered.slice(-last);
  };

  const wfCallTool = async (nameArg: unknown, argsArg?: unknown): Promise<string> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    if (typeof nameArg !== "string" || nameArg.trim() === "") {
      throw new WorkflowError("call_tool(name, args?) requires a non-empty string name");
    }
    const name = nameArg.trim();
    const bareName = bareTeamworkToolName(name);
    // #329: a nested workflow_run executes one depth level deeper than
    // this workflow (rt.callerDepth), whatever surface dispatches it —
    // propagate that through AsyncLocalStorage so the nested execute's
    // spawn gate sees the real nesting instead of depth 0.
    const runAtNestedDepth = <T>(fn: () => Promise<T>): Promise<T> =>
      bareName === "workflow_run" ? workflowNestingDepth.run(rt.callerDepth + 1, fn) : fn();
    let callArgs: Record<string, unknown> = {};
    if (argsArg !== undefined) {
      if (!isRecord(argsArg)) throw new WorkflowError("call_tool(name, args) requires an args object");
      callArgs = argsArg;
    }
    // Host in-call surface first when present (probed shape: an object
    // with a `call` function, §Q3) — probed defensively. #398: a host
    // failure NEVER falls back to registry re-dispatch — the host call may
    // have partially executed (e.g. a board post already appended), so
    // re-executing would duplicate side effects with no idempotency key.
    // The registry path below is reached only when no usable host surface
    // exists at all. Host-path ERROR: text is a failure exactly like the
    // registry path (below), never a successful workflow value.
    // #346 typed denial: teamwork tool bodies and host permission hooks
    // use explicit policy-denial shapes (#600: generic OS/IO "permission
    // denied" text is NOT a denial); anything else is a generic failure.
    // Denied calls throw ToolDeniedError (denied:true).
    const classifyToolFailure = (failureText: string, via?: string): WorkflowError => {
      const detail = boundedEcho(failureText);
      const suffix = via === undefined ? "" : ` ${via}`;
      if (isPolicyDenialText(failureText)) {
        return new ToolDeniedError(`call_tool ${boundedEcho(name)} denied${suffix}: ${detail}`);
      }
      // #553: a nested workflow budget breach surfaced through tool ERROR
      // content (or a host tool.call rejection carrying that text, #880)
      // stays typed BudgetExceeded for the enclosing workflow.
      if (/workflow budget exceeded/i.test(failureText)) {
        return new BudgetExceeded(`call_tool ${boundedEcho(name)} failed${suffix}: ${detail}`);
      }
      return new WorkflowError(`call_tool ${boundedEcho(name)} failed${suffix}: ${detail}`);
    };
    const hostTool = safeGet(rt.callCtx, "tool");
    const hostCall = safeGet(hostTool, "call");
    if (typeof hostCall === "function") {
      // #624: the real host catalog keys teamwork tools by their effective
      // namespaced id (`teamwork_<name>`), so resolve bare and dotted
      // aliases of plugin-registered tools to that id. Non-teamwork /
      // arbitrary external bare names stay unchanged for host dispatch.
      const hostName = rt.toolExecuteRegistry.has(bareName) ? `teamwork_${bareName}` : name;
      let raw: unknown;
      try {
        // #390: host tool.call is a host await outside the hostFn seam —
        // bound it with the same control-plane deadline.
        // #737: race it against workflow cancellation/budget deadline so a
        // cancelled workflow unwinds and cleans up without waiting out the
        // nested tool's own timeout timer.
        raw = await runAtNestedDepth(() =>
          raceWorkflowCancellation(record, () =>
            withHostTimeout(
              () => (hostCall as (toolName: string, toolArgs: Record<string, unknown>) => unknown).call(
                hostTool,
                hostName,
                callArgs,
              ),
              `host tool.call ${name}`,
              hostToolCallTimeoutMs(bareName, callArgs),
            ),
          ),
        );
      } catch (hostError) {
        if (
          hostError instanceof BudgetExceeded ||
          (hostError instanceof WorkflowError && hostError.message === "workflow cancelled")
        ) {
          throw hostError;
        }
        // #398 no re-execution + #346/#600 typed denial on explicit
        // policy-denial failure shapes only (EACCES stays WorkflowError).
        // #880: classify host rejections through the same text classifier so
        // a thrown "workflow budget exceeded" error stays typed BudgetExceeded.
        throw classifyToolFailure(errorMessage(hostError), "via host tool.call (not re-executed)");
      }
      const hostText = toolResultText(raw);
      if (hostText.startsWith("ERROR:")) {
        throw classifyToolFailure(hostText);
      }
      return checkedWorkflowToolText(name, bareName, hostText);
    }
    const executeFn = rt.toolExecuteRegistry.get(bareName);
    if (executeFn === undefined) {
      throw new WorkflowError(`call_tool: unknown tool ${boundedEcho(name)} (no host tool.call result and not in the plugin registry)`);
    }
    let result: ToolResult;
    try {
      result = await runAtNestedDepth(() =>
        raceWorkflowCancellation(record, () => executeFn(callArgs, rt.callCtx as ToolCallContext)),
      );
    } catch (error) {
      if (
        error instanceof BudgetExceeded ||
        (error instanceof WorkflowError && error.message === "workflow cancelled")
      ) {
        throw error;
      }
      throw classifyToolFailure(errorMessage(error));
    }
    const text = result.content.map((item) => item.text).join("\n");
    if (text.startsWith("ERROR:")) {
      throw classifyToolFailure(text);
    }
    return checkedWorkflowToolText(name, bareName, text);
  };

  const wfSleep = (msArg: unknown): Promise<void> => {
    if (typeof msArg !== "number" || !Number.isFinite(msArg) || msArg < 0) {
      throw new WorkflowError("sleep(ms) requires a non-negative finite number of milliseconds");
    }
    // #444: beyond the setTimeout ceiling the delay would overflow and
    // fire immediately — a silent timing-semantics corruption. Refuse
    // visibly (workflow fails) instead of pretending to sleep.
    if (msArg > MAX_TIMEOUT_MS) {
      throw new WorkflowError(
        `sleep(ms) exceeds the maximum supported delay of ${MAX_TIMEOUT_MS}ms (got ${msArg})`,
      );
    }
    return sleepWorkflow(record, msArg);
  };

  return {
    log: wfLog,
    phase: wfPhase,
    agent: wfAgent,
    parallel: wfParallel,
    pipeline: wfPipeline,
    tokens_used: wfTokensUsed,
    with_budget: wfWithBudget,
    trajectory: wfTrajectory,
    call_tool: wfCallTool,
    sleep: wfSleep,
  };
}

type WorkflowPrimitives = ReturnType<typeof createWorkflowPrimitives>;

/**
 * Execute a declarative workflow spec (DATA, never code — the only path;
 * `allowCode:true` fails loudly, evaluation was removed for S1523).
 *
 * Spec grammar (JSON):
 *   { "steps": [ step, ... ], "result"?: expr }
 *   step :=
 *     { "log": expr | [expr, ...] }
 *   | { "phase": [expr] }
 *   | { "sleep": expr }
 *   | { "call": [nameExpr, argsExpr?] }
 *   | { "agent": { "prompt": expr, "schema": expr, "opts"?: expr } }
 *   | { "agentMany": { "items": expr, "prompt": expr, "schema": expr, "opts"?: expr, "mode"?: "parallel"|"pipeline" } }
 *   | { "budget": { "limits": expr, "steps": [step, ...] } }
 *   | { "tokens_used": true }
 *   | { "trajectory": expr? }
 *   | { "bindings": { "<name>": expr } }              // merge into env, records nothing
 *   | { "return": expr }                              // records $result, stops the step list
 *   expr :=
 *     JSON literal
 *   | { "$args": true } | { "$result": true }
 *   | { "$var": "<name>" }
 *   | { "$get": [expr, "key"] }
 *   | { "$template": "<string with {{expr}} holes>" } // grammar: {{ident}} or {{ident.key...}}
 *   | { "$agent": {prompt, schema, opts?} } | { "$call": [name, args?] }
 *   | { "$tokens_used": true } | { "$trajectory": expr? }
 *   | { "$sleep": expr }
 * Every step's evaluated value is appended (bounded) to an internal trace;
 * $result defaults to the last step value. The interpreter contains NO
 * dynamic code execution: specs are data walked by fixed TypeScript.
 */
async function runWorkflowSpec(
  rt: WorkflowRuntime,
  record: WorkflowRecord,
  primitives: WorkflowPrimitives,
  spec: Record<string, unknown>,
  argsValue: unknown,
): Promise<unknown> {
  assertBudgetScopeActive();
  const ownRead = (container: Record<string, unknown> | unknown[], key: string): unknown =>
    Object.hasOwn(container, key) ? (container as Record<string, unknown>)[key] : undefined;
  // #963: own-property reads only — polluted Object.prototype must not inject
  // spec steps/fields into a workflow that never declared them.
  const steps = ownRead(spec, "steps");
  if (!Array.isArray(steps)) throw new WorkflowError("workflow spec.steps must be an array");
  if (steps.length > 512) throw new WorkflowError("workflow spec.steps exceeds the 512-step cap");
  assertWorkflowSpecShape(spec, steps);
  const env: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let last: unknown = undefined;
  let result: unknown = undefined;
  let hasResult = false;
  const trace: unknown[] = [];
  const AGENT_FIELDS = ["prompt", "schema", "opts"] as const;
  const AGENT_MANY_FIELDS = ["items", "prompt", "schema", "opts", "mode"] as const;
  const BUDGET_FIELDS = ["limits", "steps"] as const;
  const assertStepFields = (
    record: Record<string, unknown>,
    label: string,
    allowed: readonly string[],
  ): void => {
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) {
        throw new WorkflowError(`${label}: unknown field ${boundedEcho(key)} (allowed: ${allowed.join(", ")})`);
      }
    }
  };
  // Per-item context for agentMany templates ($template {{item}}/{{index}}),
  // carried in AsyncLocalStorage so parallel items never share it (a plain
  // module variable corrupts concurrent runOne invocations).
  const itemContext = new AsyncLocalStorage<{ item: unknown; index: number }>();
  const evalExpr = async (expr: unknown, depth = 0): Promise<unknown> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    // #1148: bounded walking so deeply nested schema/expression data fails as WorkflowError.
    if (depth > 256) throw new WorkflowError("workflow expression/schema nesting exceeds maximum depth 256");
    if (Array.isArray(expr)) {
      const out: unknown[] = [];
      for (const item of expr) out.push(await evalExpr(item, depth + 1));
      return out;
    }
    if (!isRecord(expr)) return expr;
    const keys = Object.keys(expr);
    if (keys.length === 1) {
      const key = keys[0] as string;
      if (key === "$args") return argsValue;
      if (key === "$result") return hasResult ? result : last;
      if (key === "$var") {
        const name = expr["$var"];
        if (typeof name !== "string" || name === "") throw new WorkflowError("$var requires a non-empty string name");
        return ownRead(env, name);
      }
      if (key === "$get") {
        const pair = expr["$get"];
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== "string") {
          throw new WorkflowError('$get requires [expr, "key"]');
        }
        const base = await evalExpr(pair[0], depth + 1);
        return isRecord(base) || Array.isArray(base) ? ownRead(base, pair[1] as string) : undefined;
      }
      if (key === "$template") {
        const tpl = expr["$template"];
        if (typeof tpl !== "string") throw new WorkflowError("$template requires a string");
        let out = "";
        let rest = tpl;
        for (;;) {
          const open = rest.indexOf("{{");
          if (open < 0) {
            out += rest;
            break;
          }
          const close = rest.indexOf("}}", open + 2);
          if (close < 0) throw new WorkflowError("$template: unterminated {{ hole");
          out += rest.slice(0, open);
          const pathText = rest.slice(open + 2, close).trim();
          const path = pathText.split(".").map((part) => part.trim());
          if (path.includes("")) throw new WorkflowError(`$template: bad hole path ${boundedEcho(pathText)}`);
          const activeItem = itemContext.getStore();
          let value: unknown;
          if (path[0] === "item" && activeItem !== undefined) value = activeItem.item;
          else if (path[0] === "index" && activeItem !== undefined) value = activeItem.index;
          else value = ownRead(env, path[0] as string);
          for (let i = 1; i < path.length; i += 1) {
            value = isRecord(value) || Array.isArray(value) ? ownRead(value, path[i] as string) : undefined;
          }
          if (value !== undefined) {
            out += typeof value === "string" ? value : boundedEcho(toolResultText(value));
          }
          rest = rest.slice(close + 2);
        }
        return out;
      }
      if (key === "$agent") {
        const call = expr["$agent"];
        if (!isRecord(call)) throw new WorkflowError("$agent requires an object {prompt, schema, opts?}");
        assertStepFields(call, "$agent", AGENT_FIELDS);
        const prompt = await evalExpr(ownRead(call, "prompt"), depth + 1);
        const schema = Object.hasOwn(call, "schema") ? await evalExpr(call["schema"], depth + 1) : undefined;
        const opts = Object.hasOwn(call, "opts") ? await evalExpr(call["opts"], depth + 1) : undefined;
        return primitives.agent(prompt, schema, opts);
      }
      if (key === "$call") {
        const pair = expr["$call"];
        if (!Array.isArray(pair) || pair.length < 1 || pair.length > 2) throw new WorkflowError("$call requires [name, args?]");
        const name = await evalExpr(pair[0], depth + 1);
        const callArgs = pair.length === 2 ? await evalExpr(pair[1], depth + 1) : undefined;
        return primitives.call_tool(name, callArgs);
      }
      if (key === "$tokens_used") return primitives.tokens_used();
      if (key === "$trajectory") return primitives.trajectory(await evalExpr(expr["$trajectory"], depth + 1));
      if (key === "$sleep") return primitives.sleep(await evalExpr(expr["$sleep"], depth + 1));
    }
    // Plain object literal: evaluate each value into a null-prototype record
    // (#699) so a JSON "__proto__" key becomes an own data field (rejected by
    // closed-shape/allowlist validators) instead of mutating the prototype.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(expr)) out[k] = await evalExpr(v, depth + 1);
    return out;
  };
  const runStep = async (step: unknown): Promise<{ value: unknown; returned: boolean }> => {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    if (!isRecord(step)) throw new WorkflowError("workflow spec step must be an object");
    const keys = Object.keys(step);
    if (keys.length !== 1) throw new WorkflowError(`workflow spec step must have exactly one key, got ${keys.length}`);
    const key = keys[0] as string;
    const body = step[key];
    switch (key) {
      case "log": {
        const evaluated = Array.isArray(body) ? await evalExpr(body) : [await evalExpr(body)];
        primitives.log(...(evaluated as unknown[]));
        return { value: evaluated, returned: false };
      }
      case "phase": {
        const name = await evalExpr(Array.isArray(body) ? body[0] : body);
        primitives.phase(name);
        return { value: name, returned: false };
      }
      case "sleep":
        return { value: await primitives.sleep(await evalExpr(body)), returned: false };
      case "call": {
        if (!Array.isArray(body) || body.length < 1 || body.length > 2) throw new WorkflowError('call step requires ["<name>", args?]');
        const name = await evalExpr(body[0]);
        const callArgs = body.length === 2 ? await evalExpr(body[1]) : undefined;
        return { value: await primitives.call_tool(name, callArgs), returned: false };
      }
      case "agent": {
        if (!isRecord(body)) throw new WorkflowError("agent step requires {prompt, schema, opts?}");
        assertStepFields(body, "agent step", AGENT_FIELDS);
        return { value: await evalExpr({ $agent: body }), returned: false };
      }
      case "agentMany": {
        if (!isRecord(body)) throw new WorkflowError("agentMany step requires {items, prompt, schema, opts?, mode?}");
        assertStepFields(body, "agentMany step", AGENT_MANY_FIELDS);
        const items = await evalExpr(ownRead(body, "items"));
        if (!Array.isArray(items)) throw new WorkflowError("agentMany.items must evaluate to an array");
        // #408: agentMany fan-out (parallel AND pipeline) is capped per
        // step — items arrive via {$args:true} or literals alike.
        if (items.length > MAX_WORKFLOW_AGENT_FANOUT) {
          throw new WorkflowError(
            `agentMany items exceeds the ${MAX_WORKFLOW_AGENT_FANOUT}-item fan-out cap (got ${items.length})`,
          );
        }
        const modeRaw = ownRead(body, "mode");
        const mode = modeRaw === undefined ? "parallel" : modeRaw;
        if (mode !== "parallel" && mode !== "pipeline") throw new WorkflowError('agentMany.mode must be "parallel" or "pipeline"');
        const runOne = (item: unknown, index: number): Promise<unknown> =>
          itemContext.run({ item, index }, async () => {
            const promptValue = await evalExpr(ownRead(body, "prompt"));
            if (typeof promptValue !== "string") throw new WorkflowError("agentMany.prompt must evaluate to a string (use $template with {{item}} for per-item text)");
            const schema = Object.hasOwn(body, "schema") ? await evalExpr(body["schema"]) : undefined;
            const opts = Object.hasOwn(body, "opts") ? await evalExpr(body["opts"]) : undefined;
            return primitives.agent(promptValue, schema, opts);
          });
        const value =
          mode === "parallel"
            ? await primitives.parallel(items, runOne)
            : await primitives.pipeline(items, runOne);
        return { value, returned: false };
      }
      case "budget": {
        if (!isRecord(body)) throw new WorkflowError("budget step requires {limits, steps}");
        // #964: closed-shape budget grammar; #963: own-key reads only.
        assertStepFields(body, "budget step", BUDGET_FIELDS);
        if (!Object.hasOwn(body, "limits")) throw new WorkflowError("budget step requires limits");
        const limits = await evalExpr(ownRead(body, "limits"));
        if (!isRecord(limits)) {
          throw new WorkflowError(
            "budget step limits must be an object {max_tokens?, max_agents?, max_seconds?|timeout?}",
          );
        }
        const inner = ownRead(body, "steps");
        if (!Array.isArray(inner)) throw new WorkflowError("budget.steps must be an array");
        const value = await primitives.with_budget(async () => {
          let innerLast: unknown = undefined;
          for (const innerStep of inner) {
            const r = await runStep(innerStep);
            innerLast = r.value;
            // Advance the shared cursor per step so {$result:true} inside
            // the budget reads the previous step's value, and STOP the
            // step list on a return step (later steps must not run).
            last = r.value;
            if (r.returned) {
              result = r.value;
              hasResult = true;
              break;
            }
          }
          return innerLast;
        }, limits);
        return { value, returned: hasResult };
      }
      case "tokens_used":
        return { value: await primitives.tokens_used(), returned: false };
      case "trajectory":
        return { value: await primitives.trajectory(await evalExpr(body)), returned: false };
      case "bindings": {
        if (!isRecord(body)) throw new WorkflowError("bindings step requires an object of name -> expr");
        for (const [name, valueExpr] of Object.entries(body)) {
          if (!/^[A-Za-z_]\w*$/.test(name)) throw new WorkflowError(`bindings: invalid name ${boundedEcho(name)}`);
          env[name] = await evalExpr(valueExpr);
        }
        return { value: undefined, returned: false };
      }
      case "return":
        return { value: await evalExpr(body), returned: true };
      default:
        throw new WorkflowError(
          `workflow spec: unknown step kind ${boundedEcho(key)} (allowed: log, phase, sleep, call, agent, agentMany, budget, tokens_used, trajectory, bindings, return)`,
        );
    }
  };
  for (const step of steps) {
    const r = await runStep(step);
    last = r.value;
    if (r.value !== undefined) assertFiniteJsonNumbers(r.value, "workflow step result");
    trace.push(r.value === undefined ? null : structuredClone(r.value));
    if (trace.length > 512) trace.shift();
    record.logs.push(boundedEcho(`step: ${toolResultText(r.value)}`));
    while (record.logs.length > WORKFLOW_MAX_LOGS) record.logs.shift();
    if (r.returned) {
      result = r.value;
      hasResult = true;
      break;
    }
  }
  if (Object.hasOwn(spec, "result")) return evalExpr(spec["result"]);
  if (hasResult) return result;
  return last === undefined ? null : last;
}

/** Run a workflow; `script` bodies are declarative specs (data) by default. */
async function runWorkflowScript(
  rt: WorkflowRuntime,
  record: WorkflowRecord,
  script: string,
  argsValue: unknown,
  allowCode: boolean,
): Promise<unknown> {
  const primitives = createWorkflowPrimitives(rt, record);
  const text = script.trim();
  if (allowCode) {
    // Code evaluation was removed entirely (Sonar S1523 flags any dynamic
    // code sink, gated or not). Specs are the only execution form; the
    // flag is retained solely to fail loudly for stale callers.
    throw new WorkflowError(
      "workflow_run allowCode is no longer supported: scripts are declarative JSON specs only (no JS evaluation)",
    );
  }
  let spec: unknown;
  try {
    spec = JSON.parse(text) as unknown;
  } catch {
    // #426/#174: no parser detail — V8 JSON errors quote input snippets,
    // so a targeted scriptPath file's opening bytes would echo into the
    // returned workflow error. Fixed message only, like core readJsonFile.
    throw new WorkflowError(
      "workflow script is not a declarative JSON spec (steps/expressions per the tool description)",
    );
  }
  if (!isRecord(spec)) throw new WorkflowError("workflow spec must be a JSON object with a steps array");
  if (findNonFiniteJsonNumber(spec) !== null) {
    throw new WorkflowError("workflow script contains a non-finite number (not a valid JSON value)");
  }
  return runWorkflowSpec(rt, record, primitives, spec, argsValue);
}

function workflowScriptByteLength(script: string): number {
  return new TextEncoder().encode(script).length;
}

/**
 * `scriptPath` read with core's fd discipline (§4): a SINGLE open with
 * `O_NOFOLLOW|O_NONBLOCK` (symlinks refused at open; a FIFO with no
 * writer must not block the open) plus `fstat` on the opened fd rejecting
 * non-regular files — never a stat-by-path followed by a read-by-path.
 * The 256KiB cap is enforced on the fstat size and the final content.
 */
function readWorkflowScriptFile(absolutePath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(
      absolutePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    const actual = fstatSync(fd);
    if (!actual.isFile()) {
      throw new InputError(`scriptPath must be a regular file (symlinks refused): ${boundedEcho(absolutePath)}`);
    }
    if (actual.size > MAX_WORKFLOW_SCRIPT_BYTES) {
      throw new InputError(`scriptPath exceeds the ${MAX_WORKFLOW_SCRIPT_BYTES}-byte cap: ${boundedEcho(absolutePath)}`);
    }
    const content = readFileSync(fd, "utf8");
    if (workflowScriptByteLength(content) > MAX_WORKFLOW_SCRIPT_BYTES) {
      throw new InputError(`scriptPath exceeds the ${MAX_WORKFLOW_SCRIPT_BYTES}-byte cap: ${boundedEcho(absolutePath)}`);
    }
    return content;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`scriptPath is unreadable: ${boundedEcho(absolutePath)}: ${detailText(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeError) {
        recordCloseFailure(closeError);
      }
    }
  }
}

function recordCloseFailure(error: unknown): void {
  loudSignal(undefined, "warn", `[teamwork] WARN: workflow script fd close failed: ${detailText(error)}`);
}

/** Host schema fragments for swarm tools (model object, channel/member names). */
function modelSchema(): ToolInputSchema {
  return {
    type: ["string", "object"],
    maxLength: MAX_REGISTRY_STRING_BYTES,
    description:
      "Model selector: a model name/display name listed by the live model roster, or a ref object {id, providerID} with optional variant. Never hardcoded by the plugin.",
    required: ["id", "providerID"],
    properties: {
      id: {
        type: "string",
        minLength: 1,
        maxLength: MAX_REGISTRY_STRING_BYTES,
        description: `Model id (runtime at most ${MAX_REGISTRY_STRING_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
      },
      providerID: {
        type: "string",
        minLength: 1,
        maxLength: MAX_REGISTRY_STRING_BYTES,
        description: `Provider id (runtime at most ${MAX_REGISTRY_STRING_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
      },
      variant: {
        type: "string",
        minLength: 1,
        maxLength: MAX_REGISTRY_STRING_BYTES,
        description: `Optional model variant (runtime at most ${MAX_REGISTRY_STRING_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
      },
    },
    additionalProperties: false,
  };
}

function channelNameSchema(description: string): ToolInputSchema {
  return { type: "string", pattern: CHANNEL_PATTERN.source, minLength: 1, description };
}

/**
 * #982: board_post.channel accepts the whitespace-padded / `@#`-prefixed
 * forms `optionalHomeChannel` trims and strips before its channel-pattern
 * check, so the declared schema never rejects runtime-valid input.
 */
function homeChannelNameSchema(description: string): ToolInputSchema {
  return {
    type: "string",
    pattern: String.raw`^\s*(?:@#)?[a-z][a-z0-9-]{0,23}\s*$`,
    minLength: 1,
    description,
  };
}

function workspaceModeSchema(): ToolInputSchema {
  // #429: schema and runtime must agree in BOTH directions — parseWorkspaceMode
  // accepts a bare mode string AND a {mode} object, so the declared schema
  // admits both forms (anyOf) instead of object-only.
  return {
    description:
      "Workspace selection: a bare mode string (inherit|share|branch) or a {mode} object with the same values; default inherit.",
    anyOf: [
      { type: "string", enum: ["inherit", "share", "branch"] },
      {
        type: "object",
        properties: { mode: { type: "string", enum: ["inherit", "share", "branch"] } },
        additionalProperties: false,
      },
    ],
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
  const lower = agent.trim().toLowerCase();
  // #384: a fanned-out narrator-N identity keeps the narrator write right;
  // non-digit lookalikes (narrator-x, worker-coordinator) stay refused.
  return VIEW_WRITE_AGENTS.has(lower) || /^narrator-\d+$/.test(lower);
}

/** Allow-gate for plan_write: exact coordinator only (§8 artifact), fail closed (#113). */
function isPlanWriteAgent(agent: string): boolean {
  return PLAN_WRITE_AGENTS.has(agent.trim().toLowerCase());
}

/** Standing role owning an author name, including verifier/monitor/narrator shards (#605). */
function standingRoleOfAuthor(author: string): string | null {
  if (STANDING_ROLE_AGENTS.has(author)) return author;
  const match = /^(verifier|monitor|narrator)-\d+$/.exec(author);
  return match?.[1] ?? null;
}

/**
 * Board-post identity gate (#168, superseding the #113 binding):
 * - unknown/empty agent, or a non-string (object-shaped) agent value:
 *   REFUSED — authorship must never default/fail open;
 * - a sharded/lookalike identity containing a standing-role token
 *   (`narrator-1`, `team/monitor`, `worker-coordinator`): REFUSED;
 * - an exact standing role (coordinator/narrator/monitor/verifier,
 *   case-insensitive): bound — must post as itself (verifier/monitor may
 *   also post as a `<role>-<digits>` fan-out member name, #375/#361;
 *   coordinator remains exact-only);
 * - #373/#609/#605 inverse: a standing-role author name in `from` —
 *   exact OR a `<role>-<digits>` shard — may only be used by a same-role
 *   caller (exact coordinator for coordinator; same-role verifier/monitor
 *   role or shard for verifier/monitor; narrator never posts). All leading
 *   `@` prefixes are stripped before comparing (matching core
 *   normalizeMemberName), so `@@coordinator` etc. cannot bypass the gate;
 * - any other named identity (`worker`, a member name, a member shard):
 *   unconstrained, so worker instance member names (@alice wake routing)
 *   keep working.
 * Integrity hygiene against confused-model authorship, not a security
 * boundary — board.jsonl remains directly FS-writable.
 */
function assertBoardPostIdentity(
  from: string,
  source: unknown,
  boundCoordinatorMemberAuthor?: (author: string) => boolean,
): void {
  const raw = rawAgentValue(source);
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InputError("board_post denied: unknown agent identity");
  }
  const identity = raw.trim();
  const lower = identity.toLowerCase();
  const roleToken = agentTokens(identity).find((token) => STANDING_ROLE_AGENTS.has(token));
  // #375/#361: fanned subagent standing roles (verifier-N/monitor-N member
  // sessions, host agent still the singleton role) may post as their exact
  // member name. Coordinator stays exact-only; narrator shards are denied
  // outright below.
  const shardOfRole =
    roleToken === "verifier" || roleToken === "monitor"
      ? new RegExp(String.raw`^${roleToken}-\d+$`).test(lower)
      : false;
  if (roleToken !== undefined && lower !== roleToken && !shardOfRole) {
    throw new InputError(
      `board_post denied: agent ${boundedEcho(identity)} is not a bound standing-role identity`,
    );
  }
  // #238: the narrator is files-only (GT §4.1) — it may board_read and
  // view_write, but never post, even as itself. Frontmatter denies this
  // too, but custom-tool actions may not be permission-checked by the
  // host, so the tool itself refuses (mirroring the view/plan gates).
  if (lower === "narrator" || /^narrator-\d+$/.test(lower)) {
    throw new InputError("board_post denied: narrator is files-only and must never post to the board");
  }
  // #609: strip ALL leading `@` (core normalizeMemberName parity), not one.
  const author = from.trim().replace(/^@+/, "").toLowerCase();
  if (STANDING_ROLE_AGENTS.has(lower) || shardOfRole) {
    const role = roleToken ?? lower;
    const authorOk =
      author === lower ||
      ((role === "verifier" || role === "monitor") && new RegExp(String.raw`^${role}(-\d+)?$`).test(author)) ||
      (lower === "coordinator" &&
        standingRoleOfAuthor(author) === null &&
        boundCoordinatorMemberAuthor?.(author) === true);
    if (!authorOk) {
      throw new InputError(
        `board_post denied: agent ${lower} must post as ${lower}, not ${author === "" ? "<empty>" : boundedEcho(author)}`,
      );
    }
  }
  // #373/#605 inverse binding: standing-role AUTHOR names (exact or
  // shard forms) require a same-role caller. Narrator never posts, so any
  // narrator/narrator-N author is refused even for unbound records.
  const authorRole = standingRoleOfAuthor(author);
  const callerOwnsRole =
    authorRole !== null &&
    authorRole !== "narrator" &&
    (authorRole === "coordinator" ? lower === "coordinator" : roleToken === authorRole);
  if (authorRole !== null && !callerOwnsRole) {
    throw new InputError(
      `board_post denied: agent ${boundedEcho(identity)} must not post as standing role ${author}`,
    );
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
  return agentTokens(toolName).some((token, index, tokens) => SPAWN_TOKENS.has(token) || token === "automation" || (token === "opencode" && tokens[index + 1] === "session"));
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
  const lower = agent.trim().toLowerCase();
  // #384: narrator fan-out shards (narrator-1, …) are files-only too.
  return lower === "narrator" || /^narrator-\d+$/.test(lower);
}

/**
 * Narrator detection for DENY-direction hook checks (#238/#380): exact
 * identity via `agentOf`, plus exact candidates hidden in object-shaped
 * agent values (the same extraction the shell denial uses), plus any
 * deny-token `narrator` in those candidates (slashed/sharded shapes like
 * `team/narrator` or `narrator-x` — deny-direction only, never an allow).
 * Never throws.
 */
function eventIsNarrator(event: unknown): boolean {
  if (isNarratorAgentString(agentOf(event))) return true;
  if (agentNameCandidates(event).some((candidate) => isNarratorAgentString(candidate))) return true;
  return agentTokensForDeny(event).includes("narrator");
}

/**
 * Mutate `effect`/`denied` on the event when the host object allows it.
 * The two hook surfaces differ fundamentally (#286, binary-proven on
 * v2.6.6/v2.6.7 copy-back analysis + the Tier B1 live probe,
 * GROUND_TRUTH §9):
 *
 * - `permission.evaluate`: the host passes the ORIGINAL event object
 *   and its evaluator reads back `effect`. The mutation is honoured
 *   (narrator shell attempt under allow-all frontmatter was
 *   permission-rejected; worker control executed), so READ BACK here
 *   verifies the mutation took effect (#169). On
 *   frozen/non-extensible events or silent set failures the deny is
 *   loud (`[teamwork] WARN` through the guarded signal) instead of
 *   silently allowing execution.
 * - `tool.execute.before`: the host hands handlers a COPY and copies
 *   back only `tool`/`input`; `effect`/`denied` are discarded and the
 *   consumer reads only `tool`/`input`. Read-back on the copy therefore
 *   proves NOTHING on this surface (#286 false confidence) — the deny
 *   is unverified-by-construction here: it is still marked (defence in
 *   depth for any host that does honour it) but always emitted as a
 *   loud unverified WARN, and enforcement rests on the deterministic tool-body
 *   gates of teamwork-owned tools, never on this mutation. No wording
 *   in this file may claim execute.before enforcement.
 *
 * Never throws into the host (#150/#163).
 */
function markDenied(
  event: HookEvent,
  notes: string[],
  reason: string,
  hostCtx: unknown,
  surface: "permission.evaluate" | "tool.execute.before",
): void {
  const loudNotApplied = (detail: string): void => {
    loudSignal(
      hostCtx,
      "warn",
      `[teamwork] WARN: permission deny not applied (${detail}): ${reason} — this denial may not be enforced (deny mutation is honoured on permission.evaluate but observed not blocking on tool.execute.before, GROUND_TRUTH §9 2026-12-22)`,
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
    if (surface === "tool.execute.before") {
      notes.push(`deny marked unverified (tool.execute.before host discards effect/denied): ${reason}`);
      loudSignal(
        hostCtx,
        "warn",
        `[teamwork] WARN: tool.execute.before deny unverified (host discards effect/denied, copies back only tool/input): ${reason} — this denial may not block execution; enforcement rests on tool-body gates of teamwork-owned tools (GROUND_TRUTH §9 Tier B1, #286)`,
      );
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
 * `MEMBER_PATTERN` (2A lowercase member names), char-expressible caps
 * (role ≤32, member/now keys ≤24) match core maxima. Text maxLength values
 * set the schema character limit to the core persisted JSON string byte cap:
 * schema maxLength counts characters while runtime counts persisted JSON
 * string bytes, and characters ≤ persisted bytes, so the schema never
 * rejects runtime-valid input; escaped/multibyte enforcement stays in core. Member fields on
 * board_read/board_wait are pattern-enforced in the tool bodies too
 * (#417, requireValidMemberName) — core's lenient wake compare remains
 * only for legacy stored-author normalization (#241).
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
    maxLength: 24,
    description,
  };
}

/**
 * #982: board_read.member treats an empty/whitespace-only value as absent
 * (#155 split); its schema admits those runtime-valid blank forms (and valid
 * member names) without rejecting them.
 */
function memberOrBlankSchema(description: string): ToolInputSchema {
  return {
    type: "string",
    pattern: String.raw`^(?:\s*|[a-z0-9][a-z0-9_-]{0,23})$`,
    description,
  };
}

function sinceSeqSchema(description: string): ToolInputSchema {
  return { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description };
}

function viewEnumFields(): Record<string, ToolInputSchema> {
  return {
    state: { type: "string", enum: [...VIEW_STATES] },
    kind: { type: "string", enum: [...VIEW_KINDS] },
    severity: { type: "string", enum: [...VIEW_SEVERITIES] },
  };
}

/** §8 view top-level required list + scalar/nested shapes (advisory; core validates — enumerated objects are closed, #421). */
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
    description: "Narrator view artifact (§8 shape + optional SKILL fields, serialized <64KB); core validator is authoritative.",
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
    ],
    properties: {
      version: { description: "Non-empty string or finite number." },
      as_of_seq: { type: "integer", minimum: 0, maximum: 9007199254740991 },
      updated_at: { type: "string", minLength: 1 },
      headline: { type: "string", minLength: 1 },
      phase: {
        type: "object",
        required: ["label", "index", "total"],
        additionalProperties: false,
        properties: {
          label: { type: "string", minLength: 1 },
          index: { type: "integer", minimum: 0, maximum: 9007199254740991 },
          total: { type: "integer", minimum: 1, maximum: 9007199254740991 },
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
        additionalProperties: false,
        properties: {
          frames: {
            type: "array",
            minItems: 2,
            maxItems: 24,
            items: { anyOf: [{ type: "string" }, { type: "object" }] },
          },
        },
      },
      feedback_ack: {
        type: "object",
        description: "Optional host SKILL ack: board seq acknowledged and the coordinator's note.",
        required: ["through_seq", "text"],
        additionalProperties: false,
        properties: {
          through_seq: { type: "integer", minimum: 0, maximum: 9007199254740991 },
          text: { type: "string", minLength: 1 },
        },
      },
      now: {
        type: "object",
        description: "Optional host SKILL per-member status: member -> non-empty text.",
        minProperties: 1,
        propertyNames: { pattern: MEMBER_PATTERN.source, minLength: 1, maxLength: 24 },
        additionalProperties: { type: "string", minLength: 1 },
      },
    },
    additionalProperties: false,
  };
}

/** §8 plan top-level required list + scalar shapes (advisory; core validates — enumerated objects are closed, #421). */
function planSchema(): ToolInputSchema {
  return {
    type: "object",
    description: `Coordinator plan artifact (§8 shape, serialized at most ${MAX_PLAN_BYTES} bytes); core validator is authoritative.`,
    required: ["goal", "tasks", "threads"],
    properties: {
      goal: {
        type: "object",
        required: ["title", "line"],
        additionalProperties: false,
        properties: {
          title: { type: "string", minLength: 1, description: "4-8 words." },
          line: { type: "string", minLength: 1, description: "At most 12 words." },
        },
      },
      tasks: {
        type: "object",
        minProperties: 1,
        description: "Non-empty member->non-empty-string record (keys are member names, #419).",
        propertyNames: { pattern: MEMBER_PATTERN.source, minLength: 1, maxLength: 24 },
        additionalProperties: { type: "string", minLength: 1 },
      },
      threads: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          required: ["id", "title", "goal", "tasks"],
          additionalProperties: false,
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
    additionalProperties: false,
  };
}

function registerTools(
  ctx: unknown,
  editor: ToolEditor,
  alreadyRegistered: Set<string> = new Set(),
  toolExecuteRegistry: ToolExecuteRegistry = new Map(),
  setupState: PluginSetupState = createSetupState(),
): void {
  editor.namespace({
    name: "teamwork",
    description: "Teamwork swarm tools: run lifecycle + shared board (§4.1).",
  });
  // Setup-captured caller location for workflow `inherit` workspaces
  // (§3.4b): `ctx.location.project.directory`/`directory` at registration.
  const setupLocationDir = resolveCwd(ctx);
  // #295/#818: remember the execute fn for workflow `call_tool` dispatch ONLY
  // after the host editor accepts the definition. The setup safeEditor
  // signals rejection by returning `false` (it already recorded the loud
  // failure); a raw editor may instead throw. Either way the tool must not
  // stay callable in this setup's registry — UNLESS this same setup already
  // registered it on an earlier transform fire (#293 duplicate-rejecting
  // re-fire), in which case the host catalog still holds fire #1's tool.
  // Registries are per setup (#818): a rejection never prunes another setup's
  // handlers. Residual (#295): a host that silently skips an invalid def while
  // `add()` returns normally gives no signal on the void API, so that path
  // remains undetectable here (binary log only) — not claimed fixed. Re-fired transforms overwrite the same entries (idempotent, R7).
  const addAndRegister = (def: ToolDefinition): void => {
    let accepted: unknown;
    try {
      accepted = (editor.add as (tool: ToolDefinition) => unknown)(def);
    } catch {
      if (!alreadyRegistered.has(def.name)) toolExecuteRegistry.delete(def.name);
      return;
    }
    if (accepted === false) {
      if (!alreadyRegistered.has(def.name)) toolExecuteRegistry.delete(def.name);
      return;
    }
    toolExecuteRegistry.set(def.name, def.execute);
    alreadyRegistered.add(def.name);
  };

  addAndRegister({
    name: "ping",
    description:
      "No-op scaffold tool: replies pong. Shipped subagent frontmatter denies ping for every subagent role; the tool body refuses those callers too (#659).",
    input: {
      type: "object",
      properties: {
        message: {
          type: "string",
          maxLength: MAX_PING_MESSAGE_CHARS,
          description: `Optional message to echo after pong (at most ${MAX_PING_MESSAGE_CHARS} characters, #402).`,
        },
      },
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["message"]);
        assertNotDeniedByFrontmatter("ping", callCtx, SWARM_SUBAGENT_ROLES);
        assertNotBoundMemberSession(setupState, "ping", callCtx, resolveCwd(ctx));
        const message = optionalString(record, "message");
        if (message !== undefined && unicodeCodePointLength(message) > MAX_PING_MESSAGE_CHARS) {
          throw new InputError(`message must be at most ${MAX_PING_MESSAGE_CHARS} characters (got ${unicodeCodePointLength(message)})`);
        }
        return textResult(message ? `pong:${message}` : "pong");
      }),
  });

  addAndRegister({
    name: "run_create",
    description:
      "Create a teamwork run for the current project. Returns { runId, path } as JSON. Shipped subagent frontmatter denies run_create for every subagent role; the tool body refuses those callers too (#659).",
    input: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          maxLength: MAX_GOAL_BYTES,
          description: `Optional run goal recorded in run.json (runtime at most ${MAX_GOAL_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
        },
      },
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["goal"]);
        assertNotDeniedByFrontmatter("run_create", callCtx, SWARM_SUBAGENT_ROLES);
        assertNotBoundMemberSession(setupState, "run_create", callCtx, resolveCwd(ctx));
        const goal = optionalString(record, "goal");
        const handle = createRun(resolveCwd(ctx), goal === undefined ? {} : { goal });
        return jsonResult({ runId: handle.runId, path: handle.runDir });
      }),
  });

  addAndRegister({
    name: "run_list",
    description:
      "List runs for the current project (#389). Returns JSON {runs, corrupt}: runs is the valid run records; corrupt entries {runId, runDir, code, error} surface runs with missing/invalid run.json instead of silently hiding them (the CLI status parity core listRunsDetailed provides — plugin callers must not mistake a corrupt run for an absent one). Shipped subagent frontmatter denies run_list for every subagent role; the tool body refuses those callers too (#659).",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, []);
        assertNotDeniedByFrontmatter("run_list", callCtx, SWARM_SUBAGENT_ROLES);
        assertNotBoundMemberSession(setupState, "run_list", callCtx, resolveCwd(ctx));
        return jsonResult(listRunsDetailed(resolveCwd(ctx)));
      }),
  });

  addAndRegister({
    name: "board_post",
    description:
      "Append a message to a run's shared board. Mentions in text (@name/@all) are the §4.1 doorbell; @#channel wakes subscribers to that channel from any channel (@#main is refused — use @all). Standing-role agents (coordinator/monitor/verifier) must post as themselves (#113); the narrator is files-only and is denied (#238); unknown/sharded agent identities are refused (#168); workers post under their instance member name. With no channel, the post lands in the author member's first/home channel (its first subscribed channel, else main). Tier 3C first-touch session binding applies to registered authors: an unbound member binds to this session, a different live session is refused, and a killed member cannot post.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        from: { type: "string", pattern: MEMBER_PATTERN.source, minLength: 1, maxLength: 24, description: "Author member name." },
        text: {
          type: "string",
          minLength: 1,
          maxLength: MAX_BOARD_TEXT_BYTES,
          description: `Message text (non-empty, at most ${MAX_BOARD_TEXT_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
        },
        kind: {
          type: "string",
          enum: ["message", "done"],
          description:
            'Post kind (default "message"). "done" posts a structured completion via core doneMessage: kind "done", mentions ["coordinator"], text prefixed "[done] " when absent (#213).',
        },
        channel: homeChannelNameSchema(
          'Optional home channel for this post (#318/#588). When omitted, defaults to the author member\'s first/home channel (first subscribed channel), else "main". The channel must exist in the registry and not be archived (#634). @#channel text addresses wake subscribers to that channel from any home channel; mentionsOnly:false members wake on any post homed in a visible channel.',
        ),
      },
      required: ["runId", "from", "text"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "from", "text", "kind", "channel"]);
        const runId = requireRunId(record);
        const from = requireValidMemberName(requireNonEmptyString(record, "from"), "from");
        const text = requireNonEmptyString(record, "text");
        const kind = optionalString(record, "kind");
        const homeChannel = optionalHomeChannel(record);
        if (kind !== undefined && kind !== "message" && kind !== "done") {
          throw new InputError(`kind must be "message" or "done": ${boundedEcho(kind)}`);
        }
        // #622/#981: the schema maxLength counts characters while core
        // enforces MAX_BOARD_TEXT_BYTES persisted JSON string bytes (and kind "done" adds the
        // "[done] " prefix via doneMessage). Enforce the exact persisted
        // payload cap BEFORE first-touch binding or any other side effect.
        const persistedText =
          kind === "done" && !text.startsWith("[done]") ? `[done] ${text}` : text;
        const persistedBytes = persistedJsonStringBytes(persistedText);
        if (persistedBytes > MAX_BOARD_TEXT_BYTES) {
          const label = kind === "done" ? "done message text" : "message text";
          throw new InputError(
            `${label} must be at most ${MAX_BOARD_TEXT_BYTES} bytes (persisted JSON string bytes, got ${persistedBytes})`,
          );
        }
        // #1137: a coordinator-role swarm member spawned under its own
        // non-reserved name (wire-consistently path; existing spawn-denial
        // contract keeps role coordinator creatable) may author as itself
        // when bound to this session.
        assertBoardPostIdentity(from, callCtx, (author) => {
          const entry = registryMemberEntry(runDirFor(ctx, runId), author).member;
          if (entry?.role.trim().toLowerCase() !== "coordinator") return false;
          const sessionID = callSessionID(callCtx);
          if (entry.sessionID !== null) return sameSessionID(entry.sessionID, sessionID);
          return sessionID !== null;
        });
        const runDir = runDirFor(ctx, runId);
        assertBoardPostStandingRoleBinding(setupState, runDir, from, callCtx, resolveCwd(ctx));
        // #588: absent channel defaults to author channels[0]; explicit wins.
        const { authorEntry, resolvedHomeChannel } = preflightBoardPost(runDir, from, homeChannel, persistedText, kind === "done");
        // #937: refuse role="narrator" before first-touch binding or append.
        if (authorEntry.member?.role.trim().toLowerCase() === "narrator") {
          throw new InputError("board_post denied: narrator is files-only and must never post to the board");
        }
        // Tier 3C first-touch binding (§Q3): preflight/verify before append
        // (different session or killed errors), but persist the binding only
        // AFTER appendBoardMessage succeeds (#1270) so a failed board write
        // leaves no member/session side effect.
        const bindingPlan = planFirstTouchBinding(runDir, from, callCtx, "error", resolveCwd(ctx));
        // Tier 3E-A (#213): kind "done" reaches core's structured done post
        // end-to-end (author rules above apply unchanged — identity and
        // first-touch binding preflight run before either append). Both
        // message and done forms carry the resolved home channel.
        const boardInput = kind === "done" ? doneMessage(text, from, resolvedHomeChannel) : { from, text, channel: resolvedHomeChannel };
        let message: BoardMessage;
        if (bindingPlan.action === "bind" || bindingPlan.action === "refresh") {
          const atomic = appendBoardMessageWithFirstTouchBinding(runDir, boardInput, { member: from, sessionID: bindingPlan.sessionID ?? "", agent: bindingPlan.agent });
          message = atomic.message;
          registerBoundSessionID(setupState, atomic.member.sessionID ?? "", atomic.member.name);
        } else {
          message = appendBoardMessage(runDir, boardInput);
          commitFirstTouchBindingPlan(setupState, runDir, bindingPlan);
        }
        // Best-effort author receipt: the post already landed, so a
        // registry write failure never fails it (board is truth).
        const postReceiptFailures: string[] = [];
        try {
          if (authorEntry.member !== null) {
            bestEffortUpdateMember(runDir, from, { lastPostSeq: message.seq, state: "working" }, postReceiptFailures);
          }
        } catch (error) {
          postReceiptFailures.push(errorMessage(error));
        }
        reportBestEffortFailures(ctx, "board_post receipt", postReceiptFailures);
        return jsonResult(message);
      }),
  });

  addAndRegister({
    name: "board_read",
    description:
      "Read board messages as JSON. Visibility is NOT wake-filtered (#251): peer briefs are returned by seq. agy read_board params: limit (default 20) bounds results; since returns the oldest messages after that seq; seqs returns exactly those seqs ignoring since/limit (missing seqs omitted); status returns the member roster instead of messages. Legacy sinceSeq is an alias of since. Without since/sinceSeq the most recent `limit` messages are returned; with one, the oldest `limit` after it. With no channel, a member reads its own view — posts homed in main plus its subscribed channels (coordinator/narrator/monitor standing roles see every channel); callers with no member record keep the all-channels view. Explicit channel selects one home channel, and \"*\" reads every channel. With a non-empty member, each message additionally carries a boolean `wakes` field (does it wake that member, §4.1 doorbell?). An empty/whitespace-only member is treated as absent (#155 split). Tier 3C: reads never bind a session, but a member-filtered read by the bound (or an unbound) session best-effort advances that member's lastReadSeq receipt (explicit channel-filtered/seqs/status reads do not).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        sinceSeq: sinceSeqSchema("Legacy alias of since: only messages with seq > sinceSeq."),
        since: sinceSeqSchema("Return the oldest messages after this sequence number, rather than the most recent ones."),
        limit: {
          type: "integer",
          minimum: 0,
          description: "Most messages to return. Default: 20.",
        },
        seqs: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          description:
            "Return exactly these messages, by sequence number, ignoring since and limit. A number that names no message is left out.",
        },
        status: {
          type: "boolean",
          description:
            "Return the roster instead of messages: each member's state, what it is parked on, and its last post. Only for a member whose instructions say to use it.",
        },
        member: memberOrBlankSchema(
          "Optional member name; when present, annotate each message with `wakes` for that member and use that member's default channel view. Omit to use the caller's bound member view when available, else every channel. Empty/whitespace-only is treated as absent.",
        ),
        channel: {
          type: "string",
          description:
            'Optional channel selection (#318/#588): a channel name returns only posts homed there; "*" returns every channel. Omitted = the member\'s own view (main plus subscribed channels; standing roles see every channel), or every channel when no member/caller record exists. A channel-filtered member read does not advance lastReadSeq.',
        },
      },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, [
          "runId",
          "sinceSeq",
          "since",
          "limit",
          "seqs",
          "status",
          "member",
          "channel",
        ]);
        const runId = requireRunId(record);
        const sinceSeq = optionalSinceSeq(record);
        const since =
          Object.hasOwn(record, "since") && record["since"] !== undefined
            ? requireSinceSeq(record, "since")
            : undefined;
        if (sinceSeq !== undefined && since !== undefined && sinceSeq !== since) {
          throw new InputError("since and sinceSeq must agree when both are given");
        }
        const cursor = since ?? sinceSeq;
        const limit = optionalBoardReadLimit(record);
        const seqs = optionalBoardReadSeqs(record);
        const statusMode = optionalBooleanField(record, "status") ?? false;
        const member = optionalString(record, "member");
        // #318/#588: optional home-channel selection ("*" = every channel;
        // absent = member own view / legacy all-channels without a record).
        const channelFilter = optionalChannelFilter(record);
        const runDir = runDirFor(ctx, runId);
        // #155/#251 split: board_read is the VISIBILITY view — wake-filtered
        // reads are board_wait's job. A present-but-empty/whitespace member
        // is treated as absent (documented): no `wakes` annotation without
        // a member, no filtering by that blank value. With no explicit
        // member, a caller session bound to a member still gets that
        // member's own view (#588); unbound/anonymous callers keep "*".
        const explicitMember = member !== undefined && member.trim() !== "";
        let memberEntry: ReturnType<typeof registryMemberEntry> | null = null;
        if (explicitMember) {
          requireValidMemberName(member, "member");
          // Core validates the wake member even on an empty filtered result
          // ("@" -> invalid_input -> ERROR), matching the pre-#318 contract.
          wakesMember({ text: "" }, member);
          memberEntry = registryMemberEntry(runDir, member);
          assertCoordinatorReceiptBindingVeto(setupState, runDir, member, callCtx, resolveCwd(ctx));
        }
        // #1160: status returns the roster instead of messages.
        if (statusMode) {
          return jsonResult(boardReadRoster(runDir));
        }
        const viewMember = explicitMember
          ? (memberEntry?.member ?? null)
          : callerBoundMember(runDir, callCtx);
        let messages;
        if (seqs !== undefined) {
          // Exact sequence pulls ignore since/limit.
          const wanted = new Set(seqs);
          const all = readBoardForMemberView(runDir, channelFilter, 0, viewMember);
          messages = all.filter((message) => wanted.has(message.seq));
        } else if (cursor !== undefined) {
          // since/sinceSeq: oldest messages after the cursor, bounded by limit.
          const read = readBoardForMemberView(runDir, channelFilter, cursor, viewMember);
          messages = read.slice(0, limit);
        } else {
          // Default: the most recent `limit` messages (default 20).
          const read = readBoardForMemberView(runDir, channelFilter, 0, viewMember);
          messages = limit === 0 ? [] : read.slice(-limit);
        }
        if (!explicitMember) {
          return jsonResult(messages);
        }
        // Tier 3C read receipt (best-effort, never gates visibility and
        // never binds): advance lastReadSeq only when this session is the
        // member's bound session or the member is still unbound — a read
        // by a different session must not advance someone else's receipt.
        const readReceiptFailures: string[] = [];
        try {
          // #318: a channel-filtered read must not advance the global
          // lastReadSeq receipt past unreturned channels' messages; exact
          // seqs pulls likewise must not skip unrelated messages (#1160).
          if (
            seqs === undefined &&
            messages.length > 0 &&
            (channelFilter === undefined || channelFilter === "*")
          ) {
            const current = memberEntry?.member ?? null;
            const sessionID = callSessionID(callCtx);
            const sessionMatches =
              current !== null &&
              (current.sessionID === null || sameSessionID(sessionID, current.sessionID));
            // #381 (receipt side): the coordinator record never binds a
            // session, so "unbound" alone would let ANY session advance
            // the coordinator's lastReadSeq — a stall-detection input.
            // Visibility stays open; only the coordinator receipt write
            // is restricted to the coordinator caller / its bound session.
            const memberKey = member.trim().replace(/^@+/, "").toLowerCase();
            const coordinatorReceiptOk =
              memberKey !== "coordinator" ||
              isCoordinatorAgent(callCtx) ||
              (current !== null && sameSessionID(current.sessionID, sessionID));
            if (current !== null && sessionMatches && coordinatorReceiptOk) {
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
        reportBestEffortFailures(ctx, "board_read receipt", readReceiptFailures);
        // Wake annotation uses the member's registry-derived options (the
        // same derivation board_wait parks on), not the legacy defaults.
        const wakeOptions = wakeOptionsOfMember(memberEntry?.member ?? null, memberEntry?.channels);
        return jsonResult(
          messages.map((message) => ({ ...message, wakes: wakesMember(message, member, wakeOptions) })),
        );
      }),
  });

  addAndRegister({
    name: "board_wait",
    description:
      "Blocking wait (Tier 3C park): long-polls for messages that wake member after sinceSeq (§4.1 doorbell: @own/@prefix/@all/@#channel, never own posts) for up to timeoutMs (default 25000; 0 = single snapshot, the old non-blocking behavior). Returns JSON {outcome, messages, headSeq}: outcome wake (messages non-empty; headSeq is the last returned seq), timeout (deadline; re-call with sinceSeq=headSeq to keep parking — the re-call loop is yours, do not busy-poll board_read instead), killed (member state killed in the registry), or aborted (host AbortSignal). This is the wake-filtered view, unlike board_read visibility. Optional mentionsOnly (#321, agy swarm_wait mentions_only): absent = registry-derived; false = wake on ANY post in subscribed channels (own posts still excluded — the dormant-monitor revival watcher park); true = mentions-only regardless of registry. The narrator (files-only, never posts) never parks — every narrator identity shape (string/object/sharded/slashed) and every wait-as-narrator-member is denied (#380/#384); empty/missing member yields ERROR content. Reserved pseudo-members: member all is always denied, and member coordinator only for the coordinator caller (agent coordinator or a session bound to the coordinator record) — arbitrary sessions cannot consume coordinator wakes or mutate its receipts (#381). Registered members first-touch-bind to this session (a different live session is refused).",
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
        channel: {
          type: "string",
          description:
            'Optional home-channel scope (#318): only wake on posts homed in this channel ("*" or omitted = every channel). The timeout headSeq cursor still advances over the full snapshot.',
        },
        mentionsOnly: {
          type: "boolean",
          description:
            "Wake filter override (#321): false wakes on any post in subscribed channels (own posts excluded; used for the dormant-monitor revival park — narrator identities are always denied, #384), true forces mentions-only. Absent = registry-derived.",
        },
      },
      required: ["runId", "member", "sinceSeq"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "member", "sinceSeq", "timeoutMs", "channel", "mentionsOnly"]);
        const runId = requireRunId(record);
        const member = requireValidMemberName(requireNonEmptyString(record, "member"), "member");
        const sinceSeq = requireSinceSeq(record);
        const timeoutMs = optionalTimeoutMs(record);
        const channelFilter = optionalChannelFilter(record);
        const mentionsOnlyInput = Object.hasOwn(record, "mentionsOnly") ? record["mentionsOnly"] : undefined;
        if (mentionsOnlyInput !== undefined && typeof mentionsOnlyInput !== "boolean") {
          throw new InputError(`mentionsOnly must be a boolean: ${boundedEcho(mentionsOnlyInput)}`);
        }
        // #238/#321/#384: the narrator is files-only (GT §4.1) and never
        // parks (one-shot contract: coordinator-driven refresh, no wait).
        // #380 remainder: the deny must see through EVERY identity shape —
        // object-shaped agents ({name:"narrator"}), fan-out shards
        // (narrator-1), and slashed/lookalike forms (team/narrator) all
        // count, via the deny-direction candidate/token extraction the
        // hooks use. Waiting AS a narrator member is denied on the same terms.
        const targetKey = member.trim().replace(/^@+/, "").toLowerCase();
        if (
          eventIsNarrator(callCtx) ||
          agentTokensForDeny(callCtx).includes("narrator") ||
          isNarratorAgentString(targetKey)
        ) {
          throw new InputError("board_wait denied: narrator is files-only and must not wait on the board");
        }
        const runDir = runDirFor(ctx, runId);
        // #937: refuse role="narrator" members before first-touch binding or parking.
        if (registryMemberEntry(runDir, member).member?.role.trim().toLowerCase() === "narrator") {
          throw new InputError("board_wait denied: narrator is files-only and must not wait on the board");
        }
        // #381: reserved pseudo-members are refused as members forever
        // (core RESERVED_MEMBER_NAMES), so no session may wait AS them:
        // "all" is never waitable (it is the broadcast doorbell, not a
        // member), and "coordinator" is waitable only by the legitimate
        // coordinator caller (agent `coordinator`, or a session bound to
        // the coordinator registry record). Any other session waiting as
        // coordinator previously consumed coordinator wakes AND mutated
        // its receipts (lastReadSeq/parkedSinceSeq/state) corruptly —
        // denied here, before binding, parking, or any receipt write.
        if (targetKey === "all") {
          throw new InputError(
            'board_wait denied: member "all" is a reserved broadcast pseudo-member, not a waitable member',
          );
        }
        if (targetKey === "coordinator") {
          const callerMember = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
          // #655: a bound non-coordinator member's binding vetoes its
          // claimed coordinator agent (spawn doctrine, all gates).
          const coordinatorClaimVetoed =
            isCoordinatorAgent(callCtx) && callerMember !== null && callerMember.name !== "coordinator";
          const coordinatorAuthorized =
            (isCoordinatorAgent(callCtx) && !coordinatorClaimVetoed) || callerMember?.name === "coordinator";
          if (!coordinatorAuthorized) {
            const agent = agentOf(callCtx);
            const agentLabel = agent === "" ? "<unknown>" : boundedEcho(agent);
            let denialReason: string;
            if (coordinatorClaimVetoed && callerMember !== null) {
              denialReason = `board_wait denied: bound member ${callerMember.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not wait as member "coordinator"; the binding is the authority`;
            } else {
              denialReason = `board_wait denied: only the coordinator may wait as member "coordinator" (agent: ${agentLabel})`;
            }
            throw new InputError(denialReason);
          }
        }
        // #1090: a pre-aborted wait returns before first-touch binding or
        // writing the park receipt so a cancelled call never mutates members.json.
        if (callAborted(callCtx)) {
          return jsonResult({ outcome: "aborted", messages: [], headSeq: sinceSeq });
        }
        // Tier 3C first-touch binding (§Q3 fallback): an unbound registered
        // member binds to this session; a different live session is a hard
        // ERROR. A killed member is NOT an error here — the loop answers
        // with the killed outcome below. #1270: binding and the waiting
        // park receipt are applied only AFTER the first board snapshot read
        // succeeds, so a corrupt/missing board returns ERROR without
        // persisting a binding or bogus parkedSinceSeq receipt.
        let binding: { member: MemberRecord | null; killed: boolean } | null = null;
        const receiptFailures: string[] = [];
        // #440: collected receipt failures are reported (loud signal)
        // before every outcome return below — previously the array was
        // written but never read, so receipt failures vanished.
        const reportReceipts = (): void => {
          if (receiptFailures.length === 0) return;
          reportBestEffortFailures(ctx, "board_wait receipt", receiptFailures);
          receiptFailures.length = 0;
        };
        // Long-poll loop (§3.3): first check is immediate (timeoutMs=0 is
        // exactly one snapshot), then every 250ms until the deadline.
        // Outcome precedence per poll: aborted > killed > wake > timeout.
        // Wake options come from core's registry-derived messagesFor
        // overload (3A); the kill check re-reads the registry each poll
        // (legacy unregistered members skip it). This execute never
        // rejects: guard() converts any failure into ERROR content.
        const deadline = Date.now() + timeoutMs;
        // #372 breaker state for this (run, member, caller session); a
        // suppressed @all episode in this call is flagged on the timeout
        // return so the suppression is diagnosable, never silent.
        const allBreaker = allWakeBreakerFor(setupState, runDir, targetKey, callCtx);
        let suppressedAllEpisode = false;
        for (;;) {
          if (callAborted(callCtx)) {
            reportReceipts();
            return jsonResult({ outcome: "aborted", messages: [], headSeq: sinceSeq });
          }
          // #737/#962: a workflow parked here via call_tool must wake promptly
          // when its owning record is cancelled, settled (including an
          // abandoned nested call after host timeout), or its budget scope
          // expires, not wait out the full park timeout before cleanup can
          // remove sessions — and never mutate receipts post-settle.
          const activeWorkflow = currentWorkflowRecord();
          if (
            activeWorkflow?.cancelled === true ||
            activeWorkflow?.settled === true ||
            budgetScopeCancelled()
          ) {
            reportReceipts();
            return jsonResult({ outcome: "aborted", messages: [], headSeq: sinceSeq });
          }
          const registryView = registryMemberEntry(runDir, member);
          const current = registryView.member;
          if (current !== null && current.state === "killed") {
            reportReceipts();
            return jsonResult({ outcome: "killed", messages: [], headSeq: sinceSeq });
          }
          // One board snapshot per poll drives BOTH the wake set and the
          // timeout headSeq: a post landing between two separate reads
          // could otherwise be skipped forever by the exclusive timeout
          // cursor (`sinceSeq=headSeq` on re-call).
          const snapshot = readBoard(runDir, sinceSeq);
          if (binding === null) {
            // #1270: first successful board read precedes any persisted
            // binding/receipt side effect.
            binding = applyFirstTouchBinding(setupState, runDir, member, callCtx, "outcome");
            if (binding.killed) {
              reportReceipts();
              return jsonResult({ outcome: "killed", messages: [], headSeq: sinceSeq });
            }
            // Park entry (best-effort): a registered member is now
            // `waiting`, parked at the sinceSeq it is waiting past. Receipt
            // write failures never fail the wait — the board is truth.
            if (binding.member !== null) {
              bestEffortUpdateMember(
                runDir,
                member,
                { state: "waiting", parkedSinceSeq: sinceSeq },
                receiptFailures,
              );
            }
          }
          // #318: optional home-channel scope over the SAME snapshot (the
          // timeout headSeq below still derives from the full snapshot, so
          // the re-call cursor invariant holds for filtered waits too).
          const wakeSnapshot =
            channelFilter !== undefined && channelFilter !== "*"
              ? snapshot.filter(
                  (m) => normalizeChannelKey(m.channel ?? "main") === channelFilter,
                )
              : snapshot;
          // #321: explicit mentionsOnly overrides the registry-derived
          // filter (channels, all-channel standing visibility and registry
          // channel state still derive from the member record/registry).
          const baseWakeOptions = wakeOptionsOfMember(current, registryView.channels);
          const effectiveWakeOptions: WakesMemberOptions | undefined =
            mentionsOnlyInput === undefined
              ? baseWakeOptions
              : {
                  ...(baseWakeOptions ?? { subscribedChannels: ["main"] }),
                  mentionsOnly: mentionsOnlyInput,
                };
          const messages = messagesFor(member, wakeSnapshot, sinceSeq, undefined, effectiveWakeOptions);
          if (messages.length > 0) {
            // #372: classify the episode BEFORE delivering/receipting.
            // An @all-only episode beyond the consecutive budget — or an
            // identical (from, text) repeat of the last delivered
            // @all-only episode — is suppressed: no wake return, no
            // receipt advance; the park falls through to the deadline
            // poll below (timeout headSeq still scans past it).
            const allOnlyEpisode = messages.every((message) =>
              isAllOnlyWake(message, targetKey, effectiveWakeOptions),
            );
            const signature = allOnlyEpisode ? allWakeEpisodeSignature(messages) : null;
            const deduped = allOnlyEpisode && signature !== null && signature === allBreaker.lastAllSignature;
            const overBudget =
              allOnlyEpisode && allBreaker.consecutiveAllWakes >= BOARD_WAIT_MAX_CONSECUTIVE_ALL_WAKES;
            if (deduped || overBudget) {
              suppressedAllEpisode = true;
            } else {
              if (allOnlyEpisode) {
                allBreaker.consecutiveAllWakes += 1;
                allBreaker.lastAllSignature = signature;
              } else {
                // Any direct/channel/any-post wake breaks the ack loop.
                allBreaker.consecutiveAllWakes = 0;
                allBreaker.lastAllSignature = null;
              }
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
              reportReceipts();
              return jsonResult({ outcome: "wake", messages, headSeq: maxSeq });
            }
          }
          const now = Date.now();
          if (now >= deadline) {
            // headSeq from the SAME snapshot the wake scan just checked:
            // every post up to it was scanned and did not wake this member
            // (or was breaker-suppressed, #372 — flagged below).
            const last = snapshot.at(-1);
            reportReceipts();
            return jsonResult({
              outcome: "timeout",
              messages: [],
              headSeq: last !== undefined ? last.seq : sinceSeq,
              ...(suppressedAllEpisode ? { breaker: "all-ack-loop" } : {}),
            });
          }
          await sleepMs(Math.min(BOARD_WAIT_POLL_MS, deadline - now));
        }
      }),
  });

  addAndRegister({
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
        const runDir = runDirFor(ctx, runId);
        assertViewWriteBindingVeto(setupState, runDir, agent, callCtx, resolveCwd(ctx));
        writeView(runDir, view);
        return jsonResult({ ok: true, runId });
      }),
  });

  addAndRegister({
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
        const runDir = runDirFor(ctx, runId);
        // #655: binding is the authority — a session bound to a
        // non-coordinator member does not gain plan_write by claiming
        // the coordinator agent (mirrors assertSpawnAllowed). A bound
        // coordinator record is not vetoed.
        const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        if (boundCaller !== null && boundCaller.name !== "coordinator") {
          throw new InputError(
            `plan_write denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not write plan as coordinator; the binding is the authority, only the coordinator may write plan.json`,
          );
        }
        writePlan(runDir, plan);
        return jsonResult({ ok: true, runId });
      }),
  });

  addAndRegister({
    name: "swarm_add",
    description:
      "Create swarm member(s) and their host sessions (Tier 3D1, §3.4): coordinator caller only (#377, tool-body gate — bound members, swarm-role agents, and any other identity are refused). Registers the member, creates its workspace, opens a bound session (declared binding), posts the `@name <brief>` board brief as coordinator, then prompts the session with the brief. Fan out with tasks/n (integer 1..16): names become name-1..name-n. A string-array tasks (1..16 slices) shards as name-1..name-L always, appending `\\n\\n<slice>` to each worker's brief; when both tasks and n are given they must agree. An existing unbound member resumes (retry after a workspace/session.create failure), and an identical retry of a partially failed fan-out resumes already-bound members in place (`resumed:true`, no duplicate brief/session) so the retry reaches the failed member (#388); a bound member under a different brief is still refused, while a bound member whose brief post never landed is recovered by posting the brief and prompting its session (#594). fork accepts a roster string naming `coordinator` (the caller session) or an existing bound member of this run, or {fromMember|sessionID}, and prepends the source session's recent context (last 20 messages) to the prompt. Optional effort (Tier 3E-A, #235) resolves to a model variant verified against the live ctx.model.list() roster for the explicit model (or, when model is omitted, the caller/coordinator session's model, else ctx.model.default()) and is passed to session.create + the registry declaration. When model is omitted entirely the member inherits the caller/coordinator session's model at add-time (#330, via session.get/context; host default only when unresolvable). Returns JSON {members:[{name,sessionID,workspace,workspaceMode,createdSeq,model?}]} where createdSeq is the brief post seq and model is the resolved model when one was determined.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Base member name (fan-out appends -1..-n)."),
        brief: { type: "string", minLength: 1, maxLength: MAX_BOARD_TEXT_BYTES, description: "Brief text posted as `@name <brief>` and prompted to the new session (the posted form is byte-capped; enforced in the tool body, #400)." },
        role: { type: "string", pattern: ROLE_NAME_PATTERN.source, minLength: 1, maxLength: 32, description: "Agent/role name (default worker; at most 32 characters, mirroring core ROLE_PATTERN); host validates custom agents loudly." },
        model: {
          ...modelSchema(),
          description:
            "Model pin/selector: a model name listed by the live models action (or its display name), or {id, providerID, variant?}. Leave unset to use the caller/coordinator model.",
        },
        effort: { type: "string", minLength: 1, description: "Effort level resolved to a verified model variant for the resolved model (explicit model, else caller/coordinator model, else ctx.model.default()); requires a resolvable model and a live model list (#235)." },
        quotaRemaining: { type: "number", minimum: 0, description: "Caller-supplied allowance number (#337 degraded gate + #383 declared total): as a gate input it is the caller-REPORTED remaining allowance (0 refuses unless useCredits/creditsAvailable); the same value is stored on the member as its operator-declared TOTAL token allowance (monitor_wait posts `@member [quota]` when cumulative spend reaches it; not host quota — no host surface exists, and no number is fabricated). Omit when unknown." },
        useCredits: { type: "boolean", description: "Permit proceeding on credits when quotaRemaining is exhausted (#337)." },
        creditsAvailable: { type: "boolean", description: "Alias permit: credits are available when quotaRemaining is exhausted (#337)." },
        workspace: workspaceModeSchema(),
        channels: {
          type: "array",
          items: channelNameSchema("Subscribed channel name."),
          maxItems: MAX_MEMBER_CHANNELS,
          description: `Explicit channel subscriptions (at most ${MAX_MEMBER_CHANNELS} channels, mirroring core MAX_MEMBER_CHANNELS).`,
        },
        tasks: {
          description:
            "Fan-out: integer count 1..16 (names name-1..name-n only when above 1), or a string array of 1..16 per-worker task slices (names name-1..name-L always; each shard brief gets a blank line plus its slice). When both tasks and n are given they must agree.",
          anyOf: [
            { type: "integer", minimum: 1, maximum: 16, description: "Fan-out count (alias of n)." },
            {
              type: "array",
              minItems: 1,
              maxItems: 16,
              items: { type: "string", minLength: 1 },
              description: "Per-worker task slices; each shard brief appends a blank line plus its slice.",
            },
          ],
        },
        n: { type: "integer", minimum: 1, maximum: 16, description: "Fan-out count (alias of tasks)." },
        fork: {
          description:
            "Optional fork source: a roster string (`coordinator` = the caller session, or an existing bound member name of this run), or an object {fromMember?, sessionID?} whose omitted fields fall back to the caller in that order (fromMember member, else caller session). A present-but-empty field is an error, never a fallback (#428).",
          anyOf: [
            { type: "string", minLength: 1, description: "Roster name: `coordinator` (caller session) or an existing bound member of this run." },
            {
              type: "object",
              properties: {
                fromMember: memberSchema("Fork source member name."),
                sessionID: { type: "string", minLength: 1, description: "Fork source host session id." },
              },
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["runId", "name", "brief"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "name", "brief", "role", "model", "effort", "workspace", "channels", "quotaRemaining", "tasks", "n", "fork", "useCredits", "creditsAvailable"]);
        const runId = requireRunId(record);
        const runDir = runDirFor(ctx, runId);
        // #322 spawn gate (before fork/effort host reads and any creation):
        // bound members and swarm-role agents must not spawn via this tool.
        const callerSpawnDepth = assertSpawnAllowed(setupState, runDir, callCtx, "swarm_add", resolveCwd(ctx));
        // #377 positive authorization: swarm_add posts its brief AS
        // coordinator and stamps parentMember="coordinator" — that
        // attribution is only truthful for a real coordinator caller.
        // #322 denied bound members + swarm-role agents; this refuses the
        // remaining unbound non-coordinator identities (general/build/
        // unknown) in the tool body (the hooks carry no spawn token for
        // this tool and their deny mutation is not honoured for custom
        // tools on v2.6.6, GROUND_TRUTH §9). A caller session bound to the
        // coordinator registry record also qualifies.
        {
          const callerMember = callerBoundMember(runDir, callCtx);
          const coordinatorAuthorized = isCoordinatorAgent(callCtx) || callerMember?.name === "coordinator";
          if (!coordinatorAuthorized) {
            const agent = agentOf(callCtx);
            throw new InputError(
              `swarm_add denied: only the coordinator may spawn swarm members (agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)})`,
            );
          }
        }
        const baseName = requireNonEmptyString(record, "name");
        if (!MEMBER_PATTERN.test(baseName) || isReservedMemberName(baseName)) {
          throw new InputError(`name is not a valid member name: ${boundedEcho(baseName)}`);
        }
        const brief = requireNonEmptyString(record, "brief");
        const roleOpt = optionalString(record, "role");
        if (roleOpt !== undefined && (!ROLE_NAME_PATTERN.test(roleOpt) || roleOpt.length > 32)) {
          throw new InputError(`role is not a valid role name: ${boundedEcho(roleOpt)}`);
        }
        const modelRef = await optionalModelInput(ctx, record);
        const effort = optionalEffort(record);
        const workspaceRaw = Object.hasOwn(record, "workspace") ? record["workspace"] : undefined;
        const workspaceProvided = workspaceRaw !== undefined;
        const workspaceMode = parseWorkspaceMode(workspaceRaw);
        const channels = optionalChannels(record);
        // #383 declared allowance: finite >= 0 (core parseQuotaRemaining
        // mirror), validated before any member is created.
        let quotaRemaining: number | undefined;
        const quotaRaw = Object.hasOwn(record, "quotaRemaining") ? record["quotaRemaining"] : undefined;
        if (quotaRaw !== undefined) {
          if (typeof quotaRaw !== "number" || !Number.isFinite(quotaRaw) || quotaRaw < 0) {
            throw new InputError(`quotaRemaining must be a finite number >= 0: ${boundedEcho(quotaRaw)}`);
          }
          quotaRemaining = quotaRaw;
        }
        // #337 quota gate: caller-supplied remaining allowance only,
        // refused BEFORE fork resolution or any member/session creation.
        assertQuotaGate(optionalQuotaGate(record), "swarm_add");
        const fanout = parseFanoutPlan(record);
        const memberPlans: Array<{ name: string; brief: string }> = [];
        for (let i = 1; i <= fanout.count; i += 1) {
          const slice = fanout.slices === null ? null : (fanout.slices[i - 1] ?? "");
          // #632: a string-array tasks call is a sharded group — always
          // suffixed name-1..name-L, each worker brief gets a blank line
          // plus its slice. Integer tasks/n keeps the count>1 suffix rule.
          const memberName = slice !== null || fanout.count > 1 ? `${baseName}-${i}` : baseName;
          if (!MEMBER_PATTERN.test(memberName) || isReservedMemberName(memberName)) {
            throw new InputError(`fan-out member name is not valid: ${boundedEcho(memberName)}`);
          }
          const memberBrief = slice === null ? brief : `${brief}\n\n${slice}`;
          memberPlans.push({ name: memberName, brief: memberBrief });
        }
        // #400: the brief lands as a board post `@<member> <brief>` whose
        // UTF-8 byte length core caps at MAX_BOARD_TEXT_BYTES. Validate
        // that exact post (prefix included, per fan-out member) BEFORE any
        // side effect — otherwise an oversized brief was only detected at
        // the board-append step, after the member/workspace/session were
        // already created and bound, burning the name with an unprompted
        // live session.
        for (const plan of memberPlans) {
          assertSwarmBriefBoardPostCaps(plan.name, `@${plan.name} ${plan.brief}`);
        }
        // Fork resolution BEFORE creating anything for any member (§R4):
        // the source context tail is fetched first, so an unresolvable
        // source fails with zero side effects.
        let forkPrefix = "";
        const forkRaw = Object.hasOwn(record, "fork") ? record["fork"] : undefined;
        if (forkRaw !== undefined) {
          forkPrefix = await resolveForkPrefix(forkRaw, runDir, callCtx, ctx);
        }
        // Preflight the session functions before any member is created:
        // absence fails clean, while a mid-sequence create *failure*
        // leaves the unbound record for a resume retry (below).
        const activeWorkflow = currentWorkflowRecord();
        const createFn = requireHostSessionFn(ctx, "create", async (created) => {
          const lateID = createdSessionID(created);
          if (lateID === null) {
            loudSignal(ctx, "warn", "[teamwork] WARN: swarm_add late create after timeout returned no session id");
            return;
          }
          await discardWorkflowSession(ctx, activeWorkflow, lateID, "swarm_add late create after timeout", runDir);
        });
        const promptFn = requireHostSessionFn(ctx, "prompt");
        // #657: mirror the wfAgent late-create guard (#555/#556) for every
        // swarm_add side effect that follows an await. Work resolving after
        // workflow cancel / with_budget deadline / settle must never commit,
        // bind, post, or prompt; a just-created session is discarded via the
        // same removal path wfAgent uses (failed removes stay pending on the
        // workflow record for retry). Typed throws surface through `guard`
        // as ERROR content and through workflow call_tool as
        // WorkflowError/BudgetExceeded, exactly like wfAgent's asserts.
        const swarmAddWorkflowTripped = (): boolean =>
          budgetScopeCancelled() ||
          (activeWorkflow !== undefined && (activeWorkflow.cancelled || activeWorkflow.settled));
        const throwSwarmAddWorkflowTripped = (): never => {
          if (activeWorkflow?.cancelled) {
            throw new WorkflowError("workflow cancelled");
          }
          if (budgetScopeCancelled()) {
            throw new BudgetExceeded(
              "workflow budget exceeded: max_seconds deadline passed in this with_budget scope (scope cancelled)",
            );
          }
          throw new WorkflowError("workflow settled before session creation completed");
        };
        const assertSwarmWorkflowActive = (): void => {
          if (swarmAddWorkflowTripped()) throwSwarmAddWorkflowTripped();
        };
        const discardLateSwarmAddSession = async (lateSessionID: string, label: string): Promise<never> => {
          await discardWorkflowSession(ctx, activeWorkflow, lateSessionID, label, runDir);
          if (activeWorkflow !== undefined) {
            for (const owner of workflowChain(activeWorkflow)) {
              owner.sessions.delete(lateSessionID);
              owner.createdSessions.delete(lateSessionID);
            }
          }
          unregisterBoundSessionID(setupState, lateSessionID);
          return throwSwarmAddWorkflowTripped();
        };
        const resolvedPlans = await resolveSwarmAddPlans({
          ctx,
          runDir,
          memberPlans,
          callCtx,
          roleOpt,
          modelRef,
          effort,
          workspaceProvided,
          workspaceMode,
        });
        // #1087: preflight every bound-resume member's brief against the
        // board BEFORE any member/workspace/session/binding/board/prompt
        // side effect. A bound member whose addressed coordinator post
        // conflicts with this call's brief is a permanent refusal
        // (kill-before-replacement guard), so an earlier fan-out shard must
        // never be created/bound/briefed/prompted before it is raised.
        if (resolvedPlans.some((plan) => plan.existing !== null && plan.existing.sessionID !== null)) {
          const boardSnapshot = readBoard(runDir, 0);
          for (const plan of resolvedPlans) {
            const existing = plan.existing;
            if (existing === null) continue;
            if (existing.sessionID === null) continue;
            const briefText = `@${plan.name} ${plan.brief}`;
            const hasExactBrief = boardSnapshot.some(
              (message) => message.from === "coordinator" && message.text === briefText,
            );
            if (hasExactBrief) continue;
            const addressed = boardSnapshot.some(
              (message) =>
                message.from === "coordinator" &&
                (message.text === `@${plan.name}` || message.text.startsWith(`@${plan.name} `)),
            );
            if (addressed) {
              throw new InputError(
                `member ${plan.name} already exists bound to session ${boundedEcho(existing.sessionID)}; kill it before re-adding a replacement under a fresh name`,
              );
            }
          }
        }
        // #322/#377: the spawn gate + coordinator authorization above
        // already refused bound-member and non-coordinator callers, so
        // every member created here is a coordinator child and the
        // coordinator brief attribution below is truthful.
        const parentMember = "coordinator";
        const projectDir = resolveCwd(ctx);
        const membersOut: Array<Record<string, unknown>> = [];
        for (const plan of resolvedPlans) {
          const memberName = plan.name;
          const memberBrief = plan.brief;
          const existing = plan.existing;
          if (existing !== null && existing.state === "killed") {
            throw new InputError(`member ${memberName} is killed and its name cannot be reused`);
          }
          if (existing !== null && existing.sessionID !== null) {
            // #657: a resume reached after cancel/deadline/settle (e.g. an
            // earlier fan-out member's prompt spanned the cancel) must not
            // post the recovery brief or re-prompt this bound session. The
            // bound session itself is pre-existing — never discarded here.
            assertSwarmWorkflowActive();
            // #1128: explicit channels are validated and applied on the
            // bound-resume path too (never silently dropped).
            if (channels !== undefined) {
              try {
                updateMember(runDir, memberName, { channels });
              } catch (error) {
                throw new InputError(
                  `swarm_add channels update failed for member ${memberName}: ${detailText(error)}`,
                );
              }
            }
            // #1129: an explicit model/effort declaration is applied to the
            // bound session (switchModel + registry update) after the
            // existing busy check, never silently discarded.
            if (plan.updateModel && plan.effectiveModelRef !== undefined) {
              assertSwarmWorkflowActive();
              const getFn = requireHostSessionFn(ctx, "get");
              let parsedGet: ParsedSessionGet;
              try {
                parsedGet = parseSessionGet(await getFn({ sessionID: existing.sessionID }));
              } catch (error) {
                throw new InputError(
                  `swarm_add cannot verify member ${memberName} is not busy before model switch (session.get failed): ${detailText(error)}`,
                );
              }
              assertSwarmWorkflowActive();
              if (parsedGet.busy === true && parsedGet.idle !== true) {
                throw new InputError(
                  `swarm_add model switch refused for member ${memberName}: member is busy; wait for it to stop`,
                );
              }
              const switchFn = requireHostSessionFn(ctx, "switchModel");
              try {
                await switchFn({ sessionID: existing.sessionID, model: plan.effectiveModelRef });
              } catch (error) {
                throw new InputError(
                  `swarm_add switchModel failed for member ${memberName} session ${boundedEcho(existing.sessionID)}: ${detailText(error)}`,
                );
              }
              assertSwarmWorkflowActive();
              try {
                updateMember(runDir, memberName, { model: plan.effectiveModelRef });
              } catch (error) {
                throw new InputError(
                  `swarm_add model update failed for member ${memberName}: ${detailText(error)}`,
                );
              }
            }
            // #388 idempotent resume: an identical retry of a partially
            // failed fan-out finds earlier members already bound. When the
            // member's coordinator brief post matches this call's brief
            // exactly, the bound member is resumed in place (no new
            // session/brief) and the loop continues to the failed member —
            // instead of dying on member 1 as before. Members this process
            // already prompted are not re-prompted; others (prompt-step
            // failure, prior process) are re-prompted once with the same
            // brief metadata. A different brief still refuses, preserving
            // the kill-before-replacement guard.
            const board = readBoard(runDir, 0);
            let briefPost = board.find(
              (m) => m.from === "coordinator" && m.text === `@${memberName} ${memberBrief}`,
            );
            if (briefPost === undefined) {
              const addressed = board.some(
                (m) =>
                  m.from === "coordinator" &&
                  (m.text === `@${memberName}` || m.text.startsWith(`@${memberName} `)),
              );
              if (addressed) {
                throw new InputError(
                  `member ${memberName} already exists bound to session ${boundedEcho(existing.sessionID)}; kill it before re-adding a replacement under a fresh name`,
                );
              }
              // #594: the prior call bound the session but its board post
              // failed before landing. Recover by posting the exact brief
              // now and prompting the bound session once (the byte-cap
              // preflight already covered this member's effective brief).
              try {
                briefPost = appendCoordinatorBoardMessage(ctx, runDir, {
                  text: `@${memberName} ${memberBrief}`,
                  channel: (channels ?? existing.channels)[0] ?? "main",
                });
              } catch (error) {
                throw new InputError(
                  `swarm_add board post step failed for member ${memberName} session ${boundedEcho(existing.sessionID)} (member and session exist): ${detailText(error)}`,
                );
              }
            }
            // #383: a re-declared allowance applies on the bound-resume
            // retry too — never silently ignored.
            if (quotaRemaining !== undefined) {
              try {
                updateMember(runDir, memberName, { quotaRemaining });
              } catch (error) {
                throw new InputError(
                  `swarm_add quotaRemaining update failed for member ${memberName}: ${detailText(error)}`,
                );
              }
            }
            const completionKey = swarmAddCompletionKey(runDir, memberName, existing.sessionID, briefPost.seq);
            if (!setupState.completedSwarmAddKeys.has(completionKey)) {
              const resumeMetadata =
                `[teamwork brief]\nrunId: ${runId}\nmemberName: ${memberName}\nbriefSeq: ${briefPost.seq}\n\n`;
              // #657: recheck immediately before the resume prompt.
              assertSwarmWorkflowActive();
              try {
                await promptFn({ sessionID: existing.sessionID, text: `${resumeMetadata}${forkPrefix}${memberBrief}` });
              } catch (error) {
                throw new InputError(
                  `swarm_add prompt step failed for member ${memberName} session ${boundedEcho(existing.sessionID)} (member and session exist, brief board seq ${briefPost.seq}): ${detailText(error)}`,
                );
              }
              setupState.completedSwarmAddKeys.add(completionKey);
            }
            const updatedExisting = registryMember(runDir, memberName) ?? existing;
            membersOut.push({
              name: memberName,
              sessionID: existing.sessionID,
              workspace: updatedExisting.workspace.path ?? projectDir,
              workspaceMode: updatedExisting.workspace.mode,
              role: updatedExisting.role,
              createdSeq: briefPost.seq,
              resumed: true,
              ...(updatedExisting.model !== null ? { model: updatedExisting.model } : {}),
            });
            continue;
          }
          // #553: when invoked inside an active workflow, each new member
          // session charges every ancestor workflow's slot budget atomically
          // before any member/workspace/session side effect for this entry.
          let workflowSlot: WorkflowSlotReservation | null = null;
          if (activeWorkflow !== undefined) {
            if (activeWorkflow.cancelled) {
              throw new InputError("swarm_add denied: workflow cancelled");
            }
            const reservation = reserveAgentSlot(activeWorkflow);
            if (reservation === null) {
              const availability = workflowSlotAvailability(activeWorkflow);
              if (!availability.allowed && availability.breach !== "default") {
                throw new InputError(`workflow budget exceeded: ${availability.breach}`);
              }
              throw new InputError(
                `workflow budget exceeded: default per-workflow cap of ${DEFAULT_WORKFLOW_MAX_AGENTS} sessions reached (wrap fan-out in a budget step with max_agents to govern it explicitly)`,
              );
            }
            workflowSlot = reservation;
          }
          try {
          // #657: refuse before any member/workspace/session side effect
          // when the workflow already tripped during a preceding await
          // (fork/model resolution or an earlier fan-out member).
          assertSwarmWorkflowActive();
          // #1128: explicit channels are validated/applied on the unbound
          // resume path too (core validates registration/archived state).
          if (existing !== null && channels !== undefined) {
            try {
              updateMember(runDir, memberName, { channels });
            } catch (error) {
              throw new InputError(
                `swarm_add channels update failed for member ${memberName}: ${detailText(error)}`,
              );
            }
          }
          if (existing === null) {
            try {
              addMember(runDir, {
                name: memberName,
                role: roleOpt ?? "worker",
                parentMember,
                // #772: store the default inherit placeholder; the
                // resolved mode/path is persisted by createMemberWorkspace
                // on success. A failed workspace step leaves the placeholder
                // for an omitted/override resume retry.
                workspace: { mode: "inherit" },
                ...(plan.effectiveModelRef !== undefined ? { model: plan.effectiveModelRef } : {}),
                ...(channels !== undefined ? { channels } : {}),
                ...(quotaRemaining !== undefined ? { quotaRemaining } : {}),
              });
            } catch (error) {
              throw new InputError(`swarm_add addMember step failed for member ${memberName}: ${detailText(error)}`);
            }
          }
          // Resume declaring an allowance: set it on the unbound record
          // before bind (#383), mirroring the model re-declare.
          if (existing !== null && quotaRemaining !== undefined) {
            try {
              updateMember(runDir, memberName, { quotaRemaining });
            } catch (error) {
              throw new InputError(
                `swarm_add quotaRemaining update failed for member ${memberName}: ${detailText(error)}`,
              );
            }
          }
          // Resume with a resolved model (effort #235 or inherited #330):
          // re-declare it only when the stored record has no pin yet, or
          // when effort actually changed the model (#772 — never overwrite
          // an unchanged stored CLI/registry pin).
          if (existing !== null && plan.updateModel && plan.effectiveModelRef !== undefined) {
            try {
              updateMember(runDir, memberName, { model: plan.effectiveModelRef });
            } catch (error) {
              throw new InputError(
                `swarm_add model update failed for member ${memberName}: ${detailText(error)}`,
              );
            }
          }
          // #553: track the workflow-created swarm member on the active
          // record and all ancestors so settle/cancel reaps it even if a
          // later creation step fails.
          if (activeWorkflow !== undefined) {
            const entry = { runDir, name: memberName };
            for (const owner of workflowChain(activeWorkflow)) owner.swarmMembers.push(entry);
          }
          const effectiveRole = roleOpt ?? existing?.role ?? "worker";
          const roleAgent = roleAgentForRole(effectiveRole);
          let workspace: MemberWorkspace;
          try {
            workspace = createMemberWorkspace(runDir, projectDir, memberName, plan.effectiveWorkspaceMode);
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
              ...(plan.effectiveModelRef !== undefined ? { model: plan.effectiveModelRef } : {}),
            });
            const createdID = createdSessionID(created);
            if (createdID === null) throw new Error("session.create returned no session id");
            sessionID = createdID;
          } catch (error) {
            throw new InputError(
              `swarm_add session.create step failed for member ${memberName} (unbound record remains; retry swarm_add to resume): ${detailText(error)}`,
            );
          }
          // #657: recheck after the create await, before depth/commit/bind
          // (mirror wfAgent :4014-4031): a session created after cancel /
          // budget deadline / settle is discarded unprompted and never
          // committed to the workflow record. The reserved slot is released
          // by the catch/finally below, exactly once.
          if (swarmAddWorkflowTripped()) {
            await discardLateSwarmAddSession(sessionID, "swarm_add late create");
          }
          // #557: persist spawn-depth provenance before committing/binding/
          // prompting; a write failure is fail-closed (remove created session).
          const persistedDepth = callerSpawnDepth + 1;
          setWorkflowDepthActiveBestEffort(projectDir, sessionID, true);
          try {
            saveWorkflowSessionDepth(
              projectDir,
              sessionID,
              persistedDepth,
              undefined,
              provenanceProtectedSessionIDs(
                setupState,
                callSessionID(callCtx) !== null ? [String(callSessionID(callCtx))] : [],
              ),
            );
          } catch (error) {
            await discardWorkflowSession(ctx, activeWorkflow, sessionID, "swarm_add depth persistence failed", runDir);
            throw new WorkflowError(
              `swarm_add workflow depth persistence failed for session ${boundedEcho(sessionID)}: ${detailText(error)}`,
            );
          }
          // #553: commit the reservation to ancestor records now that a
          // host session exists (outer sessions/cleanup include it).
          if (workflowSlot !== null) {
            commitAgentSlot(workflowSlot, sessionID);
            workflowSlot = null;
          }
          try {
            bindMemberSession(runDir, memberName, sessionID, roleAgent, { role: effectiveRole });
          } catch (error) {
            // #562: bind refusal (e.g. a concurrent kill) must not strand the
            // just-created host session with no registry reference — remove it
            // best-effort and drop it from workflow session tracking before
            // returning the bind-step error.
            await discardWorkflowSession(ctx, activeWorkflow, sessionID, "swarm_add bind step failed", runDir);
            if (activeWorkflow !== undefined) {
              for (const owner of workflowChain(activeWorkflow)) {
                owner.sessions.delete(sessionID);
                owner.createdSessions.delete(sessionID);
              }
            }
            throw new InputError(
              `swarm_add bind step failed for member ${memberName} session ${boundedEcho(sessionID)}: ${detailText(error)}`,
            );
          }
          registerBoundSessionID(setupState, sessionID, memberName);
          setupState.workflowSessionDepths.set(sessionID, persistedDepth);
          // #657: recheck before the board post; a tripped workflow discards
          // the just-bound session instead of posting/prompting it.
          if (swarmAddWorkflowTripped()) {
            await discardLateSwarmAddSession(sessionID, "swarm_add late bind");
          }
          let briefMessage;
          try {
            // #592: an unbound resume may follow CLI `add --brief`, which
            // already posted this exact coordinator brief. Reuse that post
            // (same predicate as the bound-resume path) instead of
            // appending a duplicate.
            const priorBrief =
              existing === null
                ? undefined
                : readBoard(runDir, 0).find(
                    (m) => m.from === "coordinator" && m.text === `@${memberName} ${memberBrief}`,
                  );
            if (priorBrief !== undefined) {
              briefMessage = priorBrief;
            } else {
              // #318: the brief lands in the member's first channel (its
              // first explicit subscription — the channels passed here for a
              // new member, the stored channels for a resumed unbound one;
              // "main" when it has none).
              const memberChannels = channels ?? existing?.channels ?? [];
              const briefChannel = memberChannels[0] ?? "main";
              briefMessage = appendCoordinatorBoardMessage(ctx, runDir, {
                text: `@${memberName} ${memberBrief}`,
                channel: briefChannel,
              });
            }
          } catch (error) {
            throw new InputError(
              `swarm_add board post step failed for member ${memberName} session ${boundedEcho(sessionID)} (member and session exist): ${detailText(error)}`,
            );
          }
          // Brief metadata block: the worker's first board_wait contract
          // needs its exact member name and the brief seq; the coordinator
          // only learns createdSeq from the result, the child never would.
          const briefMetadata = `[teamwork brief]\nrunId: ${runId}\nmemberName: ${memberName}\nbriefSeq: ${briefMessage.seq}\n\n`;
          // #657: recheck immediately before the prompt (mirror wfAgent's
          // pre-prompt asserts).
          if (swarmAddWorkflowTripped()) {
            await discardLateSwarmAddSession(sessionID, "swarm_add late prompt");
          }
          try {
            await promptFn({ sessionID, text: `${briefMetadata}${forkPrefix}${memberBrief}` });
          } catch (error) {
            throw new InputError(
              `swarm_add prompt step failed for member ${memberName} session ${boundedEcho(sessionID)} (member and session exist, brief board seq ${briefMessage.seq}): ${detailText(error)}`,
            );
          }
          setupState.completedSwarmAddKeys.add(swarmAddCompletionKey(runDir, memberName, sessionID, briefMessage.seq));
          membersOut.push({
            name: memberName,
            sessionID,
            workspace: wsPath,
            workspaceMode: plan.effectiveWorkspaceMode,
            role: effectiveRole,
            createdSeq: briefMessage.seq,
            // #330: resolved model (agy returns it on add) — absent only
            // when no model was resolvable and the host default applies.
            ...(plan.effectiveModelRef !== undefined ? { model: plan.effectiveModelRef } : {}),
          });
          } catch (error) {
            if (workflowSlot !== null) {
              releaseAgentSlot(workflowSlot);
              workflowSlot = null;
            }
            throw error;
          } finally {
            if (workflowSlot !== null) {
              releaseAgentSlot(workflowSlot);
              workflowSlot = null;
            }
          }
        }
        return jsonResult({ members: membersOut });
      }),
  });

  addAndRegister({
    name: "swarm_status",
    description:
      "Render swarm member status (Tier 3D1/#334): header `runId=… members=… bound=… killed=… head=<board head seq> tail_from_seq=0 board=<board.jsonl path> open_board=<board.jsonl path> title=<persisted run title|->` (title last — may contain spaces; open_board is the exact affordance coordinators end replies with, there is no shipped board UI), then one line per member with derived state (killed wins; a busy host session reads working; otherwise the registry state), model, workspace, channels, receipts, killed=<bool> and last_post_time (member record updatedAt when the board has a post from them — board messages carry no timestamps — else -), declaredAllowance=<operator-declared TOTAL token allowance|unknown> quota=degraded (no host quota surface exists, #337 — the stored field is a declared total, never a remaining balance). Bound-session `session.get` failures degrade that member to unknown values (its line carries `sessionLookup=failed` and a WARN is logged, #664) and never fail the whole status. Shipped worker/narrator/monitor frontmatter denies swarm_status (verifier keeps it); the tool body refuses denied-role and bound-member callers too (#659).",
    input: {
      type: "object",
      properties: { runId: runIdSchema() },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId"]);
        const runId = requireRunId(record);
        assertNotDeniedByFrontmatter("swarm_status", callCtx, SWARM_STATUS_DENIED_ROLES);
        const runDir = runDirFor(ctx, runId);
        // #659/#655/#834: a session bound to a non-coordinator member gains
        // nothing by claiming a permitted agent — the binding is the authority
        // regardless of the member's role, including custom non-standing roles
        // that are absent from the standing-role deny sets.
        // A bound standing-role verifier (or coordinator record) is not vetoed.
        const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        if (boundCaller !== null) {
          if (boundCaller.state === "killed") {
            throw new InputError(
              `swarm_status denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no standing-role authority`,
            );
          }
          const targetBound = targetRunBoundMember(runDir, callCtx);
          if (targetBound === null) {
            throw new InputError(
              `swarm_status denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is not bound to this run and may not call swarm_status; the binding is the authority, only the coordinator or a target-run bound verifier may call swarm_status`,
            );
          }
          if (
            targetBound.name !== "coordinator" &&
            !boundMemberOwnsStandingRole(targetBound, "verifier")
          ) {
            throw new InputError(
              `swarm_status denied: bound member ${targetBound.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) may not call swarm_status; the binding is the authority (body gate #659)`,
            );
          }
        }
        const members = listMembers(runDir);
        // #334 parity header inputs: persisted title + board head/authors.
        const persistedTitle = loadRun(runDir).title;
        const board = readBoard(runDir, 0);
        const headSeq = board.length > 0 ? (board.at(-1)?.seq ?? 0) : 0;
        const authorsWithPosts = new Set(board.map((m) => m.from.trim().replace(/^@+/, "").toLowerCase()));
        // #719/#664: bound-member session.get runs in parallel under ONE shared
        // host-call budget, abort-aware (#565); failures surface below; API absence -> no lookups.
        const getFn = hostFn(ctx, "session", "get", hostCallTimeoutMs("get"));
        const boundCount = members.filter((member) => member.sessionID !== null).length;
        const killedCount = members.filter((member) => member.state === "killed").length;
        const lines: string[] = [];
        const sessionGetFailures: string[] = [];
        const abortedAtStart = callAborted(callCtx);
        const lookups = await Promise.all(members.map(async (member) => {
          if (member.sessionID === null || getFn === undefined) return { parsedGet: null, failure: null };
          const abortFailure = { parsedGet: null, failure: `${member.name}: session.get failed: call aborted` };
          if (abortedAtStart || callAborted(callCtx)) return abortFailure;
          try {
            const rawGet: unknown = await getFn({ sessionID: member.sessionID });
            return callAborted(callCtx) ? abortFailure : { parsedGet: parseSessionGet(rawGet), failure: null };
          } catch (error) {
            return callAborted(callCtx) ? abortFailure : { parsedGet: null, failure: `${member.name}: session.get failed: ${detailText(error)}` };
          }
        }));
        for (const [index, member] of members.entries()) {
          const { parsedGet, failure } = lookups[index] ?? { parsedGet: null, failure: null };
          const sessionLookupFailed = failure !== null;
          if (failure !== null) sessionGetFailures.push(failure);
          let derivedState: string = member.state;
          if (member.state !== "killed" && parsedGet !== null && parsedGet.busy === true && parsedGet.idle !== true) {
            derivedState = "working";
          } else if (
            member.state === "working" &&
            parsedGet !== null &&
            parsedGet.idle === true &&
            parsedGet.busy !== true
          ) {
            // #344 producer (derived): registry says working but the host
            // session is idle — the member stopped between turns.
            derivedState = "stopped";
          }
          // #412 defense in depth at the render sink: registry model ids
          // are control-free by construction now, but a host-derived
          // parsedGet modelID must never forge status lines either.
          const modelText = boundedEcho(
            escapeControlChars(member.model?.id ?? parsedGet?.modelID ?? "unknown"),
          );
          const workspaceText = member.workspace.path ?? member.workspace.mode;
          const channelsText = member.channels.length > 0 ? member.channels.join(",") : "-";
          const parkedText = member.parkedSinceSeq === null ? "-" : String(member.parkedSinceSeq);
          const sessionText = member.sessionID === null ? "unbound" : "bound";
          const tokensText =
            parsedGet !== null && parsedGet.tokensTotal !== null ? String(parsedGet.tokensTotal) : "unknown";
          const hasPost = authorsWithPosts.has(member.name.trim().toLowerCase());
          const lastPostTime = hasPost ? member.updatedAt : "-";
          lines.push(
            `${member.name} role=${member.role} state=${derivedState} model=${modelText} workspace=${workspaceText} channels=${channelsText} lastReadSeq=${member.lastReadSeq} parkedSinceSeq=${parkedText} session=${sessionText} tokens=${tokensText} killed=${member.state === "killed"} last_post_time=${lastPostTime} declaredAllowance=${member.quotaRemaining ?? "unknown"} quota=degraded${sessionLookupFailed ? " sessionLookup=failed" : ""}`,
          );
        }
        reportBestEffortFailures(ctx, "swarm_status session.get", sessionGetFailures);
        const boardPath = join(runDir, "board.jsonl");
        const header = `runId=${runId} members=${members.length} bound=${boundCount} killed=${killedCount} head=${headSeq} tail_from_seq=0 board=${boardPath} open_board=${boardPath} title=${persistedTitle !== undefined && persistedTitle.trim() !== "" ? escapeControlChars(persistedTitle) : "-"}`;
        return textResult([header, ...lines].join("\n"));
      }),
  });

  addAndRegister({
    name: "swarm_kill",
    description:
      "Kill a swarm member (Tier 3D1, §Q2; #336 subtree): coordinator, or the member that added the target (parentMember), only. Killing a member also kills its whole parentMember descendant subtree (deepest first; result lists them in `descendants`). Land guard refuses unlanded workspace commits on the target OR any live descendant unless force:true (checked for the whole subtree before anything is flagged, and re-checked after every stopped workspace is quiet so work landing during interrupt/wait is retained). Protocol: mark killed, interrupt the bound session, wait for it to settle (deepest-first for the whole subtree; kill-specific deadline, default 10s, TEAMWORK_KILL_WAIT_TIMEOUT_MS / TEAMWORK_HOST_TIMEOUT_MS override — a hung wait times out into a detail and cleanup still proceeds, #340), then remove each workspace, remove the session, post a [killed] board notice. Repeat kills are idempotent (already-killed JSON, workspace cleanup resumed). Partial host failures still return killed JSON with a detail field.",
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
        const activeWorkflow = currentWorkflowRecord();
        assertAllowedKeys(record, ["runId", "name", "force"]);
        const runId = requireRunId(record);
        const name = requireNonEmptyString(record, "name");
        requireValidMemberName(name, "name");
        const force = Object.hasOwn(record, "force") ? record["force"] : undefined;
        if (force !== undefined && typeof force !== "boolean") {
          throw new InputError(`force must be a boolean: ${boundedEcho(force)}`);
        }
        const runDir = runDirFor(ctx, runId);
        // #1135: base-name group addressing — exact member name wins; when
        // no exact record exists, `${name}-<k>` shards are the sharded group
        // created by fan-out tasks/n and are killed together.
        const allMembers = listMembers(runDir);
        const exactTarget = allMembers.find((member) => member.name === name);
        let targets: MemberRecord[];
        if (exactTarget !== undefined) {
          targets = [exactTarget];
        } else {
          const prefix = `${name}-`;
          const shards = allMembers
            .filter((member) => {
              if (!member.name.startsWith(prefix)) return false;
              return /^[1-9]\d*$/.test(member.name.slice(prefix.length));
            })
            .sort((left, right) => {
              const leftNum = Number(left.name.slice(prefix.length));
              const rightNum = Number(right.name.slice(prefix.length));
              return leftNum - rightNum;
            });
          if (shards.length === 0) {
            // Preserve the standard unknown-member error shape.
            targets = [getMember(runDir, name)];
          } else {
            targets = shards;
          }
        }
        const groupMode = exactTarget === undefined && targets.length > 0 && targets[0]?.name !== name;
        const targetNames = new Set(targets.map((member) => member.name));
        const callerMember = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        const parentCaller = targetRunBoundMember(runDir, callCtx);
        // #655: binding over claim — a bound non-coordinator member's
        // claimed coordinator agent contributes no authority here; its
        // parentMember authority below is unaffected. #655 P3: a killed
        // parent's parentMember authority lapses with its state (as on
        // board post/spawn); coordinator paths are unaffected. #669 CR:
        // the parent grant is target-run-scoped (parentCaller), while the
        // coordinator-claim veto stays project-wide (callerMember).
        const coordinatorClaimVetoed =
          isCoordinatorAgent(callCtx) && callerMember !== null && callerMember.name !== "coordinator";
        for (const target of targets) {
          // The trusted coordinator record is not a swarm member and can
          // never be killed through this tool.
          if (target.name === "coordinator") {
            throw new InputError("swarm_kill denied: the coordinator cannot be killed");
          }
          const killedParentClaim =
            parentCaller !== null && parentCaller.state === "killed" && target.parentMember === parentCaller.name;
          const authorized =
            (isCoordinatorAgent(callCtx) && !coordinatorClaimVetoed) ||
            (parentCaller !== null && parentCaller.state !== "killed" && target.parentMember === parentCaller.name);
          if (!authorized) {
            let denialReason: string;
            if (killedParentClaim && parentCaller !== null) {
              denialReason = `swarm_kill denied: bound member ${parentCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no parent authority; only the coordinator or the live parent member (${target.parentMember ?? "<none>"}) may kill ${target.name}`;
            } else if (coordinatorClaimVetoed && callerMember !== null) {
              denialReason = `swarm_kill denied: bound member ${callerMember.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not kill ${target.name} as coordinator; the binding is the authority — only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may kill ${target.name}`;
            } else {
              denialReason = `swarm_kill denied: only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may kill ${target.name}`;
            }
            throw new InputError(denialReason);
          }
        }
        // #336 subtree: collect the target's parentMember descendants
        // (post-order, deepest first, cycle-guarded) and preflight the
        // land guard for every member of the subtree BEFORE anything is
        // flagged — an unlanded descendant/target refuses the whole kill
        // (unless force) with no partial marking; already-killed members
        // with a leftover workspace still pass the guard (#552).
        const subtreePostOrder: MemberRecord[] = [];
        const subtreeByTarget = new Map<string, MemberRecord[]>();
        {
          const childrenByParent = new Map<string, MemberRecord[]>();
          for (const member of allMembers) {
            if (member.parentMember !== null) {
              const siblings = childrenByParent.get(member.parentMember) ?? [];
              siblings.push(member);
              childrenByParent.set(member.parentMember, siblings);
            }
          }
          const collect = (root: MemberRecord): MemberRecord[] => {
            const out: MemberRecord[] = [];
            const visited = new Set<string>();
            const visit = (rec: MemberRecord): void => {
              if (visited.has(rec.name)) return;
              visited.add(rec.name);
              for (const child of childrenByParent.get(rec.name) ?? []) visit(child);
              out.push(rec);
            };
            visit(root);
            return out;
          };
          const seen = new Set<string>();
          for (const target of targets) {
            const local = collect(target);
            subtreeByTarget.set(target.name, local);
            for (const rec of local) {
              if (seen.has(rec.name)) continue;
              seen.add(rec.name);
              subtreePostOrder.push(rec);
            }
          }
        }
        for (const rec of subtreePostOrder) {
          // #532: force:true overrides the land guard entirely, so do not
          // refresh workspaces for guard preflight — a force kill must still
          // succeed when a workspace directory is already missing/corrupt.
          if (force === true) continue;
          // #552: already-killed members with a leftover workspace must
          // still pass the land guard before the resume path deletes it;
          // killed members whose workspace path was cleared stay inert.
          let workspaceNow = rec.workspace;
          // #658 seam (coordinator): inherit members are NOT refreshed
          // or vetoed here — plugin kill deletes nothing for inherit and
          // its work product already lives in the shared project tree,
          // so a dirty veto would block the normal lifecycle (2 e2e
          // failures proven). Core still surveys inherit for the CLI
          // land/kill surface where the finding repro ran.
          if (workspaceNow.mode === "inherit") continue;
          if (workspaceNow.path === undefined) continue;
          workspaceNow = refreshMemberWorkspace(runDir, rec.name);
          if (workspaceNow.dirty === true) {
            throw new InputError(
              `swarm_kill refused: member ${rec.name} has uncommitted work (dirty workspace); commit or discard the work first or pass force:true to kill anyway`,
            );
          }
          if ((workspaceNow.commitsAhead ?? 0) > 0 && workspaceNow.landed !== true) {
            throw new InputError(
              `swarm_kill refused: member ${rec.name} has unlanded commits (commitsAhead=${workspaceNow.commitsAhead ?? 0}); land the work first or pass force:true to kill anyway`,
            );
          }
        }
        const descendantNames = subtreePostOrder.filter((rec) => !targetNames.has(rec.name)).map((rec) => rec.name);
        const details: string[] = [];
        assertWorkflowToolCallActive(activeWorkflow);
        // #488 #15: stop the ENTIRE subtree first — mark -> interrupt -> wait
        // for every member (deepest descendants then target) — BEFORE any
        // destructive cleanup. A member can write during interrupt/wait, so
        // workspaces are refreshed again below before removal is decided.
        // #1264: host interrupt/wait fan-out runs per member concurrently so
        // a hung host call costs one kill-wait bound, not N x bound.
        const stoppedMembers = new Map<string, MemberRecord>();
        for (const rec of subtreePostOrder) {
          stoppedMembers.set(rec.name, markMemberKilled(runDir, rec.name));
        }
        const interruptFn = hostFn(ctx, "session", "interrupt");
        const waitFn = hostKillWaitFn(ctx);
        const stopOutcomes = await Promise.all(
          subtreePostOrder.map(async (rec) => {
            const marked = stoppedMembers.get(rec.name) ?? rec;
            const isTarget = targetNames.has(rec.name);
            const prefix = groupMode || !isTarget ? `${rec.name}: ` : "";
            const outcomeDetails: string[] = [];
            let targetInterrupted = false;
            const sid = marked.sessionID === null ? null : marked.sessionID.trim();
            if (sid === null) return { recName: rec.name, outcomeDetails, targetInterrupted };
            if (interruptFn === undefined) {
              outcomeDetails.push(`${prefix}interrupt: host session API unavailable`);
            } else {
              try {
                const interruptResult = await interruptFn({ sessionID: sid });
                const interruptedValue = isRecord(interruptResult) ? safeGet(interruptResult, "interrupted") : undefined;
                if (isTarget) targetInterrupted = typeof interruptedValue === "boolean" ? interruptedValue : true;
              } catch (error) {
                outcomeDetails.push(`${prefix}interrupt: ${detailText(error)}`);
              }
            }
            if (waitFn === undefined) {
              outcomeDetails.push(`${prefix}wait: host session API unavailable`);
            } else {
              try {
                await waitFn({ sessionID: sid });
              } catch (error) {
                outcomeDetails.push(`${prefix}wait: ${detailText(error)}`);
              }
            }
            return { recName: rec.name, outcomeDetails, targetInterrupted };
          }),
        );
        const interruptedByTarget = new Map<string, boolean>();
        for (const outcome of stopOutcomes) {
          details.push(...outcome.outcomeDetails);
          if (outcome.targetInterrupted) interruptedByTarget.set(outcome.recName, true);
        }
        // #1127: a workflow cancel/budget deadline that elapsed during the
        // subtree wait must abort before workspace/session/board mutations.
        assertWorkflowToolCallActive(activeWorkflow);
        // Re-check every stopped workspace after the subtree is quiet: a
        // write that landed during interrupt/wait must survive a non-force
        // kill. Refresh failures fail safe (retain workspace, report detail);
        // force:true bypasses the guard/recheck entirely (#532).
        const removeWorkspace = new Map<string, boolean>();
        for (const rec of subtreePostOrder) {
          const stopped = stoppedMembers.get(rec.name) ?? rec;
          const isTarget = targetNames.has(rec.name);
          const prefix = groupMode || !isTarget ? `${rec.name}: ` : "";
          const workspace = stopped.workspace;
          if (workspace.mode === "inherit" || workspace.path === undefined) continue;
          if (force === true) {
            removeWorkspace.set(rec.name, true);
            continue;
          }
          let refreshed: MemberWorkspace;
          try {
            refreshed = refreshMemberWorkspace(runDir, rec.name);
          } catch (error) {
            removeWorkspace.set(rec.name, false);
            details.push(`${prefix}workspace: removal refused (refresh failed; workspace retained): ${detailText(error)}`);
            continue;
          }
          const blockers: string[] = [];
          if (refreshed.dirty === true) blockers.push("uncommitted work (dirty workspace)");
          if ((refreshed.commitsAhead ?? 0) > 0 && refreshed.landed !== true) {
            blockers.push(`unlanded commits (commitsAhead=${refreshed.commitsAhead ?? 0})`);
          }
          if (blockers.length > 0) {
            removeWorkspace.set(rec.name, false);
            details.push(
              `${prefix}workspace: removal refused (${blockers.join("; ")}); workspace retained (pass force:true to remove anyway)`,
            );
            continue;
          }
          removeWorkspace.set(rec.name, true);
        }
        // Destructive cleanup after every workspace re-check: remove allowed
        // workspaces, remove sessions (unregistering locally), post one
        // idempotent [killed] notice per member. Failures are details, never
        // abort the remaining safe cleanup.
        const workspaceRemovedByTarget = new Map<string, boolean>(
          targets.map((member) => [member.name, true]),
        );
        for (const rec of subtreePostOrder) {
          assertWorkflowToolCallActive(activeWorkflow);
          const stopped = stoppedMembers.get(rec.name) ?? rec;
          const isTarget = targetNames.has(rec.name);
          const prefix = groupMode || !isTarget ? `${rec.name}: ` : "";
          const workspace = stopped.workspace;
          const hasRemovableWorkspace = workspace.mode !== "inherit" && workspace.path !== undefined;
          const shouldRemoveWorkspace = removeWorkspace.get(rec.name) === true;
          if (hasRemovableWorkspace && !shouldRemoveWorkspace) {
            if (isTarget) workspaceRemovedByTarget.set(rec.name, false);
          } else if (shouldRemoveWorkspace) {
            try {
              removeMemberWorkspace(runDir, rec.name);
              if (getMember(runDir, rec.name).workspace.path !== undefined) {
                details.push(`${prefix}workspace: path remains after removal`);
                if (isTarget) workspaceRemovedByTarget.set(rec.name, false);
              }
            } catch (error) {
              details.push(`${prefix}workspace: ${detailText(error)}`);
              if (isTarget) workspaceRemovedByTarget.set(rec.name, false);
            }
          }
          const sid = stopped.sessionID === null ? null : stopped.sessionID.trim();
          if (sid !== null) {
            const removeFn = hostFn(ctx, "session", "remove");
            let sessionRemoved = false;
            if (removeFn === undefined) {
              details.push(`${prefix}session.remove: host session API unavailable`);
            } else {
              try {
                await removeFn({ sessionID: sid });
                sessionRemoved = true;
                // #1131: a confirmed remove is global truth (#881) — clear
                // workflow tracking immediately so settle cleanup never
                // re-removes the gone session (404 loop).
                markWorkflowSessionRemovedEverywhere(setupState, sid);
              } catch (error) {
                details.push(`${prefix}session.remove: ${detailText(error)}`);
              }
            }
            assertWorkflowToolCallActive(activeWorkflow);
            // #325: forget the killed session locally (registry scan
            // remains the cross-process authority for its record).
            unregisterBoundSessionID(setupState, sid);
            if (sessionRemoved) {
              setWorkflowDepthActiveBestEffort(resolveCwd(ctx), sid, false);
            }
          }
          try {
            const noticeText = `@coordinator [killed] ${rec.name}`;
            const alreadyNoticed = readBoard(runDir, 0).some(
              (m) => m.from === "coordinator" && m.text === noticeText,
            );
            if (!alreadyNoticed) appendCoordinatorBoardMessage(ctx, runDir, { text: noticeText });
          } catch (error) {
            details.push(`${prefix}board notice: ${detailText(error)}`);
          }
        }
        const memberPayloads = targets.map((target) => {
          const stoppedTarget = stoppedMembers.get(target.name) ?? target;
          const sessionID = stoppedTarget.sessionID === null ? null : stoppedTarget.sessionID.trim();
          const alreadyKilled = target.state === "killed";
          const memberPayload: Record<string, unknown> = {
            outcome: "killed",
            ...(alreadyKilled ? { alreadyKilled: true } : {}),
            name: target.name,
            interrupted: interruptedByTarget.get(target.name) ?? false,
            workspaceRemoved: workspaceRemovedByTarget.get(target.name) ?? true,
            descendants: (subtreeByTarget.get(target.name) ?? [])
              .filter((rec) => rec.name !== target.name)
              .map((rec) => rec.name),
          };
          if (alreadyKilled) {
            if (sessionID !== null) memberPayload["sessionID"] = sessionID;
          } else {
            memberPayload["sessionID"] = sessionID;
          }
          return memberPayload;
        });
        if (groupMode) {
          const payload: Record<string, unknown> = {
            outcome: "killed",
            name,
            group: true,
            members: memberPayloads,
            descendants: descendantNames,
          };
          if (details.length > 0) payload["detail"] = details.join("; ");
          return jsonResult(payload);
        }
        const payload = memberPayloads[0] ?? {
          outcome: "killed",
          name,
          interrupted: false,
          workspaceRemoved: true,
          descendants: descendantNames,
          sessionID: null,
        };
        if (details.length > 0) payload["detail"] = details.join("; ");
        return jsonResult(payload);
      }),
  });

  addAndRegister({
    name: "swarm_prompt",
    description:
      "Revive/prompt a bound swarm member's existing host session (#316): sends `text` via session.prompt to the member's bound session (conversation and session id kept — the stopped-member revival path; a board post alone never wakes a stopped session). Coordinator, or the member that added the target (parentMember), only — mirroring swarm_kill authority. Killed members and unbound members (no session to prompt; use swarm_add resume) are refused. On success the member's registry state becomes working (best-effort receipt).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Member whose bound session is prompted."),
        text: {
          type: "string",
          minLength: 1,
          maxLength: MAX_BOARD_TEXT_BYTES,
          description: `Prompt text delivered to the bound session (runtime at most ${MAX_BOARD_TEXT_BYTES} UTF-8 bytes; schema counts characters, runtime counts UTF-8 bytes).`,
        },
      },
      required: ["runId", "name", "text"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        const activeWorkflow = currentWorkflowRecord();
        assertAllowedKeys(record, ["runId", "name", "text"]);
        const runId = requireRunId(record);
        const name = requireNonEmptyString(record, "name");
        requireValidMemberName(name, "name");
        const text = requireNonEmptyString(record, "text");
        // #715: keep the exact UTF-8 byte cap, reported with accurate bytes
        // semantics matching the schema description.
        const textBytes = new TextEncoder().encode(text).length;
        if (textBytes > MAX_BOARD_TEXT_BYTES) {
          throw new InputError(
            `text must be at most ${MAX_BOARD_TEXT_BYTES} bytes (UTF-8, got ${textBytes})`,
          );
        }
        const runDir = runDirFor(ctx, runId);
        const target = getMember(runDir, name);
        if (target.state === "killed") {
          throw new InputError(`swarm_prompt denied: member ${target.name} is killed`);
        }
        if (target.sessionID === null) {
          throw new InputError(
            `swarm_prompt denied: member ${target.name} is unbound (no session to prompt); create/resume it with swarm_add first`,
          );
        }
        const callerMember = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        const parentCaller = targetRunBoundMember(runDir, callCtx);
        // #655: binding over claim (see swarm_kill) — parentMember
        // authority is unaffected by the coordinator-claim veto.
        // #655 P3: a killed parent's authority lapses with its state.
        // #669 CR: parent grant is target-run-scoped (parentCaller).
        const coordinatorClaimVetoed =
          isCoordinatorAgent(callCtx) && callerMember !== null && callerMember.name !== "coordinator";
        const killedParentClaim =
          parentCaller !== null && parentCaller.state === "killed" && target.parentMember === parentCaller.name;
        const authorized =
          (isCoordinatorAgent(callCtx) && !coordinatorClaimVetoed) ||
          (parentCaller !== null && parentCaller.state !== "killed" && target.parentMember === parentCaller.name);
        if (!authorized) {
          let denialReason: string;
          if (killedParentClaim && parentCaller !== null) {
            denialReason = `swarm_prompt denied: bound member ${parentCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no parent authority; only the coordinator or the live parent member (${target.parentMember ?? "<none>"}) may prompt ${target.name}`;
          } else if (coordinatorClaimVetoed && callerMember !== null) {
            denialReason = `swarm_prompt denied: bound member ${callerMember.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not prompt ${target.name} as coordinator; the binding is the authority — only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may prompt ${target.name}`;
          } else {
            denialReason = `swarm_prompt denied: only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may prompt ${target.name}`;
          }
          throw new InputError(denialReason);
        }
        const targetSessionID = target.sessionID.trim();
        const promptFn = requireHostSessionFn(ctx, "prompt");
        assertWorkflowToolCallActive(activeWorkflow);
        try {
          await promptFn({ sessionID: targetSessionID, text });
        } catch (error) {
          throw new InputError(
            `swarm_prompt prompt step failed for member ${target.name} session ${boundedEcho(targetSessionID)}: ${detailText(error)}`,
          );
        }
        // #1127: a workflow cancel/budget deadline that elapsed during the
        // prompt await must not register the binding or flip state to working.
        assertWorkflowToolCallActive(activeWorkflow);
        registerBoundSessionID(setupState, targetSessionID, target.name);
        // Best-effort receipt: the prompt already landed, so a registry
        // write failure never fails the revival (board/session are truth).
        const receiptFailures: string[] = [];
        bestEffortUpdateMember(runDir, target.name, { state: "working" }, receiptFailures);
        reportBestEffortFailures(ctx, "swarm_prompt receipt", receiptFailures);
        return jsonResult({ outcome: "prompted", name: target.name, sessionID: targetSessionID });
      }),
  });

  addAndRegister({
    name: "swarm_model",
    description:
      "Switch a member's model (Tier 3D1, §Q6): coordinator, or the member that added the target (parentMember), only — mirroring swarm_kill/swarm_prompt authority (#378/#352, tool-body gate on every named-target path; a bound member may not switch its own or others' model). Bound members switch only when not busy (session stays the same, conversation kept), then the registry declaration updates; unbound members update the registry only. The coordinator may omit name to switch its own session (no registry row). model is required unless effort is given (Tier 3E-A, #235): effort resolves to a variant verified against the live ctx.model.list() roster for the explicit model, else the target's declared model, else ctx.model.default() (coordinator self).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        name: memberSchema("Target member (default: caller-bound member, else coordinator self)."),
        model: modelSchema(),
        effort: { type: "string", minLength: 1, description: "Effort level resolved to a verified model variant; with no model, resolves against the target's declared model (else ctx.model.default() for coordinator self) (#235)." },
        quotaRemaining: { type: "number", minimum: 0, description: "Caller-REPORTED remaining allowance for the switch target (#337 degraded gate): 0 refuses unless useCredits/creditsAvailable. Omit when unknown — no host quota surface exists." },
        useCredits: { type: "boolean", description: "Permit proceeding on credits when quotaRemaining is exhausted (#337)." },
        creditsAvailable: { type: "boolean", description: "Alias permit: credits are available when quotaRemaining is exhausted (#337)." },
      },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        const activeWorkflow = currentWorkflowRecord();
        assertAllowedKeys(record, ["runId", "name", "model", "effort", "quotaRemaining", "useCredits", "creditsAvailable"]);
        const runId = requireRunId(record);
        const effort = optionalEffort(record);
        const explicitModelRaw = Object.hasOwn(record, "model") ? record["model"] : undefined;
        const explicitRef =
          explicitModelRaw === undefined ? undefined : await resolveModelInput(ctx, explicitModelRaw);
        if (explicitRef === undefined && effort === undefined) throw new InputError("model is required");
        // #337 quota gate (caller-supplied only) before any switch/read.
        assertQuotaGate(optionalQuotaGate(record), "swarm_model");
        const nameOpt = optionalString(record, "name");
        if (nameOpt !== undefined) {
          if (nameOpt.trim() === "") {
            throw new InputError("name must be a non-empty string");
          }
          // #1135: "all" is the agy whole-live-roster selector for model
          // (never a registrable member name); base shard names validate
          // through the normal member pattern.
          if (nameOpt !== "all") requireValidMemberName(nameOpt, "name");
        }
        const runDir = runDirFor(ctx, runId);
        // #655: effective (project-wide) binding, so a bound
        // non-coordinator member cannot reach the coordinator
        // self-switch branch or the named-target gate by claiming the
        // coordinator agent — see the named-target check below.
        const callerMember = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        const parentCaller = targetRunBoundMember(runDir, callCtx);
        const targetName = nameOpt ?? parentCaller?.name;
        if (targetName === undefined) {
          // #669 CR: bound-member veto applies here too — a session bound
          // to a non-coordinator member in ANY run may not self-switch by
          // claiming the coordinator agent (mirrors the named-target gate).
          if (callerMember !== null && callerMember.name !== "coordinator") {
            throw new InputError(
              `swarm_model denied: bound member ${callerMember.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not switch its own model as coordinator; the binding is the authority — a bound member may not switch its own or others' model`,
            );
          }
          if (!isCoordinatorAgent(callCtx)) {
            throw new InputError("swarm_model denied: no target member and caller is not the coordinator");
          }
          const selfSessionID = callSessionID(callCtx);
          if (selfSessionID === null) {
            throw new InputError("swarm_model denied: coordinator self-switch requires the caller sessionID");
          }
          // Effort-only self-switch resolves against the host default model (#235).
          const selfBase = explicitRef ?? (await defaultModelRef(ctx));
          if (selfBase === null) {
            throw new InputError(
              "swarm_model effort given without any resolvable model: pass model, or ensure ctx.model.default() resolves a model",
            );
          }
          const modelRef =
            effort !== undefined
              ? await applyEffortVariant(ctx, effortBaseRef(selfBase, explicitRef !== undefined), effort, "swarm_model")
              : selfBase;
          assertWorkflowToolCallActive(activeWorkflow);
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
        // #1135: resolve the target set. "all" selects every live
        // non-coordinator member; an exact member name wins; otherwise a
        // base name selects its `${name}-<k>` sharded group members.
        const allMembers = listMembers(runDir);
        let targets: MemberRecord[];
        let groupMode = false;
        const allMode = targetName === "all";
        if (allMode) {
          targets = allMembers.filter(
            (member) => member.name !== "coordinator" && member.state !== "killed",
          );
          if (targets.length === 0) {
            throw new InputError('swarm_model denied: name "all" matches no live members');
          }
        } else {
          const exactTarget = allMembers.find((member) => member.name === targetName);
          if (exactTarget !== undefined) {
            if (exactTarget.state === "killed") {
              throw new InputError(`swarm_model denied: member ${exactTarget.name} is killed`);
            }
            targets = [exactTarget];
          } else {
            const shards = findShardMembers(allMembers, targetName);
            if (shards.length === 0) {
              const missing = getMember(runDir, targetName);
              targets = [missing];
            } else {
              groupMode = true;
              targets = shards.filter((member) => member.state !== "killed");
              if (targets.length === 0) {
                throw new InputError(`swarm_model denied: member ${targetName} group is killed`);
              }
            }
          }
        }
        // #378/#352 caller gate on the named-target path (the no-target
        // coordinator-self branch above was already gated): only the
        // coordinator, or the member that added the target
        // (parentMember) — mirroring swarm_kill/swarm_prompt authority —
        // may re-model a member. This covers named self-switches and the
        // no-name path after it resolves to the caller-bound member, so a
        // bound worker can no longer re-price its own or others' model.
        // #655: binding over claim — a bound non-coordinator member's
        // claimed coordinator agent contributes no authority here; its
        // coordinator-record / parentMember authority is unaffected.
        const coordinatorClaimVetoed =
          isCoordinatorAgent(callCtx) && callerMember !== null && callerMember.name !== "coordinator";
        for (const target of targets) {
          // #655 P3: a killed parent's parentMember authority lapses with
          // its state; the coordinator-record leg above is unaffected.
          const killedParentClaim =
            parentCaller !== null && parentCaller.state === "killed" && target.parentMember === parentCaller.name;
          const modelAuthorized =
            (isCoordinatorAgent(callCtx) && !coordinatorClaimVetoed) ||
            parentCaller?.name === "coordinator" ||
            (parentCaller !== null && parentCaller.state !== "killed" && target.parentMember === parentCaller.name);
          if (!modelAuthorized) {
            let denialReason: string;
            if (killedParentClaim && parentCaller !== null) {
              denialReason = `swarm_model denied: bound member ${parentCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no parent authority; only the coordinator or the live parent member (${target.parentMember ?? "<none>"}) may switch ${target.name}'s model`;
            } else if (coordinatorClaimVetoed && callerMember !== null) {
              denialReason = `swarm_model denied: bound member ${callerMember.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not switch ${target.name}'s model as coordinator; the binding is the authority — only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may switch ${target.name}'s model`;
            } else {
              denialReason = `swarm_model denied: only the coordinator or the parent member (${target.parentMember ?? "<none>"}) may switch ${target.name}'s model`;
            }
            throw new InputError(denialReason);
          }
        }
        // Effort-only switch resolves against the target's declared model,
        // else the host default (#235); explicit model always wins. Any
        // non-explicit base variant (inherited/declared/default) is
        // discarded when effort overrides it — the caller supplied no
        // conflicting input; conflict rejection stays for an explicitly
        // supplied model.variant ≠ effort (#488 #14). Resolve every target
        // first so a resolution failure leaves zero side effects.
        const planned: Array<{ target: MemberRecord; modelRef: MemberModelRef }> = [];
        for (const target of targets) {
          const resolvedBase = explicitRef ?? target.model ?? (await defaultModelRef(ctx));
          const targetBase =
            effort !== undefined && resolvedBase !== null
              ? effortBaseRef(resolvedBase, explicitRef !== undefined)
              : resolvedBase;
          if (targetBase === null) {
            throw new InputError(
              "swarm_model effort given without any resolvable model: pass model, declare a model for the target, or ensure ctx.model.default() resolves a model",
            );
          }
          const modelRef =
            effort !== undefined ? await applyEffortVariant(ctx, targetBase, effort, "swarm_model") : targetBase;
          planned.push({ target, modelRef });
        }
        assertWorkflowToolCallActive(activeWorkflow);
        // Preflight every bound target's busy state before switching any.
        for (const entry of planned) {
          const target = entry.target;
          if (target.sessionID === null) continue;
          const getFn = requireHostSessionFn(ctx, "get");
          let parsedGet: ParsedSessionGet;
          try {
            parsedGet = parseSessionGet(await getFn({ sessionID: target.sessionID }));
          } catch (error) {
            throw new InputError(
              `swarm_model cannot verify member ${target.name} is not busy (session.get failed): ${detailText(error)}`,
            );
          }
          // #1127: a cancel/budget expiry during the busy check must stop
          // before switchModel is sent to the host.
          assertWorkflowToolCallActive(activeWorkflow);
          if (parsedGet.busy === true && parsedGet.idle !== true) {
            throw new InputError(`swarm_model refused: member ${target.name} is busy; wait for it to stop`);
          }
        }
        const switchedMembers: Array<Record<string, unknown>> = [];
        for (const entry of planned) {
          const target = entry.target;
          const modelRef = entry.modelRef;
          assertWorkflowToolCallActive(activeWorkflow);
          if (target.sessionID !== null) {
            const switchFn = requireHostSessionFn(ctx, "switchModel");
            try {
              await switchFn({ sessionID: target.sessionID, model: modelRef });
            } catch (error) {
              throw new InputError(
                `swarm_model switchModel failed for member ${target.name} session ${boundedEcho(target.sessionID)}: ${detailText(error)}`,
              );
            }
            assertWorkflowToolCallActive(activeWorkflow);
            try {
              updateMember(runDir, target.name, { model: modelRef });
            } catch (error) {
              throw new InputError(
                `swarm_model switched session ${boundedEcho(target.sessionID)} for member ${target.name} but the registry update failed: ${detailText(error)}`,
              );
            }
            switchedMembers.push({
              name: target.name,
              sessionID: target.sessionID,
              model: modelRef,
              switched: target.name,
            });
          } else {
            updateMember(runDir, target.name, { model: modelRef });
            switchedMembers.push({
              name: target.name,
              sessionID: null,
              model: modelRef,
              switched: target.name,
            });
          }
        }
        if (allMode || groupMode) {
          const first = switchedMembers[0];
          const firstModel = planned[0]?.modelRef;
          const sameModel =
            firstModel !== undefined &&
            planned.every((entry) => sameMemberModelRef(entry.modelRef, firstModel));
          const payload: Record<string, unknown> = {
            switched: allMode ? "all" : targetName,
            name: allMode ? "all" : targetName,
            members: switchedMembers,
            ...(sameModel ? { model: firstModel } : {}),
          };
          if (first === undefined) payload["sessionID"] = null;
          return jsonResult(payload);
        }
        const single = switchedMembers[0];
        if (single === undefined) {
          throw new InputError("swarm_model denied: no target member to switch");
        }
        return jsonResult({
          switched: single["switched"],
          name: single["name"],
          model: single["model"],
          sessionID: single["sessionID"],
        });
      }),
  });

  addAndRegister({
    name: "swarm_models",
    description:
      "List host models live (Tier 3D1, §Q6/#337): one line per model `providerID/id variants=… quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)`, plus a `default:` line. Quota is an honestly DECLARED degraded port (GT §11): the host exposes no quota surface, so remaining/reset are never numbers fabricated here; operator allowances live on members (declaredAllowance in swarm_status) and caller-supplied remaining can gate swarm_add/swarm_model. No model ids are hardcoded. Shipped subagent frontmatter denies swarm_models for every subagent role; the tool body refuses those callers too (#659).",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, []);
        assertNotDeniedByFrontmatter("swarm_models", callCtx, SWARM_SUBAGENT_ROLES);
        assertNotBoundMemberSession(setupState, "swarm_models", callCtx, resolveCwd(ctx));
        const listFn = requireHostModelFn(ctx, "list");
        let rawList: unknown;
        try {
          rawList = await listFn(undefined);
        } catch (error) {
          throw new InputError(`host model API unavailable: ctx.model.list failed: ${detailText(error)}`);
        }
        let entries: unknown[] = [];
        if (Array.isArray(rawList)) {
          entries = rawList;
        } else if (isRecord(rawList) && Array.isArray(safeGet(rawList, "data"))) {
          entries = safeGet(rawList, "data") as unknown[];
        }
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
          // #883: escape/reject raw control characters from host metadata at
          // the single-line render sink so they cannot forge extra lines.
          const providerText = escapeControlChars(providerID);
          const modelText = escapeControlChars(id);
          const variantsText =
            variantIDs.length > 0
              ? variantIDs.map((variantID) => escapeControlChars(variantID)).join(",")
              : "-";
          return `${providerText}/${modelText} variants=${variantsText} quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)`;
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
                defaultText = `${escapeControlChars(providerID)}/${escapeControlChars(id)}`;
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

  addAndRegister({
    name: "swarm_title",
    description:
      "Set the run title (Tier 3D1/#334): persists it to run.json (queryable via swarm_status/CLI status, agy title property) AND posts `[title] <title>` as coordinator; returns JSON {seq, title, open_board}. Coordinator agent only.",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        title: {
          type: "string",
          minLength: 1,
          maxLength: MAX_BOARD_TEXT_BYTES - "[title] ".length,
          description: `Run title text (the "[title] " board post, prefix included, must fit ${MAX_BOARD_TEXT_BYTES} persisted JSON string bytes at runtime; schema counts characters, runtime counts persisted JSON string bytes; control characters are refused).`,
        },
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
        const runDir = runDirFor(ctx, runId);
        // #655: binding is the authority — a claimed coordinator agent
        // does not authorize a session bound to a non-coordinator
        // member. A bound coordinator record is not vetoed.
        const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        if (boundCaller !== null && boundCaller.name !== "coordinator") {
          throw new InputError(
            `swarm_title denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not set title as coordinator; the binding is the authority, only the coordinator may set the run title`,
          );
        }
        // #613: control characters (CR/LF/DEL/C0) would forge lines in
        // swarm_status, so refuse them before any mutation; core
        // setRunTitle enforces the same invariant.
        if (hasControlChars(title)) {
          throw new InputError(`swarm_title title must not contain control characters: ${boundedEcho(title)}`);
        }
        // #591: validate the exact `[title] <title>` board post UTF-8 byte
        // length BEFORE persisting the title — otherwise an oversized title
        // was saved to run.json and only the board append failed, leaving a
        // partial mutation. Boundary (prefix included) is inclusive.
        const boardText = `[title] ${title}`;
        const boardTextBytes = persistedJsonStringBytes(boardText);
        if (boardTextBytes > MAX_BOARD_TEXT_BYTES) {
          throw new InputError(
            `title exceeds the ${MAX_BOARD_TEXT_BYTES}-byte board cap as a [title] post (got ${boardTextBytes} persisted JSON string bytes incl. the "[title] " prefix)`,
          );
        }
        // #698: preflight core's aggregate mention/channel caps of the exact
        // persisted `[title] <title>` post BEFORE setRunTitle so a rejected
        // title never leaves a partial run.json mutation with no board post.
        assertBoardPostMentionAndChannelCaps(boardText);
        // #1138: preflight board health BEFORE any run.json mutation and keep
        // the previous title for rollback if the append itself fails later
        // (corrupt/missing board, lock/IO error): a failed title call must
        // never leave run.json mutated with no [title] post.
        const previousTitle = loadRun(runDir).title;
        readBoard(runDir, 0);
        // #334: persist first (fails closed on a corrupt run) so the title
        // is queryable state; the [title] post remains for board readers.
        setRunTitle(runDir, title);
        let message;
        try {
          message = appendCoordinatorBoardMessage(ctx, runDir, { text: boardText });
        } catch (error) {
          try {
            setRunTitle(runDir, previousTitle ?? null);
          } catch (rollbackError) {
            throw new Error(
              `swarm_title board append failed and run.json title rollback failed: ${detailText(error)}; rollback: ${detailText(rollbackError)}`,
            );
          }
          throw error;
        }
        return jsonResult({ seq: message.seq, title, open_board: join(runDir, "board.jsonl") });
      }),
  });

  addAndRegister({
    name: "swarm_channel",
    description:
      "Channel operations (Tier 3D1): op create|subscribe|unsubscribe|list|archive over the member registry. Coordinator may run any op; a bound member may subscribe/unsubscribe only itself (member omitted = caller); list is a read for any caller (mirroring board_read visibility). `name` is the channel name; list returns JSON {channels} including archived flags. Mistyped name/topic/member values present for any op are refused even when that op does not read them (#427).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"], description: "Channel operation." },
        name: channelNameSchema("Channel name (required except for list)."),
        topic: {
          type: "string",
          maxLength: MAX_CHANNEL_TOPIC_BYTES,
          description: `Channel topic for create (runtime at most ${MAX_CHANNEL_TOPIC_BYTES} persisted JSON string bytes; schema counts characters, runtime counts persisted JSON string bytes).`,
        },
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
        // #427: every declared field PRESENT is type/pattern-checked up
        // front, regardless of op — a mistyped stale-op field must never
        // silently succeed when the host schema is bypassed (direct
        // execute / workflow call_tool dispatch). Required-ness per op
        // stays in the branches below.
        if (Object.hasOwn(record, "name")) {
          const presentName = optionalString(record, "name");
          if (presentName !== undefined && !CHANNEL_PATTERN.test(presentName)) {
            throw new InputError(`name is not a valid channel name: ${boundedEcho(presentName)}`);
          }
        }
        if (Object.hasOwn(record, "topic")) {
          const presentTopic = optionalString(record, "topic");
          if (presentTopic !== undefined) {
            // #847: reject control characters (CR/LF/DEL/C0) for EVERY op when
            // the field is present, matching createChannel/parseStoredChannel.
            if (hasControlChars(presentTopic)) {
              throw new InputError(
                `topic must not contain control characters: ${boundedEcho(presentTopic)}`,
              );
            }
            // #696: enforce the declared topic byte cap for EVERY op when the
            // field is present, matching createChannel's UTF-8 byte rule.
            const topicBytes = persistedJsonStringBytes(presentTopic);
            if (topicBytes > MAX_CHANNEL_TOPIC_BYTES) {
              throw new InputError(
                `topic must be at most ${MAX_CHANNEL_TOPIC_BYTES} bytes (persisted JSON string bytes, got ${topicBytes})`,
              );
            }
          }
        }
        if (Object.hasOwn(record, "member")) {
          const presentMember = optionalString(record, "member");
          if (presentMember !== undefined) requireValidMemberName(presentMember, "member");
        }
        const runDir = runDirFor(ctx, runId);
        const coordinatorClaim = isCoordinatorAgent(callCtx);
        if (op === "list") {
          const channels = loadMembers(runDir).channels.map((channel) => ({ ...channel }));
          return jsonResult({ channels });
        }
        // #724: binding over claimed coordinator — resolve the effective
        // bound caller (claimed run then project-wide registry scan) and
        // veto coordinator authority for any non-coordinator member record.
        const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
        const coordinatorClaimVetoed =
          coordinatorClaim && boundCaller !== null && boundCaller.name !== "coordinator";
        const coordinator = coordinatorClaim && !coordinatorClaimVetoed;
        // #793 review: membership grants (subscribe/unsubscribe) must come
        // from the TARGET run's binding, not a same-named member bound in
        // another run; keep project-wide effectiveBoundMember above only for
        // the coordinator-claim veto.
        const targetBoundCaller = targetRunBoundMember(runDir, callCtx);
        const channelName = requireNonEmptyString(record, "name");
        if (!CHANNEL_PATTERN.test(channelName)) {
          throw new InputError(`name is not a valid channel name: ${boundedEcho(channelName)}`);
        }
        if (op === "create" || op === "archive") {
          if (!coordinator) {
            if (coordinatorClaimVetoed && boundCaller !== null) {
              throw new InputError(
                `swarm_channel ${op} denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not ${op} channels as coordinator; the binding is the authority, only the coordinator may manage channels`,
              );
            }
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
        if (memberOpt?.trim() === "") {
          throw new InputError("member must be a non-empty string");
        }
        let targetMember: string | undefined;
        if (coordinator) {
          targetMember = memberOpt;
          if (targetMember === undefined) {
            throw new InputError(`swarm_channel ${op} denied: member is required`);
          }
        } else if (targetBoundCaller !== null) {
          targetMember = memberOpt ?? targetBoundCaller.name;
          if (targetMember !== targetBoundCaller.name) {
            if (coordinatorClaimVetoed) {
              throw new InputError(
                `swarm_channel ${op} denied: bound member ${targetBoundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not ${op} ${boundedEcho(targetMember)} as coordinator; the binding is the authority — a bound member may ${op} only itself`,
              );
            }
            throw new InputError(
              `swarm_channel ${op} denied: a member may ${op} only itself (caller ${targetBoundCaller.name})`,
            );
          }
        } else if (coordinatorClaimVetoed && boundCaller !== null) {
          throw new InputError(
            `swarm_channel ${op} denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not ${op} as coordinator; the binding is the authority`,
          );
        } else {
          throw new InputError(`swarm_channel ${op} denied: coordinator or the subscribing member only`);
        }
        if (op === "subscribe") subscribeMember(runDir, targetMember, channelName);
        else unsubscribeMember(runDir, targetMember, channelName);
        return jsonResult({ op, channel: channelName, member: targetMember });
      }),
  });

  addAndRegister({
    name: "monitor_wait",
    description:
      "Monitor tick (Tier 3E-A, §3.5/Q7, #187/#212/#245/#560/#603): park-slice loop (25s slices, 250ms polls) re-running core detectStall + the declared-allowance quota scan per slice (parallel session.get bounded by the remaining call budget). timeoutMs is the per-call budget (default 25000; must be an integer 0..55000, out-of-range rejected; 0 = exactly one slice). Returns JSON: {outcome:\"alerted\", report, seq} after posting one `@coordinator [stall] … (waitingOn: …)` board alert as monitor (re-alerts only on change or after 3 ticks, cap 3 per stall episode); {outcome:\"dormant\", reason:\"done\"|\"no-live-members\"|\"quiet-ticks\"} (coordinator [done] at head / no live non-monitor members / 5 quiet slices only while nobody is working — a working member keeps it ticking #603); {outcome:\"timeout\", report} at the call deadline; {outcome:\"aborted\", report} on host abort. Monitor or coordinator agents only. Alert/quota state is process-local per runId+caller session (lost on plugin unload).",
    input: {
      type: "object",
      properties: {
        runId: runIdSchema(),
        timeoutMs: {
          type: "integer",
          minimum: 0,
          maximum: BOARD_WAIT_MAX_TIMEOUT_MS,
          description:
            "Per-call budget in ms (0..55000, default 25000). 0 evaluates exactly one slice and returns timeout/dormant/alerted immediately. timeoutMs is a call budget, not a slice length: slices are at most 25s and break early when the board head or a member state/updatedAt changes; the quota/error scan is bounded by the remaining call budget (a short grace for 0).",
        },
      },
      required: ["runId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const record = requireInputObject(input);
        assertAllowedKeys(record, ["runId", "timeoutMs"]);
        const runId = requireRunId(record);
        const timeoutMs = optionalTimeoutMs(record);
        // Authority (Tier 3E-A): posting as `monitor` is privileged — only
        // the monitor or coordinator agent may run the tick (§3.5). The
        // fail-closed agent check mirrors plan_write/swarm_title.
        const agent = agentOf(callCtx).trim().toLowerCase();
        if (agent !== "monitor" && agent !== "coordinator") {
          throw new InputError(
            `monitor_wait denied: monitor or coordinator only (agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)})`,
          );
        }
        const runDir = runDirFor(ctx, runId);
        // #724/#829/#833: binding over claimed authority — a session bound
        // to a non-coordinator member may not post standing-role monitor
        // alerts by claiming coordinator; only a live target-run bound
        // exact-monitor-role member may run the tick as monitor, and a killed
        // bound member retains no standing-role authority in any run. No
        // state/quota scan/board post before denial.
        const assertMonitorAuthority = (): void => {
          const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, resolveCwd(ctx));
          if (boundCaller === null) return;
          if (boundCaller.state === "killed") {
            throw new InputError(
              `monitor_wait denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no standing-role authority`,
            );
          }
          const targetBound = targetRunBoundMember(runDir, callCtx);
          if (targetBound === null) {
            throw new InputError(
              `monitor_wait denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is not bound to this run and must not run the monitor tick as ${agent}; the binding is the authority, only the coordinator or a target-run bound monitor member may post standing-role monitor alerts`,
            );
          }
          if (targetBound.name !== "coordinator") {
            if (agent !== "monitor" || !boundMemberOwnsStandingRole(targetBound, "monitor")) {
              throw new InputError(
                `monitor_wait denied: bound member ${targetBound.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not run the monitor tick as ${agent}; the binding is the authority, only the coordinator or a bound monitor member may post standing-role monitor alerts`,
              );
            }
          }
        };
        assertMonitorAuthority();
        // #361: episode state is per caller session (fallback: agent), so a
        // monitor caller and a coordinator caller never interleave counters.
        const state = monitorStateFor(setupState, runId, callSessionID(callCtx) ?? agent);
        const callDeadline = Date.now() + timeoutMs;
        let lastReport: StallReport | null = null;
        for (;;) {
          // #1151: sleeps between slices can outlive the bound member's authority.
          assertMonitorAuthority();
          // --- one slice: load, detect, dormant checks, quota scan, alert gate.
          const board = readBoard(runDir, 0);
          const registry = loadMembers(runDir);
          const members = registry.members;
          const headSeq = board.length > 0 ? (board.at(-1)?.seq ?? 0) : 0;
          const doneSeq = monitorDoneSeq(board);
          // #344: pass now so stale-working (hung) members stop masking stalls.
          // #747 seam: forward registry channel records so unknown/archived
          // @#channel addresses follow real messagesFor wake semantics.
          const report = detectStall(
            { members, board, doneSeq, channels: registry.channels },
            { now: new Date().toISOString() },
          );
          lastReport = report;
          // #565/#879: host abort, owning workflow cancellation or expired
          // with_budget scope wins before any slice side effect (quota scan,
          // alert post, dormancy state) — return aborted with the report.
          if (monitorCallAborted(callCtx)) {
            return jsonResult({ outcome: "aborted", report });
          }
          const hasLiveNonMonitor = members.some(
            (member) => member.state !== "killed" && !isMonitorMemberRecord(member),
          );
          if (!hasLiveNonMonitor) {
            state.quietStreak = 0;
            state.quietSignature = null;
            return jsonResult({ outcome: "dormant", reason: "no-live-members" });
          }
          // #916: match detectStall's non-monitor head (#868) so monitor posts
          // never keep dormant(done) from firing after coordinator [done].
          if (doneSeq !== null && monitorNonMonitorHeadSeq(board, members) === doneSeq) {
            state.quietStreak = 0;
            state.quietSignature = null;
            return jsonResult({ outcome: "dormant", reason: "done" });
          }
          // #560: bound the quota/error scan by the remaining call budget
          // (timeoutMs=0 is the one-slice form whose deadline is already
          // spent; it gets a short immediate-slice grace so instant hosts
          // still post, but a hung host cannot multiply the budget by N).
          const scanBudgetMs =
            timeoutMs === 0 ? MONITOR_IMMEDIATE_SCAN_GRACE_MS : callDeadline - Date.now();
          if (scanBudgetMs > 0) {
            await monitorQuotaScan({
              ctx,
              callCtx,
              runDir,
              state,
              members,
              headSeq,
              scanBudgetMs,
              assertAuthority: assertMonitorAuthority,
            });
          }
          // #565/#879: abort or workflow cancellation may have flipped while
          // the quota scan awaited host calls — return aborted before
          // timeout/alert/dormant handling so no alert is posted and the
          // board is not mutated.
          if (monitorCallAborted(callCtx)) {
            return jsonResult({ outcome: "aborted", report });
          }
          // #1151: the quota scan awaited host calls; revalidate the bound
          // caller before any alert side effect (a killed member has no standing role).
          assertMonitorAuthority();
          // #739/#877: the quota/error scan awaits host calls; the board or
          // member registry may have changed meanwhile (a coordinator [done]
          // landing at the head, any external post, or a non-board member
          // state/kill transition). Re-read before any alert post or
          // quiet-tick decision so a stale pre-scan [stall] can never push
          // the board head past [done], and external churn is judged fresh.
          const freshBoard = readBoard(runDir, 0);
          const freshRegistry = loadMembers(runDir);
          const freshMembers = freshRegistry.members;
          const freshHeadSeq =
            freshBoard.length > 0 ? (freshBoard.at(-1)?.seq ?? 0) : 0;
          const freshDoneSeq = monitorDoneSeq(freshBoard);
          // #1139: the quota scan awaits host calls: re-check the call deadline
          // before any alert post and return a report built from fresh reads.
          // (timeoutMs=0 is the one-slice form whose deadline is already
          // past by construction — its alert path stays intact.)
          if (timeoutMs > 0 && Date.now() >= callDeadline) {
            const freshReport = detectStall(
              {
                members: freshMembers,
                board: freshBoard,
                doneSeq: freshDoneSeq,
                channels: freshRegistry.channels,
              },
              { now: new Date().toISOString() },
            );
            return jsonResult({ outcome: "timeout", report: freshReport });
          }
          const freshHasLiveNonMonitor = freshMembers.some(
            (member) => member.state !== "killed" && !isMonitorMemberRecord(member),
          );
          if (!freshHasLiveNonMonitor) {
            state.quietStreak = 0;
            state.quietSignature = null;
            return jsonResult({ outcome: "dormant", reason: "no-live-members" });
          }
          if (freshDoneSeq !== null && monitorNonMonitorHeadSeq(freshBoard, freshMembers) === freshDoneSeq) {
            state.quietStreak = 0;
            state.quietSignature = null;
            return jsonResult({ outcome: "dormant", reason: "done" });
          }
          // Own scan posts (quota/error) and their member-state side effects
          // are excluded from same-slice re-evaluation (preserving #344);
          // another author's board move or an external non-monitor member
          // state/kill transition invalidates the pre-scan report (#877).
          const externalBoardMove = freshBoard.some(
            (message) => message.seq > headSeq && message.from !== "monitor",
          );
          const preScanByName = new Map(members.map((member) => [member.name, member]));
          let externalMemberMove = freshMembers.length !== members.length;
          for (const fresh of freshMembers) {
            if (externalMemberMove) break;
            const previous = preScanByName.get(fresh.name);
            if (previous === undefined) {
              externalMemberMove = true;
              break;
            }
            if (fresh.state === previous.state && fresh.updatedAt === previous.updatedAt) continue;
            if (
              fresh.state === "error" &&
              freshBoard.some(
                (message) =>
                  message.seq > headSeq &&
                  message.from === "monitor" &&
                  message.text.startsWith(`@${fresh.name} [error] `),
              )
            ) {
              continue;
            }
            externalMemberMove = true;
            break;
          }
          let sliceReport = report;
          let sliceMembers = members;
          let sliceHeadSeq = headSeq;
          if (externalBoardMove || externalMemberMove) {
            sliceReport = detectStall(
              {
                members: freshMembers,
                board: freshBoard,
                doneSeq: freshDoneSeq,
                channels: freshRegistry.channels,
              },
              { now: new Date().toISOString() },
            );
            sliceMembers = freshMembers;
            sliceHeadSeq = freshHeadSeq;
            lastReport = sliceReport;
          }
          if (!sliceReport.stalled) {
            state.ticksSinceAlert += 1;
            state.alertsForStall = 0;
            state.lastSummary = "";
            // #603 (agy swarm_monitor): while anyone is working, keep
            // ticking — quiet slices must never park the monitor dormant
            // mid-task, or a later failed turn would have no watcher left.
            // Only nobody-working quiet slices count toward dormancy.
            const anyWorking = sliceMembers.some(
              (member) => member.state === "working" && !isMonitorMemberRecord(member),
            );
            if (anyWorking) {
              state.quietStreak = 0;
              state.quietSignature = null;
            } else {
              // #371: quiet ticks count only while the FULL input signature
              // (board head + member states/updatedAt) is unmoved since the
              // last slice. Any receipt/board churn — a new head, a state
              // flip, or a receipt-only updatedAt bump that broke the
              // previous slice early — starts a fresh quiet episode instead
              // of counting the broken slice as a full quiet tick. A truly
              // idle run (signature stable across slices) still goes
              // dormant after MONITOR_QUIET_TICKS slices.
              const signature = monitorSignature(sliceMembers, sliceHeadSeq);
              if (state.quietSignature !== signature) {
                state.quietSignature = signature;
                state.quietStreak = 0;
              }
              state.quietStreak += 1;
              if (state.quietStreak >= MONITOR_QUIET_TICKS) {
                // Consume the quiet episode so a later resume re-parks fresh.
                state.quietStreak = 0;
                state.quietSignature = null;
                return jsonResult({ outcome: "dormant", reason: "quiet-ticks" });
              }
            }
          } else {
            state.quietStreak = 0;
            state.quietSignature = null;
            const changed = sliceReport.summary !== state.lastSummary;
            if (changed) state.alertsForStall = 0;
            const decision = nextMonitorAlert({
              report: sliceReport,
              ticksSinceAlert: state.ticksSinceAlert,
              alertsForStall: state.alertsForStall,
              changed,
            });
            if (decision.alert) {
              // Route to the coordinator, not waitingOn[0]: the
              // coordinator is parked in board_wait and only a
              // @coordinator doorbell wakes it; waitingOn members are
              // cited in the text (plain names, no extra doorbells).
              const waitingOn = sliceReport.waitingOn ?? [];
              const cites = (sliceReport.citeSeqs.length > 0 ? sliceReport.citeSeqs : [sliceHeadSeq]).join(",");
              const posted = appendBoardMessage(runDir, {
                from: "monitor",
                text: `@coordinator [stall] ${sliceReport.summary} (waitingOn: ${waitingOn.join(", ")}) #${cites}`,
              });
              state.alertsForStall += 1;
              state.ticksSinceAlert = 0;
              state.lastSummary = sliceReport.summary;
              return jsonResult({ outcome: "alerted", report: sliceReport, seq: posted.seq });
            }
            state.ticksSinceAlert += 1;
            state.lastSummary = sliceReport.summary;
          }
          if (timeoutMs === 0) return jsonResult({ outcome: "timeout", report: sliceReport });
          if (Date.now() >= callDeadline) return jsonResult({ outcome: "timeout", report: sliceReport });
          // --- sleep the remainder of the slice, breaking early on input change.
          // The change baseline is re-read after the quota scan so our own
          // monitor posts do not masquerade as external changes.
          const baselineBoard = readBoard(runDir, 0);
          const baselineHead = baselineBoard.length > 0 ? (baselineBoard.at(-1)?.seq ?? 0) : 0;
          const baselineMembers = loadMembers(runDir).members;
          const baseline = monitorSignature(baselineMembers, baselineHead);
          const sliceDeadline = Math.min(Date.now() + MONITOR_SLICE_MS, callDeadline);
          let aborted = false;
          while (Date.now() < sliceDeadline) {
            await sleepMs(Math.min(BOARD_WAIT_POLL_MS, sliceDeadline - Date.now()));
            if (monitorCallAborted(callCtx)) {
              aborted = true;
              break;
            }
            const nowMembers = loadMembers(runDir).members;
            const nowBoard = readBoard(runDir, 0);
            const nowHead = nowBoard.length > 0 ? (nowBoard.at(-1)?.seq ?? 0) : 0;
            if (monitorSignature(nowMembers, nowHead) !== baseline) break;
          }
          if (aborted) return jsonResult({ outcome: "aborted", report: lastReport });
          if (Date.now() >= callDeadline) {
            // Fresh report for the timeout return (no extra tick, no alert past the deadline).
            const freshBoard = readBoard(runDir, 0);
            const freshRegistry = loadMembers(runDir);
            const freshReport = detectStall(
              {
                members: freshRegistry.members,
                board: freshBoard,
                doneSeq: monitorDoneSeq(freshBoard),
                channels: freshRegistry.channels,
              },
              { now: new Date().toISOString() },
            );
            return jsonResult({ outcome: "timeout", report: freshReport });
          }
          // Slice elapsed or inputs changed: evaluate the next slice.
        }
      }),
  });

  addAndRegister({
    name: "workflow_run",
    description:
      "Run a dynamic workflow (Tier 3D2, §3.4b/GT §4.2). The `script` is a DECLARATIVE JSON SPEC (data, never executed as code by default): {steps:[...], result?:expr}. Step kinds: log, phase, sleep, call, agent {prompt,schema,opts?}, agentMany {items,prompt,schema,opts?,mode?:parallel|pipeline}, budget {limits,steps}, tokens_used, trajectory, bindings {name:expr}, return expr. Expressions: JSON literals, {$args}, {$result}, {$var}, {$get:[expr,key]}, {$template:\"…{{name.path}}…\"}, {$agent:{…}}, {$call:[name,args?]}, {$tokens_used}, {$trajectory}, {$sleep}. Agent finish gate (required, #346): every agent call and every non-empty agentMany call MUST supply a schema — a schema-less call fails the workflow visibly before creating a session (an empty-items agentMany returns [] without invoking the gate); with schema the child must reply ONLY JSON (parsed+validated or WorkflowError; the gate implements the common keywords incl. exclusiveMinimum/maximum, multipleOf, min/maxProperties, patternProperties, prefixItems, uniqueItems, boolean subschemas, not, if/then/else, and unsupported assertion keywords such as $ref, $dynamicRef, or $recursiveRef or malformed schemas (including invalid pattern regexes) fail loudly instead of being ignored, #425/#601/#615/#978). Denied call_tool failures surface typed as {name:ToolDeniedError, denied:true} in workflow_status error (#346). opts {role?,type_name?,workspace?:inherit|share|branch|path,model?:tier|inherit|{id,providerID,variant?},sessionID?} (role aliases type_name; absent type_name inherits caller; sessionID reuses a session). Budgets: tokens=input+output+reasoning (cache excluded), BudgetExceeded on breach. Fan-out caps (#408): agentMany/parallel at most 16 items per step, at most 64 sessions created per call by default (an active budget max_agents governs when declared), args at most 256KiB serialized. Provide exactly one of script (inline ≤256KiB) or scriptPath (O_NOFOLLOW fd read ≤256KiB), plus description. Optional args (JSON, as $args), waitMsBeforeAsync (0–10000; >0 may return {status:running} and continue in background), cwd, runId (required for share/branch + named tiers), allowCode (deprecated: always rejected — no JS evaluation exists). Workflow failures return JSON {status:failed,…} (never thrown); tool misuse returns ERROR: text. A running workflow is cancelled via teamwork_workflow_status {workflowId, cancel:true} (#333) or by plugin unload, which interrupts in-flight sessions and settles it as cancelled. On settle, tracked sessions are removed and ephemeral share/branch workspaces are reaped (dirs deleted, ephemeral members marked killed, #341); inherit/explicit-path workspaces are untouched.",
    input: {
      type: "object",
      properties: {
        script: {
          type: "string",
          maxLength: MAX_WORKFLOW_SCRIPT_BYTES,
          description: `Declarative workflow spec JSON (runtime at most ${MAX_WORKFLOW_SCRIPT_BYTES} UTF-8 bytes; schema counts characters, runtime counts UTF-8 bytes); exactly one of script/scriptPath.`,
        },
        scriptPath: { type: "string", minLength: 1, description: "Path to a workflow script file (≤256KiB, symlinks refused); exactly one of script/scriptPath." },
        description: {
          type: "string",
          minLength: 1,
          maxLength: MAX_WORKFLOW_DESCRIPTION_CHARS,
          description: `Short workflow description (at most ${MAX_WORKFLOW_DESCRIPTION_CHARS} characters, #402).`,
        },
        args: { description: "Optional JSON value injected into the script as `args` (serialized ≤256KiB, #408)." },
        waitMsBeforeAsync: { type: "integer", minimum: 0, maximum: MAX_WORKFLOW_WAIT_MS, description: "Milliseconds to await inline before returning {status:\"running\"} and continuing in background (default 0 = await completion)." },
        cwd: { type: "string", minLength: 1, description: "Existing directory used as the inherit workspace location (default: setup location)." },
        runId: runIdSchema(),
        allowCode: { type: "boolean", description: "Deprecated: JS code evaluation was removed; true is always rejected and any present non-boolean is refused too. Kept in schema so stale callers fail loudly instead of silently." },
      },
      required: ["description"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const recordIn = requireInputObject(input);
        assertAllowedKeys(recordIn, [
          "script",
          "scriptPath",
          "description",
          "args",
          "waitMsBeforeAsync",
          "cwd",
          "runId",
          "allowCode",
        ]);
        // #402: description is capped like every other echoed/stored
        // payload (args already share the 256KiB script ceiling, #408).
        const workflowDescription = requireNonEmptyString(recordIn, "description");
        const workflowDescriptionChars = unicodeCodePointLength(workflowDescription);
        if (workflowDescriptionChars > MAX_WORKFLOW_DESCRIPTION_CHARS) {
          throw new InputError(
            `description must be at most ${MAX_WORKFLOW_DESCRIPTION_CHARS} characters (got ${workflowDescriptionChars})`,
          );
        }
        // #424: deprecated allowCode is validated BEFORE any script read
        // or record storage. Any present non-boolean ("true", 1, null, {})
        // is refused loudly — checking only `=== true` silently executed
        // stale callers that believed they had toggled code mode. Boolean
        // true keeps the designed loud rejection; false/omitted proceed.
        const allowCodeRaw = Object.hasOwn(recordIn, "allowCode") ? recordIn["allowCode"] : undefined;
        if (allowCodeRaw !== undefined && typeof allowCodeRaw !== "boolean") {
          throw new InputError(
            `workflow_run allowCode must be a boolean when present: ${boundedEcho(allowCodeRaw)} (omit it: scripts are declarative JSON specs only, no JS evaluation exists)`,
          );
        }
        if (allowCodeRaw === true) {
          throw new InputError(
            "workflow_run allowCode:true is no longer supported: scripts are declarative JSON specs only (no JS evaluation)",
          );
        }
        const allowCode = false;
        const hasScript = Object.hasOwn(recordIn, "script") && recordIn["script"] !== undefined;
        const hasScriptPath = Object.hasOwn(recordIn, "scriptPath") && recordIn["scriptPath"] !== undefined;
        if (hasScript && hasScriptPath) {
          throw new InputError("workflow_run: script and scriptPath are mutually exclusive (provide exactly one)");
        }
        if (!hasScript && !hasScriptPath) {
          throw new InputError("workflow_run requires exactly one of script or scriptPath");
        }
        let waitMs = 0;
        const waitMsRaw = Object.hasOwn(recordIn, "waitMsBeforeAsync")
          ? recordIn["waitMsBeforeAsync"]
          : undefined;
        if (waitMsRaw !== undefined) {
          if (typeof waitMsRaw !== "number" || !Number.isInteger(waitMsRaw) || waitMsRaw < 0 || waitMsRaw > MAX_WORKFLOW_WAIT_MS) {
            throw new InputError(
              `waitMsBeforeAsync must be an integer between 0 and ${MAX_WORKFLOW_WAIT_MS}: ${boundedEcho(waitMsRaw)}`,
            );
          }
          waitMs = waitMsRaw;
        }
        const cwdOpt = optionalString(recordIn, "cwd");
        if (cwdOpt !== undefined) {
          let isDir = false;
          try {
            isDir = statSync(cwdOpt).isDirectory();
          } catch {
            isDir = false;
          }
          if (!isDir) {
            throw new InputError(`cwd must be an existing directory: ${boundedEcho(cwdOpt)}`);
          }
        }
        let runId: string | undefined;
        let runDir: string | undefined;
        if (Object.hasOwn(recordIn, "runId") && recordIn["runId"] !== undefined) {
          runId = requireRunId(recordIn);
          // Fail fast on an unresolvable run (tier/workspace ops need it).
          runDir = runDirFor(ctx, runId);
        }
        // #322 spawn gate (before any record is stored): bound members,
        // swarm-role agents, and depth-budget sessions must not spawn
        // workflow children through this surface either. #325: without a
        // runId there is no runDir — pass the project dir so the gate can
        // scan registries for cross-process bindings.
        const callerDepth = assertSpawnAllowed(
          setupState,
          runDir,
          callCtx,
          "workflow_run",
          resolveCwd(ctx),
        );
        let script: string;
        if (hasScript) {
          const value = recordIn["script"];
          if (typeof value !== "string") throw new InputError("script must be a string");
          if (workflowScriptByteLength(value) > MAX_WORKFLOW_SCRIPT_BYTES) {
            throw new InputError(`script exceeds the ${MAX_WORKFLOW_SCRIPT_BYTES}-byte cap`);
          }
          script = value;
        } else {
          const scriptPath = requireNonEmptyString(recordIn, "scriptPath");
          const absolute = resolvePath(cwdOpt ?? resolveCwd(ctx), scriptPath);
          script = readWorkflowScriptFile(absolute);
        }
        workflowIdCounter += 1;
        const workflowId = `wf-${randomUUID().replaceAll("-", "").slice(0, 8)}-${workflowIdCounter}`;
        const parentWorkflow = currentWorkflowRecord();
        const record: WorkflowRecord = {
          workflowId,
          status: "running",
          cancelled: false,
          settled: false,
          parent: parentWorkflow,
          children: new Set(),
          swarmMembers: [],
          logs: [],
          phases: [],
          workspaces: [],
          ephemeralMembers: [],
          sessions: new Set(),
          createdSessions: new Set(),
          removedSessions: new Set(),
          cancelWaiters: new Set(),
          cleanupInitialized: false,
          pendingSessionRemovals: new Set(),
          pendingEphemeralReaps: new Set(),
          pendingSwarmReaps: new Map(),
          reservedSessions: 0,
          inFlight: new Set(),
          snapshots: new Map(),
          callSeq: 0,
        };
        // allowCode was rejected at the top of execute (#424), before the
        // script read and before any record could be stored (a stored
        // record would linger in "running" forever for a rejected call).
        // #408/#846 args byte cap — enforced during the snapshot walk itself
        // (exact compact-JSON byte budget, aborting before cloning/stringifying
        // unbounded shared-reference DAGs) and BEFORE storing any record (same
        // lingering-running-record hazard as allowCode above). Serialized
        // size is the bound that matters for fan-out via {$args:true}.
        // #654: presence is own-key based (explicit `args: undefined` is
        // present-but-non-JSON, not absent) and the value is strictly
        // snapshotted — non-JSON values fail here, coded and path-named,
        // never silently dropped/rewritten or late mid-workflow.
        let argsSnapshot: unknown = undefined;
        if (Object.hasOwn(recordIn, "args")) {
          let rawArgs: unknown;
          try {
            rawArgs = recordIn["args"];
          } catch (readError) {
            throw new InputError(`args must be a JSON-serializable value at args: ${detailText(readError)}`);
          }
          argsSnapshot = snapshotWorkflowArgs(rawArgs, MAX_WORKFLOW_ARGS_BYTES);
        }
        setupState.workflowRecords.set(workflowId, record);
        if (parentWorkflow !== undefined) parentWorkflow.children.add(record);
        const rt: WorkflowRuntime = {
          hostCtx: ctx,
          callCtx: callCtx ?? {},
          callerSessionID: callSessionID(callCtx),
          callerAgent: callAgentName(callCtx),
          callerDepth,
          setupLocationDir,
          setupState,
          toolExecuteRegistry,
          ...(cwdOpt !== undefined ? { cwdOpt } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(runDir !== undefined ? { runDir } : {}),
        };
        record.runtime = rt;
        const argsValue = argsSnapshot;
        // #329: this workflow's own execution runs under its effective
        // depth so nested spawn gates (assertSpawnAllowed) and any
        // further call_tool recursion see the real nesting level.
        // #553: it also runs under its active record context so nested
        // call_tool workflow_run/swarm_add link into this parent chain.
        const runPromise = workflowNestingDepth.run(callerDepth, () =>
          activeWorkflowRecord.run(record, async () => {
          try {
            const result = await runWorkflowScript(rt, record, script, argsValue, allowCode);
            const finalResult = result === undefined ? null : result;
            assertFiniteJsonNumbers(finalResult, "workflow result");
            try {
              JSON.stringify(finalResult);
            } catch (serializeError) {
              throw new WorkflowError(`workflow result is not JSON-serializable: ${detailText(serializeError)}`);
            }
            // #333: a cancel that landed mid-run wins over completion.
            if (!record.cancelled) {
              record.status = "completed";
              record.result = finalResult;
            }
          } catch (error) {
            if (!record.cancelled) {
              record.status = "failed";
              record.error = {
                name: safeErrorName(error),
                message: boundedEcho(errorMessage(error)),
                ...(error instanceof ToolDeniedError ? { denied: true } : {}),
              };
            }
          } finally {
            // #556: seal the record as settled before cleanup; late session
            // creations resolving after this point must never commit/track.
            record.settled = true;
            try {
              await cleanupWorkflow(rt, record);
            } catch (cleanupError) {
              appendWorkflowLog(record, `cleanup failed: ${detailText(cleanupError)}`);
            }
          }
          }),
        );
        record.promise = runPromise;
        if (waitMs <= 0) {
          await runPromise;
          return jsonResult(workflowStatusPayload(record));
        }
        const waitController = new AbortController();
        setupState.workflowWaitControllers.add(waitController);
        let finishedInline = false;
        try {
          finishedInline = await Promise.race([
            runPromise.then(() => true),
            sleepMs(waitMs, waitController.signal).then(() => false),
          ]);
        } finally {
          // #1266: never leave the unused waitMs timer ref'd after the race settles.
          waitController.abort();
          setupState.workflowWaitControllers.delete(waitController);
        }
        if (!finishedInline) {
          return jsonResult({
            workflowId,
            status: "running",
            phases: [...record.phases],
            logs: record.logs.slice(-100),
            workspaces: [...record.workspaces],
            sessions: [...record.sessions],
          });
        }
        return jsonResult(workflowStatusPayload(record));
      }),
  });

  addAndRegister({
    name: "workflow_status",
    description:
      "Poll a workflow started by teamwork_workflow_run (Tier 3D2): returns JSON {workflowId, status: running|completed|failed|cancelled, result?, error?, phases, logs (last 100), workspaces, sessions}. Pass cancel:true to cancel a running workflow (#333): flags it cancelled, interrupts in-flight sessions (settle cleanup removes them), and returns the payload with cancelled:true (false when it had already settled). Records are process-local: status is lost on plugin unload/host restart (unload cancels in-flight workflows first, #333); an unknown workflowId returns ERROR: content. Body gate (#659): shipped subagent frontmatter denies workflow_status for every subagent role and the body refuses them; cancel:true additionally requires coordinator-equivalent authority (coordinator agent without a bound-member veto, or the workflow-owning session).",
    input: {
      type: "object",
      properties: {
        workflowId: { type: "string", minLength: 1, description: "Workflow id returned by teamwork_workflow_run." },
        cancel: { type: "boolean", description: "Cancel the workflow if still running (#333): interrupt in-flight sessions and settle as cancelled. Idempotent on settled records." },
      },
      required: ["workflowId"],
      additionalProperties: false,
    },
    options: { namespace: "teamwork", codemode: false },
    execute: (input, callCtx) =>
      guard(async () => {
        const recordIn = requireInputObject(input);
        assertAllowedKeys(recordIn, ["workflowId", "cancel"]);
        const workflowId = requireNonEmptyString(recordIn, "workflowId");
        const cancel = Object.hasOwn(recordIn, "cancel") ? recordIn["cancel"] : undefined;
        if (cancel !== undefined && typeof cancel !== "boolean") {
          throw new InputError(`cancel must be a boolean: ${boundedEcho(cancel)}`);
        }
        const record = setupState.workflowRecords.get(workflowId);
        if (record === undefined) {
          if (cancel === true && foreignWorkflowRecordExists(setupState, workflowId)) {
            // #997: a workflow owned by another setup (project) is not
            // disclosed and not cancellable here; use the same InputError
            // path as any unknown id so guard returns ERROR: content.
            throw new InputError(
              `unknown workflowId ${boundedEcho(workflowId)} (workflow records are process-local and lost on plugin unload/host restart)`,
            );
          }
          throw new InputError(
            `unknown workflowId ${boundedEcho(workflowId)} (workflow records are process-local and lost on plugin unload/host restart)`,
          );
        }
        // #659 frontmatter-mirror gate: every shipped subagent role is
        // denied workflow_status; the body refuses them even when a
        // permissive-agent bound session reaches it. cancel:true is
        // destructive (#333 interrupts in-flight sessions), so it requires
        // coordinator-equivalent authority: the workflow-owning session,
        // or a coordinator claim with no bound-member veto (the binding is
        // the authority, #655). Unknown/no-agent callers keep the legacy
        // deny-direction posture (no positive denied identity).
        assertNotDeniedByFrontmatter(
          "workflow_status",
          callCtx,
          cancel === true ? new Set<string>() : SWARM_SUBAGENT_ROLES,
        );
        // #740: effective binding is registry-backed for no-runId workflows
        // too — the claimed run's registry when present, else the
        // project-wide bound-member scan (corrupt registry fails closed via
        // guard). A bound coordinator record is not vetoed.
        const resolveStatusBoundMember = (): MemberRecord | null => {
          const runtimeRunDir = record.runtime?.runDir;
          if (runtimeRunDir !== undefined) {
            return effectiveBoundMember(setupState, runtimeRunDir, callCtx, resolveCwd(ctx));
          }
          const sid = callSessionID(callCtx);
          if (sid === null) return null;
          const found = boundMemberInAnyRun(resolveCwd(ctx), sid);
          if (found !== null && found.name !== "coordinator") {
            registerBoundSessionID(setupState, found.sessionID, found.name);
          }
          return found;
        };
        const boundCaller = resolveStatusBoundMember();
        if (cancel === true) {
          const sessionID = callSessionID(callCtx);
          if (boundCaller !== null && boundCaller.name !== "coordinator") {
            throw new InputError(
              `workflow_status denied: bound member ${boundCaller.name} (session ${boundedEcho(sessionID ?? "")}) may not cancel workflow ${boundedEcho(workflowId)}; the binding is the authority, only the coordinator may cancel (body gate #659)`,
            );
          }
          if (boundCaller === null && sessionID !== null && setupState.boundMemberSessionIDs.has(sessionID)) {
            throw new InputError(
              `workflow_status denied: bound member session ${boundedEcho(sessionID)} may not cancel workflow ${boundedEcho(workflowId)}; the binding is the authority, only the coordinator may cancel (body gate #659)`,
            );
          }
          const ownerSession =
            sessionID !== null &&
            typeof record.runtime?.callerSessionID === "string" &&
            record.runtime.callerSessionID === sessionID;
          const tokens = agentTokensForDeny(callCtx);
          const subagentToken = tokens.some((token) => SWARM_SUBAGENT_ROLES.has(token));
          // #830: cancel:true requires exact coordinator identity
          // (isCoordinatorAgent, matching plan_write/swarm_title), not a
          // token-substring coordinator claim; absent/empty agent keeps its
          // documented legacy posture.
          const coordinatorClaim = isCoordinatorAgent(callCtx);
          const denyCancel =
            !ownerSession &&
            (subagentToken || (!coordinatorClaim && tokens.length > 0));
          if (denyCancel) {
            const agent = agentOf(callCtx);
            throw new InputError(
              `workflow_status denied: only the coordinator may cancel workflow ${boundedEcho(workflowId)} (agent: ${agent === "" ? "<unknown>" : boundedEcho(agent)}; body gate #659)`,
            );
          }
        } else if (boundCaller !== null && boundCaller.name !== "coordinator") {
          // Read gate bound veto: a bound non-coordinator member claiming a
          // permitted agent gains nothing regardless of its role (#655/#834).
          throw new InputError(
            `workflow_status denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) may not call workflow_status; the binding is the authority (body gate #659)`,
          );
        }
        if (cancel === true) {
          let didCancel = false;
          if (record.status === "running") {
            didCancel = record.runtime !== undefined ? await cancelWorkflowRecord(record.runtime, record) : false;
          } else if (record.runtime !== undefined && (record.settled || workflowHasPendingCleanup(record))) {
            // #559: retrying pending cleanup work on a settled/non-running
            // record is the documented retry surface; cancelled:false.
            await cleanupWorkflow(record.runtime, record);
          }
          const payload = workflowStatusPayload(record);
          payload["cancelled"] = didCancel;
          return jsonResult(payload);
        }
        return jsonResult(workflowStatusPayload(record));
      }),
  });
}

/** #846: compact JSON serialized bytes for a scalar workflow arg (`JSON.stringify` form). */
function workflowArgsScalarBytes(value: null | string | boolean | number): number {
  if (value === null) return 4;
  if (typeof value === "string") return persistedJsonStringBytes(value) + 2;
  if (typeof value === "boolean") return value ? 4 : 5;
  return JSON.stringify(value).length;
}

/** #846: charge compact JSON bytes during the args snapshot walk; fail closed at maxBytes. */
function chargeWorkflowArgsBytes(budget: { used: number; maxBytes: number }, bytes: number): void {
  budget.used += bytes;
  if (budget.used > budget.maxBytes) {
    throw new InputError(`args exceeds the ${budget.maxBytes}-byte cap`);
  }
}

/** #846: braces + commas + colons + key literals for a plain-object JSON serialization. */
function workflowArgsObjectOverhead(keys: string[]): number {
  let bytes = 2 + (keys.length > 0 ? keys.length - 1 : 0) + keys.length;
  for (const key of keys) bytes += persistedJsonStringBytes(key) + 2;
  return bytes;
}

/**
 * #848: exact decimal rational for a finite JS number using its shortest
 * round-trip decimal spelling (`String(number)`): value = significand * 10^exponent.
 * Returns null for non-finite values.
 */
function decimalRational(value: number): { significand: bigint; exponent: number } | null {
  if (!Number.isFinite(value)) return null;
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const integerPart = match[2] as string;
  const fractionPart = match[3] ?? "";
  const exponentPart = match[4] === undefined ? 0 : Number(match[4]);
  if (!Number.isSafeInteger(exponentPart)) return null;
  const significand = sign * BigInt(integerPart + fractionPart);
  const exponent = exponentPart - fractionPart.length;
  return { significand, exponent };
}

/**
 * #848: exact `multipleOf` check in decimal arithmetic — no fixed quotient
 * tolerance that accepts a true near-nonmultiple like 1.0000000005 for
 * multipleOf 1, while still accepting JSON decimal multiples whose binary
 * float quotient is inexact (0.3 / 0.1).
 */
function isExactMultipleOf(value: number, multipleOf: number): boolean {
  const valueRational = decimalRational(value);
  const divisorRational = decimalRational(multipleOf);
  if (valueRational === null || divisorRational === null) return false;
  if (divisorRational.significand === 0n) return false;
  const exponentDiff = valueRational.exponent - divisorRational.exponent;
  let numerator = valueRational.significand;
  let denominator = divisorRational.significand;
  if (exponentDiff > 0) {
    numerator *= 10n ** BigInt(exponentDiff);
  } else if (exponentDiff < 0) {
    denominator *= 10n ** BigInt(-exponentDiff);
  }
  return numerator % denominator === 0n;
}

/** #699/#842: plain JSON-shaped records only (Object.prototype or null prototype). */
function isPlainObjectPrototype(value: object): boolean {
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * #722: a nested `workflow_run` reports its own BudgetExceeded as a
 * failed-workflow JSON payload (not ERROR: text); surface that breach to
 * the enclosing workflow as typed BudgetExceeded with the child message.
 * Other nested failure JSON and unparseable/non-workflow text stay normal
 * call_tool values (no propagation).
 */
function checkedWorkflowToolText(name: string, bareName: string, toolText: string): string {
  if (bareName !== "workflow_run") return toolText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolText) as unknown;
  } catch {
    return toolText;
  }
  if (!isRecord(parsed) || safeGet(parsed, "status") !== "failed") return toolText;
  const nestedError = safeGet(parsed, "error");
  if (!isRecord(nestedError) || safeGet(nestedError, "name") !== "BudgetExceeded") return toolText;
  const nestedMessage = safeGet(nestedError, "message");
  const detail = typeof nestedMessage === "string" ? nestedMessage : toolText;
  throw new BudgetExceeded(`call_tool ${boundedEcho(name)} failed: ${boundedEcho(detail)}`);
}

/** #879/#962: host abort OR owning workflow cancelled/settled OR active with_budget scope expired (mirrors board_wait #737). */
function monitorCallAborted(callCtx: unknown): boolean {
  if (callAborted(callCtx)) return true;
  const activeWorkflow = currentWorkflowRecord();
  return activeWorkflow?.cancelled === true || activeWorkflow?.settled === true || budgetScopeCancelled();
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  // Chunked (#444): slice the wait into <=60s timers against a deadline
  // so the waited duration stays faithful for any finite input instead
  // of overflowing a single 32-bit setTimeout delay. Internal callers
  // pass small bounded values; wfSleep additionally refuses workflow
  // values beyond MAX_TIMEOUT_MS outright (visible WorkflowError).
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    if (signal?.aborted === true) {
      finish();
      return;
    }
    signal?.addEventListener("abort", finish, { once: true });
    const tick = (): void => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish();
        return;
      }
      timer = setTimeout(tick, Math.min(remaining, 60_000));
    };
    tick();
  });
}

type WorkflowSessionRemovalOutcome = { ok: true } | { ok: false; reason: string };

function trajectoryToolNamesOf(message: unknown): string[] {
  const names: string[] = [];
  if (!isRecord(message)) return names;
  const direct = safeGet(message, "tool") ?? safeGet(message, "toolName");
  if (typeof direct === "string") names.push(direct);
  for (const partKey of ["parts", "content"]) {
    const parts = safeGet(message, partKey);
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const candidate = safeGet(part, "tool") ?? safeGet(part, "name") ?? safeGet(part, "toolName");
      if (typeof candidate === "string") names.push(candidate);
    }
  }
  return names;
}

/** #1140/#1142: closed-shape top-level grammar and nested budget step-cap accounting. */
function assertWorkflowSpecShape(spec: Record<string, unknown>, steps: unknown[]): void {
  for (const key of Object.keys(spec)) {
    if (key !== "steps" && key !== "result") {
      throw new WorkflowError(`workflow spec: unknown field ${boundedEcho(key)} (allowed: steps, result)`);
    }
  }
  let totalSteps = 0;
  const pendingSteps: unknown[] = [...steps];
  while (pendingSteps.length > 0) {
    const candidate = pendingSteps.pop();
    totalSteps += 1;
    if (totalSteps > 512) throw new WorkflowError("workflow spec.steps exceeds the 512-step cap");
    if (!isRecord(candidate) || Object.keys(candidate).length !== 1 || !Object.hasOwn(candidate, "budget")) continue;
    const budgetBody = candidate["budget"];
    if (!isRecord(budgetBody) || !Object.hasOwn(budgetBody, "steps")) continue;
    const nestedSteps = budgetBody["steps"];
    if (!Array.isArray(nestedSteps)) continue;
    for (const nestedStep of nestedSteps) pendingSteps.push(nestedStep);
  }
}

/** #1130: any record in this setup already holds confirmed removal for the session. */
function workflowSessionConfirmedRemoved(setupState: PluginSetupState, sessionID: string): boolean {
  for (const record of setupState.workflowRecords.values()) {
    if (record.removedSessions.has(sessionID)) return true;
  }
  for (const record of setupState.workflowRetiringRecords) {
    if (record.removedSessions.has(sessionID)) return true;
  }
  return false;
}

/**
 * #1130: coalesce concurrent cleanups of the same workflow-owned session
 * (parent/child cancel or unload overlap) to one host remove call; a
 * confirmed removal is propagated by markWorkflowSessionRemoved.
 */
function removeWorkflowSessionOnce(
  rt: WorkflowRuntime,
  removeFn: HostFn,
  sessionID: string,
): Promise<WorkflowSessionRemovalOutcome> {
  const existing = rt.setupState.workflowSessionRemovals.get(sessionID);
  if (existing !== undefined) return existing;
  let pending: Promise<WorkflowSessionRemovalOutcome>;
  pending = (async (): Promise<WorkflowSessionRemovalOutcome> => {
    if (workflowSessionConfirmedRemoved(rt.setupState, sessionID)) return { ok: true };
    try {
      await removeFn({ sessionID });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: detailText(error) };
    }
  })().finally(() => {
    if (rt.setupState.workflowSessionRemovals.get(sessionID) === pending) {
      rt.setupState.workflowSessionRemovals.delete(sessionID);
    }
  });
  rt.setupState.workflowSessionRemovals.set(sessionID, pending);
  return pending;
}

/** #881: a confirmed session.remove is global truth — every record tracking the ID clears pending/inFlight/provenance without losing createdSessions budget counts (#553). */
function markWorkflowSessionRemovedEverywhere(
  setupState: PluginSetupState,
  sessionID: string,
  extraRecord?: WorkflowRecord,
): void {
  unregisterBoundSessionID(setupState, sessionID);
  const owners = new Set<WorkflowRecord>();
  if (extraRecord !== undefined) owners.add(extraRecord);
  for (const candidate of [...setupState.workflowRecords.values(), ...setupState.workflowRetiringRecords]) {
    if (
      candidate.createdSessions.has(sessionID) ||
      candidate.pendingSessionRemovals.has(sessionID) ||
      candidate.sessions.has(sessionID) ||
      candidate.inFlight.has(sessionID) ||
      candidate.removedSessions.has(sessionID)
    ) {
      owners.add(candidate);
    }
  }
  for (const owner of owners) {
    owner.pendingSessionRemovals.delete(sessionID);
    owner.inFlight.delete(sessionID);
    owner.removedSessions.add(sessionID);
  }
}

function markWorkflowSessionRemoved(
  rt: WorkflowRuntime,
  record: WorkflowRecord,
  sessionID: string,
): void {
  markWorkflowSessionRemovedEverywhere(rt.setupState, sessionID, record);
}

/** #882: retry targets include corrupt runs (their runDir can still hold a readable pending-session-removals.json). */
function pendingRemovalTargets(
  listing: ReturnType<typeof listRunsDetailed>,
): Array<{ runId: string; runDir: string; corrupt?: { code: string; error: string } }> {
  return [
    ...listing.corrupt.map((entry) => ({ runId: entry.runId, runDir: entry.runDir, corrupt: { code: entry.code, error: entry.error } })),
    ...listing.runs.map((run) => ({ runId: run.runId, runDir: run.runDir })),
  ];
}

function warnCorruptRunPendingRetry(hostCtx: unknown, runId: string, code: string, error: string, pendingCount: number): void {
  loudSignal(
    hostCtx,
    "warn",
    `[teamwork] WARN: pending session removal retry found corrupt run ${boundedEcho(runId)} (${code}: ${boundedEcho(error)}); retrying ${pendingCount} queued removal(s) from its run dir`,
  );
}

interface VerifierShellRedirect {
  target: string;
  fdDup: boolean;
}

interface VerifierShellProcessSubstitution {
  body: string;
  direction: "<" | ">";
}

interface VerifierShellSegment {
  words: string[];
  wordQuoted: boolean[];
  redirects: VerifierShellRedirect[];
  substitutions: string[];
  stdinScripts: string[];
  processSubstitutions: VerifierShellProcessSubstitution[];
  pipeToNext: boolean;
}

interface VerifierShellWordToken {
  kind: "word";
  value: string;
  quoted: boolean;
  start: number;
  end: number;
  substitutions: string[];
  processSubstitution?: VerifierShellProcessSubstitution;
}

interface VerifierShellRedirToken {
  kind: "redir";
  fdDup: boolean;
  output: boolean;
  start: number;
  hereString?: boolean;
}

interface VerifierShellSepToken {
  kind: "sep";
  pipe?: boolean;
}

type VerifierShellToken = VerifierShellWordToken | VerifierShellRedirToken | VerifierShellSepToken;

interface VerifierShellLexedWord {
  value: string;
  unquotedMask: boolean[];
  quoted: boolean;
  end: number;
  sawContent: boolean;
  substitutions: string[];
}

interface VerifierShellSubstitutionScan {
  body: string;
  next: number;
}

interface VerifierShellArithmeticScan {
  substitutions: string[];
  next: number;
}

interface VerifierShellDoubleQuotedScan {
  substitutions: string[];
  next: number;
}

interface VerifierOptionScanConfig {
  longValue: ReadonlySet<string>;
  shortValue: string;
  longScript?: ReadonlySet<string>;
  shortScript?: string;
  longValueIf?: (name: string, next: string | undefined) => boolean;
  consumeBooleanLiterals?: boolean;
  shellModeLong?: ReadonlySet<string>;
  shellModeShort?: string;
}

interface VerifierOptionScan {
  index: number;
  scriptSeen: boolean;
  script: string | null;
  shellMode: boolean;
}

interface VerifierShortOptionValueScan {
  option: string;
  attached: boolean;
  value: string;
}

type VerifierPackageRunnerMode = "npm" | "pnpm" | "yarn" | "bun";

type VerifierShellResolution =
  | { kind: "none" }
  | { kind: "command"; words: string[] }
  | { kind: "script"; script: string };

const VERIFIER_SHELL_MAX_DEPTH = 6;
const VERIFIER_SHELL_DEPTH_LABEL = "nested shell command depth limit";
const VERIFIER_SHELL_MAX_SUBSTITUTION_NESTING = 64;
const VERIFIER_SHELL_INTERPRETERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const VERIFIER_SHELL_RESERVED_PREFIXES: ReadonlySet<string> = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "for",
  "in",
  "case",
  "esac",
  "select",
  "{",
  "}",
  "!",
  "coproc",
  "builtin",
]);
const VERIFIER_SUDO_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-D",
  "-g",
  "-h",
  "-p",
  "-R",
  "-r",
  "-T",
  "-t",
  "-U",
  "-u",
  "--close-from",
  "--chdir",
  "--group",
  "--host",
  "--prompt",
  "--chroot",
  "--role",
  "--command-timeout",
  "--type",
  "--other-user",
  "--user",
]);
const VERIFIER_XARGS_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-I",
  "-n",
  "-P",
  "-s",
  "-d",
  "-a",
  "-E",
  "-L",
  "--replace",
  "--max-args",
  "--max-procs",
  "--max-chars",
  "--delimiter",
  "--arg-file",
  "--eof",
  "--max-lines",
  "--process-slot-var",
]);
const VERIFIER_FIND_EXEC_MARKERS: ReadonlySet<string> = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
]);
const VERIFIER_FIND_WRITE_MARKERS: ReadonlySet<string> = new Set([
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const VERIFIER_FIND_VALUE_PREDICATES: ReadonlySet<string> = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-regex",
  "-iregex",
  "-lname",
  "-ilname",
  "-wholename",
  "-iwholename",
  "-newer",
  "-anewer",
  "-cnewer",
  "-mtime",
  "-atime",
  "-ctime",
  "-mmin",
  "-amin",
  "-cmin",
  "-size",
  "-type",
  "-xtype",
  "-user",
  "-group",
  "-perm",
  "-uid",
  "-gid",
  "-links",
  "-inum",
  "-samefile",
  "-fstype",
  "-maxdepth",
  "-mindepth",
  "-printf",
  "-regextype",
  "-used",
  "-context",
]);
const VERIFIER_FORMATTER_COMMANDS: ReadonlySet<string> = new Set([
  "prettier",
  "eslint",
  "stylelint",
  "biome",
  "oxlint",
  "ruff",
  "standard",
  "ts-standard",
  "eslint_d",
  "dprint",
]);
const VERIFIER_ENV_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "argv0",
  "env0-from",
  "unset",
  "chdir",
]);
const VERIFIER_NPM_CONFIG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "_auth",
  "access",
  "allow-directory",
  "allow-file",
  "allow-git",
  "allow-remote",
  "allow-scripts",
  "also",
  "audit-level",
  "auth-type",
  "before",
  "ca",
  "cache",
  "cache-max",
  "cache-min",
  "cafile",
  "call",
  "cert",
  "cidr",
  "cpu",
  "depth",
  "diff",
  "diff-dst-prefix",
  "diff-src-prefix",
  "diff-unified",
  "editor",
  "expect-result-count",
  "expires",
  "fetch-retries",
  "fetch-retry-factor",
  "fetch-retry-maxtimeout",
  "fetch-retry-mintimeout",
  "fetch-timeout",
  "git",
  "globalconfig",
  "heading",
  "https-proxy",
  "include",
  "init-author-email",
  "init-author-name",
  "init-author-url",
  "init-license",
  "init-module",
  "init-type",
  "init-version",
  "init.author.email",
  "init.author.name",
  "init.author.url",
  "init.license",
  "init.module",
  "init.version",
  "install-strategy",
  "key",
  "libc",
  "local-address",
  "location",
  "lockfile-version",
  "loglevel",
  "logs-dir",
  "logs-max",
  "name",
  "maxsockets",
  "message",
  "min-release-age",
  "min-release-age-exclude",
  "node-gyp",
  "node-options",
  "noproxy",
  "omit",
  "only",
  "orgs",
  "os",
  "otp",
  "package",
  "pack-destination",
  "packages",
  "prefix",
  "preid",
  "provenance-file",
  "proxy",
  "registry",
  "replace-registry-host",
  "save-prefix",
  "sbom-format",
  "sbom-type",
  "scope",
  "scopes",
  "packages-and-scopes-permission",
  "orgs-permission",
  "password",
  "token-description",
  "script-shell",
  "searchexclude",
  "searchlimit",
  "searchopts",
  "searchstaleness",
  "shell",
  "tag",
  "tag-version-prefix",
  "umask",
  "user-agent",
  "userconfig",
  "viewer",
  "which",
  "workspace",
  "reg",
  "enjoy-by",
]);
const VERIFIER_NPM_WRAPPER_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  ...VERIFIER_NPM_CONFIG_VALUE_OPTIONS,
  "browser",
]);
const VERIFIER_PNPM_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "env-file",
  "dir",
  "store-dir",
  "state-dir",
  "npmrc-auth-file",
  "userconfig",
  "workspace-packages",
  "registry",
  "https-proxy",
  "http-proxy",
  "no-proxy",
  "reporter",
  "loglevel",
  "filter",
  "filter-prod",
  "test-pattern",
  "changed-files-ignore-pattern",
  "workspace-concurrency",
  "location",
  "cache-dir",
  "allow-build",
  "package",
  "cpu",
  "os",
  "libc",
]);
const VERIFIER_YARN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "cwd",
  "registry",
  "modules-folder",
  "cache-folder",
  "preferred-cache-folder",
  "global-folder",
  "link-folder",
  "prefix",
  "network-timeout",
  "network-concurrency",
  "mutex",
  "proxy",
  "https-proxy",
  "no-proxy",
  "use-yarnrc",
  "cache-key",
  "mode",
  "package",
  "command-name",
]);
const VERIFIER_BUN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "elide-lines",
  "filter",
  "shell",
  "watch-kill-signal",
  "preload",
  "require",
  "import",
  "inspect",
  "inspect-wait",
  "inspect-brk",
  "cpu-prof-name",
  "cpu-prof-dir",
  "cpu-prof-interval",
  "heap-prof-name",
  "heap-prof-dir",
  "heap-prof-interval",
  "install",
  "eval",
  "print",
  "port",
  "conditions",
  "fetch-preconnect",
  "max-http-header-size",
  "dns-result-order",
  "redirect-warnings",
  "disable-warning",
  "title",
  "unhandled-rejections",
  "console-depth",
  "user-agent",
  "cron-title",
  "cron-period",
  "main-fields",
  "extension-order",
  "tsconfig-override",
  "define",
  "drop",
  "feature",
  "loader",
  "jsx-factory",
  "jsx-fragment",
  "jsx-import-source",
  "jsx-runtime",
  "env-file",
  "cwd",
  "config",
  "package",
  "minimum-release-age",
  "registry",
  "ca",
  "cafile",
]);

function verifierNpmColorValue(name: string, next: string | undefined): boolean {
  return name === "color" && (next === "always" || next === "true" || next === "false");
}

function verifierPnpmConfigValue(name: string): boolean {
  return name.startsWith("config.");
}

const VERIFIER_NPM_WRAPPER_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_NPM_WRAPPER_VALUE_OPTIONS,
  shortValue: "LmCw",
  longScript: new Set(["call"]),
  shortScript: "c",
  longValueIf: verifierNpmColorValue,
  consumeBooleanLiterals: true,
};
const VERIFIER_NPM_EXEC_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_NPM_WRAPPER_VALUE_OPTIONS,
  shortValue: "pCwLm",
  longScript: new Set(["call"]),
  shortScript: "c",
  longValueIf: verifierNpmColorValue,
  consumeBooleanLiterals: true,
};
const VERIFIER_NPM_NPX_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_NPM_CONFIG_VALUE_OPTIONS,
  shortValue: "pCwLm",
  longScript: new Set(["call"]),
  shortScript: "c",
  longValueIf: verifierNpmColorValue,
};
const VERIFIER_PNPM_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_PNPM_VALUE_OPTIONS,
  shortValue: "CF",
  longValueIf: verifierPnpmConfigValue,
  shellModeLong: new Set(["shell-mode"]),
  shellModeShort: "c",
};
const VERIFIER_PNPM_NPX_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_PNPM_VALUE_OPTIONS,
  shortValue: "CFp",
  longValueIf: verifierPnpmConfigValue,
  shellModeLong: new Set(["shell-mode"]),
  shellModeShort: "c",
};
const VERIFIER_YARN_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_YARN_VALUE_OPTIONS,
  shortValue: "C",
};
const VERIFIER_YARN_NPX_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_YARN_VALUE_OPTIONS,
  shortValue: "Cp",
};
const VERIFIER_BUN_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_BUN_VALUE_OPTIONS,
  shortValue: "Frepdlc",
};
const VERIFIER_BUN_NPX_SCAN: VerifierOptionScanConfig = {
  longValue: VERIFIER_BUN_VALUE_OPTIONS,
  shortValue: "p",
};

function verifierIsDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index)!;
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function verifierIsShellAssignment(word: string): boolean {
  const equals = word.indexOf("=");
  if (equals <= 0) return false;
  let nameEnd = equals;
  if (word.charAt(nameEnd - 1) === "+") nameEnd -= 1;
  if (nameEnd <= 0) return false;
  const first = word.codePointAt(0)!;
  const firstValid =
    (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95;
  if (!firstValid) return false;
  for (let index = 1; index < nameEnd; index += 1) {
    const code = word.codePointAt(index)!;
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95;
    if (!valid) return false;
  }
  return true;
}

function verifierShellBasename(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

const VERIFIER_ALLOWED_TEMP_ROOTS: readonly string[] = ["/tmp", "/var/tmp"];

function verifierAllowedShellTarget(target: string): boolean {
  const t = normalize(target.replace(/^["']|["']$/g, ""));
  if (t === "/dev/null") return true;
  // Compare against configured temp roots + separator instead of embedding
  // a public-directory prefix literal directly (Sonar S5443), while keeping
  // the exact /tmp and /var/tmp redirect allowance.
  return VERIFIER_ALLOWED_TEMP_ROOTS.some(
    (root) => t === root || t.startsWith(`${root}/`),
  );
}

function verifierHexDigit(ch: string): number {
  const code = ch.codePointAt(0)!;
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function verifierDecodeAnsiCEscape(command: string, index: number): { value: string; next: number } {
  const escaped = command.charAt(index + 1);
  if (escaped === "") return { value: "", next: index + 1 };
  if (escaped === "\n") return { value: "", next: index + 2 };
  if (escaped === "n") return { value: "\n", next: index + 2 };
  if (escaped === "t") return { value: "\t", next: index + 2 };
  if (escaped === "r") return { value: "\r", next: index + 2 };
  if (escaped === "a") return { value: "\x07", next: index + 2 };
  if (escaped === "b") return { value: "\b", next: index + 2 };
  if (escaped === "f") return { value: "\f", next: index + 2 };
  if (escaped === "v") return { value: "\v", next: index + 2 };
  if (escaped === "e" || escaped === "E") return { value: "\x1b", next: index + 2 };
  if (escaped === "\\" || escaped === "'" || escaped === '"' || escaped === "?") {
    return { value: escaped, next: index + 2 };
  }
  if (escaped === "x" || escaped === "u" || escaped === "U") {
    let maxDigits: number;
    if (escaped === "x") maxDigits = 2;
    else if (escaped === "u") maxDigits = 4;
    else maxDigits = 8;
    let digits = 0;
    let codePoint = 0;
    let position = index + 2;
    while (digits < maxDigits) {
      const digit = verifierHexDigit(command.charAt(position));
      if (digit < 0) break;
      codePoint = codePoint * 16 + digit;
      digits += 1;
      position += 1;
    }
    if (digits === 0) return { value: escaped, next: index + 2 };
    if (codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return { value: String.fromCodePoint(codePoint), next: position };
    }
    return { value: "", next: position };
  }
  if (escaped >= "0" && escaped <= "7") {
    let digits = 0;
    let codePoint = 0;
    let position = index + 1;
    while (digits < 3) {
      const ch = command.charAt(position);
      if (ch < "0" || ch > "7") break;
      codePoint = codePoint * 8 + (ch.codePointAt(0)! - 48);
      digits += 1;
      position += 1;
    }
    return { value: String.fromCodePoint(codePoint & 0xff), next: position };
  }
  return { value: escaped, next: index + 2 };
}

function verifierReadSingleQuotedFrame(command: string, start: number): number {
  let index = start + 1;
  while (index < command.length && command.charAt(index) !== "'") index += 1;
  return index < command.length ? index + 1 : index;
}

/** Scan a backtick substitution body (escaped backticks stay nested). */
function verifierReadBacktick(command: string, start: number): VerifierShellSubstitutionScan {
  let index = start + 1;
  let body = "";
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\" && index + 1 < command.length) {
      const escaped = command.charAt(index + 1);
      if (escaped === "`" || escaped === "$" || escaped === "\\") {
        body += escaped;
      } else {
        body += ch;
        body += escaped;
      }
      index += 2;
      continue;
    }
    if (ch === "`") return { body, next: index + 1 };
    body += ch;
    index += 1;
  }
  return { body, next: command.length };
}

function verifierReadDoubleQuoted(
  command: string,
  start: number,
  nesting: number,
): VerifierShellDoubleQuotedScan {
  const substitutions: string[] = [];
  if (nesting >= VERIFIER_SHELL_MAX_SUBSTITUTION_NESTING) {
    return { substitutions: [command.slice(start + 1)], next: command.length };
  }
  let index = start + 1;
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\") {
      index += index + 1 < command.length ? 2 : 1;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(command, index);
      substitutions.push(scan.body);
      index = scan.next;
      continue;
    }
    if (ch === "$" && command.charAt(index + 1) === "(") {
      if (command.charAt(index + 2) === "(") {
        const scan = verifierReadArithmeticExpansion(command, index, nesting + 1);
        for (const substitution of scan.substitutions) substitutions.push(substitution);
        index = scan.next;
      } else {
        const scan = verifierReadDollarParen(command, index, nesting + 1);
        substitutions.push(scan.body);
        index = scan.next;
      }
      continue;
    }
    if (ch === '"') return { substitutions, next: index + 1 };
    index += 1;
  }
  return { substitutions, next: command.length };
}

function verifierSkipDoubleQuoted(command: string, start: number, nesting: number): number {
  return verifierReadDoubleQuoted(command, start, nesting).next;
}

/** Scan `$((...))` arithmetic as one word frame; collect embedded `$(...)`/backtick bodies. */
function verifierReadArithmeticExpansion(
  command: string,
  start: number,
  nesting: number,
): VerifierShellArithmeticScan {
  const substitutions: string[] = [];
  if (nesting >= VERIFIER_SHELL_MAX_SUBSTITUTION_NESTING) {
    return { substitutions: [command.slice(start)], next: command.length };
  }
  let index = start + 3;
  let depth = 2;
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\") {
      index += index + 1 < command.length ? 2 : 1;
      continue;
    }
    if (ch === "'") {
      index += 1;
      continue;
    }
    if (ch === '"') {
      const scan = verifierReadDoubleQuoted(command, index, nesting + 1);
      for (const substitution of scan.substitutions) substitutions.push(substitution);
      index = scan.next;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(command, index);
      substitutions.push(scan.body);
      index = scan.next;
      continue;
    }
    if (ch === "$" && command.charAt(index + 1) === "(") {
      if (command.charAt(index + 2) === "(") {
        // Nested `$((` is arithmetic too: both opens extend the paren frame.
        depth += 2;
        index += 3;
        continue;
      }
      const scan = verifierReadDollarParen(command, index, nesting + 1);
      substitutions.push(scan.body);
      index = scan.next;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      index += 1;
      if (depth === 0) return { substitutions, next: index };
      continue;
    }
    index += 1;
  }
  return { substitutions, next: command.length };
}

/** Scan a balanced `$(...)` body, tolerating quotes, escapes, nesting, EOF. */
function verifierReadDollarParen(
  command: string,
  start: number,
  nesting: number,
): VerifierShellSubstitutionScan {
  let index = start + 2;
  if (nesting >= VERIFIER_SHELL_MAX_SUBSTITUTION_NESTING) {
    return { body: command.slice(index), next: command.length };
  }
  let depth = 1;
  let body = "";
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\" && index + 1 < command.length) {
      body += ch;
      body += command.charAt(index + 1);
      index += 2;
      continue;
    }
    if (ch === "'") {
      const end = verifierReadSingleQuotedFrame(command, index);
      body += command.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '"') {
      const end = verifierSkipDoubleQuoted(command, index, nesting + 1);
      body += command.slice(index, end);
      index = end;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(command, index);
      body += command.slice(index, scan.next);
      index = scan.next;
      continue;
    }
    if (ch === "$" && command.charAt(index + 1) === "(" && command.charAt(index + 2) === "(") {
      const scan = verifierReadArithmeticExpansion(command, index, nesting + 1);
      body += command.slice(index, scan.next);
      index = scan.next;
      continue;
    }
    if (ch === "$" && command.charAt(index + 1) === "(") {
      const scan = verifierReadDollarParen(command, index, nesting + 1);
      body += command.slice(index, scan.next);
      index = scan.next;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      body += ch;
      index += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { body, next: index + 1 };
      body += ch;
      index += 1;
      continue;
    }
    body += ch;
    index += 1;
  }
  return { body, next: command.length };
}

/** Scan a balanced `<(...)`/`>(...)` process-substitution body. */
function verifierReadProcessSubstitution(
  command: string,
  start: number,
): VerifierShellSubstitutionScan {
  let index = start + 2;
  let depth = 1;
  let body = "";
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\" && index + 1 < command.length) {
      body += ch;
      body += command.charAt(index + 1);
      index += 2;
      continue;
    }
    if (ch === "'") {
      const end = verifierReadSingleQuotedFrame(command, index);
      body += command.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '"') {
      const end = verifierSkipDoubleQuoted(command, index, 0);
      body += command.slice(index, end);
      index = end;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(command, index);
      body += command.slice(index, scan.next);
      index = scan.next;
      continue;
    }
    if (ch === "$" && command.charAt(index + 1) === "(") {
      if (command.charAt(index + 2) === "(") {
        const scan = verifierReadArithmeticExpansion(command, index, 0);
        body += command.slice(index, scan.next);
        index = scan.next;
      } else {
        const scan = verifierReadDollarParen(command, index, 0);
        body += command.slice(index, scan.next);
        index = scan.next;
      }
      continue;
    }
    if (ch === "(") {
      depth += 1;
      body += ch;
      index += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      index += 1;
      if (depth === 0) return { body, next: index };
      body += ch;
      continue;
    }
    body += ch;
    index += 1;
  }
  return { body, next: command.length };
}

interface VerifierMaskedWord {
  value: string;
  mask: boolean[];
}

interface VerifierBraceGroup {
  start: number;
  end: number;
  alternatives: VerifierMaskedWord[];
}

function verifierBraceMatchingClose(
  word: string,
  mask: readonly boolean[],
  start: number,
): number {
  let depth = 1;
  let index = start + 1;
  while (index < word.length) {
    if (mask[index] === false) {
      index += 1;
      continue;
    }
    const ch = word.charAt(index);
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

function verifierSplitBraceCommaAlternatives(
  content: string,
  contentMask: readonly boolean[],
): VerifierMaskedWord[] | null {
  const parts: VerifierMaskedWord[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (contentMask[index] === false) continue;
    const ch = content.charAt(index);
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push({
        value: content.slice(start, index),
        mask: contentMask.slice(start, index).map((flag) => flag === true),
      });
      start = index + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push({
    value: content.slice(start),
    mask: contentMask.slice(start).map((flag) => flag === true),
  });
  return parts;
}

function verifierBraceSequenceAlternatives(content: string): string[] | null {
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(content);
  if (numeric !== null) {
    const first = Number(numeric[1]);
    const last = Number(numeric[2]);
    const rawStep = numeric[3] === undefined ? undefined : Number(numeric[3]);
    const direction = first <= last ? 1 : -1;
    const step = rawStep === undefined || rawStep === 0 ? direction : Math.abs(rawStep) * direction;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || !Number.isSafeInteger(step)) return null;
    const count = Math.floor(Math.abs(last - first) / Math.abs(step)) + 1;
    if (count > 256) return null;
    const values: string[] = [];
    for (let value = first, stepIndex = 0; stepIndex < count; stepIndex += 1, value += step) {
      values.push(String(value));
    }
    return values;
  }
  const alpha = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(content);
  if (alpha !== null) {
    const first = alpha[1]?.codePointAt(0) ?? 0;
    const last = alpha[2]?.codePointAt(0) ?? 0;
    const rawStep = alpha[3] === undefined ? undefined : Number(alpha[3]);
    const direction = first <= last ? 1 : -1;
    const step = rawStep === undefined || rawStep === 0 ? direction : Math.abs(rawStep) * direction;
    const count = Math.floor(Math.abs(last - first) / Math.abs(step)) + 1;
    if (!Number.isSafeInteger(step) || count > 256) return null;
    const values: string[] = [];
    for (let value = first, stepIndex = 0; stepIndex < count; stepIndex += 1, value += step) {
      values.push(String.fromCodePoint(value));
    }
    return values;
  }
  return null;
}

function verifierFindExpandableBrace(
  word: string,
  mask: readonly boolean[],
): VerifierBraceGroup | null {
  let index = 0;
  while (index < word.length) {
    if (mask[index] !== true) {
      index += 1;
      continue;
    }
    const ch = word.charAt(index);
    if (ch === "$" && word.charAt(index + 1) === "{" && mask[index + 1] === true) {
      const close = verifierBraceMatchingClose(word, mask, index + 1);
      if (close >= 0) {
        index = close + 1;
        continue;
      }
    }
    if (ch === "{") {
      const close = verifierBraceMatchingClose(word, mask, index);
      if (close >= 0) {
        const content = word.slice(index + 1, close);
        const contentMask = mask.slice(index + 1, close);
        const commaAlternatives = verifierSplitBraceCommaAlternatives(content, contentMask);
        if (commaAlternatives !== null) {
          return { start: index, end: close, alternatives: commaAlternatives };
        }
        if (contentMask.every((flag) => flag === true)) {
          const sequenceAlternatives = verifierBraceSequenceAlternatives(content);
          if (sequenceAlternatives !== null) {
            return {
              start: index,
              end: close,
              alternatives: sequenceAlternatives.map((value) => ({
                value,
                mask: new Array<boolean>(value.length).fill(true),
              })),
            };
          }
        }
      }
    }
    index += 1;
  }
  return null;
}

function verifierBraceExpandWord(
  word: string,
  mask: readonly boolean[],
  budget = 256,
): string[] {
  if (budget <= 0) return [word];
  const group = verifierFindExpandableBrace(word, mask);
  if (group === null) return [word];
  const prefix = word.slice(0, group.start);
  const suffix = word.slice(group.end + 1);
  const suffixMask = mask.slice(group.end + 1).map((flag) => flag === true);
  const results: string[] = [];
  for (const alternative of group.alternatives) {
    const remainder = alternative.value + suffix;
    const remainderMask = alternative.mask.concat(suffixMask);
    for (const expanded of verifierBraceExpandWord(remainder, remainderMask, budget - results.length)) {
      results.push(prefix + expanded);
      if (results.length >= budget) return results;
    }
  }
  return results;
}

/** Quote/escape-aware word lexer for the verifier shell guard (#781/#792). */
function verifierLexShellWord(command: string, start: number): VerifierShellLexedWord {
  let index = start;
  let value = "";
  let quoted = false;
  let sawContent = false;
  const substitutions: string[] = [];
  const unquotedMask: boolean[] = [];
  const append = (text: string, unquoted: boolean): void => {
    value += text;
    for (const _unit of text.split("")) {
      unquotedMask.push(unquoted);
    }
  };
  while (index < command.length) {
    const ch = command.charAt(index);
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">"
    ) {
      break;
    }
    if (ch === "'") {
      quoted = true;
      sawContent = true;
      index += 1;
      while (index < command.length && command.charAt(index) !== "'") {
        append(command.charAt(index), false);
        index += 1;
      }
      if (index < command.length) index += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      sawContent = true;
      index += 1;
      while (index < command.length && command.charAt(index) !== '"') {
        const inner = command.charAt(index);
        if (inner === "\\" && index + 1 < command.length) {
          const escaped = command.charAt(index + 1);
          if (escaped === "\n") {
            index += 2;
            continue;
          }
          if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") {
            append(escaped, false);
            index += 2;
            continue;
          }
          append(inner, false);
          append(escaped, false);
          index += 2;
          continue;
        }
        if (inner === "$" && command.charAt(index + 1) === "(") {
          if (command.charAt(index + 2) === "(") {
            const scan = verifierReadArithmeticExpansion(command, index, 0);
            for (const substitution of scan.substitutions) substitutions.push(substitution);
            append(command.slice(index, scan.next), false);
            index = scan.next;
            continue;
          }
          const scan = verifierReadDollarParen(command, index, 0);
          substitutions.push(scan.body);
          append(command.slice(index, scan.next), false);
          index = scan.next;
          continue;
        }
        if (inner === "`") {
          const scan = verifierReadBacktick(command, index);
          substitutions.push(scan.body);
          append(command.slice(index, scan.next), false);
          index = scan.next;
          continue;
        }
        append(inner, false);
        index += 1;
      }
      if (index < command.length) index += 1;
      continue;
    }
    if (ch === "\\") {
      if (index + 1 < command.length) {
        const escaped = command.charAt(index + 1);
        if (escaped === "\n") {
          index += 2;
          continue;
        }
        append(escaped, false);
        quoted = true;
        sawContent = true;
        index += 2;
      } else {
        append("\\", false);
        sawContent = true;
        index += 1;
      }
      continue;
    }
    if (ch === "$") {
      const next = command.charAt(index + 1);
      if (next === "(") {
        if (command.charAt(index + 2) === "(") {
          const scan = verifierReadArithmeticExpansion(command, index, 0);
          for (const substitution of scan.substitutions) substitutions.push(substitution);
          append(command.slice(index, scan.next), false);
          sawContent = true;
          index = scan.next;
          continue;
        }
        const scan = verifierReadDollarParen(command, index, 0);
        substitutions.push(scan.body);
        append(command.slice(index, scan.next), false);
        sawContent = true;
        index = scan.next;
        continue;
      }
      if (next === "'") {
        quoted = true;
        sawContent = true;
        index += 2;
        while (index < command.length && command.charAt(index) !== "'") {
          if (command.charAt(index) === "\\" && index + 1 < command.length) {
            const decoded = verifierDecodeAnsiCEscape(command, index);
            append(decoded.value, false);
            index = decoded.next;
            continue;
          }
          append(command.charAt(index), false);
          index += 1;
        }
        if (index < command.length) index += 1;
        continue;
      }
      if (next === '"') {
        quoted = true;
        sawContent = true;
        index += 1;
        continue;
      }
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(command, index);
      substitutions.push(scan.body);
      append(command.slice(index, scan.next), false);
      sawContent = true;
      index = scan.next;
      continue;
    }
    append(ch, true);
    sawContent = true;
    index += 1;
  }
  return { value, unquotedMask, quoted, end: index, sawContent, substitutions };
}

/** Tokenize into shell words, redirections, and command separators (#781). */
function verifierTokenizeShell(command: string): VerifierShellToken[] {
  const tokens: VerifierShellToken[] = [];
  let index = 0;
  while (index < command.length) {
    const ch = command.charAt(index);
    if (ch === "\\" && command.charAt(index + 1) === "\n") {
      index += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      index += 1;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "sep" });
      index += 1;
      continue;
    }
    if (ch === "#") {
      while (index < command.length && command.charAt(index) !== "\n") index += 1;
      continue;
    }
    if ((ch === "<" || ch === ">") && command.charAt(index + 1) === "(") {
      const scan = verifierReadProcessSubstitution(command, index);
      tokens.push({
        kind: "word",
        value: ch === "<" ? "<(process-substitution)" : ">(process-substitution)",
        quoted: false,
        start: index,
        end: scan.next,
        substitutions: [],
        processSubstitution: { body: scan.body, direction: ch },
      });
      index = scan.next;
      continue;
    }
    if (command.startsWith("&>>", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 3;
      continue;
    }
    if (command.startsWith("&>", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 2;
      continue;
    }
    if (command.startsWith("<<<", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: false, start: index, hereString: true });
      index += 3;
      continue;
    }
    if (command.startsWith("<<-", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: false, start: index });
      index += 3;
      continue;
    }
    if (command.startsWith("<<", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: false, start: index });
      index += 2;
      continue;
    }
    if (command.startsWith("<>", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 2;
      continue;
    }
    if (command.startsWith("<&", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: false, start: index });
      index += 2;
      continue;
    }
    if (ch === "<") {
      tokens.push({ kind: "redir", fdDup: false, output: false, start: index });
      index += 1;
      continue;
    }
    if (command.startsWith(">>", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 2;
      continue;
    }
    if (command.startsWith(">|", index)) {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 2;
      continue;
    }
    if (command.startsWith(">&", index)) {
      tokens.push({ kind: "redir", fdDup: true, output: true, start: index });
      index += 2;
      continue;
    }
    if (ch === ">") {
      tokens.push({ kind: "redir", fdDup: false, output: true, start: index });
      index += 1;
      continue;
    }
    if (command.startsWith("|&", index)) {
      tokens.push({ kind: "sep", pipe: true });
      index += 2;
      continue;
    }
    if (command.startsWith("&&", index) || command.startsWith("||", index)) {
      tokens.push({ kind: "sep" });
      index += 2;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "sep", pipe: true });
      index += 1;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "(" || ch === ")") {
      tokens.push({ kind: "sep" });
      index += 1;
      continue;
    }
    const word = verifierLexShellWord(command, index);
    if (word.end <= index) {
      index += 1;
      continue;
    }
    if (word.sawContent) {
      const values = verifierBraceExpandWord(word.value, word.unquotedMask);
      for (const value of values) {
        tokens.push({
          kind: "word",
          value,
          quoted: word.quoted,
          start: index,
          end: word.end,
          substitutions: word.substitutions,
        });
      }
    }
    index = word.end;
  }
  return tokens;
}

/** Parse shell tokens into simple command segments with output redirect targets (#780). */
function verifierParseShell(command: string): VerifierShellSegment[] {
  const tokens = verifierTokenizeShell(command);
  const segments: VerifierShellSegment[] = [];
  let pendingWords: VerifierShellWordToken[] = [];
  let pendingSubstitutions: string[] = [];
  let pendingStdinScripts: string[] = [];
  let pendingProcessSubstitutions: VerifierShellProcessSubstitution[] = [];
  let redirects: VerifierShellRedirect[] = [];
  const flush = (pipeToNext: boolean): void => {
    if (
      pendingWords.length > 0 ||
      redirects.length > 0 ||
      pendingSubstitutions.length > 0 ||
      pendingStdinScripts.length > 0 ||
      pendingProcessSubstitutions.length > 0
    ) {
      segments.push({
        words: pendingWords.map((word) => word.value),
        wordQuoted: pendingWords.map((word) => word.quoted),
        redirects,
        substitutions: pendingSubstitutions,
        stdinScripts: pendingStdinScripts,
        processSubstitutions: pendingProcessSubstitutions,
        pipeToNext,
      });
    }
    pendingWords = [];
    pendingSubstitutions = [];
    pendingStdinScripts = [];
    pendingProcessSubstitutions = [];
    redirects = [];
  };
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    if (token.kind === "sep") {
      flush(token.pipe === true);
      index += 1;
      continue;
    }
    if (token.kind === "word") {
      pendingWords.push(token);
      for (const substitution of token.substitutions) pendingSubstitutions.push(substitution);
      if (token.processSubstitution !== undefined) {
        pendingProcessSubstitutions.push(token.processSubstitution);
      }
      index += 1;
      continue;
    }
    const previous = pendingWords.at(-1);
    if (
      previous !== undefined &&
      !previous.quoted &&
      previous.end === token.start &&
      verifierIsDigits(previous.value)
    ) {
      pendingWords.pop();
    }
    const next = tokens[index + 1];
    let target = "";
    if (next?.kind === "word") {
      target = next.value;
      for (const substitution of next.substitutions) pendingSubstitutions.push(substitution);
      if (next.processSubstitution !== undefined) {
        pendingProcessSubstitutions.push(next.processSubstitution);
      }
      if (token.hereString) pendingStdinScripts.push(next.value);
      index += 2;
    } else {
      index += 1;
    }
    if (token.output) {
      redirects.push({ target, fdDup: token.fdDup });
    }
  }
  flush(false);
  return segments;
}

function verifierSedPerlShortFlag(command: string, arg: string): "in-place" | "skip-next" | "done" {
  let index = 1;
  while (index < arg.length) {
    const option = arg.charAt(index);
    if (option === "i") return "in-place";
    if (command === "sed") {
      if (option === "e" || option === "f" || option === "l") {
        return index === arg.length - 1 ? "skip-next" : "done";
      }
      index += 1;
      continue;
    }
    if (option === "e" || option === "E") {
      return index === arg.length - 1 ? "skip-next" : "done";
    }
    if (option === "0") {
      // Perl accepts an optional octal record-separator value directly
      // after -0 (e.g. -0777i, -00i, -0i); keep scanning the bundle so a
      // trailing in-place flag is not skipped (#828).
      index += 1;
      while (index < arg.length) {
        const digit = arg.charAt(index);
        if (digit < "0" || digit > "7") break;
        index += 1;
      }
      continue;
    }
    if (
      option === "I" ||
      option === "M" ||
      option === "m" ||
      option === "F" ||
      option === "C" ||
      option === "D" ||
      option === "K"
    ) {
      return "done";
    }
    index += 1;
  }
  return "done";
}

function verifierSedPerlMutation(command: string, args: string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") break;
    if (arg === "--in-place" || arg.startsWith("--in-place=")) {
      return "in-place editor (sed/perl --in-place)";
    }
    if (command === "sed" && (arg === "--expression" || arg === "--file" || arg === "--line-length")) {
      index += 2;
      continue;
    }
    if (
      command === "sed" &&
      (arg.startsWith("--expression=") || arg.startsWith("--file=") || arg.startsWith("--line-length="))
    ) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const verdict = verifierSedPerlShortFlag(command, arg);
      if (verdict === "in-place") return "in-place editor (sed/perl -i)";
      if (verdict === "skip-next") {
        index += 2;
        continue;
      }
    }
    index += 1;
  }
  return null;
}

function verifierTeeMutation(args: string[]): string | null {
  let optionsDone = false;
  for (const arg of args) {
    if (!optionsDone) {
      if (arg === "--") {
        optionsDone = true;
        continue;
      }
      if (arg.startsWith("-") && arg.length > 1) continue;
    }
    if (!verifierAllowedShellTarget(arg)) return "tee into a file";
  }
  return null;
}

function verifierGofmtMutation(args: string[]): string | null {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-w" || arg === "--w" || arg.startsWith("-w=") || arg.startsWith("--w=")) {
      return "gofmt -w";
    }
  }
  return null;
}

function verifierClangFormatMutation(args: string[]): string | null {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-i" || arg === "--in-place" || arg.startsWith("--in-place=")) {
      return "clang-format -i";
    }
  }
  return null;
}

function verifierFirstFormatterSubcommand(
  args: string[],
  valueOptions: ReadonlySet<string>,
  valueShort: string,
): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") return args[index + 1] ?? null;
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (equals < 0 && valueOptions.has(name)) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const scan = verifierShortOptionValueScan(arg, valueShort);
      if (scan !== null && !scan.attached) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    return arg;
  }
  return null;
}

function verifierFormatterMutation(command: string, args: string[]): string | null {
  if (!VERIFIER_FORMATTER_COMMANDS.has(command)) return null;
  let sawWriteFlag = false;
  let sawPrettierShortWrite = false;
  let sawReadOnlyCheckMode = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--write" ||
      arg === "--fix" ||
      arg === "--fix-only" ||
      arg === "--apply" ||
      arg === "--apply-unsafe" ||
      arg.startsWith("--write=") ||
      arg.startsWith("--fix=") ||
      arg.startsWith("--fix-only=") ||
      arg.startsWith("--apply=") ||
      arg.startsWith("--apply-unsafe=")
    ) {
      sawWriteFlag = true;
    }
    if (command === "oxlint" && (arg === "--fix-suggestions" || arg === "--fix-dangerously")) {
      sawWriteFlag = true;
    }
    if (arg === "--check" || arg === "--diff") sawReadOnlyCheckMode = true;
    if (command === "prettier" && verifierShortFlagPresent(arg, "w", "")) {
      sawPrettierShortWrite = true;
    }
  }
  if (sawWriteFlag) return "formatter write flag (--write/--fix)";
  if (sawPrettierShortWrite) return "formatter write flag (-w/--write)";
  if (command === "ruff") {
    const subcommand = verifierFirstFormatterSubcommand(
      args,
      new Set(["config", "cache-dir", "output-format", "select", "ignore"]),
      "c",
    );
    if (subcommand === "format" && !sawReadOnlyCheckMode) {
      return "formatter write mode (ruff format)";
    }
  }
  if (command === "dprint") {
    const subcommand = verifierFirstFormatterSubcommand(args, new Set(["config", "plugins"]), "c");
    if (subcommand === "fmt") return "formatter write mode (dprint fmt)";
  }
  return null;
}

function verifierCommandResolution(words: string[]): VerifierShellResolution {
  return words.length > 0 ? { kind: "command", words } : { kind: "none" };
}

function verifierRunnerCommandResolution(words: string[]): VerifierShellResolution {
  const first = words[0];
  if (first === undefined) return { kind: "none" };
  if (!first.startsWith("-") && !first.startsWith("/") && !first.startsWith(".")) {
    const at = first.lastIndexOf("@");
    if (at > 0) {
      const stripped = first.slice(0, at);
      if (stripped !== "") return { kind: "command", words: [stripped, ...words.slice(1)] };
    }
  }
  return { kind: "command", words };
}

function verifierOptionValueConsumesNext(args: string[], index: number): number {
  const next = args[index + 1];
  if (next === undefined) return 1;
  if (next === "--") return 1;
  if (next.startsWith("-") && next.length > 1) return 1;
  return 2;
}

function verifierShortOptionValueScan(
  arg: string,
  valueLetters: string,
): VerifierShortOptionValueScan | null {
  if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return null;
  for (let position = 1; position < arg.length; position += 1) {
    const option = arg.charAt(position);
    if (valueLetters.includes(option)) {
      if (position === arg.length - 1) return { option, attached: false, value: "" };
      return { option, attached: true, value: arg.slice(position + 1) };
    }
  }
  return null;
}

function verifierShortFlagPresent(
  arg: string,
  flags: string,
  valueLetters: string,
): boolean {
  if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return false;
  for (let position = 1; position < arg.length; position += 1) {
    const option = arg.charAt(position);
    if (flags.includes(option)) return true;
    if (valueLetters.includes(option)) return false;
  }
  return false;
}

function verifierScanOptionPrefix(
  args: string[],
  config: VerifierOptionScanConfig,
): VerifierOptionScan {
  const shortLetters = config.shortValue + (config.shortScript ?? "");
  let shellMode = false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      const next = args[index + 1];
      if (config.shellModeLong?.has(name) === true) {
        shellMode = equals < 0 || arg.slice(equals + 1) !== "false";
      }
      if (config.longScript?.has(name) === true) {
        if (equals >= 0) {
          return {
            index: index + 1,
            scriptSeen: true,
            script: arg.slice(equals + 1),
            shellMode,
          };
        }
        return { index: index + 2, scriptSeen: true, script: next ?? null, shellMode };
      }
      if (equals >= 0) {
        index += 1;
        continue;
      }
      if (config.longValue.has(name) || config.longValueIf?.(name, next) === true) {
        index += verifierOptionValueConsumesNext(args, index);
        continue;
      }
      if (config.consumeBooleanLiterals === true && (next === "true" || next === "false")) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (
        config.shellModeShort !== undefined &&
        config.shellModeShort.length > 0 &&
        verifierShortFlagPresent(arg, config.shellModeShort, config.shortValue)
      ) {
        shellMode = true;
      }
      const scan = verifierShortOptionValueScan(arg, shortLetters);
      if (scan === null) {
        const next = args[index + 1];
        if (config.consumeBooleanLiterals === true && (next === "true" || next === "false")) {
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      if (config.shortScript?.includes(scan.option) === true) {
        if (scan.attached) {
          return { index: index + 1, scriptSeen: true, script: scan.value, shellMode };
        }
        const script = args[index + 1];
        return { index: index + 2, scriptSeen: true, script: script ?? null, shellMode };
      }
      if (scan.attached) {
        index += 1;
        continue;
      }
      index += verifierOptionValueConsumesNext(args, index);
      continue;
    }
    break;
  }
  return { index, scriptSeen: false, script: null, shellMode };
}

function verifierResolveEnvWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (name === "split-string") {
        if (equals >= 0) return { kind: "script", script: arg.slice(equals + 1) };
        const script = args[index + 1];
        return script === undefined ? { kind: "none" } : { kind: "script", script };
      }
      if (equals >= 0) {
        index += 1;
        continue;
      }
      if (VERIFIER_ENV_VALUE_OPTIONS.has(name)) {
        index += verifierOptionValueConsumesNext(args, index);
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const scan = verifierShortOptionValueScan(arg, "auCS");
      if (scan !== null && scan.option === "S") {
        if (scan.attached) return { kind: "script", script: scan.value };
        const script = args[index + 1];
        return script === undefined ? { kind: "none" } : { kind: "script", script };
      }
      if (scan !== null && !scan.attached) {
        index += verifierOptionValueConsumesNext(args, index);
        continue;
      }
      index += 1;
      continue;
    }
    if (verifierIsShellAssignment(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveCommandWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-v" || arg === "-V" || arg === "--describe") return { kind: "none" };
    if (arg.startsWith("-") && arg.length > 1) {
      if (!arg.startsWith("--") && (arg.includes("v") || arg.includes("V"))) {
        return { kind: "none" };
      }
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}


/**
 * Skip leading option-like tokens (and an optional `--` terminator) until the
 * wrapped command begins; shared by no-value-option wrappers.
 */
function verifierResolveFlagOnlyWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveExecWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-a") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}


function verifierTimeOutputMutation(args: string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") return null;
    if (arg === "-o" || arg === "--output") {
      const target = args[index + 1];
      if (target !== undefined && !verifierAllowedShellTarget(target)) {
        return "time output file write (-o/--output)";
      }
      index += 2;
      continue;
    }
    if (arg.startsWith("--output=")) {
      const target = arg.slice("--output=".length);
      if (!verifierAllowedShellTarget(target)) return "time output file write (-o/--output)";
      index += 1;
      continue;
    }
    if (arg === "-f" || arg === "--format") {
      index += 2;
      continue;
    }
    if (arg.startsWith("--format=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const scan = verifierShortOptionValueScan(arg, "of");
      if (scan?.option === "o") {
        const target = scan.attached ? scan.value : args[index + 1];
        if (target !== undefined && !verifierAllowedShellTarget(target)) {
          return "time output file write (-o/--output)";
        }
        index += scan.attached ? 1 : 2;
        continue;
      }
      if (scan?.option === "f" && !scan.attached) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    return null;
  }
  return null;
}

function verifierResolveTimeWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-f" || arg === "--format" || arg === "-o" || arg === "--output") {
      index += 2;
      continue;
    }
    if (arg.startsWith("--format=") || arg.startsWith("--output=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "of");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierNpxLikeScanConfig(mode: VerifierPackageRunnerMode): VerifierOptionScanConfig {
  if (mode === "npm") return VERIFIER_NPM_NPX_SCAN;
  if (mode === "pnpm") return VERIFIER_PNPM_NPX_SCAN;
  if (mode === "yarn") return VERIFIER_YARN_NPX_SCAN;
  return VERIFIER_BUN_NPX_SCAN;
}

function verifierResolveNpxLike(
  args: string[],
  mode: VerifierPackageRunnerMode,
): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, verifierNpxLikeScanConfig(mode));
  if (scan.scriptSeen) {
    return scan.script === null ? { kind: "none" } : { kind: "script", script: scan.script };
  }
  if (scan.shellMode) {
    const script = args.slice(scan.index).join(" ");
    return script.trim() === "" ? { kind: "none" } : { kind: "script", script };
  }
  return verifierRunnerCommandResolution(args.slice(scan.index));
}

function verifierPackageExecScanConfig(mode: VerifierPackageRunnerMode): VerifierOptionScanConfig {
  if (mode === "npm") return VERIFIER_NPM_EXEC_SCAN;
  if (mode === "pnpm") return VERIFIER_PNPM_SCAN;
  if (mode === "yarn") return VERIFIER_YARN_SCAN;
  return VERIFIER_BUN_SCAN;
}

function verifierResolvePackageExec(
  args: string[],
  mode: VerifierPackageRunnerMode,
): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, verifierPackageExecScanConfig(mode));
  if (scan.scriptSeen) {
    return scan.script === null ? { kind: "none" } : { kind: "script", script: scan.script };
  }
  if (scan.shellMode) {
    const script = args.slice(scan.index).join(" ");
    return script.trim() === "" ? { kind: "none" } : { kind: "script", script };
  }
  return verifierRunnerCommandResolution(args.slice(scan.index));
}

function verifierResolveNpmWrapper(args: string[]): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, VERIFIER_NPM_WRAPPER_SCAN);
  if (scan.scriptSeen) {
    return scan.script === null ? { kind: "none" } : { kind: "script", script: scan.script };
  }
  const subcommand = args[scan.index];
  if (subcommand === "exec" || subcommand === "x") {
    return verifierResolvePackageExec(args.slice(scan.index + 1), "npm");
  }
  return { kind: "none" };
}

function verifierResolvePnpmWrapper(args: string[]): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, VERIFIER_PNPM_SCAN);
  const subcommand = args[scan.index];
  if (subcommand === undefined) return { kind: "none" };
  if (subcommand === "exec" || subcommand === "x") {
    return verifierResolvePackageExec(args.slice(scan.index + 1), "pnpm");
  }
  if (subcommand === "dlx") return verifierResolveNpxLike(args.slice(scan.index + 1), "pnpm");
  return verifierCommandResolution(args.slice(scan.index));
}

function verifierResolveYarnWrapper(args: string[]): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, VERIFIER_YARN_SCAN);
  const subcommand = args[scan.index];
  if (subcommand === undefined) return { kind: "none" };
  if (subcommand === "exec") return verifierResolvePackageExec(args.slice(scan.index + 1), "yarn");
  if (subcommand === "dlx") return verifierResolveNpxLike(args.slice(scan.index + 1), "yarn");
  return verifierCommandResolution(args.slice(scan.index));
}

function verifierResolveBunWrapper(args: string[]): VerifierShellResolution {
  const scan = verifierScanOptionPrefix(args, VERIFIER_BUN_SCAN);
  const subcommand = args[scan.index];
  if (subcommand === undefined) return { kind: "none" };
  if (subcommand === "x") return verifierResolveNpxLike(args.slice(scan.index + 1), "bun");
  if (subcommand === "exec") {
    const scriptArgs = args.slice(scan.index + 1);
    if (scriptArgs[0] === "--") scriptArgs.shift();
    const script = scriptArgs.join(" ");
    return script.trim() === "" ? { kind: "none" } : { kind: "script", script };
  }
  return { kind: "none" };
}

function verifierShortOptionTakesNext(
  arg: string,
  valueLetters: string,
): "none" | "next" | "attached" {
  const scan = verifierShortOptionValueScan(arg, valueLetters);
  if (scan === null) return "none";
  return scan.attached ? "attached" : "next";
}

function verifierResolveSudoWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (VERIFIER_SUDO_VALUE_OPTIONS.has(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "CDghpRrTtUu");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveNiceWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-n" || arg === "--adjustment") {
      index += 2;
      continue;
    }
    if (arg.startsWith("--adjustment=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "n");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveIoniceWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (
      arg === "-c" ||
      arg === "-n" ||
      arg === "-p" ||
      arg === "-P" ||
      arg === "-u" ||
      arg === "--class" ||
      arg === "--classdata" ||
      arg === "--pid" ||
      arg === "--pgid" ||
      arg === "--uid"
    ) {
      index += 2;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "cnpPu");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveTimeoutWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  let sawDuration = false;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      continue;
    }
    if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") {
      index += 2;
      continue;
    }
    if (arg.startsWith("--signal=") || arg.startsWith("--kill-after=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "sk");
      index += short === "next" ? 2 : 1;
      continue;
    }
    if (!sawDuration) {
      sawDuration = true;
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveStdbufWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (
      arg === "-i" ||
      arg === "-o" ||
      arg === "-e" ||
      arg === "--input" ||
      arg === "--output" ||
      arg === "--error"
    ) {
      index += 2;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "ioe");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}


function verifierResolveWatchWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (
      arg === "-n" ||
      arg === "--interval" ||
      arg === "-q" ||
      arg === "--equexit" ||
      arg === "-s" ||
      arg === "--shotsdir"
    ) {
      index += 2;
      continue;
    }
    if (
      arg.startsWith("--interval=") ||
      arg.startsWith("--equexit=") ||
      arg.startsWith("--shotsdir=")
    ) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "nqs");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  const commandWords = args.slice(index);
  if (commandWords.length === 0) return { kind: "none" };
  return { kind: "script", script: commandWords.join(" ") };
}

function verifierResolveTasksetWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  let pidMode = false;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      if (arg === "--pid") pidMode = true;
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (verifierShortFlagPresent(arg, "p", "")) pidMode = true;
      index += 1;
      continue;
    }
    break;
  }
  if (pidMode) return { kind: "none" };
  if (index >= args.length) return { kind: "none" };
  // taskset [options] <mask|cpu-list> <command> [args...]
  return verifierCommandResolution(args.slice(index + 1));
}

function verifierResolveFlockWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  let targetSkipped = false;
  let script: string | null = null;
  const valueLongOptions: ReadonlySet<string> = new Set([
    "command",
    "timeout",
    "wait",
    "conflict-exit-code",
    "start",
    "length",
  ]);
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (name === "command") {
        script = equals >= 0 ? arg.slice(equals + 1) : (args[index + 1] ?? "");
        index += equals >= 0 ? 1 : 2;
        continue;
      }
      if (valueLongOptions.has(name) && equals < 0) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      let consumedNext = 0;
      for (let position = 1; position < arg.length; position += 1) {
        const option = arg.charAt(position);
        if (option === "c") {
          if (position < arg.length - 1) {
            script = arg.slice(position + 1);
          } else {
            script = args[index + 1] ?? "";
            consumedNext = 1;
          }
          break;
        }
        if (option === "w" || option === "E") {
          if (position === arg.length - 1) consumedNext = 1;
          break;
        }
      }
      index += 1 + consumedNext;
      continue;
    }
    if (!targetSkipped) {
      targetSkipped = true;
      index += 1;
      continue;
    }
    break;
  }
  if (!targetSkipped && index < args.length) index += 1;
  if (script !== null) {
    return script.trim() === "" ? { kind: "none" } : { kind: "script", script };
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveChrtWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  let pidMode = false;
  let policyFlag = false;
  const policyLetters = "bdefior";
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (name === "pid") pidMode = true;
      else if (
        name === "batch" ||
        name === "deadline" ||
        name === "ext" ||
        name === "fifo" ||
        name === "idle" ||
        name === "other" ||
        name === "rr"
      ) {
        policyFlag = true;
      }
      if (
        equals < 0 &&
        (name === "sched-runtime" || name === "sched-period" || name === "sched-deadline")
      ) {
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      let consumedNext = 0;
      for (let position = 1; position < arg.length; position += 1) {
        const option = arg.charAt(position);
        if (option === "T" || option === "P" || option === "D") {
          if (position === arg.length - 1) consumedNext = 1;
          break;
        }
        if (option === "p") pidMode = true;
        else if (policyLetters.includes(option)) policyFlag = true;
      }
      index += 1 + consumedNext;
      continue;
    }
    break;
  }
  if (pidMode) return { kind: "none" };
  if (index < args.length && (!policyFlag || /^[+-]?\d+$/.test(args[index] ?? ""))) {
    index += 1;
  }
  if (args[index] === "--") index += 1;
  return verifierCommandResolution(args.slice(index));
}

function verifierResolveScriptWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  let script: string | null = null;
  let commandWords: string[] | null = null;
  const valueLongOptions: ReadonlySet<string> = new Set([
    "log-in",
    "log-out",
    "log-io",
    "log-timing",
    "logging-format",
    "command",
    "echo",
    "output-limit",
  ]);
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      const rest = args.slice(index + 1);
      if (rest.length > 0) commandWords = rest;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (name === "command") {
        script = equals >= 0 ? arg.slice(equals + 1) : (args[index + 1] ?? "");
        index += equals >= 0 ? 1 : 2;
        continue;
      }
      if (valueLongOptions.has(name) && equals < 0) {
        index += 2;
        continue;
      }
      if (name === "timing" && equals < 0) {
        const next = args[index + 1];
        if (next !== undefined && !next.startsWith("-")) index += 2;
        else index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      let consumedNext = 0;
      for (let position = 1; position < arg.length; position += 1) {
        const option = arg.charAt(position);
        if (option === "c") {
          if (position < arg.length - 1) {
            script = arg.slice(position + 1);
          } else {
            script = args[index + 1] ?? "";
            consumedNext = 1;
          }
          break;
        }
        if ("IOBTmEo".includes(option)) {
          if (position === arg.length - 1) consumedNext = 1;
          break;
        }
        if (option === "t") {
          break;
        }
      }
      index += 1 + consumedNext;
      continue;
    }
    // Positional [<file>] typescript target before -- is not a command.
    index += 1;
  }
  if (commandWords !== null) return verifierCommandResolution(commandWords);
  if (script !== null) {
    return script.trim() === "" ? { kind: "none" } : { kind: "script", script };
  }
  return { kind: "none" };
}

function verifierResolveSetprivWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  const valueLongOptions: ReadonlySet<string> = new Set([
    "ambient-caps",
    "bounding-set",
    "ruid",
    "euid",
    "rgid",
    "egid",
    "reuid",
    "regid",
    "groups",
    "securebits",
    "pdeathsig",
    "ptracer",
    "selinux-label",
    "apparmor-profile",
    "landlock-access",
    "landlock-rule",
    "seccomp-filter",
  ]);
  const noExecLongOptions: ReadonlySet<string> = new Set([
    "dump",
    "list-caps",
    "help",
    "version",
  ]);
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equals = arg.indexOf("=");
      const name = equals >= 0 ? arg.slice(2, equals) : arg.slice(2);
      if (noExecLongOptions.has(name)) return { kind: "none" };
      if ((valueLongOptions.has(name) || name.endsWith("-caps")) && equals < 0) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (verifierShortFlagPresent(arg, "dhV", "")) return { kind: "none" };
      index += 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}


function verifierResolveXargsWrapper(args: string[]): VerifierShellResolution {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (VERIFIER_XARGS_VALUE_OPTIONS.has(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const short = verifierShortOptionTakesNext(arg, "InPsdaEL");
      index += short === "next" ? 2 : 1;
      continue;
    }
    break;
  }
  return verifierCommandResolution(args.slice(index));
}

function verifierFindExecMutation(
  args: string[],
  depth: number,
  splitArgv = false,
  variables: VerifierShellVariables = new Map(),
): string | null {
  let index = 0;
  while (index < args.length) {
    const marker = args[index] ?? "";
    if (marker === "-delete") return "find -delete";
    if (VERIFIER_FIND_WRITE_MARKERS.has(marker)) {
      const target = args[index + 1];
      if (target !== undefined && !verifierAllowedShellTarget(target)) {
        return `find ${marker} writes a file`;
      }
      index += marker === "-fprintf" ? 3 : 2;
      continue;
    }
    if (VERIFIER_FIND_VALUE_PREDICATES.has(marker)) {
      index += 2;
      continue;
    }
    if (!VERIFIER_FIND_EXEC_MARKERS.has(marker)) {
      index += 1;
      continue;
    }
    index += 1;
    const commandWords: string[] = [];
    while (index < args.length) {
      const word = args[index] ?? "";
      if (word === ";" || word === "+") break;
      commandWords.push(word);
      index += 1;
    }
    if (index < args.length) index += 1;
    if (commandWords.length > 0) {
      const label = verifierContinueInspection(
        { kind: "command", words: commandWords },
        depth,
        [],
        splitArgv,
        variables,
      );
      if (label !== null) return label;
    }
  }
  return null;
}

interface VerifierShellOptionScan {
  hasCommandFlag: boolean;
  stdinFlag: boolean;
  operandIndex: number;
}

const VERIFIER_STDIN_SCRIPT_PATHS: ReadonlySet<string> = new Set([
  "/dev/stdin",
  "/dev/fd/0",
  "/proc/self/fd/0",
]);

function verifierNormalizeShellPath(word: string): string {
  const text = word.trim();
  if (text === "") return text;
  const absolute = text.startsWith("/");
  const stack: string[] = [];
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack.at(-1) !== "..") stack.pop();
      else if (!absolute) stack.push("..");
      continue;
    }
    stack.push(part);
  }
  if (absolute) return `/${stack.join("/")}`;
  return stack.length > 0 ? stack.join("/") : ".";
}

function verifierResolveStaticCommandSubstitutions(word: string): string | null {
  let out = "";
  let index = 0;
  while (index < word.length) {
    const ch = word.charAt(index);
    if (ch === "\\" && index + 1 < word.length) {
      out += ch + word.charAt(index + 1);
      index += 2;
      continue;
    }
    if (ch === "$" && word.charAt(index + 1) === "(") {
      if (word.charAt(index + 2) === "(") return null;
      const scan = verifierReadDollarParen(word, index, 0);
      const output = verifierShellOutputScript(scan.body);
      if (output === null) return null;
      out += stripTrailingNewlines(output);
      index = scan.next;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(word, index);
      const output = verifierShellOutputScript(scan.body);
      if (output === null) return null;
      out += stripTrailingNewlines(output);
      index = scan.next;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function verifierIsStdinScriptOperand(word: string): boolean {
  if (word === "-") return true;
  const resolved = verifierResolveStaticCommandSubstitutions(word);
  if (resolved === null) return false;
  return VERIFIER_STDIN_SCRIPT_PATHS.has(verifierNormalizeShellPath(resolved));
}

function verifierSourceOperandConsumesStdin(word: string): boolean {
  const resolved = verifierResolveStaticCommandSubstitutions(word);
  if (resolved === null) return word.includes("$(") || word.includes("`");
  return resolved === "-" || VERIFIER_STDIN_SCRIPT_PATHS.has(verifierNormalizeShellPath(resolved));
}

function verifierScanShellOptions(args: string[]): VerifierShellOptionScan {
  let index = 0;
  let hasCommandFlag = false;
  let stdinFlag = false;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-") {
      stdinFlag = true;
      index += 1;
      break;
    }
    if (arg === "+") break;
    if (arg.startsWith("--") && arg.length > 2) {
      if (arg === "--rcfile" || arg === "--init-file") index += 2;
      else index += 1;
      continue;
    }
    if ((arg.startsWith("-") || arg.startsWith("+")) && arg.length > 1) {
      let consumesNext = 0;
      for (let position = 1; position < arg.length; position += 1) {
        const option = arg.charAt(position);
        if (option === "c") hasCommandFlag = true;
        else if (option === "s") stdinFlag = true;
        else if (option === "o" || option === "O") consumesNext += 1;
      }
      index += 1 + consumesNext;
      continue;
    }
    break;
  }
  return {
    hasCommandFlag,
    stdinFlag,
    operandIndex: Math.min(index, args.length),
  };
}

function verifierShellScriptInfoFromArgs(
  args: string[],
  splitArgv = false,
): { script: string; positionalArgs: string[] } | null {
  const scan = verifierScanShellOptions(args);
  if (!scan.hasCommandFlag) return null;
  const scriptIndex = scan.operandIndex;
  if (scriptIndex >= args.length) return null;
  if (!splitArgv) {
    return {
      script: args[scriptIndex] ?? "",
      positionalArgs: args.slice(scriptIndex + 1),
    };
  }
  // #828: split-array resources lose argv quoting; conservatively inspect
  // every trailing word after -c as part of the script instead of only the
  // first token. Single-string resources preserve quoting, so positional
  // arguments stay separate data and only the script is parsed.
  return { script: args.slice(scriptIndex).join(" "), positionalArgs: [] };
}

function verifierShellReadsScriptFromStdin(args: string[]): boolean {
  const scan = verifierScanShellOptions(args);
  if (scan.hasCommandFlag) return false;
  if (scan.stdinFlag) return true;
  if (scan.operandIndex >= args.length) return true;
  return verifierIsStdinScriptOperand(args[scan.operandIndex] ?? "");
}

function verifierDecodePrintfEscapes(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (text.charAt(index) === "\\") {
      const decoded = verifierDecodeAnsiCEscape(text, index);
      out += decoded.value;
      index = decoded.next;
      continue;
    }
    out += text.charAt(index);
    index += 1;
  }
  return out;
}

interface VerifierPrintfSpec {
  leftAlign: boolean;
  plus: boolean;
  space: boolean;
  zeroPad: boolean;
  alternate: boolean;
  width: number | null;
  precision: number | null;
}

function verifierParsePrintfSpec(spec: string): VerifierPrintfSpec | null {
  const parsed: VerifierPrintfSpec = {
    leftAlign: false,
    plus: false,
    space: false,
    zeroPad: false,
    alternate: false,
    width: null,
    precision: null,
  };
  let index = 0;
  while (index < spec.length) {
    const flag = spec.charAt(index);
    if (flag === "-") parsed.leftAlign = true;
    else if (flag === "+") parsed.plus = true;
    else if (flag === " ") parsed.space = true;
    else if (flag === "0") parsed.zeroPad = true;
    else if (flag === "#") parsed.alternate = true;
    else break;
    index += 1;
  }
  if (spec.charAt(index) === "*") return null;
  let width = 0;
  let widthSeen = false;
  while (index < spec.length && /\d/.test(spec.charAt(index))) {
    width = width * 10 + (spec.codePointAt(index)! - 48);
    widthSeen = true;
    index += 1;
  }
  parsed.width = widthSeen ? width : null;
  if (spec.charAt(index) === ".") {
    index += 1;
    if (spec.charAt(index) === "*") return null;
    let precision = 0;
    let precisionSeen = false;
    while (index < spec.length && /\d/.test(spec.charAt(index))) {
      precision = precision * 10 + (spec.codePointAt(index)! - 48);
      precisionSeen = true;
      index += 1;
    }
    parsed.precision = precisionSeen ? precision : 0;
  }
  if (index !== spec.length) return null;
  return parsed;
}

function verifierParsePrintfInteger(raw: string): bigint | null {
  const text = raw.trim();
  if (text === "") return null;
  let sign = 1n;
  let body = text;
  if (body.startsWith("+") || body.startsWith("-")) {
    if (body.startsWith("-")) sign = -1n;
    body = body.slice(1);
  }
  if (body.startsWith("0x") || body.startsWith("0X")) {
    const digits = body.slice(2);
    if (!/^[0-9A-Fa-f]+$/.test(digits)) return null;
    return sign * BigInt(`0x${digits}`);
  }
  if (/^0[0-7]+$/.test(body)) {
    let value = 0n;
    for (const digit of body.slice(1)) {
      value = value * 8n + BigInt(Number(digit));
    }
    return sign * value;
  }
  if (!/^\d+$/.test(body)) return null;
  return sign * BigInt(body);
}

const VERIFIER_PRINTF_OUTPUT_MAX = 65536;

function verifierApplyPrintfNumericPlan(
  digits: string,
  negative: boolean,
  prefix: string,
  spec: VerifierPrintfSpec,
): string | null {
  let adjustedDigits = digits;
  if (spec.precision !== null) {
    if (spec.precision === 0 && adjustedDigits === "0") adjustedDigits = "";
    else if (adjustedDigits.length < spec.precision) {
      if (spec.precision - adjustedDigits.length > VERIFIER_PRINTF_OUTPUT_MAX) return null;
      adjustedDigits = "0".repeat(spec.precision - adjustedDigits.length) + adjustedDigits;
    }
  }
  let sign = "";
  if (negative) sign = "-";
  else if (spec.plus) sign = "+";
  else if (spec.space) sign = " ";
  const combined = sign + prefix + adjustedDigits;
  if (combined.length > VERIFIER_PRINTF_OUTPUT_MAX) return null;
  if (spec.width === null || combined.length >= spec.width) return combined;
  const padding = spec.width - combined.length;
  if (padding > VERIFIER_PRINTF_OUTPUT_MAX) return null;
  if (spec.leftAlign) return combined + " ".repeat(padding);
  if (spec.zeroPad && spec.precision === null) {
    return sign + prefix + "0".repeat(padding) + adjustedDigits;
  }
  return " ".repeat(padding) + combined;
}

function verifierApplyPrintfTextPlan(text: string, spec: VerifierPrintfSpec): string | null {
  let adjusted = text;
  if (spec.precision !== null) adjusted = adjusted.slice(0, spec.precision);
  if (adjusted.length > VERIFIER_PRINTF_OUTPUT_MAX) return null;
  if (spec.width === null || adjusted.length >= spec.width) return adjusted;
  const padding = spec.width - adjusted.length;
  if (padding > VERIFIER_PRINTF_OUTPUT_MAX) return null;
  return spec.leftAlign ? adjusted + " ".repeat(padding) : " ".repeat(padding) + adjusted;
}

function verifierFormatPrintfConversion(
  conversion: string,
  rawValue: string | undefined,
  spec: VerifierPrintfSpec,
): string | null {
  if (conversion === "s") return verifierApplyPrintfTextPlan(rawValue ?? "", spec);
  if (conversion === "q") return rawValue ?? "";
  if (conversion === "b") return verifierDecodePrintfEscapes(rawValue ?? "");
  if (conversion === "c") return verifierApplyPrintfTextPlan((rawValue ?? "").charAt(0), spec);
  if (
    conversion !== "d" &&
    conversion !== "i" &&
    conversion !== "u" &&
    conversion !== "o" &&
    conversion !== "x" &&
    conversion !== "X"
  ) {
    return null;
  }
  if (rawValue === undefined) return null;
  const parsed = verifierParsePrintfInteger(rawValue);
  if (parsed === null) return null;
  if (conversion === "d" || conversion === "i") {
    return verifierApplyPrintfNumericPlan(parsed.toString(10), parsed < 0n, "", spec);
  }
  const unsigned = parsed < 0n ? BigInt.asUintN(64, parsed) : parsed;
  if (conversion === "u") {
    return verifierApplyPrintfNumericPlan(unsigned.toString(10), false, "", spec);
  }
  if (conversion === "o") {
    const digits = unsigned.toString(8);
    const prefix = spec.alternate && !digits.startsWith("0") ? "0" : "";
    return verifierApplyPrintfNumericPlan(digits, false, prefix, spec);
  }
  const digits = unsigned.toString(16);
  const formatted = conversion === "X" ? digits.toUpperCase() : digits;
  const prefixMarker = conversion === "X" ? "0X" : "0x";
  const prefix = spec.alternate && unsigned !== 0n ? prefixMarker : "";
  return verifierApplyPrintfNumericPlan(formatted, false, prefix, spec);
}

function verifierPrintfFormatOutput(format: string, args: string[]): string | null {
  if (format.length > VERIFIER_PRINTF_OUTPUT_MAX * 2) return null;
  let out = "";
  let argIndex = 0;
  let conversionSeen = false;
  do {
    let advancedArg = false;
    let index = 0;
    while (index < format.length) {
      const ch = format.charAt(index);
      if (ch === "\\") {
        const decoded = verifierDecodeAnsiCEscape(format, index);
        out += decoded.value;
        index = decoded.next;
        continue;
      }
      if (ch === "%") {
        if (format.charAt(index + 1) === "%") {
          out += "%";
          index += 2;
          continue;
        }
        let position = index + 1;
        while (position < format.length && !/[A-Za-z%]/.test(format.charAt(position))) {
          position += 1;
        }
        if (position >= format.length) return null;
        const conversion = format.charAt(position);
        if (conversion === "%") return null;
        const spec = verifierParsePrintfSpec(format.slice(index + 1, position));
        if (spec === null) return null;
        conversionSeen = true;
        const value = args[argIndex];
        if (value !== undefined) {
          argIndex += 1;
          advancedArg = true;
        }
        const formatted = verifierFormatPrintfConversion(conversion, value, spec);
        if (formatted === null) return null;
        if (out.length + formatted.length > VERIFIER_PRINTF_OUTPUT_MAX) return null;
        out += formatted;
        index = position + 1;
        continue;
      }
      if (out.length >= VERIFIER_PRINTF_OUTPUT_MAX) return null;
      out += ch;
      index += 1;
    }
    if (!conversionSeen || !advancedArg || argIndex >= args.length) break;
  } while (true);
  return out;
}

function verifierEchoOutput(args: string[]): string {
  let index = 0;
  let interpretEscapes = false;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (/^-[neE]+$/.test(arg)) {
      if (arg.includes("e")) interpretEscapes = true;
      else if (arg.includes("E")) interpretEscapes = false;
      index += 1;
      continue;
    }
    break;
  }
  const body = args.slice(index).join(" ");
  return `${interpretEscapes ? verifierDecodePrintfEscapes(body) : body}\n`;
}

function verifierSegmentOutputScript(
  segment: VerifierShellSegment,
  upstream: string | null,
  variables?: VerifierShellVariables,
): string | null {
  const prefixIndex = verifierStripCommandPrefix(segment.words);
  if (prefixIndex >= segment.words.length) return upstream;
  const command = verifierShellBasename(segment.words[prefixIndex] ?? "");
  const rawArgs = segment.words.slice(prefixIndex + 1);
  const args =
    variables === undefined
      ? rawArgs
      : rawArgs.map((word) => verifierExpandWordText(word, variables).value);
  if (command === "echo") return verifierEchoOutput(args);
  if (command === "printf") {
    let formatIndex = 0;
    if (args[0] === "--") formatIndex = 1;
    const format = args[formatIndex];
    if (format === undefined) return "";
    return verifierPrintfFormatOutput(format, args.slice(formatIndex + 1));
  }
  if (command === "cat") {
    const hasFileArgument = args.some(
      (arg) => arg !== "--" && arg !== "-" && !(arg.startsWith("-") && arg.length > 1),
    );
    if (hasFileArgument) return null;
    if (segment.stdinScripts.length > 0) return segment.stdinScripts.join("\n");
    return upstream;
  }
  return null;
}

function stripTrailingNewlines(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "\n") end -= 1;
  return value.slice(0, end);
}

function verifierShellOutputScript(script: string, variables?: VerifierShellVariables): string | null {
  const segments = verifierParseShell(script);
  if (segments.length === 0) return "";
  let output = "";
  let index = 0;
  while (index < segments.length) {
    let segment = segments[index];
    if (segment === undefined) break;
    const group: VerifierShellSegment[] = [segment];
    index += 1;
    while (segment.pipeToNext && index < segments.length) {
      segment = segments[index];
      if (segment === undefined) break;
      group.push(segment);
      index += 1;
    }
    let pipelineOutput: string | null = null;
    for (const stage of group) {
      pipelineOutput = verifierSegmentOutputScript(stage, pipelineOutput, variables);
      if (pipelineOutput === null) return null;
    }
    output += pipelineOutput ?? "";
  }
  return output;
}

function verifierPipelineOutputScript(
  group: readonly VerifierShellSegment[],
  endExclusive: number,
  variables: VerifierShellVariables,
): string | null {
  let output: string | null = null;
  for (let index = 0; index < endExclusive; index += 1) {
    const segment = group[index];
    if (segment === undefined) continue;
    output = verifierSegmentOutputScript(segment, output, variables);
  }
  return output;
}

function verifierSegmentReadsStdinShell(
  segment: VerifierShellSegment,
  splitArgv: boolean,
): boolean {
  const resolved = verifierResolvedCommandWords(segment.words);
  const command = resolved[0];
  if (command === undefined) return false;
  const commandName = verifierShellBasename(command);
  if (commandName === "source" || commandName === ".") {
    return resolved.slice(1).some((arg) => verifierSourceOperandConsumesStdin(arg));
  }
  if (!VERIFIER_SHELL_INTERPRETERS.has(commandName)) return false;
  const args = resolved.slice(1);
  const scriptInfo = verifierShellScriptInfoFromArgs(args, splitArgv);
  if (scriptInfo !== null) return verifierScriptSourcesStdin(scriptInfo.script);
  return verifierShellReadsScriptFromStdin(args);
}

type VerifierShellVariables = Map<string, string | null>;
type VerifierProcessSubstitutionScripts = Array<string | null>;

function verifierInspectInterpreterInputScripts(
  processSubScripts: VerifierProcessSubstitutionScripts,
  stdinScripts: readonly string[],
  depth: number,
  splitArgv: boolean,
  variables: VerifierShellVariables,
): string | null {
  for (const processSubScript of processSubScripts) {
    if (processSubScript === null) {
      return "uninspectable shell script from process substitution";
    }
    if (processSubScript.trim() === "") continue;
    const label = verifierContinueInspection(
      { kind: "script", script: processSubScript },
      depth,
      [],
      splitArgv,
      variables,
    );
    if (label !== null) return label;
  }
  for (const stdinScript of stdinScripts) {
    if (stdinScript.trim() === "") continue;
    const label = verifierContinueInspection(
      { kind: "script", script: stdinScript },
      depth,
      [],
      splitArgv,
      variables,
    );
    if (label !== null) return label;
  }
  return null;
}

function verifierContinueInspection(
  resolution: VerifierShellResolution,
  depth: number,
  stdinScripts: string[] = [],
  splitArgv = false,
  variables: VerifierShellVariables = new Map(),
  processSubScripts: VerifierProcessSubstitutionScripts = [],
): string | null {
  if (resolution.kind === "none") return null;
  if (depth >= VERIFIER_SHELL_MAX_DEPTH) return VERIFIER_SHELL_DEPTH_LABEL;
  if (resolution.kind === "script") {
    return verifierAnalyzeShellScript(resolution.script, depth + 1, splitArgv, new Map(variables));
  }
  return verifierInspectCommand(
    resolution.words,
    depth + 1,
    stdinScripts,
    splitArgv,
    new Map(variables),
    processSubScripts,
  );
}

function verifierStripCommandPrefix(words: string[]): number {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (verifierIsShellAssignment(word) || VERIFIER_SHELL_RESERVED_PREFIXES.has(word)) {
      index += 1;
      continue;
    }
    if (word === "function") {
      index += 1;
      const name = words[index];
      if (
        name !== undefined &&
        name !== "{" &&
        !VERIFIER_SHELL_RESERVED_PREFIXES.has(name) &&
        !verifierIsShellAssignment(name)
      ) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return index;
}

function verifierResolvedCommandWords(words: string[], limit = 8): string[] {
  let current = words;
  for (let depth = 0; depth < limit; depth += 1) {
    const index = verifierStripCommandPrefix(current);
    if (index >= current.length) return [];
    const command = verifierShellBasename(current[index] ?? "");
    const args = current.slice(index + 1);
    let resolved: VerifierShellResolution | null = null;
    if (command === "env") resolved = verifierResolveEnvWrapper(args);
    else if (command === "command") resolved = verifierResolveCommandWrapper(args);
    else if (command === "exec") resolved = verifierResolveExecWrapper(args);
    else if (command === "nohup") resolved = verifierResolveFlagOnlyWrapper(args);
    else if (command === "time") resolved = verifierResolveTimeWrapper(args);
    else if (command === "sudo" || command === "doas") resolved = verifierResolveSudoWrapper(args);
    else if (command === "nice") resolved = verifierResolveNiceWrapper(args);
    else if (command === "ionice") resolved = verifierResolveIoniceWrapper(args);
    else if (command === "timeout") resolved = verifierResolveTimeoutWrapper(args);
    else if (command === "stdbuf") resolved = verifierResolveStdbufWrapper(args);
    else if (command === "setsid") resolved = verifierResolveFlagOnlyWrapper(args);
    else if (command === "taskset") resolved = verifierResolveTasksetWrapper(args);
    else if (command === "flock") resolved = verifierResolveFlockWrapper(args);
    else if (command === "chrt") resolved = verifierResolveChrtWrapper(args);
    else if (command === "script") resolved = verifierResolveScriptWrapper(args);
    else if (command === "setpriv") resolved = verifierResolveSetprivWrapper(args);
    else if (command === "busybox") resolved = verifierResolveFlagOnlyWrapper(args);
    else if (command === "xargs") resolved = verifierResolveXargsWrapper(args);
    else if (command === "npx") resolved = verifierResolveNpxLike(args, "npm");
    else if (command === "bunx") resolved = verifierResolveNpxLike(args, "bun");
    else if (command === "bun") resolved = verifierResolveBunWrapper(args);
    else if (command === "npm") resolved = verifierResolveNpmWrapper(args);
    else if (command === "pnpm") resolved = verifierResolvePnpmWrapper(args);
    else if (command === "yarn") resolved = verifierResolveYarnWrapper(args);
    else if (command === "watch") resolved = verifierResolveWatchWrapper(args);
    if (resolved === null) return current.slice(index);
    if (resolved.kind === "none") return [];
    if (resolved.kind === "script") return ["sh", "-c", resolved.script];
    current = resolved.words;
  }
  return [];
}

interface VerifierPositionalSlice {
  kind: "@" | "*";
  offset: number;
  length?: number;
}

type VerifierPositionalExpansion =
  | { kind: "separate"; values: string[] }
  | { kind: "joined"; values: string[] }
  | { kind: "scalar"; value: string };

function verifierPositionalSliceValues(
  positionalArgs: readonly string[],
  slice: VerifierPositionalSlice,
): string[] {
  const total = positionalArgs.length;
  if (total === 0) return [];
  let start = slice.offset < 0 ? total + slice.offset : slice.offset;
  if (start < 0) start = 0;
  if (start >= total) return [];
  if (slice.length === undefined) return positionalArgs.slice(start);
  if (slice.length <= 0) {
    if (slice.length === 0) return [];
    const end = Math.max(start, total + slice.length);
    return positionalArgs.slice(start, end);
  }
  return positionalArgs.slice(start, start + slice.length);
}

function verifierPositionalExpansionDefault(
  kind: "@" | "*",
  positionalArgs: readonly string[],
  op: string,
  word: string,
): VerifierPositionalExpansion {
  const hasPositionals = positionalArgs.length > 1;
  if (op === "-" || op === "=") {
    if (hasPositionals) {
      return kind === "@"
        ? { kind: "separate", values: positionalArgs.slice(1) }
        : { kind: "joined", values: positionalArgs.slice(1) };
    }
    return { kind: "scalar", value: word };
  }
  if (op === "+") {
    if (hasPositionals) return { kind: "scalar", value: word };
    return { kind: "separate", values: [] };
  }
  // "?" aborts on empty; fail closed with the error word when present.
  if (hasPositionals) {
    return kind === "@"
      ? { kind: "separate", values: positionalArgs.slice(1) }
      : { kind: "joined", values: positionalArgs.slice(1) };
  }
  return { kind: "scalar", value: word };
}

function verifierFindTopLevelColon(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charAt(index);
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ":" && depth === 0) return index;
  }
  return -1;
}

function verifierResolvePositionalExpansion(
  inner: string,
  positionalArgs: readonly string[],
): VerifierPositionalExpansion | null {
  if (inner === "@") return { kind: "separate", values: positionalArgs.slice(1) };
  if (inner === "*") return { kind: "joined", values: positionalArgs.slice(1) };
  const source = inner.charAt(0);
  if (source !== "@" && source !== "*") return null;
  const kind: "@" | "*" = source === "@" ? "@" : "*";
  const rest = inner.slice(1);
  const operator = /^(?::)?([-+?=])([\s\S]*)$/.exec(rest);
  if (operator !== null) {
    return verifierPositionalExpansionDefault(
      kind,
      positionalArgs,
      operator[1] ?? "-",
      operator[2] ?? "",
    );
  }
  if (!rest.startsWith(":")) return null;
  const sliceBody = rest.slice(1);
  if (sliceBody === "") return null;
  const colonIndex = verifierFindTopLevelColon(sliceBody);
  const offsetText = (colonIndex >= 0 ? sliceBody.slice(0, colonIndex) : sliceBody).trim();
  if (offsetText === "") return null;
  const lengthText = colonIndex >= 0 ? sliceBody.slice(colonIndex + 1).trim() : undefined;
  const toResult = (values: string[]): VerifierPositionalExpansion =>
    kind === "@" ? { kind: "separate", values } : { kind: "joined", values };
  if (!/^[+-]?\d+$/.test(offsetText)) {
    // Dynamic offsets (e.g. ${@:$n}) are ambiguous at expansion time: fail
    // closed with the full positional array so no hidden argument is missed.
    return toResult(positionalArgs.slice());
  }
  const offset = Number(offsetText);
  if (!Number.isSafeInteger(offset)) return toResult(positionalArgs.slice());
  if (lengthText !== undefined && lengthText !== "" && !/^[+-]?\d+$/.test(lengthText)) {
    return toResult(verifierPositionalSliceValues(positionalArgs, { kind, offset }));
  }
  const length = lengthText === undefined || lengthText === "" ? undefined : Number(lengthText);
  if (length !== undefined && !Number.isSafeInteger(length)) {
    return toResult(verifierPositionalSliceValues(positionalArgs, { kind, offset }));
  }
  const slice: VerifierPositionalSlice =
    length === undefined ? { kind, offset } : { kind, offset, length };
  return toResult(verifierPositionalSliceValues(positionalArgs, slice));
}

function verifierEscapeDoubleQuotedValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`).replaceAll("$", String.raw`\$`).replaceAll("`", "\\`");
}

/** Expand positional $N and $* tokens plus escapes in one double-quoted segment (no $@ splitting). */
function verifierExpandDoubleQuotedSegment(
  segment: string,
  positionalArgs: readonly string[],
): string {
  const escapeForDouble = verifierEscapeDoubleQuotedValue;
  let out = "";
  let index = 0;
  while (index < segment.length) {
    const ch = segment.charAt(index);
    if (ch === "\\") {
      out += ch;
      index += 1;
      if (index < segment.length) {
        out += segment.charAt(index);
        index += 1;
      }
      continue;
    }
    if (ch === "$") {
      const next = segment.charAt(index + 1);
      let consumed = 0;
      let replacement: string | null = null;
      if (next >= "0" && next <= "9") {
        consumed = 2;
        const value = positionalArgs[Number(next)];
        if (value !== undefined) replacement = value;
      } else if (next === "*") {
        consumed = 2;
        replacement = positionalArgs.slice(1).join(" ");
      } else if (next === "{") {
        const close = segment.indexOf("}", index + 2);
        if (close > index + 2) {
          const inner = segment.slice(index + 2, close);
          if (/^\d+$/.test(inner)) {
            const value = positionalArgs[Number(inner)];
            if (value !== undefined) {
              consumed = close + 1 - index;
              replacement = value;
            }
          } else {
            const expansion = verifierResolvePositionalExpansion(inner, positionalArgs);
            if (expansion !== null) {
              consumed = close + 1 - index;
              if (expansion.kind === "scalar") replacement = expansion.value;
              else replacement = expansion.values.join(" ");
            }
          }
        }
      }
      if (replacement !== null && consumed > 0) {
        out += escapeForDouble(replacement);
        index += consumed;
        continue;
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

/**
 * #988: `"$@"` / `"${@}"` expands each positional parameter as its own word in
 * POSIX shells; joining them inside the surrounding double quotes collapsed
 * separate arguments (e.g. `find "$@"` with `-delete`) into one benign-looking
 * word. Emit separate quoted fields, keeping literal prefix/suffix attached to
 * the adjacent parameter the way shell field splitting does.
 */
interface VerifierPositionalExpansionContext {
  unknownIfsSplit: boolean;
}

function verifierExpandDoubleQuotedContent(
  content: string,
  positionalArgs: readonly string[],
  context: VerifierPositionalExpansionContext,
): string {
  type Item = { kind: "text"; value: string } | { kind: "args"; values: string[] };
  const items: Item[] = [];
  let text = "";
  const flushText = (): void => {
    if (text !== "") {
      items.push({ kind: "text", value: text });
      text = "";
    }
  };
  let index = 0;
  while (index < content.length) {
    const ch = content.charAt(index);
    if (ch === "\\") {
      text += ch;
      index += 1;
      if (index < content.length) {
        text += content.charAt(index);
        index += 1;
      }
      continue;
    }
    if (ch === "$" && content.charAt(index + 1) === "(") {
      if (content.charAt(index + 2) === "(") {
        const scan = verifierReadArithmeticExpansion(content, index, 0);
        text += content.slice(index, scan.next);
        index = scan.next;
        continue;
      }
      const scan = verifierReadDollarParen(content, index, 0);
      text += `$(${verifierExpandShellPositionals(scan.body, positionalArgs, context)})`;
      index = scan.next;
      continue;
    }
    if (ch === "`") {
      const scan = verifierReadBacktick(content, index);
      text += `\`${verifierExpandShellPositionals(scan.body, positionalArgs, context)}\``;
      index = scan.next;
      continue;
    }
    if (ch === "$") {
      if (content.startsWith("$@", index)) {
        flushText();
        items.push({ kind: "args", values: positionalArgs.slice(1) });
        index += 2;
        continue;
      }
      if (content.startsWith("${", index)) {
        const close = content.indexOf("}", index + 2);
        if (close > index + 2) {
          const expansion = verifierResolvePositionalExpansion(
            content.slice(index + 2, close),
            positionalArgs,
          );
          if (expansion !== null) {
            if (expansion.kind === "separate") {
              flushText();
              items.push({ kind: "args", values: expansion.values });
            } else {
              text += content.slice(index, close + 1);
            }
            index = close + 1;
            continue;
          }
        }
      }
    }
    text += ch;
    index += 1;
  }
  flushText();
  const fields: string[] = [""];
  let sawArgs = false;
  let hadLiteralText = false;
  for (const item of items) {
    if (item.kind === "text") {
      const processed = verifierExpandDoubleQuotedSegment(item.value, positionalArgs);
      const last = fields.length - 1;
      fields[last] = (fields[last] ?? "") + processed;
      if (item.value !== "") hadLiteralText = true;
      continue;
    }
    sawArgs = true;
    if (item.values.length === 0) continue;
    const escaped = item.values.map(verifierEscapeDoubleQuotedValue);
    const last = fields.length - 1;
    fields[last] = (fields[last] ?? "") + (escaped[0] ?? "");
    for (let valueIndex = 1; valueIndex < escaped.length; valueIndex += 1) {
      fields.push(escaped[valueIndex] ?? "");
    }
    hadLiteralText = true;
  }
  if (!sawArgs) return `"${fields[0] ?? ""}"`;
  if (fields.length === 1 && (fields[0] ?? "") === "" && !hadLiteralText) return "";
  return fields.map((field) => `"${field}"`).join(" ");
}

/** #998: single-quote one field so positional data can never become shell syntax. */
function verifierQuoteShellField(value: string): string {
  const quoteReplacement = String.raw`'\''`;
  return `'${value.replaceAll("'", quoteReplacement)}'`;
}

/**
 * #998: POSIX unquoted parameter expansion only field-splits and globs —
 * operators, redirections and command substitutions are recognized before
 * expansion, so argument text is literal data. Emit each IFS-split field as
 * a quoted word so the inspection parser sees data (never syntax) while
 * command-position field splitting remains inspectable.
 */
function verifierExpandUnquotedPositionals(
  values: readonly string[],
  ifs: string | null = " \t\n",
): string {
  const fields: string[] = [];
  for (const value of values) {
    const splitValues =
      ifs === null ? value.split(/[ \t\n:;,|]+/) : verifierSplitIfsFields(value, ifs);
    for (const field of splitValues) {
      if (field !== "") fields.push(verifierQuoteShellField(field));
    }
  }
  return fields.join(" ");
}

function verifierScriptIfsAssignmentValue(script: string, equalsIndex: number): string | null {
  let cursor = equalsIndex + 1;
  if (cursor >= script.length) return "";
  const first = script.charAt(cursor);
  if (first === "'") {
    cursor += 1;
    let value = "";
    while (cursor < script.length && script.charAt(cursor) !== "'") {
      value += script.charAt(cursor);
      cursor += 1;
    }
    return cursor < script.length ? value : null;
  }
  if (first === '"') {
    cursor += 1;
    let value = "";
    while (cursor < script.length && script.charAt(cursor) !== '"') {
      const ch = script.charAt(cursor);
      if (ch === "\\" && cursor + 1 < script.length) {
        const escaped = script.charAt(cursor + 1);
        if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") {
          value += escaped;
        } else {
          value += ch + escaped;
        }
        cursor += 2;
        continue;
      }
      if (ch === "$" || ch === "`") return null;
      value += ch;
      cursor += 1;
    }
    return cursor < script.length ? value : null;
  }
  let value = "";
  while (cursor < script.length) {
    const ch = script.charAt(cursor);
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">" ||
      ch === "'" ||
      ch === '"'
    ) {
      break;
    }
    if (ch === "$" || ch === "`") return null;
    value += ch;
    cursor += 1;
  }
  return value;
}

interface VerifierPrintfVAssignment {
  target: string;
  formatIndex: number;
}

function verifierUnwrapCommandPrefixWords(words: readonly string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (word === "builtin") {
      index += 1;
      continue;
    }
    if (word === "command") {
      index += 1;
      while (index < words.length) {
        const option = words[index] ?? "";
        if (option === "--") {
          index += 1;
          break;
        }
        if (/^-[pvV]+$/.test(option)) {
          if (option.includes("v") || option.includes("V")) return [];
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return words.slice(index);
}

function verifierParsePrintfVWords(words: readonly string[]): VerifierPrintfVAssignment | null {
  const commandWords = verifierUnwrapCommandPrefixWords(words);
  if (commandWords.length === 0) return null;
  if (verifierShellBasename(commandWords[0] ?? "") !== "printf") return null;
  let index = 1;
  let target: string | null = null;
  while (index < commandWords.length) {
    const arg = commandWords[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-v") {
      target = commandWords[index + 1] ?? null;
      index += 2;
      continue;
    }
    if (arg.startsWith("-v") && arg.length > 2) {
      target = arg.slice(2);
      index += 1;
      continue;
    }
    break;
  }
  if (target === null || !/^[A-Za-z_]\w*$/.test(target)) return null;
  const offset = words.length - commandWords.length;
  return { target, formatIndex: offset + index };
}

function verifierScriptCommandWordsFrom(script: string, start: number): string[] {
  const words: string[] = [];
  let cursor = start;
  while (cursor < script.length && words.length < 32) {
    while (
      cursor < script.length &&
      (script.charAt(cursor) === " " || script.charAt(cursor) === "\t")
    ) {
      cursor += 1;
    }
    if (cursor >= script.length) break;
    const ch = script.charAt(cursor);
    if (
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">" ||
      ch === "#"
    ) {
      break;
    }
    const word = verifierLexShellWord(script, cursor);
    if (word.end <= cursor) break;
    if (word.sawContent) words.push(word.value);
    cursor = word.end;
  }
  return words;
}

function verifierScriptPrintfsIfsAssignmentAt(script: string, start: number): boolean {
  const parsed = verifierParsePrintfVWords(verifierScriptCommandWordsFrom(script, start));
  return parsed !== null && parsed.target === "IFS";
}

function verifierIsAssignmentBoundary(script: string, index: number): boolean {
  if (index === 0) return true;
  const previous = script.charAt(index - 1);
  if (
    previous !== " " &&
    previous !== "\t" &&
    previous !== "\n" &&
    previous !== ";" &&
    previous !== "&" &&
    previous !== "|" &&
    previous !== "(" &&
    previous !== ")"
  ) {
    return false;
  }
  let start = index;
  while (start > 0) {
    const ch = script.charAt(start - 1);
    if (
      ch === ";" ||
      ch === "\n" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{"
    ) {
      break;
    }
    start -= 1;
  }
  const prefix = script.slice(start, index).trim();
  if (prefix === "") return true;
  const tokens = prefix.split(/[ \t]+/).filter((token) => token !== "");
  return tokens.every(
    (token) =>
      VERIFIER_SHELL_RESERVED_PREFIXES.has(token) ||
      VERIFIER_ASSIGNMENT_BUILTINS.has(token) ||
      token === "--" ||
      /^[-+][A-Za-z]+$/.test(token) ||
      verifierIsShellAssignment(token),
  );
}

function verifierExpandShellPositionals(
  script: string,
  positionalArgs: readonly string[],
  context: VerifierPositionalExpansionContext,
): string {
  let out = "";
  let index = 0;
  let currentIfs: string | null = " \t\n";
  const noteIfsSplit = (values: readonly string[]): void => {
    if (currentIfs === null && values.some((value) => value !== "")) {
      context.unknownIfsSplit = true;
    }
  };
  while (index < script.length) {
    const ch = script.charAt(index);
    if (
      ch === "I" &&
      script.startsWith("IFS=", index) &&
      verifierIsAssignmentBoundary(script, index)
    ) {
      currentIfs = verifierScriptIfsAssignmentValue(script, index + 3);
    }
    if (
      verifierIsAssignmentBoundary(script, index) &&
      (ch === "p" || ch === "c" || ch === "b") &&
      verifierScriptPrintfsIfsAssignmentAt(script, index)
    ) {
      currentIfs = null;
    }
    if (ch === "\\") {
      out += ch;
      index += 1;
      if (index < script.length) {
        out += script.charAt(index);
        index += 1;
      }
      continue;
    }
    if (ch === "'") {
      out += ch;
      index += 1;
      while (index < script.length && script.charAt(index) !== "'") {
        out += script.charAt(index);
        index += 1;
      }
      if (index < script.length) {
        out += "'";
        index += 1;
      }
      continue;
    }
    if (ch === '"') {
      let end = index + 1;
      let content = "";
      while (end < script.length) {
        const inner = script.charAt(end);
        if (inner === "\\") {
          content += inner;
          end += 1;
          if (end < script.length) {
            content += script.charAt(end);
            end += 1;
          }
          continue;
        }
        if (inner === '"') break;
        content += inner;
        end += 1;
      }
      out += verifierExpandDoubleQuotedContent(content, positionalArgs, context);
      index = end < script.length ? end + 1 : script.length;
      continue;
    }
    if (ch === "$") {
      const next = script.charAt(index + 1);
      let consumed = 0;
      let replacement: string | null = null;
      if (next >= "0" && next <= "9") {
        consumed = 2;
        const value = positionalArgs[Number(next)];
        if (value !== undefined) {
          noteIfsSplit([value]);
          replacement = verifierExpandUnquotedPositionals([value], currentIfs);
        }
      } else if (next === "@" || next === "*") {
        const values = positionalArgs.slice(1);
        noteIfsSplit(values);
        consumed = 2;
        replacement = verifierExpandUnquotedPositionals(values, currentIfs);
      } else if (next === "{") {
        const close = script.indexOf("}", index + 2);
        if (close > index + 2) {
          const inner = script.slice(index + 2, close);
          if (/^\d+$/.test(inner)) {
            const value = positionalArgs[Number(inner)];
            if (value !== undefined) {
              noteIfsSplit([value]);
              consumed = close + 1 - index;
              replacement = verifierExpandUnquotedPositionals([value], currentIfs);
            }
          } else {
            const expansion = verifierResolvePositionalExpansion(inner, positionalArgs);
            if (expansion !== null) {
              consumed = close + 1 - index;
              if (expansion.kind === "scalar") {
                noteIfsSplit([expansion.value]);
                replacement = verifierExpandUnquotedPositionals([expansion.value], currentIfs);
              } else {
                noteIfsSplit(expansion.values);
                replacement = verifierExpandUnquotedPositionals(expansion.values, currentIfs);
              }
            }
          }
        }
      }
      if (replacement !== null && consumed > 0) {
        out += replacement;
        index += consumed;
        continue;
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

function verifierWordHasPositionalParameter(word: string): boolean {
  return /\$(?:[0-9@*]|\{[0-9@*])/.test(word);
}

function verifierScriptHasExecutableEval(script: string): boolean {
  for (const segment of verifierParseShell(script)) {
    const words = verifierResolvedCommandWords(segment.words);
    const command = words[0];
    if (command !== undefined && verifierShellBasename(command) === "eval") return true;
  }
  return false;
}

function verifierScriptSourcesStdin(script: string): boolean {
  for (const segment of verifierParseShell(script)) {
    const resolved = verifierResolvedCommandWords(segment.words);
    const command = resolved[0];
    if (command === undefined) continue;
    const commandName = verifierShellBasename(command);
    if (commandName !== "source" && commandName !== ".") continue;
    if (resolved.slice(1).some((arg) => verifierSourceOperandConsumesStdin(arg))) return true;
  }
  return false;
}

function verifierScriptHasUnresolvedExecutablePositional(script: string): boolean {
  for (const segment of verifierParseShell(script)) {
    const words = verifierResolvedCommandWords(segment.words);
    const command = words[0];
    if (command === undefined) continue;
    if (verifierWordHasPositionalParameter(command)) return true;
    if (
      verifierShellBasename(command) === "eval" &&
      words.slice(1).some((word) => verifierWordHasPositionalParameter(word))
    ) {
      return true;
    }
  }
  return false;
}

interface VerifierWordExpansion {
  value: string;
  changed: boolean;
  unresolved: boolean;
}

/**
 * #967: resolve simple shell variable references ($name / ${name}) in one
 * parsed word using assignments observed in the same script. Unknown or
 * tainted (command-substitution/indirection) values stay unresolved; command
 * words and eval/trap scripts treat that as fail-closed, while ordinary data
 * arguments keep the literal text (e.g. benign `echo "$HOME"`).
 */
function verifierExpandWordText(
  word: string,
  variables: VerifierShellVariables,
): VerifierWordExpansion {
  let value = "";
  let changed = false;
  let unresolved = false;
  let index = 0;
  while (index < word.length) {
    const ch = word.charAt(index);
    if (ch !== "$") {
      value += ch;
      index += 1;
      continue;
    }
    const next = word.charAt(index + 1);
    if (next === "{") {
      const close = word.indexOf("}", index + 2);
      if (close > index + 2) {
        const inner = word.slice(index + 2, close);
        if (/^[A-Za-z_]\w*$/.test(inner)) {
          const resolved = variables.get(inner);
          if (typeof resolved === "string") {
            value += resolved;
            changed = true;
          } else {
            unresolved = true;
            value += word.slice(index, close + 1);
          }
        } else {
          unresolved = true;
          value += word.slice(index, close + 1);
        }
        index = close + 1;
        continue;
      }
      unresolved = true;
      value += ch;
      index += 1;
      continue;
    }
    const code = word.codePointAt(index + 1)!;
    const startsIdent =
      (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (startsIdent) {
      let end = index + 2;
      while (end < word.length) {
        const c = word.codePointAt(end)!;
        const valid =
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95;
        if (!valid) break;
        end += 1;
      }
      const name = word.slice(index + 1, end);
      const resolved = variables.get(name);
      if (typeof resolved === "string") {
        value += resolved;
        changed = true;
      } else {
        unresolved = true;
        value += word.slice(index, end);
      }
      index = end;
      continue;
    }
    if (
      next === "(" ||
      next === "`" ||
      next === "" ||
      next === "?" ||
      next === "$" ||
      next === "!" ||
      next === "#" ||
      next === "-"
    ) {
      // Command/arithmetic substitution and special parameters are inspected
      // elsewhere; leave the literal text for parser/token checks.
      value += ch;
      index += 1;
      continue;
    }
    if (
      (next >= "0" && next <= "9") ||
      next === "@" ||
      next === "*"
    ) {
      unresolved = true;
    }
    value += ch;
    index += 1;
  }
  return { value, changed, unresolved };
}

interface VerifierWordFieldsExpansion {
  fields: string[];
  changed: boolean;
  unresolved: boolean;
  ambiguousIfs: boolean;
}

function verifierIfsSplittingDelimiters(variables: VerifierShellVariables): string | null {
  const ifs = variables.get("IFS");
  if (ifs === undefined) return " \t\n";
  return ifs;
}

function verifierEscapeRegexClassChar(ch: string): string {
  return ch.replace(/[\\\]^-]/g, String.raw`\$&`);
}

function verifierSplitIfsFields(value: string, ifs: string): string[] {
  if (value === "") return [];
  if (ifs === "") return [value];
  const whitespaceChars: ReadonlySet<string> = new Set([" ", "\t", "\n"]);
  const ifsWhitespace = [...ifs].filter((ch) => whitespaceChars.has(ch)).join("");
  const ifsOther = [...new Set([...ifs].filter((ch) => !whitespaceChars.has(ch)))];
  if (ifsOther.length === 0) {
    if (ifsWhitespace === "") return [value];
    const wsClass = [...ifsWhitespace].map(verifierEscapeRegexClassChar).join("");
    return value
      .split(new RegExp(`[${wsClass}]+`))
      .filter((part) => part !== "");
  }
  const otherClass = ifsOther.map(verifierEscapeRegexClassChar).join("");
  const rawSegments = value.split(new RegExp(`[${otherClass}]`));
  while (rawSegments.length > 0 && rawSegments.at(-1) === "") {
    rawSegments.pop();
  }
  if (rawSegments.length === 0) return [];
  const wsRegex =
    ifsWhitespace === ""
      ? null
      : new RegExp(
          `[${[...ifsWhitespace].map(verifierEscapeRegexClassChar).join("")}]+`,
        );
  const fields: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "") {
      fields.push("");
      continue;
    }
    if (wsRegex === null) {
      fields.push(segment);
      continue;
    }
    const pieces = segment.split(wsRegex).filter((part) => part !== "");
    if (pieces.length === 0) fields.push("");
    else for (const piece of pieces) fields.push(piece);
  }
  return fields;
}

function verifierExpandWordFields(
  word: string,
  variables: VerifierShellVariables,
): VerifierWordFieldsExpansion {
  const ifs = verifierIfsSplittingDelimiters(variables);
  let current = "";
  let active = false;
  const fields: string[] = [];
  let changed = false;
  let unresolved = false;
  let ambiguousIfs = false;
  const appendLiteral = (text: string): void => {
    current += text;
    active = true;
  };
  const appendExpansionValue = (resolved: string): void => {
    changed = true;
    if (ifs === null) {
      if (resolved !== "") {
        ambiguousIfs = true;
        unresolved = true;
      }
      appendLiteral(resolved);
      return;
    }
    const splitFields = verifierSplitIfsFields(resolved, ifs);
    if (splitFields.length === 0) return;
    appendLiteral(splitFields[0] ?? "");
    for (let partIndex = 1; partIndex < splitFields.length; partIndex += 1) {
      fields.push(current);
      current = splitFields[partIndex] ?? "";
      active = true;
    }
  };
  let index = 0;
  while (index < word.length) {
    const ch = word.charAt(index);
    if (ch !== "$") {
      appendLiteral(ch);
      index += 1;
      continue;
    }
    const next = word.charAt(index + 1);
    if (next === "{") {
      const close = word.indexOf("}", index + 2);
      if (close > index + 2) {
        const inner = word.slice(index + 2, close);
        if (/^[A-Za-z_]\w*$/.test(inner)) {
          const resolved = variables.get(inner);
          if (typeof resolved === "string") appendExpansionValue(resolved);
          else {
            unresolved = true;
            appendLiteral(word.slice(index, close + 1));
          }
        } else {
          unresolved = true;
          appendLiteral(word.slice(index, close + 1));
        }
        index = close + 1;
        continue;
      }
      unresolved = true;
      appendLiteral(ch);
      index += 1;
      continue;
    }
    const code = word.codePointAt(index + 1)!;
    const startsIdent =
      (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (startsIdent) {
      let end = index + 2;
      while (end < word.length) {
        const c = word.codePointAt(end)!;
        const valid =
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95;
        if (!valid) break;
        end += 1;
      }
      const name = word.slice(index + 1, end);
      const resolved = variables.get(name);
      if (typeof resolved === "string") appendExpansionValue(resolved);
      else {
        unresolved = true;
        appendLiteral(word.slice(index, end));
      }
      index = end;
      continue;
    }
    if (
      next === "(" ||
      next === "`" ||
      next === "" ||
      next === "?" ||
      next === "$" ||
      next === "!" ||
      next === "#" ||
      next === "-"
    ) {
      appendLiteral(ch);
      index += 1;
      continue;
    }
    if ((next >= "0" && next <= "9") || next === "@" || next === "*") {
      unresolved = true;
    }
    appendLiteral(ch);
    index += 1;
  }
  if (active || fields.length > 0) fields.push(current);
  if (fields.length === 0 && !changed) {
    return { fields: [word], changed, unresolved, ambiguousIfs };
  }
  return { fields, changed, unresolved, ambiguousIfs };
}

const VERIFIER_ASSIGNMENT_BUILTINS: ReadonlySet<string> = new Set([
  "export",
  "readonly",
  "declare",
  "typeset",
  "local",
]);

function verifierRecordShellAssignment(
  word: string,
  variables: VerifierShellVariables,
): boolean {
  if (!verifierIsShellAssignment(word)) return false;
  const equals = word.indexOf("=");
  const append = equals > 0 && word.charAt(equals - 1) === "+";
  const nameEnd = append ? equals - 1 : equals;
  const name = word.slice(0, nameEnd);
  const rawValue = word.slice(equals + 1);
  const expanded = verifierExpandWordText(rawValue, variables);
  const computed = rawValue.includes("$(") || rawValue.includes("`");
  if (computed || expanded.unresolved) {
    variables.set(name, null);
  } else if (append) {
    const prior = variables.get(name);
    variables.set(name, typeof prior === "string" ? prior + expanded.value : null);
  } else {
    variables.set(name, expanded.value);
  }
  return true;
}

/** Record shell variable assignments in a command prefix for later word resolution (#967). */
function verifierUpdateShellAssignments(
  words: string[],
  variables: VerifierShellVariables,
): void {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (VERIFIER_SHELL_RESERVED_PREFIXES.has(word)) {
      index += 1;
      continue;
    }
    if (word === "function") {
      index += 1;
      const name = words[index];
      if (
        name !== undefined &&
        name !== "{" &&
        !VERIFIER_SHELL_RESERVED_PREFIXES.has(name) &&
        !verifierIsShellAssignment(name)
      ) {
        index += 1;
      }
      continue;
    }
    if (verifierRecordShellAssignment(word, variables)) {
      index += 1;
      continue;
    }
    if (VERIFIER_ASSIGNMENT_BUILTINS.has(word)) {
      index += 1;
      while (index < words.length) {
        const arg = words[index] ?? "";
        if (arg === "--" || /^[-+][A-Za-z]+$/.test(arg)) {
          index += 1;
          continue;
        }
        verifierRecordShellAssignment(arg, variables);
        index += 1;
      }
      break;
    }
    break;
  }
}

function verifierRecordPrintfAssignment(
  words: string[],
  variables: VerifierShellVariables,
): void {
  const parsed = verifierParsePrintfVWords(words);
  if (parsed === null) return;
  const target = parsed.target;
  const index = parsed.formatIndex;
  const formatRaw = words[index];
  if (formatRaw === undefined) {
    variables.set(target, "");
    return;
  }
  if (formatRaw.includes("$(") || formatRaw.includes("`")) {
    variables.set(target, null);
    return;
  }
  const formatExpansion = verifierExpandWordText(formatRaw, variables);
  if (formatExpansion.unresolved) {
    variables.set(target, null);
    return;
  }
  const expandedArgs: string[] = [];
  for (const rawArg of words.slice(index + 1)) {
    if (rawArg.includes("$(") || rawArg.includes("`")) {
      variables.set(target, null);
      return;
    }
    const expanded = verifierExpandWordText(rawArg, variables);
    if (expanded.unresolved) {
      variables.set(target, null);
      return;
    }
    expandedArgs.push(expanded.value);
  }
  variables.set(target, verifierPrintfFormatOutput(formatExpansion.value, expandedArgs));
}

function verifierTrapAction(args: string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      continue;
    }
    if (/^-[lp]+$/.test(arg)) return null;
    if (arg === "-") return null;
    break;
  }
  return args[index] ?? null;
}

function verifierInspectCommand(
  words: string[],
  depth: number,
  stdinScripts: string[] = [],
  splitArgv = false,
  variables: VerifierShellVariables = new Map(),
  processSubScripts: VerifierProcessSubstitutionScripts = [],
  wordQuoted?: readonly boolean[],
): string | null {
  if (depth > VERIFIER_SHELL_MAX_DEPTH) return VERIFIER_SHELL_DEPTH_LABEL;
  const prefixIndex = verifierStripCommandPrefix(words);
  verifierUpdateShellAssignments(words, variables);
  if (prefixIndex < words.length) {
    verifierRecordPrintfAssignment(words.slice(prefixIndex), variables);
  }
  if (prefixIndex >= words.length) return null;
  const originalCommandWord = words[prefixIndex] ?? "";
  if (originalCommandWord.includes("$(") || originalCommandWord.includes("`")) {
    return "unresolved computed command word";
  }
  const commandExpansion = verifierExpandWordText(originalCommandWord, variables);
  if (commandExpansion.unresolved) return "unresolved shell variable command word";
  const working = words.slice();
  const expandedWords: string[] = [];
  for (let wordIndex = prefixIndex; wordIndex < working.length; wordIndex += 1) {
    const rawWord = working[wordIndex] ?? "";
    const allowFieldSplit =
      wordIndex === prefixIndex || (wordQuoted?.[wordIndex] === false);
    if (allowFieldSplit) {
      const expansion = verifierExpandWordFields(rawWord, variables);
      if (expansion.ambiguousIfs) {
        return "unquoted expansion under unknown IFS";
      }
      if (expansion.unresolved && expandedWords.length === 0) {
        return "unresolved shell variable command word";
      }
      for (const field of expansion.fields) expandedWords.push(field);
      continue;
    }
    const expansion = verifierExpandWordText(rawWord, variables);
    if (expansion.unresolved && expandedWords.length === 0) {
      return "unresolved shell variable command word";
    }
    expandedWords.push(expansion.value);
  }
  working.splice(prefixIndex, working.length - prefixIndex, ...expandedWords);
  let commandWord = working[prefixIndex] ?? "";
  if (/\s/.test(commandWord)) {
    // #967: unquoted variable/wrapper expansion can splice multiple words into
    // command position; split them so `c=sed; $c -i ...` and `find -exec $x`
    // resolve to the real command name instead of one opaque token.
    const splitWords = commandWord
      .trim()
      .split(/\s+/)
      .filter((part) => part !== "");
    if (splitWords.length === 0) return null;
    working.splice(prefixIndex, 1, ...splitWords);
    commandWord = working[prefixIndex] ?? "";
  }
  if (commandWord.includes("$(") || commandWord.includes("`")) {
    return "unresolved computed command word";
  }
  const command = verifierShellBasename(commandWord);
  const args = working.slice(prefixIndex + 1);

  if (command === "env") {
    return verifierContinueInspection(verifierResolveEnvWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "command") {
    return verifierContinueInspection(verifierResolveCommandWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "exec") {
    return verifierContinueInspection(verifierResolveExecWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "nohup") {
    return verifierContinueInspection(verifierResolveFlagOnlyWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "time") {
    const outputMutation = verifierTimeOutputMutation(args);
    if (outputMutation !== null) return outputMutation;
    return verifierContinueInspection(verifierResolveTimeWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "sudo" || command === "doas") {
    return verifierContinueInspection(verifierResolveSudoWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "nice") {
    return verifierContinueInspection(verifierResolveNiceWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "ionice") {
    return verifierContinueInspection(verifierResolveIoniceWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "timeout") {
    return verifierContinueInspection(verifierResolveTimeoutWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "stdbuf") {
    return verifierContinueInspection(verifierResolveStdbufWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "setsid") {
    return verifierContinueInspection(verifierResolveFlagOnlyWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "taskset") {
    return verifierContinueInspection(verifierResolveTasksetWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "flock") {
    return verifierContinueInspection(verifierResolveFlockWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "chrt") {
    return verifierContinueInspection(verifierResolveChrtWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "script") {
    return verifierContinueInspection(verifierResolveScriptWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "setpriv") {
    return verifierContinueInspection(verifierResolveSetprivWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "watch") {
    return verifierContinueInspection(verifierResolveWatchWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "busybox") {
    return verifierContinueInspection(verifierResolveFlagOnlyWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "xargs") {
    return verifierContinueInspection(verifierResolveXargsWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "find") return verifierFindExecMutation(args, depth, splitArgv, variables);
  if (command === "npx") {
    return verifierContinueInspection(verifierResolveNpxLike(args, "npm"), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "bunx") {
    return verifierContinueInspection(verifierResolveNpxLike(args, "bun"), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "bun") {
    return verifierContinueInspection(verifierResolveBunWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "npm") {
    return verifierContinueInspection(verifierResolveNpmWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "pnpm") {
    return verifierContinueInspection(verifierResolvePnpmWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (command === "yarn") {
    return verifierContinueInspection(verifierResolveYarnWrapper(args), depth, stdinScripts, splitArgv, variables, processSubScripts);
  }
  if (VERIFIER_SHELL_INTERPRETERS.has(command)) {
    const scriptInfo = verifierShellScriptInfoFromArgs(args, splitArgv);
    if (scriptInfo !== null) {
      const positionalContext: VerifierPositionalExpansionContext = { unknownIfsSplit: false };
      const expandedScript = verifierExpandShellPositionals(
        scriptInfo.script,
        scriptInfo.positionalArgs,
        positionalContext,
      );
      if (positionalContext.unknownIfsSplit) {
        return "unquoted positional expansion under unknown IFS";
      }
      const scriptLabel = verifierContinueInspection(
        { kind: "script", script: expandedScript },
        depth,
        [],
        splitArgv,
        variables,
      );
      if (scriptLabel !== null) return scriptLabel;
      if (verifierScriptHasUnresolvedExecutablePositional(expandedScript)) {
        return "unresolved executable script argument";
      }
      // #913: when a quoted -c script invokes eval, positional arguments
      // ($0, $1, ...) may be executed as shell code even in single-string mode.
      if (
        scriptInfo.positionalArgs.length > 0 &&
        verifierScriptHasExecutableEval(expandedScript)
      ) {
        for (const posArg of scriptInfo.positionalArgs) {
          if (posArg.trim() === "") continue;
          const posLabel = verifierContinueInspection(
            { kind: "script", script: posArg },
            depth,
            [],
            false,
            variables,
          );
          if (posLabel !== null) return posLabel;
        }
      }
      if (verifierScriptSourcesStdin(expandedScript)) {
        const stdinLabel = verifierInspectInterpreterInputScripts(
          processSubScripts,
          stdinScripts,
          depth,
          splitArgv,
          variables,
        );
        if (stdinLabel !== null) return stdinLabel;
      }
      return null;
    }
    const processSubLabel = verifierInspectInterpreterInputScripts(
      processSubScripts,
      [],
      depth,
      splitArgv,
      variables,
    );
    if (processSubLabel !== null) return processSubLabel;
    if (!verifierShellReadsScriptFromStdin(args)) return null;
    return verifierInspectInterpreterInputScripts(
      [],
      stdinScripts,
      depth,
      splitArgv,
      variables,
    );
  }
  if (command === "source" || command === ".") {
    const processSubLabel = verifierInspectInterpreterInputScripts(
      processSubScripts,
      [],
      depth,
      splitArgv,
      variables,
    );
    if (processSubLabel !== null) return processSubLabel;
    if (args.some((arg) => verifierSourceOperandConsumesStdin(arg))) {
      return verifierInspectInterpreterInputScripts(
        [],
        stdinScripts,
        depth,
        splitArgv,
        variables,
      );
    }
    return null;
  }
  if (command === "eval") {
    const script = args.join(" ");
    if (script.trim() === "") return null;
    return verifierContinueInspection({ kind: "script", script }, depth, [], splitArgv, variables);
  }
  if (command === "trap") {
    const action = verifierTrapAction(args);
    if (action === null || action.trim() === "") return null;
    return verifierContinueInspection({ kind: "script", script: action }, depth, [], splitArgv, variables);
  }
  if (command === "sed" || command === "perl") return verifierSedPerlMutation(command, args);
  if (command === "tee") return verifierTeeMutation(args);
  if (command === "gofmt") return verifierGofmtMutation(args);
  if (command === "clang-format") return verifierClangFormatMutation(args);
  return verifierFormatterMutation(command, args);
}

function verifierAnalyzeShellSegment(
  segment: VerifierShellSegment,
  depth: number,
  splitArgv = false,
  variables: VerifierShellVariables = new Map(),
): string | null {
  for (const redirect of segment.redirects) {
    if (redirect.fdDup && (verifierIsDigits(redirect.target) || redirect.target === "-")) continue;
    if (!verifierAllowedShellTarget(redirect.target)) return "output redirection into a file";
  }
  for (const substitution of segment.substitutions) {
    if (substitution.trim() === "") continue;
    const label = verifierContinueInspection(
      { kind: "script", script: substitution },
      depth,
      [],
      splitArgv,
      new Map(variables),
    );
    if (label !== null) return label;
  }
  const processSubScripts: VerifierProcessSubstitutionScripts = [];
  for (const processSubstitution of segment.processSubstitutions) {
    if (processSubstitution.body.trim() === "") continue;
    const label = verifierContinueInspection(
      { kind: "script", script: processSubstitution.body },
      depth,
      [],
      splitArgv,
      new Map(variables),
    );
    if (label !== null) return label;
    if (processSubstitution.direction === "<") {
      processSubScripts.push(verifierShellOutputScript(processSubstitution.body, variables));
    }
  }
  return verifierInspectCommand(
    segment.words,
    depth,
    segment.stdinScripts,
    splitArgv,
    variables,
    processSubScripts,
    segment.wordQuoted,
  );
}

function verifierAnalyzeShellScript(
  script: string,
  depth: number,
  splitArgv = false,
  variables: VerifierShellVariables = new Map(),
): string | null {
  if (depth > VERIFIER_SHELL_MAX_DEPTH) return VERIFIER_SHELL_DEPTH_LABEL;
  const segments = verifierParseShell(script);
  let index = 0;
  while (index < segments.length) {
    let segment = segments[index];
    if (segment === undefined) break;
    const group: VerifierShellSegment[] = [segment];
    index += 1;
    while (segment.pipeToNext && index < segments.length) {
      segment = segments[index];
      if (segment === undefined) break;
      group.push(segment);
      index += 1;
    }
    for (const groupSegment of group) {
      const label = verifierAnalyzeShellSegment(groupSegment, depth, splitArgv, variables);
      if (label !== null) return label;
    }
    if (group.length > 1) {
      for (let stageIndex = 1; stageIndex < group.length; stageIndex += 1) {
        const stage = group[stageIndex];
        if (stage === undefined) continue;
        if (!verifierSegmentReadsStdinShell(stage, splitArgv)) continue;
        const upstreamScript = verifierPipelineOutputScript(group, stageIndex, variables);
        if (upstreamScript === null) return "uninspectable shell script from pipeline";
        if (upstreamScript.trim() === "") continue;
        const label = verifierContinueInspection(
          { kind: "script", script: upstreamScript },
          depth,
          [],
          splitArgv,
          new Map(variables),
        );
        if (label !== null) return label;
      }
    }
  }
  return null;
}

/**
 * #385: verifier never-edit backstop for shell. The `edit` tool is denied
 * by frontmatter, but shell runs tests — so blanket shell denial would
 * break verification. Instead deny only obvious in-place mutations in the
 * command resources (the live §9 B1 shape carries the command string):
 * redirection (`>`, `>>`, `>|` clobber, `<>`, `&>`, `>&` with fd
 * duplication/close forms `N>&M`/`>&-` still allowed) or `tee` into
 * worktree files (outside normalized /tmp, /var/tmp, /dev/null; `..`
 * traversal resolves before the check), `sed -i`/`perl -i*` and GNU
 * `--in-place[=SUFFIX]`, formatter `--write`/`--fix` on formatter
 * commands (including runner wrappers), `gofmt -w`, `clang-format -i`.
 * Parsing is quote/escape-aware into simple shell command segments so
 * quoted data operands (`grep -n "gofmt -w "`, `bun test -t "sed -i"`)
 * stay allowed; wrapper prefixes (`env`, `command`, `exec`, `nohup`,
 * `time`, package runners) and nested shell `-c`/`eval` scripts are
 * inspected with a small depth cap (#781/#792). NOT airtight by design
 * (e.g. `cp`, interpreter writes) — the prompt pairs this with a
 * before/after `git status` check.
 * Returns a short pattern label, or null when no mutation is visible.
 */
function verifierShellMutation(event: unknown): string | null {
  // #664: fail closed on uninspectable resources — a revoked proxy
  // (`Array.isArray` throws), a throwing `resources` getter, a throwing
  // array iterator/element getter, or a present-but-non-string/non-array
  // value means the shell command cannot be inspected for in-place
  // mutations, so deny rather than silently allow. Absent (`undefined`)
  // resources keep the historical allow (nothing declared to inspect).
  let resources: unknown;
  try {
    resources = (event as Record<string, unknown>)["resources"];
  } catch {
    return "unreadable shell resources";
  }
  const parts: string[] = [];
  let splitArgv = false;
  try {
    if (Array.isArray(resources)) {
      for (const r of resources) {
        // #820: a non-string element means the shell command cannot be
        // fully inspected (matching the scalar non-string fail-closed path).
        if (typeof r !== "string") return "unreadable shell resources";
        parts.push(r);
      }
      // #913: a 1-element array retains intact shell quoting just like a
      // single string; only multi-element argv arrays lose quoting.
      splitArgv = parts.length > 1;
    } else if (typeof resources === "string") {
      parts.push(resources);
    } else if (resources !== undefined) {
      return "unreadable shell resources";
    }
  } catch {
    return "unreadable shell resources";
  }
  const joined = parts.join(" ");
  if (joined.trim() !== "") {
    const mutation = verifierAnalyzeShellScript(joined, 0, splitArgv);
    if (mutation !== null) return mutation;
  }
  if (splitArgv) {
    const quotedArgv = parts.map(verifierQuoteShellField).join(" ");
    const mutation = verifierAnalyzeShellScript(quotedArgv, 0, true);
    if (mutation !== null) return mutation;
  }
  for (const part of parts) {
    if (part.trim() === "") continue;
    const mutation = verifierAnalyzeShellScript(part, 0, splitArgv);
    if (mutation !== null) return mutation;
  }
  return null;
}

/**
 * Fail-closed host-depth verdict for spawn hooks (#551/#557/#558): loads
 * persisted provenance + config-gated budget for the host project dir.
 * Read/config failures deny spawn loudly (loudSignal warn + returned
 * denial reason) instead of silently loosening. Returns null to allow.
 */
function hookSpawnDepthDenial(
  setupState: PluginSetupState,
  hostCtx: unknown,
  sessionID: string | null,
  suffix: string,
): string | null {
  const projectDir = resolveCwd(hostCtx);
  let persistedDepth = 0;
  try {
    const depths = loadWorkflowSessionDepths(projectDir);
    persistedDepth = sessionID === null ? 0 : (depths[sessionID] ?? 0);
  } catch (error) {
    const reason = `subagent spawn denied: workflow depth registry unreadable for project (${detailText(error)}) ${suffix}`;
    loudSignal(hostCtx, "warn", `[teamwork] WARN: ${reason}`);
    return reason;
  }
  let budget: number;
  try {
    budget = resolveSubagentDepthBudget(projectDir);
  } catch (error) {
    const reason = `subagent spawn denied: host subagent_depth config unreadable (${detailText(error)}) ${suffix}`;
    loudSignal(hostCtx, "warn", `[teamwork] WARN: ${reason}`);
    return reason;
  }
  const depth = Math.max(spawnDepthOfSession(setupState, sessionID), persistedDepth, inheritedWorkflowDepth());
  if (depth >= budget) {
    return `subagent spawn denied: session ${boundedEcho(sessionID ?? "<unknown>")} at workflow depth ${depth} reached host subagent_depth budget (${budget}) ${suffix}`;
  }
  return null;
}

/**
 * #821/#957: `safeGet` deliberately converts throwing host getters to undefined
 * so handlers never throw into the host (#150/#163), but that made unreadable
 * security-relevant event fields indistinguishable from absent properties on
 * permission decisions. Read every decision field strictly ONCE inside the
 * handler try and build a plain-data snapshot that the decision helpers
 * consume; a throwing getter reaches the #664 fail-closed catch (loud WARN +
 * deny), and a stateful getter that returns a value during an earlier probe
 * cannot later throw into `safeGet` and masquerade as an absent field. Absent
 * properties still snapshot as undefined.
 */
function snapshotHookEventFields(event: Record<string, unknown>): Record<string, unknown> {
  const snapshotAgentRecord = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const name = value["name"];
    const id = value["id"];
    const agent = value["agent"];
    return { name, id, agent };
  };
  const snapshotToolRecord = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const name = value["name"];
    const id = value["id"];
    return { name, id };
  };
  const snapshotSessionRecord = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const id = value["id"];
    const sessionID = value["sessionID"];
    return { id, sessionID };
  };
  const agentRaw = event["agent"];
  const agentNameRaw = event["agentName"];
  const actionRaw = event["action"];
  const toolRaw = event["tool"];
  const nameRaw = event["name"];
  const sessionIDRaw = event["sessionID"];
  const sessionRaw = event["session"];
  const infoRaw = event["info"];
  const snapshot: Record<string, unknown> = {
    agent: snapshotAgentRecord(agentRaw),
    agentName: snapshotAgentRecord(agentNameRaw),
    action: actionRaw,
    tool: snapshotToolRecord(toolRaw),
    name: nameRaw,
    sessionID: sessionIDRaw,
    session: snapshotSessionRecord(sessionRaw),
  };
  if (isRecord(infoRaw)) {
    const infoAgentRaw = infoRaw["agent"];
    const infoNameRaw = infoRaw["name"];
    const infoToolRaw = infoRaw["tool"];
    const infoIdRaw = infoRaw["id"];
    const infoSessionIDRaw = infoRaw["sessionID"];
    const infoSessionRaw = infoRaw["session"];
    snapshot["info"] = {
      agent: snapshotAgentRecord(infoAgentRaw),
      name: infoNameRaw,
      tool: snapshotToolRecord(infoToolRaw),
      id: infoIdRaw,
      sessionID: infoSessionIDRaw,
      session: snapshotSessionRecord(infoSessionRaw),
    };
  } else {
    snapshot["info"] = infoRaw;
  }
  return snapshot;
}

function permissionEvaluateHandler(
  notes: string[],
  setupState: PluginSetupState,
  hostCtx?: unknown,
  isCleanupCalled: () => boolean = () => false,
): HookHandler {
  return (event) => {
    // #1314: a stale handler invoked after unload is inert — no event
    // mutation, no notes growth, no WARN (mirrors #907/#819).
    if (isCleanupCalled()) return;
    let eventFieldsUnreadable = false;
    let eventSnapshot: Record<string, unknown> | undefined;
    try {
      try {
        if (!isRecord(event)) return;
        eventSnapshot = snapshotHookEventFields(event);
      } catch (error) {
        eventFieldsUnreadable = true;
        throw error;
      }
      const source = eventSnapshot;
      const agent = agentOf(source);
      const display = boundedEcho(agent === "" ? (agentNameCandidates(source)[0] ?? "<unknown>") : agent);
      const action = asString(safeGet(source, "action"));
      const tool = toolNameOf(source);
      // Deny-direction extraction (#169): object-shaped agents and
      // bash/shell.execute/tool-field shell variants must not slip past.
      const readOnly = agentTokensForDeny(source).some((token) => READ_ONLY_SHELL_AGENTS.has(token));
      if (readOnly && (valueHintsShell(action) || valueHintsShell(tool))) {
        markDenied(event, notes, `permission shell denied for read-only agent ${display}`, hostCtx, "permission.evaluate");
      }
      // #385: verifier shell stays available for tests, but obvious
      // in-place mutations are denied here (permission.evaluate deny is
      // the split-proven enforced surface, GT §9).
      const isVerifier = agentTokensForDeny(source).includes("verifier");
      if (isVerifier && (valueHintsShell(action) || valueHintsShell(tool))) {
        // #664 resources keep their own fail-closed read on the original event;
        // non-shell decisions must not touch (or reject) hostile resources.
        const mutation = verifierShellMutation(event);
        if (mutation !== null) {
          markDenied(event, notes, `permission shell denied for verifier (${mutation})`, hostCtx, "permission.evaluate");
        }
      }
      // Spawn denial (#243): swarm subagent-role agents must not spawn.
      // Primary/default/coordinator sessions keep the host spawn contract.
      const spawnAction = isSpawnTool(action) || isSpawnTool(tool);
      if (spawnAction && isSwarmSubagentRoleAgent(source)) {
        markDenied(event, notes, `subagent spawn denied for swarm subagent role agent ${display}`, hostCtx, "permission.evaluate");
      } else if (spawnAction) {
        // #243-residual (3D1): a session this process bound to a member
        // must not spawn regardless of its agent name (e.g. `general`).
        // Missing sessionID in the event falls through to the role rule.
        const boundSessionID = eventSessionID(source);
        // #551: plugin-accounted workflow depth is parentless on the host,
        // so host subagent/task spawn hooks must consult the depth map —
        // at the host subagent_depth budget any agent identity is denied.
        if (boundSessionID !== null && hookSessionIsBoundMember(setupState, hostCtx, boundSessionID)) {
          markDenied(
            event,
            notes,
            `subagent spawn denied for bound member session ${boundedEcho(boundSessionID)} (agent ${display})`,
            hostCtx,
            "permission.evaluate",
          );
        } else {
          const depthDenied = hookSpawnDepthDenial(
            setupState,
            hostCtx,
            boundSessionID,
            `(agent ${display})`,
          );
          if (depthDenied !== null) {
            markDenied(event, notes, depthDenied, hostCtx, "permission.evaluate");
          }
        }
      }
    } catch (error) {
      if (isCleanupCalled()) return;
      const detail = errorMessage(error);
      notes.push(`permission.evaluate handler failed (${detail})`);
      // #664: fail closed on the deny-decision path instead of notes-only
      // allow. Re-classify with the safe helpers: a shell evaluation for a
      // read-only/verifier agent (or with no readable agent identity), and
      // any spawn evaluation, were being decided for denial — markDenied.
      // Genuinely allowed evaluations keep their allow, but the failure is
      // always loud, never notes-only.
      let denyCandidate = eventFieldsUnreadable;
      try {
        const candidate = eventSnapshot ?? event;
        const tokens = agentTokensForDeny(candidate);
        const shellHint =
          valueHintsShell(asString(safeGet(candidate, "action"))) || valueHintsShell(toolNameOf(candidate));
        const gatedShellAgent =
          tokens.length === 0 ||
          tokens.some((token) => READ_ONLY_SHELL_AGENTS.has(token) || token === "verifier");
        denyCandidate =
          denyCandidate ||
          (shellHint && gatedShellAgent) ||
          isSpawnTool(asString(safeGet(candidate, "action"))) ||
          isSpawnTool(toolNameOf(candidate));
      } catch {
        denyCandidate = eventFieldsUnreadable;
      }
      if (denyCandidate) {
        markDenied(
          event,
          notes,
          `permission evaluation denied fail-closed after handler failure (${detail})`,
          hostCtx,
          "permission.evaluate",
        );
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: permission.evaluate handler failed (${detail}): denying fail-closed (#664)`,
        );
      } else {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: permission.evaluate handler failed (${detail}): no deny-gate matched, allowing (#664)`,
        );
      }
    }
  };
}

function toolExecuteBeforeHandler(
  notes: string[],
  setupState: PluginSetupState,
  hostCtx?: unknown,
  isCleanupCalled: () => boolean = () => false,
): HookHandler {
  return (event) => {
    // #1314: a stale handler invoked after unload is inert — no event
    // mutation, no notes growth, no WARN (mirrors #907/#819).
    if (isCleanupCalled()) return;
    let eventFieldsUnreadable = false;
    let eventSnapshot: Record<string, unknown> | undefined;
    try {
      try {
        if (!isRecord(event)) return;
        eventSnapshot = snapshotHookEventFields(event);
      } catch (error) {
        eventFieldsUnreadable = true;
        throw error;
      }
      const source = eventSnapshot;
      const toolName = toolNameOf(source);
      const agent = agentOf(source);
      const display = boundedEcho(agent === "" ? "<unknown>" : agent);
      // #238/#384: narrator is files-only (GT §4.1) — deny board_post and
      // board_wait in the hook as well as in the tool bodies, because
      // custom-tool actions may not be permission-checked by the host.
      // Narrator lifecycle is one-shot-per-dispatch with coordinator-driven
      // refresh (#384); the mentionsOnly:false any-post park (#321) is the
      // dormant monitor's revival mechanism, not the narrator's. All other
      // agents keep their existing rules (no general role table here).
      if (isBoardPostTool(toolName) && eventIsNarrator(source)) {
        markDenied(event, notes, `board_post denied for narrator (agent: ${display})`, hostCtx, "tool.execute.before");
      }
      if (isBoardWaitTool(toolName) && eventIsNarrator(source)) {
        markDenied(event, notes, `board_wait denied for narrator (agent: ${display})`, hostCtx, "tool.execute.before");
      }
      if (isViewWriteTool(toolName) && !isViewWriteAgent(agent)) {
        markDenied(
          event,
          notes,
          `view_write requires narrator/coordinator (agent: ${display})`,
          hostCtx,
          "tool.execute.before",
        );
      }
      if (isPlanWriteTool(toolName) && !isPlanWriteAgent(agent)) {
        markDenied(event, notes, `plan_write requires coordinator (agent: ${display})`, hostCtx, "tool.execute.before");
      }
      // Swarm subagent-role agents must not spawn subagents (#243).
      if (isSpawnTool(toolName) && isSwarmSubagentRoleAgent(source)) {
        markDenied(
          event,
          notes,
          `subagent spawn denied for swarm subagent role agent ${display} (tool ${boundedEcho(toolName)})`,
          hostCtx,
          "tool.execute.before",
        );
      } else if (isSpawnTool(toolName)) {
        // #243-residual (3D1): bound member sessions never spawn, any agent.
        const boundSessionID = eventSessionID(source);
        // #551: workflow-created sessions are parentless host roots; the
        // plugin depth map enforces the host subagent_depth budget here too.
        if (boundSessionID !== null && hookSessionIsBoundMember(setupState, hostCtx, boundSessionID)) {
          markDenied(
            event,
            notes,
            `subagent spawn denied for bound member session ${boundedEcho(boundSessionID)} (tool ${boundedEcho(toolName)})`,
            hostCtx,
            "tool.execute.before",
          );
        } else {
          const depthDenied = hookSpawnDepthDenial(
            setupState,
            hostCtx,
            boundSessionID,
            `(tool ${boundedEcho(toolName)})`,
          );
          if (depthDenied !== null) {
            markDenied(event, notes, depthDenied, hostCtx, "tool.execute.before");
          }
        }
      }
    } catch (error) {
      if (isCleanupCalled()) return;
      const detail = errorMessage(error);
      notes.push(`tool.execute.before handler failed (${detail})`);
      // #664: same fail-closed rule as permission.evaluate — re-classify
      // with the safe helpers and deny evaluations this handler was
      // deciding for denial (narrator board ops, view/plan write gates,
      // spawn); other evaluations keep their allow, always loudly.
      let denyCandidate = eventFieldsUnreadable;
      try {
        const candidate = eventSnapshot ?? event;
        const candidateTool = toolNameOf(candidate);
        const candidateAgent = agentOf(candidate);
        denyCandidate =
          denyCandidate ||
          ((isBoardPostTool(candidateTool) || isBoardWaitTool(candidateTool)) &&
            eventIsNarrator(candidate)) ||
          (isViewWriteTool(candidateTool) && !isViewWriteAgent(candidateAgent)) ||
          (isPlanWriteTool(candidateTool) && !isPlanWriteAgent(candidateAgent)) ||
          isSpawnTool(candidateTool);
      } catch {
        denyCandidate = eventFieldsUnreadable;
      }
      if (denyCandidate) {
        markDenied(
          event,
          notes,
          `tool execution denied fail-closed after handler failure (${detail})`,
          hostCtx,
          "tool.execute.before",
        );
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: tool.execute.before handler failed (${detail}): denying fail-closed (#664)`,
        );
      } else {
        loudSignal(
          hostCtx,
          "warn",
          `[teamwork] WARN: tool.execute.before handler failed (${detail}): no deny-gate matched, allowing (#664)`,
        );
      }
    }
  };
}

/**
 * Register hooks at the guarded registrar shapes the host may expose,
 * under canonical SHORT names (`"evaluate"`, `"execute.before"` — probed
 * live on v2.6.6, #196). The long names behave DIFFERENTLY there (#288):
 * `"tool.execute.before"` throws (registry lookup misses → TypeError),
 * while `"permission.evaluate"` is silently dead (no name validation —
 * it registers under a key that never fires), so neither long name may
 * ever be used for registration. First successful shape wins per
 * handler (#292): later alias shapes for an already-registered handler
 * are skipped, while a throwing first shape falls through to the next.
 * Every host property read goes through `safeGet`, and each attempt is
 * isolated: a throwing/missing registrar only records a note and never
 * breaks `setup` (never-throw invariant, #149/#150/#163/#199).
 * #819: resolved `{dispose}` registrations are retained and invoked once on
 * cleanup (or immediately if they settle after cleanup), and late async
 * settlement never logs success, mutates notes, or advances fallbacks.
 */
function registerHooks(
  ctx: unknown,
  notes: string[],
  lifecycle: {
    cleanupCalled: () => boolean;
    retainDispose: (label: string, dispose: () => unknown) => void;
  },
  setupState: PluginSetupState = createSetupState(),
): Record<string, HookHandler> {
  const permissionEvaluate = permissionEvaluateHandler(notes, setupState, ctx, lifecycle.cleanupCalled);
  const toolExecuteBefore = toolExecuteBeforeHandler(notes, setupState, ctx, lifecycle.cleanupCalled);
  const attempts: Array<{ label: string; kind: "permission" | "tool"; run: () => unknown }> = [];

  const permissionObj = safeGet(ctx, "permission");
  const permissionHook = safeGet(permissionObj, "hook");
  if (typeof permissionHook === "function") {
    attempts.push({
      label: "permission hook (evaluate)",
      kind: "permission",
      run: () =>
        (permissionHook as (name: string, handler: HookHandler) => unknown).call(
          permissionObj,
          "evaluate",
          permissionEvaluate,
        ),
    });
  }

  const toolObj = safeGet(ctx, "tool");
  const toolExecuteObj = safeGet(toolObj, "execute");
  const toolBefore = safeGet(toolExecuteObj, "before");
  if (typeof toolBefore === "function") {
    attempts.push({
      label: "tool.execute.before hook",
      kind: "tool",
      run: () =>
        (toolBefore as (handler: HookHandler) => unknown).call(toolExecuteObj, toolExecuteBefore),
    });
  }

  const toolHook = safeGet(toolObj, "hook");
  if (typeof toolHook === "function") {
    attempts.push({
      label: "tool hook (execute.before)",
      kind: "tool",
      run: () =>
        (toolHook as (name: string, handler: HookHandler) => unknown).call(
          toolObj,
          "execute.before",
          toolExecuteBefore,
        ),
    });
  }

  const genericHook = safeGet(ctx, "hook");
  if (typeof genericHook === "function") {
    attempts.push(
      {
        label: "permission hook (evaluate)",
        kind: "permission",
        run: () =>
          (genericHook as (name: string, handler: HookHandler) => unknown).call(
            ctx,
            "evaluate",
            permissionEvaluate,
          ),
      },
      {
        label: "tool hook (execute.before)",
        kind: "tool",
        run: () =>
          (genericHook as (name: string, handler: HookHandler) => unknown).call(
            ctx,
            "execute.before",
            toolExecuteBefore,
          ),
      },
    );
  }

  const recordRegistrationFailure = (label: string, error: unknown): void => {
    const message = errorMessage(error);
    notes.push(`hook registration failed (${label}): ${message}`);
    // Loud, not note-only (#169): a silently hookless plugin must be
    // visible in host logs at setup time, not only at unload.
    loudSignal(ctx, "warn", `[teamwork] WARN: hook registration failed (${label}): ${message}`);
  };
  // #653 (P3): positive-evidence parity with the tools signal (#201) —
  // a silently dead hook name (#288) must not pass load/drift checks
  // green. Emitted on settled success only (the chain below guarantees
  // exactly once per kind per setup: no line while pending, none when
  // every shape for the kind rejected).
  const recordRegistrationSuccess = (label: string): void => {
    notes.push(`registered: ${label}`);
    loudSignal(ctx, "info", `[teamwork] registered hook: ${label}`);
  };
  // #292 first-success-wins per handler: skip later alias shapes once a
  // handler is registered; a throwing shape falls through to the next.
  // #626/#653: on the live v2.6.7 host registrars return Promises — a
  // returned thenable must NOT claim the handler at return time, or an
  // async rejection would suppress every fallback alias. Settlement
  // decides: fulfilment marks registered and stops that kind's chain;
  // rejection records the failure loudly (same note/WARN) and advances
  // the chain to the next shape for that kind. While a shape of a kind
  // is pending no later alias for that kind is attempted (no duplicate
  // registration), and a pending shape of one kind never blocks the
  // other kind. Rejections are always handled, never unhandled, and
  // never recorded as registered.
  let permissionRegistered = false;
  let toolRegistered = false;
  const retainResolvedRegistration = (label: string, registration: unknown): void => {
    // #1313: a throwing `dispose` getter must surface loudly instead of
    // silently reading as "no dispose" and leaking retention. Post-cleanup
    // late settlement stays silent (#819/#977).
    const disposeRead = safeGetStrict(registration, "dispose");
    if (disposeRead.threw) {
      if (!lifecycle.cleanupCalled()) {
        const message = `hook registration (${label}) dispose unavailable: ${errorMessage(disposeRead.error)}`;
        notes.push(message);
        loudSignal(ctx, "warn", `[teamwork] WARN: ${message}`);
      }
      return;
    }
    const dispose = disposeRead.value;
    if (typeof dispose === "function") {
      lifecycle.retainDispose(`hook registration (${label})`, () =>
        (dispose as () => unknown).call(registration),
      );
    }
  };
  const runKindAttempts = (
    kindAttempts: typeof attempts,
    markRegistered: () => void,
    isRegistered: () => boolean,
  ): void => {
    let index = 0;
    function step(): void {
      if (lifecycle.cleanupCalled()) return;
      while (index < kindAttempts.length) {
        if (isRegistered()) return;
        if (lifecycle.cleanupCalled()) return;
        const attempt = kindAttempts[index];
        if (attempt === undefined) return;
        index += 1;
        let result: unknown;
        try {
          result = attempt.run();
        } catch (error) {
          if (lifecycle.cleanupCalled()) return;
          recordRegistrationFailure(attempt.label, error);
          continue;
        }
        // #1313: a throwing `then` getter is a rejecting thenable — route it
        // through the same async settlement path (Promise.resolve rejects,
        // the chain advances, never a false registered claim).
        const thenRead = safeGetStrict(result, "then");
        if (thenRead.threw || typeof thenRead.value === "function") {
          Promise.resolve(result).then(
            (registration: unknown) => {
              // #819: late settlement after cleanup must not signal
              // success or mutate notes; still dispose the stale handle.
              retainResolvedRegistration(attempt.label, registration);
              if (lifecycle.cleanupCalled() || isRegistered()) return;
              markRegistered();
              recordRegistrationSuccess(attempt.label);
            },
            (error: unknown) => {
              if (lifecycle.cleanupCalled()) return;
              recordRegistrationFailure(attempt.label, error);
              step();
            },
          );
          return;
        }
        retainResolvedRegistration(attempt.label, result);
        if (lifecycle.cleanupCalled()) return;
        markRegistered();
        recordRegistrationSuccess(attempt.label);
        return;
      }
    }
    step();
  };
  const permissionAttempts = attempts.filter((attempt) => attempt.kind === "permission");
  const toolAttempts = attempts.filter((attempt) => attempt.kind === "tool");
  runKindAttempts(
    permissionAttempts,
    () => {
      permissionRegistered = true;
    },
    () => permissionRegistered,
  );
  runKindAttempts(
    toolAttempts,
    () => {
      toolRegistered = true;
    },
    () => toolRegistered,
  );
  if (permissionAttempts.length === 0 && toolAttempts.length === 0) {
    notes.push("hook registration degraded: no hook registrar available");
    loudSignal(
      ctx,
      "warn",
      "[teamwork] WARN: hook registration degraded: no hook registrar available on host context (permission/tool hooks not registered)",
    );
  } else {
    // #822: each hook kind is a separate live-enforcement surface; partial
    // registrar absence (only permission.hook or only tool.hook) must warn
    // loudly per missing kind instead of degrading silently.
    if (permissionAttempts.length === 0) {
      notes.push("hook registration degraded: no permission hook registrar available");
      loudSignal(
        ctx,
        "warn",
        "[teamwork] WARN: hook registration degraded: no permission hook registrar available on host context (permission.evaluate not registered)",
      );
    }
    if (toolAttempts.length === 0) {
      notes.push("hook registration degraded: no tool hook registrar available");
      loudSignal(
        ctx,
        "warn",
        "[teamwork] WARN: hook registration degraded: no tool hook registrar available on host context (tool.execute.before not registered)",
      );
    }
  }

  // Test seam only (#289): v2.6.6 never reads this record. SHORT
  // canonical registration names are primary; long descriptive aliases
  // are retained for existing test consumers (never register by them).
  return {
    evaluate: permissionEvaluate,
    "execute.before": toolExecuteBefore,
    "permission.evaluate": permissionEvaluate,
    "tool.execute.before": toolExecuteBefore,
  };
}

/**
 * Never-fired transform watchdog bound (#438/#287): on v2.6.6 the host
 * invokes the transform callback deferred (~60ms after setup returns,
 * GROUND_TRUTH §9), so setup-end cannot honestly claim registration —
 * nor honestly claim degradation — for an accepted-but-unfired callback.
 * The watchdog is the honest later detection point: if the callback has
 * not fired within the bound, emit the degraded WARN (registration may
 * still complete afterwards; the registered line then follows). Default
 * 5000ms is ~80x the probed deferral, prompt within a live session, and
 * short-lived host commands that exit first are still caught by the
 * host-drift positive-evidence grep. `TEAMWORK_TRANSFORM_WATCHDOG_MS`
 * (integer 1..600000) overrides it (operator/test knob, mirroring
 * `TEAMWORK_HOST_TIMEOUT_MS`); invalid values fall back to the default.
 * The cleanup/unload signal in `setup` covers never-fired-before-unload
 * deterministically regardless of the bound.
 */
const TRANSFORM_WATCHDOG_DEFAULT_MS = 5_000;

function transformWatchdogMs(): number {
  const raw = process.env["TEAMWORK_TRANSFORM_WATCHDOG_MS"];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 600_000) return parsed;
  }
  return TRANSFORM_WATCHDOG_DEFAULT_MS;
}

/** Exported for tests only (#294): process-local workflow record count across live setups. Kept off the shipped plugin object, whose shape is exactly `{id, setup}` per the host contract (GROUND_TRUTH §9) — the #404 exported-for-test module precedent (`assertInside` in core). */
export function workflowRecordCountForTest(): number {
  let count = 0;
  for (const state of liveSetupStates) count += state.workflowRecords.size;
  return count;
}

/** #997: true when another live setup owns this workflowId (never the caller's own state). */
function foreignWorkflowRecordExists(ownState: PluginSetupState, workflowId: string): boolean {
  for (const state of liveSetupStates) {
    if (state !== ownState && state.workflowRecords.has(workflowId)) return true;
  }
  return false;
}

/** Exact model-pin equality (#772): id, providerID and variant must all match. */
function sameMemberModelRef(a: MemberModelRef, b: MemberModelRef): boolean {
  const av = Object.hasOwn(a, "variant") ? a.variant : undefined;
  const bv = Object.hasOwn(b, "variant") ? b.variant : undefined;
  return a.id === b.id && a.providerID === b.providerID && av === bv;
}

/** Human-readable model ref for conflict errors (`providerID/id#variant`). */
function memberModelRefLabel(ref: MemberModelRef): string {
  const variant = Object.hasOwn(ref, "variant") ? ref.variant : undefined;
  const variantSuffix = variant !== undefined ? `#${variant}` : "";
  return `${ref.providerID}/${ref.id}${variantSuffix}`;
}

/**
 * #655/#766: standing-role authorship is binding-over-claim. A session bound
 * to a member that does not own the standing role it claims must not post as
 * that role (coordinator exact-name-only; monitor/verifier by role member
 * name or role token) — the binding is the authority, as in
 * assertSpawnAllowed/plan_write. A killed bound caller retains no standing-role
 * authority (#831) and is refused before any first-touch binding side effect.
 * Unbound standing-role sessions stay allowed; posting as a non-standing
 * member (or as oneself) is untouched.
 */
function assertBoardPostStandingRoleBinding(
  setupState: PluginSetupState,
  runDir: string,
  from: string,
  callCtx: unknown,
  projectDir: string,
): void {
  const authorKey = from.trim().replace(/^@+/, "").toLowerCase();
  const authorRole = standingRoleOfAuthor(authorKey);
  if (authorRole === null) return;
  const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, projectDir);
  if (boundCaller === null) return;
  if (boundCaller.state === "killed") {
    throw new InputError(
      `board_post denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no standing-role authority and may not post as ${authorRole}`,
    );
  }
  // #829: standing-role grants come from the TARGET run's binding; the
  // project-wide effective binding above is a veto only.
  const targetBound = targetRunBoundMember(runDir, callCtx);
  if (targetBound === null) {
    throw new InputError(
      `board_post denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is not bound to this run and retains no standing-role authority to post as ${authorRole}; the binding is the authority, only a target-run bound ${authorRole} may post as ${authorRole}`,
    );
  }
  if (!boundMemberOwnsStandingRole(targetBound, authorRole)) {
    throw new InputError(
      `board_post denied: bound member ${targetBound.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not post as ${authorRole}; the binding is the authority, only the ${authorRole} may post as ${authorRole}`,
    );
  }
}

/**
 * #741: binding-over-claim on the coordinator receipt path — a session bound
 * to a non-coordinator member must not gain coordinator authority by
 * claiming `agent:"coordinator"` and reading as `member:"coordinator"`.
 * Throws before the best-effort receipt try/catch so the call returns ERROR
 * and lastReadSeq is untouched. Unbound coordinators, bound coordinator
 * records and ordinary member reads keep their behavior.
 */
function assertCoordinatorReceiptBindingVeto(
  setupState: PluginSetupState,
  runDir: string,
  member: string,
  callCtx: unknown,
  projectDir: string,
): void {
  const memberKey = member.trim().replace(/^@+/, "").toLowerCase();
  if (memberKey !== "coordinator" || !isCoordinatorAgent(callCtx)) return;
  const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, projectDir);
  if (boundCaller !== null && boundCaller.name !== "coordinator") {
    throw new InputError(
      `board_read denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not read as coordinator; the binding is the authority, only the coordinator may read as member "coordinator"`,
    );
  }
}

/**
 * #741: view_write binding-over-claim — a session bound to a non-coordinator,
 * non-narrator member must not write view.json by claiming
 * coordinator/narrator (the binding is the authority, as in
 * plan_write/swarm_title). Unbound callers and bound coordinator/narrator
 * role members keep their write right.
 */
function assertViewWriteBindingVeto(
  setupState: PluginSetupState,
  runDir: string,
  agent: string,
  callCtx: unknown,
  projectDir: string,
): void {
  const boundCaller = effectiveBoundMember(setupState, runDir, callCtx, projectDir);
  if (boundCaller === null) return;
  if (boundCaller.state === "killed") {
    throw new InputError(
      `view_write denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is killed; the binding is the authority — a killed member retains no standing-role authority and may not write view as ${boundedEcho(agent)}`,
    );
  }
  // #829: standing-role grants come from the TARGET run's binding; the
  // project-wide effective binding above is a veto only.
  const targetBound = targetRunBoundMember(runDir, callCtx);
  if (targetBound === null) {
    throw new InputError(
      `view_write denied: bound member ${boundCaller.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) is not bound to this run and must not write view as ${boundedEcho(agent)}; the binding is the authority, only a target-run coordinator or narrator-role member may write view.json`,
    );
  }
  if (targetBound.name === "coordinator" || boundMemberOwnsStandingRole(targetBound, "narrator")) return;
  throw new InputError(
    `view_write denied: bound member ${targetBound.name} (session ${boundedEcho(callSessionID(callCtx) ?? "")}) must not write view as ${boundedEcho(agent)}; the binding is the authority, only the coordinator or a narrator-role member may write view.json`,
  );
}

/** #715: Unicode code point count (matches JSON Schema maxLength "characters"). */
function unicodeCodePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * #690: board_post preflight of the FULL persisted post before first-touch
 * binding or any other side effect — resolve the author's home channel (or
 * explicit channel), enforce #634 existence/archived checks, and enforce
 * core's aggregate mention/channel caps (#623). Reads only; no writes.
 */
function preflightBoardPost(
  runDir: string,
  from: string,
  homeChannel: string | undefined,
  persistedText: string,
  isDone: boolean,
): { authorEntry: ReturnType<typeof registryMemberEntry>; resolvedHomeChannel: string } {
  const authorEntry = registryMemberEntry(runDir, from);
  const resolvedHomeChannel = homeChannel ?? authorEntry.member?.channels[0] ?? "main";
  if (resolvedHomeChannel !== "main") {
    const channelRecord = authorEntry.channels.find((entry) => entry.name === resolvedHomeChannel);
    if (channelRecord === undefined) {
      throw new InputError(`unknown channel: ${resolvedHomeChannel}`);
    }
    if (channelRecord.archived) {
      throw new InputError(`channel is archived: ${resolvedHomeChannel}`);
    }
  }
  assertBoardPostMentionAndChannelCaps(
    persistedText,
    isDone ? { explicitMentions: ["coordinator"] } : {},
  );
  return { authorEntry, resolvedHomeChannel };
}

/**
 * #690/#698: preflight the aggregate mention/channel caps core enforces on
 * append (#623) against the exact persisted post text before any side effect.
 * `explicitMentions` accounts for structured entries like core doneMessage's
 * `["coordinator"]` (unioned with the text mentions).
 */
function assertBoardPostMentionAndChannelCaps(
  text: string,
  options: { explicitMentions?: readonly string[]; prefix?: string } = {},
): void {
  const prefix = options.prefix ?? "";
  const mentionKeys = new Set<string>();
  for (const mention of options.explicitMentions ?? []) {
    const normalized = mention.trim().replace(/^@+/, "").toLowerCase();
    if (normalized !== "") mentionKeys.add(normalized);
  }
  for (const mention of mentionsFromText(text)) mentionKeys.add(mention);
  if (mentionKeys.size > MAX_BOARD_MENTIONS) {
    throw new InputError(
      `${prefix}mentions must contain at most ${MAX_BOARD_MENTIONS} distinct entries`,
    );
  }
  const channelCount = channelsFromText(text).length;
  if (channelCount > MAX_BOARD_CHANNELS) {
    throw new InputError(
      `${prefix}message channels must contain at most ${MAX_BOARD_CHANNELS} distinct entries`,
    );
  }
}

/**
 * #689: swarm_add preflights the exact board post `@name brief` against the
 * same caps core enforces on append (UTF-8 byte cap, distinct mention and
 * channel caps) before any member/workspace/session/binding side effect.
 */
function assertSwarmBriefBoardPostCaps(memberName: string, briefPostText: string): void {
  const briefPostBytes = persistedJsonStringBytes(briefPostText);
  if (briefPostBytes > MAX_BOARD_TEXT_BYTES) {
    throw new InputError(
      `brief for member ${memberName} exceeds the ${MAX_BOARD_TEXT_BYTES}-byte board cap as a board post (got ${briefPostBytes} persisted JSON string bytes incl. the @name prefix)`,
    );
  }
  assertBoardPostMentionAndChannelCaps(briefPostText, {
    prefix: `brief for member ${memberName} as a board post: `,
  });
}

interface ResolvedSwarmAddPlan {
  name: string;
  brief: string;
  existing: MemberRecord | null;
  effectiveModelRef: MemberModelRef | undefined;
  effectiveWorkspaceMode: WorkspaceMode;
  updateModel: boolean;
}

/**
 * #772/#235/#330: resolve every swarm_add member's effective model and
 * workspace BEFORE any member/workspace/session/binding/board side effect.
 * CLI `add --model/--workspace` declarations persist a pin and mode on the
 * unbound member; stored pins/modes are honored when fields are omitted or
 * match, and a conflicting explicit request fails loudly. Effort resolution
 * mirrors the historical caller-model/default fallback for unpinned/new
 * members and bases on the stored pin when one exists.
 */
/**
 * #1137: refuse swarm_add identities the runtime gates make unusable: a
 * standing-role member name (`narrator`/`monitor`/`verifier`/`coordinator`
 * exact or `-N` shard) requires the matching role — otherwise the session's
 * agent cannot author under its own name and monitor-N worker shards are
 * silently excluded from stall detection. A coordinator-role member under a
 * non-reserved name stays creatable (existing spawn-denial coverage relies on
 * it) and board_post wires that bound member to author as itself.
 */
function assertSwarmAddMemberIdentity(memberName: string, role: string): void {
  const standing = standingRoleOfAuthor(memberName);
  if (standing !== null && standing !== role) {
    throw new InputError(
      `swarm_add name ${boundedEcho(memberName)} conflicts with role ${boundedEcho(role)}: standing-role member names require the matching role (${standing})`,
    );
  }
}

interface SwarmAddFallbackState {
  resolved: boolean;
  ref: MemberModelRef | undefined;
  defaultResolved: boolean;
  defaultCache: MemberModelRef | null;
}

interface SwarmAddPlanArgs {
  ctx: unknown;
  runDir: string;
  callCtx: unknown;
  roleOpt: string | undefined;
  modelRef: MemberModelRef | undefined;
  effort: string | undefined;
  workspaceProvided: boolean;
  workspaceMode: WorkspaceMode;
  inheritedModelRef: MemberModelRef | null;
  fallbackState: SwarmAddFallbackState;
}

type SwarmAddPlanInput = { name: string; brief: string };

async function resolveEffortBaseModel(
  args: SwarmAddPlanArgs,
): Promise<MemberModelRef | null> {
  if (args.modelRef !== undefined) return args.modelRef;
  if (args.inheritedModelRef !== null) return args.inheritedModelRef;
  if (!args.fallbackState.defaultResolved) {
    args.fallbackState.defaultCache = await defaultModelRef(args.ctx);
    args.fallbackState.defaultResolved = true;
  }
  return args.fallbackState.defaultCache;
}

async function resolveEffortFallbackModel(
  args: SwarmAddPlanArgs,
): Promise<MemberModelRef> {
  const baseRef = await resolveEffortBaseModel(args);
  if (baseRef === null) {
    throw new InputError(
      "swarm_add effort given without any resolvable model: pass model, or ensure ctx.model.default() resolves a model",
    );
  }
  const effortBase = effortBaseRef(baseRef, args.modelRef !== undefined);
  return applyEffortVariant(args.ctx, effortBase, args.effort as string, "swarm_add");
}

async function resolveSwarmAddFallbackModel(
  args: SwarmAddPlanArgs,
): Promise<MemberModelRef | undefined> {
  if (args.fallbackState.resolved) return args.fallbackState.ref;
  let ref: MemberModelRef | undefined;
  if (args.effort !== undefined) {
    ref = await resolveEffortFallbackModel(args);
  } else if (args.inheritedModelRef !== null) {
    ref = args.inheritedModelRef;
  } else {
    ref = args.modelRef;
  }
  args.fallbackState.ref = ref;
  args.fallbackState.resolved = true;
  return ref;
}

async function resolveBoundDesiredModel(
  args: SwarmAddPlanArgs,
  existing: MemberRecord,
): Promise<MemberModelRef | undefined> {
  if (args.modelRef !== undefined) {
    if (args.effort !== undefined) {
      return applyEffortVariant(args.ctx, effortBaseRef(args.modelRef, true), args.effort, "swarm_add");
    }
    return args.modelRef;
  }
  if (existing.model !== null) {
    if (args.effort !== undefined) {
      return applyEffortVariant(args.ctx, effortBaseRef(existing.model, false), args.effort, "swarm_add");
    }
    return existing.model;
  }
  return resolveSwarmAddFallbackModel(args);
}

async function resolveBoundResumePlan(
  args: SwarmAddPlanArgs,
  plan: SwarmAddPlanInput,
  existing: MemberRecord,
): Promise<ResolvedSwarmAddPlan> {
  if (args.roleOpt !== undefined && args.roleOpt !== existing.role) {
    throw new InputError(
      `swarm_add role conflict for member ${plan.name}: bound member stored role ${existing.role} differs from requested role ${args.roleOpt}; kill and re-add the member to change its role`,
    );
  }
  const requestedModel = args.modelRef !== undefined || args.effort !== undefined;
  let desiredModel: MemberModelRef | undefined;
  if (requestedModel) {
    desiredModel = await resolveBoundDesiredModel(args, existing);
  } else {
    desiredModel = existing.model ?? undefined;
  }
  const updateModel =
    requestedModel &&
    desiredModel !== undefined &&
    (existing.model === null || !sameMemberModelRef(desiredModel, existing.model));
  if (args.workspaceProvided && args.workspaceMode !== existing.workspace.mode) {
    throw new InputError(
      `swarm_add workspace conflict for member ${plan.name}: bound member workspace mode ${existing.workspace.mode} differs from requested mode ${args.workspaceMode}; the binding and stored workspace are authoritative`,
    );
  }
  return {
    name: plan.name,
    brief: plan.brief,
    existing,
    effectiveModelRef: desiredModel,
    effectiveWorkspaceMode: existing.workspace.mode,
    updateModel,
  };
}

async function resolveUnboundModelPlan(
  args: SwarmAddPlanArgs,
  plan: SwarmAddPlanInput,
  existing: MemberRecord | null,
): Promise<{ modelRef: MemberModelRef | undefined; updateModel: boolean }> {
  if (existing !== null && existing.model !== null) {
    if (args.modelRef !== undefined && !sameMemberModelRef(args.modelRef, existing.model)) {
      throw new InputError(
        `swarm_add model conflict for member ${plan.name}: stored model ${memberModelRefLabel(existing.model)} differs from requested model ${memberModelRefLabel(args.modelRef)}; the stored model pin is authoritative`,
      );
    }
    let planModelRef: MemberModelRef;
    if (args.effort !== undefined) {
      planModelRef = await applyEffortVariant(
        args.ctx,
        effortBaseRef(existing.model, true),
        args.effort,
        "swarm_add",
      );
    } else {
      planModelRef = existing.model;
    }
    return {
      modelRef: planModelRef,
      updateModel:
        existing.sessionID === null &&
        !sameMemberModelRef(planModelRef, existing.model),
    };
  }
  const planModelRef = await resolveSwarmAddFallbackModel(args);
  return {
    modelRef: planModelRef,
    updateModel:
      existing !== null &&
      existing.sessionID === null &&
      existing.model === null &&
      planModelRef !== undefined,
  };
}

function resolveUnboundWorkspaceMode(
  args: SwarmAddPlanArgs,
  plan: SwarmAddPlanInput,
  existing: MemberRecord | null,
): WorkspaceMode {
  if (existing === null) return args.workspaceMode;
  if (existing.sessionID !== null) {
    if (args.workspaceProvided && args.workspaceMode !== existing.workspace.mode) {
      throw new InputError(
        `swarm_add workspace conflict for member ${plan.name}: bound member workspace mode ${existing.workspace.mode} differs from requested mode ${args.workspaceMode}; the binding and stored workspace are authoritative`,
      );
    }
    return existing.workspace.mode;
  }
  const storedMode = existing.workspace.mode;
  if (!args.workspaceProvided) return storedMode;
  if (args.workspaceMode === storedMode) return args.workspaceMode;
  if (storedMode === "inherit" && existing.workspace.path === undefined) {
    // Default/placeholder inherit may be overridden explicitly (e.g.
    // retry after a failed share workspace left the record).
    return args.workspaceMode;
  }
  throw new InputError(
    `swarm_add workspace conflict for member ${plan.name}: stored workspace mode ${storedMode}${existing.workspace.path !== undefined ? " (workspace path already recorded)" : ""} differs from requested mode ${args.workspaceMode}; the stored workspace declaration is authoritative`,
  );
}

async function resolveNewOrUnboundPlan(
  args: SwarmAddPlanArgs,
  plan: SwarmAddPlanInput,
  existing: MemberRecord | null,
): Promise<ResolvedSwarmAddPlan> {
  const model = await resolveUnboundModelPlan(args, plan, existing);
  return {
    name: plan.name,
    brief: plan.brief,
    existing,
    effectiveModelRef: model.modelRef,
    effectiveWorkspaceMode: resolveUnboundWorkspaceMode(args, plan, existing),
    updateModel: model.updateModel,
  };
}

async function resolveSwarmAddPlans(input: {
  ctx: unknown;
  runDir: string;
  memberPlans: Array<{ name: string; brief: string }>;
  callCtx: unknown;
  roleOpt: string | undefined;
  modelRef: MemberModelRef | undefined;
  effort: string | undefined;
  workspaceProvided: boolean;
  workspaceMode: WorkspaceMode;
}): Promise<ResolvedSwarmAddPlan[]> {
  // Tier 3E-A effort → variant (#235): resolved and verified BEFORE any
  // member is created (a miss/conflict fails with zero side effects, like
  // the fork preflight). With no explicit model the caller/coordinator
  // model (#330) is the base, then the host default; with neither, effort
  // is an ERROR (never silently dropped). Omitted model inherits the
  // coordinator/caller session's model at add-time (agy parity).
  const args: SwarmAddPlanArgs = {
    ctx: input.ctx,
    runDir: input.runDir,
    callCtx: input.callCtx,
    roleOpt: input.roleOpt,
    modelRef: input.modelRef,
    effort: input.effort,
    workspaceProvided: input.workspaceProvided,
    workspaceMode: input.workspaceMode,
    inheritedModelRef:
      input.modelRef === undefined ? await callerModelRef(input.ctx, input.callCtx) : null,
    fallbackState: {
      resolved: false,
      ref: undefined,
      defaultResolved: false,
      defaultCache: null,
    },
  };
  const resolvedPlans: ResolvedSwarmAddPlan[] = [];
  for (const plan of input.memberPlans) {
    const existing = registryMember(input.runDir, plan.name);
    if (existing !== null && existing.state === "killed") {
      // #1087: killed member names are permanent refusals (tombstones cannot
      // be reused), so fail this preflight before any plan side effect.
      throw new InputError(`member ${plan.name} is killed and its name cannot be reused`);
    }
    const intendedRole = args.roleOpt ?? existing?.role ?? "worker";
    assertSwarmAddMemberIdentity(plan.name, intendedRole);
    if (existing !== null && existing.sessionID !== null) {
      resolvedPlans.push(await resolveBoundResumePlan(args, plan, existing));
      continue;
    }
    resolvedPlans.push(await resolveNewOrUnboundPlan(args, plan, existing));
  }
  return resolvedPlans;
}
function isThenableValue(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  // #1313: a throwing `then` getter is a rejecting thenable — callers route
  // it through Promise.resolve settlement instead of treating it as sync.
  const thenRead = safeGetStrict(value, "then");
  return thenRead.threw || typeof thenRead.value === "function";
}

/** #1177: handle thenable host logger returns so rejections never surface unhandled. */
function guardHostLogResult(result: unknown, boundedMessage: string, failures: string[]): void {
  if (!isThenableValue(result)) return;
  Promise.resolve(result).catch((error: unknown) => {
    try {
      console.warn(`${boundedMessage} [log delivery rejected: ${errorMessage(error)}]`);
    } catch (fallbackError) {
      failures.push(errorMessage(fallbackError));
    }
  });
}

const plugin = {
  id: "opencode-teamwork",
  // No `version` field (#290): the v2.6.6 loader schema accepts only
  // {id,setup}/{id,effect} and reads only id/setup — `plugin list`
  // shows "local" for local installs — so a version export was a dead
  // field the #209 sync test guarded to no host-visible effect.
  setup(ctx: PluginContext): SetupCleanup {
    const notes: string[] = [];
    const hostCtx: unknown = ctx;
    // Tools section (isolated): never throws for any host shape (#149/#199).
    // The transform callback is DEFERRED on v2.6.6 (probed live: setup
    // returns with the callback unfired; the host invokes it ~60ms later,
    // once per registration context), so the degraded/registered signal
    // is emitted when the callback completes. Setup-end signals only an
    // unavailable/throwing transform. An accepted-but-never-fired
    // callback is signalled at the honest later detection points
    // (#438/#287): the bounded watchdog above `plugin` and the
    // cleanup/unload check below — the host-drift smoke's
    // positive-evidence grep (#201) remains the external backstop.
    let toolsFailure: string | undefined;
    // #293: distinct tool names accepted across ALL transform fires of
    // this setup — per-fire counters alone false-degrade on a
    // duplicate-rejecting re-fire while fire #1's tools stand.
    const cumulativeRegistered = new Set<string>();
    // #1311: per-name latest registering transform fire. A late async
    // rejection from an earlier fire must not roll back names a later fire
    // has since re-registered in this setup.
    let transformFireCounter = 0;
    const latestRegisteringFire = new Map<string, number>();
    // CR (PR #1325): names with at least one claim that settled as
    // accepted (sync-accept or thenable resolved non-false). A late
    // rejection rolls back the provisional entry only when no claim
    // for the name ever confirmed — a failed attempt must not erase a
    // successful registration, and a name whose attempts all failed
    // must not stay dispatchable.
    const confirmedRegistered = new Set<string>();
    // Unsettled thenable add attempts per name (all fires of this setup).
    const pendingAddAttempts = new Map<string, number>();
    // #818: this setup's own execute registry for workflow `call_tool`
    // dispatch and host bare-name alias resolution — never shared across
    // setups, and released by this setup's cleanup on unload.
    const toolExecuteRegistry: ToolExecuteRegistry = new Map();
    // #997: per-setup workflow records + binding/monitor/depth caches,
    // isolated exactly like the execute registry above.
    const setupState = createSetupState();
    let transformAccepted = false;
    let transformFired = false;
    // #782: a thenable transform registration that rejects is a settled
    // degraded registration, not an unfired callback — suppress the
    // watchdog/cleanup never-fired signals for it.
    let transformRejected = false;
    let neverFiredWarned = false;
    let neverFiredNoted = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupCalled = false;
    const retainedRegistrationDisposes: Array<() => void> = [];
    const clearWatchdog = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
    };
    const recordToolsFailure = (message: string): void => {
      toolsFailure ??= message;
      notes.push(`tool registration degraded: ${message}`);
    };
    // #653 (P3): the host fires transform 4-6x per setup; repeated success
    // lines are deduplicated per setup (catalog idempotence is unchanged).
    // #293 keeps duplicate-only re-fires on the success path. #782/#824/#825:
    // a new degraded signal on any fire (including a sync throw after a
    // successful callback fire) must still warn loudly, and a recovery after
    // an earlier degraded fire must still announce full registration. The
    // watchdog/cleanup never-fired WARNs are separate direct loudSignal
    // calls, so a late first fire still emits its signal after them.
    let toolSuccessSignalEmitted = false;
    const emittedToolDegradedSignals = new Set<string>();
    const emitToolSignal = (detail: string | undefined, count: number): void => {
      if (detail === undefined && count > 0) {
        if (toolSuccessSignalEmitted) return;
        toolSuccessSignalEmitted = true;
        loudSignal(hostCtx, "info", `[teamwork] registered ${count} tools`);
        return;
      }
      const degradedDetail = detail ?? "no tools registered";
      const degradedKey = `${count}\u0000${degradedDetail}`;
      if (emittedToolDegradedSignals.has(degradedKey)) return;
      emittedToolDegradedSignals.add(degradedKey);
      loudSignal(
        hostCtx,
        "warn",
        `[teamwork] WARN: tool registration degraded: ${degradedDetail} (registered ${count} tools)`,
      );
    };
    const reportRegistrationDisposeFailure = (
      label: string,
      error: unknown,
      silent = false,
    ): void => {
      // #977: a registration that settles after cleanup still gets disposed
      // once, but its failure must not emit post-unload WARN or mutate notes.
      if (silent) return;
      const message = `${label} dispose failed: ${errorMessage(error)}`;
      notes.push(message);
      loudSignal(hostCtx, "warn", `[teamwork] WARN: ${message}`);
    };
    const invokeRegistrationDispose = (
      label: string,
      dispose: () => unknown,
      silent = false,
    ): void => {
      try {
        const result = dispose();
        // #1313: throwing `then` getters route through Promise.resolve too.
        if (isThenableValue(result)) {
          void Promise.resolve(result).catch((error: unknown) => {
            reportRegistrationDisposeFailure(label, error, silent);
          });
        }
      } catch (error) {
        reportRegistrationDisposeFailure(label, error, silent);
      }
    };
    const retainRegistrationDispose = (label: string, dispose: () => unknown): void => {
      let invoked = false;
      const disposeOnce = (silent = false): void => {
        if (invoked) return;
        invoked = true;
        invokeRegistrationDispose(label, dispose, silent);
      };
      if (cleanupCalled) {
        disposeOnce(true);
        return;
      }
      retainedRegistrationDisposes.push(() => disposeOnce());
    };
    const invokeRetainedRegistrationDisposes = (): void => {
      for (const dispose of retainedRegistrationDisposes.splice(0)) dispose();
    };
    const retainTransformRegistrationDispose = (registration: unknown): void => {
      // #1313: a throwing `dispose` getter must surface instead of silently
      // losing retention (silent only for post-cleanup settlement, #977).
      const disposeRead = safeGetStrict(registration, "dispose");
      if (disposeRead.threw) {
        reportRegistrationDisposeFailure("tool registration", disposeRead.error, cleanupCalled);
        return;
      }
      const dispose = disposeRead.value;
      if (typeof dispose === "function") {
        retainRegistrationDispose("tool registration", () =>
          (dispose as () => unknown).call(registration),
        );
      }
    };
    try {
      const toolObj = safeGet(hostCtx, "tool");
      const transform = safeGet(toolObj, "transform");
      if (typeof transform === "function") {
        try {
          const transformResult = (transform as (fn: (editor: ToolEditor) => void) => unknown).call(
            toolObj,
            (editor: ToolEditor) => {
              // #907: ignore deferred transform callbacks after unload so
              // toolExecuteRegistry stays cleared and no post-unload logs fire.
              if (cleanupCalled) return;
              transformFired = true;
              clearWatchdog();
              const fireGeneration = ++transformFireCounter;
              const namesBeforeFire = new Set(cumulativeRegistered);
              // CR (PR #1325): this fire's own `notes` entries, by identity,
              // so duplicate-only cleanup removes only what this fire wrote
              // — never notes other fires appended meanwhile.
              const ownNotes: string[] = [];
              let localFailure: string | undefined;
              let localOtherFailure = false;
              const localAddFailedNames: string[] = [];
              let pendingEditorOps = 0;
              let fireSignalEmitted = false;
              const fail = (message: string): void => {
                localFailure ??= message;
                recordToolsFailure(message);
                ownNotes.push(`tool registration degraded: ${message}`);
              };
              // #1311: this name was re-registered by a later transform fire;
              // this fire's late settlement no longer owns it.
              const isSupersededByLaterFire = (name: string): boolean =>
                (latestRegisteringFire.get(name) ?? 0) > fireGeneration;
              const rollbackRejectedAdd = (toolDef: ToolDefinition): void => {
                // CR (PR #1325): prune the provisional entry only when no
                // claim for the name ever confirmed and none is still
                // pending — a later fire's pending/successful claim stands,
                // and when every attempt has failed the name must go.
                if (confirmedRegistered.has(toolDef.name)) return;
                if ((pendingAddAttempts.get(toolDef.name) ?? 0) > 0) return;
                if ((latestRegisteringFire.get(toolDef.name) ?? 0) > fireGeneration) return;
                latestRegisteringFire.delete(toolDef.name);
                toolExecuteRegistry.delete(toolDef.name);
                cumulativeRegistered.delete(toolDef.name);
              };
              const finishFire = (): void => {
                if (cleanupCalled || fireSignalEmitted || pendingEditorOps > 0) return;
                fireSignalEmitted = true;
                // #293: a re-fire whose ONLY failures are duplicate
                // re-adds of names this setup already registered is not
                // degradation — fire #1's tools stand in the host catalog.
                // Roll back this fire's failure notes and signal the
                // cumulative distinct count instead of a false 0-tool WARN.
                const duplicateOnlyFailure =
                  localFailure !== undefined &&
                  !localOtherFailure &&
                  localAddFailedNames.length > 0 &&
                  localAddFailedNames.every(
                    (name) =>
                      confirmedRegistered.has(name) ||
                      (namesBeforeFire.has(name) && cumulativeRegistered.has(name) && confirmedRegistered.has(name)),
                  );
                if (duplicateOnlyFailure) {
                  // CR (PR #1325): remove only this fire's own failure
                  // notes; other fires' notes/toolsFailure stand.
                  for (const own of ownNotes) {
                    const at = notes.lastIndexOf(own);
                    if (at >= 0) notes.splice(at, 1);
                  }
                  emitToolSignal(undefined, cumulativeRegistered.size);
                } else {
                  emitToolSignal(localFailure, cumulativeRegistered.size);
                }
              };
              const settleEditorOp = (): void => {
                if (pendingEditorOps > 0) pendingEditorOps -= 1;
                finishFire();
              };
              // Per-call isolation: a missing/throwing namespace cannot
              // block adds, and one throwing add cannot block the rest.
              // #295/#598: `add` returns false on rejection so registerTools
              // skips the workflow registry entry for that tool.
              // #1177: thenable host returns settle asynchronously; the fire
              // signal waits for them and a rejected/false add is rolled back.
              const safeEditor: ToolEditor = {
                namespace: (ns) => {
                  const namespaceFn = safeGet(editor, "namespace");
                  if (typeof namespaceFn !== "function") {
                    localOtherFailure = true;
                    fail("editor.namespace unavailable");
                    return;
                  }
                  try {
                    const namespaceResult = (namespaceFn as (ns: { name: string; description: string }) => unknown).call(editor, ns);
                    if (isThenableValue(namespaceResult)) {
                      pendingEditorOps += 1;
                      Promise.resolve(namespaceResult).then(
                        () => {
                          settleEditorOp();
                        },
                        (error: unknown) => {
                          if (!cleanupCalled) {
                            localOtherFailure = true;
                            fail(`editor.namespace failed: ${errorMessage(error)}`);
                          }
                          settleEditorOp();
                        },
                      );
                    }
                  } catch (error) {
                    localOtherFailure = true;
                    fail(`editor.namespace failed: ${errorMessage(error)}`);
                  }
                },
                add: (toolDef) => {
                  const addFn = safeGet(editor, "add");
                  if (typeof addFn !== "function") {
                    localOtherFailure = true;
                    fail("editor.add unavailable");
                    return false;
                  }
                  try {
                    const addResult = (addFn as (tool: ToolDefinition) => unknown).call(editor, toolDef);
                    if (isThenableValue(addResult)) {
                      pendingEditorOps += 1;
                      // #1311: claim ownership for this fire until settlement;
                      // a later fire re-registering the name supersedes us.
                      latestRegisteringFire.set(toolDef.name, fireGeneration);
                      pendingAddAttempts.set(toolDef.name, (pendingAddAttempts.get(toolDef.name) ?? 0) + 1);
                      const settleAttempt = (accepted: boolean): void => {
                        const left = (pendingAddAttempts.get(toolDef.name) ?? 1) - 1;
                        if (left <= 0) pendingAddAttempts.delete(toolDef.name);
                        else pendingAddAttempts.set(toolDef.name, left);
                        if (accepted) confirmedRegistered.add(toolDef.name);
                      };
                      Promise.resolve(addResult).then(
                        (resolved: unknown) => {
                          settleAttempt(resolved !== false);
                          if (resolved === false && !isSupersededByLaterFire(toolDef.name)) {
                            rollbackRejectedAdd(toolDef);
                            if (!cleanupCalled) {
                              localAddFailedNames.push(toolDef.name);
                              fail(`editor.add(${toolDef.name}) failed: host editor rejected the definition (returned false)`);
                            }
                          }
                          settleEditorOp();
                        },
                        (error: unknown) => {
                          settleAttempt(false);
                          // #1311: a name a later fire re-registered stands in
                          // the catalog — this late rejection must neither
                          // prune it nor degrade this setup. When every
                          // claim failed, rollback+degrade still happen.
                          if (!isSupersededByLaterFire(toolDef.name) || !confirmedRegistered.has(toolDef.name)) {
                            rollbackRejectedAdd(toolDef);
                            if (!cleanupCalled) {
                              localAddFailedNames.push(toolDef.name);
                              fail(`editor.add(${toolDef.name}) failed: ${errorMessage(error)}`);
                            }
                          }
                          settleEditorOp();
                        },
                      );
                      // The settled thenable decides acceptance; rollback above
                      // restores the sync-false posture if it rejects/false.
                      return true;
                    }
                    // #598: a host `add` that returns false rejected the
                    // definition — treat it like a throw (loud degraded
                    // warning, workflow registry pruned, other tools keep
                    // registering). undefined/true stay accepted.
                    if (addResult === false) {
                      localAddFailedNames.push(toolDef.name);
                      fail(`editor.add(${toolDef.name}) failed: host editor rejected the definition (returned false)`);
                      return false;
                    }
                    // #1311: sync acceptance claims this name for this fire.
                    latestRegisteringFire.set(toolDef.name, fireGeneration);
                    confirmedRegistered.add(toolDef.name);
                    return true;
                  } catch (error) {
                    localAddFailedNames.push(toolDef.name);
                    fail(`editor.add(${toolDef.name}) failed: ${errorMessage(error)}`);
                    return false;
                  }
                },
              };
              try {
                registerTools(hostCtx, safeEditor, cumulativeRegistered, toolExecuteRegistry, setupState);
              } catch (error) {
                localOtherFailure = true;
                fail(`registerTools failed: ${errorMessage(error)}`);
              }
              finishFire();
            },
          );
          transformAccepted = true;
          if (!transformFired) {
            const watchdogMs = transformWatchdogMs();
            watchdogTimer = setTimeout(() => {
              watchdogTimer = undefined;
              if (transformFired || transformRejected || neverFiredWarned) return;
              neverFiredWarned = true;
              loudSignal(
                hostCtx,
                "warn",
                `[teamwork] WARN: tool registration degraded: tool.transform callback never fired within ${watchdogMs}ms (0 tools registered at watchdog; registration is deferred on v2.6.7, so it may still complete)`,
              );
            }, watchdogMs);
            // The watchdog must never keep a short-lived host process
            // alive solely to deliver bad news.
            const timerObj = watchdogTimer as unknown as { unref?: unknown };
            if (typeof timerObj?.unref === "function") {
              (timerObj.unref as () => unknown).call(timerObj);
            }
          }
          // #782: the v2.6.7 transform registrar returns Promise<Registration>;
          // handle it so an async rejection never becomes an unhandled
          // rejection, degrades loudly, and a resolved dispose is retained.
          // #1313: a throwing `then` getter is a rejecting thenable.
          const transformThenRead = safeGetStrict(transformResult, "then");
          if (transformThenRead.threw || typeof transformThenRead.value === "function") {
            Promise.resolve(transformResult).then(
              (registration: unknown) => {
                retainTransformRegistrationDispose(registration);
              },
              (error: unknown) => {
                // #907: mirror registerHooks (#819) — ignore late async
                // rejection after unload so notes and logs stay clean.
                if (cleanupCalled) return;
                transformRejected = true;
                clearWatchdog();
                const message = `tool.transform failed: ${errorMessage(error)}`;
                recordToolsFailure(message);
                emitToolSignal(message, cumulativeRegistered.size);
                toolSuccessSignalEmitted = true;
              },
            );
          } else {
            // #827: optional synchronous `{ dispose }` registration handles
            // follow the same retained-dispose lifecycle as async ones (#782).
            retainTransformRegistrationDispose(transformResult);
          }
        } catch (error) {
          const message = `tool.transform failed: ${errorMessage(error)}`;
          recordToolsFailure(message);
          emitToolSignal(message, cumulativeRegistered.size);
        }
      } else {
        const message = "tool.transform unavailable; no tools registered";
        recordToolsFailure(message);
        emitToolSignal(message, cumulativeRegistered.size);
      }
    } catch (error) {
      const message = `tool registration failed: ${errorMessage(error)}`;
      recordToolsFailure(message);
      emitToolSignal(message, cumulativeRegistered.size);
    }
    // Hooks section (isolated per attempt inside registerHooks).
    let hooks: Record<string, HookHandler> = {};
    try {
      hooks = registerHooks(
        hostCtx,
        notes,
        {
          cleanupCalled: () => cleanupCalled,
          retainDispose: retainRegistrationDispose,
        },
        setupState,
      );
    } catch (error) {
      notes.push(`hook registration failed: ${errorMessage(error)}`);
      loudSignal(hostCtx, "warn", `[teamwork] WARN: hook registration failed: ${errorMessage(error)}`);
    }
    // #657 P3: retry durable pending session removals queued by direct
    // swarm_add discards before this process loaded. Fire-and-forget
    // (setup is synchronous); failures stay queued and surface loudly.
    void retryPendingSessionRemovals(hostCtx).catch((error: unknown) => {
      loudSignal(
        hostCtx,
        "warn",
        `[teamwork] WARN: pending session removal retry failed: ${detailText(error)}`,
      );
    });
    const cleanup: SetupCleanup = Object.assign(
      (): string[] => {
        cleanupCalled = true;
        clearWatchdog();
        if (transformAccepted && !transformFired && !transformRejected) {
          if (!neverFiredNoted) {
            neverFiredNoted = true;
            recordToolsFailure("tool.transform callback never fired before unload; no tools registered");
          }
          if (!neverFiredWarned) {
            neverFiredWarned = true;
            loudSignal(
              hostCtx,
              "warn",
              "[teamwork] WARN: tool registration degraded: tool.transform callback never fired before unload (0 tools registered)",
            );
          }
        }
        invokeRetainedRegistrationDisposes();
        const cancelledOnUnload = cancelWorkflowsForUnload(setupState);
        liveSetupStates.delete(setupState);
        // #818: release this setup's execute closures on unload; other setups
        // in the same process keep their own isolated registries.
        toolExecuteRegistry.clear();
        latestRegisteringFire.clear();
        confirmedRegistered.clear();
        pendingAddAttempts.clear();
        notes.push("cleanup: plugin unloaded");
        if (cancelledOnUnload > 0) {
          notes.push(`cleanup: cancelled ${cancelledOnUnload} running workflow(s) on unload (#333)`);
        }
        return [...notes];
      },
      { hooks },
    );
    return cleanup;
  },
};

// ---------------------------------------------------------------------------
// Workflow runtime helpers (budget scopes, snapshots, sleep, cancellation).
// Kept below tool registration to preserve the pinned #517 kill guard
// citation at src/plugin/index.ts:8141 while keeping scope-local accounting
// and guards in one cohesive section.
// ---------------------------------------------------------------------------

/** Sibling abort error thrown after another item in the same parallel scope already failed. */
function isParallelSiblingCancelledError(error: unknown): boolean {
  return (
    error instanceof WorkflowError &&
    error.message === "workflow parallel item cancelled after sibling failure"
  );
}

function scopeTokenPayload(scope: BudgetScopeState): Record<string, number> {
  return {
    input_tokens: scope.tokens.input,
    output_tokens: scope.tokens.output,
    reasoning_tokens: scope.tokens.reasoning,
    cache_read_tokens: 0,
    total_tokens: scope.tokens.total,
  };
}

/**
 * #1127: workflow-owned tool calls must abort before mutating state once
 * their owning workflow was cancelled, settled, or a with_budget scope
 * expired while they awaited a host call.
 */
function assertWorkflowToolCallActive(activeWorkflow: WorkflowRecord | undefined): void {
  if (activeWorkflow?.cancelled) {
    throw new WorkflowError("workflow cancelled");
  }
  if (budgetScopeCancelled()) {
    throw new BudgetExceeded(
      "workflow budget exceeded: max_seconds deadline passed in this with_budget scope (scope cancelled)",
    );
  }
  if (activeWorkflow?.settled) {
    throw new WorkflowError("workflow settled");
  }
}

function setWorkflowSnapshot(record: WorkflowRecord, sessionID: string, snapshot: TokenSnapshot): void {
  const chain = workflowChain(record);
  let previous: TokenSnapshot | undefined;
  for (const owner of chain) {
    const existing = owner.snapshots.get(sessionID);
    if (existing !== undefined) {
      previous = existing;
      break;
    }
  }
  for (const owner of chain) owner.snapshots.set(sessionID, snapshot);
  const scopes = activeBudgetScopes();
  if (scopes.length === 0) return;
  // #1125: charge only the delta recorded while the scope is active, so
  // reused/pre-scope session totals and pre-scope snapshots stay outside a
  // nested scope's token cap.
  const delta: TokenSnapshot = {
    input: Math.max(0, snapshot.input - (previous?.input ?? 0)),
    output: Math.max(0, snapshot.output - (previous?.output ?? 0)),
    reasoning: Math.max(0, snapshot.reasoning - (previous?.reasoning ?? 0)),
    total: Math.max(0, snapshot.total - (previous?.total ?? 0)),
  };
  for (const scope of scopes) {
    scope.tokens.input += delta.input;
    scope.tokens.output += delta.output;
    scope.tokens.reasoning += delta.reasoning;
    scope.tokens.total += delta.total;
  }
}

/**
 * Interruptible workflow sleep (#555): listens to the owning record's
 * cancellation waiters and (when inside a budget scope) its deadline
 * cancellation. Normal completion cleans up timer + waiters; cancellation
 * wakes immediately with WorkflowError/BudgetExceeded so the run's finally
 * cleanup removes sessions without waiting out long timers.
 */
function sleepWorkflow(record: WorkflowRecord, ms: number): Promise<void> {
  assertBudgetScopeActive();
  assertNotCancelled(record);
  if (ms <= 0) return Promise.resolve();
  const scope = workflowBudgetScope.getStore();
  const parallelScope = workflowParallelScope.getStore();
  const scopes = activeBudgetScopes();
  let nearestDeadline: { scope: BudgetScopeState; at: number } | undefined;
  const now = Date.now();
  for (const activeScope of scopes) {
    if (activeScope.deadlineMs === undefined) continue;
    if (activeScope.deadlineMs <= now) {
      // #1126: a background child's scope deadline may have arrived while
      // its parent with_budget timer is already gone; wake/block immediately.
      notifyBudgetScopeCancelled(activeScope);
      assertBudgetScopeActive();
    }
    if (nearestDeadline === undefined || activeScope.deadlineMs < nearestDeadline.at) {
      nearestDeadline = { scope: activeScope, at: activeScope.deadlineMs };
    }
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      record.cancelWaiters.delete(onRecordCancel);
      if (scope !== undefined) scope.waiters.delete(onScopeCancel);
      if (parallelScope !== undefined) parallelScope.waiters.delete(onParallelCancel);
    };
    const { finish, isSettled } = makeSettledFinisher(cleanup);
    const { onRecordCancel, onScopeCancel, onParallelCancel } = makeWorkflowCancelHandlers(
      finish,
      reject,
    );
    record.cancelWaiters.add(onRecordCancel);
    if (scope !== undefined) scope.waiters.add(onScopeCancel);
    if (parallelScope !== undefined) parallelScope.waiters.add(onParallelCancel);
    const pendingDeadline = nearestDeadline;
    if (pendingDeadline !== undefined) {
      deadlineTimer = setTimeout(() => {
        deadlineTimer = undefined;
        if (!pendingDeadline.scope.cancelled) notifyBudgetScopeCancelled(pendingDeadline.scope);
        onScopeCancel();
      }, Math.max(0, pendingDeadline.at - Date.now()));
    }
    const deadline = Date.now() + ms;
    const tick = (): void => {
      if (isSettled()) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(resolve);
        return;
      }
      timer = setTimeout(tick, Math.min(remaining, 60_000));
    };
    tick();
  });
}

/** Refresh per-session token snapshots via `session.get` (best-effort per session, cancel-aware #1265). */
async function refreshSnapshots(rt: WorkflowRuntime, record: WorkflowRecord): Promise<void> {
  const getFn = hostFn(rt.hostCtx, "session", "get");
  if (getFn === undefined) return;
  for (const sessionID of [...record.sessions]) {
    assertBudgetScopeActive();
    assertNotCancelled(record);
    try {
      // #1265: race each host get against cancel/settle/budget deadline so
      // cleanup is not held behind a slow or hung session.get and no further
      // gets start after cancellation.
      const raw = await raceWorkflowCancellation(record, () => getFn({ sessionID }));
      if (isRecord(raw) && safeGet(raw, "tokens") !== undefined) {
        setWorkflowSnapshot(record, sessionID, tokenSnapshotOf(safeGet(raw, "tokens")));
      }
    } catch (error) {
      if (record.cancelled || record.settled || budgetScopeCancelled() || parallelScopeCancelled()) {
        throw error;
      }
      record.logs.push(boundedEcho(`tokens snapshot ${sessionID} failed: ${detailText(error)}`));
    }
  }
}

/**
 * Budget checks (§3.4b): "start" enforces max_agents and deadline; "complete"
 * enforces max_tokens, max_agents, and deadline. Every active with_budget scope
 * (including ancestor scopes inherited by nested/background workflows, #725/#1126)
 * enforces its own scope-local counts/snapshots (#1125); a breach throws
 * `BudgetExceeded` after interrupting in-flight sessions.
 */
async function checkBudgets(
  rt: WorkflowRuntime,
  record: WorkflowRecord,
  mode: "start" | "complete",
  options?: { skipAgentCap?: boolean },
): Promise<void> {
  const breaches: string[] = [];
  for (const scope of activeBudgetScopes()) {
    if (scope.deadlineMs !== undefined && Date.now() > scope.deadlineMs) {
      breaches.push("max_seconds deadline exceeded");
    }
    if (scope.maxAgents !== undefined && options?.skipAgentCap !== true) {
      const created = scope.created;
      // Start-mode cap counts live reservations so parallel calls cannot double-pass.
      const counted = mode === "start" ? created + scope.reserved : created;
      if (mode === "start" && counted >= scope.maxAgents) {
        breaches.push(`max_agents=${scope.maxAgents} reached (${created} created)`);
      }
      if (mode === "complete" && created > scope.maxAgents) {
        breaches.push(`max_agents=${scope.maxAgents} exceeded (${created} created)`);
      }
    }
    if (mode === "complete" && scope.maxTokens !== undefined) {
      const used = scope.tokens.total;
      if (used > scope.maxTokens) breaches.push(`max_tokens=${scope.maxTokens} exceeded (used ${used})`);
    }
  }
  if (breaches.length > 0) {
    notifyActiveParallelScopeCancelled();
    await interruptInFlight(rt, record);
    throw new BudgetExceeded(`workflow budget exceeded: ${breaches.join("; ")}`);
  }
}

const BOARD_READ_DEFAULT_LIMIT = 20;
const BOARD_READ_MAX_SEQS = 1024;

/** #1160: agy read_board limit — non-negative safe integer, default 20. */
function optionalBoardReadLimit(input: Record<string, unknown>): number {
  if (!Object.hasOwn(input, "limit") || input["limit"] === undefined) return BOARD_READ_DEFAULT_LIMIT;
  const value = input["limit"];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InputError(`limit must be a non-negative safe integer: ${boundedEcho(value)}`);
  }
  return value;
}

/** #1160: agy read_board seqs — exact sequence pulls (bounded array). */
function optionalBoardReadSeqs(input: Record<string, unknown>): number[] | undefined {
  if (!Object.hasOwn(input, "seqs") || input["seqs"] === undefined) return undefined;
  const value = input["seqs"];
  if (!Array.isArray(value)) throw new InputError("seqs must be an array of sequence numbers");
  if (value.length > BOARD_READ_MAX_SEQS) {
    throw new InputError(`seqs must contain at most ${BOARD_READ_MAX_SEQS} entries (got ${value.length})`);
  }
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 0) {
      throw new InputError(`seqs entries must be non-negative safe integers: ${boundedEcho(entry)}`);
    }
    out.push(entry);
  }
  return out;
}

function optionalBooleanField(input: Record<string, unknown>, field: string): boolean | undefined {
  if (!Object.hasOwn(input, field) || input[field] === undefined) return undefined;
  const value = input[field];
  if (typeof value !== "boolean") throw new InputError(`${field} must be a boolean: ${boundedEcho(value)}`);
  return value;
}

function boardReadRoster(runDir: string): Array<Record<string, unknown>> {
  return listMembers(runDir).map((member) => ({
    name: member.name,
    role: member.role,
    state: member.state,
    parkedSinceSeq: member.parkedSinceSeq,
    lastPostSeq: member.lastPostSeq,
    lastReadSeq: member.lastReadSeq,
    lastPostTime: member.lastPostSeq === null ? null : member.updatedAt,
    session: member.sessionID === null ? "unbound" : "bound",
  }));
}


interface FirstTouchBindingPlan {
  member: MemberRecord | null;
  killed: boolean;
  action: "none" | "bind" | "refresh" | "register";
  sessionID: string | null;
  agent: string | undefined;
}

/**
 * #1270: side-effect-free first-touch binding preflight for board_post so a
 * failed board append (corrupt/missing board, read-only file, lock/IO
 * failure) never leaves a persisted member binding. Mirrors the exact
 * refusal rules of applyFirstTouchBinding/bindMemberSession.
 */
function planFirstTouchBinding(
  runDir: string,
  memberRaw: string,
  callCtx: unknown,
  killedPolicy: "error" | "outcome",
  projectDir: string,
): FirstTouchBindingPlan {
  const member = registryMember(runDir, memberRaw);
  if (member === null) {
    return { member: null, killed: false, action: "none", sessionID: null, agent: undefined };
  }
  if (member.state === "killed") {
    if (killedPolicy === "error") {
      throw new InputError(`member ${boundedEcho(member.name)} is killed`);
    }
    return { member, killed: true, action: "none", sessionID: null, agent: undefined };
  }
  if (member.name === "coordinator") {
    return { member, killed: false, action: "none", sessionID: null, agent: undefined };
  }
  const sessionID = callSessionID(callCtx);
  if (sessionID === null) {
    return { member, killed: false, action: "none", sessionID: null, agent: undefined };
  }
  if (member.sessionID === null) {
    const registry = loadMembers(runDir);
    const takenInRun = registry.members.some(
      (other) =>
        other.name !== member.name &&
        other.sessionID !== null &&
        other.sessionID.trim() === sessionID,
    );
    if (takenInRun || boundMemberInAnyRun(projectDir, sessionID) !== null) {
      throw new InputError(`session ${boundedEcho(sessionID)} is already bound to another member`);
    }
    return {
      member,
      killed: false,
      action: "bind",
      sessionID,
      agent: callAgentName(callCtx),
    };
  }
  if (!sameSessionID(member.sessionID, sessionID)) {
    throw new InputError(
      `member ${member.name} is bound to a different session; revive the bound session or kill/re-add via coordinator (Tier 3D1)`,
    );
  }
  if (member.agent === null) {
    const agent = callAgentName(callCtx);
    if (agent !== undefined) {
      return { member, killed: false, action: "refresh", sessionID, agent };
    }
  }
  return { member, killed: false, action: "register", sessionID, agent: undefined };
}

/** Commit a planned first-touch binding AFTER the board append succeeds (#1270). */
function commitFirstTouchBindingPlan(
  setupState: PluginSetupState,
  runDir: string,
  plan: FirstTouchBindingPlan,
): MemberRecord | null {
  if (plan.member === null || plan.killed) return plan.member;
  if (plan.action === "bind" || plan.action === "refresh") {
    const sessionID = plan.sessionID ?? "";
    const bound = bindMemberSession(runDir, plan.member.name, sessionID, plan.agent);
    registerBoundSessionID(setupState, bound.sessionID, bound.name);
    return bound;
  }
  if (plan.action === "register" && plan.sessionID !== null) {
    registerBoundSessionID(setupState, plan.sessionID, plan.member.name);
  }
  return plan.member;
}


/**
 * #1136: agy's `model` selector is a string naming a model listed by the
 * live models action (or its display name); the repo additionally accepts
 * the structured `{id,providerID,variant?}` ref. Resolve a selector string
 * against the live ctx.model.list() roster; ambiguity/absence fail loudly.
 */
async function resolveModelSelector(
  ctx: unknown,
  raw: string,
  field: string,
): Promise<MemberModelRef> {
  const selector = raw.trim();
  if (selector === "") throw new InputError(`${field} must be a non-empty model name`);
  if (hasControlChars(selector)) {
    throw new InputError(`${field} must not contain control characters: ${boundedEcho(raw)}`);
  }
  if (persistedJsonStringBytes(selector) > MAX_REGISTRY_STRING_BYTES) {
    throw new InputError(
      `${field} must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes)`,
    );
  }
  const listFn = hostFn(ctx, "model", "list");
  if (listFn === undefined) {
    throw new InputError(
      `${field} selector "${boundedEcho(selector)}" cannot be resolved: host model API unavailable (ctx.model.list is not a function)`,
    );
  }
  let rawList: unknown;
  try {
    rawList = await listFn(undefined);
  } catch (error) {
    throw new InputError(
      `${field} selector "${boundedEcho(selector)}" cannot be resolved: ctx.model.list failed: ${detailText(error)}`,
    );
  }
  const entries = modelListEntries(rawList);
  if (entries.length === 0) {
    throw new InputError(
      `${field} selector "${boundedEcho(selector)}" cannot be resolved: ctx.model.list returned no model records`,
    );
  }
  interface SelectorMatch {
    id: string;
    providerID: string;
  }
  const matches: SelectorMatch[] = [];
  const ciMatches: SelectorMatch[] = [];
  const seen = new Set<string>();
  const selectorLower = selector.toLowerCase();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const providerRaw = safeGet(entry, "providerID");
    const idRaw = safeGet(entry, "id") ?? safeGet(entry, "modelID");
    if (typeof providerRaw !== "string" || providerRaw.trim() === "") continue;
    if (typeof idRaw !== "string" || idRaw.trim() === "") continue;
    const providerID = providerRaw.trim();
    const id = idRaw.trim();
    const key = `${providerID}\u0000${id}`;
    if (seen.has(key)) continue;
    const candidates: string[] = [id, `${providerID}/${id}`];
    for (const nameKey of ["name", "displayName", "display_name", "label"]) {
      const value = safeGet(entry, nameKey);
      if (typeof value === "string" && value.trim() !== "") candidates.push(value.trim());
    }
    let exact = false;
    let ci = false;
    for (const candidate of candidates) {
      if (candidate === selector) exact = true;
      else if (candidate.toLowerCase() === selectorLower) ci = true;
    }
    if (exact) {
      seen.add(key);
      matches.push({ id, providerID });
    } else if (ci) {
      seen.add(key);
      if (!ciMatches.some((entry) => entry.id === id && entry.providerID === providerID)) {
        ciMatches.push({ id, providerID });
      }
    }
  }
  const chosen = matches.length > 0 ? matches : ciMatches;
  if (chosen.length === 0) {
    throw new InputError(
      `${field} selector "${boundedEcho(selector)}" is not a model listed by ctx.model.list`,
    );
  }
  if (chosen.length > 1) {
    throw new InputError(
      `${field} selector "${boundedEcho(selector)}" is ambiguous across ${chosen.length} listed models`,
    );
  }
  const match = chosen[0] as SelectorMatch;
  return validateModelRef({ id: match.id, providerID: match.providerID }, field);
}

async function resolveModelInput(
  ctx: unknown,
  value: unknown,
  field = "model",
): Promise<MemberModelRef> {
  if (typeof value === "string") return await resolveModelSelector(ctx, value, field);
  return validateModelRef(value, field);
}

async function optionalModelInput(
  ctx: unknown,
  input: Record<string, unknown>,
): Promise<MemberModelRef | undefined> {
  if (!Object.hasOwn(input, "model") || input["model"] === undefined) return undefined;
  return await resolveModelInput(ctx, input["model"]);
}



/** Model ref validation shared by `swarm_add`/`swarm_model` (core `parseModelRef` mirror). */
function validateModelRef(value: unknown, field = "model"): MemberModelRef {
  if (!isRecord(value)) throw new InputError(`${field} must be an object with id and providerID`);
  // #842: nested typed objects enforce the same plain-prototype boundary as
  // top-level tool inputs (#699).
  if (!isPlainObjectPrototype(value)) throw new InputError(`${field} must be a plain object`);
  assertAllowedKeys(value, ["id", "providerID", "variant"]);
  // #412: id/providerID/variant render into single-line swarm_status
  // output and flow to host session.create — CR/LF/control chars refused.
  // #621/#839: mirror core requireRegistryString's persisted JSON string
  // byte cap (#410/#752) so an oversized escaped ref fails before host calls.
  const cleanField = (name: string): string => {
    const text = requireNonEmptyString(value, name);
    if (hasControlChars(text)) {
      throw new InputError(`${field}.${name} must not contain control characters: ${boundedEcho(text)}`);
    }
    const bytes = persistedJsonStringBytes(text);
    if (bytes > MAX_REGISTRY_STRING_BYTES) {
      throw new InputError(
        `${field}.${name} must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got ${bytes})`,
      );
    }
    return text;
  };
  const id = cleanField("id");
  const providerID = cleanField("providerID");
  const out: MemberModelRef = { id, providerID };
  if (Object.hasOwn(value, "variant") && value["variant"] !== undefined) out.variant = cleanField("variant");
  return out;
}

/** Workspace mode: `"inherit"|"share"|"branch"` string or `{mode}` object; default inherit. */
function parseWorkspaceMode(value: unknown): WorkspaceMode {
  if (value === undefined) return "inherit";
  let rawMode: unknown;
  if (typeof value === "string") {
    rawMode = value;
  } else if (isRecord(value)) {
    // #842: a custom prototype could expose an inherited mode past
    // assertAllowedKeys (own-key check); read `mode` own-key only.
    if (!isPlainObjectPrototype(value)) throw new InputError("workspace must be a plain object");
    assertAllowedKeys(value, ["mode"]);
    rawMode = Object.hasOwn(value, "mode") ? value["mode"] : undefined;
  } else {
    // null/number/boolean/array are input errors, never a silent default.
    throw new InputError(`workspace must be a mode string or a {mode} object: ${boundedEcho(value)}`);
  }
  if (rawMode === undefined) return "inherit";
  if (rawMode === "inherit" || rawMode === "share" || rawMode === "branch") return rawMode;
  throw new InputError(`workspace mode must be inherit, share, or branch: ${boundedEcho(rawMode)}`);
}

function optionalChannels(input: Record<string, unknown>): string[] | undefined {
  const value = Object.hasOwn(input, "channels") ? input["channels"] : undefined;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new InputError("channels must be an array of channel names");
  // #1156: mirror core MAX_MEMBER_CHANNELS before iterating/deduping so an
  // arbitrarily large array fails bounded (Set lookup below is O(n)).
  if (value.length > MAX_MEMBER_CHANNELS) {
    throw new InputError(
      `channels must contain at most ${MAX_MEMBER_CHANNELS} channels (got ${value.length})`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !CHANNEL_PATTERN.test(entry)) {
      throw new InputError(`channels entries must match ${CHANNEL_PATTERN.source}: ${boundedEcho(entry)}`);
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Channel-scoped data plane (#318) input parsing. Write side
 * (`optionalHomeChannel`): a strict channel name (optional `@#` prefix
 * stripped, pattern-checked — core re-validates on append). Read side
 * (`optionalChannelFilter`): `"*"` (all channels) or a comparison-normalized
 * name (lowercased like core's read path). Both return undefined when the
 * field is absent (historical defaults: home `"main"`, reads unfiltered).
 */
function optionalHomeChannel(input: Record<string, unknown>): string | undefined {
  const raw = optionalString(input, "channel");
  if (raw === undefined) return undefined;
  const name = raw.trim().replace(/^@#/, "");
  if (!CHANNEL_PATTERN.test(name)) {
    throw new InputError(`channel is not a valid channel name: ${boundedEcho(raw)}`);
  }
  return name;
}

function optionalChannelFilter(input: Record<string, unknown>): string | undefined {
  const raw = optionalString(input, "channel");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "*") return "*";
  // #1119: mirror core readBoardForChannel normalization (trim, strip any
  // leading @+#, one [@#], lowercase) so #ops/@@#ops match core/CLI.
  const name = normalizeChannelKey(trimmed);
  if (!CHANNEL_PATTERN.test(name)) {
    throw new InputError(`channel is not a valid channel name: ${boundedEcho(raw)}`);
  }
  return name;
}

/** Comparison key for channel names (same normalization as core's normalizeChannelForCompare). */
function normalizeChannelKey(raw: string): string {
  return raw.trim().replace(/^@+#/, "").replace(/^[@#]/, "").toLowerCase();
}

/**
 * #588 board_read default visibility: an explicit channel filter wins; with
 * no channel, a registered member reads its own view (`main` plus its
 * subscribed channels), standing roles (coordinator/narrator/monitor) see
 * every channel, and callers with no member record keep the legacy
 * all-channels view. Archived channel history stays readable through this
 * own-view/standing visibility.
 */
function readBoardForMemberView(
  runDir: string,
  channelFilter: string | undefined,
  sinceSeq: number,
  member: MemberRecord | null,
): BoardMessage[] {
  if (channelFilter !== undefined) {
    return readBoardForChannel(runDir, channelFilter, sinceSeq);
  }
  if (member === null || isAllChannelMember(member)) {
    return readBoardForChannel(runDir, "*", sinceSeq);
  }
  const visible = new Set<string>(["main"]);
  for (const channel of member.channels) {
    const key = normalizeChannelKey(channel);
    if (key !== "") visible.add(key);
  }
  return readBoard(runDir, sinceSeq).filter((message) =>
    visible.has(normalizeChannelKey(message.channel ?? "main")),
  );
}

interface FanoutPlan {
  count: number;
  /** Per-worker task slices for string-array `tasks` (sharded group); null for integer `tasks`/`n`. */
  slices: string[] | null;
}

/**
 * Fan-out plan: integer `tasks`/`n` aliases in [1, 16] (both present must
 * agree), or `tasks` as a 1..16 string-array of per-worker brief slices
 * (#632; `n`, when both given, must equal the slice count).
 */
function parseFanoutPlan(input: Record<string, unknown>): FanoutPlan {
  let count = 1;
  let seen = false;
  let slices: string[] | null = null;
  const rawTasks = Object.hasOwn(input, "tasks") ? input["tasks"] : undefined;
  if (rawTasks !== undefined) {
    if (Array.isArray(rawTasks)) {
      if (rawTasks.length < 1 || rawTasks.length > 16) {
        throw new InputError(`tasks must contain between 1 and 16 slices (got ${rawTasks.length})`);
      }
      const parsed: string[] = [];
      for (const entry of rawTasks) {
        if (typeof entry !== "string" || entry.trim() === "") {
          throw new InputError(`tasks slices must be non-empty strings: ${boundedEcho(entry)}`);
        }
        parsed.push(entry);
      }
      slices = parsed;
      count = parsed.length;
      seen = true;
    } else {
      if (typeof rawTasks !== "number" || !Number.isInteger(rawTasks) || rawTasks < 1 || rawTasks > 16) {
        throw new InputError(
          `tasks must be an integer between 1 and 16 or an array of 1..16 non-empty strings: ${boundedEcho(rawTasks)}`,
        );
      }
      count = rawTasks;
      seen = true;
    }
  }
  const rawN = Object.hasOwn(input, "n") ? input["n"] : undefined;
  if (rawN !== undefined) {
    if (typeof rawN !== "number" || !Number.isInteger(rawN) || rawN < 1 || rawN > 16) {
      throw new InputError(`n must be an integer between 1 and 16: ${boundedEcho(rawN)}`);
    }
    if (seen && rawN !== count) throw new InputError("tasks and n must agree when both are given");
    count = rawN;
  }
  return { count, slices };
}

const ROLE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Role agent for `session.create`: same-named agents pass through unchanged (host validates loudly). */
function roleAgentForRole(role: string): string {
  return role;
}

function optionalString(input: Record<string, unknown>, field: string): string | undefined {
  if (!Object.hasOwn(input, field)) return undefined;
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new InputError(`${field} must be a string`);
  return value;
}

function assertBudgetDeadlineNotExceeded(): void {
  const now = Date.now();
  for (const scope of activeBudgetScopes()) {
    if (scope.deadlineMs !== undefined && now > scope.deadlineMs) {
      notifyActiveParallelScopeCancelled();
      throw new BudgetExceeded("workflow budget exceeded: max_seconds deadline exceeded");
    }
  }
}

/** #1135: `${base}-<positive-int>` sharded group members sorted numerically. */
function findShardMembers(allMembers: readonly MemberRecord[], baseName: string): MemberRecord[] {
  const prefix = `${baseName}-`;
  const shardNumber = (member: MemberRecord): string =>
    member.name.startsWith(prefix) ? member.name.slice(prefix.length) : "";
  return allMembers
    .filter((member) => /^[1-9]\d*$/.test(shardNumber(member)))
    .map((member) => ({ member, num: Number(shardNumber(member)) }))
    .sort((left, right) => left.num - right.num)
    .map((entry) => entry.member);
}

export default plugin;
