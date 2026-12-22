# GROUND_TRUTH — Clean-room behavioral spec (M1, #106 / Epic #105)

Derived solely from primary evidence: `morluto/rea` (clone `a90e564fc44998762247aed9d9cc8d7e35eeb6db`,
MCP server `rea` already configured) against fresh `agy` 1.6.1, live `agy` CLI, `~/.gemini/` builtin
assets (read-only, no secrets opened), and OpenCode v2.6.6 runtime spikes. Zero references to legacy
code. Worker evidence: `.scratch/re-work/RE_FINDINGS.md` (Team A), `.scratch/spike/RESULTS.md` (Team B).

## 1. Target identity

- Fresh download `agy_cli_linux_x64.tar.gz` 1.6.1, sha256 `773d7e6bdcd48d5d522e09ffa100b56d3247a95d570f41ad72fe4ce4dd2f963b`; extracted binary sha256 `93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57`, **byte-identical** to `/home/john/.local/bin/agy`. `agy --version` → `1.6.1`.
- Binary: stripped ELF x86-64 PIE Go (`google3/third_party/jetski/cmd/cli/cli`, `go1.28-20261211-RC00`, tags `external,include_agyhub_bundle,jlsgo`). REA deep provider **not bound** on this host (ghidra/hopper/ida/kuna unavailable, verbatim `provider_unavailable`); REA fallback surfaces used (objdump/Rizin/Go inspectors). No decompile/xref evidence exists — binary claims are vocabulary/counts only, never semantics.

## 2. Command contract (`agy`, live CLI)

19 top-level subcommands: `acp agent agents agentview changelog conversations help install login logout mcp mic-serve models plugin plugins remote-control server update usage`.

- Modes: `--mode accept-edits|auto|plan`; effort `--effort none|low|medium|high|xhigh|max`; `--dangerously-skip-permissions`; `--sandbox`.
- Headless: `-p/--print`, `--prompt-interactive`, `--input-format text|stream-json`, `--output-format text|json|stream-json`, `--json-schema`, `--print-timeout`.
- Headless print semantics (live-observed): only the attached `--print='...'` form works. The separated `--print <prompt>` form fails exit 2, verbatim `Error: --print took "--output-format" as its prompt, so the intended prompt was left as an argument and ignored. Attach the prompt to the flag (--print='your prompt')...` — agy consumes the next token as the prompt and ignores the real prompt. In headless print mode the swarm board is local (`"board":"local"`): `There is no live board to open here, so don't point the user at one.`, and `post_message`, `read_board` and `swarm_wait` are `not available until your next turn`; a headless coordinator therefore falls back to a schedule timer (20s timer observed, `Timer cancelled early...`) instead of `swarm_wait`. Stream token accounting is in §8.
- Serve: `--server/--no-server/--hub(--hub-port 0→4400)/--remote-control/--remote-agent`; `server {start,status,stop,restart,run}` (global flags before `server`).
- `plugin {list --json, import, install, uninstall, enable, disable, validate --strict/--json, link}`; `plugin validate` accepts dir/plugin.json/.zip/https/github/marketplace.json.
- `mcp {add --type stdio|http --env --header, remove, list, enable, disable}` (flags before name).
- `conversations {list --limit/--sort, clean, compact}`; `models` lists 23 IDs (§5); `acp` = ACP stdio JSON-RPC with kebab/snake dual flags.
- Anomalies (verbatim, do not replicate): `plugin uninstall --help` → `Uninstalled plugin "--help"` exit 0; `plugin <x> --help` mostly errors exit 1; `help help`/`update --help` error.

## 3. Agent registry

- `agy agent(s)` prints **nothing** (0 bytes, exit 0) in this environment — no built-in names observable. Absence here ≠ proof of none elsewhere.
- Named agents observable only from a **disabled** config plugin (`epistemic-swarm`, 11: alpha-thesis, beta-antithesis, brainstormer, code-auditor, darkharvester, epistemic-auditor, manager, oss-scout, programmer, qa-a, qa-b).
- Swarm workers are runtime-created named conversations, not CLI agents (see §4). Binary proves `subagents.NewFileSubagentHub`/`sentinel` vocabulary only.

## 4. Topologies (the product to port)

### 4.1 Native swarm (primary)

