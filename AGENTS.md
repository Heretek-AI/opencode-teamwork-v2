# AGENTS.md

Instructions for coding agents working in this repository.

## What this is

`@heretek-ai/opencode-teamwork-v2` is a zero-runtime-dependency OpenCode V2
plugin: 4 `teamwork_*` gap-bridge tools, 1 slash command (`/teamwork`), and 26
agent markdown files across 5 routes. The shipped package must keep working
with `dependencies: {}`.

- Plugin entry: `plugins/opencode-teamwork/index.ts` (`{ id, setup }`).
- Bridge tools: `plugins/opencode-teamwork/tools/` (`run`, `peer`, `worktree`,
  `cost`) plus `run-store.ts`, `permissions.ts`, `subagent-hooks.ts`,
  `tool-schema.mjs` and `text-utils.ts`.
- Agents: `agents/team/*.md` (installed by `init`/postinstall, verified by `setup`).
- CLI: `bin/opencode-teamwork.mjs`, `lib/*.mjs`.
- Unit suite: `scripts/test-*.mjs`, run by `npm test`.

## The 1.0.0 contract

One Teamwork run is a prompt-led hierarchy, not a state machine:

```
Sentinel (depth 0)
  -> Route Orchestrator (depth 1)
       -> Leaf Worker (depth 2)
```

- **1 command.** The plugin registers exactly one slash command, `/teamwork`
  (the Sentinel dispatcher). The command template lives in `index.ts` as
  `COMMANDS`; the model substitutes `$ARGUMENTS`.
- **4 tools.** The only gap-bridge tools are `teamwork_run` (run lifecycle in
  the XDG store), `teamwork_peer` (peer messaging), `teamwork_worktree` (git
  worktree setup/diff/merge/cleanup) and `teamwork_cost` (spend reporting).
  Every registration passes
  `options: { namespace: "teamwork", codemode: { pinned: true } }`; the model-facing id is
  `teamwork_<name>` (and `teamwork.<name>` in Code Mode).
- **XDG run store.** All run artifacts live outside the target repository at
  `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`
  (`plugins/opencode-teamwork/run-store.ts`, mirrored for plain Node in
  `lib/runs.mjs`). Nothing run-scoped is written into the target repo.
- **26 agents / 5 routes.** `team/sentinel` picks exactly one route per run:
  `swe_team`, `duo_discover`, Document Review, LEMMA (Lean 4), or
  massive-proof Tournament. The roster is fixed in `agents/team/*.md` and
  `lib/team.mjs` (`TEAM_AGENTS`); specialised roles are added only alongside
  the route that exercises them.
- **Depth 2.** The hierarchy needs
  `"experimental": { "subagent_depth": 2 }` in `opencode.json` (the host
  default is 1). Never place `subagent_depth` at the top level. `doctor`
  warns when the configured depth is not 2.
- **Zero dependencies.** Root and plugin `package.json` both declare
  `"dependencies": {}`. No shipped file imports `@opencode/*`; the plugin
  object shape is hand-written to match `Plugin.define({ id, setup })`.

## Hard contract rules

These are not style preferences; breaking them breaks the product.

1. **OpenCode 2.4.4 is the supported host.** The audited contract and the drift
   list are in [`docs/OPENCODE-COMPATIBILITY.md`](docs/OPENCODE-COMPATIBILITY.md)
   and [`docs/adr/0017-opencode-plugin-contract-and-test-strategy.md`](docs/adr/0017-opencode-plugin-contract-and-test-strategy.md).
   `package.json` carries an optional peer `@opencode/plugin: ^2.4`; `setup`
   warns on a non-2.4 `ctx.app.version`.
2. **Tools register under effective names.** Every `editor.add` must pass
   `options: { namespace: "teamwork", codemode: { pinned: true } }`. The model-facing id is
   `teamwork_<name>` (and `teamwork.<name>` in Code Mode); `editor.namespace()` alone is catalog metadata and does not
   prefix anything. Prompts and commands must reference the same names.
   `scripts/test-catalog.mjs` fails on a bare registration or an unresolved token.
3. **No `output` key without an output schema.** OpenCode only surfaces
   `content` (plus declared output); an undeclared `output` is a runtime defect.
