# @heretek-ai/opencode-teamwork-v2

Antigravity-style swarm orchestration for OpenCode: a coordinator plans a run, briefs named workers over a shared board, and coordinates standing roles for monitoring, narration, and verification.

[![npm](https://img.shields.io/npm/v/@heretek-ai/opencode-teamwork-v2)](https://www.npmjs.com/package/@heretek-ai/opencode-teamwork-v2)
[![CI](https://github.com/Heretek-AI/opencode-teamwork-v2/actions/workflows/ci.yml/badge.svg)](https://github.com/Heretek-AI/opencode-teamwork-v2/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Current release: [`v1.6.0`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.6.0) (2027-01-02) · [Changelog](CHANGELOG.md) · [Security policy](SECURITY.md)

Verified against **OpenCode v2.6.7** (host runtime contract in [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9). Zero runtime dependencies.

**Contents:** [Overview](#overview) · [Features](#features) · [Setup](#setup) · [Quick start](#quick-start) · [Usage](#usage) · [How runs work](#how-runs-work) · [Limitations and host notes](#limitations-and-host-notes) · [Project layout](#project-layout) · [Development](#development) · [Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Overview

One Teamwork run mirrors the `agy` 1.6.4 native-swarm topology ([`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §4): a **coordinator** creates a run, briefs named **workers** through a shared board (`@name` doorbell semantics, `#seq` references), and workers report back with a structured `teamwork_board_post` (`kind:"done"`) whose text starts `[done] brief=#<N> <summary>`.

| Role | Agent | Responsibility |
|---|---|---|
| **Coordinator** | `coordinator` (`primary`) | Owns the run, writes `plan.json`, briefs workers by board post, parks on the board, verifies completion, dispatches observers |
| **Worker** | `worker` | Executes one `@name` brief over the board; posts structured `kind:"done"` reports and lands evidence artifacts |
| **Verifier** | `verifier` | Runs tests against worker output and reports PASS/FAIL by board post; never edits product files. Files that change during its check are listed in its post |
| **Monitor** | `monitor` | Parks in `teamwork_monitor_wait` and posts `@coordinator [stall]` alerts from deterministic stall detection |
| **Narrator** | `narrator` | Writes human-facing `view.json` only; never posts, never parks |

## Features

- **Shared board** — append-only, seq-numbered messages with channels, receipts, wake rules (`@own-name`, exact/prefix, `@all`, `@#channel` for subscribed channels; own posts excluded; `@#main` refused), and a blocking park (`teamwork_board_wait`, up to 55s per call, re-called on timeout).
- **Swarm lifecycle** — spawn and brief workers with `swarm_add` (bound session, posted brief, shared or isolated git workspaces, fan-out via `n`/`tasks`), inspect status, interrupt and clean up with a land guard (`swarm_kill`), revive stopped sessions (`swarm_prompt`), switch models/effort (`swarm_model`/`swarm_models`), and manage titles and channels.
- **Dynamic workflows** — declarative JSON workflow specs with a JSON-schema finish gate, token/agent/second budgets, parallel agent fan-out, and background status/cancel (`workflow_run`/`workflow_status`).
- **Standing-role safety** — fail-closed identity gates in tool bodies plus a `permission.evaluate` hook (for example, shell is denied for narrator/monitor).
- **CLI** — `doctor`, `status`, run/board/member management, and a file-backed XDG control queue that executes CLI actions through a live plugin while one is running.
- **Portable storage** — run artifacts live outside the target repository under `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`; worker worktrees/clones live under `.teamwork-workspaces/<runId>/<member>/`.
- **Zero runtime dependencies** and strict tool schemas (`additionalProperties: false`, re-validated in `execute`; failures return `ERROR: …` content instead of throwing into the host).

## Setup

### Requirements

- [OpenCode v2.6.7](https://opencode.ai) (verified host baseline; see [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9)
- [Bun](https://bun.sh) ≥ 1.4.4 (declared as `engines.bun` in `package.json`; the CLI bin runs under a `#!/usr/bin/env bun` shebang, so node-only machines cannot execute it, and `preinstall` rejects older Bun)
- Git (required for `share` and `branch` worker workspaces)
- Docker with Docker Compose v2 (optional; only for the [`contrib/opencode-sandbox/`](contrib/opencode-sandbox/README.md) test suite)

### 1. Enable the plugin in OpenCode

For a single target project, add the plugin and the recommended experimental flags to its `opencode.json`:

```json
{
  "experimental": { "todo": true, "subagent_depth": 2 },
  "plugins": ["@heretek-ai/opencode-teamwork-v2"]
}
```

Or install and register it globally:

```sh
opencode plugin add @heretek-ai/opencode-teamwork-v2
```

The plugin registers the twenty shipped agents itself at load through OpenCode's `agent.transform` API, using embedded copies of `agents/*.md` (kept in sync by `bun scripts/sync-agent-prompts.ts --check`): the five swarm roles (`coordinator`, `worker`, `narrator`, `monitor`, `verifier`) plus the `/teamwork` roles (`teamwork` Sentinel, `teamwork-interviewer`, `teamwork-orchestrator`, `teamwork-spec-miner`, `teamwork-spec-reviewer`, `teamwork-test-writer`, `teamwork-implementer`, `teamwork-reviewer`, `teamwork-challenger`, `teamwork-critic`, `teamwork-auditor`, `teamwork-victory-auditor`, `teamwork-dependency`, `teamwork-explorer`, `teamwork-worker`). Installing the plugin alone exposes the agents — no separate copy step is required. It also registers the `/swarm` and `/teamwork` slash commands via `ctx.command.transform` (headless entry: `teamwork_start` tool).

#### Install from source (alternative)

`scripts/build.mjs` bundles the plugin into two files: the server half and the terminal half. OpenCode finds the terminal half next to the server half as `tui.js`:

```sh
TARGET=/absolute/path/to/your-project
bun install             # in this checkout: devDependencies; `prepare` runs scripts/build.mjs
bun run build           # refresh dist/ if src/ changed
mkdir -p "$TARGET/.opencode/plugins/teamwork"
cp dist/plugin/index.js "$TARGET/.opencode/plugins/teamwork/index.js"
cp dist/tui/index.js "$TARGET/.opencode/plugins/teamwork/tui.js"
```

Use an absolute `$TARGET` — relative paths would install into this repository instead. Copy the folder into `~/.config/opencode/plugins/` instead to enable it for every project. Remove an older single-file `teamwork.js` first, or the plugin loads twice.

#### Agent overrides (optional)

Project or global agent definitions take precedence over the plugin-registered agents. To override explicitly, copy the desired agent files (for example `agents/coordinator.md`, `agents/teamwork.md`) into `$TARGET/.opencode/agents/` by name — never copy a `*.md` glob (`agents/README.md` is not an agent definition).

### 2. Install the CLI (recommended)

```sh
bun add -g @heretek-ai/opencode-teamwork-v2@1.6.0
```

Or link the local build from this checkout (`~/.bun/bin/opencode-teamwork` → `dist/cli/index.js`):

```sh
bun link
```

Without a global install, run the CLI through `bunx`:

```sh
bunx @heretek-ai/opencode-teamwork-v2@1.6.0 doctor
```

The CLI is required for the CLI-only verbs (`land`, `tiers`, and `workflow`) and recommended for `doctor`, `status`, and the control-queue verbs (`kill`/`add`/`post`/`wake`). The coordinator prefers in-session `teamwork_*` tools and falls back to `bunx @heretek-ai/opencode-teamwork-v2 <verb>` when `opencode-teamwork` is not on `PATH`.

### 3. Verify the installation

```sh
opencode plugin list                 # opencode-teamwork 1.6.0  @heretek-ai/opencode-teamwork-v2
opencode debug agents --standalone   # lists twenty agents: coordinator, worker, …, teamwork, teamwork-worker
which opencode-teamwork
opencode-teamwork doctor             # always exits 0; problems are WARN: lines
```

`opencode-teamwork doctor` checks OpenCode and Bun versions, a missing `opencode-teamwork` on `PATH`, missing shipped agents in the OpenCode agent catalog (all 20 swarm + `/teamwork` roles, including the Sentinel), `/teamwork` Sentinel agent presence (the headless `teamwork_start` entry is documented; TUI command registration via plugin `ctx.command.transform` is not probed by doctor and is reported as unverified), a stale legacy `~/.config/opencode/teamwork.json` (from the pre-rebuild plugin; not read by 1.x and safe to remove), unsupported `mode`/`sandbox` keys in `opencode.json` (global, project, or `teamwork` blocks), and emits an INFO trust-boundary line when config declares external MCP servers or extra plugins. `status` adds a `/teamwork` subline with phase, milestone, orchestrator generation, integrity mode, gate verdicts, final audit and workspace path.

Then start `opencode` in the target project and type `/swarm <task>` or `/teamwork <goal>`.

## Quick start

```sh
# one-shot invocation
opencode run --agent coordinator "Create a run to add pagination tests and brief workers"

# or open the interactive TUI and switch to the coordinator agent
opencode
```

The coordinator drives the lifecycle through in-session `teamwork_*` tools:

1. Create the run (`teamwork_run_create`) and write the plan (`teamwork_plan_write`).
2. Spawn workers with `teamwork_swarm_add` (it posts the brief to the board and prompts the bound session); split work across channels and size verifiers at one per 2–4 workers.
3. Park in `teamwork_board_wait`, act on monitor alerts, and dispatch `verifier`, `monitor`, and `narrator` roles as needed.
4. Accept work only after the board shows its bound structured `[done] brief=#<N>` post and the cited artifact exists on disk.
5. Land workspaces and post the coordinator's own `kind:"done"` completion last.

Run state lives at `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/` (`run.json`, `board.jsonl`, `members.json`, `view.json`, `plan.json`, and for `/teamwork` runs `teamwork/` with `request.json`, `prompt_draft.md`, `project-plan.json`, `progress.json`, `BRIEFING.md`, `GATE_RESULT.md`, `handoff.md`, `sessions.json`). Per-agent scratch directories live beside `teamwork/` at `<runDir>/scratch/<agentId>/`. The full coordinator protocol lives in [`agents/coordinator.md`](agents/coordinator.md).

### `/swarm` and the live board

In the OpenCode terminal, `/swarm <task>` makes the current conversation the coordinator: it splits the task among named workers, adds a verifier for every two to four of them and a monitor, and is woken when they report. A row above the prompt shows the latest activity or whoever is waiting for you.

| Command or key | What it does |
|---|---|
| `/swarm board`, `alt+s` | Open the live board: roster, posts, and the selected message |
| `/workers` | List workers; approve, deny, message, open or remove them |
| `/artifact`, `ctrl+r` | Read the run's request, plan and progress, and approve a request |
| `@worker <text>` | Send a prompt to that worker only |
| `ctrl+k` | Approve the worker request shown in the row |
| `alt+j` | Open the conversation of the next worker waiting for you |
| `alt+x` | Hide the row until the next activity |
| `/swarm join [id] [#post]` | Make this conversation a worker of a swarm another conversation runs in this project; without an id it joins the only one or lists them. Add a post number to take that post as its task |
| `/swarm leave` | Leave a joined swarm and get your own agent back |
| `/agentview`, `alt+l` | Open the Agent View |
| `/detach` | Exit and leave workers running on the background server |

`ctrl+r` and `ctrl+k` replace OpenCode's own bindings only while a run has something to review or approve. The board shows its other keys at the bottom. No key approves a command that was not fully on screen: if it is cut off, the key shows more of it or opens the worker's conversation instead.

A joined conversation gets the `worker` agent and its permissions until it leaves. Removing it from the board makes it leave; its history is never deleted.

When the OpenCode server restarts, the background service continues the turns it interrupted, and about ten seconds later the plugin picks up the reports and board mentions that were still on their way. With `--standalone` or `opencode serve` the host does not continue them; the orchestrator is told which specialist was cut off.

A `/teamwork` run that nothing moves any more, for example because an agent ended its turn without taking the next step, is noticed within about 45 seconds: the plugin wakes the agent that has the next step with the saved state of the run. After three wake-ups without progress the board says "stalled, needs you" and the Sentinel tells you what it is stuck on. A run whose Sentinel or orchestrator you interrupted stays stopped, and so does one that has not changed for a day.

#### Agent View

A list of your conversations beside the chat: pinned, waiting for you, working, unread, recent (three days), older. Swarm workers and subagents show through the conversation they work for. `alt+l` and `alt+h` step between list only, list beside chat, chat beside list, and chat only (Antigravity's `alt+[` and `alt+]` work too where the terminal sends them). Below 108 columns the list takes the whole screen.

`enter` opens a conversation, `space` shows its latest turn, `1` allows a waiting request once and `2` denies it, `/` searches (`w:name` for a workspace), and `n`, `p`, `u`, `s`, `f2`, `f3`, `f4`, `z` start, pin, mark unread, stop, rename, archive, delete and undo an archive. `?` lists them.

### `/teamwork` Sentinel pipeline

- **TUI command:** `/teamwork <goal>` turns your conversation into the Sentinel. It asks its scoping questions there and drafts a request with objectives, acceptance criteria, off-limits shortcuts and a project workspace. Open the request with `ctrl+r` or `/artifact`, then press `shift+a` to approve it or `c` to ask for changes. Nothing is built before you approve, and the Sentinel cannot approve on your behalf: a recorded approval is refused until you have written something after seeing the draft. A leading `[skip-interview]` skips the interview.
- **Headless entry:** `opencode run` does **not** expand slash commands on OpenCode v2.6.7. Use the `teamwork_start` tool (or the equivalent `teamwork_*` tools) for CI/headless: `teamwork_start` creates the run, preserves the raw request, and returns `runId`/phase/request artifacts; then `teamwork_interview`, `teamwork_plan`, `teamwork_spawn`, `teamwork_rotate`, `teamwork_gate`, `teamwork_status` drive the pipeline.
- **Routes:** General (default), Iterative (one self-contained change; say "keep it small" or "keep it focused"), Document Review, Math/Proof, Math/Proof with a large team, plus Lean 4 and codebase optimization. Two legacy routes apply only when named (`teamwork_swe`, `teamwork_legacy_orchestrator`).
- **Execution and gates:** each worker and the Test Writer own their own files, and edits outside them are denied. On General a milestone passes only after four separate sessions pass it: `test_writer`, `reviewer`, `challenger` and `auditor`; Iterative needs `test_writer` and `reviewer`. Every route ends with the Success Auditor (`victory_auditor`). A verdict counts only when a live session of that role records it, and a passing test gate or final audit is refused unless that session ran a command. Each specialist's last reply is delivered to the orchestrator, and the orchestrator's to your conversation. A rejected audit goes back to the team. Failures retry up to 32 times, and `teamwork_rotate` hands over to a clean-context orchestrator between milestones.
- **Limits:** a worker's shell can still write outside its owned files, and integrity modes are instructions checked by the gates rather than a sandbox. See [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §4.3.

## Usage

### Tools (`teamwork_*`)

All 26 tools are exposed under the `teamwork` namespace as flat effective ids (`teamwork_<name>`, `codemode: false`). Every schema is strict (`additionalProperties: false`) and re-validated in `execute`.

| Area | Tools |
|---|---|
| Run & board | `teamwork_ping`, `teamwork_run_create`, `teamwork_run_list`, `teamwork_plan_write`, `teamwork_view_write`, `teamwork_board_post`, `teamwork_board_read`, `teamwork_board_wait` |
| Swarm lifecycle | `teamwork_swarm_add`, `teamwork_swarm_status`, `teamwork_swarm_kill`, `teamwork_swarm_prompt`, `teamwork_swarm_model`, `teamwork_swarm_models`, `teamwork_swarm_title`, `teamwork_swarm_channel` |
| Monitoring | `teamwork_monitor_wait` |
| Workflows | `teamwork_workflow_run`, `teamwork_workflow_status` |
| `/teamwork` pipeline | `teamwork_start`, `teamwork_interview`, `teamwork_plan`, `teamwork_spawn`, `teamwork_rotate`, `teamwork_gate`, `teamwork_status` |

Identity gates (fail-closed): `view_write` accepts exact `narrator`/`coordinator` plus `narrator-N` fan-out shards (digits only; non-digit lookalikes like `narrator-x` are denied); `plan_write` requires exact `coordinator`; standing-role sessions (`coordinator`/`narrator`/`monitor`/`verifier`) must post as themselves, while worker sessions post under their instance member name. Narrator posts are denied in the tool body (and in the core/CLI paths). `swarm_kill` is coordinator/parent-only behind the land guard, `swarm_model` refuses busy members, and `swarm_title` is coordinator-only. A `permission.evaluate` hook denies `shell` for narrator/monitor.

On the live host, `permission.evaluate` denials are enforced for the surfaces the hook fires on, while a `tool.execute.before` deny mutation does not block plain custom-tool execution — those gates rest on agent frontmatter plus the deterministic tool-body checks above ([`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9).

### CLI reference

`opencode-teamwork` accepts `--project <dir>` on most commands. On free-text commands (`run create`, `post`), `--` ends option parsing. `--offline` on cooperative verbs (`post`, `wake`, `add`, `kill`) skips the live plugin control queue.

| Command | Description |
|---|---|
| `doctor` | Versions, config and plugin diagnostics; always exits 0 (problems are `WARN:` lines) |
| `status [--project <dir>]` | List runs with member sublines, advisory `incomplete=` hints, and `/teamwork` phase/milestone/generation/integrity/gates/workspace sublines; exit 1 if any run or teamwork artifact is corrupt or unreadable |
| `run create <goal...> [--project <dir>]` | Create a run and print its runId/path |
| `board <runId> [--since N] [--member name] [--channel <name\|*>] [--project <dir>]` | Print board messages from `#seq` with optional filters |
| `post <runId> <from> <text...> [--project <dir>] [--offline]` | Append a board message; reaches parked waits (dispatches to the live plugin control queue unless `--offline`) |
| `wake <runId> <member> [--text <text>] [--project <dir>] [--offline]` | Post `@<member> wake` (or `--text`) as coordinator |
| `add <runId> <name> [--brief <text>] [--role <r>] [--workspace inherit\|share\|branch] [--model <provider/model[#variant]>] [--project <dir>] [--offline]` | Register an unbound member (+ optional brief post); exit 4 — bind in-session via `teamwork_swarm_add` |
| `monitor <runId> [--project <dir>]` | One-shot stall check: `stall: none` (exit 0) or `stall: <cause> waitingOn=<csv> cite=<#seqs> since=<seq>` (exit 3); flag errors exit 2, runtime errors exit 1 |
| `kill <runId> <member> [--force] [--project <dir>] [--offline]` | Cooperative-flag kill (the host interrupt requires a live plugin session); exit 4 = flag set but not confirmed dead; the land guard refuses unlanded work unless `--force` |
| `land <runId> <member> [--project <dir>]` | Mark a member workspace landed (after cherry-pick/unmerged commit; merged branches auto-land on refresh) |
| `tiers <runId> [--list\|<tier> <provider/model[#variant]>\|--clear <tier>] [--project <dir>]` | List, set, or clear workflow model tiers in `run.json` |
| `workflow <runId> (--script <js>\|--script-path <file>) [--description <text>] [--timeout <ms>] [--project <dir>]` | Dispatch a declarative `workflow_run` through the live plugin control queue (exits 1 without a live heartbeat) |

### Workspaces

Member workspaces support three modes:

- **`inherit`** (default for readers/verifiers) uses the project directory itself; kill deletes nothing.
- **`share`** (git worktree copy) and **`branch`** (isolated clone) live under `.teamwork-workspaces/<runId>/<member>/`; kill deletes only those, after landing.

Merged branches auto-land on refresh. Use `opencode-teamwork land` after a cherry-pick or unmerged commit. Dirty share/branch edits veto a non-force kill; inherit members are surveyed at the CLI land/kill surface, while a plugin inherit kill deletes nothing.

### Live control queue and cooperative fallback

When a fresh plugin heartbeat (`plugin.lock`) exists in the run's `<runDir>/control/` directory, CLI `kill`/`add`/`post`/`wake` (and `workflow`) dispatch to the live plugin, whose per-run poller executes the real `swarm_kill`/`swarm_add`/`board_post`/`swarm_prompt`/`workflow_run` handlers.

Without a live plugin they fall back to cooperative mode: `kill` only sets the killed flag (exit 4; the host interrupt needs in-session `swarm_kill`, already-killed exits 0), `add` registers an unbound member only (exit 4 — bind with `teamwork_swarm_add`), and `post`/`wake` append board doorbells for parked members. The `workflow` verb exits 1 with guidance when no live heartbeat exists; workflow background records remain process-local.

## How runs work

### Wake rules and parking

`teamwork_board_wait` blocks (up to 55s per call; the agent re-calls on `timeout`). A `@name` post wakes a member parked inside it — wake is delivery for parked members. A post that mentions an idle member by name (or `@all`) also starts a new turn in its session, up to 100 times per member. A removed member is never woken: re-wake a leaf by prompting its bound session via `teamwork_swarm_prompt` (conversation kept), or — when that session is gone — spawn a fresh worker session under a fresh name (`teamwork_swarm_add` rejects bound members under a different brief); its first `teamwork_board_wait` returns the brief.

`@name` remains a matching rule (`@own-name|@prefix|@all|@#channel`, own posts excluded) on both the park and the `member`-filtered read paths. `@#channel` wakes subscribers to that channel from any home channel (`@#main` is refused; use `@all`), and `main` is implicit. Coordinators must verify completion on the board and on-disk artifacts, never from session return text — a leaf can return cleanly having posted nothing at all.

### Completion protocol

Briefs use exact member names (never a name that is a dash-prefix of a sibling's). Workers bind reports with a structured `teamwork_board_post` (`kind:"done"`) whose text starts `[done] brief=#<N> <summary>`, where `#<N>` is the brief's `#seq`. Do not prefix `@coordinator`: the tool prepends `[done]` when absent and records `mentions:["coordinator"]`, so a leading `@coordinator` yields `[done] @coordinator [done] …` and breaks the `brief=#<N>` binding.

`opencode-teamwork status` derives an advisory `incomplete=` list from board state (accepts legacy unbound `[done]` by sequence; unreadable boards report `incomplete=unknown`) — it is a hint, not verification. The coordinator's board + artifact check is authoritative.

### Auto-resume (opt-in)

`swarm_add` accepts `autoResume` (default `false`) and `maxAutoResumes` (1..20, default 3), and `board_post` accepts `resumeStopped` from whoever may prompt the member (the coordinator, the Sentinel, or the member that added it). Only direct `@<name>` mentions of bound `stopped` workers prompt their session (`[auto-resume] …`), with a 5000ms cooldown, an `autoResumeCount` cap, and skipped diagnostics. `@all`/`@#channel`/broadcasts never trigger it, and killed members are never resumed.

### Worker isolation and trust boundary

OpenCode v2.6.7 has no `session.create` plugin/MCP stripping surface (live probe, [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9), so `swarm_add` does not strip plugins/MCP: workers inherit host/project plugins and MCP servers.

Opt-in `isolateWorkers: true` on `run_create` (or per-member `isolated: true` on `swarm_add`) enforces best-effort MCP denial in the `permission.evaluate` hook for bound worker sessions, whatever their role is called (the coordinator, narrator, monitor and verifier are exempt from the run-wide switch): legacy `mcp*` action/tool names plus `<server>_<tool>` actions whose server name is configured in OpenCode config or `OPENCODE_CONFIG_CONTENT` (for example configured server `spike` → action `spike_echo`). Non-MCP tools are preserved, and enforcement is limited to tools that assert permission (custom Code Mode tools are not stripped).

For untrusted repositories, run workers in isolated OpenCode profiles or the containerized sandbox (`contrib/opencode-sandbox/`): the default mock profile (`sandbox`) uses `network_mode: none` (network-isolated), while the live-model Magpie profile (`sandbox-magpie`, `--backend magpie`) uses `network_mode: host` (allowing worker commands to reach host-network services). Both mount the repository read-only at `/repo` and keep a writable `/workspace` (not unrestricted host filesystem access).

## Limitations and host notes

- **Host quota numbers are feature-detected and degraded on OpenCode v2.6.7.** When `ctx.model.list()`/`ctx.provider.list()` expose `quota_remaining`/`quota_resets` (or a nested `quota` object), `swarm_models` renders the real values. OpenCode v2.6.7 exposes no quota/rate fields (live probe, [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9), so it keeps rendering `quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)`. Declared allowances and `[quota]` posts are operator numbers, never host quota.
- **`mode`/`sandbox` config has no host equivalent** in the proven API (agent frontmatter permissions and `--auto` govern; no fake flags). `doctor` warns on unsupported `mode`/`sandbox` keys, the CLI rejects `--mode`/`--sandbox` with exit 2 and actionable guidance, and plugin `run_create`/`swarm_add` keep strict schema rejection with the same mapping hint. `effort` maps to a runtime-listed model `variant`; named workflow tiers are operator-declared (`tiers`), never hardcoded.
- **Fork is feature-detected.** `swarm_add` uses native `ctx.session.fork` when the host exposes it (`forkMode=native`); OpenCode v2.6.7 has no `session.fork`/`session.create` fork parameter (live probe, §9), so it injects the source session's recent context (`forkMode=context-injection`).
- **Worker plugin/MCP isolation is best-effort.** Workers are not stripped of plugins/MCP at `session.create`; `isolateWorkers`/`isolated` only adds `permission.evaluate` denial for MCP tool calls that assert permission. See [Worker isolation and trust boundary](#worker-isolation-and-trust-boundary).
- **CLI control queue requires a live plugin heartbeat** for dispatch and `workflow`; otherwise cooperative fallback applies. Workflow background records are process-local.
- **Monitor is a park loop, not a cron service.** `teamwork_monitor_wait` runs deterministic stall detection per slice; the agent re-calls it on timeout or alert.
- **Differences from Antigravity, by design:** a workflow is a declarative JSON spec, never executed code, where Antigravity runs a Python script, and an agent answers its schema with JSON text instead of a `finish` tool. The `verifier` role, and a narrator that may only write the view, are this plugin's own. `/teamwork` hands over to a fresh orchestrator per milestone instead of after 32 spawns, and keeps its state in the run store instead of `.agents/teamwork/` in the project.
- **Other differences:** a swarm lives on one machine, so `/swarm join` reaches only swarms of the same project there. The Agent View sits to the right of the chat, where OpenCode puts panels, lists the newest 200 conversations, and has no cloud conversations or `agentViewOnStart`. The terminal screens need the interactive TUI: `opencode run` does not expand slash commands, so headless runs use the `teamwork_*` tools.

## Project layout

| Path | What |
|---|---|
| `src/core/index.ts` | XDG run store, board (seq + wake rules + token-owned cross-process lock), member registry (`members.json`) + channels/receipts, git workspaces, `view.json`/`plan.json` validators, containment (lstat/realpath, fail-closed) |
| `src/plugin/index.ts` | OpenCode v2 plugin `{id, setup}`; 26 teamwork tools under namespace `teamwork`, 20 embedded agent registrations, `/teamwork` command, `/teamwork` permission confinement |
| `src/plugin/verifier-watch.ts` | Compares the project's files before and after a verifier's check |
| `src/plugin/ui-contract.ts`, `ui-bridge.ts` | What the terminal half may ask the server half, and the server's answers |
| `src/plugin/teamwork-reports.ts`, `mention-wake.ts` | Deliver specialist reports, and wake idle members that a post mentions |
| `src/plugin/stall-check.ts` | Wake a `/teamwork` run that nothing moves any more, and tell the person when that does not help |
| `src/tui/` | Terminal half: `model.ts` renders and handles keys without a host, `index.ts` connects it to OpenCode |
| `src/cli/index.ts` | `doctor` / `status` (incl. member sublines + advisory `incomplete=`) / `run create` / `board` / `post` / `wake` / `add` / `monitor` / `kill` / `land` / `tiers` / `workflow` (live-plugin control queue; `--offline` on cooperative verbs) |
| `agents/` | `coordinator` (primary), `worker`, `narrator`, `monitor`, `verifier`, and 15 `/teamwork` role definitions (`teamwork` Sentinel, interviewer, orchestrator, specialists, gates, legacy opt-ins) |
| `tests/unit/` | Unit tests (core/plugin/cli, `bun:test`) |
| `tests/e2e/` | Real-runtime E2E tests (`runtime.test.ts` — bundled plugin in a throwaway project, driven by the installed `opencode` binary, no mocked loader) |
| `contrib/opencode-sandbox/` | Repeatable Docker test and capability-mapping suite: pinned OpenCode v2.6.7 + Bun 1.4.4, offline OpenAI mock (Tiers 0/1), host Magpie alias proxy (Tier 2), per-scenario trace bundles and `report.json`/`report.md` scorecards |
| `contrib/agy-sandbox/` | Gateway sandbox for live `/teamwork` analysis without a Google account |
| `.github/workflows/host-drift.yml` | Weekly (Mon 05:17 UTC) + manual-dispatch host-drift probe against pinned OpenCode v2.6.7 |

## Development

```sh
bun install
bun run check      # typecheck + lint + unit tests + build
bun run test:e2e   # real OpenCode runtime (needs global model config)
bun run src/cli/index.ts doctor
```

Individual scripts: `bun run typecheck`, `bun run lint`, `bun run test:unit`, `bun run build`. Keep the embedded agent prompts in sync with `bun scripts/sync-agent-prompts.ts --check`.

Host drift: `.github/workflows/host-drift.yml` runs weekly (Mondays 05:17 UTC) and on manual dispatch, installs the pinned OpenCode CLI v2.6.7, and asserts plugin load + agent catalog with no model call; infrastructure failures are reported distinctly from drift.

The Docker sandbox suite (`contrib/opencode-sandbox/`) runs offline deterministic Tier 0/1 checks and live Magpie Tier 2 scorecards:

```sh
./contrib/opencode-sandbox/run.sh --tier 0,1          # offline mock
OPENCODE_SANDBOX_MAGPIE_KEY=<key> ./contrib/opencode-sandbox/run.sh --backend magpie --tier 2
```

See [`contrib/opencode-sandbox/README.md`](contrib/opencode-sandbox/README.md) for options and scenarios.

## Documentation

- [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) — clean-room behavioral spec (REA against the `agy` 1.6.4 pin, live CLI, builtin assets, host probes)
- [`docs/NOTES.md`](docs/NOTES.md) — empirical log, milestone evidence, audit dispositions
- [`docs/TIER3_DESIGN.md`](docs/TIER3_DESIGN.md) — Tier 3 design notes
- [`agents/README.md`](agents/README.md) — agent definitions, prompt contract, and schema parity harness
- [`contrib/opencode-sandbox/README.md`](contrib/opencode-sandbox/README.md) — Docker test and capability-mapping suite
- [`CHANGELOG.md`](CHANGELOG.md) — release notes
- [`SECURITY.md`](SECURITY.md) — security policy and trust boundaries

## Contributing

Issues and pull requests are welcome. Run `bun run check` before opening a PR, work on a topic branch, and follow the repository conventions in [`AGENTS.md`](AGENTS.md) (strict tool schemas, fail-closed validation, zero runtime dependencies, explicit-path staging, signed-off commits). Report security issues privately as described in [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Aditya Singh (original opencode-teamwork) and sorcnr (OpenCode V2 port).
