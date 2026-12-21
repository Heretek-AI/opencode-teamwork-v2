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

Files here use exactly that proven shape: YAML frontmatter
(`name`/`description`/`mode`), body = system prompt. They are shipped
definitions to be installed as `.opencode/agents/*.md`; the agent id is the
`name` field (fallback: filename).

## Index

| File | Role | GROUND_TRUTH |
|---|---|---|
| `coordinator.md` | Creates the run, writes `plan.json`, briefs workers via `@name` posts, waits, dispatches verifiers; does small/coupled work itself (§4.1 sizing variant). `mode: primary`. | §4.1, §8 (`plan.json`), §11 |
| `narrator.md` | Maintains `view.json` only (schema/enums §8); never posts, never edits code. | §4.1, §8 |
| `monitor.md` | Cron `*/3` stall detector: stall = all live non-monitor/coordinator workers `waiting\|stopped`; re-post on change/3 ticks, stop after 3 alerts. | §4.1 |
| `verifier.md` | Runs tests only (1 per 2–4 workers), never edits product files, reports PASS/FAIL by board post. | §4.1 |
| `worker.md` | Executes one `@name` brief; board-only channel variant (no subagents/messaging/plugins/MCP); wakes only on `@own-name\|@prefix\|@all`; posts `@coordinator [done]`. | §4.1, §8 |

## Tool-id seam (Team 1 plugin contract, integrated by coordinator)

Agents reference effective ids per the plugin contract
(namespace `teamwork` + pinned codemode): `teamwork_ping`,
`teamwork_run_create`, `teamwork_run_list`, `teamwork_board_post`,
`teamwork_board_read`, `teamwork_board_wait`, `teamwork_view_write`,
`teamwork_plan_write` (Code Mode dotted form: `teamwork.<name>`).
If Team 1 renames a tool, update the ids here and in `src/cli/index.ts`
seam comments together.
