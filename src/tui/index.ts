/**
 * OpenCode terminal plugin: the live board, status row, worker manager and
 * artifact review for `/swarm` and `/teamwork`. All state and layout come from
 * `model.ts`; this file only talks to the host.
 */
import { insert, setProp } from "@opentui/solid";
import type { HostElement } from "@opentui/solid";
import { createSignal, onCleanup, untrack } from "solid-js";
import { UI_RPC } from "../plugin/ui-contract.js";
import type { UiActionInput, UiArtifactText, UiRun } from "../plugin/ui-contract.js";
import { AGENTS_PANEL, AgentView } from "./agent-view.js";
import { Draw, messageOf } from "./context.js";
import type { Command, HostContext, Location, PanelInput, PermissionRequest, UiRpcClient } from "./context.js";
import {
  clean,
  click,
  directMessage,
  initialView,
  KEYS,
  press,
  ReadableRequests,
  render,
  selectedArtifact,
  statusRow,
  toLive,
} from "./model.js";
import type { Effect, Line, Live, Pane, PaneId, Pending, Result, Screen, ScreenName, Size, View } from "./model.js";

const PANEL = "teamwork";
const MODE = "teamwork";
const POLL_ACTIVE_MS = 1_000;
const POLL_IDLE_MS = 3_000;

/** What the plugin currently knows about the open conversation. */
interface Tracked {
  sessionID: string;
  version: string;
  location: Location;
  run: UiRun | null;
}

class Teamwork {
  readonly #ctx: HostContext;
  readonly #draw: Draw;
  readonly #rpc: UiRpcClient;
  readonly #agents: AgentView;
  readonly #tracked = createSignal<Tracked | null>(null);
  readonly #requests = createSignal<PermissionRequest[]>([]);
  readonly #view = createSignal<View>(initialView("board"));
  readonly #size = createSignal<Size>({ width: 100, height: 30 });
  readonly #now = createSignal(Date.now());
  readonly #document = createSignal<(UiArtifactText & { key: string }) | null>(null);
  /** Post count at which the status row was dismissed, per run. */
  readonly #dismissed = createSignal<ReadonlyMap<string, number>>(new Map());
  readonly #seen = new Map<string, string>();
  readonly #readable = new ReadableRequests();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #polling = false;
  #pollAgain = false;
  #disposed = false;
  /** Why the newest refresh failed; shown where data is missing. */
  readonly #failure = createSignal<string | null>(null);

  constructor(ctx: HostContext) {
    this.#ctx = ctx;
    this.#draw = new Draw(ctx);
    this.#rpc = ctx.client.rpc(UI_RPC);
    this.#agents = new AgentView(ctx, this.#rpc);
  }

