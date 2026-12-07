// L0 unit tests for the XDG run store (run-store.ts) and the leaf-role
// permission gate (permissions.ts).
//
// Hermetic: every artifact is written under a fresh temp `XDG_DATA_HOME` and a
// fresh temp target root. HOME/XDG_CONFIG_HOME are redirected so nothing can
// read or write the real user config. The target repo root is snapshotted and
// must stay byte-for-byte empty of new entries.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { spawnSync } from "node:child_process"
import {
  RUN_FILES,
  RUN_ID,
  createRun,
  listRuns,
  projectKey,
  resolveRun,
  teamworkDataDir,
} from "../plugins/opencode-teamwork/run-store.ts"
import { registerRunTool } from "../plugins/opencode-teamwork/tools/run.ts"
import { peerFileId, registerPeerTool } from "../plugins/opencode-teamwork/tools/peer.ts"
import { fencedSessions, isSessionFenced } from "../plugins/opencode-teamwork/subagent-hooks.ts"
import { registerTool } from "./tool-registry.mjs"
import {
  READ_ONLY_LEAF_ROLES,
  SPEC_ONLY_FILES,
  SPEC_ONLY_ROLES,
  registerPermissionHooks,
} from "../plugins/opencode-teamwork/permissions.ts"

const base = mkdtempSync(join(tmpdir(), "teamwork-run-store-"))
const xdg = join(base, "xdg")
const home = join(base, "home")
mkdirSync(home, { recursive: true })

const savedEnv = {
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
}
process.env.XDG_DATA_HOME = xdg
process.env.HOME = home
process.env.USERPROFILE = home
process.env.XDG_CONFIG_HOME = join(home, ".config")

function compareLex(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

async function runSequential(items, fn, index = 0) {
  if (index >= items.length) return
  await fn(items[index], index)
  return runSequential(items, fn, index + 1)
}

/** Relative paths of every entry under `dir` (files and dirs), sorted. */
function listTree(dir) {
  const out = []
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      out.push(relative(dir, full))
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(full)
    }
  }
  visit(dir)
  return out.sort(compareLex)
}

let passed = 0
let failed = 0

