# opencode-sandbox

Repeatable, isolated Docker test and capability-mapping harness for
`@heretek-ai/opencode-teamwork-v2`, mirroring `contrib/agy-sandbox/`.

It proves the shipped artifacts (`dist/plugin/index.js`, `dist/cli/index.js`,
and the five `agents/*.md` prompts) load and work against pinned OpenCode
v2.6.7 + Bun 1.4.4 with no host config leakage, external network access, or
LLM spend (Tiers 0/1), and can map live model capability through a host Magpie
routing group (Tier 2) into per-scenario trace bundles plus a consolidated
`report.json` / `report.md` scorecard.

## Requirements

- Docker with Docker Compose v2 (`docker compose`)
- Host `bun install` + `bun run build` once in the repository checkout (the
  image mount is read-only; entrypoint copies `dist/plugin/index.js` and
  `dist/cli/index.js` and falls back to `bun build /repo/src/...` if `dist/`
  is absent). `--no-build` only skips the **Docker image** build; refresh
  `dist/` on the host after source edits.
- Host Python 3.9+ for the unit tests (`tests/unit/opencode-sandbox.test.ts`)
  and for `dump.sh` on the host after `--interactive` runs; Docker runs
  Python 3 inside the image.

## Quick start (offline deterministic mock)

From the repository root:

```bash
./contrib/opencode-sandbox/run.sh --tier 0,1
```

First run builds `opencode-sandbox:2.6.7` from Ubuntu 24.04 with pinned,
checksum-verified release assets:

- OpenCode `v2.6.7` (`opencode-linux-x64.tar.gz`, sha256
  `528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217`)
- Bun `1.4.4` (`bun-linux-x64.zip`, sha256
  `bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c`)

The mock service runs with `network_mode: none`. What happens inside:

1. `entrypoint.sh` stages the built plugin to
   `/workspace/.opencode/plugins/teamwork.js`, copies the five agents by name
   to `/workspace/.opencode/agents/`, installs `dist/cli/index.js` as
   `/sandbox/bin/opencode-teamwork`, generates `/workspace/opencode.json`
   (OpenCode v2 plural `providers` schema with
   `@opencode/ai/providers/openai-compatible`, `settings.baseURL` at
   `http://127.0.0.1:8787/v1`, and explicit `models.mock-swarm`), and creates
   an initial git commit in `/workspace`. A baseline snapshot is saved under
   `/sandbox/template/workspace` and restored before every scenario.
2. `mock_openai_gateway.py` listens on `127.0.0.1:8787` (offline) and speaks
   `/v1/chat/completions` (JSON + SSE, including `tool_calls`), `/v1/models`
   and `/healthz`.
3. `suite_runner.py` runs every selected tier, writes one self-contained bundle
   per scenario under
   `/audit/.audit-traces/<team-id>/<run-id>/scenarios/<scenario-id>/`, then
   writes `report.json`, `report.md`, and a top-level `MANIFEST.sha256`.
4. `run.sh` prints the host paths. Audit traces land in
   `<repo>/.audit-traces/<team-id>/<run-id>/` (gitignored); the ephemeral
   container home/workspace live under a fresh `/tmp/opencode/...` run dir.

Verify a bundle:

```bash
cd .audit-traces/<team-id>/<run-id>
sha256sum -c MANIFEST.sha256
```

## Options

```text
./run.sh [options] [-- <suite_runner/opencode args...>]

--backend mock|magpie   model backend (default: mock, offline deterministic)
--tier LIST             comma-separated tiers (0,1,2; default 0,1 mock / 2 magpie)
--team-id ID            audit-traces team id (lowercase a-z, 0-9, -)
--timeout SECONDS       default per-scenario timeout (90 mock / 120 magpie)
--model ID              Magpie upstream model/group (default group/opencode-teamwork;
                        sandbox-side model id remains mock-swarm for both backends)
--workspace DIR         host workspace mounted at /workspace (default fresh temp dir)
--audit-traces DIR      host directory mounted at /audit/.audit-traces
--run-dir DIR           host run dir holding home/ and workspace/ (default fresh mktemp)
--interactive           run the OpenCode TUI in the container; dump.sh runs on exit
--no-build              require an existing local image (compose.nobuild.yaml + --pull never)
-- <args...>            passed to suite_runner.py (e.g. --scenario t1-core-tools)
```

