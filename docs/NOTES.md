# NOTES — Greenfield Clean-Room Rebuild (empirical log)

> Source of truth alongside GitHub Epic #105. No secrets from `~/.gemini/` are recorded here.
> Legacy code is quarantined in `legacy_quarantine/` (gitignored) and must NOT be read/copied during M1–M4.

## M0 — Quarantine, fresh agy, GitHub tracking (2026-12-21)

Branch: `greenfield/clean-rebuild` (from `main` @ `ecb8432`)

### Toolchain (verbatim)
```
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
```
URL: https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.1/agy_cli_linux_x64.tar.gz
sha256(tar.gz): 773d7e6bdcd48d5d522e09ffa100b56d3247a95d570f41ad72fe4ce4dd2f963b
  .scratch/agy-fresh/agy_cli_linux_x64.tar.gz
contains: antigravity (352.8M ELF x86-64, stripped)
$ sha256sum .scratch/agy-fresh/antigravity /home/john/.local/bin/agy
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  .scratch/agy-fresh/antigravity
93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57  /home/john/.local/bin/agy
$ .scratch/agy-fresh/antigravity --version  ->  1.6.1
$ cmp .scratch/agy-fresh/antigravity /home/john/.local/bin/agy -> IDENTICAL
```
Installed binary `--help` lists subcommands: `acp, agent(s), agentview, changelog, conversations, install, login/logout, mcp, mic-serve, models, plugin(s), remote-control, server, update, usage` and print-mode flags (`--print/-p, --output-format text|json|stream-json, --input-format, --json-schema, --model, --effort none|low|medium|high|xhigh|max, --mode accept-edits|auto|plan, --sandbox, --dangerously-skip-permissions`).
`agy models` (verbatim, truncated): gemini-4-neon-{low,medium,high,xhigh}, gemini-4-carbon-{low,medium,high}, gemini-helium-*, gemini-4-hydrogen-*, gemini-pro-orchestrator(-neon), claude-opus-5-5-*, claude-sonnet-5-5-*.

### morluto/rea
```
$ git clone https://github.com/morluto/rea .scratch/rea
$ git -C .scratch/rea rev-parse HEAD
a90e564fc44998762247aed9d9cc8d7e35eeb6db
```
README: MCP or terminal analysis; setup via `npx rea-agents setup` (already satisfied by rea MCP in opencode config).

### ~/.gemini/ layout (non-sensitive directory listing only, read-only)
```
~/.gemini/{GEMINI.md, settings.json, config/, antigravity/, antigravity-cli/, extensions/, history/, skills/, tmp/, projects.json}
~/.gemini/antigravity-cli/{builtin/{contrib,plugins,skills}, brain/<uuid>/{scratch,.system_generated,.user_uploaded}, cache, conversations, daemon, knowledge, log, mcp, plugin_data, ...}
~/.gemini/antigravity-cli/builtin/plugins/swarm/ (+ sidecars/swarm_board/)
~/.gemini/antigravity-cli/builtin/skills/{native_swarm, agy-customizations, antigravity_guide, automation, conversations?, memory, run-workflow, swarm_*, ...}
~/.gemini/config/{plugins, projects, skills, GEMINI.md, config.json, hooks.json, mcp_config.json, import_manifest.json}
```
Files named `antigravity-oauth-token`, `settings.json*`, `mcp_config.json*` exist and were NOT opened/copied/logged. `du`: antigravity-cli 8.2G (mostly brain/caches), config 796K, extensions 6.9M. Details via REA in M1 using paths only.

### Quarantine
Moved to `legacy_quarantine/` (gitignored, toolchain-excluded): `plugins/ lib/ bin/ agents/ scripts/ tests/ postinstall.mjs docs/adr/ docs/{ARTIFACTS,GUARDRAILS,ADMIN-HARDENING,SIGNER-PROTOCOL,OPENCODE-COMPATIBILITY,AUDIT-REMEDIATION-2026-11}.md docs/re/antigravity-teamwork/`
Added to `.gitignore`: `.scratch/`, `legacy_quarantine/`

### GitHub tracking issues
- Epic: #105 `[Epic] Greenfield Rebuild of opencode-teamwork-v2`
- M1: #106, M2: #107, M3: #108, M4: #109, M5: #110

## M1 — (pending)
## M2 — (pending)
## M3 — (pending)
## M4 — (pending)
## M5 — (pending)
