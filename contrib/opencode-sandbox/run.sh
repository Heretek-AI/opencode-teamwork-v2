#!/usr/bin/env bash
# Host-side launcher for the opencode-sandbox container.
#
# Defaults to the offline deterministic mock backend (compose service
# `sandbox`, network_mode:none) running Tier 0 boot checks and the Tier 1
# deterministic scenario matrix. Use --backend magpie for the OpenAI alias
# proxy to a host Magpie routing group (`sandbox-magpie`, network_mode:host).
#
# Examples:
#   ./run.sh --tier 0,1
#   ./run.sh --backend magpie --tier 2 --no-build
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../.." && pwd -P) )"

readonly MAGPIE="magpie"
BACKEND="mock"
TIER=""
TEAM_ID=""
TIMEOUT=""
MODEL=""
WORKSPACE=""
AUDIT_TRACES="${REPO_ROOT}/.audit-traces"
RUN_DIR=""
NO_BUILD=0
INTERACTIVE=0
SANDBOX_ARGS=()
RUN_ENV=()

die() {
  echo "ERROR: $*" >&2
  exit 64
}

usage() {
  cat <<'EOF'
usage: run.sh [options] [-- <suite_runner/opencode args...>]

options:
  --backend mock|magpie   model backend (default: mock, offline deterministic)
  --tier LIST             comma-separated tiers to run (0,1,2; default 0,1 for
                          mock, 2 for magpie)
  --team-id ID            audit-traces team id (default: sandbox / sandbox-magpie)
  --timeout SECONDS       default per-scenario timeout (default: 90 mock, 120 magpie)
  --model ID              magpie upstream model/group (default: group/opencode-teamwork;
                          the sandbox-side model id remains mock-swarm)
  --workspace DIR         host workspace mounted at /workspace (default: fresh temp dir)
  --audit-traces DIR      host directory mounted at /audit/.audit-traces (default: <repo>/.audit-traces)
  --run-dir DIR           host run directory holding home/ and workspace/ (default: fresh mktemp)
  --interactive           run the OpenCode TUI in the container (no suite; dump.sh runs on exit)
  --no-build              skip docker compose build and require an existing local image
                          (never builds or pulls implicitly)
  -- <args...>            passed to suite_runner.py (non-interactive) or opencode
                          (interactive)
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
  --tier)
    [[ "$#" -ge 2 ]] || die "--tier needs a value"
    TIER="$2"; shift 2
    ;;
  --tier=*)
    TIER="${1#--tier=}"; shift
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
    SANDBOX_ARGS=("$@"); break
    ;;
  *)
    die "unknown option '$1' (use --help)"
    ;;
  esac
done

case "$BACKEND" in
mock | "$MAGPIE") ;;
*) die "--backend must be 'mock' or 'magpie' (got '$BACKEND')" ;;
esac

if [[ -z "$TIER" ]]; then
  if [[ "$BACKEND" = "$MAGPIE" ]]; then TIER="2"; else TIER="0,1"; fi
fi
if [[ ! "$TIER" =~ ^[0-2](,[0-2])*$ ]]; then
  die "--tier must be a comma-separated list of 0, 1, 2 (got '$TIER')"
fi
if [[ -z "$TEAM_ID" ]]; then
  if [[ "$BACKEND" = "$MAGPIE" ]]; then TEAM_ID="sandbox-magpie"; else TEAM_ID="sandbox"; fi
fi
if [[ ! "$TEAM_ID" =~ ^[a-z0-9-]+$ ]]; then
  die "--team-id must match [a-z0-9-]+ (got '$TEAM_ID')"
fi
if [[ -z "$TIMEOUT" ]]; then
  if [[ "$BACKEND" = "$MAGPIE" ]]; then TIMEOUT="120"; else TIMEOUT="90"; fi
fi
if [[ ! "$TIMEOUT" =~ ^[0-9]+$ ]] || [[ "$TIMEOUT" -lt 1 ]]; then
  die "--timeout must be a positive integer (got '$TIMEOUT')"
fi
if [[ -z "$MODEL" ]]; then
  if [[ -n "${OPENCODE_SANDBOX_MAGPIE_MODEL:-}" ]]; then
    MODEL="$OPENCODE_SANDBOX_MAGPIE_MODEL"
  else
    MODEL="group/opencode-teamwork"
  fi
fi
if [[ -z "${OPENCODE_SANDBOX_MODEL:-}" ]]; then
  OPENCODE_SANDBOX_MODEL="mock-swarm"
fi

