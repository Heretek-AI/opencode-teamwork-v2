// test-worktree — unit tests for `teamwork_worktree` (tools/worktree.ts).
//
// Hermetic: every repository, XDG data dir, and worktree base is created under
// a fresh temp directory, so nothing touches the user's checkout or real
// OpenCode data. The assertions are on filesystem state and git behavior, not
// on model prose.
//
// Covered:
//   setup (sentinel + worker) -> commit in the worker -> diff -> merge into the
//   sentinel worktree -> cleanup (removes both worktrees);
//   refusal of a worktree base nested inside the target repo;
//   refusal of a symlinked worktree target (never follows it);
//   merge refuses a non-sentinel / replaced target and never writes to the repo.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { resolveTrustedExecutable } from "../lib/exec-path.mjs"
import { createRun } from "../plugins/opencode-teamwork/run-store.ts"
import { peerFileId, registerPeerTool } from "../plugins/opencode-teamwork/tools/peer.ts"
import { registerWorktreeTool, teamworkWorktreesDir } from "../plugins/opencode-teamwork/tools/worktree.ts"
import { isWithin } from "../plugins/opencode-teamwork/tools/util.ts"
import { registerTool } from "./tool-registry.mjs"

const base = mkdtempSync(join(tmpdir(), "teamwork-worktree-"))
const repo = join(base, "repo")
const xdg = join(base, "xdg")
const home = join(base, "home")
const worktrees = join(base, "worktrees")
mkdirSync(repo, { recursive: true })
mkdirSync(home, { recursive: true })

const savedEnv = {
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  TEAMWORK_WORKTREES_DIR: process.env.TEAMWORK_WORKTREES_DIR,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
}
process.env.XDG_DATA_HOME = xdg
process.env.HOME = home
process.env.USERPROFILE = home
process.env.TEAMWORK_WORKTREES_DIR = worktrees
// A private, empty git config so a developer's global config cannot affect
// commit identity or worktree behavior.
mkdirSync(join(home, ".config", "git"), { recursive: true })
writeFileSync(join(home, ".config", "git", "config"), "")
process.env.GIT_CONFIG_GLOBAL = join(home, ".config", "git", "config")

const gitBin = resolveTrustedExecutable("git")
assert(gitBin, "a trusted git executable must be available")

