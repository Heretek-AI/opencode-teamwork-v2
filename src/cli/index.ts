#!/usr/bin/env bun
/**
 * Thin CLI (GROUND_TRUTH §2/§11). Commands:
 *   doctor                          versions + OpenCode config + plugin check (always exits 0, WARN lines)
 *   status [--project <dir>]        list runs (runId, createdAt, message count) or "no runs"
 *   run create <goal...>            create a run via the core seam, print runId/path
 *   board <runId> [--since N] [--member name]
 *                                   print board messages as `#seq from: text`
 * Unknown/malformed usage prints USAGE to stderr and exits 2. Runtime errors exit 1.
 *
 * `doctor` always exits 0 (operator diagnostics, not a gate): missing opencode binary,
 * unreadable config, or a missing plugin entry surface as `WARN:` lines instead.
 *
 * Core seam (Team 1 — coordinator integrates): `createRun`, `listRuns`, `readBoard`
 * are loaded lazily from `../core/index.js` (dynamic import so `doctor` works before
 * the seam lands, and so tests can inject a fake via `CliIO.core`). The default loader
 * adapts Team 1's actual signatures into the CLI's internal `CoreSeam`:
 *   createRun(projectDir, { goal?, xdgDataHome? })          -> RunHandle {runId, createdAt, runDir}
 *   listRuns(projectDir, { xdgDataHome? })                  -> RunHandle[] (no message count:
 *                                                              adapter enriches via readBoard length)
 *   resolveRunDir(projectDir, runId, { xdgDataHome? })      -> runDir; readBoard(runDir, sinceSeq, opts)
 * `CliIO.env.XDG_DATA_HOME` (when set) becomes the store's `xdgDataHome` option; otherwise
 * the core falls back to `process.env`. Return normalization tolerates shape variants, and
 * `--since`/`--member` filtering is applied CLI-side too: `--member` uses the
 * §4.1 wake rule (messages waking that member: @all/@exact/@`prefix-N`, own
 * posts excluded) — audit F5 fixed the earlier author-filter drift. The
 * normalized BoardMessage carries `mentions` for the CLI-side wake filter.
 * No shell interpolation anywhere: version probes use execFileSync with an argv array.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isValidRunId } from "../core/index.js";

/** Single line on purpose: every usage line must start with "Usage:" (legacy test contract). */
export const USAGE =
  "Usage: opencode-teamwork <doctor|status [--project <dir>]|run create <goal...>|board <runId> [--since N] [--member name]>";

export interface ExperimentalConfig {
  todo: boolean | "unknown";
  subagentDepth: number | "unknown";
}

export function parseExperimentalConfig(raw: unknown): ExperimentalConfig {
  const out: ExperimentalConfig = { todo: "unknown", subagentDepth: "unknown" };
  if (typeof raw !== "object" || raw === null) return out;
  const experimental = (raw as Record<string, unknown>)["experimental"];
  if (typeof experimental !== "object" || experimental === null) return out;
  const cfg = experimental as Record<string, unknown>;
  if (typeof cfg["todo"] === "boolean") out.todo = cfg["todo"];
  // `experimental.subagent_depth` is snake_case in opencode.json (§6/§9).
  const depth = cfg["subagent_depth"];
  if (typeof depth === "number") out.subagentDepth = depth;
  return out;
}

export type EnvMap = Record<string, string | undefined>;

export function opencodeConfigPath(env: EnvMap = process.env): string {
  const base = env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "opencode", "opencode.json");
}

/** Repo root inferred from this file (src/cli/index.ts); plugin entry is src/plugin/index.ts. */
export function defaultPluginPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "plugin", "index.ts");
}

export interface DoctorInfo {
  opencode: string;
  bun: string;
  node: string;
  configPath: string;
  configFound: boolean;
  configError: string | null;
  experimental: ExperimentalConfig;
  pluginPath?: string;
  pluginFound?: boolean;
}

