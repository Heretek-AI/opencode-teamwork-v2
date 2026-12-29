#!/usr/bin/env bash
# opencode-sandbox entrypoint: isolate optional Magpie key, stage the shipped
# plugin/CLI/agents/config into the disposable workspace, start the chosen
# local model backend, then run the tiered suite (or the interactive TUI).
set -euo pipefail

# Move the optional Magpie upstream key off the environment into an anonymous
# pipe fd and re-exec with a clean environment before any child starts. The
# long-lived shell's /proc environment never contains the key.
if [[ -n "${OPENCODE_SANDBOX_MAGPIE_KEY+x}" ]]; then
  _opencode_sandbox_magpie_key="${OPENCODE_SANDBOX_MAGPIE_KEY:-magpie}"
  unset OPENCODE_SANDBOX_MAGPIE_KEY
  exec 3< <(printf '%s\n' "$_opencode_sandbox_magpie_key")
  unset _opencode_sandbox_magpie_key
  export OPENCODE_SANDBOX_INTERNAL_KEY_FD=3
  exec bash "$0" "$@"
fi
MAGPIE_KEY=""
if [[ "${OPENCODE_SANDBOX_INTERNAL_KEY_FD:-}" = "3" ]]; then
  IFS= read -r MAGPIE_KEY <&3 || true
  exec 3<&-
  unset OPENCODE_SANDBOX_INTERNAL_KEY_FD
fi

export HOME="${OPENCODE_SANDBOX_HOME:-/sandbox/home}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export XDG_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export PATH="/sandbox/bin:$PATH"
WORKSPACE="${OPENCODE_SANDBOX_WORKSPACE:-/workspace}"
TEAM_ID="${OPENCODE_SANDBOX_TEAM_ID:-sandbox}"
TIER="${OPENCODE_SANDBOX_TIER:-0,1}"
TIMEOUT_SECS="${OPENCODE_SANDBOX_TIMEOUT:-90}"
MODEL="${OPENCODE_SANDBOX_MODEL:-mock-swarm}"
BACKEND="${OPENCODE_SANDBOX_BACKEND:-mock}"
PORT="${OPENCODE_SANDBOX_MOCK_PORT:-8787}"
MODEL_LOG_DIR="$HOME/model"
BACKEND_PID=""
STAGE_DIR="/sandbox/run/stage"

mkdir -p "$HOME" "$HOME/.run/stage" "$HOME/.bin" "$HOME/.template/workspace" \
  "$MODEL_LOG_DIR" "$WORKSPACE" "$STAGE_DIR" \
  "$HOME/.config" "$HOME/.local/share" "$HOME/.local/state" "$HOME/.cache"
git config --global --add safe.directory "$WORKSPACE" 2>/dev/null || true
git config --global --add safe.directory /repo 2>/dev/null || true

trap 'if [ -n "${BACKEND_PID:-}" ]; then kill "$BACKEND_PID" 2>/dev/null || true; wait "$BACKEND_PID" 2>/dev/null || true; fi' EXIT

stage_bundle() {
  local kind="$1"
  local source_dist="$2"
  local source_entry="$3"
  local target="$4"
  local log="$STAGE_DIR/${kind}-build.log"
  if [[ -f "$source_dist" && -s "$source_dist" ]]; then
    cp "$source_dist" "$target"
    return 0
  fi
  if ! bun build "$source_entry" --target=bun --format=esm --outfile="$target" >"$log" 2>&1; then
    echo "ERROR: failed to build $kind from $source_entry" >&2
    cat "$log" >&2
    return 1
  fi
}

mkdir -p "$WORKSPACE/.opencode/plugins" "$WORKSPACE/.opencode/agents" /sandbox/bin
stage_bundle "plugin" "/repo/dist/plugin/index.js" "/repo/src/plugin/index.ts" "$WORKSPACE/.opencode/plugins/teamwork.js"
stage_bundle "cli" "/repo/dist/cli/index.js" "/repo/src/cli/index.ts" "$STAGE_DIR/opencode-teamwork"
install -m 0755 "$STAGE_DIR/opencode-teamwork" /sandbox/bin/opencode-teamwork

for agent in coordinator worker narrator monitor verifier; do
  source_file="/repo/agents/${agent}.md"
  if [[ ! -f "$source_file" ]]; then
    echo "ERROR: shipped agent definition missing: $source_file" >&2
    exit 1
  fi
  cp "$source_file" "$WORKSPACE/.opencode/agents/${agent}.md"
done

python3 - "$WORKSPACE/opencode.json" "$MODEL" "$PORT" <<'PYEOF'
import json
import sys

