// tools/peer.ts — `teamwork_peer` (register | list | send | read).
//
// The peer directory is the durable, human-readable coordination surface for a
// run: `<runDir>/PEERS.md` is a bounded table, and each peer has a JSONL inbox
// at `<runDir>/peers/<peerId>.jsonl`. Both live inside the XDG run directory
// resolved by `run-store.ts`; this module never builds a path outside it.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.
//
// Security posture:
// - `runId` goes through `resolveRun`, which validates the id and proves the
//   run directory is a real child of the canonical data directory.
// - Peer identity is the raw (trimmed) id, case-sensitive; the inbox filename
//   is a fixed-length lowercase sha256 hex key, so `a/b`, `a-b`, `A/B` and
//   `! A` / `! [` never collide and a long CJK id cannot exceed NAME_MAX.
// - `PEERS.md`, the `peers` directory, and inboxes are lstat-checked on both
//   send and read: a symlink or non-directory is refused, so a peer cannot
//   redirect a write outside the run.
// - Every field is control-character cleaned and length-bounded. The table is
//   capped at 100 peers and a message at 4,000 characters; a read returns at
//   most the newest 20 messages and only the tail of a large inbox.

import { createHash } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { readRegularBounded } from "../../../lib/safe-read.mjs"
import { resolveRun } from "../run-store.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite } from "./util.ts"

const PEER_ACTIONS = ["register", "list", "send", "read"]
const MAX_PEERS = 100
const MAX_MESSAGE = 4000
const MAX_OWNED_FILES = 64
const MAX_INBOX_BYTES = 256 * 1024
const MAX_PEERS_BYTES = 4 * 1024 * 1024
const MAX_READ_MESSAGES = 20
const MAX_PEER_ID = 128
/**
 * Bound for the rendered `Owned files` cell. The maximum input is 64 entries
 * of 200 characters (plus `, ` separators) = 12,926 characters, so this keeps
 * the full list instead of the old 400-character silent truncation.
 */
const MAX_OWNED_CELL = 16_384

type PeerRow = {
  peer: string
  role: string
  session: string
  owned: string
  status: string
  updated: string
}

const PEER_TABLE_HEADER = "| Peer | Role | Session | Owned files | Status | Updated |"

function cell(value: unknown, max: number): string {
  // `|` would split a row; replace it instead of escaping so parsing stays a
  // simple split. Control characters are already removed by clean(). The bound
  // is applied on code points (not UTF-16 units) so an astral character at the
  // edge is dropped whole instead of leaving a lone surrogate in the cell.
  const replaced = clean(value, Number.MAX_SAFE_INTEGER).replaceAll("|", "/")
  const chars = [...replaced]
  return chars.length > max ? chars.slice(0, max).join("") : replaced
}

/**
 * Cross-process mutual exclusion for the PEERS.md read-modify-write. The
 * lock is a `peersFile.lock` sibling created with `O_EXCL`: exactly one
 * registrar wins, the rest retry with a bounded backoff. Without this, N
 * barrier-synchronized registrations each read the same table and the last
 * rename wins, silently dropping N-1 rows.
 */
const PEER_LOCK_RETRIES = 500
const PEER_LOCK_WAIT_MS = 10
/** A registry lock older than this (or holding a dead pid) is stale. */
const PEER_LOCK_STALE_MS = 30_000

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * True when the lock file at `lock` is stale: older than PEER_LOCK_STALE_MS
 * (by payload `createdAt` or filesystem mtime) or holding a pid that is no
 * longer alive (`process.kill(pid, 0)` throwing `ESRCH`). A symlink at the
 * lock path is refused (throws) instead of inspected or unlinked.
 */
function readLockPayloadFd(fd: number, size: number): any {
  const cap = Math.min(size, 16 * 1024)
  if (cap <= 0) return undefined
  const buf = Buffer.alloc(cap)
  let total = 0
  while (total < cap) {
    const n = readSync(fd, buf, total, cap - total, null)
    if (n === 0) break
    total += n
  }
  try {
    return JSON.parse(buf.subarray(0, total).toString("utf8"))
  } catch {
    return undefined
  }
}