  start(): () => void {
    this.#registerSlots();
    this.#registerCommands();
    const stopAgents = this.#agents.start();
    const stops = ["permission.asked", "permission.replied"].map((type) => this.#ctx.data.on(type, () => this.#poll()));
    this.#poll();
    return () => {
      this.#disposed = true;
      clearTimeout(this.#timer);
      stopAgents();
      for (const stop of stops) stop();
    };
  }

  // --- state -------------------------------------------------------------

  #sessionID(): string | null {
    const route = this.#ctx.ui.router.current();
    return route.type === "session" && route.sessionID !== undefined ? route.sessionID : null;
  }

  #live(): Live | null {
    const tracked = this.#tracked[0]();
    if (tracked?.run == null || tracked.sessionID !== this.#sessionID()) return null;
    const members = tracked.run.members.flatMap((member) => (member.sessionID === null ? [] : [member.sessionID]));
    const pending: Array<Omit<Pending, "member">> = [
      ...this.#requests[0]().map((request) => ({
        id: request.id,
        sessionID: request.sessionID,
        kind: "approval" as const,
        summary: request.message ?? `${request.action} ${request.resources.join(" ")}`.trim(),
      })),
      ...members.flatMap((sessionID) =>
        (this.#ctx.data.session.form.list(sessionID) ?? []).map((form) => ({
          id: form.id,
          sessionID,
          kind: "question" as const,
          summary: form.title,
        })),
      ),
    ];
    return toLive(tracked.run, (sessionID) => this.#ctx.data.session.status(sessionID), pending);
  }

  /** Requests raised elsewhere; the open conversation shows its own natively. */
  #elsewhere(live: Live): Live {
    return { ...live, pending: live.pending.filter((entry) => entry.sessionID !== this.#sessionID()) };
  }

  #poll(): void {
    if (this.#disposed) return;
    if (this.#polling) {
      this.#pollAgain = true;
      return;
    }
    this.#polling = true;
    clearTimeout(this.#timer);
    this.#refresh()
      .then(() => {
        this.#failure[1](null);
      })
      .catch((error: unknown) => {
        // The server half registers a moment after the terminal starts, and a
        // remote server may drop out; keep the last snapshot and keep trying.
        this.#failure[1](messageOf(error));
      })
      .finally(() => {
        this.#polling = false;
        if (this.#pollAgain) {
          this.#pollAgain = false;
          this.#poll();
          return;
        }
        const active = untrack(this.#tracked[0])?.run != null;
        this.#timer = setTimeout(() => this.#poll(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
      });
  }

  async #refresh(): Promise<void> {
    const sessionID = untrack(() => this.#sessionID());
    this.#now[1](Date.now());
    if (sessionID === null) return;
    const previous = untrack(this.#tracked[0]);
    const known = previous?.sessionID === sessionID ? previous : null;
    const home = this.#ctx.data.location.default();
    const own = untrack(() => this.#ctx.data.session.get(sessionID))?.location ?? home;
    // A /teamwork specialist runs in the run's workspace; its run is also known at home.
    const unknown = own.directory === home.directory ? [own] : [own, home];
    const locations = known?.run == null ? unknown : [known.location];
    let failure: unknown;
    for (const location of locations) {
      try {
        const input = known === null ? { sessionID } : { sessionID, version: known.version };
        const snapshot = await this.#rpc.snapshot(input, { location });
        if (!snapshot.unchanged) this.#tracked[1]({ sessionID, version: snapshot.version, location, run: snapshot.run });
        failure = undefined;
        if (untrack(this.#tracked[0])?.run != null) break;
      } catch (error) {
        failure = error;
      }
    }
    if (failure !== undefined) throw failure;
    await this.#refreshRequests();
    await this.#refreshDocument();
  }

  async #refreshRequests(): Promise<void> {
    const tracked = untrack(this.#tracked[0]);
    if (tracked?.run == null) {
      if (untrack(this.#requests[0]).length > 0) this.#requests[1]([]);
      return;
    }
    const members = new Set(tracked.run.members.map((member) => member.sessionID));
    const directories = new Set([tracked.location.directory]);
    if (tracked.run.teamwork !== null) directories.add(tracked.run.teamwork.workspace);
    for (const sessionID of members) {
      const directory = sessionID === null ? undefined : untrack(() => this.#ctx.data.session.get(sessionID))?.location?.directory;
      if (directory !== undefined) directories.add(directory);
    }
    // The workspace does not exist until a specialist starts, so one location may fail alone.
    const lists = await Promise.allSettled(
      [...directories].map((directory) => this.#ctx.client.permission.request.list({ location: { directory } })),
    );
    const answered = lists.flatMap((list) => (list.status === "fulfilled" ? [list.value] : []));
    if (answered.length === 0) throw new Error("could not read permission requests");
    const requests = answered.flatMap((list) => list.data).filter((request) => members.has(request.sessionID));
    const unique = [...new Map(requests.map((request) => [request.id, request])).values()];
    const before = untrack(this.#requests[0]);
    if (unique.map((request) => request.id).join() !== before.map((request) => request.id).join()) this.#requests[1](unique);
  }

  async #refreshDocument(): Promise<void> {
    const tracked = untrack(this.#tracked[0]);
    const view = untrack(this.#view[0]);
    if (tracked?.run == null || view.screen !== "artifacts" || !this.#panelOpen()) return;
    const artifact = selectedArtifact(tracked.run, view);
    if (artifact === null) return;
    const key = `${tracked.run.runId}/${artifact.id}@${artifact.updatedAt}`;
    if (untrack(this.#document[0])?.key === key) return;
    const loaded = await this.#rpc.artifact({ sessionID: tracked.sessionID, id: artifact.id }, { location: tracked.location });
    this.#document[1]({ key, ...loaded });
  }

  #shownDocument(live: Live, view: View): UiArtifactText | null {
    const artifact = selectedArtifact(live.run, view);
    const loaded = this.#document[0]();
    if (artifact === null || loaded === null) return null;
    return loaded.key.startsWith(`${live.run.runId}/${artifact.id}@`) ? loaded : null;
  }

  #documentText(live: Live, view: View): string | null {
    return this.#shownDocument(live, view)?.text ?? null;
  }

  // --- actions -----------------------------------------------------------

  #toast(message: string, variant: "info" | "success" | "warning" | "error" = "info"): void {
    this.#ctx.ui.toast.show({ message: clean(message), variant });
  }

  #run(work: () => Promise<void>): void {
    work()
      .catch((error: unknown) => this.#toast(messageOf(error), "error"))
      .finally(() => this.#poll());
  }

  async #act(input: UiActionInput, location?: Location): Promise<boolean> {
    const target = location ?? untrack(this.#tracked[0])?.location ?? this.#ctx.data.location.default();
    const result = await this.#rpc.act(input, { location: target });
    if (input.action !== "start" || input.text === "leave" || !result.ok) this.#toast(result.message, result.ok ? "success" : "error");
    return result.ok;
  }

  #startRun(text: string): void {
    this.#run(async () => {
      let sessionID = this.#sessionID();
      let location = this.#ctx.data.location.default();
      if (sessionID === null) {
        sessionID = (await this.#ctx.client.session.create({ location })).id;
        this.#ctx.ui.router.navigate({ type: "session", sessionID });
      } else {
        location = this.#ctx.data.session.get(sessionID)?.location ?? location;
      }
      await this.#act({ action: "start", sessionID, text }, location);
    });
  }

  /** Approves only what the person could read here; otherwise its own conversation shows all of it. */
  #approve(pending: Pending): void {
    const state = this.#readable.state(pending.id, Date.now());
    if (state === "just shown") return;
    if (state === "readable") {
      this.#reply(pending, "once");
      return;
    }
    this.#toast(`Read what @${pending.member} asks first: it does not fit on the previous screen.`);
    this.#perform({ type: "open-session", sessionID: pending.sessionID });
  }

  #reply(entry: Pending, decision: "once" | "reject", message?: string): void {
    this.#run(async () => {
      await this.#ctx.client.permission.reply({
        sessionID: entry.sessionID,
        requestID: entry.id,
        decision,
        ...(message === undefined ? {} : { message }),
      });
      this.#toast(`${decision === "once" ? "Approved" : "Denied"} @${entry.member}: ${entry.summary}`, decision === "once" ? "success" : "warning");
    });
  }

  #panelOpen(): boolean {
    return untrack(() => this.#ctx.ui.panel.current())?.name === PANEL;
  }

  #open(screen: ScreenName): void {
    const live = untrack(() => this.#live());
    if (live === null) {
      this.#toast("No swarm in this conversation. Start one with /swarm <task>.");
      return;
    }
    if (screen === "artifacts" && live.run.artifacts.length === 0) {
      this.#toast("This run has no artifacts yet.");
      return;
    }
    this.#view[1](initialView(screen, this.#seen.get(live.run.runId) ?? null));
    if (!this.#panelOpen() && !this.#ctx.ui.panel.open(PANEL, { presentation: "fullscreen" })) {
      this.#toast("Open the conversation first.", "warning");
      return;
    }
    this.#poll();
  }

  #close(): void {
    this.#ctx.ui.panel.close();
  }

  #rememberSeen(): void {
    const run = untrack(this.#tracked[0])?.run;
    const newest = run?.posts.at(-1);
    if (run != null && newest !== undefined) this.#seen.set(run.runId, newest.id);
  }

  #apply(result: Result): void {
    this.#view[1](result.view);
    if (result.view.screen === "artifacts") this.#poll();
    if (result.effect !== undefined) this.#perform(result.effect);
  }

  #perform(effect: Effect): void {
    const sessionID = untrack(() => this.#sessionID());
    if (sessionID === null) return;
    switch (effect.type) {
      case "close":
        this.#close();
        return;
      case "notice":
        this.#toast(effect.message);
        return;
      case "open-session":
        this.#close();
        this.#ctx.ui.router.navigate({ type: "session", sessionID: effect.sessionID });
        return;
      case "approve":
        this.#approve(effect.pending);
        return;
      case "deny":
        this.#run(async () => {
          const reason = await this.#ctx.ui.dialog.prompt({
            title: `Deny @${effect.pending.member}`,
            description: effect.pending.summary,
            placeholder: "What should it do instead? (optional)",
          });
          if (reason === undefined) return;
          this.#reply(effect.pending, "reject", reason.trim() === "" ? undefined : reason.trim());
        });
        return;
      case "message":
        this.#run(async () => {
          const text = await this.#ctx.ui.dialog.prompt({
            title: `Message @${effect.member}`,
            description: "Goes to this member only, not to the board.",
          });
          if (text === undefined || text.trim() === "") return;
          await this.#act({ action: "message", sessionID, member: effect.member, text: text.trim() });
        });
        return;
      case "kill":
        this.#run(async () => {
          const sure = await this.#ctx.ui.dialog.confirm({
            title: `Remove @${effect.member}?`,
            message: effect.joined
              ? "This conversation joined the swarm from outside. It leaves the swarm and is kept."
              : "This stops the worker and deletes its conversation and workspace. A workspace with unlanded work is kept.",
            label: { confirm: "Remove", cancel: "Keep" },
          });
          if (sure === true) await this.#act({ action: "kill", sessionID, member: effect.member });
        });
        return;
      case "approve-request": {
        const live = untrack(() => this.#live());
        const read = live === null ? null : untrack(() => this.#shownDocument(live, this.#view[0]()));
        if (read === null) {
          this.#toast("The request is still loading. Read it, then approve it.");
          return;
        }
        this.#run(async () => {
          if (await this.#act({ action: "approve", sessionID, revision: read.revision })) this.#close();
        });
        return;
      }
      case "revise-request":
        this.#run(async () => {
          const text = await this.#ctx.ui.dialog.prompt({ title: "Request changes", placeholder: "What should change?" });
          if (text === undefined || text.trim() === "") return;
          if (await this.#act({ action: "revise", sessionID, text: text.trim() })) this.#close();
        });
        return;
    }
  }

  // --- commands ----------------------------------------------------------

  #registerCommands(): void {
    const { keymap, renderer } = this.#ctx;
    const live = (): Live | null => this.#live();
    const statusShown = (): boolean => {
      const current = live();
      return current !== null && this.#statusVisible(current);
    };
    const slash = (input?: string): void => {
      const text = (input ?? "").trim();
      if (text === "board" || (text === "" && untrack(live) !== null)) this.#open("board");
      else if (text === "") this.#toast("Usage: /swarm <task>, or /swarm join to help another conversation's swarm");
      else this.#startRun(text);
    };
    const group = "Teamwork";
    // Global, because the prompt leaves the base mode while it completes a slash name.
    keymap.layer(() => ({
      mode: "global",
      commands: [
        // The server half lists /swarm and /teamwork; the alias sends "/swarm ..." here first.
        { id: "teamwork.swarm", title: "Open the live swarm board", group, slash: { name: "swarm board", aliases: ["swarm"], arguments: true }, run: slash },
        {
          id: "teamwork.workers",
          title: "Manage swarm workers",
          group,
          palette: true,
          slash: { name: "workers", aliases: ["subagents"] },
          run: () => this.#open("workers"),
        },
        {
          id: "teamwork.artifacts",
          title: "Review swarm artifacts",
          group,
          palette: true,
          slash: { name: "artifact", aliases: ["artifacts"] },
          run: () => this.#open("artifacts"),
        },
        { id: "teamwork.detach", title: "Exit and leave workers running", group, slash: { name: "detach" }, run: () => this.#detach() },
      ],
    }));
    keymap.layer(() => ({
      mode: "base",
      priority: 100,
      commands: [
        { id: "teamwork.board", title: "Open swarm board", group, bind: "alt+s", palette: true, run: () => this.#open("board") },
        {
          id: "teamwork.review",
          title: "Review swarm artifacts",
          group,
          bind: "ctrl+r",
          enabled: () => (live()?.run.artifacts.length ?? 0) > 0,
          run: () => this.#open("artifacts"),
        },
        { id: "teamwork.dismiss", title: "Dismiss swarm status", group, bind: "alt+x", enabled: statusShown, run: () => this.#dismiss() },
        { id: "teamwork.next", title: "Go to the worker waiting for you", group, bind: "alt+j", palette: true, run: () => this.#openNext() },
        {
          id: "teamwork.approve",
          title: "Approve the shown worker request",
          group,
          bind: "ctrl+k",
          enabled: () => this.#firstPending()?.kind === "approval" && statusShown(),
          run: () => this.#approveFirst(),
        },
      ],
    }));
    // `@worker …` in the prompt goes to that worker, not to this conversation.
    keymap.layer(() => ({
      mode: "base",
      priority: 1_000,
      enabled: () => live() !== null,
      commands: [
        {
          bind: "return",
          run: () => {
            const input = renderer.currentFocusedRenderable;
            const current = untrack(live);
            const sessionID = untrack(() => this.#sessionID());
            if (current === null || sessionID === null || typeof input?.plainText !== "string" || input.setText === undefined) return false;
            const direct = directMessage(current.run, input.plainText);
            if (direct === null) return false;
            const typed = input.plainText;
            input.setText("");
            this.#run(async () => {
              let sent = false;
              try {
                sent = await this.#act({ action: "message", sessionID, ...direct });
              } finally {
                if (!sent && input.plainText === "") input.setText?.(typed);
              }
            });
          },
        },
      ],
    }));
    keymap.layer(() => ({
      mode: MODE,
      priority: 1_000,
      commands: [
        ...KEYS.map((key): Command => ({ bind: key, run: () => this.#key(key) })),
        { bind: "alt+s", run: () => this.#close() },
        { bind: "alt+j", run: () => this.#openNext() },
        { bind: "ctrl+k", run: () => this.#approveFirst() },
      ],
    }));
  }

  /** The first request raised by another conversation than the open one. */
  #firstPending(): Pending | undefined {
    const live = this.#live();
    return live === null ? undefined : this.#elsewhere(live).pending[0];
  }

  #openNext(): void {
    const next = untrack(() => this.#firstPending());
    if (next === undefined) this.#toast("No worker is waiting for you.");
    else this.#perform({ type: "open-session", sessionID: next.sessionID });
  }

  #approveFirst(): void {
    const next = untrack(() => this.#firstPending());
    if (next?.kind === "approval") this.#approve(next);
  }

  #key(key: (typeof KEYS)[number]): void {
    const live = untrack(() => this.#live());
    if (live === null) {
      if (key === "escape" || key === "q") this.#close();
      return;
    }
    const view = untrack(this.#view[0]);
    this.#apply(press(live, view, key, untrack(this.#size[0]), untrack(() => this.#documentText(live, view))));
  }

  #click(pane: PaneId, hit: string | undefined): void {
    const live = untrack(() => this.#live());
    if (live !== null) this.#apply(click(live, untrack(this.#view[0]), pane, hit, untrack(this.#size[0])));
  }

  #dismiss(): void {
    const run = untrack(this.#tracked[0])?.run;
    if (run != null) this.#dismissed[1](new Map(untrack(this.#dismissed[0])).set(run.runId, run.postCount));
  }

  #detach(): void {
    if (process.argv.includes("--standalone")) {
      this.#toast("Can't detach: this terminal owns its server (--standalone), so workers would stop.", "warning");
      return;
    }
    this.#ctx.keymap.dispatch("app.exit");
  }

  // --- rendering ---------------------------------------------------------

  /** Requests always show; otherwise a dismissed row returns with the next post. */
  #statusVisible(live: Live): boolean {
    const dismissedAt = this.#dismissed[0]().get(live.run.runId);
    return dismissedAt === undefined || live.run.postCount > dismissedAt || this.#elsewhere(live).pending.length > 0;
  }

  #registerSlots(): void {
    this.#ctx.ui.slot({
      append: "session.composer.top",
      render: () => {
        const root = this.#draw.box({ width: "100%", flexShrink: 0, paddingLeft: 2, paddingRight: 2 });
        const [width, setWidth] = createSignal(80);
        setProp(root, "onSizeChange", () => {
          if (root.width !== untrack(width)) setWidth(root.width);
        });
        insert(root, () => {
          const live = this.#live();
          if (live === null || !this.#statusVisible(live)) {
            this.#readable.gone("status");
            return null;
          }
          const elsewhere = this.#elsewhere(live);
          const line = statusRow(elsewhere, Math.max(20, width() - 4), this.#now[0]());
          this.#readable.drew("status", [line], elsewhere.pending, Date.now());
          const row = this.#draw.line(line);
          setProp(row, "onMouseDown", () => this.#open("board"));
          return row;
        });
        return root;
      },
    });
    this.#ctx.ui.slot({
      append: "session.panel",
      render: (input: PanelInput) => {
        const outer = this.#draw.box({ flexGrow: 1, width: "100%" });
        insert(outer, () => {
          if (input.name === PANEL) return this.#panel();
          return input.name === AGENTS_PANEL ? this.#agents.render(input) : null;
        });
        return outer;
      },
    });
  }

  #panel(): HostElement {
    // Own input mode: dialogs push theirs on top, so typing there is safe.
    const release = this.#ctx.keymap.mode.push(MODE);
    onCleanup(() => {
      release();
      this.#rememberSeen();
      this.#readable.gone("panel");
    });
    const root = this.#draw.box({ flexGrow: 1, width: "100%", height: "100%", flexDirection: "column", backgroundColor: this.#ctx.theme.background.base });
    setProp(root, "onSizeChange", () => {
      const size = untrack(this.#size[0]);
      if (root.width !== size.width || root.height !== size.height) this.#size[1]({ width: root.width, height: root.height });
    });
    insert(root, () => {
      const live = this.#live();
      if (live === null) return this.#draw.line({ segs: [{ text: "No swarm in this conversation.", tone: "muted" }] });
      const view = this.#view[0]();
      const screen = render(live, view, this.#size[0](), this.#now[0](), this.#documentText(live, view) ?? this.#failure[0]());
      this.#readable.drew("panel", [...screen.panes.flatMap((pane) => pane.lines), ...screen.footer], live.pending, Date.now());
      return this.#screen(screen);
    });
    return root;
  }

  #screen(screen: Screen): HostElement[] {
    const bar = (lines: Line[]): HostElement => {
      const box = this.#draw.box({ flexDirection: "column", flexShrink: 0, height: lines.length, paddingLeft: 1, paddingRight: 1 });
      insert(box, lines.map((line) => this.#draw.line(line)));
      return box;
    };
    const body = this.#draw.box({ flexDirection: "row", flexGrow: 1 });
    insert(body, screen.panes.map((pane) => this.#pane(pane)));
    return [bar(screen.header), body, bar(screen.footer)];
  }

  #pane(pane: Pane): HostElement {
    const { theme } = this.#ctx;
    const box = this.#draw.box({
      flexDirection: "column",
      width: pane.width,
      height: "100%",
      flexShrink: 0,
      overflow: "hidden",
      border: true,
      borderStyle: "rounded",
      borderColor: pane.focused ? this.#draw.color("accent") : theme.border.base,
      title: ` ${pane.title} `,
      paddingLeft: 1,
      paddingRight: 1,
    });
    setProp(box, "onMouseDown", () => this.#click(pane.id, undefined));
    setProp(box, "onMouseScroll", (event: { scroll?: { direction?: string } }) => {
      if (untrack(this.#view[0]).screen === "board" && untrack(this.#view[0]).pane !== pane.id) this.#click(pane.id, undefined);
      if (event.scroll?.direction === "up") this.#key("k");
      if (event.scroll?.direction === "down") this.#key("j");
    });
    insert(
      box,
      pane.lines.map((line) => {
        const row = this.#draw.line(line);
        const { hit } = line;
        if (hit !== undefined) {
          setProp(row, "onMouseDown", (event: { stopPropagation?: () => void }) => {
            event.stopPropagation?.();
            this.#click(pane.id, hit);
          });
        }
        return row;
      }),
    );
    return box;
  }
}

export default {
  id: "opencode-teamwork",
  setup(context: unknown): () => void {
    return new Teamwork(context as HostContext).start();
  },
};
