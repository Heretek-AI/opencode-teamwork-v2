// Shared helpers for `scripts/test-*.mjs` (unit suite, plain Node ESM).
//
// Several suites grew identical hermetic-fixture, in-memory storage, env-swap
// and safe-fs race-harness preambles. They live here once so the suites share
// one implementation; behavior is unchanged (the bodies moved verbatim).

import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** String comparator for `Array.prototype.sort`: -1 / 0 / 1. */
export function compareStrings(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * Hermetic temp environment: a fresh `testDir` with an empty HOME so no
 * accidental read of `~/.config/opencode` can leak in. Returns both dirs.
 */
export function hermeticEnv(prefix) {
  const testDir = mkdtempSync(join(tmpdir(), prefix))
  const emptyHome = mkdtempSync(join(testDir, "home-"))
  process.env.HOME = emptyHome
  process.env.USERPROFILE = emptyHome
  process.env.XDG_CONFIG_HOME = join(emptyHome, ".config")
  return { testDir, emptyHome }
}

/** A fresh run directory id under a fixture root. */
export function runDirOf(root, id) {
  return join(root, ".opencode", "teamwork", id)
}

/** A fresh fixture root under a suite temp dir. */
export function makeRoot(testDir) {
  return mkdtempSync(join(testDir, "root-"))
}

/** Write a JSON artifact, creating parent directories. */
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n")
}

/** In-memory storage shim (`{ map, shim }`) for auth/handoff fixtures. */
export function makeMemoryStorage() {
  const map = new Map()
  return {
    map,
    shim: {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, value)
      },
      remove: async (key) => {
        map.delete(key)
      },
      scan: async () => ({ entries: [], hasMore: false }),
    },
  }
}

/** Temporarily set/delete env vars; the previous values are restored. */
export async function withEnv(env, fn) {
  const saved = {}
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key]
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/**
 * A fresh safe-fs fixture root with a real run directory, a sibling
 * "outside" dir holding `sentinel`, and an inside marker file.
 */
export function makeSafeFsFixture(testDir, sentinel) {
  const root = mkdtempSync(join(testDir, "root-"))
  const run = join(root, "run")
  const outside = join(root, "outside")
  mkdirSync(run, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(run, "inside.txt"), "INSIDE\n")
  writeFileSync(join(outside, "secret.json"), sentinel + "\n")
  return { root, run, outside }
}

/**
 * Best-effort symlink creation for negative fixtures. Returns false (after
 * recording a SKIP) when the runner cannot create the link.
 */
export function makeTestLink(target, path, kind = "file") {
  try {
    symlinkSync(target, path, process.platform === "win32" ? (kind === "dir" ? "junction" : "file") : kind)
    return true
  } catch (err) {
    console.log(`SKIP: symlink fixture unsupported on this runner (${err?.code || err?.message}); recorded`)
    return false
  }
}

/**
 * The race-harness swapper child: it perpetually swaps SUB between a real
 * directory and a symlink to OUTSIDE. Run with `-e`; SUB/OUTSIDE come from
 * the environment.
 */
const SWAPPER = `
  const fs = require("node:fs")
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const SUB = process.env.SUB
  const OUTSIDE = process.env.OUTSIDE
  for (;;) {
    try {
      fs.renameSync(SUB, SUB + ".real")
      fs.symlinkSync(OUTSIDE, SUB)
      sleep(1)
      fs.renameSync(SUB, SUB + ".link")
      fs.renameSync(SUB + ".real", SUB)
      sleep(1)
      fs.unlinkSync(SUB + ".link")
    } catch {}
  }
`

/** Kill a swapper child and normalise half-swapped state it left behind. */
function settleSwapper(child, sub) {
  child.kill("SIGKILL")
  try {
    if (lstatSync(sub).isSymbolicLink()) unlinkSync(sub)
  } catch {}
  try {
    if (existsSync(`${sub}.real`)) renameSync(`${sub}.real`, sub)
  } catch {}
}

/**
 * Run `fn(child, sub)` while a swapper child races `run/sub` between a real
 * directory (seeded with `seedName`/`seedContent`) and a symlink to the
 * sibling outside dir (seeded with `outsideContent`).
 */
export function withSwapper(run, options, fn) {
  const sub = join(run, "sub")
  const outside = join(run, "..", "outside")
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, options.seedName), options.seedContent)
  writeFileSync(join(outside, "secret.json"), options.outsideContent)
  const child = spawn(process.execPath, ["-e", SWAPPER], {
    env: { ...process.env, SUB: sub, OUTSIDE: outside },
    stdio: "ignore",
  })
  try {
    return fn(child, sub)
  } finally {
    settleSwapper(child, sub)
  }
}
