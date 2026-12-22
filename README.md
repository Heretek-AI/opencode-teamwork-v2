# @heretek-ai/opencode-teamwork-v2

Antigravity-style swarm orchestration for OpenCode, rebuilt clean-room
(M5 greenfield, branch `greenfield/clean-rebuild`).

One Teamwork run mirrors the `agy` 1.6.1 native-swarm topology
(`docs/GROUND_TRUTH.md` §4): a **coordinator** creates a run, briefs named
**workers** via a shared board (`@name` doorbell semantics, `#seq`
references), and workers report back with `@coordinator [done] …`.
Standing roles: **narrator** (writes `view.json` only), **monitor**
(stall detection), **verifier** (tests/regressions only, never edits
product files).

> **Wake semantics (honest limit):** `board_post` only appends a message
> and `board_wait` returns immediately — neither wakes a worker that has
> stopped waiting. `@name` is a *matching rule* (the `member` field of
> `teamwork_board_read`, or `opencode-teamwork board <runId> --member <name>`),
> not a delivery mechanism. Delivering briefs to a
> live worker requires polling `teamwork_board_wait` or host-level session
> messaging on top of this board; do not assume a post alone resumes a
> stopped session (see issue #112; probe log in repo `docs/NOTES.md`).

Verified against **OpenCode v2.6.6** (host runtime contract in
`GROUND_TRUTH.md` §9). Zero runtime dependencies.

## Layout

| Path | What |
|---|---|
| `src/core/index.ts` | XDG run store, board (seq + wake rules), `view.json`/`plan.json` validators, containment (lstat/realpath, fail-closed) |
| `src/plugin/index.ts` | OpenCode v2 plugin `{id, setup}`; 8 tools under namespace `teamwork` |
| `src/cli/index.ts` | `doctor` / `status` / `run create` / `board` |
| `agents/` | `coordinator` (primary), `worker`, `narrator`, `monitor`, `verifier` |
| `tests/unit/` | 78 tests (core/plugin/cli, bun:test) |
| `tests/e2e/` | Real-runtime E2E: bundled plugin in a throwaway project, driven by the installed `opencode` binary (no mocked loader) |

## Tools (`teamwork_*`)

`ping`, `run_create`, `run_list`, `board_post`, `board_read`, `board_wait`,
`view_write`, `plan_write`. All schemas are strict
(`additionalProperties: false`) and re-validated in `execute`; failures
return `ERROR: …` content instead of throwing into the host.
`view_write` is gated to exact `narrator`/`coordinator` agents and
`plan_write` to exact `coordinator` (both fail-closed); standing-role agents
must post to the board as themselves (`board_post` binding, #113) while
worker sessions post under their instance member name.
a `permission.evaluate` hook denies `shell` for narrator/monitor
(best-effort — host deny-mutation is documented unverified in `docs/NOTES.md`).

Run artifacts live outside the target repo at
`<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`
(`run.json`, `board.jsonl`, `view.json`, `plan.json`).

## Setup

Requires bun ≥1.4 and OpenCode v2.6.6. In your project `opencode.json`:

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

## Docs

- `docs/GROUND_TRUTH.md` — clean-room behavioral spec (REA vs fresh `agy` 1.6.1 + live CLI + `~/.gemini` builtin assets + v2.6.6 spikes)
- `docs/NOTES.md` — empirical log, milestone evidence, audit dispositions

Tracking: Epic #105; M1 #106, M2 #107, M3 #108, M4 #109, M5 #110 (all closed).