export function doctorLines(info: DoctorInfo): string[] {
  const lines = [
    `opencode: ${info.opencode}`,
    `bun: ${info.bun}`,
    `node: ${info.node}`,
    `config: ${info.configPath} (${info.configFound ? "found" : "not found"})`,
  ];
  lines.push(
    ...(info.configError !== null ? [`config error: ${info.configError}`] : []),
    `experimental.todo: ${String(info.experimental.todo)}`,
    `experimental.subagent_depth: ${String(info.experimental.subagentDepth)}`,
  );
  if (info.pluginPath !== undefined) {
    lines.push(`plugin: ${info.pluginPath} (${info.pluginFound === true ? "found" : "not found"})`);
  }
  // doctor never fails the process (§11: diagnostics only); problems are WARN lines.
  if (info.opencode === "not found") {
    lines.push("WARN: opencode not found on PATH (install OpenCode; doctor still exits 0)");
  }
  if (!info.configFound) {
    lines.push("WARN: opencode config not found (experimental values unknown; doctor still exits 0)");
  }
  if (info.pluginPath !== undefined && info.pluginFound !== true) {
    lines.push("WARN: plugin entry not found (doctor still exits 0)");
  }
  return lines;
}

/** Default version probe: execFile argv array + timeout, never a shell string. */
export function defaultVersionProbe(command: string, args: readonly string[]): string {
  try {
    const out = execFileSync(command, [...args], { timeout: 5000, encoding: "utf8" });
    return out.trim().split("\n")[0]?.trim() ?? "not found";
  } catch {
    return "not found";
  }
}

/** Injectable seam for tests / integration. */
export interface CliIO {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  projectDir?: string;
  env?: EnvMap;
  probeVersion?: (command: string, args: readonly string[]) => string;
  bunVersion?: string;
  nodeVersion?: string;
  configPath?: string;
  pluginPath?: string;
  core?: Partial<CoreSeam>;
}

export interface CreateRunInput {
  goal: string;
  projectDir: string;
  env: EnvMap;
}

export interface ListRunsInput {
  projectDir: string;
  env: EnvMap;
}

export interface ReadBoardInput {
  projectDir: string;
  env: EnvMap;
  since?: number;
  member?: string;
}

/** Team 1 core contract as assumed by this CLI (see header). Returns are normalized defensively. */
export interface CoreSeam {
  createRun: (input: CreateRunInput) => unknown;
  listRuns: (input: ListRunsInput) => unknown;
  readBoard: (runId: string, input: ReadBoardInput) => unknown;
  appendBoardMessage?: (
    runId: string,
    message: { from: string; text: string },
    input: { projectDir: string; env: EnvMap },
  ) => unknown;
  writeView?: (runId: string, view: unknown, input: { projectDir: string; env: EnvMap }) => unknown;
  writePlan?: (runId: string, plan: unknown, input: { projectDir: string; env: EnvMap }) => unknown;
}

