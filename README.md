# @heretek-ai/opencode-teamwork-v2

Antigravity-style multi-agent orchestration for OpenCode V2.

One Teamwork run is a prompt-led hierarchy, not a state machine: the
**Sentinel** (depth 0) interviews, picks one of 5 routes, provisions an XDG
run and dispatches that route's **orchestrator** (depth 1), which dispatches
**leaf workers** (depth 2) and returns a single report. Four deterministic
`teamwork_*` bridge tools cover the gaps prompts cannot: run lifecycle, peer
messaging, git worktrees and spend tracking.

Verified against **OpenCode 2.4.4**. `package.json` declares an **optional**
peer range `@opencode/plugin: ^2.4` (optional so the package stays
dependency-free), and `setup` warns when `ctx.app.version` is outside the
verified 2.4 pair.

## The 1.0.0 contract

- **1 command.** The plugin registers exactly one slash command, `/teamwork`
  (the Sentinel dispatcher).
- **4 tools.** `teamwork_run`, `teamwork_peer`, `teamwork_worktree`,
  `teamwork_cost`. Each registration passes
  `options: { namespace: "teamwork", codemode: false }`.
- **XDG run store.** All run artifacts live outside the target repository at
  `<XDG_DATA_HOME>/opencode/teamwork/<projectKey>/<runId>/`.
- **26 agents / 5 routes.** `swe_team`, `duo_discover`, Document Review,
  LEMMA (Lean 4), massive-proof Tournament.
- **`experimental.subagent_depth: 2`.** The host default is 1; the hierarchy
  above needs the nested setting in `opencode.json`.
- **Zero dependencies.** Root and plugin `package.json` both declare
  `"dependencies": {}`; no shipped file imports `@opencode/*`.

## Layout

```
package.json                      # npm manifest (name: @heretek-ai/opencode-teamwork-v2)
plugins/opencode-teamwork/index.ts  # V2 plugin: 1 command + 4 bridge tools + hooks
plugins/opencode-teamwork/tools/    # run.ts, peer.ts, worktree.ts, cost.ts (+ util.ts)
plugins/opencode-teamwork/run-store.ts       # XDG run paths, containment, run CRUD
plugins/opencode-teamwork/permissions.ts     # per-agent permission hook (fail-closed)
plugins/opencode-teamwork/subagent-hooks.ts  # subagent tracking + builder idle guard
plugins/opencode-teamwork/tool-schema.mjs    # strict tool-input validation
plugins/opencode-teamwork/text-utils.ts      # control-character sanitisation
agents/team/*.md                  # 26 team agents (markdown, V2 frontmatter)
docs/ARTIFACTS.md                 # canonical artifact layout and topologies
docs/NOTES.md                     # M1 spike notes (descriptive, not shipped)
lib/team.mjs                      # installer (config dir, model map, agent files)
lib/picker.mjs                    # interactive model picker
lib/runs.mjs                      # XDG run-store readers and worktree pruning
lib/doctor.mjs                    # environment diagnostic checks
lib/safe-read.mjs                 # bounded, no-follow regular-file reader
lib/exec-path.mjs                 # trusted-executable resolution
bin/opencode-teamwork.mjs         # CLI: init / models / runs / clean / doctor
scripts/test-*.mjs                # unit suite (run by `npm test`)
tests/runtime/                    # L1-L3 harness against the real OpenCode 2.4.4
postinstall.mjs                   # installs agents, asks for models on npm install
```

## Install

### From npm

```sh
opencode plugin add @heretek-ai/opencode-teamwork-v2

npx @heretek-ai/opencode-teamwork-v2 init      # pick models, install agents, register plugin
```

### From GitHub (no npm account needed)

```sh
opencode plugin add github:Heretek-AI/opencode-teamwork-v2

npx github:Heretek-AI/opencode-teamwork-v2 init
```