Examples:

```bash
# Offline Tier 0+1 without rebuilding the image after dist/ refresh
./contrib/opencode-sandbox/run.sh --tier 0,1 --no-build

# One Tier 1 scenario
./contrib/opencode-sandbox/run.sh --tier 1 --no-build -- --scenario t1-core-tools

# Live model capability scorecard through host Magpie
OPENCODE_SANDBOX_MAGPIE_KEY=<key> ./contrib/opencode-sandbox/run.sh \
  --backend magpie --tier 2 --no-build --model group/opencode-teamwork

# Single live scenario
OPENCODE_SANDBOX_MAGPIE_KEY=<key> ./contrib/opencode-sandbox/run.sh \
  --backend magpie --tier 2 --no-build -- --scenario t2-core-tools
```

## Tiers and scenarios

### Tier 0 — Boot (no model)

Built-in checks in `suite_runner.py`:

- `t0-plugin-load` — `opencode debug agents --standalone --log-level debug
  --print-logs` lists the five swarm agents (modes pinned, no bogus `README`
  agent), logs `loading plugin`/`teamwork.js`, `[teamwork] registered 26
  tools`, and both hook registrations (`permission hook (evaluate)` + `tool
  hook (execute.before)`), with no `failed to load plugin` or degraded WARN.
- `t0-plugin-only-agents` — plugin copied alone (no `.opencode/agents`
  directory) still exposes all five swarm agents through `agent.transform`; proves
  installing the plugin alone installs the agents.
- `t0-cli-doctor` — staged `opencode-teamwork doctor` exits 0.

### Tier 1 — Deterministic contract/tools matrix (offline mock)

`scenarios/t1-*.json` covers all 26 `teamwork_*` tools, swarm lifecycle,
`share` workspaces, swarm controls/title/channels/model/prompt/status/kill,
tool-body denials, declarative workflows, and CLI lifecycle/doctor. The mock
backend is required for Tier 1; running Tier 1 with `--backend magpie` marks
those scenarios `SKIPPED`.

Scenario schema (`scenarios/*.json`):

```json
{
  "id": "t1-swarm-lifecycle",
  "tier": 1,
  "capability": "swarm-lifecycle",
  "description": "Coordinator creates run, spawns worker, receives [done], kills worker cleanly.",
  "agent": "coordinator",
  "prompt": "Create a teamwork run and delegate a smoke task to worker alpha.",
  "timeout_seconds": 120,
  "models": ["mock-swarm"],
  "routes": [
    {
      "id": "coordinator",
      "match": { "systemContains": "You are the swarm **coordinator**" },
      "responses": [
        { "tool_calls": [{ "name": "teamwork_run_create", "arguments": { "goal": "smoke" } }] },
        { "tool_calls": [{ "name": "teamwork_swarm_add", "arguments": { "runId": "{{runId}}", "name": "alpha", "brief": "Post [done]." } }] }
      ]
    },
    {
      "id": "worker",
      "match": { "systemContains": "You are a swarm **worker**" },
      "responses": [
        { "tool_calls": [{ "name": "teamwork_board_post", "arguments": { "runId": "{{runId}}", "from": "{{memberName}}", "kind": "done", "text": "[done] brief=#1 done" } }] },
        { "text": "Worker finished." }
      ]
    }
  ],
  "fallback": { "text": "Scenario fallback response." },
  "assertions": {
    "exit_code": 0,
    "required_tools": ["teamwork_run_create"],
    "ordered_tools": ["teamwork_run_create"],
    "forbidden_tools": [],
    "expect_files": [],
    "expect_xdg_files": ["run.json", "board.jsonl"],
    "expect_board_contains": [],
    "expect_stderr_absent": ["failed to load plugin", "[teamwork] WARN: tool registration degraded"]
  }
}
```