async function runCase(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}: ${err?.stack || err}`)
  }
}

try {
  console.log("test-run-store:")

  await runCase("teamworkDataDir honours XDG_DATA_HOME", () => {
    assert.equal(teamworkDataDir(), join(xdg, "opencode", "teamwork"))
  })

  await runCase("projectKey is a stable 12-char sha256 prefix of realpathSync(root)", () => {
    const root = mkdtempSync(join(base, "key-root-"))
    const key = projectKey(root)
    assert.match(key, /^[0-9a-f]{12}$/)
    const expected = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 12)
    assert.equal(key, expected)
    assert.equal(projectKey(root), key)

    const other = mkdtempSync(join(base, "key-root-other-"))
    assert.notEqual(projectKey(other), key)
  })

  await runCase("createRun writes ORIGINAL_REQUEST.md verbatim under XDG only, mode 0o700", () => {
    const root = mkdtempSync(join(base, "run-root-"))
    const requestText = "Milestone 3 request\nsecond line — ünïcode ✓\nno trailing change"
    const ref = createRun(root, requestText)

    assert.match(ref.runId, RUN_ID)
    const expectedDir = join(realpathSync(teamworkDataDir()), projectKey(root), ref.runId)
    assert.equal(ref.runDir, expectedDir)
    assert.equal(ref.paths.request, join(expectedDir, RUN_FILES.request))
    assert.equal(ref.paths.spec, join(expectedDir, RUN_FILES.spec))
    assert.equal(ref.paths.peers, join(expectedDir, RUN_FILES.peers))
    assert.equal(ref.paths.gateResult, join(expectedDir, RUN_FILES.gateResult))

    // Bytes, not just string equality.
    assert.deepEqual(readFileSync(ref.paths.request), Buffer.from(requestText, "utf8"))
    // POSIX records permission bits; Windows reports ACL-derived modes, so the
    // 0o700 assertion is only meaningful off Windows (CI containment windows).
    if (process.platform !== "win32") {
      assert.equal(statSync(ref.runDir).mode & 0o777, 0o700)
    }

    // Nothing may appear under the target repo root.
    assert.deepEqual(listTree(root), [])
  })

  await runCase("createRun records the optional root session id", () => {
    const root = mkdtempSync(join(base, "session-root-"))
    const ref = createRun(root, "with session", "ses_root_123")
    const meta = JSON.parse(readFileSync(join(ref.runDir, ".meta.json"), "utf8"))
    assert.equal(meta.rootSessionId, "ses_root_123")
    assert.equal(meta.runId, ref.runId)
  })

  await runCase("resolveRun returns the created run and refuses traversal/absolute ids", () => {
    const root = mkdtempSync(join(base, "resolve-root-"))
    const ref = createRun(root, "resolve me")
    const resolved = resolveRun(root, ref.runId)
    assert.equal(resolved.runDir, ref.runDir)
    assert.equal(resolved.paths.request, ref.paths.request)

    for (const bad of ["..", "../evil", "/etc", "20260101-000000-../evil", "not-a-run", "20260101-000000-OK"]) {
      assert.throws(() => resolveRun(root, bad), /run-store: refused|does not exist/, `expected refusal for ${bad}`)
    }
  })

  await runCase("resolveRun refuses a symlinked run dir and a run under another project key", () => {
    const root = mkdtempSync(join(base, "symlink-root-"))
    const projectDir = join(teamworkDataDir(), projectKey(root))
    mkdirSync(projectDir, { recursive: true })
    const outside = mkdtempSync(join(base, "outside-"))
    const linkName = "20200101-000000-link"
    try {
      symlinkSync(outside, join(projectDir, linkName), "dir")
    } catch (err) {
      console.log(`  SKIP symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (existsSync(join(projectDir, linkName))) {
      assert.throws(() => resolveRun(root, linkName), /symlink/)
    }

    const otherRoot = mkdtempSync(join(base, "other-root-"))
    const other = createRun(otherRoot, "other project")
    assert.throws(() => resolveRun(root, other.runId), /does not exist/)
  })

  await runCase("refuses a symlinked projectKey dir pointing outside dataDir (create/resolve/list)", () => {
    const root = mkdtempSync(join(base, "pk-symlink-root-"))
    const outside = mkdtempSync(join(base, "pk-symlink-outside-"))
    mkdirSync(teamworkDataDir(), { recursive: true })
    const projectDir = join(teamworkDataDir(), projectKey(root))
    symlinkSync(outside, projectDir, "dir")

    // createRun must fail closed before traversing the planted link.
    assert.throws(() => createRun(root, "payload"), /refused project dir/)
    assert.deepEqual(listTree(outside), [], "nothing may be written through the symlinked project dir")
    assert.deepEqual(listTree(root), [], "the target repo root must stay empty")

    // An existing run reached through the linked project dir must be refused.
    const outsideRunId = "20200101-000000-out"
    mkdirSync(join(outside, outsideRunId), { mode: 0o700 })
    writeFileSync(join(outside, outsideRunId, RUN_FILES.request), "outside\n")
    assert.throws(() => resolveRun(root, outsideRunId), /refused project dir/)

    // listRuns must never enumerate runs behind the refused project dir.
    const runs = listRuns(root)
    assert.equal(runs.some((run) => run.runId === outsideRunId), false)
    assert.deepEqual(runs, [])
  })

  await runCase("refuses a projectKey symlink aimed at the target repo root", () => {
    const root = mkdtempSync(join(base, "pk-repo-root-"))
    mkdirSync(teamworkDataDir(), { recursive: true })
    const projectDir = join(teamworkDataDir(), projectKey(root))
    symlinkSync(root, projectDir, "dir")

    assert.throws(() => createRun(root, "pollute the repo"), /refused project dir/)
    assert.deepEqual(listTree(root), [], "no run dir may appear in the target repository")
  })

  await runCase("refuses a non-directory projectKey entry", () => {
    const root = mkdtempSync(join(base, "pk-file-root-"))
    mkdirSync(teamworkDataDir(), { recursive: true })
    const projectDir = join(teamworkDataDir(), projectKey(root))
    writeFileSync(projectDir, "not a directory\n")

    assert.throws(() => createRun(root, "blocked"), /refused project dir/)
    assert.throws(() => resolveRun(root, "20200101-000000-any"), /refused project dir/)
    assert.deepEqual(listRuns(root), [])
    assert.deepEqual(listTree(root), [])
  })

  await runCase("listRuns returns newest-first with SPEC/PEERS/GATE_RESULT flags", () => {
    const root = mkdtempSync(join(base, "list-root-"))
    const projectDir = join(teamworkDataDir(), projectKey(root))
    mkdirSync(projectDir, { recursive: true })

    const ids = [
      "20260101-000000-aaa",
      "20260102-000000-bbb",
      "20260103-000000-ccc",
      "20260104-000000-ddd",
    ]
    for (const id of ids) mkdirSync(join(projectDir, id), { mode: 0o700 })
    writeFileSync(join(projectDir, ids[0], RUN_FILES.spec), "# SPEC\n")
    writeFileSync(join(projectDir, ids[2], RUN_FILES.peers), "| peer |\n")
    writeFileSync(join(projectDir, ids[2], RUN_FILES.gateResult), "PASS\n")

    // A non-directory and a symlinked dir with run-shaped names must be skipped.
    writeFileSync(join(projectDir, "20260105-000000-file"), "not a run")
    const outside = mkdtempSync(join(base, "list-outside-"))
    try {
      symlinkSync(outside, join(projectDir, "20260106-000000-sym"), "dir")
    } catch (err) {
      console.log(`  SKIP list symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }

    const runs = listRuns(root)
    assert.deepEqual(
      runs.map((run) => run.runId),
      ["20260104-000000-ddd", "20260103-000000-ccc", "20260102-000000-bbb", "20260101-000000-aaa"],
    )

    const byId = new Map(runs.map((run) => [run.runId, run]))
    assert.equal(byId.get(ids[0]).hasSpec, true)
    assert.equal(byId.get(ids[0]).hasPeers, false)
    assert.equal(byId.get(ids[0]).hasGateResult, false)
    assert.equal(byId.get(ids[2]).hasSpec, false)
    assert.equal(byId.get(ids[2]).hasPeers, true)
    assert.equal(byId.get(ids[2]).hasGateResult, true)
    assert.equal(byId.get(ids[1]).hasSpec, false)

    const missingRoot = mkdtempSync(join(base, "list-missing-"))
    assert.deepEqual(listRuns(missingRoot), [])
  })

  await runCase("listRuns flags ignore symlinked artifacts (non-follow, regular file only)", () => {
    const root = mkdtempSync(join(base, "list-flags-root-"))
    const projectDir = join(teamworkDataDir(), projectKey(root))
    mkdirSync(projectDir, { recursive: true })
    const outside = mkdtempSync(join(base, "list-flags-outside-"))
    writeFileSync(join(outside, "SPEC.md"), "# outside spec\n")
    writeFileSync(join(outside, "GATE_RESULT.md"), "PASS\n")

    const id = "20260107-000000-sym"
    mkdirSync(join(projectDir, id), { mode: 0o700 })
    let linked = false
    try {
      symlinkSync(join(outside, "SPEC.md"), join(projectDir, id, RUN_FILES.spec), "file")
      symlinkSync(join(outside, "GATE_RESULT.md"), join(projectDir, id, RUN_FILES.gateResult), "file")
      linked = true
    } catch (err) {
      console.log(`  SKIP list flag symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }

    const runs = listRuns(root)
    const entry = runs.find((run) => run.runId === id)
    assert.ok(entry, "the run dir itself is still listed")
    if (linked) {
      assert.equal(entry.hasSpec, false, "a symlinked SPEC.md must not report hasSpec")
      assert.equal(entry.hasGateResult, false, "a symlinked GATE_RESULT.md must not report hasGateResult")
    }

    // A regular file still counts.
    writeFileSync(join(projectDir, id, RUN_FILES.peers), "| peer |\n")
    const refreshed = listRuns(root).find((run) => run.runId === id)
    assert.equal(refreshed.hasPeers, true)
  })

  await runCase("permission maps match the brief's role lists", () => {
    assert.deepEqual(
      [...READ_ONLY_LEAF_ROLES].sort((a, b) => a.localeCompare(b)),
      [
        "challenger",
        "dependency",
        "doc-reviewer",
        "interviewer",
        "optimizer-analyst",
        "optimizer-critic",
        "optimizer-evaluator",
        "optimizer-victory-auditor",
        "proposer",
        "referee",
        "reviewer",
        "spec-reviewer",
      ].sort((a, b) => a.localeCompare(b)),
    )
    assert.deepEqual([...SPEC_ONLY_ROLES].sort((a, b) => a.localeCompare(b)), ["optimizer-clarifier", "spec-miner"].sort((a, b) => a.localeCompare(b)))
    assert.deepEqual(
      [...SPEC_ONLY_FILES].sort((a, b) => a.localeCompare(b)),
      ["BASELINE_METRICS.json", "SPEC.md", "TARGET_SPEC.json"].sort((a, b) => a.localeCompare(b)),
    )
  })

  await runCase("permission hook denies read-only edit/subagent and allows builder edit", async () => {
    const root = mkdtempSync(join(base, "perm-root-"))
    const ref = createRun(root, "permission run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    const seenSessions = []
    await registerPermissionHooks(ctx, (sessionID) => {
      seenSessions.push(sessionID)
      return [ref.runDir]
    })

    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, "evaluate")

    async function evaluate(agent, action, resources) {
      const ev = { sessionID: "ses_perm", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    const repoFile = join(root, "src", "index.ts")

    const reviewerEdit = await evaluate("team/reviewer", "edit", [repoFile])
    assert.equal(reviewerEdit.effect, "deny")
    assert.match(reviewerEdit.message, /read-only/)

    const reviewerSubagent = await evaluate("team/reviewer", "subagent", [])
    assert.equal(reviewerSubagent.effect, "deny")

    const bareReviewer = await evaluate("challenger", "edit", [repoFile])
    assert.equal(bareReviewer.effect, "deny")

    const builderEdit = await evaluate("team/implementer", "edit", [repoFile])
    assert.notEqual(builderEdit.effect, "deny")

    const reviewerShell = await evaluate("team/reviewer", "shell", [])
    assert.notEqual(reviewerShell.effect, "deny")
    assert.equal(seenSessions.length, 0, "read-only deny must not need the active run dirs")
  })

  await runCase("spec-only roles may edit the three spec files inside the run dir only", async () => {
    const root = mkdtempSync(join(base, "spec-root-"))
    const ref = createRun(root, "spec permission run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    const seenSessions = []
    await registerPermissionHooks(ctx, (sessionID) => {
      seenSessions.push(sessionID)
      return [ref.runDir]
    })
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_spec", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    const specEdit = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "SPEC.md")])
    assert.notEqual(specEdit.effect, "deny")

    const targetEdit = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "TARGET_SPEC.json")])
    assert.notEqual(targetEdit.effect, "deny")

    const metricsEdit = await evaluate("team/optimizer-clarifier", "edit", [join(ref.runDir, "BASELINE_METRICS.json")])
    assert.notEqual(metricsEdit.effect, "deny")

    // A string resource (not an array) and a `{ path }` object are both accepted.
    const stringResource = await evaluate("team/spec-miner", "edit", join(ref.runDir, "SPEC.md"))
    assert.notEqual(stringResource.effect, "deny")
    const objectResource = await evaluate("team/spec-miner", "edit", [{ path: join(ref.runDir, "SPEC.md") }])
    assert.notEqual(objectResource.effect, "deny")

    // Defence in depth: a nested object naming a second path is denied, not ignored.
    const nestedPath = await evaluate("team/spec-miner", "edit", [
      { path: join(ref.runDir, "SPEC.md"), extra: { path: join(root, "README.md") } },
    ])
    assert.equal(nestedPath.effect, "deny")
    assert.match(nestedPath.message, /may only edit/)

    const outsideRepo = await evaluate("team/spec-miner", "edit", [join(root, "README.md")])
    assert.equal(outsideRepo.effect, "deny")

    const otherFile = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "notes.txt")])
    assert.equal(otherFile.effect, "deny")

    const subagent = await evaluate("team/spec-miner", "subagent", [])
    assert.equal(subagent.effect, "deny")

    assert.ok(seenSessions.every((id) => id === "ses_spec"))
    assert.ok(seenSessions.length >= 1)
  })

  await runCase("spec-only edit is denied with no active run dir or a symlink escape", async () => {
    const root = mkdtempSync(join(base, "spec-escape-root-"))
    const ref = createRun(root, "escape run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    let activeDirs = []
    await registerPermissionHooks(ctx, () => activeDirs)
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_escape", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    const noDirs = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "SPEC.md")])
    assert.equal(noDirs.effect, "deny")

    activeDirs = [ref.runDir]
    const outsideFile = join(base, "secret.txt")
    writeFileSync(outsideFile, "secret\n")
    const link = join(ref.runDir, "SPEC.md")
    let linked = false
    try {
      symlinkSync(outsideFile, link, "file")
      linked = true
    } catch (err) {
      console.log(`  SKIP spec symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      const escaped = await evaluate("team/spec-miner", "edit", [link])
      assert.equal(escaped.effect, "deny")
    }
  })

  await runCase("spec-only edit allows a legitimate missing and existing SPEC.md", async () => {
    const root = mkdtempSync(join(base, "spec-legit-root-"))
    const ref = createRun(root, "legit spec run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_legit", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    // Missing spec file directly inside the active run dir is allowed.
    const missing = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "SPEC.md")])
    assert.notEqual(missing.effect, "deny")
    assert.equal(existsSync(join(ref.runDir, "SPEC.md")), false)

    // An existing regular spec file directly inside the run dir is allowed.
    writeFileSync(join(ref.runDir, "SPEC.md"), "# SPEC\n")
    const present = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "SPEC.md")])
    assert.notEqual(present.effect, "deny")
  })

  await runCase("spec-only edit denies an intermediate symlink for a missing target (no outside write)", async () => {
    const root = mkdtempSync(join(base, "spec-intermediate-root-"))
    const ref = createRun(root, "intermediate symlink run")
    const outside = mkdtempSync(join(base, "spec-intermediate-outside-"))
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_intermediate", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    // R/evil -> /outside, then a *missing* R/evil/TARGET_SPEC.json.
    let linked = false
    try {
      symlinkSync(outside, join(ref.runDir, "evil"), "dir")
      linked = true
    } catch (err) {
      console.log(`  SKIP intermediate symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    const outsideTarget = join(outside, "TARGET_SPEC.json")
    if (linked) {
      const ev = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "evil", "TARGET_SPEC.json")])
      assert.equal(ev.effect, "deny")
      // Simulate the host write that would follow an "allow".
      if (ev.effect !== "deny") writeFileSync(outsideTarget, "leaked\n")
      assert.equal(existsSync(outsideTarget), false, "no file may be created outside the run dir")
    }
    assert.deepEqual(listTree(root), [], "the target repo root must stay empty")
  })

  await runCase("spec-only edit denies a dangling final symlink and an existing final symlink", async () => {
    const root = mkdtempSync(join(base, "spec-final-root-"))
    const ref = createRun(root, "final symlink run")
    const outside = mkdtempSync(join(base, "spec-final-outside-"))
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_final", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    // Dangling final symlink: R/SPEC.md -> /outside/new.md (target does not exist).
    let dangling = false
    try {
      symlinkSync(join(outside, "new.md"), join(ref.runDir, "SPEC.md"), "file")
      dangling = true
    } catch (err) {
      console.log(`  SKIP dangling symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (dangling) {
      const ev = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "SPEC.md")])
      assert.equal(ev.effect, "deny")
      assert.equal(existsSync(join(outside, "new.md")), false)
    }

    // Existing final symlink: R/TARGET_SPEC.json -> /outside/real.json.
    rmSync(join(ref.runDir, "SPEC.md"), { force: true })
    writeFileSync(join(outside, "real.json"), "{}\n")
    let existing = false
    try {
      symlinkSync(join(outside, "real.json"), join(ref.runDir, "TARGET_SPEC.json"), "file")
      existing = true
    } catch (err) {
      console.log(`  SKIP existing symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (existing) {
      const ev = await evaluate("team/spec-miner", "edit", [join(ref.runDir, "TARGET_SPEC.json")])
      assert.equal(ev.effect, "deny")
    }
  })

  await runCase("refuses an XDG data dir inside the target repo and writes nothing", () => {
    const root = mkdtempSync(join(base, "xdg-inside-root-"))
    const insideXdg = join(root, "xdg-data")
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = insideXdg
    try {
      assert.throws(() => createRun(root, "must not land in the repo"), /inside the target repository/)
      assert.deepEqual(listTree(root), [], "no xdg dir or run may be created under the repo")
      assert.deepEqual(listRuns(root), [])
      assert.throws(() => resolveRun(root, "20200101-000000-any"), /inside the target repository/)
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
    }
  })

  await runCase("refuses an XDG sibling '<root>/..xdg' and writes nothing under the repo", () => {
    const root = mkdtempSync(join(base, "xdg-dotdot-root-"))
    const dotdotXdg = join(root, "..xdg")
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = dotdotXdg
    try {
      let message = ""
      try {
        createRun(root, "must not land under the repo")
        assert.fail("createRun must refuse an XDG dir whose name only begins with '..'")
      } catch (err) {
        message = err?.message || String(err)
        assert.match(message, /inside the target repository/)
      }
      console.log(`  DENY XDG_DATA_HOME=${dotdotXdg}: ${message}`)
      assert.equal(existsSync(dotdotXdg), false, "the ..xdg sibling must not be created")
      assert.deepEqual(listTree(root), [], "the target repo tree must contain no ..xdg entry")
      assert.deepEqual(readdirSync(root), [], "the repo root must contain no new entries")
      assert.deepEqual(listRuns(root), [])
      assert.throws(() => resolveRun(root, "20200101-000000-any"), /inside the target repository/)
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
    }
  })

  await runCase("writable leaves deny subagent in code (ALL_LEAF_ROLES)", async () => {
    const root = mkdtempSync(join(base, "leaf-subagent-root-"))
    const ref = createRun(root, "leaf subagent run")
    const { ALL_LEAF_ROLES } = await import("../plugins/opencode-teamwork/permissions.ts")
    const registered = []
    const ctx = { permission: { hook(name, fn) { registered.push({ name, fn }) } } }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_leaf", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }
    assert.ok(ALL_LEAF_ROLES.includes("optimizer-evaluator"), "ALL_LEAF_ROLES must include optimizer-evaluator")
    await runSequential(
      ["implementer", "test-writer", "doc-synthesizer", "optimizer-bootstrapper", "optimizer-worker", "proof-worker"],
      async (leaf) => {
        assert.ok(ALL_LEAF_ROLES.includes(leaf), `${leaf} must be in ALL_LEAF_ROLES`)
        const ev = await evaluate(`team/${leaf}`, "subagent", [])
        assert.equal(ev.effect, "deny", `${leaf} subagent must be denied in code`)
      },
    )
    const evalDeny = await evaluate("team/optimizer-evaluator", "edit", [join(root, "src", "x.ts")])
    assert.equal(evalDeny.effect, "deny", "optimizer-evaluator edit must be denied in code")
    const evalSub = await evaluate("team/optimizer-evaluator", "subagent", [])
    assert.equal(evalSub.effect, "deny", "optimizer-evaluator subagent must be denied in code")
  })

  await runCase("agent-absent evaluation falls back to ctx.session.get", async () => {
    const root = mkdtempSync(join(base, "absent-agent-root-"))
    const ref = createRun(root, "absent agent run")
    const registered = []
    const ctx = {
      permission: { hook(name, fn) { registered.push({ name, fn }) } },
      session: { get: async ({ sessionID }) => (sessionID === "ses_absent" ? { agent: "team/implementer" } : undefined) },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const ev = { sessionID: "ses_absent", action: "subagent", resources: [] }
    await registered[0].fn(ev)
    assert.equal(ev.effect, "deny", "absent agent resolving to implementer must deny subagent via fallback")
    const unknown = { sessionID: "ses_unknown", action: "subagent", resources: [] }
    await registered[0].fn(unknown)
    assert.notEqual(unknown.effect, "deny", "unresolvable absent agent must not deny")
  })

  await runCase("registerPermissionHooks fails closed without ctx.permission.hook", async () => {
    await assert.rejects(registerPermissionHooks({}, () => []), /permission API unavailable/)
    await assert.rejects(registerPermissionHooks({ permission: {} }, () => []), /permission API unavailable/)
  })

  await runCase("spec-only edit denies raw '..' collapse through an intermediate symlink (no outside write)", async () => {
    const root = mkdtempSync(join(base, "spec-dotdot-root-"))
    mkdirSync(join(root, "src"), { recursive: true })
    const ref = createRun(root, "dotdot collapse run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_dotdot", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    // R/evil -> <root>/src, so the kernel resolves R/evil/../SPEC.md to
    // <root>/SPEC.md even though a lexical collapse would read R/SPEC.md.
    let linked = false
    try {
      symlinkSync(join(root, "src"), join(ref.runDir, "evil"), "dir")
      linked = true
    } catch (err) {
      console.log(`  SKIP dotdot symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    assert.deepEqual(listTree(root), ["src"], "the fixture must only add src/")

    if (linked) {
      // Literal concatenation, never join(): join() would lexically eat the "..".
      const raw = `${ref.runDir}/evil/../SPEC.md`
      const missing = await evaluate("team/spec-miner", "edit", [raw])
      console.log(`  DENY evil/../SPEC.md (missing final): ${missing.effect} — ${missing.message}`)
      assert.equal(missing.effect, "deny")
      if (missing.effect !== "deny") writeFileSync(join(root, "SPEC.md"), "LEAKED")
      assert.equal(existsSync(join(root, "SPEC.md")), false, "the exploit target must not be created")

      // Existing final: the pre-existing file must be left byte-identical.
      writeFileSync(join(root, "SPEC.md"), "ORIGINAL")
      const existing = await evaluate("team/spec-miner", "edit", [`${ref.runDir}/evil/../SPEC.md`])
      assert.equal(existing.effect, "deny")
      assert.equal(readFileSync(join(root, "SPEC.md"), "utf8"), "ORIGINAL")
    }
  })

  await runCase("spec-only edit denies R/link/../BASELINE_METRICS.json", async () => {
    const root = mkdtempSync(join(base, "spec-dotdot-metrics-root-"))
    mkdirSync(join(root, "outside"), { recursive: true })
    const ref = createRun(root, "dotdot metrics run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_dotdot_metrics", agent, action, resources }
      await registered[0].fn(ev)
      return ev
    }

    let linked = false
    try {
      symlinkSync(join(root, "outside"), join(ref.runDir, "link"), "dir")
      linked = true
    } catch (err) {
      console.log(`  SKIP dotdot metrics fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      const ev = await evaluate("team/spec-miner", "edit", [`${ref.runDir}/link/../BASELINE_METRICS.json`])
      assert.equal(ev.effect, "deny")
      assert.equal(existsSync(join(root, "BASELINE_METRICS.json")), false)
    }
  })

  await runCase("spec-only edit denies '.', '..', empty and relative raw segments", async () => {
    const root = mkdtempSync(join(base, "spec-segments-root-"))
    const ref = createRun(root, "raw segment run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (action, resources) => {
      const ev = { sessionID: "ses_segments", agent: "team/spec-miner", action, resources }
      await registered[0].fn(ev)
      return ev
    }

    const bads = [
      `${ref.runDir}/./SPEC.md`,
      `${ref.runDir}/sub/../SPEC.md`,
      `${ref.runDir}//SPEC.md`,
      `${ref.runDir}/SPEC.md/`,
      "SPEC.md",
      "../SPEC.md",
    ]
    await runSequential(bads, async (raw) => {
      const ev = await evaluate("edit", [raw])
      assert.equal(ev.effect, "deny", `expected deny for raw resource ${JSON.stringify(raw)}`)
    })
  })

  await runCase("spec-only edit denies a symlinked active run dir", async () => {
    const realRun = mkdtempSync(join(base, "spec-realrun-"))
    writeFileSync(join(realRun, "SPEC.md"), "# real spec\n")
    const linkRun = join(base, "spec-linked-run")
    let linked = false
    try {
      symlinkSync(realRun, linkRun, "dir")
      linked = true
    } catch (err) {
      console.log(`  SKIP symlinked run dir fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [linkRun])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_symlink_run", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    if (linked) {
      const viaLink = await evaluate([join(linkRun, "SPEC.md")])
      assert.equal(viaLink.effect, "deny")
      // Even a resource naming the real path must be refused when the *active
      // run dir* itself is supplied as a symlink.
      const viaReal = await evaluate([join(realRun, "SPEC.md")])
      assert.equal(viaReal.effect, "deny")
    }
  })

  await runCase("spec-only edit denies a multi-key resource object unless every path validates", async () => {
    const root = mkdtempSync(join(base, "spec-multikey-root-"))
    const ref = createRun(root, "multi-key run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_multikey", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    const legit = join(ref.runDir, "SPEC.md")
    const outside = join(root, "evil.txt")
    const ev = await evaluate([{ path: legit, uri: outside }])
    console.log(`  DENY multi-key {path:<legit>, uri:<outside>}: ${ev.effect} — ${ev.message}`)
    assert.equal(ev.effect, "deny")
    if (ev.effect !== "deny") writeFileSync(outside, "LEAKED")
    assert.equal(existsSync(outside), false, "the outside value must not be authorized")

    // All path-like values inside the run dir are validated and allowed.
    const both = await evaluate([{ path: legit, uri: join(ref.runDir, "TARGET_SPEC.json") }])
    assert.notEqual(both.effect, "deny")
  })

  await runCase("spec-only edit allows legitimate missing and existing regular spec artifacts", async () => {
    const root = mkdtempSync(join(base, "spec-legit-all-root-"))
    const ref = createRun(root, "legit all run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_legit_all", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    await runSequential(SPEC_ONLY_FILES, async (name) => {
      const missing = await evaluate([join(ref.runDir, name)])
      assert.notEqual(missing.effect, "deny", `missing ${name} must be allowed`)
    })

    for (const name of SPEC_ONLY_FILES) writeFileSync(join(ref.runDir, name), `${name}\n`)
    await runSequential(SPEC_ONLY_FILES, async (name) => {
      const present = await evaluate([join(ref.runDir, name)])
      assert.notEqual(present.effect, "deny", `existing regular ${name} must be allowed`)
    })
  })

  await runCase("spec-only edit denies a hardlinked final target (nlink > 1)", async () => {
    const root = mkdtempSync(join(base, "spec-hardlink-root-"))
    const outside = mkdtempSync(join(base, "spec-hardlink-outside-"))
    const ref = createRun(root, "hardlink run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_hardlink", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    const source = join(outside, "payload.txt")
    writeFileSync(source, "payload\n")
    let linked = false
    try {
      linkSync(source, join(ref.runDir, "SPEC.md"))
      linked = true
    } catch (err) {
      console.log(`  SKIP hardlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      assert.equal(statSync(join(ref.runDir, "SPEC.md")).nlink > 1, true)
      const ev = await evaluate([join(ref.runDir, "SPEC.md")])
      assert.equal(ev.effect, "deny")
    }
  })
  await runCase("spec-only edit denies a backslash-in-filename symlink (POSIX separator only)", async () => {
    if (sep !== "/") {
      console.log("  SKIP backslash-filename fixture only meaningful on POSIX")
      return
    }
    const root = mkdtempSync(join(base, "spec-backslash-root-"))
    const outside = mkdtempSync(join(base, "spec-backslash-outside-"))
    const ref = createRun(root, "backslash run")
    const outsideTarget = join(outside, "SPEC.md")
    writeFileSync(outsideTarget, "ORIGINAL-OUTSIDE\n")
    const before = readFileSync(outsideTarget)

    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_backslash", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    // R/evil is a real directory, and R/evil\SPEC.md is ONE filename containing
    // a literal backslash that is a symlink to outside/SPEC.md. A [\\/] split
    // would see "evil" + "SPEC.md" and walk a safe missing file; the kernel
    // follows the symlink and overwrites outside/SPEC.md.
    mkdirSync(join(ref.runDir, "evil"))
    let linked = false
    try {
      symlinkSync(outsideTarget, join(ref.runDir, String.raw`evil\SPEC.md`), "file")
      linked = true
    } catch (err) {
      console.log(`  SKIP backslash symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      const raw = `${ref.runDir}/` + String.raw`evil\SPEC.md`
      const ev = await evaluate([raw])
      console.log("  DENY backslash symlink R/evil" + String.raw`\SPEC.md` + ": " + ev.effect + " — " + ev.message)
      assert.equal(ev.effect, "deny")
      // Simulate the host write that would follow an "allow".
      if (ev.effect !== "deny") writeFileSync(raw, "LEAKED\n")
      assert.deepEqual(readFileSync(outsideTarget), before, "outside/SPEC.md must stay byte-identical")
    }
    assert.deepEqual(listTree(root), [], "the target repo root must stay empty")
  })

  await runCase("spec-only edit denies a raw backslash run-dir escape and creates nothing", async () => {
    if (sep !== "/") {
      console.log("  SKIP raw backslash run-dir fixture only meaningful on POSIX")
      return
    }
    const root = mkdtempSync(join(base, "spec-raw-backslash-root-"))
    const ref = createRun(root, "raw backslash run")
    const projectDir = join(teamworkDataDir(), projectKey(root))

    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_raw_backslash", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    // R\SPEC.md joins the run dir and SPEC.md with a backslash; the kernel would
    // create <projectDir>/<runId>\SPEC.md, a sibling of the active run dir.
    const raw = `${ref.runDir}` + String.raw`\SPEC.md`
    const ev = await evaluate([raw])
    console.log("  DENY raw R" + String.raw`\SPEC.md` + ": " + ev.effect + " — " + ev.message)
    assert.equal(ev.effect, "deny")
    if (ev.effect !== "deny") writeFileSync(raw, "LEAKED\n")
    assert.equal(existsSync(raw), false, "no sibling file may be created outside the run dir")
    assert.deepEqual(
      [...readdirSync(projectDir)].sort(compareLex),
      [ref.runId],
      "the project dir must contain only the real run dir",
    )
  })

  await runCase("spec-only edit treats an in-run backslash filename by basename, not as a separator", async () => {
    if (sep !== "/") {
      console.log("  SKIP in-run backslash filename only meaningful on POSIX")
      return
    }
    const root = mkdtempSync(join(base, "spec-backslash-name-root-"))
    const ref = createRun(root, "backslash name run")
    const registered = []
    const ctx = {
      permission: {
        hook(name, fn) {
          registered.push({ name, fn })
        },
      },
    }
    await registerPermissionHooks(ctx, () => [ref.runDir])
    const evaluate = async (resources) => {
      const ev = { sessionID: "ses_backslash_name", agent: "team/spec-miner", action: "edit", resources }
      await registered[0].fn(ev)
      return ev
    }

    // A real regular file named "weird\name" inside the run dir: not an allowed
    // basename, so it must be denied (never split into "weird" + "name").
    const weird = join(ref.runDir, String.raw`weird\name`)
    writeFileSync(weird, "not a spec\n")
    const denied = await evaluate([weird])
    console.log("  DENY in-run backslash filename R/weird" + String.raw`\name` + ": " + denied.effect + " — " + denied.message)
    assert.equal(denied.effect, "deny")

    // Legitimate SPEC.md (missing then existing) still allowed.
    const missing = await evaluate([join(ref.runDir, "SPEC.md")])
    assert.notEqual(missing.effect, "deny")
    writeFileSync(join(ref.runDir, "SPEC.md"), "# SPEC\n")
    const present = await evaluate([join(ref.runDir, "SPEC.md")])
    assert.notEqual(present.effect, "deny")
  })

  await runCase("teamwork_peer refuses a dangling inbox symlink and a dangling PEERS.md", async () => {
    const root = mkdtempSync(join(base, "peer-dangle-root-"))
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root })
    const ref = createRun(root, "peer dangle run")
    const registered = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: "alice" })
    assert.match(registered.content, /Registered peer alice/)
    const peersDir = join(ref.runDir, "peers")
    const inbox = join(peersDir, `${peerFileId("alice")}.jsonl`)

    const hello = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, role: "sentinel", to: "alice", message: "hello" })
    assert.match(hello.content, /Sent message/)

    // Replace the real inbox with a dangling symlink: send must refuse (not
    // follow the link and create the target) and read must refuse too.
    rmSync(inbox, { force: true })
    const victim = join(base, `victim-inbox-${ref.runId}.jsonl`)
    assert.equal(existsSync(victim), false)
    let linked = false
    try {
      symlinkSync(victim, inbox, "file")
      linked = true
    } catch (err) {
      console.log(`  SKIP inbox symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      const denied = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, role: "sentinel", to: "alice", message: "evil" })
      assert.match(denied.content, /refused/, `a dangling inbox symlink must be refused: ${denied.content}`)
      assert.equal(existsSync(victim), false, "the symlink target must not be created by send")
      const readDenied = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: "alice" })
      assert.match(readDenied.content, /refused/, `a dangling inbox symlink must be refused on read: ${readDenied.content}`)
      rmSync(inbox, { force: true })
      const again = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, role: "sentinel", to: "alice", message: "back" })
      assert.match(again.content, /Sent message/, "send must work again once the link is removed")
    }

    // A dangling PEERS.md symlink must be refused (never read as an empty table).
    rmSync(ref.paths.peers, { force: true })
    let peersLinked = false
    try {
      symlinkSync(join(base, `nope-peers-${ref.runId}.md`), ref.paths.peers, "file")
      peersLinked = true
    } catch (err) {
      console.log(`  SKIP PEERS.md symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (peersLinked) {
      const listed = await tools.teamwork_peer.execute({ action: "list", runId: ref.runId })
      assert.match(listed.content, /refused/, `a dangling PEERS.md must be refused: ${listed.content}`)
    }
  })

  await runCase("teamwork_peer recovers a stale lock and refuses a symlinked lock", async () => {
    const root = mkdtempSync(join(base, "peer-lock-root-"))
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root })
    const ref = createRun(root, "peer lock run")
    const first = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: "bob" })
    assert.match(first.content, /Registered peer bob/)
    const lock = `${ref.paths.peers}.lock`

    // A dead pid proves the holder is gone even if the mtime were fresh.
    const probe = spawnSync(process.execPath, ["--eval", ""])
    let deadPid = 123456789
    try {
      process.kill(probe.pid, 0)
    } catch (err) {
      if (err?.code === "ESRCH") deadPid = probe.pid
    }
    writeFileSync(lock, JSON.stringify({ pid: deadPid, createdAt: Date.now() - 60_000 }))
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    const recovered = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: "carol" })
    assert.match(recovered.content, /Registered peer carol/, `a stale lock must be recovered: ${recovered.content}`)
    assert.equal(existsSync(lock), false, "the lock must be released after registration")
    const listed = await tools.teamwork_peer.execute({ action: "list", runId: ref.runId })
    assert.match(listed.content, /bob/)
    assert.match(listed.content, /carol/)

    // A lock path that is a symlink to a live file must be refused, never unlinked.
    const lockTarget = join(base, `lock-target-${ref.runId}`)
    writeFileSync(lockTarget, "live holder\n")
    let lockLinked = false
    try {
      symlinkSync(lockTarget, lock, "file")
      lockLinked = true
    } catch (err) {
      console.log(`  SKIP lock symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (lockLinked) {
      const refused = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: "dave" })
      assert.match(refused.content, /refused/, `a symlinked lock must be refused: ${refused.content}`)
      assert.equal(existsSync(lockTarget), true, "the lock target must not be unlinked")
      rmSync(lock, { force: true })
    }
  })

  await runCase("run info ignores a symlinked or oversized .meta.json", async () => {
    const root = mkdtempSync(join(base, "meta-harden-root-"))
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerRunTool(editor, { root })
    const ref = createRun(root, "meta harden", "ses_meta_x")
    const info = await tools.teamwork_run.execute({ action: "info", runId: ref.runId })
    assert.match(info.content, /ses_meta_x/)

    // Oversized metadata is refused (never parsed): no spoofed session or budget.
    // NOTE: the payload is valid JSON past the 64 KiB cap, so only the size
    // bound (not a parse error) can refuse it.
    writeFileSync(
      join(ref.runDir, ".meta.json"),
      JSON.stringify({ runId: ref.runId, rootSessionId: "ses_spoofed", budgetUsd: 999, pad: "x".repeat(70 * 1024) }),
    )
    const capped = await tools.teamwork_run.execute({ action: "info", runId: ref.runId })
    assert.match(capped.content, /Root session: \(none\)/, `an oversized meta must not bind a session: ${capped.content}`)
    assert.match(capped.content, /Budget: \$20/, `an oversized meta must not bind a budget: ${capped.content}`)
    assert.equal(capped.content.includes("ses_spoofed"), false)

    // A symlinked .meta.json is refused the same way.
    const victim = join(base, `victim-meta-${ref.runId}.json`)
    writeFileSync(victim, JSON.stringify({ runId: ref.runId, rootSessionId: "ses_spoofed", budgetUsd: 999 }) + "\n")
    rmSync(join(ref.runDir, ".meta.json"), { force: true })
    let linked = false
    try {
      symlinkSync(victim, join(ref.runDir, ".meta.json"), "file")
      linked = true
    } catch (err) {
      console.log(`  SKIP meta symlink fixture unsupported (${err?.code || err?.message}); recorded`)
    }
    if (linked) {
      const spoofed = await tools.teamwork_run.execute({ action: "info", runId: ref.runId })
      assert.match(spoofed.content, /Root session: \(none\)/, `a symlinked meta must not bind a session: ${spoofed.content}`)
      assert.equal(spoofed.content.includes("ses_spoofed"), false)
    }
  })

  await runCase("W2: pathsLine marks planned vs exists, init attaches inputs, followUp appends safely", async () => {
    const root = mkdtempSync(join(base, "w2-root-"))
    const specFile = join(root, "LARGE_SPEC.md")
    writeFileSync(specFile, "# Large Spec\nline 2\nline 3\n")
    const tools = {}
    registerRunTool({ add: (spec) => registerTool(tools, spec) }, { root })

    const initRes = await tools.teamwork_run.execute(
      { action: "init", request: "Initial goal", inputs: ["LARGE_SPEC.md"] },
      { sessionID: "ses_root_w2" },
    )
    const runId = initRes.content.match(/Initialized run (\S+)/)[1]
    assert.match(initRes.content, /ORIGINAL_REQUEST\.md \(exists\)/)
    assert.match(initRes.content, /SPEC\.md \(planned\)/)
    assert.match(initRes.content, /PEERS\.md \(planned\)/)
    assert.match(initRes.content, /GATE_RESULT\.md \(planned\)/)

    const followRes = await tools.teamwork_run.execute(
      { action: "followUp", runId, request: "Mid-run addition" },
      { sessionID: "ses_root_w2" },
    )
    assert.match(followRes.content, /Appended follow-up/)

    const ref = resolveRun(root, runId)
    const reqText = readFileSync(ref.paths.request, "utf8")
    assert(reqText.includes("Initial goal"))
    assert(reqText.includes("LARGE_SPEC.md"))
    assert(reqText.includes("## Follow-up ("))
    assert(reqText.includes("Mid-run addition"))
  })

  await runCase("W4: status reconciles live session state and stop interrupts + fences grandchildren", async () => {
    const root = mkdtempSync(join(base, "w4-root-"))
    const interrupts = []
    const sessions = {
      ses_root: { id: "ses_root", agent: "team/sentinel", time: { busy: 1000, updated: 2000 } },
      ses_orch: { id: "ses_orch", parentID: "ses_root", agent: "team/swe-orchestrator", time: { busy: 1000, idle: 3000, updated: 3000 }, outcome: "succeeded" },
      ses_grand_old: { id: "ses_grand_old", parentID: "ses_orch", agent: "team/implementer", time: { busy: 1000, updated: 2500 } },
      ses_grand_new: { id: "ses_grand_new", parentID: "ses_orch", agent: "team/implementer", time: { busy: 2600, updated: 2700 } },
      ses_dead: { id: "ses_dead", parentID: "ses_root", agent: "team/reviewer", time: { busy: 1000, idle: 1500, updated: 1500 }, outcome: "failed" },
      ses_unrelated: { id: "ses_unrelated", agent: "team/sentinel", time: { busy: 1000, updated: 1000 } },
    }
    const mockCtx = {
      session: {
        get: async ({ sessionID }) => sessions[sessionID],
        interrupt: async ({ sessionID }) => {
          interrupts.push(sessionID)
        },
      },
    }

    const trackerEntries = [
      { id: "ses_orch", sessionId: "ses_orch", parentSessionId: "ses_root", agent: "team/swe-orchestrator", status: "running", hadArtifactWrite: false },
      { id: "ses_grand_old", sessionId: "ses_grand_old", parentSessionId: "ses_orch", agent: "team/implementer", status: "running" },
      { id: "ses_grand_new", sessionId: "ses_grand_new", parentSessionId: "ses_orch", agent: "team/implementer", status: "running" },
      { id: "ses_dead", sessionId: "ses_dead", parentSessionId: "ses_root", agent: "team/reviewer", status: "running" },
    ]
    const tools = {}
    registerRunTool(
      { add: (spec) => registerTool(tools, spec) },
      { root, tracker: { snapshot: () => trackerEntries }, ctx: mockCtx },
    )

    const initRes = await tools.teamwork_run.execute({ action: "init", request: "W4 test" }, { sessionID: "ses_root" })
    const runId = initRes.content.match(/Initialized run (\S+)/)[1]

    const statusRes = await tools.teamwork_run.execute({ action: "status", runId }, { sessionID: "ses_root" })
    assert.match(statusRes.content, /\[team\/swe-orchestrator\] waiting \(2 active children\)/)
    assert.match(statusRes.content, /\[team\/reviewer\] failed/)
    assert.match(statusRes.content, /Warning: 2 writer sessions currently running/)

    // A parent marked waiting with zero active children restores to idle
    const staleWaitingTools = {}
    registerRunTool(
      { add: (spec) => registerTool(staleWaitingTools, spec) },
      {
        root,
        tracker: {
          snapshot: () => [
            { id: "ses_stale_wait", sessionId: "ses_stale_wait", parentSessionId: "ses_root", agent: "team/swe-orchestrator", status: "waiting" },
          ],
        },
      },
    )
    const staleStatus = await staleWaitingTools.teamwork_run.execute({ action: "status", runId }, { sessionID: "ses_root" })
    assert.match(staleStatus.content, /\[team\/swe-orchestrator\] idle/)

    // Refuses stopping root or unrelated session
    const stopRoot = await tools.teamwork_run.execute({ action: "stop", runId, sessionId: "ses_root" }, { sessionID: "ses_root" })
    assert.match(stopRoot.content, /Error: cannot stop the run's root session/)
    const stopUnrel = await tools.teamwork_run.execute({ action: "stop", runId, sessionId: "ses_unrelated" }, { sessionID: "ses_root" })
    assert.match(stopUnrel.content, /Error: session ses_unrelated is not a descendant/)

    // Root sentinel stops grandchild ses_grand_old directly
    const stopGrand = await tools.teamwork_run.execute(
      { action: "stop", runId, sessionId: "ses_grand_old", supersedeBy: "ses_grand_new", reason: "stalled" },
      { sessionID: "ses_root" },
    )
    assert.match(stopGrand.content, /Stopped\/fenced 1 session\(s\)/)
    assert.deepStrictEqual(interrupts, ["ses_grand_old"])

    // Permission hook denies fenced session and legacy team/scout dispatch
    let permHook
    await registerPermissionHooks(
      {
        permission: { hook: (_name, fn) => { permHook = fn } },
        session: mockCtx.session,
      },
      () => [],
      { isSessionFenced },
    )
    const fencedEv = { sessionID: "ses_grand_old", agent: "team/implementer", action: "edit", resources: [join(root, "x.ts")] }
    await permHook(fencedEv)
    assert.equal(fencedEv.effect, "deny")
    assert.match(fencedEv.message, /fenced/)

    const legacyEv = { sessionID: "ses_root", agent: "team/sentinel", action: "subagent", resources: ["team/scout"] }
    await permHook(legacyEv)
    assert.equal(legacyEv.effect, "deny")
    assert.match(legacyEv.message, /not in the v1\.0\.0 roster/)

    fencedSessions.delete("ses_grand_old")
  })
} finally {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(base, { recursive: true, force: true })
}

console.log(`test-run-store: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