- Coordinator tools: `swarm{status,models,add,model,kill,title,channel}`, `post_message`, `read_board`, `swarm_wait`.
- Each worker = own conversation; shared board; brief = public `@name <brief>` post = worker's first message (owner scope, must-not-touch, context, done-test; refs by `#seq`, never copy-paste summaries across workers).
- Wake rule: waiting worker wakes only on `@own-name|@prefix|@all`; `@name` is doorbell not CC; completion post `@coordinator [done] <summary>`.
- Worker states `waiting|working|stopped|killed`; workspaces `inherit` (default/readers) | `share` (own copy) | `branch` (isolated); kill deletes workspace (land work first); push only when asked.
- Standing roles: narrator (files only, `view.json`, never posts/edits), monitor (cron `*/3`, stall = all live non-monitor/coordinator waiting/stopped; re-post on change/3 ticks, stop after 3 alerts), verifiers (1 per 2–4 workers, run tests, never edit product files). Channels `main`+custom; split at >~8 workers or ≥2 work areas. Sizing variant: coordinator does small/coupled work itself; workers stripped of subagents/messaging/plugins/MCP ("board is only channel").
- Binary corroboration: first-class `swarm/board` package (members, lifecycle, channels, JSON tags) — names only.

### 4.2 Dynamic workflow (scripted pipeline)

- `run_workflow(Script|ScriptPath, Description[, Args, WaitMsBeforeAsync≤10000, Cwd])` background; primitives `log, phase, agent(prompt,schema,role,type_name,workspace,model), parallel (concurrent, one failure cancels), pipeline (sequential), tokens_used, with_budget(max_tokens|max_agents|max_seconds|timeout →
  BudgetExceeded), trajectory`; `call_tool` denial → `ToolError.denied=True`; no user prompts inside workflow.
- **Required JSON Schema + `finish` gate**: no finish = workflow fails. `workspace∈{inherit,branch,share}`, `model∈{inherit,flash_lite,flash,pro}`.
- Note: prompt said "zip" — Linux asset is tar.gz (recorded in NOTES).

## 5. Model tiers

Live `agy models` (authoritative here): 23 IDs — `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-helium-{low,medium,high,xhigh}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`.
Skill aliases: `inherit|flash_lite|flash|pro` (default `flash`). Binary picker blob differs (Argon, `5.5 (Max)`, `gemini-3.1-flash-lite`) — **unresolved, do not merge**: rebuild must not hardcode a canonical roster from strings; runtime list wins.

## 6. Gates / permissions / modes

CLI `--mode/--effort/--dangerously-skip-permissions/--sandbox`; automations start DISABLED, verified-prefix grants only, snake_case keys, `restart_policy:"always"` for daemons; workflow denies unapproved tools silently (no prompt possible); swarm_board `allows_user_interactions:false`; binary `Gate.TryAcquire`/`FeatureFlag` vocabulary only (no flag-service name found).

The `command(*)`-forbidden rule is scoped to automation (and sidecar `agent_permissions`) grants — verified prefixes only, `(never command(*))`. It does not describe the global CLI permissions surface: on this host `~/.gemini/antigravity-cli/settings.json` grants `permissions.allow: ['command(*)','execute_url(*)','mcp(*)','command(mkdir)']`, `ask: ['write_file(*)','replace_file_content(*)','multi_replace_file_content(*)']`, `allowNonWorkspaceAccess: true`. A port must not treat wildcard grants as impossible globally, nor apply the automation grant rules to user-level permissions (or vice versa).

Hooks (split surfaces, live-observed): the builtin hooks doc supports exactly `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`. `~/.gemini/settings.json` registers `BeforeTool`, `BeforeAgent`, `AfterAgent`, `AfterTool` (plus a valid `SessionStart`) — events agy does not support, so those gates (an orca status command on Before/AfterAgent, tool reminders on BeforeTool) silently never fire under agy CLI: dead gates. `~/.gemini/config/hooks.json` (`orca-status`) instead uses the supported vocabulary (`PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse`, `PostToolUse`). Two settings surfaces coexist with different vocabularies; a gate registered in the wrong surface/vocabulary does not exist at runtime.

## 7. Assets: plugins / skills / sidecars

- Filesystem: builtin = 1 plugin (`swarm`, plugin.json has **no version**), 21 skill dirs (3× frontmatter `name: swarm` — collision), 1 sidecar (`swarm_board`); config = 3 plugins (`android-cli-plugin` 1.0.16625370, `epistemic-swarm` 0.7.23 disabled/11 agents, `openviking-memory`) + 1 standalone skill. `agy plugin list` agrees.
- Plugin = namespaced bundle (skills/agents/rules/MCP/hooks) installed/enabled as one unit; builtins disable-only. Load priority: Workspace > Declared Config > Global `~/.gemini/config` > Built-in > Global Declared; progressive disclosure (names+descriptions until activated).
- swarm_board sidecar.json: `command:"node", args:["main.mjs"], restart_policy:"always", has_web_ui:true, agent_permissions:{allows_user_interactions:false}`, env flag refs gate overview/graph/raw tabs. Server code itself **not read** (outside allowed set) — schema-only ground truth.
- In-binary: `assets/shared/skills/plugin/SKILL.md` + `embed.FS` plumbing (counts only; no tree extracted).

