# agy-sandbox

Run pinned `agy` 1.6.4 in **Enterprise Gateway mode** inside a container with
a local model backend. Used for repeated dynamic analysis of `/teamwork`
without an Antigravity account, Google quota, or DNS/CA spoofing.

## Why gateway mode

Phase 0 live check (2026-12-26, agy 1.6.4, isolated `$HOME`, local mock):

- `AGY_LLM_GATEWAY_URL` + `AGY_LLM_GATEWAY_API_KEY` +
  `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai` → `authMethod=gateway`, no Google
  account, and `/teamwork` **is expanded**:
  - stdout init carries `"expanded_commands":[{"name":"teamwork","type":"system"}]`
  - log line: `Print mode: expanded slash command "teamwork" (system)`
  - the model request has the `<TEAMWORK>` metadata telling the top-level
    agent to call `invoke_subagent` with `TypeName: "teamwork"`
  - that call spawns a second conversation whose request carries the 49 KB
    Sentinel/teamwork system prompt and teamwork tools.
- `modelProvider: "gemini"` + `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`
  does **not** expand `/teamwork`: no `expanded_commands`, no `<TEAMWORK>`
  metadata, and `/teamwork …` goes to the model as literal user text.

The sandbox defaults to the recognised builtin id `gemini-4-neon` as the
agy-side model id, so the full builtin profile applies (65,536 max output
tokens, thinking enabled with `thinkingLevel: "HIGH"`). A custom `--model ID`
sets `AGY_LLM_GATEWAY_MODELS` inline; on pinned agy 1.6.4 a recognized-family
custom id (e.g. `gemini-custom-probe`) sends `maxOutputTokens: 65535` with
`thinkingConfig {includeThoughts: true, thinkingBudget: 4096}` and no
`not a recognized model family` / 4096-cap warning. An inline-listed custom id
outside a recognized family (e.g. `acme-custom`) still gets the documented
4096-token cap + no-thinking fallback (`includeThoughts: false`,
`thinkingBudget: 0`) and logs the family-cap warning (`Resolving models from
Tier 1 (Inline models.list)`; `"acme-custom" is not a recognized model
family`). The 65,535 profile is thus limited to recognized-family custom ids,
not every inline custom id. A tiny alias proxy maps the agy-side id to the
actual backend.

## Quick start (offline deterministic mock)

Requires Docker + Docker Compose. Run from `contrib/agy-sandbox`:

```bash
./run.sh
```

What it does:

1. Builds the image (Ubuntu 24.04 + pinned agy 1.6.4, sha256
   `043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9`,
   verified during build). `AGY_VERSION`, `AGY_SHA256` and
   `AGY_TARBALL_SHA256` are passed as Compose/Docker build args (and drive
   the `agy-sandbox:<version>` tag); override all three together so the
   tag, archive checksum and verified binary stay in sync.
2. Starts `mock_gateway.py` on `127.0.0.1:8787` with
   `scenarios/teamwork-smoke.json` (no external network;
   Compose service uses `network_mode: none`).
3. Runs the repo's **changed** `.audit-traces/bin/trace-agy.sh` inside the
   container with `--gateway-model gemini-4-neon` and the default prompt
   `/teamwork [skip-interview] Create hello.txt containing hello.`.
4. Prints the fresh run directory and writes a normal trace bundle to
   `<repo>/.audit-traces/sandbox/<run-id>/`.

The smoke scenario scripts two model responses:

1. `functionCall invoke_subagent` with `TypeName: "teamwork"` (spawns the
   teamwork subagent).
2. A text acknowledgement (fallback text handles later turns).

Expected bundle contents:

- `stdout.log` / `stream.jsonl`: `expanded_commands: ["teamwork"]`,
  `invoke_subagent` subagent step with the spawned conversation id, final
  `result` status `SUCCESS`.
- `agent-traces/.agy-sandbox/mock-requests.jsonl`: full model request bodies
  (headers redacted), including the top-level `<TEAMWORK>` metadata and the
  teamwork subagent's Sentinel system prompt/tools.
- `agent-traces/gemini-conversations/*.db` and
  `agent-traces/gemini-brain/*`: both conversations and transcripts.
- `command.json`: `model_lock.mode = "gateway-model"`, `gateway` provenance
  (model/url_set/wire_protocol; the API key is never recorded), agy sha256.
- `state-snapshot/`, `fs-diff.patch`, `MANIFEST.sha256`, `skipped-files.log`.

