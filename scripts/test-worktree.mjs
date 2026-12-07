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
import { execFileSync, spawn } from "node:child_process"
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
import { registerRunTool } from "../plugins/opencode-teamwork/tools/run.ts"
import { registerWorktreeTool, teamworkWorktreesDir } from "../plugins/opencode-teamwork/tools/worktree.ts"
import { isWithin } from "../plugins/opencode-teamwork/tools/util.ts"
import { registerTool } from "./tool-registry.mjs"

async function runSequential(items, fn, index = 0) {
  if (index >= items.length) return
  await fn(items[index], index)
  return runSequential(items, fn, index + 1)
}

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
    await runSequential(peers, async ([id]) => {
      const res = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: id })
      assert(res.content.includes("Registered peer"), res.content)
    })
    await runSequential(peers, async ([to, message]) => {
      const res = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, to, message })
      assert(res.content.includes("Sent message"), res.content)
    })

    const files = readdirSync(join(ref.runDir, "peers")).filter((name) => name.endsWith(".jsonl"))
    assert.equal(files.length, 3, `each peer needs its own inbox: ${files.join(", ")}`)
    await runSequential(peers, async ([reader, own]) => {
      const res = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: reader })
      assert(res.content.includes(own), `${reader} must read ${own}: ${res.content}`)
      for (const [other, message] of peers) {
        if (other !== reader) assert(!res.content.includes(message), `${reader} must not see ${other}'s message`)
      }
    })
  })

  await runCase("63-char CJK peer id has a fixed-length inbox key (no ENAMETOOLONG)", async () => {
    const ref = createRun(repo, "peer cjk id")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })
    const id = "队".repeat(63)
    assert.equal([...id].length, 63)
    assert.equal(Buffer.byteLength(id, "utf8"), 189)
    assert.equal(peerFileId(id).length, 64, "the inbox key must be a 64-char sha256 hex")

    const reg = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: id })
    assert(reg.content.includes("Registered peer"), reg.content)
    const sent = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, to: id, message: "cjk-hello" })
    assert(sent.content.includes("Sent message"), sent.content)

    const inboxFiles = readdirSync(join(ref.runDir, "peers")).filter((name) => name.endsWith(".jsonl"))
    assert.equal(inboxFiles.length, 1, inboxFiles.join(", "))
    for (const name of inboxFiles) assert(name.length <= 64 + ".jsonl".length, `inbox filename too long: ${name}`)

    const read = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: id })
    assert(read.content.includes("cjk-hello"), `the CJK peer must read its own message: ${read.content}`)
    console.log(`    cjk id: ${[...id].length} chars / ${Buffer.byteLength(id, "utf8")} bytes -> inbox key ${peerFileId(id)} (${peerFileId(id).length})`)
  })

  await runCase("unpaired surrogates are refused; U+FFFD and '! A'/'! [' stay distinct", async () => {
    const ref = createRun(repo, "peer surrogate ids")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })

    await runSequential(["peer-\ud800", "peer-\udfff", "\ud83d", "x\ud800y"], async (bad) => {
      const res = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: bad })
      assert(res.content.startsWith("Error:"), `unpaired surrogate must be refused: ${res.content}`)
      assert(res.content.includes("surrogate"), res.content)
    })
    // A well-formed replacement character is a normal code point, distinct
    // from every refused lone surrogate and from its own doubled form.
    const replacement1 = "peer-\uFFFD"
    const replacement2 = "peer-\uFFFD\uFFFD"
    assert.notEqual(peerFileId(replacement1), peerFileId(replacement2))
    assert.notEqual(peerFileId(replacement1), peerFileId("peer-?"))
    // base64/hex of `! A` vs `! [` used to differ only by case (case-folding
    // filesystems collide); sha256 hex is lowercase and distinct.
    assert.notEqual(peerFileId("! A"), peerFileId("! ["))
    assert.equal(peerFileId("! A"), peerFileId("! A"))
    console.log(`    surrogate refusals: 4; '! A'=${peerFileId("! A").slice(0, 12)}… '! ['=${peerFileId("! [").slice(0, 12)}…`)
  })

  await runCase("U+2028 / U+2029 / C1 controls are refused in a peer id", async () => {
    const ref = createRun(repo, "peer separators")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })
    await runSequential(["line\u2028sep", "para\u2029sep", "c1-\u0085-end"], async (bad) => {
      const res = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: bad })
      assert(res.content.startsWith("Error:"), `separator/control must be refused: ${res.content}`)
      assert(res.content.includes("control character"), res.content)
    })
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

  await runCase("worker and verifier worktrees coexist for the same task", async () => {
    const ref = createRun(repo, "worker verifier coexistence")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const worker = join(worktrees, ref.runId, "T7")
    const verifier = join(worktrees, ref.runId, "verifier-T7")

    const workerRes = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T7" })
    assert(workerRes.content.includes("worktree ready"), workerRes.content)
    const verifierRes = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T7" })
    assert(verifierRes.content.includes("worktree ready"), `verifier setup must succeed alongside the worker: ${verifierRes.content}`)
    assert(existsSync(worker), "worker worktree must exist")
    assert(existsSync(verifier), "verifier worktree must exist")
    assert.equal(git(worker, ["rev-parse", "--abbrev-ref", "HEAD"]), `teamwork/${ref.runId}-T7`, "worker must stay on the task branch")
    assert.equal(git(verifier, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD", "verifier must be detached")
    assert.equal(
      git(verifier, ["rev-parse", "HEAD"]),
      git(worker, ["rev-parse", "HEAD"]),
      "a detached verifier starts at the worker branch head",
    )
    console.log(
      `    coexistence: worker=${git(worker, ["rev-parse", "--abbrev-ref", "HEAD"])} verifier=${git(verifier, ["rev-parse", "--abbrev-ref", "HEAD"])}`,
    )

    // Re-running setup is idempotent only because the role check matches.
    const again = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T7" })
    assert(again.content.includes("already ready"), again.content)
  })

  await runCase("refuses an existing target that is on the wrong branch", async () => {
    const ref = createRun(repo, "wrong branch target")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const worker = join(worktrees, ref.runId, "T8")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T8" })
    git(worker, ["checkout", "-q", "-b", "detour-branch"])

    const res = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T8" })
    assert(res.content.includes("refused"), `expected a wrong-branch refusal: ${res.content}`)
    assert(res.content.includes("detour-branch"), `the refusal must name the actual branch: ${res.content}`)
    assert(!res.content.includes("worktree ready"), "a mismatched target must never be reported ready")

    // A worker target presented as a verifier is detached-incompatible too.
    const verifier = join(worktrees, ref.runId, "verifier-T9")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T9" })
    git(join(worktrees, ref.runId, "T9"), ["checkout", "-q", "-b", "detour-verifier"])
    const verifierLike = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T9" })
    assert(verifierLike.content.includes("worktree ready"), `a verifier has its own target: ${verifierLike.content}`)
    assert(existsSync(verifier), "verifier target must be distinct from the worker target")
  })

  await runCase("reserved task ids are refused", async () => {
    const ref = createRun(repo, "reserved task ids")
    const tools = makeTools(repo)
    const reservedCases = [
      ["worker", "sentinel"],
      ["worker", "verifier-T1"],
      ["verifier", "sentinel"],
      ["verifier", "verifier-T1"],
      // The reservation is case-insensitive: role directories are matched
      // without regard to case.
      ["worker", "Sentinel"],
      ["worker", "SENTINEL"],
      ["worker", "Verifier-T1"],
      ["worker", "VERIFIER-x"],
      ["verifier", "Sentinel"],
    ]
    await runSequential(reservedCases, async ([role, taskId]) => {
      const res = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role, taskId })
      assert(res.content.includes("reserved"), `${role}/${taskId} must be refused as reserved: ${res.content}`)
    })
  })

  await runCase("verifier re-setup advances a stale detached HEAD to the worker head", async () => {
    const ref = createRun(repo, "verifier refresh")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T10" })
    const worker = join(worktrees, ref.runId, "T10")
    const verifier = join(worktrees, ref.runId, "verifier-T10")

    writeFileSync(join(worker, "h1.txt"), "h1\n")
    git(worker, ["add", "h1.txt"])
    git(worker, ["commit", "-q", "-m", "T10: h1"])
    const h1 = git(worker, ["rev-parse", "HEAD"])

    const v1 = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T10" })
    assert(v1.content.includes("worktree ready"), v1.content)
    assert.equal(git(verifier, ["rev-parse", "HEAD"]), h1, "the verifier starts at the worker head")

    writeFileSync(join(worker, "h2.txt"), "h2\n")
    git(worker, ["add", "h2.txt"])
    git(worker, ["commit", "-q", "-m", "T10: h2"])
    const h2 = git(worker, ["rev-parse", "HEAD"])
    assert.notEqual(h2, h1, "the worker must have moved")
    assert.equal(git(verifier, ["rev-parse", "HEAD"]), h1, "the verifier is stale before re-setup")

    const v2 = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T10" })
    assert(v2.content.includes("already ready"), v2.content)
    assert(v2.content.includes("refreshed"), `re-setup must report the refresh: ${v2.content}`)
    assert.equal(git(verifier, ["rev-parse", "HEAD"]), h2, "the verifier must advance to the worker head")
    console.log(`    verifier refresh: ${h1.slice(0, 12)} -> ${h2.slice(0, 12)}`)
  })

  await runCase("verifier-first setup advances once the worker branch appears", async () => {
    const ref = createRun(repo, "verifier first")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const verifier = join(worktrees, ref.runId, "verifier-T11")
    const worker = join(worktrees, ref.runId, "T11")

    const first = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T11" })
    assert(first.content.includes("worktree ready"), first.content)
    const baseHead = git(verifier, ["rev-parse", "HEAD"])

    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T11" })
    writeFileSync(join(worker, "w.txt"), "w\n")
    git(worker, ["add", "w.txt"])
    git(worker, ["commit", "-q", "-m", "T11: work"])
    const whead = git(worker, ["rev-parse", "HEAD"])
    assert.notEqual(whead, baseHead, "the worker head must differ from the verifier-first base")

    const second = await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "verifier", taskId: "T11" })
    assert(second.content.includes("refreshed"), `verifier-first re-setup must advance: ${second.content}`)
    assert.equal(git(verifier, ["rev-parse", "HEAD"]), whead, "the verifier must follow the new worker branch")
  })

  await runCase("a conflict abort reports the actual sentinel state instead of clean", async () => {
    const ref = createRun(repo, "dirty conflict message")
    const tools = makeTools(repo)
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "sentinel" })
    const sentinel = join(worktrees, ref.runId, "sentinel")
    writeFileSync(join(sentinel, "conflict.txt"), "base\n")
    git(sentinel, ["add", "conflict.txt"])
    git(sentinel, ["commit", "-q", "-m", "base conflict file"])

    const worker = join(worktrees, ref.runId, "T12")
    await tools.teamwork_worktree.execute({ action: "setup", runId: ref.runId, role: "worker", taskId: "T12" })
    writeFileSync(join(worker, "conflict.txt"), "worker\n")
    git(worker, ["add", "conflict.txt"])
    git(worker, ["commit", "-q", "-m", "T12: worker change"])

    writeFileSync(join(sentinel, "conflict.txt"), "sentinel\n")
    git(sentinel, ["add", "conflict.txt"])
    git(sentinel, ["commit", "-q", "-m", "sentinel change"])
    // Leave the sentinel dirty: the abort must not claim it is clean.
    writeFileSync(join(sentinel, "untracked-dirty.txt"), "dirty\n")

    const res = await tools.teamwork_worktree.execute({ action: "merge", runId: ref.runId, taskId: "T12" })
    assert(res.content.includes("MERGE CONFLICT"), `expected a reported conflict: ${res.content}`)
    assert(!res.content.includes("is clean"), `a dirty sentinel must not be reported clean: ${res.content}`)
    assert(res.content.includes("status after abort"), `the actual state must be reported: ${res.content}`)
  })

  await runCase("barrier-synchronized concurrent registrations all survive", async () => {
    const ref = createRun(repo, "peer concurrency")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })

    const N = 6
    const goFile = join(base, `peer-go-${ref.runId}`)
    rmSync(goFile, { force: true })
    const childPath = join(base, `peer-child-${ref.runId}.mjs`)
    const runStoreUrl = new URL("../plugins/opencode-teamwork/run-store.ts", import.meta.url).href
    const peerToolUrl = new URL("../plugins/opencode-teamwork/tools/peer.ts", import.meta.url).href
    const registryUrl = new URL("./tool-registry.mjs", import.meta.url).href
    writeFileSync(
      childPath,
      [
        `import { existsSync } from "node:fs"`,
        `const [runId, peerName, repoRoot, goSignal] = process.argv.slice(2)`,
        `const deadline = Date.now() + 30000`,
        `while (!existsSync(goSignal)) {`,
        `  if (Date.now() > deadline) break`,
        `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)`,
        `}`,
        `const { resolveRun } = await import(${JSON.stringify(runStoreUrl)})`,
        `const { registerPeerTool } = await import(${JSON.stringify(peerToolUrl)})`,
        `const { registerTool } = await import(${JSON.stringify(registryUrl)})`,
        `const seen = {}`,
        `const childEditor = { add: (tool) => registerTool(seen, tool) }`,
        `registerPeerTool(childEditor, { root: repoRoot })`,
        `try {`,
        `  resolveRun(repoRoot, runId)`,
        `  const res = await seen.teamwork_peer.execute({ action: "register", runId, role: peerName })`,
        `  console.log(res.content)`,
        `} catch (err) { console.log("CHILD-ERROR: " + (err?.message || err)) }`,
        ``,
      ].join("\n"),
    )
    try {
      const kids = []
      for (let i = 0; i < N; i += 1) {
        const id = `racer-${i}`
        kids.push(
          new Promise((resolveChild, rejectChild) => {
            const child = spawn(process.execPath, [...process.execArgv, childPath, ref.runId, id, repo, goFile], {
              env: process.env,
            })
            let out = ""
            child.stdout.on("data", (chunk) => {
              out += chunk
            })
            child.stderr.on("data", (chunk) => {
              out += chunk
            })
            const timer = setTimeout(() => {
              try {
                child.kill("SIGKILL")
              } catch {}
              rejectChild(new Error(`child ${id} timed out after 60s: ${out}`))
            }, 60000)
            child.on("error", (err) => {
              clearTimeout(timer)
              rejectChild(err)
            })
            child.on("close", (code) => {
              clearTimeout(timer)
              resolveChild({ id, code, out })
            })
          }),
        )
      }
      // Let every child reach the barrier before releasing them at once.
      await new Promise((r) => setTimeout(r, 1500))
      writeFileSync(goFile, "go\n")
      const results = await Promise.all(kids)
      assert.equal(results.length, N)
      for (const result of results) {
        assert(result.out.includes("Registered peer"), `concurrent registration lost for ${result.id}: ${result.out}`)
      }

      // Every racer is present and addressable: send + read back per peer.
      const list = await tools.teamwork_peer.execute({ action: "list", runId: ref.runId })
      for (let i = 0; i < N; i += 1) {
        assert(list.content.includes(`racer-${i}`), `peer racer-${i} must survive: ${list.content}`)
      }
      const indices = Array.from({ length: N }, (_, i) => i)
      await runSequential(indices, async (i) => {
        const sent = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, to: `racer-${i}`, message: `hello-${i}` })
        assert(sent.content.includes("Sent message"), sent.content)
      })
      await runSequential(indices, async (i) => {
        const read = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: `racer-${i}` })
        assert(read.content.includes(`hello-${i}`), `racer-${i} must be addressable: ${read.content}`)
      })
      console.log(`    concurrent registrations: ${N}/${N} survived and addressable`)
    } finally {
      rmSync(childPath, { force: true })
      rmSync(goFile, { force: true })
    }
  })

  await runCase("peer read falls back to sessionId when role is empty", async () => {
    const ref = createRun(repo, "peer read fallback")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })
    const reg = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: "fallback-peer", sessionId: "ses-fb" })
    assert(reg.content.includes("Registered peer"), reg.content)
    const sent = await tools.teamwork_peer.execute({ action: "send", runId: ref.runId, to: "fallback-peer", message: "fb-hello" })
    assert(sent.content.includes("Sent message"), sent.content)
    const res = await tools.teamwork_peer.execute({ action: "read", runId: ref.runId, role: "", sessionId: "fallback-peer" })
    assert(res.content.includes("fb-hello"), `an empty role must not shadow the sessionId: ${res.content}`)
  })

  await runCase("an astral character at the PEERS cell bound is kept whole", async () => {
    const ref = createRun(repo, "peer astral cell")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerPeerTool(editor, { root: repo })
    const id = `${"a".repeat(127)}😀`
    assert.equal([...id].length, 128, "the id must be exactly 128 code points")
    const reg = await tools.teamwork_peer.execute({ action: "register", runId: ref.runId, role: id })
    assert(reg.content.includes("Registered peer"), reg.content)
    const list = await tools.teamwork_peer.execute({ action: "list", runId: ref.runId })
    assert(list.content.includes("😀"), `the astral character must survive the cell bound: ${list.content}`)
    assert(!list.content.includes("�"), `no replacement character may appear: ${list.content}`)
  })

  await runCase("run info ignores a symlinked .meta.json", async () => {
    const ref = createRun(repo, "meta symlink")
    const victim = join(base, "victim-meta.json")
    writeFileSync(victim, JSON.stringify({ rootSessionId: "ses_victim", budgetUsd: 999 }) + "\n")
    rmSync(join(ref.runDir, ".meta.json"), { force: true })
    symlinkSync(victim, join(ref.runDir, ".meta.json"))
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerRunTool(editor, { root: repo })
    const res = await tools.teamwork_run.execute({ action: "info", runId: ref.runId })
    assert(!res.content.includes("ses_victim"), `a symlinked .meta.json must not be followed: ${res.content}`)
    assert(!res.content.includes("$999"), `a symlinked budget must not be followed: ${res.content}`)
    assert(res.content.includes("Budget: $20"), `the default budget must be used: ${res.content}`)
  })

  await runCase("worktree setup applies declarative .opencode/teamwork-worktree.json safely and idempotently", async () => {
    const bootRepo = join(base, "boot-repo")
    mkdirSync(join(bootRepo, ".opencode"), { recursive: true })
    mkdirSync(join(bootRepo, "assets"), { recursive: true })
    mkdirSync(join(bootRepo, "cache"), { recursive: true })
    writeFileSync(join(bootRepo, "README.md"), "boot\n")
    writeFileSync(join(bootRepo, "assets", "sprite.txt"), "sprite\n")
    writeFileSync(join(bootRepo, "cache", "meta.txt"), "meta\n")
    git(bootRepo, ["init"])
    git(bootRepo, ["config", "user.email", "test@example.com"])
    git(bootRepo, ["config", "user.name", "Test"])
    git(bootRepo, ["add", "README.md"])
    git(bootRepo, ["commit", "-m", "init"])

    const outsideSecret = join(base, "outside-secret.txt")
    writeFileSync(outsideSecret, "secret\n")
    symlinkSync(outsideSecret, join(bootRepo, "escaped-link.txt"))

    writeFileSync(
      join(bootRepo, ".opencode", "teamwork-worktree.json"),
      JSON.stringify({
        symlinks: ["assets", "../evil", "escaped-link.txt"],
        copies: ["cache"],
      }),
    )

    const ref = createRun(bootRepo, "bootstrap test")
    const tools = {}
    const editor = { add: (tool) => registerTool(tools, tool) }
    registerWorktreeTool(editor, { root: bootRepo })

    const res = await tools.teamwork_worktree.execute({
      action: "setup",
      runId: ref.runId,
      role: "worker",
      taskId: "boot1",
    })
    assert(res.content.includes("Bootstrap: 2 applied"), res.content)
    assert(res.content.includes("refused invalid symlinks path: ../evil"), res.content)
    assert(res.content.includes("escapes repository root"), res.content)

    const wtDir = join(teamworkWorktreesDir(), ref.runId, "boot1")
    assert.equal(readFileSync(join(wtDir, "assets", "sprite.txt"), "utf8"), "sprite\n")
    assert.equal(readFileSync(join(wtDir, "cache", "meta.txt"), "utf8"), "meta\n")
    assert(!existsSync(join(wtDir, "escaped-link.txt")))

    // Re-running setup is idempotent
    const res2 = await tools.teamwork_worktree.execute({
      action: "setup",
      runId: ref.runId,
      role: "worker",
      taskId: "boot1",
    })
    assert(res2.content.includes("Bootstrap: 0 applied, 2 existing"), res2.content)

    // Nested symlink pointing outside repoRoot inside a copies directory is refused
    mkdirSync(join(bootRepo, "badcopy"), { recursive: true })
    symlinkSync(outsideSecret, join(bootRepo, "badcopy", "leak.txt"))
    writeFileSync(
      join(bootRepo, ".opencode", "teamwork-worktree.json"),
      JSON.stringify({ copies: ["badcopy", "cache"] }),
    )
    const res3 = await tools.teamwork_worktree.execute({
      action: "setup",
      runId: ref.runId,
      role: "worker",
      taskId: "boot2",
    })
    assert(res3.content.includes("nested symlink resolves outside repository root"), res3.content)
    assert(res3.content.includes("Bootstrap: 1 applied"), res3.content)
    const wtDir2 = join(teamworkWorktreesDir(), ref.runId, "boot2")
    assert(!existsSync(join(wtDir2, "badcopy")))
    assert.equal(readFileSync(join(wtDir2, "cache", "meta.txt"), "utf8"), "meta\n")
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
