// tools/worktree.ts — `teamwork_worktree` (setup | diff | merge | cleanup).
//
// Deterministic git-worktree isolation for a run. Worktrees never live inside
// the target repository: the base is `${TEAMWORK_WORKTREES_DIR}` when set, else
// `<xdgData>/opencode/teamwork-worktrees`, and each run gets
// `<base>/<runId>/{sentinel,<taskId>,verifier-<taskId>}`.
//
// Ported from the legacy `tools.ts` git helpers with the containment made
// component-aware (a sibling named `..repo` is inside the base; only a real
// `..` escapes) and with the target-path checks run BEFORE any mkdir / rmSync /
// `git worktree add`.
//
// Erasable TypeScript only (no enums/namespaces), no runtime dependencies.

import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { resolveTrustedExecutable } from "../../../lib/exec-path.mjs"
import { resolveRun, teamworkDataDir } from "../run-store.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite, isContained, isWithin, realpathAllowMissing } from "./util.ts"

const WORKTREE_ACTIONS = ["setup", "diff", "merge", "cleanup"]
const ROLES = ["sentinel", "worker", "verifier"]
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Worktree base: env override, else `<xdgData>/opencode/teamwork-worktrees`. */
export function teamworkWorktreesDir(): string {
  const override = process.env.TEAMWORK_WORKTREES_DIR?.trim()
  if (override) return resolve(override)
  return join(dirname(teamworkDataDir()), "teamwork-worktrees")
}

type GitResult = { stdout: string; stderr: string; code: number }

