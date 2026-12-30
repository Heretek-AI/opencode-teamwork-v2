/**
 * Agent View: every conversation on this machine, sorted by who needs the
 * person, beside the open chat. Plain data like `model.ts`; `index.ts` reads
 * the host and draws the result.
 */
import { ago, APPROVAL_ARM_MS, clean, fit, hints, moved, oneLine, spread, step, truncate, widthOf, windowed, wrap } from "./model.js";
import type { Line, Seg } from "./model.js";

const DAY_MS = 86_400_000;
const REQUEST_MAX_AGE_MS = 7 * DAY_MS;
const RECENT_MAX_AGE_MS = 3 * DAY_MS;
const RECENT_ROWS = 10;
const OLDER_ROWS = 20;
export const UNDO_MS = 8_000;

export type Section = "Pinned" | "Needs you" | "Working" | "Unread" | "Recent" | "Older";
const SECTIONS: readonly Section[] = ["Pinned", "Needs you", "Working", "Unread", "Recent", "Older"];

/** The parts of a host session that the list uses. */
export interface AgentSession {
  id: string;
  parentID?: string;
  title?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  time: { created: number; updated: number; idle?: number; viewed?: number; archived?: number };
  location: { directory: string };
}

export interface AgentRequest {
  id: string;
  sessionID: string;
  kind: "approval" | "question";
  summary: string;
  /** When it was first listed. */
  at: number;
}

/** A worker's conversation, shown through the one that coordinates it. */
export interface AgentWorker {
  sessionID: string;
  owner: string;
  name: string;
}

export interface Agent {
  id: string;
  title: string;
  workspace: string;
  section: Section;
  working: boolean;
  unread: boolean;
  failed: boolean;
  pinned: boolean;
  updated: number;
  idle: number | null;
  /** Its own requests and those of everyone working for it, with their names. */
  requests: Array<AgentRequest & { from: string | null }>;
  /** The conversations that stop with it. */
  running: string[];
}

export interface AgentsInput {
  sessions: readonly AgentSession[];
  running: (sessionID: string) => boolean;
  requests: readonly AgentRequest[];
  workers: readonly AgentWorker[];
  pinned: readonly string[];
  /** Marked unread by hand. */
  marked: readonly string[];
  /** The open conversation is being read right now. */
  open: string | null;
}

export interface AgentsView {
  selected: string | null;
  dock: "closed" | "open" | "tall";
  search: string;
  searching: boolean;
  older: number;
  help: boolean;
}

export type AgentsEffect =
  | { type: "open"; id: string; why?: string }
  | { type: "focus-chat" }
  | { type: "reply"; request: AgentRequest; decision: "once" | "reject" }
  | { type: "new" }
  | { type: "pin"; id: string }
  | { type: "read"; id: string; idle: number }
  | { type: "unread"; id: string }
  | { type: "stop"; ids: string[] }
  | { type: "rename" | "archive" | "delete"; id: string; title: string }
  | { type: "undo" }
  | { type: "notice"; message: string };

export interface AgentsResult {
  view: AgentsView;
  effect?: AgentsEffect;
}

/** What the digest dock shows of the selected conversation. */
export interface Digest {
  prompt: string | null;
  latest: string | null;
  steps: number;
}

