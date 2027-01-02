#!/usr/bin/env bun
/**
 * Thin CLI (GROUND_TRUTH §2/§11). Commands:
 *   doctor                          versions + OpenCode config + plugin check (always exits 0, WARN lines)
 *   status [--project <dir>]        list runs (runId, createdAt, message count) or "no runs"
 *   run create <goal...>            create a run via the core seam, print runId/path
 *   board <runId> [--since N] [--member name] [--channel name]
 *                                   print board messages as `#seq from: text`
 *   monitor <runId> [--project <dir>] one-shot stall check (exit 0 = no stall, 3 = stalled)
 *   kill <runId> <member> [--force] cooperative-flag kill (host interrupt needs a live plugin session; exit 4 = flag set, NOT confirmed dead, #350)
 *   land <runId> <member>           mark a member workspace landed (after cherry-pick/merge; exit 0)
 *   post <runId> <from> <text...>   append a board message (the CLI doorbell: wakes a member parked in board_wait)
 *   wake <runId> <member> [--text <text>]  post the @member doorbell as coordinator (parked members only)
 *   add <runId> <name> [--brief <text>] [--role <r>] [--workspace <mode>] [--model <ref>]
 *                                   register an UNBOUND member (no host session without a live plugin; exit 4, #350)
 *   tiers <runId> [--list|<tier> <provider/model[#variant]>|--clear <tier>]
 *                                   list/set/clear operator-declared workflow model tiers
 * Unknown/malformed usage prints USAGE to stderr and exits 2. Runtime errors exit 1.
 * `monitor` additionally exits 3 when a stall is reported (documented contract).
 * `kill` (first-time) and `add` exit 4 (#350): the store-side effect landed
 * (cooperative flag / unbound registration) but the host-side effect is
 * unconfirmed without a live plugin session — exit 0 is reserved for
 * effects that actually happened (already-killed, posted, woken).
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
 * `CliIO.env.XDG_DATA_HOME` (when non-blank) becomes the store's `xdgDataHome` option;
 * when omitted or blank/whitespace, it falls back to `$HOME/.local/share` (matching
 * `doctor`'s `probeStoreWritable`, using injected `CliIO.env.HOME` when non-blank
 * absolute and the process home otherwise — never leaking ambient
 * `process.env.XDG_DATA_HOME` across an injected `CliIO.env`, #990). Return normalization tolerates shape variants, and
 * `--since`/`--member` filtering is applied CLI-side too: `--member` filters
 * via core `messagesFor` over the normalized readBoard results (the §4.1 wake
 * rule itself lives only in core — `wakesCliMember` delegates to
 * `wakesMember`, #247 parity: stored `mentions: []` foreign/agy lines derive
 * mentions from text at parse and wake identically here and in the plugin).
 * The normalized BoardMessage carries `mentions`/`channel`/`channels`.
 * No shell interpolation anywhere: version probes spawn argv arrays only
 * (bare names first resolve to absolute canonical paths, #445; the probe
 * runs under a supervisor settling on child exit, not pipe EOF, #452).
 */
import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHANNEL_PATTERN,
  MAX_BOARD_TEXT_BYTES,
  MAX_REGISTRY_STRING_BYTES,
  MEMBER_PATTERN,
  ROLE_PATTERN,
  WORKFLOW_TIER_PATTERN,
  boundedEcho,
  channelsFromText,
  doorbellText,
  enqueueControlRequest,
  isAllChannelMember, isReservedMemberName,
  isValidRunId,
  loadTeamworkPlan,
  loadTeamworkProgress,
  loadTeamworkRequest,
  mentionsFromText,
  standingRoleOfName,
  stripJsoncSyntax,
  withoutQuotedCode,
  messagesFor,
  persistedJsonStringBytes,
  readLiveControlHeartbeat,
  resolveTrustedExecutable,
  wakesMember,
  storeRootPath,
  waitForControlResponse,
  withdrawControlRequest,
  VERSION,
  type ControlOp,
  type ControlResponse,
} from "../core/index.js";

/** Package version for `--version` (core VERSION; kept in sync with package.json by test). */
export const PACKAGE_VERSION = VERSION;

/**
 * Escape terminal/control characters into visible text (#542): line-oriented
 * CLI output must never carry raw CR/LF, C0, DEL or C1 bytes that could forge
 * records or emit terminal escape sequences. Printable Unicode (including
 * `…`) is preserved byte-for-byte; the escape is idempotent on its output.
 */
export function escapeControlChars(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : String(value);
  } catch {
    return "<unprintable>";
  }
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index)!;
    if (code === 0x0d) out += String.raw`\r`;
    else if (code === 0x0a) out += String.raw`\n`;
    else if (code === 0x09) out += String.raw`\t`;
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += String.raw`\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += text[index] as string;
    }
  }
  return out;
}

/** boundedEcho + full control escaping for dynamic CLI fragments (#542). */
function safeBoundedEcho(value: unknown): string {
  return escapeControlChars(boundedEcho(value));
}

/** Single line on purpose: every usage line must start with "Usage:" (legacy test contract). */
export const USAGE =
  "Usage: opencode-teamwork <doctor|status [--project <dir>]|run create <goal...> [--project <dir>]|board <runId> [--since N] [--member name] [--channel <name>] [--project <dir>]|post <runId> <from> <text...> [--project <dir>] [--offline]|wake <runId> <member> [--text <text>] [--project <dir>] [--offline]|add <runId> <name> [--brief <text>] [--role <r>] [--workspace <mode>] [--model <provider/model[#variant]>] [--project <dir>] [--offline]|monitor <runId> [--project <dir>]|kill <runId> <member> [--force] [--project <dir>] [--offline]|land <runId> <member> [--project <dir>]|tiers <runId> [--list|<tier> <provider/model[#variant]>|--clear <tier>] [--project <dir>]|workflow <runId> (--script <js>|--script-path <file>) [--description <text>] [--timeout <ms>] [--project <dir>]>";

/** Multi-line `--help` output (stdout, exit 0). First line stays the USAGE contract line. */
export const HELP_LINES: readonly string[] = [
  USAGE,
  "Commands:",
  "  doctor                                  versions, config and plugin diagnostics (always exits 0; problems are WARN lines)",
  "  status [--project <dir>]                list runs (runId, createdAt, messages, incomplete) with member sublines when members exist; exit 1 if any run is corrupt, its board/members are unreadable/missing, its view.json/plan.json are corrupt/unreadable, or its board lock is stale/unknown/uncheckable",
  "  run create <goal...> [--project <dir>]  create a run and print its runId/path",
  "  board <runId> [--since N] [--member name] [--channel <name|*>] [--project <dir>]   print board messages as #seq from: text (home-channel filtered with --channel)",
  "  monitor <runId> [--project <dir>]       one-shot stall check: prints 'stall: none' (exit 0) or 'stall: <cause> waitingOn=<csv> cite=<#seqs> since=<seq>' plus summary (exit 3); flag errors exit 2, runtime errors exit 1",
  "  post <runId> <from> <text...> [--project <dir>] [--offline]   append a board message as <from> and print it (#350: the CLI doorbell — reaching a parked board_wait; a stopped/busy session still needs in-session teamwork_swarm_prompt; dispatches to a live plugin control queue unless --offline)",
  "  wake <runId> <member> [--text <text>] [--project <dir>] [--offline]   post `@<member> wake` (or --text) as coordinator (#350: wakes only a member parked in board_wait; live plugin control queue unless --offline)",
  "  add <runId> <name> [--brief <text>] [--role <r>] [--workspace inherit|share|branch] [--model <provider/model[#variant]>] [--project <dir>] [--offline]   register an UNBOUND member (+ optional @name brief post) (#350: bare CLI has no live plugin session, so NO host session is created; exit 4; bind it in-session via teamwork_swarm_add; live plugin control queue unless --offline)",
  "  kill <runId> <member> [--force] [--project <dir>] [--offline]   cooperative-flag kill only: sets the killed flag a parked board_wait polls; the host interrupt requires a live plugin session (run void unless the member is parked in board_wait); exit 4 = flag set but NOT confirmed dead (#350; already-killed exits 0); land guard refuses unlanded work unless --force; live plugin control queue unless --offline",
  "  land <runId> <member> [--project <dir>]   mark a member workspace landed (after cherry-pick/unmerged commit; merged branches auto-land on refresh; dirty work still vetoes kill) and exit 0",
  "  tiers <runId> [--list|<tier> <provider/model[#variant]>|--clear <tier>] [--project <dir>]   list/set/clear workflow model tiers declared in run.json (default --list; tier name must match [a-z][a-z0-9_-]{0,31} (max 32 chars, lowercase-led); \"inherit\" is reserved and rejected exit 2; spec splits variant at the last '#' and provider at the first '/')",
  "  workflow <runId> (--script <js>|--script-path <file>) [--description <text>] [--timeout <ms>] [--project <dir>]   dispatch a declarative workflow_run to the live plugin control queue (requires a live plugin heartbeat; no live heartbeat exits 1)",
  "  --help, -h                              show this help (exit 0)",
  "  --version                               print the package version (exit 0)",
  "Flags: --since takes a non-negative decimal integer (e.g. 0, 12); --member takes a non-blank name; --channel takes a channel name or * (board only); duplicate single-value flags are rejected; `--` stops --project extraction (takeProjectFlag) across commands, and on free-text commands (run create, post) ends option parsing so remaining tokens are literal free text (wake/add/board/monitor/kill/land/tiers parsers still apply to their remaining tokens).",
];

export interface ExperimentalConfig {
  todo: boolean | "unknown";
  subagentDepth: number | "unknown";
}

/** Explicitly supplied experimental fields only (presence matters for the global→project overlay merge). */
export interface ExperimentalPresent {
  todo?: boolean;
  subagentDepth?: number;
}

export function parseExperimentalPresent(raw: unknown): ExperimentalPresent {
  const out: ExperimentalPresent = {};
  if (typeof raw !== "object" || raw === null) return out;
  const experimental = Object.hasOwn(raw as object, "experimental") ? (raw as Record<string, unknown>)["experimental"] : undefined;
  if (typeof experimental !== "object" || experimental === null) return out;
  const cfg = experimental as Record<string, unknown>;
  if (Object.hasOwn(cfg, "todo") && typeof cfg["todo"] === "boolean") out.todo = cfg["todo"];
  // `experimental.subagent_depth` is snake_case in opencode.json (§6/§9).
  const depth = Object.hasOwn(cfg, "subagent_depth") ? cfg["subagent_depth"] : undefined;
  if (typeof depth === "number") out.subagentDepth = depth;
  return out;
}

export function parseExperimentalConfig(raw: unknown): ExperimentalConfig {
  const present = parseExperimentalPresent(raw);
  return {
    todo: Object.hasOwn(present, "todo") && present.todo !== undefined ? present.todo : "unknown",
    subagentDepth: Object.hasOwn(present, "subagentDepth") && present.subagentDepth !== undefined ? present.subagentDepth : "unknown",
  };
}

export type EnvMap = Record<string, string | undefined>;

/**
 * #990: injected-env home resolution. A non-blank absolute `env.HOME` is
 * honored for the `~`-relative fallbacks (`~/.config`, `~/.local/share`), so
 * an embedder passing an isolated `CliIO.env` never reads/writes the ambient
 * host home; blank/relative HOME values fall back to the process home (never
 * cwd-relative, matching the XDG rule).
 */
function absoluteHomeDir(env: EnvMap): string | null {
  const raw = env["HOME"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed !== "" && isAbsolute(trimmed)) return trimmed;
  const host = homedir();
  return isAbsolute(host) ? host : null;
}

function effectiveHomeDir(env: EnvMap): string {
  const home = absoluteHomeDir(env);
  if (home === null) {
    throw new Error("HOME must be an absolute path (a relative HOME must never resolve against cwd)");
  }
  return home;
}

// #1048: when no absolute home exists, pass the relative ambient home through
// to core so its fail-closed RunError (`XDG data home must be an absolute
// path` / `HOME must be an absolute path`) is the single verdict, never a
// cwd-relative store path.
function storeFallbackXdg(env: EnvMap): string {
  const home = absoluteHomeDir(env);
  if (home !== null) return join(home, ".local", "share");
  const raw = env["HOME"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const candidate = trimmed !== "" ? trimmed : homedir();
  return join(candidate, ".local", "share");
}

export function opencodeConfigPath(env: EnvMap = process.env): string {
  // #328: empty/blank XDG_CONFIG_HOME means unset (core's #319 rule for the
  // data home), and a relative value must never resolve against cwd — both
  // fall back to ~/.config instead of reading a stray ./opencode/ config.
  // #990: `~` follows injected env.HOME when it is non-blank and absolute.
  const raw = env["XDG_CONFIG_HOME"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const base = trimmed !== "" && isAbsolute(trimmed) ? trimmed : join(effectiveHomeDir(env), ".config");
  return join(base, "opencode", "opencode.json");
}

/**
 * Plugin entry for a given CLI directory, in whichever layout the CLI
 * actually ships (#436): `src/cli/` sits beside `src/plugin/index.ts`,
 * but the shipped bundle `dist/cli/index.js` sits beside
 * `dist/plugin/index.js` — hardcoding `index.ts` returned a phantom
 * path from dist. Prefer the `.ts` candidate when it exists (src
 * layout and packed tarballs that include both), else the `.js`
 * candidate when it exists (dist layout), else fall back to the
 * historical `.ts` default so the return value stays deterministic
 * for a not-yet-built tree. (`doctor` itself uses search locations,
 * not this helper — it is the exported default for consumers.)
 */
export function pluginPathForCliDir(cliDir: string): string {
  const tsCandidate = join(cliDir, "..", "plugin", "index.ts");
  if (existsSync(tsCandidate)) return tsCandidate;
  const jsCandidate = join(cliDir, "..", "plugin", "index.js");
  if (existsSync(jsCandidate)) return jsCandidate;
  return tsCandidate;
}

/** Plugin entry beside this CLI module, resolved for its own layout (#436). */
export function defaultPluginPath(): string {
  return pluginPathForCliDir(dirname(fileURLToPath(import.meta.url)));
}

export interface InvalidPluginCandidate {
  path: string;
  reason: string;
}

export interface DoctorInfo {
  opencode: string;
  bun: string;
  node: string; nodeProbe?: VersionProbeResult | undefined; nodeCompat?: string | undefined;
  configPath: string;
  configFound: boolean;
  configError: string | null;
  experimental: ExperimentalConfig;
  pluginPath?: string;
  pluginFound?: boolean;
  /** Discriminated probe result when available (drives the opencode WARN line). */
  opencodeProbe?: VersionProbeResult;
  /** Project-level opencode.json (README setup location), when a project dir is known. */
  projectConfigPath?: string;
  projectConfigFound?: boolean;
  projectConfigError?: string | null;
  /** `OPENCODE_CONFIG_CONTENT` is set, and why it could not be read, if so. */
  inlineConfigFound?: boolean;
  inlineConfigError?: string | null;
  /** Every plugin location searched, in order (debuggability for #142). */
  pluginLocations?: readonly string[];
  /** Why a found plugin candidate was rejected (empty file / directory), if any. */
  pluginInvalidReason?: string;
  /** Every invalid plugin candidate found across the full search (#541). */
  pluginInvalidCandidates?: readonly InvalidPluginCandidate[];
  /** process.cwd() failure message (deleted cwd, #145); project checks degrade to WARN. */
  cwdError?: string | null;
  /** Git probe outcome (#447), discriminated like the opencode probe. */
  gitProbe?: VersionProbeResult;
  /** Display form of the git probe (mirrors `opencode`), when available. */
  git?: string;
  /** Store root probed for writability (#447); absent when not probed. */
  storePath?: string;
  /** Whether the store root (or its nearest existing ancestor) is writable. */
  storeWritable?: boolean;
  /** Why the store probe failed (unwritable, bad XDG, ...), if it did. */
  storeError?: string | null;
  /** Resolved `opencode-teamwork` executable found on PATH, or null when absent (#1343). */
  cliPath?: string | null;
  /** Raw `opencode debug agents --standalone` stdout used for the shipped-agent check (#1343); null when the probe failed. */
  agentsCatalog?: string | null;
  /** Present legacy `~/.config/opencode/teamwork.json` path (#1343). */
  legacyTeamworkConfigPath?: string;
  /** Unsupported `mode`/`sandbox` config keys found in opencode.json (#1346). */
  unsupportedConfigKeys?: readonly string[];
  /** External MCP servers declared in OpenCode config (#1349). */
  externalMcpDeclared?: boolean;
  /** Extra plugins declared in OpenCode config (#1349). */
  extraPluginsDeclared?: boolean;
}

/**
 * Discriminated version-probe outcome (#143/#151/#152): a missing binary, a
 * broken/rate-limited binary, a hang, a signal death and output that fails to parse
 * must never collapse into one another (or into a false "ok").
 */
export type VersionProbeResult =
  // #1312: additive optional `cleanupLeakedPath` names the supervisor temp
  // dir that leaked when its removal failed; probe semantics are unchanged.
  | { status: "ok"; version: string; cleanupLeakedPath?: string }
  | { status: "not_found"; cleanupLeakedPath?: string }
  | { status: "failed"; exitCode: number | null; stderrFirstLine: string; cleanupLeakedPath?: string }
  | { status: "timeout"; cleanupLeakedPath?: string }
  | { status: "signal"; signal: string; cleanupLeakedPath?: string }
  | { status: "unparsed"; output: string; cleanupLeakedPath?: string };

// Anchored, digit-bounded version shape (CodeQL js/polynomial-redos): the
// prefix class is disjoint from digits, digit groups are capped and
// dot-separated, and the optional suffix starts with a fixed separator, so
// matching is linear in the (already first-line, additionally 256-char
// capped) probe output. Leading-zero validation for each numeric group is
// done in matchVersionToken so the regular expression stays simple.
const VERSION_TOKEN_PATTERN =
  /^[^\d]{0,32}(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z][0-9A-Za-z.-]{0,31}))?(?:\+([0-9A-Za-z][0-9A-Za-z.-]{0,31}))?$/;

function isSemverNumberPart(part: string | undefined): boolean {
  return part !== undefined && (part === "0" || !part.startsWith("0"));
}

function matchVersionToken(text: string): RegExpExecArray | null {
  const match = VERSION_TOKEN_PATTERN.exec(text);
  if (match === null) return null;
  if (
    !isSemverNumberPart(match[1]) ||
    !isSemverNumberPart(match[2]) ||
    !isSemverNumberPart(match[3])
  ) {
    return null;
  }
  return match;
}