async function loadCore(io: CliIO): Promise<CoreSeam> {
  if (io.core !== undefined) {
    const injected = io.core as Record<string, unknown>;
    const missing = ["createRun", "listRuns", "readBoard"].filter((n) => typeof injected[n] !== "function");
    if (missing.length > 0) {
      throw new Error(`core seam (injected): ${missing.join(", ")} not a function`);
    }
    return {
      createRun: injected["createRun"] as CoreSeam["createRun"],
      listRuns: injected["listRuns"] as CoreSeam["listRuns"],
      readBoard: injected["readBoard"] as CoreSeam["readBoard"],
    };
  }
  // Default: adapt Team 1's real signatures (see header) into CoreSeam.
  const mod = (await import("../core/index.js")) as unknown as Record<string, unknown>;
  const missing = ["createRun", "listRuns", "readBoard", "resolveRunDir"].filter(
    (n) => typeof mod[n] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(
      `core seam: ${missing.join(", ")} not available from ../core/index.js (Team 1 pending integration)`,
    );
  }
  type StoreOptions = { xdgDataHome?: string };
  const storeOpts = (env: EnvMap): StoreOptions => {
    const xdg = env["XDG_DATA_HOME"];
    return typeof xdg === "string" && xdg.length > 0 ? { xdgDataHome: xdg } : {};
  };
  const createRunT = mod["createRun"] as (
    projectDir: string,
    options?: StoreOptions & { goal?: string },
  ) => unknown;
  const listRunsT = mod["listRuns"] as (projectDir: string, options?: StoreOptions) => unknown;
  const readBoardT = mod["readBoard"] as (runDir: string, sinceSeq?: number, options?: StoreOptions) => unknown;
  const resolveRunDirT = mod["resolveRunDir"] as (
    projectDir: string,
    runId: string,
    options?: StoreOptions,
  ) => string;
  return {
    createRun: (input) => createRunT(input.projectDir, { goal: input.goal, ...storeOpts(input.env) }),
    listRuns: (input) => {
      const opts = storeOpts(input.env);
      const handles = listRunsT(input.projectDir, opts);
      if (!Array.isArray(handles)) return handles;
      // Team 1 RunHandle has no message count; enrich for `status` via readBoard length.
      return handles.map((handle) => {
        const rec = asRecord(handle);
        const runDir = rec === null ? undefined : pickString(rec, ["runDir", "path", "dir"]);
        let messageCount: number | undefined;
        if (runDir !== undefined) {
          try {
            const messages = readBoardT(runDir, 0, opts);
            messageCount = Array.isArray(messages) ? messages.length : undefined;
          } catch {
            messageCount = undefined;
          }
        }
        return rec === null ? { messageCount } : { ...rec, messageCount };
      });
    },
    readBoard: (runId, input) =>
      readBoardT(
        resolveRunDirT(input.projectDir, runId, storeOpts(input.env)),
        input.since ?? 0,
        storeOpts(input.env),
      ),
  };
}

function bunVersion(): string {
  const bunGlobal = (globalThis as { Bun?: { version?: string } }).Bun;
  if (typeof bunGlobal?.version === "string") return bunGlobal.version;
  const fromVersions = (process.versions as Record<string, string | undefined>)["bun"];
  return fromVersions ?? "not found";
}

