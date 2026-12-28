# TIER3_DESIGN — Binding design for Tier 3A–3E (spike-proven on opencode v2.6.6)

Tier 3.0 design spike, 2026-12-22, on branch `fix/tier3-design-spike` @ `cda2ae7`.
Every host claim below was exercised on the live `opencode v2.6.6` host with a
throwaway probe plugin (never shipped code). Probe artifacts live under
`/tmp/opencode/tier3-spike/` (`probe-plugin.js`, `driver.mjs`, per-mode
`*.jsonl` evidence files) so the integrator can re-run any probe verbatim.
No `src/` or `tests/` code was changed by this spike.

Headline result: the host §9 contract was incomplete. The plugin setup `ctx`
exposes a full programmatic session/worktree/model API
(`ctx.session.create/prompt/wait/get/interrupt/switchModel/remove/context`,
`ctx.worktree.create/list`, `ctx.model.list/default`) that the original spike
never inventoried. Q1 (park), Q2 (kill), Q5 (workflow runtime) and Q6 (model
switch) are therefore **PROVEN in-plugin** — no subprocess fantasy, no blocked
epic split needed. Details and exact shapes per question below.

## 1. Evidence table (Q1–Q7)

Harness pattern mirrors `tests/e2e/runtime.test.ts`: probe plugin at
`<tmp>/.opencode/plugins/probe.js`, `git init` temp project, custom
`worker` subagent file, `opencode run --standalone --auto --format json`,
`XDG_DATA_HOME=<tmp>/xdg`. Driver modes: `ctx`, `deep`, `switch`, `park`,
`kill`, `nested`, `resume`, `generalctx`, `longpark`.

### Q1 — Wake/park

| Sub-probe | Verdict | Evidence |
|---|---|---|
| Q1a ctx surface | **PROVEN** | `ctx` evidence (`ctx-ctx.jsonl`, `deep-.probe-deep.json`): setup keys `app, location, options, agent, aisdk, command, credential, event, experimental, generate, model, provider, integration, mcp, permission, plugin, reference, rpc, skill, storage, tool, vcs, websearch, worktree, session, shell`. `ctx.session` = `{hook,list,create,get,remove,switchAgent,switchModel,prompt,generate,command,compact,synthetic,interrupt,update,move,wait,context,form,instructions}` (all functions `(arg,opts?)`, `form`/`instructions` objects). `ctx.worktree` = `{list,create,remove,refresh,reload,transform}`. `ctx.model` = `{list,default,transform,reload}`; `ctx.provider` = `{list,get,transform,reload}`. `ctx.location` = `{directory, project:{id,directory,canonical}}`; `ctx.app` = `{name:"cli",version:"2.6.6",channel:"latest"}`. Editor keys `{list,get,namespace,add,update,remove}`. `ctx.tool.transform` callback fired 6 times in one run (once per registration context) — registration must stay idempotent. |
| Q1b long-poll park in subagent | **PROVEN** | `park` mode: coordinator spawned `agent=worker` subagent; worker called `spike_waitfile{timeoutMs:25000}` polling `MARKER.txt` every 200ms; driver wrote marker at +12s of run start. `waits-park.jsonl`: `{"ms":8840,"outcome":"marker","agent":"worker","sessionID":"ses_…Tp0"}`; run exit 0, 1.7s after flip. `execute` returning after an external file flip inside a real subagent session works. |
| Q1b long duration | **PROVEN (47s)** | `longpark` mode: root session `spike_waitfile{timeoutMs:60000}`, marker at +50s. `waits-longpark.jsonl`: `{"ms":47063,"outcome":"marker"}`; exit 0, zero `ERROR` parts. No host execute timeout observed up to 47s. The 60s cap in that probe was the probe's own, not the host's. |
| Q1c CLI resume | **PROVEN** | `resume` mode: `opencode run --standalone --auto --format json --session ses_… "Reply with exactly: RESUMED_OK"` → exit 0, `RESUMED_OK` present; `--fork` variant → `FORKED_OK` present; `opencode session list --standalone --format json -n 5` lists sessions. Help text: `--session, -s string  Session ID to continue, or to create if it does not exist`. An external process **can** deliver a prompt to an existing session id — but only by starting a new `opencode run` turn on it (see architecture). |

**Park architecture (binding): hybrid, blocking-first.**

