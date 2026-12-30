#!/usr/bin/env bash
# Host-side launcher for the agy-sandbox container.
#
# Defaults to the offline deterministic mock backend (compose service
# `sandbox`, network_mode:none). Use --backend magpie for the alias proxy to
# a host magpie instance (`sandbox-magpie`, network_mode:host).
#
# Examples:
#   ./run.sh
#   ./run.sh --model gemini-4-neon -- --model gemini-4-neon --print='/teamwork [skip-interview] Create hello.txt containing hello.'
#   ./run.sh --backend magpie --workspace /tmp/opencode/tw-ws -- --model gemini-4-neon --output-format stream-json --print='/teamwork [skip-interview] Create hello.txt containing hello.'
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../.." && pwd -P) )"

BACKEND="mock"
TEAM_ID=""
TIMEOUT=""
MODEL=""
SCENARIO=""
WORKSPACE=""
AUDIT_TRACES="${REPO_ROOT}/.audit-traces"
RUN_DIR=""
NO_BUILD=0
INTERACTIVE=0
AGY_ARGS=()
RUN_ENV=()

die() {
  echo "ERROR: $*" >&2
  exit 64
}

usage() {
  cat <<'EOF'
usage: run.sh [options] [-- <agy args...>]

options:
  --backend mock|magpie   model backend (default: mock, offline deterministic)
  --team-id ID            trace-agy team id (default: sandbox / sandbox-magpie)
  --timeout SECONDS       trace-agy timeout (default: 120)
  --model ID              agy-side gateway model id (default: gemini-4-neon)
  --scenario FILE         mock scenario JSON (default: scenarios/teamwork-smoke.json)
  --workspace DIR         host workspace mounted at /workspace (default: fresh temp dir)
  --audit-traces DIR      host directory mounted at /audit/.audit-traces (default: <repo>/.audit-traces)
  --run-dir DIR           host run directory holding home/ and workspace/ (default: fresh mktemp)
  --interactive           run the agy TUI in the container (no trace-agy; dump.sh runs on exit)
  --no-build              skip docker compose build and require an existing local image
                          (never builds or pulls implicitly)
  -- <agy args...>        arguments passed to agy (interactive) or through trace-agy.sh
                          (default in entrypoint: --model <id> --output-format stream-json
                           --print='/teamwork [skip-interview] Create hello.txt containing hello.')
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
  --backend)
    [[ "$#" -ge 2 ]] || die "--backend needs a value"
    BACKEND="$2"; shift 2
    ;;
  --backend=*)
    BACKEND="${1#--backend=}"; shift
    ;;
  --team-id)
    [[ "$#" -ge 2 ]] || die "--team-id needs a value"
    TEAM_ID="$2"; shift 2
    ;;
  --team-id=*)
    TEAM_ID="${1#--team-id=}"; shift
    ;;
  --timeout)
    [[ "$#" -ge 2 ]] || die "--timeout needs a value"
    TIMEOUT="$2"; shift 2
    ;;
  --timeout=*)
    TIMEOUT="${1#--timeout=}"; shift
    ;;
  --model)
    [[ "$#" -ge 2 ]] || die "--model needs a value"
    MODEL="$2"; shift 2
    ;;
  --model=*)
    MODEL="${1#--model=}"; shift
    ;;
  --scenario)
    [[ "$#" -ge 2 ]] || die "--scenario needs a value"
    SCENARIO="$2"; shift 2
    ;;
  --scenario=*)
    SCENARIO="${1#--scenario=}"; shift
    ;;
  --workspace)
    [[ "$#" -ge 2 ]] || die "--workspace needs a value"
    WORKSPACE="$2"; shift 2
    ;;
  --workspace=*)
    WORKSPACE="${1#--workspace=}"; shift
    ;;
  --audit-traces)
    [[ "$#" -ge 2 ]] || die "--audit-traces needs a value"
    AUDIT_TRACES="$2"; shift 2
    ;;
  --audit-traces=*)
    AUDIT_TRACES="${1#--audit-traces=}"; shift
    ;;
  --run-dir)
    [[ "$#" -ge 2 ]] || die "--run-dir needs a value"
    RUN_DIR="$2"; shift 2
    ;;
  --run-dir=*)
    RUN_DIR="${1#--run-dir=}"; shift
    ;;
  --interactive)
    INTERACTIVE=1; shift
    ;;
  --no-build)
    NO_BUILD=1; shift
    ;;
  -h | --help)
    usage; exit 0
    ;;
  --)
    shift
    AGY_ARGS=("$@"); break
    ;;
  *)
    die "unknown option '$1' (use --help)"
    ;;
  esac
done

case "$BACKEND" in
mock | magpie) ;;
*) die "--backend must be 'mock' or 'magpie' (got '$BACKEND')" ;;
esac

if [[ -z "$MODEL" ]]; then MODEL="gemini-4-neon"; fi
if [[ -z "$TEAM_ID" ]]; then
  if [[ "$BACKEND" = "magpie" ]]; then TEAM_ID="sandbox-magpie"; else TEAM_ID="sandbox"; fi
