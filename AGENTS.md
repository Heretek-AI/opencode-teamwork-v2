# AGENTS.md — greenfield opencode-teamwork-v2

Clean-room rebuild (M0–M5, Epic #105). Ground truth: `docs/GROUND_TRUTH.md`.
Evidence log: `docs/NOTES.md`. Legacy code was quarantined then deleted in M5 —
nothing under the old layout exists anymore; do not resurrect it.

## Layout

- `src/core/index.ts` — domain: XDG run store (`<data>/opencode/teamwork/<key>/<runId>/`),
  board messages with §4.1 wake rules (@all/@exact/@prefix/@#channel, mentionsOnly:false, own posts excluded),
  `view.json`/`plan.json` validation, lstat/realpath containment (fail-closed).
- `src/plugin/index.ts` — OpenCode v2 plugin: plain-object `{id, setup(ctx)}`
  (callable default exports fail validation silently — see GROUND_TRUTH §9),
  26 tools via `ctx.tool.transform` → `editor.add({..., options:{namespace:"teamwork", codemode:false}})`,
  `/swarm` and `/teamwork` via `ctx.command.transform`, 20 embedded agents via `agent.transform`,
  and sessionID-keyed `/teamwork` permission confinement in `permission.evaluate`.
  Effective ids: `teamwork_<name>`. No `@opencode/*` imports in shipped code.
- `src/plugin/verifier-watch.ts` — compares the files before and after a verifier's check;
- `src/plugin/ui-contract.ts` + `ui-bridge.ts` — RPC between the server and terminal halves;
  `teamwork-reports.ts` — specialist reports up the tree; `mention-wake.ts` — board mentions wake idle members;
  `stall-check.ts` — wakes a run that nothing can move, then tells the person;
  `shared.ts` — state shared by the plugin instances of several directories.
- `src/tui/` — terminal half (own bundle, `./tui`): `model.ts` is pure state, rendering and keys (test it there);
  `index.ts` is the host shell. `@opentui/solid` and `solid-js` come from the host; never bundle them.
- `src/cli/index.ts` — thin CLI: `doctor|status|run create|board|post|wake|add|monitor|kill|land|tiers`. `doctor` always exits 0 (WARN lines, incl. git/store-writability probes); `kill` first-time flag exits 4, already-killed 0; `add` registers unbound, exit 4; `land` records landing for clean or dirty trees after cherry-pick/unmerged commit; dirty edits still veto a non-force CLI kill (plugin: dirty share/branch only; inherit deletes nothing).
- `agents/*.md` — coordinator (primary), worker, narrator, monitor, verifier, plus
  15 `/teamwork` roles (teamwork Sentinel, interviewer, orchestrator, specialists,
  gates, legacy opt-ins). Copy only the shipped agent files by name into
  `.opencode/agents/` (README.md there registers a bogus agent); sync embedded
  prompts with `bun scripts/sync-agent-prompts.ts` after editing them.

## Rules

1. Zero runtime dependencies (`dependencies: {}`); devDeps only typescript/@types/bun.
2. Never `.skip`/`.only`, never empty `catch {}` in `src/` (lint enforces the documented heuristic shapes in scripts/lint.mjs — including same-file noop-call catches; imported/unknown handlers are not judged, so review is still required), never weaken tests.
3. Tools return `ERROR: …` content on failure; never throw into the host.
4. No hardcoded model roster — model choice is runtime-governed (GROUND_TRUTH §5).
5. No shell interpolation: subprocesses via argv arrays only.
6. Host default `subagent_depth` is 2 on v2.6.6 (not 1); `experimental.todo` defaults off.
7. Stage explicit paths; sign off commits; never `git add -A`.
8. An agent feature is proven only by a run on the real host that asserts what the agents did. Unit fakes accept sessions that the host would never run.

## Verify

```sh
bun run check      # typecheck + lint + unit suite
bun test tests/e2e/live-agents.test.ts   # real host, scripted model, no account; also a CI job; OPENCODE_BIN picks the binary
bun run test:e2e   # the above + real-model tests (tests/e2e/runtime.test.ts; bundled plugin, no mocked loader)
```

E2E quirks: `plugin list` truncates on first background contact with a fresh
cwd (poll), `--format json` streams root-session parts only, and effective
tool ids come from `editor.add` `options.namespace` (not `editor.namespace()`).
Known: permission-hook deny split-proven on the live host (GROUND_TRUTH §9
Tier B1 probe 2026-12-22 — `permission.evaluate` enforced,
`tool.execute.before` mutation not honored, teamwork-owned tool-body
gates enforce there); still unverified: codemode:true exposure. See `docs/NOTES.md` M4
audit (F1–F11; 15 findings) before claiming enforcement.
