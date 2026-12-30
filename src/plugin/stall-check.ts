/**
 * Finds /teamwork runs that nothing can move any more. Every step of a run
 * depends on an agent acting on the report before it; an agent that ends its
 * turn without doing so, or a report that is lost, would leave the run silent
 * forever. This looks at the saved run instead of at the steps, so it does not
 * matter which of them failed.
 */
import { statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  appendBoardMessage,
  claimStallAttempt,
  hostedElsewhere,
  loadRunConversation,
  loadRunDelivery,
  loadTeamworkPlan,
  loadTeamworkProgress,
  loadTeamworkRequest,
  loadTeamworkSessionMap,
  refundStallAttempt,
  teamworkRequiredGates,
  watchedElsewhere,
} from "../core/index.js";
import type { StallNotice, TeamworkPhase, TeamworkSessionRecord } from "../core/index.js";
import { shared } from "./shared.js";
import { activeOrchestrator } from "./teamwork-reports.js";
import type { TeamworkReports } from "./teamwork-reports.js";

/** Longer than a hand-over with all its retries. */
export const STALL_QUIET_MS = 30_000;
/** Wake-ups without progress before the person is told. */
export const MAX_STALL_WAKES = 3;
/** A test suite may run this long after its agent's turn; a server runs forever. */
const BACKGROUND_TRUST_MS = 10 * 60_000;
/** Nobody expects a run from last week to start again by itself. */
const FORGOTTEN_MS = 24 * 60 * 60_000;
const MOVING_PHASES: ReadonlySet<TeamworkPhase> = new Set<TeamworkPhase>(["executing", "verifying", "rotating", "final_audit"]);
const RUN_FILES = ["board.jsonl", "members.json", "delivery.json", "teamwork/progress.json", "teamwork/sessions.json", "teamwork/project-plan.json"];

export interface StallDeps {
  /** What the host knows about a session; rejects when it has none by that id. `cutOff`: its turn began before this process did. */
  session: (sessionID: string) => Promise<{ busy: boolean; interrupted: boolean; cutOff: boolean }>;
  /** Since when the session has a command running in the background; null without one. */
  backgroundSince: (sessionID: string) => number | null;
  prompt: (sessionID: string, text: string) => Promise<void>;
  reports: Pick<TeamworkReports, "resumed">;
  warn: (message: string) => void;
  /** Whether the plugin was unloaded, also while a check was under way. */
  stopped: () => boolean;
}

/** Who leads a run in which nobody works; null for a session that no longer exists. */
interface IdleTeam {
  person: string | null;
  orchestrator: TeamworkSessionRecord | null;
}

/** Changes with every verdict, new agent and plan, but not with talk. */
function progressKey(runDir: string): string {
  return [loadTeamworkProgress(runDir), loadTeamworkSessionMap(runDir), loadTeamworkPlan(runDir)].map((saved) => saved?.updatedAt ?? "-").join("|");
}

/** Whether waking this run did not help, so that it needs the person. */
export function isStalled(runDir: string): boolean {
  const stall = loadRunDelivery(runDir)?.stall;
  return stall !== undefined && stall.attempts > MAX_STALL_WAKES && stall.key === progressKey(runDir);
}

function filesOf(runDir: string): { print: string; changedAt: number } {
  const stats = RUN_FILES.map((file) => statSync(join(runDir, file), { throwIfNoEntry: false }));
  return {
    print: stats.map((file) => (file === undefined ? "-" : `${file.ino}:${file.size}:${file.mtimeMs}`)).join("|"),
    changedAt: Math.max(...stats.map((file) => file?.mtimeMs ?? 0)),
  };
}

