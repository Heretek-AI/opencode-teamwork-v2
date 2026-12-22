# @heretek-ai/opencode-teamwork-v2

Antigravity-style swarm orchestration for OpenCode, rebuilt clean-room
(greenfield 0.1.0 — PR #111, released as
[`v0.1.0`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v0.1.0);
post-release fixes #112/#113/#114 landed via PRs #117/#118/#121).

One Teamwork run mirrors the `agy` 1.6.1 native-swarm topology
(`docs/GROUND_TRUTH.md` §4): a **coordinator** creates a run, briefs named
**workers** via a shared board (`@name` doorbell semantics, `#seq`
references), and workers report back with
`@coordinator [done] brief=#<N> …`. Standing roles: **narrator** (writes
`view.json` only), **monitor** (stall detection), **verifier**
(tests/regressions only, never edits product files).

> **Wake semantics (honest limit, probed #112):** `board_post` only
> appends a message and `board_wait` returns immediately — neither wakes
> a worker that has stopped waiting. `@name` is a *matching rule* (the
> `member` field of `teamwork_board_read`, or
> `opencode-teamwork board <runId> --member <name>`), not a delivery
> mechanism. Re-waking a leaf means spawning a **fresh** worker session
> that polls `teamwork_board_wait` for its brief; a post alone never
> resumes an ended session. Coordinators must verify completion on the
> board + on-disk artifacts, never from session return text — a leaf can
> return cleanly having posted nothing at all.

Verified against **OpenCode v2.6.6** (host runtime contract in
`GROUND_TRUTH.md` §9). Zero runtime dependencies.

## Layout

| Path | What |
|---|---|
| `src/core/index.ts` | XDG run store, board (seq + wake rules + token-owned cross-process lock), `view.json`/`plan.json` validators, containment (lstat/realpath, fail-closed) |
| `src/plugin/index.ts` | OpenCode v2 plugin `{id, setup}`; 8 tools under namespace `teamwork` |
| `src/cli/index.ts` | `doctor` / `status` (incl. advisory `incomplete=`) / `run create` / `board` |
| `agents/` | `coordinator` (primary), `worker`, `narrator`, `monitor`, `verifier` |
| `tests/unit/` | Unit tests (core/plugin/cli, bun:test) |
| `tests/e2e/` | E2E: real-runtime tests (`runtime.test.ts` — bundled plugin in a throwaway project, driven by the installed `opencode` binary, no mocked loader) plus a direct-import scaffold smoke (`e2e.test.ts`, not host coverage) |
| `.github/workflows/host-drift.yml` | Weekly (Mon 05:17 UTC) + dispatch host-drift probe (no-model checks vs latest CLI; infra vs drift reporting) |

## Tools (`teamwork_*`)

`ping`, `run_create`, `run_list`, `board_post`, `board_read`, `board_wait`,
`view_write`, `plan_write`. All schemas are strict
(`additionalProperties: false`) and re-validated in `execute`; failures
return `ERROR: …` content instead of throwing into the host.

Identity gates (fail-closed, #113): `view_write` exact
`narrator`/`coordinator`, `plan_write` exact `coordinator`; standing-role
sessions (`coordinator`/`narrator`/`monitor`/`verifier`) must post to the
board as themselves — worker sessions post under their instance member
name. A `permission.evaluate` hook denies `shell` for narrator/monitor
(best-effort — host deny-mutation is documented unverified in
`docs/NOTES.md`).

**Completion protocol (#112):** briefs use exact member names (never a
name that is a dash-prefix of a sibling's); workers bind reports with
`@coordinator [done] brief=#<N>` where `#<N>` is the brief's `#seq`.
`opencode-teamwork status` derives an **advisory** `incomplete=` list from
board state (accepts legacy unbound `[done]` by sequence; unreadable
boards report `incomplete=unknown`) — it is a hint, not verification:
the coordinator's board + artifact check is authoritative.

Run artifacts live outside the target repo at
`<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`
(`run.json`, `board.jsonl`, `view.json`, `plan.json`).

## Setup

Requires bun ≥1.4.4 (declared as `engines.bun` in `package.json`; the CLI
bin runs under its `#!/usr/bin/env bun` shebang, so a node-only install
cannot execute it) and OpenCode v2.6.6. In your project `opencode.json`:

```json
{ "experimental": { "todo": true, "subagent_depth": 2 } }
```

Install into your **target project** (commands below run in this package
checkout; `$TARGET` is your project root — using relative paths here would
install into this repo instead):

```sh
TARGET=/path/to/your-project
mkdir -p "$TARGET/.opencode/plugins" "$TARGET/.opencode/agents"
bun build src/plugin/index.ts --target bun --outfile "$TARGET/.opencode/plugins/teamwork.js"
cp agents/coordinator.md agents/worker.md agents/narrator.md agents/monitor.md agents/verifier.md "$TARGET/.opencode/agents/"
```

Then, in the target project, ask the coordinator agent to create a run
and brief workers.

## Develop

```sh
bun install
bun run check      # typecheck + lint + unit tests
bun run test:e2e   # real opencode runtime (needs global model config)
bun run src/cli/index.ts doctor
```

Host drift: `.github/workflows/host-drift.yml` runs weekly (Mondays
05:17 UTC) + manual dispatch only, installs the latest OpenCode CLI and
asserts plugin load + agent catalog with no model call; infra failures
are reported distinctly from drift.

## Docs

- `docs/GROUND_TRUTH.md` — clean-room behavioral spec (REA vs fresh `agy` 1.6.1 + live CLI + `~/.gemini` builtin assets + v2.6.6 spikes)
- `docs/NOTES.md` — empirical log, milestone evidence, audit dispositions (#112 probe included)

History: greenfield rebuild Epic #105 (M1 #106 – M5 #110, PR #111,
`v0.1.0`); post-release #112 (PR #118), #113 (PR #117), #114
(PRs #120/#121), #115 (PR #116) — all closed.
