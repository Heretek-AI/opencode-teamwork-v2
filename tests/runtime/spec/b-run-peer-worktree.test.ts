// B run/peer/worktree/cost: the 1.0.0 gap-bridge loop through the real host.
// A run is initialized in a temp XDG dir (never the repo), peers register,
// send and read, an isolated worker worktree diffs and merges into the
// sentinel worktree, cleanup removes it, and cost reports persisted spend.
// No model, no network.

import { execFileSync } from "node:child_process"
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import { createSession, execute } from "../harness/run"
import { fencedSessions, isSessionFenced } from "../../../plugins/opencode-teamwork/subagent-hooks.ts"

function git(cwd: string, args: string[]) {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "B Harness",
      GIT_AUTHOR_EMAIL: "b@example.invalid",
      GIT_COMMITTER_NAME: "B Harness",
      GIT_COMMITTER_EMAIL: "b@example.invalid",
    },
  })
}

function runDirOf(initContent: string): { runId: string; runDir: string } {
  const match = initContent.match(/Initialized run (\S+) at (\S+)/)
  expect(match, `unexpected init content: ${initContent}`).not.toBeNull()
  return { runId: match![1], runDir: match![2] }
}

function worktreePathOf(setupContent: string): string {
  const match = setupContent.match(/at: (\S+)/)
  expect(match, `unexpected setup content: ${setupContent}`).not.toBeNull()
  return match![1]
}

test("B run/peer/worktree/cost: XDG run, peer inbox, isolated diff/merge, persisted cost", async () => {
  const project = createProject("b-run-peer-worktree")
  // Run worktrees must live outside the target repository: point the base at
  // a temp dir beside (not inside) the fixture repo, restored on exit.
  const wtBase = mkdtempSync(join(tmpdir(), "teamwork-b-wt-"))
  const savedWtDir = process.env.TEAMWORK_WORKTREES_DIR
  const savedEnv: Record<string, string | undefined> = {
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
  }
  process.env.GIT_AUTHOR_NAME = "B Harness"
  process.env.GIT_AUTHOR_EMAIL = "b@example.invalid"
  process.env.GIT_COMMITTER_NAME = "B Harness"
  process.env.GIT_COMMITTER_EMAIL = "b@example.invalid"
  const loaded = await loadHost(project, { mode: "memory" })
  // loadHost re-activates the project env; redirect after it.
  process.env.TEAMWORK_WORKTREES_DIR = wtBase
  try {
    const root = await createSession(loaded, { agent: "team/sentinel" })

    // 1. Run init lands outside the repo, under the temp XDG data home.
    const init = await execute(loaded, root, "run", { action: "init", request: "B fixture: ship one slice." })
    expect(init.content).toContain("Initialized run")
    const { runId, runDir } = runDirOf(init.content)
    const xdg = process.env.XDG_DATA_HOME ?? ""
    expect(xdg.length).toBeGreaterThan(0)
    expect(runDir.startsWith(xdg)).toBe(true)
    expect(runDir.startsWith(project.root)).toBe(false)
    expect(readFileSync(join(runDir, "ORIGINAL_REQUEST.md"), "utf8")).toContain("B fixture: ship one slice.")

    const status = await execute(loaded, root, "run", { action: "status", runId })
    expect(status.content).toContain(runId)
    expect(status.content).toContain(runDir)
    expect(status.content).toContain("ORIGINAL_REQUEST.md (exists)")
    expect(status.content).toContain("SPEC.md (planned)")

    const follow = await execute(loaded, root, "run", { action: "followUp", runId, request: "B follow-up goal" })
    expect(follow.content).toContain("Appended follow-up")
    expect(readFileSync(join(runDir, "ORIGINAL_REQUEST.md"), "utf8")).toContain("B follow-up goal")

    // 2. Peer register/send/read through the run's inbox.
    const worker = await createSession(loaded, { agent: "team/implementer", parent: root })
    const registered = await execute(loaded, root, "peer", {
      action: "register",
      runId,
      role: "builder-1",
      sessionId: worker.id,
      ownedFiles: ["src/slice.ts"],
    })
    expect(registered.content).toContain("Registered peer builder-1")

    const listed = await execute(loaded, root, "peer", { action: "list", runId })
    expect(listed.content).toContain("builder-1")

    const sent = await execute(loaded, root, "peer", {
      action: "send",
      runId,
      role: "sentinel",
      to: "builder-1",
      message: "hello builder, implement the slice",
    })
    expect(sent.content).toContain("Sent message from sentinel to builder-1")

    const read = await execute(loaded, worker, "peer", { action: "read", runId, role: "builder-1" })
    expect(read.content).toContain("hello builder, implement the slice")

    // 3. Worker worktree: isolated diff, merge into the sentinel worktree.
    const sentinelSetup = await execute(loaded, root, "worktree", { action: "setup", runId, role: "sentinel" })
    expect(sentinelSetup.content).toContain("worktree ready at:")
    const sentinelPath = worktreePathOf(sentinelSetup.content)

    const workerSetup = await execute(loaded, root, "worktree", { action: "setup", runId, role: "worker", taskId: "t1" })
    expect(workerSetup.content).toContain("worktree ready at:")
    const workerPath = worktreePathOf(workerSetup.content)
    expect(workerPath).not.toBe(sentinelPath)

    writeFileSync(join(workerPath, "slice.txt"), "slice one\n")
    git(workerPath, ["add", "slice.txt"])
    git(workerPath, ["commit", "-qm", "b fixture: slice one"])

    const diff = await execute(loaded, root, "worktree", { action: "diff", runId, taskId: "t1" })
    expect(diff.content).toContain("slice.txt")

    const merged = await execute(loaded, root, "worktree", { action: "merge", runId, taskId: "t1" })
    expect(merged.content).toContain("Merged")
    expect(existsSync(join(sentinelPath, "slice.txt"))).toBe(true)

    // 4. Cost: manual spend persists into the XDG run dir and reports back.
    const reported = await execute(loaded, root, "cost", { action: "report", runId, addUsd: 1.25, taskId: "t1" })
    expect(reported.content).toContain("1.25")
    expect(JSON.parse(readFileSync(join(runDir, "costs.json"), "utf8")).manualUsd).toBe(1.25)

    const again = await execute(loaded, root, "cost", { action: "report", runId })
    expect(again.content).toContain("1.25")

    // 5. Cleanup removes the run's worktrees and says how many.
    const cleaned = await execute(loaded, root, "worktree", { action: "cleanup", runId })
    expect(cleaned.content).toContain("Cleaned up 2 worktree(s)")
    expect(existsSync(workerPath)).toBe(false)

    // 6. Run-scoped stop interrupts/fences a descendant session.
    const stopped = await execute(loaded, root, "run", { action: "stop", runId, sessionId: worker.id, reason: "done" })
    expect(stopped.content).toContain("Stopped/fenced 1 session(s)")
    expect(stopped.content).toContain(worker.id)
    expect(isSessionFenced(worker.id)?.runId).toBe(runId)
    fencedSessions.delete(worker.id)
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (savedWtDir === undefined) delete process.env.TEAMWORK_WORKTREES_DIR
    else process.env.TEAMWORK_WORKTREES_DIR = savedWtDir
    rmSync(wtBase, { recursive: true, force: true })
    await loaded.close()
    project.cleanup()
  }
})