function isPayloadOrMtimeStale(mtimeMs: number, payload: any): boolean {
  const createdAt = typeof payload?.createdAt === "number" ? payload.createdAt : undefined
  if (typeof createdAt === "number" && Date.now() - createdAt > PEER_LOCK_STALE_MS) return true
  if (Date.now() - mtimeMs > PEER_LOCK_STALE_MS) return true
  const pid = typeof payload?.pid === "number" ? payload.pid : undefined
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
    } catch (err: any) {
      if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return true
    }
  }
  return false
}

function inspectStalePeerLock(lock: string): { stale: boolean; dev?: number; ino?: number } {
  if (!fsConstants.O_NOFOLLOW) {
    let pre
    try {
      pre = lstatSync(lock)
    } catch (err: any) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { stale: false }
      throw err
    }
    if (pre.isSymbolicLink()) throw new Error("refused: peer registry lock is a symlink")
  }

  let fd: number | undefined
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    fd = openSync(lock, flags)
    const stat = fstatSync(fd)
    if (stat.isSymbolicLink()) throw new Error("refused: peer registry lock is a symlink")
    if (!stat.isFile()) return { stale: false }
    const payload = readLockPayloadFd(fd, stat.size)
    return {
      stale: isPayloadOrMtimeStale(stat.mtimeMs, payload),
      dev: stat.dev,
      ino: stat.ino,
    }
  } catch (err: any) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "ENOENT") return { stale: false }
    if (code === "ELOOP" || code === "EMLINK") throw new Error("refused: peer registry lock is a symlink")
    if (code === "EACCES" || code === "EPERM") {
      // Unreadable lock: fall back to lstat mtime so abandoned locks still recover.
      const st = lstatSync(lock)
      if (st.isSymbolicLink()) throw new Error("refused: peer registry lock is a symlink")
      if (!st.isFile()) return { stale: false }
      return { stale: Date.now() - st.mtimeMs > PEER_LOCK_STALE_MS, dev: st.dev, ino: st.ino }
    }
    throw err
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function withPeerRegistryLock(peersFile: string, fn: () => { content: string }): { content: string } {
  const lock = `${peersFile}.lock`
  let fd: number | undefined
  let acquired = false
  let staleRecovered = false
  for (let attempt = 0; attempt < PEER_LOCK_RETRIES; attempt += 1) {
    try {
      fd = openSync(lock, "wx", 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
      } catch (writeErr) {
        try {
          closeSync(fd)
        } catch {
          // best effort: the lock content is what matters
        }
        fd = undefined
        try {
          unlinkSync(lock)
        } catch {
          // best effort: leave no half-written lock behind
        }
        throw writeErr
      }
      acquired = true
      break
    } catch (err: any) {
      // Windows: a contender that lost the O_EXCL create race (or the winner
      // unlinking between attempts) surfaces EPERM/EACCES/EBUSY instead of
      // EEXIST. Those are contention signals, not hard failures: retry with
      // backoff so barrier-synchronized registrations all survive.
      const contention = ["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(err?.code)
      if (!contention) return { content: `Error: ${clean(err?.message, 200)}` }
      // Recover a stale lock once: a dead holder must not wedge the registry
      // forever. A symlinked lock path is refused (throws) rather than unlinked.
      if (!staleRecovered) {
        try {
          const info = inspectStalePeerLock(lock)
          if (info.stale) {
            staleRecovered = true
            try {
              const cur = lstatSync(lock)
              if (cur.isSymbolicLink()) throw new Error("refused: peer registry lock is a symlink")
              const sameFile =
                info.ino === undefined || info.ino === 0 || (cur.ino === info.ino && cur.dev === info.dev)
              if (sameFile) unlinkSync(lock)
            } catch (unlinkErr: any) {
              if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") throw unlinkErr
            }
            continue
          }
        } catch (staleErr: any) {
          return { content: `Error: ${clean(staleErr?.message, 200)}` }
        }
      }
      sleepMs(PEER_LOCK_WAIT_MS)
    }
  }
  if (!acquired) return { content: "Error: could not acquire the peer registry lock; retry the registration." }
  try {
    return fn()
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort: the registration result is what matters
      }
    }
    try {
      unlinkSync(lock)
    } catch {
      // best effort: a stale lock only delays the next registrar's retries
    }
  }
}

/**
 * Validate a peer identifier while preserving it exactly. Identity is the raw
 * (trimmed) string and is case-sensitive: `team/implementer` and
 * `team-implementer` are different peers. Control characters, Unicode line /
 * paragraph separators and unpaired surrogates are refused so the value is safe
 * to render in a PEERS.md row and to encode into a filename.
 */
