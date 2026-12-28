# Changelog

All notable changes documented here (Keep a Changelog, Semver).

## [1.3.2] - 2026-12-28 — SonarCloud remediation release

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

## [1.3.1] - 2026-12-28 — npm OIDC trusted-publishing release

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

## [1.3.0] - 2026-12-28 — Gateway sandbox + audit remediation cycles 2026-12-27, 2026-12-27-r2, 2026-12-27-r3 + re, 2026-12-28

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

## [1.2.0] - 2026-12-26 — Audit remediation cycles 2026-12-25 + 2026-12-26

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

## [1.1.0] - 2026-12-24 — Tier 3 completion + 2026-12-23 audit remediation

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

## [0.1.0] - 2026-12-21 — Greenfield clean-room rebuild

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
