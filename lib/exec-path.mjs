// lib/exec-path.mjs — trusted absolute executable resolution
//
// Preserved from the retired plugin module `safe-fs.mjs`. Shell probes and the
// model picker must never rely on an unqualified `PATH` lookup, so a command
// name is resolved to a validated absolute executable path before it is
// spawned. This is a zero-dependency leaf module.
//
// Trust rules: search absolute, existing, non-world-writable PATH entries owned
// by root or the current user (in PATH order), then fall back to the standard
// immutable POSIX directories. A relative PATH entry, a world-writable
// directory, or an unexpected owner is skipped; when nothing trusted matches,
// the resolver returns null and the caller must fail closed. It never returns a
// relative path.

import { accessSync, constants as fsConstants, statSync } from "node:fs"
import { delimiter as pathDelimiter, isAbsolute, join } from "node:path"

const TRUSTED_BIN_NAME = /^[A-Za-z0-9._-]+$/
const STANDARD_POSIX_BIN_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]

function isTrustedExecutableDir(dir, currentUid) {
  if (!dir || !isAbsolute(dir)) return false
  try {
    const st = statSync(dir)
    if (!st.isDirectory()) return false
    if (process.platform === "win32") return true
    if ((st.mode & 0o002) !== 0) return false
    if (currentUid !== null && st.uid !== 0 && st.uid !== currentUid) return false
    return true
  } catch {
    return false
  }
}

function resolveExecutableInDir(dir, binName, pathext) {
  if (process.platform === "win32") {
    const lower = binName.toLowerCase()
    const hasExt = pathext.some((ext) => ext && lower.endsWith(ext.toLowerCase()))
    const candidates = hasExt ? [binName] : [binName, ...pathext.map((ext) => `${binName}${ext}`)]
    for (const name of candidates) {
      const full = join(dir, name)
      try {
        if (statSync(full).isFile()) return full
      } catch {}
    }
    return null
  }
  const full = join(dir, binName)
  try {
    const st = statSync(full)
    if (!st.isFile()) return null
    if ((st.mode & 0o002) !== 0) return null
    accessSync(full, fsConstants.X_OK)
    return full
  } catch {
    return null
  }
}

/**
 * Resolve a command name (`git`, `sqlite3`, `opencode`, etc.) to a validated
 * absolute executable path, avoiding unqualified `PATH` lookup (Sonar S4036).
 * Searches trusted `PATH` entries in order (absolute, existing,
 * non-world-writable, owned by root or the current user) unless
 * `options.standardOnly` is true, then falls back to standard immutable POSIX
 * directories (`["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]`).
 *
 * Returns null when no trusted absolute candidate exists. It never returns a
 * relative path and never falls back to a bare command name.
 */
function collectCandidateDirs(env, options) {
  const candidates = []
  const seen = new Set()
  const addDir = (dir) => {
    const trimmed = typeof dir === "string" ? dir.trim() : ""
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  if (!options?.standardOnly && options?.allowPath !== false) {
    const rawPath = String(env?.PATH ?? "")
    for (const entry of rawPath.split(pathDelimiter)) {
      addDir(entry)
    }
  }
  if (process.platform !== "win32" && options?.fallbackToStandard !== false) {
    for (const dir of STANDARD_POSIX_BIN_DIRS) addDir(dir)
  }
  return candidates
}

export function resolveTrustedExecutable(binName, options = {}) {
  if (typeof binName !== "string" || !TRUSTED_BIN_NAME.test(binName)) return null
  // "." and ".." match the character class but are directory aliases, never
  // executable names. Reject them before any join() can traverse a directory.
  if (binName === "." || binName === "..") return null
  const env = options?.env ?? process.env
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null
  const pathext =
    process.platform === "win32"
      ? String(env?.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : []

  for (const dir of collectCandidateDirs(env, options)) {
    if (!isTrustedExecutableDir(dir, currentUid)) continue
    const found = resolveExecutableInDir(dir, binName, pathext)
    if (found) return found
  }
  return null
}