function peerId(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("peer id must be a string")
  const value = raw.trim()
  if (!value) throw new Error("peer id is empty")
  if ([...value].length > MAX_PEER_ID) throw new Error(`peer id is limited to ${MAX_PEER_ID} characters`)
  // `|` is the PEERS.md column separator and would otherwise be rewritten,
  // collapsing two distinct ids into one table row.
  if (value.includes("|")) throw new Error("peer id contains the reserved '|' character")
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    // codePointAt yields the full scalar for a valid pair (> 0xFFFF); a lone
    // surrogate surfaces as its own D800-DFFF code point and is refused.
    if (code > 0xffff) continue
    if (code >= 0xd800 && code <= 0xdfff) throw new Error("peer id contains an unpaired surrogate")
    // C0, DEL, C1 and U+2028/U+2029 are exactly what clean() would rewrite to a
    // space; refusing them keeps a peer id injective in the rendered table.
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      throw new Error("peer id contains a control character")
    }
  }
  return value
}

/**
 * Filesystem-safe inbox key for a peer id: lowercase hex sha256 of the raw
 * UTF-8 bytes. Fixed length (64 chars, so a 128-character id can never exceed
 * NAME_MAX), injective across distinct ids (case-sensitive output, so `! A`
 * and `! [` never share a name), and stable on case-insensitive filesystems.
 * The raw id (not this key) is what PEERS.md and the JSONL records store.
 */
export function peerFileId(raw: unknown): string {
  return createHash("sha256").update(peerId(raw), "utf8").digest("hex")
}

function parsePeers(content: string): PeerRow[] {
  const rows: PeerRow[] = []
  for (const line of content.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((part) => part.trim())
    if (cells.length !== 6) continue
    if (cells[0] === "Peer" && cells[1] === "Role") continue
    if (cells.every((part) => /^-+$/.test(part))) continue
    rows.push({
      peer: cell(cells[0], MAX_PEER_ID),
      role: cell(cells[1], 64),
      session: cell(cells[2], 64),
      owned: cell(cells[3], MAX_OWNED_CELL),
      status: cell(cells[4], 32),
      updated: cell(cells[5], 32),
    })
  }
  return rows
}

function renderPeers(rows: PeerRow[]): string {
  const sorted = [...rows]
    .sort((a, b) => {
      if (a.peer < b.peer) return -1
      if (a.peer > b.peer) return 1
      return 0
    })
    .slice(0, MAX_PEERS)
  const lines = [
    "# PEERS",
    "",
    PEER_TABLE_HEADER,
    "| --- | --- | --- | --- | --- | --- |",
    ...sorted.map(
      (row) =>
        `| ${cell(row.peer, MAX_PEER_ID)} | ${cell(row.role, 64)} | ${cell(row.session, 64)} | ${cell(row.owned, MAX_OWNED_CELL)} | ${cell(row.status, 32)} | ${cell(row.updated, 32)} |`,
    ),
    "",
  ]
  return lines.join("\n")
}

function readPeerTable(file: string): PeerRow[] {
  const res = readRegularBounded(file, MAX_PEERS_BYTES)
  if (res.status === "absent") return []
  if (res.status === "oversize") throw new Error("refused: PEERS.md exceeds the size bound")
  if (res.status === "refused") throw new Error(res.message || "refused: PEERS.md could not be read safely")
  if (res.status !== "ok" || typeof res.text !== "string") {
    throw new Error("refused: PEERS.md could not be read")
  }
  return parsePeers(res.text)
}

/**
 * Resolve `<runDir>/peers` and refuse a symlinked or non-directory entry. With
 * `create` the directory is made (and re-checked); without it a missing
 * directory is simply returned and the caller treats it as empty. Both `send`
 * and `read` use this so a symlinked peers directory cannot redirect either.
 */
function resolvePeersDir(runDir: string, create: boolean): string {
  const dir = join(runDir, "peers")
  if (existsSync(dir)) {
    const stat = lstatSync(dir)
    if (stat.isSymbolicLink()) throw new Error("refused: peers directory is a symlink")
    if (!stat.isDirectory()) throw new Error("refused: peers path is not a directory")
  } else if (create) {
    mkdirSync(dir, { mode: 0o700 })
    const created = lstatSync(dir)
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error("refused: peers directory could not be created safely")
    }
  }
  return dir
}

