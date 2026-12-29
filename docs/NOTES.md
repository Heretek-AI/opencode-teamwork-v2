# NOTES — Greenfield Clean-Room Rebuild (empirical log)

> Source of truth alongside GitHub Epic #105. No secrets from `~/.gemini/` are recorded here.
> Legacy code is quarantined in `legacy_quarantine/` (gitignored) and must NOT be read/copied during M1–M4.

## M0 — Quarantine, fresh agy, GitHub tracking (2026-12-21)

Branch: `greenfield/clean-rebuild` (from `main` @ `ecb8432`)

### Toolchain (verbatim)

```text
$ opencode --version
opencode v2.6.6
$ bun --version
1.4.4
$ node --version
v26.15.1
$ gh --version
gh version 2.104.0 (2026-11-16)
$ git --version
git version 2.56.1
$ gh auth status
✓ Logged in to github.com account BillyOutlast
(token redacted)
```

`~/.config/opencode/opencode.json` contains:

```json
"experimental": { "todo": true, "subagent_depth": 2, "location_idle_timeout": "4 hours" }
```

Also registers MCP server `rea` (`rea mcp` via bunx cache) — REA is available headless via MCP without `npx rea-agents setup`.

### Fresh agy vs installed agy

Fresh download (prompt said "zip"; Linux release asset is tar.gz — recorded as-is):

```text
URL: https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.1/agy_cli_linux_x64.tar.gz
sha256(tar.gz): 773d7e6bdcd48d5d522e09ffa100b56d3247a95d570f41ad72fe4ce4dd2f963b
  .scratch/agy-fresh/agy_cli_linux_x64.tar.gz
contains: antigravity (352.8M ELF x86-64, stripped)
$ sha256sum .scratch/agy-fresh/antigravity ~/.local/bin/agy
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  .scratch/agy-fresh/antigravity
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  ~/.local/bin/agy
$ .scratch/agy-fresh/antigravity --version  ->  1.6.1
$ cmp .scratch/agy-fresh/antigravity ~/.local/bin/agy -> IDENTICAL
```

Installed binary `--help` lists subcommands: `acp, agent(s), agentview, changelog, conversations, install, login/logout, mcp, mic-serve, models, plugin(s), remote-control, server, update, usage` and print-mode flags (`--print/-p, --output-format text|json|stream-json, --input-format, --json-schema, --model, --effort none|low|medium|high|xhigh|max, --mode accept-edits|auto|plan, --sandbox, --dangerously-skip-permissions`).
`agy models` (verbatim, truncated): gemini-4-neon-{low,medium,high,xhigh}, gemini-4-carbon-{low,medium,high}, gemini-helium-*, gemini-4-hydrogen-*, gemini-pro-orchestrator(-neon), claude-opus-5-5-*, claude-sonnet-5-5-*.

### morluto/rea

```text
$ git clone https://github.com/morluto/rea .scratch/rea
$ git -C .scratch/rea rev-parse HEAD
a90e564fc44998762247aed9d9cc8d7e35eeb6db
```

README: MCP or terminal analysis; setup via `npx rea-agents setup` (already satisfied by rea MCP in opencode config).

### ~/.gemini/ layout (non-sensitive directory listing only, read-only)

```text
~/.gemini/{GEMINI.md, settings.json, config/, antigravity/, antigravity-cli/, extensions/, history/, skills/, tmp/, projects.json}
~/.gemini/antigravity-cli/{builtin/{contrib,plugins,skills}, brain/<uuid>/{scratch,.system_generated,.user_uploaded}, cache, conversations, daemon, knowledge, log, mcp, plugin_data, ...}
~/.gemini/antigravity-cli/builtin/plugins/swarm/ (+ sidecars/swarm_board/)
~/.gemini/antigravity-cli/builtin/skills/{native_swarm, agy-customizations, antigravity_guide, automation, conversations?, memory, run-workflow, swarm_*, ...}
~/.gemini/config/{plugins, projects, skills, GEMINI.md, config.json, hooks.json, mcp_config.json, import_manifest.json}
```

