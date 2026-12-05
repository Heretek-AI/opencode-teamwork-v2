# OpenCode 2.4.4 Spike & Baseline Notes

> Descriptive, not normative: this file records how Milestone 1 explored the
> host. It is excluded from the npm tarball and is not part of the 1.0.0
> contract; `AGENTS.md`, `README.md` and `CHANGELOG.md` are authoritative.

Milestone 1 of the `1.0.0` rewrite. Everything below was observed against the
pinned `tests/runtime` toolchain (`@opencode/core@2.4.4`, `@opencode/sdk@2.4.4`,
`@opencode/plugin@2.4.4`, `@opencode/ai@2.4.4`, `effect@4.1.0`) through the real
embedded host in `tests/runtime/harness/load.ts`. No host source was modified.

## 1. How the spike was run

A throwaway Bun script lived at `/tmp/spike-m1.ts` (outside the repository),
imported `tests/runtime/harness/{project,load,tools}.ts`, and registered one
extra plugin with a `permission.hook("evaluate")` and a
`session.hook("context")`. It was run with:

```sh
cd tests/runtime
bun /tmp/spike-m1.ts
# exit 0
```

The host line printed by `load.ts` for every boot:

```text
[l1] @opencode/core=2.4.4 sdk=2.4.4 plugin=2.4.4 ai=2.4.4 effect=4.1.0 host=2.4.4 mode=memory
```

The spike file was deleted after the run and is not part of any commit.
`tests/runtime/node_modules` is not present in a fresh worktree; install it first
with `cd tests/runtime && bun install --frozen-lockfile`.

## 2. `ctx.permission.hook("evaluate")`

Verified against
`tests/runtime/node_modules/@opencode/plugin/dist/promise/permission.d.ts:7-16`:

```ts
export interface PermissionEvaluation {
  readonly sessionID: Session.ID;
  readonly agent?: Agent.ID;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly metadata?: Record<string, unknown>;
  readonly source?: Permission.Source;
  effect: Permission.Effect;          // "allow" | "deny" | "ask"
  message?: string;
}
```

Observed event shape (the spike logged `Object.keys(ev)`; `metadata` and
`source` are present as keys but `undefined` when the host has none, and
`message` is absent until a hook sets it):

```json
{"keys":["sessionID","agent","action","resources","metadata","source","effect"],
 "agent":"m1/leaf","action":"edit","resources":["src/index.ts"],"effect":"allow"}
```

The spike hook set `ev.effect = "deny"` and `ev.message = "..."` for a leaf
role (`m1/leaf`) on `edit` and `subagent`. Results through
`ctx.permission.assert(...)` (the same path `a5-permission-hook.test.ts` uses;
the session was first set to `[{ action: "*", resource: "*", effect: "allow" }]`
so the outcome is the hook's, not the agent markdown's own rule):

```text
spike leaf edit: REJECTED: m1 spike: leaf role is read-only
spike leaf subagent: REJECTED: m1 spike: leaf role is read-only
spike leaf shell (control): RESOLVED (allowed)
team/verifier edit (teamwork hook): REJECTED: team/verifier is restricted during a Teamwork run (edit denied).
team/verifier subagent (teamwork hook): REJECTED: team/verifier is restricted during a Teamwork run (subagent denied).
team/worker edit (control): RESOLVED (allowed)
```

Conclusion: setting `ev.effect = "deny"` on the `evaluate` event blocks `edit`
and `subagent` for a leaf role; `shell` on the same role and `edit` on a
non-read-only role remain allowed. Denying is observable to the caller as a
rejection carrying `ev.message`.

## 3. `ctx.session.hook("context")`

Verified against
`tests/runtime/node_modules/@opencode/plugin/dist/promise/session.d.ts:37-43`:

```ts
export interface SessionContext extends SessionRequest {
  readonly agent: Agent.ID;
  tools: Record<string, { description: string; input: JsonSchema.JsonSchema }>;
}
```

(`SessionRequest` carries `sessionID`, `model`, `system: Array<SystemPart>`,
`messages`, `options`.)

