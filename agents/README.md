# agents/ — minimal swarm agent definitions (M3)

Markdown agent definitions justified by `docs/GROUND_TRUTH.md` §4.1/§11.
No model roster is hardcoded (§5: runtime-governed).

## Host format (empirically verified, OpenCode v2.6.6)

Verified read-only against the installed host before writing these files:

- `opencode debug agents --help` → `List all agents`; `opencode debug agents`
  returns JSON agents with `id`, `name`, `description`, `mode`
  (`primary`/`subagent`), `system`, `permissions` (builtins: `build`,
  `compaction`, `explore`, `general`, `plan`, `summary`, `title`).
- Probe: a temp project `.opencode/agents/probe.md` with frontmatter
  `description:` + `mode: subagent` and a one-line body appeared in
  `opencode debug agents` as `{id: "probe", mode: "subagent", system: "<body>"}`.
- Second probe: frontmatter `name: zzprobe` **overrides** the filename id
  (`{id: "zzprobe", mode: "primary"}`) — so `name`/`description`/`mode` are
  all real keys; body is the system prompt.
- `~/.config/opencode/agent(s)/`: none present on this host (names only
  checked; no secrets read).

**OpenCode host format only (#1238):** these files are `.opencode/agents/*.md`
OpenCode definitions. agy 1.6.4's separate workspace Markdown loader reads
**both** `.agents/agents/<name>/agent.md` (nested) and `.agents/agents/<name>.md`
(flat); in both forms frontmatter `name` selects the agent id and requires
`name`/`description`, while `tools` is validated against its native registry.
OpenCode `mode`/`permissions` are accepted but silently ignored, leaving the
default six tools — see `docs/GROUND_TRUTH.md` §3. Do not copy these files
there expecting OpenCode semantics.

Files here use YAML frontmatter plus body = system prompt. All twenty-two carry
`name`/`description`/`mode`; every agent except coordinator carries a
`permissions:` block (layer 2 of 2 role enforcement) listing
`action`/`resource`/`effect` rules whose effect is `allow`, `deny`, or `ask`.
The twenty-two shipped files are the five swarm roles (`coordinator`, `worker`,
`narrator`, `monitor`, `verifier`) plus the seventeen `/teamwork` roles
(`teamwork` Sentinel, `teamwork-interviewer`, `teamwork-orchestrator`,
`teamwork-spec-miner`, `teamwork-spec-reviewer`, `teamwork-test-writer`,
`teamwork-implementer`, `teamwork-reviewer`, `teamwork-challenger`,
`teamwork-critic`, `teamwork-auditor`, `teamwork-victory-auditor`,
`teamwork-optimizer-victory-auditor`, `teamwork-document-victory-auditor`,
`teamwork-dependency`, `teamwork-explorer`, `teamwork-worker`).
All-channel roles are only `coordinator`, `narrator` (incl. `narrator-N`
shards), and `monitor` (incl. `monitor-N` shards); `verifier` is not
all-channel — its default view is `main`+subscriptions unless
`channel:"*"`. Install **only the shipped agent files by name** into `.opencode/agents/`
(prefer plugin registration, which embeds all twenty-two; never copy a `*.md`
glob: this `README.md` is not an agent definition and installing it registers
a bogus agent). The agent id is the `name` field (fallback: filename).

## Index

| File | Role | GROUND_TRUTH |
|---|---|---|
| `coordinator.md` | Creates the run, writes `plan.json`, briefs workers via `@name` posts, waits, dispatches verifiers; does small/coupled work itself (§4.1 sizing variant). `mode: primary`. | §4.1, §8 (`plan.json`), §11 |
| `narrator.md` | OpenCode-host expansion (#1408, not agy parity): maintains `view.json` only (schema/enums §8); never posts, never edits code. | OpenCode expansion, §8 |
| `monitor.md` | Parks in `teamwork_monitor_wait` (deterministic registry+board stall check per slice): stall = every live member except monitor-role members and `monitor`/`monitor-N` names (any role), coordinator included, `waiting\|stopped\|error` — or `working` with stale registry receipts older than 600000ms (10 minutes), classed `hung` — with the job unfinished; dormant on coordinator `[done]` as newest non-monitor board post (trailing monitor posts ignored; any later non-monitor post breaks it), 5 quiet ticks only when nobody is `working` (a working member keeps it ticking, #603), or every non-monitor member killed incl. coordinator (`no-live-members` — needs the coordinator record killed too, but both `swarm_kill` and CLI `kill` refuse the coordinator record — unreachable in normal operation, legacy coordinator-less runs only, see monitor.md). | §4.1 |
| `verifier.md` | OpenCode-host expansion (#1409, not agy parity): runs tests only (1 per 2–4 workers), never edits product files, reports PASS/FAIL by board post. | OpenCode expansion |
| `/teamwork` roles | 17 role prompts: Sentinel `teamwork`, interviewer, orchestrator, spec miner/reviewer, test writer, implementer, reviewer, challenger, critic, auditor, victory auditor, distinct optimizer/document victory auditors, dependency, legacy explorer/worker. | §4.3 |
| `worker.md` | Executes one `@name` brief; board-only teamwork channel variant (no subagent spawn, no peer-messaging tool offered; plugins/MCP are host-config governed, not stripped by `swarm_add`); wakes only on `@own-name\|@prefix\|@all\|@#channel` (`@#channel` wakes from any home channel for subscribed channels; `main` implicit; `@#main` refused; only coordinator/narrator/monitor are all-channel (incl. `narrator-N`/`monitor-N` shards), `verifier` is not); posts structured `kind:"done"` `[done] brief=#<N>`. | §4.1, §8 |

## Tool ids (plugin contract, `codemode:false`)

Agents reference the flat effective ids exactly as registered
(namespace `teamwork`, joined as `teamwork_` + tool name — there is **no**
dotted form at `codemode:false`): `teamwork_ping`, `teamwork_run_create`,
`teamwork_run_list`, `teamwork_board_post`, `teamwork_board_read`,
`teamwork_board_wait`, `teamwork_monitor_wait`, `teamwork_view_write`,
`teamwork_plan_write`, `teamwork_swarm_add`, `teamwork_swarm_status`,
`teamwork_swarm_kill`, `teamwork_swarm_prompt`, `teamwork_swarm_model`,
`teamwork_swarm_models`, `teamwork_swarm_title`, `teamwork_swarm_channel`,
`teamwork_workflow_run`, `teamwork_workflow_status`, `teamwork_start`,
`teamwork_interview`, `teamwork_plan`, `teamwork_spawn`, `teamwork_rotate`,
`teamwork_gate`, `teamwork_status` (26 tools). The prompt-lint in
`tests/unit/cli.test.ts` asserts every `teamwork_…` token in these files
is in that allowlist, and the parity harness in `tests/unit/plugin.test.ts`
asserts each transcribed `required` set matches the registered plugin
schemas, so a renamed or invented tool name or a required-field drift
fails the unit suite.