function git(cwd, args) {
  return execFileSync(gitBin, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

function makeTools(root) {
  const tools = {}
  const editor = { add: (tool) => registerTool(tools, tool) }
  registerWorktreeTool(editor, { root })
  return tools
}

function relativeInside(parent, child) {
  const rel = relative(parent, child)
  return rel && rel !== ".." && !rel.startsWith(".." + "/") && !rel.startsWith(".." + "\\")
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
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.email", "teamwork@example.invalid"])
  git(repo, ["config", "user.name", "Teamwork Test"])
  writeFileSync(join(repo, "README.md"), "# fixture\n")
  git(repo, ["add", "README.md"])
  git(repo, ["commit", "-q", "-m", "init"])

  const repoReal = realpathSync(repo)

  console.log("test-worktree:")

  await runCase("worktrees base resolves under XDG by default and outside the repo", () => {
    const saved = process.env.TEAMWORK_WORKTREES_DIR
    delete process.env.TEAMWORK_WORKTREES_DIR
    try {
      const resolvedBase = teamworkWorktreesDir()
      assert(resolvedBase.endsWith(join("opencode", "teamwork-worktrees")), resolvedBase)
      assert(!isWithin(resolvedBase, repoReal), "the default worktrees base must be outside the target repository")
    } finally {
      process.env.TEAMWORK_WORKTREES_DIR = saved
    }
    assert.equal(teamworkWorktreesDir(), worktrees)
  })

  await runCase("setup -> commit -> diff -> merge -> cleanup", async () => {
    const ref = createRun(repo, "worktree round-trip")
    const tools = makeTools(repo)

    const sentinel = join(worktrees, ref.runId, "sentinel")
    const worker = join(worktrees, ref.runId, "T1")

    const setupSentinel = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    assert(setupSentinel.content.includes("worktree ready"), setupSentinel.content)
    assert(existsSync(sentinel), "sentinel worktree must exist")
    assert(!isWithin(sentinel, repoReal), "sentinel worktree must be outside the repository")
    assert(relativeInside(worktrees, sentinel), "sentinel worktree must be under the worktrees base")

    const setupWorker = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T1" })
    assert(setupWorker.content.includes("worktree ready"), setupWorker.content)
    assert(existsSync(worker), "worker worktree must exist")
    assert(!isWithin(worker, repoReal), "worker worktree must be outside the repository")

    writeFileSync(join(worker, "feature.txt"), "feature from T1\n")
    git(worker, ["add", "feature.txt"])
    git(worker, ["commit", "-q", "-m", "T1: add feature"])

    const diff = await tools.teamwork_worktree.execute({ action: "diff", runId: ref.runId, taskId: "T1" })
    assert(diff.content.includes("feature.txt"), `diff must mention the changed file: ${diff.content}`)

    const merge = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T1" })
    assert(merge.content.includes("Merged"), `merge must succeed: ${merge.content}`)
    assert(existsSync(join(sentinel, "feature.txt")), "the sentinel worktree must contain the merged file")
    assert(!existsSync(join(repo, "feature.txt")), "merging must not touch the user's checkout")

    const cleanup = await tools.teamwork_worktree.execute({ action: "cleanup", runId: ref.runId })
    assert(cleanup.content.includes("Cleaned up"), cleanup.content)
    assert(!existsSync(sentinel), "cleanup must remove the sentinel worktree")
    assert(!existsSync(worker), "cleanup must remove the worker worktree")
    const runDir = join(worktrees, ref.runId)
    assert(!existsSync(runDir) || readdirSync(runDir).length === 0, "cleanup must leave the run directory empty or absent")
  })

  await runCase("refuses a worktree base nested inside the target repo", async () => {
    const ref = createRun(repo, "in-repo nesting")
    const inside = join(repo, "inside-worktrees")
    process.env.TEAMWORK_WORKTREES_DIR = inside
    try {
      const tools = makeTools(repo)
      const res = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
      assert(res.content.includes("refused"), `expected a refusal: ${res.content}`)
      assert(!existsSync(inside), "nothing may be created inside the repository")
    } finally {
      process.env.TEAMWORK_WORKTREES_DIR = worktrees
    }
  })

  await runCase("refuses a symlinked worktree target and never follows it", async () => {
    const ref = createRun(repo, "symlink target")
    const outside = join(base, "outside-sentinel")
    mkdirSync(outside, { recursive: true })
    const runDir = join(worktrees, ref.runId)
    mkdirSync(runDir, { recursive: true })
    const sentinel = join(runDir, "sentinel")
    symlinkSync(outside, sentinel, "dir")
    try {
      const tools = makeTools(repo)
      const res = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
      assert(res.content.includes("symlink"), `expected a symlink refusal: ${res.content}`)
      assert(readdirSync(outside).length === 0, "nothing may be written through the symlink")
    } finally {
      rmSync(sentinel, { force: true })
    }
  })

  await runCase("refuses a pre-planted <base>/<runId> symlink to a victim directory", async () => {
    const ref = createRun(repo, "victim symlink")
    const victim = join(base, "victim")
    const victimT1 = join(victim, "T1")
    mkdirSync(victimT1, { recursive: true })
    const precious = join(victimT1, "precious.txt")
    writeFileSync(precious, "do not delete\n")
    mkdirSync(worktrees, { recursive: true })
    const planted = join(worktrees, ref.runId)
    rmSync(planted, { recursive: true, force: true })
    symlinkSync(victim, planted, "dir")
    try {
      const tools = makeTools(repo)
      const res = await tools.teamwork_worktree.execute({
        action: "setup",
        runId: ref.runId,
        role: "worker",
        taskId: "T1",
      })
      assert(res.content.includes("refused"), `expected a refusal: ${res.content}`)
      assert(existsSync(precious), "the victim file must survive")
      assert.equal(readFileSync(precious, "utf8"), "do not delete\n")
    } finally {
      rmSync(planted, { force: true })
    }
  })

  await runCase("refuses a pre-planted <base>/<runId> symlink into the repository", async () => {
    const ref = createRun(repo, "repo symlink")
    mkdirSync(worktrees, { recursive: true })
    const planted = join(worktrees, ref.runId)
    rmSync(planted, { recursive: true, force: true })
    symlinkSync(repo, planted, "dir")
    const before = readdirSync(repo).sort()
    try {
      const tools = makeTools(repo)
      const res = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
      assert(res.content.includes("refused"), `expected a refusal: ${res.content}`)
      assert(!existsSync(join(repo, "sentinel")), "no worktree may appear inside the repository")
      assert.deepEqual(readdirSync(repo).sort(), before, "the repository must be unchanged")
    } finally {
      rmSync(planted, { force: true })
    }
  })

  await runCase("peer inboxes are injective (a/b, a-b, A/B do not collide)", async () => {
    const ref = createRun(repo, "peer collision")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })

    assert.notEqual(peerFileId("a/b"), peerFileId("a-b"))
    assert.notEqual(peerFileId("a/b"), peerFileId("A/B"))
    assert.notEqual(peerFileId("a-b"), peerFileId("A/B"))

    const peers = [
      ["a/b", "msg-slash"],
      ["a-b", "msg-dash"],
      ["A/B", "msg-upper"],
    ]
    for (const [id] of peers) {
      const res = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: id })
      assert(res.content.includes("Registered peer"), res.content)
    }
    for (const [to, message] of peers) {
      const res = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, to, message })
      assert(res.content.includes("Sent message"), res.content)
    }

    const files = readdirSync(join(ref.runDir, "peers")).filter((name) => name.endsWith(".jsonl"))
    assert.equal(files.length, 3, `each peer needs its own inbox: ${files.join(", ")}`)
    for (const [reader, own] of peers) {
      const res = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: reader })
      assert(res.content.includes(own), `${reader} must read ${own}: ${res.content}`)
      for (const [other, message] of peers) {
        if (other !== reader) assert(!res.content.includes(message), `${reader} must not see ${other}'s message`)
      }
    }
  })

  await runCase("peer read refuses a symlinked peers directory", async () => {
    const ref = createRun(repo, "peer symlink")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })
    const victim = join(base, "peer-victim")
    mkdirSync(victim, { recursive: true })
    symlinkSync(victim, join(ref.runDir, "peers"), "dir")
    const res = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: "sentinel" })
    assert(res.content.includes("refused"), `read must refuse a symlinked peers dir: ${res.content}`)
  })

  await runCase("merge only targets the run's sentinel worktree", async () => {
    const ref = createRun(repo, "merge safety")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const worker = join(worktrees, ref.runId, "T2")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T2" })
    writeFileSync(join(worker, "t2.txt"), "t2\n")
    git(worker, ["add", "t2.txt"])
    git(worker, ["commit", "-q", "-m", "T2: add t2"])

    // Replace the sentinel worktree with a symlink to the user's checkout.
    const sentinel = join(worktrees, ref.runId, "sentinel")
    rmSync(sentinel, { recursive: true, force: true })
    symlinkSync(repo, sentinel, "dir")
    try {
      const res = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T2" })
      assert(res.content.includes("symlink") || res.content.includes("not the worktree root"), `merge must refuse: ${res.content}`)
      assert(!existsSync(join(repo, "t2.txt")), "a refused merge must not write into the user's checkout")
    } finally {
      rmSync(sentinel, { force: true })
    }
  })

  await runCase("merge conflict aborts and leaves the sentinel clean", async () => {
    const ref = createRun(repo, "merge conflict")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const sentinel = join(worktrees, ref.runId, "sentinel")
    writeFileSync(join(sentinel, "conflict.txt"), "base\n")
    git(sentinel, ["add", "conflict.txt"])
    git(sentinel, ["commit", "-q", "-m", "base conflict file"])

    const worker = join(worktrees, ref.runId, "T3")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T3" })
    writeFileSync(join(worker, "conflict.txt"), "worker\n")
    git(worker, ["add", "conflict.txt"])
    git(worker, ["commit", "-q", "-m", "T3: worker change"])

    writeFileSync(join(sentinel, "conflict.txt"), "sentinel\n")
    git(sentinel, ["add", "conflict.txt"])
    git(sentinel, ["commit", "-q", "-m", "sentinel change"])

    const res = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T3" })
    assert(res.content.includes("MERGE CONFLICT"), `expected a reported conflict: ${res.content}`)
    assert.equal(git(sentinel, ["status", "--porcelain"]), "", "an aborted merge must leave the sentinel worktree clean")
  })

  await runCase("merge refuses when the sentinel is not on the base branch", async () => {
    const ref = createRun(repo, "merge branch guard")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const sentinel = join(worktrees, ref.runId, "sentinel")
    const worker = join(worktrees, ref.runId, "T5")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T5" })
    writeFileSync(join(worker, "t5.txt"), "t5\n")
    git(worker, ["add", "t5.txt"])
    git(worker, ["commit", "-q", "-m", "T5: add t5"])

    git(sentinel, ["checkout", "-q", "-b", "detour"])
    const res = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T5" })
    assert(res.content.includes("refusing to merge"), `merge must refuse off-branch: ${res.content}`)
    assert(!existsSync(join(sentinel, "t5.txt")), "an off-branch merge must write nothing")
  })

  await runCase("merge does not report a merge that leaves the base unmoved", async () => {
    const ref = createRun(repo, "merge no-op")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const sentinel = join(worktrees, ref.runId, "sentinel")
    const before = git(sentinel, ["rev-parse", "HEAD"])
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T6" })
    const res = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T6" })
    assert(!res.content.includes("Merged"), `a no-op merge must not be reported as merged: ${res.content}`)
    assert(res.content.includes("No merge applied"), `a no-op merge must say so: ${res.content}`)
    assert.equal(git(sentinel, ["rev-parse", "HEAD"]), before, "the base ref must not move for a no-op merge")
  })

  if (failed > 0) {
    console.error(`\n✗ test-worktree: ${failed} failed, ${passed} passed`)
    process.exitCode = 1
  } else {
    console.log(`\n✓ test-worktree passed: ${passed} checks`)
  }
} finally {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(base, { recursive: true, force: true })
}