export function collectDoctorInfo(io: CliIO = {}): DoctorInfo {
  const env = io.env ?? process.env;
  const configPath = io.configPath ?? opencodeConfigPath(env);
  const pluginPath = io.pluginPath ?? defaultPluginPath();
  let configFound = false;
  let configError: string | null = null;
  let experimental: ExperimentalConfig = { todo: "unknown", subagentDepth: "unknown" };
  if (existsSync(configPath)) {
    configFound = true;
    try {
      experimental = parseExperimentalConfig(JSON.parse(readFileSync(configPath, "utf8")) as unknown);
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
  }
  const probe = io.probeVersion ?? defaultVersionProbe;
  let opencode = "not found";
  try {
    opencode = probe("opencode", ["--version"]);
  } catch {
    opencode = "not found";
  }
  return {
    opencode,
    bun: io.bunVersion ?? bunVersion(),
    node: io.nodeVersion ?? process.version,
    configPath,
    configFound,
    configError,
    experimental,
    pluginPath,
    pluginFound: existsSync(pluginPath),
  };
}

// ---- defensive normalization of core return shapes (seam tolerance) ----

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function pickString(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export interface RunSummary {
  runId: string;
  createdAt: string;
  messageCount: number | "unknown";
}

export function normalizeRunSummaries(raw: unknown): RunSummary[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : (asRecord(raw)?.["runs"] as unknown[] | undefined) ??
      (asRecord(raw)?.["entries"] as unknown[] | undefined) ??
      [];
  if (!Array.isArray(list)) return [];
  const out: RunSummary[] = [];
  for (const entry of list) {
    const rec = asRecord(entry);
    if (rec === null) continue;
    const runId = pickString(rec, ["runId", "id", "run_id", "name"]);
    if (runId === undefined) continue;
    const createdAt =
      pickString(rec, ["createdAt", "created_at", "created", "startedAt"]) ??
      (typeof rec["createdAt"] === "number" ? new Date(rec["createdAt"] as number).toISOString() : undefined) ??
      "unknown";
    let messageCount: number | "unknown" = "unknown";
    const direct = rec["messageCount"] ?? rec["message_count"] ?? rec["count"];
    if (typeof direct === "number") messageCount = direct;
    else if (Array.isArray(rec["messages"])) messageCount = (rec["messages"] as unknown[]).length;
    else if (typeof rec["messages"] === "number") messageCount = rec["messages"];
    out.push({ runId, createdAt, messageCount });
  }
  return out;
}

export interface BoardMessage {
  seq: number;
  from: string;
  text: string;
  mentions: string[];
}

/**
 * §4.1 wake rule CLI-side mirror of core `wakesMember`/`messagesFor`
 * (#113 conformance): @all, exact @member, or @prefix for sharded
 * member-N; own posts never wake. This is the ONE normalization boundary:
 * mentions get core's normalizeMemberName (trim, strip one leading "@")
 * + lowercase here, exactly once. The author compare mirrors core
 * `messagesFor`: raw `from` lowercased against the normalized member —
 * core preserves `from` verbatim at parse, so no trim/strip on the author.
 */
export function wakesCliMember(message: BoardMessage, member: string): boolean {
  const wanted = member.trim().replace(/^@/, "").toLowerCase();
  if (message.from.toLowerCase() === wanted) return false;
  return message.mentions.some((mention) => {
    const token = mention.trim().replace(/^@/, "").toLowerCase();
    return token === "all" || token === wanted || (token !== "" && wanted.startsWith(`${token}-`));
  });
}

/** Advisory member-name normalization for status derivation (trim, strip one "@", lowercase). */
function statusMemberName(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

/** Completion post per §4.1 protocol form: optional `@coordinator`, then `[done]` at text start. */
function isDonePost(text: string): boolean {
  return /^\s*(@coordinator\s+)?\[done\]/i.test(text);
}

/**
 * Brief binding a completion declares: `[done] brief=#<N>` (#112 protocol).
 * Anchored to the same leading form as `isDonePost` (optional `@coordinator`
 * prefix, then `[done]` at text start) so a binding quoted later in the
 * summary cannot reclassify the completion (CodeRabbit #118).
 */
function doneBriefBinding(text: string): number | undefined {
  const match = /^\s*(@coordinator\s+)?\[done\]\s+brief=#(\d+)/i.exec(text);
  return match?.[2] === undefined ? undefined : Number.parseInt(match[2], 10);
}

/**
 * Briefed-but-unfinished members derived purely from board state (#112):
 * exact member names @mentioned in coordinator posts (excluding
 * @all/coordinator) whose latest brief is not satisfied by a completion.
 * A completion satisfies the latest brief when it binds it
 * (`[done] brief=#<latestSeq>`, protocol form); legacy unbounded `[done]`
 * posts count by sequence order only (posted after that brief). Quoted
 * markers and pre-brief completions never count. Documented rules: ANY
 * coordinator `@member` post counts as a (re-)brief (acknowledge without
 * @mentioning), and briefs must use exact member names (prefix-addressed
 * briefs wake shards but are not tracked here). Board records carry no
 * liveness signal (monitor observation limit), so none is invented here.
 */
export function incompleteMembers(messages: readonly BoardMessage[]): string[] {
  const briefSeq = new Map<string, number>();
  // Latest UNBOUND (legacy) completion per author. Bound completions are
  // tracked separately and never feed this map, so a stale binding cannot
  // mask a valid legacy completion posted after a re-brief (CodeRabbit #118).
  const unboundDoneSeq = new Map<string, number>();
  const boundDone = new Map<string, Set<number>>();
  for (const message of messages) {
    const author = statusMemberName(message.from);
    if (author === "coordinator") {
      for (const mention of message.mentions) {
        const name = statusMemberName(mention);
        if (name !== "" && name !== "all" && name !== "coordinator") {
          briefSeq.set(name, Math.max(briefSeq.get(name) ?? -1, message.seq));
        }
      }
    }
    if (isDonePost(message.text)) {
      const binding = doneBriefBinding(message.text);
      if (binding === undefined) {
        unboundDoneSeq.set(author, Math.max(unboundDoneSeq.get(author) ?? -1, message.seq));
      } else if (message.seq > binding) {
        // Bindings posted before their referenced brief never count
        // (CodeRabbit #118); only record post-brief bindings.
        const set = boundDone.get(author) ?? new Set<number>();
        set.add(binding);
        boundDone.set(author, set);
      }
      // Early bound posts (seq <= binding) are simply not recorded: they
      // neither satisfy any brief nor block the legacy sequence path.
    }
  }
  return [...briefSeq.entries()]
    .filter(([name, seq]) => {
      if (boundDone.get(name)?.has(seq)) return false;
      // Legacy unbounded completion: sequence order only, tracked
      // separately from bound completions so stale bindings never mask a
      // valid post-re-brief legacy completion (CodeRabbit #118). Bound
      // completions naming other briefs do not satisfy this brief either.
      return (unboundDoneSeq.get(name) ?? -1) < seq;
    })
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));
}

function mentionsOf(rec: Record<string, unknown>, text: string): string[] {
  // Preserve stored mentions verbatim (as core parseBoardMessage does);
  // normalization happens once, in wakesCliMember. Text tokens use core's
  // mentionsFromText regex (alphanumeric start) so "@-alice" is no mention.
  const out: string[] = [];
  const add = (token: string): void => {
    if (!out.includes(token)) out.push(token);
  };
  const rawList = rec["mentions"];
  if (Array.isArray(rawList)) {
    for (const value of rawList) if (typeof value === "string") add(value);
  }
  for (const match of text.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)) {
    const token = match[1];
    if (token !== undefined) add(token);
  }
  return out;
}

