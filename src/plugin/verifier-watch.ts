/**
 * A verifier runs the project's tests and must not change its files. Reading
 * its shell commands stops the obvious edits but never all of them, so this
 * looks at the result: the files are recorded before its first command and
 * compared when it reports. Files that git ignores are left out, because tests
 * write those.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalIfExists, changedFiles, listMembers, memberBySession, readWorktree } from "../core/index.js";
import type { WorktreeState } from "../core/index.js";
import { shared } from "./shared.js";

const MAX_NAMED_FILES = 20;
const MAX_NAME_CHARS = 200;
/** Sessions that never report would otherwise keep their file lists forever. */
const MAX_WATCHES = 100;
const TOO_MANY = "too many checks ran at the same time";

interface Watch {
  /** The verifier's run, or null when it is in none. */
  runDir: string | null;
  /** By folder; a string says why that folder cannot be compared. */
  before: Map<string, WorktreeState | string>;
  /** Absolute path to who edited it with a tool meanwhile. */
  edits: Map<string, string>;
  /** By tool call: edits that were asked for and have not finished. */
  pending: Map<string, { who: string; paths: string[] }>;
}

interface RequestedEdit {
  callID: string;
  sessionID: string;
  agent: string;
  /** Absolute. */
  paths: readonly string[];
}

/** The verifier and the workers may run in folders with their own plugin instance. */
const watches = (): Map<string, Watch> => shared("verifierWatches", () => new Map<string, Watch>());

/** The project and every workspace of the run: a verifier checks the others' work there. */
function foldersOf(projectDir: string, runDir: string | null): Set<string> {
  const members = runDir === null ? [] : listMembers(runDir).filter((member) => member.state !== "killed");
  return new Set([projectDir, ...members.flatMap((member) => member.workspace.path ?? [])]);
}

/**
 * Called before every command of a verifier. Each folder is recorded once per
 * report, so a workspace that is new since the last command is recorded before
 * this verifier can touch it.
 */
export function watchVerifier(sessionID: string, projectDir: string, runDir: string | null): void {
  const open = watches();
  const watch = open.get(sessionID) ?? { runDir, before: new Map(), edits: new Map(), pending: new Map() };
  watch.runDir = runDir ?? watch.runDir;
  for (const folder of foldersOf(projectDir, runDir)) if (!watch.before.has(folder)) watch.before.set(folder, readWorktree(folder));
  open.set(sessionID, watch);
  // The oldest lose their file lists but not their place: their report then says that nothing was compared.
  for (const old of [...open.values()].slice(0, -MAX_WATCHES)) for (const folder of old.before.keys()) old.before.set(folder, TOO_MANY);
}

/** An edit was allowed but may still fail; `settleEdit` says how it went. */
export function noteEdit(edit: RequestedEdit): void {
  for (const [sessionID, watch] of watches()) {
    if (sessionID === edit.sessionID) continue;
    const member = watch.runDir === null ? null : memberBySession(watch.runDir, edit.sessionID);
    const who = member?.name ?? `${edit.agent || "a session"} outside this run`;
    const paths = [...(watch.pending.get(edit.callID)?.paths ?? []), ...edit.paths.map(canonicalIfExists)];
    watch.pending.set(edit.callID, { who, paths });
  }
}

export function settleEdit(callID: string, done: boolean): void {
  for (const watch of watches().values()) {
    const edit = watch.pending.get(callID);
    if (edit === undefined) continue;
    watch.pending.delete(callID);
    if (done) for (const path of edit.paths) watch.edits.set(path, edit.who);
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
  /** Call one of these once the post is on the board: after a final report nothing is watched any more. */
  end: () => void;
  goOn: () => void;
}

/** What changed since this verifier's first command, or null when it has run none. */
export function verifierReport(sessionID: string): VerifierReport | null {
  const watch = watches().get(sessionID);
  if (watch === undefined) return null;
  const now: Watch = { ...watch, before: new Map(), edits: new Map() };
  const lines: string[] = [];
  const roots = new Set<string>();
  for (const [folder, before] of watch.before) {
    // A workspace is removed together with its worker.
    if (!existsSync(folder)) continue;
    const after = readWorktree(folder);
    now.before.set(folder, after);
    if (typeof after !== "string" && roots.has(after.root)) continue;
    const found = compare(before, after, watch.edits);
    if (typeof found === "string") lines.push(`[files not compared] ${quoted([folder])}: ${found}`);
    else lines.push(...found);
    if (typeof found !== "string" && typeof after !== "string") roots.add(after.root);
  }
  return {
    notice: lines.length === 0 ? "" : `\n\nAdded by the plugin:\n${lines.join("\n")}`,
    end: () => {
      watches().delete(sessionID);
    },
    goOn: () => {
      watches().set(sessionID, now);
    },
  };
}

/** The lines to report, or why there is nothing to compare. */
function compare(before: WorktreeState | string, after: WorktreeState | string, edits: ReadonlyMap<string, string>): string[] | string {
  if (typeof before === "string") return before;
  if (typeof after === "string") return after;
  const changed = changedFiles(before, after);
  return typeof changed === "string" ? changed : describe(after, changed, edits);
}