export function initialAgentsView(selected: string | null): AgentsView {
  return { selected, dock: "closed", search: "", searching: false, older: OLDER_ROWS, help: false };
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function sectionOf(agent: Omit<Agent, "section">, asked: number, now: number): Section {
  const age = now - agent.updated;
  if (agent.pinned) return "Pinned";
  if (agent.requests.length > 0 && now - asked < REQUEST_MAX_AGE_MS) return "Needs you";
  if (agent.failed && agent.unread) return "Needs you";
  if (agent.working) return "Working";
  if (agent.unread) return "Unread";
  return age < RECENT_MAX_AGE_MS ? "Recent" : "Older";
}

/** Every conversation of the person's own, most urgent section first, newest first within it. */
export function listAgents(input: AgentsInput, now: number): Agent[] {
  const byID = new Map(input.sessions.map((session) => [session.id, session]));
  const workers = new Map(input.workers.map((worker) => [worker.sessionID, worker]));
  const ownerOf = (id: string): string | undefined => workers.get(id)?.owner ?? byID.get(id)?.parentID;
  /** The topmost conversation it works for, as far as the host listed them. */
  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    let root = id;
    for (let owner = ownerOf(root); owner !== undefined && byID.has(owner) && !seen.has(owner); owner = ownerOf(root)) {
      seen.add(root);
      root = owner;
    }
    return root;
  };
  const families = Map.groupBy(input.sessions, (session) => rootOf(session.id));
  const requests = Map.groupBy(input.requests, (request) => rootOf(request.sessionID));
  const nameOf = (id: string): string => workers.get(id)?.name ?? byID.get(id)?.title ?? "subagent";
  return input.sessions
    .filter((session) => rootOf(session.id) === session.id && session.time.archived === undefined)
    .map((session) => ({ session, running: (families.get(session.id) ?? [session]).map((member) => member.id).filter(input.running) }))
    // Without its owner on the list, a worker shows by itself while it runs, or its requests would be lost.
    .filter(({ session, running }) => ownerOf(session.id) === undefined || byID.has(ownerOf(session.id) ?? "") || running.length > 0)
    .map(({ session, running }) => {
      const { idle, viewed } = session.time;
      const asking = (requests.get(session.id) ?? []).toSorted((one, other) => one.at - other.at);
      const agent = {
        id: session.id,
        title: oneLine(session.title ?? "") || "New conversation",
        workspace: session.location.directory,
        working: running.length > 0,
        unread: idle !== undefined && session.id !== input.open && (idle > (viewed ?? 0) || input.marked.includes(session.id)),
        failed: session.outcome === "failed",
        pinned: input.pinned.includes(session.id),
        updated: session.time.updated,
        idle: idle ?? null,
        requests: asking.map((request) => ({
          ...request,
          from: request.sessionID === session.id ? null : nameOf(request.sessionID),
        })),
        running,
      };
      // An asker beyond the host's list still waits right now.
      const asked = Math.max(0, ...asking.map((request) => byID.get(request.sessionID)?.time.updated ?? now));
      return { ...agent, section: sectionOf(agent, asked, now) };
    })
    .toSorted((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || b.updated - a.updated);
}

/** `w:name` filters by workspace, every other word by title. */
function matches(agent: Agent, search: string): boolean {
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) =>
      word.startsWith("w:") ? agent.workspace.toLowerCase().includes(word.slice(2)) : agent.title.toLowerCase().includes(word),
    );
}

function limitOf(section: Section, view: AgentsView): number {
  if (view.search !== "") return Infinity;
  if (section === "Recent") return RECENT_ROWS;
  return section === "Older" ? view.older : Infinity;
}

/** The rows on screen, by section. A search looks past the per-section limits. */
export function shownAgents(agents: readonly Agent[], view: AgentsView): Agent[] {
  const found = Map.groupBy(agents.filter((agent) => matches(agent, view.search)), (agent) => agent.section);
  return SECTIONS.flatMap((section) => (found.get(section) ?? []).slice(0, limitOf(section, view)));
}

