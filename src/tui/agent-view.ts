/**
 * Draws the Agent View and carries out its actions. It sits in the host's
 * session panel, beside the chat, or on a page of its own from the home screen.
 */
import { insert, setProp } from "@opentui/solid";
import type { HostElement } from "@opentui/solid";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import {
  AGENT_KEYS,
  digestOf,
  initialAgentsView,
  listAgents,
  noteRequest,
  pressAgents,
  pressSearch,
  renderAgents,
  SEARCH_KEYS,
  selectedAgent,
  shownAgents,
  UNDO_MS,
} from "./agents.js";
import type { Agent, AgentRequest, AgentsEffect, AgentsResult, AgentsView, AgentSession, AgentWorker, Digest } from "./agents.js";
import { Draw, messageOf } from "./context.js";
import type { HostContext, Location, PanelInput, UiRpcClient } from "./context.js";
import { clean } from "./model.js";
import type { Size } from "./model.js";

export const AGENTS_PANEL = "agents";
const MODE = "teamwork-agents";
/** The host shows a panel beside the chat from this many columns on. */
const SPLIT_COLUMNS = 108;
const POLL_MS = 2_000;
const SESSIONS = 200;

interface Marks {
  pinned: string[];
  unread: string[];
}

interface Snapshot {
  sessions: AgentSession[];
  running: ReadonlySet<string>;
  requests: AgentRequest[];
  workers: AgentWorker[];
}

export class AgentView {
  readonly #ctx: HostContext;
  readonly #rpc: UiRpcClient;
  readonly #draw: Draw;
  readonly #snapshot = createSignal<Snapshot | null>(null);
  readonly #view = createSignal<AgentsView>(initialAgentsView(null));
  readonly #digest = createSignal<{ id: string; digest: Digest } | null>(null);
  readonly #failure = createSignal<string | null>(null);
  readonly #now = createSignal(Date.now());
  /** Kept by the terminal, because the host has no pins and only marks conversations read. */
  readonly #marks: readonly [Marks, (mutation: (draft: Marks) => void) => Promise<void>];
  /** When each request was first listed, so a key pressed before it appeared does not answer it. */
  readonly #firstSeen = new Map<string, number>();
  #panel: PanelInput | null = null;
  #hidden = 0;
  #shown = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #loading = false;
  #warned = false;
  /** By project directory; a project that runs nothing keeps what it last said. */
  readonly #workers = new Map<string, AgentWorker[]>();
  #archived: { id: string; at: number } | null = null;

  constructor(ctx: HostContext, rpc: UiRpcClient) {
    this.#ctx = ctx;
    this.#rpc = rpc;
    this.#draw = new Draw(ctx);
    this.#marks = ctx.storage.store("agents", { initial: { pinned: [], unread: [] } });
  }