/** True when `inbox` is absent or a real regular file (never a symlink or a hard link). */
function assertInboxFile(inbox: string): string | undefined {
  let stat
  try {
    stat = lstatSync(inbox)
  } catch (err: any) {
    // lstat never follows symlinks, so a dangling symlink surfaces as a
    // symlink stat (not ENOENT) and is refused below; only a truly absent path
    // reads as "no inbox yet".
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined
    throw err
  }
  if (stat.isSymbolicLink()) return "refused: peer inbox is a symlink"
  if (!stat.isFile()) return "refused: peer inbox is not a regular file"
  // A hard link points at bytes outside this run's trust boundary; appending
  // through it would write into the other name as well.
  if (stat.nlink > 1) return "refused: peer inbox is hard-linked outside the run"
  return undefined
}

function ownedList(value: unknown): string {
  if (value === undefined) return ""
  if (!Array.isArray(value)) throw new Error("ownedFiles must be an array of strings")
  if (value.length > MAX_OWNED_FILES) throw new Error(`ownedFiles is limited to ${MAX_OWNED_FILES} entries`)
  return value
    .map((entry) => {
      if (typeof entry !== "string") throw new Error("ownedFiles entries must be strings")
      return cell(entry, 200)
    })
    .filter(Boolean)
    .join(", ")
}

/**
 * Read at most the last `maxBytes` of a regular file. Bounds memory even when a
 * peer inbox has grown large; the first (partial) line is discarded so only
 * complete JSONL records are parsed.
 */
function readTail(file: string, maxBytes: number): string {
  const fd = openSync(file, "r")
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset)
      if (read <= 0) break
      offset += read
    }
    const text = buffer.subarray(0, offset).toString("utf8")
    // Drop a leading partial line when the window did not start at byte 0.
    const firstBreak = text.indexOf("\n")
    return start > 0 && firstBreak >= 0 ? text.slice(firstBreak + 1) : text
  } finally {
    closeSync(fd)
  }
}

function formatRows(rows: PeerRow[]): string {
  if (rows.length === 0) return "No peers registered."
  const lines = rows.map(
    (row) =>
      `  - ${row.peer} [${row.role}] session=${row.session || "-"} owned=${row.owned || "-"} status=${row.status || "-"}`,
  )
  return `Peers (${rows.length}):\n${lines.join("\n")}`
}

/**
 * Register `teamwork_peer` on an editor. `deps.root` is the target repo root;
 * every run path is resolved through `run-store.ts`.
 */