Observed hook event keys from the live run:
`sessionID, model, system, messages, options, agent, tools` — i.e. the `draft`
plus `agent` and `tools`, exactly the shape `SessionContext` declares.

### 3.1 Appending a system part

The spike hook appended `{ type: "text", text: "M1 SPIKE SYSTEM PART: ..." }` to
`event.system` when `event.agent` starts with `team/`, then the spike called the
host's real `SessionModelRequest.primary(...)` (the service the session runner
calls at `rpc-qd412hrd.js:320`) and inspected the prepared request:

```text
event.system after hook (team/worker): [
  {"type":"text","text":"# Your Model\n- Name: Seaglass Alpha Free\n- Provider ID: opencode\n- Model ID: seaglass-alpha-free"},
  {"type":"text","text":"M1 SPIKE SYSTEM PART: injected once for team/* agents."}
]
request.system has spike part: true
```

So a `team/*` context hook can append a `SystemPart`, and the host carries the
mutated `system` array into the prepared model request. The first part in the
list is the host's own `# Your Model` block; the spike part is second.

### 3.2 Does mutating `req.tools` filter tools? — YES

The spike passed two fake tool definitions (`m1_visible`, `m1_hidden`) into
`primary()`. For agent `m1/leaf-filter` the context hook deleted
`event.tools["m1_hidden"]`; for the control run it did not:

```text
event.tools keys: m1_visible,m1_hidden
request.tools names (no filter): m1_visible,m1_hidden

event.tools keys after delete (m1/leaf-filter): m1_visible
request.tools names (filtered): m1_visible
```

Observed result: deleting a key from `event.tools` removes that tool from the
prepared model request. This matches the host implementation:
`PluginHooks.trigger` returns the same event object it passes to callbacks after
awaiting every callback (`rpc-r35yy75s.js:47-54`), and
`SessionModelRequest.prepare` builds its tool list from
`Object.entries(shaped.tools ?? {})` (`rpc-dtc70r11.js:206-214`) and its system
from `shaped.system` (`rpc-dtc70r11.js:239`). Therefore a context hook may
replace `event.tools` with a filtered record and the host honours it; it does
not have to keep every exposed tool. (The 1.0.0 bridge tools can still stay
small either way.)

Caveats: this probe called the host's request-preparation service directly; it
did not make a network/model call. The prepared request object is the same one
the session runner hands to the transport.

## 4. `experimental.subagent_depth`

Source citations verified in the installed tree:

- Default is `1`:
  `tests/runtime/node_modules/@opencode/core/dist/chunks/rpc-25tap7yr.js:16`
  `const limit = latest2(yield* config.entries(), "experimental")?.subagent_depth ?? 1;`
- Top-level `subagent_depth` is rejected/ignored; it must be nested under
  `experimental`: `tests/runtime/node_modules/@opencode/core/dist/chunks/rpc-898wxm5r.js:62`
  `var unsupportedTopLevel = ["logLevel", "server", "subagent_depth", "layout"];`
- The exact refusal string:
  `tests/runtime/node_modules/@opencode/core/dist/chunks/rpc-cqxwbxrg.js:108`
  `` `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.` ``

Live check: the spike created a depth-0 session and a depth-1 child
(`parentID` set), then invoked the real built-in `subagent` tool from the child
through `tests/runtime/harness/tools.ts` `runtimeExecute`. The host config was
written to `<configDir>/opencode.json` before boot (the harness reads that file;
`harness/project.ts:129-135` and `harness/load.ts:125-137`).

Default (no `experimental` key):

```text
[default] config={ "$schema": "https://opencode.ai/config.json", "plugins": [] }
[default] depth-1 session=ses_... parent=ses_...
[default] dispatch from depth-1 session: REJECTED: Subagent depth limit reached (1). Increase "experimental.subagent_depth" to allow nested subagents.
```

With `"experimental": { "subagent_depth": 2 }`:

