# Glossary

Canonical domain terms for `@heretek-ai/opencode-teamwork-v2` `1.0.0`. When an
agent prompt, a tool description or a document needs one of these concepts, use
the term as defined here.

## Run

One Teamwork orchestration initiated by `/teamwork` for a target repository. A
run owns a request, a route, the dispatched subagents and the artifacts they
produce. Its durable state lives outside the target repository in the XDG run
store; the target repository only sees the files the workers intentionally
change on their branches. A run is identified by a timestamped id
(`YYYYMMDD-HHMMSS-<slug>`).

## Sentinel

The depth-0 coordinator (`team/sentinel`) that owns the run. It runs the inline
interview, optionally runs the dependency pre-flight, chooses one of the five
active routes, dispatches that route's orchestrator, monitors completion and
reports the result to the user. The Sentinel does the project work itself only
when no subagent is warranted; it does not implement route internals.

## Route / Orchestrator

A route is the workflow a run follows, matching an `agy 1.5.24` route: General
SWE (`swe_team`), Codebase Optimization (`duo_discover`), Document Review,
Formal Proof (LEMMA) or Massive-Proof Tournament. A route orchestrator is the
depth-1 `team/*` agent that runs that workflow: it decomposes the work,
dispatches leaf workers, runs the route's gates or audits and returns a single
report to the Sentinel. The Sentinel routes to exactly one orchestrator.

## Leaf worker

A depth-2 role dispatched by a route orchestrator to do a bounded unit of work:
build a disjoint set of files, write tests, review a segment, run a proof attempt
and so on. Leaf workers have narrow tool permissions (read-only leaves cannot
edit or dispatch subagents) and report back to their orchestrator. They do not
talk to the Sentinel directly.

## Depth-2 hierarchy

The fixed orchestration shape:

```
Sentinel (depth 0)
  -> Route Orchestrator (depth 1)
       -> Leaf Worker (depth 2)
```

OpenCode defaults `experimental.subagent_depth` to `1`, which permits only one
level of nesting. The hierarchy above requires
`"experimental": { "subagent_depth": 2 }` in `opencode.json`. Never place
`subagent_depth` at the top level; the host rejects that key.

## Spec

`SPEC.md`, the route's statement of what must be built: scope, constraints,
milestones and the acceptance checks. For multi-module General SWE work,
`team/spec-miner` writes it, a fresh `team/spec-reviewer` audits it against
`ORIGINAL_REQUEST.md` and the repository without editing it, and the miner
revises it surgically when the reviewer finds gaps. For a small single-file fix
the spec may be a short section of the request.

## Peer

A participant in the run's coordination surface. `teamwork_peer` registers a
role against a run, records the files it owns (so two workers do not edit the
same file), sends messages to another peer and reads that peer's inbox. Peer
messages and the peer table (`PEERS.md`, per-peer JSONL) live in the XDG run
store; they are coordination artifacts, not a lock or a security boundary.

## Worktree

An isolated git working tree created by `teamwork_worktree` for a worker that
must change files. Worktrees are created outside the target repository, under
`${TEAMWORK_WORKTREES_DIR:-<xdgData>/opencode/teamwork-worktrees}`, on a
worker-specific branch. The worker commits there; the orchestrator diffs and
merges the branch back, and cleanup removes the worktree. Never create a run
worktree inside the repository.

## XDG run store

The outside-repository directory that holds all run state:

```
${XDG_DATA_HOME:-~/.local/share}/opencode/teamwork/<project-hash>/<run-id>/
```

`<project-hash>` is a short hash of the target repository's real path, and
`<run-id>` is the run's timestamped id. A run directory holds
`ORIGINAL_REQUEST.md`, `SPEC.md`, `PEERS.md`, `GATE_RESULT.md`, peer inboxes and
any route-specific artifacts. The project key plus a strict run-id pattern and
realpath containment keep one project's runs from resolving another project's
files. Nothing under the store belongs in the target repository's git history.

## Gate 1

The build/test gate. For General SWE, `team/test-writer` runs the canonical
build, test and lint commands in a clean state and writes the exact commands and
their output to `GATE_RESULT.md`. Gate 1 answers "does the delivered tree build
and pass the acceptance tests?" It does not review code quality.

## Gate 2

The fresh-context review gate. `N = ceil(reviewed_code_KB / 500)` reviewer
shards (plus `ceil(N * 0.5)` challenger shards) inspect the diff in fresh
conversations without the implementation transcript. Reviewers look for defects
against the spec; challengers look for failure modes the reviewers missed.
Gate 2 answers "is this code correct and are the tests meaningful?" It does not
replace Gate 1.

## Victory audit

An independent, run-level acceptance audit for routes that opt into it (for
example a non-`"pristine"` optimization crown). A fresh attacker-minded auditor
compares the delivered artifacts and tests against `ORIGINAL_REQUEST.md` and the
recorded requirements, runs the tests itself and records CONFIRMED or REJECTED.
It is not used on plain General SWE, whose final gate is Gate 1 + Gate 2.

## Handoff

A bounded five-section report a worker (or reviewer/verifier) leaves for the next
agent: Observation, Logic Chain, Caveats, Conclusion, Verification Method. A
handoff records what was seen and how to reproduce it; it is prose, not a
cryptographic proof and not a substitute for re-running a check. Route
orchestrators and the Sentinel consume handoffs as coordination input.

## strictInput

The input validator in `plugins/opencode-teamwork/tool-schema.mjs`. OpenCode
silently strips unknown tool-input properties before a tool runs, so every
`teamwork_*` tool declares its schema through `strictInput(...)`, which rejects
unknown keys at every depth (unless a node explicitly opens with
`additionalProperties`) and fails registration on an unsupported keyword. The
validator, not the host, is the authority for closed-object inputs.
