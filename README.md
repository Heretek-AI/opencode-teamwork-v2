# @heretek-ai/opencode-teamwork-v2

Antigravity-style swarm orchestration for OpenCode, rebuilt clean-room.
Current release: [`v1.4.0`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.4.0)
(2026-12-28) — feature release closing #1343–#1349: install/CLI doctor
ergonomics, file-backed XDG control queue and CLI `workflow` verb, opt-in
auto-resume, explicit `mode`/`sandbox` diagnostics, feature-detected native
fork and host quota, and best-effort MCP isolation/trust-boundary
diagnostics, plus the `contrib/opencode-sandbox/` suite and embedded plugin
agent registration added since `v1.3.2` (npm Trusted Publishing via GitHub
Actions OIDC, no token). Contains the full greenfield system (Tier 3 swarm completion plus the
2026-12-23, 2026-12-25, 2026-12-26, 2026-12-27, 2026-12-27-r2,
2026-12-27-r3 + re, and 2026-12-28 audit remediation cycles:
[PR #488](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/488),
[PR #669](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/669),
[PR #801](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/801),
[PR #888](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/888),
[PR #940](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/940),
Epic #1093, Epic #1282, and
[PR #1325](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/1325),
Epic #1324) plus the `contrib/agy-sandbox/` gateway sandbox for live
`/teamwork` analysis without a Google account. Previous releases:
[`v1.3.2`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.3.2)
(2026-12-28, SonarCloud remediation),
[`v1.3.1`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.3.1)
(2026-12-28, first npm-published greenfield cut, code identical to `v1.3.0`),
[`v1.2.0`](https://github.com/Heretek-AI/opencode-teamwork-v2/releases/tag/v1.2.0)
(2026-12-26), and the
`v0.1.0` greenfield rebuild (PR #111).

One Teamwork run mirrors the `agy` 1.6.4 native-swarm topology
(`docs/GROUND_TRUTH.md` §4): a **coordinator** creates a run, briefs named
**workers** via a shared board (`@name` doorbell semantics, `#seq`
references), and workers report back with a structured `teamwork_board_post` (`kind:"done"`)
whose text starts `[done] brief=#<N> <summary>`. Standing roles: **narrator** (writes
`view.json` only), **monitor** (stall detection), **verifier**
(tests/regressions only, never edits product files).

> **Wake semantics (honest limit, probed #112, Tier 3C):**
> `teamwork_board_wait` **blocks** (≤55s per call; the agent re-calls on
> `timeout`) and a `@name` post wakes a member parked inside it — wake is
> delivery for parked members. But `board_post` alone never resumes a
> **stopped/ended** session: re-waking a leaf means prompting its bound
> session via `teamwork_swarm_prompt` (#316, conversation kept), or —
> when that session is gone — spawning a **fresh** worker session under a
> fresh name (`teamwork_swarm_add` rejects bound members under a
> different brief) whose first `teamwork_board_wait` returns the brief.
> `@name`
> remains a *matching rule* (`@own-name|@prefix|@all|@#channel`, own posts
> excluded) on both the park and the `member`-filtered read paths.
> Coordinators must verify completion on the board + on-disk artifacts,
> never from session return text — a leaf can return cleanly having
> posted nothing at all.

Verified against **OpenCode v2.6.7** (host runtime contract in
`GROUND_TRUTH.md` §9). Zero runtime dependencies.

## Layout

| Path | What |
|---|---|
| `src/core/index.ts` | XDG run store, board (seq + wake rules + token-owned cross-process lock), member registry (`members.json`) + channels/receipts, git workspaces, `view.json`/`plan.json` validators, containment (lstat/realpath, fail-closed) |
| `src/plugin/index.ts` | OpenCode v2 plugin `{id, setup}`; teamwork tools under namespace `teamwork` (see Tools) |
| `src/cli/index.ts` | `doctor` / `status` (incl. member sublines + advisory `incomplete=`) / `run create` / `board` / `post` / `wake` / `add` / `monitor` / `kill` / `land` / `tiers` / `workflow` (live-plugin control queue; `--offline` on cooperative verbs) |
| `agents/` | `coordinator` (primary), `worker`, `narrator`, `monitor`, `verifier` |
| `tests/unit/` | Unit tests (core/plugin/cli, bun:test) |
| `tests/e2e/` | E2E: real-runtime tests (`runtime.test.ts` — bundled plugin in a throwaway project, driven by the installed `opencode` binary, no mocked loader) plus a direct-import scaffold smoke (`e2e.test.ts`, not host coverage) |
| `contrib/opencode-sandbox/` | Repeatable Docker test & capability-mapping suite: pinned OpenCode v2.6.7 + Bun 1.4.4, offline route-aware OpenAI mock (Tiers 0/1), host Magpie alias proxy (Tier 2), per-scenario trace bundles and `report.json`/`report.md` scorecards |
| `.github/workflows/host-drift.yml` | Weekly (Mon 05:17 UTC) + dispatch host-drift probe (no-model checks vs pinned OpenCode v2.6.7 CLI; infra vs drift reporting) |

### Tools (`teamwork_*`)

`ping`, `run_create`, `run_list`, `board_post`, `board_read`, `board_wait`,
`monitor_wait` (Tier 3E-A), `view_write`, `plan_write`, `swarm_add`,
`swarm_status`, `swarm_kill`, `swarm_prompt`, `swarm_model`, `swarm_models`,
`swarm_title`, `swarm_channel`, `workflow_run`, `workflow_status` —
19 tools at full Tier-3 integration:
swarm lifecycle over the host session API (bound spawn + board brief,
land-guarded interrupt kill, conversation-kept model switch), a blocking
board park, a monitor park that runs deterministic stall detection, and
an in-plugin dynamic-workflow runtime (schema finish gate, token/agent/
second budgets). All schemas are strict (`additionalProperties: false`)
and re-validated in `execute`; failures return `ERROR: …` content
instead of throwing into the host.

Identity gates (fail-closed, #113): `view_write` accepts exact
`narrator`/`coordinator` and `narrator-N` fan-out shards (digits only, e.g.
`narrator-1`; non-digit lookalikes like `narrator-x` are denied, #384),
`plan_write` exact `coordinator`; standing-role
sessions (`coordinator`/`narrator`/`monitor`/`verifier`) must post to the
board as themselves — worker sessions post under their instance member
name; the narrator's `board_post` is denied in the tool body (CLI `post` and
core `appendBoardMessage` refuse narrator/narrator-N authors too, #857).
`swarm_kill` is coordinator/parent-only behind the land guard,
`swarm_model` refuses busy members, `swarm_title` is coordinator-only.
A `permission.evaluate` hook denies `shell` for narrator/monitor.
Split-proven on the live host (2026-12-22 Tier B1 probe, `GROUND_TRUTH.md`
§9): the `permission.evaluate` deny mutation **is enforced** on v2.6.6 for
the surfaces it fires on (narrator shell leg denied, worker positive
control allowed), while the `tool.execute.before` deny mutation does
**not** block plain custom-tool execution — those gates rest on agent
frontmatter plus the deterministic tool-body checks above. (The earlier
Tier-3E-B probe was inconclusive for this surface because the shipped
narrator frontmatter means shell/board_post are never offered to the
narrator model, so no attempt was observed; B1 forced the attempt.)

**Completion protocol (#112):** briefs use exact member names (never a
name that is a dash-prefix of a sibling's); workers bind reports with a
structured `teamwork_board_post` (`kind:"done"`) whose text starts
`[done] brief=#<N> <summary>` where `#<N>` is the brief's `#seq`. Do not
prefix `@coordinator`: the tool prepends `[done]` when absent and records
`mentions:["coordinator"]`, so a leading `@coordinator` yields
`[done] @coordinator [done] …` and breaks the `brief=#<N>` binding.
`opencode-teamwork status` derives an **advisory** `incomplete=` list from
board state (accepts legacy unbound `[done]` by sequence; unreadable
boards report `incomplete=unknown`) — it is a hint, not verification:
the coordinator's board + artifact check is authoritative.

Run artifacts live outside the target repo at
`<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`
(`run.json`, `board.jsonl`, `members.json`, `view.json`, `plan.json`).
Member workspaces: `inherit` (default/readers) uses the project dir
itself and kill deletes nothing; `share` (git worktree) and `branch`
(isolated clone) live inside the project at
`.teamwork-workspaces/<runId>/<member>/` and kill deletes only those,
after landing. The CLI records landing with `opencode-teamwork land`
for clean or dirty trees after a cherry-pick/unmerged commit (merged
branches auto-land on refresh); dirty share/branch edits still veto a non-force
kill (inherit members are surveyed at the CLI land/kill surface; a
plugin inherit kill deletes nothing). Worker sessions are not plugin/MCP-free:
`swarm_add` does not strip plugins/MCP (OpenCode v2.6.7 has no
`session.create` plugin/MCP stripping surface — live probe, `docs/GROUND_TRUTH.md`
§9), so workers inherit host/project plugins and MCP servers. Opt-in
`isolateWorkers: true` on `run_create` (or per-member `isolated: true` on
`swarm_add`) enforces best-effort MCP denial in the `permission.evaluate` hook
for bound worker sessions: legacy `mcp*` action/tool names plus `<server>_<tool>`
actions whose server name is configured in OpenCode config or
`OPENCODE_CONFIG_CONTENT` (the recorded v2.6.7 MCP shape, e.g. configured
server `spike` → action `spike_echo`); non-MCP tools are preserved, and
enforcement is limited to tools that assert permission (custom Code Mode
tools are not stripped). For untrusted repositories run workers in isolated
OpenCode profiles or the containerized sandbox (`contrib/opencode-sandbox/`):
the default mock profile (`sandbox`) uses `network_mode: none` (network-isolated),
while the live-model Magpie profile (`sandbox-magpie`, `--backend magpie`)
uses `network_mode: host`, allowing worker commands to reach host-network
services; both mount the repository read-only at `/repo` and keep a writable
`/workspace` (not unrestricted host filesystem access).

### Honest limits (degraded / blocked)

- **Host quota numbers: feature-detected, degraded on v2.6.7.** When
  `ctx.model.list()`/`ctx.provider.list()` expose `quota_remaining`/
  `quota_resets` (or a nested `quota` object), `swarm_models` renders the
  real values. OpenCode v2.6.7 exposes no quota/rate fields (live probe,
  `docs/GROUND_TRUTH.md` §9), so there it keeps rendering
  `quota_remaining=unknown(degraded:no-host-quota-surface)
  quota_resets=unknown(degraded:no-host-quota-surface)`; declared
  allowances/`[quota]` posts remain operator numbers, never host quota.
- **CLI control queue + cooperative fallback:** `kill`/`add`/`post`/`wake`
  dispatch to a live plugin through the file-backed XDG
  `<runDir>/control/` queue (short-lived `--offline` skips the queue) when a
  fresh `plugin.lock` heartbeat exists; the live plugin poller executes the
  real `swarm_kill`/`swarm_add`/`board_post`/`swarm_prompt` handlers. Without
  a live plugin they fall back to cooperative mode: `kill` only sets the
  killed flag (exit 4; host interrupt needs in-session `swarm_kill`;
  already-killed exits 0), `add` registers an unbound member only (exit 4 —
  bind with `teamwork_swarm_add`), and `post`/`wake` only append board
  doorbells for parked members. `board` can filter by member or channel
  (`--channel <name|*>`).
- **Workflow from the bare CLI requires a live plugin heartbeat.** The CLI
  `workflow <runId> (--script <js>|--script-path <file>) [--description
  <text>] [--timeout <ms>]` verb queues `workflow_run` through the control
  queue and exits 1 with guidance when no live plugin heartbeat exists.
  Workflow background records remain process-local.
- **`mode`/`sandbox` config: no host equivalent** in the proven API
  (agent frontmatter permissions + `--auto` govern; no fake flags). `doctor`
  warns on unsupported `mode`/`sandbox` config keys (including `teamwork`
  blocks); CLI rejects `--mode`/`--sandbox` with exit 2 and actionable
  guidance; plugin `run_create`/`swarm_add` keep strict schema rejection with
  the same mapping hint. `effort` maps to a runtime-listed model `variant`;
  named workflow tiers are operator-declared (`tiers` CLI), never hardcoded.
- **Fork is feature-detected:** `swarm_add` uses native `ctx.session.fork`
  when the host exposes it (`forkMode=native`) and otherwise injects the
  source session's recent context (`forkMode=context-injection`). OpenCode
  v2.6.7 has no `session.fork`/`session.create` fork parameter (live probe,
  §9), so v2.6.7 takes the context-injection fallback.
- **Auto-resume is opt-in (default off):** `swarm_add` accepts
  `autoResume`/`maxAutoResumes` (default 3) and `board_post` accepts
  `resumeStopped`; only direct `@<name>` mentions of bound `stopped` workers
  prompt their session (`[auto-resume] …`), with a 5000ms cooldown,
  `autoResumeCount` cap, and skipped diagnostics. `@all`/`@#channel`/
  broadcasts never trigger it, and killed members are never resumed.
- **Worker isolation is best-effort:** OpenCode v2.6.7 does not strip
  plugins/MCP at `session.create`; `isolateWorkers: true` on `run_create` or
  `isolated: true` on `swarm_add` denies `mcp*` permission events and
  `<server>_<tool>` actions for servers configured in OpenCode config /
  `OPENCODE_CONFIG_CONTENT` in `permission.evaluate` for bound workers
  (enforced for tools that assert permission; custom tools are not blocked by
  the hook). For untrusted repositories use isolated OpenCode profiles or
  `contrib/opencode-sandbox/`: the default mock profile is network-isolated
  (`network_mode: none`), the live `magpie` profile uses `network_mode: host`
  (host-network reachable), and both mount `/repo` read-only with a writable
  `/workspace`.

### Setup

Requires bun ≥1.4.4 (declared as `engines.bun` in `package.json`; the CLI
bin runs under its `#!/usr/bin/env bun` shebang, so a node-only install
cannot execute it) and OpenCode v2.6.7. In your project `opencode.json`:

```json
{ "experimental": { "todo": true, "subagent_depth": 2 } }
```

Install into your **target project** (commands below run in this package
checkout; `$TARGET` is your project root — using relative paths here would
install into this repo instead):

```sh
TARGET=/path/to/your-project
mkdir -p "$TARGET/.opencode/plugins"
bun install   # in this checkout: devDeps; `prepare` runs scripts/build.mjs
bun run build # refresh dist/ if src/ changed since install
cp dist/plugin/index.js "$TARGET/.opencode/plugins/teamwork.js"
bun link      # put the `opencode-teamwork` bin on PATH (~/.bun/bin -> dist/cli/index.js)
```

`scripts/build.mjs` emits `dist/plugin/index.js` and `dist/cli/index.js`
as bundled single-file entries, so the plugin file copied above loads
alone in `.opencode/plugins/`. The plugin registers the five shipped
agents (`coordinator`, `worker`, `narrator`, `monitor`, `verifier`)
through OpenCode's `agent.transform` API at load using the embedded
copies of `agents/*.md` (kept in sync by
`bun scripts/sync-agent-prompts.ts --check`), so installing the plugin
alone — including adding `"@heretek-ai/opencode-teamwork-v2"` to
`opencode.json` `plugins` — makes the agents available without a
separate copy step. Copying `agents/coordinator.md`,
`agents/worker.md`, `agents/narrator.md`, `agents/monitor.md`, and
`agents/verifier.md` into `$TARGET/.opencode/agents/` remains supported
as an explicit override (host/global/project agent definitions take
precedence; copy them by name, never `*.md` glob — `agents/README.md`
is not an agent definition). Verify the catalog with
`opencode debug agents --standalone`. Verify the bin resolves before
use: `which opencode-teamwork` and `opencode-teamwork doctor` (doctor
always exits 0; problems are `WARN:` lines — it now also warns when
`opencode-teamwork` is missing from `PATH`, when the OpenCode agent catalog
lacks any of the five shipped agents, when the legacy
`~/.config/opencode/teamwork.json` is stale, and when `opencode.json` uses
unsupported `mode`/`sandbox` keys). This step is required for CLI-only
verbs (`land`/`tiers` and the `workflow` control-queue verb): the
coordinator prefers in-session `teamwork_*` tools and checks
`command -v opencode-teamwork` before falling back to
`bunx @heretek-ai/opencode-teamwork-v2 <verb>` for CLI-only verbs. The
live plugin runs a per-run control poller so CLI `kill`/`add`/`post`/`wake`
(and `workflow` with a live heartbeat) execute through the plugin; without
a live plugin they fall back to cooperative behavior (`--offline` forces
the cooperative path).

Then, in the target project, ask the coordinator agent to create a run
and brief workers.

### Develop

```sh
bun install
bun run check      # typecheck + lint + unit tests + build
bun run test:e2e   # real opencode runtime (needs global model config)
bun run src/cli/index.ts doctor
```

Host drift: `.github/workflows/host-drift.yml` runs weekly (Mondays
05:17 UTC) + manual dispatch only, installs the pinned OpenCode CLI
v2.6.7 and asserts plugin load + agent catalog with no model call; infra
failures are reported distinctly from drift.

### Docs

- `contrib/opencode-sandbox/README.md` — repeatable Docker test & capability-mapping suite (offline mock Tier 0/1 + live Magpie Tier 2 scorecards, interactive TTY dump)
- `docs/GROUND_TRUTH.md` — clean-room behavioral spec (REA vs current `agy` 1.6.4 pin + live CLI + `~/.gemini` builtin assets + v2.6.6 spikes)
- `docs/NOTES.md` — empirical log, milestone evidence, audit dispositions (#112 probe included)

History: greenfield rebuild Epic #105 (M1 #106 – M5 #110, PR #111,
`v0.1.0`); post-release #112 (PR #118), #113 (PR #117), #114
(PRs #120/#121), #115 (PR #116) — all closed. Tier 3 (3A–3E), Tier 2
remediation, Tier 1 hardening, the merged #488 audit remediation, and the
2026-12-23 cycle remediation ([PR #669](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/669),
Epic #668) shipped together as `v1.1.0`; the 2026-12-25 and 2026-12-26
cycle remediations ([PR #801](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/801),
Epic #800; [PR #888](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/888),
Epic #887) shipped as `v1.2.0`; the 2026-12-27 cycle remediation
([PR #940](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/940),
Epic #939), the 2026-12-27-r2 cycle remediation (Epic #1093, Audit #941),
the 2026-12-27-r3 + re cycle remediation (Epic #1282; Audit Epics #1095
and #1273), the gateway sandbox, and the 2026-12-28 cycle remediation
([PR #1325](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/1325),
Epic #1324) shipped as `v1.3.0`; `v1.3.1` adds the npm OIDC
trusted-publishing workflow; the 2026-12-28 SonarCloud remediation
(PRs #1329–#1340) cleared all 647 open project issues and shipped as
`v1.3.2` (security gate green; cognitive-complexity follow-up
[#650](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/650)
paid down; 21 fleet-synced hook findings accepted pending
Heretek-AI/.github#93); `v1.4.0` adds the file-backed control queue,
opt-in auto-resume, worker MCP isolation, doctor/CLI ergonomics, explicit
`mode`/`sandbox` diagnostics, and native-fork/quota feature detection
([PR #1350](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/1350),
issues #1343–#1349), plus the `contrib/opencode-sandbox/` suite and
embedded plugin agent registration (PR #1342).