- `routes[]` are matched top-to-bottom (`systemContains`, optional
  `userContains`/`modelEquals`) with an independent sequential cursor per
  route, so concurrent coordinator/worker/subagent sessions never race a
  single global response index. Flat `responses[]` remain supported
  (backward-compatible single cursor) followed by `fallback`.
- Response entries accept `text`, `tool_calls: [{name, arguments}]`,
  optional `id`, and optional `finish_reason`. String arguments may use
  placeholders resolved from prior tool results or the prompt metadata:
  `{{runId}}`, `{{workflowId}}`, `{{memberName}}`, any latest tool-result
  field, or `{{tool:<toolName>:<dotted.path>}}`.
- `t1-cli-*.json` scenarios may use `"command": [...]` or `"commands":
  [[...], ...]` (argv lists only; `{runId}` substitutes the runId parsed
  from an earlier command's output). Additional optional assertions:
  `expect_xdg_absent_files`, `expect_stdout_contains`,
  `expect_last_command_stdout_contains` (checks only the final command's
  stdout), `expect_tool_output_contains`, `expect_successful_tools` (each
  named tool must have a non-`ERROR:` completed result),
  `expect_tool_outputs` (`{tool: [substrings]}` checked against that tool's
  own latest output), and `expect_tool_paths_absent`
  (`{tool: "dotted.path"}` asserting a path extracted from the latest JSON
  result no longer exists).
- OpenCode is invoked with `opencode run --standalone --auto --agent <agent>
  --format json --title <scenario-id> <prompt>`; `--title` suppresses the
  auxiliary title-generation model request so deterministic cursors stay
  aligned.

### Tier 2 — Live model capability mapping (Magpie backend)

`scenarios/t2-*.json` contains autonomous live-model evaluations plus
`t2-runtime-e2e.json` (`"runner": "runtime-test"`), which mirrors the
repository into the writable scenario directory, symlinks `/repo/node_modules`,
writes the sandbox provider config into the scenario `XDG_CONFIG_HOME`, and
runs `bun test tests/e2e/runtime.test.ts` against the live Magpie backend.

Stage semantics in the scorecard:

- `PASS`: all assertions passed.
- `DEGRADED`: Tier 2 only — process exited as expected, but a positive
  capability assertion (required/ordered tool, expected file/XDG/board entry)
  was not met.
- `FAIL`: process error/timeout, exit-code mismatch, forbidden tool called,
  forbidden stderr line present (Tier 0/1 any assertion failure is `FAIL`, and
  the runtime-test bridge classifies nonzero Bun execution exits as `FAIL`
  rather than a capability miss).
- `SKIPPED`: selected tier incompatible with the backend. `--scenario` filters
  (built-in Tier 0 ids such as `t0-plugin-load` or catalog scenario ids) are
  validated up front and restrict both Tier 0 checks and catalog scenarios:
  unknown ids or ids outside the selected `--tier` values are configuration
  errors (exit 2).

## Magpie profile and key isolation

`--backend magpie` runs Compose service `sandbox-magpie` with
`network_mode: host` so the in-container alias proxy reaches host Magpie at
`http://127.0.0.1:3425` (override with `OPENCODE_SANDBOX_MAGPIE_URL`).
`openai_alias_proxy.py` rewrites the JSON request body `model` from
`mock-swarm` to the upstream group/model (`--model` / default
`group/opencode-teamwork`), strips client credential headers, swaps in the
Magpie bearer key, streams SSE back, and records each request's pending and
completion entries as redacted JSONL (`proxy-requests.jsonl`); the pending
entry is written before waiting on upstream so timeout bundles still expose the
in-flight request.

Key isolation contract:

- `compose.yaml` **never declares** `OPENCODE_SANDBOX_MAGPIE_KEY`.
- `run.sh` forwards it only at runtime with `docker compose run -e
  OPENCODE_SANDBOX_MAGPIE_KEY` (name only; value never enters Compose config
  or argv).
- `entrypoint.sh` moves the value into an anonymous pipe fd 3, unsets it,
  re-execs itself with a clean environment, reads the key from fd 3, and
  feeds `openai_alias_proxy.py --upstream-key-stdin` over stdin. The proxy
  reads it from stdin only, so it never appears in `/proc/<pid>/cmdline`,
  `/proc/<pid>/environ`, logs, or argv.
- No secrets, Magpie keys, or host `~/.config/opencode` state are baked into
  the image.

`redaction.py`, `request_body.py`, and `sandbox_paths.py` are byte-identical
copies of the `contrib/agy-sandbox/` modules (pinned by unit test).

## Interactive TTY and dump

```bash
./contrib/opencode-sandbox/run.sh --interactive --no-build \
  --run-dir /tmp/opencode/my-session \
  --team-id interactive-demo
```

Entrypoint starts the selected backend, then runs `opencode --standalone`
in `/workspace` (any args after `--` are forwarded; `--standalone` is added
when absent). When the TUI exits, `run.sh` runs `dump.sh` and writes
`.audit-traces/<team-id>/<timestamp>-<token>-interactive-dump.tar.gz` plus a
`.sha256` sidecar containing `home/` (excluding `home/.cache`, `home/.local`,
`home/.npm` by default; `--include-caches` opts in), `workspace/`, and
`interactive-dump.meta.json`. Pass `--skip-workspace` to omit the workspace.

## Report and bundle layout

```text
<run-dir>/
  report.json
  report.md
  MANIFEST.sha256                 # sha256sum -c from <run-dir>
  scenarios/<scenario-id>/
    scenario.json                 # input scenario (or built-in descriptor)
    command.json                  # argv, cwd, backend/model, exit, duration, env summary
    stdout.log
    stderr.log
    stream.jsonl                  # OpenCode --format json JSONL (agent scenarios)
    model-requests.jsonl          # slice of mock/proxy redacted request log for this scenario
    tool-events.json              # parsed tool calls (agent scenarios)
    xdg-tree.txt                  # files under the scenario XDG root
    xdg-teamwork/                 # copied small teamwork store artifacts (run/board/members/view/plan)
    result.json                   # full scenario record
    MANIFEST.sha256
```

`report.json` provenance fields: `opencode_version`, `opencode_sha256`,
`bun_version`, `plugin_sha256`, `backend`, `model`, `upstream_model`,
`git_sha`, `timestamp_utc`. Each scenario record carries `id`, `tier`,
`capability`, `status`, `duration_ms`, `turns`, `prompt_tokens`,
`completion_tokens`, `tools_called`, `assertion_failures`,
`bundle_relpath`. `report.md` groups the capability matrix by
`Tier 0 Boot`, `Tier 1 Contract/Tools`, and `Tier 2 Live Model Evals` with
pass/degraded/fail/skipped counts and latency/token totals.

The suite exits 0 when the report is emitted with no `FAIL` scenarios
(`DEGRADED`/`SKIPPED` allowed), 1 when any scenario fails, 2 on runner/config
errors.

## Tests

```bash
bun test tests/unit/opencode-sandbox.test.ts
bun run check
```

The unit suite runs without Docker, network, or LLM spend and covers the mock
gateway routes/cursors/SSE/redaction, proxy rewrite/stream/key stdin
isolation/502, bundle/scorecard/runner helpers, compose/Dockerfile/run.sh/
entrypoint/dump contracts, byte-identical shared modules, and Tier 1 tool
coverage. Offline Docker validation is
`./contrib/opencode-sandbox/run.sh --tier 0,1 --no-build` (expects 12/12 PASS
and a MANIFEST-valid bundle).