## 8. Config / state / handoff formats

- Brief/completion posts as §4.1. Narrator `view.json`: `version,as_of_seq,updated_at,headline,phase{label,index,total},attention[],workstreams[],milestones[],risks[],goal,running_summary,threads[1-6],reel{frames[2-24]}`; enums `state∈{queued,active,blocked,review,done,failed}`, `kind∈{decision,failure,review,stuck,quota,error,fyi}`, `severity∈{high,med,low}`; ids `^[a-z0-9-]{1,40}$`; <64KB. Coordinator plan `plan.json`: `{goal{title 4-8w,line ≤12w},tasks{member:task},threads[1-6]{id,title,goal,tasks}}` (cut by outcome).
- Workflow: schema-valid `finish` required; budget counters `input/output/cache_read/total`. Live stream `result` usage is observed as `total_tokens = input_tokens + output_tokens` EXCLUDING `cache_read_tokens` (21146+156=21302 with cache_read 16554 separate; 72003+2892=74895 with cache_read 198080 separate) — this contradicts the builtin run-workflow SKILL.md definition (total includes cache_read); size token budgets from the live stream semantics, not the skill text.
- Transport (observed skill text): `POST $ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>` (env names only, values never read). Snapshots (750 conversations/4.41GB, server PID) are not contract.

## 9. OpenCode v2.6.6 runtime contract (spike-proven, zero mocks)

- Discovery: `.opencode/plugins/<flat>.js` AND `.opencode/plugins/<dir>/index.js` auto-load, no config entry, no package.json, no local node_modules (`@opencode/plugin` resolves to host). Global `~/.config/opencode/plugins/` same.
- Signature: default export **plain object** `{id, setup(ctx)}` (`Plugin.define` = identity). Callable function default **fails validation** (WARN only under `--log-level debug --print-logs`; silent otherwise — real E2E must check logs/catalog/model-call, never `plugin list --standalone` which truncates).
- Tools: `ctx.tool.transform(editor => { editor.namespace({name,description}); editor.add({name, description, input: JSONSchema, options:{namespace, codemode}, execute(input,ctx)→{content|output|metadata}}) })`. Effective id = `namespace_name` (dots→`_`). **Model actually called** `spike_echo` → `SPIKE_ECHO:SPIKE_PING_106`. `codemode:true` exposure NOT exercised (spike used `false`).
- Hooks (live): `tool.execute.before/after` keys `[tool,info,codemode,sessionID,agent,messageID,id,input(+status,result)]`; execute ctx `[sessionID,agent,messageID,id,progress,tool,signal]`; `session.prompt` `[sessionID,messageID,prompt{text,files,agents,skills},metadata,delivery]`; `permission.evaluate` `[sessionID,agent,action,resources,metadata,source,effect]` fires for subagent/shell and for tools calling `ctx.permission.assert` (not plain custom tools); `shell.create.before` `[command,cwd,timeout,shell,env]`; `ctx.storage` round-trips; cleanup fn runs at unload. Permission deny/ask mutation NOT exercised (all runs `--auto`, effect `allow`).
- Config: `experimental.todo` gates `todowrite` (A/B 35→34 tools, project false overrides global true; schema default off). `experimental.subagent_depth` runtime default in 2.6.6 is **2** (`?? 2` in binary + schema "Defaults to 2") — prompt's "host default 1" is false for this host. Depth-2 chain root→general→general executed; grandchild tool output returned to root.
- Types: `@opencode/plugin@2.6.6` + `@opencode/schema@2.6.6` (npm pack in scratch). CLI: `opencode plugin {list,add,check,update,remove}`, `debug {agents,config,paths}`, `run --standalone --auto --format json` (`--log-level` lowercase only).
- 2026-12-22 Tier-3 spike (docs/TIER3_DESIGN.md; probe plugin on live v2.6.6, zero shipped code): setup `ctx` also exposes `session.{list,create,get,remove,switchAgent,switchModel,prompt,generate,command,compact,synthetic,interrupt,update,move,wait,context,form,instructions}`, `worktree.{list,create,remove,refresh,reload,transform}`, `model.{list,default,transform,reload}`, `provider.{list,get,transform,reload}` — none inventoried by the M1 spike. Proven shapes: `session.create({agent,model:{id,providerID},location:{directory}})`; `prompt({sessionID,text})` enqueues in ~2–4ms (`delivery:"steer"`, does not await); `wait({sessionID})` awaits the turn; `get` → `{agent,model?,tokens,outcome?:succeeded|interrupted,time{busy,idle}}`; `context({sessionID})` → message array; `interrupt` on busy → `{interrupted:true}` immediately, on idle → `{interrupted:false}`; `switchModel({sessionID,model:{id,providerID}})` keeps the conversation. `worktree.create({projectID})` needs a HEAD commit (else verbatim `fatal: invalid reference: HEAD`) → `{directory}` under `<xdg>/opencode/worktree/<6hex>/<name>`; `list({projectID})` → `[{directory,strategy:"git"},…]`; remove shape unproven. `model.list()` → `{location,data:[{id,modelID,providerID,variants:[{id:low|high|max}]}]}`, `model.default()` single record; **no quota fields anywhere** (`models`/`debug`/`stats` checked — `stats` is aggregate tokens/cost only).
- 2026-12-22 spike (continued): execute ctx is exactly `[sessionID,agent,messageID,id,progress,tool,signal]` in root (`agent:"build"`), `agent=worker` and `agent=general` subagents; **no `parentID`**; `tool` is an object with a `call` function. `ctx.location` = `{directory, project:{id,directory,canonical}}`, `ctx.app` = `{name:"cli",version:"2.6.6",channel}`. Editor keys `{list,get,namespace,add,update,remove}` (the shipped plugin uses `namespace`/`add` only); `tool.transform` fired 6× in one run — registration must be idempotent.
- 2026-12-22 spike (continued): a tool `execute` may block-poll for ≥47s with no host timeout observed (worker subagent woke on an external file flip after 8.8s; root session after 47.1s) — long-poll park is viable; the ctx `signal` exists (`aborted:false`) but live abort delivery was not observed. CLI resume PROVEN: `opencode run --session <id>` continues an existing session, `--fork` forks it, `opencode session list --format json` works; `--model provider/model#variant` and `--agent` flags exist on `run`. Argv `git worktree add/list/remove` inside execute: all exit 0 (1–6ms); `git rev-parse --git-common-dir` returns `.git` in the main checkout and an absolute path in linked worktrees — canonicalized, one key per repo. Nested `opencode run --standalone` from inside execute works (2195ms) but is dominated by the session API above.