`init` writes `~/.config/opencode/teamwork.json`, installs all 26 agents and
registers the plugin; `models` rewrites only the model map and the agents'
`model:` lines. Both are safe to re-run. On load the plugin only **verifies**
the agent files and warns (by filename) when any are missing — OpenCode reads
its config before plugin `setup` runs, so a write during `setup` would not
appear until a restart. Re-run `init` (or reinstall) and restart to repair a
partial install.

Non-interactive / scripted use:

```sh
npx @heretek-ai/opencode-teamwork-v2 init --all anthropic/claude-sonnet-4-5
npx @heretek-ai/opencode-teamwork-v2 init --model sentinel=deepseek/deepseek-v4-pro
```

The depth-2 hierarchy requires one config key. `init` writes it; if you manage
`opencode.json` by hand, add:

```jsonc
{
  "experimental": { "subagent_depth": 2 }
}
```

Never place `subagent_depth` at the top level; the host rejects that key.
`opencode-teamwork doctor` warns when the configured depth is not 2.

## First run (5 minutes)

1. Install the plugin and run `init` (above).
2. In your project, run `/teamwork` and describe the task. The Sentinel
   interviews when the request is ambiguous, runs the dependency pre-flight
   when a benchmark is involved, picks exactly one route and dispatches its
   orchestrator.
3. Inspect the run afterwards from the project root:

   ```sh
   npx @heretek-ai/opencode-teamwork-v2 runs     # list XDG runs for this project
   npx @heretek-ai/opencode-teamwork-v2 doctor   # environment, agents, depth, host
   npx @heretek-ai/opencode-teamwork-v2 clean    # prune finished git worktrees
   ```

## CLI

`opencode-teamwork` and `opencode-teamwork-v2` are aliases for the same CLI.

| Command | Purpose |
| --- | --- |
| `init` | Pick a model for each team agent, install agents, register the plugin |
| `models` | Same as init but never edits opencode.json(c) |
| `runs` | List XDG teamwork runs for this project (`--json` for raw data) |
| `clean` | Prune git worktrees for finished runs (`--all`, `--session`, `--force`) |
| `doctor` | Diagnose config, agents, model sync, host version and worktree health |
| `help` | Show help |

Useful flags: `-y`/`--yes` (accept current/default models without prompting),
`--all <model>` (one model for every agent), `--model <id>=<model>`
(repeatable; the id may omit the `team/` prefix), `--config-dir <dir>`,
`--dry-run`, `--json`, `--force` with `--reason` (clean only),
`--no-register` (init only), `--refresh` (reinstall prompt bodies, keep your
model choices).

## Testing

```sh
npm test                 # unit suite, no dependencies beyond Node

cd tests/runtime
bun install --frozen-lockfile
bun run test             # L1-L3 against the real OpenCode 2.4.4
```

| Layer | What it proves |
| --- | --- |
| L0 (`npm test`) | catalog (4 tools, 1 command), permissions, hooks, run store, worktrees, cost, CLI, release consistency |
| L1 | The plugin loads in OpenCode 2.4.4 (in memory and from a local directory): tool catalog, commands, permission hook, storage namespacing, agent decoding, result shape |
| L2 | Real sessions: run/peer/worktree/cost scenarios, subagent depth 2, idle guard |
| L3 | Full workflows in real git worktrees |

`fallow dead-code --no-cache` must report no issues (entry points are listed in
`.fallowrc.json`). `npm pack --dry-run` must show no `tests/`, `docs/re/`,
`signer/` or `docs/NOTES.md` paths.

