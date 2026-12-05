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
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { resolveTrustedExecutable } from "../../../lib/exec-path.mjs"
import { resolveRun, teamworkDataDir } from "../run-store.ts"
import { strictInput } from "../tool-schema.mjs"
import { clean } from "../text-utils.ts"
import { atomicWrite, isContained, isWithin, realpathAllowMissing, samePath } from "./util.ts"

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
    // Canonicalize cwd: on Windows the caller passes the 8.3 short-name temp
    // path (RUNNER~1) while git resolves its own cwd to the long name, so
    // --show-toplevel and realpathSync(target) diverged. Realpathing the cwd
    // up front keeps both sides in the same (long) form.
    let gitCwd = cwd
    if (process.platform === "win32") {
      try { gitCwd = realpathSync(cwd) } catch { gitCwd = cwd }
    }
    return {
      stdout: execFileSync(gitBin, args, { cwd: gitCwd, encoding: "utf8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }).trim(),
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

/**
 * Prove every existing component from `base` down to `target` is a real
 * directory, so a pre-planted `<base>/<runId>` (or deeper) symlink cannot
 * redirect a mkdir/rmSync/git call at a victim. Mirrors the M3
 * `canonicalProjectDir` trust-root pattern:
 *
 * - `base` is the trust anchor and may itself be a symlink chosen by the
 *   operator; it is resolved with `realpathAllowMissing`.
 * - Every component *under* the base is lstat-checked. A symlink or a
 *   non-directory is refused before any filesystem mutation.
 * - Missing trailing components are allowed (they are about to be created),
 *   but the nearest existing ancestor must have passed and the canonicalized
 *   target must still be contained in the canonical base.
 */
function sealedPathError(base: string, target: string): string | undefined {
  const resolvedBase = resolve(base)
  const resolvedTarget = resolve(target)
  if (!samePath(resolvedTarget, resolvedBase) && !isContained(resolvedTarget, resolvedBase)) {
    return "refused: target path escapes the worktrees base"
  }
  const rel = relative(resolvedBase, resolvedTarget)
  if (rel === "") return undefined
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return "refused: target path escapes the worktrees base"
  }

  if (existsSync(resolvedBase)) {
    const realBase = realpathAllowMissing(resolvedBase)
    let baseStat
    try {
      baseStat = lstatSync(realBase)
    } catch {
      return "refused: the worktrees base is not accessible"
    }
    if (!baseStat.isDirectory()) return "refused: the worktrees base is not a directory"
  }

  let current = resolvedBase
  for (const part of rel.split(sep)) {
    if (!part) return "refused: target path has an empty component"
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      // Missing from here down: it will be created beneath a verified ancestor.
      break
    }
    if (stat.isSymbolicLink()) return "refused: a worktree path component is a symlink"
    if (!stat.isDirectory()) return "refused: a worktree path component is not a directory"
  }

  const realBase = realpathAllowMissing(resolvedBase)
  const realTarget = realpathAllowMissing(resolvedTarget)
  if (!samePath(resolvedTarget, resolvedBase) && !isWithin(realTarget, realBase)) {
    return "refused: target path escapes the worktrees base"
  }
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
function verifiedSentinel(base: string, runWorktreesDir: string): { path?: string; error?: string } {
  const sentinelDir = join(runWorktreesDir, "sentinel")
  const seal = sealedPathError(base, sentinelDir)
  if (seal) return { error: seal }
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
    if (top.code !== 0) {
      return { error: `refused: sentinel worktree root check failed: ${top.stderr || top.stdout || "git rev-parse failed"}` }
    }
    if (!samePath(top.stdout, sentinelReal)) {
      return { error: `refused: sentinel worktree path is not the worktree root (git: ${top.stdout}, expected: ${sentinelReal})` }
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
  // NOTE: no `git worktree prune` here. `runWorktreesDir` is not a git cwd,
  // so pruning against it is a no-op; the registered-but-deleted case is
  // pruned against the repo root (`deps.root`) before `git worktree add`.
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
 * A verifier must coexist with the worker that owns the task branch. Git
 * refuses a second checkout of the same branch, so the verifier is attached
 * detached at the worker branch (or at the run base before the worker exists).
 */
function addDetachedWorktree(target: string, ref: string, label: string, repoRoot: string): string | undefined {
  const res = execGit(["worktree", "add", "--detach", target, ref], repoRoot)
  if (res.code === 0) return undefined
  return `Error creating ${label} worktree: ${res.stderr || res.stdout || "git worktree add --detach failed"}`
}

/**
 * The ref a verifier worktree must be detached at: the worker branch when it
 * exists (so the verifier reads the worker's tree), otherwise the run base
 * (or the repo HEAD before the base branch is created).
 */
function resolveVerifierRef(repoRoot: string, branch: string, baseBranch: string): string {
  if (execGit(["rev-parse", "--verify", branch], repoRoot).code === 0) return branch
  if (execGit(["rev-parse", "--verify", baseBranch], repoRoot).code === 0) return baseBranch
  return "HEAD"
}

/** Resolve `ref` to a commit SHA in `repoRoot`, or `undefined` when unresolvable. */
function resolveRefSha(repoRoot: string, ref: string): string | undefined {
  const res = execGit(["rev-parse", ref], repoRoot)
  return res.code === 0 && res.stdout ? res.stdout : undefined
}

type ExistingWorktree = {
  branch: string
  head?: string
  detached: boolean
}

/**
 * Inspect a target that already exists. Returns `undefined` unless it is the
 * root of a real git worktree, so a plain directory or a subdirectory of some
 * other worktree is never mistaken for a ready target.
 */
function existingWorktreeState(target: string): ExistingWorktree | undefined {
  const inside = execGit(["rev-parse", "--is-inside-work-tree"], target)
  if (inside.code !== 0 || inside.stdout !== "true") return undefined
  try {
    const top = execGit(["rev-parse", "--show-toplevel"], target)
    if (top.code !== 0 || !samePath(top.stdout, target)) return undefined
  } catch {
    return undefined
  }
  const branchRes = execGit(["rev-parse", "--abbrev-ref", "HEAD"], target)
  if (branchRes.code !== 0 || !branchRes.stdout) return undefined
  const headRes = execGit(["rev-parse", "HEAD"], target)
  return {
    branch: branchRes.stdout,
    head: headRes.code === 0 ? headRes.stdout : undefined,
    detached: branchRes.stdout === "HEAD",
  }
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
    execute: (input: any) => {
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
        // `"detached"` means the target must have a detached HEAD (verifier);
        // otherwise the target must be checked out on this exact branch.
        let expectedBranch: string
        let startPoint: string | undefined
        let detachRef: string | undefined
        let label: string

        if (role === "sentinel") {
          target = join(runWorktreesDir, "sentinel")
          branch = baseBranch
          expectedBranch = baseBranch
          label = "sentinel"
        } else {
          const taskId = assertTaskId(input?.taskId)
          if (!taskId) return { content: "Error: taskId is required (a safe single path segment) for worker/verifier setup." }
          // These dirs are owned by a role, not a task. A worker target named
          // `sentinel` would collide with the sentinel worktree and a worker
          // target named `verifier-*` would collide with a verifier worktree,
          // so both are reserved for every non-sentinel role.
          if (taskId.toLowerCase() === "sentinel" || taskId.toLowerCase().startsWith("verifier-")) {
            return { content: `Error: taskId "${taskId}" is reserved (it collides with a role worktree directory).` }
          }
          target = join(runWorktreesDir, role === "verifier" ? `verifier-${taskId}` : taskId)
          branch = `teamwork/${runId}-${taskId}`
          label = `${role} (${taskId})`
          if (role === "verifier") {
            expectedBranch = "detached"
            detachRef = resolveVerifierRef(deps.root, branch, baseBranch)
          } else {
            expectedBranch = branch
            const hasBase = execGit(["rev-parse", "--verify", baseBranch], deps.root).code === 0
            startPoint = hasBase ? baseBranch : "HEAD"
          }
        }

        const targetEscape = containmentError(runWorktreesDir, target)
        if (targetEscape) return { content: targetEscape }

        // Seal the whole chain `<base>/<runId>/<target>` before any mkdir,
        // rmSync or `git worktree add`: a pre-planted symlink at `<base>/<runId>`
        // (or deeper) must be refused, not followed into a victim directory.
        const seal = sealedPathError(base, target)
        if (seal) return { content: seal }

        // Provenance: the target must still resolve inside the base and outside
        // the repository before any directory is created or removed.
        const prepared = prepareTarget(target, runWorktreesDir)
        if (prepared) return { content: prepared }

        try {
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        } catch (err: any) {
          return { content: `Error: could not create the worktrees directory: ${clean(err?.message, 160)}` }
        }

        // A registered-but-deleted target leaves a stale worktree entry that
        // would make `git worktree add` fail. Prune first so the target can be
        // re-provisioned instead of erroring on a ghost registration.
        if (!existsSync(target)) {
          execGit(["worktree", "prune"], deps.root)
        }

        if (existsSync(target)) {
          // prepareTarget leaves a real git worktree in place. Never report it
          // as ready until its branch/detached state matches the requested role:
          // a target left on another branch would silently make diff/merge read
          // the wrong tree.
          const state = existingWorktreeState(target)
          if (!state) {
            return { content: `refused: ${target} already exists but is not the root of a git worktree` }
          }
          const matches = expectedBranch === "detached" ? state.detached : state.branch === expectedBranch
          if (!matches) {
            const actual = state.detached ? "a detached HEAD" : `branch "${state.branch}"`
            const wanted = expectedBranch === "detached" ? "a detached HEAD" : `branch "${expectedBranch}"`
            return { content: `refused: ${target} already exists on ${actual}, expected ${wanted}` }
          }
          // A verifier is detached, so the branch check above cannot tell a
          // stale checkout from a fresh one: compare HEAD against the ref the
          // verifier should be detached at and advance it when the worker (or
          // base) moved — including when the worker branch appeared after a
          // verifier-first setup.
          if (expectedBranch === "detached" && state.detached) {
            const wantRef = detachRef ?? "HEAD"
            const wantSha = resolveRefSha(deps.root, wantRef)
            if (wantSha && state.head && state.head !== wantSha) {
              const advanced = execGit(["checkout", "--detach", wantRef], target)
              if (advanced.code !== 0) {
                return {
                  content:
                    `refused: ${target} is detached at ${state.head} but ${wantRef} is at ${wantSha}; ` +
                    `could not advance it: ${advanced.stderr || advanced.stdout || "git checkout --detach failed"}`,
                }
              }
              return {
                content:
                  `${label} worktree already ready at: ${target}\n` +
                  `Branch: ${wantRef} (detached, refreshed ${state.head.slice(0, 12)} -> ${wantSha.slice(0, 12)})`,
              }
            }
          }
          const shown = state.detached ? `${detachRef ?? "HEAD"} (detached)` : state.branch
          return {
            content:
              `${label} worktree already ready at: ${target}\n` +
              `Branch: ${shown}`,
          }
        }

        if (expectedBranch === "detached") {
          const failure = addDetachedWorktree(target, detachRef ?? "HEAD", label, deps.root)
          if (failure) return { content: failure }
          return {
            content:
              `${label} worktree ready at: ${target}\n` +
              `Branch: ${detachRef ?? "HEAD"} (detached)`,
          }
        }

        {
          const branchExists = execGit(["rev-parse", "--verify", branch], deps.root).code === 0
          const failure = addWorktree(target, branch, !branchExists, startPoint, label, deps.root)
          if (failure) return { content: failure }
        }

        return {
          content:
            `${label} worktree ready at: ${target}\n` +
            `Branch: ${branch}\n` +
            `Base ref: ${startPoint ?? "(existing branch)"}`,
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
        const sentinel = verifiedSentinel(base, runWorktreesDir)
        if (!sentinel.path) return { content: sentinel.error }
        if (execGit(["rev-parse", "--verify", branch], deps.root).code !== 0) {
          return { content: `Error: branch "${branch}" not found.` }
        }

        // The merge must land on the run's base branch. A sentinel that was
        // switched to another branch would otherwise take the merge commit and
        // leave `teamwork/base-<runId>` unmoved while reporting success.
        const sentinelBranch = execGit(["rev-parse", "--abbrev-ref", "HEAD"], sentinel.path)
        if (sentinelBranch.code !== 0 || sentinelBranch.stdout !== baseBranch) {
          return {
            content: `Error: sentinel worktree is on "${sentinelBranch.stdout || "(unknown)"}", not ${baseBranch}; refusing to merge.`,
          }
        }
        const beforeHead = execGit(["rev-parse", "HEAD"], sentinel.path)
        if (beforeHead.code !== 0 || !beforeHead.stdout) {
          return { content: "Error: could not read the sentinel worktree HEAD before merging." }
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
          // Never claim the sentinel is clean: report its actual state after
          // the abort (a pre-existing dirty tree stays dirty).
          const afterAbort = execGit(["status", "--porcelain"], sentinel.path)
          const sentinelState =
            afterAbort.code === 0 && !afterAbort.stdout
              ? "the sentinel worktree is clean"
              : `sentinel worktree status after abort: ${afterAbort.stdout || afterAbort.stderr || "(unreadable)"}`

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
            content:
              "MERGE CONFLICT for task " + taskId + " into " + baseBranch + ":\n" +
              (conflictingFiles.join("\n") || mergeRes.stderr || mergeRes.stdout) +
              "\n(The merge was aborted; " + sentinelState + ".)" +
              (conflictArtifact ? "\nConflict artifact: " + conflictArtifact : ""),
          }
        }
        // `git merge --no-ff` exits 0 with "Already up to date." when the branch
        // has no commits beyond the base. Never report a merge that left the
        // base ref where it was.
        const afterHead = execGit(["rev-parse", "HEAD"], sentinel.path)
        if (afterHead.code !== 0 || !afterHead.stdout || afterHead.stdout === beforeHead.stdout) {
          return {
            content: `No merge applied: ${branch} is already contained in ${baseBranch} (base ref unchanged at ${beforeHead.stdout.slice(0, 12)}).`,
          }
        }
        return { content: `Merged ${branch} into ${baseBranch}.\n${mergeRes.stdout}` }
      }

      // cleanup — bounded to `<base>/<runId>`. Seal the chain before any
      // readdir/`git worktree remove`/rmSync touches it.
      const cleanupSeal = sealedPathError(base, runWorktreesDir)
      if (cleanupSeal) return { content: cleanupSeal }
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