  start(): () => void {
    const { keymap, ui } = this.#ctx;
    const group = "Teamwork";
    const unregister = ui.router.register({ name: AGENTS_PANEL, render: () => this.#frame(() => true) });
    keymap.layer(() => ({
      mode: "global",
      commands: [{ id: "teamwork.agents", title: "Open Agent View", group, palette: true, slash: { name: "agentview" }, run: () => this.open() }],
    }));
    keymap.layer(() => ({
      mode: "base",
      priority: 100,
      commands: [
        { id: "teamwork.agents.list", title: "Show Agent View", group, bind: "alt+l,alt+[", run: () => this.#towardList() },
        { id: "teamwork.agents.chat", title: "Hide Agent View", group, bind: "alt+h,alt+]", enabled: () => this.#isOpen(), run: () => this.#towardChat() },
      ],
    }));
    keymap.layer(() => ({
      mode: MODE,
      priority: 1_000,
      commands: [
        { bind: "alt+l,alt+[", run: () => this.#towardList() },
        { bind: "alt+h,alt+]", run: () => this.#towardChat() },
      ],
    }));
    const searching = (): boolean => this.#view[0]().searching;
    keymap.layer(() => ({
      mode: MODE,
      priority: 1_000,
      enabled: () => !searching(),
      commands: AGENT_KEYS.map((key) => ({
        bind: key,
        run: () => this.#apply((agents, view) => pressAgents(agents, view, key, Date.now(), this.#hidden)),
      })),
    }));
    keymap.layer(() => ({
      mode: MODE,
      priority: 1_000,
      enabled: searching,
      commands: SEARCH_KEYS.map((key) => ({ bind: key, run: () => this.#apply((agents, view) => pressSearch(agents, view, key, Date.now())) })),
    }));
    return () => {
      clearTimeout(this.#timer);
      unregister();
    };
  }

  /** The panel contents, drawn while the host shows our panel. */
  render(panel: PanelInput): HostElement {
    this.#panel = panel;
    onCleanup(() => {
      if (this.#panel === panel) this.#panel = null;
    });
    return this.#frame(() => panel.focused);
  }

  open(): void {
    this.#view[1](initialAgentsView(this.#sessionID()));
    if (this.#sessionID() === null) {
      this.#ctx.ui.router.navigate({ type: "plugin", name: AGENTS_PANEL });
      return;
    }
    if (!this.#isOpen()) this.#ctx.ui.panel.open(AGENTS_PANEL, { presentation: "panel" });
    this.#ctx.keymap.dispatch("pane.focus.right");
  }

  // --- layout ------------------------------------------------------------

  #sessionID(): string | null {
    const route = untrack(() => this.#ctx.ui.router.current());
    return route.type === "session" && route.sessionID !== undefined ? route.sessionID : null;
  }

  #isOpen(): boolean {
    return this.#ctx.ui.panel.current()?.name === AGENTS_PANEL;
  }

  /** agy's four layouts in order: list, list beside chat, chat beside list, chat. */
  #towardList(): void {
    const panel = this.#panel;
    if (this.#sessionID() === null || !untrack(() => this.#isOpen()) || panel === null) {
      this.open();
      if (this.#ctx.renderer.width >= SPLIT_COLUMNS) this.#ctx.keymap.dispatch("pane.focus.left");
    } else if (!untrack(() => panel.focused)) this.#ctx.keymap.dispatch("pane.focus.right");
    else if (untrack(() => panel.presentation) === "panel") panel.toggleFullscreen();
  }

  #towardChat(): void {
    const panel = this.#panel;
    if (this.#sessionID() === null) this.#ctx.ui.router.navigate({ type: "home" });
    else if (panel === null) this.#ctx.ui.panel.close();
    else if (untrack(() => panel.presentation) === "fullscreen" && this.#ctx.renderer.width >= SPLIT_COLUMNS) panel.toggleFullscreen();
    else if (untrack(() => panel.focused && panel.presentation === "panel")) this.#ctx.keymap.dispatch("pane.focus.left");
    else this.#ctx.ui.panel.close();
  }

  #focusChat(): void {
    if (this.#sessionID() === null) this.#ctx.ui.router.navigate({ type: "home" });
    else if (this.#panel !== null && untrack(() => this.#panel?.presentation) === "panel") this.#ctx.keymap.dispatch("pane.focus.left");
    else this.#ctx.ui.panel.close();
  }

  /** The host closes the panel with its conversation, so bring it back beside the new one. */
  #openSession(sessionID: string): void {
    this.#ctx.ui.router.navigate({ type: "session", sessionID });
    if (this.#ctx.renderer.width < SPLIT_COLUMNS) return;
    setTimeout(() => {
      if (this.#sessionID() !== sessionID || !this.#ctx.ui.panel.open(AGENTS_PANEL, { presentation: "panel" })) return;
      this.#ctx.keymap.dispatch("pane.focus.left");
    }, 0);
  }

  // --- data --------------------------------------------------------------

  #agents(): Agent[] {
    const snapshot = this.#snapshot[0]();
    if (snapshot === null) return [];
    return listAgents(
      { ...snapshot, running: (sessionID) => snapshot.running.has(sessionID), pinned: this.#marks[0].pinned, marked: this.#marks[0].unread, open: this.#sessionID() },
      this.#now[0](),
    );
  }

  #poll(): void {
    clearTimeout(this.#timer);
    if (this.#shown === 0) return;
    if (this.#loading) return;
    this.#loading = true;
    this.#load()
      .then(() => this.#failure[1](null))
      .catch((error: unknown) => this.#failure[1](messageOf(error)))
      .finally(() => {
        this.#loading = false;
        this.#now[1](Date.now());
        this.#timer = setTimeout(() => this.#poll(), POLL_MS);
      });
  }

  async #load(): Promise<void> {
    const { client, data } = this.#ctx;
    const home = untrack(() => data.location.default());
    const open = this.#sessionID();
    if (open !== null) await this.#unmark(open);
    const [list, active] = await Promise.all([client.session.list({ limit: SESSIONS, order: "desc" }), client.session.active()]);
    const running = new Set(Object.keys(active));
    // Only a running conversation can wait for an answer.
    const directories = new Set([home.directory, ...list.data.filter((session) => running.has(session.id)).map((session) => session.location.directory)]);
    const [requests] = await Promise.all([
      Promise.all([...directories].map((directory) => this.#requestsIn({ directory }))),
      ...[...directories].map((directory) => this.#loadWorkers(directory, directory === home.directory)),
    ]);
    const workers = [...this.#workers.values()].flat();
    this.#snapshot[1]({ sessions: await this.#withOwners(list.data, running, workers), running, requests: requests.flat(), workers });
    this.#view[1](noteRequest(untrack(() => this.#agents()), untrack(this.#view[0]), Date.now()));
    await this.#loadDigest();
  }

  /**
   * Asking a project makes the host load it, so only those with running
   * conversations are asked, which are loaded anyway.
   */
  async #loadWorkers(directory: string, home: boolean): Promise<void> {
    try {
      this.#workers.set(directory, (await this.#rpc.workers({}, { location: { directory } })).workers);
    } catch (error) {
      // Other projects need not have this plugin.
      if (home && !this.#warned) this.#toast(`Swarm workers show as separate conversations: ${messageOf(error)}`);
      if (home) this.#warned = true;
    }
  }

  /** The list ends after the newest ones; add those that a running worker works for. */
  async #withOwners(sessions: readonly AgentSession[], running: ReadonlySet<string>, workers: readonly AgentWorker[]): Promise<AgentSession[]> {
    const all = new Map(sessions.map((session) => [session.id, session]));
    const ownerOf = (id: string): string | undefined => workers.find((worker) => worker.sessionID === id)?.owner ?? all.get(id)?.parentID;
    let missing = [...running].map(ownerOf);
    while (missing.some((id) => id !== undefined && !all.has(id))) {
      const wanted = [...new Set(missing)].filter((id) => id !== undefined && !all.has(id)) as string[];
      const found = await Promise.allSettled(wanted.map((sessionID) => this.#ctx.client.session.get({ sessionID })));
      const loaded = found.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      for (const session of loaded) all.set(session.id, session);
      missing = loaded.map((session) => ownerOf(session.id));
    }
    return [...all.values()];
  }

  async #requestsIn(location: Location): Promise<AgentRequest[]> {
    const [approvals, questions] = await Promise.all([this.#ctx.client.permission.request.list({ location }), this.#ctx.client.form.list({ location })]);
    const seen = (id: string): number => {
      const at = this.#firstSeen.get(id) ?? Date.now();
      this.#firstSeen.set(id, at);
      return at;
    };
    return [
      ...approvals.data.map((request) => ({
        id: request.id,
        sessionID: request.sessionID,
        kind: "approval" as const,
        summary: request.message ?? `${request.action} ${request.resources.join(" ")}`.trim(),
        at: seen(request.id),
      })),
      ...questions.data.flatMap((form) =>
        form.sessionID === undefined ? [] : [{ id: form.id, sessionID: form.sessionID, kind: "question" as const, summary: form.title, at: seen(form.id) }],
      ),
    ];
  }

  async #loadDigest(): Promise<void> {
    const view = untrack(this.#view[0]);
    const agent = untrack(() => selectedAgent(shownAgents(this.#agents(), view), view));
    if (view.dock === "closed" || agent === null) return;
    this.#digest[1]({ id: agent.id, digest: digestOf(await this.#ctx.client.session.context({ sessionID: agent.id })) });
  }

  // --- actions -----------------------------------------------------------

  #apply(change: (agents: Agent[], view: AgentsView) => AgentsResult): void {
    const before = untrack(this.#view[0]);
    this.#now[1](Date.now());
    const agents = untrack(() => this.#agents());
    const { view: changed, effect } = change(agents, before);
    const view = noteRequest(agents, changed, Date.now());
    this.#view[1](view);
    if (view.dock !== "closed" && (view.selected !== before.selected || view.dock !== before.dock)) {
      this.#loadDigest().catch((error: unknown) => this.#failure[1](messageOf(error)));
    }
    if (effect !== undefined) this.#perform(effect);
  }

  #toast(message: string, variant: "info" | "success" | "error" = "info"): void {
    this.#ctx.ui.toast.show({ message: clean(message), variant });
  }

  #run(work: () => Promise<unknown>): void {
    work()
      .catch((error: unknown) => this.#toast(messageOf(error), "error"))
      .finally(() => this.#poll());
  }

  #perform(effect: AgentsEffect): void {
    const { session } = this.#ctx.client;
    switch (effect.type) {
      case "open":
        this.#openSession(effect.id);
        return;
      case "focus-chat":
        this.#focusChat();
        return;
      case "notice":
        this.#toast(effect.message);
        return;
      case "reply":
        this.#run(async () => {
          const { request, decision } = effect;
          await this.#ctx.client.permission.reply({ sessionID: request.sessionID, requestID: request.id, decision });
          this.#toast(`${decision === "once" ? "Allowed" : "Denied"}: ${request.summary}`, "success");
        });
        return;
      case "new":
        this.#run(async () => this.#openSession((await session.create({ location: this.#ctx.data.location.default() })).id));
        return;
      case "pin":
        this.#run(() =>
          this.#marks[1]((draft) => {
            draft.pinned = draft.pinned.includes(effect.id) ? draft.pinned.filter((id) => id !== effect.id) : [...draft.pinned, effect.id];
          }),
        );
        return;
      case "read":
        this.#run(async () => {
          await this.#unmark(effect.id);
          await session.view({ sessionID: effect.id, idle: effect.idle });
        });
        return;
      case "unread":
        this.#run(() => this.#marks[1]((draft) => {
          draft.unread.push(effect.id);
        }));
        return;
      case "stop":
        this.#run(() => Promise.all(effect.ids.map((sessionID) => session.interrupt({ sessionID }))));
        return;
      case "undo":
        this.#undo();
        return;
      default:
        this.#change(effect);
    }
  }

  async #unmark(sessionID: string): Promise<void> {
    if (!untrack(() => this.#marks[0].unread.includes(sessionID))) return;
    await this.#marks[1]((draft) => {
      draft.unread = draft.unread.filter((id) => id !== sessionID);
    });
  }

  #change(effect: Extract<AgentsEffect, { title: string }>): void {
    const { session } = this.#ctx.client;
    const { dialog } = this.#ctx.ui;
    this.#run(async () => {
      if (effect.type === "archive") {
        await session.update({ sessionID: effect.id, archived: true });
        this.#archived = { id: effect.id, at: Date.now() };
        this.#toast(`Archived "${effect.title}". Press z to undo.`, "success");
      } else if (effect.type === "rename") {
        const title = await dialog.prompt({ title: "Rename conversation", value: effect.title });
        if (title !== undefined && title.trim() !== "") await session.update({ sessionID: effect.id, title: title.trim() });
      } else {
        const sure = await dialog.confirm({
          title: "Delete conversation?",
          message: `"${effect.title}" and its history are gone for good.`,
          label: { confirm: "Delete", cancel: "Keep" },
        });
        if (sure !== true) return;
        if (this.#sessionID() === effect.id) this.#ctx.ui.router.navigate({ type: "home" });
        await session.remove({ sessionID: effect.id });
      }
    });
  }

  #undo(): void {
    const archived = this.#archived;
    if (archived === null || Date.now() - archived.at > UNDO_MS) {
      this.#toast("Nothing to undo.");
      return;
    }
    this.#run(async () => {
      await this.#ctx.client.session.update({ sessionID: archived.id, archived: false });
      if (this.#archived === archived) this.#archived = null;
    });
  }

  // --- drawing -----------------------------------------------------------

  #frame(focused: () => boolean): HostElement {
    this.#shown += 1;
    this.#poll();
    onCleanup(() => {
      this.#shown -= 1;
    });
    createEffect(() => {
      if (focused()) onCleanup(this.#ctx.keymap.mode.push(MODE));
    });
    const [size, setSize] = createSignal<Size>({ width: 40, height: 20 });
    const root = this.#draw.box({ flexGrow: 1, width: "100%", height: "100%", flexDirection: "column", paddingLeft: 1, paddingRight: 1, overflow: "hidden" });
    setProp(root, "onSizeChange", () => {
      const before = untrack(size);
      if (root.width !== before.width || root.height !== before.height) setSize({ width: root.width, height: root.height });
    });
    setProp(root, "onMouseScroll", (event: { scroll?: { direction?: string } }) => {
      const key = event.scroll?.direction === "up" ? "k" : "j";
      this.#apply((agents, view) => pressAgents(agents, view, key, Date.now(), this.#hidden));
    });
    insert(root, () => {
      const failure = this.#failure[0]();
      if (this.#snapshot[0]() === null) return this.#draw.line({ segs: [{ text: failure ?? "Loading conversations…", tone: "muted" }] });
      const agents = this.#agents();
      const view = this.#view[0]();
      const loaded = this.#digest[0]();
      const current = selectedAgent(shownAgents(agents, view), view);
      const inner = { width: Math.max(10, size().width - 2), height: size().height };
      const screen = renderAgents(agents, view, inner, focused(), loaded?.id === current?.id ? (loaded?.digest ?? null) : null, this.#now[0](), failure);
      this.#hidden = screen.hidden;
      return screen.lines.map((line) => {
        const row = this.#draw.line(line);
        const { hit } = line;
        if (hit !== undefined) setProp(row, "onMouseDown", () => this.#click(hit));
        return row;
      });
    });
    return root;
  }

  /** First click selects, a click on the selected row opens it. */
  #click(id: string): void {
    this.#apply((agents, view) =>
      view.selected === id ? pressAgents(agents, view, "return", Date.now(), this.#hidden) : { view: { ...view, selected: id, since: Date.now() } },
    );
  }
}