/** One line per milestone that has not passed, from the saved verdicts. */
function openWork(runDir: string): string[] {
  const progress = loadTeamworkProgress(runDir);
  const request = loadTeamworkRequest(runDir);
  if (progress === undefined || request === undefined) return [];
  const open = Object.entries(progress.milestones).filter(([, milestone]) => milestone.state !== "passed");
  return open.map(([id, milestone]) => {
    const latest = new Map(progress.gateVerdicts.filter((record) => record.milestoneId === id).map((record) => [record.gate, record.verdict]));
    const gates = teamworkRequiredGates(request.route).map((gate) => `${gate} ${latest.get(gate) ?? "has no verdict"}`);
    return `- ${id} is ${milestone.state.replaceAll("_", " ")}: ${gates.join(", ")}.`;
  });
}

function wakeText(runDir: string, open: string[]): string {
  const state = open.length > 0 ? open : [`- Phase: ${loadTeamworkProgress(runDir)?.phase ?? "unknown"}. No milestone is open.`];
  return [
    "The run has stopped: no agent is working and no report is on its way",
    "",
    `Saved state of ${basename(runDir)}:`,
    ...state,
    "",
    "A report you still wait for has already come or is lost. Check teamwork_status and the files, then take the next step of the plan now: spawn or message the agent it needs. If only the person can decide, say exactly what you need from them.",
  ].join("\n");
}

function stalledText(runDir: string, open: string[]): string {
  return [
    "The run is stalled and needs the person",
    "",
    `Nothing has moved ${basename(runDir)} after ${MAX_STALL_WAKES} wake-ups. Saved state:`,
    ...(open.length > 0 ? open : ["- No milestone is open."]),
    "",
    "Tell the person now that the run is stalled, what it is stuck on, and what they can do about it. It will not be woken again until something changes.",
  ].join("\n");
}

/** Who has the next step: the Sentinel once the milestones are done or no orchestrator is left. */
function nextActor(runDir: string, open: string[], orchestrator: TeamworkSessionRecord | null, person: string | null): string | null {
  const repair = loadTeamworkProgress(runDir)?.finalAudit?.verdict === "FAIL";
  const planned = loadTeamworkPlan(runDir) !== undefined;
  if (orchestrator !== null && (open.length > 0 || repair || !planned)) return orchestrator.sessionID;
  return person ?? orchestrator?.sessionID ?? null;
}

/** Whether a session works, or the person stopped it while it led the run; "gone" without such a session. */
async function sessionState(deps: StallDeps, runDir: string, sessionID: string, leads: boolean): Promise<"held" | "idle" | "gone"> {
  const since = deps.backgroundSince(sessionID);
  if (since !== null && Date.now() - since < BACKGROUND_TRUST_MS) return "held";
  try {
    const { busy, interrupted, cutOff } = await deps.session(sessionID);
    if (busy || (interrupted && leads)) return "held";
    // The host that ran that turn may still run it, in another window.
    return cutOff && watchedElsewhere(runDir) ? "held" : "idle";
  } catch (error) {
    // Any other failure says nothing about the session, which may be working.
    if (!/not.?found/i.test(error instanceof Error ? `${error.name} ${error.message}` : String(error))) throw error;
    return "gone";
  }
}

/** The leading sessions and which of all sessions are gone; null while one of them works or is held. */
async function idleTeam(deps: StallDeps, runDir: string, person: string): Promise<IdleTeam | null> {
  const orchestrator = activeOrchestrator(runDir);
  const live = Object.values(loadTeamworkSessionMap(runDir)?.sessions ?? {}).filter((session) => !session.retired).map((session) => session.sessionID);
  const leaders = new Set([person, ...(orchestrator === null ? [] : [orchestrator.sessionID])]);
  const gone = new Set<string>();
  for (const sessionID of new Set([...leaders, ...live])) {
    const state = await sessionState(deps, runDir, sessionID, leaders.has(sessionID));
    if (state === "held") return null;
    if (state === "gone") gone.add(sessionID);
  }
  return {
    person: gone.has(person) ? null : person,
    orchestrator: orchestrator === null || gone.has(orchestrator.sessionID) ? null : orchestrator,
  };
}

/** Whether the saved run is one that should be moving, with no report owed by another host. */
function shouldMove(runDir: string): boolean {
  const phase = loadTeamworkProgress(runDir)?.phase;
  if (phase === undefined || !MOVING_PHASES.has(phase)) return false;
  return !Object.values(loadRunDelivery(runDir)?.reports ?? {}).some((host) => hostedElsewhere(host));
}

