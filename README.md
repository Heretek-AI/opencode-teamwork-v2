# @heretek-ai/opencode-teamwork-v2

Antigravity-style swarm orchestration for OpenCode: a coordinator plans a run, briefs named workers over a shared board, and coordinates standing roles for monitoring, narration, and verification.

[![npm](https://img.shields.io/npm/v/@heretek-ai/opencode-teamwork-v2)](https://www.npmjs.com/package/@heretek-ai/opencode-teamwork-v2)
[![CI](https://github.com/Heretek-AI/opencode-teamwork-v2/actions/workflows/ci.yml/badge.svg)](https://github.com/Heretek-AI/opencode-teamwork-v2/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Current release: [`v1.5.0`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.5.0) (2026-12-29) · [Changelog](CHANGELOG.md) · [Security policy](SECURITY.md)

Verified against **OpenCode v2.6.7** (host runtime contract in [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9). Zero runtime dependencies.

**Contents:** [Overview](#overview) · [Features](#features) · [Setup](#setup) · [Quick start](#quick-start) · [Usage](#usage) · [How runs work](#how-runs-work) · [Limitations and host notes](#limitations-and-host-notes) · [Project layout](#project-layout) · [Development](#development) · [Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Overview

One Teamwork run mirrors the `agy` 1.6.4 native-swarm topology ([`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §4): a **coordinator** creates a run, briefs named **workers** through a shared board (`@name` doorbell semantics, `#seq` references), and workers report back with a structured `teamwork_board_post` (`kind:"done"`) whose text starts `[done] brief=#<N> <summary>`.

| Role | Agent | Responsibility |
|---|---|---|
| **Coordinator** | `coordinator` (`primary`) | Owns the run, writes `plan.json`, briefs workers by board post, parks on the board, verifies completion, dispatches observers |
| **Worker** | `worker` | Executes one `@name` brief over the board; posts structured `kind:"done"` reports and lands evidence artifacts |
| **Verifier** | `verifier` | OpenCode-host expansion (not an agy standing role, #1409); runs tests against worker output and reports PASS/FAIL by board post; never edits product files |
| **Monitor** | `monitor` | Parks in `teamwork_monitor_wait` and posts `@coordinator [stall]` alerts from deterministic stall detection |
| **Narrator** | `narrator` | OpenCode-host expansion (agy narrator is an ordinary worker, #1408); writes human-facing `view.json` only; never posts, never parks |

## Features

- **Shared board** — append-only, seq-numbered messages with channels, receipts, wake rules (`@own-name`, exact/prefix, `@all`, `@#channel` for subscribed channels; own posts excluded; `@#main` refused), and a blocking park (`teamwork_board_wait`, up to 55s per call, re-called on timeout).
- **Swarm lifecycle** — spawn and brief workers with `swarm_add` (bound session, posted brief, shared or isolated git workspaces, fan-out via `n`/`tasks`), inspect status, interrupt and clean up with a land guard (`swarm_kill`), revive stopped sessions (`swarm_prompt`), switch models/effort (`swarm_model`/`swarm_models`), and manage titles and channels. Host limitation (#1410): the board is local-files-only; agy's creation-time `backend` (auto/spanner/local) and `/swarm join <id>` conversation join are unsupported — no full swarm-creation parity claim.
- **Dynamic workflows** — declarative JSON workflow specs with a repo-native JSON-schema reply finish gate, cache-inclusive token/agent/second budgets, parallel agent fan-out, and background status/cancel (`workflow_run`/`workflow_status`). PORT_DECISION (#1397/#1405): agy `run_workflow` is a Python script engine with a `finish` tool; this declarative engine (last-assistant JSON text, no code evaluation) is an explicit divergence, not parity.
- **Standing-role safety** — fail-closed identity gates in tool bodies plus a `permission.evaluate` hook (for example, shell is denied for narrator/monitor).
- **CLI** — `doctor`, `status`, run/board/member management, and a file-backed XDG control queue whose requests are HMAC-SHA256-signed with the live heartbeat token (unsigned/tampered requests are ignored, #1394).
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

The plugin registers the twenty-two shipped agents itself at load through OpenCode's `agent.transform` API, using generated definitions in `src/plugin/embedded-agents.ts` (from `agents/*.md`, kept in sync by `bun scripts/sync-agent-prompts.ts --check`; bundled into single-file dist by `scripts/build.mjs`, #1398): the five swarm roles (`coordinator`, `worker`, `narrator`, `monitor`, `verifier`) plus the `/teamwork` roles (`teamwork` Sentinel, `teamwork-interviewer`, `teamwork-orchestrator`, `teamwork-spec-miner`, `teamwork-spec-reviewer`, `teamwork-test-writer`, `teamwork-implementer`, `teamwork-reviewer`, `teamwork-challenger`, `teamwork-critic`, `teamwork-auditor`, `teamwork-victory-auditor`, `teamwork-optimizer-victory-auditor`, `teamwork-document-victory-auditor`, `teamwork-dependency`, `teamwork-explorer`, `teamwork-worker`). Installing the plugin alone exposes the agents — no separate copy step is required. It also registers the TUI `/teamwork` slash command via `ctx.command.transform` (headless entry: `teamwork_start` tool).

#### Install from source (alternative)

`scripts/build.mjs` emits `dist/plugin/index.js` and `dist/cli/index.js` as bundled single-file entries, so the plugin file loads alone in `.opencode/plugins/`:

```sh
TARGET=/absolute/path/to/your-project
bun install             # in this checkout: devDependencies; `prepare` runs scripts/build.mjs
bun run build           # refresh dist/ if src/ changed
mkdir -p "$TARGET/.opencode/plugins"
cp dist/plugin/index.js "$TARGET/.opencode/plugins/teamwork.js"
```

Use an absolute `$TARGET` — relative paths would install into this repository instead. Copy the file into `~/.config/opencode/plugins/` instead to enable it for every project.

#### Agent overrides (optional)

Project or global agent definitions take precedence over the plugin-registered agents. To override explicitly, copy the desired agent files (for example `agents/coordinator.md`, `agents/teamwork.md`) into `$TARGET/.opencode/agents/` by name — never copy a `*.md` glob (`agents/README.md` is not an agent definition).

### 2. Install the CLI (recommended)

```sh
bun add -g @heretek-ai/opencode-teamwork-v2@1.5.0
```

Or link the local build from this checkout (`~/.bun/bin/opencode-teamwork` → `dist/cli/index.js`):

```sh
bun link
```

Without a global install, run the CLI through `bunx`:

```sh
bunx @heretek-ai/opencode-teamwork-v2@1.5.0 doctor
```

The CLI is required for the CLI-only verbs (`land`, `tiers`, and `workflow`) and recommended for `doctor`, `status`, and the control-queue verbs (`kill`/`add`/`post`/`wake`). The coordinator prefers in-session `teamwork_*` tools and falls back to `bunx @heretek-ai/opencode-teamwork-v2 <verb>` when `opencode-teamwork` is not on `PATH`.

### 3. Verify the installation

```sh
opencode plugin list                 # opencode-teamwork 1.5.0  @heretek-ai/opencode-teamwork-v2
opencode debug agents --standalone   # lists coordinator, worker, narrator, monitor, verifier
which opencode-teamwork
opencode-teamwork doctor             # always exits 0; problems are WARN: lines
```

`opencode-teamwork doctor` checks OpenCode and Bun versions, a missing `opencode-teamwork` on `PATH`, missing shipped agents in the OpenCode agent catalog (all 22 swarm + `/teamwork` roles, including the Sentinel and distinct optimizer/document victory auditors), `/teamwork` Sentinel agent presence (the headless `teamwork_start` entry is documented; TUI command registration via plugin `ctx.command.transform` is not probed by doctor and is reported as unverified), a stale legacy `~/.config/opencode/teamwork.json` (from the pre-rebuild plugin; not read by 1.5.0 and safe to remove), unsupported `mode`/`sandbox` keys in `opencode.json` (global, project, or `teamwork` blocks), and emits an INFO trust-boundary line when config declares external MCP servers or extra plugins. `status` adds a `/teamwork` subline with phase, milestone, orchestrator generation, integrity mode, gate verdicts, final audit and workspace path.

Then, in the target project, start OpenCode with the coordinator agent and ask it to create a run and brief workers.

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

Run state lives at `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/` (`run.json`, `board.jsonl`, `members.json`, `view.json`, `plan.json`, and for `/teamwork` runs `teamwork/` with `request.json`, `prompt_draft.md`, `project-plan.json`, `progress.json`, `BRIEFING.md`, `GATE_RESULT.md`, `handoff.md`, `sessions.json`). Per-agent scratch directories live beside `teamwork/` at `<runDir>/scratch/<agentId>/`. **Workspace/XDG deviation (#1424):** primary agy keeps code in the user's existing working directory and run state in appDataDir scratch (`~/.gemini/antigravity-cli/scratch/teamwork/<run_id>/.agents/teamwork/`), not XDG; this repo's XDG run store + `~/teamwork_projects` default is a deliberately labelled OpenCode-native deviation, not verified agy layout. The full coordinator protocol lives in [`agents/coordinator.md`](agents/coordinator.md).

### `/teamwork` Sentinel pipeline

- **TUI command:** `/teamwork <goal>` starts Phase 1 scoping; the interviewer collects objectives, off-limits shortcut answers (four behaviours a–d; deterministic integrity mode: none → `development`, some → `demo`, all → `benchmark`; "from scratch" ≥ `demo`; forbidding delegation → `benchmark`; only bracket parameter `[skip-interview]`), acceptance criteria and a project workspace (default lowercase `~/teamwork_projects/<project_name>` — deliberate OpenCode-native deviation from agy's existing-working-dir + appDataDir scratch layout, #1424), then writes a reviewable `prompt_draft.md`/`request.json`. Phase 2 is hard-blocked until explicit single approval is recorded (or `[skip-interview]` is supplied as the leading request parameter).
- **Headless entry:** `opencode run` does **not** expand slash commands on OpenCode v2.6.7. Use the `teamwork_start` tool (or the equivalent `teamwork_*` tools) for CI/headless: `teamwork_start` creates the run, preserves the raw request, and returns `runId`/phase/request artifacts; then `teamwork_interview`, `teamwork_plan`, `teamwork_spawn`, `teamwork_rotate`, `teamwork_gate`, `teamwork_status` drive the pipeline.
- **Routes (#1396):** GT target TypeNames `teamwork_document` (document), `teamwork_lean` (lean), `teamwork_proof` (repo alias `proof-large`), `teamwork_pipeline` (proof), `teamwork_optimizer` (optimizer), `teamwork_orchestrator` (general default), plus legacy `teamwork_swe`/`teamwork_legacy_orchestrator` (repo aliases `swe-light`/`swe-project`) only when explicitly named. `proof-large`/`swe-light`/`swe-project` are repo alias ids, not agy literals; `teamwork_dependency` is a blocking preflight specialist, not a route. There is no Iterative/Distributed coding route.
- **Execution and gates (#1422/#1423):** the plan records strictly disjoint exclusive worker ownership; `teamwork_spawn` creates flat host sessions within an explicit depth budget of 3 (root → Sentinel → Orchestrator → Workers/Gates), and `teamwork_rotate` retires generation N and starts a clean-context successor with Request/Project Plan/Progress artifacts — a deliberate OpenCode-native per-milestone deviation from agy's 32-spawn/idle state-folder succession (GT `# Succession Protocol` @`0x9bb6a04`, #1422), never presented as agy behaviour. General/project wave requires `test_writer` + `reviewer` + `challenger` + `auditor` (auditor BINARY VETO, non-skippable); flat routes require `test_writer` + `reviewer` + `challenger`. Final audits: General/lean/proof use `final_gate` (lean requires recorded kernel-checked proof; proof requires accepted proof + `final_proof.tex` in workspace; no generic Victory Auditor), document uses distinct `document_victory_auditor`, optimizer uses distinct `optimizer_victory_auditor`, legacy swe uses `victory_auditor`. Completion requires all milestones passed and route-correct final audit PASS with verbatim evidence; failures retry up to 32 iterations with oscillation dead-ends and integrity-violation rollback.
- **Enforcement and limits:** `permission.evaluate` canonicalizes edit resources and workspace/scratch roots with realpath/lstat fail-closed checks (#1393), confines worker edits to plan-owned paths (and scratch dir), denies edit/shell for read-only gate roles, and denies known-mutating shell commands for worker/implementer/test_writer via the hardened classifier (#1392); shell confinement remains defense-in-depth, not airtight. Session lookup re-scans on cross-process cache misses (#1395). Stale/cache token accounting includes `cache_read_tokens` and reports real cache tokens (#1406); `call_tool` failures use agy-shaped `ToolError` (#1407). Integrity modes are prompt/gate conventions, and exact agy TUI chrome (`/detach`, `Alt+J`, `Ctrl+K`, `/agents`, `/artifact`, `/resume`) is `HOST-BLOCKED` on OpenCode v2.6.7. See [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §4.3/§11.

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

Identity gates (fail-closed): `view_write` accepts exact `narrator`/`coordinator` plus `narrator-N` fan-out shards (digits only; non-digit lookalikes like `narrator-x` are denied); `plan_write` requires exact `coordinator`; standing-role sessions (`coordinator`/`narrator`/`monitor`/`verifier` — verifier is an OpenCode-host expansion, #1409) must post as themselves, while worker sessions post under their instance member name. Narrator files-only post/wait denials are an OpenCode-host expansion, not agy parity (#1408; agy narrator is an ordinary worker role), enforced in the tool body and core/CLI paths. `swarm_kill` is coordinator/parent-only behind the land guard, `swarm_model` refuses busy members, and `swarm_title` is coordinator-only. A `permission.evaluate` hook denies `shell` for narrator/monitor.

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

`teamwork_board_wait` blocks (up to 55s per call; the agent re-calls on `timeout`). A `@name` post wakes a member parked inside it — wake is delivery for parked members. A post alone never resumes a stopped/ended session: re-wake a leaf by prompting its bound session via `teamwork_swarm_prompt` (conversation kept), or — when that session is gone — spawn a fresh worker session under a fresh name (`teamwork_swarm_add` rejects bound members under a different brief); its first `teamwork_board_wait` returns the brief.

`@name` remains a matching rule (`@own-name|@prefix|@all|@#channel`, own posts excluded) on both the park and the `member`-filtered read paths. `@#channel` wakes subscribers to that channel from any home channel (`@#main` is refused; use `@all`), and `main` is implicit. Coordinators must verify completion on the board and on-disk artifacts, never from session return text — a leaf can return cleanly having posted nothing at all.

### Completion protocol

Briefs use exact member names (never a name that is a dash-prefix of a sibling's). Workers bind reports with a structured `teamwork_board_post` (`kind:"done"`) whose text starts `[done] brief=#<N> <summary>`, where `#<N>` is the brief's `#seq`. Do not prefix `@coordinator`: the tool prepends `[done]` when absent and records `mentions:["coordinator"]`, so a leading `@coordinator` yields `[done] @coordinator [done] …` and breaks the `brief=#<N>` binding.

`opencode-teamwork status` derives an advisory `incomplete=` list from board state (accepts legacy unbound `[done]` by sequence; unreadable boards report `incomplete=unknown`) — it is a hint, not verification. The coordinator's board + artifact check is authoritative.

### Auto-resume (opt-in)

`swarm_add` accepts `autoResume` (default `false`) and `maxAutoResumes` (1..20, default 3), and `board_post` accepts `resumeStopped`. Only direct `@<name>` mentions of bound `stopped` workers prompt their session (`[auto-resume] …`), with a 5000ms cooldown, an `autoResumeCount` cap, and skipped diagnostics. `@all`/`@#channel`/broadcasts never trigger it, and killed members are never resumed.

### Worker isolation and trust boundary

OpenCode v2.6.7 has no `session.create` plugin/MCP stripping surface (live probe, [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9), so `swarm_add` does not strip plugins/MCP: workers inherit host/project plugins and MCP servers.

Opt-in `isolateWorkers: true` on `run_create` (or per-member `isolated: true` on `swarm_add`) enforces best-effort MCP denial in the `permission.evaluate` hook for bound worker sessions: legacy `mcp*` action/tool names plus `<server>_<tool>` actions whose server name is configured in OpenCode config or `OPENCODE_CONFIG_CONTENT` (for example configured server `spike` → action `spike_echo`). Non-MCP tools are preserved, and enforcement is limited to tools that assert permission (custom Code Mode tools are not stripped).

For untrusted repositories, run workers in isolated OpenCode profiles or the containerized sandbox (`contrib/opencode-sandbox/`): the default mock profile (`sandbox`) uses `network_mode: none` (network-isolated), while the live-model Magpie profile (`sandbox-magpie`, `--backend magpie`) uses `network_mode: host` (allowing worker commands to reach host-network services). Both mount the repository read-only at `/repo` and keep a writable `/workspace` (not unrestricted host filesystem access).

## Limitations and host notes

- **Host quota numbers are feature-detected and degraded on OpenCode v2.6.7.** When `ctx.model.list()`/`ctx.provider.list()` expose `quota_remaining`/`quota_resets` (or a nested `quota` object), `swarm_models` renders the real values. OpenCode v2.6.7 exposes no quota/rate fields (live probe, [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §9), so it keeps rendering `quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)`. Declared allowances and `[quota]` posts are operator numbers, never host quota.
- **`mode`/`sandbox` config has no host equivalent** in the proven API (agent frontmatter permissions and `--auto` govern; no fake flags). `doctor` warns on unsupported `mode`/`sandbox` keys, the CLI rejects `--mode`/`--sandbox` with exit 2 and actionable guidance, and plugin `run_create`/`swarm_add` keep strict schema rejection with the same mapping hint. `effort` maps to a runtime-listed model `variant`; named workflow tiers are operator-declared (`tiers`), never hardcoded.
- **Fork is feature-detected.** `swarm_add` uses native `ctx.session.fork` when the host exposes it (`forkMode=native`); OpenCode v2.6.7 has no `session.fork`/`session.create` fork parameter (live probe, §9), so it injects the source session's recent context (`forkMode=context-injection`).
- **Worker plugin/MCP isolation is best-effort.** Workers are not stripped of plugins/MCP at `session.create`; `isolateWorkers`/`isolated` only adds `permission.evaluate` denial for MCP tool calls that assert permission. See [Worker isolation and trust boundary](#worker-isolation-and-trust-boundary).
- **CLI control queue requires a live plugin heartbeat** for dispatch and `workflow`; otherwise cooperative fallback applies. Requests are HMAC-bound to the heartbeat token and unsigned/tampered requests are ignored (#1394); this is an authentication boundary for queue files, not a defense against a same-UID process able to read `plugin.lock`. Workflow background records are process-local.
- **Monitor is a park loop, not a cron service.** `teamwork_monitor_wait` runs deterministic stall detection per slice; the agent re-calls it on timeout or alert.
- **`/teamwork` host limits (H12/H13):** exact agy TUI controls (`/detach`, `Alt+J`, `Ctrl+K`, `/agents`, `/artifact`, `/resume`) are `HOST-BLOCKED` on OpenCode v2.6.7 (no keybind/command API for them); use session persistence, agent picker, CLI `status`/`monitor`, and artifacts. Headless `opencode run` does not expand slash commands — use the `teamwork_start` tool; the slash executor returns structured `{ok:false,error}` on failure and warns loudly when `command.transform` is missing (#1399). Integrity modes are prompt/gate conventions; `permission.evaluate` confines worker edits/read-only gate roles and denies known shell mutations, but the classifier is defense-in-depth, not airtight, and the dedicated `~/teamwork_projects/<name>` workspace is a convention, not a sandbox. There is no `teamwork_success_auditor` TypeName; completion is route-correct: General/lean/proof `final_gate`, document `document_victory_auditor`, optimizer `optimizer_victory_auditor`, legacy swe `victory_auditor`.
- **Ground-truth divergence labels (2026-12-29-r1):** route aliases (#1396), declarative `run_workflow` / finish-gate PORT_DECISION (#1397/#1405), files-only narrator (#1408) and verifier standing role (#1409) OpenCode-host expansions, `/swarm` join + backend unsupported (#1410), rotation deviation (#1422), workspace/XDG inversion deviation (#1424), and mid-cycle agy 1.6.5 drift with audit pin 1.6.4 retained (#1427) are recorded in [`docs/GROUND_TRUTH.md`](docs/GROUND_TRUTH.md) §1/§4.1–4.3. Trace harness bundles carry `INCOMPLETE.txt` on external kill and require `--timeout >= 120` for preflight runs (#1402); e2e scaffold runs in `bun run check` (#1400).

## Project layout

| Path | What |
|---|---|
| `src/core/index.ts` | XDG run store, board (seq + wake rules + token-owned cross-process lock), member registry (`members.json`) + channels/receipts, git workspaces, `view.json`/`plan.json` validators, containment (lstat/realpath, fail-closed) |
| `src/plugin/index.ts` | OpenCode v2 plugin `{id, setup}`; 26 teamwork tools under namespace `teamwork`, 22 embedded agent registrations imported from generated `embedded-agents.ts`, `/teamwork` command, `/teamwork` permission confinement |
| `src/plugin/embedded-agents.ts` | Generated (pretty-printed) embedded agent definitions from `agents/*.md`; bundled into single-file `dist/plugin/index.js` (#1398) |
| `src/cli/index.ts` | `doctor` / `status` (incl. member sublines + advisory `incomplete=`) / `run create` / `board` / `post` / `wake` / `add` / `monitor` / `kill` / `land` / `tiers` / `workflow` (live-plugin control queue; `--offline` on cooperative verbs) |
| `agents/` | `coordinator` (primary), `worker`, `narrator`, `monitor`, `verifier`, and 17 `/teamwork` role definitions (`teamwork` Sentinel, interviewer, orchestrator, specialists, gates including distinct optimizer/document victory auditors, legacy opt-ins) |
| `tests/unit/` | Unit tests (core/plugin/cli, `bun:test`) |
| `tests/e2e/` | Real-runtime E2E tests (`runtime.test.ts` — bundled plugin in a throwaway project, driven by the installed `opencode` binary, no mocked loader) plus a direct-import scaffold smoke (`e2e.test.ts`, not host coverage) |
| `contrib/opencode-sandbox/` | Repeatable Docker test and capability-mapping suite: pinned OpenCode v2.6.7 + Bun 1.4.4, offline OpenAI mock (Tiers 0/1), host Magpie alias proxy (Tier 2), per-scenario trace bundles and `report.json`/`report.md` scorecards |
| `contrib/agy-sandbox/` | Gateway sandbox for live `/teamwork` analysis without a Google account |
| `.github/workflows/host-drift.yml` | Weekly (Mon 05:17 UTC) + manual-dispatch host-drift probe against pinned OpenCode v2.6.7 |

## Development

```sh
bun install
bun run check      # typecheck + lint + unit + e2e scaffold + build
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
