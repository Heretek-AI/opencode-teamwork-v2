/**
 * A verifier runs the project's tests and must not change its files. Reading
 * its shell commands stops the obvious edits but never all of them, so this
 * looks at the result: the files are recorded before its first command and
 * compared when it reports. Files that git ignores are left out, because tests
 * write those.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { changedFiles, readWorktree } from "../core/index.js";
import type { WorktreeState } from "../core/index.js";
import { shared } from "./shared.js";

const MAX_NAMED_FILES = 20;
const MAX_NAME_CHARS = 200;
/** Sessions that never report would otherwise be kept forever. */
const MAX_WATCHES = 100;

interface Watch {
  /** By folder; a string says why that folder cannot be compared. */
  before: Map<string, WorktreeState | string>;
  /** Absolute path to who edited it with a tool meanwhile. */
  edits: Map<string, string>;
}

/** The verifier and the workers may run in folders with their own plugin instance. */
const watches = (): Map<string, Watch> => shared("verifierWatches", () => new Map<string, Watch>());

/** Record the folders before a command of this verifier, each only once per report. */
export function watchVerifier(sessionID: string, folders: readonly string[]): void {
  const open = watches();
  const watch = open.get(sessionID) ?? { before: new Map(), edits: new Map() };
  for (const folder of folders) if (!watch.before.has(folder)) watch.before.set(folder, readWorktree(folder));
  open.set(sessionID, watch);
  const oldest = open.keys().next().value;
  if (open.size > MAX_WATCHES && oldest !== undefined) open.delete(oldest);
}

/** Whether any other session is being watched, so that an edit is worth recording. */
export function verifierWatched(editor: string | null): boolean {
  return [...watches().keys()].some((sessionID) => sessionID !== editor);
}

export function noteEdit(editor: string | null, who: string, paths: readonly string[]): void {
  for (const [sessionID, watch] of watches()) {
    if (sessionID !== editor) for (const path of paths) watch.edits.set(path, who);
  }
}

/** File names come from the project, so they must not ring anyone's doorbell or break the line. */
function quoted(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED_FILES).map((name) => `\`${name.replaceAll(/[`\p{Cc}]/gu, "?").slice(0, MAX_NAME_CHARS)}\``);
  return shown.join(", ") + (names.length > shown.length ? ` and ${names.length - shown.length} more` : "");
}

function describe(after: WorktreeState, changed: readonly string[], edits: ReadonlyMap<string, string>): string[] {
  const editorOf = (name: string): string | undefined => edits.get(join(after.root, name));
  const unexplained = changed.filter((name) => editorOf(name) === undefined);
  const explained = changed.filter((name) => editorOf(name) !== undefined);
  const editors = [...new Set(explained.map((name) => editorOf(name) ?? ""))];
  const lines: string[] = [];
  if (unexplained.length > 0) lines.push(`[files changed] In ${quoted([after.root])}, during this check: ${quoted(unexplained)}`);
  if (explained.length > 0) lines.push(`[files edited by others] In ${quoted([after.root])}, during this check, by ${quoted(editors)}: ${quoted(explained)}`);
  return lines;
}

export interface VerifierReport {
  /** Added to the verifier's post; empty when nothing changed. */
  notice: string;
  /** Call once the post is on the board. A final report ends the watch; after any other it goes on from here. */
  posted: (final: boolean) => void;
}

/** What changed since this verifier's first command, or null when it has run none. */
export function verifierReport(sessionID: string): VerifierReport | null {
  const watch = watches().get(sessionID);
  if (watch === undefined) return null;
  const now: Watch = { before: new Map(), edits: new Map() };
  const lines: string[] = [];
  const roots = new Set<string>();
  for (const [folder, before] of watch.before) {
    // A workspace is removed together with its worker.
    if (!existsSync(folder)) continue;
    const after = readWorktree(folder);
    now.before.set(folder, after);
    if (typeof before === "string" || typeof after === "string") {
      lines.push(`[files not compared] ${quoted([folder])}: ${typeof before === "string" ? before : String(after)}`);
      continue;
    }
    if (roots.has(after.root)) continue;
    roots.add(after.root);
    lines.push(...describe(after, changedFiles(before, after), watch.edits));
  }
  return {
    notice: lines.length === 0 ? "" : `\n\nAdded by the plugin:\n${lines.join("\n")}`,
    posted: (final) => {
      if (final) watches().delete(sessionID);
      else watches().set(sessionID, now);
    },
  };
}
