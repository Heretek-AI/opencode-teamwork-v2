/**
 * Terminal UI model: view state, key handling and layout as plain data.
 * Nothing here touches the host, so every screen can be tested as text.
 * `src/tui/index.ts` turns the result into terminal elements.
 */
import type { UiMember, UiPost, UiRun } from "../plugin/ui-contract.js";

export type Tone = "base" | "muted" | "faint" | "accent" | "success" | "warning" | "error";
export interface Seg {
  text: string;
  tone?: Tone;
  bold?: boolean;
}
export interface Line {
  segs: Seg[];
  /** Selected row: strong in the focused pane, quiet elsewhere. */
  selected?: "strong" | "quiet";
  /** What a click on this row selects. */
  hit?: string;
  /** The request whose text this row shows. */
  request?: string;
}
export type PaneId = "roster" | "posts" | "message" | "workers" | "requests" | "list" | "document";
export interface Pane {
  id: PaneId;
  title: string;
  width: number;
  focused: boolean;
  lines: Line[];
}
export interface Screen {
  header: Line[];
  panes: Pane[];
  footer: Line[];
}

/** Whether a person can read all of `text` on these lines, wrapped or not. */
export function showsWhole(lines: readonly Line[], text: string): boolean {
  const flat = (value: string): string => clean(value).replaceAll(/\s+/g, "");
  const wanted = flat(text);
  return wanted !== "" && flat(lines.flatMap((line) => line.segs.map((seg) => seg.text)).join("")).includes(wanted);
}

/** How long a request must be readable before a key approves it, so a key pressed for something else does not. */
export const APPROVAL_ARM_MS = 400;

/** The requests whose whole text each part of the screen shows, and since when. */
export class ReadableRequests {
  readonly #surfaces = new Map<string, ReadonlyMap<string, number>>();

  /** After each drawing. Only a request's own rows count: another one's text may contain the same words. */
  drew(surface: string, lines: readonly Line[], pending: readonly Pending[], now: number): void {
    const before = this.#surfaces.get(surface);
    const whole = pending.filter((ask) => showsWhole(lines.filter((line) => line.request === ask.id), ask.summary));
    this.#surfaces.set(surface, new Map(whole.map((ask) => [ask.id, before?.get(ask.id) ?? now])));
  }

  gone(surface: string): void {
    this.#surfaces.delete(surface);
  }

  state(id: string, now: number): "unread" | "just shown" | "readable" {
    const since = [...this.#surfaces.values()].flatMap((shown) => shown.get(id) ?? []);
    if (since.length === 0) return "unread";
    return now - Math.min(...since) < APPROVAL_ARM_MS ? "just shown" : "readable";
  }
}

export type LiveState = "active" | "waiting" | "stopped" | "done" | "error" | "killed";

/** A pending permission request or question raised by a member. */
export interface Pending {
  id: string;
  sessionID: string;
  member: string;
  kind: "approval" | "question";
  summary: string;
}

export interface LiveMember extends UiMember {
  live: LiveState;
  pending: Pending[];
}

export interface Live {
  run: UiRun;
  members: LiveMember[];
  pending: Pending[];
}

export type ScreenName = "board" | "workers" | "artifacts";

export interface View {
  screen: ScreenName;
  pane: "roster" | "posts" | "message";
  member: string | null;
  /** Selected post; ignored while following. */
  post: string | null;
  follow: boolean;
  filter: string | null;
  messageOpen: boolean;
  zoom: boolean;
  details: boolean;
  expanded: readonly string[];
  scroll: number;
  /** Posts after this number are new since the board was last closed. */
  seen: string | null;
  artifact: string | null;
  documentFocused: boolean;
  documentScroll: number;
}

export type Effect =
  | { type: "close" }
  | { type: "open-session"; sessionID: string }
  | { type: "message"; member: string }
  | { type: "kill"; member: string; joined: boolean }
  | { type: "approve"; pending: Pending }
  | { type: "deny"; pending: Pending }
  | { type: "approve-request" }
  | { type: "revise-request" }
  | { type: "notice"; message: string };

export interface Size {
  width: number;
  height: number;
}

export interface Result {
  view: View;
  effect?: Effect;
}

export function initialView(screen: ScreenName, seen: string | null = null): View {
  return {
    screen,
    pane: "posts",
    member: null,
    post: null,
    follow: true,
    filter: null,
    messageOpen: false,
    zoom: false,
    details: false,
    expanded: [],
    scroll: 0,
    seen,
    artifact: null,
    documentFocused: false,
    documentScroll: 0,
  };
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Control characters except line breaks, and the invisible marks that reorder text. */
const CONTROL = /[^\P{Cc}\n]|\p{Bidi_Control}/gu;

/** Posts are written by agents; never let them drive the terminal. */
export function clean(text: string): string {
  return Bun.stripANSI(text).replaceAll("\r\n", "\n").replaceAll("\t", "  ").replace(CONTROL, "");
}

export function widthOf(text: string): number {
  return Bun.stringWidth(text);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Split off the longest prefix that fits in `width` columns. */
function takeWidth(text: string, width: number): [string, string] {
  let used = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const next = used + widthOf(segment);
    if (next > width) return [text.slice(0, index), text.slice(index)];
    used = next;
  }
  return [text, ""];
}

export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (widthOf(text) <= width) return text;
  return `${takeWidth(text, width - 1)[0]}…`;
}

function pad(text: string, width: number): string {
  const cut = truncate(text, width);
  return cut + " ".repeat(Math.max(0, width - widthOf(cut)));
}

/** Cut a word that is wider than the line. `line` is what the first piece continues. */
function breakWord(word: string, line: string, hang: string, width: number): { full: string[]; rest: string } {
  const full: string[] = [];
  let start = line;
  let rest = word;
  while (widthOf(start + rest.trimEnd()) > width) {
    const [head, tail] = takeWidth(rest, width - widthOf(start));
    // A glyph wider than the whole pane can never fit; drop it, don't spin.
    if (head === "" && start === hang) return { full, rest: start };
    full.push(start + head);
    start = hang;
    rest = tail;
  }
  return { full, rest: start + rest };
}

function wrapLine(source: string, width: number): string[] {
  const out: string[] = [];
  const indent = (/^\s*(?:[-*] |\d+[.)] )?/.exec(source)?.[0] ?? "").length;
  const hang = indent < width / 2 ? " ".repeat(indent) : "";
  let line = "";
  for (const word of source.split(/(?<=\s)(?=\S)/)) {
    if (widthOf(line + word.trimEnd()) <= width) {
      line += word;
      continue;
    }
    if (line.trim() !== "") {
      out.push(line.trimEnd());
      line = hang;
    }
    const broken = breakWord(word, line, hang, width);
    out.push(...broken.full);
    line = broken.rest;
  }
  return [...out, line.trimEnd()];
}