```text
[depth2] config={ "$schema": "https://opencode.ai/config.json", "plugins": [], "experimental": { "subagent_depth": 2 } }
[depth2] depth-1 session=ses_... parent=ses_...
[depth2] dispatch from depth-1 session: RESOLVED metadata={"sessionID":"ses_...","status":"running"}
```

So the default rejects the second level of
`Sentinel (0) -> Orchestrator (1) -> Worker (2)` with the exact message above;
`experimental.subagent_depth: 2` allows it. Dispatching from depth 0 still
works with the default (that is what the existing `k-subagent-idle` suite does).

Read-only observation of the current machine config: `~/.config/opencode/opencode.json`
contains

```json
"experimental": {
  "todo": true,
  "subagent_depth": 1,
  "location_idle_timeout": "4 hours"
}
```

That file was **not** modified by this milestone. On this host a two-level
dispatch would currently fail until the user sets `subagent_depth` to `2`.

## 5. Baseline at 0.21.2 (recorded, not fixed here)

### 5.1 Typecheck (the brief's exact command)

```sh
cd tests/runtime && bunx tsc --noEmit --strictNullChecks --allowImportingTsExtensions --moduleResolution bundler --module esnext --target esnext --skipLibCheck ../../plugins/opencode-teamwork/index.ts
```

Result: `exit 2`, **45 errors** total (not fixed in this milestone; the 1.0.0
rewrite owns them). Breakdown by code:

| TS code | Count |
|---|---|
| TS2322 | 25 |
| TS2345 | 7 |
| TS2571 | 3 |
| TS2454 | 2 |
| TS2339 | 2 |
| TS2305 | 2 |
| TS18048 | 2 |
| TS2724 | 1 |
| TS2304 | 1 |

By file: `plugins/opencode-teamwork/tools.ts` 29,
`plugins/opencode-teamwork/victory.ts` 10,
`plugins/opencode-teamwork/lemma.ts` 3,
`plugins/opencode-teamwork/tournament.ts` 1,
`plugins/opencode-teamwork/locks.ts` 1,
`plugins/opencode-teamwork/briefing.ts` 1.

First lines of output:

```text
../../plugins/opencode-teamwork/briefing.ts(312,30): error TS2345: Argument of type 'string' is not assignable to parameter of type 'VictoryAuditMode'.
../../plugins/opencode-teamwork/lemma.ts(3060,56): error TS2322: Type 'string | undefined' is not assignable to type 'string'.
```

### 5.2 Runtime suite

```sh
cd tests/runtime && bun run test
# exit 0
 121 pass
 1 skip
 0 fail
 1272 expect() calls
Ran 122 tests across 26 files. [24.32s]
```

### 5.3 `npm test`

```sh
npm test
# exit 0
```

18 script suites (after the outer `test` runner line):
`lint:prompts`, `lint:security`, `test:cost`, `test:catalog`,
`test:subagent-hooks`, `test:tool-schema`, `test:engine`, `test:doctor`,
`test:timeline`, `test:safe-fs`, `test:safe-fs-write`, `test:export`,
`test:auth`, `test:approval`, `test:verify`, `test:attest-input`,
`test:release-consistency`, `test:security`.

Note for later milestones: the first `npm test` run hit a single flaky failure
in `test:safe-fs-write` (`race: append log under a swapped intermediate never
writes outside` -> `inside append log is missing after normalisation`,
48 passed / 1 failed). That suite then passed 3/3 standalone and the full
`npm test` rerun exited 0 with 49/49 in `test:safe-fs-write`. Treat it as a
pre-existing race-test flake, not a 1.0.0 regression.

## 6. Implications for later milestones

- `ctx.permission.hook("evaluate")` is a working code-level guard for `edit` and
  `subagent`; set `ev.effect`/`ev.message` from a role table.
- `ctx.session.hook("context")` can append a system part once for `team/*`
  agents; `SystemPart` is `{ type: "text", text }`.
- Mutating `event.tools` really does filter the model's tool list, so a
  filtered bridge-tool view is possible; keep the bridge surface small anyway.
- `experimental.subagent_depth` must be `2` and must be nested under
  `experimental`; the default `1` blocks the two-level hierarchy.