The workspace is a disposable temp directory (`run.sh` prints it). The
container `HOME` (`<run>/home`) is fresh per run, so the host `~/.gemini` is
never touched.

## Options

```text
./run.sh [options] [-- <agy args...>]

--backend mock|magpie   model backend (default: mock, offline deterministic)
--team-id ID            trace-agy team id (default: sandbox / sandbox-magpie)
--timeout SECONDS       trace-agy timeout (default: 120)
--model ID              agy-side gateway model id (default: gemini-4-neon)
--scenario FILE         mock scenario JSON (default: scenarios/teamwork-smoke.json)
--workspace DIR         host workspace mounted at /workspace (default: fresh temp dir)
--audit-traces DIR      host directory mounted at /audit/.audit-traces (default: <repo>/.audit-traces)
--run-dir DIR           host run directory holding home/ and workspace/ (default: fresh mktemp)
--no-build              skip docker compose build and require an existing local
                        image (never builds or pulls implicitly)
-- <agy args...>        arguments passed to agy through trace-agy.sh
```

Passing no args after `--` uses the entrypoint default
(`--model <id> --output-format stream-json --print='/teamwork [skip-interview] Create hello.txt containing hello.'`).
Any agy args must include an explicit `--model` equal to `--model` because
`trace-agy.sh` requires an exact gateway-model match.

## Optional magpie profile

The container can proxy to a magpie routing group instead of the mock. The
agy-side id stays `gemini-4-neon`; `alias_proxy.py` maps it to
`group/agy-teamwork` (including GET `/v1beta/models/<id>` info paths), strips
client credential headers, swaps in the magpie key, streams SSE back, and
records every request as JSONL for the bundle (an in-flight request record is
written as soon as it is received, before waiting on the upstream).

A routing group alias can be created once on the host:

```bash
magpie group add agy-teamwork \
  models=opencode-zen-free/deepseek-v4.1-flash-free,opencode-go/deepseek-v4.1-flash-free,opencode-zen-free/muse-ember-1.1-free \
  routing=order
magpie group agy-teamwork
```

Then run:

```bash
./run.sh --backend magpie
# or a short explicit prompt:
./run.sh --backend magpie --no-build -- --model gemini-4-neon \
  --output-format stream-json --print='Reply with exactly: PONG'
```

`--backend magpie` uses Compose `network_mode: host` so the container's alias
proxy reaches host magpie at `http://127.0.0.1:3425` (magpie binds loopback
only). Overrides: `AGY_SANDBOX_MAGPIE_URL`, `AGY_SANDBOX_MAGPIE_MODEL`
(default `group/agy-teamwork`), `AGY_SANDBOX_MAGPIE_KEY` (default
`magpie-agy`; pass secrets via the host environment, never commit them).
`compose.yaml` does not declare the key: `run.sh` forwards it only at runtime
with `docker compose run -e AGY_SANDBOX_MAGPIE_KEY` (direct Compose users must
pass the same `-e`). The entrypoint moves the key to an anonymous pipe fd,
`alias_proxy.py --upstream-key-stdin` reads it from stdin (never argv), and the
key is absent from the proxy/agy environment before agy or the trace harness
starts. Verify with `magpie groups`; do not put the key in the image.

The proxy request log lands at
`<workspace>/.agy-sandbox/proxy-requests.jsonl` and is captured in the
bundle. This profile still uses the pinned unmodified agy and the trace
harness.

## Interactive TTY session and dump

For a user-driven `/teamwork` run, use `--interactive` from your terminal:

```bash
./run.sh --interactive --backend magpie --no-build \
  --workspace /tmp/opencode/tw-session/workspace \
  --run-dir /tmp/opencode/tw-session \
  --team-id teamwork-live
```

- Entrypoint starts the chosen backend (mock or magpie alias proxy), then runs
  `agy --model gemini-4-neon` in the container TUI (any args after `--` are
  forwarded; `--model` is added only when absent).
- Type `/teamwork ...` in the TUI. The workspace (`/workspace`) and isolated
  home (`/sandbox/home`) are bind-mounted on the host under `--run-dir`, so
  live state/logs can be monitored from outside the container:
  `<run-dir>` → `home/.gemini/antigravity-cli/log/cli-*.log`, brain
  transcripts, conversations, and
  `<workspace>/.agy-sandbox/{proxy,mock}-requests.jsonl`.
