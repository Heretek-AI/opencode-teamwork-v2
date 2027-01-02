# Changelog

All notable changes documented here (Keep a Changelog, Semver).

## [Unreleased]

## [1.6.0] - 2027-01-02 — reports that show what a check changed

### Added

- The plugin compares the files of a git project before a swarm verifier's first command and at its report, and adds what changed to the report, whichever command did it. Files that somebody else edited with a tool meanwhile are listed with that name. A file that was changed again after such an edit counts as unexplained. The list takes at most half a post; if the rest does not fit, the verifier is asked for a shorter text. Files that git ignores are not compared, and in a folder without git the report says so.

### Changed

- On the document, lean and optimizer routes of `/teamwork`, no worker and no gate starts before the `dependency` check has recorded its verdict.
- A workflow fails when a workflow it called failed or was cancelled. It used to finish as a success with the failure as its result.
- An `agentMany` prompt written as plain text with `{{item}}` in it is refused, because every agent got those words unfilled. Use `$template`.
- `opencode-teamwork add verifier-1` (or any other standing-role name) needs the matching `--role`, as in a session.
- Names inside fenced code blocks and longer code spans of a board post are no longer mentions.

### Fixed

- When the successor of a `/teamwork` Orchestrator could not start, the run was left with nobody in charge. The old Orchestrator is now replaced only once its successor runs, and keeps the run otherwise. Only the current generation may lead, so never two of them at once.
- `/teamwork` refused to replace a worker on the same files only after it had stopped it. Everything is checked first now, and a worker that cannot be stopped keeps its files.
- Isolation reaches workers with a role name of their own, and a session that could not be looked up no longer counts as unrestricted.
- A stopped member is restarted by `board_post resumeStopped` only for somebody who may prompt it.
- Read-only swarm roles may not edit, and a `/teamwork` specialist cannot rewrite the request it works on.
- Workflow budgets and `$tokens_used` count only what this workflow spent in a reused session, and cached tokens once.
- `swarm_add` on a member that already exists applies `isolated`, `autoResume` and `maxAutoResumes`. One member's copied conversation no longer reaches another that the host forked.
- A post without a channel goes to the first followed channel that is not archived, instead of failing.
- A structured value keeps its full text in a workflow `$template`. It was cut after 200 characters.
- A legacy `/teamwork` route is chosen only when its full name is written and wanted, and "from-scratch", "no external delegation" and "forbid delegation" raise the integrity mode.
- Two `/teamwork` workers may no longer own paths that differ only in letter case.
- A `teamwork_start` that is refused leaves no empty run behind.
- `opencode-teamwork doctor` reads `OPENCODE_CONFIG_CONTENT`, and config files with comments.
- `opencode-teamwork add --workspace share` says that the folder does not exist until a session is bound.

## [1.5.1] - 2026-12-30 — runs that recover instead of freezing

### Added

- A `/teamwork` run that nothing moves any more is woken with its saved state. After three wake-ups without progress the board says it is stalled, and the Sentinel, if its conversation still exists, is asked to tell you why.

### Fixed

- A specialist that ends its turn while a command still runs in the background reports when the command has finished, or after two minutes with a note that names the command.
- A `/teamwork` milestone that is dropped from the plan and added again no longer keeps its old gate verdicts.
- `/teamwork` in a folder that already has files works there. It used to point the team at a new empty folder under `~/teamwork_projects` until somebody said otherwise. Hidden files and `opencode.json` alone do not count as a project: name the folder in the interview then.
- Saying that every shortcut is off limits gives the strictest integrity mode. The interview never explained what `true` meant, so a real model sent the opposite and got the loosest one.
- The reviewer, challenger and auditor of a `/teamwork` run may open the run's own folder, where the raw logs they judge are kept. Every other folder outside the project stays closed to them.
- A package name such as `@opentui/core` in a board post is no longer taken for a mention, and a post with several unknown names is refused once with all of them.

## [1.5.0] - 2026-12-30 — `/teamwork` Sentinel pipeline, `./tui`, `/swarm`, and Agent View

### Added