function execGit(args: string[], cwd: string): GitResult {
  const gitBin = resolveTrustedExecutable("git")
  if (!gitBin) return { stdout: "", stderr: "git executable not found", code: 1 }
  try {
    return {
      stdout: execFileSync(gitBin, args, { cwd, encoding: "utf8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }).trim(),
      stderr: "",
      code: 0,
    }
  } catch (err: any) {
    return {
      stdout: String(err?.stdout ?? "").trim(),
      stderr: String(err?.stderr ?? err?.message ?? "").trim(),
      code: typeof err?.status === "number" ? err.status : 1,
    }
  }
}

function containmentError(parent: string, child: string): string | undefined {
  if (!isContained(resolve(child), resolve(parent))) return "refused: target path escapes the worktrees base"
  return undefined
}

/** Prove the worktree base is outside the target repository before any write. */
function assertBaseOutsideRoot(base: string, root: string): string | undefined {
  const realRoot = realpathSync(root)
  const realBase = realpathAllowMissing(base)
  if (isWithin(realBase, realRoot)) {
    return "refused: the worktrees base is inside the target repository"
  }
  return undefined
}

function assertTaskId(taskId: unknown): string | undefined {
  if (typeof taskId !== "string" || !TASK_ID.test(taskId) || taskId.includes("..")) return undefined
  return taskId
}

/**
 * The merge target is only ever `<base>/<runId>/sentinel`, and it must be a
 * real git worktree root reached without a symlink. There is deliberately no
 * fallback to the user's checkout.
 */
function verifiedSentinel(runWorktreesDir: string): { path?: string; error?: string } {
  const sentinelDir = join(runWorktreesDir, "sentinel")
  const escape = containmentError(runWorktreesDir, sentinelDir)
  if (escape) return { error: `${escape} (sentinel worktree)` }

  let stat
  try {
    stat = lstatSync(sentinelDir)
  } catch {
    return { error: `refused: sentinel worktree is missing at ${sentinelDir}; run setup with role "sentinel" first` }
  }
  if (stat.isSymbolicLink()) return { error: "refused: sentinel worktree path is a symlink" }
  if (!stat.isDirectory()) return { error: "refused: sentinel worktree path is not a directory" }

  try {
    const baseReal = realpathSync(runWorktreesDir)
    const sentinelReal = realpathSync(sentinelDir)
    if (!isContained(sentinelReal, baseReal)) return { error: "refused: sentinel worktree escapes the worktrees base" }
    const top = execGit(["rev-parse", "--show-toplevel"], sentinelDir)
    if (top.code !== 0 || realpathSync(top.stdout) !== sentinelReal) {
      return { error: "refused: sentinel worktree path is not the worktree root" }
    }
  } catch {
    return { error: "refused: sentinel worktree path is not resolvable" }
  }

  const inside = execGit(["rev-parse", "--is-inside-work-tree"], sentinelDir)
  if (inside.code !== 0 || inside.stdout !== "true") return { error: "refused: sentinel worktree path is not a git worktree" }
  return { path: sentinelDir }
}

/**
 * Prepare an existing worktree target: refuse a symlink or non-directory, and
 * remove a stale non-git directory only after the caller re-proves containment.
 */
function prepareTarget(target: string, runWorktreesDir: string): string | undefined {
  if (!existsSync(target)) return undefined
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return "refused: worktree target is a symlink"
  if (!stat.isDirectory()) return "refused: worktree target is not a directory"
  const check = execGit(["rev-parse", "--is-inside-work-tree"], target)
  if (check.code === 0 && check.stdout === "true") return undefined
  const escape = containmentError(runWorktreesDir, target)
  if (escape) return escape
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    return "refused: could not clear the stale worktree target"
  }
  execGit(["worktree", "prune"], runWorktreesDir)
  return undefined
}

function addWorktree(
  target: string,
  branch: string,
  createBranch: boolean,
  startPoint: string | undefined,
  label: string,
  repoRoot: string,
): string | undefined {
  const args = createBranch
    ? ["worktree", "add", "-b", branch, target, ...(startPoint ? [startPoint] : [])]
    : ["worktree", "add", target, branch]
  const res = execGit(args, repoRoot)
  if (res.code === 0) return undefined
  return `Error creating ${label} worktree: ${res.stderr || res.stdout || "git worktree add failed"}`
}

/**
 * Register `teamwork_worktree`. `deps.root` is the target repository root and
 * every run id is resolved through `run-store.ts`.
 */
export function registerWorktreeTool(editor: any, deps: { root: string }): void {
  editor.add({
    name: "worktree",
    options: { namespace: "teamwork", codemode: false },
    description:
      "Create, diff, merge and clean up run worktrees outside the repository. Setup creates a sentinel base worktree or isolated worker/verifier worktrees; merge only ever writes into the run's sentinel worktree; cleanup is bounded to the run's directory.",
    input: strictInput({
      type: "object",
      properties: {
        action: { type: "string", enum: WORKTREE_ACTIONS, description: "setup | diff | merge | cleanup" },
        runId: { type: "string", description: "Run id from teamwork_run init." },
        role: { type: "string", enum: ROLES, description: "Role for setup: sentinel | worker | verifier." },
        taskId: { type: "string", maxLength: 64, description: "Task id for worker/verifier setup, diff and merge." },
      },
      required: ["action", "runId"],
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const action = clean(input?.action, 16)
      if (!WORKTREE_ACTIONS.includes(action)) {
        return { content: `Error: unknown action "${action}". Allowed: ${WORKTREE_ACTIONS.join(" | ")}` }
      }

      let ref
      try {
        ref = resolveRun(deps.root, typeof input?.runId === "string" ? input.runId : "")
      } catch (err: any) {
        return { content: `Error: ${clean(err?.message, 200)}` }
      }
      const runId = ref.runId

      const isGit = execGit(["rev-parse", "--is-inside-work-tree"], deps.root)
      if (isGit.code !== 0 || isGit.stdout !== "true") {
        return { content: "Skipped worktree operation: the project root is not a git repository." }
      }

      const base = teamworkWorktreesDir()
      const outside = assertBaseOutsideRoot(base, deps.root)
      if (outside) return { content: outside }

      const runWorktreesDir = join(base, runId)
      const escape = containmentError(base, runWorktreesDir)
      if (escape) return { content: escape }

      const baseBranch = `teamwork/base-${runId}`

      if (action === "setup") {
        const role = typeof input?.role === "string" ? clean(input.role, 16).toLowerCase() : "worker"
        if (!ROLES.includes(role)) return { content: `Error: role must be one of ${ROLES.join(" | ")}.` }

        let target: string
        let branch: string
        let startPoint: string | undefined
        let createBranch: boolean
        let label: string

        if (role === "sentinel") {
          target = join(runWorktreesDir, "sentinel")
          branch = baseBranch
          createBranch = true
          label = "sentinel"
        } else {
          const taskId = assertTaskId(input?.taskId)
          if (!taskId) return { content: "Error: taskId is required (a safe single path segment) for worker/verifier setup." }
          target = join(runWorktreesDir, role === "verifier" ? `verifier-${taskId}` : taskId)
          branch = `teamwork/${runId}-${taskId}`
          createBranch = true
          const hasBase = execGit(["rev-parse", "--verify", baseBranch], deps.root).code === 0
          startPoint = hasBase ? baseBranch : "HEAD"
          label = `${role} (${taskId})`
        }

        const targetEscape = containmentError(runWorktreesDir, target)
        if (targetEscape) return { content: targetEscape }

        // Provenance: the target must still resolve inside the base and outside
        // the repository before any directory is created or removed.
        const prepared = prepareTarget(target, runWorktreesDir)
        if (prepared) return { content: prepared }

        try {
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        } catch (err: any) {
          return { content: `Error: could not create the worktrees directory: ${clean(err?.message, 160)}` }
        }

        if (!existsSync(target)) {
          const branchExists = execGit(["rev-parse", "--verify", branch], deps.root).code === 0
          if (branchExists) {
            createBranch = false
          }
          const failure = addWorktree(target, branch, createBranch, startPoint, label, deps.root)
          if (failure) return { content: failure }
        }

        return {
          content:
            `${label} worktree ready at: ${target}\n` +
            `Branch: ${branch}\n` +
            `Base ref: ${startPoint ?? "(new branch from HEAD)"}`,
        }
      }

      const taskId = assertTaskId(input?.taskId)
      if (action === "diff" || action === "merge") {
        if (!taskId) return { content: `Error: taskId is required for ${action}.` }
      }

      if (action === "diff") {
        const branch = `teamwork/${runId}-${taskId}`
        if (execGit(["rev-parse", "--verify", branch], deps.root).code !== 0) {
          return { content: `Error: branch "${branch}" not found.` }
        }
        const hasBase = execGit(["rev-parse", "--verify", baseBranch], deps.root).code === 0
        const baseRef = hasBase ? baseBranch : "HEAD"
        const stat = execGit(["diff", "--stat", `${baseRef}..${branch}`], deps.root).stdout
        const diff = execGit(["diff", "--no-color", `${baseRef}..${branch}`], deps.root).stdout
        const bounded = diff.length > 200000 ? diff.slice(0, 200000) + "\n…(diff truncated)" : diff
        return { content: `Diff for ${taskId} (${baseRef}..${branch}):\n${stat || "No changes."}\n\n${bounded}` }
      }

      if (action === "merge") {
        const branch = `teamwork/${runId}-${taskId}`
        const sentinel = verifiedSentinel(runWorktreesDir)
        if (!sentinel.path) return { content: sentinel.error }
        if (execGit(["rev-parse", "--verify", branch], deps.root).code !== 0) {
          return { content: `Error: branch "${branch}" not found.` }
        }

        const mergeRes = execGit(
          ["merge", "--no-ff", branch, "-m", `Merge task ${taskId} (${branch})`],
          sentinel.path,
        )
        if (mergeRes.code !== 0) {
          const conflictingFiles = mergeRes.stdout
            .split("\n")
            .filter((line) => line.includes("CONFLICT"))
            .map((line) => clean(line.replace(/CONFLICT\s*\([^)]*\):\s*/, ""), 120))
          execGit(["merge", "--abort"], sentinel.path)

          // Best-effort bounded conflict artifact inside the run directory.
          let conflictArtifact: string | undefined
          try {
            const synthesisDir = join(ref.runDir, "synthesis")
            if (!existsSync(synthesisDir)) mkdirSync(synthesisDir, { mode: 0o700 })
            if (!lstatSync(synthesisDir).isSymbolicLink()) {
              conflictArtifact = join(synthesisDir, `conflict-${taskId}.json`)
              atomicWrite(
                conflictArtifact,
                JSON.stringify(
                  {
                    taskId,
                    runId,
                    baseBranch,
                    incomingBranch: branch,
                    conflictingFiles: conflictingFiles.slice(0, 64),
                    timestamp: new Date().toISOString(),
                  },
                  null,
                  2,
                ) + "\n",
                0o600,
              )
            }
          } catch {
            conflictArtifact = undefined
          }

          return {
            content: `MERGE CONFLICT for task ${taskId} into ${baseBranch}:\n${conflictingFiles.join("\n") || mergeRes.stderr || mergeRes.stdout}\n(The merge was aborted; the sentinel worktree is clean.)${conflictArtifact ? `\nConflict artifact: ${conflictArtifact}` : ""}`,
          }
        }
        return { content: `Merged ${branch} into ${baseBranch}.\n${mergeRes.stdout}` }
      }

      // cleanup — bounded to `<base>/<runId>`.
      if (!existsSync(runWorktreesDir)) {
        return { content: `No worktrees to clean up for run ${runId}.` }
      }
      const runDirStat = lstatSync(runWorktreesDir)
      if (runDirStat.isSymbolicLink()) return { content: "refused: the run's worktrees directory is a symlink" }
      if (!runDirStat.isDirectory()) return { content: "refused: the run's worktrees path is not a directory" }

      execGit(["worktree", "prune"], deps.root)
      let removed = 0
      for (const entry of readdirSync(runWorktreesDir)) {
        const target = join(runWorktreesDir, entry)
        if (containmentError(runWorktreesDir, target)) continue
        let stat
        try {
          stat = lstatSync(target)
        } catch {
          continue
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue
        const res = execGit(["worktree", "remove", "--force", target], deps.root)
        if (res.code === 0) removed += 1
      }
      execGit(["worktree", "prune"], deps.root)

      // Remove the now-empty run directory only after re-proving containment.
      if (!containmentError(base, runWorktreesDir)) {
        try {
          rmSync(runWorktreesDir, { recursive: true, force: true })
        } catch {
          // leaving an empty directory is harmless; the worktrees are gone
        }
      }
      return { content: `Cleaned up ${removed} worktree(s) for run ${runId} at ${runWorktreesDir}.` }
    },
  })
}