function boardTextOf(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined) return "";
  return JSON.stringify(raw) ?? "";
}

export function normalizeBoardMessages(raw: unknown): BoardMessage[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : (asRecord(raw)?.["messages"] as unknown[] | undefined) ??
      (asRecord(raw)?.["entries"] as unknown[] | undefined) ??
      (asRecord(raw)?.["board"] as unknown[] | undefined) ??
      [];
  if (!Array.isArray(list)) return [];
  const out: BoardMessage[] = [];
  list.forEach((entry, i) => {
    const rec = asRecord(entry);
    if (rec === null) return;
    const seqRaw = rec["seq"] ?? rec["n"] ?? rec["index"];
    const seq = typeof seqRaw === "number" ? seqRaw : i + 1;
    const from = pickString(rec, ["from", "member", "sender", "author"]) ?? "unknown";
    const textRaw = rec["text"] ?? rec["body"] ?? rec["content"] ?? rec["message"];
    const text = boardTextOf(textRaw);
    out.push({ seq, from, text, mentions: mentionsOf(rec, text) });
  });
  return out;
}

export function normalizeCreatedRun(raw: unknown): { runId: string | undefined; path: string | undefined } {
  if (typeof raw === "string") return { runId: raw, path: undefined };
  const rec = asRecord(raw);
  if (rec === null) return { runId: undefined, path: undefined };
  return {
    runId: pickString(rec, ["runId", "id", "run_id"]),
    path: pickString(rec, ["path", "dir", "runDir", "root", "runPath"]),
  };
}

// ---- argv parsing ----

/** Extracts `--project <dir>` / `--project=<dir>` tokens; returns remainder. */
function takeProjectFlag(args: string[]): { projectDir: string | undefined; rest: string[]; error: boolean } {
  const rest: string[] = [];
  let projectDir: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--project") {
      const next = args[i + 1];
      if (next === undefined) return { projectDir, rest, error: true };
      projectDir = next;
      i += 1;
    } else if (arg.startsWith("--project=")) {
      projectDir = arg.slice("--project=".length);
    } else {
      rest.push(arg);
    }
  }
  return { projectDir, rest, error: false };
}

interface ResolvedIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  projectDir: string;
  env: EnvMap;
  raw: CliIO;
}