export function wrap(text: string, width: number): string[] {
  return width <= 0 ? [] : clean(text).split("\n").flatMap((source) => wrapLine(source, width));
}

export function ago(iso: string | null, now: number): string {
  if (iso === null) return "";
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Left and right text on one row; the left side gives way first. */
export function spread(left: Seg[], right: Seg[], width: number): Seg[] {
  const rightWidth = right.reduce((sum, seg) => sum + widthOf(seg.text), 0);
  if (rightWidth + 8 > width) return fit(left, width);
  const room = width - rightWidth - 1;
  const shown = fit(left, room);
  const used = shown.reduce((sum, seg) => sum + widthOf(seg.text), 0);
  return [...shown, { text: " ".repeat(room - used + 1) }, ...right];
}

export function fit(segs: Seg[], width: number): Seg[] {
  const out: Seg[] = [];
  let room = width;
  for (const seg of segs) {
    if (room <= 0) break;
    const text = truncate(seg.text, room);
    out.push({ ...seg, text });
    room -= widthOf(text);
  }
  return out;
}

/** Light Markdown: enough to make headings, lists and code readable. */
function documentLines(text: string, width: number): Line[] {
  const out: Line[] = [];
  let fenced = false;
  for (const source of clean(text).split("\n")) {
    if (/^\s*```/.test(source)) {
      fenced = !fenced;
      continue;
    }
    const heading = fenced ? null : /^#{1,6}\s(.*)$/.exec(source);
    const body = heading?.[1]?.trimStart() ?? source;
    const style: Omit<Seg, "text"> = { ...(fenced ? { tone: "accent" } : {}), ...(heading === null ? {} : { bold: true }) };
    for (const line of wrap(body, width)) out.push({ segs: [{ text: line, ...style }] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live state
// ---------------------------------------------------------------------------

/**
 * Overlay host session activity on the registry state. A member parked in
 * board_wait is mid-tool-call, so its session looks busy while it sleeps.
 */
export function liveState(member: UiMember, activity: "idle" | "running" | null): LiveState {
  if (member.state === "killed" || member.state === "error" || member.state === "done") return member.state;
  if (member.parked) return "waiting";
  if (activity === "running") return "active";
  if (activity === "idle") return "stopped";
  return member.state === "working" ? "active" : member.state;
}

export function toLive(
  run: UiRun,
  activity: (sessionID: string) => "idle" | "running" | null,
  pending: readonly Omit<Pending, "member">[],
): Live {
  const members = run.members.map((member): LiveMember => {
    // A joined conversation that left is its person's own again, and so are its requests.
    const left = member.joined === true && member.state === "killed";
    const own = pending
      .filter((entry) => !left && entry.sessionID === member.sessionID)
      .map((entry): Pending => ({ ...entry, member: member.name }));
    return {
      ...member,
      live: liveState(member, member.sessionID === null ? null : activity(member.sessionID)),
      pending: own,
    };
  });
  return { run, members, pending: members.flatMap((member) => member.pending) };
}

const STATE_MARK: Record<LiveState, Seg> = {
  active: { text: "●", tone: "success" },
  waiting: { text: "◐", tone: "accent" },
  stopped: { text: "○", tone: "muted" },
  done: { text: "✓", tone: "success" },
  error: { text: "✗", tone: "error" },
  killed: { text: "✗", tone: "faint" },
};

/** An idle conversation is not a failure; `stopped` reads like one. */
const STATE_LABEL: Record<LiveState, string> = {
  active: "active",
  waiting: "waiting",
  stopped: "idle",
  done: "done",
  error: "failed",
  killed: "removed",
};

type Group = "Active" | "Standing by" | "Retired";
function groupOf(member: LiveMember): Group {
  if (member.pending.length > 0 || member.live === "active") return "Active";
  return member.live === "waiting" || member.live === "stopped" ? "Standing by" : "Retired";
}

export function groupedMembers(live: Live): Array<{ group: Group; members: LiveMember[] }> {
  return (["Active", "Standing by", "Retired"] as const)
    .map((group) => ({ group, members: live.members.filter((member) => groupOf(member) === group) }))
    .filter((entry) => entry.members.length > 0);
}

export function visiblePosts(run: UiRun, filter: string | null): UiPost[] {
  return filter === null ? run.posts : run.posts.filter((post) => post.from === filter);
}

/** When the chosen post scrolled out of the snapshot, the oldest one left stands in. */
export function selectedPost(run: UiRun, view: View): UiPost | null {
  const posts = visiblePosts(run, view.filter);
  if (view.follow || view.post === null) return posts.at(-1) ?? null;
  return posts.find((post) => post.id === view.post) ?? posts[0] ?? null;
}

export function selectedMember(live: Live, view: View): LiveMember | null {
  const ordered = groupedMembers(live).flatMap((entry) => entry.members);
  return ordered.find((member) => member.name === view.member) ?? ordered[0] ?? null;
}

// ---------------------------------------------------------------------------
// Status row above the prompt
// ---------------------------------------------------------------------------

export function statusRow(live: Live, width: number, now: number): Line {
  const { run } = live;
  const ask = live.pending[0];
  if (ask !== undefined) {
    const keys = ask.kind === "approval" ? "ctrl+k approve · alt+j open" : "alt+j answer";
    return {
      request: ask.id,
      segs: spread(
        [
          { text: "● ", tone: "warning" },
          { text: `@${ask.member}`, tone: "warning", bold: true },
          { text: ` ${ask.kind === "approval" ? "needs approval" : "has a question"}: ${oneLine(ask.summary)}` },
        ],
        [{ text: live.pending.length > 1 ? `1 of ${live.pending.length} · ${keys}` : keys, tone: "muted" }],
        width,
      ),
    };
  }
  if (run.artifacts.some((artifact) => artifact.needsReview)) {
    return {
      segs: spread(
        [
          { text: "● ", tone: "warning" },
          { text: "Request ready for your review", tone: "warning", bold: true },
          { text: `  ${oneLine(run.title)}`, tone: "muted" },
        ],
        [{ text: "ctrl+r review", tone: "muted" }],
        width,
      ),
    };
  }
  const last = run.posts.at(-1);
  const latest: Seg[] =
    last === undefined
      ? [{ text: run.finished ? "  Finished" : `  ${progressText(live)}`, tone: "muted" }]
      : [
          { text: `  @${last.from}`, tone: "accent" },
          { text: ` ${oneLine(last.text)}`, tone: "muted" },
        ];
  const age = ago(last?.at ?? null, now);
  return {
    segs: spread(
      [{ text: run.finished ? "✓ " : "● ", tone: "success" }, { text: oneLine(run.title), bold: true }, ...latest],
      [{ text: [age, plural(run.postCount, "post"), "alt+s board"].filter((part) => part !== "").join(" · "), tone: "muted" }],
      width,
    ),
  };
}

export function oneLine(text: string): string {
  return clean(text).replace(/\s+/g, " ").trim();
}

function progressText(live: Live): string {
  const { teamwork } = live.run;
  if (teamwork === null) {
    const active = live.members.filter((member) => member.live === "active").length;
    return `${plural(live.members.length, "member")}, ${active} active`;
  }
  const passed = teamwork.milestones.filter((milestone) => milestone.state === "passed").length;
  const milestones = teamwork.milestones.length === 0 ? "" : ` · ${passed}/${teamwork.milestones.length} milestones`;
  return `${teamwork.stalled === true ? "stalled, needs you · " : ""}${teamwork.phase.replaceAll("_", " ")}${milestones}`;
}

// ---------------------------------------------------------------------------
// Panes
// ---------------------------------------------------------------------------

/** Keep `focus` (a block of rows) inside a window of `height` rows. */
export function windowed(lines: Line[], height: number, focus: { start: number; end: number } | null): Line[] {
  if (lines.length <= height) return lines;
  const last = lines.length - height;
  if (focus === null) return lines.slice(0, height);
  const middle = Math.floor((focus.start + focus.end) / 2 - height / 2);
  // A block taller than the window shows from its top.
  const start = focus.end - focus.start >= height ? focus.start : Math.max(focus.end - height, Math.min(focus.start, middle));
  return lines.slice(Math.max(0, Math.min(last, start)), Math.max(0, Math.min(last, start)) + height);
}

const MILESTONE_MARK: Record<string, Seg> = {
  passed: { text: "✓", tone: "success" },
  failed: { text: "✗", tone: "error" },
  blocked: { text: "✗", tone: "error" },
  in_progress: { text: "●", tone: "accent" },
  verifying: { text: "◐", tone: "accent" },
};

interface Rows {
  lines: Line[];
  focus: { start: number; end: number } | null;
}

/** Members under their group headings; `rows` draws one member. */
function memberRows(live: Live, chosen: LiveMember | null, rows: (member: LiveMember) => Line[]): Rows {
  const lines: Line[] = [];
  let focus: Rows["focus"] = null;
  for (const { group, members } of groupedMembers(live)) {
    if (lines.length > 0) lines.push({ segs: [] });
    lines.push({ segs: [{ text: `${group} ${members.length}`, tone: "muted" }] });
    for (const member of members) {
      const start = lines.length;
      lines.push(...rows(member));
      if (member === chosen) focus = { start, end: lines.length };
    }
  }
  return { lines, focus };
}

function stateText(member: LiveMember): Seg {
  if (member.pending.length > 0) return { text: "needs you", tone: "warning" };
  return { text: STATE_LABEL[member.live], tone: "muted" };
}

function memberFacts(member: LiveMember, width: number): Seg[][] {
  const facts = [
    member.parent === null ? "" : `added by @${member.parent}`,
    member.workspace === null ? "" : `workspace ${member.workspace}`,
    member.lastPostSeq === null ? "" : `last post #${member.lastPostSeq}`,
    `session ${member.sessionID ?? "not started"}`,
  ];
  return facts
    .filter((fact) => fact !== "")
    .flatMap((fact) => wrap(fact, width - 2))
    .map((text) => [{ text: `  ${text}`, tone: "muted" }]);
}

function rosterMember(member: LiveMember, width: number, now: number, details: boolean): Seg[][] {
  const state = stateText(member);
  const when = ago(member.lastPostAt, now);
  const about = [member.name === member.role ? "" : member.role, member.model ?? ""].filter((part) => part !== "").join(" · ");
  return [
    spread(
      [STATE_MARK[member.live], { text: ` ${member.name}`, bold: true }],
      [{ ...state, text: `${state.text} ${when}`.trimEnd() }],
      width,
    ),
    ...(about === "" ? [] : [[{ text: `  ${truncate(about, width - 2)}`, tone: "faint" } satisfies Seg]]),
    ...(details ? memberFacts(member, width) : []),
  ];
}

function milestoneLines(live: Live, width: number): Line[] {
  const milestones = live.run.teamwork?.milestones ?? [];
  if (milestones.length === 0) return [];
  const rows = milestones.map((milestone): Line => {
    const retries = milestone.attempts > 1 ? ` (try ${milestone.attempts})` : "";
    return { segs: fit([MILESTONE_MARK[milestone.state] ?? { text: "○", tone: "faint" }, { text: ` ${oneLine(milestone.title)}${retries}` }], width) };
  });
  return [{ segs: [] }, { segs: [{ text: "Milestones", tone: "muted" }] }, ...rows];
}

function rosterLines(live: Live, view: View, size: Size, now: number): Line[] {
  const chosen = selectedMember(live, view);
  const selected = view.pane === "roster" ? "strong" : "quiet";
  const { lines, focus } = memberRows(live, chosen, (member) =>
    rosterMember(member, size.width, now, member === chosen && view.details).map((segs) => ({
      hit: member.name,
      ...(member === chosen ? { selected } : {}),
      segs,
    })),
  );
  return windowed([...lines, ...milestoneLines(live, size.width)], size.height, focus);
}

const POST_KIND: Record<UiPost["kind"], Seg[]> = {
  message: [],
  done: [{ text: " done", tone: "success" }],
  gate: [{ text: " gate", tone: "warning" }],
};

function postHeading(post: UiPost, width: number, now: number): Seg[] {
  const to = post.to.length === 0 ? [] : [{ text: ` to ${post.to.join(" ")}`, tone: "muted" as const }];
  const channel = post.channel === "main" || post.kind === "gate" ? "" : `#${post.channel} `;
  const number = post.seq === null ? "" : ` #${post.seq}`;
  return spread(
    [{ text: `@${post.from}`, tone: "accent", bold: true }, ...POST_KIND[post.kind], ...to],
    [{ text: `${channel}${ago(post.at, now)}${number}`, tone: "faint" }],
    width,
  );
}

function postRows(post: UiPost, expanded: boolean, width: number, now: number): Seg[][] {
  const body = expanded
    ? documentLines(post.text, width - 2).map((line): Seg[] => [{ text: "  " }, ...line.segs])
    : [[{ text: `  ${truncate(oneLine(post.text), width - 2)}` }]];
  return [postHeading(post, width, now), ...body];
}

function postsLines(live: Live, view: View, size: Size, now: number): Line[] {
  const posts = visiblePosts(live.run, view.filter);
  if (posts.length === 0) {
    return [{ segs: [{ text: view.filter === null ? "No posts yet." : `No posts from @${view.filter} yet.`, tone: "muted" }] }];
  }
  const { seen } = view;
  // The divider separates what was read from what is new, so both must be shown.
  const all = live.run.posts;
  const read = new Set(all.slice(0, all.findIndex((post) => post.id === seen) + 1));
  const firstNew = read.size === 0 ? undefined : posts.find((post) => !read.has(post));
  const chosen = selectedPost(live.run, view);
  const selected: Line["selected"] & string = view.pane === "posts" ? "strong" : "quiet";
  const lines: Line[] = [];
  let focus: Rows["focus"] = null;
  for (const post of posts) {
    if (post === firstNew) {
      const rule = "─".repeat(Math.max(0, Math.floor((size.width - 5) / 2)));
      lines.push({ segs: [{ text: `${rule} New ${rule}`, tone: "warning" }] });
    }
    const start = lines.length;
    const mark = { hit: post.id, ...(post === chosen ? { selected } : {}) } as const;
    lines.push(...postRows(post, view.expanded.includes(post.id), size.width, now).map((segs) => ({ ...mark, segs })));
    if (post === chosen) focus = { start, end: lines.length };
  }
  return windowed(lines, size.height, focus);
}

function messageBody(live: Live, view: View, width: number, now: number): Line[] {
  const post = selectedPost(live.run, view);
  if (post === null) return [{ segs: [{ text: "No post selected.", tone: "muted" }] }];
  return [{ segs: postHeading(post, width, now) }, { segs: [] }, ...documentLines(post.text, width)];
}

export function scrolled(lines: Line[], height: number, scroll: number): Line[] {
  const start = Math.max(0, Math.min(scroll, lines.length - height));
  return lines.slice(start, start + height);
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/** Border and one column of padding on both sides. */
const PANE_CHROME = 4;
const HEADER_ROWS = 2;

export function boardPanes(view: View, width: number): Array<{ id: "roster" | "posts" | "message"; width: number }> {
  if (view.zoom || width < 70) return [{ id: view.pane, width }];
  const roster = Math.min(36, Math.max(28, Math.floor(width * 0.24)));
  if (!view.messageOpen) return [{ id: "roster", width: roster }, { id: "posts", width: width - roster }];
  if (width < 110) {
    // Two panes fit: the Message takes the Roster's place while it is open.
    if (view.pane === "roster") return [{ id: "roster", width: roster }, { id: "posts", width: width - roster }];
    const posts = Math.floor(width * 0.42);
    return [{ id: "posts", width: posts }, { id: "message", width: width - posts }];
  }
  const posts = Math.floor((width - roster) * 0.46);
  return [{ id: "roster", width: roster }, { id: "posts", width: posts }, { id: "message", width: width - roster - posts }];
}

function footerRows(live: Live): number {
  return live.pending.length > 0 ? 2 : 1;
}

function paneHeight(live: Live, size: Size): number {
  return Math.max(1, size.height - HEADER_ROWS - footerRows(live) - 2);
}

export function hints(entries: ReadonlyArray<[string, string]>, width: number): Line {
  const segs: Seg[] = [];
  let used = 0;
  for (const [key, label] of entries) {
    const gap = segs.length === 0 ? "" : "   ";
    const cost = widthOf(`${gap}${key} ${label}`);
    if (used + cost > width) break;
    segs.push({ text: `${gap}${key}` }, { text: ` ${label}`, tone: "muted" });
    used += cost;
  }
  return { segs };
}

function pendingLine(live: Live, width: number): Line[] {
  const ask = live.pending[0];
  if (ask === undefined) return [];
  const more = live.pending.length > 1 ? ` (+${live.pending.length - 1} more)` : "";
  return [
    {
      request: ask.id,
      segs: spread(
        [
          { text: `@${ask.member}`, tone: "warning", bold: true },
          { text: ` ${ask.kind === "approval" ? "needs approval" : "has a question"}: ${oneLine(ask.summary)}${more}`, tone: "warning" },
        ],
        [{ text: ask.kind === "approval" ? "ctrl+k approve · alt+j open" : "alt+j answer", tone: "muted" }],
        width,
      ),
    },
  ];
}

const PANE_TITLE: Record<View["pane"], string> = { roster: "Roster", posts: "Posts", message: "Message" };

const PANE_HINTS: Record<View["pane"], ReadonlyArray<[string, string]>> = {
  roster: [["j/k", "move"], ["enter", "details"], ["p", "only this member"], ["m", "message"], ["o", "open conversation"]],
  posts: [["j/k", "move"], ["enter", "read"], ["space", "expand"], ["f", "follow"], ["p", "only this author"], ["o", "open conversation"]],
  message: [["j/k", "scroll"], ["[ ]", "previous/next post"], ["o", "open conversation"], ["esc", "back"]],
};

function boardLines(pane: View["pane"], live: Live, view: View, size: Size, now: number): Line[] {
  switch (pane) {
    case "roster":
      return rosterLines(live, view, size, now);
    case "posts":
      return postsLines(live, view, size, now);
    case "message":
      return scrolled(messageBody(live, view, size.width, now), size.height, view.scroll);
  }
}

function renderBoard(live: Live, view: View, size: Size, now: number): Screen {
  const { run } = live;
  const height = paneHeight(live, size);
  const status = [
    view.filter === null ? "" : `only @${view.filter}`,
    plural(run.postCount, "post"),
    view.follow ? "following" : "paused",
  ].filter((part) => part !== "");
  const teamwork = run.teamwork;
  const subtitle =
    teamwork === null
      ? progressText(live)
      : `${progressText(live)} · ${teamwork.route} route · ${teamwork.integrityMode} integrity`;
  const panes = boardPanes(view, size.width).map(
    (slot): Pane => ({
      id: slot.id,
      title: PANE_TITLE[slot.id],
      width: slot.width,
      focused: view.pane === slot.id,
      lines: boardLines(slot.id, live, view, { width: slot.width - PANE_CHROME, height }, now),
    }),
  );
  return {
    header: [
      {
        segs: spread(
          [{ text: run.finished ? "✓ " : "● ", tone: "success" }, { text: oneLine(run.title), bold: true }],
          [{ text: status.join(" · "), tone: "muted" }],
          size.width - 2,
        ),
      },
      { segs: [{ text: truncate(subtitle, size.width - 2), tone: "muted" }] },
    ],
    panes,
    footer: [...pendingLine(live, size.width - 2), hints([...PANE_HINTS[view.pane], ["tab", "next pane"], ["z", "zoom"], ["q", "close"]], size.width - 2)],
  };
}

function workersSummary(live: Live): string {
  const counts = new Map<LiveState, number>();
  for (const member of live.members) counts.set(member.live, (counts.get(member.live) ?? 0) + 1);
  return [...counts].map(([state, count]) => `${count} ${state === "active" ? "running" : STATE_LABEL[state]}`).join(", ");
}

function renderWorkers(live: Live, view: View, size: Size, now: number): Screen {
  const chosen = selectedMember(live, view);
  const side = size.width >= 100;
  const listWidth = side ? Math.floor(size.width * 0.55) : size.width;
  const inner = listWidth - PANE_CHROME;
  const { lines, focus } = memberRows(live, chosen, (member) => {
    const state = stateText(member);
    return [
      {
        hit: member.name,
        ...(member === chosen ? { selected: "strong" } : {}),
        segs: spread(
          [
            STATE_MARK[member.live],
            { text: ` ${pad(member.name, 20)}`, bold: true },
            { ...state, text: ` ${pad(state.text, 10)}` },
            { text: ` ${member.role}`, tone: "muted" },
          ],
          [{ text: ago(member.lastPostAt, now), tone: "faint" }],
          inner,
        ),
      },
    ];
  });
  const panes: Pane[] = [
    { id: "workers", title: "Workers", width: listWidth, focused: true, lines: windowed(lines, paneHeight(live, size), focus) },
  ];
  if (side && chosen !== null) panes.push(workerDetails(live, chosen, size.width - listWidth, paneHeight(live, size), now));
  const asks: Array<[string, string]> = (chosen?.pending ?? []).some((ask) => ask.kind === "approval") ? [["A", "approve"], ["D", "deny"]] : [];
  return {
    header: [
      { segs: spread([{ text: "Workers", bold: true }, { text: `  ${oneLine(live.run.title)}`, tone: "muted" }], [{ text: workersSummary(live), tone: "muted" }], size.width - 2) },
      { segs: [] },
    ],
    panes,
    footer: [...pendingLine(live, size.width - 2), hints([["↑↓", "move"], ["enter", "open"], ...asks, ["m", "message"], ["K", "remove"], ["s", "board"], ["esc", "close"]], size.width - 2)],
  };
}

function workerDetails(live: Live, member: LiveMember, width: number, height: number, now: number): Pane {
  const inner = width - PANE_CHROME;
  const lines: Line[] = [];
  const fact = (label: string, value: string | null): void => {
    if (value !== null) lines.push({ segs: fit([{ text: pad(label, 11), tone: "muted" }, { text: value }], inner) });
  };
  fact("Role", member.role);
  fact("Model", member.model);
  fact("Workspace", member.workspace);
  fact("Added by", member.parent === null ? null : `@${member.parent}`);
  for (const ask of member.pending) {
    lines.push({ segs: [] }, { segs: [{ text: ask.kind === "approval" ? "Needs approval" : "Has a question", tone: "warning", bold: true }] });
    for (const text of wrap(ask.summary, inner)) lines.push({ request: ask.id, segs: [{ text }] });
  }
  const last = live.run.posts.findLast((post) => post.from === member.name);
  if (last !== undefined) {
    const heading = spread([{ text: "Latest post", tone: "muted" }], [{ text: ago(last.at, now), tone: "faint" }], inner);
    lines.push({ segs: [] }, { segs: heading }, ...documentLines(last.text, inner));
  }
  return { id: "requests", title: `@${member.name}`, width, focused: false, lines: lines.slice(0, height) };
}

export function selectedArtifact(run: UiRun, view: View): UiRun["artifacts"][number] | null {
  return (
    run.artifacts.find((artifact) => artifact.id === view.artifact) ??
    run.artifacts.find((artifact) => artifact.needsReview) ??
    run.artifacts[0] ??
    null
  );
}

function note(text: string): Line[] {
  return [{ segs: [{ text, tone: "muted" }] }];
}

function documentBody(document: string | null, width: number, height: number, scroll: number): Line[] {
  return document === null ? note("Loading…") : scrolled(documentLines(document, width), height, scroll);
}

function renderArtifacts(live: Live, view: View, size: Size, now: number, document: string | null): Screen {
  const { run } = live;
  const height = paneHeight(live, size);
  const chosen = selectedArtifact(run, view);
  const listWidth = size.width < 70 ? 0 : 30;
  const list: Line[] = run.artifacts.map((artifact) => ({
    hit: artifact.id,
    ...(artifact === chosen ? { selected: view.documentFocused ? ("quiet" as const) : ("strong" as const) } : {}),
    segs: spread(
      [{ text: artifact.needsReview ? "● " : "  ", tone: "warning" }, { text: artifact.title }],
      [{ text: ago(artifact.updatedAt, now), tone: "faint" }],
      listWidth - PANE_CHROME,
    ),
  }));
  const documentPane: Pane = {
    id: "document",
    title: chosen?.title ?? "Artifacts",
    width: size.width - listWidth,
    focused: view.documentFocused || listWidth === 0,
    lines: chosen === null ? note("No artifacts yet.") : documentBody(document, size.width - listWidth - PANE_CHROME, height, view.documentScroll),
  };
  const review: Array<[string, string]> = chosen?.needsReview === true ? [["A", "approve and start"], ["c", "request changes"]] : [];
  return {
    header: [
      {
        segs: spread(
          [{ text: "Artifacts", bold: true }, { text: `  ${oneLine(run.title)}`, tone: "muted" }],
          [{ text: chosen?.needsReview === true ? "waiting for your review" : "", tone: "warning" }],
          size.width - 2,
        ),
      },
      { segs: [] },
    ],
    panes: listWidth === 0 ? [documentPane] : [{ id: "list", title: "Files", width: listWidth, focused: !view.documentFocused, lines: list }, documentPane],
    footer: [...pendingLine(live, size.width - 2), hints([...review, ["j/k", view.documentFocused || listWidth === 0 ? "scroll" : "choose"], ["tab", "switch pane"], ["esc", "close"]], size.width - 2)],
  };
}

export function render(live: Live, view: View, size: Size, now: number, document: string | null = null): Screen {
  switch (view.screen) {
    case "board":
      return renderBoard(live, view, size, now);
    case "workers":
      return renderWorkers(live, view, size, now);
    case "artifacts":
      return renderArtifacts(live, view, size, now, document);
  }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export const KEYS = [
  "j", "k", "down", "up", "g", "shift+g", "pagedown", "pageup", "return", "space", "[", "]", "f", "p",
  "tab", "shift+tab", "z", "o", "m", "s", "c", "shift+k", "shift+a", "shift+d", "escape", "q",
] as const;
export type Key = (typeof KEYS)[number];

export function press(live: Live, view: View, key: Key, size: Size, document: string | null = null): Result {
  switch (view.screen) {
    case "board":
      return pressBoard(live, view, key, size);
    case "workers":
      return pressWorkers(live, view, key);
    case "artifacts":
      return pressArtifacts(live, view, key, size, document);
  }
}

/** Rows to move by, or an end to jump to. */
export type Step = number | "first" | "last";

export function step(key: string, page: number): Step | null {
  switch (key) {
    case "j":
    case "down":
      return 1;
    case "k":
    case "up":
      return -1;
    case "pagedown":
      return page;
    case "pageup":
      return -page;
    case "g":
      return "first";
    case "shift+g":
      return "last";
    default:
      return null;
  }
}

export function moved(index: number, count: number, by: Step): number {
  if (by === "first") return 0;
  if (by === "last") return Math.max(0, count - 1);
  return Math.max(0, Math.min(count - 1, index + by));
}

function movePost(live: Live, view: View, by: Step): View {
  const posts = visiblePosts(live.run, view.filter);
  const chosen = selectedPost(live.run, view);
  if (chosen === null) return view;
  const next = moved(posts.indexOf(chosen), posts.length, by);
  const post = posts[next] ?? chosen;
  // Reaching for older posts pauses; G resumes, like a pager.
  return { ...view, post: post.id, follow: by === "last", scroll: 0 };
}

function moveMember(live: Live, view: View, by: Step): View {
  const ordered = groupedMembers(live).flatMap((entry) => entry.members);
  const chosen = selectedMember(live, view);
  if (chosen === null) return view;
  return { ...view, member: ordered[moved(ordered.indexOf(chosen), ordered.length, by)]?.name ?? chosen.name };
}

function openMember(member: LiveMember | null): Effect {
  if (member === null) return { type: "notice", message: "No member selected." };
  if (member.sessionID === null) return { type: "notice", message: `@${member.name} has no conversation yet.` };
  return { type: "open-session", sessionID: member.sessionID };
}

function stepBack(view: View): Result {
  if (view.zoom) return { view: { ...view, zoom: false } };
  if (view.pane === "message") return { view: { ...view, pane: "posts", messageOpen: false, scroll: 0 } };
  if (view.messageOpen) return { view: { ...view, messageOpen: false } };
  if (view.filter !== null) return { view: { ...view, filter: null } };
  return { view, effect: { type: "close" } };
}

function moveInBoard(live: Live, view: View, by: Step, size: Size): View {
  if (view.pane === "roster") return moveMember(live, view, by);
  if (view.pane === "posts") return movePost(live, view, by);
  const width = (boardPanes(view, size.width).find((slot) => slot.id === "message")?.width ?? size.width) - PANE_CHROME;
  const rows = Math.max(1, messageBody(live, view, width, 0).length - paneHeight(live, size) + 1);
  return { ...view, scroll: moved(view.scroll, rows, by) };
}

/** The member the person is looking at: the selected one, or the selected post's author. */
function pointedAt(live: Live, view: View, post: UiPost | null): string | null {
  return (view.pane === "roster" ? selectedMember(live, view)?.name : post?.from) ?? null;
}

function nextPane(view: View, by: 1 | -1): View {
  const order: View["pane"][] = view.messageOpen ? ["roster", "posts", "message"] : ["roster", "posts"];
  return { ...view, pane: order[(order.indexOf(view.pane) + by + order.length) % order.length] ?? "posts" };
}

function enterPane(view: View, post: UiPost | null, size: Size): View {
  if (view.pane === "roster") return { ...view, details: !view.details };
  if (view.pane === "message") return { ...view, pane: "posts", messageOpen: false, scroll: 0 };
  if (post === null) return view;
  if (view.messageOpen) return { ...view, messageOpen: false };
  // On narrow terminals the Message replaces the list, so move there.
  return { ...view, messageOpen: true, scroll: 0, ...(size.width < 70 || view.zoom ? { pane: "message" } : {}) };
}

function toggleExpanded(view: View, id: string): View {
  return { ...view, expanded: view.expanded.includes(id) ? view.expanded.filter((other) => other !== id) : [...view.expanded, id] };
}

function pressBoard(live: Live, view: View, key: Key, size: Size): Result {
  const page = Math.max(1, Math.floor(paneHeight(live, size) / 2));
  const by = step(key, view.pane === "message" ? page : Math.ceil(page / 2));
  if (by !== null) return { view: moveInBoard(live, view, by, size) };
  const post = selectedPost(live.run, view);
  switch (key) {
    case "tab":
      return { view: nextPane(view, 1) };
    case "shift+tab":
      return { view: nextPane(view, -1) };
    case "return":
      return { view: enterPane(view, post, size) };
    case "space":
      return { view: view.pane === "posts" && post !== null ? toggleExpanded(view, post.id) : view };
    case "[":
      return { view: movePost(live, view, -1) };
    case "]":
      return { view: movePost(live, view, 1) };
    case "f":
      return { view: view.follow ? { ...view, follow: false, post: post?.id ?? null } : { ...view, follow: true, scroll: 0 } };
    case "p":
      return { view: { ...view, filter: view.filter === null ? pointedAt(live, view, post) : null } };
    case "z":
      return { view: { ...view, zoom: !view.zoom } };
    case "o":
      return { view, effect: openMember(live.members.find((member) => member.name === pointedAt(live, view, post)) ?? null) };
    case "m": {
      const member = pointedAt(live, view, post);
      return member === null ? { view } : { view, effect: { type: "message", member } };
    }
    case "escape":
      return stepBack(view);
    case "q":
      return { view, effect: { type: "close" } };
    default:
      return { view };
  }
}

function pressWorkers(live: Live, view: View, key: Key): Result {
  const by = step(key, 5);
  if (by !== null) return { view: moveMember(live, view, by) };
  const member = selectedMember(live, view);
  const approval = member?.pending.find((ask) => ask.kind === "approval");
  switch (key) {
    case "return":
    case "o":
      return { view, effect: openMember(member) };
    case "shift+k":
      return member === null ? { view } : { view, effect: { type: "kill", member: member.name, joined: member.joined === true } };
    case "shift+a":
      return approval === undefined
        ? { view, effect: { type: "notice", message: "This worker isn't waiting for approval." } }
        : { view, effect: { type: "approve", pending: approval } };
    case "shift+d":
      return approval === undefined
        ? { view, effect: { type: "notice", message: "This worker isn't waiting for approval." } }
        : { view, effect: { type: "deny", pending: approval } };
    case "m":
      return member === null ? { view } : { view, effect: { type: "message", member: member.name } };
    case "s":
      return { view: { ...initialView("board", view.seen), member: view.member } };
    case "escape":
    case "q":
      return { view, effect: { type: "close" } };
    default:
      return { view };
  }
}

function scrollDocument(view: View, by: Step, size: Size, height: number, document: string | null): View {
  const width = size.width - (size.width < 70 ? 0 : 30) - PANE_CHROME;
  const rows = Math.max(1, documentLines(document ?? "", width).length - height + 1);
  return { ...view, documentScroll: moved(view.documentScroll, rows, by) };
}

function moveArtifact(run: UiRun, view: View, by: Step): View {
  const chosen = selectedArtifact(run, view);
  if (chosen === null) return view;
  const next = run.artifacts[moved(run.artifacts.indexOf(chosen), run.artifacts.length, by)] ?? chosen;
  return { ...view, artifact: next.id, documentScroll: 0 };
}

function pressArtifacts(live: Live, view: View, key: Key, size: Size, document: string | null): Result {
  const { artifacts } = live.run;
  const chosen = selectedArtifact(live.run, view);
  const narrow = size.width < 70;
  const height = paneHeight(live, size);
  const by = step(key, Math.max(1, Math.floor(height / 2)));
  if (by !== null) {
    const scrolls = view.documentFocused || narrow || key === "pagedown" || key === "pageup";
    return { view: scrolls ? scrollDocument(view, by, size, height, document) : moveArtifact(live.run, view, by) };
  }
  switch (key) {
    case "tab":
    case "shift+tab":
    case "return": {
      if (!narrow || chosen === null) return { view: { ...view, documentFocused: !view.documentFocused } };
      const next = artifacts[(artifacts.indexOf(chosen) + 1) % artifacts.length] ?? chosen;
      return { view: { ...view, artifact: next.id, documentScroll: 0 } };
    }
    case "shift+a":
      return { view, effect: chosen?.needsReview === true ? { type: "approve-request" } : { type: "notice", message: "Nothing here is waiting for review." } };
    case "c":
      return { view, effect: chosen?.needsReview === true ? { type: "revise-request" } : { type: "notice", message: "Nothing here is waiting for review." } };
    case "escape":
      if (view.documentFocused && !narrow) return { view: { ...view, documentFocused: false } };
      return { view, effect: { type: "close" } };
    case "q":
      return { view, effect: { type: "close" } };
    default:
      return { view };
  }
}

/** Mouse: select the clicked row and focus its pane; a second click opens it. */
export function click(live: Live, view: View, pane: PaneId, hit: string | undefined, size: Size): Result {
  switch (pane) {
    case "roster":
      return { view: { ...view, pane, ...(hit === undefined ? {} : { member: hit }) } };
    case "posts": {
      if (hit === undefined) return { view: { ...view, pane } };
      if (view.pane === "posts" && selectedPost(live.run, view)?.id === hit) return pressBoard(live, view, "return", size);
      return { view: { ...view, pane, post: hit, follow: false, scroll: 0 } };
    }
    case "message":
      return { view: { ...view, pane } };
    case "workers":
      if (hit === undefined) return { view };
      return selectedMember(live, view)?.name === hit ? pressWorkers(live, view, "return") : { view: { ...view, member: hit } };
    case "list":
      return { view: { ...view, documentFocused: false, ...(hit === undefined ? {} : { artifact: hit, documentScroll: 0 }) } };
    case "document":
      return { view: { ...view, documentFocused: true } };
    case "requests":
      return { view };
  }
}

/** `@name text` addressed to a member of this run, or null to let the prompt send normally. */
export function directMessage(run: UiRun, prompt: string): { member: string; text: string } | null {
  const match = /^\s*@([A-Za-z0-9][A-Za-z0-9._-]*)\s+(\S[\s\S]*)$/.exec(prompt);
  if (match === null) return null;
  const [, member, text] = match;
  if (member === undefined || text === undefined) return null;
  return run.members.some((entry) => entry.name === member) ? { member, text: text.trimEnd() } : null;
}

/** Plain text of a screen, for tests and for debugging. */
export function screenText(screen: Screen): string {
  const text = (line: Line | undefined): string => line?.segs.map((seg) => seg.text).join("") ?? "";
  const rows = Math.max(...screen.panes.map((pane) => pane.lines.length));
  const body = Array.from({ length: rows }, (_, row) =>
    screen.panes.map((pane) => pad(text(pane.lines[row]), pane.width - PANE_CHROME)).join(" │ ").trimEnd(),
  );
  return [...screen.header.map(text), screen.panes.map((pane) => pane.title).join(" | "), ...body, ...screen.footer.map(text)].join("\n");
}
