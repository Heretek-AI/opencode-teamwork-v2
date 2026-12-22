# Changelog

All notable changes documented here (Keep a Changelog, Semver).

## [Unreleased]

- **Host-drift probe (#114)**: scheduled/manual workflow installs the
  latest release CLI, runs a no-model catalog smoke + unit check, and
  files a single deduped drift issue (infra distinguished from drift);
  green and sabotage-red dispatches proven.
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