function resolveIO(ioOrPrint: CliIO | ((line: string) => void)): ResolvedIO {
  // Legacy M2 signature: main(argv, print) sent everything (incl. usage) to one sink.
  const raw: CliIO =
    typeof ioOrPrint === "function" ? { stdout: ioOrPrint, stderr: ioOrPrint } : ioOrPrint;
  return {
    stdout: raw.stdout ?? ((line: string) => console.log(line)),
    stderr: raw.stderr ?? ((line: string) => console.error(line)),
    projectDir: raw.projectDir ?? process.cwd(),
    env: raw.env ?? process.env,
    raw,
  };
}

function usageExit(io: ResolvedIO): number {
  io.stderr(USAGE);
  return 2;
}

function runDoctor(io: ResolvedIO): number {
  for (const line of doctorLines(collectDoctorInfo(io.raw))) io.stdout(line);
  return 0; // diagnostics only: doctor exits 0 always, problems are WARN lines (see header)
}

async function runStatus(args: string[], io: ResolvedIO): Promise<number> {
  const { projectDir, rest, error } = takeProjectFlag(args);
  if (error || rest.length > 0) return usageExit(io);
  const core = await loadCore(io.raw);
  const summaries = normalizeRunSummaries(
    await core.listRuns({ projectDir: projectDir ?? io.projectDir, env: io.env }),
  );
  if (summaries.length === 0) {
    io.stdout("no runs");
    return 0;
  }
  for (const s of summaries) {
    // Per-run isolation (mirrors the listRuns enrichment catch): one
    // unreadable board must not abort status for the remaining runs.
    let incompleteText = "unknown";
    try {
      const board = normalizeBoardMessages(
        await core.readBoard(s.runId, { projectDir: projectDir ?? io.projectDir, env: io.env }),
      );
      const incomplete = incompleteMembers(board);
      incompleteText = incomplete.length === 0 ? "none" : incomplete.join(",");
    } catch (error) {
      io.stderr(
        `error: cannot read board for ${s.runId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    io.stdout(
      `${s.runId} createdAt=${s.createdAt} messages=${String(s.messageCount)} incomplete=${incompleteText}`,
    );
  }
  return 0;
}

async function runCreate(args: string[], io: ResolvedIO): Promise<number> {
  const { projectDir, rest, error } = takeProjectFlag(args);
  if (error) return usageExit(io);
  const goal = rest.join(" ").trim();
  if (goal.length === 0) return usageExit(io);
  const core = await loadCore(io.raw);
  const created = normalizeCreatedRun(
    await core.createRun({ goal, projectDir: projectDir ?? io.projectDir, env: io.env }),
  );
  if (created.runId === undefined) {
    io.stderr("error: core.createRun returned no runId");
    return 1;
  }
  io.stdout(`runId: ${created.runId}`);
  if (created.path !== undefined) io.stdout(`path: ${created.path}`);
  return 0;
}

/** Value of a `--flag value` / `--flag=value` token, or undefined when the token is not that flag. */
function flagValue(arg: string, rest: string[], index: number, flag: string): string | undefined {
  if (arg === flag) return rest[index + 1];
  if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  return undefined;
}

/** Tokens consumed by a flag occurrence: 2 for `--flag value`, 1 for `--flag=value`. */
function flagWidth(arg: string, flag: string): number {
  return arg === flag ? 2 : 1;
}

function isFlagPresent(arg: string, flag: string): boolean {
  return arg === flag || arg.startsWith(`${flag}=`);
}

type SinceParse = { status: "error" } | { status: "ok"; since: number };

function parseSinceFlag(arg: string, rest: string[], i: number): SinceParse | undefined {
  if (!isFlagPresent(arg, "--since")) return undefined;
  const value = flagValue(arg, rest, i, "--since");
  const n = value === undefined ? Number.NaN : Number(value);
  if (!Number.isInteger(n) || n < 0) return { status: "error" };
  return { status: "ok", since: n };
}

type MemberParse = { status: "error" } | { status: "ok"; member: string };

function parseMemberFlag(arg: string, rest: string[], i: number): MemberParse | undefined {
  if (!isFlagPresent(arg, "--member")) return undefined;
  const value = flagValue(arg, rest, i, "--member");
  if (value === undefined || value.length === 0) return { status: "error" };
  return { status: "ok", member: value };
}

interface ParsedBoardArgs {
  runId: string;
  projectDir: string | undefined;
  since: number | undefined;
  member: string | undefined;
}

interface BoardFlagValues {
  since: number | undefined;
  member: string | undefined;
}

// One token step of board-flag parsing. Returns undefined on usage error;
// `consumed` holds indices of value tokens (`--since 1` spans two tokens)
// that the S2310-safe caller loop must skip without mutating its counter.
type BoardFlagStep =
  | { status: "error" }
  | { status: "ok"; since?: number; member?: string; consumed: number[] };

function parseBoardFlagStep(arg: string, rest: string[], index: number): BoardFlagStep {
  const sinceResult = parseSinceFlag(arg, rest, index);
  if (sinceResult?.status === "error") return { status: "error" };
  if (sinceResult?.status === "ok") {
    return { status: "ok", since: sinceResult.since, consumed: consumedIndices(arg, "--since", index) };
  }
  const memberResult = parseMemberFlag(arg, rest, index);
  if (memberResult?.status === "error") return { status: "error" };
  if (memberResult?.status === "ok") {
    return { status: "ok", member: memberResult.member, consumed: consumedIndices(arg, "--member", index) };
  }
  return { status: "error" };
}

// Indices beyond `index` consumed by this flag occurrence (value token for
// the `--flag value` form; none for `--flag=value`).
function consumedIndices(arg: string, flag: string, index: number): number[] {
  const consumed: number[] = [];
  for (let skipped = 1; skipped < flagWidth(arg, flag); skipped += 1) consumed.push(index + skipped);
  return consumed;
}

function parseBoardArgs(args: string[]): ParsedBoardArgs | undefined {
  const runId = args[0];
  if (runId === undefined || !isValidRunId(runId)) return undefined;
  const { projectDir, rest, error } = takeProjectFlag(args.slice(1));
  if (error) return undefined;
  const values: BoardFlagValues = { since: undefined, member: undefined };
  const handled = new Set<number>();
  for (let index = 0; index < rest.length; index += 1) {
    if (handled.has(index)) continue;
    const step = parseBoardFlagStep(rest[index] as string, rest, index);
    if (step.status === "error") return undefined;
    if (step.since !== undefined) values.since = step.since;
    if (step.member !== undefined) values.member = step.member;
    for (const consumed of step.consumed) handled.add(consumed);
  }
  return { runId, projectDir, since: values.since, member: values.member };
}

async function runBoard(args: string[], io: ResolvedIO): Promise<number> {
  const parsed = parseBoardArgs(args);
  if (parsed === undefined) return usageExit(io);
  const { runId, projectDir, since, member } = parsed;
  const core = await loadCore(io.raw);
  const rawMessages = await core.readBoard(runId, {
    projectDir: projectDir ?? io.projectDir,
    env: io.env,
    since,
    member,
  });
  // CLI-side filtering too: correct even if the core ignores since/member.
  let messages = normalizeBoardMessages(rawMessages);
  if (since !== undefined) messages = messages.filter((m) => m.seq > since);
  if (member !== undefined) messages = messages.filter((m) => wakesCliMember(m, member));
  for (const m of messages) io.stdout(`#${m.seq} ${m.from}: ${m.text}`);
  return 0;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  ioOrPrint: CliIO | ((line: string) => void) = {},
): Promise<number> {
  const io = resolveIO(ioOrPrint);
  const [command, ...rest] = argv;
  try {
    if (command === "doctor" && rest.length === 0) return runDoctor(io);
    if (command === "status") return await runStatus(rest, io);
    if (command === "run" && rest[0] === "create") return await runCreate(rest.slice(1), io);
    if (command === "board") return await runBoard(rest, io);
    return usageExit(io);
  } catch (error) {
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