## 10. REA limits (honesty boundary)

No deep provider bound → no decompile/xref/call-graph (`binary_overview` → `provider_unavailable`). The Ghidra blocker is pinpointed: the Ghidra 12.2 install is present (installation/version/headless/decompiler checks ok) but `JAVA_HOME` in `mcpServers.rea.env` in `~/.gemini/settings.json` pointed at a stale flatpak jbr path (`runtime_missing …/jbr/bin/java: spawn … ENOENT`, java check ok=false) — fix that env path rather than assuming Ghidra is absent. Windowed `inspect_file_strings` works today when bounded by offset/length (offset 151358400, length 4096 returned a complete sha256-bound window, subject sha256 `93a2c733…`, containing `invalid --effort %q (valid: %s)`); Rizin `/x jetski` exceeded 10MiB MCP budget and the Go string-literals scan still truncates at 0 (`max_string_header_scan_bytes`). All binary claims above are therefore bounded to identity/Go-build/hardening + string vocabulary. Topology/model/gate semantics rest on live CLI help + builtin skill bodies.

## 11. Implications for greenfield rebuild (M2+)

Simplest faithful port: one OpenCode plugin (project-local `.opencode/plugins/`) exposing coordinator tools (`teamwork_run`-style lifecycle + peer board messaging mirroring §4: create/add/post/read/wait/kill + status/models views) backed by an XDG/local store with `view.json`/`plan.json`-shaped artifacts, a thin CLI (`doctor/status/run` + `plugin validate`-like checks), minimal agents (coordinator/narrator/monitor/verifier shapes justified by §4), fail-closed permission hook, and real-runtime E2E. Hardcode **no** model roster (runtime-governed, §5), **no** host-depth assumption (config-gated, §9).

2026-12-22 update (Tier-3 spike, docs/TIER3_DESIGN.md): Tier 3 is no longer blocked on host mechanisms — the §9 session/worktree/model APIs above make blocking park (§4.1 `swarm_wait`), true kill (`interrupt`+cooperative flag), member lifecycle, workspaces (`share`=git worktree, `branch`=clone), per-member model pin/switch (conversation kept), and an in-plugin `run_workflow` runtime (create→prompt→wait→context, schema finish-gate, budget from `get().tokens` with cache excluded per §8) all implementable without subprocesses. Sole BLOCKED item: host quota numbers — no surface exists; quota is an honestly-declared degraded port (operator allowances + per-session token metering). Binding per-issue architecture: TIER3_DESIGN.md §3–§4.
