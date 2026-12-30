/**
 * The parts of the OpenCode v2 terminal plugin context this package uses, and
 * the few elements it draws with. Checked against `@opencode/plugin` 2.6.7.
 */
import { createElement, insert, setProp } from "@opentui/solid";
import type { Child, HostElement } from "@opentui/solid";
import type { UI_RPC, UiActionInput, UiActionResult, UiArtifactText, UiSnapshot, UiSnapshotInput, UiWorker } from "../plugin/ui-contract.js";
import type { AgentSession } from "./agents.js";
import { clean } from "./model.js";
import type { Line, Tone } from "./model.js";

export type Color = object;
export interface Location {
  directory: string;
}
export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
}
export interface UiRpcClient {
  snapshot(input: UiSnapshotInput, options: { location?: Location }): Promise<UiSnapshot>;
  workers(input: Record<string, never>, options: { location?: Location }): Promise<{ workers: UiWorker[] }>;
  artifact(input: { sessionID: string; id: string }, options: { location?: Location }): Promise<UiArtifactText>;
  act(input: UiActionInput, options: { location?: Location }): Promise<UiActionResult>;
}
export interface Command {
  id?: string;
  title?: string;
  group?: string;
  enabled?: () => boolean;
  bind?: string | false;
  palette?: true;
  slash?: { name: string; aliases?: string[]; arguments?: true };
  run: (input?: string) => false | void;
}
export type PanelPresentation = "panel" | "fullscreen";
/** What the host tells the contents of its session panel. */
export interface PanelInput {
  readonly name: string;
  readonly presentation: PanelPresentation;
  readonly focused: boolean;
  readonly toggleFullscreen: () => void;
}
export interface HostContext {
  client: {
    rpc(definition: typeof UI_RPC): UiRpcClient;
    session: {
      create(input: { location: Location }): Promise<{ id: string }>;
      list(input: { limit: number; order: "desc" }): Promise<{ data: AgentSession[] }>;
      get(input: { sessionID: string }): Promise<AgentSession>;
      active(): Promise<Record<string, unknown>>;
      context(input: { sessionID: string }): Promise<Array<{ type: string }>>;
      update(input: { sessionID: string; title?: string; archived?: boolean }): Promise<void>;
      view(input: { sessionID: string; idle: number }): Promise<void>;
      interrupt(input: { sessionID: string }): Promise<unknown>;
      remove(input: { sessionID: string }): Promise<void>;
    };
    form: { list(input: { location: Location }): Promise<{ data: Array<{ id: string; sessionID?: string; title: string }> }> };
    permission: {
      request: { list(input: { location: Location }): Promise<{ data: PermissionRequest[] }> };
      reply(input: { sessionID: string; requestID: string; decision: "once" | "reject"; message?: string }): Promise<unknown>;
    };
  };
  data: {
    on(type: string, handler: () => void): () => void;
    session: {
      get(sessionID: string): { location?: Location } | undefined;
      status(sessionID: string): "idle" | "running";
      form: { list(sessionID: string): Array<{ id: string; title: string }> | undefined };
    };
    location: { default(): Location };
  };
  storage: {
    store<Value extends object>(key: string, options: { initial: Value }): readonly [Value, (mutation: (draft: Value) => void) => Promise<void>];
  };
  theme: {
    hue: { accent: Record<string, Color> };
    text: { base: Color; muted: Color; faint: Color; feedback: Record<"success" | "warning" | "error", { base: Color }> };
    background: { base: Color; raised: { high: Color; max: Color } };
    border: { base: Color };
  };
  themeMode: "dark" | "light";
  renderer: { readonly width: number; readonly currentFocusedRenderable?: { plainText?: unknown; setText?: (text: string) => void } | null };
  keymap: {
    layer(factory: () => { mode?: string; priority?: number; enabled?: () => boolean; commands: Command[] }): void;
    dispatch(id: string): void;
    mode: { push(mode: string): () => void };
  };
  ui: {
    slot(claim: { append: string; render: (input: never) => Child }): () => void;
    panel: {
      open(name: string, options: { presentation: PanelPresentation }): boolean;
      close(): void;
      current(): { name: string; sessionID: string } | undefined;
    };
    router: {
      current(): { type: string; sessionID?: string };
      navigate(to: { type: "home" } | { type: "session"; sessionID: string } | { type: "plugin"; name: string }): void;
      register(page: { name: string; render: () => Child }): () => void;
    };
    toast: { show(options: { message: string; variant: "info" | "success" | "warning" | "error" }): void };
    dialog: {
      confirm(options: { title: string; message: string; label?: { confirm?: string; cancel?: string } }): Promise<boolean | undefined>;
      prompt(options: { title: string; description?: string; placeholder?: string; value?: string }): Promise<string | undefined>;
    };
  };
}

export class Draw {
  readonly #ctx: HostContext;

  constructor(ctx: HostContext) {
    this.#ctx = ctx;
  }

  box(props: Record<string, unknown>): HostElement {
    const box = createElement("box");
    for (const [name, value] of Object.entries(props)) setProp(box, name, value);
    return box;
  }

  line(line: Line): HostElement {
    const { theme } = this.#ctx;
    const row = this.box({
      height: 1,
      width: "100%",
      flexShrink: 0,
      ...(line.selected === undefined ? {} : { backgroundColor: line.selected === "strong" ? theme.background.raised.max : theme.background.raised.high }),
    });
    const text = createElement("text");
    setProp(text, "wrapMode", "none");
    setProp(text, "fg", theme.text.base);
    insert(
      text,
      line.segs.map((seg) => {
        const span = createElement("span");
        setProp(span, "style", { fg: this.color(seg.tone ?? "base"), ...(seg.bold === true ? { bold: true } : {}) });
        insert(span, clean(seg.text));
        return span;
      }),
    );
    insert(row, text);
    return row;
  }

  color(tone: Tone): Color {
    const { theme, themeMode } = this.#ctx;
    switch (tone) {
      case "accent":
        return theme.hue.accent[themeMode === "dark" ? "400" : "600"] ?? theme.text.base;
      case "success":
      case "warning":
      case "error":
        return theme.text.feedback[tone].base;
      default:
        return theme.text[tone];
    }
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
