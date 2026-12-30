/**
 * Carries specialist results up the /teamwork tree. A host session ends its
 * turn silently, so without this nobody would tell the Orchestrator that a
 * specialist finished, and the run would stop after the first hand-off.
 *
 * Specialists are members of the run, so "who is still working" survives in
 * members.json and is shared by the plugin instances of both directories.
 */
import { basename } from "node:path";
import {
  addMember,
  appendBoardMessage,
  doneMessage,
  loadMembers,
  claimRunDelivery,
  hostedElsewhere,
  loadRunConversation,
  loadRunDelivery,
  loadTeamworkProgress,
  loadTeamworkSessionMap,
  MAX_BOARD_TEXT_BYTES,
  readBoard,
  readBoardTimes,
  updateMember,
  updateRunDelivery,
} from "../core/index.js";
import type { MemberState, TeamworkSessionRecord } from "../core/index.js";
import { shared } from "./shared.js";

const REPORT_CHARS = Math.min(12_000, Math.floor(MAX_BOARD_TEXT_BYTES / 4));
const RETRY_MS = 5_000;
/** Tries for one step of a hand-off; a host that fails longer than this needs the person. */
const ATTEMPTS = 4;
/** How long a report waits for a command its specialist left running. A server would hold it forever. */
const BACKGROUND_WAIT_MS = 120_000;
/** A longer timer fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "aborted"]);

export interface ReportDeps {
  /** Resolves when the session goes idle; rejects when the host gave up waiting. */
  wait: (sessionID: string) => Promise<void>;
  /** Whether the host still runs a turn in this session. */
  busy: (sessionID: string) => Promise<boolean | null>;
  /** Whether its last turn was running when an earlier host process stopped, and never went on. */
  cutOff: (sessionID: string) => Promise<boolean>;
  lastReply: (sessionID: string) => Promise<string>;
  prompt: (sessionID: string, text: string) => Promise<void>;
  warn: (message: string) => void;
  /** Waits for the host to report no background jobs left, or null when it has none. */
  waitBackground?: (sessionID: string) => Promise<void> | null;
  /** What those jobs run, for the report of a specialist whose command outlasts the wait. */
  backgroundJobs?: (sessionID: string) => readonly string[];
}

/** Background work the host says a session still has pending after its turn ended. */
interface BackgroundEntry {
  count: number;
  jobs: readonly string[];
  since: number;
  wait: Promise<void>;
  settle: () => void;
}

function backgroundEntries(): Map<string, BackgroundEntry> {
  return shared("background", () => new Map<string, BackgroundEntry>());
}

/**
 * Record what `experimental.idle` says about a session's background jobs.
 * Returns true while jobs are still running; never replaces a pending wait,
 * so every watcher awaiting it wakes when the host finally reports none.
 */
export function noteSessionIdle(sessionID: string, backgroundCount: number, jobs: readonly string[] = []): boolean {
  const entries = backgroundEntries();
  if (backgroundCount > 0) {
    const existing = entries.get(sessionID);
    if (existing !== undefined) {
      // A command started beside an old one is as young as if it ran alone.
      if (backgroundCount > existing.count || jobs.some((job) => !existing.jobs.includes(job))) existing.since = Date.now();
      existing.count = backgroundCount;
      existing.jobs = jobs;
      return true;
    }
    let settle = (): void => {};
    const wait = new Promise<void>((resolve) => {
      settle = resolve;
    });
    entries.set(sessionID, { count: backgroundCount, jobs, since: Date.now(), wait, settle });
    return true;
  }
  clearSessionBackground(sessionID);
  return false;
}

/** No background job can hold this session open any more (failed, interrupted, deleted, retired). */
export function clearSessionBackground(sessionID: string): void {
  const entries = backgroundEntries();
  const entry = entries.get(sessionID);
  if (entry === undefined) return;
  entries.delete(sessionID);
  entry.settle();
}

/** A background job was cancelled; returns how many are left for the caller's grace check. */
export function decrementSessionBackground(sessionID: string): number {
  const entry = backgroundEntries().get(sessionID);
  if (entry === undefined) return 0;
  entry.count = Math.max(0, entry.count - 1);
  return entry.count;
}

/** How many background jobs the host last reported for a session (0 when none is tracked). */
export function sessionBackgroundCount(sessionID: string): number {
  return backgroundEntries().get(sessionID)?.count ?? 0;
}

/** The commands or titles of the background jobs the host last reported for a session. */
export function sessionBackgroundJobs(sessionID: string): readonly string[] {
  return backgroundEntries().get(sessionID)?.jobs ?? [];
}