export function selectedAgent(shown: readonly Agent[], view: AgentsView): Agent | null {
  return shown.find((agent) => agent.id === view.selected) ?? shown[0] ?? null;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

function markOf(agent: Agent): Seg {
  if (agent.requests.length > 0 || (agent.failed && agent.unread)) return { text: "◆ ", tone: "warning" };
  if (agent.working) return { text: "● ", tone: "success" };
  return agent.unread ? { text: "● ", tone: "accent" } : { text: "  " };
}

function waitingLabel(agent: Agent): string | null {
  const [request] = agent.requests;
  if (request === undefined) return agent.failed && agent.unread ? "Error" : null;
  const what = request.kind === "approval" ? "Approve" : "Answer";
  return request.from === null ? what : `${truncate(request.from, 16)}: ${what}`;
}

function agentLine(agent: Agent, width: number, now: number): Seg[] {
  const label = waitingLabel(agent);
  const right: Seg[] = [{ text: ago(new Date(agent.updated).toISOString(), now), tone: "faint" }];
  if (label !== null) right.unshift({ text: `${label}  `, tone: "warning" });
  return spread([markOf(agent), { text: agent.title, bold: agent.unread }], right, width);
}

function selectedTone(focused: boolean): "strong" | "quiet" {
  return focused ? "strong" : "quiet";
}

function sectionTitle(agents: readonly Agent[], view: AgentsView, section: Section, width: number): Line {
  const total = agents.filter((entry) => entry.section === section && matches(entry, view.search)).length;
  return { segs: fit([{ text: section, tone: "muted", bold: true }, { text: ` ${total}`, tone: "faint" }], width) };
}

function emptyList(view: AgentsView, width: number): Line {
  return { segs: fit([{ text: view.search === "" ? "No conversations yet. Press n to start one." : "Nothing matches.", tone: "muted" }], width) };
}

function listLines(agents: readonly Agent[], view: AgentsView, focused: boolean, width: number, height: number, now: number): Line[] {
  const shown = shownAgents(agents, view);
  const selected = selectedAgent(shown, view);
  if (selected === null) return [emptyList(view, width)];
  const lines: Line[] = [];
  let focus = 0;
  let section: Section | null = null;
  for (const agent of shown) {
    if (agent.section !== section) {
      section = agent.section;
      if (lines.length > 0) lines.push({ segs: [] });
      lines.push(sectionTitle(agents, view, section, width));
    }
    const chosen = agent.id === selected.id;
    if (chosen) focus = lines.length;
    lines.push({
      segs: agentLine(agent, width, now),
      hit: agent.id,
      ...(chosen ? { selected: selectedTone(focused) } : {}),
    });
  }
  const older = agents.filter((agent) => agent.section === "Older").length;
  if (view.search === "" && older > view.older) lines.push({ segs: fit([{ text: `  ${older - view.older} older, keep going down`, tone: "faint" }], width) });
  // Keep the section title in view above its first row.
  return windowed(lines, height, { start: Math.max(0, focus - 1), end: focus + 1 });
}

function requestLines(agent: Agent, width: number): Line[] {
  const [request] = agent.requests;
  if (request === undefined) return [];
  const from = request.from === null ? "" : `@${request.from} `;
  return [
    ...wrap(from + oneLine(request.summary), width).map((text): Line => ({ segs: [{ text, tone: "warning" }] })),
    { segs: fit([{ text: request.kind === "approval" ? "1 allow once   2 deny" : "enter to answer", tone: "muted" }], width) },
  ];
}

function digestLines(agent: Agent, digest: Digest | null, width: number): Line[] {
  const block = (label: string, text: string | null, tone: Seg["tone"]): Line[] =>
    text === null || text === ""
      ? []
      : [{ segs: [{ text: label, tone: "muted" }] }, ...wrap(text, width).map((row): Line => ({ segs: [{ text: row, ...(tone === undefined ? {} : { tone }) }] }))];
  const unit = digest?.steps === 1 ? "step" : "steps";
  const steps = digest === null ? "" : ` · ${digest.steps} ${unit}`;
  return [
    ...requestLines(agent, width),
    ...block("You", digest?.prompt ?? null, undefined),
    ...block(agent.working ? "Now" : "Result", digest?.latest ?? (digest === null ? "Loading…" : null), undefined),
    { segs: fit([{ text: `${agent.workspace}${steps}`, tone: "faint" }], width) },
  ];
}

const DOCK_ROWS = 8;

function dockHeight(view: AgentsView, content: number, height: number): number {
  if (view.dock === "closed") return 0;
  return Math.min(content, Math.floor(height / 2), view.dock === "tall" ? Infinity : DOCK_ROWS);
}

const HELP: ReadonlyArray<[string, string]> = [
  ["j k g G", "move"],
  ["enter", "open"],
  ["space", "digest"],
  ["1 2", "allow once, deny"],
  ["n", "new conversation"],
  ["p", "pin"],
  ["u", "read or unread"],
  ["s", "stop"],
  ["f2 f3 f4", "rename, archive, delete"],
  ["z", "undo archive"],
  ["/", "search, w:name for a workspace"],
  ["alt+l alt+h", "more list, more chat"],
  ["esc", "back to the chat"],
];

/** The request whose whole text is on screen, and since when. */
export interface SeenRequest {
  id: string;
  since: number;
}

/** After each drawing: the same request keeps its time, any other starts anew. */
export function seenRequest(before: SeenRequest | null, id: string | null, now: number): SeenRequest | null {
  if (id === null || before?.id === id) return id === null ? null : before;
  return { id, since: now };
}

export interface AgentsScreen {
  lines: Line[];
  /** Rows of the digest that did not fit, so space can offer more. */
  hidden: number;
  /** The request whose whole text these lines show. */
  request: string | null;
}

function footOf(view: AgentsView, focused: boolean, width: number): Line {
  if (view.searching) return hints([["enter", "keep"], ["esc", "clear"]], width);
  if (focused) return hints([["enter", "open"], ["space", "digest"], ["/", "search"], ["?", "keys"], ["esc", "chat"]], width);
  return hints([["alt+l", "to the list"], ["alt+h", "hide"]], width);
}

function searchLines(view: AgentsView, width: number): Line[] {
  if (!view.searching && view.search === "") return [];
  return [{ segs: fit([{ text: "/", tone: "accent" }, { text: view.search }, { text: view.searching ? "▏" : "", tone: "accent" }], width) }];
}

/** Exactly `height` rows of `width` columns, chrome included. */
export function renderAgents(
  agents: readonly Agent[],
  view: AgentsView,
  size: { width: number; height: number },
  focused: boolean,
  digest: Digest | null,
  now: number,
  failure: string | null = null,
): AgentsScreen {
  const { width, height } = size;
  const waiting = agents.filter((agent) => agent.section === "Needs you").length;
  const head: Line = {
    segs: spread(
      [{ text: "Agents", tone: focused ? "accent" : "base", bold: true }],
      waiting === 0 ? [] : [{ text: `${waiting} need${waiting === 1 ? "s" : ""} you`, tone: "warning" }],
      width,
    ),
  };
  const search = searchLines(view, width);
  const foot = failure === null ? footOf(view, focused, width) : { segs: fit([{ text: `Not up to date: ${oneLine(failure)}`, tone: "warning" as const }], width) };
  const room = Math.max(1, height - 2 - search.length);
  const fill = (lines: Line[], rows: number): Line[] => [...lines, ...Array.from({ length: Math.max(0, rows - lines.length) }, (): Line => ({ segs: [] }))];
  if (view.help) {
    const key = Math.max(...HELP.map(([keys]) => widthOf(keys)));
    const help = HELP.map(([keys, what]): Line => ({ segs: fit([{ text: keys.padEnd(key + 2) }, { text: what, tone: "muted" }], width) }));
    return { lines: [head, ...search, ...fill(help.slice(0, room), room), foot], hidden: 0, request: null };
  }
  const selected = selectedAgent(shownAgents(agents, view), view);
  const content = selected === null ? [] : digestLines(selected, digest, width);
  const dock = dockHeight(view, content.length, room - 1);
  const list = fill(listLines(agents, view, focused, width, room - (dock === 0 ? 0 : dock + 1), now), room - (dock === 0 ? 0 : dock + 1));
  const rule: Line[] = dock === 0 ? [] : [{ segs: [{ text: "─".repeat(width), tone: "faint" }] }];
  // The workspace row stays, whatever is cut.
  const kept = content.length <= dock ? content : [...content.slice(0, Math.max(0, dock - 1)), ...content.slice(-1)];
  const asked = selected === null ? 0 : requestLines(selected, width).length;
  const whole = content.length <= dock || asked < dock;
  return { lines: [head, ...search, ...list, ...rule, ...kept.slice(0, dock), foot], hidden: content.length - dock, request: whole ? (selected?.requests[0]?.id ?? null) : null };
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export const AGENT_KEYS = [
  "j", "k", "down", "up", "g", "shift+g", "pagedown", "pageup", "return", "space", "1", "2", "n", "p", "u", "s",
  "f2", "f3", "f4", "z", "/", "?", "escape", "q",
] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

/** Typed into the search line; the host has no plain "any character" binding. */
export const SEARCH_KEYS = [..."abcdefghijklmnopqrstuvwxyz0123456789-_.:/", "space", "backspace", "return", "escape", "down", "up"] as const;

export function pressSearch(agents: readonly Agent[], view: AgentsView, key: string): AgentsResult {
  const typed = (search: string): AgentsResult => ({ view: { ...view, search, selected: null } });
  switch (key) {
    case "escape":
      return { view: { ...view, search: "", searching: false } };
    case "return":
      return { view: { ...view, searching: false } };
    case "backspace":
      return typed(view.search.slice(0, -1));
    case "space":
      return typed(`${view.search} `);
    case "down":
    case "up":
      return move(agents, view, key);
    default:
      return typed(view.search + key);
  }
}

function move(agents: readonly Agent[], view: AgentsView, key: string): AgentsResult {
  const by = step(key, 10);
  const shown = shownAgents(agents, view);
  const from = selectedAgent(shown, view);
  if (by === null || from === null) return { view };
  const index = moved(shown.indexOf(from), shown.length, by);
  const next = shown[index] ?? from;
  const older = index === shown.length - 1 && next.section === "Older" ? view.older + OLDER_ROWS : view.older;
  return { view: { ...view, selected: next.id, older } };
}

/** What the last drawing showed. */
export interface Drawn {
  hidden: number;
  seen: SeenRequest | null;
}

/** Only what the person has had time to read; before that the key shows more of it. */
function answer(agent: Agent, view: AgentsView, decision: "once" | "reject", now: number, { hidden, seen }: Drawn): AgentsResult {
  const [request] = agent.requests;
  if (request?.kind === "question") return { view, effect: { type: "notice", message: "It asks a question. Press enter to answer it." } };
  if (request === undefined) return { view, effect: { type: "notice", message: "Nothing here waits for an approval." } };
  if (seen === null) {
    const dock = cycleDock(view, hidden);
    if (dock !== "closed") return { view: { ...view, selected: agent.id, dock } };
    return { view, effect: { type: "open", id: request.sessionID, why: "The request does not fit here. Read and answer it in this chat." } };
  }
  if (seen.id !== request.id || now - seen.since < APPROVAL_ARM_MS) return { view };
  return { view, effect: { type: "reply", request, decision } };
}

function cycleDock(view: AgentsView, hidden: number): AgentsView["dock"] {
  if (view.dock === "closed") return "open";
  return view.dock === "open" && hidden > 0 ? "tall" : "closed";
}

export function pressAgents(agents: readonly Agent[], view: AgentsView, key: AgentKey, now: number, drawn: Drawn): AgentsResult {
  if (view.help) return { view: { ...view, help: false } };
  const agent = selectedAgent(shownAgents(agents, view), view);
  switch (key) {
    case "n":
      return { view, effect: { type: "new" } };
    case "z":
      return { view, effect: { type: "undo" } };
    case "/":
      return { view: { ...view, searching: true } };
    case "?":
      return { view: { ...view, help: true } };
    case "escape":
      return view.search === "" ? { view, effect: { type: "focus-chat" } } : { view: { ...view, search: "" } };
    case "q":
      return { view, effect: { type: "focus-chat" } };
    case "space":
      return { view: { ...view, dock: cycleDock(view, drawn.hidden) } };
    default:
      return agent === null ? { view } : pressAgent(agents, agent, view, key, now, drawn);
  }
}

/** Keys that act on the selected conversation. */
function pressAgent(agents: readonly Agent[], agent: Agent, view: AgentsView, key: AgentKey, now: number, drawn: Drawn): AgentsResult {
  const { id, title } = agent;
  switch (key) {
    case "return":
      return { view: { ...view, selected: id }, effect: { type: "open", id: agent.requests[0]?.kind === "question" ? agent.requests[0].sessionID : id } };
    case "1":
      return answer(agent, view, "once", now, drawn);
    case "2":
      return answer(agent, view, "reject", now, drawn);
    case "p":
      return { view: { ...view, selected: id }, effect: { type: "pin", id } };
    case "u":
      return agent.idle === null
        ? { view, effect: { type: "notice", message: "It has not answered yet." } }
        : { view: { ...view, selected: id }, effect: agent.unread ? { type: "read", id, idle: agent.idle } : { type: "unread", id } };
    case "s":
      return { view, effect: agent.working ? { type: "stop", ids: agent.running } : { type: "notice", message: "It is not working." } };
    case "f2":
      return { view, effect: { type: "rename", id, title } };
    case "f3":
      return { view, effect: { type: "archive", id, title } };
    case "f4":
      return { view, effect: { type: "delete", id, title } };
    default:
      return move(agents, view, key);
  }
}

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------

interface HostMessage {
  type: string;
  text?: unknown;
  description?: unknown;
  content?: unknown;
}

function partText(part: unknown): string | null {
  if (typeof part !== "object" || part === null) return null;
  const { type, text, name, state } = part as { type?: unknown; text?: unknown; name?: unknown; state?: { status?: unknown; input?: unknown } };
  if (type === "text" && typeof text === "string" && text.trim() !== "") return clean(text).trim();
  if (type !== "tool" || typeof name !== "string") return null;
  const input = typeof state?.input === "object" && state.input !== null ? Object.values(state.input).find((value) => typeof value === "string") : undefined;
  return oneLine(typeof input === "string" ? `${name} ${input}` : name);
}

/** The person's last prompt and what came of it: an answer, or the step it is on. */
export function digestOf(messages: readonly HostMessage[]): Digest {
  const from = messages.findLastIndex((message) => message.type === "user");
  const prompt = messages[from]?.text;
  const answers = messages.slice(from + 1).filter((message) => message.type === "assistant");
  const parts = answers.flatMap((message) => (Array.isArray(message.content) ? (message.content as unknown[]) : []));
  return {
    prompt: typeof prompt === "string" ? clean(prompt).trim() : null,
    latest: parts.map(partText).findLast((text) => text !== null) ?? null,
    steps: answers.length,
  };
}