- Terminal half (`./tui`): live board, `/workers`, `/artifact` review, `/detach`, a status row, and `@worker` prompts, with Antigravity's keys. A local install now needs a plugin folder with `index.js` and `tui.js`; see the README.
- `/swarm <task>` turns the current conversation into the coordinator.
- Iterative route for one self-contained change.
- Agent View (`/agentview`, `alt+l`): your conversations beside the chat, sorted by who needs you, with approvals, search, pins, archive and stop.
- Approval keys (`ctrl+k`, `/workers`, Agent View) work only once the whole command was on screen, and approve one request at a time.
- `/swarm join` makes another conversation a worker of a running swarm, and `/swarm leave` takes it out again.
- Tests that run `/swarm` and `/teamwork` on the real OpenCode server (`tests/e2e/live-agents.test.ts`).

### Changed

- `/teamwork` interviews you in your own conversation instead of a separate one.
- A gate verdict counts only from a live session of its role; a passing test gate or final audit also needs a command run in that session. A General milestone needs `test_writer`, `reviewer`, `challenger` and `auditor`, and every route needs the final audit.
- The Sentinel can record approval only after you have answered the draft, and cannot change the request while approving it. The approve key approves the draft you read, not a newer one.
- A board post that mentions an idle member starts a new turn for it. `@all` does not restart a `/teamwork` specialist that has already reported.
- `teamwork_plan` needs only milestones and workstreams with their `ownedPaths`; the rest comes from the approved request. A refused call names everything to correct at once.
- Swarm evidence notes go into the run directory instead of your project.
- Only a run's Sentinel and current Orchestrator can plan, rotate or add agents, and a specialist cannot start another run.
- `teamwork_start` skips the interview only when you wrote `[skip-interview]` yourself, and any agent that records your approval needs a message from you after the draft.
- Changing a milestone's task or files in the plan drops the gate verdicts it had. A plan whose milestones wait for each other is refused.
- `existingProject` runs in the current folder. New projects of two folders with the same name no longer share a workspace.

### Fixed

- `/teamwork` specialists never ran, because the plugin and model were not loaded in the run's workspace.
- A `/teamwork` worker can no longer edit files outside its own through a symbolic link.
- The release workflow checks the files the package really has; it would have refused to publish 1.5.0.
- Isolated workers cannot reach an MCP server whose name OpenCode rewrites, one added after start-up, or any server while the run's records cannot be read.
- Commits a `share` worker left on a second branch count as unlanded.
- One unusable command-line request no longer blocks the rest, a very long answer is shortened instead of lost, and a relative `--script-path` is read from the folder you are in.
- Workflows refuse what they used to take silently: an unknown `$` operator, a second phase name, and half an agent or token in a budget. `agentMany.mode` may be an expression.
- When one parallel workflow item fails, tool calls and `trajectory` reads of the others stop too.
- `fork: {fromMember: "coordinator"}` works, and `swarm_add` says when the host could not fork and context was copied instead.
- `swarm_add` can be retried with another effort. A failed automatic resume no longer blocks the next mention for five seconds.
- `@all-` and `@Alice` are read the same way everywhere, `@#all` does not use up the channel limit, and emoji count as the four bytes they take.
- Agents or commands that OpenCode refuses, drops or never asks for are logged. A complete registration logs one line for the agents and one for the commands.
- Tools that OpenCode keeps after unloading the plugin refuse to run.
- The `/teamwork` tools declare the limits they enforce, and a long run can record all its gate evidence. Terminal control codes are removed from the stored request.
- The verifier may run `gofmt -w=false`, which writes nothing.
- The weekly drift check loads all twenty agent files, without the plugin's own copies hiding a broken one.
- Trace redaction covers credential values at any nesting depth, and the sandbox logs hide more credential query names. The sandbox gateways read chunked requests, and the agy one refuses unknown models, team ids and timeouts.
- Command line: a mistyped `--project` is named as the problem by every command, `--help` works after `--project`, and a repeated `--offline` is refused.
- Files, agents and skills attached to `/teamwork` or `/swarm` reach the agent.
- "Do not use teamwork_swe" no longer selects that route, "fix the math in the invoice" is not a proof, and "do not delegate to juniors" does not switch on benchmark mode.
- Token totals and budgets count cached tokens, as Antigravity's do. Budgets sized on the old numbers run out sooner.
- A failed `call_tool` in a workflow is reported as `ToolError` with `tool`, `denied` and `kind`, as in Antigravity; it was `ToolDeniedError` or `WorkflowError`.
- Specialist reports now reach the orchestrator, and the orchestrator's reach your conversation; runs used to stop after the first hand-off.
- Finished sessions are recognised as idle after their first turn.
- The Test Writer could not save tests: it now writes the files of its own plan track, and only those. The other gates start after it has reported.
- A specialist that waits for a board message still counts as working, so its report is no longer lost or overtaken.
- The shell guard for the verifier, Test Writer and Success Auditor refused harmless multi-line checks and let `… | sh` through, because it took OpenCode's list of commands for a list of words.
- The Sentinel can read the finished project when it is outside your current folder, and the Success Auditor can run it from a temporary folder. Neither can edit, and other folders stay closed to both.
- The Sentinel can post on its own run's board, and `@sentinel` reaches it.
- A specialist's result no longer appears on the board twice.
- A verifier or monitor can report under any member name; before, a verifier called `checker` could not post at all.
- One stall gives at most three alerts; each alert used to restart the count.
- Worker reports and board mentions still arrive when the OpenCode server restarts, and an interrupted worker no longer looks busy forever.

