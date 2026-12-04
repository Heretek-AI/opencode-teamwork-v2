// lib/safe-read.mjs — bounded, no-follow regular-file reader
//
// Preserved from the retired plugin module `safe-fs.mjs`. The CLI readers
// (`lib/bounded-read.mjs`, `lib/runs.mjs`) still need the low-level
// open -> fstat -> size -> containment -> read sequence, so it lives in `lib/`
// as a zero-dependency leaf shared by the plugin and the CLI.
//
// ADR 0004 (docs/adr/0004-intermediate-symlink-races.md): O_NOFOLLOW only
// protects the final path component. After opening a file, on Linux with a
// mounted /proc/self/fd the opened descriptor's real path is resolved and the
// read is refused when it is not inside the run's real path. The order is
// deliberately open -> fstat -> regular -> size -> containment -> read, so no
// bytes are returned from a refused descriptor.
//
// Platform boundary: the post-open check is enforced only on Linux with a
// usable /proc/self/fd. On Linux without procfs existing reads fail closed; on
// macOS and Windows there is no fd-to-path primitive in Node core, so the
// intermediate-directory race remains a documented residual risk (ADR 0004).

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs"
import { basename, isAbsolute, relative, sep } from "node:path"

const PROC_SELF_FD = "/proc/self/fd"
const DELETED_SUFFIX = " (deleted)"

/**
 * Probe how fd containment can be enforced on this host.
 *   "enforce"    Linux + /proc/self/fd resolves an open fd -> post-open check.
 *   "fail-closed" Linux but /proc/self/fd is absent/unusable -> refuse reads.
 *   "unsupported" non-Linux -> keep the documented residual risk.
 * The probe runs once at module load; it opens only /proc/self/fd itself.
 */
function probeFdMode() {
  if (process.platform !== "linux") return "unsupported"
  let fd = null
  try {
    // Open the directory directly: no lstat-then-open check. A throw at either
    // step means procfs is unusable.
    fd = openSync(PROC_SELF_FD, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0))
    realpathSync(`${PROC_SELF_FD}/${fd}`)
    return "enforce"
  } catch {
    return "fail-closed"
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const FD_MODE = probeFdMode()

// Separator-aware relative containment: a file literally named "..foo" is
// inside, while "..", "../x" and an absolute result are not.
function isPathWithin(root, target) {
  let rel
  try {
    rel = relative(root, target)
  } catch {
    return false
  }
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * True when the opened descriptor `fd` resolves to a real path strictly inside
 * `runReal`. A deleted/unlinked file is refused ("... (deleted)"), as is any
 * path that is exactly the root or escapes it. False when the fd path cannot be
 * resolved or fd containment is unavailable (fail closed).
 */
function fdWithin(runReal, fd) {
  if (FD_MODE !== "enforce") return false
  let fdPath
  try {
    fdPath = realpathSync(`${PROC_SELF_FD}/${fd}`)
  } catch {
    return false
  }
  if (fdPath.endsWith(DELETED_SUFFIX)) return false
  return isPathWithin(runReal, fdPath)
}

function sanitize(message) {
  return String(message === undefined || message === null ? "" : message)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
    .slice(0, 80)
}

function refused(reason, message) {
  return { status: "refused", reason, message }
}

function notRegular(file) {
  return refused("not-regular", `refused: "${basename(file)}" is not a regular file`)
}

/** Map an open/read error to the shared result vocabulary (never throws). */
function mapError(err, file) {
  const code = err?.code
  if (code === "ENOENT") return { status: "absent" }
  if (code === "ELOOP" || code === "EMLINK") return notRegular(file)
  return refused("unreadable", `refused: cannot read "${basename(file)}" (${sanitize(err?.message)})`)
}

/**
 * Core open/fstat/containment/bounded-read sequence. `runReal === null` means
 * "no root": containment cannot be checked and is not attempted.
 */
function readOpened(file, maxBytes, runReal) {
  let fd = null
  try {
    // Truthiness (not `typeof === "number"`) so a platform exposing 0 (no flag)
    // is treated as unavailable.
    const nofollow = fsConstants.O_NOFOLLOW || 0
    const nonblock = fsConstants.O_NONBLOCK || 0
    if (nofollow === 0 || nonblock === 0) {
      // Non-atomic fallback only where the flags are unavailable. It is still a
      // refusal (never a permissive path); POSIX uses O_NOFOLLOW below.
      const lst = lstatSync(file)
      if (lst.isSymbolicLink() || !lst.isFile()) return notRegular(file)
    }
    fd = openSync(file, fsConstants.O_RDONLY | nofollow | nonblock)
    const fst = fstatSync(fd)
    if (!fst.isFile()) return notRegular(file)
    if (fst.size > maxBytes) return { status: "oversize", size: fst.size, cap: maxBytes }
    // ADR 0004 order: the descriptor is checked BEFORE the buffer is allocated
    // and before any byte is read. "unsupported" keeps the old behavior.
    if (runReal !== null && FD_MODE !== "unsupported" && !fdWithin(runReal, fd)) {
      return refused(
        "containment",
        `refused: "${basename(file)}" is not inside the run directory (fd containment unavailable or failed)`,
      )
    }
    // Read at most maxBytes+1 so a file that grows after fstat stays bounded.
    const cap = Math.min(fst.size, maxBytes) + 1
    const buf = Buffer.alloc(cap)
    let total = 0
    while (total < cap) {
      let n
      try {
        n = readSync(fd, buf, total, cap - total, null)
      } catch (err) {
        if (err?.code === "EINTR") continue
        throw err // EAGAIN and everything else fail closed
      }
      if (n === 0) break
      total += n
    }
    if (total > maxBytes) return { status: "oversize", size: total, cap: maxBytes }
    // `bytes` is the exact on-disk content; `text` is its UTF-8 decoding. A
    // content digest must use `bytes` (an invalid-sequence replacement in
    // `text` would not re-encode to the same bytes).
    const bytes = Buffer.from(buf.subarray(0, total))
    return { status: "ok", text: bytes.toString("utf8"), bytes }
  } catch (err) {
    return mapError(err, file)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/**
 * Read one regular file with O_NOFOLLOW | O_NONBLOCK (lstat fallback), fstat,
 * byte cap, EINTR retry and fail-closed errors. It has no root, so it performs
 * no containment check. Result:
 *   { status: "ok", text }
 *   { status: "absent" }
 *   { status: "oversize", size, cap }
 *   { status: "refused", reason, message }
 */
export function readRegularBounded(file, maxBytes) {
  return readOpened(file, maxBytes, null)
}

/**
 * Read one regular file and refuse it unless the opened descriptor resolves
 * inside `runReal`. Adds ADR 0004's post-open containment check to
 * readRegularBounded. On Linux without a usable /proc/self/fd every existing
 * file is refused (fail closed); on non-Linux the containment check is skipped
 * and the documented residual risk remains.
 */
export function readWithinBounded(runReal, file, maxBytes) {
  return readOpened(file, maxBytes, runReal)
}