4. **Input validation is ours.** The host silently strips unknown properties, so
   every tool input goes through `strictInput()` (`tool-schema.mjs`). Do not
   replace it with a plain JSON schema.
5. **XDG store, contained paths.** Run paths resolve under the XDG data dir
   with realpath containment (`isContained`, `sealedPathError`); list/read
   primitives never follow symlinks. A run dir inside the target repo or
   reached through a symlink is refused fail-closed.
6. **Identity.** Use the tool call's `context.agent` first, then
   `Session.Info.agent`. The permission hook denies `edit`/`subagent` for
   read-only leaf roles in code, not just in prompts.
7. **No network in the plugin.** The 1.0.0 tree performs no URL fetching; there
   is no SSRF guard because there is no ingress to guard. Do not reintroduce
   fetching without a route that requires it.

## Testing

```sh
npm test                                  # unit, catalog, run-store, worktree, cli, release consistency
npm run lint:prompts                      # after changing agents or commands
node scripts/lint-security-claims.mjs     # after changing docs
fallow dead-code --no-cache               # must report no issues; .fallowrc.json lists the entry points
npm pack --dry-run                        # tests/, docs/re/, signer/, docs/NOTES.md must not ship

cd tests/runtime
bun install --frozen-lockfile
bun run test                              # L1-L3 against the real OpenCode 2.4.4
```

- `tests/runtime/` is dev-only: bun, exact `@opencode/*@2.4.4`, excluded from
  `files`, root dependencies stay empty.
- L1 loads the plugin from memory and from a local directory, asserts the
  4-tool catalog, the 1 command, permissions, storage namespacing, agent
  decoding and result shape. L2 drives run/peer/worktree/cost scenarios plus
  depth-2 and the idle guard. L3 runs full workflows in real worktrees.
- Assertions go on tool results and artifacts, never on model prose.
- No model calls in the default suite. Live-model work is opt-in (issue #38).
- If a test reveals a product defect, record it in `tests/runtime/FINDINGS.md`
  and skip the spec with a reason; fix the product on a separate branch.

## Change checklist

1. Branch from `main`; do not merge or open a PR unless asked.
2. Add or update tests first where practical; the catalog golden and L1 are the
   guardrails for the tool contract.
3. Update `CHANGELOG.md` and bump `package.json` (lockstep with
   `plugins/opencode-teamwork/package.json` when it changes).
4. Run `npm test`, the runtime suite, fallow and the packaging guard.
5. Keep the package dependency-free; no `@opencode/*` import in shipped code.

## Security claims

- Run `node scripts/lint-security-claims.mjs` before touching docs. It blocks
  "tamper-proof", "trusted signature", "safe against a local user" and similar
  marketing claims.
- Never claim that a prompt proves an observation, that CI proves code
  correctness, or that containment prevents a same-UID writer.
- The honest boundaries are documented in `SECURITY.md`, `docs/GUARDRAILS.md`
  and ADRs 0004/0020/0021.

## Where things live

| Path | Purpose |
|---|---|
| `plugins/opencode-teamwork/` | plugin entry, 4 bridge tools, run store, permissions, hooks |
| `agents/team/` | 26 agent prompts (markdown) across 5 routes |
| `lib/`, `bin/` | CLI: init / models / runs / clean / doctor |
| `docs/ARTIFACTS.md` | run/artifact schema |
| `docs/GUARDRAILS.md` | security boundary |
| `docs/ADMIN-HARDENING.md` | hardened deployment runbook |
| `docs/OPENCODE-COMPATIBILITY.md` | host API audit and test strategy |
| `docs/RELEASE-RUNBOOK.md` | release gates, tag-only publish, admin-owned rulesets |
| `docs/NOTES.md` | M1 spike notes (descriptive, not normative; never shipped) |
| `docs/re/` | reverse-engineering corpus (never shipped) |
| `tests/runtime/` | L1-L3 integration harness (never shipped) |

## Open work

Open GitHub issues: #38 (L4 live-model suite), #51 (document-review visual audit), #52 (per-dispatch model override), and field-test remediation #77–#83 (addressed in 1.0.1).
