/**
 * A verifier runs the project's tests and must not change its files. Reading
 * its shell commands stops the obvious edits but never all of them, so this
 * looks at the result: the files are recorded before its first command and
 * compared when it reports. Files that git ignores are left out, because tests
 * write those.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalIfExists, changedFiles, listMembers, MAX_BOARD_TEXT_BYTES, memberBySession, persistedJsonStringBytes, readWorktree, unreadFiles, worktreeFileMark } from "../core/index.js";
import type { WorktreeState } from "../core/index.js";
import { shared } from "./shared.js";

/** At most half a post, so that there is always room for a verdict next to it. */
const MAX_NOTICE_BYTES = MAX_BOARD_TEXT_BYTES / 2;
/** Sessions that never report would otherwise keep their file lists forever. */
const MAX_WATCHES = 100;
const TOO_MANY = "too many checks ran at the same time";

interface Edit {
  who: string;
  /** A file that no longer has this mark was changed again by something else. */
  mark: string;
}

interface Watch {
  /** The verifier's run, or null when it is in none. */
  runDir: string | null;
  /** By folder; a string says why that folder cannot be compared. */
  before: Map<string, WorktreeState | string>;
  /** By absolute path: who edited it with a tool meanwhile, and what that left behind. */
  edits: Map<string, Edit>;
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

/** The watch could not start or go on: the report has to say so. */
export function watchFailed(sessionID: string, projectDir: string): void {
  const watch = watches().get(sessionID) ?? { runDir: null, before: new Map(), edits: new Map(), pending: new Map() };
  watch.before.set(projectDir, "the run could not be read");
  watches().set(sessionID, watch);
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
    if (done) for (const path of edit.paths) watch.edits.set(path, { who: edit.who, mark: worktreeFileMark(path) });
  }
}

interface Finding {
  kind: "[files changed]" | "[files not compared]" | "[files edited by others]";
  /** Between the kind and the names. */
  where: string;
  names: readonly string[];
}

/** File names come from the project, so they must not ring anyone's doorbell or break the line. */
const quote = (name: string): string => `\`${name.replaceAll(/[`\p{Cc}]/gu, "?")}\``;

/** Says how much it leaves out when the names do not fit; unexplained changes come first. */
function noticeOf(findings: readonly Finding[]): string {
  const order: Finding["kind"][] = ["[files changed]", "[files not compared]", "[files edited by others]"];
  const lines: string[] = [];
  let room = MAX_NOTICE_BYTES;
  for (const { kind, where, names } of order.flatMap((kind) => findings.filter((finding) => finding.kind === kind))) {
    const head = `${kind} ${where}`;
    room -= persistedJsonStringBytes(head);
    if (room <= 0) break;
    const shown: string[] = [];
    for (const name of names.map(quote)) {
      room -= persistedJsonStringBytes(name);
      if (room <= 0) break;
      shown.push(name);
    }
    const left = names.length - shown.length;
    lines.push(head + shown.join(", ") + (left > 0 ? ` and ${left} more` : ""));
  }
  if (lines.length < findings.length) lines.push(`[files not listed] ${findings.length - lines.length} more lines like these do not fit`);
  return lines.length === 0 ? "" : `\n\nAdded by the plugin:\n${lines.join("\n")}`;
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
  const findings: Finding[] = [];
  const roots = new Set<string>();
  for (const [folder, before] of watch.before) {
    const after = existsSync(folder) ? readWorktree(folder) : "it was removed during this check";
    if (existsSync(folder)) now.before.set(folder, after);
    if (typeof after !== "string" && roots.has(after.root)) continue;
    const found = compare(before, after, watch.edits);
    if (typeof found === "string") findings.push({ kind: "[files not compared]", where: `${quote(folder)}: ${found}`, names: [] });
    else findings.push(...found);
    if (typeof found !== "string" && typeof after !== "string") roots.add(after.root);
  }
  return {
    notice: noticeOf(findings),
    end: () => {
      watches().delete(sessionID);
    },
    goOn: () => {
      watches().set(sessionID, now);
    },
  };
}

/** What to report, or why there is nothing to compare. */
function compare(before: WorktreeState | string, after: WorktreeState | string, edits: ReadonlyMap<string, Edit>): Finding[] | string {
  if (typeof before === "string") return before;
  if (typeof after === "string") return after;
  const changed = changedFiles(before, after);
  if (typeof changed === "string") return changed;
  const editorOf = (name: string): string | undefined => {
    const path = join(after.root, name);
    const edit = edits.get(path);
    return edit !== undefined && worktreeFileMark(path) === edit.mark ? edit.who : undefined;
  };
  const editors = new Map(changed.map((name) => [name, editorOf(name)]));
  const explained = changed.filter((name) => editors.get(name) !== undefined);
  const during = `In ${quote(after.root)}, during this check`;
  const who = [...new Set(explained.map((name) => quote(editors.get(name) ?? "")))].join(", ");
  const findings: Finding[] = [
    { kind: "[files changed]", where: `${during}: `, names: changed.filter((name) => editors.get(name) === undefined) },
    { kind: "[files not compared]", where: `In ${quote(after.root)}, because they cannot be read: `, names: unreadFiles(before, after) },
    { kind: "[files edited by others]", where: `${during}, by ${who}: `, names: explained },
  ];
  return findings.filter((finding) => finding.names.length > 0);
}
