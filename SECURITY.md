# Security policy (greenfield 0.1.0)

## Reporting

Report vulnerabilities privately via GitHub Security Advisories on
`Heretek-AI/opencode-teamwork-v2` (preferred) — do not open public issues
with exploit details.

## Boundaries (verified)

- **Zero runtime dependencies.** `src/` uses Node/Bun built-ins only; no
  network access is performed by the plugin or CLI.
- **Run-store containment.** Run dirs resolve under
  `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/` with per-component
  `lstat` symlink refusal and realpath containment (fail-closed).
  Board appends open with `O_NOFOLLOW|O_APPEND` after `lstat`.
- **Fail-closed tool inputs.** Every `teamwork_*` tool validates its input
  (strict keys, runId shape, §8 artifact shapes) and returns `ERROR: …`
  content on violation instead of throwing into the host.
- **Agent gating.** `view_write` requires exact `narrator`/`coordinator`
  agent identity and `plan_write` exact `coordinator` (unknown agents
  denied, #113). `board_post` binds exact standing-role sessions
  (coordinator/narrator/monitor/verifier) to their own member name;
  worker/unknown agents post under a declared member name — authorship
  hygiene, not authentication (`board.jsonl` is FS-writable by the same
  UID). The `permission.evaluate` hook
  denies `shell` for narrator/monitor: split-proven on live OpenCode
  v2.6.6 (2026-12-22 Tier B1 probe, `docs/GROUND_TRUTH.md` §9) — the
  `permission.evaluate` deny mutation is **enforced** on the surfaces it
  fires on (shell/subagent/`ctx.permission.assert`), while the
  `tool.execute.before` deny mutation does **not** block plain
  custom-tool execution, so custom-tool gates still rest on frontmatter
  plus the deterministic tool-body checks above — do not rely on the
  `tool.execute.before` hook alone as a security boundary.
- **No shell interpolation.** The only subprocess use is `execFileSync`
  with argv arrays (CLI version probes).

## Non-goals

Containment does not defend against a same-UID local writer able to swap
files between checks (TOCTOU within the run dir). Role boundaries in
`agents/*.md` are prompts, not enforcement, except where noted above
(audit F3). There is no cryptographic signing/provenance in 0.1.0.