if [[ -z "$RUN_DIR" ]]; then
  mkdir -p /tmp/opencode
  RUN_DIR="$(mktemp -d /tmp/opencode/opencode-sandbox.XXXXXX)"
fi
if [[ ! -d "$RUN_DIR" ]]; then
  mkdir -p "$RUN_DIR"
fi
RUN_DIR="$(cd "$RUN_DIR" && pwd -P)"
if [[ -z "$WORKSPACE" ]]; then
  WORKSPACE="$RUN_DIR/workspace"
fi
mkdir -p "$WORKSPACE" "$RUN_DIR/home" "$AUDIT_TRACES"
WORKSPACE="$(cd "$WORKSPACE" && pwd -P)"
AUDIT_TRACES="$(cd "$AUDIT_TRACES" && pwd -P)"

export OPENCODE_VERSION="${OPENCODE_VERSION:-2.6.7}"
export OPENCODE_TARBALL_SHA256="${OPENCODE_TARBALL_SHA256:-528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217}"
export BUN_VERSION="${BUN_VERSION:-1.4.4}"
export BUN_ZIP_SHA256="${BUN_ZIP_SHA256:-bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c}"
OPENCODE_SANDBOX_UID="$(id -u)"
OPENCODE_SANDBOX_GID="$(id -g)"
export OPENCODE_SANDBOX_UID OPENCODE_SANDBOX_GID
export OPENCODE_SANDBOX_REPO_DIR="$REPO_ROOT"
export OPENCODE_SANDBOX_AUDIT_TRACES="$AUDIT_TRACES"
export OPENCODE_SANDBOX_WORKSPACE_DIR="$WORKSPACE"
export OPENCODE_SANDBOX_HOME_DIR="$RUN_DIR/home"
export OPENCODE_SANDBOX_TEAM_ID="$TEAM_ID"
export OPENCODE_SANDBOX_TIER="$TIER"
export OPENCODE_SANDBOX_TIMEOUT="$TIMEOUT"
export OPENCODE_SANDBOX_MODEL="$OPENCODE_SANDBOX_MODEL"
export OPENCODE_SANDBOX_INTERACTIVE="$INTERACTIVE"
if [[ "$BACKEND" = "$MAGPIE" ]]; then
  export OPENCODE_SANDBOX_MAGPIE_MODEL="$MODEL"
fi

SERVICE="sandbox"
COMPOSE=(docker compose -f "$SCRIPT_DIR/compose.yaml")
RUN_FLAGS=()
if [[ "$NO_BUILD" -eq 1 ]]; then
  COMPOSE+=(-f "$SCRIPT_DIR/compose.nobuild.yaml")
  RUN_FLAGS+=(--pull never)
fi
if [[ "$BACKEND" = "$MAGPIE" ]]; then
  SERVICE="sandbox-magpie"
  COMPOSE+=(--profile "$MAGPIE")
  # Forward the Magpie key only at container runtime; compose.yaml never
  # declares it, so `docker compose config` cannot embed the secret.
  if [[ -n "${OPENCODE_SANDBOX_MAGPIE_KEY+x}" ]]; then
    RUN_ENV+=(-e OPENCODE_SANDBOX_MAGPIE_KEY)
  fi
fi

if [[ "$NO_BUILD" -eq 0 ]]; then
  "${COMPOSE[@]}" build "$SERVICE"
fi

echo "opencode-sandbox: backend=$BACKEND tiers=$TIER model=$OPENCODE_SANDBOX_MODEL team=$TEAM_ID"
if [[ "$BACKEND" = "$MAGPIE" ]]; then
  echo "opencode-sandbox: upstream_model=$MODEL"
fi
echo "opencode-sandbox: workspace=$WORKSPACE"
echo "opencode-sandbox: run_dir=$RUN_DIR"
echo "opencode-sandbox: audit_traces=$AUDIT_TRACES"

set +e
if [[ "$INTERACTIVE" -eq 1 ]]; then
  echo "opencode-sandbox: interactive mode (state lives in run_dir/home; workspace=$WORKSPACE)"
  if [[ "${#SANDBOX_ARGS[@]}" -gt 0 ]]; then
    "${COMPOSE[@]}" run --rm --interactive "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE" "${SANDBOX_ARGS[@]}"
  else
    "${COMPOSE[@]}" run --rm --interactive "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE"
  fi
else
  if [[ "${#SANDBOX_ARGS[@]}" -gt 0 ]]; then
    "${COMPOSE[@]}" run --rm "${RUN_ENV[@]}" "${RUN_FLAGS[@]}" "$SERVICE" "${SANDBOX_ARGS[@]}"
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