### `/teamwork` Sentinel pipeline port (Wave-2)

Closes the Wave-2 verified `/teamwork` port audit (`audit-cycle:2026-12-29-teamwork-port`,

## 1353, P0 #1376, P1 #1360–#1362/#1366/#1367/#1372–#1375/#1377–#1379

P2 #1363–#1365/#1368–#1370/#1380–#1381, P3 #1371) on top of `/swarm` and
`run_workflow` with no `/swarm` regressions.

- **Core `/teamwork` state (new `src/core/index.ts` exports):** provided
  project-workspace default `~/teamwork_projects/<sanitized-project-name>`,
  validated XDG run-store artifacts under `<runDir>/teamwork/` with
  symlink-refusing containment, `O_NOFOLLOW` reads, owner-only atomic writes
  and per-agent `<runDir>/scratch/<agentId>/` directories. Added validated
  `request.json`/`ORIGINAL_REQUEST.md`/`REQUEST.md`/`prompt_draft.md`
  (immutable after explicit approval; leading `[skip-interview]` parameter
  parsing), `project-plan.json`/`PROJECT_PLAN.md`/`PEERS.md` (disjoint
  exclusive ownership map: overlapping or parent/child worker paths rejected),
  `progress.json`/`progress.md`/`PROGRESS.md`/`BRIEFING.md`/`DEAD_ENDS.md`
  (phase state machine, 32-iteration cap, oscillation dead-ends, integrity
  veto rollback flag, generation rotation + `handoff.md`, final audit PASS
  required before `completed`), and `sessions.json` session registry.
- **Verified routing and integrity modes:** six verified routes (`document`,
  `lean`, `proof-large`, `proof`, `optimizer`, `general`) plus legacy
  `swe-light`/`swe-project` only when explicitly named; no invented
  Iterative/Distributed route. Deterministic off-limits shortcut mapping
  (none → `development`, some → `demo`, all → `benchmark`; "from scratch" ≥
  `demo`; forbidding delegation → `benchmark`) with mode-specific forbidden
  lists.
- **Plugin `/teamwork` surface:** TUI `/teamwork <goal>` via
  `ctx.command.transform` (H13), with documented headless entry via the new
  `teamwork_start` tool (`opencode run` does not expand slash commands);
  Phase 1 approval hard gate and skip-interview bypass; 7 new tools
  (`teamwork_start`, `teamwork_interview`, `teamwork_plan`, `teamwork_spawn`,
  `teamwork_rotate`, `teamwork_gate`, `teamwork_status`; 26 total). Flat
  `ctx.session.create` spawning with an explicit depth budget of 3 (root →
  Sentinel → Orchestrator → Workers/Gates), clean-context generation rotation
  (retire generation N, successor receives only Request/Project Plan/Progress
  artifacts), route-correct gate recording and completion guard. 15 `/teamwork`
  agents added (20 total embedded/registered via `agent.transform`):
  Sentinel `teamwork`, interviewer, orchestrator, spec_miner/spec_reviewer/
  test_writer/implementer/reviewer/challenger/critic/auditor/victory_auditor/
  dependency, legacy explorer/worker.
- **Runtime ownership enforcement:** sessionID → role/workspace/ownedPaths map
  enforced in `permission.evaluate`: worker `edit`/`write` confined to plan
  ownedPaths (+ scratch), read-only gate roles denied edit and shell, and
  `test_writer` shell mutations denied via the existing mutation analyzer.
  Shell escape limits, prompt/gate-level integrity modes, and lack of
  `/teamwork` git-worktree isolation are documented honestly.
- **CLI, sandbox, docs:** `status` prints active `/teamwork` phase/milestone/
  generation/integrity/gates/final audit/workspace sublines (corrupt artifacts
  WARN + exit 1); `doctor` checks all 20 agents and reports `/teamwork` command
  health; new Tier-1 `t1-teamwork-pipeline` sandbox scenario covers the seven
  new tools; README, SECURITY, AGENTS.md, agents/README, GROUND_TRUTH §4.3/§11,
  and NOTES updated. Pack whitelist now includes all shipped agent Markdown
  (35 `files` entries, 36 packed files). Honest `HOST-BLOCKED` limits:
  `/detach`, `Alt+J`, `Ctrl+K`, `/agents`, `/artifact`, `/resume` keyboard/TUI
  chrome and headless slash expansion are unavailable on OpenCode v2.6.7.

### [1.4.0] - 2026-12-28 — Control queue + worker isolation release

Adds the #1343–#1349 feature set and includes the `contrib/opencode-sandbox/`
suite and embedded plugin agent registration merged after `v1.3.2`.

- **Install & CLI ergonomics (#1343):** `doctor` now warns when the
  `opencode-teamwork` CLI is missing from `PATH`, when the live OpenCode agent
  catalog (`opencode debug agents --standalone`, bounded 5s) lacks any of the
  five shipped teamwork agents, and when a stale legacy
  `~/.config/opencode/teamwork.json` exists. `teamwork_ping` result metadata
  exposes `cliPath` (`not-on-path` when unreachable); coordinator guidance now
  prefers in-session `teamwork_*` tools and falls back to
  `bunx @heretek-ai/opencode-teamwork-v2 <verb>` for CLI-only `land`/`tiers`.
- **File-backed XDG control queue (#1344):** new `<runDir>/control/` queue
  (`plugin.lock` heartbeat, atomic `requests/<id>.json`, atomic
  `responses/<id>.json`; `O_NOFOLLOW` containment, symlink refusal, 65,536-byte
  payload cap, owner-only modes). A per-run plugin poller (250ms interval,
  `unref()`ed, 5s heartbeat refresh, cleared on unload) atomically claims and
  executes `kill`/`add`/`post`/`wake`/`workflow` through the real in-session
  handlers. CLI `kill`/`add`/`post`/`wake` dispatch through the queue when a
  live heartbeat exists (`--offline` skips) and otherwise preserve cooperative
  fallback (exit 4 for `kill`/`add`); new CLI verb
  `workflow <runId> (--script <js>|--script-path <file>) [--description <text>]
  [--timeout <ms>] [--project <dir>]` dispatches `workflow_run` through the
  live queue and exits 1 without a live plugin heartbeat.
- **Opt-in auto-resume (#1348):** `MemberRecord`/`AddMemberInput` gain
  `autoResume` (default false), `autoResumeCount` (default 0), `maxAutoResumes`
  (1..20, default 3) and `lastAutoResumeAt`; `swarm_add` accepts
  `autoResume`/`maxAutoResumes`, and `board_post` accepts `resumeStopped`.
  Direct `@name` mentions on bound stopped members prompt their bound session
  with `[auto-resume] Direct board mention #<seq> from <from>: <text>`, flip
  state to `working`, and increment the count with a 5000ms cooldown; `@all`,
  `@#channel`, broadcasts and killed members never auto-resume, and loop guards
  report `autoResumeSkipped` diagnostics.
- **Explicit `mode`/`sandbox` diagnostics (#1346):** `doctor` warns on
  unsupported `mode`/`sandbox` keys in global/project `opencode.json` (and
  `teamwork` config blocks); CLI rejects `--mode`/`--sandbox` with exit 2 and
  actionable guidance; `run_create`/`swarm_add` keep strict
  `additionalProperties: false` rejection and include the mapping hint.
- **Feature-detected native fork & host quota (#1345/#1347):** `swarm_add`
  feature-detects `ctx.session.fork` (native fork, `forkMode=native`) and falls
  back cleanly to context injection with `forkMode=context-injection` on
  OpenCode v2.6.7 (probe confirmed no `session.fork`/create fork parameter);
  `swarm_models` feature-detects optional `quota_remaining`/`quota_resets`
  (and nested `quota`) on `ctx.model.list()`/`ctx.provider.list()` records,
  rendering real values when present and keeping the exact
  `unknown(degraded:no-host-quota-surface)` fallback on v2.6.7.
- **Worker MCP/plugin isolation & trust boundary (#1349):** opt-in
  `run_create` `isolateWorkers` (persisted on `run.json`) and per-member
  `swarm_add` `isolated` (persisted on `members.json`); `permission.evaluate`
  denies `mcp*` actions and `<server>_<tool>` actions for configured MCP
  servers (config / `OPENCODE_CONFIG_CONTENT`) for isolated bound workers with
  `worker session is isolated: MCP tool calls denied (#1349)` while preserving
  read/write/shell and non-MCP tools. `doctor` emits a trust-boundary INFO line
  when config declares external MCP servers or extra plugins; SECURITY/README
  document that v2.6.7 does not strip plugins/MCP at `session.create` and
  qualify the sandbox recommendation by profile (default mock is
  `network_mode: none`; live `magpie` profile is `network_mode: host`; `/repo`
  read-only, `/workspace` writable).
- **Plugin agent registration:** `setup(ctx)` now registers the five shipped
  agents (`coordinator`, `worker`, `narrator`, `monitor`, `verifier`) through
  OpenCode's `agent.transform` API using embedded copies of `agents/*.md`
  generated by `scripts/sync-agent-prompts.ts`. Installing the plugin alone
  exposes the agents; project/global agent definitions still take precedence
  and failure degrades loudly without breaking the 19 tools/2 hooks.
- **Added `contrib/opencode-sandbox/`:** repeatable Docker test and
  capability-mapping suite mirroring `contrib/agy-sandbox/` — pinned OpenCode
  v2.6.7 + Bun 1.4.4 image, offline route-aware OpenAI mock gateway (Tier 0
  boot checks + Tier 1 deterministic contract/tool/CLI scenarios), host
  Magpie OpenAI alias proxy (Tier 2 live evals + containerized
  `tests/e2e/runtime.test.ts` bridge), per-scenario trace bundles, and a
  consolidated `report.json` / `report.md` capability scorecard with
  `MANIFEST.sha256`. Key isolation uses runtime `-e` forwarding and an
  anonymous pipe fd re-exec, and `compose.yaml` never declares the Magpie
  key. `npm pack --dry-run --json` remains the exact 21-file set.

### [1.3.2] - 2026-12-28 — SonarCloud remediation release

Clears all 647 open SonarCloud issues on `Heretek-AI_opencode-teamwork-v2`
and makes the main Quality Gate green, with no API/CLI behavior or
packaging-set changes:

- **Security:** `contrib/agy-sandbox` path confinement for scenario, log and
  upstream request paths; JSON response hardening (`<`/`>`/`&` escaping and
  `X-Content-Type-Options: nosniff`); static 404/unknown-model bodies (no
  request-path reflection); checksum-pinned `ADD --checksum` for the pinned
  agy archive replacing `curl`. Two loopback-only clear-text server findings
  (`python:S5332`) documented as false positives.
- **Shell:** `contrib/agy-sandbox/{dump,run,entrypoint}.sh` use bash `[[ ]]`,
  default `case` branches, local positional parameters and merged nested
  conditionals. The 21 findings in fleet-synced `.claude/hooks/*.sh` were
  reported upstream as `Heretek-AI/.github#93` and accepted pending sync.
- **Code quality:** 296 mechanical TypeScript/JavaScript smell fixes and all
  223 TypeScript/JavaScript + 5 Python cognitive-complexity findings (S3776)
  refactored through in-file helpers (single-file packaging contract kept),
  plus final iterable-spread (S7747) cleanups. Complexity queue #650 paid
  down; local 1976-test suite, build and CI stayed green.

### [1.3.1] - 2026-12-28 — npm OIDC trusted-publishing release

First npm release from the greenfield tree (the registry's previous
`latest`, `1.0.5`, was the legacy layout). Adds the tag-triggered
`Publish Package` workflow (`.github/workflows/publish.yml`): npm Trusted
Publishing via GitHub Actions OIDC (no `NPM_TOKEN` secret),
`id-token: write` isolated to the publish job, a clean-checkout tarball
built in the unprivileged verify job and verified by sha256, identity and
exact file set before `npm publish`, with automatic provenance. Adds
`publishConfig.access: "public"` and the release preflight
`scripts/check-release.mjs`; bumps `package.json`/core `VERSION` to
1.3.1 (description, README, SECURITY and packaging-test version pins
synced). Code is otherwise identical to `v1.3.0`.

### [1.3.0] - 2026-12-28 — Gateway sandbox + audit remediation cycles 2026-12-27, 2026-12-27-r2, 2026-12-27-r3 + re, 2026-12-28

Supersedes `v1.2.0` (GitHub release; npm publish intentionally not run
for this cut). Contains everything on `main` since `v1.2.0`: the
gateway sandbox, four audit-remediation cycles, the chainsaw test
audit, and CI timing hardening. Details per cycle below (the
2026-12-28 entry follows; 2026-12-27-r3 + re, 2026-12-27-r2, and
2026-12-27 entries follow that).

- **Audit remediation cycle 2026-12-28 (Epic #1324 / Audit Epic #1285)**:
  all 21/21 Wave-2 verified findings fixed (P0/P1 vacuous; P2 2/2,
  P3 19/19): agent prompts corrected for `board_read` `sinceSeq`
  semantics; trace redaction covers presigned-URL/header signatures
  and singular credentials; plugin `contentSchema` loud-fail,
  post-cleanup hook inertness, throwing-getter registration fail-close,
  and async cross-fire rollback ownership; core lock-tombstone/
  oversized-lock reclaim, `detectStall` future/unparseable timestamps,
  sparse-escape handling, and `refs/remotes`/reflog land-guard sole-copy
  enumeration; CLI trailing-hyphen brief keying and probe temp-leak
  doctor WARN; build/lint/CI/CODEOWNERS guard hardenings; duplicate
  `--effort` trace-lock pin; SECURITY/HANDOFF doc sync. Independent
  verification, E2E base adjudication, and sabotage spot-check recorded
  in `docs/NOTES.md`.
- **Gateway sandbox for live `/teamwork` analysis**: added
  `contrib/agy-sandbox/` (pinned agy 1.6.4 Enterprise Gateway container,
  offline deterministic mock gateway, optional magpie routing-group alias
  proxy; `AGY_LLM_GATEWAY_URL` path expands `/teamwork` with no Google
  account) and `.audit-traces/bin/trace-agy.sh --gateway-model MODEL`
  allowlist with `command.json` gateway provenance, plus interactive TTY
  sessions (`run.sh --interactive`) that dump their run state/workspace via
  `dump.sh`. API-key
  `modelProvider: "gemini"` was verified to send `/teamwork` literally
  instead of expanding it. See `contrib/agy-sandbox/README.md` and
  `docs/NOTES.md`.
- **Audit remediation cycle 2026-12-27-r3 + re (Epic #1282 / Audit Epics
  #1095 + #1273)**: all 164/164 Wave-2 verified findings fixed (P0/P1
  vacuous; P2 42/42, P3 122/122): core store/git containment, publish,
  lock, workspace and legacy-tolerance hardening; plugin tool/workflow/
  authz/shell-guard/config/session-ID fixes; CLI parsing/doctor/status/
  tiers/board fixes; trace redaction/attribution/snapshot/flag fixes;
  agy-sandbox dump/gateway/proxy/validation/redaction fixes; lint gate
  hardenings and Bun-only package scripts; sandbox/trace test pins and
  fixture-leak fixes; GT/TIER3/agents doc sync; host `~/.gemini` brain/
  conversation-store permission repair (#1178, #1271). Independent
  verification, sabotage spot-check and final gate recorded in
  `docs/NOTES.md`.
- **Audit remediation cycle 2026-12-27-r2 (Epic #1093 / Audit Epic #941)**:
  all 134/134 Wave-2 verified findings fixed in strict severity waves
  (P0 vacuous, P1 4, P2 30, P3 100): git configured-hook and empty-filter
  neutralization, per-setup workflow state and cross-run session uniqueness,
  core git/lock/parser hardening, plugin hook/verifier/schema/workflow/
  monitor fixes, CLI env/version/channel/status/bounded-read fixes, trace
  redaction/model-lock/capture/timeout fixes, agy-sandbox SSE/redaction/key
  isolation/health/dump fixes, host `~/.gemini` permission hardening, and
  docs/prompt/lint/build/CI test-pin sync. Phase-5 sabotage spot-checks and
  final gate recorded in `docs/NOTES.md`.
- **Audit remediation cycle 2026-12-27 (PR #940 / Epic #939)**: all 32/32
  Wave-2 verified findings from Audit Epic #891 fixed in strict severity
  waves (P0 vacuous, P1 2, P2 17, P3 13): released-tombstone board lock
  protocol and git filter neutralization via `GIT_CONFIG_COUNT`/`KEY`/
  `VALUE` env overrides, plus plugin/core/CLI/trace/agy-sandbox/docs/narrator
  hardening (lock reclaim identity, workspace/branch guards, monitor and
  workflow cancellation, trace redaction/model-lock, sandbox proxy/dump
  fixes, narrator files-only refusal, GT/NOTES/README sync). See
  `docs/NOTES.md` cycle summary and Phase-5 sabotage proofs.

### [1.2.0] - 2026-12-26 — Audit remediation cycles 2026-12-25 + 2026-12-26

- **Audit remediation cycle 2026-12-26 (#802 → #887)**: all 69 Wave-2
  verified findings for the teams that ran (Teams 01–06; Wave-1 batches 3–5
  skipped per operator instruction) fixed in strict severity waves (P1 2,
  P2 27, P3 40; P0 vacuous): per-setup plugin tool execute registry isolation,
  killed-session rebind/standing-role lapse and exact role/coordinator gates,
  prototype-pollution own-key validation across plugin/core with null-prototype
  parsed records, bounded workflow args/schema/multipleOf/control-char
  validation, hook disposer lifecycle/nested getter fail-closed/shell guard
  closures, monitor/workflow cancellation and nested cleanup/session-removal
  propagation, core safe-integer/C1/torn-tail/orphan-reap/lock/board/plan/stall
  hardening, CLI injected-env isolation/member validation/narrator post
  refusal/land/help/prerelease fixes, trace redaction/meta/effort/symlink lock
  fixes, and GT §3/§4.1/§4.2/§8/§9/§11 OpenCode v2.6.7 + agy 1.6.4 doc sync.
  PR #888 review follow-ups add Cookie/JSON redaction boundary/escape fixes,
  multiline explicit-credential masking, legacy title byte tolerance,
  session-ID normalization compatibility and shell positional-argument
  handling. See `docs/NOTES.md` cycle/seam entries and Phase-5 sabotage proofs.

- **Audit remediation cycle 2026-12-25 (#671 → #800)**: all 108 Wave-2
  verified findings fixed in strict severity waves (P1 1, P2 28, P3 79;
  P0 vacuous): `agy` 1.6.4 pin/offset re-audit and GT §2/§4.1/§8/§11
  schema/wake/env-gate sync; swarm_add/board_post/board_wait/view_write
  preflights + binding/standing-role vetoes across non-runDir and workflow
  paths; nested workflow budget propagation, nested BudgetExceeded,
  finish-gate schema strictness/Unicode/finiteness, cancel wake and
  monitor done race; core git filter-command neutralization,
  assume-unchanged/chmod/sparse dirty survey, qualified branch refs,
  forged worktree containment, legacy-store/UTF-8/persisted-byte-cap
  integrity; CLI coordinator-kill/wake/usage-exit/atomic-add/board-health
  gates; trace-harness redaction/timeout/model-lock/symlink/quiescence/
  count fixes; lint focused/skip/noop-catch guards, build scanner and
  packaging-gate hardening; agent prompt/README/frontmatter sync plus
  release labels/CODEOWNERS. See
  [\`docs/NOTES.md\`](https://github.com/Heretek-AI/opencode-teamwork-v2/blob/main/docs/NOTES.md)
  cycle/seam entries and Phase-5 sabotage proofs.

### [1.1.0] - 2026-12-24 — Tier 3 completion + 2026-12-23 audit remediation

- **Audit remediation cycle 2026-12-23 (#652 → #668)**: all 49 Wave-2 verified
  findings fixed (P1 2, P2 11, P3 36 in strict severity waves; P0 vacuous):
  branch-mode land-guard tip counting, trace-harness snapshot/manifest
  completeness, binding-over-claim authority on every coordinator gate,
  async hook-registrar fall-through + positive hook signal, exact size-gate
  pre-bound, durable workflow discard retry + strict agent-finish gate,
  CLI doctor/help/wake/dash-value contracts, host-drift pin synced to the
  v2.6.7 verified baseline (sha256-verified), lint alias/noop/local-path/
  symlink legs with `node:`-only dist specifiers. See `docs/NOTES.md`
  cycle entry for seams (incl. #658 inherit-veto scoping) and sabotage proofs.
- **Tier 3 swarm completion (3A–3E, #176–#252)**: member registry,
  channels and delivery receipts in `members.json` (3A); git workspaces
  (`inherit`/`share`/`branch`), projectKey v2 dual-read and run HEAD pin
  (3B, #177/#183/#186/#191/#193); blocking `board_wait` park (≤55s,
  agent re-call loop) + first-touch session binding (3C,
  #182/#185/#206/#233/#242/#246); swarm lifecycle tools over the host
  session API — `swarm_add`/`swarm_status`/`swarm_kill` (land guard +
  interrupt)/`swarm_model`/`swarm_models`/`swarm_title`/`swarm_channel`
  (3D1, #180/#232/#243/#244); in-plugin dynamic workflow runtime
  `workflow_run`/`workflow_status` with schema finish gate and budgets
  (3D2, #208/#234); deterministic stall detection + `monitor_wait`, quota
  honesty (`unknown`, operator-declared allowances), CLI
  `monitor`/`kill`/`tiers` + status member table, final prompts and docs
  truth pass (3E, #187/#211/#212/#213/#214/#235/#236/#237/#238/#245/#252).
  Degraded/blocked, honestly documented: host quota numbers, true fork,
  workflow-from-bare-CLI, `mode`/`sandbox` config, and the
  `tool.execute.before` deny mutation as an execution block (split-proven
  live: `permission.evaluate` deny enforced on v2.6.6, `tool.execute.before`
  not honored for custom tools — see `docs/GROUND_TRUTH.md` §9).
- **Tier 2 remediation (2A–2D + frontmatter, #153–#223, #241–#251)**:
  wake/visibility split and normalized own-post exclusion
  (#155/#241/#242/#247/#251); schema payload bounds, host schemas and
  validator strictness (#153/#157/#159/#161/#162/#164/#188/#238);
  agent-frontmatter permission layers (#190/#243); interim prompt
  accuracy — flat tool ids, transcribed parameters (#179/#188/#192/#215);
  test-pressure audit over real core/host shapes (#216–#223).
- **Tier 1 hardening (1A–1E, #141–#189, #194–#207)**: core board
  integrity, stale-lock reclaim and corrupt-run visibility (#172);
  CLI doctor (always exit 0), discriminated version probes, strict flag
  parsing and status health exit codes (#141–#159/#189); containment /
  fd-read / identity hardening (1C); lint-CI-packaging hardening
  (#147/#158/#170/#194/#195/#197/#198/#200/#203/#204/#207); plugin
  never-throw setup, canonical hooks and loud registration (#201/#204).
- **Host-drift probe (#114)**: scheduled/manual workflow installs the
  pinned OpenCode CLI v2.6.7 (sha256-verified release tarball, never a
  floating latest release), runs a no-model catalog smoke + unit check,
  and files a single deduped drift issue (infra distinguished from
  drift); green and sabotage-red dispatches proven.
- **Leaf supervision (#112)**: real-runtime probe reproduced narration-only
  zero-artifact completion; coordinator prompt now requires board-verified
  `[done]` + on-disk artifacts and fresh-spawn re-wake; CLI `status`
  derives `incomplete=<members>` from board state. 85 unit tests.
- **Board identity (#113)**: `board_post` binds standing-role agents
  (coordinator/narrator/monitor/verifier) to their own member name — spoofed
  authorship denied, worker instance names unaffected; `plan_write` gated to
  exact `coordinator` (fail-closed); CLI wake mirror conforms to core
  mention normalization. 82 unit tests.

### [0.1.0] - 2026-12-21 — Greenfield clean-room rebuild

Complete rewrite on branch `greenfield/clean-rebuild` (Epic #105); the 1.x
line was quarantined in M0 and deleted in M5. Ground truth derived via
`morluto/rea` against fresh `agy` 1.6.1 + live CLI + `~/.gemini` builtin
assets, and OpenCode v2.6.6 runtime spikes (`docs/GROUND_TRUTH.md`).

- **Core**: XDG run store with lstat/realpath containment, shared board with
  §4.1 wake rules (`@all`/`@exact`/`@prefix`, own posts excluded),
  `view.json`/`plan.json` validators, quota-refusal helper (no model roster).
- **Plugin**: `{id, setup}` OpenCode v2 plugin, 8 strict-schema tools
  (`ping`, `run_create`, `run_list`, `board_post`, `board_read`,
  `board_wait`, `view_write`, `plan_write`), fail-closed `view_write` gate,
  best-effort permission hooks.
- **CLI**: `doctor`, `status`, `run create`, `board`.
- **Agents**: coordinator, worker, narrator, monitor, verifier.
- **Tests**: 78 unit + 4 real-runtime E2E; sabotage-proven (schema, permission
  gate, namespace breaks fail loudly).