/** Since when each run has looked the same with nobody at work. */
function quietSince(): Map<string, { print: string; since: number }> {
  return shared("stallSeen", () => new Map<string, { print: string; since: number }>());
}

/** Whether the saved run has looked the same, with nobody at work, for the quiet period. */
function isQuiet(runDir: string, idle: boolean, quietMs: number): boolean {
  const seen = quietSince();
  const { print } = filesOf(runDir);
  const before = seen.get(runDir);
  if (idle && before?.print === print) return Date.now() - before.since >= quietMs;
  if (idle) seen.set(runDir, { print, since: Date.now() });
  else seen.delete(runDir);
  return false;
}

async function checkRun(deps: StallDeps, runDir: string, quietMs: number): Promise<void> {
  const conversation = loadRunConversation(runDir);
  if (conversation?.mode !== "teamwork" || !shouldMove(runDir)) return;
  if (Date.now() - filesOf(runDir).changedAt > FORGOTTEN_MS) return;
  watchedElsewhere(runDir); // so that a host started later knows of this one

  const team = await idleTeam(deps, runDir, conversation.sessionID).catch((error: unknown) => {
    // Somebody may have worked while the host could not say.
    quietSince().delete(runDir);
    throw error;
  });
  // The run may have moved, or the plugin stopped, while the sessions were looked up.
  if (deps.stopped() || !shouldMove(runDir)) return;
  if (isQuiet(runDir, team !== null, quietMs) && team !== null) await wakeRun(deps, runDir, team, quietMs);
}

/** Wake whoever has the next step, or tell the person once that waking did not help. */
async function wakeRun(deps: StallDeps, runDir: string, team: IdleTeam, quietMs: number): Promise<void> {
  const key = progressKey(runDir);
  const claim = claimStallAttempt(runDir, key, quietMs, MAX_STALL_WAKES + 1);
  if (claim === null) return;
  const { person, orchestrator } = team;
  const open = openWork(runDir);
  const stalled = claim.attempt > MAX_STALL_WAKES;
  const actor = stalled ? person : nextActor(runDir, open, orchestrator, person);
  const notices: Record<StallNotice, () => Promise<void>> = {
    message: async () => {
      if (actor === null) return;
      await deps.prompt(actor, stalled ? stalledText(runDir, open) : wakeText(runDir, open));
    },
    post: async () => {
      if (!stalled) return;
      appendBoardMessage(runDir, { from: "monitor", text: `[stalled] ${MAX_STALL_WAKES} wake-ups changed nothing, so the run needs you.\n${open.join("\n")}` });
    },
  };
  // One that fails does not keep the other from getting out.
  const failed: Array<{ notice: StallNotice; error: unknown }> = [];
  for (const notice of claim.send) await notices[notice]().catch((error: unknown) => failed.push({ notice, error }));
  if (failed[0] !== undefined) {
    refundStallAttempt(runDir, key, failed.map(({ notice }) => notice));
    throw failed[0].error;
  }
  if (actor !== null && actor !== person) deps.reports.resumed(runDir, actor);
}

/** Look at each run once; a damaged one does not hide the others. */
export async function checkStalls(deps: StallDeps, runDirs: Iterable<string>, quietMs = STALL_QUIET_MS): Promise<void> {
  const checking = shared("stallChecking", () => new Set<string>());
  for (const runDir of runDirs) {
    if (checking.has(runDir)) continue;
    checking.add(runDir);
    try {
      await checkRun(deps, runDir, quietMs);
    } catch (error) {
      const warning = `cannot tell whether ${basename(runDir)} is stalled: ${error instanceof Error ? error.message : String(error)}`;
      // The next check, seconds later, would say the same.
      const warned = shared("stallWarned", () => new Set<string>());
      if (!warned.has(warning)) deps.warn(warning);
      warned.add(warning);
    } finally {
      checking.delete(runDir);
    }
  }
}
