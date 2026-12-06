#!/usr/bin/env node
// Verifies the OpenCode host plugin/subagent/idle contract directly against a
// local or CI-checked-out OpenCode git repository (e.g. ./opencode on `dev`).
//
// Catches upstream breaking changes to:
//   * built-in `subagent` tool name, input/output schema, and metadata.sessionID
//   * `ToolHooks` ("execute.before" / "execute.after")
//   * `SessionHooks` ("context", "experimental.idle") and `SessionDomain` (`synthetic`, `get`, `switchAgent`, `prompt`)
//   * `PermissionHooks` ("evaluate")
// before OpenCode cuts a release to npm.

import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

function isWithin(root, target) {
  const rel = relative(root, target)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

const repoRootReal = realpathSync(process.cwd())
const rawArg = process.argv[2] || process.env.OPENCODE_SRC_DIR || "opencode"
if (rawArg.includes("\0") || rawArg.split(/[\\/]/).includes("..")) {
  console.error("ERROR: Invalid OpenCode checkout path")
  process.exit(2)
}

const runnerTempRoot = process.env.RUNNER_TEMP
  ? (() => {
      try {
        return realpathSync(process.env.RUNNER_TEMP)
      } catch {
        return resolve(process.env.RUNNER_TEMP)
      }
    })()
  : null
const systemTmpRoot = realpathSync(tmpdir())

const candidateDir = resolve(repoRootReal, rawArg)
if (
  candidateDir !== repoRootReal &&
  !candidateDir.startsWith(repoRootReal + sep) &&
  !candidateDir.startsWith(systemTmpRoot + sep) &&
  !(runnerTempRoot !== null && (candidateDir === runnerTempRoot || candidateDir.startsWith(runnerTempRoot + sep)))
) {
  console.error("ERROR: OpenCode checkout path must stay within the repository or runner temp root")
  process.exit(2)
}
if (!existsSync(candidateDir) || !statSync(candidateDir).isDirectory()) {
  console.error("ERROR: OpenCode checkout directory not found")
  console.error("Usage: node scripts/test-against-opencode-checkout.mjs <path-to-opencode-checkout>")
  process.exit(2)
}

const opencodeDir = realpathSync(candidateDir)
if (
  opencodeDir !== repoRootReal &&
  !opencodeDir.startsWith(repoRootReal + sep) &&
  !opencodeDir.startsWith(systemTmpRoot + sep) &&
  !(runnerTempRoot !== null && (opencodeDir === runnerTempRoot || opencodeDir.startsWith(runnerTempRoot + sep)))
) {
  console.error("ERROR: OpenCode checkout symlink escapes the allowed roots")
  process.exit(2)
}
const pkgPath = join(opencodeDir, "package.json")
if (!existsSync(pkgPath) || !realpathSync(pkgPath).startsWith(opencodeDir + sep)) {
  console.error("ERROR: Missing or invalid package.json in OpenCode checkout")
  process.exit(2)
}

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
const versionMatch = typeof pkg?.version === "string" ? /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(pkg.version.trim()) : null
const safeVersion = versionMatch ? versionMatch[0] : "unknown"

function parseShortSha(text) {
  const m = /^[0-9a-f]{7,40}$/i.exec(text)
  return m ? m[0].slice(0, 10) : "unknown"
}

function resolveGitRefSha(gitDir, refRel) {
  if (!/^refs\/[A-Za-z0-9_.+/=@-]+$/.test(refRel) || refRel.includes("..")) return "unknown"
  const refPath = join(gitDir, refRel)
  if (!existsSync(refPath) || !isWithin(gitDir, realpathSync(refPath))) return "unknown"
  return parseShortSha(readFileSync(refPath, "utf8").trim())
}

function readGitHeadShort(repoDir) {
  try {
    const gitDir = join(repoDir, ".git")
    const headFile = join(gitDir, "HEAD")
    if (!existsSync(headFile) || !isWithin(repoDir, realpathSync(headFile))) return "unknown"
    const headRaw = readFileSync(headFile, "utf8").trim()
    if (headRaw.startsWith("ref: ")) {
      return resolveGitRefSha(gitDir, headRaw.slice(5).trim())
    }
    return parseShortSha(headRaw)
  } catch {
    return "unknown"
  }
}

const head = readGitHeadShort(opencodeDir)
console.log(`Checking OpenCode checkout (v${safeVersion}, commit ${head})`)

const EXPECTED_FILES = new Set([
  "packages/core/src/tool/plugin/subagent.ts",
  "packages/plugin/src/promise/tool.ts",
  "packages/plugin/src/promise/session.ts",
  "packages/plugin/src/promise/permission.ts",
  "packages/core/src/session/runner/llm.ts",
])

function readReq(rel) {
  assert.ok(EXPECTED_FILES.has(rel), `unexpected relative path: ${rel}`)
  const full = join(opencodeDir, rel)
  assert.ok(existsSync(full), `missing expected upstream file: ${rel}`)
  assert.ok(isWithin(opencodeDir, realpathSync(full)), `symlink escape in upstream file: ${rel}`)
  return readFileSync(full, "utf8")
}

let passed = 0
function check(label, fn) {
  fn()
  passed += 1
  console.log(`  PASS ${label}`)
}

check("subagent built-in tool contract (name, input, output, metadata.sessionID)", () => {
  const src = readReq("packages/core/src/tool/plugin/subagent.ts")
  assert.match(src, /export const name = ["']subagent["']/, "subagent tool name changed")
  assert.match(src, /codemode:\s*false/, "subagent tool must stay direct (codemode: false)")
  assert.match(src, /\bagent:\s*Schema\.String/, "subagent Input.agent missing")
  assert.match(src, /\bdescription:\s*Schema\.String/, "subagent Input.description missing")
  assert.match(src, /\bprompt:\s*Schema\.String/, "subagent Input.prompt missing")
  assert.match(src, /\bsessionID:\s*Schema\.optionalKey/, "subagent Input.sessionID missing")
  assert.match(src, /metadata:\s*\{\s*sessionID:\s*output\.sessionID,\s*status:\s*output\.status\s*\}/, "subagent metadata.sessionID shape changed")
})

check("ToolHooks contract (execute.before, execute.after, metadata/result)", () => {
  const src = readReq("packages/plugin/src/promise/tool.ts")
  assert.match(src, /["']execute\.before["']\s*:/, "ToolHooks['execute.before'] missing")
  assert.match(src, /["']execute\.after["']\s*:/, "ToolHooks['execute.after'] missing")
  assert.match(src, /readonly status:\s*["']completed["']/, "execute.after completed status missing")
  assert.match(src, /result:\s*Tool\.Result/, "execute.after result field missing")
})

check("SessionHooks + SessionDomain contract (context, experimental.idle, synthetic, get, switchAgent, prompt)", () => {
  const src = readReq("packages/plugin/src/promise/session.ts")
  assert.match(src, /readonly\s+context:\s*SessionContext/, "SessionHooks.context missing")
  assert.match(src, /readonly\s+["']experimental\.idle["']:\s*SessionIdle/, "SessionHooks['experimental.idle'] missing")
  assert.match(src, /readonly\s+background:\s*ReadonlyArray<SessionIdleBackground>/, "SessionIdle.background missing")
  for (const method of ["get", "switchAgent", "prompt", "synthetic"]) {
    assert.match(src, new RegExp(`["']${method}["']`), `SessionDomain.${method} missing`)
  }
})

check("PermissionHooks contract (evaluate)", () => {
  const src = readReq("packages/plugin/src/promise/permission.ts")
  assert.match(src, /evaluate\b/, "PermissionHooks.evaluate missing")
})

check("Session runner triggers experimental.idle with { sessionID, background }", () => {
  const src = readReq("packages/core/src/session/runner/llm.ts")
  assert.match(src, /hooks\.trigger\(["']session["'],\s*["']experimental\.idle["'],\s*\{\s*sessionID,\s*background\s*\}\)/, "llm runner no longer triggers session experimental.idle with { sessionID, background }")
})

console.log(`test-against-opencode-checkout: ${passed}/${passed} contract checks passed (OpenCode v${safeVersion} @ ${head})`)
