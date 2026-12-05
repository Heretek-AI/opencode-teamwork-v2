# ADR 0021: Two-Level Prompt Orchestration and the Minimal Gap Bridge

- **Status:** Accepted (1.0.0)
- **Date:** 2026-12-04
- **Scope:** `plugins/opencode-teamwork/index.ts`, `agents/team/*.md`,
  `plugins/opencode-teamwork/tools/`, `scripts/lint-prompts.mjs`,
  `scripts/test-catalog.mjs`, `opencode.json`
- **Related:** [ADR 0017](0017-opencode-plugin-contract-and-test-strategy.md)
  (OpenCode host contract), [ADR 0019](0019-strict-tool-input-validation.md)
  (strict tool inputs), [ADR 0020](0020-structural-verification-over-cryptographic-provenance.md)
  (structural verification)

## 1. Context

`0.21.x` expressed orchestration as a 27-tool JSON state machine. Every dispatch,
plan node, claim, approval, handoff and verification step was a tool call whose
arguments and outputs were schema-validated engine state. That made the workflow
observable, but it also meant:

- the model spent context on tool contracts and JSON bookkeeping instead of the
  work; and
- changing a workflow required changing engine code and its tests, not a prompt;
- the host already provides subagent dispatch, per-agent permissions, session
  context and idle hooks, so much of the engine duplicated host capabilities.

`agy 1.5.24` `/teamwork` shows the opposite shape: a small set of agents whose
prompts carry the workflow, and a few tools for the things prompts cannot do
(create a durable run directory, exchange peer messages, isolate a worktree,
read cost). OpenCode `2.4.4` supports that shape, including a configurable
subagent depth.

## 2. Decision

### 2.1 Fixed depth-2 hierarchy

The runtime shape is:

```
team/sentinel            depth 0  router, interviewer, supervisor
  team/<route>-orchestrator depth 1  route workflow, gate/audit dispatch
    team/<leaf>            depth 2  bounded work, narrow permissions
```

`opencode.json` must set `"experimental": { "subagent_depth": 2 }`. The default
of `1` fails with `Subagent depth limit reached (1)`. `subagent_depth` must not
appear at the top level; the host rejects that key. Every dispatched agent uses
`mode: subagent` or `mode: all` (never `mode: primary`, which the host refuses
as a subagent).

### 2.2 The prompts own the workflow

Each route's stages, shortcuts, parallel dispatch patterns, gate definitions and
report formats live in `agents/team/*.md`, not in a state machine. A route
orchestrator reads its prompt, dispatches leaf workers with `subagent`, and
collects their handoffs. Prompts are focused: roughly 1–3 KB per role, with the
Sentinel under 4 KB. This keeps prompt tokens low and makes workflow changes
reviewable as prose.

`# SYSTEM PROMPT PROTECTION` is injected once, by the `ctx.session.hook("context")`
hook for `team/*` agents, instead of being duplicated in every markdown file.

### 2.3 Four bridge tools, not twenty-seven

Only work that cannot be done with native file/shell tools and prompts remains
in the plugin:

| Tool | Why it is a tool |
|---|---|
| `teamwork_run` | creates/reads the XDG run directory and reports live subagent state |
| `teamwork_peer` | records file ownership and delivers peer messages inside a run |
| `teamwork_worktree` | creates/diffs/merges/cleans isolated git worktrees outside the repo |
| `teamwork_cost` | resolves `OPENCODE_DB`/`OPENCODE_CHANNEL` and aggregates session-tree cost |

Each is registered with `options: { namespace: "teamwork", codemode: false }`
so the model-facing id is `teamwork_<name>`, and each input is wrapped in
`strictInput(...)`. No tool returns an undeclared `output` key.

### 2.4 No JSON lifecycle state machine

Task lifecycle, rounds and verdicts are no longer engine fields. Work state is
the artifacts a route writes (`SPEC.md`, `PEERS.md`, `GATE_RESULT.md`, peer
inboxes) plus the agents' own conversation. The `0.21.x` claim protocol is
retired: worktree isolation is advisory via `PEERS.md` ownership, not a lock,
and there is no task DAG in the engine.

## 3. Consequences

- The plugin shrinks to a command, four tools and three hooks (permissions,
  subagent tracking, session context). The shipped surface no longer mirrors
  the `0.21.x` engine.
- Workflow behavior is now prompt behavior: a weaker model or an edited prompt
  can change results without a code change. `scripts/lint-prompts.mjs` validates
  frontmatter, `mode`, permissions and tool references so structural mistakes
  fail in CI, but it cannot prove a prompt produces a good workflow.
- Depth-2 dispatch requires the host config above; a host left at the default
  depth fails at the first orchestrator `subagent` call, which is a loud,
  actionable failure.
- Coordination is weaker than a transactional engine: two workers can still
  race on a file unless the orchestrator honors disjoint ownership. `PEERS.md`
  is advisory, not a lock.
- The `0.21.x` 27-tool catalog, its golden tests and its JSON schemas are
  replaced by a 4-tool catalog and prompt linting; `AGENTS.md` and `README.md`
  describe the new contract.