1. Primary wake path is a **blocking `board_wait` execute** (3C): the worker
   session sits *inside* the tool call long-polling the board file +
   `members.json` kill state (≤55s per call, 250ms poll, agent re-calls on
   timeout — the loop is the agent's, the park is the tool's). This matches
   agy `swarm_wait` semantics ("sleep until something is posted; costs nothing
   while asleep", native_swarm SKILL) with zero host-session juggling.
2. **Watcher-resume is the secondary path**, for members that are *not*
   currently inside `board_wait` (stopped/never-spawned-yet): the coordinator
   side uses `ctx.session.prompt({sessionID, text})` (PROVEN, Q5) to deliver
   a turn to a bound session. The plugin never runs a background watcher of
   its own (no host timer API was proven; `ctx.event.subscribe` exists but its
   delivery semantics were not probed — 3C may evaluate, must not depend).
3. Timeout/abort behaviour: host imposes no observed execute deadline ≤47s.
   Design cap is **55s per `board_wait` call** (leave headroom; re-call loop
   is cheap and makes heartbeat = re-call). Abort is cooperative +
   interrupt-driven (Q2); the execute ctx `signal` (AbortSignal-shaped,
   `signal.aborted === false` observed live) is checked in the poll loop but
   no live abort was observed — do not depend on it alone.

### Q2 — Kill/cancel

| Sub-probe | Verdict | Evidence |
|---|---|---|
| Q2a host abort API | **PROVEN** | `interruptprobe` (in `deep-.probe-interrupt.json`): `ctx.session.create({agent:"worker"})` → prompted it into `spike_waitfile{timeoutMs:30000}`; polled `get` until `time.busy` set (busyAfterMs 1501); `ctx.session.interrupt({sessionID})` → `{"interrupted":true}` in 0ms; `ctx.session.wait({sessionID})` resolved in 176ms; final `get` shows `"outcome":"interrupted"`. Interrupt on an idle session returns `{"interrupted":false}` (harmless). `ctx.session.remove({sessionID})` → ok. |
| Q2b cooperative kill | **PROVEN** | `kill` mode: same harness as Q1b, driver flipped `KILL.txt` instead of posting. `waits-kill.jsonl`: `{"ms":8484,"outcome":"killed","agent":"worker"}`; run exit 0. A state flag checked by the park long-poll wakes the worker with a kill outcome. |

**Kill protocol (binding, 3D1).** True kill = interrupt; cooperative flag =
the graceful first step. `swarm_kill{name, force?}` executes, in order:

1. Refuse unknown/already-`killed` member with `ERROR` content (idempotent
   success shape `{ok:true, alreadyKilled:true}` for a repeat kill — second
   call is a no-op success, never an error the coordinator must handle).
2. **Land-before-kill guard**: if the member's workspace (3B) has unlanded
   commits (`commitsAhead > 0` and not `landed`) and `force` is not set,
   refuse with `ERROR: … unlanded work …` (agy: "`kill` deletes the workspace,
   so land the change first", native_swarm SKILL). `force:true` overrides.
   A clean workspace whose HEAD commit is already an ancestor of project
   HEAD auto-sets `landed` on refresh (#524); after a cherry-pick or for an
   unmerged branch the coordinator marks it with CLI `land <runId> <member>
   [--project <dir>]`. Dirty workspaces still veto (never landed).
3. Set `state:"killed"` + `killedAt` in `members.json` (the cooperative flag
   the park loop polls — a parked worker returns outcome `"killed"` and stops
   itself; a working worker sees it at its next park/post).
4. If a bound `sessionID` exists: `ctx.session.interrupt({sessionID})`, then
   `ctx.session.wait({sessionID})`, then verify via `get` that the session is
   idle/terminal; `outcome:"interrupted"` is the expected terminal shape.
5. Delete the member workspace (3B `removeMemberWorkspace`) **only after**
   step 4 settles. `inherit` workspaces are never deleted.
6. Post a board notice `@coordinator [killed] <name>` (kind `message`).

Who may kill: coordinator tool `swarm_kill` (agent `coordinator` only,
fail-closed like `plan_write`); a member may kill **only helpers it added**
(`parentMember` set — mirrors agy: "A worker may `kill` only the helpers it
added"). Residual: a session that ignores both the flag and is somehow
uninterruptible (host wedged) cannot be force-removed by the plugin;
`remove` after `wait` is the last resort and its failure is reported as
`ERROR` content, never thrown. Killed names cannot be reused (agy rule);
replacement = fresh `add` (`narrator-2` convention lives in prompts, 3D1).

### Q3 — Session↔member binding

| Sub-probe | Verdict | Evidence |
|---|---|---|
| execute ctx in subagents | **PROVEN** | `park`/`generalctx` dumps: execute ctx keys are exactly `[sessionID, agent, messageID, id, progress, tool, signal]` in root, `agent=worker`, and `agent=general` sessions. Scalars: root default agent is `"build"` (`ses_d6393ac51…`, agent `build`); spawned worker → `agent:"worker"`; spawned general → `agent:"general"`. **`parentID` does not exist** in execute ctx. `tool` is an object with a `call` function (codemode-style in-call tool invocation; surface only, semantics unprobed). |
| setup ctx identity | **PROVEN** | `ctx.location.project = {id:"<64hex>", directory, canonical}`; `ctx.session.get({sessionID})` returns `{id, projectID, agent, model?, cost, tokens{input,output,reasoning,cache{read,write}}, outcome?, time{created,updated,busy?,idle?}, title?, location{directory}}`. `ctx.session.list()` returns `{data:[…session records…], cursor}`. |

**Binding protocol (binding, 3A+3C).** No `parentID` ⇒ binding is by
`sessionID`, established two ways:

1. **Coordinator-declared at spawn (strong path, 3D1 `swarm_add`)**: the
   plugin itself calls `ctx.session.create({agent, model?, location?})`
   (PROVEN Q5/Q6), receives the `sessionID` synchronously, and writes
   `members.json` binding `{name → sessionID}` *before* prompting the brief.
   This is the only path where parentage is known exactly.
2. **First-touch registration (fallback path, 3C)**: a worker spawned via the
   host `subagent`/`task` tool (outside plugin control) binds on its first
   `board_wait`/`board_post` execute: plugin reads `callCtx.sessionID` +
   `callCtx.agent`, and if `member` (tool arg) is unbound, writes the binding
   atomically. A second, different `sessionID` claiming the same live member
   name is refused (`ERROR` content) unless the member is `killed`/`stopped`.
   The brief prompt for task-spawned workers must instruct "call
   `board_wait` first" (3C owns the coordinator/worker prompt text).

Fields proven present and usable for binding: `sessionID` (execute ctx),
`agent` (execute ctx, string), `location.project.id` (setup ctx),
`session.get` record (`agent`, `model`, `tokens`, `outcome`, `time.busy/idle`).

### Q4 — Workspace

| Sub-probe | Verdict | Evidence |
|---|---|---|
| Q4a `ctx.location` | **PROVEN** | `{directory:"/tmp/…", project:{id:"<64hex>", directory, canonical}}` (all probe runs). |
| Q4b argv git worktree in execute | **PROVEN** | `spike_worktreeprobe` (nested-run evidence): `git init/add/commit/worktree add -b/worktree list --porcelain/worktree remove --force/branch -D`, all exit 0, 1–6ms each, via `spawn` argv arrays (no shell) inside tool execute. No leftovers. |
| Q4b′ `ctx.worktree` API | **PROVEN (create/list)** | `ctx.worktree.create({projectID})` on a repo with a commit → `{directory:"<xdg>/opencode/worktree/0569ea/proud-engine"}`; `list({projectID})` → `[{directory, strategy:"git"}, {directory:<main>}]`. Without a commit it fails verbatim `fatal: invalid reference: HEAD`. **Remove shape UNPROVEN** (create returns only `directory`, no id; `remove` arg shape unknown) — binding uses argv `git worktree remove` for deletion (proven), `ctx.worktree.create` is optional sugar 3B may adopt once remove is verified. |
| Q4c share semantics | **PROVEN from skill text** | Exact quotes in §2 below. |
| Q4d common-dir key | **PROVEN** | In the same repo: main checkout `git rev-parse --git-common-dir` → `.git` (relative); linked worktree → `/tmp/tier3spike-…/.git` (absolute). Canonicalizing (resolve relative against that checkout's toplevel) yields one identical path for both ⇒ hash-of-common-dir keys main + all linked worktrees together. |

**Workspace semantics (binding, 3B; with recorded #1260 branch divergence)**
— grounded in the §2 quotes plus pinned agy 1.6.4 static fork-code evidence
where they disagree:

- `inherit` = the project directory as-is (readers/verifiers/default).
- `share` = **own working copy sharing the repository** → `git worktree add`
  (new checkout dir + own branch, shared `.git` object store). Authors who
  edit concurrently; shipped `share` also seeds the parent working tree
  (modified/staged/untracked via a temp index, #526).
- `branch` = **fully isolated clone** → `git clone --no-local --no-hardlinks`
  of the repo into the member dir (own `.git`), **shipped repo behavior**.
  **Deliberate parity divergence (#1260, pinned agy 1.6.4 `043f28fe…`, static
  RE):** the prompt/schema/skill text still says "branch is a fully isolated
  clone" (`0x963a100` / `0x99c9bb2`), but agy 1.6.4's local-Git fork code
  routes the `branch` action to the git-worktree backend with uncommitted-state
  WIP seeding — `ForkSpecWorkspaces` @`0xcb030c0` loads literal `branch`
  @`0x91df7fa` and calls `ForkWorkspaces` @`0xcaff6e0` / `ForkWorkspace`;
  the default backend list puts `gitWorktreeBackend` first and its `Fork`
  @`0xcafd720` calls `CreateGitWorktree` @`0xcb00e00`, which captures and
  applies WIP (`CaptureUncommittedStateWithOptions`,
  `CreateWorktreeFromBranchContext`, `applyUncommittedState`); changelog
  @`0x9e9c91d` says the worktree now includes staged, unstaged and untracked
  changes. The repo does **not** change workspace implementation: shipped
  `branch` mode stays an isolated clone with a private `.git` and HEAD-only
  content, **without parent WIP seeding**. Workaround: use `share` mode or
  commit parent WIP first.

Workspace dirs live at `<projectDir>/.teamwork-workspaces/<runId>/<member>/`
(inside the repo so paths stay project-relative and `git status` shows them;
3B must ensure the dir is gitignored-or-noted — integrator decision, §5).
Both `share` and `branch` dirs are ephemeral: deleted by kill (after land)
or run teardown. `ctx.session.create({location:{directory}})` is **accepted**
(probed with the project dir itself; distinct-dir binding is FALLBACK —
3B's first e2e must prove a session created with a worktree `location`
actually runs its file tools there; if it does not, 3B falls back to
instructing the worker via brief + `cwd`-relative paths, honestly documented).

**projectKey v2 (binding, 3B, fixes #183).** New derivation: resolve
`git rev-parse --git-common-dir` (argv `spawnSync`, cwd = projectDir); if it
succeeds, canonicalize (relative → against `--show-toplevel`; absolute →
`realpath`) and key = existing slug rule applied to the **common dir's
parent** (the main checkout path), so main and linked worktrees collide to
one key. If git fails (not a repo), fall back to today's canonical-project-dir
rule. Migration: stores written under v1 keys remain readable — `loadRun`/
listing dual-reads the v1 key dir when the v2 dir is absent (read-compat
window owned by 3B; new writes always v2). `projectKeyForProjectDir`
signature stays `(projectDir: string): string` (1A style preserved).

### Q5 — `run_workflow` runtime

| Sub-probe | Verdict | Evidence |
|---|---|---|
| Q5a in-plugin session drive | **PROVEN** | `sessionprobe` (deep/switch evidence): `ctx.session.create({agent:"worker"})` → `{id:"ses_…", projectID, agent, cost, tokens, time, location}`. `ctx.session.prompt({sessionID, text})` → returns the user message `{id, sessionID, time, type:"user", payload:{text}, delivery:"steer"}` in **2–4ms** (fire-and-forget enqueue, does NOT await the turn). `ctx.session.wait({sessionID})` awaits turn completion (1229ms for a tiny turn; 176ms after interrupt). `ctx.session.get({sessionID})` → tokens + `outcome:"succeeded"\|"interrupted"`. `ctx.session.context({sessionID})` → message array incl. assistant `content` and `model:{id,providerID,variant?}` — **this is the result-extraction mechanism**. `remove` ok. Wrong shapes fail loudly with schema paths (`Missing key at ["text"]`, `Expected Model.Ref at ["model"]`, `Missing key at ["model"]["id"]`, `…["providerID"]`) — the API is validating, not permissive. |
| Q5b `agent()` mapping | **PROVEN feasible** | `agent(prompt,schema,…)` ≡ create (agent/model/location) → prompt(text) → wait → `context()` last-assistant text → schema-validate (finish gate, §3). Multi-turn handle ≡ keep `sessionID`, repeat prompt/wait. `parallel` ≡ concurrent creates + `Promise.all`, on failure `interrupt` the rest (PROVEN Q2a) then throw. |
| Q5c subprocess fallback | **PROVEN but unnecessary** | `spike_nested` evidence: plugin execute spawned `opencode run --standalone --auto --format json "Reply with exactly: NESTED_OK"` via argv → exit 0 in 2195ms, JSONL text part `NESTED_OK`, tokens in `step_finish`. Works, but strictly worse than Q5a (extra process, no interrupt/wait/context handles). Retained only as documented fallback if the session API regresses on a future host. |

**Workflow verdict (binding, 3D2): full workflow runtime in-plugin** via
`ctx.session.*`. No epic split, no subprocess. Primitive mapping, budget and
finish-gate design in §3.4. `WaitMsBeforeAsync` background continuation is
the one unproven aspect (plugin-side promise outliving the tool call) —
3D2's first test must prove or explicitly descope it (§5).

### Q6 — Quota/model

| Sub-probe | Verdict | Evidence |
|---|---|---|
| Q6a models surface | **PROVEN** | CLI `opencode models` → `provider/model` ids (e.g. `magpie/group/muse-ember-1.1`). `ctx.model.list()` → `{location, data:[{id, modelID, providerID, type, family, name, capabilities, variants:[{id:"low"\|"high"\|"max",…}], …}]}`; `ctx.model.default()` → same envelope, single record (`id:"group/muse-ember-1.1", providerID:"magpie"`). Runtime-governed (GT §5 holds): values are read live, never hardcoded. |
| Q6b per-session model | **PROVEN** | `create({agent, model:{id,providerID}})` → session record carries `model:{id,providerID,variant:"default"}`. `switchModel({sessionID, model:{id,providerID}})` → ok; subsequent `get` shows the model and `context()` assistant messages carry it. Conversation is **kept** across switch (same `sessionID`, history in `context()`), matching agy switch semantics. CLI `--model provider/model#variant` exists on `run` (help text), usable on `--session` resume (Q1c). Host `task`/`subagent` tool model arg: **not probed** — binding never depends on it (3D1 uses `session.create`). |
| Q6c quota signal | **BLOCKED (no host surface) → degraded design** | `modelList` payload contains no `quota*` key (checked: `quota in payload: False`); `opencode debug` exposes only `agents/config/heap-dump/paths`; `opencode stats --json` gives aggregate tokens/cost/tools for a window (no per-model remaining allowance, no reset time). Per-session spend *is* observable (`session.get().tokens`). |

**Quota/model mapping (binding, 3E).** Honest degraded port of agy's
provider quota:

- Roster: `swarm_models` tool wraps `ctx.model.list()` (+ `default()`),
  rendering ids/variants live; `quota_remaining`/`quota_resets` render as
  `unknown` (never fabricated).
- Per-member model is **declared** in `members.json` (`model:{id,providerID,variant?}`)
  at `swarm_add`, changeable via `swarm_model` → `ctx.session.switchModel`
  (keeps conversation — the agy behaviour, now on proven ground).
- `[quota]` warning: emitted by the monitor tick (3E) when a member's
  `session.get().tokens` crosses its operator/coordinator-declared allowance
  (`quotaRemaining` number via existing core `assertModelAvailable` seam) or
  its turn ends in an error outcome; rendered as a board post
  `@<member> [quota] …`. Numbers are operator-supplied declarations, labelled
  as such in docs/UI strings. `inherit` tier = the coordinator session's own
  model, read from `get({sessionID: callCtx.sessionID}).model`.

### Q7 — Monitor tick

**Verdict: PROVEN primitives, design = deterministic core + long-poll loop
(binding, 3E).**

- `detectStall` is a **pure core function** over `members.json` + board
  (3E owns the signature, §3.5) — deterministically invocable from the
  monitor session, the coordinator, or the CLI (`teamwork monitor` one-shot).
  No cron service is needed or invented.
- The monitor *session* tick mechanism is the proven park primitive:
  `monitor_wait{timeoutMs}` long-polls (≤55s slices, Q1) and re-runs
  `detectStall` after each slice/wake, posting at most one `[stall]` alert
  per rules (agy swarm_monitor SKILL: re-alert only on change or after 3
  ticks, stop after 3 alerts on the same stall; dormant when coordinator
  posted `[done]`, no live members remain, or 5 quiet ticks with nobody
  `working` — a working member keeps the monitor ticking, #603). Coordinator
  `@monitor resume` after restart = `session.prompt` to the bound monitor
  session (Q5a) — the agy restart-resume rule ports directly.
- Stall definition (agy-correct base, fixes #187's inversion; shipped-repo
  extensions marked #1134/#1237): agy `swarm_monitor` SKILL says the swarm is
  stalled when every live member **except you** — coordinator included — is
  `waiting` or `stopped`, and the job is not finished; "If anyone is
  `working`, it is not a stall." The shipped repo detector is broader than
  agy: watchers exclude monitor-role members **and** `monitor`/`monitor-N`
  names (any role; coordinator included), `error` is a repo watcher state,
  and a `working` watcher with stale registry receipts older than 600000 ms
  (10 minutes) is classed `hung` (stalled cause `hung`) (#344/#868/#884) —
  shipped-repo behavior, **not agy monitor behavior**.

## 2. agy skill quotes relied on (read-only, exact lines)

From `~/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md`:

- L28: `` `swarm_wait` | sleep until something is posted; costs nothing while asleep ``
- L142–151 (states): `` `waiting`: asleep on the board… `` / `` `working`: somewhere in a turn …`` / `` `stopped`: not loaded, e.g. after a restart. A post naming it revives it`` / `` `killed`: gone for good.``
- L190–192 (quota switch narrator): `` switch its model like any worker's with `swarm{action:"model", …}` ``
- L222–232 (model choice): "Run every worker on your own model … by leaving `model` off `add`. … `swarm{action:"models"}` lists what you can run, `add{model}` pins it, and `swarm{action:"status"}` shows what each worker is running."
- L241–248 (workspaces): "**Give authors their own workspace.** Workers share your working copy by default. Add authors who edit or build at the same time as others with `workspace:"share"`: each gets its own working copy of your repository. `"branch"` is a fully isolated clone. Leave readers and verifiers on `inherit`. Have each author commit its own change in its workspace. `kill` deletes the workspace, so land the change first … Push to a remote only when the user asks."
- L318–326 (waiting): "Call `swarm_wait{since:N}` rather than polling `read_board` in a loop. Waiting is free … Pass the highest sequence number you have actually seen as `since` …"
- L330–348 (kill/helpers): "**`kill` is permanent.** … A worker may `kill` only the helpers it added … you can `kill` any worker and `model` yourself or any worker … when you kill a worker, which does not kill the helpers it added, so kill any it leaves behind."
- L358–377 (quota): "switch it to another model with `swarm{action:"model", name, model}`: it keeps its conversation and picks up where it left off … `swarm{action:"models"}` shows live `quota_remaining` and `quota_resets` … add and model refuse a model whose quota is exhausted … Switching another worker only works when it is `waiting` … Nothing restarts on its own after quota runs out."

From `…/builtin/skills/run-workflow/SKILL.md`:

- L66: `` `agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)` … `await agent(prompt, schema)` runs it once and returns its result.``
- L77–83 (workspace): `` `"inherit"` (the current workspace), `"branch"` (a new isolated clone …), or `"share"` (a new workspace that shares the underlying repository) … Both `"branch"` and `"share"` workspaces are ephemeral and deleted when the agent exits … have agents push commits, upload changes, or return needed patches via `finish` before exiting.``
- L84–88 (finish gate): `` `schema` (required): … The agent returns the result by calling its `finish` tool, which checks it against the schema … An agent that ends without calling `finish` fails the workflow.``
- L182–191 (budget): "**`total_tokens` includes `cache_read_tokens`** … Because `max_tokens` is checked only after an agent or turn completes successfully (not mid-turn) … also set `max_agents` and `max_seconds` …"

From `…/builtin/skills/swarm_monitor/SKILL.md`:

- L55–57 (stall; agy base rule only — the shipped repo adds #344/#868/#884/#1237 `error`/`hung`/monitor-name extensions above, not agy behavior): "The swarm is stalled when every live member except you, the coordinator included, is `waiting` or `stopped`, and the job is not finished. If anyone is `working`, it is not a stall."
- L90–93 (re-alert): "Do not alert about the same stall twice in a row. Post again only if something changed … or if 3 more ticks have passed … After 3 alerts about one stall with no response, stop alerting about it."
- L97–108 (dormant): "Stop the timer when there is nothing left to watch: The coordinator posted `[done] …`. No live member is left but you and the narrator. Nobody is `working`, and the board head has not moved … for 5 ticks in a row …"

## 3. Binding architecture for 3A–3E

Style follows Tier 1A: core owns invariants as pure, fail-closed functions
over the run dir; plugin/CLI are thin adapters returning `ERROR:` content;
nothing host-shaped leaks into core signatures (session ids and model refs
are plain strings/objects in core records).

### 3.1 (3A) Member registry — `members.json` + channels + receipts

New file `<runDir>/members.json`, written atomically (existing tmp+rename +
0700/0600 discipline), created empty-registry by `createRun`. Schema:

```ts
export type MemberState = "waiting" | "working" | "stopped" | "killed" | "error";
export type WorkspaceMode = "inherit" | "share" | "branch";
export interface MemberModelRef { id: string; providerID: string; variant?: string }
export interface MemberWorkspace {
  mode: WorkspaceMode; path?: string; branch?: string;
  baseHead?: string; dirtyAtAdd?: boolean; commitsAhead?: number; landed?: boolean;
}
export interface MemberRecord {
  name: string;                    // MEMBER_PATTERN-validated
  role: string;                    // "worker" | "coordinator" | "narrator" | "monitor" | "verifier" | custom
  parentMember: string | null;     // who added it (kill authority, §Q2)
  state: MemberState;
  sessionID: string | null;        // Q3 binding; null until bound
  agent: string | null;            // host agent name proven at first touch
  model: MemberModelRef | null;    // declared (§Q6); null = inherit
  workspace: MemberWorkspace;
  channels: string[];              // subscribed channels; always includes implicit "main" read-view
  mentionsOnly: boolean;           // default true (agy swarm_wait default)
  createdSeq: number;              // board seq of the brief (0 if none)
  lastReadSeq: number;             // delivery receipt: highest seq returned to this member
  lastPostSeq: number | null;
  parkedSinceSeq: number | null;   // seq the member last parked at (monitor "parked on")
  quotaRemaining?: number;         // operator-declared allowance (3E); absent = unknown
  createdAt: string; updatedAt: string; killedAt?: string;
}
export interface ChannelRecord { name: string; topic: string; creator: string; archived: boolean }
export interface MembersFile { version: 1; members: MemberRecord[]; channels: ChannelRecord[] }
```

Core exports (all `(runDir: string, …, options?: StoreOptions)`, all
containment-checked via `assertContainedRunDir`, corrupt `members.json`
fails closed — never silently treated as empty):

```ts
export function loadMembers(runDir, options?): MembersFile
export function addMember(runDir, input: { name; role?; parentMember?; model?; workspace?; channels?; mentionsOnly?; createdSeq?; sessionID?; agent? }, options?): MemberRecord
export function bindMemberSession(runDir, name, sessionID, agent?, options?): MemberRecord   // first-touch + declared; refuses rebind of a live member to a different sessionID
export function getMember(runDir, name, options?): MemberRecord
export function memberBySession(runDir, sessionID, options?): MemberRecord | null
export function listMembers(runDir, options?): MemberRecord[]
export function updateMember(runDir, name, patch: Partial<Pick<MemberRecord,"state"|"model"|"channels"|"mentionsOnly"|"lastReadSeq"|"lastPostSeq"|"parkedSinceSeq"|"workspace"|"quotaRemaining">>, options?): MemberRecord
export function markMemberKilled(runDir, name, options?): MemberRecord          // idempotent
export function createChannel(runDir, {name, topic, creator}, options?): ChannelRecord
export function archiveChannel(runDir, name, options?): void
export function subscribeMember(runDir, name, channel, options?): MemberRecord
export function unsubscribeMember(runDir, name, channel, options?): MemberRecord
export function undeliveredFor(runDir, name, options?): BoardMessage[]          // messagesFor ∩ seq > lastReadSeq (#184 receipts)
```

Wake-options migration: `WakesMemberOptions.subscribedChannels` now defaults
from the member record (`messagesFor` gains a registry-backed overload in
3A; the interim explicit-options form stays for compat). Names `all` and
`coordinator` remain reserved as member names (agy rule). Killed names are
never reusable: `addMember` refuses a previously-killed name.

### 3.2 (3B) Workspaces + projectKey v2 + run HEAD pin

Core exports (argv `spawnSync` only, never shell; all git failures →
`RunError("io", …)` fail-closed):

```ts
export function gitCommonDirFor(projectDir: string): string | null        // null when not a repo
export function createMemberWorkspace(runDir, projectDir, memberName, mode: WorkspaceMode, options?): MemberWorkspace
  // inherit → {mode, path: projectDir}
  // share   → git worktree add -b teamwork/<runId>/<member> <wsDir> HEAD; fresh non-bare share seeds the parent working tree (modified/staged/untracked via temp GIT_INDEX_FILE + add -A/write-tree → read-tree -u --reset + reset -q, #526); records baseHead + dirtyAtAdd (git status --porcelain --untracked-files=all on projectDir)
  // branch  → git clone --no-local --no-hardlinks <repo> <wsDir> (isolated object store, no alternates, #527) then checkout -b teamwork/<runId>/<member>; shipped repo behavior, deliberate parity divergence from agy 1.6.4 fork code routing branch to git-worktree backend with WIP seeding while prompt/schema text still says isolated clone (repo branch stays without parent WIP seeding; workaround: share mode or commit parent WIP first, #1260)
export function refreshMemberWorkspace(runDir, memberName, options?): MemberWorkspace  // commitsAhead = rev-list --count <baseHead>..HEAD (share/branch), dirty = status --porcelain --untracked-files=all non-empty; landed auto-set when clean and workspace HEAD is already an ancestor of project HEAD (#524)
export function landMemberWorkspace(runDir, memberName, options?): { landed: boolean; commitsAhead: number }  // landed:= !dirty && (commitsAhead===0 || workspace.landed===true (explicit CLI land or merged-ancestry auto-land))
export function markWorkspaceLanded(runDir, memberName, options?): MemberWorkspace  // CLI: opencode-teamwork land <runId> <member> [--project <dir>]
export function removeMemberWorkspace(runDir, memberName, options?): void  // git worktree remove --force / rm clone dir; inherit → no-op; refuses path escaping .teamwork-workspaces dir
export function pinRunHead(runDir, options?): { headSha?: string; branch?: string; dirty?: boolean }  // writes into run.json (additive fields), read via loadRun
```

Workspace root: `<projectDir>/.teamwork-workspaces/<runId>/<member>/` —
must be inside the project dir containment check (canonical compare in
`createMemberWorkspace`); 3B adds it to a generated `.gitignore` entry or
documents the requirement. `ctx.worktree.create({projectID})` may be used
for `share` by the plugin layer instead of argv **only if** 3B first proves
`remove` — otherwise argv is the mechanism (proven). `projectKeyForProjectDir`
v2 per §Q4d (signature unchanged; v1 dual-read on listing).

### 3.3 (3C) Park/wake + session binding in the plugin

- `board_wait` becomes **blocking** (replaces the 2A non-blocking interim):
  input adds `timeoutMs?: integer` (default 25000, integer [0, 55000]; out-of-range rejected).
  Execute: first-touch bind (§Q3) → loop every 250ms:
  `messagesFor(member, runDir, sinceSeq, …, registryWakeOptions)` non-empty
  → update receipts (`lastReadSeq`, `parkedSinceSeq`) → return
  `{outcome:"wake", messages, headSeq}`; member `state==="killed"` in
  `members.json` → return `{outcome:"killed", messages:[]}`;
  `callCtx.signal?.aborted` → `{outcome:"aborted", messages:[]}`;
  deadline → `{outcome:"timeout", messages:[]}`. Narrator denial preserved.
  Agent prompts (worker/verifier) instruct the re-call loop
  ("call `board_wait` again until outcome is wake/killed").
- `board_post` gains first-touch binding (§Q3) and receipt update
  (`lastPostSeq`); structured `[done]` posts stay via core `doneMessage`.
- Brief-as-first-message: 3C updates `agents/coordinator.md`/`worker.md`
  prose: task-spawned workers receive the brief as their spawn prompt AND it
  is posted `@name …` on the board; the worker's first `board_wait{sinceSeq:
  <briefSeq-1>}` returns it as a wake (no content lost, contract no longer
  contradicts the mechanism). #182/#185 verifier routing fixes land here.

### 3.4 (3D1) Swarm lifecycle tools + kill; (3D2) workflow runtime

Plugin host seam (new local structural type, guarded via existing `safeGet`
discipline; absence ⇒ tools return `ERROR:` content, setup never throws):

```ts
export interface HostSessionRef { id: string; model?: MemberModelRef & {variant?: string}; [k: string]: unknown }
export interface HostSessionApi {
  create(input: { agent: string; model?: MemberModelRef; location?: { directory: string } }): Promise<HostSessionRef>;
  prompt(input: { sessionID: string; text: string }): Promise<unknown>;   // enqueue, does not await
  wait(input: { sessionID: string }): Promise<unknown>;
  get(input: { sessionID: string }): Promise<HostSessionRef & { outcome?: string; tokens?: unknown }>;
  context(input: { sessionID: string }): Promise<unknown[]>;
  interrupt(input: { sessionID: string }): Promise<{ interrupted: boolean }>;
  remove(input: { sessionID: string }): Promise<unknown>;
  switchModel(input: { sessionID: string; model: MemberModelRef }): Promise<unknown>;
  switchAgent?(input: { sessionID: string; agent: string }): Promise<unknown>;
}
```

New tools (all `teamwork_` namespace, `codemode:false`, ERROR-content posture):

| Tool | Contract |
|---|---|
| `swarm_add{name, brief, role?, model?, workspace?, channels?, tasks?\|n?, fork?}` | Creates workspace (3B) → `session.create({agent: roleAgent(role), model, location:{directory: wsPath}})` → `addMember`+`bindMemberSession` (declared binding) → board post `@name <brief>` → `session.prompt({sessionID, text: brief})`. `tasks`/`n` fan out `name-1..name-k`. `fork` FALLBACK: new session prompted with the source session's `context()` tail injected (proven API, degraded fidelity — §5). |
| `swarm_status{}` | `listMembers` + per-bound-session `get` (state/busy/idle/tokens/model) rendered as the agy table (`waiting|working|stopped|killed` derived: busy∧¬idle→working; parked in `board_wait`→waiting (registry `parkedSinceSeq`+recent `updatedAt`); bound-but-idle→stopped). |
| `swarm_kill{name, force?}` | §Q2 protocol. Coordinator-only; member killers only for `parentMember === self`. |
| `swarm_model{name?, model}` | Declared member (or self) → bounds check (agy: switch others only when waiting/stopped — 3D1 reads `get` busy/idle; busy target ⇒ `ERROR` "wait for it to stop") → `switchModel` → update registry `model`. Coordinator may omit `name` for self-switch. |
| `swarm_models{}` | Wraps `ctx.model.list()`/`default()` (3E renders; quota fields `unknown`, §Q6). |
| `swarm_title{title}` | Coordinator-only; board post `@all [title] …`? Binding: appends a `message` post from `coordinator` with text `[title] <title>` and updates `run.json` goal display field if present. (agy title is UI state; board-post form is the honest port.) |
| `swarm_channel{op:"create"\|"subscribe"\|"unsubscribe"\|"list"\|"archive", …}` | Thin adapter over 3A channel core fns; permission: coordinator any op; a member subscribe/unsubscribe only itself. |
| `workflow_run{script, description, args?, waitMsBeforeAsync?}` (3D2) | §3.4b below. |
| `finish{value}` | **Not** a registered tool — the finish gate is schema validation of the child reply (§3.4b). |

(3D2) `workflow_run` executes a **declarative JSON spec** (data, walked by a
fixed interpreter in src/plugin/index.ts — no dynamic code execution by
default; Sonar S1523): steps `log, phase, sleep, call, agent, agentMany,
budget, tokens_used, trajectory, bindings, return` with expressions
`$args/$result/$var/$get/$template/$agent/$call/$tokens_used/$trajectory/$sleep`.
**Trust boundary**: a spec is inert data — there is no code mode at all
(`allowCode:true` is rejected; evaluation was removed because S1523 flags
any dynamic-code sink, gated or not).

- `agent(prompt, schema, opts{role,type_name,workspace,model})` →
  `session.create({agent: type_name==="self" ? callCtx.agent : type_name,
  model: resolveTier(model), location: workspaceDir})` → prompt =
  `prompt + "\nReply with ONLY a JSON value conforming to this JSON Schema:\n" + schema`
  → `wait` → `context()` last assistant text → `JSON.parse` + schema check.
  **Finish gate**: parse/validation failure, or empty context ⇒ agent throws
  (workflow fails, mirrors "no finish = workflow fails"); the parsed value is
  the return. **Multi-turn interface**: `agent()` returns a plain value
  (last assistant text, or parsed JSON with a schema) — **not** a callable
  handle; calling the returned value fails. To continue a conversation,
  reuse the session explicitly via `opts.sessionID` on the next `agent()`
  call (the caller must already know that session id, e.g. from
  `swarm_add`); the reuse branch skips session creation.
- Tier resolution `flash_lite|flash|pro|inherit`: `inherit` = coordinator
  session's model via `get(callCtx.sessionID)`. Capital tiers **must not**
  hardcode ids (GT §5): resolve from an operator-declared map stored in
  `run.json` `workflowTiers?: Record<string, MemberModelRef>` (CLI/plugin
  settable); unresolvable tier ⇒ loud workflow failure. 3E owns setting it.
- `parallel(items, fn)`: `Promise.all`; first failure ⇒ `interrupt` all
  in-flight siblings (PROVEN), `wait` them, rethrow. `pipeline`: sequential.
- `with_budget(fn, {max_tokens?, max_agents?, max_seconds?|timeout?})`:
  counters from `session.get().tokens` — `total = input+output+reasoning`
  (**cache excluded**, per GT §8 live-stream semantics, not the SKILL text);
  checked after each completed agent/turn and against wall-clock via racing
  `wait` promises; breach ⇒ interrupt in-flight, throw `BudgetExceeded`
  (script-visible class). `tokens_used()` reads the same counters.
- `trajectory({last?,types?,tools?})` = `context({sessionID: callCtx.sessionID})`
  sliced/filtered (documented divergence: pre-call steps only, as agy).
- `call_tool(name, args)` = `callCtx.tool.call(name, args)` when present
  (surface-proven), else plugin-registry direct dispatch (fallback).
- Return: `waitMsBeforeAsync` (≤10000, agy cap) — if the run exceeds it,
  return `{status:"running", workflowId}` and continue in background;
  `workflow_status{workflowId}` polls. **Background continuation is
  unproven** (§5 risk R1): 3D2's first regression test decides keep-vs-descope
  to synchronous-only with a documented cap; no subagent may assume it.

### 3.5 (3E) Monitor, quota/model surface, CLI, config

Core exports:

```ts
export interface StallContext {
  members: MemberRecord[]; board: BoardMessage[]; doneSeq: number | null; // last coordinator [done] seq, null if none
}
export type StallCause = "unaddressed-result" | "unanswered-mention" | "chain" | "idle";
export interface StallReport {
  stalled: boolean;
  cause?: StallCause;
  waitingOn?: string[];         // member names that can act
  citeSeqs: number[];           // board evidence (#seq)
  sinceSeq: number | null;      // head seq the stall has persisted since
  summary: string;
}
export function detectStall(input: StallContext, options?: { now?: string }): StallReport
export function nextMonitorAlert(input: { report: StallReport; ticksSinceAlert: number; alertsForStall: number; changed: boolean }): { alert: boolean; reason: string }
```

`detectStall` rules (agy swarm_monitor base + shipped-repo extensions #344/#1134/#1237): live = `state !== "killed"`;
watchers = monitor-role members and `monitor`/`monitor-N` names (any role; coordinator included) excluded; stalled ⇔ watchers non-empty ∧
every watcher `waiting|stopped|error` ∧ `doneSeq === null` (or head moved
after it — a post-`[done]` head means new work, re-evaluate). Cause
classification by board scan: newest posts addressed to nobody (no mention
reaches a watcher; coordinators `lastReadSeq` behind head) →
`unaddressed-result`; a `@mention` to a waiting member with no later post
from them → `unanswered-mention` (re-ping target); wait-graph (member A's
brief expects B, B expects A) → `chain`; else `idle`. Pure function — no
clock, no I/O beyond inputs; unit-testable exhaustively.

Plugin/CLI surface:

- `monitor_wait{runId, timeoutMs?}` tool: park-loop (§Q1) re-running
  `detectStall` per slice; on `nextMonitorAlert.alert` posts exactly one
  `@<actor> [stall] <summary> #<seqs>` board message as `monitor`.
  Dormant outcomes return `{outcome:"dormant", reason}` (done posted / no
  live non-monitor members / 5 quiet ticks with nobody working).
- `swarm_models` rendering + `[quota]` board warnings per §Q6; member model
  declaration via `swarm_add.model` / `swarm_update`-less `swarm_model`.
- CLI additions (thin, core-only where the host API is unavailable):
  `teamwork status` member table (from `members.json` + board, §3.1
  receipts); `teamwork monitor <runId>` one-shot `detectStall` print
  (exit 0 = no stall, 3 = stalled — documented); `teamwork kill <runId>
  <member> [--force]` cooperative-flag kill (state write only; the *host*
  interrupt half needs a live plugin session — CLI prints that boundary
  honestly). Workflow driving from CLI: `teamwork workflow <runId> …` is
  **out of band** for 3E (needs a live plugin) — #214's CLI half is
  status/monitor/kill/board; workflow-from-CLI is documented BLOCKED on the
  same basis (no host API for a bare CLI process to run plugin code) with
  the `opencode run --session` path (Q1c) as the supported drive mechanism.
- Config surface (#235): `effort` ⇒ model `variant` selection at
  create/switch (variants are runtime-listed, §Q6 — never hardcoded tier
  ids); `mode`/`sandbox` have no host equivalent in the proven API
  (agent frontmatter permissions + `--auto` govern) — documented degraded,
  no fake flags. No `AGY_*`-style hidden gates are ported.

## 4. Per-issue mapping (owner = implementing subagent; first regression test sketch)

| Issue | Owner | First regression test sketch |
|---|---|---|
| #176 prompts require lifecycle tools | 3D1 | E2E: coordinator prompt drives `swarm_add→board_wait wake→swarm_kill`; assert `members.json` binding dir + board seqs. Unit: every tool named in `agents/*.md` is registered. |
| #177 branch/share claimed, unimplemented | 3B | Unit+E2E: temp repo, `createMemberWorkspace(share)` → distinct dir, own branch, shared `.git`; `branch` → own `.git`; kill removes both. |
| #180 no kill lifecycle | 3D1 | §Q2 protocol test: kill parked member → state `killed`, workspace gone only after land; repeat kill idempotent. |
| #182 brief-first-message vs non-blocking wait | 3C | E2E: task-spawned worker's first `board_wait` returns the brief post as wake (outcome `wake`). |
| #183 projectKey fragments across worktrees | 3B | Unit: main checkout and `git worktree add` linked path yield identical `projectKeyForProjectDir`; v1 store still readable. |
| #184 delivery receipts / undelivered queue | 3A | Unit: post→wait updates `lastReadSeq`; `undeliveredFor` returns exactly the unread wake set; restart (reload) preserves receipts. |
| #185 verifier cannot wake / wrong peer+format | 3C | E2E: verifier parked in `board_wait` wakes on `@verifier check #N`; prompt-lint asserts verifier agent text routes reports to author + `@coordinator [done]`. |
| #186 runs pin no HEAD/branch/dirty | 3B | Unit: `pinRunHead` on detached/dirty repo records sha+`dirty:true`; mid-run branch switch visible via re-pin diff. |
| #187 monitor stall def inverted | 3E | Unit: `detectStall` fixtures — coordinator waiting + workers waiting ⇒ stalled (coordinator NOT excluded); any `working` ⇒ not stalled. |
| #191 verifier cannot locate workspace | 3B | Unit: brief/board member record carries `workspace.path`; satisfied by `members.json` + `swarm_status` output containing the path. |
| #193 README claims unshipped worktrees/DAG | 3B | Doc-grep test (existing pattern): README capability claims ⊆ shipped tools after 3B/3D2 land; update claims in 3B. |
| #206 no wake delivery | 3C | E2E park proof (§Q1b shape) with real `board_wait`: external post wakes parked worker subagent. |
| #208 run_workflow unported | 3D2 | E2E: `workflow_run` script with `parallel(agent×2)` + schema gate; one bad-JSON child ⇒ workflow fails, siblings interrupted (`outcome:"interrupted"` in session records). |
| #210 lifecycle/channels/workspaces prompt-only | 3A | Unit: `addMember/createChannel/subscribeMember` round-trip + reserved names refused; E2E §Q1 harness with channels. |
| #211 permission-deny unverified | 3E | Live-host retest (no model call needed beyond harness): deny mutation asserted *enforced* or claim downgraded in docs to best-effort with loud WARN (current honest state). |
| #212 monitor has no mechanism | 3E | Unit `detectStall`/`nextMonitorAlert` tables + E2E `monitor_wait` posts one `[stall]` then goes quiet on repeat ticks. |
| #213 structured-[done]/quota APIs unreachable | 3E | Unit: `doneMessage` via `board_post` kind paths; `[quota]` warning emitted past declared allowance (fake session seam). |
| #214 CLI read-only dead-end | 3E | CLI tests: `status` member table, `monitor` exit 3 on stalled fixture, `kill` writes flag + prints plugin-boundary note. |
| #232 no swarm lifecycle tools | 3D1 | `swarm_status` table unit over fixture members; tool-registration count test updated (8 → new total). |
| #233 board_wait non-blocking poll | 3C | E2E: `board_wait{timeoutMs:20000}` returns only after external post (elapsed ≥ flip time, outcome `wake`); timeout outcome returns `[]` at deadline. |
| #234 dynamic workflow absent | 3D2 | Same as #208 (single implementation, two tracker issues). |
| #235 no effort/mode/sandbox config | 3E | Unit: effort→variant mapping over runtime `model.list()` fixture; docs assert mode/sandbox degraded-honest (no fake flags). |
| #236 no models listing / tier selection | 3E | Unit: `swarm_models` renders fixture roster incl. variants, quota `unknown`; tier-to-ref resolution refuses undeclared tiers loudly. |
| #237 CLI surface tiny vs agy | 3E | CLI help snapshot test lists new subcommands; each has a fixture-backed test. |
| #238 permission best-effort / narrator | 3E | Live retest merged with #211; narrator `board_post` denial gains a real-host E2E assertion (currently unit-only). |
| #242-remainder @all ping-pong recursion | 3C | Unit+E2E: `@all` wake returns once per seq (receipt dedupe); a member's own `[done]` never re-wakes itself (core own-post rule already; park loop must not re-deliver seq ≤ `lastReadSeq`). |
| #243-residual spawn stripping | 3D1 | Hook test: bound member `sessionID` (any agent name) denied spawn tools; unbound coordinator/default sessions allowed (depth-2 E2E stays green). |
| #244 no cancellation surface | 3D1 | `swarm_kill` on a *working* (mid-tool) member: `interrupted:true`, `wait` settles, registry `killed` (spike `interruptprobe` shape). |
| #245 monitor unimplementable | 3E | = #212/#187 (one mechanism). |
| #246 board_wait poll not park | 3C | = #233 (one implementation). |
| #250 no member lifecycle in core | 3A | §3.1 schema + lifecycle unit suite (add/bind/kill/receipts + corrupt-file fail-closed cases). |
| #252 quota semantics absent | 3E | §Q6 degraded design tests: declared allowance breach → `[quota]` post; `switchModel` keeps `sessionID`+history (fake seam). |

## 5. Risks / open questions (with owners)

- **R1 Background `workflow_run` continuation** (`waitMsBeforeAsync` overrun):
  plugin promise outliving the tool call is unproven. Owner: **3D2** (first
  test decides keep vs synchronous-only descope). Integrator decision needed
  before 3D2 starts if synchronous-only is unacceptable.
- **R2 `session.create({location})` distinct-dir binding** accepted but only
  probed with the project dir itself. Owner: **3B** (first E2E with a real
  worktree dir; fallback = brief-instructed paths, documented).
- **R3 `ctx.worktree.remove` shape unknown** (create returns `{directory}`
  only). Owner: **3B** — default to proven argv removal; adopt API only
  after a remove probe.
- **R4 `fork` semantics**: no proven host fork for plugin-created sessions
  (`session.create` args beyond `agent/model/location` unprobed; CLI `--fork`
  exists only for `opencode run`). Binding is a degraded context-injection
  fallback (§3.4). Owner: **3D1**; if integrators require true fork, BLOCKED
  pending a host probe of extra `create` fields.
- **R5 `session.prompt` while busy** (`delivery:"steer"` observed idle):
  queue-vs-interrupt semantics unprobed. Owner: **3C** (watcher-resume path
  must know whether a prompt to a working member queues or hijacks).
- **R6 Model tier alias resolution** (`flash_lite/flash/pro`): no runtime
  mapping exists on this host; binding is operator-declared `workflowTiers`
  in `run.json`. Owner: **3E** sets the surface, **3D2** consumes it.
- **R7 Transform callback fires repeatedly** (6× observed): registration
  must be idempotent under re-entry; also `workflow_run` background timers
  interacting with unload are unprobed. Owner: **3D1/3D2**.
- **R8 Workspace root placement** (`.teamwork-workspaces/` in-repo vs XDG):
  in-repo chosen here for path locality; needs `.gitignore` handling and a
  verifier-visible path. Owner: **3B** (integrator may overrule before 3B).
- **R9 `projectID` stability across worktrees**: `ctx.location.project.id`
  for a linked worktree was not probed (main-checkout ids only). 3B's
  common-dir key does not depend on it, but `ctx.worktree.*` calls do.
  Owner: **3B**.
- **Integrator decisions required before 3A starts**: (1) single
  `members.json` (this design) vs split files; (2) workspace root placement
  (R8); (3) workflow script language JS-eval-in-plugin vs structured JSON
  spec (§3.4 chooses JS with primitives — highest agy fidelity, highest
  injection surface, same-trust argument documented); (4) `board_wait` cap
  55s (chosen) vs a smaller 25s default — either is safe on proven evidence.

## 6. What is explicitly BLOCKED / degraded (no subagent may invent APIs)

- **Quota numbers from the host: BLOCKED.** No `quota_remaining`/`quota_resets`
  surface exists in `ctx.model.list()`, `opencode models`, `debug`, or
  `stats` (Q6c). Degraded design §Q6 (declared allowances + per-session token
  metering + honest `unknown` rendering) is the binding replacement.
- **True session fork in-plugin: FALLBACK** (context injection, R4).
- **`ctx.worktree.remove`: FALLBACK** to argv git (R3).
- **Workflow-from-bare-CLI: BLOCKED** on live-plugin requirement; supported
  drive path is `opencode run --session <coordinator>` (Q1c PROVEN).
- **Host cron/timers for the monitor: none proven** — monitor tick is the
  park loop + deterministic `detectStall` (Q7), not a schedule service.
- **`progress()` callback semantics** in execute ctx: present, unprobed;
  3C may use it for heartbeats only behind a guarded call.

## 7. Implementation status (appended by Tier 3E-B, 2026-12-22)

Status vocabulary: **landed** = shipped on the integration branch with
tests; **degraded** = shipped in the honest fallback form below;
**blocked** = no host surface (see §6); **pending-3E-A** = implemented by
the parallel Tier 3E-A subagent (`detectStall`/`setWorkflowTier` core +
`monitor_wait` plugin) and lands at integration — Tier 3E-B coded against
those exact contracts, and its two real-core tests are the expected
pre-integration failures (see the 3E-B report).

| Issue | Status | Where / note |
|---|---|---|
| #176 | landed | 3D1 lifecycle tools + 3E-B final prompts + prompt-lint (every `teamwork_*` token in `agents/*.md` ⊆ 18-tool allowlist incl. `monitor_wait`); e2e scenario3 drives coordinator lifecycle on the real host. |
| #177 | landed | 3B `share` (git worktree) / `branch` (clone) workspaces under `.teamwork-workspaces/<runId>/<member>/`. |
| #180 | landed | 3D1 `swarm_kill` land-guard protocol; 3E-B CLI `kill` cooperative-flag half. |
| #182 | landed | 3C blocking `board_wait`; brief-first wake (e2e/unit). |
| #183 | landed | 3B projectKey v2 (git-common-dir) + v1 dual-read. |
| #184 | landed | 3A receipts (`lastReadSeq`) + `undeliveredFor`. |
| #185 | landed | 3C verifier park/wake routing; 3E-B verifier prompt finds workspace via `swarm_status`. |
| #186 | landed | 3B `pinRunHead` (sha/branch/dirty in `run.json`). |
| #187 | pending-3E-A | Stall definition fixed (coordinator included): core `detectStall` in 3E-A; 3E-B landed the corrected monitor prompt + CLI `monitor`. |
| #191 | landed | Member `workspace.path` in registry + `swarm_status` + 3E-B CLI `status` member sublines. |
| #193 | landed | README capability claims rewritten to shipped surface (3B, completed 3E-B). |
| #206 | landed | 3C blocking park wakes parked members (unit + spike-shaped e2e coverage in 3C). |
| #208 / #234 | landed | 3D2 `workflow_run`/`workflow_status`; R1 background continuation PROVEN by e2e scenario4. Records process-local (degraded note). |
| #210 | landed | 3A registry/channels + 3D1 `swarm_channel` tool. |
| #211 | degraded (inconclusive) | 3E-B live probe: narrator shell/board_post never offered/attempted under shipped frontmatter → no mutation evidence; claim stays best-effort (GROUND_TRUTH §9). E2E scenario5 pins the no-narrator-post artifact invariant. |
| #212 / #245 | pending-3E-A | `monitor_wait` park loop + `detectStall`/`nextMonitorAlert` in 3E-A; 3E-B landed monitor prompt rewrite. |
| #213 | landed / pending-3E-A | Structured `[done]` paths landed (2B/3C); `[quota]` emission via 3E-A monitor tick (pending); prompts document both. |
| #214 | landed (3E-B) | CLI `status` member table, `monitor` (exit 3), `kill` (boundary printed); workflow-from-CLI remains blocked (§6). |
| #232 | landed | 3D1 `swarm_status` table + lifecycle set; registration count updated per tier (17 + `monitor_wait` = 18 at integration). |
| #233 / #246 | landed | 3C blocking `board_wait` (one implementation). |
| #235 | degraded | Effort ⇒ model `variant` at create/switch (runtime-listed, no hardcoded ids); `mode`/`sandbox` have no proven host equivalent — documented, no fake flags (3E-B docs/prompts). |
| #236 | landed / pending-3E-A | `swarm_models` live roster with quota `unknown` (3D1); tier declaration via 3E-B CLI `tiers` + 3E-A `setWorkflowTier` (pending). |
| #237 | landed (3E-B) | CLI help snapshot + fixture tests for `monitor`/`kill`/`tiers`. |
| #238 | degraded (inconclusive live) | Narrator `board_post` tool-body denial unit-proven (2B); live retest merged with #211 — frontmatter means no attempt is elicitable, scenario5 pins the artifact invariant instead. |
| #242-remainder | landed | 3C park loop receipt dedupe / own-post rule. |
| #243-residual | landed | 3D1 bound-member spawn denial + frontmatter layer. |
| #244 | landed | 3D1 `swarm_kill` interrupt on working members. |
| #250 | landed | 3A §3.1 schema + lifecycle suite. |
| #252 | degraded / pending-3E-A | Quota numbers blocked (§6); declared allowances + `[quota]` warnings via 3E-A (pending), `unknown` rendering landed (3D1). |

Risk disposition updates: **R1 resolved** (background continuation proven,
scenario4); **R4** fork stays context-injection fallback; **R6** tiers are
operator-declared via CLI `tiers`/`setWorkflowTier` (3E-B CLI landed here).

**Post-merge divergence (Sonar S1523):** `workflow_run` scripts are now
**declarative JSON specs** interpreted by fixed TypeScript (steps/exprs in
§3.4 as amended) — no `Function`/`vm` evaluation at all (`allowCode:true`
fails loudly; retained in schema only so stale callers error clearly).
Consequences vs the original §3.4b design: no try/catch (a failed step fails
the workflow; budget breaches surface as workflow failure, not catchable
values), no arbitrary computation (bindings/exprs only), `agentMany` replaces
`parallel/pipeline` callbacks (per-item text via `$template {{item}}`).

## 208/#234 stay landed-delivered with this documented divergence