Layout correction (2026-12-22, #464 — supersedes the M0 listing above; the listing is retained as the dated 2026-12-21 record): `~/.gemini/config/GEMINI.md` does **not** exist (the actual instruction file is the top-level `~/.gemini/GEMINI.md`); `~/.gemini/config/` holds 14 entries at recount, including a `.migrated` marker and `*.bak*`/`rea.backup*` siblings of `hooks.json`/`mcp_config.json`, and no `GEMINI.md`. The top level holds 18 entries, additionally including `extension_integrity.json`, `installation_id`, `state.json` (keys `['tipsShown']`), and `trustedFolders.json` (2 keys; values never recorded here), plus `settings.json` backup siblings — none of which the M0 listing inventories. Cause of the `config/GEMINI.md` discrepancy (migration vs never-present) is unproven; `.migrated` presence is noted, not explained.

Files named `antigravity-oauth-token`, `settings.json*`, `mcp_config.json*` exist and were NOT opened/copied/logged. `du`: antigravity-cli 8.2G (mostly brain/caches), config 796K, extensions 6.9M. Details via REA in M1 using paths only.

### Quarantine

Moved to `legacy_quarantine/` (gitignored, toolchain-excluded): `plugins/ lib/ bin/ agents/ scripts/ tests/ postinstall.mjs docs/adr/ docs/{ARTIFACTS,GUARDRAILS,ADMIN-HARDENING,SIGNER-PROTOCOL,OPENCODE-COMPATIBILITY,AUDIT-REMEDIATION-2026-11}.md docs/re/antigravity-teamwork/`
Added to `.gitignore`: `.scratch/`, `legacy_quarantine/`

### GitHub tracking issues

- Epic: #105 `[Epic] Greenfield Rebuild of opencode-teamwork-v2`
- M1: #106, M2: #107, M3: #108, M4: #109, M5: #110

## M1 — Parallel RE + runtime spikes (2026-12-21)

Team A (REA): `.scratch/re-work/RE_FINDINGS.md` (475 lines) + workers a/b/c. REA deep provider NOT bound (verbatim `provider_unavailable: "No analysis tool that can open this file is set up on this computer yet."` — ghidra JDK25 ENOENT, hopper missing, ida/kuna unconfigured). Fallbacks used: Go/ELF/objdump/Rizin inspectors. `inspect_file_strings` refused (>32768 strings); `/x jetski` >10MiB MCP budget. Binary = Go `google3/third_party/jetski/cmd/cli/cli` go1.28-RC00 stripped PIE.
Findings: 19 commands; `--mode accept-edits|auto|plan`, `--effort …|max`; `agy agent(s)` empty here; native swarm (board, `@name` wakeup, `[done]`, inherit/share/branch, narrator/monitor/verifiers) + dynamic workflow (`agent/parallel/pipeline/phase`, required schema+`finish`, `with_budget`); 23 live models vs binary picker (Argon/Max) mismatch unresolved; 1 builtin plugin `swarm` (no version), 21 builtin skills (3× `name: swarm`), swarm_board sidecar schema `allows_user_interactions:false`; automation grants verified-prefix only, start DISABLED.
Worker (a) first write truncated at §3, repaired (165 lines, END-OF-WORKER-A) reusing prior REA ids only.

Team B (spike): `.scratch/spike/RESULTS.md` (399 lines). PROVEN on real opencode v2.6.6: flat + directory plugins auto-load; `{id,setup(ctx)}` (callable default fails, WARN only at `--log-level debug --print-logs`); `ctx.tool.transform` + `editor.add` → model called `spike_echo` → `SPIKE_ECHO:SPIKE_PING_106`; hooks tool.execute.before/after, session.prompt, permission.evaluate (fires subagent/shell/assert only), shell.create.before; `todo:false` 35→34 tools; depth-2 chain executed. Host default subagent_depth = 2 (binary `?? 2`), NOT 1. NOT proven: codemode:true, permission deny/ask, Effect form, V1 server().

Synthesis: `docs/GROUND_TRUTH.md` written by coordinator from both. M1 #106 ready to close after commit.

## M2 — Greenfield architecture scaffold (#107, 2026-12-21)

Design target: GROUND_TRUTH §11 simplest faithful port (one plugin, thin CLI, minimal agents,
XDG/local store, fail-closed guards, real-runtime E2E) — built as the smallest scaffold that
typechecks, lints, and tests green today. No legacy code read/copied (quarantine untouched).

### Decisions

- **Layout**: `src/core/` (pure domain helpers), `src/plugin/` (OpenCode plugin entry),
  `src/cli/` (thin CLI), `agents/` (M3 fills coordinator/narrator/monitor/verifier per §4),
  `tests/unit/` + `tests/e2e/` (bun:test), `scripts/lint.mjs`. `src/core/index.ts` exports only
  `VERSION` + `isValidRunId` (§8 id regex `^[a-z0-9-]{1,40}$`) — no fake `createRun` success.
- **Zero runtime deps** (`"dependencies": {}` kept): bun builtins + local structural types for the
  plugin context, so `src/` never imports `@opencode/*`. Only devDeps: `typescript` + `@types/bun`
  (typecheck/tests only). Host resolves plugin types itself at discovery time (§9).
- **Plugin** (`src/plugin/index.ts`): §9-proven plain-object `{id:"opencode-teamwork", setup(ctx)}`;
  `ctx.tool.transform` + `editor.namespace` + one no-op `teamwork_ping` with
  `options:{namespace:"teamwork", codemode:false}` (codemode:true unproven, §9 — not claimed).
  The exact `content` item shape is a local type until M4 verifies it on the live host.
- **CLI** (`src/cli/index.ts`, bun shebang): `doctor` only — opencode/bun/node versions +
  `experimental.todo`/`experimental.subagent_depth` read (never assumed, §9) from
  `$XDG_CONFIG_HOME/opencode/opencode.json` or `~/.config/opencode/opencode.json`;
  anything else prints usage + exit 2. `status`/`run` are M4 (§11 names them, not scaffolded here).
- **Package**: single clean `package.json` (`type:"module"`, `exports["."]` → plugin entry,
  `bin` → CLI), version reset to `0.1.0` for the rebuild. Publishing/packaging shape
  (`.opencode/plugins/<dir>/index.js` bundling per §9) is deferred to M4/M5 — not faked in M2.
- **Toolchain scripts**: `typecheck` (`tsc --noEmit`, strict ES2022/bundler resolution,
  excludes quarantine/scratch/node_modules/dist), `lint` (zero-dep `scripts/lint.mjs`: no
  legacy_quarantine refs in src/tests, no `.skip/.only/xit/xdescribe`, no empty catch in src/),
  `test:unit` (`bun test tests/unit`), `test:e2e` (`bun test tests/e2e` — M2 asserts plugin
  load + `{id,setup}` shape only; M4 replaces with real-runtime E2E), `check` = typecheck+lint+test:unit.
- `.gitignore`: added `coverage/` (`dist/`, `.scratch/`, `legacy_quarantine/` already present).

## M3 — Parallel implementation (commits 96d31e8 scaffold, 8ecb821)

Three Depth-1 teams on disjoint paths + Depth-2 workers. `bun run check` exit 0: tsc clean, lint ok, 75 unit tests (core 51 incl. containment/wake/view-plan validation, plugin 12 fake-ctx, cli 12).

## M4 — Real-runtime E2E + adversarial sabotage (a47e671)

Team A E2E: `.scratch/spike`-proven layout replicated — `bun build` bundle at `.opencode/plugins/teamwork.js`, `git init` tmp project, real `opencode run --standalone --auto --format json`, `XDG_DATA_HOME` isolation for core store. 4 pass/0 fail twice: agents parse via `opencode debug agents`; model drives `teamwork_run_create → board_post (seq1 @parser) → board_read` with `run.json`+`board.jsonl` persisted; depth-2 `general` calls `teamwork_ping` → `pong:depth2` relayed (host streams root parts only). Attempt1 failures were harness-only (`plugin list` truncation poll, child-part assumption) and fixed honestly.

Team B audit (`.scratch/sabotage/REPORT.md`): 2 HIGH, 9 MEDIUM, 4 LOW (15 findings; documented labels F1–F11). Fixed at Depth 0 (a47e671): F2 `view_write` unknown-agent fail-open → denied; F4 token-substring allow → exact match (`worker-coordinator` rejected); F5 CLI `--member` author-filter → §4.1 wake filter; F11 plan title 4-8 words enforced. Remaining MEDIUMs documented, not fixed: F1 hook fail-open/mutation unverified on live host, F3 prompt-only role boundaries, F6 no-opts containment tail-only, F7 racy seq append, F8 semantic swallows, F9 monitor no mechanism, F10 silent zero-tool setup. +3 regression tests → 78 unit pass.

Sabotage (disposable sibling worktree @8ecb821/a47e671, removed after): S1 remove `board_post.required` → unit fail `plugin.test.ts:124` (74/1); S2 neuter shell-deny → unit fail `plugin.test.ts:299` (74/1). E2E sabotage at Depth 0: S1 schema-only → E2E still 4/0 (execute re-validation + model supplies fields — correct robustness, recorded); `editor.namespace()` rename → E2E still 4/0 because `editor.add` `options.namespace` wins the effective id; options-namespace rename (8 tools) → E2E FAIL `expected completed tool_use for teamwork_run_create; observed tools: [{"tool":"teamwork-broken_run_create",…}]` 3 pass/1 fail exit 1. Clean HEAD re-verified: check 0 (78 tests), e2e 0 (4 pass).

## M5 — Quarantine deletion, docs & PR (branch greenfield/clean-rebuild)

- `legacy_quarantine/` deleted (`rm -rf`); removed from `.gitignore` + `tsconfig.json` exclude.
- Rewrote `README.md`, `AGENTS.md`, `CHANGELOG.md` (0.1.0), `SECURITY.md` (honest boundaries, F1 unverified deny), `.fallowrc.json` (new entries), `.github/workflows/ci.yml` (bun check + pack guard).
- Removed old-product-only surface: GLOSSARY, sonar config, `docs/{RELEASE-RUNBOOK,TEST_INFRA,TEST_READY}`, `docs/re`, `docs/spikes`, 8 stale workflows (host-drift/live-l4/platform/lemma-e2e/lint-prompts/publish/release-dry-run/attest). Fleet-managed `.agents/.claude/.opencode` skills and `contrib/` left untouched.
- `package.json` gained `files` whitelist (16 packed files; tests/, .scratch/, docs/NOTES.md excluded) after pack-guard dry-run caught them shipping.
- Full suite verbatim: `bun run check` → tsc clean, lint ok, 78 pass/0 fail; `bun run test:e2e` → 4 pass/0 fail (real opencode v2.6.6); `doctor` exit 0.

## #113 — Board identity: sender binding + wake-filter consistency (2026-12-21)

Decision (chosen in-session over unauthenticated-declared and strict-always binding):

- **board_post binding**: exact standing-role sessions (`coordinator`/`narrator`/`monitor`/`verifier`, case-insensitive from `callCtx.agent`) must post as themselves (`from` == role after trim/`@`-strip) or fail closed (`board_post denied: …`). Worker/generic/unknown/empty agents unconstrained — strict binding would break worker instance member names (`@alice` wake routing; host agent is `worker`) and default-agent flows (E2E scenario 1 root posts as `coordinator`). Integrity hygiene against confused-model authorship, NOT a security boundary: `board.jsonl` remains directly FS-writable by the same UID.
- **plan_write gate**: exact `coordinator` only, fail-closed on unknown/empty (mirrors the view_write F2 fix; §8 coordinator artifact). The `tool.execute.before` hook now mirrors both gates best-effort.
- **Wake conformance**: core `messagesFor`/`wakesMember` vs CLI `wakesCliMember` agreed on core-written boards except CLI mention normalization (stored `@alice` / ` alice ` mentions missed, text regex `@([A-Za-z0-9_-]+)` vs core `@([A-Za-z0-9][A-Za-z0-9_-]*)`). CLI now mirrors core normalization exactly (trim, strip one leading `@`, alphanumeric-start regex, empty-token guard) at a single boundary in `wakesCliMember`, with the author compared raw-lowercased like core `messagesFor` (CodeRabbit #117 follow-up: `from:"@alice"` is not an own post, `@@alice` stored mention wakes nobody). Conformance tests run one fixture through both paths (`alice` → seqs 1,2,3,7; `@name` wakes `name-1` but not `namex`).
- Regression proof (suite-count discipline from AGENTS.md §2): new tests red pre-fix (79 pass / 3 fail — spoofed standing-role post allowed, ungated `plan_write` allowed, CLI wake divergence on seqs 1+7) and green post-fix. Verbatim post-fix: `bun run check` → `lint: ok …`, `82 pass / 0 fail`; `bun run test:e2e` → `4 pass / 0 fail` (real opencode v2.6.6, scenario 1 unaffected by the binding).

## #112 — Leaf supervision: zero-artifact completion + follow-up re-wake (2026-12-22)

**Reproduced on 0.1.0, mechanism named** (real opencode v2.6.6, `--agent coordinator`, bundled plugin from main; scratch probes under `/tmp/opencode/112-probe{,2}/`, summaries posted to issue #112):

- **Probe 1 (scripted steps, pre-hardening prompt)**: seq1 `@lazyworker PROBE1` narration-only brief → worker spawn returned cleanly with **zero** lazyworker posts (`firstSpawnDone=false`, run exit 0) — a leaf can "complete" with no artifact, and only a board read distinguishes it from real completion. Coordinator posted PROBE2 (seq2) and spawned a **fresh** worker session; `board_wait` delivered the briefs and `@coordinator [done]` landed at seq3 (`finalDoneAfterProbe2=true`).
- **Mechanism**: a board post alone resumes nothing — an ended spawn's session is gone, and no plugin/host wake channel for stopped sessions exists in the §9 contract (`board_wait` is a non-blocking read). Resumption = new host subagent session polling `board_wait`. The 1.x "`completed [no-artifact-progress]` + follow-up never resumed" failure therefore maps to coordinator-protocol defects — trusting session text, and expecting post-delivery — not a missing wake primitive to build.
- **Probe 2 (unscripted, hardened `coordinator.md`)**: narration-only leaf posted nothing; coordinator said "Checking the board for any [done] post before concluding", read the board, and concluded `leafStatus:"incomplete"` (`finalFroms:["coordinator"]`) — no false done. Prompt-only enforcement remains (audit F3 class); the board-verification rule is what the model actually followed.
- **Fixes**: `agents/coordinator.md` steps 7–8 + Hard rules (board-verified completion against `[done]` `#seq` + on-disk artifacts; re-wake by fresh spawn + `board_wait`; record incomplete instead of papering over); CLI `status` now derives `incomplete=<members|none>` from board state (`incompleteMembers`: exact-name briefed members whose latest brief is not satisfied — protocol `@coordinator [done] brief=#<N>` binding preferred, legacy unbounded `[done]` by sequence; quoted markers/pre-brief/stale-bound completions don't count; any coordinator `@member` post reopens (acks must not @mention); unreadable boards report `incomplete=unknown` per-run; advisory surface, no invented liveness, cf. monitor observation limit). `bun run check` post-fix: 85 pass / 0 fail.

## #114 — Host-drift probe for OpenCode v2.6.6+ (2026-12-22)

`.github/workflows/host-drift.yml` (PRs #120 + #121, bot-assisted rounds verified locally): schedule (Mon 05:17 UTC) + `workflow_dispatch` only, never PRs. Probe job (`contents: read")` installs the latest GitHub-release CLI tarball — npm `opencode-ai@latest` is still the v1 line (1.19.6), verified 2026-12-22 — then runs a **no-model** smoke in an isolated HOME (`--standalone` required: the shared background service collides on the managed port, observed locally): plugin-load log must show `loading plugin … teamwork.js` AND no `failed to load plugin` line (sabotage-proven: a callable-default bundle logs the first, fails validation, exits 0), `debug agents --standalone` must list all five agents, plus `bun run check`. Outcomes: `ok` / `drift` (a check that ran failed) / `infra` (prerequisite failed — install/bundle/deps; distinct per #101, never filed as drift). Report job (`issues: write`, drift-only, concurrency-serialized) downloads diagnostics and opens/updates ONE marker-deduped issue.

Proofs (verbatim diagnostics):

- Green dispatch on main: run `50956985028` — `outcome: ok`, `opencode_version: opencode v2.6.6`, all five stages `success`, report skipped.
- Red-loud sabotage dispatch (scratch branch `probe/sabotage-proof-114`, callable-default plugin, deleted after; main untouched): run `50957085330` — probe `failure`, diagnostics `outcome: drift`, `smoke: failure`, `unit: failure`; report job `success` filed issue **#122** "OpenCode host drift detected" with the marker + diagnostics (then closed as proof artifact).

## #457/#479 — agy pin superseded: `93a2c733…` → `d44ab3fb…` (2026-12-22)

Fix-time re-hash (read-only; `agy` not executed — live execution stays behind `.audit-traces/bin/trace-agy.*`):

```text
$ sha256sum ~/.local/bin/agy ~/.local/bin/agy.1797953600316158471.old
d44ab3fb5911bb0d5cf11ec64b53c6bb5f53d2958b01431c99ab3c3750052fab  ~/.local/bin/agy
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  ~/.local/bin/agy.1797953600316158471.old
$ stat -c '%s %y %n' ~/.local/bin/agy ~/.local/bin/agy.1797953600316158471.old
374969320 2026-12-22 10:33:23.138655057 -0500 ~/.local/bin/agy
369959912 2026-12-19 15:46:45.103216522 -0500 ~/.local/bin/agy.1797953600316158471.old
```

- Matches #457/#479 verbatim (current sha/size/mtime; the preserved `.old` hashes exactly to the M0 pin, so the original pin was real and the installed binary has since silently auto-updated, +5009408 B). BuildIDs (`readelf -n`): current `92d7ed5faebbd7b7125ba013555e3948`, `.old` `c9ca673d44b101b86d710ad15df4d5da`.
- Version: **1.6.2 is issue-reported only at fix time** — #479 trace-harness bundle stdout `1.6.2` on `d44ab3fb…`; #457 static `b'1.6.2\n'` @ `0x129e275f` (re-counted 1× at fix time, 0× in `.old`). `agy` was NOT executed for this update, so `1.6.2` is not independently re-verified here. The embedded changelog lags one release in both binaries (`.old` top `## 1.6.0`; current top `## 1.6.1` @ `0x9d014c5`) — a further reason the version string does not pin identity.
- **Version string ≠ identity**: pin sha256 (+BuildID), never the label. GT §1 is updated to the current pin; GT §§2–7/§10 Run-1 binary-tied claims remain bound to the predecessor `93a2c733…` until re-proven on `d44ab3fb…`. The M0 block above is the dated 2026-12-21 record and is intentionally not rewritten — this entry supersedes its pin. No repo drift check covers `agy` (`.github/workflows/host-drift.yml` probes OpenCode only, per #457).

## Wave P2 docs-agy — agy flags/headless/models/env recount (2026-12-22, #477/#480/#481/#482/#483/#485)

Re-verification method (no `agy` executed; locked to `.audit-traces/bin/trace-agy.*` + `gemini-helium`): byte-search offsets/counts on `~/.local/bin/agy` (sha256 `d44ab3fb…` re-hashed) plus read-only bundle audits in the main checkout's `.audit-traces/team-08|team-09/` (exit codes, stdout/stderr, `command.json` sha/model-lock). All filed offsets reproduced exactly (e.g. `--model %s conflicts with --effort=%s` @`0x932a139`, `--settings must be…` @`0x93c61d2`, helium strings @`0x91f2ef7`/`0x923116c`/`0x9208229`/`0x921cfe8`, `AGY_CLI_DISABLE_AUTO_UPDATE` @`0x92b38cf` ×1, `AGY_MODEL` ×0, 282 distinct `enable-*` substrings). Findings folded into GT §2/§5/§8: `--mode accept-edits` headless auto-deny (#477), model/effort conflict rule (#482), `--settings`/`--add-dir` surface (#481), headless flag constraints + `--print-timeout` exit-3 semantics (#483), picker divergence shape change with live-23 holding (#480), env-gate presence list with effects explicitly unproven (#485). Residual unverified: per-gate env semantics, `--settings` file-path form, separated-`--print` exit-2 leg (harness-unobservable).

## Wave P2 docs-agy — settings/members/REA recount; #353 already fixed by P1 (2026-12-22, #353/#459/#460/#461)

- **#353 already-fixed (verify-current-state):** P1 commit `26af9625` updated GT §1 to the current `d44ab3fb…` pin with predecessor preserved and Run-1 claims marked predecessor-bound; re-verified at P2 (`sha256sum` on `~/.local/bin/agy` still `d44ab3fb…`, size/mtime unchanged). No remaining assertion that the installed binary is `93a2c733…`/1.6.1 — the `93a2c733…` mentions left are the framed M1 pin, the preserved `.old`, and the §10 Run-1 window subject. Residual stale REA-boundary wording in §1/§10 fixed below under #461.
- **#459 settings shape (keys/counts only, values never quoted):** `~/.gemini/antigravity-cli/settings.json` top keys `['allowNonWorkspaceAccess','model','permissions','trustedWorkspaces']`, `trustedWorkspaces` length 109, `model` string length 22, `permissions` keys `allow`/`ask`, `allowNonWorkspaceAccess=true` — GT §6 now records the trust allowlist + pinned model (dated counts; live host drifts).
- **#460 members shape (keys/enums only):** 6 live files, all `{title, members}` with name-keyed object members; member keys incl. desired/applied model+state split and 3 wake cursors. Repo parser (`src/core/index.ts:6316-6324`) requires `version:1` + members/channels arrays and fails closed on the live shape at the version check. Documented in GT §4.1 as divergence; a tolerant importer is a **needs-code** item for coordinator reassignment (not shipped, not claimed).
- **#461 REA boundary:** `JAVA_HOME` shape re-counted (str len 49, no flatpak/jbr substring, dir + `bin/java` exist; value not quoted) and REA `binary_session` summary re-run with **no target opened** (Ghidra `available`, `selected=false` only for no-target; hopper `executable_missing`; ida `not_configured`) — matches Wave-2 S4. GT §10/§1 REA sentences rewritten as dated-superseded; capability ≠ completed auto-analysis, no decompile/xref evidence added.

## Wave P2 docs-agy — agy kill/done binding modeling (2026-12-22, #473/#475)

Read-only re-audit of bundle `20261222T180656Z-586262` (main checkout `.audit-traces/team-09/`, `command.json` exit 0, sha `d44ab3fb…`): `board.jsonl` = 2 lines (seq1 `kind:"brief"` brief, seq2 bare `@coordinator [done] …` with no `kind`/`brief=#N`); `stream.jsonl` carries kill output `{"status":"killed",…}` and post-kill `head":2` with killed member state, while the board gained no `[killed]` line; bundle `members.json` records the kill in the registry (`desired_state`/`phase` `KILLED`, `killed:true`). Repo-side truth verified in source: shipped `swarm_kill` posts `@coordinator [killed] <name>` (`src/plugin/index.ts` notices; `agents/coordinator.md` protocol) — opposite of agy registry-only kill (#473); shipped workers post bound structured done (`kind:"done"`, `[done] brief=#<N>`), parser defaults missing kind to `message` (`src/core/index.ts:3762-3763`) and CLI `status` accepts unbound `[done]` only via the advisory legacy sequence path (`src/cli/index.ts:1911-1982`) (#475). Folded into GT §4.1 as divergences; no repo code change needed for repo-owned boards — an agy-board/registry importer would need code (coordinator reassignment, cf. #460).

## Wave P2 docs-agy — README/SECURITY/CHANGELOG permission split; board_wait supersession (2026-12-22, #364)

- **Permission posture (#364):** README (and, same stale sentence, `SECURITY.md` + the Unreleased CHANGELOG degraded list) said the host deny-mutation was still unverified, citing only the inconclusive Tier-3E-B probe. GT §9 Tier B1 (same date, forcing probe with worker positive control) split the surfaces: `permission.evaluate` deny mutation **enforced** on v2.6.6, `tool.execute.before` deny mutation **not** an execution block for custom tools (frontmatter + tool-body gates carry those). README/SECURITY/CHANGELOG updated to the split wording; the dated Tier-3E-B GT paragraph is left as the historical record it is.
- **`board_wait` stale phrase superseded:** the #112 entry above ("`board_wait` is a non-blocking read") is the dated pre-Tier-3 record and is intentionally not rewritten. Current shipped behavior (GT §11): `board_wait` is a **blocking park** (≤55s per call, agent re-call loop; `timeoutMs:0` is a single snapshot — the old non-blocking behavior, `src/plugin/index.ts` board_wait schema). Readers must not cite the #112 phrase as current contract.

## Wave P3 harness — trace-agy attribution/stream/capture bounds (2026-12-22, #476/#474/#470/#486)

All harness fixes in `.audit-traces/bin/trace-agy.sh`, proven with a fake `agy` under `/tmp/opencode/p3-harness-fake/` (isolated fake `HOME` + git workspace; real `agy` never executed). The #355 final copy-missing pass is preserved and still fires (unreadable own-brain-file fake → `copy-missing`, MANIFEST valid).

- **#476 stream mislabel fixed:** `stream.jsonl` now derives from the pre-prompt `--output-format` flag only, both `--output-format stream-json` and `--output-format=stream-json` (previously only the exact separated token; attached form got the "not requested" placeholder despite NDJSON stdout, while `--input-format stream-json` alone falsely qualified). Placeholder now names the actual requested format (`text`/`json`/absent); `command.json` gains `output_format_requested`. Fake before: attached → placeholder vs NDJSON stdout, input-format-only → `ping` text in `stream.jsonl`. Fake after: attached/separated stream → `stream.jsonl` identical to NDJSON stdout; input-format-only and prompt-contained `stream-json` tokens → honest placeholder.
- **#474 foreign conversations no longer bundled:** conversations/brain copies are gated on conversation ids observed in the run (`conversation_id` in raw stdout/stderr, bare argv ids, plus closure over swarm registries under attributed brain dirs so named workers are included; ids recorded as `attributed_conversation_ids` in `command.json`). Unobserved newer files are logged `reason=unattributed` in `skipped-files.log`, never copied (relative paths preserved, no basename flattening). Trade-off, documented in the harness header: a run exposing no conversation id (plain text/json output, meta commands) copies no conversations/brain — incomplete visibly, never over-capturing. Fake concurrent foreign conversation (own `1111…`, worker `2222…` via `members.json` closure, foreign `3333…`): after fix only own+worker in `agent-traces/`, foreign DB/transcript logged `unattributed`; before fix foreign DBs were bundled.
- **#470 mutation-by-design documented+bounded, capture extended:** header now states running the harness is not read-only w.r.t. `~/.gemini` (`agy` + `--version` probe mutate conversations/brain/log/daemon/stores by design; the harness itself writes only the bundle + shredded mktemp raw dir) and directs read-only evidence needs to static inspection. Copy scope extended (newer, <10M): root `*.pb` (byte-for-byte)/`*.pbtxt` (redacted), `implicit/*.pb|*.pbtxt`, `annotations/*.pb|*.pbtxt` → `agent-traces/gemini-{root,implicit,annotations}/`, covered by the #355 final pass; the redactor gained the quoted-assignment form (`key = "…"`, protobuf text) both synced pattern lists (fake pbtxt secret now `[REDACTED]`, `*.pb` excluded from the text-redaction pass like `*.db`). Explicitly bounded snapshot-only (size manifest in `state-snapshot/`/`fs-diff`, listed `reason=snapshot-only`, never copied): `conversation_summaries.db*` (live db), `daemon/`, `log/`, and `~/.gemini/config/` (newly snapshot-dir'd; paths+sizes only). Whole-`antigravity-cli` size snapshot already existed at HEAD, so root-store *changes* were diff-visible before; copies and the config snapshot are the delta.
- **#486 GT §2 asymmetric-validation clause (docs-gt seam):** one bullet added to GT §2 only (docs-gt squad owns GT broadly): `--mode` bogus warns+proceeds vs `--effort`/`--settings` exit 1, bogus `--output-format` silently text, help→stderr exit 0, `plugin list --help` exit 1 anomaly, `agent/agents` silence (§3), split parse-error exits 2 vs 1. The bullet explicitly flags that the Headless bullet's `unknown --output-format %q` string sentence (#483) needs the GT owner's reconciliation — string presence ≠ enforcement on the bogus-value path.
- Residual harness risks: root/implicit/annotation stores are global singletons (mtime-window capture like before; a concurrent foreign run mutating them in-window cannot be excluded — `command.json` start/end bounds the window); own conversation `-wal`/`-shm` sidecars remain `filter`-logged, not copied (pre-existing); attribution depends on the run exposing `conversation_id` (stream-json/swarm runs) — text runs now under-capture by design (see above).

## Wave P3 docs-gt — GT/NOTES stale-claim sweep (2026-12-22, #357/#462/#463/#464/#465/#466/#467/#468/#469/#471/#484/#298)

Method (no `agy` executed — locked to trace-agy/gemini-helium): byte-counts on `~/.local/bin/agy` (sha256 `d44ab3fb…` re-hashed, size unchanged), structure/keys-only recounts under `~/.gemini` (no secrets, no row contents; sqlite `mode=ro&immutable=1` schema only), and repo source reading. Commits grouped by theme, each citing its issues. P1/P2 overlaps checked first: §1 pin, §2 flags, §5 models, §6 settings/trust, §4.1 kill-tombstone/unbound-done/members divergences, and §10 file-level JAVA_HOME fix were already current and are not re-litigated below.

- **Hooks/binary clauses (#484, #463):** `Gate.TryAcquire` literal ×0 on `d44ab3fb…` (re-counted; generic `TryAcquire` ×9) — GT §6 clause withdrawn, `FeatureFlag` ×43 kept; `UserPromptSubmit` ×18 (@`0x4413136`) and Agent Plugins 1.1.0 portable `hooks.json` (embedded `## 1.6.1` changelog re-read) modeled as a second, static-evidence-only surface beside the builtin hooks doc's six events (doc re-read: 0 `UserPromptSubmit` hits; runtime semantics unproven, local-sessions-only per changelog); `read_file` `<line>:` prefix omission (incl. `stream-json`) added to GT §2; REA deep-import blocker re-shaped to a 330s startup `provider_timeout` leg (#484/A3-reported, not re-run here) in GT §10. Dead-gate control stands (`BeforeTool`/`BeforeAgent` ×0 re-counted).
- **MCP / skills / extensions / conversations (#465, #467, #466, #468):** MCP modeled as multi-surface with dated counts (`settings.json` 1, `config/mcp_config.json` 3, IDE `antigravity/mcp_config.json` 19, `antigravity-cli/settings.json` none, `antigravity-cli/mcp/` 39 entries, per-plugin files; precedence unverified). Skill roots beyond builtin+config inventoried (presence proven, loading unverified): `~/.gemini/skills/` 1, `antigravity/skills/` 4, extension `context-mode/skills/` 3, config-plugin-internal 2+9+5. Extensions store (`context-mode` 2.2.12, enablement dict, `extension_integrity.json` signature/store) added to GT §7 as absent from the load-priority list. Conversation stores documented as host-owned with no repo model: 785 WAL `.db` files (635 `-wal`/`-shm` pairs) + central `conversation_summaries.db` (14901248 B; `conversation_summaries` 21 cols, FTS5 `conversations_fts` + shadows) — schema-only, informational parity gap.
- **Census denominators / view-plan / swarm-board / NOTES layout (#471, #469, #462, #464):** denominators dated as volatile (763 brain dirs at census → 785 at P3 recount ~19:49Z same day, strict teamwork count still 50, filename split re-verified; 750-conversation snapshot likewise dated). `view.json` hedged prescribed-unobserved (0 whole-brain hits at recount) beside `plan.json` in 1 of 6 swarm dirs (keys match, rarity is the finding). Live `swarm.json {version,backend,swarm_id,created_at}` (6/6) and board `request_id`/`time` (22/22 lines, kinds `brief`/absent only, no `done` observed) documented as unmodeled fidelity loss in GT §4.1 (parser tolerance at `src/core/index.ts:3698-3702`, `:3762-3763`); retaining them needs code (flagged, not shipped). NOTES M0 layout corrected inline-adjacent (#464): `config/GEMINI.md` nonexistent (top-level `GEMINI.md` is the instruction file), `config/` 14 entries incl `.migrated`, top level 18 incl `extension_integrity.json`/`installation_id`/`state.json`/`trustedFolders.json` (values unrecorded).
- **Kill scoping + B1 evidence citation (#357, #298):** GT §4.1/§11 now scope workspace removal to `share`/`branch` only — `inherit` kill deletes nothing (repo guards `src/core/index.ts:8750-8769`/`:8769`, `src/plugin/index.ts:8144`; agy leg issue-reported from the Team-09 bundle, not re-run). GT §9 Tier B1 retention wording corrected: `.scratch/b1-probe/` does not exist and the original artifacts live only ephemerally in `/tmp/opencode/b1-probe/` (uncommitted); the verdict now cites the committed pins — e2e `permission.evaluate shell deny (#409)` + scenario5 (`tests/e2e/runtime.test.ts`) and unit handler tests (`tests/unit/plugin.test.ts`) — unchanged in substance, still model-attempt-dependent. Residual unverifiable: portable-hooks runtime semantics, REA timeout leg (#484-reported), MCP surface precedence, skill/extension runtime loading, agy inherit-kill live leg — all attributed above, none claimed proven here. Overlap flags for sibling-owned files (not edited): `AGENTS.md` Tier-B1 split-proven sentence is now supported by the #409 pin (no contradiction found); README/SECURITY carry the P2 #364 split wording.

## Remediation waves P1–P3 (2026-12-22, Epic #487)

All 210 Wave-2 verified findings remediated in severity order (P0: 0 open; P1: 15; P2: 73; P3: 122), each squad Red→Green→independent-Verify in an isolated worktree, coordinator-merged with per-issue proof comments. Final gate on `remediation/audit-fixes`: `bun run check` green (typecheck + lint incl. LOCAL-PATHS/explicit-any legs + unit + build staleness step) and `bun run test:e2e` 11 pass real-runtime (host v2.6.7). Phase-5 sabotage spot-checks (former P1 #302/#394/#336 reverts in a disposable worktree) each turned their regression suites red and green again on restore.

Cross-squad seam decisions recorded at merge (both contracts preserved unless noted): board-post identity gate combines #373 inverse forgery denial with #375/#361 verifier/monitor shard allowance; `markDenied` surface split (#286) is signature 5-arg with `tool.execute.before` loud-unverified (host discards effect/denied, §9 B1); `swarm_add` `quotaRemaining` is one field with dual documented semantics (#337 caller-reported gate input + #383 operator-declared stored total — conflated by design at merge, see schema description); narrator lifecycle is one-shot/no-park (#384 wins over #321's narrator-park leg; #321 ships `mentionsOnly:false` any-post park for members/dormant monitor); doctor probe resolution defers to core trusted-dir discipline (#342/#347 supersede #387 absolute-only walk; `resolveTrustedExecutable(name, pathEnv)` param seam); createRun publish order combines #308 owner-marker reaping with #446 publish-last (marker → board/members init → survey → atomic `run.json` → drop marker); monitor dormant wording corrected to post-#370 truth (no synthesized coordinator; #453 premise updated at merge).

Follow-up candidates flagged by squads, deliberately NOT shipped here: tolerant agy `members.json` importer (#460 modeling only); `repairBoard`/`repairMembers`/`repairRun` CLI verb (core-API only, #306/#307 precedent); plan-size analog of #423 (validatePlan compact vs writePlan pretty disagreement class, #153 pins compact semantics); view list-item interiors remain open (#421 residual, no §8 enumeration); CI flat-import smoke for shipped dist (unit/e2e coverage exists, #285 residual).

## #515 — agy pin superseded: d44ab3fb… → a62a01d4… (2026-12-23)

Read-only re-hash + static byte-searches (no `agy` execution, no `agy` model turn; trace evidence read from the main checkout's `.audit-traces/team-10/`):

```text
$ (cd ~/.local/bin && sha256sum agy agy.1797953600316158471.old && stat -c '%s %y %n' agy agy.1797953600316158471.old)
a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb  agy
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  agy.1797953600316158471.old
375415784 2026-12-23 02:43:12.097648237 -0500 agy
369959912 2026-12-19 15:46:45.103216522 -0500 agy.1797953600316158471.old
$ readelf -n ~/.local/bin/agy | grep -i 'Build ID'
  Build ID: 6499625b34a19c1f0b7415431ed20842
$ readelf -n ~/.local/bin/agy.1797953600316158471.old | grep -i 'Build ID'
  Build ID: c9ca673d44b101b86d710ad15df4d5da
```

- Matches #515 verbatim. Live binary `a62a01d4…` is 375415784 B (mtime `2026-12-23 02:43:12.097648237 -0500`), BuildID `6499625b34a19c1f0b7415431ed20842`. Size deltas: **+446464 B** vs predecessor `d44ab3fb…` (374969320 B, `2026-12-22 10:33:23 -0500`, BuildID `92d7ed5faebbd7b7125ba013555e3948` per the dated #457/#479 record — that binary and its `.old` backup are absent from disk, not re-hashed here) and **+5455872 B** vs original `93a2c733…` (369959912 B). The preserved `.old` (`agy.1797953600316158471.old`, 369959912 B, mtime `2026-12-19 15:46:45.103216522 -0500`, BuildID `c9ca673d44b101b86d710ad15df4d5da`) still hashes exactly to the original M1 pin; only `agy` and that `.old` remain in `~/.local/bin/`.
- **Version 1.6.3 evidence (not a version-string-only claim):** team-10 trace bundle `20261223T075623Z-3526260` — `command.json` `agy_sha256=a62a01d4…`, `exit_code=0`, `model_lock={"decision":"accept","locked_model":"gemini-helium-medium","mode":"meta-no-model"}`, `sha256sum -c MANIFEST.sha256` all OK, `stdout.log` = `1.6.3`; static byte-search `b'1.6.3\n'` ×1 @ `0x12a4811f`. Models bundle `20261223T075649Z-3541018` — same sha/exit/model_lock, MANIFEST OK, 23 lines, line 10 `gemini-helium-medium\tGemini Helium (Medium)`. Embedded changelog still lags one release: top `## 1.6.2` @ `0x9da061c`, `## 1.6.1` @ `0x9da3adc`.
- **Recount table (d44 `d44ab3fb…` → current a62 `a62a01d4…`; all current values re-verified by python mmap byte-search, 2026-12-23):**

| string / count | d44ab3fb… (old) | a62a01d4… (new, 2026-12-23) |
|---|---|---|
| `--model %s conflicts with --effort=%s` | ×1 @`0x932a139` | ×1 @`0x9364a55` |
| `--settings must be a JSON object of settings.json keys` | ×1 @`0x93c61d2` | ×1 @`0x9400db0` |
| `--remote-agent does not support --print yet` | ×1 @`0x9361b47` | ×1 @`0x939c5a2` |
| `--remote-agent does not support --disable-memory` | not recorded | ×1 @`0x93c2b59` |
| `--print and --prompt-interactive are mutually exclusive` | ×1 @`0x93b621b` | ×1 @`0x93f0df9` |
| `--input-format %s requires --output-format %s` | ×2 @`0x9374ea7` | ×2 @`0x93af986` |
| `## 1.5.0` | ×1 @`0x9d33abf` | ×1 @`0x9dd60d6` |
| `## 1.6.1` | ×1 @`0x9d014c8` in GT (NOTES #457 entry records `0x9d014c5`) | ×1 @`0x9da3adc` |
| `## 1.6.2` (new top) | — | ×1 @`0x9da061c` |
| `b'1.6.3\n'` | — | ×1 @`0x12a4811f` |
| `gemini-helium-low` | ×1 @`0x91f2ef7` | ×1 @`0x922d5cc` |
| `gemini-helium-medium` | ×1 @`0x923116c` | ×1 @`0x926b840` |
| `gemini-helium-high` | ×1 @`0x9208229` | ×1 @`0x924290f` |
| `gemini-helium-xhigh` | ×1 @`0x921cfe8` | ×1 @`0x92576bc` |
| `UserPromptSubmit` | ×18 first @`0x4413136` | ×18 first @`0x441a3be` |
| `Agent Plugins 1.1.0` | ×4 | ×4 first @`0x9473414` |
| `BeforeTool` / `BeforeAgent` | ×0 / ×0 | ×0 / ×0 |
| `FeatureFlag` | ×43 | ×43 |
| `TryAcquire` / `Gate.TryAcquire` | ×9 / ×0 | ×9 / ×0 |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | ×1 @`0x92b38cf` | ×2 @`0x92ee030` |
| `AGY_CLI_SWARM_BEE` | ×1 @`0x91f6fe9` | ×1 @`0x92316cf` |
| `JETSKI_SWARM_BACKEND` | ×1 @`0x92371ac` | ×1 @`0x9271880` |
| `JETSKI_SWARM_NODE_LABEL` | not recorded | ×1 @`0x92b3212` |
| `AGY_ENABLE_SHARED_SERVER` | ×1 @`0x9283bdc` | ×1 @`0x92be2dc` |
| `AGY_LLM_GATEWAY_MODELS` | @`0x925ddf9` | ×2 first @`0x92984e2` |
| `AGY_LLM_GATEWAY_TIER_*` | not recorded | ×3 first @`0x92bf3a4` |
| `AGY_CLI_VERSION_OVERRIDE` | not recorded | ×1 @`0x92be2c4` |
| `ANTIGRAVITY_LS_ADDRESS` | ×26 @`0x925e497` | ×26 first @`0x9298b80` |
| `AGY_MODEL` | ×0 | ×0 |
| distinct `enable-*` substrings | 282 | 282 (verified incl. `enable-native-swarm`, raw ×5) |
| binary-only extras (`gemini-4-argon-{low,medium,high}`, `claude-opus-5-5-max`, `claude-sonnet-5-5-max`, `gemini-pro-orchestrator-{argon,g1-pro,voice}`) | ×1 each | ×1 each |
| `gemini-4-carbon-xhigh` | ×0 | ×0 |
| static Go build strings | `go1.28-20261211-RC00` (NOTES P2) | `go1.28-20261214-RC00` ×2 first @`0x9e96ba0`; path `google3/third_party/jetski/cmd/cli/cli` ×2 first @`0x9ea74d5` and tags `external,include_agyhub_bundle,jlsgo` ×2 first @`0x9ea7545` unchanged |

- **Docs rebound:** GT §1 current pin (with operator static drift check `sha256sum ~/.local/bin/agy` == pin; mismatch = silent swap → re-audit §§2/5/6/8 + §1/NOTES), §2 offsets, §5 helium/model bundle, §6 counts/hooks, §8 env-gate offsets, §10 current-binary wording; GT §1 line 11 adds the static toolchain strings; README `agy` attribution updated **1.6.1 → 1.6.3** (lines 8 and 164, matching the §1 pin version); dated `d44ab3fb…` bundle provenance (`20261222T*`/team-08/09 evidence) intentionally preserved as dated provenance, not falsified to `a62a01d4…`. No `agy` model turn run.
- **Drift-probe evaluation:** `.github/workflows/host-drift.yml` runs in CI where `~/.local/bin/agy` is absent and is pinned to OpenCode host drift only (0 `agy` hits, grep exit 1) — no workflow change made (adding a host-binary agy probe there would be non-deterministic/overreach for a repo CI runner). Instead: a deterministic doc-consistency unit guard was added (#515 block in `tests/unit/lint.test.ts`, red pre-fix → green post-fix; checks §1 pin fields, README version attribution == pin version, every GT §§2–8 offset line cites the pin short prefix `a62a01d4…`, and NOTES records the full pin sha256) plus the static operator check documented in GT §1, with this dated re-hash evidence recorded above.

## #570 — agy 1.6.3 GT §8 env-gate inventory recount (2026-12-23, #570)

Static byte-search method only — no `agy` execution, no model turn, no `--help`/`--version` invocation; `~/.local/bin/agy` was read as bytes. Current pin sha256: `a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb` (version attribution 1.6.3 per GT §1; `~/.local/bin/agy` path is the only path form recorded here, no machine-local path in shipped docs).

- **Expected vs actual (pre-fix):** issue #570 lists 13 env-gate names present in the pinned `agy` binary that the single GT §8 "Undocumented env gates" bullet omitted. Static byte-searches confirmed each name/offset/count below; grepping the pre-fix GT §8 bullet for those 13 names returned rc=1 (no match), i.e. all 13 were absent from the documented inventory.
- **The 13 omitted gates (exact name / offset(s) / count):**
  - `AGY_CLI_DISABLE_SAFETY_FILTERING` @`0x932ea74` (×1)
  - `AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX` @`0x93ac4f7` (×1)
  - `AGY_LLM_GATEWAY_API_KEY` @`0x92ae8ab` (×1)
  - `AGY_LLM_GATEWAY_URL` @`0x92574f4` (×1)
  - `AGY_LLM_GATEWAY_EXTRA_MODELS` @`0x92fc012`, `0x9445e11` (×2)
  - `AGY_CLI_MODEL_MAX_OUTPUT_TOKENS` @`0x9321a38` (×1)
  - `AGY_CLI_MODEL_API_MAX_RETRIES` @`0x9309684` (×1)
  - `AGY_CLI_MODEL_EXPERIMENT_PROFILES` @`0x932dcd4` (×1)
  - `AGY_CLI_INTERACTIVE_HEADLESS` @`0x92fbad2` (×1)
  - `AGY_CLI_NONINTERACTIVE_HEADLESS` @`0x932297a` (×1)
  - `AGY_REMOTE_AGENT_BACKEND` @`0x92be5c4` (×1)
  - `AGY_ALLOWED_DOMAINS` @`0x9257a98` (×1)
  - `AGY_BUSINESS_PAYGO_TIER` @`0x92bbd6b`, `0x95a406a` (×2)
- **Fix:** updated only the single GT §8 "Undocumented env gates" bullet line, keeping the existing entries intact and appending these 13 gates with names, offsets, and explicit `×N` counts, still hedged as presence-only (static byte-searches only; no execution, gate effects unproven; names/offsets/counts only — no semantics claimed). The separate #522 item (stale `AGY_CLI_DISABLE_AUTO_UPDATE` count/semantics) is distinct and not re-litigated here.
- **Deterministic guard:** added `docs agy env-gate inventory (#570)` in `tests/unit/lint.test.ts` (from commit 3db3f6c) asserting the §8 bullet keeps the presence-only hedge and pin prefix `a62a01d4…`, and that each of the 13 gates has all expected offsets and `×N` count adjacent in its segment. Red pre-fix (`27 pass 1 fail`), green post-fix (`28 pass 0 fail`).
- **Verification:** `bun test tests/unit/lint.test.ts` green post-fix; `bun run typecheck && bun run lint && bun run test:unit` green.

## Wave P3 docs-gt — 1.6.3 modeling recount (2026-12-23, #635/#571/#569/#568/#567/#564/#522/#521/#520/#519/#518/#517)

Static evidence only — no `agy` execution and no model turn; pinned `~/.local/bin/agy` sha256 `a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb` (version attribution 1.6.3, §1) byte-searched read-only; trace bundles audited read-only from the main checkout's `.audit-traces/team-08/` and `.audit-traces/team-10/` (MANIFEST/sha checks, exit codes, stdout/stderr sizes/counts — no secrets); live host files read shape-only (keys/counts/enums only; no member names, values, hook commands, or secrets quoted). All offsets/counts below were reproduced at the pinned sha. Only `docs/GROUND_TRUTH.md` and `docs/NOTES.md` changed (no `src/`, `agents/`, or test edits).

- **#635 swarm join action + params (GT §4.1):** binary 1.6.3 carries `swarm` skill tool list including `join` @`0x950c188` and join description @`0x94f7a2f`, params `backend` enum `auto|spanner|local` @`0x95038c3`, `brief_seq` (integer min 1, join assignment post) @`0x95039d1`, `swarm` (swarm id) @`0x9503a8b`. GT §4.1 models the action/params with offsets and flags the repo schema omission (`swarm_add` lacks `backend`/`brief_seq`/`swarm`; `swarm_channel` op enum has no `join`) as **needs-code / not shipped** — no fake shipped schema.
- **#571 hidden root flag `--disable-memory` (GT §2):** omitted from `--help` (0 matches in 4247 B stderr, bundle `20261223T081722Z-3893439`) but accepted by the root parser (exit 0, stderr byte-identical, bundle `20261223T081741Z-3894660`); unknown root flag exits 2 (bundle `20261223T081800Z-3898924`). Documented usage `Disable agent memory for this session` @`0x9363c2b`, flag literal @`0x91e8b20`, registration @`0xfbe55e2`–`0xfbe5650` with hidden mark @`0xfbe564b`, session texts @`0x93b7550`/`0x9462eff`, wrapper @`0x9298734`, and `--remote-agent` conflict @`0x93c2b59` (bundle evidence on pin `a62a01d4…`).
- **#569 1.6.3 admin-control / remote-permission precedence (GT §6):** changelog bundle `20261223T081650Z-3890364` stdout line 6 records the startup-race fix: admin controls and admin policy refresh beat `--dangerously-skip-permissions`/`--sandbox`, and in `--remote-agent` sessions the remote permission preset takes precedence over both flags right away. GT §6 records the precedence with bundle provenance.
- **#568 skill-alias defaults scoped per surface (GT §5):** unqualified `(default flash)` removed. Workflow `agent()`/`run-workflow`/`agents/coordinator.md` default `inherit` (shipped `resolveTier` treats undefined/`inherit` as caller model); Conversations API `CreateConversation` (`conversations`) and automation `agentapi new-conversation` (`automation`) default `flash`. Builtin skill text checked read-only (`run-workflow`, `conversations`, `automation`) beside repo source.
- **#567 plugin uninstall --help anomaly (GT §2):** on 1.6.3 exit 1, 0-byte stdout, 67 B stderr `Error: error uninstalling plugin: plugin "--help" is not installed` (bundle `20261223T081631Z-3887211`); embedded 1.6.2 changelog (bundle `20261223T081650Z-3890364` line 86) records the fix for reporting success on uninstalled plugins. Stale exit-0 success anomaly removed.
- **#564 subagent tool surface + nesting depth (GT §3):** binary carries `invoke_subagent`/`define_subagent`/`manage_subagents`, `Subagents[%d].Count` bounded 1..10 @`0x93aab5f`, max nesting string @`0x93a9ed3`, handlers `InvokeSubagentTool.Execute` @`0xce132f4`–`0xce13337` and `InvokeSubagentHandler.Handle` @`0xeda9bcb`–`0xeda9c0d` (`mov $0xa`/`cmove` fallback 10), default blob `invoke-subagent-config` enabled true / always_inherit_model false @`0x12be2631` (no max_nesting_depth). GT clarifies this binary fallback 10 is distinct from config-gated repo host OpenCode `subagent_depth` default 2 (`src/plugin/index.ts` DEFAULT_HOST_SUBAGENT_DEPTH).
- **#522 embedded 1.6.2 changelog sync (GT §§6–8):** top `## 1.6.2` @`0x9da061c` (1.6.1 @`0x9da3adc`). `/hooks` read-only Agent Plugins listing @`0x9da11f7` (old 1.6.1 sentence at `0x9da3c03` marked superseded); saved `allow` no longer overrides `ask` — `ask` always wins unless approved for the current conversation, `strict` browser-download prompt @`0x9da0890`; `/plugin` review step/hooks + `needs review` badge/`needs_review` state @`0x9da06e9` (strings `needs review` ×2 @`0x921add0`, `needs_review` ×1 @`0x91b5ad4`); `AGY_CLI_DISABLE_AUTO_UPDATE` @`0x92ee030` (×2) truthy `true`/`1`/`on` changelog semantics @`0x9da37e5` in §8 (kept separate from the #570 presence-only bullet).
- **#521 plugin skill counts (GT §7):** live 1.6.3 `agy plugin list --json` bundle `20261223T075739Z-3568043` (MANIFEST OK, exit 0, pin) reports `android-cli-plugin` 3, `epistemic-swarm` 9, `openviking-memory` 5 = 17 config-plugin-internal skills (local filesystem agrees); GT §7 updated 2→3 and 16→17.
- **#520 optional `added_by` member key (GT §4.1):** shape-only recount 2026-12-23 over 7 live `members.json` files / 19 member objects: 1 carries optional `added_by` string (length 5; names/values never quoted) — 15-key shape vs 14-key; GT §4.1 enumerates it with dated counts.
- **#519 companion `antigravity-cli/bin` surface (GT §2/§7):** live `~/.gemini/antigravity-cli/bin/` holds 57 B `agentapi` `#!/bin/sh` exec shim/script (absolute path embedded, value not quoted) and 16,863,523 B executable ELF `webm_encoder` (never executed); binary string offsets `0x9332fb4`/`0x93236cc`/`0x9346b23` documented with pin prefix.
- **#518 enabled openviking-memory hooks + config.json store (GT §§6–7):** shape-only recount 2026-12-23: enabled `openviking-memory` plugin `hooks.json` group/events `PreInvocation`, `PreToolUse` (matcher `*`), `SessionStart`, `Stop` (hook commands never quoted); `~/.gemini/config/config.json` top keys `plugins`/`userSettings`, 4 plugin entries with enabled booleans (incl. builtin `swarm` true; `android-cli-plugin` true, `epistemic-swarm` false, `openviking-memory` true), `userSettings` 3 keys (values never quoted).
- **#517 stale source citations (GT §4.1, NOTES):** issue-suggested line numbers were already stale at base `114f413`; actual current-HEAD ranges used and verified to resolve to the claimed symbols (recorded in the entries above and in GT §4.1): missing-kind/brief→message and request_id/time tolerance comment in `src/core/index.ts`, registry shape `MemberRecord`/`MembersFile` and version/members check in `src/core/index.ts`, inherit no-op `removeMemberWorkspace` guard in `src/core/index.ts`, CLI legacy unbound `[done]` path in `src/cli/index.ts`, plugin kill guard in `src/plugin/index.ts`. No new stray line-anchored citations added here.
- **Guards/verification:** existing #515 pin-prefix/pin-sha guards and #570 §8 presence-only + 13-gate inventory preserved unchanged (single "Undocumented env gates" bullet untouched); deterministic `tests/unit/p3-docs-gt.test.ts` red pre-fix (`2 pass / 14 fail`) → green post-fix (`16 pass / 0 fail`); `tests/unit/lint.test.ts` green; `bun run typecheck && bun run lint` clean. No commit/push by worker.

## Remediation waves P1–P3 — post-remediation Wave-2 findings (2026-12-23, Epic #649)

Audit Epic #125 Wave-2 verification at HEAD `17b59db` filed 142 new verified findings after the first remediation wave (Epic #487 / PR #488). Remediated all in strict severity order on `remediation/audit-fixes` (PR #488): **P0 0 open (vacuous), P1 7/7 closed, P2 43/43 closed, P3 92/92 closed — 142/142, 0 needs-human**. Each issue carries a proof comment with fix commit SHA, regression test path, red→green evidence, and the merged wave-gate result; independent Worker C verification signed off every squad in isolated sibling worktrees (`../opencode-teamwork-v2-wt/p1-*`, `p2-*`, `p3-*`), no worktree left behind.

- **Wave P1 (7 issues, final merged HEAD `af21a2a`)**: #597 share-branch git probe failures fail closed (tri-state `probeGitBranch`/`shareBranchTip`); #553 nested `workflow_run`/`swarm_add` via `call_tool` parent-chain accounting, budgets, cancel, cleanup; #551 spawn hooks consult workflow depth map and deny host subagent spawns at budget; #550 cross-run bound-member spawn gate falls through registry misses to process-local/cross-process scans; #552 CLI kill requires explicit landed:true and non-force plugin kill refreshes already-killed dirty workspaces; #515 GT/README pin rebound to live agy 1.6.3 `a62a01d4…` with offset/count recount + pin-consistency guard; #505 build stdout routed to stderr so `npm pack --json` stays pure JSON (exact 21-file guard verified).
- **Wave P2 (43 issues, final merged HEAD `114f413`)**: 12 disjoint clusters — tests-harness (#643/#637/#636/#506), view-validator (#516/#638), channels-board (#588/#587/#634/#633/#609/#605), plugin-workflow-lifecycle (#554–#559), plugin-monitor (#560/#603), plugin-calltool-alias (#624/#625), plugin-add-authz (#594/#596/#586/#602/#632), core-store (#574/#573/#572), git-workspaces (#530–#523), docs-agy (#570), cli-board-add (#585/#538), trace-harness (#629/#628/#610).
- **Wave P3 (92 issues, final merged HEAD `503c350` after seams)**: 12 disjoint clusters — tests-pins (#647/#646/#645/#644/#642/#641/#640/#639), core-integrity-a (#584–#575), core-integrity-b (#623/#614/#599/#595/#566), git-spawn-security (#536/#535/#534/#533/#532/#531/#525), plugin-validation-a (#601/#598/#600/#616/#615/#619/#613/#591), plugin-validation-b (#626/#565/#622/#621/#618/#617/#562/#561), prompts (#608/#607/#606/#604/#590/#589/#563), docs-gt (#635/#571/#569/#568/#567/#564/#522/#521/#520/#519/#518/#517), cli-arg-validation (#549/#545/#544/#543/#539/#542/#541/#540/#620/#627), cli-run-ops (#547/#546/#593/#592/#648), trace-harness (#631/#630/#612/#611), lint-hygiene (#514/#513/#512/#511/#510/#509/#508/#507).
- **Cross-cluster seams resolved at merge**: P2 channels-board × core-store (#588/#634 channel/archive + home-channel defaults combined with #572 snapshot lock-free validation; #588 read-view helpers + #632 fan-out slices/reserved-name refusal; canonical #456/#588 prompt wording, word budget trimmed back to 6200). P3 docs-gt #517 line citations rebased to current HEAD symbols after later merges; P3 cli-arg-validation #542 legacy control-char title fixture writes `run.json` directly after #613 refused it at the API; P3 lint-hygiene #512 SECURITY.md five-site subprocess inventory rebased to current spawn lines (`core:547,858`, `cli:614,661,740`). Seam commit `503c350`.
- **Wave gates** (on merged `remediation/audit-fixes`): P1 `af21a2a` typecheck 0 / lint ok / unit 622 pass 0 fail / e2e 11 pass 0 fail (CI packaging guard parsed=ok entryCount=21 missing=0 extra=0 deps=0). P2 `114f413` typecheck 0 / lint ok / unit 768 pass 0 fail / e2e 11 pass 0 fail. P3 `503c350` typecheck 0 / lint ok / unit 921 pass 0 fail / e2e 11 pass 0 fail. New regression test files are separate per cluster (`tests/unit/p2-*.test.ts`, `p3-*.test.ts`) plus pin strengthening in existing suites; no `.skip`/`.only`, no fail-open catches, no weakened assertions.
- **Phase-5 sabotage spot-checks** (independent verifier, disposable worktree `p5-sabotage` removed after): reverting #505 `scripts/build.mjs` stdout routing → `dist-packaging` #505 pins fail `2 fail` (`build.stdout` non-empty; `npm pack --json` `SyntaxError: Unexpected identifier "Bundled"`); reverting #515 GT/README pin → `lint` #515 guard fails `1 fail` (`every offset line in GT §§2–8 must cite the §1 pin short prefix`, 8 offenders); making #597 branch probe fail-open → `core` #597 tests fail `2 fail` (`git rev-parse ... failed` in both remove-share and create-adopt scenarios). All three restored clean; main checkout untouched; worktree/branch deleted.

## 2026-12-23 P3 docs-gt remediation — #660 handler notation + #667 host-drift pin sync (Epic #668)

- **#660 (GT §3):** handler clause now spells the pclntab symbol-table forms in `(*T).M` shape and labels the short dotted handler names as reconstructed labels from symbols + code ranges — explicitly not literal byte-strings (both short forms occur 0× on pin `a62a01d4…`, unlike the literal anchors in §§2/5/6/8) — with code-range→symbol identity stated as not re-proven on the stripped binary. Code ranges, the `mov $0xa`/`cmove` fallback, and the distinct host depth-2 sentence are retained (static text fix; no binary re-run, issue evidence reused).
- **#667 (host-drift pin):** CHANGELOG floating-latest claim corrected to the pinned sha256-verified install; workflow pin-policy text (header/job/step/install comments), `open_code_version`, and `expected_sha256` synced together to the v2.6.7 verified baseline (release tarball digest from the GitHub release asset listing), and the README host-drift descriptions updated to match so the #511 pin-consistency guard stays green. GT §9 heading and the CLI verified-baseline constant already claimed v2.6.7 (left unchanged; §9 gained one sync bullet distinguishing the verified baseline from the historical v2.6.6 spike evidence). No shipped-code behavior change.
- **Seam left for the plugin-hooks cluster:** the workflow smoke-section comments still cite v2.6.6 probe observations (registered-tools/catalog justification). Those assertion-adjacent lines were intentionally not edited here; re-probing that justification on v2.6.7 belongs to that cluster.
- **Guard:** `tests/unit/2026-12-23-p3-docs-gt.test.ts` red pre-fix (1 pass / 4 fail) → green post-fix (5 pass / 0 fail); existing P3 docs-gt suite and `bun run check` re-run at commit time.

## 2026-12-23 P3 seam — #658 inherit dirty veto scoped by surface (Epic #668)

- **Decision (coordinator seam):** core surveys inherit project trees (porcelain + skip-worktree) and persists `dirty`, so the CLI land/kill surface refuses dirty inherit members (the #658 repro surface: `kill` exit 1, member not flagged). The PLUGIN `swarm_kill` preflight deliberately does NOT refresh or veto inherit members: inherit kill deletes nothing and the work product already lives in the shared project tree, so a dirty veto blocks the normal member lifecycle — proven by 2 e2e lifecycle failures on the real host (uncommitted scaffold read dirty forever). Plugin preflight guards only deletable share/branch workspaces; `force:true` semantics unchanged. Pinned by `tests/unit/2026-12-23-p3-plugin-authz.test.ts` (dirty inherit plugin kill proceeds, files intact) and `tests/unit/2026-12-23-p3-git-workspaces.test.ts` (CLI/core survey veto).
- **Killed-parent authority (#655 P3, same merge):** parentMember legs in swarm_kill/swarm_prompt/swarm_model now require caller state ≠ killed; coordinator/coordinator-record legs untouched.

## Remediation cycle 2026-12-23 — all Wave-2 verified findings (Epic #668, parent audit #652)

49 verified findings (P0 0 vacuous, P1 2, P2 11, P3 36) across team issues #653–#667 (#662 clean, no findings), remediated in strict severity waves on `remediation/2026-12-23` in sibling worktrees (`../opencode-teamwork-v2-wt/2026-12-23-*`, all removed at closeout). Every fix landed test-first (red pre-fix) with an independent verify re-run; signed commits, explicit staging.

- **Wave gates (merged branch):** P1 `bun run check` 1000 pass/0 fail + e2e 11/0; P2 1038/0 + e2e 11/0; P3 1141/0 + e2e 11/0; `npm pack --dry-run --json` clean (21 files, zero runtime deps). Baseline `28a0fb1` was 991/0.
- **P1:** #663 branch-mode land guard now counts the member-branch tip union (detach/branch-switch can no longer launder sole-copy commits into a kill); #661 `snapshot()` failures carry in-bundle `# INCOMPLETE:` markers and fs-diff flags incomplete scopes.
- **P2:** async hook-registrar fall-through (#653), exact pre-bound size gate (#654), binding-over-claimed-agent on all coordinator gates (#655), workflow `swarm_add` post-create cancel/budget/settle recheck (#657), guard() non-string message (#664), trace snapshot bounds + manifest completeness (#661/#665), missing-baseHead fail-closed + foreign-repo create refusal (#663), lint alias/destructure bypass (#666).
- **P3:** hook positive-evidence signal + once-per-setup tools signal (#653); workflow args upfront gate, single-snapshot artifact writes, schema bound parity (#654); killed-parent authority lapse (#655); monotonic cursors + trailing-hyphen mentions (#656); durable pending-removal retry, strict agent-finish allowlist, provenance dead-entry pruning (#657); doctor/help/wake/single-dash CLI contracts (#658); truthful prompt transcriptions + frontmatter-mirror body gates (#659); GT §3 handler notation + host-drift v2.6.7 pin sync with release-digest-verified sha256 (#660/#667); sibling trace sort failures surfaced, fs-diff size-only caveat, redaction leak shapes (#661/#655); broken-ref probes fail closed, ignored/skip-worktree survey (#663); permission hook fail-closed + loud model-inherit fallback (#664); narrator #238 exact-reason pin (#665); noop-catch/LOCAL-PATHS/symlink-walker lint legs + `node:`-only dist specifiers (#666).
- **Seams resolved at Depth-0 merge:** doc-citation tokens rebased after each plugin/core shift (final: core `7976-7995`/`:8255`, `3450-3452`, `3513-3514`, `5495-5538`, `5933-5939`; plugin `:7212`); #658 inherit dirty veto scoped by surface (see seam entry above — CLI/core survey veto retained, plugin inherit kill proceeds since it deletes nothing); minimal lines-removed tightening in coordinator prompt kept word budget (6189/6200).
- **Phase-5 sabotage spot-check (disposable detached worktree, removed after):** (1) branch-union land guard disabled (`mode==="branch"`→never) → `2026-12-23-p1-git-workspaces.test.ts` **1 pass/5 fail**; restored green. (2) snapshot subshell `pipefail` removed → sort-death tests still passed (sort is last stage) exposing the find-death leg unpinned; added find-death pin (commit `b05182a`) → sabotaged **3 pass/1 fail** (find-death RED), restored green (4 pass). (3) `effectiveBoundMember` forced null → `2026-12-23-p2-plugin-authz.test.ts` **0 pass/3 fail**; restored green.
- **Flakes adjudicated:** one transient trace bundle-scan timeout (pre-existing test, green on re-runs and at every wave gate) and one host `debug agents` registration-truncation in e2e (documented fresh-cwd quirk, green on re-run) — neither reproduced at a gate.

## #687 — agy pin superseded: a62a01d4… → 043f28fe… (2026-12-25)

Static re-audit of the live binary only (2026-12-25): read-only byte searches on `~/.local/bin/agy` (sha256 below) via `sha256sum`/`stat`/`readelf`/python byte-search. No `agy` execution, no model turn, no `--help`/`--version` invocation on the new pin; `~/.local/bin/agy` was read as bytes. Issue #687 reported the silent auto-update to `043f28fe…` (static version attribution 1.6.4, embedded changelog top `## 1.6.3`); the dated pre-swap trace `.audit-traces/preflight/20261225T113053Z-286528` (issue-reported, MANIFEST rc=0, `--version` stdout `1.6.3`) recorded the old pin at 11:30:53Z before the 06:34:21 -0500 (11:34:21Z) file mtime swap. Older live-observation bundles captured on d44ab3fb… and a62a01d4… remain dated historical provenance and were not re-executed or re-run on the new pin; older historical NOTES sections above are retained unchanged (not rewritten or deleted).

Read-only identity evidence (`~/.local/bin` paths only — no machine-local path in this repo file):

```text
$ (cd ~/.local/bin && sha256sum agy agy.*.old && stat -c '%s %y %n' agy agy.*.old)
043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9  agy
a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb  agy.1798198457780161992.old
377484264 2026-12-25 06:34:21.091983704 -0500 agy
375415784 2026-12-23 02:43:12.097648237 -0500 agy.1798198457780161992.old
$ readelf -n ~/.local/bin/agy | grep -i 'Build ID'
  Build ID: 0126f00704f1aedf9f2f981c2bc42a18
$ readelf -n ~/.local/bin/agy.1798198457780161992.old | grep -i 'Build ID'
  Build ID: 6499625b34a19c1f0b7415431ed20842
```

- **Old pin (superseded, now preserved only as `~/.local/bin/agy.1798198457780161992.old`):** `a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb`, 375415784 B, mtime `2026-12-23 02:43:12.097648237 -0500`, BuildID `6499625b34a19c1f0b7415431ed20842`; version attribution 1.6.3 rested on dated team-10 bundle `20261223T075623Z-3526260` (`--version` stdout `1.6.3`, exit 0, sha `a62a01d4…`, MANIFEST ok — not re-executed on the new pin); embedded changelog top `## 1.6.2` @`0x9da061c`.
- **New pin (live `~/.local/bin/agy`):** `043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9`, 377484264 B, mtime `2026-12-25 06:34:21.091983704 -0500`, BuildID `0126f00704f1aedf9f2f981c2bc42a18`. **Version attribution 1.6.4 is static only** (no live `agy` bundle exists on this pin yet): static literal `b'1.6.4\n'` ×1 @`0x12be245f`; embedded changelog top `## 1.6.3` ×1 @`0x9e68e58`, then `## 1.6.2` ×1 @`0x9e6a5ff`, `## 1.6.1` ×1 @`0x9e6dabf`, `## 1.5.0` ×1 @`0x9ea00b9`.
- **Backups and size deltas:** the earlier `~/.local/bin/agy.1797953600316158471.old` (original `93a2c733…` pin) is gone; only `agy` and the new `agy.1798198457780161992.old` remain on disk. Size deltas for the new pin: +2068480 B vs `a62a01d4…`; +2514944 B vs `d44ab3fb…` (374969320 B, 1.6.2 issue-reported, BuildID `92d7ed5faebbd7b7125ba013555e3948`, dated #457/#479, absent from disk); +7524352 B vs original `93a2c733…` (369959912 B).
- **Semantic binary drift on the new pin:** subagent nesting fallback when unset changed from `mov $0xa`/10 to `mov $0x5`/5 (`ba 05 00 00 00 0f 44 ca` = `mov edx,0x5`; `cmove ecx,edx` at `0xcf318d4`/`0xeec3bee` inside ranges `0xcf318b4`–`0xcf318f7`/`0xeec3bcb`–`0xeec3c0d`), while `Subagents[%d].Count` remains bounded 1..10 (live `cmp r15,0x9` after count-1). New static embedded 1.6.3 changelog items: plugin metadata/MCP config comments/trailing commas @`0x9e6a236`; nested-untracked-repo worktree skip for subagents/`/swarm` workers/`run_workflow` agents @`0x9e6a3ad`; startup-race admin/remote-permission precedence @`0x9e69359` (all static embedded-changelog evidence only, no runtime semantics claimed).

### Recount table (old `a62a01d4…` → new `043f28fe…`; static byte-searches, 2026-12-25)

| string / count | a62a01d4… (old) | 043f28fe… (new, 2026-12-25) |
|---|---|---|
| `--settings must be a JSON object of settings.json keys` | ×1 @`0x9400db0` | ×1 @`0x94c2c4e` |
| `--model %s conflicts with --effort=%s` | ×1 @`0x9364a55` | ×1 @`0x9426672` |
| `--remote-agent does not support --print yet` | ×1 @`0x939c5a2` | ×1 @`0x945e33e` |
| `--remote-agent does not support --disable-memory` | ×1 @`0x93c2b59` | ×1 @`0x9484924` |
| `--print and --prompt-interactive are mutually exclusive` | ×1 @`0x93f0df9` | ×1 @`0x94b2d78` |
| `--input-format %s requires --output-format %s` | ×2 @`0x93af986` | ×2 @`0x9471699` (second `0x94a57df`) |
| `## 1.5.0` | ×1 @`0x9dd60d6` | ×1 @`0x9ea00b9` |
| `## 1.6.1` | ×1 @`0x9da3adc` | ×1 @`0x9e6dabf` |
| `## 1.6.2` | ×1 @`0x9da061c` | ×1 @`0x9e6a5ff` |
| `## 1.6.3` | absent (×0) | ×1 @`0x9e68e58` |
| version literal (`b'1.6.3\n'` old / `b'1.6.4\n'` new) | ×1 @`0x12a4811f` | ×1 @`0x12be245f` |
| flag literal `disable-memory` (first) | @`0x91e8b20` | @`0x92a9aeb` |
| `Disable agent memory for this session` | @`0x9363c2b` | @`0x94257d9` |
| `--disable-memory` registration range | `0xfbe55e2`–`0xfbe5650` | `0xfd404a2`–`0xfd40510` |
| hidden mark `movb $0x1,0x50(%rdx)` bytes `c6 42 50 01` | @`0xfbe564b` | @`0xfd4050b` |
| `Disabled for this session by --disable-memory.` | @`0x93b7550` | @`0x947928f` |
| `Overridden for this session by --disable-memory; changes apply to other sessions.` | @`0x9462eff` | @`0x9525d70` |
| `--disable-memory is %w` | @`0x9298734` | @`0x9359ca6` |
| companion `Usage: agentapi <command> [args]` | @`0x9332fb4` | @`0x93f495f` |
| `failed to write agentapi script` | @`0x93236cc` | @`0x93e4fbd` |
| shim template `#!/bin/sh\nexec "%s" agentapi "$@"\n` | @`0x9346b23` | @`0x94085b8` (agentapi 57 B shim, webm_encoder 16,863,523 B ELF unchanged) |
| `Subagents[%d].Count must be between 1 and %d` | ×1 @`0x93aab5f` (1..10) | ×1 @`0x946c926` (1..10) |
| `maximum subagent nesting depth (%d) exceeded` | ×1 @`0x93a9ed3` | ×1 @`0x946bc42` |
| `tools.(*InvokeSubagentTool).Execute` | @`0x30fde9d` | @`0x3146a2b` |
| `handlers.(*InvokeSubagentHandler).Handle` | @`0x44c6afa` | @`0x452c95a` (first of 2) |
| subagent nesting fallback (unset) | `mov $0xa`/cmove => max nesting depth 10; ranges `0xce132f4`–`0xce13337` & `0xeda9bcb`–`0xeda9c0d` | `mov $0x5`/cmove => max nesting depth 5; ranges `0xcf318b4`–`0xcf318f7` & `0xeec3bcb`–`0xeec3c0d`; `mov edx,0x5` @`0xcf318d4`/`0xeec3bee` |
| default blob `invoke-subagent-config` (`enabled: true`, `always_inherit_model: false`, no `max_nesting_depth`) | ×1 @`0x12be2631` | ×1 @`0x12d7cb22` |
| §4.1 swarm skill tool list / join description | @`0x950c188` / @`0x94f7a2f` | @`0x95d1eac` / @`0x95bd093` |
| §4.1 `"backend"` / `"brief_seq"` / `"swarm"` schema | @`0x95038c3` / @`0x95039d1` / @`0x9503a8b` | @`0x95c95e7` / @`0x95c96f5` / @`0x95c97af` |
| `gemini-helium-low` | ×1 @`0x922d5cc` | ×1 @`0x92ee75a` |
| `gemini-helium-medium` | ×1 @`0x926b840` | ×1 @`0x932cbea` |
| `gemini-helium-high` | ×1 @`0x924290f` | ×1 @`0x9303b36` |
| `gemini-helium-xhigh` | ×1 @`0x92576bc` | ×1 @`0x93189bb` |
| binary-only model extras (`gemini-4-argon-{low,medium,high}`, `claude-opus-5-5-max`, `claude-sonnet-5-5-max`, `gemini-pro-orchestrator-{argon,g1-pro,voice}`) | ×1 each | ×1 each |
| `gemini-4-carbon-xhigh` | ×0 | ×0 |
| `FeatureFlag` | ×43 | ×42 |
| `TryAcquire` / `Gate.TryAcquire` | ×9 / ×0 | ×9 / ×0 |
| superseded 1.6.1 spec-hooks sentence | @`0x9da3c03` | @`0x9e6dbe6` |
| `/hooks` Agent Plugins read-only sentence | @`0x9da11f7` | @`0x9e6b1da` |
| `UserPromptSubmit` | ×18 first @`0x441a3be` | ×18 first @`0x447fc12` |
| `Agent Plugins 1.1.0` | ×4 first @`0x9473414` | ×4 first @`0x9536704` |
| `BeforeTool` / `BeforeAgent` | ×0 / ×0 | ×0 / ×0 |
| 1.6.2 allow/ask permission sentence | @`0x9da0890` | @`0x9e6a873` |
| 1.6.3 startup-race admin/remote-permission sentence | absent | @`0x9e69359` |
| 1.6.3 plugin metadata/MCP comments/trailing commas sentence | absent | @`0x9e6a236` |
| 1.6.3 nested-untracked-repo worktree sentence | absent | @`0x9e6a3ad` |
| 1.6.2 `/plugin` review-step sentence | @`0x9da06e9` | @`0x9e6a6cc` |
| `needs review` | ×2 first @`0x921add0` | ×2 first @`0x92dbf1e` |
| `needs_review` | ×1 @`0x91b5ad4` | ×1 @`0x92769e8` |
| 1.6.2 auto-update sentence | @`0x9da37e5` | @`0x9e6d7c8` |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | ×2 first @`0x92ee030` | ×2 first @`0x93af858` |
| `AGY_CLI_SWARM_BEE` | ×1 @`0x92316cf` | ×1 @`0x92f28c3` |
| `JETSKI_SWARM_BACKEND` | ×1 @`0x9271880` | ×1 @`0x9332cf2` |
| `JETSKI_SWARM_NODE_LABEL` | ×1 @`0x92b3212` | ×1 @`0x93749d1` |
| `AGY_ENABLE_SHARED_SERVER` | ×1 @`0x92be2dc` | ×1 @`0x937f9fa` |
| `AGY_LLM_GATEWAY_MODELS` | ×2 first @`0x92984e2` | ×2 first @`0x9359a54` |
| `AGY_LLM_GATEWAY_TIER_*` | ×3 first @`0x92bf3a4` | ×3 first @`0x9380ada` |
| `AGY_CLI_VERSION_OVERRIDE` | ×1 @`0x92be2c4` | ×1 @`0x937f9e2` |
| distinct `enable-*` substrings | 282 | 278 |
| `ANTIGRAVITY_LS_ADDRESS` | ×26 first @`0x9298b80` | ×26 first @`0x935a11e` |
| `AGY_MODEL` | ×0 | ×0 |
| `AGY_CLI_DISABLE_SAFETY_FILTERING` | ×1 @`0x932ea74` | ×1 @`0x93f03df` |
| `AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX` | ×1 @`0x93ac4f7` | ×1 @`0x946e20a` |
| `AGY_LLM_GATEWAY_API_KEY` | ×1 @`0x92ae8ab` | ×1 @`0x936ff11` |
| `AGY_LLM_GATEWAY_URL` | ×1 @`0x92574f4` | ×1 @`0x93187f3` |
| `AGY_LLM_GATEWAY_EXTRA_MODELS` | ×2 @`0x92fc012`, `0x9445e11` | ×2 @`0x93bd838`, `0x950833c` |
| `AGY_CLI_MODEL_MAX_OUTPUT_TOKENS` | ×1 @`0x9321a38` | ×1 @`0x93e3329` |
| `AGY_CLI_MODEL_API_MAX_RETRIES` | ×1 @`0x9309684` | ×1 @`0x93caede` |
| `AGY_CLI_MODEL_EXPERIMENT_PROFILES` | ×1 @`0x932dcd4` | ×1 @`0x93ef67f` |
| `AGY_CLI_INTERACTIVE_HEADLESS` | ×1 @`0x92fbad2` | ×1 @`0x93bd2f8` |
| `AGY_CLI_NONINTERACTIVE_HEADLESS` | ×1 @`0x932297a` | ×1 @`0x93e426b` |
| `AGY_REMOTE_AGENT_BACKEND` | ×1 @`0x92be5c4` | ×1 @`0x937fce2` |
| `AGY_ALLOWED_DOMAINS` | ×1 @`0x9257a98` | ×1 @`0x9318daa` |
| `AGY_BUSINESS_PAYGO_TIER` | ×2 @`0x92bbd6b`, `0x95a406a` | ×2 @`0x937d444`, `0x966cf2a` |
| Go toolchain `go1.28-20261214-RC00` → `go1.28-20261220-RC00` | ×2 first @`0x9e96ba0` | ×2 first @`0x9f608c0` |
| path `google3/third_party/jetski/cmd/cli/cli` | ×2 first @`0x9ea74d5` | ×2 first @`0x9f711d5` |
| tags `external,include_agyhub_bundle,jlsgo` | ×2 first @`0x9ea7545` | ×2 first @`0x9f71245` |

- **Docs rebound:** `docs/GROUND_TRUTH.md` §§1/2/3/4.1/5/6/7/8/10 updated to the re-audited live values on `043f28fe…` (2026-12-25), with §3 max-nesting fallback corrected 10→5 and a new §6 static embedded-1.6.3 changelog bullet; `README.md` `agy` attribution updated 1.6.3→1.6.4; this NOTES #687 recount added; regression tests updated to the re-audited values (new `tests/unit/2026-12-25-p1-docs-gt.test.ts` plus updated `tests/unit/p3-docs-gt.test.ts`, `tests/unit/lint.test.ts`, `tests/unit/2026-12-23-p3-docs-gt.test.ts`). No `src/` or `agents/` code change; `CHANGELOG.md` untouched per the #515 docs-pin convention (commit `2e0203f` touched README/GT/NOTES/tests only). Older live-observation bundles on `d44ab3fb…`/`a62a01d4…` remain dated historical provenance and were not re-executed on `043f28fe…`. Verification: targeted docs-gt guard suites and `bun run check` run green after the edits (details in the worker report / commit message).

## #716/#717 — hidden root flags and additional env-gate inventory recount (2026-12-25)

Static, read-only byte-search on the live binary `~/.local/bin/agy` sha256 `043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9` (377484264 B, BuildID `0126f00704f1aedf9f2f981c2bc42a18`, 1.6.4) — no `agy` execution, no model turn, no `--help` probe on this pin. Predecessor `~/.local/bin/agy.1798198457780161992.old` sha256 `a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb` (375415784 B, BuildID `6499625b34a19c1f0b7415431ed20842`, 1.6.3) supplies old→new delta offsets only. Historical NOTES sections above are retained unchanged; old evidence remains dated provenance and was not re-executed on `043f28fe…`.

### #716 hidden root flags (12 live final-hidden flags)

All 12 are root flags omitted from `--help` (0 matches in the dated 4247 B stderr bundle captured on `a62a01d4…`, not re-probed on the live pin) and carry hidden mark `movb $0x1,0x50(%rdx)` bytes `c6 42 50 01`; root flag init function `0xfd3fe40`–`0xfd40c3a` live (`a62a01d4…` old `0xfbe4f80`–`0xfbe5dd5`). Shared hidden helper `0xfd296c0`–`0xfd29965` marks 8 flags (`app_data_dir`, `gemini_dir`, `bg-updater`, `release_base_url`, `csrf_token`, `host_bridge_url`, `read_host_bridge_token_from_stdin`, `use_host_auth`); `remote-control-name` uses helper `0xfd38dc0`–`0xfd38f18`; `enable_product_api` marks inline; `use_local_chrome` marks in retired-flag wrapper; `disable-memory` marks inline in the init function.

| flag | live 1.6.4 literal (first, count) | live usage @offset | live registration @offset | live hidden mark @offset |
|---|---|---|---|---|
| `disable-memory` | ×6 first @`0x92a9aeb` | `Disable agent memory for this session` @`0x94257d9` | block `0xfd404a2`–`0xfd40510` | @`0xfd4050b` |
| `app_data_dir` | ×21 first @`0x9275cc8` | `Path where application data is stored, relative to GeminiDir` @`0x94cddd0` | block start `0xfd4089e` (call `0xfd408b7`) | @`0xfd29716` (lookup LEA `0xfd29702`) |
| `gemini_dir` | ×5 first @`0x923cdbf` | `Path where Gemini files are stored. If absolute path, will set directly. If relative path, will be resolved relative to HomeDir.` @`0x955eb6c` | block start `0xfd40903` (call `0xfd40920`) | @`0xfd2975e` (lookup LEA `0xfd2974a`) |
| `bg-updater` | ×2 first @`0x923cdb5` | `Run as background update worker` @`0x93e3348` | block start `0xfd40942` (call `0xfd40960`) | @`0xfd297ab` (lookup LEA `0xfd29797`) |
| `use_local_chrome` | ×4 first @`0x92d848a` | `retired flag` @`0x9276bf8` (wrapper `0xfc94240`–`0xfc942f6`, registry lookup `0xfc942e9`) | call-site block `0xfd40998`–`0xfd409a9` (call wrapper `0xfd409a4`) | @`0xfc942f1` (shared helper-level mark inside `0xfc94240`, also used for `local_chrome_headless` caller `0xfd40993`) |
| `release_base_url` | ×2 first @`0x92d843a` | `Base URL of the release server for the auto-updater` @`0x9498800` | block start `0xfd409e9` (call `0xfd40a02`) | @`0xfd297f3` (lookup LEA `0xfd297df`) |
| `csrf_token` | ×4 first @`0x923cdc9` | `CSRF token for language server` @`0x93d70b9` | block start `0xfd40aa6` (call `0xfd40ac0`) | @`0xfd2983d` (lookup LEA `0xfd29829`) |
| `host_bridge_url` | ×3 first @`0x92c11ea` | `Loopback base URL of a host that serves HostBridgeService. If unset, no host is asked about itself.` @`0x9541216` | block start `0xfd40b06` (call `0xfd40b20`) | @`0xfd29888` (lookup LEA `0xfd29871`) |
| `read_host_bridge_token_from_stdin` | ×1 @`0x93fae5f` | `Read bearer token for the host bridge from stdin` @`0x9483664` | block start `0xfd40b42` (call `0xfd40b60`) | @`0xfd298d0` (lookup LEA `0xfd298bc`) |
| `use_host_auth` | ×2 first @`0x9290623` | `Use HostAuthProvider via HostBridgeService for OAuth authentication` @`0x94f203d` | block start `0xfd40b82` (call `0xfd40ba0`) | @`0xfd29918` (lookup LEA `0xfd29904`) |
| `enable_product_api` | ×1 @`0x9303a4c` | `Whether to serve the Product API.` @`0x93faf88` | block start `0xfd40bc2` (call `0xfd40be0`; inline hide lookup `0xfd40c17`, call `0xfd40c23`) | @`0xfd40c2b` (inline; combined block `0xfd40bc2`–`0xfd40c2f`) |
| `remote-control-name` | ×1 @`0x931883f` | `Instance name for remote control mode` @`0x9425823` | block start `0xfd40806` (call `0xfd40820`; hide-helper call `0xfd4082c`→`0xfd38dc0`) | @`0xfd38f13` (helper lookup LEA `0xfd38eff`) |

Old `a62a01d4…` (1.6.3) → live `043f28fe…` (1.6.4) literal-first / hidden-mark delta:

| flag | old a62a01d4… literal first / mark | live 043f28fe… literal first (×count) / mark |
|---|---|---|
| `disable-memory` | `0x91e8b20` / `0xfbe564b` | `0x92a9aeb` (×6) / `0xfd4050b` |
| `app_data_dir` | `0x91b4da8` / `0xfbce556` | `0x9275cc8` (×21) / `0xfd29716` |
| `gemini_dir` | `0x917beb5` / `0xfbce59e` | `0x923cdbf` (×5) / `0xfd2975e` |
| `bg-updater` | `0x917beab` / `0xfbce5eb` | `0x923cdb5` (×2) / `0xfd297ab` |
| `use_local_chrome` | `0x921734c` / `0xfbce633` | `0x92d848a` (×4) / `0xfc942f1` |
| `release_base_url` | `0x921735c` / `0xfbce67d` | `0x92d843a` (×2) / `0xfd297f3` |
| `csrf_token` | `0x917bebf` / `0xfbce6c8` | `0x923cdc9` (×4) / `0xfd2983d` |
| `host_bridge_url` | `0x92001a1` / `0xfbce710` | `0x92c11ea` (×3) / `0xfd29888` |
| `read_host_bridge_token_from_stdin` | `0x93394b4` / `0xfbce758` | `0x93fae5f` (×1) / `0xfd298d0` |
| `use_host_auth` | `0x91cf71b` / `0xfbce7a0` | `0x9290623` (×2) / `0xfd29918` |
| `enable_product_api` | `0x9242825` / `0xfbe5d8b` | `0x9303a4c` (×1) / `0xfd40c2b` |
| `enable_cli_builtin_browser` | `0x92de129` (×2, second `0x92facf0`) / `0xfbce7eb` | absent (×0) |
| `remote-control-name` | `0x9257540` / `0xfbdde73` | `0x931883f` (×1) / `0xfd38f13` |

- **`use_local_chrome` retired-flag change:** live 1.6.4 registers via shared wrapper `0xfc94240`–`0xfc942f6` with usage `retired flag` @`0x9276bf8` and helper-level mark @`0xfc942f1`; old 1.6.3 registered usage `Whether to use local chrome` @`0x92ecd85` with literal @`0x921734c` and mark @`0xfbce633`.
- **`enable_cli_builtin_browser` delta:** present on old 1.6.3 `a62a01d4…` (literal ×2 first @`0x92de129`, second @`0x92facf0`; usage `Run the built-in browser subagent on a headless Chrome (Linux only)` @`0x942ffa8`; old hidden mark @`0xfbce7eb`), absent (×0) on current live `043f28fe…` (1.6.4) — no literal, usage, registration or hidden mark remains.
- **`remote-control` unhidden:** marked then explicitly unhidden on live `043f28fe…` (`c6 42 50 00` @`0xfd29960`; old @`0xfbce833`) so it is excluded from the 12 final-hidden flags.

### #717 additional env gates (26) and tier wildcard split

| env gate | old a62a01d4… offset(s) | live 043f28fe… offset(s) | count |
|---|---|---|---|
| `JETSKI_ALLOW_SANDBOX` | `0x926c77c` | `0x932db3a` | ×1 |
| `JETSKI_DEV_FORCE_ADMIN_CONTROLS` | `0x93219db` | `0x93e32cc` | ×1 |
| `JETSKI_DEV_PRIVILEGED_PLUGINS` | `0x930a521` | `0x93cbd98` | ×1 |
| `JETSKI_ENABLE_RPC_SANDBOX_PROXY` | `0x93259ea` | `0x93e72db` | ×1 |
| `JETSKI_RPC_AUDIT` | `0x921a1bc` | `0x92db2ca` | ×1 |
| `JETSKI_NONAUTO` | `0x91ff82a` | `0x92c0857` | ×1 |
| `AGY_CLI_DISABLE_ESCAPE_SEQUENCE_OPTIMIZATIONS` | `0x93ac87b`, `0x9df220c` | `0x946e58e`, `0x9ebc1ef` | ×2 |
| `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` | `0x932de54` | `0x93ef7ff` | ×1 |
| `AGY_CLI_EXPERIMENTAL_RENDERING` | `0x9316d1c` | `0x93d853b` | ×1 |
| `AGY_CLI_DISABLE_INPUT_MODE_REASSERT` | `0x9350861` | `0x941235d` | ×1 |
| `AGY_LLM_GATEWAY_CLIENT_KEY` | `0x92df441` | `0x93a0c9f` | ×1 |
| `AGY_LLM_GATEWAY_CLIENT_CERT` | `0x92ee09c` | `0x93af8c4` | ×1 |
| `AGY_LLM_GATEWAY_CA_CERT` | `0x92a9cee` | `0x936b326` | ×1 |
| `AGY_LLM_GATEWAY_PROXY_URL` | `0x92ce70f` | `0x938fed5` | ×1 |
| `AGY_LLM_GATEWAY_WIRE_PROTOCOL` | `0x9309cbf` | `0x93cb519` | ×1 |
| `AGY_LLM_GATEWAY_HEADERS` | `0x92ae8c2` | `0x936ff28` | ×1 |
| `AGY_PROXY_STRICT_SSL` | `0x926baac` | `0x932ce56` | ×1 |
| `AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP` | `0x936dd1d` | `0x942f9a8` | ×1 |
| `AGY_CUA_SUBAGENT_THINKING_LEVEL` | `0x93247df` | `0x93e610e` | ×1 |
| `AGY_REMOTE_CONTROL_VERSION_OVERRIDE` | `0x9352a6c` | `0x9414545` | ×1 |
| `AGY_DISABLE_IMG_SRC_CSP` | `0x92aa3ab` | `0x936b9fa` | ×1 |
| `AGY_PLUGIN_AUTH_CALLBACK_PORT` | `0x9308d91` | `0x93ca608` | ×1 |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE` | `0x9309e38`, `0x93a7969`, `0x9442540`, `0x9dabce1`, `0x9daf96b`, `0x9dc4d00` | `0x93cb692`, `0x9469730`, `0x9504904`, `0x9e75cc4`, `0x9e7994e`, `0x9e8ece3` | ×6 |
| `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS` | `0x9393228` | `0x945506f` | ×1 |
| `AGY_CLI_FAST_PROMPT_EDITOR` | `0x92df38b` | `0x93a0be9` | ×1 |
| `AGY_CLI_EMBEDDED` | `0x92173dc` | `0x92d84ca` | ×1 |

Tier wildcard split: old `a62a01d4…` wildcard `AGY_LLM_GATEWAY_TIER_*` ×3 @`0x92bf3a4` = `AGY_LLM_GATEWAY_TIER_PRO` ×1 @`0x92bf3a4`, `AGY_LLM_GATEWAY_TIER_FLASH` @`0x92df45b` (×1 distinct; substring ×2 incl. FLASH_LITE prefix), `AGY_LLM_GATEWAY_TIER_FLASH_LITE` ×1 @`0x9322e71`; live `043f28fe…` wildcard ×3 @`0x9380ada` = `AGY_LLM_GATEWAY_TIER_PRO` ×1 @`0x9380ada`, `AGY_LLM_GATEWAY_TIER_FLASH` distinct ×1 @`0x93a0cb9` (substring ×2 incl. FLASH_LITE prefix), `AGY_LLM_GATEWAY_TIER_FLASH_LITE` ×1 @`0x93e4762`. Existing #485/#570 env-gate offsets/counts remain accurate on `043f28fe…` (no changes in this static recount). All #717 entries are presence only — no execution, gate effects unproven.

## Wave P2 remediation — cross-cluster seam record (2026-12-25, cycle #800)

Eight disjoint P2 clusters were remediated in parallel sibling worktrees and merged into `remediation/2026-12-25` (P1 #687 base `5d9dbff`; docs cluster branched from it, remaining clusters from `9209f38`):

- **plugin seam (`src/plugin/index.ts`):** `p2-plugin-authz-add` owned the shared binding-helper region (~1900+) and added optional `projectDir` to `assertNotBoundMemberSession` + `boundMemberOwnsStandingRole`; `p2-plugin-workflow-guard` reused existing `effectiveBoundMember`/`boundMemberInAnyRun`/`registerBoundSessionID` helpers and placed new helpers after `registerTools` to preserve the GT §9 line pin. Branches auto-merged clean; combined new plugin suites (18 tests) pass on merged HEAD.
- **core seam (`src/core/index.ts`):** `p2-core-store` (workflow-depth/store/reap/board-lock) and `p2-core-git` (git safety/survey/workspace) kept disjoint ranges; auto-merged clean with no semantic overlap.
- **docs/guards seam:** `p2-docs-gt` updated GT §2/§8 + `tests/unit/lint.test.ts` from the P1 1.6.4 pin; no other cluster touched docs or that guard. `p2-trace` touched only `trace-agy.sh`, its new test, and the `cr-fixes-trace` explicit timeout; `p2-cli` and `p2-lint-ci` stayed in their own files.
- **Cross-cluster verification:** wave gate run on merged `remediation/2026-12-25` (`bun run check`, `bun run test:e2e`, `npm pack --dry-run --json`).

## Wave P3 docs-gt — docs/config sync and recount (2026-12-25, #688/#738/#759/#760/#761/#762/#777/#778)

- **#688 GT §8 central conversation_summaries index:** updated to the 2026-12-25 06:40 local read-only schema/shape-only recount of the host-owned `~/.gemini/antigravity-cli/conversation_summaries.db` (16,031,744 B, `-wal`/`-shm` sidecars present; table/column names only, no row contents read): 10 tables — `conversation_summaries` (26 columns, incl. new `parent_conversation_id`, `nesting_depth`, `spawner_conversation_id`, `coordinator`, `has_waiting_steps`), `conversation_parents`, FTS5 `conversations_fts` plus its five shadow tables (`conversations_fts_config`, `_content`, `_data`, `_docsize`, `_idx`), `search_schema_version`, and `summarystore_meta` (`key`, `value`); earlier 21-column/9-table snapshot marked superseded/pre-migration. Host-owned, no repo model, schema/shape-only and no-row-contents-read hedges preserved.
- **#738 GT §8 env-gate inventory:** replaced the phantom plural gate name with the real 32-byte singular literal `AGY_CLI_MODEL_EXPERIMENT_PROFILE` @`0x93ef67f` (×1); the apparent trailing `S` is the first byte of the adjacent `Server exited with an error:...` string read past the 32-byte (0x20 length) boundary — a concatenation artifact, not a gate name (old 1.6.3 backup `a62a01d4…` literal @`0x932dcd4` noted as dated context). Presence-only and pin-prefix hedges retained; historical #570 table rows left untouched as dated record.
- **#759 GT §8 view.json schema:** documented required top-level keys unchanged plus optional top-level `reel{frames[2-24]}` (frame strings/objects), `feedback_ack{through_seq,text}`, `now{member:string}` (≥1 entry), closed top level (unknown keys rejected), enum sets unchanged, ids `^[a-z0-9-]{1,40}$` globally unique across the whole document (duplicate id rejected `invalid_view`/`view contains duplicate id`), serialized <64KB (65,536 bytes). Prescribed/unobserved (skill text, not live-proven) hedge preserved.
- **#760 GT §11 projectKey:** replaced stale v2/v1 text with shipped wide v3 write key over git-common-dir (23-char slug + 16-hex SHA-256 / 64-bit suffix, #310) and listing/resolve dual-read (v3 first, then legacy v2 git-parent 31+8 and legacy v1 checkout-dir 31+8).
- **#761 GT §4.1 wake rule:** full shipped contract `@own-name|@exact|@prefix|@all|@#channel`; own posts never wake; `@#main` refused as a channel address (that is `@all`); unknown/archived addressed channels wake nobody; `mentionsOnly:false` wakes on any post in subscribed/visible channels (own posts and archived/unknown home channels still never wake); `@name` doorbell not CC and completion post preserved.
- **#762 GT §4.1 worker states:** `waiting|working|stopped|killed|error`, noting `error` is written by the monitor error path and matching the monitor bullet.
- **#777 release metadata:** `package.json` description updated from M2 scaffold to the full Tier 3 v1.1.0 shipped system (only the description field touched); `SECURITY.md` heading and signing/provenance line updated 0.1.0 → 1.1.0 with other claims/source refs untouched.
- **#778 CODEOWNERS:** added @BillyOutlast ownership for `/package.json`, `/tsconfig.json`, `/tsconfig.build.json`, `/bun.lock`, `/lefthook.yml`; removed the stale OIDC-bearing publish-job wording and described workflow privileges accurately (CI/release/packaging checks; workflows use no id-token). Existing rules preserved.
- **Guards/verification:** existing plural env-name expectations updated to singular in `tests/unit/lint.test.ts`, `tests/unit/p3-docs-gt.test.ts`, `tests/unit/2026-12-25-p1-docs-gt.test.ts`, and `tests/unit/2026-12-25-p2-docs-gt.test.ts`; new `tests/unit/2026-12-25-p3-docs-gt.test.ts` guard left as written. Targeted suites (`2026-12-25-p3-docs-gt`, `lint`, `p3-docs-gt`, `2026-12-25-p1-docs-gt`, `2026-12-25-p2-docs-gt`, `p3-lint-hygiene`, `p3-prompts`, `dist-packaging`) pass (105 pass / 0 fail); `bun run typecheck`, `bun run lint` and `bun run build` pass; full `bun run check` unit step reached 1226 pass / 1 fail where the unrelated `tests/unit/plugin.test.ts` 5s workflow test `mini JSON-Schema validator` timed out (5.13s) under concurrent host/worktree load, and that test passes in isolation (`1 pass`). No `src/`, `scripts/` or `README.md` edits; no `agy` execution and no host-store mutation.

## Wave P3 remediation — cross-cluster seam record (2026-12-25, cycle #800)

Eleven disjoint P3 clusters were remediated in parallel sibling worktrees from merged P2 HEAD `991d07c` and merged into `remediation/2026-12-25`:

- **Plugin seam (`src/plugin/index.ts`):** `p3-plugin-tools` owned tool schemas/preflight/swarm_add/setup; `p3-plugin-workflow-schema` owned workflow runtime/finish-gate/monitor; `p3-plugin-shell-guard` owned the verifier shell guard/permission hook. The workflow-schema merge conflicted in `requireSinceSeq`: resolved to keep #699 own-property input access together with #692 safe-integer bound/error text (`Object.hasOwn` + `Number.isSafeInteger`). Depth-0 also aligned residual wording: `workflow_run` tool description now states the #783 empty-items `agentMany` schema-less exemption; `agents/monitor.md` all-channel wording now matches the #790 scope (coordinator/narrator/monitor only, verifier excluded).
- **Core seam (`src/core/index.ts`):** `p3-core-store-1` and `p3-core-store-2` conflicted on 4 hunks; reconciled to preserve both contracts: strict UTF-8 decoding (#748) with JSON-whitespace-only blank-line handling (#755); channel control-char rejection (#757) with persisted-JSON byte caps (#752) and member-rule creator validation (#751). `p3-core-git` merged cleanly in the git-workspace range; `p3-cli` kept its allowed `writeView`/`writePlan`/`setWorkflowTier` edits separate from `validateView` (#707).
- **`#747` detectStall seam:** core `detectStall` now takes optional registry channels fail-closed; Depth-0 threaded `registry.channels` through the shipped callers (`plugin monitor_wait` all three detect sites and `cli monitor` via `loadMembers`), with behavioral guards in `tests/unit/2026-12-25-p3-seams.test.ts`.
- **Docs/guards seam:** `p3-docs-gt` updated GT §4.1/§8/§11, SECURITY, package description, CODEOWNERS and guards; after all source merges, shifted `#517` source citations in `docs/GROUND_TRUTH.md`/`docs/NOTES.md` were refreshed to post-merge lines (`src/core/index.ts:8750-8769`/`:8769`, `src/core/index.ts:6316-6324`, `src/plugin/index.ts:8144`). `p3-agents-prompts` updated agent prompts/README and stale prompt-test expectations; `p3-trace`, `p3-lint-build-ci` and `p3-cli` stayed in their owned files.
- Wave P3 gate run on merged `remediation/2026-12-25` (`bun run check`, `bun run test:e2e`, `npm pack --dry-run --json`).

## Phase 5 — sabotage spot-check and closeout hygiene (2026-12-25, Epic #800)

Top-impact fixes (P0 none; P1 #687 docs-only, so highest-impact P1/P2 fixes) were
sabotaged one at a time in disposable sibling worktree
`../opencode-teamwork-v2-wt/2026-12-25-sabotage` (source-only revert, regression
tests kept; removed after checks):

- **#702 CLI coordinator-kill guard** — removed the resolved-record coordinator
  refusal in `src/cli/index.ts`: targeted
  `bun test tests/unit/2026-12-25-p2-cli.test.ts` → `1 pass / 3 fail`
  (`Expected: 1 Received: 4` on kill/alias legs, `Expected: 3 Received: 0` on
  monitor stall leg); full `bun run check` → `1584 pass / 3 fail`, 1587 tests.
  Restore → targeted `4 pass / 0 fail`.
- **#708 repo-local git filter neutralization** — bypassed
  `filterSafetyConfigArgs` survey (`filterSurveyDepth > -1`): targeted
  `bun test tests/unit/2026-12-25-p2-core-git.test.ts` → `3 pass / 2 fail`
  (`createRun pin survey does not execute repo-local filter.evil.clean/smudge`,
  `share workspace creation does not execute repo-local filters and still seeds
  project WIP`); full `bun run check` → `1585 pass / 2 fail`, 1587 tests.
  Restore → targeted `5 pass / 0 fail`.
- **#743 published-history reap guard** — removed `|| snap1.history` from
  `tryReapOrphanRunDir`: targeted
  `bun test tests/unit/2026-12-25-p2-core-store.test.ts` → `6 pass / 2 fail`
  (`dead create-owner marker cannot reap published board and member history
  (#743)`, `dead create-owner marker cannot reap members-only history beyond the
  coordinator (#743)`); full `bun run check` → `1585 pass / 2 fail`, 1587 tests.
  Restore → targeted `8 pass / 0 fail`.

Hygiene at closeout: `git worktree list` shows only the main checkout; no
`.scratch/remediation-quarantine/`; ignored `.scratch/` and per-team
`.audit-traces/<team>/<run>/` bundles are untracked/ignored; only
`.audit-traces/bin/trace-agy.sh` is tracked under `.audit-traces/`.

## Wave P1 remediation — seam record and gate (2026-12-26, Epic #887 / Audit #802)

- **#818** (`34b6fd1`, merge `e050ab7`): replaced the module-global `toolExecuteRegistry` with a per-setup registry passed through `registerTools` into each `WorkflowRuntime`; `call_tool` host alias resolution and fallback dispatch use the owning setup's registry; cleanup clears only that setup's map. Regression suite `tests/unit/2026-12-26-p1-plugin-registry.test.ts` (6 pass; 5 fail on base sabotage).
- **#831** (`e7a9a12`, merge `0c7b9bf`): `bindMemberSession` session-uniqueness now counts killed tombstones; `assertBoardPostStandingRoleBinding` fails closed for a killed bound caller before first-touch binding. Regression suite `tests/unit/2026-12-26-p1-binding-authz.test.ts` (4 pass; 3 fail on base sabotage).
- **Cross-cluster seam:** both squads touched `src/plugin/index.ts` in disjoint regions (tool registry/workflow/setup vs binding helpers/standing-role check); auto-merged clean with no conflict. No seam regression pin needed because the contracts do not intersect. `tests/unit/p3-docs-gt.test.ts` #517 citation pins pass; `agents/coordinator.md` 2757 words (within 6200 budget).
- **Wave P1 gate:** `bun run check` PASS (typecheck ok, lint ok, 1614 pass / 0 fail / 11381 expect() calls across 81 files, build ok). `bun run test:e2e` 10 pass / 1 fail — known host/model JSON-compliance flake in `Tier 3D2 workflow: workflow_run background continuation (R1 probe) survives the tool return on the real host` (`agent reply is not valid JSON`), reproduced on unmodified base `e726a0b` by both independent verifiers; not weakened/skipped.
- **Residual observations (beyond #831 scope, recorded for honesty):** pre-existing already-hijacked registries with dual session bindings are not migrated/cleaned up; cross-run non-standing-role first-touch binding remains governed by the existing per-run uniqueness model (live bindings can span runs too), while standing roles are blocked cross-run via project-wide effective binding.

## Wave P2 remediation — seam record and gate (2026-12-26, Epic #887 / Audit #802)

Six parallel sibling-worktree clusters (all based on merged P1 HEAD `7e0e763`) fixed 27 verified P2 findings:

- **core-store** (`b38afa0`, merge `44a3cbe`; `tests/unit/2026-12-26-p2-core-store.test.ts`): #840, #864, #865, #866, #867, #868, #869 — persisted-title byte cap, resolveRunDir symlink-before-probe ordering, orphan history/lock-reap guards, readBoard torn-tail consistency, detectStall monitor-post exclusion, bounded lock snapshot.
- **cli** (`96fd162`, merge `3cdb958`; `tests/unit/2026-12-26-p2-cli.test.ts`): #850, #851, #852 — persisted model-ref bytes, fd-pinned O_NOFOLLOW|O_NONBLOCK plugin candidate read with 16MiB cap, base64 supervisor report eliminating JSON-expansion ENOBUFS fallback.
- **trace** (`91bb3f0`, merge `03c0488`; `tests/unit/2026-12-26-p2-trace.test.ts`): #832, #836, #837 — meta-no-model trailing flag rejection, synced redaction rules for Cookie/Digest/token shapes and newline safety, O_NOFOLLOW symlink refusal in attribution closure.
- **plugin-authz-monitor** (`db98c8a`, merge `0db14d5`; `tests/unit/2026-12-26-p2-plugin-authz-monitor.test.ts`): #829, #830, #833, #877 — killed standing-role lapse + target-run grants, exact coordinator cancel identity, exact standing-role ownership, monitor_wait post-scan member transitions.
- **plugin-hooks-shell** (`0522ce6` + follow-up `bb29ca5`, merge `2add922`; `tests/unit/2026-12-26-p2-plugin-hooks-shell.test.ts`): #819, #820, #821, #822, #828, #878 — hook dispose retention/cleanup, non-string resources fail-closed, nested throwing getter probing (independent verifier rejected the first pass for nested `tool.name`/`tool.id` fail-open and approved the follow-up), partial-registrar WARNs, shell-mutation bypass closures, inherited workflow depth in spawn hook.
- **plugin-validation** (`24a29ca` + follow-up `0e9fbb5`, merge `d818c87`; `tests/unit/2026-12-26-p2-plugin-validation.test.ts`): #839, #841, #842, #843 — persisted model-ref bytes, unsupported schema keywords at every walked node, plain-prototype workspace/model checks, own-property readers incl. `assertQuotaGate`, optionalChannels/parseFanoutPlan/mentionsOnly/force/runId, and core `validateMemberPatch`/`validateAddMemberInput`/stored registry parsing (null-prototype parsed records). Independent verifier rejected the first pass for remaining prototype-pollution leaks + weak tests; follow-up fixed and re-verified.
- **Cross-cluster seams:** plugin clusters touched disjoint regions (authz/monitor/status, hooks/shell/setup, input-validation/schema); validation's helper placement kept the `src/plugin/index.ts:8144` kill-guard citation pin stable. Core-store and validation core edits were disjoint ranges and auto-merged clean. CLI/trace disjoint. Full combined suite passed, so no seam regression pin file was needed; `tests/unit/p3-docs-gt.test.ts` 16 pass/0 fail; `agents/coordinator.md` 2757 words (<=6200).
- **Wave P2 gate:** `bun run check` PASS — typecheck ok, lint ok, **1685 pass / 0 fail / 12464 expect() calls across 87 files**, build ok. `bun run test:e2e` 10 pass / 1 fail — same known host/model JSON-compliance flake in `Tier 3D2 workflow: workflow_run background continuation (R1 probe) survives the tool return on the real host` (`agent reply is not valid JSON`), reproduced on unmodified base `e726a0b`; not weakened/skipped.

## Wave P3 docs/trace — GT/NOTES/trace sync and model/effort pre-flight (2026-12-26, #826/#835/#838/#849/#863/#876/#885/#886)

All binary/doc claims below are grounded in issue bodies + Wave-2 verdict comments and committed repo files only; no live `agy` execution, no `~/.gemini` mutation, fake-`agy` fixtures only.

- **#826 GT §9 OpenCode v2.6.7 drift:** recorded live v2.6.7 probe contract — `ctx.session` has 19 keys (adds `hook`), `ctx.location` adds `workspaceID`, `tool.transform`/`permission.hook`/`tool.hook` return `Promise<{dispose: Function}>`, `tool.transform` resolves before its callback fires (`fires:0` at resolution / 3 at cleanup), and callable-default validation `WARN` `"failed to load plugin"` emits under `--print-logs` alone (still silent without it). Historical v2.6.6 spike provenance labeled as dated.
- **#835 line-range drift:** GT §4.1 `MemberRecord`/`MembersFile` citation updated to current `src/core/index.ts:5863-5906`; `.audit-traces/bin/trace-agy.sh` header raw-capture cleanup wording now states `rm -rf` on exit (matching trap at line 278), not shredding.
- **#838 trace-agy model/effort lock:** pre-flight `evaluate_model_lock` now rejects discordant `--effort` with tier-suffixed `--model` (and duplicate/valueless `--effort`) before spawning agy, matching GT §2 #482; valid matching effort and meta/model lock modes preserved. Fake-agy repro: before `rc=0 decision=accept spawned=1`; after `rc=2 decision=reject spawned=0`.
- **#849 GT §8 view.goal divergence:** documented `goal` as plain string enforced by repo `validateView`/`validateViewScalars`, plugin `viewSchema`, and `agents/narrator.md`, explicitly diverging from builtin `swarm_narrator` `SKILL.md` `{"title","line"}` object shape (rejected `invalid_view: view.goal must be a string`).
- **#863 stale CLI citation:** GT §4.1 + NOTES refresh the legacy unbound-`[done]` citation to current `src/cli/index.ts:1911-1982` (`isDonePost`..`incompleteMembers`), preserving historical context.
- **#876 agy 1.6.4 remote-board literals + core comment:** GT §4.1 adds binary-only remote-board anchors `swarm.json` shape `{"backend","swarm_id","db"}` @`0x9a160b3` and `channels.json` @`0x92921a9` on pin `043f28fe…`; `src/core/index.ts` MEMBER_PATTERN/CHANNEL_PATTERN comment updated to `agy 1.6.4 parity bound`.
- **#885 with_budget validation parity gap:** GT §4.2/§11 document agy 1.6.4 `with_budget` (@`0x9a68dd8`) positive-integer/positive-seconds/unconditional dual-alias rejection vs the shipped relaxed `wfWithBudget` accepting 0, fractional `max_tokens`/`max_agents`, and equal `max_seconds`+`timeout` (no code change; honest gap).
- **#886 GT §3/§8 binary precision:** GT §3 distinguishes `SubagentsConfig` proto2 `def=1` (@`0x9a38ad9`, tag @`0x11a9ec55`) from `InvokeSubagentToolConfig` proto3 `oneof` (@`0x9d5ad8c`, tag @`0x11d0e848`) so the fallback-5 `cmove` is not misread; GT §8 adds embedded `_add_tokens` @`0x9a65421` fallback total including `cache_read_tokens` alongside the live stream exclusion.
- **Guards:** new deterministic repo/fake-agy suite `tests/unit/2026-12-26-p3-docs-trace.test.ts`; symbol-based citation checks for `MemberRecord`/`MembersFile` and `isDonePost`/`incompleteMembers` so later line shifts do not silently pass stale ranges (exact stale-string guards pin the old values as absent).

## Wave P3 remediation — seam record and gate (2026-12-26, Epic #887 / Audit #802)

Six parallel sibling-worktree clusters (all based on merged P2 HEAD `10178e9`) fixed 40 verified P3 findings:

- **plugin-hooks-setup** (`4e03784`, merge `7c526c8`; `tests/unit/2026-12-26-p3-plugin-hooks-setup.test.ts`): #823, #824, #825, #827 — trimmed session-ID normalization, degraded WARN on sync transform throw, fire 2..N failure/recovery signals, v2.6.7 watchdog text/18th-tool comment/sync dispose.
- **plugin-workflow** (`509c73a` + follow-up `96e5f75`, merge `a57160b`; `tests/unit/2026-12-26-p3-plugin-workflow.test.ts`): #879, #880, #881, #882 — monitor_wait workflow-cancel/budget-scope suppression, BudgetExceeded typing on host `call_tool` errors, nested cleanup descendant removal propagation (independent verifier rejected first pass for descendant tracker gap; follow-up fixed/re-verified), corrupt-run retry WARN/retry.
- **plugin-authz-tools** (`a2399e0`, merge `67705b3`; `tests/unit/2026-12-26-p3-plugin-authz-tools.test.ts`): #834, #846, #847, #848, #883 — custom-role status vetoes, bounded workflow args snapshot, channel topic control-char + unsafe schema count bounds, exact decimal multipleOf, escaped swarm_models metadata.
- **core-store** (`aedc6a6` + follow-up `7ceb3f9`, merge `4b53652`; `tests/unit/2026-12-26-p3-core-store.test.ts`): #844, #845, #860, #870, #871, #872, #873, #874, #875, #884 — safe-integer phase/registry counts, C1 control rejection (CLI + core + plugin model/tier paths on follow-up; independent verifier rejected first pass for plugin-local C1 bypass and approved follow-up), view/plan error codes, killed creator refusal, run-record read caps/controls, publish flag, empty channel/mentions parsing, monitor shard stall check. Existing `tests/unit/p3-cli-arg-validation.test.ts` #542 fixture routed through the CoreSeam listing seam after #872 made corrupt control-char run.json fail closed; assertions preserved.
- **cli** (`08e85f2`, merge `652eb28`; `tests/unit/2026-12-26-p3-cli.test.ts`): #853, #854, #855, #856, #857, #858, #859, #861, #862 — injected-env isolation, member-name static validation, runKill canonical/fail-closed seam, single members.json load, narrator/narrator-N post refusal (CLI + core append), land coordinator refusal/argv echo, correct dirty hint, prerelease baseline comparison, HELP/parseTierModelSpec text.
- **docs-trace** (`536acb6`, merge `c316e45`; `tests/unit/2026-12-26-p3-docs-trace.test.ts`): #826, #835, #838, #849, #863, #876, #885, #886 — GT/NOTES OpenCode v2.6.7/agy 1.6.4 doc sync, trace-agy model/effort lock rejection, symbol-based doc guards (see section above).
- **Cross-cluster seams:** plugin clusters touched disjoint regions and auto-merged clean; core-store, CLI, and docs-trace core/CLI/plugin comment edits auto-merged clean (CLI #853 wholly CLI-side; core-store vs CLI `appendUnderLock` disjoint; docs citation pin `src/plugin/index.ts:8144` preserved). After all merges, `tests/unit/2026-12-26-p3-docs-trace.test.ts` + `tests/unit/p3-docs-gt.test.ts` passed 31/31; `agents/coordinator.md` 2757 words; fixed NOTES trace trap line prose (~227 -> 224). No seam regression pin file needed because existing new suites + doc guards cover the seams.
- **Wave P3 gate:** `bun run check` PASS — typecheck ok, lint ok, **1758 pass / 0 fail / 13249 expect() calls across 93 files**, build ok. `bun run test:e2e` 10 pass / 1 fail — same known host/model JSON-compliance flake in `Tier 3D2 workflow: workflow_run background continuation (R1 probe) survives the tool return on the real host` (`agent reply is not valid JSON`), reproduced on unmodified base `e726a0b`/`10178e9`; not weakened/skipped.

## Phase 5 — sabotage spot-check and closeout hygiene (2026-12-26, Epic #887 / Audit #802)

Top-impact fixes (P0 vacuous, P1 #818/#831 plus highest-impact P2 #843) were sabotaged one at a time in disposable detached sibling worktree `../opencode-teamwork-v2-wt/2026-12-26-sabotage` (source-only sabotage, regression tests kept; `bun run check` run on each leg; worktree removed with `--force` after restore):

- **#818 per-setup tool execute registry** — reintroduced a shared registry across setups (`sabotageSharedToolExecuteRegistry` used by every `setup()`): targeted `bun test tests/unit/2026-12-26-p1-plugin-registry.test.ts` → `1 pass / 5 fail` (`Expected: "completed" Received: "failed"` at `expectPingCompleted`, all five isolation tests fail); full `bun run check` → `1752 pass / 6 fail` (5 #818 + #517 citation-shift check caused by the inserted line). Restore → targeted `6 pass / 0 fail`.
- **#831 killed-session binding + standing-role denial** — restored the `other.state !== "killed"` uniqueness skip in `bindMemberSession` and removed the killed-caller throw in `assertBoardPostStandingRoleBinding`: targeted `bun test tests/unit/2026-12-26-p1-binding-authz.test.ts` → `1 pass / 3 fail` (`Expected: true Received: false` at `expectError`); full `bun run check` → `1754 pass / 4 fail` (3 #831 + 1 #829 killed standing-role pin). Restore → targeted `4 pass / 0 fail`.
- **#843 prototype-pollution own-key discipline** — reverted `assertQuotaGate`'s own-property read to raw `gate.quotaRemaining`: targeted `bun test tests/unit/2026-12-26-p2-plugin-validation.test.ts` → `23 pass / 2 fail` (`Expected: false Received: true` at `parseJsonResult` for polluted `swarm_model`/`swarm_add` legs); full `bun run check` → `1756 pass / 2 fail`; restore → targeted `25 pass / 0 fail`.

Hygiene at closeout: `git worktree list` shows only the main checkout; no `.scratch/remediation-quarantine/`; ignored `.scratch/` and per-team `.audit-traces/<team>/<run>/` bundles are untracked/ignored; only `.audit-traces/bin/trace-agy.sh` is tracked under `.audit-traces/`. `npm pack --dry-run --json` parsed as pure JSON with the exact 21-file `files` set, all five runtime dependency fields empty/absent, and pinned devDeps `@types/bun 1.4.4` + `typescript 7.1.2`. `agents/coordinator.md` remains 2757 words (<=6200). Docs sync: README notes CLI/core narrator post refusal; CHANGELOG adds cycle entry; SECURITY subprocess inventory line refs unchanged (core 560/871, CLI 614/661/740); GT §9/§3/§4.1/§4.2/§8/§11 synced in P3 docs commit.

## PR #888 review follow-up — CodeRabbit threads + docs minor (2026-12-26)

- **trace-agy.sh Cookie/JSON redaction (line 255/259/262 threads):** all three synced pattern lists use a quoted/JSON-field rule (anchored to field delimiters) that preserves outer quote boundaries and consumes `\\.` escape pairs atomically, plus a linear fallback for unquoted/plain headers that stops only at unescaped quotes in JSON structural positions. Empty `Cookie:`/`Set-Cookie:` fields stay valid in JSON, nonempty quoted values (including secrets starting with delimiters) are fully redacted, trailing cookie pairs after quoted values do not leak, and escaped backslash endings (`path=C:\\`) no longer break enclosing JSON. Whitespace scanning is single-pass with no quadratic backtracking. Tests cover JSON text and key records, empty fields, quoted/trailing-pair/escaped-boundary forms, delimiter-leading quoted values, and real `stream.jsonl` `JSON.parse` validity.
- **trace-agy.sh explicit credential flags (line 284 thread):** explicit `--flag` separator restored to `\s+` so multiline values (`--password\n…`) are masked; bare prose stays horizontal-only (`line token\nNEXT_LINE_SHOULD_STAY` preserved). Pattern tests cover the newline flag case across all three lists.
- **core legacy title read tolerance (line 2311 thread):** read-path title check bounds raw UTF-8 bytes (compatible with the pre-#840 writer) while keeping control-char rejection; `setRunTitle` still enforces the persisted-JSON byte cap. Legacy quote-expanded titles load and are clearable; regression test added.
- **session ID normalization compatibility (line 765/1474 threads):** core `memberBySession`/`addMember`/`bindMemberSession`/stored-registry duplicate checks normalize trimmed session IDs, and plugin first-touch binding/receipt comparisons use normalized equality. Legacy padded stored bindings stay matchable by the same caller; normalized duplicate bindings fail closed; workflow-depth pruning protects both raw and trimmed legacy member IDs until depth keys are migrated; regression tests added for padded bindings and at-cap depth-key preservation.
- **plugin shell positional arguments (line 11201 thread):** `verifierShellScriptFromArgs` inspects only the script argument for single-string resources, preserving positional args as separate data; split-array resources keep the conservative #828 join via `splitArgv` threading. Regression controls cover quoted output/mutation-looking positional args (allow) while array-split bypass remains denied.
- **GT §4.2/§11 with_budget max seconds (docs minor line 74):** both entries state `max_seconds`/`timeout` maximum 2147483.647 seconds (2,147,483,647 ms timer ceiling) alongside finite/non-negative validation; docs guard asserts both windows.
- **Citation refresh:** #517/#835/#863 source citations updated after review edits (`core:3590-3594/3654-3655/5643-5682/6084-6090/8320-8327`, `plugin:8144`); docs/trace guards pass. Pre-fix red run at `fbe50df` with changed tests only: `55 pass / 6 fail` (each new regression failed before source edits).

## Release 1.2.0 (2026-12-26)

Cut from `main` at `4e53b6b` (PR #888 merge) on branch `release/1.2.0`:
`package.json` + core `VERSION` → `1.2.0` (description version synced),
`CHANGELOG.md` `[Unreleased]` → `[1.2.0] - 2026-12-26` covering the
2026-12-25 (PR #801 / Epic #800) and 2026-12-26 (PR #888 / Epic #887)
audit-remediation cycles, README current-release/history links updated, and
`SECURITY.md` heading/provenance labels synced to `1.2.0`. Release-pin
guards updated in `tests/unit/dist-packaging.test.ts` (5 CLI `--version`
sites) and `tests/unit/2026-12-25-p3-docs-gt.test.ts` (#777). GitHub
release only (no npm publish), matching `v1.1.0`.

## Gateway sandbox — live `/teamwork` without an account (2026-12-26, agy 1.6.4 pin `043f28fe…`)

An isolated Phase-0 spike (fresh `HOME`/XDG under `/tmp/opencode`, local mock gateway, no host `~/.gemini` mutation) plus the new `contrib/agy-sandbox/` container resolved the `/teamwork` availability question:

- **Gateway mode expands `/teamwork`.** With `AGY_LLM_GATEWAY_URL=http://127.0.0.1:39425`, `AGY_LLM_GATEWAY_API_KEY`, `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`, `AGY_LLM_GATEWAY_MODELS=test-gw-model` (and tier aliases), agy logs `ChainedAuth: authenticated via gateway (effective: gateway)` / `applyAuthResult: email=, authMethod=gateway`; stdout init carries `"expanded_commands":[{"name":"teamwork","type":"system"}]`; log records `Print mode: expanded slash command "teamwork" (system)`; the request user content includes the `<TEAMWORK>` metadata instructing `invoke_subagent` with `TypeName: "teamwork"`. Printing `/help` in print mode only lists print-safe CLI commands, so `/help` is not a gate signal.
- **API-key mode does not expand `/teamwork`.** With `--settings '{"modelProvider":"gemini"}'`, `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL` and the default model, `authMethod=gemini_api_key`; `/teamwork [skip-interview] …` reaches the mock with no `expanded_commands`, no `[Slash Command]`/`<TEAMWORK>` metadata, and literal `/teamwork` text in `<USER_REQUEST>`. Custom `--model` ids were rejected as unrecognized (`model test-gw-model is not recognized as a known model or custom model in settings`).
- **Model profile matters.** An unrecognized (unlisted) custom gateway id logs `[ModelConfig] "…" is not a recognized model family, so its output is capped at 4096 tokens…` and sends `generationConfig {maxOutputTokens:4096, thinkingConfig:{includeThoughts:false, thinkingBudget:0}}`. A custom id listed inline via `AGY_LLM_GATEWAY_MODELS` (the sandbox `--model ID` path) instead sends `generationConfig {maxOutputTokens:65535, thinkingConfig:{includeThoughts:true, thinkingBudget:4096}}` on pinned agy 1.6.4 with zero stderr bytes and no family/cap warning (dated manifest-valid bundles `.audit-traces/team-09/20261227T075740Z-12` and `20261227T075157Z-12`, model `gemini-custom-probe`, `model_lock.mode=gateway-model`). Recognised builtin id `gemini-4-neon` sends `{maxOutputTokens:65536, thinkingConfig:{includeThoughts:true, thinkingLevel:"HIGH"}}` and the request path is `/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`.
- **Container harness added.** `contrib/agy-sandbox/` holds the Dockerfile (agy 1.6.4 downloaded from the GitHub release and sha256-verified), `mock_gateway.py` (deterministic genai/OpenAI SSE backend with full request JSONL logging), `alias_proxy.py` (recording alias proxy for magpie), `entrypoint.sh`, `compose.yaml` (mock service `network_mode: none`; `magpie` profile `network_mode: host`), `run.sh`, and `scenarios/teamwork-smoke.json`. `run.sh` creates fresh temp workspace/home and mounts host `.audit-traces`; `/workspace/.agy-sandbox/mock-requests.jsonl` is captured in the bundle as `agent-traces/.agy-sandbox/mock-requests.jsonl`.
- **Trace-Agy extension.** `.audit-traces/bin/trace-agy.sh --gateway-model MODEL` accepts a non-Helium model only when `AGY_LLM_GATEWAY_URL` is set and `--model` equals MODEL exactly (`model_lock.mode=gateway-model`, reason `--gateway-model: MODEL`); empty/whitespace values exit 64; mismatch/no URL reject pre-spawn; `command.json` gains `gateway {model, url_set, wire_protocol}` (no secrets); existing helium lock unchanged.
- **Live verification.** Mock-profile run bundle `.audit-traces/sandbox/20261227T000959Z-12`: exit 0, MANIFEST-valid, expanded teamwork → `invoke_subagent` spawned conversation `c9e4f748-e0db-4095-9b47-d2f80defcf9f`, mock request log contains the top-level `<TEAMWORK>` metadata and the subagent request (49,183-byte systemInstruction, 18 case-sensitive `Sentinel` / 26 case-insensitive `sentinel` occurrences, teamwork tools), both conversation DBs + brain transcripts captured. Magpie-profile run bundle `.audit-traces/sandbox-magpie/20261227T001100Z-12`: `alias_proxy.py` mapped `/v1beta/models/gemini-4-neon:streamGenerateContent` → `/v1beta/models/group/agy-teamwork:streamGenerateContent`, magpie returned HTTP 200 and agy printed `PONG\nexit 0` with `thinking_tokens:13`.
- **Magpie routing group.** Created host group `agy-teamwork` (`group/agy-teamwork`, routing `order`): `opencode-zen-free/deepseek-v4.1-flash-free` → `opencode-go/deepseek-v4.1-flash-free` → `opencode-zen-free/muse-ember-1.1-free`; this is the magpie-profile default (`--backend magpie`). No other magpie groups/agents were changed.
- **Interactive TTY + dump:** `run.sh --interactive --backend magpie` starts the backend then runs `agy --model gemini-4-neon` in the container TUI with host-mounted `home/` and `workspace/`; on exit `dump.sh` tars `home/` (excluding `home/.cache`, `home/.local`, and `home/.npm` by default; `--include-caches` opts them back in), `workspace/` (unless `--skip-workspace`) and `interactive-dump.meta.json` into `.audit-traces/<team-id>/<timestamp>-interactive-dump.tar.gz` (+ `.sha256`). Interactive runs bypass `trace-agy.sh` (TTY stdout); keep dumps local.
- **Guards:** `tests/unit/2026-12-26-p4-gateway-sandbox.test.ts` (fake-agy gateway lock cases + container/docs guards) and `contrib/agy-sandbox/README.md`.

## Cycle 2026-12-27 Remediation Summary (Audit Epic #891 / Remediation Epic #939)

Remediated all **32/32** Wave-2 verified findings from Audit Epic #891 on branch `remediation/2026-12-27` (base `main` @ `a3e5512`):

- **Wave P0:** Vacuous (`0/0`).
- **Wave P1 (`2/2` closed):**
  - `core-store` (`11a3b7e`, `#935`): released-tombstone board lock protocol (`released:<pid>:<32hex>` written at offset 0 before unlink; `dropReleasedMovedLock` before `linkSync`; `reclaimReleasedLockByPath` after 50 ms grace).
  - `core-git` (`84ad9e1`, `#926`): replaced `-c filter.<name>.<var>=<val>` with `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` env overrides via `applyGitConfigOverrides` in `runGit`.
- **Wave P2 (`17/17` closed):**
  - `core` (`2fca9b1`, `#936`, `#909`, `#927`), `plugin` (`e4d97f9`, `#907`, `#908`, `#911`, `#913`, `#914`, `#915`), `cli` (`7d070e0`, `#918`), `trace` (`fa2fe72`, `#912`), `agy-sandbox` (`cb92635`, `#931`+`#925`, `#928`+`#923`), `docs-gt` (`0a54493`, `#922`), `narrator` (`d711140`, `#937`).
  - Seams (`eba1eb1`, `ac5fc49`): narrowed `tests/unit/2026-12-27-p2-trace.test.ts` captures for strict `tsc`, refreshed `#517` (`src/plugin/index.ts:8144`), `#863` (`src/cli/index.ts:1911-1982`), and `#512` (`src/cli/index.ts:659/707/800`) citations.
- **Wave P3 (`13/13` closed):**
  - `core` (`23e9a29`, `#910`), `plugin` (`72ee44a`, `#916`), `cli` (`e524005`, `#917`), `agy-sandbox` (`a519cb8`, `#929`; local gitignored `HANDOFF.md` updated in place for `#930`+`#924`), `lint-build` (`e498eac`, `#932`, `#933` in `scripts/build.mjs`, `#934` in `.github/CODEOWNERS`), `docs-gt` (`d03289c`, `#919`, `#920`, `#921`, `#938`).
  - Seam (`287a2e8`): narrowed `tests/unit/2026-12-27-p3-agy-sandbox.test.ts` array accesses for strict `tsc`.
- **Sabotage spot-check (Phase 5, detached disposable worktree):**
  - Leg 1 (`#935`, `11a3b7e` + overlapping `2fca9b1` reversed): `0 pass, 4 fail` (`Expected: < 500, Received: 1107` on `linkSync` race; both resurrection tests fail).
  - Leg 2 (`#926`, `84ad9e1` reversed): `0 pass, 2 fail` (`Expected: false, Received: true` on `cleanMarker`).
  - Leg 3 (`#937`, `d711140` reversed): `0 pass, 3 fail` (core, CLI, and plugin bypass reproduced).
- **`Tier 3D2` E2E adjudication:** `Tier 3D2 workflow: workflow_run background continuation (R1 probe)` failed with `Expected: "completed", Received: "failed"` on both `remediation/2026-12-27` and unmodified `main` (`a3e5512`, `BASE_EXIT=1`) — pre-existing host/model flake, not weakened or skipped.
- **Verification & hygiene (`287a2e8`):** `bun run check` PASS (`1832 pass, 0 fail, 13904 expect() calls across 109 files`, `tsc --noEmit`, `lint.mjs`, `build.mjs` ok); `bun run test:e2e` `10 pass, 1 known Tier 3D2 flake`; `npm pack --dry-run --json` exact 21 files, zero runtime dependencies across all 5 fields, pinned `devDependencies` (`@types/bun: "1.4.4"`, `typescript: "7.1.2"`); `agents/coordinator.md` 2757 words (`<=6200`); only `.audit-traces/bin/trace-agy.sh` tracked under `.audit-traces/`; no leftover worktrees or `agy-sandbox` containers.

## Cycle 2026-12-27-r2 Remediation Summary (Audit Epic #941 / Remediation Epic #1093)

Remediated all **134/134** Wave-2 verified findings from Audit Epic #941 on branch `remediation/2026-12-27-r2` (base `main` @ `37342b8`, package `v1.2.0`): **P0 vacuous 0**, **P1 4/4**, **P2 30/30**, **P3 100/100** closed; **0 `needs-human` escalations**. Squads worked in parallel sibling worktrees with Red→Green→independent-Verify discipline and explicit seam reconciliation; the P3 batch split (batch A 58 issues, batch B 41 issues + host `#999`) preserved strict severity ordering (all P1/P2 complete before P3).

- **Wave P1 (`4/4` closed, gate `f0f77d3`):**
  - `core-git` (`f03c09d`, merge `24bc9ba`; `tests/unit/2026-12-27-r2-p1-core-git.test.ts`, 4/4): `#1071` neutralizes non-system configured git hooks (`hook.<name>.enabled=false` via `GIT_CONFIG_COUNT`), `#987` covers empty filter subsection `filter..clean`.
  - `plugin-authz` (`35347aa`, merge `f0f77d3`; `tests/unit/2026-12-27-r2-p1-plugin-authz.test.ts`, 6/6): `#997` per-setup `PluginSetupState` isolation for workflow records/unload caches; `#986` project-wide cross-run session uniqueness in `bindMemberSession` (killed and live sessions).
  - Gate: `bun run check` PASS (`1848 pass / 0 fail / 14048 expect` across 111 files); e2e 10 pass / 1 known `Tier 3D2` flake.
- **Wave P2 (`30/30` closed, gate tip `044ae11`):**
  - `core-store` (`bb043fe`; `#968`, `#1055`, `#980`), `core-git` (`93b3241`; `#1072`–`#1077`, `#1023`), `plugin-workflow` (`8ece507`; `#961`, `#1047`, `#1087`, `#1020`), `plugin-security` (`f69bcb7`; `#957`, `#967`, `#988`, `#992`), `trace-harness` (`c854ef4`; `#1056`, `#1028`), `trace-redact` (`72958e3`; `#966`, `#1002`, `#1029`, `#1054`, `#1059` + `_KEY` seam for `#984`), `agy-sandbox` (`33f095e`; `#1092`, `#983`, `#984`), `docs-gt` (`ae0d9a4`; `#1005`, `#1061`). New P2 regressions `tests/unit/2026-12-27-r2-p2-*.test.ts` all green (54/54 merged).
  - Seams: `#984` sandbox key isolation (`compose.yaml` key removed, `run.sh` runtime `-e`, stdin proxy key, entrypoint unset/reexec) paired with trace `_KEY` env redaction (`AGY_SANDBOX_MAGPIE_KEY=[REDACTED]` verified post-merge); docs citation conflict resolved to post-merge lines (`plugin:7980`, then refreshed again at P3); `#568` offline mock sandbox smoke passed (rebuilt separate tag, no containers left).
  - Gate: `bun run check` PASS (`1902 pass / 0 fail / 15090 expect` across 119 files); e2e 10 pass / 1 known `Tier 3D2` flake.
- **Wave P3 (`100/100` closed, gate tip `63d5693`):**
  - Batch A: `core-store` (`36daad9`; `#969`–`#973`, `#995`, `#1026`, `#1048` core, `#1049`, `#1051`, `#1070`), `core-git` (`ff71949`; `#1078`–`#1086`; `#1079` already fixed by P2 and pinned), `plugin-workflow` (`2c436ff`; `#959`, `#960`, `#962`–`#965`, `#974`, `#993`, `#1050`), `plugin-tools` (`aec05cd`; `#975`, `#977`–`#982`, `#996`, `#998`, `#1021`, `#1090`), `trace` (`2a64985`; `#989`, `#1030`–`#1032`, `#1041`, `#1042`, `#1045`, `#1057`, `#1060`, `#1088`), `cli` (`3f53e60`; `#990`, `#1015`–`#1019`, `#1022`, `#1024`, `#1025`). Seam `2020da4`: `#1048` completed across CLI/plugin (relative ambient HOME fails closed; doctor exits 0 with unresolved config/unknown depth; `tests/unit/2026-12-27-r2-p3-seams.test.ts`), citations/SECURITY refs refreshed to post-merge lines (`plugin:8144`, `core:8750-8769`, `5863-5906`, `6316-6324`, `3762-3763`, `3698-3702`, `cli:1911-1982/659/707/800`), and `#1048` core/CLI/plugin regression suite passed (105/105 across 10 P3 files).
  - Batch B: `sandbox-code` (`6996a2d`; `#985`, `#1003`, `#1004`, `#1033`, `#1034`, `#1052`, `#1053`, `#1089`, `#1091`), `sandbox-tests` (`ee072dd`; `#1036`, `#1037`, `#1039`, `#1040`, `#1043`, mutation-proven), `docs` (`b6f5d81`; `#958`, `#976`, `#991`, `#994`, `#1000`, `#1001`, `#1006`, `#1027`, `#1038`, `#1058`), `agents` (`34891e5`; `#1011`–`#1014`; `agents/coordinator.md` 2760 words, installed prompts total 6198 ≤ 6200), `build` (`61966ab`; `#1007`, `#1010`, `#1035`, `#1062`, `#1063`), `lint-ci` (`f86367a`; `#1008`, `#1009`, `#1064`–`#1069`). Seam `63d5693`: documented `dump.sh --workspace`/sandbox health-scenario behavior and added `SECURITY.md` host credential-hygiene note; `#999` host state repaired (`~/.gemini` dirs 0700, all 14 credential-bearing config/backup files 0600, zero world/group-accessible).
  - Gate: `bun run check` PASS (`2055 pass / 0 fail / 16452 expect() calls across 132 files`, `tsc --noEmit`, `lint.mjs`, `build.mjs` ok); e2e 10 pass / 1 known `Tier 3D2` flake.
- **Phase-5 sabotage spot-check** (source-only sabotage in disposable detached sibling worktree `../opencode-teamwork-v2-wt/2026-12-27-r2-sabotage`, tests intact, worktree removed with `--force` after restore):
  - **Leg 1 (`#1071` configured hooks — hook override removed):** targeted `tests/unit/2026-12-27-r2-p1-core-git.test.ts` → `2 pass / 2 fail` (`Expected: false Received: true` in both configured-hook tests); `bun run check` → `2053 pass / 2 fail` (`test:unit` exit 1); restore → `4 pass / 0 fail`.
  - **Leg 2 (`#997` per-setup workflow state — shared setup state reintroduced):** targeted `tests/unit/2026-12-27-r2-p1-plugin-authz.test.ts` → `4 pass / 2 fail` (`Expected: false Received: true` cross-setup read; `Expected: >= 4 Received: 0` cleanup isolation); `bun run check` → `2051 pass / 4 fail` (2 `#997` + `#555` + `#333` unload tests); restore → `6 pass / 0 fail`.
  - **Leg 3 (`#986` cross-run session uniqueness — `sessionBoundInOtherRun` disabled):** targeted → `2 pass / 4 fail` (`Expected: true Received: false` killed/live cross-run bindings; `toBeInstanceOf` core refusal); `bun run check` → `2051 pass / 4 fail`; restore → `6 pass / 0 fail`.
- **`Tier 3D2` E2E adjudication:** the remaining e2e failure `Tier 3D2 workflow: workflow_run background continuation (R1 probe) survives the tool return on the real host` (`Expected: "completed", Received: "failed"` at `tests/e2e/runtime.test.ts:967`) reproduced on unmodified base `main` @ `37342b8` in a disposable detached worktree (`BASE_E2E_EXIT=1`; `10 pass / 1 fail / 192 expect`). It is the known host/model JSON-compliance flake, not weakened or skipped.
- **Final verification & hygiene:** `npm pack --dry-run --json` parsed as pure JSON, exact 21 packed files (all 20 `package.json#files` entries + `package.json`), all five runtime dependency fields empty/absent, pinned `devDependencies` `@types/bun 1.4.4` + `typescript 7.1.2`; `git worktree list` shows only the main checkout; no `agy-sandbox` containers running; no `.scratch/remediation-quarantine/`; only `.audit-traces/bin/trace-agy.sh` tracked under `.audit-traces/`; no `needs-human` issues. Docs synced: GT §1/§2/§4.1/§4.3/§8/§11, NOTES, AGENTS.md, CHANGELOG/README, contrib/agy-sandbox/README, SECURITY host-hygiene + subprocess line refs. Prior open debt `#650` unaffected.

## Cycle 2026-12-27-r3 + re Remediation Summary (Audit Epics #1095 + #1273 / Remediation Epic #1282)

Remediated all **164/164** Wave-2 verified findings on branch `remediation/2026-12-27-r3` (base `main` @ `56322ee`, package `v1.2.0`): **P0 0/0 (vacuous)**, **P1 0/0 (vacuous)**, **P2 42/42**, **P3 122/122** (120 from `audit-cycle:2026-12-27-r3` + #1278/#1279 from `audit-cycle:2026-12-27-re`); **0 `needs-human` escalations** (the #1118 contract conflict was resolved as a documented read-tolerance supersession). Squads worked in parallel sibling worktrees with Red→Green→independent-Verify discipline; all P2 findings were merged and verified before P3 started.

- **Wave P2 (`42/42`, gate `c5df370` + fixture seam `6d751a0`):**
  - `core-git` (`1ab3878`, merge `3bd3f4e`; `tests/unit/2026-12-27-r3-p2-core-git.test.ts`): #1246/#1247/#1248/#1249/#1251 — status/snapshot `core.ignoreCase=false` + `fileMode/symlinks` overrides, explicit-land extra-ref containment, project tag exclusion, exec-bit-preserving share seeding, recursive initialized-submodule ignored-WIP survey.
  - `core-store` (`150c767`, merge `47ef2ca`; `tests/unit/2026-12-27-r3-p2-core-store.test.ts`): #1111/#1112/#1113/#1143 — project-wide session-binding lock, post-time `@#main`/unknown/archived channel refusal, unknown/killed/inactive member mention refusal, own-property reads in createChannel/assertModelAvailable/repairRun/detectStall.
  - `plugin-workflow` (`1ccb25e` + #1263 follow-up `3283173`, merges `50658c6` + `a23e961`; `tests/unit/2026-12-27-r3-p2-plugin-workflow.test.ts`): #1125/#1126/#1127/#1128/#1263/#1264/#1265 — scope-local budgets, ancestor-budget inheritance for background nested workflows, cancel guards on swarm tools, resume channels, zero-create reserved-sibling abort, parallel cancel/cleanup bounds, cancellation-aware tokens refresh.
  - `trace` (`4fd8c9e`, merge `f614a29`; `tests/unit/2026-12-27-r3-p2-trace.test.ts`): #1145/#1153/#1163/#1168/#1204/#1205/#1208/#1218/#1219/#1220/#1221 — hardened git snapshots, YAML block scalars, `_KEY`/auth/bare-key/URL-query redaction, path/filename sanitization, nested conversation attribution, single-dash Go flags/value flags, newline-safe skipped-files paths.
  - `agents-sandbox` (`9a0cc4f`, merge `96c3dcf`; `tests/unit/2026-12-27-r3-p2-agents-sandbox.test.ts`): #1222/#1234 — owner-only `dump.sh` output (umask 077, dirs 0700, archive/digest 0600), `teamwork_swarm_channel` allow in all four subagent frontmatters while keeping prompt total 6194/6200 words.
  - `docs-gt` (`32abc44`, merge `ddc4cd3`; `tests/unit/2026-12-27-r3-p2-docs-gt.test.ts`): #1207/#1260 — 23 pinned agy 1.6.4 env literals added to GT §8 presence-only inventory; documented agy worktree+WIP branch fork vs shipped isolated-clone parity divergence without changing workspace implementation.
  - `plugin-authz` (`aa93ca3` + #1169 precedence follow-up `836f3fb`, merges `bc298a5` + `caec898`; `tests/unit/2026-12-27-r3-p2-plugin-authz.test.ts`): #1147/#1169/#1170/#1202 — standing-role spawn authorization, host config-source/JSONC discovery + last-`experimental` precedence (22/22 host-vs-plugin matrix), v2.6.7 session/automation spawn tool ids in both hooks, symlink config acceptance with regular-file guard.
  - `plugin-shell` (`9ca42ca` + follow-ups `ddadbf4`, `be98777`, `6ee3931`, merges `c3fbd29`, `787fd6c`, `3dfadea`, `c5df370`; `tests/unit/2026-12-27-r3-p2-plugin-shell.test.ts`): #1149/#1157/#1162/#1164/#1165/#1166/#1167 — positional slices/defaults/IFS field-splitting, formatter write modes, wrapper/chrt terminator, bash `-c` option bundles, piped/process-substituted/`source`/stdin scripts, brace expansion; verifier-driven follow-ups closed live bypasses (dynamic/printf IFS, top-level source/stdin, source path normalization) with 33/33 repros deny and 48/48 benign controls allow.
  - **P2 gate:** `bun run check` PASS (`2139 pass / 0 fail / 17528 expect()` across 140 files; build ok) at `c5df370`. Initial `bun run test:e2e` exposed one real seam: scenario1 posted `@parser hello` to an unregistered member, now refused by #1113; fixture seam `6d751a0` switched it to `@all hello` (assertions preserved; targeted scenario1 1 pass). After seam, `typecheck && lint` PASS and `bun run test:e2e` = `10 pass / 1 fail` (known `Tier 3D2 workflow_run background continuation` host/model flake, `Expected: "completed", Received: "failed"`); unmodified `main` @ `56322ee` in a detached worktree gave the same `10 pass / 1 fail` (`BASE_E2E_EXIT=1`). A transient `debug agents` registration timeout passed in isolation (`1 pass`).
- **Wave P3 (`122/122`, all clusters independently VERIFIED):**
  - `core-git` (`cce4d2f`, merge `7a60602`; `tests/unit/2026-12-27-r3-p3-core-git.test.ts`): #1250/#1252/#1253/#1254/#1255/#1256/#1257/#1258/#1259/#1261/#1262 — subdir clone root, sparse `/**`, symlink link-target hashing, foreign repo/worktree `.git` pointer verification, pathless recovery object containment, nested linked-worktree HEADs, graft deprecation hints, exclude whitespace, non-VCS branch copy, real-index share seeding.
  - `core-store` (`30cab0f` + #1118 follow-up `7712137`, merges `ce133e0` + `d24f2af`; `tests/unit/2026-12-27-r3-p3-core-store.test.ts`): #1114/#1115/#1116/#1117/#1118/#1120/#1121/#1122/#1123/#1144/#1150/#1161/#1175/#1272 — link-before-marker publish, project-wide addMember uniqueness, lock ownership assertions, workspace path cap, legacy raw-byte goal/topic read tolerance (write caps stay persisted-byte), own-key parsers, git deadline, required unarchived main channel, C1/UTF-8 depth caps, loss-free JSON, symlink alias containment, padded depth-key aliases, createRun own options.
  - `plugin-authz` (`19cd8f2`, merge `2b46d26`; `tests/unit/2026-12-27-r3-p3-plugin-authz.test.ts`): #1171/#1172/#1173/#1174/#1176/#1177 — header/doc accuracy, caller-supplied/stored padded session-ID trimming at host boundaries, thenable logger/editor handling with fail-closed rollback.
  - `plugin-workflow` (`e58c3b3` + #1151 follow-up `2779bcc`, merges `15ea8ae` + `bc71d81`; `tests/unit/2026-12-27-r3-p3-plugin-workflow.test.ts`): #1130/#1132/#1133/#1139/#1140/#1141/#1142/#1146/#1148/#1151/#1266/#1268 — nested remove coalescing/unload retirement, own trajectory options + min/max/last validation, fresh timeout report, closed spec fields/nested step cap, schema `$defs`/depth bounds, monitor mid-scan authority re-checks before any side effect, wait timer cleanup, quota/error key namespace.
  - `trace` (`ad43eb4`, merge `587873a`; `tests/unit/2026-12-27-r3-p3-trace.test.ts`): #1159/#1179/#1242/#1243/#1244/#1245 — explicit text-mode attribution skip, snapshot-only/pruned skipped logging, duplicate `--output-format` last-wins, fail-closed `# INCOMPLETE` hashed snapshots, self-bundle exclusion from workspace snapshots/fs-diff.
  - `sandbox-code` (`2f299ec`, merge `e01686f`; `tests/unit/2026-12-27-r3-p3-sandbox-code.test.ts`): #1155/#1206/#1211/#1214/#1215/#1216/#1217/#1223/#1226/#1227/#1269/#1278/#1279 — mktemp/O_NOFOLLOW dump temp paths, unique default dump names, AGY_VERSION/SHA256 build args + no-build override, exact routes, nested part validation, model-path mapping, workspace self-exclusion, semicolon query redaction, unlisted-model 404 without consuming responses, chunked request bodies, case-insensitive SSE, credential header stripping, in-flight request log persistence.
  - `plugin-tools` (`6d88806`, merge `0cb12a3`; `tests/unit/2026-12-27-r3-p3-plugin-tools.test.ts`): #1119/#1129/#1131/#1135/#1136/#1137/#1138/#1156/#1158/#1160/#1267/#1270 — channel filter normalization, bound-resume model/role semantics, workflow tracking on kill, shard-group/all addressing, model selector strings, standing-role-name validation, title preflight/rollback, channels cap, control escaping, board_read limit/seqs/since/status, preflight-free binding on corrupt board; #1267 verified already fixed by P2 #1128.
  - `cli` (`110d1b3`, merge `b5cbab2`; `tests/unit/2026-12-27-r3-p3-cli.test.ts`): #1124/#1152/#1154/#1183/#1184/#1185/#1186/#1187/#1188/#1190/#1203/#1240 — Unicode mention boundaries, own-property config/model helpers, probe timer clear, dual SemVer suffixes/leading-zero rejection, trailing-hyphen member status, tiers registry gate, truncated plugin detection, node probe + Bun compat, add-brief home channel, malformed `brief=#` tokens.
  - `sandbox-tests` (`ef88338`, merge `4e92344`; `tests/unit/2026-12-27-r3-p3-sandbox-tests.test.ts`): #1224/#1225/#1228/#1229/#1230/#1231/#1232/#1233 — fixture cleanup (#1224 zero new `.tw-*` leaks), root-safe failure fixtures, behavioral/mutation-proven pins for staging guard, `AGY_SANDBOX_TEAM_ID`, team-id validation, `--state-dir`, `TRACE_*` scrub, header-redaction allowlist.
  - `lint-ci` (`452e15c`, merge `ca61820`; `tests/unit/2026-12-27-r3-p3-lint-ci.test.ts`): #1191–#1201 — explicit-any/tuple/mapped-type rules, focused/skipped bracket/require/destructure detection, parenthesized noop catches, LOCAL-PATHS case-variant/drive/main+bin coverage, Bun-only package scripts verified with no Node on PATH, CODEOWNERS privileged patterns, peeled CodeQL commit pins, host-drift trust comment.
  - `docs-agents` (`60588c3` + #1238 flat-loader correction `0d00cd6`, merges `df8b6cc` + `5127afb`; `tests/unit/2026-12-27-r3-p3-docs-agents.test.ts`): #1134/#1180/#1181/#1182/#1189/#1209/#1210/#1212/#1213/#1235/#1236/#1237/#1238/#1239/#1241 — GT §1/§2/§3/§4.1/§6/§7/§8/§11 + TIER3 design sync, coordinator cancel-owner wording and optional board `channel` transcriptions, prompt total 6195/6200 words; #1238 corrected after independent verification proved flat `.agents/agents/<name>.md` loads alongside nested `<name>/agent.md`.
  - **P3 seams:** `7a60602` merged the CLI trailing-hyphen mention helper and core-git EOF helper set; `0cb12a3`/`4e92344`/`ca61820` merged cleanly; `0cb12a3` preserved trimmed session IDs in group-kill stop/payload/removal maps while retaining retiring-record tracking; #1118 superseded the older #752 stored-read leg (raw-byte legacy reads tolerated; write cap and raw-oversized rejection retained); `docs/TIER3_DESIGN.md` `timeoutMs` wording synced to #1141; #1241 historical NOTES line remains as dated history with this correction note. All cluster verifiers signed off (targeted suites and full `bun run check` passed per cluster; the docs verifier full run at `5127afb` recorded 2298 pass / 0 fail / 18909 expect() across 151 files).
- **Host hygiene (#1178, #1271 — coordinator, no repo source change):** pre-repair read-only audit reproduced 22 brain files (`0644`) with 49 GitHub-token-shaped matches (6 unique), 2 `settings.json.rea.backup*` `0644`, and 9 `0644` DB files (`conversation_summaries.db` + 8 `conversations/*.db`) with credential-shaped matches; `antigravity-cli`, `brain`, `conversations` were `0755`. Repaired dirs to `0700` and all brain/conversation/backup files to `0600` via mode-only `chmod` (no contents printed or edited). Post-repair audit: `0` world/group-readable credential-bearing brain files and `0` world/group-readable conversation DBs (22 files `0600`, all DBs `0600`, backups `0600`). Rotate any exposed values as usual — mode repair does not invalidate copied tokens; SECURITY.md documents the expanded scope.
- **Phase-5 sabotage spot-check** (source-only sabotage in disposable detached sibling worktree `../opencode-teamwork-v2-wt/2026-12-27-r3-sabotage` at `df8b6cc`, tests intact, removed with `git worktree remove --force` after restore; baseline targeted 33/33 pass):
  - **Leg 1 (`#1147` standing-role workflow spawn authz — guard disabled):** targeted `tests/unit/2026-12-27-r3-p2-plugin-authz.test.ts` → `21 pass / 1 fail` (`Expected: "failed", Received: "completed"` at `unbound non-coordinator caller cannot request standing-role agent types`); `bun run check` → `2297 pass / 1 fail` across 151 files (exit 1); restore → targeted `22 pass / 0 fail`.
  - **Leg 2 (`#1113` post-time member mention validation — call removed):** targeted `tests/unit/2026-12-27-r3-p2-core-store.test.ts` → `4 pass / 1 fail` (`Expected constructor: RunError, Received value: undefined` at `#1113 appendBoardMessage refuses unknown, killed and inactive member mentions before writing`); `bun run check` → `2297 pass / 1 fail` across 151 files (exit 1); restore → targeted `5 pass / 0 fail`.
  - **Leg 3 (`#1251` initialized-submodule ignored-WIP survey — recursion push removed):** targeted `tests/unit/2026-12-27-r3-p2-core-git.test.ts` → `5 pass / 1 fail` (`Expected: true, Received: false` at `#1251 ignored file inside an initialized submodule is dirty, not landed, and blocks non-force kill`); `bun run check` → `2297 pass / 1 fail` across 151 files (exit 1); restore → all 3 targeted files `33 pass / 0 fail`.
- **Residual observations (honest, outside verified issue scope):** shell guard fails closed on unknown/computed IFS causing some benign unquoted positional expansions to deny; redaction bare `key|auth|sig` patterns can over-redact benign keys; trace `redact_in_place`/`sanitize_path` fall back to original on internal tool failure (pre-existing helper path); plugin-tools padded legacy IDs in swarm_model/status; lint #1193 unparenthesized `as const +` edge; #1187 partial valid truncation; existing older stub `git`/root fixtures outside r3 scope. None blocked the verified findings.
- **PR #1283 review follow-up (CodeQL/Sonar/CodeRabbit):** fixed all 13 CodeQL alerts (TOCTOU-safe open+fstat copy/compare with mode preservation, full regex escaping, shell-free/script-file test harnesses, removed dead assignments/unused vars); extracted shared shard resolution to bring Sonar new-code duplication under 3%; addressed 25 CodeRabbit threads (quoted Bearer credential redaction, escaped checksum filenames, collision-safe redacted workspace paths, append-only preserving proxy log with last-line update fast path, anchored dump exclusions, semicolon credential-suffix redaction, lint bracket/grouping edge cases, CLI exact identity precedence, non-Git workspace landing, prefix mentions/backtick placeholder quoting, post-publication error flag, orphan adoption vs deletion safety split, retained-deadline rechecks before create/prompt, atomic first-touch binding+append under project lock, bounded printf formatting, duplicate case-insensitive selector ambiguity, env-passed Bun wrapper). Added regression coverage `tests/unit/2026-12-28-pr1283-review.test.ts` plus focused tests in trace/lint/plugin suites. CI `check`, CodeQL, SonarCloud, OpenCodeReview and hygiene checks green on `23fc4b7`; final post-review gate rerun recorded in PR #1283.

## Cycle 2026-12-28 Remediation Summary (Audit Epic #1285 / Remediation Epic #1324)

Remediated all **21/21** Wave-2 verified findings on branch `remediation/2026-12-28` (base `main` @ `5e5a7fc`, package `v1.2.0`): **P0 0/0 (vacuous)**, **P1 0/0 (vacuous)**, **P2 2/2**, **P3 19/19**; **0 `needs-human` escalations**. REFUTED #1301/#1302 stayed out of scope. Squads worked in parallel sibling worktrees (max 4 concurrent, one squad per monolith file) with Red→Green→independent-Verify discipline; P2 merged and gated before P3 started.

- **Wave P2 (`2/2`):** `p2-agents` (`e71c60c`, merge `4ecb32a`; `tests/unit/2026-12-28-p2-agents.test.ts`): #1308 — all five prompts now state omitted `sinceSeq` = most-recent-`limit` (default 20), given = oldest-`limit`-after-cursor, mirroring the plugin schema description; five-file prompt total unchanged at 6198/6200 words. `p2-trace` (`49c5fccc`, merge `24b7960`; `tests/unit/2026-12-28-p2-trace.test.ts`): #1322 — presigned-URL/header `signature` (+ `x-amz-signature`/`x-goog-signature`/`x-amz-credential`) and singular `credential` redaction across all synced `trace-agy.sh` pattern lists plus `contrib/agy-sandbox/redaction.py`; controls (`AFTER_MARKER=keep-me`, `signature_policy=strict`) survive. **P2 gate:** `bun run check` `1913 pass / 0 fail`.
- **Wave P3 batch-1 (`16/19`):** `p3-plugin` (`7d0eed9`, merge `d92a3b8`; `tests/unit/2026-12-28-p3-plugin.test.ts`): #1315 `contentSchema` fails loudly; #1314 hook handlers inert post-cleanup; #1313 throwing `then`/`dispose` getters fail closed via `safeGetStrict` (6 sites); #1311 async `editor.add` cross-fire rollback ownership. Seam `096f5a3`: pre-existing #218 test (`tests/unit/plugin.test.ts`) now invokes the surviving hook pre-cleanup (its post-cleanup deny expectation is exactly what #1314 removes). `p3-core` (`7c694c5`, merge `0e44485`; `tests/unit/2026-12-28-p3-core.test.ts`): #1316 future-mtime tombstone reclaim, #1317 oversized-lock bounded-identity reclaim, #1321 unparseable/future `updatedAt` ⇒ hung, #1318 sparse backslash escapes, #1319 `refs/remotes/*` sole-copy enumeration, #1320 bounded reflog sole-copy veto (share + branch). `p3-cli` (`d7d0942`, merge `e447b98`; `tests/unit/2026-12-28-p3-cli.test.ts`): #1310 exact-token brief keying survives prefix-member posts; #1312 probe temp-leak surfaced as doctor WARN with leaked path (doctor still exits 0). `p3-lint-build` (`852f449`, merge `2eafb45`; `tests/unit/2026-12-28-p3-lintbuild.test.ts`): #1303 `dist/core/index.js` node:-only normalization, #1304 CI preinstall functional fake-bun probe, #1305 lint noop-catch parity (unary/array/comma/dead-decl), #1306 CODEOWNERS `/.github/skills`.
- **Wave P3 batch-2 (`3/19`):** `p3-trace-test` (`b487ac6`, merge `1c8bac3`): #1307 duplicate/empty `--effort` pinned in `tests/unit/trace-lock.test.ts` (sabotage-proven, see below). Depth-0 seams: #1323 (`fc8412e`) `SECURITY.md` subprocess anchors refreshed to core `585/878/968` + CLI `694/745/863` (all verified on the spawn calls); GT line citations refreshed post-merge (core `3698-3702→3712-3716`, `3762-3763→3776-3777`, `5863-5906→5928-5971`, `6316-6324→6381-6387`, `8750-8769→8862-8878`; plugin `8144→8161`; cli `1911-1982→2002-2051`). #1309 `HANDOFF.md` corrected in place (gitignored/local-only, #924/#930 precedent; not in PR diff): dump.sh follow-up marked shipped, chainsaw successor test files cited.
- **P3 gate:** `bun run check` `1964 pass / 0 fail` (exit 0). `npm pack --dry-run --json`: pure JSON, exact 21 files.
- **`Tier 3D2` + `debug agents` E2E adjudication:** final quiet `bun run test:e2e` = `10 pass / 1 fail`; sole failure `Tier 3D2 workflow: workflow_run background continuation (R1 probe)` (`Expected: "completed", Received: "failed"`). Unmodified base `main` @ `5e5a7fc` in a disposable detached worktree reproduced the identical `10 pass / 1 fail` (`BASE_E2E_EXIT=1`) — known host/model JSON-compliance flake, not weakened or skipped. The `debug agents` leg failed twice under full-suite host load on the remediation branch but passed standalone (`1 pass`) and in the final full run.
- **Phase-5 sabotage spot-check** (source-only reverts in disposable detached sibling worktree `../opencode-teamwork-v2-wt/2026-12-28-sabotage` at `1c8bac3`, regression tests intact, removed after restore; all legs green on restore):
  - **Leg A (#1322 trace redaction — `trace-agy.sh` + `redaction.py` reverted to `5e5a7fc`):** `2026-12-28-p2-trace.test.ts` → `0 pass / 2 fail` (exit 1); restore → green.
  - **Leg B (#1311/#1313/#1314/#1315 plugin — `src/plugin/index.ts` reverted to `24b7960`):** `2026-12-28-p3-plugin.test.ts` → `2 pass / 11 fail` (exit 1); restore → `13 pass / 0 fail`.
  - **Leg C (#1316–#1321 core — `src/core/index.ts` reverted to `24b7960`):** `2026-12-28-p3-core.test.ts` → `7 pass / 14 fail` (exit 1, incl. two real 10s lock deadlines); restore → `21 pass / 0 fail`.
- **Final verification & hygiene:** full gate rerun green (see PR); `git worktree list` shows only the main checkout; no `agy-sandbox` containers left running by remediation (fake-harness tests only, no live `agy`); only `.audit-traces/bin/trace-agy.sh` tracked under `.audit-traces/`; no quarantine remains. Docs synced: `SECURITY.md` anchors, GT citations above, `CHANGELOG.md` Unreleased, this section. `subagent_depth: 2` + `experimental.todo: true` confirmed in `~/.config/opencode/opencode.json`.

## Release 1.3.0 (2026-12-28)

Cut from `main` at `4111596` (PR #1325 merge) on branch `release/1.3.0`:
`package.json` + core `VERSION` → `1.3.0` (description synced),
`CHANGELOG.md` `[Unreleased]` → `[1.3.0] - 2026-12-28` covering the
gateway sandbox (`contrib/agy-sandbox/`, PRs #888/#1283-era) and the
2026-12-27 (PR #940 / Epic #939), 2026-12-27-r2 (Epic #1093 / Audit #941),
2026-12-27-r3 + re (Epic #1282 / Audit Epics #1095 + #1273, PR #1283),
and 2026-12-28 (PR #1325 / Epic #1324) remediation cycles plus the
chainsaw test audit (#1284) and CI timing hardening. README
current-release/header + history refreshed (incl. repair of a stray
`##` fragment in the history paragraph); `SECURITY.md` heading/
provenance labels synced to `1.3.0`. Release-pin guards updated in
`tests/unit/packaging.test.ts` (5 CLI `--version` sites). GitHub
release only (no npm publish), matching `v1.1.0`/`v1.2.0`; PR #1325
review follow-ups (`40a17ab`) and the CI-identity test fix (`9a7c968`)
are included. Verification at this tag is recorded in the PR.

## Release 1.3.1 (2026-12-28)

Cut from `main` at `ce1897d` (PR #1326 merge) on branch `release/1.3.1`:
`package.json` + core `VERSION` → `1.3.1` (description synced) and
`publishConfig.access: "public"` added; `.github/workflows/publish.yml`
restored for the greenfield Bun tree — tag-triggered (`v*`), npm Trusted
Publishing via GitHub Actions OIDC (no token; automatic provenance),
`id-token: write` isolated to the publish job, verify job checks a clean
worktree + runs `scripts/check-release.mjs` + `bun run check`, builds the
tarball from a clean worktree, and the publish job verifies sha256,
tarball identity/file set and tag provenance inline before
`npm publish <tarball> --registry=https://registry.npmjs.org --tag
latest|next --access public` (prerelease versions publish under `next`).
`scripts/check-release.mjs` guards version semver (including no leading
zeros in numeric identifiers), repository URL, `publishConfig` (only
`access: public`), dated CHANGELOG entry and tag/version match. `CHANGELOG.md`, README current-release
header/history, `SECURITY.md` heading/provenance wording and
`tests/unit/packaging.test.ts` version pins synced. npm-side trusted
publisher confirmation and the tag push are the remaining release steps;
verification is recorded in the PR.

## SonarCloud remediation (2026-12-28)

Remediated all 647 open SonarCloud issues on
`Heretek-AI_opencode-teamwork-v2` (639 code smells + 8 vulnerabilities) and
made the main Quality Gate green:

- **Security / gate (#1329, #1331):** `contrib/agy-sandbox` path confinement
  for scenario/log paths and upstream request paths (`sandbox_paths.resolve_within`,
  `sanitize_upstream_path`), JSON response escaping + `nosniff`, removal of
  reflected request path/model text from 404 bodies, checksum-pinned `ADD`
  replacing `curl`, and Python/Docker smell cleanups. Two loopback-only
  clear-text HTTP server findings (`python:S5332`) were marked false-positive
  with written rationale (local sandbox harness bound to `127.0.0.1`; gateway
  URL contract is HTTP).
- **Shell / hooks (#1332):** `contrib/agy-sandbox/{dump,run,entrypoint}.sh`
  converted to bash `[[ ]]`, default `case` branches, locals for positionals,
  and merged nested `if`. The 21 findings in fleet-synced `.claude/hooks/*.sh`
  were reported upstream as `Heretek-AI/.github#93` and accepted in
  SonarCloud pending sync (not edited locally).
- **Mechanical TS/JS smells (#1330):** 296 findings resolved across
  `src/{plugin,core,cli}/index.ts`, `scripts/lint.mjs`, and
  `scripts/build.mjs`.
- **Cognitive complexity S3776 (#1333/#1334, #1335, #1336/#1337, #1338,
  #1339):** all 223 TypeScript/JavaScript + 5 Python complexity findings
  eliminated via in-file helper extraction (packaging contract preserved);
  helper follow-up findings fixed in #1334/#1337 and the plugin refactor
  follow-up; remaining 4 S7747 iterable-spread findings cleared in the
  closeout PR.
- **Final state:** 0 open SonarCloud issues on `main`, Quality Gate PASS,
  `bun run check` (1976 pass / 0 fail) + CI + SonarCloud PR checks green.

## Release 1.3.2 (2026-12-28)

Cut from `main` at `598001c` (PR #1340 merge) on branch `release/1.3.2`:
`package.json` + core `VERSION` → `1.3.2` (description synced),
`CHANGELOG.md` adds the SonarCloud remediation summary, README
current-release/history updated, `SECURITY.md` heading synced, and
`tests/unit/packaging.test.ts` version pins → `1.3.2`. Behavior and
packaged file set are unchanged from `v1.3.1` apart from the remediation
already on main. `node scripts/check-release.mjs --tag v1.3.2` and
`bun run check` pass. Pushing tag `v1.3.2` on the release merge commit
triggers `.github/workflows/publish.yml` (npm Trusted Publishing OIDC) to
publish `@heretek-ai/opencode-teamwork-v2@1.3.2` with `--tag latest`.

## opencode-sandbox + plugin agent registration (2026-12-28)

- **Agent registration regression (`team/sentinel` install gap):** current greenfield releases ship five agents (`coordinator`, `worker`, `narrator`, `monitor`, `verifier`) and no `/teamwork` slash-command; a stale OpenCode plugin cache of the legacy `v1.0.5` package still registers `/teamwork -> team/sentinel` and its postinstall-installed agent tree is absent. For current `main`, `plugin.setup(ctx)` now calls the host `ctx.agent.transform` editor (feature-detected, existing agent ids skipped) and registers the five embedded `agents/*.md` definitions (generated by `scripts/sync-agent-prompts.ts`, guard-tested with `--check`) using `editor.update(id, ...)` that preserves default host permission rules and appends the frontmatter allowlist. Live host check (`opencode v2.6.7`, plugin copied alone with **no** `.opencode/agents/` directory): `opencode debug agents --standalone` lists all five with byte-identical fields (`id/name/description/mode/system/permissions`) to a config-loaded agent install and logs `[teamwork] registered 19 tools` plus both hooks; a runtime unit test (`tests/unit/plugin-embedded-agents.test.ts`) covers registration, skip-existing, sync drift and degraded-failure isolation. This closes the "installing our plugin doesn't install the agents" gap without writing files during setup.
- **Sandbox suite (`contrib/opencode-sandbox/`):** mirrors `contrib/agy-sandbox/` with pinned OpenCode **v2.6.7** tarball (`sha256 528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217`) and Bun **1.4.4** zip (`sha256 bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c`) verified by Docker `ADD --checksum`; `compose.yaml` mock service uses `network_mode: none`, magpie profile uses `network_mode: host`, repo is mounted read-only at `/repo`, and `OPENCODE_SANDBOX_MAGPIE_KEY` is never declared in compose (runtime `-e NAME` forwarding + entrypoint fd-3 re-exec + `--upstream-key-stdin`). `redaction.py`/`sandbox_paths.py` are byte-identical copies of the agy-sandbox modules (tested). Tier 0 boot checks (plugin load/19 tools/2 hooks/5 agents, plugin-only agent registration, staged CLI `doctor`) and Tier 1 deterministic scenario matrix (all 19 `teamwork_*` tools, swarm lifecycle, share workspace, controls, denials, workflow, CLI lifecycle/doctor) run offline against the route-aware `mock_openai_gateway.py` (per-route cursors, `{{placeholder}}` resolution from tool results/prompt metadata, SSE tool_calls, redaction). Tier 2 uses `openai_alias_proxy.py` (JSON body `model` rewrite) for live scenarios plus a containerized `tests/e2e/runtime.test.ts` mirror bridge.
- **M1 live spike (Docker, offline mock, `--backend mock --tier 0,1 --no-build`):** verified the v2 OpenCode `opencode.json` schema `providers.sandbox.package = "@opencode/ai/providers/openai-compatible"` + `settings.baseURL = http://127.0.0.1:8787/v1` + explicit `models.mock-swarm` (no npm install, `network_mode: none`). Wire payload observed in per-scenario `model-requests.jsonl` (bundle `.audit-traces/devcheck/20261229T000257Z-798e53`): `POST /v1/chat/completions`, headers `Authorization: Bearer [REDACTED]`, `User-Agent: opencode/latest/2.6.7/cli`, `Content-Type: application/json`; body keys `model`, `messages`, `stream: true`, `stream_options: {include_usage: true}`, `max_completion_tokens`, `tools` (32 total: 19 `teamwork_*` effective ids + 13 builtins); system message carries the full agent prompt (coordinator body 31,331 chars in scenario run) and user message the prompt; `/v1/models` and `/healthz` available. OpenCode consumes OpenAI SSE as `data: {...chat.completion.chunk...}\n\n` + final `data: [DONE]\n\n` (role/content chunk, optional tool_calls delta chunk with `index/id/type/function{name,arguments}`, finish_reason chunk with `usage {prompt_tokens, completion_tokens, total_tokens}`); `opencode run --standalone --auto --agent <agent> --format json --title <id>` suppresses the title-generation model call and emits JSONL `step_start`/`tool_use`/`step_finish` (with `part.tokens.input/output`) events used by `suite_runner.py`. Offline suite result: `scenarios=12 pass=12 degraded=0 fail=0 skipped=0`, report `report.md` green, per-scenario bundles + `MANIFEST.sha256` emitted; `bun test tests/unit/opencode-sandbox.test.ts` covers mock routes/cursors/SSE/redaction, proxy rewrite/stream/key stdin isolation/502, bundle/scorecard/runner helpers, compose/Dockerfile/run.sh/entrypoint/dump contracts and Tier 1 scenario coverage.
- **Final offline validation (2026-12-29):** `./contrib/opencode-sandbox/run.sh --tier 0,1 --team-id validation` (default build + offline `network_mode: none`) exited 0 with `scenarios=12 pass=12 degraded=0 fail=0 skipped=0` (Tier 0 3/3, Tier 1 9/9); bundle `.audit-traces/validation/20261229T001053Z-ccb4aa` `MANIFEST.sha256` verified 139/139 files OK (`sha256sum -c`). Live Tier 2 sanity: `--backend magpie --tier 2 --no-build -- --scenario t2-core-tools` passed (bundle `.audit-traces/livecheck/20261229T000850Z-d2adcb`) through the host Magpie group `group/opencode-teamwork` (created on the host, not in git); follow-up live scenarios hit Magpie's 429 free-usage limit across the group's free model members, so the remaining live evals and the `runtime.test.ts` bridge were not live-verified in this environment (harness code and scenario schema are unit-tested; honest unverified note).
- **PR #1342 CI/review remediation:** fixed the CodeQL unused import, all 21 CodeRabbit review findings (inline agent definitions into `src/plugin/index.ts` to keep the 21-file pack, fullmatch identifier validators, process-group timeout kill, seq-boundary log slicing, per-tool success/workspace-removal assertions, scenario-filter validation, runtime-bridge nonzero FAIL, CLI last-command stdout assertion, CRLF markdown normalization, Python 3.9-compatible file writes, `platform: linux/amd64`, sticky `1777` image-local runtime dirs `/sandbox/{run,bin,template}`, proxy error-text redaction), and reduced SonarCloud from 57 open issues to **0** (Quality Gate OK; new-code duplication 0.5% after excluding the two byte-identical vendored agy-sandbox modules from CPD). Six Sonar findings were triaged false-positive with rationale: `S6350`/`S8705` on `run_command()` (argv-list `Popen(shell=False)`, trusted local scenario catalog, opencode prompt after `--`), `S5131` on the JSON-only mock response writer (escaped JSON + `application/json` + `nosniff`), `S5332` on the two 127.0.0.1-only sandbox HTTP servers (same loopback precedent as agy-sandbox), and `S2612` on the intentional `chmod 1777 /sandbox/{run,bin,template}` (container-local staging dirs with host UID mapping, single-UID container; bind mounts keep host ownership).
- **PR #1342 second CodeRabbit review remediation:** fixed all six follow-up findings — request-log seq counters resume from the existing JSONL maximum on both mock gateway and alias proxy (`request_log.py`), alias proxy writes a `phase:"pending"` record before waiting on upstream and appends `phase:"completed"` after, timeout `communicate()` replaces partial buffers instead of duplicating output, `ordered_tools` advances a cursor so repeated occurrences (`a,b,a`) match in order, `--scenario` filters validate before execution and apply to built-in Tier 0 ids (e.g. `--tier 0 --scenario t0-plugin-load` runs only that check), and deferred `agent.transform` callbacks flush degraded warnings in a cleanup-guarded `finally`. Regression tests added for each. The unverified permission-ordering note was settled live on pinned OpenCode v2.6.7: plugin-only vs Markdown-loaded agents behave identically and rules evaluate **last-match** (worker `subagent` / narrator `shell` unavailable and denied, worker `.env` read asks and is auto-rejected in non-interactive runs, ordinary worker read succeeds), so appending shipped deny/ask rules after inherited defaults is correct.
- **Agent-install wording caveat:** the host's existing `~/.cache/opencode/npm/@heretek-ai/opencode-teamwork-v2@latest` cache still holds legacy `v1.0.5` whose `/teamwork` slash-command switches to `team/sentinel`; that agent is not part of current `main` (five agents only) and will disappear for the user once the OpenCode plugin cache refreshes to a release containing this change (or the stale cache is removed and the plugin re-fetched). Current source plugin-only verification (`opencode debug agents --standalone` with no `.opencode/agents`) passes.

## 2026-12-28 Spike (#1345/#1347/#1349)

Live OpenCode v2.6.7 probe (host `opencode v2.6.7`, Bun 1.4.4, throwaway `.scratch/spike-1345-1347-1349/` project plugin + local mock OpenAI-compatible provider + local stdio MCP server; removed after logging).

Commands (repo-relative; HOME/XDG pointed at throwaway dirs so host config/data were untouched):

```sh
SPIKE_OUT=$PWD/../probe-out.json opencode debug agents --standalone --log-level debug --print-logs
SPIKE_OUT=$PWD/../probe-create-out.json SPIKE_PROBE_CREATE=1 opencode debug agents --standalone --log-level debug --print-logs
SPIKE_OUT=$PWD/../mcp/probe3-events.json opencode run --standalone --auto --format json --model sandbox/spike-model "Use the MCP echo tool."
```

Verbatim probe JSON (summarized with jq: keys only for the large model roster; full probe asserts no quota key matches):

```json
{
  "ctxKeys": [
    "app", "location", "options", "agent", "aisdk", "command", "credential",
    "event", "experimental", "generate", "model", "provider", "integration",
    "mcp", "permission", "plugin", "reference", "rpc", "skill", "storage",
    "tool", "vcs", "websearch", "worktree", "session", "shell"
  ],
  "sessionKeys": [
    "hook", "list", "create", "get", "remove", "switchAgent", "switchModel",
    "prompt", "generate", "command", "compact", "synthetic", "interrupt",
    "update", "move", "wait", "context", "form", "instructions"
  ],
  "modelKeys": ["list", "default", "transform", "reload"],
  "providerKeys": ["list", "get", "transform", "reload"],
  "modelListTopKeys": ["location", "data"],
  "modelItemKeys": ["capabilities", "compatibility", "cost", "enabled", "family", "id", "limit", "modelID", "name", "package", "providerID", "settings", "status", "time", "type", "variants"],
  "modelLimit": {"context": 200000, "output": 32000},
  "modelQuotaKeyMatches": [],
  "providerListTopKeys": ["location", "data"],
  "providerItemKeys": ["activation", "id", "integrationID", "name", "package", "settings"],
  "providerQuotaKeyMatches": [],
  "providerGet": null,
  "providerGetError": "SchemaError(Expected object)",
  "createAttempts": {
    "base": {"ok": true, "resultKeys": ["cost", "id", "location", "projectID", "subpath", "time", "title", "tokens"], "parentID": null, "error": null},
    "forkFrom": {"ok": true, "resultKeys": ["cost", "id", "location", "projectID", "subpath", "time", "title", "tokens"], "parentID": null, "error": null},
    "parentSessionID": {"ok": true, "resultKeys": ["cost", "id", "location", "projectID", "subpath", "time", "title", "tokens"], "parentID": null, "error": null},
    "parentID": {"ok": true, "resultKeys": ["cost", "id", "location", "parentID", "projectID", "subpath", "time", "title", "tokens"], "parentID": "ses_d406f5468ffeIn3UXzwVr7Yr2n", "error": null},
    "isolation-plugins-mcp": {"ok": true, "resultKeys": ["cost", "id", "location", "projectID", "subpath", "time", "title", "tokens"], "parentID": null, "error": null}
  },
  "permissionEvents": [
    {
      "sessionID": "ses_d406b6c1fffeOqg7nP3s6CPSIp",
      "agent": "build",
      "action": "spike_echo",
      "resources": ["*"],
      "metadata": {"input": {"text": "probe"}},
      "source": {"type": "tool", "messageID": "msg_2bf9495e8001sP0V4iAevkubyc", "id": "call_2"},
      "effect": "allow"
    }
  ]
}
```

Discoveries:

- `ctx.session` has exactly the 19 keys above; no `fork`. `session.create({forkFrom})` and `session.create({parentSessionID})` returned ordinary sessions with no parent/fork field (accepted keys silently ignored). `session.create({parentID})` returned a session carrying `parentID: <source>` — a parent link, not a context-copy fork; not used as a native fork. `session.create({plugins: [], mcp: false, tools: []})` returned an ordinary session with none of those keys echoed and no observable isolation contract; v2.6.7 offers no native plugin/MCP stripping at session creation.
- `model.list()` items carry `limit: {context, output}` (model capability limits, NOT quota) and `cost`; zero `quota`/`reset`/`rate`/`credit`/`balance` keys anywhere. `provider.list()` items are `{id,integrationID,name,activation,package,settings}` with zero quota keys. `provider.get("opencode")` threw `SchemaError(Expected object)` (likely expects an object argument), no quota surface observed.
- MCP tools are Code Mode tools: they are NOT top-level model tools; the model calls `execute` and inside it `tools.<server>.<tool>(args)` (server `spike`, tool `echo` → MCP result `MCP_ECHO_OK`). The MCP call fired `permission.evaluate` with `action: "spike_echo"` (`<server>_<tool>`), `resources: ["*"]`, `metadata.input`, `source.type: "tool"`, `effect: "allow"` — there is no `mcp` marker in the event, so a name-prefix `mcp*` rule only catches MCP servers whose server name begins with `mcp`.
- `ctx` itself exposes 26 keys on v2.6.7 (including `mcp`, `integration`, `event`, `credential`, `shell`, `storage`, `websearch`, `worktree`).

## 2026-12-28 Implementation (#1343–#1349)

- **M1 spike:** OpenCode v2.6.7 live probe results recorded above and in
  `docs/GROUND_TRUTH.md` §9: `ctx.session` has 19 keys and no `fork`;
  `session.create({forkFrom})`/`{parentSessionID}` were silently ignored,
  `{parentID}` is a parent link (not a context fork), and
  `{plugins:[], mcp:false, tools:[]}` returned an ordinary session with no
  observable isolation contract; `model.list()`/`provider.list()` expose no
  quota/reset fields (model `limit` is context/output capability only); MCP
  tools run through Code Mode `execute` and fire `permission.evaluate` with
  `action: "<server>_<tool>"` (probe server `spike`, tool `echo` →
  `spike_echo`).
- **M2 (#1343):** CLI doctor adds PATH (`opencode-teamwork`), shipped-agent
  catalog (`opencode debug agents --standalone`, 5s bound), and stale
  `~/.config/opencode/teamwork.json` warnings; plugin `teamwork_ping` returns
  `cliPath` metadata (`resolveBundledCliPath()` + PATH fallback, else
  `not-on-path`); coordinator prompt prefers in-session tools with
  `command -v opencode-teamwork` / `bunx @heretek-ai/opencode-teamwork-v2`
  fallback for `land`/`tiers`.
- **M3–M4 (#1344):** core control queue (`<runDir>/control/`,
  `plugin.lock` heartbeat, atomic `requests/`/`responses/` JSON, O_NOFOLLOW
  and containment, 65,536-byte payload cap, `claimControlRequest` rename-aside
  claim); per-run plugin poller (250ms, unref'ed, 5s heartbeat, dispose clears
  timers/heartbeat) dispatches `kill`/`add`/`post`/`wake`/`workflow` to the
  real registered tool handlers; CLI `kill`/`add`/`post`/`wake` use the queue
  with `--offline` and preserve cooperative fallback (exit 4 kill/add); CLI
  `workflow` verb requires a live heartbeat (exit 1 otherwise). Plugin
  pollers/heartbeats start lazily when a run is created or a tool touches its
  runId (no eager sweep of historical project runs); tests cover live dispatch
  and no-plugin fallback.
- **M5 (#1348):** `MemberRecord`/`AddMemberInput`/`UpdateMemberPatch` add
  `autoResume`, `autoResumeCount`, `maxAutoResumes` (1..20), `lastAutoResumeAt`;
  `swarm_add` accepts `autoResume`/`maxAutoResumes`; `board_post` accepts
  `resumeStopped`, allows stopped-mention writes for auto-resume via an
  internal `allowInactiveMentions` hook on `BoardMessageInput` (core default
  still refuses inactive mentions), and resumes direct `@name` stopped bound
  workers with `[auto-resume] Direct board mention #<seq> from <from>: <text>`
  under max-3/default + 5000ms cooldown; `@all`, broadcasts and killed
  members never resume.
- **M6 (#1346):** doctor warns on global/project `mode`/`sandbox` keys
  (`teamwork.` nested included) with the exact guidance; CLI rejects
  `--mode`/`--sandbox` exit 2; plugin `run_create`/`swarm_add` keep
  `additionalProperties: false` with the explicit hint.
- **M7 (#1345/#1347):** `tryNativeSessionFork` feature-detects
  `ctx.session.fork`, reports per-member/top-level `forkMode` (`native` vs
  `context-injection`); `extractHostQuota` reads direct/nested quota fields
  from model/provider records and `swarm_models` renders real values when
  present, preserving the exact degraded fallback absent on v2.6.7.
- **M8 (#1349):** core `RunRecord.isolateWorkers` / `MemberRecord.isolated`;
  plugin `run_create.isolateWorkers` / `swarm_add.isolated`;
  `permission.evaluate` denies `mcp*` actions plus `<server>_<tool>` actions
  for configured MCP servers (config / `OPENCODE_CONFIG_CONTENT`) for isolated
  bound workers while preserving read/write/shell and non-MCP tools; doctor
  INFO trust-boundary line for external MCP/plugins; SECURITY/README document
  the v2.6.7 no-session-create-strip boundary and sandbox profile boundaries
  (`network_mode: none` mock vs `network_mode: host` magpie; `/repo` read-only,
  `/workspace` writable).
- **M9:** docs synced (README, CHANGELOG `[Unreleased]`, GROUND_TRUTH §11,
  SECURITY); package file whitelist remains the exact 21 files and the tool
  surface remains 19 tools.
- **PR #1350 review remediation:** control timeout now atomically withdraws
  unclaimed requests before cooperative fallback (owned/claimed requests report
  outcome unknown without duplicate execution) and control temp writes use
  unique per-writer temp paths; plugin control pollers start lazily per touched
  run (no eager project-run sweep); doctor catalog-null reports unverified
  (not five missing agents) and `doctor` is exempt from the global
  `--mode`/`--sandbox` scan; `board_post` restores the opt-in stopped-mention
  gate; bound-resume forkMode reports only an applied mode; auto-resume
  serializes reservation/rollback per member and re-reads eligibility before
  persisting state; MCP isolation matches configured server names against the
  recorded `spike_echo` action shape; CodeQL/Sonar findings in the touched
  control/doctor/plugin/member helpers were resolved.

## Release 1.4.0 (2026-12-28)

Cut from `main` at `0ef457f` (PR #1350 merge) on branch `release/1.4.0`:
`package.json` + core `VERSION` → `1.4.0` (description synced),
`CHANGELOG.md` promotes `[Unreleased]` to `[1.4.0]`, README
current-release/history updated, `SECURITY.md` heading synced, and
`tests/unit/packaging.test.ts` version pins → `1.4.0`. Includes the #1343–#1349
feature set (PR #1350) plus `contrib/opencode-sandbox/` and embedded plugin
agent registration (PR #1342) already on main.
`node scripts/check-release.mjs --tag v1.4.0` and `bun run check` pass.
Pushing tag `v1.4.0` on the release merge commit triggers
`.github/workflows/publish.yml` (npm Trusted Publishing OIDC) to publish
`@heretek-ai/opencode-teamwork-v2@1.4.0` with `--tag latest`.

## `/teamwork` port implementation (2026-12-29, cycle `2026-12-29-teamwork-port`)

Implemented the Wave-2 verified `/teamwork` Sentinel pipeline (#1353/#1376 and
all verified children) on branch `feat/teamwork-slash-command` from `main`
`537511f` (v1.4.0 baseline; package bumped to `1.5.0`).

- **Core:** added validated XDG run-store artifacts under `<runDir>/teamwork/`
  (`request.json`, `ORIGINAL_REQUEST.md`, `REQUEST.md`, `prompt_draft.md`,
  `project-plan.json`, `PROJECT_PLAN.md`, `PEERS.md`, `progress.json`,
  `progress.md`, `PROGRESS.md`, `BRIEFING.md`, `GATE_RESULT.md`,
  `DEAD_ENDS.md`, `handoff.md`, `sessions.json`) plus per-agent
  `<runDir>/scratch/<agentId>/`; lstat/O_NOFOLLOW containment and symlink
  refusal tested in `tests/unit/teamwork-core.test.ts`. Added request
  immutability after approval, disjoint file-ownership validation, phase
  state-machine invariants, 32-iteration cap, oscillation dead-ends, integrity
  veto rollback flag, rotation generation counter/handoff, final-audit PASS
  completion guard, route table (6 current + 2 explicit legacy), integrity
  mode mapping (development/demo/benchmark) and session registry.
- **Plugin:** `/teamwork` TUI command via `ctx.command.transform` with
  degraded fallback; headless `teamwork_start` tool; 7 new tools (26 total);
  Phase 1 interview/approval/skip flow; flat `ctx.session.create` depth budget
  3; clean-context generation rotation; route-correct gate verdicts and
  completion guard; sessionID-keyed `permission.evaluate` worker edit
  confinement and read-only role edit/shell denial; 15 new agents (20 total)
  embedded via `scripts/sync-agent-prompts.ts`.
- **Tests:** `tests/unit/teamwork-core.test.ts`,
  `tests/unit/teamwork-interview.test.ts`,
  `tests/unit/teamwork-orchestration.test.ts`,
  `tests/unit/teamwork-gates.test.ts` added; existing hardcoded 19-tool /
  5-agent / 21-pack-file contracts updated deliberately to 26 tools / 20
  agents / 36 packed files; Tier-1 sandbox scenario
  `contrib/opencode-sandbox/scenarios/t1-teamwork-pipeline.json` added.
- **Honest limits:** H08 route-correct gates (no `teamwork_success_auditor`
  TypeName; Victory Auditor on non-General routes, Gate1+Gate2 on General);
  H10 no Iterative/Distributed route; H12 TUI chrome/keybindings
  `/detach`/`Alt+J`/`Ctrl+K`/`/agents`/`/artifact`/`/resume` are HOST-BLOCKED;
  H13 headless `opencode run` slash expansion unavailable (use
  `teamwork_start`); H04 integrity modes are prompt/gate conventions;
  H11 project directory is `~/teamwork_projects/<name>` convention, not a
  sandbox/worktree; worker shell escape limits documented; H15
  `permission.evaluate` action is `edit` for write+edit and ownership is keyed
  by sessionID because event `agent` stays host `build`.
- **Verification:** `bun scripts/sync-agent-prompts.ts --check`, `bun run check`,
  `npm pack --dry-run --json`, `bun scripts/check-release.mjs`, plus Phase 6
  independent verification and 6-regression sabotage spot-check recorded in
  the closeout PR.

## Audit remediation cycle `2026-12-29-r1` (Audit Epic #1385, Remediation Epic #1428)

Branch `feat/remediate-2026-12-29-r1` from `main` `d74998f`; code/test/docs
commit `4b67de3`. Baseline was `bun run check` 2099 pass / 0 fail (36 files).
All 24 Wave-2 verified findings were remediated with fail-closed code or
explicitly labelled repo-native deviations; #1404 was refuted (Wave Q
quarantine=0) and required no code change. Untracked external `REPORT.md` was
amended in place (#1425) and deliberately not staged; `teamwork.docx` (also
untracked baseline) was not available after an external repo-directory wipe
during the cycle and is not part of git.

- **P1:** #1392 worker/implementer/test_writer shell-mutation classifier
  hardening; #1393 canonical realpath/lstat ownedPaths confinement with
  exact-owned symlink, directory, alias and dangling symlink denial plus
  missing-owned-tail allow control; #1406 cache-inclusive `total_tokens`/
  `max_tokens` accounting with real `cache_read_tokens`; #1423 route-aligned
  gate waves plus distinct `teamwork-optimizer-victory-auditor` and
  `teamwork-document-victory-auditor` agents and completion rules.
- **P2:** #1394 HMAC-SHA256 control-queue requests keyed by live heartbeat
  token; #1395 cross-process session re-scan on lookup misses; #1396 route
  aliases and `teamwork_dependency` preflight labels; #1397/#1405 declarative
  JSON workflow engine + last-assistant JSON finish-gate PORT_DECISION labels;
  #1400 e2e scaffold repaired and `test:e2e:scaffold` run in `bun run check`;
  #1401 all-agent frontmatter/permission pins; #1402 trace-harness
  `INCOMPLETE.txt`, TERM/INT traps and `--timeout >= 120` preflight budget;
  #1407 `ToolError(tool,message,denied,kind)` shape; #1408 narrator files-only
  and #1409 verifier standing role re-declared OpenCode-host expansions;
  #1410 local-files-only board / no `/swarm join` or backend parity declared;
  #1419 sandbox Tier0 26-tool expectation; #1422 per-milestone rotation
  labelled OpenCode-native deviation; #1424 XDG + `~/teamwork_projects`
  workspace inversion labelled deviation; #1427 mid-cycle agy 1.6.5 drift
  decision (retain audited 1.6.4 pin, record drift and
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` guidance).
- **P3:** #1398 generated embedded agents split into
  `src/plugin/embedded-agents.ts` (pretty-printed, packaged, bundled);
  #1399 `/teamwork` slash executor structured `{ok:false,error}` and loud
  missing-transform warning; #1403 stale/count anchor cross-checks (22 agents,
  sandbox tool list, runtime prose); #1425 external `REPORT.md` Success Auditor
  -> Victory Auditor, four a-d behaviours, single `[skip-interview]` and
  per-route auditor corrections.
- **Wave 4 docs sync:** README, AGENTS.md, SECURITY.md, GROUND_TRUTH §1/
  §4.1-4.3/§8/§11, agents/README.md, contrib sandbox READMEs, CHANGELOG
  `[Unreleased]` and this NOTES section. Packed files 39 (22 agents +
  generated embedded-agents module; zero runtime dependencies).

### Phase 5 blind fresh-context verification

Fresh subagent context on `4b67de3` (no shared chat history, read-only; no repo
files modified) ran all four gates:

- `bun scripts/sync-agent-prompts.ts --check` (exit 0):
  `sync-agent-prompts: ok`
- `bun run check` (exit 0):
  `lint: ok (no legacy refs, no skipped/focused tests, no empty catch in src/, no explicit any/@ts-ignore/@ts-nocheck/@ts-expect-error in src/, no machine-local paths in shipped files)`
  `2116 pass / 0 fail / 44017 expect() calls across 37 files`; e2e scaffold
  `3 pass / 0 fail / 43 expect() calls across 1 file`;
  `build: ok (dist/core/index.js via tsc; dist/plugin/index.js + dist/cli/index.js bundled standalone; bin chmod 0755)`
- `npm pack --dry-run --json` (exit 0): **39 files** (`totalSize=1126752`);
  leak check empty (no `legacy_quarantine/`, `tests/`, `.scratch/`);
  `package.json` `"dependencies": {}`
- `bun scripts/check-release.mjs` (exit 0):
  `release checks ok: @heretek-ai/opencode-teamwork-v2@1.5.0`

### Phase 5 dynamic sabotage proof table (10 points)

All mutations ran in a disposable detached sibling worktree
(`../opencode-teamwork-v2-wt/sabotage-2026-12-29-r1`) at the remediation code
commit, were reverted after each run, and the worktree was removed.

| # | Invariant / issue | Sabotage mutation | Result | Exact failing test (first) |
|---|---|---|---|---|
| 1 | #1393 canonical ownedPaths | Replace `realpathSync.native` with lexical `resolvePath` in `canonicalizeTeamworkPath` (`src/plugin/index.ts`) | CAUGHT (1 fail) | `#1393 permission.evaluate canonicalizes ownedPaths and denies symlink escapes` |
| 2 | #1392 shell confinement | Narrow `TEAMWORK_SHELL_MUTATION_CONFINED_ROLES` to `test_writer` only | CAUGHT (1 fail) | `#1392 worker/implementer shell mutations are denied and read/test commands stay allowed` |
| 3 | #1406 cache-inclusive tokens | Hard-zero `cacheRead` and exclude cache from `total` in workflow token snapshot | CAUGHT | `agent happy path: schema parse+validate, inherit model, tokens include cache_read, cleanup removes session` |
| 4 | #1423 gate model parity | Reduce General gate model to `test_writer`+`reviewer` only | CAUGHT | `gate failure blocks milestone advance; General project wave requires reviewer+challenger+auditor and evidence is recorded` |
| 5 | #1394 control-queue auth | Replace HMAC `timingSafeEqual` with `return true` | CAUGHT | `#1394 unsigned or tampered control requests are ignored by list/claim` |
| 6 | #1395 stale session scan | Short-circuit missing sessions when cache is non-empty (`get ?? null`) | CAUGHT | `#1395 cross-process permission lookup re-scans and denies sessions persisted after first scan` |
| 7 | #1402 trace INCOMPLETE marker | Point `INCOMPLETE_MARKER` to `/dev/null` | CAUGHT | `#1402 externally killed harness leaves INCOMPLETE.txt and no MANIFEST; successful run removes marker` |
| 8 | #1401 permission semantic pin | Flip `teamwork-reviewer` shell permission `deny` -> `allow`, then run `sync-agent-prompts` to launder generated data | CAUGHT | `all shipped agents carry strict frontmatter with expected keys, modes and permissions` |
| 9 | Standing Phase-1 approval gate | Force `loadTeamworkRequest` to return `approved: true` | CAUGHT (0 pass / 3 fail in gate suite pattern) | `teamwork_start creates draft artifacts; Phase 2 plan/spawn are refused before approval` |
| 10 | Standing git filter neutralization | Change `configOverrides.length === 0` guard to `>= 0` so filter overrides are skipped | CAUGHT | `share createMemberWorkspace and refreshMemberWorkspace do not execute filter.a=b.clean/smudge` |

Sabotage rehearsal also exposed that the original #1393 test only checked
non-owned symlink paths and stayed green when `realpathSync.native` was
replaced by a lexical resolve; it was strengthened to make the exact owned
path `src/a.ts` a symlink to `outside/secret.ts` (plus a missing-owned-file
allow control) and then failed under the same mutation. All 10 final
sabotage points were caught; no tests were skipped or weakened.