/** Since when a session has had background work; null without any. */
export function sessionBackgroundSince(sessionID: string): number | null {
  return backgroundEntries().get(sessionID)?.since ?? null;
}

/** Wait for a session's background work to clear, or null when there is none. */
export function waitSessionBackground(sessionID: string): Promise<void> | null {
  return backgroundEntries().get(sessionID)?.wait ?? null;
}

export interface TeamworkReports {
  /** Register a spawned session as a member of its run, before its first prompt. */
  join: (runDir: string, record: TeamworkSessionRecord) => void;
  /** Report this session upwards once its current turn ends. */
  follow: (runDir: string, sessionID: string) => void;
  /** Whether a watcher is currently waiting on this session's turn. */
  isFollowing: (runDir: string, sessionID: string) => boolean;
  /** Whether this session is a specialist that can still take a message. */
  canResume: (runDir: string, sessionID: string) => boolean;
  /** A message restarted this specialist, so its next reply is a new report. */
  resumed: (runDir: string, sessionID: string) => void;
  /** Pick up the specialists that a stopped host process was still waiting for. */
  recover: (runDir: string) => void;
  /** The session never started; nobody should wait for it. */
  leave: (runDir: string, record: TeamworkSessionRecord) => void;
}

/** The unique name of a specialist: `implementer-2`, `orchestrator-1`. */
export function specialistName(record: TeamworkSessionRecord): string {
  return basename(record.scratchDir);
}