function isVersionLine(line: string): boolean {
  return matchVersionToken(line.slice(0, 256)) !== null;
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/** Verified host baseline (README/GROUND_TRUTH §9) and the bun engines floor (package.json). */
export const VERIFIED_OPENCODE_VERSION = "2.6.7";
export const MINIMUM_BUN_VERSION = "1.4.4";

function parseVersionTriple(text: string): readonly [number, number, number] | null {
  const match = /(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(text);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(text: string, floor: readonly [number, number, number]): boolean {
  const parsed = parseVersionToken(text);
  if (parsed === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const got = parsed.triple[i] ?? 0;
    const want = floor[i] ?? 0;
    if (got !== want) return got > want;
  }
  return !(parsed.suffix?.startsWith("-") ?? false);
}

/**
 * #386: a JSON parser error quotes a snippet of the input (Bun:
 * `Unexpected identifier "SECRET…"`), and doctor output is pasted into
 * issues/logs — never echo parser text. Recognizable parser messages
 * collapse to a generic "invalid JSON"; everything else is bounded-echoed.
 */
function safeConfigErrorText(error: string): string {
  if (/JSON Parse error|Unexpected (identifier|token|string|number|character)|SyntaxError/i.test(error)) {
    return "invalid JSON";
  }
  return safeBoundedEcho(error);
}

/** Attach the #1312 leaked supervisor temp dir, when cleanup failed, without changing probe semantics. */
function withCleanupLeakedPath(result: VersionProbeResult, leaked: string | undefined): VersionProbeResult {
  return leaked === undefined ? result : { ...result, cleanupLeakedPath: leaked };
}

/** #1312: preserve the additive leaked-path signal through normalization. */
function leakedPathFromRecord(rec: Record<string, unknown>): string | undefined {
  const leaked = rec["cleanupLeakedPath"];
  return typeof leaked === "string" && leaked !== "" ? leaked : undefined;
}

function normalizeRecordProbe(rec: Record<string, unknown>): VersionProbeResult {
  const leaked = leakedPathFromRecord(rec);
  switch (rec["status"]) {
    case "ok":
      if (typeof rec["version"] === "string") {
        return withCleanupLeakedPath({ status: "ok", version: rec["version"] }, leaked);
      }
      break;
    case "not_found":
      return withCleanupLeakedPath({ status: "not_found" }, leaked);
    case "failed":
      return withCleanupLeakedPath(
        {
          status: "failed",
          exitCode: typeof rec["exitCode"] === "number" ? rec["exitCode"] : null,
          stderrFirstLine: typeof rec["stderrFirstLine"] === "string" ? rec["stderrFirstLine"] : "",
        },
        leaked,
      );
    case "timeout":
      return withCleanupLeakedPath({ status: "timeout" }, leaked);
    case "signal":
      if (typeof rec["signal"] === "string") {
        return withCleanupLeakedPath({ status: "signal", signal: rec["signal"] }, leaked);
      }
      break;
    case "unparsed":
      return withCleanupLeakedPath(
        { status: "unparsed", output: typeof rec["output"] === "string" ? rec["output"] : "" },
        leaked,
      );
    default:
      break;
  }
  return withCleanupLeakedPath({ status: "unparsed", output: "" }, leaked);
}

function normalizeStringProbe(raw: string): VersionProbeResult {
  const line = firstLine(raw);
  if (line === "" || line === "not found") return { status: "not_found" };
  return isVersionLine(line) ? { status: "ok", version: line } : { status: "unparsed", output: line };
}

/** Normalize a legacy string probe / thrown-probe outcome into the discriminated shape. */
export function normalizeProbeResult(raw: unknown): VersionProbeResult {
  if (typeof raw === "object" && raw !== null && "status" in raw) {
    return normalizeRecordProbe(raw as Record<string, unknown>);
  }
  if (typeof raw === "string") return normalizeStringProbe(raw);
  return { status: "unparsed", output: "" };
}

function probeStderrSuffix(probe: { stderrFirstLine: string }): string {
  return probe.stderrFirstLine !== "" ? `: ${safeBoundedEcho(probe.stderrFirstLine)}` : "";
}

function probeDisplayLine(probe: VersionProbeResult, label = "opencode"): string {
  // #387: every interpolated fragment is bounded-echoed — an injected or
  // trojan-shaped probe must not flood/corrupt pasted doctor output.
  switch (probe.status) {
    case "ok":
      return `${label}: ${safeBoundedEcho(probe.version)}`;
    case "not_found":
      return `${label}: not found`;
    case "failed":
      return `${label}: failed exit=${probe.exitCode ?? "unknown"}${probeStderrSuffix(probe)}`;
    case "timeout":
      return `${label}: timeout (version probe exceeded its time budget)`;
    case "signal":
      return `${label}: terminated by signal ${safeBoundedEcho(probe.signal)}`;
    case "unparsed":
      return `${label}: unparsed version output: ${probe.output !== "" ? safeBoundedEcho(probe.output) : "(empty)"}`;
  }
}

/** #1312: leaked supervisor temp dirs carried on any probe result, de-duplicated in probe order. */
function probeCleanupLeakedPaths(info: DoctorInfo): string[] {
  const paths: string[] = [];
  for (const probe of [info.opencodeProbe, info.gitProbe, info.nodeProbe]) {
    const leaked = probe?.cleanupLeakedPath;
    if (typeof leaked === "string" && leaked !== "" && !paths.includes(leaked)) paths.push(leaked);
  }
  return paths;
}

function doctorGitLines(info: DoctorInfo): string[] {
  if (info.gitProbe !== undefined) return [probeDisplayLine(info.gitProbe, "git")];
  if (info.git !== undefined) return [`git: ${boundedEcho(info.git)}`];
  return [];
}

function doctorConfigHeaderLines(info: DoctorInfo): string[] {
  const lines = [
    `config: ${escapeControlChars(info.configPath)} (${info.configFound ? "found" : "not found"})`,
  ];
  if (info.projectConfigPath !== undefined) {
    lines.push(
      `project config: ${escapeControlChars(info.projectConfigPath)} (${info.projectConfigFound === true ? "found" : "not found"})`,
    );
  }
  return lines;
}

function doctorConfigErrorLines(info: DoctorInfo): string[] {
  const lines: string[] = [];
  if (info.configError !== null && info.configError !== undefined) {
    lines.push(`config error: ${safeConfigErrorText(info.configError)}`);
  }
  if (info.projectConfigError !== null && info.projectConfigError !== undefined) {
    lines.push(`project config error: ${safeConfigErrorText(info.projectConfigError)}`);
  }
  if (info.inlineConfigFound === true) lines.push("inline config: OPENCODE_CONFIG_CONTENT (set)");
  if (info.inlineConfigError !== null && info.inlineConfigError !== undefined) {
    lines.push(`inline config error: ${safeConfigErrorText(info.inlineConfigError)}`);
  }
  lines.push(
    `experimental.todo: ${String(info.experimental.todo)}`,
    `experimental.subagent_depth: ${String(info.experimental.subagentDepth)}`,
  );
  return lines;
}

function doctorSearchedLocations(info: DoctorInfo): readonly string[] | undefined {
  return info.pluginLocations !== undefined && info.pluginLocations.length > 0 ? info.pluginLocations : undefined;
}

function doctorPluginPathLine(info: DoctorInfo, pluginPath: string): string {
  if (info.pluginFound === true) return `plugin: ${escapeControlChars(pluginPath)} (found)`;
  if (info.pluginInvalidReason !== undefined) {
    return `plugin: ${escapeControlChars(pluginPath)} (invalid: ${safeBoundedEcho(info.pluginInvalidReason)})`;
  }
  return `plugin: ${escapeControlChars(pluginPath)} (not found)`;
}

function doctorPluginLines(info: DoctorInfo): string[] {
  const lines: string[] = [];
  const searched = doctorSearchedLocations(info);
  if (info.pluginPath !== undefined) {
    lines.push(doctorPluginPathLine(info, info.pluginPath));
  } else if (searched !== undefined) {
    lines.push("plugin: none found in the searched locations");
  }
  if (searched !== undefined) {
    lines.push(`plugin searched: ${escapeControlChars(searched.join("; "))}`);
  }
  return lines;
}

function doctorStoreLine(info: DoctorInfo): string[] {
  const hasStore =
    info.storePath !== undefined ||
    (info.storeError !== null && info.storeError !== undefined) ||
    info.storeWritable !== undefined;
  if (!hasStore) return [];
  const storeText = info.storePath !== undefined ? safeBoundedEcho(info.storePath) : "(unavailable)";
  const writableText = info.storeWritable === true ? "writable" : "not writable";
  return [`store: ${storeText} (${writableText})`];
}

function doctorCwdWarnLines(info: DoctorInfo): string[] {
  if (info.cwdError === null || info.cwdError === undefined || info.cwdError === "") return [];
  return [
    `WARN: cannot determine current working directory: ${safeBoundedEcho(info.cwdError)} (project config and plugin checks degraded; doctor still exits 0)`,
  ];
}

function doctorOpencodeWarnLines(info: DoctorInfo): string[] {
  const probe = info.opencodeProbe;
  if (probe === undefined) {
    return info.opencode === "not found"
      ? ["WARN: opencode not found on PATH (install OpenCode; doctor still exits 0)"]
      : [];
  }
  switch (probe.status) {
    case "not_found":
      return ["WARN: opencode not found on PATH (install OpenCode; doctor still exits 0)"];
    case "failed":
      return [
        `WARN: opencode --version failed (exit ${probe.exitCode ?? "unknown"}${probeStderrSuffix(probe)}; binary present but not reporting a version; doctor still exits 0)`,
      ];
    case "timeout":
      return ["WARN: opencode --version timed out (binary present but hung; doctor still exits 0)"];
    case "signal":
      return [
        `WARN: opencode --version terminated by signal ${safeBoundedEcho(probe.signal)} (doctor still exits 0)`,
      ];
    case "unparsed":
      return [
        `WARN: opencode --version output is not a recognizable version: ${probe.output !== "" ? safeBoundedEcho(probe.output) : "(empty)"} (doctor still exits 0)`,
      ];
    case "ok":
      return [];
  }
}

function doctorOpencodeBaselineWarnLines(info: DoctorInfo): string[] {
  const probe = info.opencodeProbe;
  let opencodeVersionText: string | undefined;
  if (probe?.status === "ok") opencodeVersionText = probe.version;
  else if (probe === undefined && info.opencode !== "not found") opencodeVersionText = info.opencode;
  if (opencodeVersionText === undefined) return [];
  const parsedVersion = parseVersionToken(opencodeVersionText);
  const baselineVersion = parseVersionToken(VERIFIED_OPENCODE_VERSION);
  // #861: a prerelease/build suffix is not the stable verified baseline.
  const matchesBaseline =
    parsedVersion !== null &&
    baselineVersion !== null &&
    parsedVersion.suffix === baselineVersion.suffix &&
    parsedVersion.triple.join(".") === baselineVersion.triple.join(".");
  if (matchesBaseline) return [];
  return [
    `WARN: opencode version ${safeBoundedEcho(opencodeVersionText)} does not match the verified v${VERIFIED_OPENCODE_VERSION} baseline (host contract unverified for this version; doctor still exits 0)`,
  ];
}

function doctorLeakWarnLines(info: DoctorInfo): string[] {
  // #1312: a probe whose supervisor temp dir could not be removed leaks it
  // for good; name the path so the operator can remove it manually.
  return probeCleanupLeakedPaths(info).map(
    (leaked) =>
      `WARN: version probe temporary directory cleanup failed; leaked path: ${safeBoundedEcho(leaked)} (remove it manually; doctor still exits 0)`,
  );
}

function doctorBunWarnLines(info: DoctorInfo): string[] {
  // #354: name a missing/too-old bun (engines floor).
  if (info.bun === "not found" || info.bun.trim() === "") {
    return [`WARN: bun not found (requires bun >=${MINIMUM_BUN_VERSION} per package engines; doctor still exits 0)`];
  }
  if (!isVersionAtLeast(info.bun, [1, 4, 4])) {
    return [
      `WARN: bun version ${safeBoundedEcho(info.bun)} is below the required >=${MINIMUM_BUN_VERSION} (package.json engines floor; doctor still exits 0)`,
    ];
  }
  return [];
}

function doctorGitWarnLines(info: DoctorInfo): string[] {
  // #447: git breakage is a primary failure mode for pin/workspaces.
  const gitProbe = info.gitProbe;
  if (gitProbe === undefined) {
    return info.git === "not found"
      ? ["WARN: git not found on PATH (install git; doctor still exits 0)"]
      : [];
  }
  switch (gitProbe.status) {
    case "not_found":
      return ["WARN: git not found on PATH (install git; doctor still exits 0)"];
    case "failed":
      return [
        `WARN: git --version failed (exit ${gitProbe.exitCode ?? "unknown"}${probeStderrSuffix(gitProbe)}; doctor still exits 0)`,
      ];
    case "timeout":
      return ["WARN: git --version timed out (doctor still exits 0)"];
    case "signal":
      return [`WARN: git --version terminated by signal ${safeBoundedEcho(gitProbe.signal)} (doctor still exits 0)`];
    case "unparsed":
      return [
        `WARN: git --version output is not a recognizable version: ${gitProbe.output !== "" ? safeBoundedEcho(gitProbe.output) : "(empty)"} (doctor still exits 0)`,
      ];
    case "ok":
      return [];
  }
}

function doctorStoreWarnLines(info: DoctorInfo): string[] {
  if (info.storeWritable !== false) return [];
  const storeText = info.storePath !== undefined ? ` at ${safeBoundedEcho(info.storePath)}` : "";
  const reasonText =
    info.storeError !== null && info.storeError !== undefined && info.storeError !== ""
      ? `: ${safeBoundedEcho(info.storeError)}`
      : "";
  return [`WARN: store${storeText} is not writable${reasonText} (doctor still exits 0)`];
}

function doctorConfigWarnLines(info: DoctorInfo): string[] {
  const lines: string[] = [];
  if (info.configError !== null && info.configError !== undefined) {
    lines.push(
      `WARN: opencode config error at ${escapeControlChars(info.configPath)}: ${safeConfigErrorText(info.configError)} (doctor still exits 0)`,
    );
  }
  if (info.projectConfigError !== null && info.projectConfigError !== undefined && info.projectConfigPath !== undefined) {
    lines.push(
      `WARN: project opencode config error at ${escapeControlChars(info.projectConfigPath)}: ${safeConfigErrorText(info.projectConfigError)} (doctor still exits 0)`,
    );
  }
  if (info.inlineConfigError !== null && info.inlineConfigError !== undefined) {
    lines.push(`WARN: OPENCODE_CONFIG_CONTENT could not be read: ${safeConfigErrorText(info.inlineConfigError)} (doctor still exits 0)`);
  }
  if (!(info.configFound || info.projectConfigFound === true || info.inlineConfigFound === true)) {
    const where =
      info.projectConfigPath !== undefined
        ? ` (searched ${escapeControlChars(info.configPath)} and ${escapeControlChars(info.projectConfigPath)})`
        : "";
    lines.push(`WARN: opencode config not found${where} (experimental values unknown; doctor still exits 0)`);
    return lines;
  }
  if (info.experimental.todo !== true) {
    lines.push(
      `WARN: experimental.todo is ${String(info.experimental.todo)} (expected true per README setup; doctor still exits 0)`,
    );
  }
  if (info.experimental.subagentDepth !== 2) {
    lines.push(
      `WARN: experimental.subagent_depth is ${String(info.experimental.subagentDepth)} (expected 2 per README setup; doctor still exits 0)`,
    );
  }
  return lines;
}

function doctorInvalidCandidates(info: DoctorInfo): readonly InvalidPluginCandidate[] {
  if (info.pluginInvalidCandidates !== undefined && info.pluginInvalidCandidates.length > 0) {
    return info.pluginInvalidCandidates;
  }
  if (info.pluginInvalidReason !== undefined && info.pluginPath !== undefined) {
    return [{ path: info.pluginPath, reason: info.pluginInvalidReason }];
  }
  return [];
}

function doctorPluginWarnLines(info: DoctorInfo): string[] {
  const invalidCandidates = doctorInvalidCandidates(info);
  if (invalidCandidates.length > 0) {
    return invalidCandidates.map(
      (candidate) =>
        `WARN: plugin at ${escapeControlChars(candidate.path)} is invalid: ${safeBoundedEcho(candidate.reason)} (doctor still exits 0)`,
    );
  }
  const searched = doctorSearchedLocations(info);
  if ((info.pluginPath !== undefined || searched !== undefined) && info.pluginFound !== true) {
    const searchedSuffix =
      searched !== undefined ? ` (searched: ${escapeControlChars(searched.join("; "))})` : "";
    return [`WARN: plugin entry not found${searchedSuffix} (doctor still exits 0)`];
  }
  return [];
}

function doctorUnsupportedConfigWarnLines(info: DoctorInfo): string[] {
  if (info.unsupportedConfigKeys === undefined) return [];
  return info.unsupportedConfigKeys.map(
    (key) =>
      `WARN: unsupported config key "${key}" — OpenCode v2.6.7 has no host mode/sandbox API; use agent frontmatter permissions, --auto, and workspace:"share"|"branch" isolation instead.`,
  );
}

function doctorTrustBoundaryLines(info: DoctorInfo): string[] {
  if (info.externalMcpDeclared !== true && info.extraPluginsDeclared !== true) return [];
  return [
    "INFO: trust boundary — OpenCode config declares external MCP servers or extra plugins; swarm workers inherit host/project plugins and MCP servers unless isolateWorkers: true is enabled (v2.6.7 boundary: best-effort MCP denial via permission.evaluate only; session.create does not strip plugins/MCP).",
  ];
}

function doctorInstallWarnLines(info: DoctorInfo): string[] {
  const lines: string[] = [];
  if (info.cliPath === null) {
    lines.push(
      'WARN: opencode-teamwork CLI not found on PATH — run "bun add -g @heretek-ai/opencode-teamwork-v2" (or "bun link" in a checkout).',
    );
  }
  if (info.agentsCatalog === null) {
    lines.push(
      "WARN: OpenCode agent catalog could not be verified (opencode debug agents probe unavailable or failed) — shipped teamwork agents were not checked.",
    );
  } else if (info.agentsCatalog !== undefined) {
    const present = catalogAgentIds(info.agentsCatalog);
    const missing = TEAMWORK_AGENT_IDS.filter((id) => !present.includes(id));
    if (missing.length > 0) {
      lines.push(
        `WARN: missing teamwork agents in OpenCode catalog (${missing.join(", ")}) — upgrade to a release with agent.transform or copy agents/*.md into ~/.config/opencode/agents/.`,
      );
    } else if (present.includes("teamwork")) {
      lines.push(
        "INFO: /teamwork agent health: Sentinel agent `teamwork` is present in the OpenCode catalog; plugin setup attempts /teamwork TUI registration via ctx.command.transform, but command registration itself is not probed here (headless opencode run uses the teamwork_start tool, not slash expansion).",
      );
    }
  }
  if (info.legacyTeamworkConfigPath !== undefined) {
    lines.push(
      "WARN: stale legacy ~/.config/opencode/teamwork.json detected (unused by v1.3+; safe to archive or remove).",
    );
  }
  return lines;
}

export function doctorLines(info: DoctorInfo): string[] {
  const lines = [
    info.opencodeProbe !== undefined ? probeDisplayLine(info.opencodeProbe) : `opencode: ${boundedEcho(info.opencode)}`,
    `bun: ${boundedEcho(info.bun)}`,
    ...doctorNodeLines(info),
    ...doctorGitLines(info),
    ...doctorConfigHeaderLines(info),
    ...doctorConfigErrorLines(info),
    ...doctorPluginLines(info),
    ...doctorStoreLine(info),
    ...doctorCwdWarnLines(info),
    ...doctorOpencodeWarnLines(info),
    ...doctorNodeWarnLines(info),
    ...doctorLeakWarnLines(info),
    ...doctorOpencodeBaselineWarnLines(info),
    ...doctorBunWarnLines(info),
    ...doctorGitWarnLines(info),
    ...doctorStoreWarnLines(info),
    ...doctorConfigWarnLines(info),
    ...doctorPluginWarnLines(info),
    ...doctorInstallWarnLines(info),
    ...doctorUnsupportedConfigWarnLines(info),
    ...doctorTrustBoundaryLines(info),
  ];
  return lines.map((line) => escapeControlChars(line));
}

/**
 * Bare-name probe resolution is core's trusted-dir discipline
 * (`resolveTrustedExecutable`; see `defaultVersionProbe`): the
 * #445 absolute-only walk that lived here was superseded by #342/#347
 * (tmpdir/PATH shadows are refused, not merely deprioritised).
 */
/**
 * Buffer ceiling for version probes (#431). Real `--version` output is one
 * short line, but wrapper binaries may log banners before it; 16MiB
 * (mirroring core's git cap) tolerates chatty wrappers while bounding
 * probe memory. Overflow past the cap is reported as an ENOBUFS failure
 * below — spawnSync kills the child on overflow, so without that ordering
 * a spewing-but-healthy binary was mislabeled "terminated by signal".
 */
const PROBE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Probe supervisor (#452): a tiny standalone script run via
 * `process.execPath` that spawns the probe target async and settles on
 * the target's `exit` — NOT on pipe EOF/`close`. A daemonized grandchild
 * inheriting the target's stdout pipe keeps that pipe open after the
 * direct child printed its version and exited; a plain `spawnSync`
 * waits for EOF, burns the full timeout, and discards the good version.
 * The supervisor does not inherit into the grandchild (the grandchild
 * inherits only the target's pipes), exits as soon as the target exits
 * (+ a short drain grace), and returns promptly with captured output.
 * It enforces the same timeout SIGKILL (#152) and per-stream byte cap
 * (#431, overflow kills the target), reporting one JSON line with base64
 * streams (#852: JSON escaping expands 16MiB NUL to ~96MiB > maxBuffer).
 * #1025: overflow is only armed while the direct child is still running;
 * a background grandchild flooding stdout during the post-exit drain grace
 * must not override the direct child's exit status with false ENOBUFS.
 * Written to a fresh 0600 temp dir per probe, removed afterwards; if it
 * cannot run, the caller falls back to the direct spawnSync path.
 */
const PROBE_SUPERVISOR_SOURCE = String.raw`
import { spawn } from "node:child_process";
const argv = process.argv.slice(2);
const cmd = argv[0];
const timeoutMs = Number(argv[1]);
const maxBytes = Number(argv[2]);
const args = argv.slice(3);
const stdoutChunks = [];
const stderrChunks = [];
let outBytes = 0;
let errBytes = 0;
let overflow = false;
let exited = false;
let timedOut = false;
let errorCode = null;
let errorMessage = "";
let done = false;
function killTarget() {
  try { child.kill("SIGKILL"); } catch (killError) { void killError; }
}
function finish(code, signal) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  try { child.stdout.destroy(); } catch (destroyError) { void destroyError; }
  try { child.stderr.destroy(); } catch (destroyError) { void destroyError; }
  process.stdout.write(JSON.stringify({ status: code, signal: signal, timedOut: timedOut, overflow: overflow, errorCode: errorCode, errorMessage: errorMessage, stdoutBase64: Buffer.concat(stdoutChunks).toString("base64"), stderrBase64: Buffer.concat(stderrChunks).toString("base64") }) + "\n");
}
let child;
try {
  child = spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
} catch (spawnError) {
  errorCode = spawnError && spawnError.code ? String(spawnError.code) : "ERR";
  errorMessage = String(spawnError && spawnError.message ? spawnError.message : spawnError);
  child = { kill: function () {}, stdout: { destroy: function () {} }, stderr: { destroy: function () {} } };
  finish(null, null);
  process.exit(0);
}
const timer = setTimeout(function () { timedOut = true; killTarget(); }, timeoutMs);
child.on("error", function (err) {
  errorCode = err && err.code ? String(err.code) : "ERR";
  errorMessage = String(err && err.message ? err.message : err);
  finish(null, null);
});
child.stdout.on("data", function (chunk) {
  outBytes += chunk.length;
  if (outBytes <= maxBytes) { stdoutChunks.push(chunk); }
  else if (!exited && !overflow) { overflow = true; killTarget(); }
});
child.stderr.on("data", function (chunk) {
  errBytes += chunk.length;
  if (errBytes <= maxBytes) { stderrChunks.push(chunk); }
  else if (!exited && !overflow) { overflow = true; killTarget(); }
});
child.on("exit", function (code, signal) {
  exited = true; clearTimeout(timer);
  setTimeout(function () { finish(code, signal); }, 25);
});
`;

function cleanupSupervisorDir(dir: string | undefined): string | undefined {
  if (dir === undefined) return undefined;
  try {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  } catch {
    // #1312: surface the leaked dir on the result (doctor WARN names it)
    // instead of voiding the failure while the probe reports ok.
    return dir;
  }
}

function parseSupervisorReport(stdout: unknown): Record<string, unknown> | null {
  const outText = typeof stdout === "string" ? stdout : "";
  const lastLine = outText.trim().split("\n").pop() ?? "";
  let report: unknown;
  try {
    report = JSON.parse(lastLine) as unknown;
  } catch {
    return null;
  }
  if (typeof report !== "object" || report === null) return null;
  return report as Record<string, unknown>;
}

function nonEmptyStringField(rec: Record<string, unknown>, key: string): string | null {
  const value = rec[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function decodedReportField(rec: Record<string, unknown>, key: string): string {
  const value = rec[key];
  return Buffer.from(typeof value === "string" ? value : "", "base64").toString("utf8");
}

function overflowReportResult(
  rec: Record<string, unknown>,
  reportStdout: string,
): VersionProbeResult {
  // #1025: when the direct child exits cleanly with a parseable version
  // line, a background grandchild flooding stdout past the cap (possibly
  // before the exit event is delivered) must not turn the good exit into
  // a false ENOBUFS failure. A killed/signalled or version-less output
  // still fails closed as ENOBUFS below.
  const overflowStatus = typeof rec["status"] === "number" ? rec["status"] : null;
  const overflowSignal = rec["signal"];
  const cleanExit =
    overflowStatus === 0 &&
    (overflowSignal === null || overflowSignal === undefined || overflowSignal === "");
  const versionLine = firstLine(reportStdout.slice(0, 512));
  if (cleanExit && isVersionLine(versionLine)) {
    return { status: "ok", version: versionLine };
  }
  return { status: "failed", exitCode: null, stderrFirstLine: "output exceeded buffer limit (ENOBUFS)" };
}

function classifySupervisorReport(rec: Record<string, unknown>): VersionProbeResult {
  if (rec["timedOut"] === true) return { status: "timeout" };
  if (rec["errorCode"] === "ENOENT") return { status: "not_found" };
  const reportStdout = decodedReportField(rec, "stdoutBase64");
  if (rec["overflow"] === true) return overflowReportResult(rec, reportStdout);
  const signal = nonEmptyStringField(rec, "signal");
  if (signal !== null) return { status: "signal", signal };
  const errorCode = nonEmptyStringField(rec, "errorCode");
  if (errorCode !== null) {
    const message = typeof rec["errorMessage"] === "string" ? rec["errorMessage"] : errorCode;
    return { status: "failed", exitCode: null, stderrFirstLine: firstLine(message) };
  }
  const status = typeof rec["status"] === "number" ? rec["status"] : null;
  if (status !== 0) {
    return {
      status: "failed",
      exitCode: status,
      stderrFirstLine: firstLine(decodedReportField(rec, "stderrBase64")),
    };
  }
  const line = firstLine(reportStdout);
  return isVersionLine(line) ? { status: "ok", version: line } : { status: "unparsed", output: line };
}

function runSupervisorProbe(
  dir: string,
  resolvedCommand: string,
  args: readonly string[],
  timeoutMs: number,
): VersionProbeResult | null {
  const scriptPath = join(dir, "probe.mjs");
  writeFileSync(scriptPath, PROBE_SUPERVISOR_SOURCE, { mode: 0o600 });
  const result = spawnSync(
    process.execPath,
    [scriptPath, resolvedCommand, String(timeoutMs), String(PROBE_MAX_BUFFER_BYTES), ...args],
    {
      timeout: timeoutMs + 5000,
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER_BYTES * 4 + 1024 * 1024,
      encoding: "utf8",
      shell: false,
    },
  );
  const spawnErrCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (spawnErrCode === "ENOBUFS") {
    return { status: "failed", exitCode: null, stderrFirstLine: "output exceeded buffer limit (ENOBUFS)" };
  }
  const report = parseSupervisorReport(result.stdout);
  if (report === null) return null;
  return classifySupervisorReport(report);
}

/**
 * Run the probe target under {@link PROBE_SUPERVISOR_SOURCE} and map its
 * JSON report onto the discriminated probe result (same ordering as the
 * direct path: timeout > not_found > ENOBUFS > signal > error > exit
 * code > parse). The result is null only when the supervisor could not run; transport
 * ENOBUFS (#852) fails closed instead of falling back to direct spawnSync. A temp dir
 * that survives cleanup is reported as `cleanupLeakedPath` (#1312, never voided).
 */
function probeViaSupervisor(
  resolvedCommand: string,
  args: readonly string[],
  timeoutMs: number,
): { result: VersionProbeResult | null; cleanupLeakedPath?: string } {
  let dir: string | undefined;
  let outcome: VersionProbeResult | null = null;
  let cleanupLeakedPath: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "tw-probe-"));
    outcome = runSupervisorProbe(dir, resolvedCommand, args, timeoutMs);
  } catch {
    outcome = null;
  } finally {
    cleanupLeakedPath = cleanupSupervisorDir(dir);
  }
  return cleanupLeakedPath === undefined ? { result: outcome } : { result: outcome, cleanupLeakedPath };
}

function resolveProbeTarget(command: string): string | null {
  // #347: never spawn by bare PATH name. An absolute path is explicit
  // (caller-chosen, trusted by construction); a bare name resolves only
  // through core's trusted-dir discipline (#342) — a PATH-shadow trojan
  // is skipped, never executed, and cannot forge a healthy verdict.
  // Slash-relative names (e.g. `./tool`) resolve to null -> not_found.
  if (isAbsolute(command)) return command;
  return resolveTrustedExecutable(command);
}

function runDirectProbe(
  target: string,
  args: readonly string[],
  timeoutMs: number,
): VersionProbeResult {
  const result = spawnSync(target, [...args], {
    timeout: timeoutMs,
    maxBuffer: PROBE_MAX_BUFFER_BYTES,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  // Order matters: a timed-out probe also carries a kill signal, and so
  // does a buffer-overflow kill — both must win over the signal branch.
  if (errCode === "ETIMEDOUT") return { status: "timeout" };
  if (errCode === "ENOENT") return { status: "not_found" };
  if (errCode === "ENOBUFS") {
    return { status: "failed", exitCode: null, stderrFirstLine: "output exceeded buffer limit (ENOBUFS)" };
  }
  if (result.signal !== null && result.signal !== undefined) {
    return { status: "signal", signal: result.signal };
  }
  if (result.error !== undefined) {
    return { status: "failed", exitCode: null, stderrFirstLine: firstLine(String(result.error.message)) };
  }
  if (result.status !== 0) {
    return {
      status: "failed",
      exitCode: result.status,
      stderrFirstLine: firstLine(typeof result.stderr === "string" ? result.stderr : ""),
    };
  }
  const line = firstLine(typeof result.stdout === "string" ? result.stdout : "");
  return isVersionLine(line) ? { status: "ok", version: line } : { status: "unparsed", output: line };
}

function caughtProbeFailure(message: string): VersionProbeResult {
  if (message.includes("ENOENT")) return { status: "not_found" };
  return { status: "failed", exitCode: null, stderrFirstLine: firstLine(message) };
}

export function defaultVersionProbe(
  command: string,
  args: readonly string[],
  timeoutMs = 5000,
): VersionProbeResult {
  const target = resolveProbeTarget(command);
  if (target === null) return { status: "not_found" };
  // #1312: a supervisor temp dir leaked on the supervised path stays named
  // on whichever result (supervised or direct fallback) is returned.
  let cleanupLeakedPath: string | undefined;
  const finish = (result: VersionProbeResult): VersionProbeResult =>
    withCleanupLeakedPath(result, cleanupLeakedPath);
  try {
    // #452: settle on child exit via the supervisor when available, so a
    // grandchild holding the stdout pipe cannot discard a good version;
    // resolution above already applied #342 trusted-dir discipline.
    const supervised = probeViaSupervisor(target, args, timeoutMs);
    cleanupLeakedPath = supervised.cleanupLeakedPath;
    if (supervised.result !== null) return finish(supervised.result);
    return finish(runDirectProbe(target, args, timeoutMs));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish(caughtProbeFailure(message));
  }
}

/** Injectable seam for tests / integration. */
export interface CliIO {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  projectDir?: string;
  env?: EnvMap;
  /** Legacy string returns are normalized (semver-ish => ok, "not found" => not_found). */
  probeVersion?: (command: string, args: readonly string[]) => VersionProbeResult | string;
  bunVersion?: string;
  nodeVersion?: string;
  configPath?: string;
  /** Project opencode.json override; defaults to <projectDir>/opencode.json. */
  projectConfigPath?: string;
  pluginPath?: string;
  /** process.cwd() failure carried from resolveIO (deleted cwd, #145). */
  cwdError?: string;
  /** Test seam for `opencode debug agents --standalone` output (#1343); undefined = probe when not using injected probeVersion. */
  agentsCatalog?: string | null;
  /** Test seam: override the control-queue wait timeout (ms; default 10000). */
  controlWaitMs?: number;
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

/** Board-lock status for one run dir (Tier 1A core contract, normalized defensively). */
export interface BoardLockStatus {
  state: "none" | "live" | "stale" | "unknown";
  lockPath: string;
  ownerPid: number | null;
}

/** Normalized stall report (Tier 3E §3.5 contract; core may not provide it yet). */
export interface StallReportSummary {
  stalled: boolean;
  cause?: string;
  waitingOn: string[];
  citeSeqs: number[];
  sinceSeq: number | null;
  summary: string;
}

/** Normalized model ref for workflow tiers (`provider/model[#variant]`). */
export interface TierModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** Inputs for the Tier 3E seam ops (runDir-based; env carries the XDG store option). */
export interface RunDirInput {
  projectDir: string;
  env: EnvMap;
}

/**
 * Team 1 core contract as assumed by this CLI (see header). Returns are
 * normalized defensively. Tier 3E additions (`resolveRunDir`, `listMembers`,
 * `getMember`, `landMemberWorkspace`, `markMemberKilled`, `loadRun`,
 * `detectStall`, `setWorkflowTier`) are optional in the seam: the default
 * adapter wires them from the real core when present (the last two land with
 * Tier 3E-A), and commands needing an absent op fail as a runtime ERROR
 * (exit 1) instead of breaking unrelated commands.
 */
export interface CoreSeam {
  createRun: (input: CreateRunInput) => unknown;
  listRuns: (input: ListRunsInput) => unknown;
  /** Tier 1A: { runs, corrupt } listing; preferred by status when the core provides it. */
  listRunsDetailed?: (input: ListRunsInput) => unknown;
  /** Tier 1A: board lock liveness for one run dir (#189 status surface). */
  boardLockStatus?: (runDir: string, input: { projectDir: string; env: EnvMap }) => unknown;
  readBoard: (runId: string, input: ReadBoardInput) => unknown;
  /** Tier 3E: resolve a runId to its run dir under --project (existing core seam). */
  resolveRunDir?: (input: { runId: string; projectDir: string; env: EnvMap }) => unknown;
  /** Tier 3E: member records in file order (array or {members} shape). */
  listMembers?: (runDir: string, input: RunDirInput) => unknown;
  /** #587: full registry ({version,members,channels}) for wake channel state. */
  loadMembers?: (runDir: string, input: RunDirInput) => unknown;
  /** Tier 3E: one member by name; absent members throw (kill maps that to exit 1). */
  getMember?: (runDir: string, name: string, input: RunDirInput) => unknown;
  /** #585: whitelisted member patch (author post receipts/state after a landed CLI post). */
  updateMember?: (
    runDir: string,
    name: string,
    patch: { lastPostSeq?: number; state?: string },
    input: RunDirInput,
  ) => unknown;
  /** Tier 3E: land guard check — { landed, commitsAhead } (refreshes first in core). */
  landMemberWorkspace?: (runDir: string, name: string, input: RunDirInput) => unknown;
  /** #524: mark a member workspace landed (CLI `land` surface). */
  markWorkspaceLanded?: (runDir: string, name: string, input: RunDirInput) => unknown;
  /** Tier 3E: set the cooperative killed flag (idempotent in core). */
  markMemberKilled?: (runDir: string, name: string, input: RunDirInput) => unknown;
  /** Tier 3E: load run.json (workflowTiers surface for `tiers --list`). */
  loadRun?: (runDir: string, input: RunDirInput) => unknown;
  /** Tier 3E-A contract: detectStall({members, board, doneSeq, channels?}, options?) -> StallReport. */
  detectStall?: (input: {
    members: unknown[];
    board: unknown[];
    doneSeq: number | null;
    channels?: readonly { name: string; archived?: boolean }[];
  }) => unknown;
  /** Tier 3E-A contract: setWorkflowTier(runDir, tier, ref|null, options?) -> ref|null. */
  setWorkflowTier?: (runDir: string, tier: string, ref: TierModelRef | null, input: RunDirInput) => unknown;
  /** #350: append a board message by runDir (post/wake). */
  appendBoardMessage?: (
    runDir: string,
    message: { from: string; text: string; channel?: string },
    input: RunDirInput,
  ) => unknown;
  /** #350: register a member by runDir (add; unbound — no host session). */
  addMember?: (
    runDir: string,
    member: {
      name: string;
      role?: string;
      parentMember?: string | null;
      workspace?: { mode: string };
      model?: TierModelRef;
    },
    input: RunDirInput,
  ) => unknown;
  /** #726: roll back a just-added member iff its stored record is unchanged. */
  removeAddedMember?: (runDir: string, expected: unknown, input: RunDirInput) => unknown;
  writeView?: (runId: string, view: unknown, input: { projectDir: string; env: EnvMap }) => unknown;
  writePlan?: (runId: string, plan: unknown, input: { projectDir: string; env: EnvMap }) => unknown;
  /** #448: stored-artifact validators for status (absent = undefined, corrupt throws). */
  loadView?: (runDir: string, input: RunDirInput) => unknown;
  loadPlan?: (runDir: string, input: RunDirInput) => unknown;
}

type StoreOptions = { xdgDataHome?: string };

type CoreCreateRunFn = (projectDir: string, options?: StoreOptions & { goal?: string }) => unknown;
type CoreListRunsFn = (projectDir: string, options?: StoreOptions) => unknown;
type CoreReadBoardFn = (runDir: string, sinceSeq?: number, options?: StoreOptions) => unknown;
type CoreResolveRunDirFn = (projectDir: string, runId: string, options?: StoreOptions) => string;
type CoreListRunsDetailedFn = (projectDir: string, options?: StoreOptions) => unknown;
type CoreBoardLockStatusFn = (runDir: string, options?: StoreOptions) => unknown;
type CoreListMembersFn = (runDir: string, options?: StoreOptions) => unknown;
type CoreGetMemberFn = (runDir: string, name: string, options?: StoreOptions) => unknown;
type CoreUpdateMemberFn = (
  runDir: string,
  name: string,
  patch: { lastPostSeq?: number; state?: string },
  options?: StoreOptions,
) => unknown;
type CoreMemberNameFn = (runDir: string, name: string, options?: StoreOptions) => unknown;
type CoreLoadRunFn = (runDir: string, options?: StoreOptions) => unknown;
type CoreDetectStallFn = (
  input: {
    members: unknown[];
    board: unknown[];
    doneSeq: number | null;
    channels?: readonly { name: string; archived?: boolean }[];
  },
  options?: StoreOptions & { now?: string },
) => unknown;
type CoreSetWorkflowTierFn = (
  runDir: string,
  tier: string,
  ref: TierModelRef | null,
  options?: StoreOptions,
) => unknown;
type CoreAppendBoardMessageFn = (
  runDir: string,
  message: { from: string; text: string; channel?: string },
  options?: StoreOptions,
) => unknown;
type CoreAddMemberFn = (
  runDir: string,
  member: Record<string, unknown>,
  options?: StoreOptions,
) => unknown;
type CoreRemoveAddedMemberFn = (runDir: string, expected: unknown, options?: StoreOptions) => unknown;
type CoreLoadArtifactFn = (runDir: string, options?: StoreOptions) => unknown;

function moduleFunction<T>(mod: Record<string, unknown>, name: string): T | undefined {
  const value = mod[name];
  return typeof value === "function" ? (value as T) : undefined;
}

function storeOptsForEnv(env: EnvMap): StoreOptions {
  const xdg = env["XDG_DATA_HOME"];
  // #990/#1048: the `~/.local/share` fallback follows injected env.HOME;
  // a relative ambient HOME fails closed in core.
  const fallbackXdg = storeFallbackXdg(env);
  return {
    xdgDataHome: typeof xdg === "string" && xdg.trim() !== "" ? xdg : fallbackXdg,
  };
}

function enrichRuns(rawRuns: unknown, readBoardFn: CoreReadBoardFn, opts: StoreOptions): unknown {
  if (!Array.isArray(rawRuns)) return rawRuns;
  // Team 1 RunHandle has no message count; enrich for `status` via readBoard length.
  return rawRuns.map((handle) => {
    const rec = asRecord(handle);
    const runDir = rec === null ? undefined : pickString(rec, ["runDir", "path", "dir"]);
    let messageCount: number | undefined;
    if (runDir !== undefined) {
      try {
        const messages = readBoardFn(runDir, 0, opts);
        messageCount = Array.isArray(messages) ? messages.length : undefined;
      } catch {
        // Per-run isolation: an unreadable board degrades its own count only.
        messageCount = undefined;
      }
    }
    return rec === null ? { messageCount } : { ...rec, messageCount };
  });
}

function coreFromInjected(injected: Record<string, unknown>): CoreSeam {
  const missing = ["createRun", "listRuns", "readBoard"].filter((n) => typeof injected[n] !== "function");
  if (missing.length > 0) {
    throw new Error(`core seam (injected): ${missing.join(", ")} not a function`);
  }
  const passThrough = <K extends keyof CoreSeam>(key: K): Partial<CoreSeam> =>
    typeof injected[key] === "function" ? ({ [key]: injected[key] } as Partial<CoreSeam>) : {};
  return {
    createRun: injected["createRun"] as CoreSeam["createRun"],
    listRuns: injected["listRuns"] as CoreSeam["listRuns"],
    ...(typeof injected["listRunsDetailed"] === "function"
      ? { listRunsDetailed: injected["listRunsDetailed"] as NonNullable<CoreSeam["listRunsDetailed"]> }
      : {}),
    ...(typeof injected["boardLockStatus"] === "function"
      ? { boardLockStatus: injected["boardLockStatus"] as NonNullable<CoreSeam["boardLockStatus"]> }
      : {}),
    ...passThrough("resolveRunDir"),
    ...passThrough("listMembers"),
    ...passThrough("loadMembers"),
    ...passThrough("getMember"),
    ...passThrough("updateMember"),
    ...passThrough("landMemberWorkspace"),
    ...passThrough("markWorkspaceLanded"),
    ...passThrough("markMemberKilled"),
    ...passThrough("loadRun"),
    ...passThrough("detectStall"),
    ...passThrough("setWorkflowTier"),
    ...passThrough("appendBoardMessage"),
    ...passThrough("addMember"),
    ...passThrough("removeAddedMember"),
    ...passThrough("loadView"),
    ...passThrough("loadPlan"),
    readBoard: injected["readBoard"] as CoreSeam["readBoard"],
  };
}

interface DefaultCoreFns {
  createRun: CoreCreateRunFn;
  listRuns: CoreListRunsFn;
  readBoard: CoreReadBoardFn;
  resolveRunDir: CoreResolveRunDirFn;
  listRunsDetailed: CoreListRunsDetailedFn | undefined;
  boardLockStatus: CoreBoardLockStatusFn | undefined;
  listMembers: CoreListMembersFn | undefined;
  loadMembers: CoreListMembersFn | undefined;
  getMember: CoreGetMemberFn | undefined;
  updateMember: CoreUpdateMemberFn | undefined;
  landMemberWorkspace: CoreMemberNameFn | undefined;
  markWorkspaceLanded: CoreMemberNameFn | undefined;
  markMemberKilled: CoreMemberNameFn | undefined;
  loadRun: CoreLoadRunFn | undefined;
  detectStall: CoreDetectStallFn | undefined;
  setWorkflowTier: CoreSetWorkflowTierFn | undefined;
  appendBoardMessage: CoreAppendBoardMessageFn | undefined;
  addMember: CoreAddMemberFn | undefined;
  removeAddedMember: CoreRemoveAddedMemberFn | undefined;
  loadView: CoreLoadArtifactFn | undefined;
  loadPlan: CoreLoadArtifactFn | undefined;
}

function resolveDefaultCoreFns(mod: Record<string, unknown>): DefaultCoreFns {
  const listMembers = moduleFunction<CoreListMembersFn>(mod, "listMembers");
  return {
    createRun: mod["createRun"] as CoreCreateRunFn,
    listRuns: mod["listRuns"] as CoreListRunsFn,
    readBoard: mod["readBoard"] as CoreReadBoardFn,
    resolveRunDir: mod["resolveRunDir"] as CoreResolveRunDirFn,
    listRunsDetailed: moduleFunction<CoreListRunsDetailedFn>(mod, "listRunsDetailed"),
    boardLockStatus: moduleFunction<CoreBoardLockStatusFn>(mod, "boardLockStatus"),
    listMembers: listMembers ?? moduleFunction<CoreListMembersFn>(mod, "loadMembers"),
    loadMembers: moduleFunction<CoreListMembersFn>(mod, "loadMembers"),
    getMember: moduleFunction<CoreGetMemberFn>(mod, "getMember"),
    updateMember: moduleFunction<CoreUpdateMemberFn>(mod, "updateMember"),
    landMemberWorkspace: moduleFunction<CoreMemberNameFn>(mod, "landMemberWorkspace"),
    markWorkspaceLanded: moduleFunction<CoreMemberNameFn>(mod, "markWorkspaceLanded"),
    markMemberKilled: moduleFunction<CoreMemberNameFn>(mod, "markMemberKilled"),
    loadRun: moduleFunction<CoreLoadRunFn>(mod, "loadRun"),
    detectStall: moduleFunction<CoreDetectStallFn>(mod, "detectStall"),
    setWorkflowTier: moduleFunction<CoreSetWorkflowTierFn>(mod, "setWorkflowTier"),
    appendBoardMessage: moduleFunction<CoreAppendBoardMessageFn>(mod, "appendBoardMessage"),
    addMember: moduleFunction<CoreAddMemberFn>(mod, "addMember"),
    removeAddedMember: moduleFunction<CoreRemoveAddedMemberFn>(mod, "removeAddedMember"),
    loadView: moduleFunction<CoreLoadArtifactFn>(mod, "loadView"),
    loadPlan: moduleFunction<CoreLoadArtifactFn>(mod, "loadPlan"),
  };
}

type RequiredCoreOps = Pick<CoreSeam, "createRun" | "listRuns" | "readBoard" | "resolveRunDir">;
type OptionalCoreOps = Partial<Omit<CoreSeam, keyof RequiredCoreOps>>;

function buildDefaultCoreFront(fns: DefaultCoreFns): RequiredCoreOps & OptionalCoreOps {
  const ops: RequiredCoreOps & OptionalCoreOps = {
    createRun: (input) => fns.createRun(input.projectDir, { goal: input.goal, ...storeOptsForEnv(input.env) }),
    listRuns: (input) => {
      const opts = storeOptsForEnv(input.env);
      return enrichRuns(fns.listRuns(input.projectDir, opts), fns.readBoard, opts);
    },
    readBoard: (runId, input) =>
      fns.readBoard(
        fns.resolveRunDir(input.projectDir, runId, storeOptsForEnv(input.env)),
        input.since ?? 0,
        storeOptsForEnv(input.env),
      ),
    resolveRunDir: (input) => fns.resolveRunDir(input.projectDir, input.runId, storeOptsForEnv(input.env)),
  };
  // Tier 1A contract (listRunsDetailed/boardLockStatus): wired when the core
  // module provides them; absent pre-integration, status uses the legacy path.
  if (fns.listRunsDetailed !== undefined) {
    const listRunsDetailedT = fns.listRunsDetailed;
    ops.listRunsDetailed = (input: ListRunsInput) => {
      const opts = storeOptsForEnv(input.env);
      const raw = listRunsDetailedT(input.projectDir, opts);
      const detailed = asRecord(raw);
      if (detailed === null) return raw;
      return { ...detailed, runs: enrichRuns(detailed["runs"], fns.readBoard, opts) };
    };
  }
  if (fns.boardLockStatus !== undefined) {
    const boardLockStatusT = fns.boardLockStatus;
    ops.boardLockStatus = (runDir: string, input: { projectDir: string; env: EnvMap }) =>
      boardLockStatusT(runDir, storeOptsForEnv(input.env));
  }
  // Tier 3E member/run ops: wired when the core provides them. `detectStall`
  // and `setWorkflowTier` are Tier 3E-A contracts (§3.5) — absent until that
  // subagent integrates, so their CLI commands fail closed (runtime ERROR,
  // exit 1) while every other command keeps working.
  if (fns.listMembers !== undefined) {
    const listMembersT = fns.listMembers;
    ops.listMembers = (runDir: string, input: RunDirInput) => listMembersT(runDir, storeOptsForEnv(input.env));
  }
  if (fns.loadMembers !== undefined) {
    const loadMembersT = fns.loadMembers;
    ops.loadMembers = (runDir: string, input: RunDirInput) => loadMembersT(runDir, storeOptsForEnv(input.env));
  }
  if (fns.getMember !== undefined) {
    const getMemberT = fns.getMember;
    ops.getMember = (runDir: string, name: string, input: RunDirInput) =>
      getMemberT(runDir, name, storeOptsForEnv(input.env));
  }
  if (fns.updateMember !== undefined) {
    const updateMemberT = fns.updateMember;
    ops.updateMember = (
      runDir: string,
      name: string,
      patch: { lastPostSeq?: number; state?: string },
      input: RunDirInput,
    ) => updateMemberT(runDir, name, patch, storeOptsForEnv(input.env));
  }
  if (fns.landMemberWorkspace !== undefined) {
    const landMemberWorkspaceT = fns.landMemberWorkspace;
    ops.landMemberWorkspace = (runDir: string, name: string, input: RunDirInput) =>
      landMemberWorkspaceT(runDir, name, storeOptsForEnv(input.env));
  }
  if (fns.markWorkspaceLanded !== undefined) {
    const markWorkspaceLandedT = fns.markWorkspaceLanded;
    ops.markWorkspaceLanded = (runDir: string, name: string, input: RunDirInput) =>
      markWorkspaceLandedT(runDir, name, storeOptsForEnv(input.env));
  }
  if (fns.markMemberKilled !== undefined) {
    const markMemberKilledT = fns.markMemberKilled;
    ops.markMemberKilled = (runDir: string, name: string, input: RunDirInput) =>
      markMemberKilledT(runDir, name, storeOptsForEnv(input.env));
  }
  if (fns.loadRun !== undefined) {
    const loadRunT = fns.loadRun;
    ops.loadRun = (runDir: string, input: RunDirInput) => loadRunT(runDir, storeOptsForEnv(input.env));
  }
  return ops;
}

function buildDefaultCoreTail(fns: DefaultCoreFns): OptionalCoreOps {
  const ops: OptionalCoreOps = {};
  if (fns.detectStall !== undefined) {
    const detectStallT = fns.detectStall;
    // #344: pass now so aged-working (hung) members stall here too.
    ops.detectStall = (input) => detectStallT(input, { now: new Date().toISOString() });
  }
  if (fns.setWorkflowTier !== undefined) {
    const setWorkflowTierT = fns.setWorkflowTier;
    ops.setWorkflowTier = (runDir: string, tier: string, ref: TierModelRef | null, input: RunDirInput) =>
      setWorkflowTierT(runDir, tier, ref, storeOptsForEnv(input.env));
  }
  if (fns.appendBoardMessage !== undefined) {
    const appendBoardMessageT = fns.appendBoardMessage;
    ops.appendBoardMessage = (
      runDir: string,
      message: { from: string; text: string; channel?: string },
      input: RunDirInput,
    ) => appendBoardMessageT(runDir, message, storeOptsForEnv(input.env));
  }
  if (fns.addMember !== undefined) {
    const addMemberT = fns.addMember;
    ops.addMember = (
      runDir: string,
      member: {
        name: string;
        role?: string;
        parentMember?: string | null;
        workspace?: { mode: string };
        model?: TierModelRef;
      },
      input: RunDirInput,
    ) => addMemberT(runDir, member as unknown as Record<string, unknown>, storeOptsForEnv(input.env));
  }
  if (fns.removeAddedMember !== undefined) {
    const removeAddedMemberT = fns.removeAddedMember;
    ops.removeAddedMember = (runDir: string, expected: unknown, input: RunDirInput) =>
      removeAddedMemberT(runDir, expected, storeOptsForEnv(input.env));
  }
  // #448 stored-artifact validators (status corruption surface).
  if (fns.loadView !== undefined) {
    const loadViewT = fns.loadView;
    ops.loadView = (runDir: string, input: RunDirInput) => loadViewT(runDir, storeOptsForEnv(input.env));
  }
  if (fns.loadPlan !== undefined) {
    const loadPlanT = fns.loadPlan;
    ops.loadPlan = (runDir: string, input: RunDirInput) => loadPlanT(runDir, storeOptsForEnv(input.env));
  }
  return ops;
}

async function loadCore(io: CliIO): Promise<CoreSeam> {
  if (io.core !== undefined) return coreFromInjected(io.core as Record<string, unknown>);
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
  const fns = resolveDefaultCoreFns(mod);
  return {
    ...buildDefaultCoreFront(fns),
    ...buildDefaultCoreTail(fns),
  };
}

function bunVersion(): string {
  const bunGlobal = (globalThis as { Bun?: { version?: string } }).Bun;
  if (typeof bunGlobal?.version === "string") return bunGlobal.version;
  const fromVersions = (process.versions as Record<string, string | undefined>)["bun"];
  return fromVersions ?? "not found";
}

/** process.cwd() throws on a deleted cwd (#145); doctor must degrade, never crash. */
function safeCwd(): { cwd: string | undefined; cwdError: string | undefined } {
  try {
    return { cwd: process.cwd(), cwdError: undefined };
  } catch (error) {
    return {
      cwd: undefined,
      cwdError: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ConfigRead {
  found: boolean;
  error: string | null;
  experimental: ExperimentalConfig;
  /** Explicitly supplied fields ({} on any error/not-found), for overlay merging. */
  present: ExperimentalPresent;
  /** Unsupported top-level/teamwork `mode`/`sandbox` keys (#1346). */
  unsupportedKeys: string[];
  /** External MCP servers declared in this config (#1349). */
  externalMcpDeclared: boolean;
  /** Extra (non-teamwork) plugins declared in this config (#1349). */
  extraPluginsDeclared: boolean;
}

function nonEmptySurface(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value as Record<string, unknown>).length > 0;
  return false;
}

function isTeamworkPluginEntry(entry: unknown): boolean {
  if (typeof entry === "string") return entry.includes("opencode-teamwork-v2");
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const rec = entry as Record<string, unknown>;
    for (const key of ["name", "package", "id", "spec"]) {
      const value = rec[key];
      if (typeof value === "string" && value.includes("opencode-teamwork-v2")) return true;
    }
    return false;
  }
  return false;
}

function configObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function hasExternalMcpDeclared(rec: Record<string, unknown>): boolean {
  const mcp = configObject(Object.hasOwn(rec, "mcp") ? rec["mcp"] : undefined);
  if (mcp !== null) {
    if (nonEmptySurface(Object.hasOwn(mcp, "servers") ? mcp["servers"] : undefined)) return true;
    for (const [key, value] of Object.entries(mcp)) {
      if (key === "servers") continue;
      if (configObject(value) !== null) return true;
    }
  }
  return Object.hasOwn(rec, "mcpServers") && nonEmptySurface(rec["mcpServers"]);
}

function pluginListHasExtra(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((entry) => !isTeamworkPluginEntry(entry));
  if (configObject(value) === null) return false;
  return Object.keys(value as Record<string, unknown>).some(
    (name) => !name.includes("opencode-teamwork-v2"),
  );
}

function hasExtraPluginsDeclared(rec: Record<string, unknown>): boolean {
  for (const key of ["plugins", "plugin"]) {
    if (Object.hasOwn(rec, key) && pluginListHasExtra(rec[key])) return true;
  }
  return false;
}

function collectConfigSurface(raw: unknown): { externalMcpDeclared: boolean; extraPluginsDeclared: boolean } {
  const rec = configObject(raw);
  if (rec === null) return { externalMcpDeclared: false, extraPluginsDeclared: false };
  return {
    externalMcpDeclared: hasExternalMcpDeclared(rec),
    extraPluginsDeclared: hasExtraPluginsDeclared(rec),
  };
}

function collectUnsupportedModeKeys(raw: unknown): string[] {
  const rec = configObject(raw);
  if (rec === null) return [];
  const keys: string[] = [];
  for (const key of ["mode", "sandbox"]) {
    if (Object.hasOwn(rec, key) && rec[key] !== undefined) keys.push(key);
  }
  const teamwork = configObject(Object.hasOwn(rec, "teamwork") ? rec["teamwork"] : undefined);
  if (teamwork !== null) {
    for (const key of ["mode", "sandbox"]) {
      if (Object.hasOwn(teamwork, key) && teamwork[key] !== undefined) keys.push(`teamwork.${key}`);
    }
  }
  return keys;
}

/**
 * Bounded error text for CLI diagnostics (#159): same pattern as core —
 * CR/LF escaped (no forged log lines) and capped at 512 chars with a `…`
 * marker, so a huge user-supplied path/flag or underlying error cannot flood
 * stderr. Short diagnostics pass through unchanged; never throws.
 */
function errorMessageOf(error: unknown): string {
  let raw: string;
  try {
    raw = error instanceof Error ? error.message : String(error);
  } catch {
    return "<unprintable error>";
  }
  const escaped = raw.replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`);
  return escaped.length > 512 ? `${escaped.slice(0, 511)}…` : escaped;
}

function unknownExperimental(): ExperimentalConfig {
  return { todo: "unknown", subagentDepth: "unknown" };
}

function absentConfigRead(): ConfigRead {
  return {
    found: false,
    error: null,
    experimental: unknownExperimental(),
    present: {},
    unsupportedKeys: [],
    externalMcpDeclared: false,
    extraPluginsDeclared: false,
  };
}

function configErrorRead(message: string): ConfigRead {
  return {
    found: true,
    error: message,
    experimental: unknownExperimental(),
    present: {},
    unsupportedKeys: [],
    externalMcpDeclared: false,
    extraPluginsDeclared: false,
  };
}

function configExceptionRead(error: unknown): ConfigRead {
  return configErrorRead(errorMessageOf(error));
}

function classifyParsedConfig(parsed: unknown): ConfigRead {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return configErrorRead("config root is not an object");
  }
  const present = parseExperimentalPresent(parsed);
  return {
    found: true,
    error: null,
    experimental: {
      todo: Object.hasOwn(present, "todo") && present.todo !== undefined ? present.todo : "unknown",
      subagentDepth:
        Object.hasOwn(present, "subagentDepth") && present.subagentDepth !== undefined
          ? present.subagentDepth
          : "unknown",
    },
    present,
    unsupportedKeys: collectUnsupportedModeKeys(parsed),
    ...collectConfigSurface(parsed),
  };
}

function readConfigContent(fd: number): ConfigRead {
  try {
    const fdStats = fstatSync(fd);
    if (fdStats.isDirectory()) return configErrorRead("config path is a directory");
    if (!fdStats.isFile()) return configErrorRead("config path is not a regular file");
    // #386: never propagate the raw parser message — V8/Bun JSON errors
    // quote the offending input token, which must not echo into doctor
    // output (routinely pasted into issues/logs).
    let parsed: unknown;
    try {
      // The host reads comments and trailing commas too.
      parsed = JSON.parse(stripJsoncSyntax(readFileSync(fd, "utf8")));
    } catch {
      return configErrorRead("invalid JSON");
    }
    return classifyParsedConfig(parsed);
  } catch (error) {
    return configExceptionRead(error);
  }
}

function readConfigFile(path: string): ConfigRead {
  // Single open, fd-pinned read (CodeQL js/file-system-race): the directory
  // check runs on fstat of the opened fd and the content is read from that
  // same fd — never a stat-by-path followed by a read-by-path.
  let fd: number;
  try {
    // O_NONBLOCK (#379 CLI twin): a FIFO at the config path must fail the
    // fstat regular-file guard below at once, never block this open.
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return absentConfigRead();
    return configExceptionRead(error);
  }
  let result = readConfigContent(fd);
  try {
    closeSync(fd);
  } catch (closeError) {
    if (result.error === null) result = configExceptionRead(closeError);
  }
  return result;
}

type PluginCheck =
  | { state: "ok"; path: string }
  | { state: "missing"; path: string }
  | { state: "invalid"; path: string; reason: string };

// #851: 16 MiB read cap for plugin candidates (mirrors probe/git caps).
const PLUGIN_CANDIDATE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Parse-only syntax probe for a plugin candidate (#437): `doctor` must never
 * EXECUTE or import the candidate; `Bun.Transpiler.transformSync` parses it
 * without executing (shipped runtime is Bun; `--target=bun` bundles).
 * Without a Bun transpiler the probe fails closed (invalid), never
 * reverting to the old stat-only pass.
 */
function pluginSyntaxError(path: string, code: string): string | null {
  type TranspilerCtor = new (options: { loader: string }) => { transformSync: (code: string) => unknown };
  const transpilerCtor = (globalThis as { Bun?: { Transpiler?: unknown } }).Bun?.Transpiler;
  if (typeof transpilerCtor !== "function") return "parse probe unavailable (Bun runtime required)";
  let loader = "js";
  if (path.endsWith(".tsx")) loader = "tsx";
  else if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) loader = "ts";
  else if (path.endsWith(".jsx")) loader = "jsx";
  try {
    new (transpilerCtor as TranspilerCtor)({ loader }).transformSync(code);
    return null;
  } catch (error) {
    return `does not parse: ${errorMessageOf(error)}`;
  }
}

// #851: single O_NOFOLLOW|O_NONBLOCK open, fstat on that fd, bounded read
// from the same fd (CodeQL js/file-system-race; #379 FIFO guard).
function openPluginCandidateFd(path: string): { fd: number } | { check: PluginCheck } {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  try {
    return { fd: openSync(path, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0)) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { check: { state: "missing", path } };
    if (code === "ELOOP") {
      return { check: { state: "invalid", path, reason: "is a symbolic link, not a regular file" } };
    }
    return { check: { state: "invalid", path, reason: errorMessageOf(error) } };
  }
}

// #1024: bounded read from the same fd. fstat size can change before the
// read; read at most cap+1 bytes and fail closed as too large if the file
// grew past the cap concurrently (never read to EOF).
function readPluginCandidateContent(fd: number): { content: string } | { reason: string } {
  const buffer = Buffer.allocUnsafe(PLUGIN_CANDIDATE_MAX_BYTES + 1);
  let total = 0;
  for (;;) {
    const remaining = buffer.length - total;
    if (remaining <= 0) break;
    const bytesRead = readSync(fd, buffer, total, remaining, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  if (total === 0) return { reason: "empty file" };
  if (total > PLUGIN_CANDIDATE_MAX_BYTES) {
    return { reason: `file too large (max ${PLUGIN_CANDIDATE_MAX_BYTES} bytes)` };
  }
  return { content: buffer.toString("utf8", 0, total) };
}

function checkPluginFd(path: string, fd: number): PluginCheck {
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) return { state: "invalid", path, reason: "is a directory, not a file" };
    if (!stat.isFile()) return { state: "invalid", path, reason: "is not a regular file" };
    if (stat.size === 0) return { state: "invalid", path, reason: "empty file" };
    if (stat.size > PLUGIN_CANDIDATE_MAX_BYTES) {
      return { state: "invalid", path, reason: `file too large (max ${PLUGIN_CANDIDATE_MAX_BYTES} bytes)` };
    }
    const read = readPluginCandidateContent(fd);
    if ("reason" in read) return { state: "invalid", path, reason: read.reason };
    const syntaxError = pluginSyntaxError(path, read.content);
    if (syntaxError === null) return { state: "ok", path };
    return { state: "invalid", path, reason: syntaxError };
  } catch (error) {
    return { state: "invalid", path, reason: errorMessageOf(error) };
  }
}

function checkPluginCandidate(path: string): PluginCheck {
  const opened = openPluginCandidateFd(path);
  if ("check" in opened) return opened.check;
  const result = checkPluginFd(path, opened.fd);
  const closeError = closeFdReporting(opened.fd);
  if (closeError === undefined) return result;
  const base =
    result.state === "invalid" ? `${result.reason}; close failed: ${closeError}` : `close failed: ${closeError}`;
  return { state: "invalid", path, reason: base };
}

/**
 * Resolve a bare probe binary (`opencode`/`git`) for doctor's default
 * (real-spawn) probes. Seam resolution (#387 x #342/#347): the doctor
 * squad's absolute-only walk is superseded by core's trusted-dir
 * discipline (`resolveTrustedExecutable`, #342) — a PATH shadow in a
 * tmpdir or world-writable dir is never spawned, even when doctor's
 * env PATH is injected. The doctor env's PATH is passed through so the
 * `io.env` test seam keeps working without mutating `process.env`.
 */
function resolveExecutableOnPath(name: string, env: EnvMap): string | null {
  return resolveTrustedExecutable(name, typeof env["PATH"] === "string" ? env["PATH"] : "");
}

interface StoreProbe {
  storePath?: string;
  storeWritable: boolean;
  storeError: string | null;
}

/**
 * Store writability probe (#447): resolve the store root exactly as core
 * does (`storeRootPath`, so a relative/blank XDG value gets core's
 * verdict), then check write+execute access on the root or its nearest
 * existing ancestor — without creating anything (doctor is read-only).
 */
type StoreComponentCheck =
  | { kind: "ok"; path: string }
  | { kind: "missing"; message: string }
  | { kind: "error"; message: string };

function checkStoreComponent(component: string): StoreComponentCheck {
  let stats;
  try {
    stats = lstatSync(component);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing", message: errorMessageOf(error) };
    }
    return { kind: "error", message: errorMessageOf(error) };
  }
  if (stats.isSymbolicLink()) {
    return { kind: "error", message: `refusing symlinked path component: ${component}` };
  }
  if (!stats.isDirectory()) {
    return { kind: "error", message: `store path component is not a directory: ${component}` };
  }
  return { kind: "ok", path: component };
}

function probeExistingStoreComponents(
  components: readonly string[],
): { existing: string | undefined; error?: string } {
  let existing: string | undefined;
  for (const component of components) {
    const checked = checkStoreComponent(component);
    if (checked.kind === "missing") return { existing };
    if (checked.kind === "error") return { existing: undefined, error: checked.message };
    existing = checked.path;
  }
  return { existing };
}

function findExistingStoreAncestor(start: string): { path: string } | { error: string } {
  // Base missing: climb to the nearest existing canonical ancestor (a
  // normal missing directory under a writable ancestor stays allowed).
  let candidate = start;
  for (;;) {
    const checked = checkStoreComponent(candidate);
    if (checked.kind === "ok") return { path: checked.path };
    if (checked.kind === "error") return { error: checked.message };
    const parent = dirname(candidate);
    if (parent === candidate) return { error: checked.message };
    candidate = parent;
  }
}

function probeStoreAccess(storePath: string, existing: string): StoreProbe {
  try {
    accessSync(existing, fsConstants.W_OK | fsConstants.X_OK);
    return { storePath, storeWritable: true, storeError: null };
  } catch (error) {
    return { storePath, storeWritable: false, storeError: errorMessageOf(error) };
  }
}

function probeStoreWritable(env: EnvMap): StoreProbe {
  let storePath: string;
  try {
    const xdg = env["XDG_DATA_HOME"];
    // #990/#1048: the fallback store follows injected env.HOME, not ambient host home.
    const fallbackXdg = storeFallbackXdg(env);
    storePath = storeRootPath({ xdgDataHome: typeof xdg === "string" && xdg.trim() !== "" ? xdg : fallbackXdg });
  } catch (error) {
    return { storeWritable: false, storeError: errorMessageOf(error) };
  }
  // `storeRootPath` is `<base>/opencode/teamwork`; an existing base was
  // canonicalized (a valid symlinked XDG_DATA_HOME already resolved to its
  // target), while a dangling XDG symlink remains as a symlink component
  // under its canonical parent. Mirror core's fail-closed lstat walk (#540):
  // symlinks at base/opencode/teamwork are refused, never followed.
  const base = dirname(dirname(storePath));
  const direct = probeExistingStoreComponents([base, join(base, "opencode"), storePath]);
  if (direct.error !== undefined) return { storePath, storeWritable: false, storeError: direct.error };
  let existing = direct.existing;
  if (existing === undefined) {
    const ancestor = findExistingStoreAncestor(dirname(base));
    if ("error" in ancestor) return { storePath, storeWritable: false, storeError: ancestor.error };
    existing = ancestor.path;
  }
  return probeStoreAccess(storePath, existing);
}

function resolveDoctorConfigPath(
  io: CliIO,
  env: EnvMap,
): { configPath: string; configPathError: string | null } {
  if (io.configPath !== undefined) return { configPath: io.configPath, configPathError: null };
  try {
    return { configPath: opencodeConfigPath(env), configPathError: null };
  } catch (error) {
    return { configPath: "(unresolved)", configPathError: errorMessageOf(error) };
  }
}

function readProjectConfig(projectConfigPath: string | undefined): ConfigRead {
  return projectConfigPath !== undefined ? readConfigFile(projectConfigPath) : absentConfigRead();
}

function applyProjectExperimental(experimental: ExperimentalConfig, present: ExperimentalPresent): void {
  if (Object.hasOwn(present, "todo") && present.todo !== undefined) experimental.todo = present.todo;
  if (Object.hasOwn(present, "subagentDepth") && present.subagentDepth !== undefined) {
    experimental.subagentDepth = present.subagentDepth;
  }
}

function mergeExperimentalConfig(globalPresent: ExperimentalPresent, projectConfig: ConfigRead): ExperimentalConfig {
  // OpenCode merges project over global per-field: overlay only fields the
  // project config explicitly supplies (explicit `false` preserved), so a
  // partial or `{}` project config inherits the global values instead of
  // resetting them to "unknown". A corrupt/absent project config leaves the
  // global values in place (still WARNs via projectConfigError below).
  const experimental: ExperimentalConfig = {
    todo:
      Object.hasOwn(globalPresent, "todo") && globalPresent.todo !== undefined
        ? globalPresent.todo
        : "unknown",
    subagentDepth:
      Object.hasOwn(globalPresent, "subagentDepth") && globalPresent.subagentDepth !== undefined
        ? globalPresent.subagentDepth
        : "unknown",
  };
  if (projectConfig.found && projectConfig.error === null) {
    applyProjectExperimental(experimental, projectConfig.present);
  }
  return experimental;
}

function runDoctorProbe(
  name: string,
  io: CliIO,
  env: EnvMap,
  probeFn: (command: string, args: readonly string[]) => VersionProbeResult | string,
): VersionProbeResult {
  // #387: the default (real-spawn) path resolves bare names to absolute
  // paths against the doctor env first; an injected probeVersion is a
  // test seam (no spawn) and keeps receiving the bare command name.
  const binary = io.probeVersion !== undefined ? name : resolveExecutableOnPath(name, env);
  if (binary === null) return { status: "not_found" };
  try {
    return normalizeProbeResult(probeFn(binary, ["--version"]));
  } catch (error) {
    const message = errorMessageOf(error);
    return message.includes("ENOENT")
      ? { status: "not_found" }
      : { status: "failed", exitCode: null, stderrFirstLine: firstLine(message) };
  }
}

/** Shipped embedded agent ids (#1343): doctor verifies the live host catalog exposes all twenty (swarm + /teamwork roles). */
const TEAMWORK_AGENT_IDS = ["coordinator", "worker", "narrator", "monitor", "verifier", "teamwork", "teamwork-interviewer", "teamwork-orchestrator", "teamwork-spec-miner", "teamwork-spec-reviewer", "teamwork-test-writer", "teamwork-implementer", "teamwork-reviewer", "teamwork-challenger", "teamwork-critic", "teamwork-auditor", "teamwork-victory-auditor", "teamwork-dependency", "teamwork-explorer", "teamwork-worker"] as const;

/** Plain PATH scan for the installed CLI binary (#1343; allows symlinked global bins). */
function resolveCliExecutableOnPath(env: EnvMap): string | null {
  const rawPath = env["PATH"];
  if (typeof rawPath !== "string" || rawPath === "") return null;
  for (const dir of rawPath.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, "opencode-teamwork");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/** Bounded real `opencode debug agents --standalone` probe (#1343); null on spawn failure/timeout/nonzero. */
function probeOpencodeAgentsCatalog(binary: string): string | null {
  try {
    const result = spawnSync(binary, ["debug", "agents", "--standalone"], {
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER_BYTES,
      encoding: "utf8",
    });
    if (result.error !== undefined || result.status !== 0) return null;
    return typeof result.stdout === "string" ? result.stdout : "";
  } catch {
    return null;
  }
}

function catalogAgentIds(output: string): string[] {
  let parsed: unknown;
  let parsedOk = false;
  try {
    parsed = JSON.parse(output) as unknown;
    parsedOk = true;
  } catch {
    parsedOk = false;
  }
  if (parsedOk && Array.isArray(parsed)) {
    return parsed.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const id = (entry as Record<string, unknown>)["id"];
      return typeof id === "string" ? [id] : [];
    });
  }
  const ids: string[] = [];
  for (const match of output.matchAll(/"id"\s*:\s*"([^"]+)"/g)) {
    if (match[1] !== undefined && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

function legacyTeamworkConfigPathFor(configPath: string, configPathError: string | null): string | undefined {
  if (configPathError !== null) return undefined;
  const candidate = join(dirname(configPath), "teamwork.json");
  try {
    lstatSync(candidate);
    return candidate;
  } catch {
    return undefined;
  }
}

function probeDisplayValue(probe: VersionProbeResult, label: string): string {
  if (probe.status === "ok") return probe.version;
  if (probe.status === "not_found") return "not found";
  return probeDisplayLine(probe, label).slice(`${label}: `.length);
}

function doctorPluginLocations(
  io: CliIO,
  projectDir: string | undefined,
  configPath: string,
  configPathError: string | null,
): string[] {
  // Plugin locations (#142/#349/#299): the installed locations from README
  // setup — <project>/.opencode/plugins/teamwork.js AND the host-valid
  // directory form <...>/plugins/teamwork/index.js (GROUND_TRUTH §9
  // discovery), then the same pair under the global config plugins dir —
  // not the package's own source tree. An explicitly injected pluginPath
  // replaces the search list (test seam, legacy behavior).
  if (io.pluginPath !== undefined) return [io.pluginPath];
  const locations: string[] = [];
  if (projectDir !== undefined) {
    locations.push(
      join(projectDir, ".opencode", "plugins", "teamwork.js"),
      join(projectDir, ".opencode", "plugins", "teamwork", "index.js"),
    );
  }
  if (configPathError === null) {
    locations.push(
      join(dirname(configPath), "plugins", "teamwork.js"),
      join(dirname(configPath), "plugins", "teamwork", "index.js"),
    );
  }
  return locations;
}

interface PluginScan {
  pluginPath: string | undefined;
  pluginFound: boolean;
  pluginInvalidReason: string | undefined;
  pluginInvalidCandidates: InvalidPluginCandidate[];
}

function scanPluginLocations(pluginLocations: readonly string[]): PluginScan {
  // #541: scan ALL plugin candidates (never break at the first valid one)
  // so a syntax-broken project/global candidate is surfaced even when
  // another candidate is found; the first valid candidate stays `plugin:`.
  let pluginPath: string | undefined;
  let pluginFound = false;
  let pluginInvalidReason: string | undefined;
  const pluginInvalidCandidates: InvalidPluginCandidate[] = [];
  for (const candidate of pluginLocations) {
    const check = checkPluginCandidate(candidate);
    if (check.state === "ok") {
      if (!pluginFound) {
        pluginPath = check.path;
        pluginFound = true;
      }
    } else if (check.state === "invalid") {
      pluginInvalidCandidates.push({ path: check.path, reason: check.reason });
    }
  }
  if (!pluginFound && pluginInvalidCandidates.length > 0) {
    const firstInvalid = pluginInvalidCandidates[0] as InvalidPluginCandidate;
    pluginPath = firstInvalid.path;
    pluginInvalidReason = firstInvalid.reason;
  }
  return { pluginPath, pluginFound, pluginInvalidReason, pluginInvalidCandidates };
}

function nodeDisplayValue(io: CliIO, nodeProbe: VersionProbeResult | undefined): string {
  if (io.nodeVersion !== undefined) return io.nodeVersion;
  if (nodeProbe === undefined) return process.version;
  return probeDisplayLine(nodeProbe, "node").slice("node: ".length);
}

function doctorConfigErrorRead(error: string): ConfigRead {
  return {
    found: false,
    error,
    experimental: unknownExperimental(),
    present: {},
    unsupportedKeys: [],
    externalMcpDeclared: false,
    extraPluginsDeclared: false,
  };
}

function doctorGlobalConfig(configPath: string, configPathError: string | null): ConfigRead {
  return configPathError !== null ? doctorConfigErrorRead(configPathError) : readConfigFile(configPath);
}

function doctorProjectConfigPath(io: CliIO, projectDir: string | undefined): string | undefined {
  if (io.projectConfigPath !== undefined) return io.projectConfigPath;
  return projectDir !== undefined ? join(projectDir, "opencode.json") : undefined;
}

function doctorAgentsCatalog(
  io: CliIO,
  opencodeProbe: VersionProbeResult,
  env: EnvMap,
): string | null | undefined {
  if (io.agentsCatalog !== undefined) return io.agentsCatalog;
  if (io.probeVersion !== undefined || opencodeProbe.status === "not_found") return undefined;
  const opencodeBinary = resolveExecutableOnPath("opencode", env);
  return opencodeBinary === null ? null : probeOpencodeAgentsCatalog(opencodeBinary);
}

function mergeDoctorConfigKeys(configs: readonly ConfigRead[]): string[] {
  return [...new Set(configs.flatMap((config) => config.unsupportedKeys))];
}

/** The config the host also takes from `OPENCODE_CONFIG_CONTENT`, which outranks the files. */
function readInlineConfig(env: EnvMap): ConfigRead {
  const text = env["OPENCODE_CONFIG_CONTENT"];
  if (text === undefined || text.trim() === "") return absentConfigRead();
  try {
    return classifyParsedConfig(JSON.parse(stripJsoncSyntax(text)));
  } catch {
    return configErrorRead("invalid JSON");
  }
}

export function collectDoctorInfo(io: CliIO = {}): DoctorInfo {
  const env = io.env ?? process.env;
  const { configPath, configPathError } = resolveDoctorConfigPath(io, env);
  const cwdResolved = io.projectDir !== undefined ? { cwd: io.projectDir, cwdError: undefined } : safeCwd();
  const cwdError = io.cwdError ?? cwdResolved.cwdError ?? null;
  const projectDir = cwdResolved.cwd;

  const globalConfig = doctorGlobalConfig(configPath, configPathError);
  const projectConfigPath = doctorProjectConfigPath(io, projectDir);
  const projectConfig = readProjectConfig(projectConfigPath);
  const experimental = mergeExperimentalConfig(globalConfig.present, projectConfig);
  const inlineConfig = readInlineConfig(env);
  applyProjectExperimental(experimental, inlineConfig.present);
  const configs = [globalConfig, projectConfig, inlineConfig];

  const probeFn = io.probeVersion ?? defaultVersionProbe;
  const opencodeProbe = runDoctorProbe("opencode", io, env, probeFn);
  const gitProbe = runDoctorProbe("git", io, env, probeFn);
  const nodeProbe = io.nodeVersion === undefined ? runDoctorProbe("node", io, env, probeFn) : undefined;
  const opencode = probeDisplayValue(opencodeProbe, "opencode");
  const git = probeDisplayValue(gitProbe, "git");
  const store = probeStoreWritable(env);
  const cliPath = resolveCliExecutableOnPath(env);
  const agentsCatalog = doctorAgentsCatalog(io, opencodeProbe, env);
  const legacyTeamworkConfigPath = legacyTeamworkConfigPathFor(configPath, configPathError);
  const unsupportedConfigKeys = mergeDoctorConfigKeys(configs);
  const externalMcpDeclared = configs.some((config) => config.externalMcpDeclared);
  const extraPluginsDeclared = configs.some((config) => config.extraPluginsDeclared);

  const pluginLocations = doctorPluginLocations(io, projectDir, configPath, configPathError);
  const scan = scanPluginLocations(pluginLocations);

  return {
    opencode,
    opencodeProbe,
    gitProbe,
    git,
    ...(store.storePath !== undefined ? { storePath: store.storePath } : {}),
    storeWritable: store.storeWritable,
    storeError: store.storeError,
    bun: io.bunVersion ?? bunVersion(),
    node: nodeDisplayValue(io, nodeProbe),
    nodeProbe,
    nodeCompat: process.version,
    configPath,
    configFound: globalConfig.found,
    configError: globalConfig.error,
    ...(projectConfigPath !== undefined
      ? {
          projectConfigPath,
          projectConfigFound: projectConfig.found,
          projectConfigError: projectConfig.error,
        }
      : {}),
    ...(inlineConfig.found ? { inlineConfigFound: true, inlineConfigError: inlineConfig.error } : {}),
    experimental,
    pluginLocations,
    pluginInvalidCandidates: scan.pluginInvalidCandidates,
    ...(scan.pluginPath !== undefined
      ? { pluginPath: scan.pluginPath, pluginFound: scan.pluginFound }
      : { pluginFound: false }),
    ...(scan.pluginInvalidReason !== undefined ? { pluginInvalidReason: scan.pluginInvalidReason } : {}),
    cwdError,
    cliPath,
    ...(agentsCatalog !== undefined ? { agentsCatalog } : {}),
    ...(legacyTeamworkConfigPath !== undefined ? { legacyTeamworkConfigPath } : {}),
    ...(unsupportedConfigKeys.length > 0 ? { unsupportedConfigKeys } : {}),
    ...(externalMcpDeclared ? { externalMcpDeclared } : {}),
    ...(extraPluginsDeclared ? { extraPluginsDeclared } : {}),
  };
}

// ---- defensive normalization of core return shapes (seam tolerance) ----

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function pickString(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = Object.hasOwn(rec, key) ? rec[key] : undefined;
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export interface RunSummary {
  runId: string;
  createdAt: string;
  /** Persisted run title (#334) when the listing carries one. */
  title?: string;
  messageCount: number | "unknown";
  /** Run dir when the core listing carries one (board-presence + lock checks). */
  runDir?: string;
}

/** One corrupt entry from the Tier 1A `listRunsDetailed` contract. */
export interface CorruptRunSummary {
  runDir: string;
  runId: string;
  code: string;
  error: string;
}

export interface DetailedRunListing {
  runs: RunSummary[];
  corrupt: CorruptRunSummary[];
}

/** Normalize a `listRunsDetailed` result; a bare array is treated as all-valid runs. */
export function normalizeDetailedRuns(raw: unknown): DetailedRunListing {
  const runs = normalizeRunSummaries(raw);
  const rec = asRecord(raw);
  const corruptRaw = rec === null ? undefined : rec["corrupt"];
  const corrupt: CorruptRunSummary[] = [];
  if (Array.isArray(corruptRaw)) {
    for (const entry of corruptRaw) {
      const entryRec = asRecord(entry);
      if (entryRec === null) continue;
      const runDir = pickString(entryRec, ["runDir", "path", "dir"]) ?? "";
      const runId =
        pickString(entryRec, ["runId", "id", "run_id", "name"]) ??
        (runDir !== "" ? basename(runDir) : undefined) ??
        "unknown";
      corrupt.push({
        runDir,
        runId,
        code: pickString(entryRec, ["code"]) ?? "unknown",
        error: pickString(entryRec, ["error", "message"]) ?? "unknown error",
      });
    }
  }
  return { runs, corrupt };
}

/** Normalize a `boardLockStatus` result; anything unrecognized degrades to "unknown". */
export function normalizeBoardLockStatus(raw: unknown, runDir: string): BoardLockStatus {
  const rec = asRecord(raw);
  if (rec === null) return { state: "unknown", lockPath: "", ownerPid: null };
  const stateRaw = rec["state"];
  const state: BoardLockStatus["state"] =
    stateRaw === "none" || stateRaw === "live" || stateRaw === "stale" || stateRaw === "unknown"
      ? stateRaw
      : "unknown";
  return {
    state,
    lockPath: pickString(rec, ["lockPath", "path"]) ?? join(runDir, "board.jsonl.lock"),
    ownerPid: typeof rec["ownerPid"] === "number" ? rec["ownerPid"] : null,
  };
}

function summaryListOf(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const rec = asRecord(raw);
  if (rec === null) return [];
  const list = rec["runs"] ?? rec["entries"] ?? [];
  return Array.isArray(list) ? list : [];
}

function summaryCreatedAt(rec: Record<string, unknown>): string {
  return (
    pickString(rec, ["createdAt", "created_at", "created", "startedAt"]) ??
    (typeof rec["createdAt"] === "number" ? new Date(rec["createdAt"] as number).toISOString() : undefined) ??
    "unknown"
  );
}

function summaryMessageCount(rec: Record<string, unknown>): number | "unknown" {
  const direct = rec["messageCount"] ?? rec["message_count"] ?? rec["count"];
  if (typeof direct === "number") return direct;
  if (Array.isArray(rec["messages"])) return (rec["messages"] as unknown[]).length;
  if (typeof rec["messages"] === "number") return rec["messages"];
  return "unknown";
}

export function normalizeRunSummaries(raw: unknown): RunSummary[] {
  const list = summaryListOf(raw);
  const out: RunSummary[] = [];
  for (const entry of list) {
    const rec = asRecord(entry);
    if (rec === null) continue;
    const runId = pickString(rec, ["runId", "id", "run_id", "name"]);
    if (runId === undefined) continue;
    const createdAt = summaryCreatedAt(rec);
    const messageCount = summaryMessageCount(rec);
    const runDir = pickString(rec, ["runDir", "path", "dir"]);
    const title = pickString(rec, ["title"]);
    out.push({
      runId,
      createdAt,
      messageCount,
      ...(title !== undefined ? { title } : {}),
      ...(runDir !== undefined ? { runDir } : {}),
    });
  }
  return out;
}

export interface BoardMessage {
  seq: number;
  from: string;
  text: string;
  mentions: string[];
  channel: string;
  channels: string[];
  kind: "message" | "done";
}

/**
 * §4.1 wake rule, CLI side (#247 parity): delegates to core `wakesMember`
 * — there is intentionally NO divergent CLI reimplementation. Core scans
 * stored mentions AND derives `@tokens`/`@#channels` from the text, so a
 * stored `mentions: []` foreign/agy line wakes here exactly as it does via
 * the plugin's `board_wait`, and own-post exclusion uses core's normalized
 * (trim/strip-`@`/lowercase) author compare (#241). A blank member now
 * fails core's `invalid_input` instead of silently matching nothing/everything.
 * Kept as an export for test compatibility.
 */
export function wakesCliMember(message: BoardMessage, member: string): boolean {
  return wakesMember(message, member);
}

/** Advisory member-name normalization for status derivation (trim, strip all leading "@", lowercase). */
function statusMemberName(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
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
function doneBriefBinding(text: string): number | "malformed" | undefined {
  const binding = parseDoneBriefBindingText(text);
  return binding;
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
function collectMessageAuthors(messages: readonly BoardMessage[]): Set<string> {
  // #1310/#23: genuine poster identities, distinct from hint-only text tokens.
  const authorNames = new Set<string>();
  for (const message of messages) {
    const author = statusMemberName(message.from);
    if (author !== "") authorNames.add(author);
  }
  return authorNames;
}

function recordTokenBrief(
  message: BoardMessage,
  token: string,
  knownMembers: ReadonlySet<string>,
  authorNames: ReadonlySet<string>,
  briefSeq: Map<string, number>,
): string | undefined {
  if (token === "" || token === "all" || token === "coordinator" || !knownMembers.has(token)) return undefined;
  const base = trimTrailingHyphens(token);
  const recipient = authorNames.has(token) || !authorNames.has(base) ? token : base;
  briefSeq.set(recipient, Math.max(briefSeq.get(recipient) ?? -1, message.seq));
  return base;
}

function recordMentionBrief(
  message: BoardMessage,
  mention: string,
  coveredBases: ReadonlySet<string>,
  knownMembers: ReadonlySet<string>,
  authorNames: ReadonlySet<string>,
  briefSeq: Map<string, number>,
): void {
  const raw = statusMemberName(mention);
  if (coveredBases.has(trimTrailingHyphens(raw))) return;
  const name = resolveStatusMention(raw, message.text, knownMembers, authorNames);
  if (name !== "" && name !== "all" && name !== "coordinator") {
    briefSeq.set(name, Math.max(briefSeq.get(name) ?? -1, message.seq));
  }
}

function recordCoordinatorBriefs(
  message: BoardMessage,
  knownMembers: ReadonlySet<string>,
  authorNames: ReadonlySet<string>,
  briefSeq: Map<string, number>,
): void {
  // CR: brief each distinct exact @token for its own recipient — core
  // collapses `@alice @alice-` into one stored mention, so resolving
  // per stored mention alone would lose the prefix member's brief.
  // Yield rule (#23): a token-only candidate that never posted yields
  // to an exact-name author of the trimmed base (`@alice-` briefs
  // `alice` when only `alice` exists); poster tokens stay exact
  // (#1310) and unposted tokens with no exact-name author are the
  // identity themselves (#1185).
  const coveredBases = new Set<string>();
  for (const token of exactMentionTokensFromText(message.text)) {
    const base = recordTokenBrief(message, token, knownMembers, authorNames, briefSeq);
    if (base !== undefined) coveredBases.add(base);
  }
  for (const mention of message.mentions) {
    recordMentionBrief(message, mention, coveredBases, knownMembers, authorNames, briefSeq);
  }
}

function recordCompletion(
  message: BoardMessage,
  author: string,
  unboundDoneSeq: Map<string, number>,
  boundDone: Map<string, Set<number>>,
): void {
  if (!isDonePost(message.text)) return;
  const binding = doneBriefBinding(message.text);
  if (binding === undefined) {
    unboundDoneSeq.set(author, Math.max(unboundDoneSeq.get(author) ?? -1, message.seq));
    return;
  }
  if (typeof binding === "number" && message.seq > binding) {
    // Bindings posted before their referenced brief never count
    // (CodeRabbit #118); only record post-brief bindings.
    const set = boundDone.get(author) ?? new Set<number>();
    set.add(binding);
    boundDone.set(author, set);
  }
  // Early bound posts (seq <= binding) and malformed bindings are not
  // recorded: they satisfy no brief and never feed the legacy path.
}

function briefDoneSatisfied(
  name: string,
  seq: number,
  boundDone: ReadonlyMap<string, Set<number>>,
  unboundDoneSeq: ReadonlyMap<string, number>,
): boolean {
  if (boundDone.get(name)?.has(seq)) return true;
  // Legacy unbounded completion: sequence order only, tracked
  // separately from bound completions so stale bindings never mask a
  // valid post-re-brief legacy completion (CodeRabbit #118). Bound
  // completions naming other briefs do not satisfy this brief either.
  return (unboundDoneSeq.get(name) ?? -1) >= seq;
}

export function incompleteMembers(messages: readonly BoardMessage[]): string[] {
  const briefSeq = new Map<string, number>();
  const knownMembers = collectExactMemberNames(messages);
  const authorNames = collectMessageAuthors(messages);
  // Latest UNBOUND (legacy) completion per author. Bound completions are
  // tracked separately so stale bindings never mask a legacy completion.
  const unboundDoneSeq = new Map<string, number>();
  const boundDone = new Map<string, Set<number>>();
  for (const message of messages) {
    const author = resolveStatusMember(statusMemberName(message.from), knownMembers);
    if (author === "coordinator") {
      recordCoordinatorBriefs(message, knownMembers, authorNames, briefSeq);
    }
    recordCompletion(message, author, unboundDoneSeq, boundDone);
  }
  return [...briefSeq.entries()]
    .filter(([name, seq]) => !briefDoneSatisfied(name, seq, boundDone, unboundDoneSeq))
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));
}

function trimTrailingHyphens(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "-") end -= 1;
  return value.slice(0, end);
}

/** Exact @mention tokens from text with trailing hyphens preserved for status name resolution. */
function exactMentionTokensFromText(text: string): string[] {
  const out: string[] = [];
  // CR: core mentionsFromText skips quoted code, so a quoted `@alice-` is
  // not a mention — token extraction must skip it too.
  for (const match of withoutQuotedCode(text).matchAll(/(?:^|[^\p{L}\p{Decimal_Number}._%+\-@])@+([\p{L}\p{Decimal_Number}][\p{L}\p{Decimal_Number}_-]*)(?![\p{L}\p{Decimal_Number}_-])(?!\.\p{L})/gu)) {
    const name = match[1];
    if (name === undefined) continue;
    const normalized = name.toLowerCase();
    if (!MEMBER_PATTERN.test(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** Exact member-name candidates for status derivation: authors, hyphenated mentions and text tokens. */
function collectExactMemberNames(messages: readonly BoardMessage[]): Set<string> {
  const names = new Set<string>();
  const add = (raw: string): void => {
    const name = statusMemberName(raw);
    if (name !== "" && MEMBER_PATTERN.test(name)) names.add(name);
  };
  for (const message of messages) {
    add(message.from);
    for (const mention of message.mentions) {
      const mentionName = statusMemberName(mention);
      if (mentionName.endsWith("-")) add(mentionName);
    }
    for (const token of exactMentionTokensFromText(message.text)) add(token);
  }
  return names;
}

function resolveStatusMember(name: string, known: ReadonlySet<string>): string {
  if (name === "" || known.has(name)) return name;
  const matches: string[] = [];
  for (const candidate of known) {
    if (trimTrailingHyphens(candidate) === name) matches.push(candidate);
  }
  const only = matches[0];
  return matches.length === 1 && only !== undefined ? only : name;
}

function longestName(candidates: ReadonlySet<string>): string {
  const sorted = [...candidates].sort((a, b) => b.length - a.length || a.localeCompare(b));
  return sorted[0] ?? "";
}

function resolveStatusMention(
  name: string,
  text: string,
  known: ReadonlySet<string>,
  authors: ReadonlySet<string>,
): string {
  if (name === "") return name;
  // #1310: the exact @token written in the coordinator text must win over
  // the known set once that token is a genuine poster. Core mention
  // extraction trims trailing hyphens, so `@alice-` is stored as mention
  // `alice`; when `alice-` herself has posted, the old `known.has(name)`
  // short-circuit re-keyed her brief to the prefix member `alice` as soon
  // as `alice` posted, resurrecting it after her bound completion.
  // Candidates trimming to the same base differ only in trailing hyphens,
  // so the longest exact text token is the most specific match.
  // PR #1283 #23 reconciliation: a token-only candidate (that member has
  // never posted) still yields to an exact-name author — when only `alice`
  // exists on the board, `@alice-` briefs `alice`. With no exact-name
  // author either, the token itself is the identity (#1185, not-yet-posted
  // `alice-`). A stored mention ending in "-" is already an exact name
  // (foreign lines carry it verbatim) and stays authoritative.
  if (name.endsWith("-") && known.has(name)) return name;
  const base = trimTrailingHyphens(name);
  const candidates = new Set<string>();
  for (const token of exactMentionTokensFromText(text)) {
    if (trimTrailingHyphens(token) === base && known.has(token)) candidates.add(token);
  }
  if (candidates.size > 0) {
    const authorCandidates = new Set([...candidates].filter((candidate) => authors.has(candidate)));
    if (authorCandidates.size > 0) return longestName(authorCandidates);
    if (authors.has(name)) return name;
    return longestName(candidates);
  }
  // No unquoted exact token names this brief: the stored mention stands
  // verbatim (a backtick-quoted `@alice-` must not re-key it to alice-).
  return name;
}

/** Parse the anchored `[done] brief=#<N>` binding; malformed binding tokens are not legacy unbound. */
function parseDoneBriefBindingText(text: string): number | "malformed" | undefined {
  let rest = text.trimStart();
  const coordinator = /^@coordinator\s+/i.exec(rest);
  if (coordinator !== null) {
    rest = rest.slice(coordinator[0].length);
  }
  const done = /^\[done\]\s+/i.exec(rest);
  if (done === null) return undefined;
  rest = rest.slice(done[0].length);
  if (!/^brief=#/i.test(rest)) return undefined;
  const binding = /^brief=#(0|[1-9]\d*)(?![0-9a-z._-])/i.exec(rest);
  if (binding === null) return "malformed";
  const seq = Number.parseInt(binding[1] ?? "", 10);
  return Number.isSafeInteger(seq) ? seq : "malformed";
}

function doctorNodeLines(info: DoctorInfo): string[] {
  const nodeLine =
    info.nodeProbe !== undefined
      ? probeDisplayLine(info.nodeProbe, "node")
      : `node: ${boundedEcho(info.node)}`;
  if (info.nodeCompat === undefined) return [nodeLine];
  return [nodeLine, `bun node-compat: ${boundedEcho(info.nodeCompat)}`];
}

function doctorNodeWarnLines(info: DoctorInfo): string[] {
  const probe = info.nodeProbe;
  if (probe === undefined) return [];
  switch (probe.status) {
    case "not_found":
      return ["WARN: node not found on PATH (optional Node.js runtime absent; doctor still exits 0)"];
    case "failed":
      return [
        `WARN: node --version failed (exit ${probe.exitCode ?? "unknown"}${probeStderrSuffix(probe)}; doctor still exits 0)`,
      ];
    case "timeout":
      return ["WARN: node --version timed out (doctor still exits 0)"];
    case "signal":
      return [`WARN: node --version terminated by signal ${safeBoundedEcho(probe.signal)} (doctor still exits 0)`];
    case "unparsed":
      return [
        `WARN: node --version output is not a recognizable version: ${probe.output !== "" ? safeBoundedEcho(probe.output) : "(empty)"} (doctor still exits 0)`,
      ];
    case "ok":
      return [];
  }
}

function mentionsOf(rec: Record<string, unknown>, text: string): string[] {
  // Preserve stored mentions verbatim (normalization happens once, in core
  // wakesMember); `@#channel` stored entries are channel routing, not member
  // mentions, so they are excluded here (channelsOf picks them up). Text
  // tokens use core's mentionsFromText itself (#382: standalone-token
  // boundary + MEMBER_PATTERN filter) so "@-alice" is no mention,
  // "@#chan" never matches as a member token, and email-shaped
  // "user@alice.com" never manufactures a mention on this path either.
  // This text union is what keeps status derivation (#112) and the
  // messagesFor parity (#247) working on `mentions: []` foreign lines.
  const out: string[] = [];
  const add = (token: string): void => {
    if (!out.includes(token)) out.push(token);
  };
  const rawList = rec["mentions"];
  if (Array.isArray(rawList)) {
    for (const value of rawList) {
      if (typeof value === "string" && !value.trim().startsWith("@#")) add(value);
    }
  }
  for (const token of mentionsFromText(text)) add(token);
  return out;
}

function channelsOf(rec: Record<string, unknown>, text: string): string[] {
  // Stored `channels` verbatim, `@#channel` entries routed out of stored
  // `mentions`, plus core channelsFromText(text) — the CLI mirror of core
  // parseBoardMessage derivation. Wake comparisons normalize case in core.
  const out: string[] = [];
  const add = (token: string): void => {
    if (!out.includes(token)) out.push(token);
  };
  const rawChannels = rec["channels"];
  if (Array.isArray(rawChannels)) {
    for (const value of rawChannels) if (typeof value === "string") add(value);
  }
  const rawMentions = rec["mentions"];
  if (Array.isArray(rawMentions)) {
    for (const value of rawMentions) {
      if (typeof value === "string" && value.trim().startsWith("@#")) add(value.trim().slice("@#".length));
    }
  }
  for (const channel of channelsFromText(text)) add(channel);
  return out;
}

function channelOf(rec: Record<string, unknown>): string {
  const channel = pickString(rec, ["channel"]);
  return channel !== undefined && channel.trim() !== "" ? channel : "main";
}

function kindOf(rec: Record<string, unknown>): "message" | "done" {
  // Tolerant seam normalization: core readBoard already validated `kind`;
  // injected/foreign shapes without one default to "message" (agy "brief"
  // mapped to "message" by core parse, and likewise here).
  return rec["kind"] === "done" ? "done" : "message";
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
    out.push({
      seq,
      from,
      text,
      mentions: mentionsOf(rec, text),
      channel: channelOf(rec),
      channels: channelsOf(rec, text),
      kind: kindOf(rec),
    });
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

// ---- Tier 3E normalization: members, stall report, workflow tiers ----

/** Member records from a listMembers/loadMembers result (array or {members}), file order kept. */
export function normalizeMemberRecords(raw: unknown): Array<Record<string, unknown>> {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : (asRecord(raw)?.["members"] as unknown[] | undefined) ?? [];
  if (!Array.isArray(list)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of list) {
    const rec = asRecord(entry);
    if (rec !== null) out.push(rec);
  }
  return out;
}

/** Registry channel records from a core `loadMembers` result (#747/#856). */
function registryChannelRecords(loaded: unknown): Array<{ name: string; archived: boolean }> | undefined {
  const loadedChannels = asRecord(loaded)?.["channels"];
  if (!Array.isArray(loadedChannels)) return undefined;
  const out: Array<{ name: string; archived: boolean }> = [];
  for (const entry of loadedChannels) {
    const rec = asRecord(entry);
    const name = rec === null ? undefined : pickString(rec, ["name"]);
    if (name !== undefined) out.push({ name, archived: rec?.["archived"] === true });
  }
  return out;
}

interface MemberSnapshot {
  records: Array<Record<string, unknown>>;
  channels?: Array<{ name: string; archived: boolean }>;
}

/**
 * #856: prefer one `loadMembers` call for a consistent members+channels
 * snapshot; fall back to legacy `listMembers` only when the seam lacks
 * `loadMembers`. Throws when neither op exists (fail closed via main).
 */
async function loadMemberSnapshot(
  core: CoreSeam,
  runDir: string,
  projectDir: string,
  env: EnvMap,
): Promise<MemberSnapshot> {
  if (typeof core.loadMembers === "function") {
    const loaded = await core.loadMembers(runDir, { projectDir, env });
    const channels = registryChannelRecords(loaded);
    return { records: normalizeMemberRecords(loaded), ...(channels !== undefined ? { channels } : {}) };
  }
  if (typeof core.listMembers === "function") {
    return { records: normalizeMemberRecords(await core.listMembers(runDir, { projectDir, env })) };
  }
  throw new Error(
    "core seam: loadMembers/listMembers not available from the core module (Tier 3E-A pending integration)",
  );
}

function memberWorkspaceText(rec: Record<string, unknown>): string {
  const ws = rec["workspace"];
  if (typeof ws === "string" && ws.trim() !== "") return ws;
  const wsRec = asRecord(ws);
  if (wsRec !== null) {
    const path = pickString(wsRec, ["path"]);
    if (path !== undefined) return path;
    const mode = pickString(wsRec, ["mode"]);
    if (mode !== undefined) return mode;
  }
  return "inherit";
}

/** One `status` member subline (#214): `  member <name> state=<state> role=<role> workspace=<path-or-mode> lastReadSeq=<n>`. */
export function memberStatusLine(rec: Record<string, unknown>): string {
  const name = pickString(rec, ["name"]) ?? "unknown";
  const state = pickString(rec, ["state"]) ?? "unknown";
  const role = pickString(rec, ["role"]) ?? "unknown";
  const lastReadSeq = typeof rec["lastReadSeq"] === "number" && Number.isFinite(rec["lastReadSeq"]) ? Math.trunc(rec["lastReadSeq"] as number) : 0;
  return escapeControlChars(
    `  member ${name} state=${state} role=${role} workspace=${memberWorkspaceText(rec)} lastReadSeq=${lastReadSeq}`,
  );
}

/** Defensive StallReport normalization (§3.5 contract shape). */
export function normalizeStallReport(raw: unknown): StallReportSummary {
  const rec = asRecord(raw) ?? {};
  const waitingOnRaw = rec["waitingOn"];
  const citeRaw = rec["citeSeqs"];
  const sinceRaw = rec["sinceSeq"];
  return {
    stalled: rec["stalled"] === true,
    ...(typeof rec["cause"] === "string" && rec["cause"] !== "" ? { cause: rec["cause"] } : {}),
    waitingOn: Array.isArray(waitingOnRaw)
      ? waitingOnRaw.filter((v): v is string => typeof v === "string" && v !== "")
      : [],
    citeSeqs: Array.isArray(citeRaw)
      ? citeRaw.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).map((v) => Math.trunc(v))
      : [],
    sinceSeq: typeof sinceRaw === "number" && Number.isFinite(sinceRaw) ? Math.trunc(sinceRaw) : null,
    summary: typeof rec["summary"] === "string" ? rec["summary"] : "",
  };
}

// Single source of truth (#339): the CLI gate is the core pattern, so a
// name the CLI accepts can never be rejected by core as runtime exit 1.
const TIER_NAME_PATTERN = WORKFLOW_TIER_PATTERN;
// #727: reserved caller-session model alias; shadowed by resolveTier in the
// plugin, so declaring it as a workflow tier is rejected as a usage error.
const RESERVED_TIER_ALIAS = "inherit";
function reservedTierMessage(tier: string): string {
  return `tier name is reserved: ${boundedEcho(tier)} (inherit is the caller-session model alias and cannot be declared)`;
}

export type TierSpecParse = { ok: true; ref: TierModelRef } | { ok: false; error: string };

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index)!;
    if (code < 32 || (code >= 0x80 && code <= 0x9f) || code === 127) return true;
  }
  return false;
}

function validateModelRefField(field: string, value: string): string | undefined {
  if (hasControlChars(value)) {
    return `model ref.${field} must not contain control characters: ${safeBoundedEcho(value)}`;
  }
  // #850: match core `registryStringFailure` (#410/#752): persisted model refs
  // are JSON-escaped in run.json/members.json, so escaping expansion counts
  // toward the 1024-byte cap (e.g. backslashes/quotes/lone surrogates).
  const bytes = persistedJsonStringBytes(value);
  if (bytes > MAX_REGISTRY_STRING_BYTES) {
    return `model ref.${field} must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got ${bytes})`;
  }
  return undefined;
}

/**
 * Parse a `tiers` model spec `provider/model[#variant]`: variant splits at
 * the LAST `#`, provider at the FIRST `/` (model ids contain slashes, e.g.
 * `magpie/group/muse-ember` -> provider `magpie`, id `group/muse-ember`).
 * A missing slash, empty provider/model/variant, embedded whitespace,
 * control chars, or any field over MAX_REGISTRY_STRING_BYTES (#545) is a
 * flag error (exit 2 at the CLI layer), mirroring core requireRegistryString.
 */
export function parseTierModelSpec(spec: string): TierSpecParse {
  if (typeof spec !== "string" || spec.trim() === "" || /\s/.test(spec)) {
    return { ok: false, error: "tier model spec must be provider/model[#variant] (no whitespace)" };
  }
  let main = spec;
  let variant: string | undefined;
  const hash = spec.lastIndexOf("#");
  if (hash >= 0) {
    variant = spec.slice(hash + 1);
    main = spec.slice(0, hash);
    if (variant === "" || main === "") {
      return { ok: false, error: "model spec must be provider/model[#variant] (empty variant or model)" };
    }
  }
  const slash = main.indexOf("/");
  if (slash < 0) {
    return { ok: false, error: "model spec must be provider/model[#variant] (missing '/')" };
  }
  const providerID = main.slice(0, slash);
  const id = main.slice(slash + 1);
  if (providerID === "" || id === "") {
    return { ok: false, error: "model spec must be provider/model[#variant] (empty provider or model)" };
  }
  for (const [field, value] of [
    ["providerID", providerID],
    ["id", id],
    ...(variant !== undefined ? ([["variant", variant]] as Array<[string, string]>) : []),
  ] as Array<[string, string]>) {
    const fieldError = validateModelRefField(field, value);
    if (fieldError !== undefined) return { ok: false, error: fieldError };
  }
  return variant === undefined ? { ok: true, ref: { id, providerID } } : { ok: true, ref: { id, providerID, variant } };
}

/**
 * One `tiers --list` line: `<tier>=<provider>/<model>[#<variant>]`.
 * A present variant renders as `#<variant>`; no variant renders bare, so
 * the output round-trips through `tiers set` without minting one (#345) —
 * the old `#managed` sentinel collided with a real variant named
 * `managed`, making the two stored shapes indistinguishable.
 */
export function formatTierLine(tier: string, ref: TierModelRef): string {
  const rawVariant = Object.hasOwn(ref, "variant") ? ref.variant : undefined;
  const variant = rawVariant !== undefined && rawVariant !== "" ? `#${rawVariant}` : "";
  return `${tier}=${ref.providerID}/${ref.id}${variant}`;
}

/** Workflow tiers from a loadRun result, in declaration (insertion) order. */
export function normalizeWorkflowTiers(raw: unknown): Array<{ tier: string; ref: TierModelRef }> {
  const rec = asRecord(raw);
  const tiersRec = rec === null ? null : asRecord(rec["workflowTiers"]);
  if (tiersRec === null) return [];
  const out: Array<{ tier: string; ref: TierModelRef }> = [];
  for (const [tier, value] of Object.entries(tiersRec)) {
    const refRec = asRecord(value);
    if (refRec === null) continue;
    const id = pickString(refRec, ["id"]);
    const providerID = pickString(refRec, ["providerID"]);
    if (id === undefined || providerID === undefined) continue;
    const variant = pickString(refRec, ["variant"]);
    out.push({ tier, ref: variant === undefined ? { id, providerID } : { id, providerID, variant } });
  }
  return out;
}

// ---- argv parsing ----

interface ProjectFlagResult {
  projectDir: string | undefined;
  rest: string[];
  /** Human-readable rejection reason; callers emit ERROR + usage and exit 2. */
  error: string | undefined;
}

/**
 * #365/#658(D): is this (present, non-blank) flag value flag-like — a typo'd
 * flag swallowed as the value? The space form (`--flag -x`) is ambiguous, so ANY
 * `-`-led next token is refused. The inline form (`--flag=-x`) is
 * unambiguous, so only a `--`-led value is flag-like; a single-dash value
 * (`--text=-3pm`, `--brief=-dash`) is a genuine value. Shared by every
 * value-taking flag parser so `--project` agrees with the rest.
 */
function isInlineFlagLikeValue(value: string): boolean {
  return value.startsWith("--");
}

function isSpacedFlagLikeValue(value: string): boolean {
  return value.startsWith("-");
}

// #1018: value-taking flags per command (space form). A `--project` token
// immediately after one of these was typed where that flag's value belongs;
// it must stay in `rest` so the command parser applies the #365 flag-like
// value refusal (exit 2) instead of preprocessing extracting `--project` and
// exposing the following token as a valid value.
const NO_VALUE_FLAGS: ReadonlySet<string> = new Set();
const BOARD_VALUE_FLAGS: ReadonlySet<string> = new Set(["--since", "--member", "--channel"]);
const WAKE_VALUE_FLAGS: ReadonlySet<string> = new Set(["--text"]);
const ADD_VALUE_FLAGS: ReadonlySet<string> = new Set(["--brief", "--role", "--workspace", "--model"]);
const TIERS_VALUE_FLAGS: ReadonlySet<string> = new Set(["--clear"]);

/**
 * Extracts `--project <dir>` / `--project=<dir>` tokens; returns remainder.
 * Strict (#146): empty values, a flag-like value token, a missing value and
 * duplicates are all errors instead of silent last-wins / swallowed flags.
 * `--` ends option parsing (#539): the terminator is dropped and every
 * following token is appended verbatim to `rest` (literal `--project`,
 * later `--`, free text), so free-text operands can mention flags safely.
 * #1018: `valueFlags` names the current command's space-form value-taking
 * flags; `--project` immediately after one is left in `rest` for the
 * command parser's flag-like value refusal.
 */
type ProjectValueParse =
  | { ok: true; value: string; consumedNext: boolean }
  | { ok: false; error: string };

function parseProjectFlagValue(
  arg: string,
  next: string | undefined,
): ProjectValueParse {
  const error = "--project requires a non-empty directory value (a flag-like token is not a value)";
  if (arg === "--project") {
    if (next === undefined || next.trim().length === 0 || isSpacedFlagLikeValue(next)) {
      return { ok: false, error };
    }
    return { ok: true, value: next, consumedNext: true };
  }
  const value = arg.slice("--project=".length);
  if (value.trim().length === 0 || isInlineFlagLikeValue(value)) return { ok: false, error };
  return { ok: true, value, consumedNext: false };
}

function takeProjectFlag(
  args: string[],
  valueFlags: ReadonlySet<string> = NO_VALUE_FLAGS,
): ProjectFlagResult {
  const rest: string[] = [];
  let projectDir: string | undefined;
  let seen = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    const previousToken = i > 0 ? args[i - 1] : undefined;
    const followsValueFlag = previousToken !== undefined && valueFlags.has(previousToken);
    const isProjectFlag = !followsValueFlag && (arg === "--project" || arg.startsWith("--project="));
    if (!isProjectFlag) {
      rest.push(arg);
      continue;
    }
    if (seen) return { projectDir, rest, error: "--project given more than once" };
    seen = true;
    const parsed = parseProjectFlagValue(arg, args[i + 1]);
    if (!parsed.ok) return { projectDir, rest, error: parsed.error };
    projectDir = parsed.value;
    if (parsed.consumedNext) i += 1;
  }
  return { projectDir, rest, error: undefined };
}

interface ResolvedIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Undefined only when cwd resolution failed (deleted cwd) and none was injected. */
  projectDir: string | undefined;
  cwdError: string | undefined;
  env: EnvMap;
  raw: CliIO;
}

/** Wrap a sink so every emitted line has control bytes escaped (#542). */
function escapeControlSink(sink: (line: string) => void): (line: string) => void {
  return (line: string) => sink(escapeControlChars(line));
}

function resolveIO(ioOrPrint: CliIO | ((line: string) => void)): ResolvedIO {
  // Legacy M2 signature: main(argv, print) sent everything (incl. usage) to one sink.
  const raw: CliIO =
    typeof ioOrPrint === "function" ? { stdout: ioOrPrint, stderr: ioOrPrint } : ioOrPrint;
  // process.cwd() must never escape before main's guard (#145: deleted cwd).
  const cwdResolved = raw.projectDir !== undefined ? { cwd: raw.projectDir, cwdError: undefined } : safeCwd();
  return {
    stdout: escapeControlSink(raw.stdout ?? ((line: string) => console.log(line))),
    stderr: escapeControlSink(raw.stderr ?? ((line: string) => console.error(line))),
    projectDir: cwdResolved.cwd,
    cwdError: raw.cwdError ?? cwdResolved.cwdError,
    env: raw.env ?? process.env,
    raw,
  };
}

function usageExit(io: ResolvedIO): number {
  io.stderr(USAGE);
  return 2;
}

/**
 * A `<runId>` token must not be flag-like (#331): the core ID_PATTERN
 * (`^[a-z0-9-]{1,40}$`) allows a leading `-`, so `--bogus`/`--project`
 * otherwise validate and surface as a runtime "run dir does not exist"
 * (exit 1) instead of malformed usage (exit 2). Generated runIds never
 * start with `-`, so no legitimate id is excluded.
 */
function isRunIdToken(token: string | undefined): token is string {
  return token !== undefined && !token.startsWith("-") && isValidRunId(token);
}

/** Malformed-flag rejection: ERROR line + usage, exit 2 (usage-error contract). */
function flagErrorExit(io: ResolvedIO, message: string): number {
  io.stderr(`ERROR: ${safeBoundedEcho(message)}`);
  io.stderr(USAGE);
  return 2;
}

/** Effective project dir (flag wins); emits ERROR and returns undefined when unknowable. */
function effectiveProjectDir(io: ResolvedIO, flagProject: string | undefined): string | undefined {
  const dir = flagProject ?? io.projectDir;
  if (dir === undefined || dir === "") {
    const projectDetail =
      flagProject === undefined
        ? `: ${boundedEcho(io.cwdError ?? "no --project given and cwd unavailable")}`
        : ": --project value is empty";
    io.stderr(`ERROR: cannot determine project directory${projectDetail}`);
    return undefined;
  }
  // A mistyped --project must not be reported as a missing run.
  if (explicitProjectError(io, flagProject) !== undefined) return undefined;
  return dir;
}

/**
 * Validates an explicit `--project` argument for status (#144): a nonexistent
 * or non-directory path is an error, unlike a missing project *store* under an
 * existing project dir, which is a legitimate "no runs".
 */
function explicitProjectError(io: ResolvedIO, flagProject: string | undefined): number | undefined {
  if (flagProject === undefined) return undefined;
  // Name the actual condition (#367, mirroring core canonicalProjectDir):
  // ENOENT really is missing; an existing regular file (or a path through
  // one, ENOTDIR) is "not a directory"; anything else is uninspectable.
  try {
    if (!statSync(flagProject).isDirectory()) {
      io.stderr(`ERROR: project dir is not a directory: ${boundedEcho(flagProject)}`);
      return 1;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      io.stderr(`ERROR: project dir does not exist: ${boundedEcho(flagProject)}`);
    } else if (code === "ENOTDIR") {
      io.stderr(`ERROR: project dir is not a directory: ${boundedEcho(flagProject)}`);
    } else {
      // Code only, not the full error message: fs messages re-echo the path,
      // which would defeat the bounded echo above for huge paths (#159).
      io.stderr(
        `ERROR: cannot inspect project dir ${boundedEcho(flagProject)}: ${code ?? errorMessageOf(error)}`,
      );
    }
    return 1;
  }
  return undefined;
}

/**
 * #443: doctor's "always exits 0" guarantee must survive a throwing output
 * sink (EPIPE / closed host stdout): a broken sink loses the diagnostics,
 * but the write failure itself must never escape as a throw/rejection.
 */
function writeDoctorLine(io: ResolvedIO, line: string): void {
  try {
    io.stdout(line);
  } catch {
    return;
  }
}

function runDoctor(io: ResolvedIO): number {
  // Diagnostics only: doctor exits 0 always; every failure degrades to WARN (#145).
  try {
    const infoIo: CliIO = {
      ...io.raw,
      env: io.env,
      ...(io.projectDir !== undefined ? { projectDir: io.projectDir } : {}),
      ...(io.cwdError !== undefined ? { cwdError: io.cwdError } : {}),
    };
    for (const line of doctorLines(collectDoctorInfo(infoIo))) writeDoctorLine(io, line);
  } catch (error) {
    writeDoctorLine(
      io,
      `WARN: doctor failed to collect diagnostics: ${errorMessageOf(error)} (doctor still exits 0)`,
    );
  }
  return 0;
}

/** board.jsonl presence for a run dir: "present" | "missing" | "unreadable". */
function boardPresence(runDir: string): "present" | "missing" | "unreadable" {
  try {
    lstatSync(join(runDir, "board.jsonl"));
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

async function fetchRunListing(
  core: CoreSeam,
  projectDir: string,
  env: EnvMap,
): Promise<{ summaries: RunSummary[]; corrupt: CorruptRunSummary[] }> {
  // Prefer the Tier 1A detailed listing (valid runs + corrupt entries);
  // fall back to the legacy listRuns seam when the core predates it.
  if (typeof core.listRunsDetailed === "function") {
    const detailed = normalizeDetailedRuns(await core.listRunsDetailed({ projectDir, env }));
    return { summaries: detailed.runs, corrupt: detailed.corrupt };
  }
  return { summaries: normalizeRunSummaries(await core.listRuns({ projectDir, env })), corrupt: [] };
}

interface RunBoardView {
  unhealthy: boolean;
  messageText: string;
  incompleteText: string;
  headText: string;
}

async function boardViewForRun(
  core: CoreSeam,
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<RunBoardView> {
  // Per-run isolation: one bad run (missing/unreadable board, broken lock
  // check, symlink debris) must not abort status for the remaining runs.
  let incompleteText = "unknown";
  let headText = "-";
  let messageText: string = String(s.messageCount);
  if (s.runDir !== undefined && boardPresence(s.runDir) === "missing") {
    // createRun initializes board.jsonl before run.json, so a missing board
    // is store damage, never an empty board (#160): unknown, not 0.
    messageText = "missing";
    io.stderr(`WARN: board.jsonl missing for ${s.runId} (${join(s.runDir, "board.jsonl")} not found)`);
    return { unhealthy: true, messageText, incompleteText, headText };
  }
  try {
    const board = normalizeBoardMessages(await core.readBoard(s.runId, { projectDir, env }));
    const incomplete = incompleteMembers(board);
    incompleteText = incomplete.length === 0 ? "none" : incomplete.join(",");
    headText = String(board.at(-1)?.seq ?? 0);
    if (s.messageCount === "unknown") messageText = String(board.length);
    return { unhealthy: false, messageText, incompleteText, headText };
  } catch (error) {
    io.stderr(`ERROR: cannot read board for ${s.runId}: ${errorMessageOf(error)}`);
    return { unhealthy: true, messageText: "unknown", incompleteText, headText };
  }
}

function runStatusLine(s: RunSummary, view: RunBoardView): string {
  const openBoard = s.runDir !== undefined ? join(s.runDir, "board.jsonl") : "-";
  return `${s.runId} createdAt=${s.createdAt} messages=${view.messageText} incomplete=${view.incompleteText} title=${s.title ?? "-"} head=${view.headText} open_board=${openBoard}`;
}

// Tier 3E-B (#214/#191): member sublines under each run line, in file
// order, only when members exist. A seam without listMembers (legacy
// injected fakes) prints none (compat); a corrupt members.json WARNs
// and counts toward unhealthy exit 1 like a corrupt board.
async function printStatusMembers(
  core: CoreSeam,
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<boolean> {
  if (s.runDir === undefined || typeof core.listMembers !== "function") return false;
  try {
    const members = normalizeMemberRecords(await core.listMembers(s.runDir, { projectDir, env }));
    for (const member of members) io.stdout(memberStatusLine(member));
    return false;
  } catch (error) {
    io.stderr(`WARN: members.json corrupt or unreadable for ${s.runId}: ${errorMessageOf(error)}`);
    return true;
  }
}

// #448: stored artifacts validate when present (absent = legitimate
// pre-write state). A corrupt view/plan WARNs and counts unhealthy
// like a corrupt board/members — never a silent healthy status.
async function checkStoredArtifact(
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
  load: ((runDir: string, input: RunDirInput) => unknown) | undefined,
  label: string,
): Promise<boolean> {
  if (s.runDir === undefined || load === undefined) return false;
  try {
    await load(s.runDir, { projectDir, env });
    return false;
  } catch (error) {
    io.stderr(`WARN: ${label} corrupt or unreadable for ${s.runId}: ${errorMessageOf(error)}`);
    return true;
  }
}

function reportBoardLockWarning(
  io: ResolvedIO,
  runId: string,
  lock: BoardLockStatus,
  state: "stale" | "unknown",
): void {
  const hint =
    state === "stale"
      ? "recovery: confirm no live writer holds this run, then remove the stale lock file (status/doctor never delete it)"
      : "recovery: confirm no live writer holds this run, then remove the malformed/empty lock file (status/doctor never delete it)";
  io.stdout(
    escapeControlChars(
      `${runId} board lock ${state}: ${lock.lockPath} ownerPid=${lock.ownerPid ?? "unknown"} — ${hint}`,
    ),
  );
  io.stderr(`WARN: ${state} board lock for ${runId} at ${lock.lockPath} — ${hint}`);
}

async function checkRunBoardLock(
  core: CoreSeam,
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<boolean> {
  if (s.runDir === undefined || typeof core.boardLockStatus !== "function") return false;
  try {
    const lock = normalizeBoardLockStatus(
      await core.boardLockStatus(s.runDir, { projectDir, env }),
      s.runDir,
    );
    if (lock.state === "stale" || lock.state === "unknown") {
      reportBoardLockWarning(io, s.runId, lock, lock.state);
      return true;
    }
    return false;
  } catch (error) {
    // #439: an unverified lock check is unhealthy, exactly like the
    // stale/unknown branches above — never report healthy on a WARN.
    io.stderr(`WARN: cannot check board lock for ${s.runId}: ${errorMessageOf(error)}`);
    return true;
  }
}

function formatTeamworkGateVerdicts(
  verdicts: readonly { gate: string; verdict: string }[],
): string {
  if (verdicts.length === 0) return "none";
  return verdicts.map((entry) => `${entry.gate}=${entry.verdict}`).join(",");
}

function printTeamworkStatus(
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): boolean {
  if (s.runDir === undefined) return false;
  // Real XDG runs carry run.json; legacy/fake status seams do not. Never precheck
  // the teamwork directory itself: dangling symlinks must reach the fail-closed loaders.
  if (!existsSync(join(s.runDir, "run.json"))) return false;
  let request: ReturnType<typeof loadTeamworkRequest>;
  let plan: ReturnType<typeof loadTeamworkPlan>;
  let progress: ReturnType<typeof loadTeamworkProgress>;
  try {
    const opts = storeOptsForEnv(env);
    request = loadTeamworkRequest(s.runDir, opts);
    plan = loadTeamworkPlan(s.runDir, opts);
    progress = loadTeamworkProgress(s.runDir, opts);
  } catch (error) {
    io.stderr(`WARN: teamwork artifacts corrupt or unreadable for ${s.runId}: ${errorMessageOf(error)}`);
    return true;
  }
  if (request === undefined && plan === undefined && progress === undefined) return false;
  const gates = formatTeamworkGateVerdicts(progress?.gateVerdicts ?? []);
  const finalAudit = progress?.finalAudit;
  const finalAuditText = finalAudit ? finalAudit.gate + ":" + finalAudit.verdict : "none";
  const phase = progress?.phase ?? "-";
  const milestone = progress?.activeMilestone ?? "-";
  const generation = String(progress?.generation ?? "-");
  const integrity = request?.integrityMode ?? plan?.integrityMode ?? "-";
  const route = request?.route ?? plan?.route ?? "-";
  const workspace = request?.projectWorkspace ?? plan?.workspace ?? "-";
  io.stdout(
    escapeControlChars(
      `  teamwork phase=${phase} milestone=${milestone} generation=${generation} integrity=${integrity} route=${route} gates=${gates} final=${finalAuditText} workspace=${workspace}`,
    ),
  );
  return false;
}

async function reportRunStatus(
  core: CoreSeam,
  s: RunSummary,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<boolean> {
  const view = await boardViewForRun(core, s, projectDir, env, io);
  io.stdout(escapeControlChars(runStatusLine(s, view)));
  const membersBad = await printStatusMembers(core, s, projectDir, env, io);
  const teamworkBad = printTeamworkStatus(s, projectDir, env, io);
  const viewBad = await checkStoredArtifact(s, projectDir, env, io, core.loadView, "view.json");
  const planBad = await checkStoredArtifact(s, projectDir, env, io, core.loadPlan, "plan.json");
  const lockBad = await checkRunBoardLock(core, s, projectDir, env, io);
  return view.unhealthy || membersBad || teamworkBad || viewBad || planBad || lockBad;
}

async function runStatus(args: string[], io: ResolvedIO): Promise<number> {
  const { projectDir: flagProject, rest, error: flagError } = takeProjectFlag(args);
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  if (rest.length > 0) return usageExit(io);
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const { summaries, corrupt } = await fetchRunListing(core, projectDir, io.env);
  if (summaries.length === 0 && corrupt.length === 0) {
    io.stdout("no runs");
    return 0;
  }
  // Exit-code contract (#156/#172): status is unhealthy (exit 1) when any
  // corrupt entry, unreadable/missing board or stale/unknown board lock
  // is reported.
  let unhealthy = false;
  for (const c of corrupt) {
    unhealthy = true;
    io.stdout(
      escapeControlChars(`${c.runId} corrupt code=${c.code} error=${c.error} runDir=${c.runDir}`),
    );
  }
  for (const s of summaries) {
    if (await reportRunStatus(core, s, projectDir, io.env, io)) unhealthy = true;
  }
  return unhealthy ? 1 : 0;
}

async function runCreate(args: string[], io: ResolvedIO): Promise<number> {
  const { projectDir: flagProject, rest, error: flagError } = takeProjectFlag(args);
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  const goal = rest.join(" ").trim();
  if (goal.length === 0) return usageExit(io);
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const created = normalizeCreatedRun(
    await core.createRun({ goal, projectDir, env: io.env }),
  );
  if (created.runId === undefined) {
    io.stderr("ERROR: core.createRun returned no runId");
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
  // Strict decimal only (#146): Number() would also accept "", "1e2", "0x1".
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value)) return { status: "error" };
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return { status: "error" };
  return { status: "ok", since: n };
}

type MemberParse = { status: "error" } | { status: "ok"; member: string };

function parseMemberFlag(arg: string, rest: string[], i: number): MemberParse | undefined {
  if (!isFlagPresent(arg, "--member")) return undefined;
  const value = flagValue(arg, rest, i, "--member");
  // Flag-like values are a missing-value typo, not a member named '--since'
  // (#365): reject like --project/--clear and the kill/wake/add member
  // positionals. The space form refuses any '-'-led token; the inline form
  // (--member=-alice, #658(D)) is unambiguous and only a '--'-led value is
  // flag-like.
  // #706: values that normalize blank under core identity normalization
  // (trim + strip all leading '@', e.g. '@', '@@') are missing values too.
  if (
    value === undefined ||
    value.trim().length === 0 ||
    value.trim().replace(/^@+/, "") === "" ||
    (arg.startsWith("--member=") ? isInlineFlagLikeValue(value) : isSpacedFlagLikeValue(value))
  ) {
    return { status: "error" };
  }
  return { status: "ok", member: value };
}

type ChannelParse = { status: "error" } | { status: "ok"; channel: string };

/**
 * `#318` `--channel`: `"*"` (all) or a strict core channel name.
 * #1022: normalize the query like core readBoardForChannel / plugin
 * board_read (trim, strip `@+#`/`@`/`#`, lowercase) BEFORE validation, so
 * `OPS`, `@#ops`, `#ops` resolve to the same channel as `ops`.
 */
function parseChannelFlag(arg: string, rest: string[], i: number): ChannelParse | undefined {
  if (!isFlagPresent(arg, "--channel")) return undefined;
  const value = flagValue(arg, rest, i, "--channel");
  if (value === undefined || value.trim().length === 0) return { status: "error" };
  const trimmed = value.trim();
  if (trimmed === "*") return { status: "ok", channel: trimmed };
  const normalized = normalizeChannelForCompare(trimmed);
  if (normalized === "" || !CHANNEL_PATTERN.test(normalized)) return { status: "error" };
  return { status: "ok", channel: normalized };
}

interface ParsedBoardArgs {
  runId: string;
  projectDir: string | undefined;
  since: number | undefined;
  member: string | undefined;
  channel: string | undefined;
}

interface BoardFlagValues {
  since: number | undefined;
  member: string | undefined;
  channel: string | undefined;
}

// One token step of board-flag parsing. Returns undefined on usage error;
// `consumed` holds indices of value tokens (`--since 1` spans two tokens)
// that the S2310-safe caller loop must skip without mutating its counter.
type BoardFlagStep =
  | { status: "error"; message: string }
  | { status: "ok"; since?: number; member?: string; channel?: string; consumed: number[] };

function parseBoardFlagStep(arg: string, rest: string[], index: number): BoardFlagStep {
  const sinceResult = parseSinceFlag(arg, rest, index);
  if (sinceResult?.status === "error") {
    return { status: "error", message: "--since requires a non-negative decimal integer (e.g. 0, 12)" };
  }
  if (sinceResult?.status === "ok") {
    return { status: "ok", since: sinceResult.since, consumed: consumedIndices(arg, "--since", index) };
  }
  const memberResult = parseMemberFlag(arg, rest, index);
  if (memberResult?.status === "error") {
    return { status: "error", message: "--member requires a non-blank name (a flag-like token is not a value)" };
  }
  if (memberResult?.status === "ok") {
    return { status: "ok", member: memberResult.member, consumed: consumedIndices(arg, "--member", index) };
  }
  const channelResult = parseChannelFlag(arg, rest, index);
  if (channelResult?.status === "error") {
    return { status: "error", message: "--channel requires a channel name or *" };
  }
  if (channelResult?.status === "ok") {
    return { status: "ok", channel: channelResult.channel, consumed: consumedIndices(arg, "--channel", index) };
  }
  return { status: "error", message: `unknown board flag: ${boundedEcho(arg)}` };
}

// Indices beyond `index` consumed by this flag occurrence (value token for
// the `--flag value` form; none for `--flag=value`).
function consumedIndices(arg: string, flag: string, index: number): number[] {
  const consumed: number[] = [];
  for (let skipped = 1; skipped < flagWidth(arg, flag); skipped += 1) consumed.push(index + skipped);
  return consumed;
}

type BoardArgsParse =
  | { ok: true; parsed: ParsedBoardArgs }
  | { ok: false; message: string | undefined };

type BoardFlagOk = Extract<BoardFlagStep, { status: "ok" }>;

function applyBoardFlagStep(values: BoardFlagValues, step: BoardFlagOk): string | undefined {
  if (step.since !== undefined) {
    if (values.since !== undefined) return "--since given more than once";
    values.since = step.since;
  }
  if (step.member !== undefined) {
    if (values.member !== undefined) return "--member given more than once";
    values.member = step.member;
  }
  if (step.channel !== undefined) {
    if (values.channel !== undefined) return "--channel given more than once";
    values.channel = step.channel;
  }
  return undefined;
}

function parseBoardArgs(args: string[]): BoardArgsParse {
  const runId = args[0];
  if (!isRunIdToken(runId)) return { ok: false, message: undefined };
  const { projectDir, rest, error: projectError } = takeProjectFlag(args.slice(1), BOARD_VALUE_FLAGS);
  if (projectError !== undefined) return { ok: false, message: projectError };
  const values: BoardFlagValues = { since: undefined, member: undefined, channel: undefined };
  const handled = new Set<number>();
  for (let index = 0; index < rest.length; index += 1) {
    if (handled.has(index)) continue;
    const step = parseBoardFlagStep(rest[index] as string, rest, index);
    if (step.status === "error") return { ok: false, message: step.message };
    const duplicateError = applyBoardFlagStep(values, step);
    if (duplicateError !== undefined) return { ok: false, message: duplicateError };
    for (const consumed of step.consumed) handled.add(consumed);
  }
  return { ok: true, parsed: { runId, projectDir, since: values.since, member: values.member, channel: values.channel } };
}

interface WakeOptions {
  mentionsOnly: boolean;
  subscribedChannels: string[];
  allChannels: boolean;
  channels?: Array<{ name: string; archived: boolean }>;
}

function subscribedChannelsOf(found: Record<string, unknown>): string[] {
  const channelsRaw = found["channels"];
  const subscribedChannels = ["main"];
  if (!Array.isArray(channelsRaw)) return subscribedChannels;
  for (const channel of channelsRaw) {
    if (typeof channel === "string" && channel !== "main" && !subscribedChannels.includes(channel)) {
      subscribedChannels.push(channel);
    }
  }
  return subscribedChannels;
}

function wakeOptionsFromRecord(
  found: Record<string, unknown>,
  registryChannels: Array<{ name: string; archived: boolean }> | undefined,
  key: string,
): WakeOptions {
  const memberName = pickString(found, ["name"]) ?? key;
  const memberRole = pickString(found, ["role"]) ?? "worker";
  return {
    mentionsOnly: typeof found["mentionsOnly"] === "boolean" ? found["mentionsOnly"] : true,
    subscribedChannels: subscribedChannelsOf(found),
    allChannels: isAllChannelMember({ name: memberName, role: memberRole }),
    ...(registryChannels !== undefined ? { channels: registryChannels } : {}),
  };
}

// Registry parity: when the seam can resolve the run and list members,
// derive the member's wake options (mentionsOnly + subscriptions) from
// its record, exactly as the plugin's board_wait does; seams without
// resolveRunDir/listMembers (test fakes) or unregistered members keep
// the legacy defaults (mentionsOnly=true, ["main"]).
// #391: when BOTH seam ops exist, a derivation failure (corrupt
// members.json) fails CLOSED — it propagates to main's ERROR/exit 1
// exactly like `status`, never silently degrading to legacy wake
// defaults (the plugin's board_wait / core messagesFor fail closed on
// the same corrupt registry, so the CLI wake view must not diverge).
async function deriveWakeOptions(
  core: CoreSeam,
  runId: string,
  member: string,
  projectDir: string,
  env: EnvMap,
): Promise<WakeOptions | undefined> {
  if (typeof core.resolveRunDir !== "function") return undefined;
  if (typeof core.loadMembers !== "function" && typeof core.listMembers !== "function") return undefined;
  const runDir = await seamResolveRunDir(core, runId, projectDir, env);
  const snapshot = await loadMemberSnapshot(core, runDir, projectDir, env);
  const key = member.trim().replace(/^@+/, "").toLowerCase();
  const found = snapshot.records.find(
    (rec) => pickString(rec, ["name"])?.trim().replace(/^@+/, "").toLowerCase() === key,
  );
  if (found === undefined) return undefined;
  return wakeOptionsFromRecord(found, snapshot.channels, key);
}

async function filterBoardMessages(
  core: CoreSeam,
  messages: BoardMessage[],
  runId: string,
  since: number | undefined,
  member: string | undefined,
  projectDir: string,
  env: EnvMap,
): Promise<BoardMessage[]> {
  // CLI-side filtering too: correct even if the injected core ignores
  // since/member. `--member` filters via core `messagesFor` over the
  // normalized readBoard results (#247) — the wake rule is core's alone;
  // wakesCliMember (delegating to wakesMember) remains for test compat.
  if (member !== undefined) {
    const wakeOptions = await deriveWakeOptions(core, runId, member, projectDir, env);
    if (wakeOptions !== undefined) return messagesFor(member, messages, since ?? 0, undefined, wakeOptions);
    return messagesFor(member, messages, since ?? 0);
  }
  if (since !== undefined) return messages.filter((m) => m.seq > since);
  return messages;
}

function filterBoardChannel(messages: BoardMessage[], channel: string | undefined): BoardMessage[] {
  // #318/#754: CLI-side home-channel filter (composes after since/member);
  // "*" reads every channel. Normalized messages carry `channel`; compare
  // with core's normalizeChannelForCompare (trim, strip @#/<@#> prefix,
  // lowercase) so legacy/tolerated stored channels match core reads.
  if (channel === undefined || channel === "*") return messages;
  const wanted = normalizeChannelForCompare(channel);
  return messages.filter((m) => normalizeChannelForCompare(m.channel ?? "main") === wanted);
}

async function runBoard(args: string[], io: ResolvedIO): Promise<number> {
  const result = parseBoardArgs(args);
  if (!result.ok) {
    return result.message !== undefined ? flagErrorExit(io, result.message) : usageExit(io);
  }
  const { runId, projectDir: flagProject, since, member, channel } = result.parsed;
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const rawMessages = await core.readBoard(runId, {
    projectDir,
    env: io.env,
    ...(since !== undefined ? { since } : {}),
    ...(member !== undefined ? { member } : {}),
  });
  let messages = normalizeBoardMessages(rawMessages);
  messages = await filterBoardMessages(core, messages, runId, since, member, projectDir, io.env);
  messages = filterBoardChannel(messages, channel);
  for (const m of messages) io.stdout(escapeControlChars(`#${m.seq} ${m.from}: ${m.text}`));
  return 0;
}

/** #754/#1019: exact core `normalizeChannelForCompare` behavior (core helper is unexported). */
function normalizeChannelForCompare(raw: string): string {
  return raw.trim().replace(/^@+#/, "").replace(/^[@#]/, "").toLowerCase();
}

/** Resolve a runId through the seam; a missing seam op is a runtime ERROR (exit 1 via main). */
async function seamResolveRunDir(
  core: CoreSeam,
  runId: string,
  projectDir: string,
  env: EnvMap,
): Promise<string> {
  if (typeof core.resolveRunDir !== "function") {
    throw new TypeError("core seam: resolveRunDir not available (inject resolveRunDir or use the real core)");
  }
  const raw = await core.resolveRunDir({ runId, projectDir, env });
  if (typeof raw !== "string" || raw === "") {
    throw new Error(`core seam: resolveRunDir returned no run dir for ${runId}`);
  }
  return raw;
}

function seamRequired<T>(fn: T | undefined, name: string): T {
  if (typeof fn !== "function") {
    throw new TypeError(`core seam: ${name} not available from the core module (Tier 3E-A pending integration)`);
  }
  return fn;
}

async function runMonitor(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  if (!isRunIdToken(runId)) return usageExit(io);
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(args.slice(1));
  if (projectError !== undefined) return flagErrorExit(io, projectError);
  if (rest.length > 0) return flagErrorExit(io, `unknown monitor argument: ${boundedEcho(rest[0] as string)}`);
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  const detectStallFn = seamRequired(core.detectStall, "detectStall");
  const snapshot = await loadMemberSnapshot(core, runDir, projectDir, io.env);
  const members = snapshot.records;
  const board = normalizeBoardMessages(await core.readBoard(runId, { projectDir, env: io.env }));
  // #747/#856 seam: forward registry channel records from the same single
  // loadMembers snapshot so unknown/archived @#channel addresses follow real
  // wake semantics in detectStall.
  const channels = snapshot.channels;
  // #593: doneSeq: last seq with a normalized coordinator author
  // (trim/strip-all-@/lowercase, matching the plugin's monitorDoneSeq) and
  // kind==="done" (null if none).
  let doneSeq: number | null = null;
  for (const message of board) {
    const author = message.from.trim().replace(/^@+/, "").toLowerCase();
    if (author === "coordinator" && message.kind === "done") doneSeq = message.seq;
  }
  const stallInput: {
    members: unknown[];
    board: unknown[];
    doneSeq: number | null;
    channels?: readonly { name: string; archived?: boolean }[];
  } = { members, board, doneSeq };
  if (channels !== undefined) stallInput.channels = channels;
  const report = normalizeStallReport(await detectStallFn(stallInput));
  if (!report.stalled) {
    io.stdout("stall: none");
    return 0;
  }
  const cause = report.cause ?? "unknown";
  const waitingOn = report.waitingOn.length > 0 ? report.waitingOn.join(",") : "-";
  const cite = report.citeSeqs.length > 0 ? report.citeSeqs.map((n) => `#${n}`).join(",") : "-";
  const since = report.sinceSeq === null ? "-" : String(report.sinceSeq);
  io.stdout(`stall: ${cause} waitingOn=${waitingOn} cite=${cite} since=${since}`);
  io.stdout(report.summary !== "" ? report.summary : cause);
  return 3;
}

/**
 * #585/#440: surface bounded best-effort bookkeeping failures without changing
 * the command outcome; a broken stderr sink must not fail a landed board post.
 */
function reportBestEffortWarning(io: ResolvedIO, context: string, failures: readonly string[]): void {
  if (failures.length === 0) return;
  const shown = failures.slice(0, 3).join("; ");
  const suffix = failures.length > 3 ? ` (+${failures.length - 3} more)` : "";
  try {
    io.stderr(`WARN: ${context} best-effort failures (delivery unaffected): ${shown}${suffix}`);
  } catch {
    return;
  }
}

/**
 * #585: registered-author receipt parity with the plugin's board_post —
 * after a board post lands, refresh `lastPostSeq`/`state` for the author
 * only when that author is a registered member. Unregistered system authors
 * (e.g. `monitor`) are skipped without error; a receipt failure is reported
 * as a bounded warning but never fails the landed post. Injected fakes
 * without the receipt/list ops skip the bookkeeping; the real core wires both.
 */
async function updateAuthorReceipt(
  core: CoreSeam,
  runDir: string,
  author: string,
  seq: number,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<void> {
  const updateFn = core.updateMember;
  const listFn = core.listMembers;
  if (typeof updateFn !== "function" || typeof listFn !== "function") return;
  const failures: string[] = [];
  try {
    const key = author.trim().replace(/^@+/, "").toLowerCase();
    const members = normalizeMemberRecords(await listFn(runDir, { projectDir, env }));
    const registered =
      key !== "" &&
      members.some((member) => {
        const name = pickString(member, ["name"]);
        return name?.trim().replace(/^@+/, "").toLowerCase() === key;
      });
    if (!registered) return;
    await updateFn(runDir, author, { lastPostSeq: seq, state: "working" }, { projectDir, env });
  } catch (error) {
    failures.push(errorMessageOf(error));
  }
  reportBestEffortWarning(io, "CLI post author receipt", failures);
}

/** Append one board message through the seam and print it board-style (#350 post/wake). */
async function appendAndPrint(
  core: CoreSeam,
  runDir: string,
  from: string,
  text: string,
  projectDir: string,
  env: EnvMap,
  io: ResolvedIO,
): Promise<void> {
  const appendFn = seamRequired(core.appendBoardMessage, "appendBoardMessage");
  const raw = await appendFn(runDir, { from, text }, { projectDir, env });
  const messages = normalizeBoardMessages([raw]);
  const message = messages[0];
  if (message === undefined) throw new Error("core seam: appendBoardMessage returned no message");
  io.stdout(escapeControlChars(`#${message.seq} ${message.from}: ${message.text}`));
  await updateAuthorReceipt(core, runDir, from, message.seq, projectDir, env, io);
}

const CONTROL_WAIT_DEFAULT_MS = 10_000;

function extractOfflineFlag(args: string[]): { offline: boolean; rest: string[]; error?: string } {
  let offline = false;
  let sawTerminator = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (sawTerminator) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      sawTerminator = true;
      rest.push(arg);
      continue;
    }
    if (arg === "--offline") {
      if (offline) return { offline, rest, error: "--offline given more than once" };
      offline = true;
      continue;
    }
    rest.push(arg);
  }
  return { offline, rest };
}

function controlDirectoryExistsCli(runDir: string): boolean {
  try {
    lstatSync(join(runDir, "control"));
    return true;
  } catch {
    return false;
  }
}

function emitControlFallbackNote(io: ResolvedIO, runDir: string, timedOut: boolean): void {
  if (!timedOut && !controlDirectoryExistsCli(runDir)) return;
  try {
    io.stderr("note: no live plugin session; fell back to cooperative mode");
  } catch {
    return;
  }
}

function tryReadLiveControlCli(runDir: string, env: EnvMap): boolean {
  try {
    return readLiveControlHeartbeat(runDir, storeOptsForEnv(env)) !== null;
  } catch {
    return false;
  }
}

interface ControlDispatchResult {
  handled: boolean;
  code: number;
  timedOut: boolean;
}

function controlWaitMsFor(io: ResolvedIO, override?: number): number {
  if (override !== undefined) return override;
  const raw = io.raw.controlWaitMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : CONTROL_WAIT_DEFAULT_MS;
}

function printControlResponse(io: ResolvedIO, response: ControlResponse): number {
  if (response.ok) {
    if (response.output !== "") io.stdout(response.output);
    return response.exitCode;
  }
  const detail = response.error ?? (response.output !== "" ? response.output : "control request failed");
  io.stderr(detail.startsWith("ERROR:") ? detail : `ERROR: ${detail}`);
  return response.exitCode === 0 ? 1 : response.exitCode;
}

type ControlWaitOutcome =
  | { kind: "response"; response: ControlResponse }
  | { kind: "withdrawn" }
  | { kind: "owned" };

/**
 * Wait for the plugin response; on timeout atomically withdraw an unclaimed
 * request so cooperative fallback cannot race a later poller execution.
 * When the plugin already claimed the request (or withdrawal cannot be
 * proven), return `owned` so callers never repeat the effect.
 */
async function waitForControlOutcome(
  runDir: string,
  requestId: string,
  waitMs: number,
  opts: StoreOptions,
): Promise<ControlWaitOutcome> {
  const response = await waitForControlResponse(runDir, requestId, waitMs, opts);
  if (response !== null) return { kind: "response", response };
  let withdrawn = false;
  try {
    withdrawn = withdrawControlRequest(runDir, requestId, opts);
  } catch {
    return { kind: "owned" };
  }
  if (withdrawn) return { kind: "withdrawn" };
  const late = await waitForControlResponse(runDir, requestId, 0, opts);
  if (late !== null) return { kind: "response", response: late };
  return { kind: "owned" };
}

function reportOwnedControlTimeout(io: ResolvedIO, op: string, requestId: string): void {
  io.stderr(
    `ERROR: ${op} control request ${requestId} was already claimed by the live plugin but produced no response; outcome unknown — check the board/status before retrying`,
  );
}

async function maybeDispatchControlRequest(
  op: ControlOp,
  args: Record<string, unknown>,
  runDir: string,
  io: ResolvedIO,
  offline: boolean,
): Promise<ControlDispatchResult> {
  if (offline) return { handled: false, code: 0, timedOut: false };
  if (!tryReadLiveControlCli(runDir, io.env)) return { handled: false, code: 0, timedOut: false };
  const opts = storeOptsForEnv(io.env);
  let requestId: string;
  try {
    requestId = enqueueControlRequest(runDir, { op, args }, opts).id;
  } catch (error) {
    io.stderr(`ERROR: ${errorMessageOf(error)}`);
    return { handled: true, code: 1, timedOut: false };
  }
  const outcome = await waitForControlOutcome(runDir, requestId, controlWaitMsFor(io), opts);
  if (outcome.kind === "response") {
    return { handled: true, code: printControlResponse(io, outcome.response), timedOut: false };
  }
  if (outcome.kind === "withdrawn") {
    return { handled: false, code: 0, timedOut: true };
  }
  reportOwnedControlTimeout(io, op, requestId);
  return { handled: true, code: 1, timedOut: true };
}

async function runPost(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  if (!isRunIdToken(runId)) return usageExit(io);
  const offlineParsed = extractOfflineFlag(args.slice(1));
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(offlineParsed.rest);
  const flagError = offlineParsed.error ?? projectError;
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  const from = rest[0];
  const text = rest.slice(1).join(" ");
  if (from === undefined || from.trim() === "" || from.startsWith("-")) {
    return usageExit(io);
  }
  // #728: statically malformed authors are usage errors before any core call
  // (core normalizes with trim + strip all leading '@', without lowercasing).
  // Registration/killed-author refusals remain runtime errors in core.
  const normalizedFrom = from.trim().replace(/^@+/, "");
  if (!MEMBER_PATTERN.test(normalizedFrom)) {
    return flagErrorExit(io, `message author is not a valid member name: ${safeBoundedEcho(from)}`);
  }
  if (text.trim() === "") {
    return usageExit(io);
  }
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  const dispatched = await maybeDispatchControlRequest(
    "post",
    { runId, from: normalizedFrom, text },
    runDir,
    io,
    offlineParsed.offline,
  );
  if (dispatched.handled) return dispatched.code;
  if (!offlineParsed.offline) emitControlFallbackNote(io, runDir, dispatched.timedOut);
  await appendAndPrint(core, runDir, from, text, projectDir, io.env, io);
  return 0;
}

type WakeTextParse = { ok: true; text: string | undefined } | { ok: false; error: string };

function parseWakeTextValue(
  token: string,
  next: string | undefined,
  current: string | undefined,
): { ok: true; value: string } | { ok: false; error: string } {
  if (current !== undefined) return { ok: false, error: "--text given more than once" };
  const value = token === "--text" ? next : token.slice("--text=".length);
  if (
    value === undefined ||
    value.trim() === "" ||
    (token !== "--text" ? isInlineFlagLikeValue(value) : isSpacedFlagLikeValue(value))
  ) {
    return { ok: false, error: "--text requires a value (a flag-like token is not a value)" };
  }
  return { ok: true, value };
}

function parseWakeText(rest: string[]): WakeTextParse {
  let text: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!isFlagPresent(token, "--text")) {
      if (token.startsWith("-")) return { ok: false, error: `unknown wake flag: ${boundedEcho(token)}` };
      return { ok: false, error: `unexpected wake argument: ${boundedEcho(token)}` };
    }
    const parsed = parseWakeTextValue(token, rest[i + 1], text);
    if (!parsed.ok) return parsed;
    text = parsed.value;
    if (token === "--text") i += 1;
  }
  return { ok: true, text };
}

async function runWake(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  const member = args[1];
  if (
    !isRunIdToken(runId) ||
    member === undefined ||
    member.trim() === "" ||
    member.startsWith("-")
  ) {
    return usageExit(io);
  }
  const memberError = memberArgShapeError(member);
  if (memberError !== undefined) return flagErrorExit(io, memberError);
  const offlineParsed = extractOfflineFlag(args.slice(2));
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(offlineParsed.rest, WAKE_VALUE_FLAGS);
  const flagError = offlineParsed.error ?? projectError;
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  const parsedText = parseWakeText(rest);
  if (!parsedText.ok) return flagErrorExit(io, parsedText.error);
  const text = parsedText.text;
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  // Unknown member throws here -> main ERROR exit 1 (no doorbell posted).
  const getMemberFn = seamRequired(core.getMember, "getMember");
  const memberRecord = asRecord(await getMemberFn(runDir, member, { projectDir, env: io.env }));
  // #704/#855/#858: getMember resolves normalized aliases (trim, strip all
  // '@', lowercase); key every guard and output off the resolved canonical
  // member name, failing closed on null/missing records, never raw argv.
  const canonical = canonicalMemberFromRecord(memberRecord, member);
  // #658(B): a doorbell to a killed member wakes nobody (seq wasted), and
  // wake authors as coordinator, so waking coordinator itself is a
  // self-doorbell. Both are runtime refusals (exit 1 via main), no post.
  if (canonical === "coordinator") {
    throw new Error("cannot wake coordinator: coordinator authors the wake doorbell");
  }
  if (memberRecord?.["state"] === "killed") {
    throw new Error(`cannot wake killed member: ${canonical}`);
  }
  const wakeArgs: Record<string, unknown> = { runId, member: canonical };
  if (text !== undefined) wakeArgs["text"] = text;
  const dispatched = await maybeDispatchControlRequest(
    "wake",
    wakeArgs,
    runDir,
    io,
    offlineParsed.offline,
  );
  if (dispatched.handled) return dispatched.code;
  if (!offlineParsed.offline) emitControlFallbackNote(io, runDir, dispatched.timedOut);
  const doorbell = doorbellText(canonical, text);
  await appendAndPrint(core, runDir, "coordinator", doorbell, projectDir, io.env, io);
  return 0;
}

/** Close an fd while reporting (never swallowing) any close failure. */
function closeFdReporting(fd: number): string | undefined {
  try {
    closeSync(fd);
    return undefined;
  } catch (error) {
    return errorMessageOf(error);
  }
}

/**
 * Exact child path under a contained run dir: lexical boundary check plus
 * lstat of the run dir (must be a real directory, not a symlink).
 */
function containedRunChildPath(runDir: string, fileName: string): string {
  const root = resolve(runDir);
  const candidate = resolve(root, fileName);
  const rel = relative(root, candidate);
  if (
    rel === "" ||
    rel !== fileName ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`path escapes run directory: ${safeBoundedEcho(candidate)}`);
  }
  let rootInfo;
  try {
    rootInfo = lstatSync(root);
  } catch (error) {
    throw new Error(`cannot inspect run directory ${safeBoundedEcho(root)}: ${errorMessageOf(error)}`);
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`run directory is not a real directory: ${safeBoundedEcho(root)}`);
  }
  return candidate;
}

/**
 * #726: prove board.jsonl can be opened for append BEFORE addMember mutates
 * members.json. O_NOFOLLOW|O_APPEND open (no O_CREAT; createRun owns the
 * board file), fstat regular-file check, close without writing anything.
 */
function assertBoardAppendable(runDir: string): void {
  const boardPath = containedRunChildPath(runDir, "board.jsonl");
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    fd = openSync(
      boardPath,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | noFollow | (fsConstants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      throw new Error(`board is not a regular file: ${boardPath}`);
    }
  } catch (error) {
    const detail = errorMessageOf(error);
    if (fd !== undefined) {
      const closeError = closeFdReporting(fd);
      fd = undefined;
      if (closeError !== undefined) {
        throw new Error(
          `cannot append to board ${boardPath}: ${detail}; close failed: ${closeError}`,
        );
      }
    }
    throw new Error(`cannot append to board ${boardPath}: ${detail}`);
  }
  if (fd !== undefined) {
    const closeError = closeFdReporting(fd);
    if (closeError !== undefined) {
      throw new Error(`cannot append to board ${boardPath}: close failed: ${closeError}`);
    }
  }
}

type AddFlagValue = { ok: true; value: string; consumedNext: boolean } | { ok: false; error: string };
type AddFlagStep = { ok: true; consumedNext: boolean } | { ok: false; error: string };

interface AddFlagState {
  brief?: string;
  role?: string;
  workspaceMode?: string;
  model?: TierModelRef;
}

function takeAddFlagValue(token: string, flag: string, next: string | undefined): AddFlagValue {
  const inline = token.startsWith(`${flag}=`) ? token.slice(flag.length + 1) : undefined;
  if (inline !== undefined) {
    if (inline.trim() === "" || isInlineFlagLikeValue(inline)) {
      return { ok: false, error: `${flag} requires a value (a flag-like token is not a value)` };
    }
    return { ok: true, value: inline, consumedNext: false };
  }
  if (next === undefined || next.trim() === "" || isSpacedFlagLikeValue(next)) {
    return { ok: false, error: `${flag} requires a value (a flag-like token is not a value)` };
  }
  return { ok: true, value: next, consumedNext: true };
}

function parseBriefFlag(token: string, next: string | undefined, state: AddFlagState): AddFlagStep | undefined {
  if (!isFlagPresent(token, "--brief")) return undefined;
  if (state.brief !== undefined) return { ok: false, error: "--brief given more than once" };
  const taken = takeAddFlagValue(token, "--brief", next);
  if (!taken.ok) return taken;
  state.brief = taken.value;
  return { ok: true, consumedNext: taken.consumedNext };
}

function parseRoleFlag(token: string, next: string | undefined, state: AddFlagState): AddFlagStep | undefined {
  if (!isFlagPresent(token, "--role")) return undefined;
  if (state.role !== undefined) return { ok: false, error: "--role given more than once" };
  const taken = takeAddFlagValue(token, "--role", next);
  if (!taken.ok) return taken;
  if (!ROLE_PATTERN.test(taken.value)) {
    return { ok: false, error: `member role is not valid: ${safeBoundedEcho(taken.value)}` };
  }
  state.role = taken.value;
  return { ok: true, consumedNext: taken.consumedNext };
}

function parseWorkspaceFlag(token: string, next: string | undefined, state: AddFlagState): AddFlagStep | undefined {
  if (!isFlagPresent(token, "--workspace")) return undefined;
  if (state.workspaceMode !== undefined) return { ok: false, error: "--workspace given more than once" };
  const taken = takeAddFlagValue(token, "--workspace", next);
  if (!taken.ok) return taken;
  if (taken.value !== "inherit" && taken.value !== "share" && taken.value !== "branch") {
    return { ok: false, error: "--workspace requires inherit|share|branch" };
  }
  state.workspaceMode = taken.value;
  return { ok: true, consumedNext: taken.consumedNext };
}

function parseModelFlag(token: string, next: string | undefined, state: AddFlagState): AddFlagStep | undefined {
  if (!isFlagPresent(token, "--model")) return undefined;
  if (state.model !== undefined) return { ok: false, error: "--model given more than once" };
  const taken = takeAddFlagValue(token, "--model", next);
  if (!taken.ok) return taken;
  const parsed = parseTierModelSpec(taken.value);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  state.model = parsed.ref;
  return { ok: true, consumedNext: taken.consumedNext };
}

function parseOneAddFlag(token: string, next: string | undefined, state: AddFlagState): AddFlagStep {
  const brief = parseBriefFlag(token, next, state);
  if (brief !== undefined) return brief;
  const role = parseRoleFlag(token, next, state);
  if (role !== undefined) return role;
  const workspace = parseWorkspaceFlag(token, next, state);
  if (workspace !== undefined) return workspace;
  const model = parseModelFlag(token, next, state);
  if (model !== undefined) return model;
  if (token.startsWith("-")) return { ok: false, error: `unknown add flag: ${boundedEcho(token)}` };
  return { ok: false, error: `unexpected add argument: ${boundedEcho(token)}` };
}

type AddFlagsParse = { ok: true; state: AddFlagState } | { ok: false; error: string };

function parseAddFlags(rest: string[]): AddFlagsParse {
  const state: AddFlagState = {};
  for (let i = 0; i < rest.length; i += 1) {
    const step = parseOneAddFlag(rest[i] as string, rest[i + 1], state);
    if (!step.ok) return { ok: false, error: step.error };
    if (step.consumedNext) i += 1;
  }
  return { ok: true, state };
}

function prepareAddBrief(runDir: string, name: string, brief: string | undefined): string | undefined {
  if (brief === undefined) return undefined;
  const briefText = `@${name} ${brief}`;
  // #726: prove board.jsonl is appendable before addMember mutates it.
  const briefBytes = persistedJsonStringBytes(briefText);
  if (briefBytes > MAX_BOARD_TEXT_BYTES) {
    throw new Error(
      `message text must be at most ${MAX_BOARD_TEXT_BYTES} bytes (persisted JSON string bytes, got ${briefBytes})`,
    );
  }
  assertBoardAppendable(runDir);
  return briefText;
}

async function rollbackAddedMember(
  core: CoreSeam,
  runDir: string,
  createdMember: unknown,
  projectDir: string,
  env: EnvMap,
  cause: unknown,
): Promise<void> {
  try {
    const removeFn = seamRequired(core.removeAddedMember, "removeAddedMember");
    const removed = await removeFn(runDir, createdMember, { projectDir, env });
    if (removed !== true) {
      throw new Error("core seam: removeAddedMember returned no removal for the added member");
    }
  } catch (rollbackError) {
    throw new Error(
      `add --brief failed (${errorMessageOf(cause)}); rollback of member registration failed: ${errorMessageOf(rollbackError)}`,
    );
  }
}

// #726: on a later append failure, roll back only this command's
// registration via the core lock-guarded conditional remove (preserving
// concurrent writers).
async function appendAddBrief(
  core: CoreSeam,
  runDir: string,
  createdMember: unknown,
  briefText: string,
  projectDir: string,
  env: EnvMap,
): Promise<number> {
  try {
    const appendFn = seamRequired(core.appendBoardMessage, "appendBoardMessage");
    const raw = await appendFn(
      runDir,
      { from: "coordinator", text: briefText, channel: "main" },
      { projectDir, env },
    );
    const message = normalizeBoardMessages([raw])[0];
    if (message === undefined) throw new Error("core seam: appendBoardMessage returned no message");
    return message.seq;
  } catch (error) {
    await rollbackAddedMember(core, runDir, createdMember, projectDir, env, error);
    throw error;
  }
}

async function runAdd(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  const name = args[1];
  if (
    !isRunIdToken(runId) ||
    name === undefined ||
    name.trim() === "" ||
    name.startsWith("-")
  ) {
    return usageExit(io);
  }
  const offlineParsed = extractOfflineFlag(args.slice(2));
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(offlineParsed.rest, ADD_VALUE_FLAGS);
  const flagError = offlineParsed.error ?? projectError;
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  if (!MEMBER_PATTERN.test(name)) {
    return flagErrorExit(io, `member name is not a valid member name: ${safeBoundedEcho(name)}`);
  }
  // #705: reserved registration names (all/coordinator/coordinator-*) are
  // statically invalid; reject at the CLI layer as usage errors (#544 class).
  if (isReservedMemberName(name)) {
    return flagErrorExit(io, `member name is reserved: ${safeBoundedEcho(name)}`);
  }
  const flags = parseAddFlags(rest);
  if (!flags.ok) return flagErrorExit(io, flags.error);
  const { brief, role, workspaceMode, model } = flags.state;
  const standing = standingRoleOfName(name);
  if (standing !== null && standing !== (role ?? "worker")) {
    return flagErrorExit(io, `member name ${safeBoundedEcho(name)} belongs to the ${standing} role: add --role ${standing} or pick another name`);
  }
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  // #546: fail closed on a corrupt/missing run.json before any member or
  // board mutation (non-brief add previously skipped every run/board gate),
  // surfaced as ERROR exit 1 via main.
  const loadRunFn = seamRequired(core.loadRun, "loadRun");
  await loadRunFn(runDir, { projectDir, env: io.env });
  // #745: board health gate applies to every add (not only --brief), matching
  // status/board/monitor/post/kill/tiers: missing/corrupt board.jsonl refuses
  // mutation before any member or brief write.
  await core.readBoard(runId, { projectDir, env: io.env });
  const addArgs: Record<string, unknown> = {
    runId,
    name,
    brief: brief ?? `CLI add ${name}`,
    role: role ?? "worker",
    workspace: workspaceMode ?? "inherit",
  };
  if (model !== undefined) addArgs["model"] = model;
  const dispatched = await maybeDispatchControlRequest(
    "add",
    addArgs,
    runDir,
    io,
    offlineParsed.offline,
  );
  if (dispatched.handled) return dispatched.code;
  const briefText = prepareAddBrief(runDir, name, brief);
  const addFn = seamRequired(core.addMember, "addMember");
  const createdMember = await addFn(
    runDir,
    {
      name,
      role: role ?? "worker",
      parentMember: "coordinator",
      workspace: { mode: workspaceMode ?? "inherit" },
      ...(model !== undefined ? { model } : {}),
    },
    { projectDir, env: io.env },
  );
  let briefSeq: number | undefined;
  if (briefText !== undefined) {
    briefSeq = await appendAddBrief(core, runDir, createdMember, briefText, projectDir, io.env);
  }
  io.stdout(
    `added-unbound ${name} (registered waiting; no host session created — bare CLI has no live plugin session; fell back to cooperative mode; use teamwork_swarm_add in-session to bind a session)${
      workspaceMode === undefined || workspaceMode === "inherit"
        ? ""
        : `; no ${workspaceMode} workspace exists yet: only the mode is recorded, and swarm_add makes the folder when it binds a session`
    }`,
  );
  if (briefSeq !== undefined) {
    await updateAuthorReceipt(core, runDir, "coordinator", briefSeq, projectDir, io.env, io);
  }
  return 4;
}

type KillFlagsParse = { ok: true; force: boolean } | { ok: false; error: string };

function parseKillFlagToken(token: string, force: boolean): KillFlagsParse {
  if (token === "--force") {
    if (force) return { ok: false, error: "--force given more than once" };
    return { ok: true, force: true };
  }
  if (token.startsWith("--force=")) return { ok: false, error: "--force takes no value" };
  if (token.startsWith("-")) return { ok: false, error: `unknown kill flag: ${boundedEcho(token)}` };
  return { ok: false, error: `unexpected kill argument: ${boundedEcho(token)}` };
}

function parseKillFlags(rest: string[]): KillFlagsParse {
  let force = false;
  for (const token of rest) {
    const step = parseKillFlagToken(token, force);
    if (!step.ok) return step;
    force = step.force;
  }
  return { ok: true, force };
}

async function assertLandableForKill(
  getMemberFn: NonNullable<CoreSeam["getMember"]>,
  landFn: NonNullable<CoreSeam["landMemberWorkspace"]>,
  runDir: string,
  canonical: string,
  projectDir: string,
  env: EnvMap,
): Promise<void> {
  const land = asRecord(await landFn(runDir, canonical, { projectDir, env })) ?? {};
  const commitsAhead =
    typeof land["commitsAhead"] === "number" && Number.isFinite(land["commitsAhead"])
      ? Math.trunc(land["commitsAhead"] as number)
      : 0;
  // #552: landMemberWorkspace returns landed:false for a dirty tree even
  // when commitsAhead is 0; only an explicit landed:true may proceed.
  const landed = land["landed"] === true;
  if (landed) return;
  // #1015: landMemberWorkspace only returns {landed, commitsAhead}; read
  // the refreshed member workspace to surface the dirty veto even when
  // commitsAhead>0. A dirty tree cannot be cleared by `land` (dirty work
  // still vetoes kill), so never advise landing while dirty (#859).
  const refreshedRecord = asRecord(await getMemberFn(runDir, canonical, { projectDir, env }));
  const workspace = asRecord(refreshedRecord?.["workspace"]);
  const dirty = workspace?.["dirty"] === true;
  const dirtyCause = dirty || commitsAhead === 0;
  const hint = dirtyCause
    ? "commit or discard the uncommitted/dirty changes first, or re-run with --force"
    : "land its workspace first, or re-run with --force";
  throw new Error(
    `member ${canonical} has unlanded work (commitsAhead=${commitsAhead}${dirtyCause ? "; uncommitted/dirty workspace" : ""}): ${hint}`,
  );
}

async function runKill(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  const member = args[1];
  if (
    !isRunIdToken(runId) ||
    member === undefined ||
    member.trim() === "" ||
    member.startsWith("--") ||
    member.startsWith("-")
  ) {
    return usageExit(io);
  }
  const memberError = memberArgShapeError(member);
  if (memberError !== undefined) return flagErrorExit(io, memberError);
  const offlineParsed = extractOfflineFlag(args.slice(2));
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(offlineParsed.rest);
  const flagError = offlineParsed.error ?? projectError;
  if (flagError !== undefined) return flagErrorExit(io, flagError);
  const parsedFlags = parseKillFlags(rest);
  if (!parsedFlags.ok) return flagErrorExit(io, parsedFlags.error);
  const force = parsedFlags.force;
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  // Fail closed on a corrupt run (#335): `status` declares a run with an
  // unparsable run.json corrupt, so kill must not mutate members.json
  // inside it. Load/validate run.json first, exactly like `tiers` does;
  // a load failure is a runtime ERROR exit 1 via main, before any flag.
  const loadRunFn = seamRequired(core.loadRun, "loadRun");
  await loadRunFn(runDir, { projectDir, env: io.env });
  // #547: also fail closed when board.jsonl is missing/damaged (readBoard
  // enforces run + board health), matching status/board/monitor/post and
  // never flagging a member in a split-brain run.
  await core.readBoard(runId, { projectDir, env: io.env });
  const getMemberFn = seamRequired(core.getMember, "getMember");
  const landFn = seamRequired(core.landMemberWorkspace, "landMemberWorkspace");
  const markFn = seamRequired(core.markMemberKilled, "markMemberKilled");
  // Unknown member throws here -> main ERROR exit 1 (never flagged).
  const record = asRecord(await getMemberFn(runDir, member, { projectDir, env: io.env }));
  // #702/#855: resolve the canonical member identity from the returned record
  // (trim, strip all leading '@', lowercase; fail closed when missing/null).
  // Key coordinator refusal, already-killed, land/mark calls and output off
  // canonical — never raw argv or an unnormalized seam record.
  const canonical = canonicalMemberFromRecord(record, member);
  if (canonical === "coordinator") {
    throw new Error("cannot kill coordinator: the trusted coordinator record cannot be killed");
  }
  if (record?.["state"] === "killed") {
    io.stdout(`already killed ${canonical}`);
    return 0;
  }
  const dispatched = await maybeDispatchControlRequest(
    "kill",
    { runId, name: canonical, force },
    runDir,
    io,
    offlineParsed.offline,
  );
  if (dispatched.handled) return dispatched.code;
  if (!force) {
    await assertLandableForKill(getMemberFn, landFn, runDir, canonical, projectDir, io.env);
  }
  await markFn(runDir, canonical, { projectDir, env: io.env });
  // #350: exit 0 would claim the member is dead; CLI can only set the
  // cooperative flag. Exit 4 = flag set, NOT confirmed dead (already-killed
  // above exits 0; a parked board_wait will observe the flag and stop).
  io.stdout(
    `flagged ${canonical} killed (cooperative flag set; NOT confirmed dead — host interrupt requires a live plugin session, use teamwork_swarm_kill in-session; run void unless the member is parked in board_wait)`,
  );
  if (!offlineParsed.offline) emitControlFallbackNote(io, runDir, dispatched.timedOut);
  return 4;
}

async function runLand(args: string[], io: ResolvedIO): Promise<number> {
  const runId = args[0];
  const member = args[1];
  if (
    !isRunIdToken(runId) ||
    member === undefined ||
    member.trim() === "" ||
    member.startsWith("-")
  ) {
    return usageExit(io);
  }
  const memberError = memberArgShapeError(member);
  if (memberError !== undefined) return flagErrorExit(io, memberError);
  const { projectDir: flagProject, rest, error: projectError } = takeProjectFlag(args.slice(2));
  if (projectError !== undefined) return flagErrorExit(io, projectError);
  if (rest.length > 0) {
    const token = rest[0] as string;
    if (token.startsWith("-")) return flagErrorExit(io, `unknown land flag: ${boundedEcho(token)}`);
    return flagErrorExit(io, `unexpected land argument: ${boundedEcho(token)}`);
  }
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  // Fail closed on a corrupt run (#335/#524), mirroring kill: validate
  // run.json before mutating members.json.
  const loadRunFn = seamRequired(core.loadRun, "loadRun");
  await loadRunFn(runDir, { projectDir, env: io.env });
  // #745: fail closed when board.jsonl is missing/corrupt before marking
  // landed, mirroring kill's #547 gate so split-brain runs cannot mutate.
  await core.readBoard(runId, { projectDir, env: io.env });
  // #858: resolve the canonical identity before mutating; the permanent
  // trusted coordinator record cannot be landed (mirroring kill/wake), and
  // the echoed name must be canonical, never raw argv.
  const getMemberFn = seamRequired(core.getMember, "getMember");
  const record = asRecord(await getMemberFn(runDir, member, { projectDir, env: io.env }));
  const canonical = canonicalMemberFromRecord(record, member);
  if (canonical === "coordinator") {
    throw new Error("cannot land coordinator: the trusted coordinator record cannot be landed");
  }
  const markLandedFn = seamRequired(core.markWorkspaceLanded, "markWorkspaceLanded");
  const workspace = asRecord(await markLandedFn(runDir, canonical, { projectDir, env: io.env })) ?? {};
  const commitsAhead =
    typeof workspace["commitsAhead"] === "number" && Number.isFinite(workspace["commitsAhead"])
      ? Math.trunc(workspace["commitsAhead"] as number)
      : 0;
  io.stdout(`marked ${canonical} landed (commitsAhead=${commitsAhead})`);
  return 0;
}

interface ParsedTiersArgs {
  runId: string;
  projectDir: string | undefined;
  mode: "list" | "set" | "clear";
  tier?: string;
  ref?: TierModelRef;
}

type TiersArgsParse = { ok: true; parsed: ParsedTiersArgs } | { ok: false; message: string };

interface TiersFlagState {
  seenList: boolean;
  clearTier: string | undefined;
  positionals: string[];
}

type TiersFlagStep = { ok: true; consumedNext: boolean } | { ok: false; error: string };

function parseTiersListFlag(token: string, state: TiersFlagState): TiersFlagStep {
  if (token.startsWith("--list=")) return { ok: false, error: "--list takes no value" };
  if (state.seenList) return { ok: false, error: "--list given more than once" };
  state.seenList = true;
  return { ok: true, consumedNext: false };
}

function parseTiersClearFlag(token: string, next: string | undefined, state: TiersFlagState): TiersFlagStep {
  if (state.clearTier !== undefined) return { ok: false, error: "--clear given more than once" };
  const isInline = token.startsWith("--clear=");
  const value = isInline ? token.slice("--clear=".length) : next;
  if (
    value === undefined ||
    value.trim() === "" ||
    (isInline ? isInlineFlagLikeValue(value) : isSpacedFlagLikeValue(value))
  ) {
    return { ok: false, error: "--clear requires a tier name" };
  }
  state.clearTier = value;
  return { ok: true, consumedNext: !isInline };
}

function parseTiersFlagStep(token: string, next: string | undefined, state: TiersFlagState): TiersFlagStep {
  if (isFlagPresent(token, "--list")) return parseTiersListFlag(token, state);
  if (isFlagPresent(token, "--clear")) return parseTiersClearFlag(token, next, state);
  if (token.startsWith("-")) return { ok: false, error: `unknown tiers flag: ${boundedEcho(token)}` };
  state.positionals.push(token);
  return { ok: true, consumedNext: false };
}

function finalizeTiersClear(runId: string, projectDir: string | undefined, clearTier: string): TiersArgsParse {
  if (!TIER_NAME_PATTERN.test(clearTier)) {
    return { ok: false, message: `--clear tier name is invalid: ${boundedEcho(clearTier)}` };
  }
  if (clearTier === RESERVED_TIER_ALIAS) return { ok: false, message: reservedTierMessage(clearTier) };
  return { ok: true, parsed: { runId, projectDir, mode: "clear", tier: clearTier } };
}

function finalizeTiersPositionals(
  runId: string,
  projectDir: string | undefined,
  positionals: readonly string[],
): TiersArgsParse {
  if (positionals.length === 0) {
    return { ok: true, parsed: { runId, projectDir, mode: "list" } };
  }
  if (positionals.length === 1) {
    return { ok: false, message: "tiers set requires <tier> <provider/model[#variant]>" };
  }
  if (positionals.length > 2) {
    return { ok: false, message: `unexpected tiers argument: ${boundedEcho(positionals[2] as string)}` };
  }
  const tier = positionals[0] as string;
  const spec = positionals[1] as string;
  if (!TIER_NAME_PATTERN.test(tier)) return { ok: false, message: `tier name is invalid: ${boundedEcho(tier)}` };
  if (tier === RESERVED_TIER_ALIAS) return { ok: false, message: reservedTierMessage(tier) };
  const parsed = parseTierModelSpec(spec);
  if (!parsed.ok) return { ok: false, message: parsed.error };
  return { ok: true, parsed: { runId, projectDir, mode: "set", tier, ref: parsed.ref } };
}

function finalizeTiersArgs(runId: string, projectDir: string | undefined, state: TiersFlagState): TiersArgsParse {
  const { seenList, clearTier, positionals } = state;
  if (seenList && (clearTier !== undefined || positionals.length > 0)) {
    return { ok: false, message: "--list cannot be combined with --clear or a tier spec" };
  }
  if (clearTier !== undefined && positionals.length > 0) {
    return { ok: false, message: "--clear cannot be combined with a tier spec" };
  }
  if (clearTier !== undefined) return finalizeTiersClear(runId, projectDir, clearTier);
  return finalizeTiersPositionals(runId, projectDir, positionals);
}

function parseTiersArgs(args: string[]): TiersArgsParse {
  const runId = args[0];
  if (!isRunIdToken(runId)) return { ok: false, message: "usage" };
  const { projectDir, rest, error: projectError } = takeProjectFlag(args.slice(1), TIERS_VALUE_FLAGS);
  if (projectError !== undefined) return { ok: false, message: projectError };
  const state: TiersFlagState = { seenList: false, clearTier: undefined, positionals: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const step = parseTiersFlagStep(rest[i] as string, rest[i + 1], state);
    if (!step.ok) return { ok: false, message: step.error };
    if (step.consumedNext) i += 1;
  }
  return finalizeTiersArgs(runId, projectDir, state);
}

async function runTiers(args: string[], io: ResolvedIO): Promise<number> {
  const result = parseTiersArgs(args);
  if (!result.ok) {
    return result.message === "usage" ? usageExit(io) : flagErrorExit(io, result.message);
  }
  const { runId, projectDir: flagProject, mode, tier, ref } = result.parsed;
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  // #547/#1186: fail closed on a run whose board.jsonl or members.json
  // (run + registry health) is missing/damaged before listing or mutating
  // workflow tiers, matching status/board/monitor/post/add.
  await core.readBoard(runId, { projectDir, env: io.env });
  await loadMemberSnapshot(core, runDir, projectDir, io.env);
  if (mode === "list") {
    const loadRunFn = seamRequired(core.loadRun, "loadRun");
    const tiers = normalizeWorkflowTiers(await loadRunFn(runDir, { projectDir, env: io.env }));
    if (tiers.length === 0) {
      io.stdout("no workflow tiers set");
      return 0;
    }
    for (const { tier: name, ref: tierRef } of tiers) io.stdout(formatTierLine(name, tierRef));
    return 0;
  }
  const setFn = seamRequired(core.setWorkflowTier, "setWorkflowTier");
  const activeTier = tier as string;
  if (mode === "set") {
    const activeRef = ref as TierModelRef;
    await setFn(runDir, activeTier, activeRef, { projectDir, env: io.env });
    io.stdout(formatTierLine(activeTier, activeRef));
    return 0;
  }
  await setFn(runDir, activeTier, null, { projectDir, env: io.env });
  io.stdout(`cleared ${activeTier}`);
  return 0;
}

const WORKFLOW_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--script",
  "--script-path",
  "--description",
  "--timeout",
]);

interface ParsedWorkflowArgs {
  runId: string;
  projectDir: string | undefined;
  script?: string;
  scriptPath?: string;
  description?: string;
  timeoutMs?: number;
}

type WorkflowArgsParse = { ok: true; parsed: ParsedWorkflowArgs } | { ok: false; message: string; usage: boolean };

interface WorkflowFlagState {
  script?: string;
  scriptPath?: string;
  description?: string;
  timeoutMs?: number;
}

type WorkflowFlagApplication = { ok: true } | { ok: false; message: string };

function findWorkflowFlag(token: string): string | undefined {
  for (const candidate of ["--script", "--script-path", "--description", "--timeout"]) {
    if (isFlagPresent(token, candidate)) return candidate;
  }
  return undefined;
}

function parseWorkflowTimeoutValue(raw: string): { ok: true; value: number } | { ok: false; message: string } {
  const invalid = `--timeout must be a positive integer in ms: ${safeBoundedEcho(raw)}`;
  if (!/^\d+$/.test(raw)) return { ok: false, message: invalid };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return { ok: false, message: invalid };
  return { ok: true, value: parsed };
}

function applyWorkflowFlag(flag: string, value: string, state: WorkflowFlagState): WorkflowFlagApplication {
  if (flag === "--script") {
    if (state.script !== undefined) return { ok: false, message: "--script given more than once" };
    state.script = value;
    return { ok: true };
  }
  if (flag === "--script-path") {
    if (state.scriptPath !== undefined) return { ok: false, message: "--script-path given more than once" };
    state.scriptPath = value;
    return { ok: true };
  }
  if (flag === "--description") {
    if (state.description !== undefined) return { ok: false, message: "--description given more than once" };
    state.description = value;
    return { ok: true };
  }
  if (state.timeoutMs !== undefined) return { ok: false, message: "--timeout given more than once" };
  const parsed = parseWorkflowTimeoutValue(value);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  state.timeoutMs = parsed.value;
  return { ok: true };
}

function finishWorkflowArgs(
  runId: string,
  projectDir: string | undefined,
  state: WorkflowFlagState,
): WorkflowArgsParse {
  if ((state.script === undefined) === (state.scriptPath === undefined)) {
    return { ok: false, message: "workflow requires exactly one of --script or --script-path", usage: false };
  }
  const parsed: ParsedWorkflowArgs = { runId, projectDir };
  if (state.script !== undefined) parsed.script = state.script;
  if (state.scriptPath !== undefined) parsed.scriptPath = state.scriptPath;
  if (state.description !== undefined) parsed.description = state.description;
  if (state.timeoutMs !== undefined) parsed.timeoutMs = state.timeoutMs;
  return { ok: true, parsed };
}

function parseWorkflowArgs(args: string[]): WorkflowArgsParse {
  const runId = args[0];
  if (!isRunIdToken(runId)) return { ok: false, message: "usage", usage: true };
  const { projectDir, rest, error: projectError } = takeProjectFlag(args.slice(1), WORKFLOW_VALUE_FLAGS);
  if (projectError !== undefined) return { ok: false, message: projectError, usage: false };
  const state: WorkflowFlagState = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    const flag = findWorkflowFlag(token);
    if (flag === undefined) {
      if (token.startsWith("-")) return { ok: false, message: `unknown workflow flag: ${boundedEcho(token)}`, usage: false };
      return { ok: false, message: `unexpected workflow argument: ${boundedEcho(token)}`, usage: false };
    }
    const taken = takeAddFlagValue(token, flag, rest[i + 1]);
    if (!taken.ok) return { ok: false, message: taken.error, usage: false };
    if (taken.consumedNext) i += 1;
    const applied = applyWorkflowFlag(flag, taken.value, state);
    if (!applied.ok) return { ok: false, message: applied.message, usage: false };
  }
  return finishWorkflowArgs(runId, projectDir, state);
}

function buildWorkflowControlArgs(
  runId: string,
  description: string | undefined,
  script: string | undefined,
  scriptPath: string | undefined,
  shellDir: string,
): Record<string, unknown> {
  const workflowArgs: Record<string, unknown> = {
    runId,
    description: description ?? "CLI workflow",
  };
  if (script !== undefined) workflowArgs["script"] = script;
  if (scriptPath !== undefined) workflowArgs["scriptPath"] = resolve(shellDir, scriptPath);
  return workflowArgs;
}

function hasLiveControlHeartbeatCli(runDir: string, opts: StoreOptions): boolean {
  try {
    return readLiveControlHeartbeat(runDir, opts) !== null;
  } catch {
    return false;
  }
}

async function runWorkflow(args: string[], io: ResolvedIO): Promise<number> {
  const parsedResult = parseWorkflowArgs(args);
  if (!parsedResult.ok) {
    return parsedResult.usage ? usageExit(io) : flagErrorExit(io, parsedResult.message);
  }
  const { runId, projectDir: flagProject, script, scriptPath, description, timeoutMs } = parsedResult.parsed;
  const projectDir = effectiveProjectDir(io, flagProject);
  if (projectDir === undefined) return 1;
  const core = await loadCore(io.raw);
  const runDir = await seamResolveRunDir(core, runId, projectDir, io.env);
  const opts = storeOptsForEnv(io.env);
  if (!hasLiveControlHeartbeatCli(runDir, opts)) {
    io.stderr(
      `ERROR: workflow requires a live plugin session (no active plugin heartbeat in ${join(runDir, "control", "plugin.lock")})`,
    );
    return 1;
  }
  let requestId: string;
  try {
    const workflowArgs = buildWorkflowControlArgs(
      runId,
      description,
      script,
      scriptPath,
      io.projectDir ?? projectDir,
    );
    requestId = enqueueControlRequest(runDir, { op: "workflow", args: workflowArgs }, opts).id;
  } catch (error) {
    io.stderr(`ERROR: ${errorMessageOf(error)}`);
    return 1;
  }
  const waitMs = controlWaitMsFor(io, timeoutMs);
  const outcome = await waitForControlOutcome(runDir, requestId, waitMs, opts);
  if (outcome.kind === "response") return printControlResponse(io, outcome.response);
  if (outcome.kind === "withdrawn") {
    io.stderr(`ERROR: workflow request timed out after ${waitMs}ms waiting for a live plugin response`);
    return 1;
  }
  reportOwnedControlTimeout(io, "workflow", requestId);
  return 1;
}

function isHelpToken(token: string | undefined): boolean {
  return token === "--help" || token === "-h";
}

const HELP_VERBS = new Set([
  "doctor",
  "status",
  "board",
  "post",
  "wake",
  "add",
  "run",
  "monitor",
  "kill",
  "land",
  "tiers",
  "workflow",
]);
/** Verbs whose first positional is `<runId>` (`<verb> <runId> --help`). */
const HELP_ONE_POSITIONAL_VERBS = new Set(["board", "monitor", "tiers", "kill", "land", "workflow"]);
/** Verbs with `<runId> <member>` positionals (`<verb> <runId> <member> --help`). */
const HELP_TWO_POSITIONAL_VERBS = new Set(["wake", "add", "kill", "land"]);

function isHelpPositionalToken(token: string | undefined): boolean {
  return token !== undefined && token.trim() !== "" && !token.startsWith("-");
}

/**
 * #658(C): index of a `--help`/`-h` token in a recognized help shape, or -1.
 * Recognized prefixes: `[]` (global `--help`/`-h`/`help`), `[<verb>]`,
 * `["run", "create"]`, `[<verb>, <runId>]` for one-positional verbs, and
 * `[<verb>, <runId>, <member>]` for two-positional verbs — so help after the
 * positionals (`board <runId> --help`) is help, while a help token consumed
 * as a flag value (`board <runId> --member --help`) or inside free text
 * (`post … --help …`, `run create … --help`) is not intercepted.
 */
function helpTokenIndex(argv: readonly string[]): number {
  // `--project <dir>` right before the help token does not change what is asked.
  const at = argv.findIndex((token) => isHelpToken(token));
  const joined = at > 1 && /^--project=./.test(argv[at - 1] ?? "");
  const split = at > 2 && argv[at - 2] === "--project" && !(argv[at - 1] ?? "-").startsWith("-");
  if (!joined && !split) return bareHelpTokenIndex(argv);
  const skipped = joined ? 1 : 2;
  const index = bareHelpTokenIndex([...argv.slice(0, at - skipped), ...argv.slice(at)]);
  return index < 0 ? -1 : index + skipped;
}

function bareHelpTokenIndex(argv: readonly string[]): number {
  const command = argv[0];
  if (isHelpToken(command) || command === "help") return 0;
  if (command !== undefined && HELP_VERBS.has(command) && isHelpToken(argv[1])) return 1;
  if (command === "run" && argv[1] === "create" && isHelpToken(argv[2])) return 2;
  if (
    command !== undefined &&
    HELP_ONE_POSITIONAL_VERBS.has(command) &&
    isRunIdToken(argv[1]) &&
    isHelpToken(argv[2])
  ) {
    return 2;
  }
  if (
    command !== undefined &&
    HELP_TWO_POSITIONAL_VERBS.has(command) &&
    isRunIdToken(argv[1]) &&
    isHelpPositionalToken(argv[2]) &&
    isHelpToken(argv[3])
  ) {
    return 3;
  }
  return -1;
}

function fallbackIO(
  ioOrPrint: CliIO | ((line: string) => void),
  error: unknown,
): ResolvedIO {
  const raw: CliIO =
    typeof ioOrPrint === "function" ? { stdout: ioOrPrint, stderr: ioOrPrint } : ioOrPrint;
  return {
    stdout: escapeControlSink(raw.stdout ?? ((line: string) => console.log(line))),
    stderr: escapeControlSink(raw.stderr ?? ((line: string) => console.error(line))),
    projectDir: raw.projectDir,
    cwdError: raw.cwdError ?? errorMessageOf(error),
    env: raw.env ?? process.env,
    raw,
  };
}

function handleHelpRequest(
  command: string | undefined,
  argv: readonly string[],
  helpIndex: number,
  io: ResolvedIO,
): number {
  // #658(C): help must be the terminal token; trailing junk after a
  // recognized help token is malformed usage (exit 2), never ignored.
  // #669 CR exception: doctor always exits 0 — malformed doctor
  // invocations (incl. trailing help junk) run diagnostics, they do
  // not route to usage.
  if (command === "doctor" && helpIndex !== argv.length - 1) {
    return runDoctor(io);
  }
  if (helpIndex !== argv.length - 1) {
    return flagErrorExit(
      io,
      `unexpected argument after ${argv[helpIndex]}: ${boundedEcho(argv[helpIndex + 1] ?? "")}`,
    );
  }
  // `doctor --help` is a doctor invocation: keep the #443 sink guard.
  if (command === "doctor") {
    for (const line of HELP_LINES) writeDoctorLine(io, line);
  } else {
    for (const line of HELP_LINES) io.stdout(line);
  }
  return 0;
}

type CommandHandler = (args: string[], io: ResolvedIO) => Promise<number>;

const CLI_COMMAND_HANDLERS: ReadonlyMap<string, CommandHandler> = new Map([
  ["status", runStatus],
  ["board", runBoard],
  ["post", runPost],
  ["wake", runWake],
  ["add", runAdd],
  ["monitor", runMonitor],
  ["kill", runKill],
  ["land", runLand],
  ["tiers", runTiers],
  ["workflow", runWorkflow],
]);

async function dispatchCommand(
  command: string | undefined,
  rest: string[],
  io: ResolvedIO,
): Promise<number> {
  // #658(A): doctor ALWAYS exits 0 — trailing/malformed tokens never route
  // to usage; diagnostics run regardless (exact `doctor --help` above is
  // the only help-shaped exception, and it also exits 0).
  if (command === "doctor") return runDoctor(io);
  if (command === "run") {
    if (rest[0] === "create") return runCreate(rest.slice(1), io);
    return usageExit(io);
  }
  const handler = command === undefined ? undefined : CLI_COMMAND_HANDLERS.get(command);
  if (handler === undefined) return usageExit(io);
  return handler(rest, io);
}

function unsupportedModeSandboxFlagError(argv: readonly string[]): string | undefined {
  for (const token of argv) {
    if (token === "--") break;
    if (token === "--mode" || token.startsWith("--mode=")) {
      return 'unsupported flag --mode — OpenCode v2.6.7 has no host mode/sandbox API; use agent frontmatter permissions, --auto, and workspace:"share"|"branch" isolation instead.';
    }
    if (token === "--sandbox" || token.startsWith("--sandbox=")) {
      return 'unsupported flag --sandbox — OpenCode v2.6.7 has no host mode/sandbox API; use agent frontmatter permissions, --auto, and workspace:"share"|"branch" isolation instead.';
    }
  }
  return undefined;
}

function handleMainError(error: unknown, command: string | undefined, io: ResolvedIO): number {
  // Doctor failures degrade to WARN + exit 0, never a stack trace (#145);
  // the WARN write itself is sink-guarded (#443) — never write it raw.
  if (command === "doctor") {
    writeDoctorLine(io, `WARN: doctor failed: ${errorMessageOf(error)} (doctor still exits 0)`);
    return 0;
  }
  io.stderr(`ERROR: ${errorMessageOf(error)}`);
  return 1;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  ioOrPrint: CliIO | ((line: string) => void) = {},
): Promise<number> {
  // resolveIO is cwd-safe (#145); the belt-and-braces catch keeps even sink
  // setup failures from escaping as a host stack trace.
  let io: ResolvedIO;
  try {
    io = resolveIO(ioOrPrint);
  } catch (error) {
    io = fallbackIO(ioOrPrint, error);
  }
  // One leading `--` is an end-of-options separator on every interpreter
  // (#369): bun strips it before script argv, node does not, so normalizing
  // here keeps one usage contract for the identical shipped file. Only the
  // first token is special; a mid-argv `--` keeps its existing per-command
  // meaning (unknown flag / goal text).
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : argv;
  const [command, ...rest] = normalizedArgv;
  const unsupportedFlagError =
    command === "doctor" ? undefined : unsupportedModeSandboxFlagError(normalizedArgv);
  if (unsupportedFlagError !== undefined) return flagErrorExit(io, unsupportedFlagError);
  const helpIndex = helpTokenIndex(normalizedArgv);
  try {
    if (helpIndex >= 0) return handleHelpRequest(command, normalizedArgv, helpIndex, io);
    if (command === "--version") {
      if (rest.length > 0) {
        return flagErrorExit(io, `unexpected argument after --version: ${boundedEcho(rest[0] ?? "")}`);
      }
      io.stdout(PACKAGE_VERSION);
      return 0;
    }
    return await dispatchCommand(command, rest, io);
  } catch (error) {
    return handleMainError(error, command, io);
  }
}

interface ParsedVersionToken {
  triple: readonly [number, number, number];
  suffix: string | undefined;
}

// #1017: anchored full-string version token aligned with SEMVERISH. Without
// the anchors, malformed versions with trailing junk or extra numeric
// components (1.4.4rc1, 1.4.4.0-rc.1, 1.4.4foo, 1.4.4+, 2.6.7.1) matched the
// numeric triple with suffix undefined and silently passed floor/baseline
// checks. Prerelease and build suffixes are independent SemVer components
// (`1.4.5-canary.1+build.1`); digit groups and suffix runs are bounded
// (linear, CodeQL-safe).
function parseVersionToken(text: string): ParsedVersionToken | null {
  const match = matchVersionToken(text.trim().slice(0, 256));
  if (match === null) return null;
  const prerelease = match[4];
  const build = match[5];
  let suffix: string | undefined;
  if (prerelease !== undefined) {
    suffix = build === undefined ? `-${prerelease}` : `-${prerelease}+${build}`;
  } else if (build !== undefined) {
    suffix = `+${build}`;
  }
  return {
    triple: [Number(match[1]), Number(match[2]), Number(match[3])],
    suffix,
  };
}

/**
 * Static member-positional shape check (#854): normalize like core's member
 * lookup (trim, strip all leading '@', lowercase) then require MEMBER_PATTERN.
 * Blanks such as "@" and names like "Bad Name" are usage errors before any
 * core call; coordinator aliases still pass to the runtime refusal guard.
 */
function memberArgShapeError(member: string): string | undefined {
  const key = member.trim().replace(/^@+/, "").toLowerCase();
  if (key === "" || !MEMBER_PATTERN.test(key)) {
    return `member name is not a valid member name: ${safeBoundedEcho(member)}`;
  }
  return undefined;
}

/**
 * Canonical resolved member identity from a getMember record (#704/#855/#858):
 * trim, strip all leading '@', lowercase; fail closed on null/missing/blank.
 */
function canonicalMemberFromRecord(record: unknown, memberArg: string): string {
  const rec = asRecord(record);
  const raw = rec === null ? undefined : pickString(rec, ["name"]);
  const canonical = raw?.trim().replace(/^@+/, "").toLowerCase();
  if (canonical === undefined || canonical === "") {
    throw new Error(
      `core seam: getMember returned no member record for: ${safeBoundedEcho(memberArg)}`,
    );
  }
  return canonical;
}

if (import.meta.main) {
  process.exit(await main());
}