fi
if [[ ! "$TEAM_ID" =~ ^[a-z0-9-]+$ ]]; then die "--team-id must match [a-z0-9-]+ (got '$TEAM_ID')"; fi
if [[ -z "$TIMEOUT" ]]; then TIMEOUT="120"; fi
if [[ ! "$TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then die "--timeout must be a positive integer (got '$TIMEOUT')"; fi
if [[ -z "$SCENARIO" ]]; then SCENARIO="$SCRIPT_DIR/scenarios/teamwork-smoke.json"; fi
if [[ ! -f "$SCENARIO" ]]; then die "scenario file not found: $SCENARIO"; fi
SCENARIO="$(cd "$(dirname "$SCENARIO")" && pwd -P)/$(basename "$SCENARIO")"

if [[ -z "$RUN_DIR" ]]; then
  mkdir -p /tmp/opencode
  RUN_DIR="$(mktemp -d /tmp/opencode/agy-sandbox.XXXXXX)"
fi
if [[ ! -d "$RUN_DIR" ]]; then
  mkdir -p "$RUN_DIR"
fi
RUN_DIR="$(cd "$RUN_DIR" && pwd -P)"
if [[ -z "$WORKSPACE" ]]; then
  WORKSPACE="$RUN_DIR/workspace"
fi
mkdir -p "$WORKSPACE" "$RUN_DIR/home" "$RUN_DIR/traces" "$AUDIT_TRACES"
WORKSPACE="$(cd "$WORKSPACE" && pwd -P)"
AUDIT_TRACES="$(cd "$AUDIT_TRACES" && pwd -P)"

export AGY_VERSION="${AGY_VERSION:-1.6.4}"
export AGY_SHA256="${AGY_SHA256:-043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9}"
export AGY_TARBALL_SHA256="${AGY_TARBALL_SHA256:-67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0}"
AGY_SANDBOX_UID="$(id -u)"
AGY_SANDBOX_GID="$(id -g)"
export AGY_SANDBOX_UID AGY_SANDBOX_GID
export AGY_SANDBOX_AUDIT_TRACES="$AUDIT_TRACES"
export AGY_SANDBOX_WORKSPACE_DIR="$WORKSPACE"
export AGY_SANDBOX_HOME_DIR="$RUN_DIR/home"
export AGY_SANDBOX_SCENARIO_FILE="$SCENARIO"
export AGY_SANDBOX_TEAM_ID="$TEAM_ID"
export AGY_SANDBOX_TIMEOUT="$TIMEOUT"
export AGY_SANDBOX_MODEL="$MODEL"
export AGY_SANDBOX_INTERACTIVE="$INTERACTIVE"

SERVICE="sandbox"
COMPOSE=(docker compose -f "$SCRIPT_DIR/compose.yaml")
RUN_FLAGS=()
if [[ "$NO_BUILD" -eq 1 ]]; then
  # Drop the build section and forbid pulls so a missing local image fails
  # instead of silently triggering a Compose build.
  COMPOSE+=(-f "$SCRIPT_DIR/compose.nobuild.yaml")
  RUN_FLAGS+=(--pull never)
fi
if [[ "$BACKEND" = "magpie" ]]; then
  SERVICE="sandbox-magpie"
  COMPOSE+=(--profile magpie)
  # Forward the magpie key only at container runtime; compose.yaml never
  # declares it, so `docker compose config` cannot embed the secret.
  if [[ -n "${AGY_SANDBOX_MAGPIE_KEY+x}" ]]; then
    RUN_ENV+=(-e AGY_SANDBOX_MAGPIE_KEY)
  fi
fi

if [[ "$NO_BUILD" -eq 0 ]]; then
  "${COMPOSE[@]}" build "$SERVICE"
fi

echo "agy-sandbox: backend=$BACKEND model=$MODEL team=$TEAM_ID"
echo "agy-sandbox: workspace=$WORKSPACE"
echo "agy-sandbox: run_dir=$RUN_DIR"
echo "agy-sandbox: audit_traces=$AUDIT_TRACES"

set +e
if [[ "$INTERACTIVE" -eq 1 ]]; then
  echo "agy-sandbox: interactive mode; run /teamwork inside the TUI (state lives in run_dir/home)"
  if [[ "${#AGY_ARGS[@]}" -gt 0 ]]; then
    "${COMPOSE[@]}" run --rm --interactive "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE" "${AGY_ARGS[@]}"
  else
    "${COMPOSE[@]}" run --rm --interactive "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE"
  fi
else
  if [[ "${#AGY_ARGS[@]}" -gt 0 ]]; then
    "${COMPOSE[@]}" run --rm "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE" "${AGY_ARGS[@]}"
  else
    "${COMPOSE[@]}" run --rm "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE"
  fi
fi
rc=$?
set -e

if [[ "$INTERACTIVE" -eq 1 ]] && ! bash "$SCRIPT_DIR/dump.sh" --run-dir "$RUN_DIR" --workspace "$WORKSPACE" --team-id "$TEAM_ID" --audit-traces "$AUDIT_TRACES"; then
  echo "WARN: interactive dump failed; raw data remains under $RUN_DIR" >&2
fi
exit "$rc"