/** A report may name packages or decorators; the board refuses `@words` that are not members. */
function quoteMentions(text: string): string {
  return text.replace(/(?<![\w`])@[A-Za-z0-9][A-Za-z0-9._/-]*/g, "`$&`");
}

function stateOf(runDir: string, name: string): MemberState | null {
  return loadMembers(runDir).members.find((member) => member.name === name)?.state ?? null;
}

function setState(runDir: string, name: string, state: MemberState): void {
  updateMember(runDir, name, { state });
}

export function activeOrchestrator(runDir: string): TeamworkSessionRecord | null {
  return (
    Object.values(loadTeamworkSessionMap(runDir)?.sessions ?? {})
      .filter((session) => session.role === "orchestrator" && !session.retired)
      .sort((a, b) => b.generation - a.generation)[0] ?? null
  );
}

/** Who acts on this report next. null is the Sentinel, in the person's conversation. */
function supervisorOf(runDir: string, record: TeamworkSessionRecord): TeamworkSessionRecord | null {
  if (record.role === "orchestrator") return null;
  // A confirmed audit ends the run, a rejected one is work for the team.
  if (record.role === "victory_auditor" && loadTeamworkProgress(runDir)?.finalAudit?.verdict !== "FAIL") return null;
  return activeOrchestrator(runDir);
}

/** The Sentinel is on the board as `coordinator`. It waits for the orchestrator, never the other way round. */
function othersWorking(runDir: string, orchestrator: string): boolean {
  return loadMembers(runDir).members.some(
    (member) => member.name !== orchestrator && member.name !== "coordinator" && member.state === "working",
  );
}

/** Whether it already told the board it is done in the turn that began at `turn`. */
function postedDone(runDir: string, name: string, turn: number): boolean {
  if (turn <= 0) return false;
  const times = readBoardTimes(runDir);
  return readBoard(runDir).some(
    (post) => post.from === name && post.kind === "done" && Date.parse(times.get(post.seq) ?? "") >= turn,
  );
}

/** Whether the job ended within the limit. */
async function endsWithin(job: Promise<void>, limitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(limitMs, MAX_TIMER_MS));
  });
  try {
    return await Promise.race([job.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTeamworkReports(deps: ReportDeps, retryMs = RETRY_MS, backgroundWaitMs = BACKGROUND_WAIT_MS): TeamworkReports {
  /** Watchers per session, over every instance of the plugin in this process. */
  const watched = shared("watched", () => new Map<string, number>());
  /** Watchers still awaiting the session's turn, not those already handing over its report. */
  const following = shared("following", () => new Map<string, number>());
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  const persist = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
        deps.warn(`${what} failed, trying again: ${errorText(error)}`);
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    }
  };

  /** A session that cannot be asked, such as a deleted one, runs nothing; its report says what is known. */
  const isBusy = async (sessionID: string): Promise<boolean> => {
    try {
      return (await persist(`checking on ${sessionID}`, () => deps.busy(sessionID))) === true;
    } catch (error) {
      deps.warn(`cannot tell whether ${sessionID} still works: ${errorText(error)}`);
      return false;
    }
  };

  /** Resolves once the turn is over; true when a command it started outlasted the wait. */
  const untilIdle = async (sessionID: string): Promise<boolean> => {
    for (;;) {
      try {
        await deps.wait(sessionID);
      } catch (error) {
        // The host bounds every wait; a long turn is not a failure.
        if (await isBusy(sessionID)) {
          deps.warn(`still waiting for ${sessionID}: ${errorText(error)}`);
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          continue;
        }
      }
      const background = deps.waitBackground?.(sessionID) ?? null;
      if (background === null) return false;
      // The host clears a job only after the turn it resumed, which may be running by now.
      if (!(await endsWithin(background, backgroundWaitMs)) && !(await isBusy(sessionID))) return true;
    }
  };

  const reportText = async (name: string, sessionID: string): Promise<string> => {
    try {
      const reply = (await persist(`reading ${name}'s reply`, () => deps.lastReply(sessionID))).trim().slice(0, REPORT_CHARS);
      return reply === "" ? "Stopped without a reply. Check its conversation before relying on its work." : reply;
    } catch (error) {
      return `Finished its turn, but its reply could not be read (${errorText(error)}). Check its files before relying on its work, or ask it again.`;
    }
  };

  const stillRunningNote = (sessionID: string): string => {
    const jobs = (deps.backgroundJobs?.(sessionID) ?? []).map((job) => `\`${job}\``).join(", ");
    return `Not final: it left ${jobs === "" ? "a command" : jobs} running in the background. When that ends, it goes on and reports again. Wait for that only if its work depends on the outcome; a server never ends.`;
  };

  const pendingTurn = (runDir: string, sessionID: string): number => {
    try {
      return loadRunDelivery(runDir)?.reports[sessionID]?.turn ?? 0;
    } catch (error) {
      deps.warn(`the report of ${sessionID} may arrive again after a restart: ${errorText(error)}`);
      return -1; // Settles nothing; the report itself still goes out.
    }
  };

  /** Nobody waits for the report of this turn any more. */
  const settle = (runDir: string, record: TeamworkSessionRecord, turn: number): void => {
    const name = specialistName(record);
    try {
      updateRunDelivery(runDir, { settled: { sessionID: record.sessionID, turn } });
    } catch (error) {
      deps.warn(`${name}'s report may arrive again after a restart: ${errorText(error)}`);
    }
  };

  const deliver = async (runDir: string, record: TeamworkSessionRecord, cutOff: boolean, stillRunning: boolean): Promise<void> => {
    const name = specialistName(record);
    // Several reports may have steered one turn; its first watcher speaks for all.
    const state = stateOf(runDir, name);
    const turn = pendingTurn(runDir, record.sessionID);
    if (state === "killed") settle(runDir, record, turn);
    if (state !== "working") return;
    const current = loadTeamworkSessionMap(runDir)?.sessions[record.sessionID];
    if (current === undefined || current.retired) {
      setState(runDir, name, "stopped");
      settle(runDir, record, turn);
      return;
    }
    if (record.role === "orchestrator" && othersWorking(runDir, name)) {
      setState(runDir, name, "waiting");
      settle(runDir, record, turn);
      return;
    }
    setState(runDir, name, "stopped");
    const reply = cutOff
      ? "OpenCode restarted in the middle of its turn, which did not continue. Message it to go on."
      : await reportText(name, record.sessionID);
    const text = stillRunning ? `${stillRunningNote(record.sessionID)}\n\n${reply}` : reply;
    try {
      if (cutOff || !postedDone(runDir, name, turn)) appendBoardMessage(runDir, doneMessage(quoteMentions(text), name));
    } catch (error) {
      deps.warn(`${name}'s report is missing from the board: ${errorText(error)}`);
    }

    const orchestrator = supervisorOf(runDir, record);
    const parentID = orchestrator?.sessionID ?? loadRunConversation(runDir)?.sessionID ?? null;
    const phase = loadTeamworkProgress(runDir)?.phase;
    if (parentID === null || (orchestrator !== null && phase !== undefined && FINISHED.has(phase))) {
      settle(runDir, record, turn);
      return;
    }
    const report = [
      record.milestoneId === null ? `Report from ${name}` : `Report from ${name} on ${record.milestoneId}`,
      "This is what the specialist claims. Check it against the files, gates and command output, then take the next step of the plan.",
      "",
      text,
    ].join("\n");
    await persist(`handing over ${name}'s report`, () => deps.prompt(parentID, report));
    try {
      if (orchestrator === null) return;
      // Only now: marked working without a watcher, a later message could not restart it.
      setState(runDir, specialistName(orchestrator), "working");
      follow(runDir, orchestrator.sessionID);
    } finally {
      // Last: a process that stops before this still finds one of the two reports.
      settle(runDir, record, turn);
    }
  };

  const watch = (key: string, by: 1 | -1): void => {
    watched.set(key, (watched.get(key) ?? 0) + by);
  };

  const followingKey = (runDir: string, sessionID: string): string => `${runDir}\0${sessionID}`;

  const follow = (runDir: string, sessionID: string, cutOff = false): void => {
    const record = loadTeamworkSessionMap(runDir)?.sessions[sessionID];
    if (record === undefined || record.role === "sentinel") return;
    const key = `${runDir}\0${sessionID}`;
    watch(key, 1);
    following.set(key, (following.get(key) ?? 0) + 1);
    let active = true;
    const stopFollowing = (): void => {
      if (!active) return;
      active = false;
      const left = (following.get(key) ?? 0) - 1;
      if (left > 0) following.set(key, left);
      else following.delete(key);
    };
    try {
      updateRunDelivery(runDir, { pending: sessionID });
    } catch (error) {
      deps.warn(`a restart would lose ${specialistName(record)}'s report: ${errorText(error)}`);
    }
    untilIdle(sessionID)
      .then((stillRunning) => {
        stopFollowing();
        return deliver(runDir, record, cutOff, stillRunning);
      })
      .catch((error: unknown) => {
        stopFollowing();
        deps.warn(`report from ${specialistName(record)} was not delivered: ${errorText(error)}`);
      })
      .finally(() => watch(key, -1));
  };

  return {
    join: (runDir, record) => {
      const orchestrator = activeOrchestrator(runDir);
      addMember(runDir, {
        name: specialistName(record),
        role: record.agentId,
        sessionID: record.sessionID,
        agent: record.agentId,
        parentMember: orchestrator === null || record.role === "orchestrator" ? null : specialistName(orchestrator),
      });
      setState(runDir, specialistName(record), "working");
    },
    follow: (runDir, sessionID) => follow(runDir, sessionID),
    isFollowing: (runDir, sessionID) => (following.get(followingKey(runDir, sessionID)) ?? 0) > 0,
    canResume: (runDir, sessionID) => {
      const record = loadTeamworkSessionMap(runDir)?.sessions[sessionID];
      return record !== undefined && record.role !== "sentinel" && !record.retired;
    },
    resumed: (runDir, sessionID) => {
      const record = loadTeamworkSessionMap(runDir)?.sessions[sessionID];
      if (record === undefined || record.role === "sentinel" || record.retired) return;
      const phase = loadTeamworkProgress(runDir)?.phase;
      if (phase !== undefined && FINISHED.has(phase)) return;
      const name = specialistName(record);
      const state = stateOf(runDir, name);
      if (state === "killed") return;
      if (state === "working" && (following.get(followingKey(runDir, sessionID)) ?? 0) > 0) return;
      if (state !== "working") setState(runDir, name, "working");
      follow(runDir, sessionID);
    },
    recover: (runDir) => {
      for (const [sessionID, host] of Object.entries(loadRunDelivery(runDir)?.reports ?? {})) {
        const record = loadTeamworkSessionMap(runDir)?.sessions[sessionID];
        const key = `${runDir}\0${sessionID}`;
        if (record === undefined || hostedElsewhere(host) || (watched.get(key) ?? 0) > 0) continue;
        const name = specialistName(record);
        try {
          if (!claimRunDelivery(runDir, "reports", sessionID, host)) continue;
          if (stateOf(runDir, name) === "killed") {
            settle(runDir, record, host.turn ?? 0);
            continue;
          }
          // The old process may have stopped in the middle of the hand-over.
          setState(runDir, name, "working");
        } catch (error) {
          // The others still wait for theirs.
          deps.warn(`${name} was not picked up after the restart: ${errorText(error)}`);
          continue;
        }
        watch(key, 1);
        persist(`checking on ${name} after the restart`, () => deps.cutOff(sessionID))
          .catch((error: unknown) => {
            // Its report says what can be read; without one the orchestrator would wait forever.
            deps.warn(`${name} may have been cut off by the restart: ${errorText(error)}`);
            return false;
          })
          .then((cutOff) => follow(runDir, sessionID, cutOff))
          .catch((error: unknown) => deps.warn(`${name} was not picked up after the restart: ${errorText(error)}`))
          .finally(() => watch(key, -1));
      }
    },
    leave: (runDir, record) => {
      clearSessionBackground(record.sessionID);
      setState(runDir, specialistName(record), "stopped");
      settle(runDir, record, pendingTurn(runDir, record.sessionID));
    },
  };
}