The harness is dev-only: `tests/runtime/` is excluded from the tarball, its
dependencies live in its own `package.json`, and the shipped package stays
dependency-free. Assertions are made on tool results and run artifacts, never
on model prose. No model is called by the default suite; live-model work is
opt-in (issue #38).

The audited host contract and the 2.4 drift list are in
[`docs/OPENCODE-COMPATIBILITY.md`](docs/OPENCODE-COMPATIBILITY.md) and
[ADR 0017](docs/adr/0017-opencode-plugin-contract-and-test-strategy.md).

## Agents

The 26 shipped agents are installed as markdown files under
`~/.config/opencode/agents/team/`. Specialised roles exist only alongside the
route that exercises them.

| Agent | File | Route | Default model | Purpose |
| --- | --- | --- | --- | --- |
| `team/sentinel` | `sentinel.md` | all (`/teamwork`) | `deepseek/deepseek-v4-pro` | Depth-0 router and supervisor |
| `team/interviewer` | `interviewer.md` | all | `deepseek/deepseek-flash` | Inline interview gate |
| `team/dependency` | `dependency.md` | all | `deepseek/deepseek-flash` | Pre-flight dependency/benchmark auditor |
| `team/swe-orchestrator` | `swe-orchestrator.md` | 1: `swe_team` | `deepseek/deepseek-v4-pro` | Route 1 loop |
| `team/spec-miner` | `spec-miner.md` | 1 | `deepseek/deepseek-flash` | Writes SPEC.md |
| `team/spec-reviewer` | `spec-reviewer.md` | 1 | `deepseek/deepseek-v4-pro` | Fresh-context SPEC.md auditor |
| `team/implementer` | `implementer.md` | 1 | `deepseek/deepseek-flash` | Disjoint-file builder |
| `team/test-writer` | `test-writer.md` | 1 | `deepseek/deepseek-flash` | Black-box acceptance tester, Gate 1 runner |
| `team/reviewer` | `reviewer.md` | 1 | `deepseek/deepseek-v4-pro` | Gate 2 fresh-context code reviewer |
| `team/challenger` | `challenger.md` | 1 | `deepseek/deepseek-v4-pro` | Gate 2 orthogonal falsifier |
| `team/optimizer` | `optimizer.md` | 2: `duo_discover` | `deepseek/deepseek-v4-pro` | Route 2 orchestrator |
| `team/optimizer-clarifier` | `optimizer-clarifier.md` | 2 | `deepseek/deepseek-flash` | Writes TARGET_SPEC.json + BASELINE_METRICS.json |
| `team/optimizer-bootstrapper` | `optimizer-bootstrapper.md` | 2 | `deepseek/deepseek-flash` | Benchmark harness builder |
| `team/optimizer-analyst` | `optimizer-analyst.md` | 2 | `deepseek/deepseek-flash` | Profile/bottleneck analyst |
| `team/optimizer-worker` | `optimizer-worker.md` | 2 | `deepseek/deepseek-flash` | Optimization candidate builder |
| `team/optimizer-evaluator` | `optimizer-evaluator.md` | 2 | `deepseek/deepseek-flash` | Clean-room benchmark evaluator |
| `team/optimizer-critic` | `optimizer-critic.md` | 2 | `deepseek/deepseek-v4-pro` | Optimization gaming critic |
| `team/optimizer-victory-auditor` | `optimizer-victory-auditor.md` | 2 | `deepseek/deepseek-v4-pro` | Non-pristine crown auditor |
| `team/doc-orchestrator` | `doc-orchestrator.md` | 3: Document Review | `deepseek/deepseek-v4-pro` | Route 3 orchestrator |
| `team/doc-reviewer` | `doc-reviewer.md` | 3 | `deepseek/deepseek-flash` | Document segment reviewer |
| `team/doc-synthesizer` | `doc-synthesizer.md` | 3 | `deepseek/deepseek-v4-pro` | Document final-report synthesizer |
| `team/lemma-orchestrator` | `lemma-orchestrator.md` | 4: LEMMA | `deepseek/deepseek-v4-pro` | Route 4 Lean 4 orchestrator |
| `team/proof-worker` | `proof-worker.md` | 4 | `deepseek/deepseek-v4-pro` | Lean 4 proof worker |
| `team/tournament-orchestrator` | `tournament-orchestrator.md` | 5: Tournament | `deepseek/deepseek-v4-pro` | Route 5 orchestrator |
| `team/proposer` | `proposer.md` | 5 | `deepseek/deepseek-flash` | Tournament candidate proposer |
| `team/referee` | `referee.md` | 5 | `deepseek/deepseek-v4-pro` | Tournament scorer and victory auditor |

Model assignments live in each agent's frontmatter (`model:`); change them
with `opencode-teamwork init` (interactive), `--all`/`--model` (scripted), or
by editing the frontmatter / `teamwork.json` directly and running
`opencode reload`.

## Publishing (maintainers)

There is **no separate "Bun registry"** — Bun installs from the npm registry,
so publishing to npm is what makes the package available to `bun add`,
OpenCode, and npm alike.

CI ships [`.github/workflows/publish.yml`](.github/workflows/publish.yml)
using **npm Trusted Publishing** (OIDC, no long-lived token). Release by
bumping **both** package versions and the changelog in one commit, then tagging
that commit (full steps in
[`docs/RELEASE-RUNBOOK.md`](docs/RELEASE-RUNBOOK.md)):

```sh
npm version patch --no-git-tag-version  # then bump plugins/opencode-teamwork/package.json
# add the ## [X.Y.Z] section to CHANGELOG.md, commit, then:
git tag "v$(node -p "require('./package.json').version")"
git push --follow-tags   # triggers the workflow
```

`scripts/check-release-consistency.mjs` refuses a tag whose name does not
match the package version and a release whose two package versions or
changelog heading disagree. Release tags are provenance-checked:
`scripts/check-release-tag.mjs` requires the tag's commit to be an ancestor of
`origin/main`.

`files` in `package.json` is a whitelist (`agents`, `plugins`, `lib`, `bin`,
`docs` minus `docs/re/**` and `docs/NOTES.md`, `scripts`, `postinstall.mjs`,
`README.md`, `SECURITY.md`, `LICENSE`), so tests and scratch dirs never ship.
The runtime has **zero dependencies**; `postinstall` uses only Node built-ins.

## Notes

- The plugin is intentionally **dependency-free at runtime** — it does not
  import `@opencode/plugin`, so the loader never needs to resolve
  `node_modules` for it. The exported object shape is identical to
  `Plugin.define({ id, setup })`.
- V2 agents cannot be created by a plugin, so the plugin only registers the
  `/teamwork` command, ships the `teamwork_*` bridge tools, and verifies
  (never writes) the `team/*.md` agent files on load; `init`/postinstall
  install them.
- Prompt invariants are enforced by `scripts/lint-prompts.mjs` — run
  `npm run lint:prompts`. CI runs it whenever agents, the plugin or docs change.
- **Security:** the guardrail model (path containment, XDG run isolation,
  read-only enforcement, non-destructive installers) is documented in
  [`docs/GUARDRAILS.md`](docs/GUARDRAILS.md) and [`SECURITY.md`](SECURITY.md).
  The `team/*` permission hook denies `edit` and `subagent` for read-only leaf
  roles in code, not just in prompts. Containment is a Linux guarantee with a
  detective boundary on macOS/Windows; nothing here stops a same-UID shell.
- Docs: <https://opencode.ai/v2/docs/build/plugins>

## Known open work

Tracked in GitHub issues:

- [#38](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/38) L4 live-model opt-in suite
- [#40](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/40) apply and verify the admin hardening runbook on a real host
- [#48](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/48) remaining Document Review and PDF corpus runs
- [#51](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/51) document-review visual audit
- [#52](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/52) per-dispatch model override

## License & attribution

MIT. Ported from [`aditya0si/OpenCode-Team`](https://github.com/aditya0si/OpenCode-Team)
by Aditya Singh; the original MIT notice is preserved in [LICENSE](LICENSE).
