/**
 * The parts of the OpenCode v2 terminal plugin API this package uses, declared
 * here so it keeps zero dependencies. OpenCode supplies both modules at run
 * time; checked against `@opencode/plugin` 2.6.7 (`dist/tui/context.d.ts`).
 */
declare module "@opentui/solid" {
  export interface HostElement {
    readonly width: number;
    readonly height: number;
  }
  export type Child = HostElement | string | null | undefined | readonly Child[];
  export function createElement(tag: "box" | "text" | "span"): HostElement;
  export function insert(parent: HostElement, child: Child | (() => Child)): void;
  export function setProp(element: HostElement, name: string, value: unknown): void;
}

declare module "solid-js" {
  export function createSignal<T>(value: T): [get: () => T, set: (next: T) => unknown];
  export function createEffect(run: () => void): void;
  export function onCleanup(run: () => void): void;
  export function untrack<T>(read: () => T): T;
}