export function registerPeerTool(editor: any, deps: { root: string }): void {
  editor.add({
    name: "peer",
    options: { namespace: "teamwork", codemode: false },
    description:
      "Maintain a run's PEERS.md table and per-peer JSONL inboxes: register a peer (role/session/owned files), list peers, send a bounded message, or read the newest messages for a peer.",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: PEER_ACTIONS, description: "register | list | send | read" },
        runId: { type: "string", description: "Run id from teamwork_run init." },
        role: { type: "string", maxLength: 64, description: "Peer role/id (register) or sender/reader id." },
        sessionId: { type: "string", maxLength: 64, description: "Peer OpenCode session id." },
        ownedFiles: {
          type: "array",
          items: { type: "string", maxLength: 200 },
          maxItems: MAX_OWNED_FILES,
          description: "Files owned by the peer (register).",
        },
        to: { type: "string", maxLength: 64, description: "Target peer id (send)." },
        message: { type: "string", maxLength: MAX_MESSAGE, description: "Message text (send)." },
      },
      required: ["action", "runId"],
      additionalProperties: false,
    }),
    execute: (input: any) => {
      const action = clean(input?.action, 16)
      if (!PEER_ACTIONS.includes(action)) {
        return { content: `Error: unknown action "${action}". Allowed: ${PEER_ACTIONS.join(" | ")}` }
      }

      let ref
      try {
        ref = resolveRun(deps.root, typeof input?.runId === "string" ? input.runId : "")
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }
      const peersFile = ref.paths.peers
      const runId = ref.runId

      if (action === "list") {
        try {
          const rows = readPeerTable(peersFile)
          return { content: `Run ${runId}\n${formatRows(rows)}` }
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
      }

      if (action === "register") {
        let peer: string
        let owned: string
        try {
          peer = peerId(input?.role)
          owned = ownedList(input?.ownedFiles)
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
        try {
          return withPeerRegistryLock(peersFile, () => {
            const rows = readPeerTable(peersFile)
            const now = new Date().toISOString()
            const row: PeerRow = {
              peer,
              role: cell(input?.role, 64),
              session: cell(input?.sessionId, 64),
              owned,
              status: "active",
              updated: now,
            }
            const existing = rows.findIndex((candidate) => candidate.peer === peer)
            if (existing >= 0) rows[existing] = { ...rows[existing], ...row }
            else rows.push(row)
            // Bound the table: keep the 100 most recently updated rows.
            rows.sort((a, b) => {
              if (a.updated < b.updated) return -1
              if (a.updated > b.updated) return 1
              return 0
            })
            while (rows.length > MAX_PEERS) rows.shift()
            atomicWrite(peersFile, renderPeers(rows), 0o600)
            return { content: `Registered peer ${peer} for run ${runId} (${rows.length}/${MAX_PEERS} peers).` }
          })
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
      }

      if (action === "send") {
        let to: string
        let from: string
        try {
          to = peerId(input?.to)
          from = input?.role ? peerId(input.role) : "sentinel"
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
        const message = typeof input?.message === "string" ? clean(input.message, MAX_MESSAGE) : ""
        if (!message.trim()) return { content: "Error: message is required for send." }
        try {
          const rows = readPeerTable(peersFile)
          if (!rows.some((row) => row.peer === to)) {
            return { content: `Error: unknown peer "${to}"; register it before sending.` }
          }
          const dir = resolvePeersDir(ref.runDir, true)
          const inbox = join(dir, `${peerFileId(to)}.jsonl`)
          const inboxError = assertInboxFile(inbox)
          if (inboxError) return { content: inboxError }
          const line = JSON.stringify({ from, to, message, at: new Date().toISOString() }) + "\n"
          // O_NOFOLLOW (plus the lstat check above) keeps a dangling symlink
          // from resolving to its target: open fails with ELOOP instead of
          // creating or appending to attacker-chosen bytes.
          const inboxFlags =
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
          let inboxFd: number | undefined
          try {
            inboxFd = openSync(inbox, inboxFlags, 0o600)
            writeSync(inboxFd, line, undefined, "utf8")
          } finally {
            if (inboxFd !== undefined) {
              try {
                closeSync(inboxFd)
              } catch {
                // best effort: the write result is what matters
              }
            }
          }
          return { content: `Sent message from ${from} to ${to} for run ${runId}.` }
        } catch (err: any) {
          return { content: `Error: ${clean(err?.message, 200)}` }
        }
      }

      // read
      let reader: string
      try {
        // An empty role must not shadow a provided sessionId: fall back to the
        // session id whenever the role is missing, empty, or blank.
        const rawRole = typeof input?.role === "string" ? input.role.trim() : ""
        const rawSession = typeof input?.sessionId === "string" ? input.sessionId.trim() : ""
        const source = rawRole || rawSession
        if (!source) return { content: "Error: role or sessionId is required for read." }
        reader = peerId(source)
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }
      try {
        // Mirror send: a symlinked or non-directory `peers` path must be
        // refused rather than traversed on read either.
        const dir = resolvePeersDir(ref.runDir, false)
        const inbox = join(dir, `${peerFileId(reader)}.jsonl`)
        // lstat (no follows): a dangling inbox symlink is refused by
        // assertInboxFile below instead of reading as "no messages".
        try {
          lstatSync(inbox)
        } catch (err: any) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return { content: `No messages for peer ${reader} in run ${runId}.` }
          }
          throw err
        }
        const inboxError = assertInboxFile(inbox)
        if (inboxError) return { content: inboxError }
        // Bounded read: only the tail of a large inbox can matter.
        const window = readTail(inbox, MAX_INBOX_BYTES)
        const lines = window.split("\n").filter(Boolean)
        const recent = lines.slice(-MAX_READ_MESSAGES)
        const messages = recent
          .map((line) => {
            try {
              const parsed = JSON.parse(line)
              return `  - [${clean(parsed?.at, 32)}] ${clean(parsed?.from, 64)}: ${clean(parsed?.message, MAX_MESSAGE)}`
            } catch {
              return "  - (unparseable message)"
            }
          })
          .join("\n")
        return {
          content: `Messages for ${reader} (${recent.length}/${lines.length}) in run ${runId}:\n${messages || "  (none)"}`,
        }
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }
    },
  })
}
