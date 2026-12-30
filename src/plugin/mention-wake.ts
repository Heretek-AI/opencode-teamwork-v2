/**
 * Makes a board mention reach its member. A member whose turn has ended does
 * not read the board, so `@parser use the shared fixture` would wait forever.
 * Members parked in board_wait wake on their own; everyone else gets the posts
 * they have not read yet as a new message once their current turn ends.
 */
import { loadMembers, loadRunConversation, readBoard } from "../core/index.js";
import type { BoardMessage, MemberRecord } from "../core/index.js";
import { shared } from "./shared.js";
import type { TeamworkReports } from "./teamwork-reports.js";

/** Stops two agents from answering each other forever while nobody watches. */
export const MAX_WAKES = 100;
const WAIT_RETRY_MS = 5_000;

export interface WakeDeps {
  wait: (sessionID: string) => Promise<void>;
  /** Null when the host cannot tell; then nobody is woken. */
  busy: (sessionID: string) => Promise<boolean | null>;
  prompt: (sessionID: string, text: string) => Promise<void>;
  warn: (message: string) => void;
  /** /teamwork specialists stop between tasks but can be asked again. */
  specialists: Pick<TeamworkReports, "canResume" | "resumed">;
}

interface Target {
  newest: number;
  wakes: number;
  running: boolean;
  /** Newest post it read in a wait, for the coordinator, which has no receipt. */
  read: number;
}

function targetFor(runDir: string, name: string): Target {
  const targets = shared("wakes", () => new Map<string, Target>());
  const key = `${runDir}\0${name}`;
  const target = targets.get(key) ?? { newest: 0, wakes: 0, running: false, read: 0 };
  targets.set(key, target);
  return target;
}

export function noteRead(runDir: string, name: string, seq: number): void {
  const target = targetFor(runDir, name);
  target.read = Math.max(target.read, seq);
}

function memberNamed(runDir: string, name: string): Pick<MemberRecord, "state" | "sessionID" | "lastReadSeq"> | null {
  const member = loadMembers(runDir).members.find((entry) => entry.name === name) ?? null;
  if (name !== "coordinator") return member;
  const conversation = loadRunConversation(runDir)?.sessionID ?? null;
  if (member === null) return conversation === null ? null : { state: "working", sessionID: conversation, lastReadSeq: 0 };
  return { state: member.state, sessionID: member.sessionID ?? conversation, lastReadSeq: member.lastReadSeq };
}

function addressed(runDir: string, message: BoardMessage): string[] {
  const names = message.mentions.includes("all")
    ? ["coordinator", ...loadMembers(runDir).members.map((member) => member.name)]
    : message.mentions;
  return [...new Set(names)].filter((name) => name !== message.from);
}

function wakeText(runId: string, name: string, posts: readonly BoardMessage[]): string {
  return [
    `${posts.length} new board post${posts.length === 1 ? "" : "s"} for @${name}`,
    `runId: ${runId} memberName: ${name}`,
    `Continue from teamwork_board_read sinceSeq=${posts.at(-1)?.seq ?? 0}; end your turn when nothing needs you.`,
    "",
    ...posts.map((post) => `#${post.seq} @${post.from}: ${post.text}`),
  ].join("\n");
}

/** Wake the members a post addresses. Returns at once; delivery runs on its own. */
export function wakeMentioned(deps: WakeDeps, runDir: string, runId: string, message: BoardMessage, alreadyResumed: readonly string[] = []): void {
  const untilIdle = async (sessionID: string): Promise<void> => {
    while ((await deps.busy(sessionID)) === true) {
      try {
        await deps.wait(sessionID);
      } catch {
        // The host bounds every wait; keep waiting while the turn still runs.
        await new Promise((resolve) => setTimeout(resolve, WAIT_RETRY_MS));
      }
    }
  };

  const drain = async (name: string, target: Target): Promise<void> => {
    let delivered = 0;
    while (delivered < target.newest) {
      const before = memberNamed(runDir, name);
      if (before === null || before.sessionID === null) return;
      if ((await deps.busy(before.sessionID)) === null) return;
      await untilIdle(before.sessionID);
      const member = memberNamed(runDir, name);
      if (member === null || member.sessionID === null || member.state === "killed") return;
      if (member.state === "stopped" && !deps.specialists.canResume(runDir, member.sessionID)) return;
      const from = Math.max(delivered, member.lastReadSeq, target.read);
      delivered = target.newest;
      const unread = readBoard(runDir).filter(
        (post) => post.seq > from && post.seq <= delivered && post.from !== name && (post.mentions.includes(name) || post.mentions.includes("all")),
      );
      if (unread.length === 0) continue;
      if (target.wakes >= MAX_WAKES) {
        deps.warn(`@${name} was woken ${MAX_WAKES} times; message it yourself to continue`);
        return;
      }
      target.wakes += 1;
      await deps.prompt(member.sessionID, wakeText(runId, name, unread));
      deps.specialists.resumed(runDir, member.sessionID);
    }
  };

  for (const name of addressed(runDir, message)) {
    if (alreadyResumed.includes(name)) continue;
    const target = targetFor(runDir, name);
    target.newest = Math.max(target.newest, message.seq);
    if (target.running) continue;
    target.running = true;
    drain(name, target)
      .catch((error: unknown) => deps.warn(`@${name} did not get post #${message.seq}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        target.running = false;
      });
  }
}
