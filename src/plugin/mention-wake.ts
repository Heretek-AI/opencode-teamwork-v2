/**
 * Makes a board mention reach its member. A member whose turn has ended does
 * not read the board, so `@parser use the shared fixture` would wait forever.
 * Members parked in board_wait wake on their own; everyone else gets the posts
 * they have not read yet as a new message once their current turn ends.
 */
import { claimRunDelivery, hostedElsewhere, loadMembers, loadRunConversation, loadRunDelivery, mentionsMember, readBoard, updateRunDelivery } from "../core/index.js";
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
  /** Newest post it was woken with, or that the coordinator read in a wait. */
  read: number;
}

function targetFor(runDir: string, name: string): Target {
  const targets = shared("wakes", () => new Map<string, Target>());
  const key = `${runDir}\0${name}`;
  const known = targets.get(key);
  if (known !== undefined) return known;
  const stored = loadRunDelivery(runDir)?.posts[name];
  const target: Target = { newest: stored?.newest ?? 0, wakes: 0, running: false, read: stored?.read ?? 0 };
  targets.set(key, target);
  return target;
}

function save(runDir: string, name: string, target: Target, wakes: boolean): void {
  const { posts } = updateRunDelivery(runDir, { post: { name, newest: target.newest, read: target.read, wakes } });
  // Another host process may have delivered more meanwhile.
  target.read = Math.max(target.read, posts[name]?.read ?? 0);
}

export function noteRead(runDir: string, name: string, seq: number): void {
  const target = targetFor(runDir, name);
  if (seq <= target.read) return;
  target.read = seq;
  save(runDir, name, target, false);
}

function memberNamed(runDir: string, name: string): Pick<MemberRecord, "state" | "sessionID" | "lastReadSeq"> | null {
  const member = loadMembers(runDir).members.find((entry) => entry.name === name) ?? null;
  if (name !== "coordinator") return member;
  const conversation = loadRunConversation(runDir)?.sessionID ?? null;
  if (member === null) return conversation === null ? null : { state: "working", sessionID: conversation, lastReadSeq: 0 };
  return { state: member.state, sessionID: member.sessionID ?? conversation, lastReadSeq: member.lastReadSeq };
}

function addressed(runDir: string, message: BoardMessage): string[] {
  const names = new Set(["coordinator", ...loadMembers(runDir).members.map((member) => member.name)]);
  return [...names].filter((name) => name !== message.from && mentionsMember(message.mentions, name));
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

function wake(deps: WakeDeps, runDir: string, runId: string, name: string, target: Target): void {
  const untilIdle = async (sessionID: string): Promise<void> => {
    while ((await deps.busy(sessionID)) === true) {
      try {
        await deps.wait(sessionID);
        return;
      } catch {
        // The host bounds every wait; keep waiting while the turn still runs.
        await new Promise((resolve) => setTimeout(resolve, WAIT_RETRY_MS));
      }
    }
  };

  const received = (seq: number): void => {
    try {
      noteRead(runDir, name, seq);
    } catch (error) {
      deps.warn(`@${name} may get post #${seq} again after a restart: ${errorText(error)}`);
    }
  };

  const drain = async (): Promise<void> => {
    let delivered = target.read;
    while (delivered < target.newest) {
      const before = memberNamed(runDir, name);
      if (before?.sessionID == null) return;
      if ((await deps.busy(before.sessionID)) === null) return;
      await untilIdle(before.sessionID);
      const member = memberNamed(runDir, name);
      if (member?.sessionID == null || member.state === "killed") return;
      if (member.state === "stopped" && !deps.specialists.canResume(runDir, member.sessionID)) return;
      const from = Math.max(delivered, member.lastReadSeq, target.read);
      delivered = target.newest;
      const unread = readBoard(runDir).filter(
        (post) => post.seq > from && post.seq <= delivered && post.from !== name && mentionsMember(post.mentions, name),
      );
      if (unread.length === 0) {
        received(delivered);
        continue;
      }
      if (target.wakes >= MAX_WAKES) {
        deps.warn(`@${name} was woken ${MAX_WAKES} times; message it yourself to continue`);
        return;
      }
      target.wakes += 1;
      await deps.prompt(member.sessionID, wakeText(runId, name, unread));
      received(delivered);
      deps.specialists.resumed(runDir, member.sessionID);
    }
  };

  if (target.running) return;
  target.running = true;
  drain()
    .catch((error: unknown) => deps.warn(`@${name} did not get post #${target.newest}: ${errorText(error)}`))
    .finally(() => {
      target.running = false;
    });
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A specialist that handed in its report is done. An announcement to @all
 * would start it again only to answer "no action needed", and that answer
 * goes to the orchestrator as one more report. Its own name still wakes it.
 */
function isNews(deps: WakeDeps, runDir: string, name: string, message: BoardMessage, target: Target): boolean {
  if (target.running || target.newest > target.read) return true;
  if (mentionsMember(message.mentions.filter((mention) => mention !== "all"), name)) return true;
  const member = memberNamed(runDir, name);
  return member?.state !== "stopped" || member.sessionID == null || !deps.specialists.canResume(runDir, member.sessionID);
}

/** Wake the members a post addresses. Returns at once; delivery runs on its own. */
export function wakeMentioned(deps: WakeDeps, runDir: string, runId: string, message: BoardMessage, alreadyResumed: readonly string[] = []): void {
  for (const name of addressed(runDir, message)) {
    if (alreadyResumed.includes(name)) continue;
    const target = targetFor(runDir, name);
    if (!isNews(deps, runDir, name, message, target)) {
      target.newest = message.seq;
      try {
        noteRead(runDir, name, message.seq);
      } catch (error) {
        deps.warn(`@${name} may get post #${message.seq} after a restart: ${errorText(error)}`);
      }
      continue;
    }
    target.newest = Math.max(target.newest, message.seq);
    try {
      save(runDir, name, target, true);
    } catch (error) {
      deps.warn(`a restart would lose post #${message.seq} for @${name}: ${errorText(error)}`);
    }
    wake(deps, runDir, runId, name, target);
  }
}

/** Deliver what a stopped host process had not handed over yet. */
export function recoverWakes(deps: WakeDeps, runDir: string, runId: string): void {
  for (const [name, post] of Object.entries(loadRunDelivery(runDir)?.posts ?? {})) {
    if (post.newest <= post.read || hostedElsewhere(post.host) || !claimRunDelivery(runDir, "posts", name, post.host)) continue;
    const target = targetFor(runDir, name);
    // This process may have known the member before the other one got more posts.
    target.newest = Math.max(target.newest, post.newest);
    target.read = Math.max(target.read, post.read);
    wake(deps, runDir, runId, name, target);
  }
}