- When agy exits, `run.sh` calls `dump.sh` and writes a unique
  `<repo>/.audit-traces/<team-id>/<timestamp>-<suffix>-interactive-dump.tar.gz`
  (+ `.sha256`) containing `home/` (excluding `home/.cache`, `home/.local`,
  and `home/.npm` by default), `workspace/` and
  `interactive-dump.meta.json`. Temp/meta paths are unguessable mktemp files
  opened without following symlinks, and re-runs with an explicit `--output`
  inside the archived workspace exclude the previous archive and digest. Pass `--include-caches` to include those
  cache/npm/.local directories, or `--skip-workspace` to omit `workspace/`;
  `dump.sh --workspace DIR` archives a custom workspace outside the run dir
  as `workspace/` (run.sh passes `--workspace` through). Run
  `dump.sh --run-dir DIR` manually if needed (see `dump.sh --help`).
- Interactive mode cannot run through `trace-agy.sh` (which captures
  non-interactive stdio), so it produces a dump archive rather than a
  MANIFEST trace bundle. Keep dumps local (they contain raw state/workspace).

## Scenarios

`mock_gateway.py` speaks the Gemini gateway protocol used by agy in
`genai` mode (`/v1beta/models`, `:generateContent`,
`:streamGenerateContent?alt=sse`, `:countTokens`) plus basic OpenAI
`/v1/chat/completions` and `/v1/models`. Routes are matched exactly
(prefixes, trailing/double slashes, and extra colon segments return 404
without consuming scenario responses), GenAI inference/countTokens routes
reject model ids absent from the scenario `models` list with 404 without
consuming a scripted response, scenario entries are shape-validated at
startup including nested `parts[].text`/`parts[].functionCall` fields
(malformed entries fail fast), and request-time scenario errors return a
logged HTTP 500 instead of crashing the handler. Both backends answer `/healthz` with
their backend id (`mock`/`magpie`) and the entrypoint verifies that identity
plus the started backend PID before running agy.

Scenario JSON:

```json
{
  "models": ["gemini-4-neon"],
  "responses": [
    { "parts": [{ "functionCall": { "name": "invoke_subagent", "args": { "TypeName": "teamwork", "Role": "Teamwork Team", "Prompt": "[skip-interview] task" } } }] },
    { "text": "next response" }
  ],
  "fallback": { "text": "fallback" }
}
```

Each generation request consumes the next `responses` entry (inference
requests only; model-list GETs are logged but do not advance the sequence),
then `fallback`. Responses support raw Gemini `parts` (text/functionCall),
plain `text`, and `finishReason`. Mount a custom scenario with
`--scenario FILE` or edit the baked `scenarios/teamwork-smoke.json`.

## Trace harness extension

`.audit-traces/bin/trace-agy.sh` now supports:

```text
--gateway-model MODEL
```

- Requires `AGY_LLM_GATEWAY_URL` to be set; rejects otherwise before spawn
  (no silent non-gateway fallback).
- Requires the pre-prompt `--model` value to equal `MODEL` exactly; rejects
  mismatches and the implicit helium fallback. Empty/whitespace values are
  rejected (exit 64).
- Accepts with `model_lock.mode = "gateway-model"` and records `gateway`
  provenance in `command.json` (`model`, `url_set`, `wire_protocol`); env
  var names remain recorded with values redacted.
- Existing exact `gemini-helium-medium` and `--allow-helium-tier` lock modes
  are unchanged.

## Isolation and safety

- No Google account, OAuth token, or Google endpoint is used in gateway
  mode; mock profile runs with `network_mode: none`.
- No DNS spoofing and no custom root CA needed for the local HTTP mock or
  loopback magpie proxy. A real HTTPS gateway remains supported through the
  CLI's documented `AGY_LLM_GATEWAY_CA_CERT` / `caCertPath` (do not bake
  secrets or private keys into the image).
- The agy binary is pinned by sha256 and never patched; every run records its
  hash in `command.json`. Keep this harness offline/local for analysis.

## Audit pin vs live host drift (#1427)

The sandbox keeps the **audited 1.6.4 tarball pin** (`AGY_VERSION=1.6.4`, sha256 `043f28fe…132c9b9`) immutable for reproducible evidence. During audit cycle `2026-12-29-r1` the live host binary auto-updated to 1.6.5 (`effda636…`, BuildID `c902d4f6…`); Wave-2 semantics were re-confirmed on 1.6.5 and recorded in `docs/GROUND_TRUTH.md` §1. Deliberate decision: do not bump the sandbox tarball pin to an unverified hash; disable host auto-update for reproducible audits (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) and record any future drift as a dated pin-bump decision.