path, model, port = sys.argv[1:4]
config = {
    "$schema": "https://opencode.ai/config.json",
    "model": f"sandbox/{model}",
    "experimental": {"todo": True, "subagent_depth": 2},
    "providers": {
        "sandbox": {
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {
                "baseURL": f"http://127.0.0.1:{port}/v1",
                "apiKey": "sandbox-local-key",
            },
            "models": {
                model: {
                    "name": "Sandbox Swarm Model",
                    "capabilities": {
                        "reasoning": {
                            "supported": True,
                            "effort": ["low", "medium", "high"],
                        }
                    },
                }
            },
        }
    },
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(config, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
PYEOF

if [[ ! -d "$WORKSPACE/.git" ]] || ! git -C "$WORKSPACE" rev-parse --verify HEAD >/dev/null 2>&1; then
  if [[ ! -d "$WORKSPACE/.git" ]]; then
    git -C "$WORKSPACE" init -q
  fi
  git -C "$WORKSPACE" config user.email "sandbox@opencode-sandbox.local"
  git -C "$WORKSPACE" config user.name "opencode-sandbox"
  if [[ ! -f "$WORKSPACE/README.md" ]]; then
    printf '# opencode-sandbox workspace\n' >"$WORKSPACE/README.md"
  fi
  git -C "$WORKSPACE" add -- .
  git -C "$WORKSPACE" commit -q -m "sandbox: initial workspace" --allow-empty
fi

# Baseline snapshot for per-scenario workspace resets in suite_runner.py.
rm -rf /sandbox/template/workspace
mkdir -p /sandbox/template/workspace
cp -a "$WORKSPACE/." /sandbox/template/workspace/

wait_health() {
  local port="$1"
  local backend="$2"
  local pid="$3"
  local attempt=0
  local rc=0
  while [[ "$attempt" -lt 80 ]]; do
    rc=0
    python3 - "$port" "$backend" "$pid" <<'PYEOF' || rc=$?
import json
import os
import sys
import urllib.request

port, expected_backend, pid_arg = sys.argv[1], sys.argv[2], sys.argv[3]
pid = int(pid_arg)


def process_alive(pid_value):
    try:
        os.kill(pid_value, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    try:
        with open(
            f"/proc/{pid_value}/stat", encoding="utf-8", errors="replace"
        ) as handle:
            state = handle.read().rsplit(")", 1)[1].split()[0]
        if state == "Z":
            return False
    except (OSError, IndexError):
        pass
    return True


if not process_alive(pid):
    sys.exit(2)
try:
    with urllib.request.urlopen(
        f"http://127.0.0.1:{port}/healthz", timeout=0.5
    ) as response:
        if response.status != 200:
            sys.exit(1)
        raw = response.read()
except Exception:
    sys.exit(1)
try:
    payload = json.loads(raw.decode("utf-8"))
except (UnicodeDecodeError, json.JSONDecodeError):
    sys.exit(3)
if not isinstance(payload, dict) or payload.get("ok") is not True:
    sys.exit(3)
if payload.get("backend") != expected_backend:
    sys.exit(3)
sys.exit(0)
PYEOF
    if [[ "$rc" -eq 0 ]]; then
      return 0
    fi
    if [[ "$rc" -eq 2 ]] || [[ "$rc" -eq 3 ]]; then
      return 1
    fi
    attempt=$((attempt + 1))
    sleep 0.1
  done
  return 1
}

UPSTREAM_MODEL="${OPENCODE_SANDBOX_MAGPIE_MODEL:-group/opencode-teamwork}"
export OPENCODE_SANDBOX_LOG_ROOT="$MODEL_LOG_DIR"

if [[ "$BACKEND" = "mock" ]]; then
  unset MAGPIE_KEY
  python3 -u /opt/opencode-sandbox/mock_openai_gateway.py \
    --host 127.0.0.1 \
    --port "$PORT" \
    --log "$MODEL_LOG_DIR/mock-requests.jsonl" \
    --scenario-root /opt/opencode-sandbox/scenarios \
    --model "$MODEL" \
    >"$MODEL_LOG_DIR/mock-server.log" 2>&1 &
  BACKEND_PID=$!
elif [[ "$BACKEND" = "magpie" ]]; then
  upstream="${OPENCODE_SANDBOX_MAGPIE_URL:-http://127.0.0.1:3425}"
  upstream_key="${MAGPIE_KEY:-magpie}"
  unset MAGPIE_KEY
  # Feed the key via stdin only; it never appears in argv or the environment.
  python3 -u /opt/opencode-sandbox/openai_alias_proxy.py \
    --listen-host 127.0.0.1 \
    --port "$PORT" \
    --upstream "$upstream" \
    --map "${MODEL}=${UPSTREAM_MODEL}" \
    --upstream-key-stdin \
    --log "$MODEL_LOG_DIR/proxy-requests.jsonl" \
    >"$MODEL_LOG_DIR/proxy-server.log" 2>&1 \
    < <(printf '%s\n' "$upstream_key") &
  BACKEND_PID=$!
  unset upstream_key
else
  echo "ERROR: OPENCODE_SANDBOX_BACKEND must be 'mock' or 'magpie' (got '$BACKEND')" >&2
  exit 64
fi

if ! wait_health "$PORT" "$BACKEND" "$BACKEND_PID"; then
  echo "ERROR: model backend did not become healthy on 127.0.0.1:${PORT}; see $MODEL_LOG_DIR/*.log" >&2
  exit 1
fi

if [[ "${OPENCODE_SANDBOX_INTERACTIVE:-0}" = "1" ]]; then
  cd "$WORKSPACE"
  has_standalone=0
  for arg in "$@"; do
    case "$arg" in
    --standalone) has_standalone=1 ;;
    *) ;;
    esac
  done
  extra_args=()
  if [[ "$has_standalone" -eq 0 ]]; then
    extra_args+=(--standalone)
  fi
  set +e
  opencode "${extra_args[@]}" "$@"
  rc=$?
  set -e
  exit "$rc"
fi

cd "$WORKSPACE"
set +e
python3 -u /opt/opencode-sandbox/suite_runner.py \
  --tier "$TIER" \
  --backend "$BACKEND" \
  --model "$MODEL" \
  --upstream-model "$UPSTREAM_MODEL" \
  --team-id "$TEAM_ID" \
  --timeout "$TIMEOUT_SECS" \
  --workspace "$WORKSPACE" \
  --template-dir /sandbox/template/workspace \
  --model-log-dir "$MODEL_LOG_DIR" \
  --audit-traces /audit/.audit-traces \
  --repo /repo \
  "$@"
rc=$?
set -e
exit "$rc"
