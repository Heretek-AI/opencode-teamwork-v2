# Security policy (greenfield 1.5.0)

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
- **Agent gating.** `view_write` accepts exact `narrator`/`coordinator`
  agent identity plus `narrator-<digits>` fan-out shards (e.g. `narrator-1`;
  non-digit lookalikes like `narrator-x` denied, #384) and `plan_write`
  requires exact `coordinator` (unknown agents denied, #113). `board_post` refuses unknown/empty/non-string agent
  identities outright (#168), and a `narrator` identity never posts — an
  OpenCode-host files-only expansion, not agy parity (#1408; agy narrator is
  an ordinary worker role). The verifier standing role is likewise an
  OpenCode-host expansion (#1409; agy standing roles are
  coordinator/narrator/monitor only). Exact standing roles are bound to their own member
  name — coordinator exact-only, verifier/monitor also as a
  `<role>-<digits>` fan-out shard — and a standing-role author name in
  `from` (exact or `<role>-<digits>` shard, after stripping ALL leading
  `@` prefixes) may only be used by a same-role caller: exact coordinator
  for coordinator, a same-role verifier/monitor role or shard for
  verifier/monitor, and narrator/narrator-N authors are always refused
  (#373/#609/#605; worker/general refused even on unbound records).
  Other named identities (`worker`,
  member names/shards) post under a declared member name. Authorship
  hygiene, not authentication (`board.jsonl` is FS-writable by the
  same UID). The `permission.evaluate` hook
  denies `shell` for narrator/monitor: split-proven on live OpenCode
  v2.6.6 (2026-12-22 Tier B1 probe, `docs/GROUND_TRUTH.md` §9) — the
  `permission.evaluate` deny mutation is **enforced** on the surfaces it
  fires on (shell/subagent/`ctx.permission.assert`), while the
  `tool.execute.before` deny mutation does **not** block plain
  custom-tool execution, so custom-tool gates still rest on frontmatter
  plus the deterministic tool-body checks above — do not rely on the
  `tool.execute.before` hook alone as a security boundary.
- **`/teamwork` workspace, artifacts and ownership (v1.5.0).** Run state stays
  under the contained XDG run store (`<runDir>/teamwork/`), never in project
  CWD `.agents/teamwork/`; artifacts use symlink-refusing component checks,
  `O_NOFOLLOW` reads, owner-only modes and atomic tmp+rename writes. Per-agent
  scratch lives under `<runDir>/scratch/<agentId>/` with containment checks.
  Default new-project directories live under `~/teamwork_projects/<name>`
  (created/validated without symlinked components); this is a working-directory
  convention, not a sandbox. Flat `/teamwork` sessions are tracked in
  `sessions.json` by sessionID with role/depth/workspace/ownedPaths/readOnly;
  `permission.evaluate` denies edit outside a worker's disjoint plan-owned
  paths (and scratch dir), rejects overlapping/parent-child plan ownership,
  denies edit and shell for read-only gate roles, and denies known-mutating
  shell commands for `test_writer`, implementer and worker through the hardened
  classifier (touch, interpreter inline scripts, fs/git mutators, redirection,
  sed/perl in-place, formatter write flags; #1392). Edit resource/root
  confinement canonicalizes with `realpathSync.native`/`lstat` and fails closed
  on symlink or dangling-link escapes (#1393); cross-process session cache
  misses re-scan persisted session maps (#1395). Shell confinement remains
  defense-in-depth, not airtight (documented escape limit) and unmapped
  non-teamwork sessions keep existing behavior. Integrity modes (`development`/`demo`/`benchmark`) are
  recorded in the request and injected into gate prompts/verdicts as
  prompt-level policy, not a host runtime policy. The `/teamwork` slash command
  is TUI-only via `ctx.command.transform`; headless usage goes through the
  `teamwork_start` tool.
- **Worker plugin/MCP trust boundary (#1349).** OpenCode v2.6.7 has no
  `session.create` plugin/MCP stripping surface (live probe, `docs/GROUND_TRUTH.md` §9):
  every swarm worker session inherits host/project plugins and MCP servers.
  Opt-in `isolateWorkers: true` on `run_create` (or per-member `isolated: true`
  on `swarm_add`) enforces best-effort MCP denial in the
  `permission.evaluate` hook for bound worker sessions: it matches legacy
  `mcp*` action/tool names and the recorded `<server>_<tool>` shape for MCP
  server names configured in OpenCode config or `OPENCODE_CONFIG_CONTENT`
  (e.g. configured server `spike` → action `spike_echo`), while preserving
  non-MCP tools. That denial is enforced only for tools that assert
  permission; custom tools/Code Mode surfaces are not stripped, and the hook
  cannot remove plugins or MCP servers from a session. For untrusted
  repositories run workers in isolated OpenCode profiles or the containerized
  sandbox (`contrib/opencode-sandbox/`): the default mock profile uses
  `network_mode: none` (network-isolated), while the live-model Magpie profile
  (`--backend magpie`, compose profile `magpie`) uses `network_mode: host`,
  allowing worker commands to reach host-network services; both mount the
  repository read-only at `/repo` and keep a writable `/workspace`, not
  unrestricted host filesystem access.
- **Control queue authentication (#1394).** `<runDir>/control/requests/<id>.json`
  requests carry an HMAC-SHA256 `auth` over canonical
  `{version,id,op,args,createdAt}` keyed by the live plugin heartbeat token in
  `plugin.lock` (owner-only modes). `enqueueControlRequest` refuses without a
  live token; `listPendingControlRequests`/`claimControlRequest` ignore
  unsigned, tampered, or wrong-token requests, and the plugin poller validates
  against its own in-memory token. This is an authentication boundary against
  unauthenticated file drops, not a defense against a same-UID process that can
  read `plugin.lock`; run/control dirs remain `0700`/`0600`.
- **No shell interpolation.** The complete subprocess inventory is six
  argv-array sites with no shell (no `shell:true`, never a shell string):
  the core account-home fallback (`src/core/index.ts:585`, `spawnSync`
  for absolute `getent passwd`, `shell:false`, minimal fixed environment,
  timeout/buffer caps), the core Git version probe
  (`src/core/index.ts:878`, `spawnSync`, `shell:false`, scrubbed
  environment, timeout/buffer caps), and core git operations
  (`src/core/index.ts:968`, `spawnSync`, `shell:false`, scrubbed
  environment, timeout/buffer caps);
  the CLI probe supervisor script (`src/cli/index.ts:694`, `spawn` inside
  `PROBE_SUPERVISOR_SOURCE`, `shell:false`) launched by the supervisor
  `spawnSync` (`src/cli/index.ts:745`, `shell:false`, timeout/buffer
  caps); and the direct CLI version-probe fallback
  (`src/cli/index.ts:863`, `spawnSync`, timeout/buffer caps). There is no
  `execFileSync` use in `src/`.

## Host hygiene (outside repo enforcement)

Repo code does not manage host credential storage, but operator-owned
`~/.gemini` MCP/settings configs and their backups can contain bearer/PAT
shaped values. Keep `~/.gemini`, `~/.gemini/config` and
`~/.gemini/antigravity` mode `0700` and those config/backup files mode
`0600`; audit them without printing values (e.g. `stat -c '%a %n'` on the
paths). The 2026-12-27-r2 verification found and repaired world-readable
config/backup modes on the audited host (all credential-bearing config
files `0600`, dirs `0700`); rotate any exposed credentials as usual.

The 2026-12-27-r3 audit extended that hygiene scope to the rest of
`~/.gemini/antigravity-cli/`: 22 world-readable `brain/**/.system_generated/`
log/task/step/message files held GitHub-token-shaped values, and 9
world-readable conversation SQLite stores (`conversation_summaries.db` plus
8 `conversations/*.db`) held credential-shaped values, with two
`settings.json.rea.backup*` files also world-readable. Keep the whole
`~/.gemini/antigravity-cli/` tree owner-only (`0700` dirs, `0600` files) and
audit without printing values. On the audited host those dirs/files were
repaired to `0700`/`0600` (post-repair audit: zero world/group-readable
credential-bearing brain files or conversation DBs); mode repair does not
invalidate tokens already copied elsewhere, so rotate any exposed
credentials as usual.

## Non-goals

Containment does not defend against a same-UID local writer able to swap
files between checks (TOCTOU within the run dir). Role boundaries in
`agents/*.md` are prompts, not enforcement, except where noted above
(audit F3). The code uses no cryptographic signing/provenance beyond the control-queue
HMAC request authentication (#1394) and npm releases published by
`.github/workflows/publish.yml` carry npm provenance via OIDC trusted publishing.
