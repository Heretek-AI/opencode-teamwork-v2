#!/usr/bin/env bash
# trace-agy.sh — mandatory full-capture harness for ANY live `agy` execution
# during the opencode-teamwork-v2 vs agy adversarial audit.
#
# Usage:
#   trace-agy.sh <team-id> [--workspace DIR] [--timeout SECONDS]
#                [--allow-helium-tier] [--gateway-model MODEL]
#                [--state-dir DIR ...] -- <agy args...>
#
# Hard model lock: only `gemini-helium-medium` is accepted for model-taking
# invocations (optionally any gemini-helium-* tier with --allow-helium-tier).
# Non-Helium models are rejected before `agy` is spawned. Meta commands
# (--version, --help, and no-model top-level subcommands such as models,
# agent, agents, changelog, usage, conversations, plugin(s), install, mcp,
# login, logout, update, help) take no model and are recorded with
# lock_mode=meta-no-model.
# Gateway-mode runs (agy 1.6.4 Enterprise Gateway): `--gateway-model MODEL`
# explicitly allowlists one non-Helium model id. It requires
# AGY_LLM_GATEWAY_URL to be set and the pre-prompt `--model` value to equal
# MODEL exactly; accepted runs record lock_mode=gateway-model plus the
# redacted gateway provenance block in command.json (never the API key).
#
# Artifacts per run in <audited-repo-root>/.audit-traces/<team-id>/<run-id>/:
# <audited-repo-root> is resolved from this script's own location (git
# toplevel containing its bin dir, else two levels above bin), never from
# --workspace, so a git workspace cannot redirect the bundle into itself.
#   command.json stdout.log stderr.log stream.jsonl subprocesses.log
#   fs-diff.patch state-snapshot/ agent-traces/ MANIFEST.sha256
#   skipped-files.log (files newer than the start marker that were NOT
#   copied, with path + reason: size/filter/binary/symlink/copy-missing/
#   unattributed/snapshot-only — workspace/<path> entries use
#   reason=size|binary|symlink|copy-missing; a final completeness pass records
#   copy/redact failures and late arrivals as copy-missing before the
#   MANIFEST is written (#355), so an incomplete capture is
#   self-evident from the bundle instead of hidden by MANIFEST)
# Logs and text workspace traces are redacted (tokens/keys/JWTs) before
# they enter the bundle; oversized/binary workspace files are omitted and
# logged, and raw captures live only in a mktemp dir that is removed via
# `rm -rf` on exit (trap 'rm -rf "$RAW_DIR"' EXIT).
#
# STATE MUTATION — BY DESIGN, BOUNDED (#470):
# Running this harness is NOT read-only w.r.t. ~/.gemini. It spawns `agy`
# (plus a pre-trace `agy --version` probe), and `agy` by design
# creates/modifies ~/.gemini/antigravity-cli/{conversations,brain,log,
# daemon,implicit,annotations,...} and the root summary stores. The
# harness itself writes only the bundle under .audit-traces/<team>/<run>/
# and its mktemp raw dir (removed on exit). If read-only live-state
# evidence is required, do NOT run this harness — use static/disk
# inspection instead.
# Capture scope (#470): copies (newer than marker, <10M) attributed
# conversations/brain (#474) plus root *.pb/*.pbtxt, implicit/*.pb|
# *.pbtxt, annotations/*.pb|*.pbtxt. Newer root non-allowlisted files and
# symlinks anywhere in the gemini copy scopes are never copied and are
# listed in skipped-files.log (reason=filter|symlink). Snapshot-only (size
# manifest in state-snapshot/, never copied): conversation_summaries.db*
# (live db; torn-copy risk), daemon/, log/, ~/.gemini/config/, and every other antigravity-cli
# subdir outside copy scopes (mcp/, presence/, updater/, plugin_data/, plugin_cli_shims/,
# knowledge/, media_cas/, cache/, builtin/, ...); newer files listed reason=snapshot-only (#1179).
# Workspace copies newer than the marker (plus briefing/dispatch/handoff/
# progress artifacts) are uniformly size-capped (<10M), binary-screened
# (NUL/non-UTF-8 omitted) and text-redacted before entering the bundle —
# including *.db/*.sqlite*/*.pb (no extension exemption); omissions are
# logged workspace/<path> reason=size|binary (#629) and workspace symlinks
# (never followed/copied) reason=symlink (#767); pruned .git/, node_modules/, .audit-traces/ newer files reason=pruned (#1242). Workspace paths whose
# top-level component collides with the attributed gemini trace namespaces
# (gemini-brain/gemini-conversations/gemini-root/gemini-implicit/
# gemini-annotations) or the workspace escape namespace itself are stored
# under agent-traces/workspace/<path> (#1028), so workspace evidence and
# gemini evidence can never overwrite each other. ~/.gemini
# conversation DBs and root/implicit/annotations *.pb stay local-only
# byte-for-byte copies under their own <10M cap.
#
# ATTRIBUTION (#474): conversations/brain files are copied ONLY when
# their conversation id was observed in this run — top-level
# `conversation_id` fields in structured (standalone JSON-line)
# stdout/stderr records (arbitrary model prose never scanned; explicit --output-format text/unknown not parsed #1159), bare
# conversation-id argv tokens, and the
# swarm registries (*\/.system_generated\/swarm\/*.json) under
# already-attributed brain dirs (closure, so named workers are
# included). Concurrent foreign conversations on the shared
# ~/.gemini are logged reason=unattributed, never bundled. A run that
# exposes no conversation id (e.g. plain text output, meta commands)
# therefore copies no conversations/brain — incomplete by design and
# visible via skipped-files.log, never silently over-capturing.
# stream.jsonl (#476) holds the NDJSON stdout iff the effective (last-wins,
# #1243) pre-prompt --output-format flag (separated or attached form) requested
# stream-json; --input-format stream-json alone does not qualify.
set -u
# Evidence fields fed to write_command_json via env (#474/#476) are
# computed by this harness per run; never inherit caller values.
unset TRACE_OUTPUT_FORMAT TRACE_ATTRIBUTED_IDS_CSV TRACE_GATEWAY_MODEL TRACE_GATEWAY_WIRE_PROTOCOL TRACE_GATEWAY_URL_SET

LOCKED_MODEL="gemini-helium-medium"
QUIESCE_SECS="${QUIESCE_SECS:-10}"
case "$QUIESCE_SECS" in
'' | *[!0-9]*) QUIESCE_SECS=10 ;;
esac
if [ "$QUIESCE_SECS" -gt 120 ]; then QUIESCE_SECS=120; fi
QUIESCE_HARD_CAP_SECS=120
# Subprocess /proc poll interval while the traced command runs. Production
# default stays 0.5s; deterministic unit harnesses may set a smaller positive
# decimal (e.g. 0.01) so fast stub commands do not pay a fixed sleep tax.
# Invalid/non-positive values fall back to the default.
TRACE_PROC_POLL_SECS="${TRACE_PROC_POLL_SECS:-0.5}"
if ! awk -v v="$TRACE_PROC_POLL_SECS" 'BEGIN { exit !(v ~ /^[0-9]+(\.[0-9]+)?$/ && v + 0 > 0 && v + 0 <= 5) }'; then
  TRACE_PROC_POLL_SECS=0.5
fi
# Snapshot bounds (#661 P2): a state dir containing a symlink farm into
# /proc/self/fd, /proc/<pid>/root, or a dense symlink DAG previously
# expanded unboundedly under `find -follow` (13.2M lines/60s in the wild,
# reaching sort). The entry cap (enforced before sort, so sort temp
# stays bounded too) and the per-snapshot find timeout fail closed with
# the P1 INCOMPLETE marker instead. Env-overridable for deterministic
# small-scale tests; invalid/zero values fall back to the defaults.
SNAPSHOT_MAX_ENTRIES_RAW="${TRACE_SNAPSHOT_MAX_ENTRIES:-200000}"
case "$SNAPSHOT_MAX_ENTRIES_RAW" in
'' | *[!0-9]*) SNAPSHOT_MAX_ENTRIES_RAW=200000 ;;
esac
# Normalize as decimal before Bash arithmetic: a leading zero is octal in
# $((...)), and an unbounded digit string can overflow the later +1.
SNAPSHOT_MAX_ENTRIES_RAW="$(printf '%s' "$SNAPSHOT_MAX_ENTRIES_RAW" | sed 's/^0*//')"
if [ -z "$SNAPSHOT_MAX_ENTRIES_RAW" ]; then SNAPSHOT_MAX_ENTRIES_RAW=0; fi
if [ "${#SNAPSHOT_MAX_ENTRIES_RAW}" -gt 7 ] || [ "$SNAPSHOT_MAX_ENTRIES_RAW" -gt 1000000 ]; then
  SNAPSHOT_MAX_ENTRIES=1000000
elif [ "$SNAPSHOT_MAX_ENTRIES_RAW" -eq 0 ]; then
  SNAPSHOT_MAX_ENTRIES=200000
else
  SNAPSHOT_MAX_ENTRIES="$SNAPSHOT_MAX_ENTRIES_RAW"
fi
SNAPSHOT_TIMEOUT_SECS_RAW="${TRACE_SNAPSHOT_TIMEOUT_SECS:-30}"
case "$SNAPSHOT_TIMEOUT_SECS_RAW" in
'' | *[!0-9]*) SNAPSHOT_TIMEOUT_SECS_RAW=30 ;;
esac
SNAPSHOT_TIMEOUT_SECS_RAW="$(printf '%s' "$SNAPSHOT_TIMEOUT_SECS_RAW" | sed 's/^0*//')"
if [ -z "$SNAPSHOT_TIMEOUT_SECS_RAW" ]; then SNAPSHOT_TIMEOUT_SECS_RAW=0; fi
if [ "${#SNAPSHOT_TIMEOUT_SECS_RAW}" -gt 3 ] || [ "$SNAPSHOT_TIMEOUT_SECS_RAW" -gt 300 ]; then
  SNAPSHOT_TIMEOUT_SECS=300
elif [ "$SNAPSHOT_TIMEOUT_SECS_RAW" -eq 0 ]; then
  SNAPSHOT_TIMEOUT_SECS=30
else
  SNAPSHOT_TIMEOUT_SECS="$SNAPSHOT_TIMEOUT_SECS_RAW"
fi
ALLOW_ANY_HELIUM_TIER=0
GATEWAY_MODEL=""
TIMEOUT_SECS=600
# GNU timeout(1) sends SIGTERM at the deadline; after this grace period it
# escalates to SIGKILL so a TERM-ignoring agy cannot outlive --timeout (#1088).
KILL_AFTER_SECS="${TRACE_KILL_AFTER_SECS:-2}"
if ! awk -v v="$KILL_AFTER_SECS" 'BEGIN { exit !(v ~ /^[0-9]+(\.[0-9]+)?$/ && v + 0 > 0 && v + 0 <= 60) }'; then
  KILL_AFTER_SECS=2
fi
WORKSPACE=""
STATE_DIRS=()
TEAM_ID=""

die_usage() {
  echo "usage: trace-agy.sh <team-id> [--workspace DIR] [--timeout SECONDS] [--allow-helium-tier] [--gateway-model MODEL] [--state-dir DIR ...] -- <agy args...>" >&2; exit 64
}

[ $# -ge 1 ] || die_usage
TEAM_ID="$1"; shift
case "$TEAM_ID" in
*[!a-z0-9-]* | '')
  echo "ERROR: bad team-id '$TEAM_ID'" >&2; exit 64
  ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
  --workspace)
    WORKSPACE="${2:?$1 needs a value}"; shift 2
    ;;
  --workspace=*)
    WORKSPACE="${1#--workspace=}"; shift
    ;;
  --timeout)
    TIMEOUT_SECS="${2:?$1 needs a value}"; shift 2
    ;;
  --timeout=*)
    TIMEOUT_SECS="${1#--timeout=}"; shift
    ;;
  --allow-helium-tier)
    ALLOW_ANY_HELIUM_TIER=1; shift
    ;;
  --gateway-model)
    GATEWAY_MODEL="${2:-}"
    if [ -z "$GATEWAY_MODEL" ]; then
      echo "ERROR: --gateway-model needs a non-empty value" >&2
      exit 64
    fi
    shift 2
    ;;
  --gateway-model=*)
    GATEWAY_MODEL="${1#--gateway-model=}"
    if [ -z "$GATEWAY_MODEL" ]; then
      echo "ERROR: --gateway-model needs a non-empty value" >&2
      exit 64
    fi
    shift
    ;;
  --state-dir)
    STATE_DIRS+=("${2:?$1 needs a value}"); shift 2
    ;;
  --state-dir=*)
    STATE_DIRS+=("${1#--state-dir=}"); shift
    ;;
  --)
    shift; break
    ;;
  *)
    echo "ERROR: unknown harness option '$1' (agy args must follow --)" >&2; exit 64
    ;;
  esac
done
[ $# -ge 1 ] || die_usage
AGY_ARGS=("$@")
case "$GATEWAY_MODEL" in
'')
  ;;
*[[:space:]]*)
  echo "ERROR: --gateway-model must be a single non-empty model id without whitespace" >&2
  exit 64
  ;;
esac
TRACE_GATEWAY_MODEL="$GATEWAY_MODEL"
TRACE_GATEWAY_WIRE_PROTOCOL="${AGY_LLM_GATEWAY_WIRE_PROTOCOL:-}"
TRACE_GATEWAY_URL_SET=0
if [ -n "${AGY_LLM_GATEWAY_URL:-}" ]; then
  TRACE_GATEWAY_URL_SET=1
fi
export TRACE_GATEWAY_MODEL TRACE_GATEWAY_WIRE_PROTOCOL TRACE_GATEWAY_URL_SET
# #733: validate --timeout as a positive decimal integer BEFORE it can
# reach GNU timeout(1) or any bundle/agy handling. Reject empty/0/negative/
# non-numeric/option-shaped values (e.g. --timeout=--version) instead of
# letting timeout(1) parse them as options or letting 0 disable the bound.
TIMEOUT_SECS_RAW="$TIMEOUT_SECS"
case "$TIMEOUT_SECS" in
'' | *[!0-9]*)
  echo "ERROR: --timeout must be a positive integer number of seconds (got '$TIMEOUT_SECS_RAW')" >&2
  exit 64
  ;;
esac
# Strip leading zeroes as text (no arithmetic/octal handling): a non-empty
# all-zero value then normalizes to empty and is rejected as non-positive.
TIMEOUT_SECS="$(printf '%s' "$TIMEOUT_SECS" | sed 's/^0*//')"
if [ -z "$TIMEOUT_SECS" ]; then
  echo "ERROR: --timeout must be a positive integer number of seconds (got '$TIMEOUT_SECS_RAW')" >&2
  exit 64
fi
[ -n "$WORKSPACE" ] || WORKSPACE="$PWD"
WORKSPACE="$(cd "$WORKSPACE" 2>/dev/null && pwd)" || {
  echo "ERROR: workspace not a directory: $WORKSPACE" >&2; exit 64
}

AGY_BIN="$(command -v agy || true)"
[ -n "$AGY_BIN" ] || AGY_BIN="$HOME/.local/bin/agy"
[ -x "$AGY_BIN" ] || {
  echo "ERROR: agy binary not executable: $AGY_BIN" >&2; exit 127
}
AGY_SHA256="$(sha256sum "$AGY_BIN" | awk '{print $1}')"

SCRIPT_PATH="${BASH_SOURCE[0]}"
case "$SCRIPT_PATH" in
/*) ;;
*) SCRIPT_PATH="$PWD/$SCRIPT_PATH" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
REPO_ROOT=""
if [ -n "$SCRIPT_DIR" ]; then
  REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
fi
if [ -z "$REPO_ROOT" ] && [ -n "$SCRIPT_DIR" ]; then
  # Fallback: this script lives at <audited>/.audit-traces/bin/trace-agy.sh.
  REPO_ROOT="$(cd "$SCRIPT_DIR/../.." 2>/dev/null && pwd -P)" || REPO_ROOT=""
fi
if [ -z "$REPO_ROOT" ]; then
  echo "ERROR: cannot resolve audited repo root from trace-agy.sh location (SCRIPT_DIR='$SCRIPT_DIR')" >&2
  exit 64
fi
AUDIT_ROOT="$REPO_ROOT/.audit-traces"
# #1060: allocate the bundle id atomically with a random suffix. A
# timestamp+PID id alone collides under fresh container PID namespaces
# (same second + reused low PID), aborting concurrent same-team runs.
mkdir -p "$AUDIT_ROOT/$TEAM_ID" || exit 1
RUN_BASE="$(date -u +%Y%m%dT%H%M%SZ)-$$"
BUNDLE="$(mktemp -d "$AUDIT_ROOT/$TEAM_ID/${RUN_BASE}-XXXXXX")" || exit 1
RUN_ID="${BUNDLE##*/}"
mkdir -p "$BUNDLE/state-snapshot" "$BUNDLE/agent-traces" || exit 1
# Removed only once MANIFEST.sha256 covers the bundle, so a run that is killed
# at any point, SIGKILL included, says so itself (#1402).
echo "# INCOMPLETE: this run did not finish; do not use the bundle as evidence" >"$BUNDLE/INCOMPLETE.txt" || exit 1
RAW_DIR="$(mktemp -d /tmp/trace-agy.XXXXXX)" || exit 1
trap 'rm -rf "$RAW_DIR"' EXIT
# Staged INCOMPLETE markers for sibling sort failures (#661 P3) whose
# sites run before skipped-files.log exists; flushed into that log
# before finish_manifest so the failure is self-evident in-bundle.
SORT_FAILURES_TMP="$RAW_DIR/sort-failures.tmp"
: >"$SORT_FAILURES_TMP"

redact() { # redact <src> <dst>
  # Fast path: every pattern below requires at least one of these literal
  # markers (credential names, URI userinfo/PEM headers, or known token
  # prefixes). Files without any marker cannot be changed by the regex
  # pass, so skip the Python startup + pattern compilation. Binary decode
  # replacement is irrelevant for marker-free text; a directory destination
  # still fails closed exactly like the Python write path.
  if [ -d "$2" ]; then
    return 1
  fi
  if [ -e "$1" ] && ! LC_ALL=C grep -aqiE 'secret|key|token|passwd|password|auth|cookie|credential|sig|bearer|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|AIZA|ya29\.|xox[baprs]-|glpat-|npm_|eyJ|AKIA|ASIA|://|-----BEGIN' "$1" 2>/dev/null; then
    if cp -- "$1" "$2" 2>/dev/null; then
      return 0
    fi
  elif [ ! -e "$1" ]; then
    : >"$2" 2>/dev/null && return 0
  fi
  python3 - "$1" "$2" <<'PYEOF'
import re, sys
src, dst = sys.argv[1], sys.argv[2]
# Order matters: quoted JSON credentials and complete Authorization
# values are scrubbed BEFORE the generic key/value rule can partially
# consume them (e.g. leave a Bearer token behind). Keep this list in
# sync with the copy in write_command_json below.
patterns = [
    # #655 P3: PEM blocks and URL-userinfo passwords first, so the
    # generic key/value rules below can never partially consume them
    # (leaving a PEM body or credential URL behind a mangled prefix).
    (r'(?i)-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----', r'[REDACTED]'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://[^\s/:@]*):[^\s/@]+@', r'\1:[REDACTED]@'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://)[^\s/:@]+@', r'\1[REDACTED]@'),
    # #1205/#1220/#1322: URL query credential params keep their delimiter and
    # following query params while scrubbing the value (key/sig/auth and all
    # other credential-shaped names).
    (r'''(?i)([?&](?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|x-amz-credential|x-amz-signature|x-goog-signature|key|auth|sig|signature)=)(?![ \t]*\[REDACTED\])([^&#\s"'<>]+)''', r'\1[REDACTED]'),
    # #1153: YAML block-scalar credential values (`password: |`, `api_key: >-`)
    # keep the value on indented continuation lines; scrub the whole block
    # before the single-line colon rules can consume only the marker.
    (r'''(?im)^((?P<yamlindent>[ \t]*)[^\r\n]*?(?<![A-Za-z0-9_-])(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)[ \t]*:[ \t]*)[|>][-+0-9]*[ \t]*(?:\r?\n(?:(?=[ \t]*\r?$)|(?P=yamlindent)[ \t]+[^\r\n]*))*''', r'\1[REDACTED]'),
    (r'(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'"\1"\2[REDACTED]"'),
    (r"(?i)'([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))'(\s*:\s*')(?:[^'\\]|\\[\s\S])*'", r"'\1'\2[REDACTED]'"),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\[\s\S])*?(\\+)"(?=\s*(?:[,}\]]|\.\.\.|\||$))', r'\1"\2\3"\4\5"[REDACTED]\6"'),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\(?!")[\s\S])*?(?="(?:\.\.\.|\s*[,\]]))', r'\1"\2\3"\4\5"[REDACTED]'),
    # #966: JSON/escaped-JSON credential arrays and objects (all credential
    # keys, including nested shapes) are scrubbed before the scalar
    # rules can mangle them; arrays keep an array value, objects a
    # redacted string, so valid JSON stays valid.
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\]))*\])*\])*\]', r'\1"\2\3"\4[\1"[REDACTED]\3"]'),
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\{(?:(?:\\[\s\S]|[^{}\\])|\{(?:(?:\\[\s\S]|[^{}\\]))*\})*\}', r'\1"\2\3"\4\1"[REDACTED]\3"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\])*\])*\]''', r'"\1"\2["[REDACTED]"]'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\})*\}''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)(?P<qv>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[,\s}\]])[^\s\"',}\]]*''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)[^\s\"',}\]]+''', r'"\1"\2[REDACTED]'),
    # #836: multi-value Cookie/Set-Cookie header values are redacted through
    # end-of-header-value (not just the first pair); Digest Authorization
    # parameters are scrubbed before the generic Authorization rule can
    # partially consume them and leak the trailing response=... parameters.
    # #836/CR: quoted/JSON field rule preserves outer quote boundaries and
    # escape pairs; fallback consumes unquoted/plain headers to line end and
    # stops before unescaped closing quotes in JSON structural positions.
    # #912: also fold RFC 7230 obs-fold continuation lines for Cookie/Set-Cookie
    # and Digest Authorization, scrub multi-pair cookie= values, and guard the
    # generic Authorization rule against re-matching [REDACTED] (stray ']').
    (r'''(?i)(?P<lead>[:=][ \t]*|[\[{,][ \t]*|^[ \t]*)(?P<q>["'])(?P<prefix>(?:\\[\s\S]|[^"'\\\r\n])*?\b(?:set-)?cookie\b[ \t]*:[ \t]*)(?P<value>(?:\\[\s\S]|(?!(?P=q))[^\\\r\n])*?)(?=(?P=q))''', r'\g<lead>\g<q>\g<prefix>[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)\b([ \t]*:[ \t]*)(?![ \t]*\[REDACTED\])(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))*(?:\r?\n(?![ \t]*(?:[}\]]|[\"'][^\"'\r\n]*[\"'][ \t]*:|(?!(?:set-)?cookie\b)[A-Za-z0-9_-]+[ \t]*:))[ \t]+(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))+)*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)([ \t]*=[ \t]*)(?![ \t]*\[REDACTED\])(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*(?:[ \t]*;[ \t]*(?:\r?\n[ \t]+)?(?!(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*)*(?:[ \t]*;(?=[ \t]*(?:(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))))?''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)([ \t]*[:=][ \t]*)([A-Za-z][A-Za-z0-9_-]*)(?:[ \t]+|\r?\n[ \t]*)[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+)(?:[ \t]*(?:\r?\n[ \t]*)?,[ \t]*(?:\r?\n[ \t]*)?[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+))*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)(\s*[:=]\s*)(?![ \t]*\[REDACTED\])(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s\"',}\]]+''', r'\1\2[REDACTED]'),
    (r'''(?i)(x-goog-api-key|x-goog-signature|x-amz-signature|x-amz-credential|api-key|signature|credential)\s*[:=]\s*(?![ \t]*\[REDACTED\])[^\s\"',}]+''', r'\1=[REDACTED]'),
    # #611: env assignments with arbitrary prefixes (OPENAI_API_KEY=,
    # GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=). Require a credential suffix at
    # the end of the key so max_tokens=, token_count=, password_policy= stay
    # untouched. Keep this block identical in all three synced pattern lists.
    (r'''(?i)\b((?:[A-Za-z0-9_]*(?:SECRET_ACCESS_KEY|SECRET_KEY|API_KEY|ACCESS_KEY_ID|ACCESS_KEY|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL|SIGNATURE|AUTHORIZATION|COOKIE|TOKEN|SECRET|_KEY|_AUTH|_SIG)|KEY|AUTH|SIG))(\s*=\s*)(?![ \t]*\[REDACTED\])(?:\\?\"(?:[^\"\\]|\\[\s\S])*\\?\"|\\?'(?:[^'\\]|\\[\s\S])*\\?'|(?:\\[\s\S]|[^\s\",}\]])+(?:\"(?![ \t]*(?:[,:}\]]|\r?\n|$))[^\n]*)?)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*)(?!(?:\[REDACTED\]|\\*[\"']))[^\s\"',}]+''', r'\1\2[REDACTED]'),
    (r'(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'\1\2[REDACTED]"'),
    (r"(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*')(?:[^'\\]|\\[\s\S])*'", r"\1\2[REDACTED]'"),
    (r'(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', r'Bearer [REDACTED]'),
    (r'sk-[A-Za-z0-9_\-]{8,}', r'[REDACTED]'),
    (r'(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}', r'[REDACTED]'),
    (r'github_pat_[A-Za-z0-9_]{20,}', r'[REDACTED]'),
    (r'AIza[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    # #836: unkeyed OAuth/Slack/GitLab/npm token prefixes.
    (r'ya29\.[A-Za-z0-9._\-]{10,}', r'[REDACTED]'),
    (r'xox[baprs]-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'glpat-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'npm_[A-Za-z0-9_]{10,}', r'[REDACTED]'),
    (r'eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*', r'[REDACTED-JWT]'),
    # #655 P3: separated-flag (`--password VALUE`, `--api-key VALUE`) and
    # bare (`token VALUE`) credential values, which the `[:=]` rules
    # above miss; the flag form requires the credential name to end the
    # flag token so `--password-policy strict` stays untouched. AKIA:
    # an AKIA-prefixed run of 16+ uppercase/digits is an AWS key ID
    # (short AKIA-like strings stay untouched).
    (r'''(?i)(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\s+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|x-goog-api-key))([ \t]+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    # #1030/CI: strace execve argv renders flags and values as quoted,
    # comma-separated list elements (`"--password", "VALUE"`), so the
    # whitespace-separated argv rule above misses it. Pair the quoted flag
    # with the following quoted value (strace escaping included).
    (r'''(?i)"(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature|x-goog-api-key))"(\s*,\s*)"(?:[^"\\]|\\[\s\S])*"''', r'"\1"\2"[REDACTED]"'),
    (r'\b(?:AKIA|ASIA)[0-9A-Z]{16,}', r'[REDACTED]'),
]
# Credential arrays/objects at any nesting depth: the regexes cannot
# count brackets, so a string-aware scan drops the whole value first.
# An unterminated value is dropped up to the end of the string that
# embeds it, or of the text. Keep all three copies identical.
def _scrub_credential_containers(text):
    opener = re.compile(r'''(?i)(?<!\\)(\\*)(["'])[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)\1\2\s*:\s*([\[{])''')
    marks = re.compile(r'''(\\*)(["'])|[\[\]{}]''')
    out, pos = [], 0
    while True:
        start = opener.search(text, pos)
        if start is None:
            return "".join(out) + text[pos:]
        escape, quote, bracket = start.group(1), start.group(2), start.group(3)
        depth, inside, at = 1, None, start.end()
        while depth:
            mark = marks.search(text, at)
            if mark is None:
                at = len(text)
                break
            if mark.group(2) is None:
                if inside is None:
                    depth += 1 if mark.group(0) in "[{" else -1
            else:
                run = len(mark.group(1))
                if mark.group(2) == '"' and run < len(escape):
                    at = mark.start()
                    break
                if inside is None:
                    inside = (mark.group(2), run)
                elif mark.group(2) == inside[0] and run % (2 * inside[1] + 2) == inside[1]:
                    inside = None
            at = mark.end()
        value = escape + quote + "[REDACTED]" + escape + quote
        out.append(text[pos:start.end() - 1] + ("[" + value + "]" if bracket == "[" else value))
        pos = at
def _redact_pem_private_key(text):
    # Single-pass fallback for an unterminated PRIVATE KEY block: find
    # headers with a bounded-label scan and truncate at the first one,
    # instead of rescanning the tail for every unmatched BEGIN header.
    match = re.search(r"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----", text)
    return text if match is None else text[:match.start()] + "[REDACTED]"
try:
    text = open(src, "rb").read().decode("utf-8", "replace")
except OSError:
    # Vanished/unreadable source: empty payload (the #355 final pass
    # then records it copy-missing) instead of a traceback.
    text = ""
text = re.sub(patterns[0][0], patterns[0][1], text)
text = _redact_pem_private_key(text)
text = _scrub_credential_containers(text)
for pat, repl in patterns[1:]:
    text = re.sub(pat, repl, text)
with open(dst, "w", encoding="utf-8") as f:
    f.write(text)
PYEOF
}

redact_in_place() { # redact_in_place <file>: scrub an existing bundle/raw file via redact()
  local f="$1" tmp=""
  [ -f "$f" ] || return 0
  tmp="$(mktemp "$RAW_DIR/redact-inplace.XXXXXX")" || return 0
  if redact "$f" "$tmp" 2>/dev/null; then
    mv "$tmp" "$f"
  else
    rm -f "$tmp"
  fi
}

sanitize_path() { # sanitize_path <text>: redact credential-shaped tokens in a path/metadata string
  local input="$1" tmp_in="" tmp_out=""
  tmp_in="$(mktemp "$RAW_DIR/redact-path-in.XXXXXX")" || {
    printf '%s' "$input"; return 0
  }
  tmp_out="$(mktemp "$RAW_DIR/redact-path-out.XXXXXX")" || {
    rm -f "$tmp_in"
    printf '%s' "$input"; return 0
  }
  printf '%s' "$input" >"$tmp_in"
  if redact "$tmp_in" "$tmp_out" 2>/dev/null; then
    cat "$tmp_out"
  else
    printf '%s' "$input"
  fi
  rm -f "$tmp_in" "$tmp_out"
}

escape_path() { # escape_path <text>: one-line escaped path (backslash/tab/newline/cr)
  python3 -c 'import sys; s=sys.argv[1]; sys.stdout.write(s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r"))' "$1"
}

safe_bundle_path() { # safe_bundle_path <rel>: redacted, single-line path safe for bundle metadata
  escape_path "$(sanitize_path "$1")"
}

bound_escaped_final_component() { # bound_escaped_final_component <escaped> <suffix>: cap the final component at the 255-byte filesystem limit, keeping <suffix> intact
  python3 -c 'import os, sys
s = sys.argv[1]
suffix = sys.argv[2]
parts = s.split("/")
final = parts[-1]
fb = os.fsencode(final)
sb = os.fsencode(suffix) if suffix and fb.endswith(os.fsencode(suffix)) else b""
if len(fb) > 255:
    parts[-1] = os.fsdecode(fb[:255 - len(sb)] + sb)
sys.stdout.buffer.write("/".join(parts).encode("utf-8", "surrogateescape"))' "$1" "$2"
}

# #1204: redaction in a path can collapse distinct source paths to one
# destination (`sk-AAA.txt` vs `sk-BBB.txt` → `[REDACTED].txt`). Suffix a
# short digest of the original path whenever redaction changed it so
# destinations stay distinct without revealing the credential; unchanged
# paths keep their historical mapping. The escaped final component is
# bounded to 255 bytes with room reserved for that suffix, so a valid
# near-limit workspace filename still copies instead of failing with
# ENAMETOOLONG, and distinct source paths keep distinct destinations
# through the preserved hash suffix.
safe_workspace_bundle_path() { # safe_workspace_bundle_path <rel>
  local rel="$1" sanitized="$1" hash="" suffix=""
  sanitized="$(sanitize_path "$rel")"
  if [ "$sanitized" != "$rel" ]; then
    hash="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.argv[1].encode("utf-8","surrogateescape")).hexdigest()[:12])' "$rel" 2>/dev/null || true)"
    if [ -n "$hash" ]; then
      suffix=".__h_${hash}"
    fi
  fi
  bound_escaped_final_component "$(escape_path "${sanitized}${suffix}")" "$suffix"
}

relative_within() { # relative_within <child> <parent>: print relative path iff child is under parent
  python3 - "$1" "$2" <<'PYEOF' 2>/dev/null || true
import os, sys
child = os.path.realpath(sys.argv[1])
parent = os.path.realpath(sys.argv[2])
try:
    if os.path.commonpath([child, parent]) != parent:
        sys.exit(0)
except ValueError:
    sys.exit(0)
rel = os.path.relpath(child, parent)
if rel in (".", "..") or rel.startswith(".." + os.sep) or os.path.isabs(rel):
    sys.exit(0)
print(rel)
PYEOF
}

git_status_snapshot() { # git_status_snapshot: hardened read-only git status snapshot for untrusted workspace (#1145)
  python3 - "$WORKSPACE" <<'PYEOF' || echo "# not a git workspace"
import os, subprocess, sys
workspace = sys.argv[1]
env = {
    "PATH": os.environ.get("PATH", ""),
    "LC_ALL": "C",
    "LANGUAGE": "C",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_SYSTEM": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_GRAFT_FILE": "/dev/null",
}
safety = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.useReplaceRefs=false",
    "--no-replace-objects",
]
def run_git(args):
    return subprocess.run(
        ["git", *safety, "-C", workspace, *args],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
def fallback():
    sys.stdout.write("# not a git workspace\n")
    sys.exit(0)
survey = run_git(["config", "--show-scope", "--list", "-z"])
if survey.returncode != 0:
    fallback()
tokens = survey.stdout.split(b"\0")
while tokens and tokens[-1] == b"":
    tokens.pop()
if len(tokens) % 2 != 0:
    fallback()
trusted_filters = {}
untrusted_filters = {}
untrusted_hooks = set()
for index in range(0, len(tokens), 2):
    scope = tokens[index].decode("utf-8", "replace")
    record = tokens[index + 1].decode("utf-8", "replace")
    key, sep, value = record.partition("\n")
    if not sep:
        value = ""
    if key.startswith("filter."):
        last_dot = key.rfind(".")
        if last_dot < len("filter."):
            continue
        filter_name = key[len("filter."):last_dot]
        variable = key[last_dot + 1:].lower()
        if variable not in ("clean", "smudge", "process", "required"):
            continue
        if scope == "system":
            trusted_filters.setdefault(filter_name, {})[variable] = value
        else:
            untrusted_filters.setdefault(filter_name, set()).add(variable)
    elif key.startswith("hook.") and scope != "system":
        last_dot = key.rfind(".")
        if last_dot >= len("hook."):
            untrusted_hooks.add(key[len("hook."):last_dot])
overrides = []
for filter_name in sorted(untrusted_filters):
    for variable in sorted(untrusted_filters[filter_name]):
        trusted_value = trusted_filters.get(filter_name, {}).get(variable)
        if trusted_value is not None:
            replacement = trusted_value
        elif variable == "required":
            replacement = "false"
        else:
            replacement = ""
        overrides.append(("filter.%s.%s" % (filter_name, variable), replacement))
for hook_name in sorted(untrusted_hooks):
    overrides.append(("hook.%s.enabled" % hook_name, "false"))
if overrides:
    env["GIT_CONFIG_COUNT"] = str(len(overrides))
    for index, (key, value) in enumerate(overrides):
        env["GIT_CONFIG_KEY_%d" % index] = key
        env["GIT_CONFIG_VALUE_%d" % index] = value
status = run_git(["status", "--porcelain=v1", "-b"])
if status.returncode != 0:
    fallback()
sys.stdout.buffer.write(status.stdout)
PYEOF
}

note_sort_failure() { # note_sort_failure <site> <rc>: stage a sort-failure marker (#661 P3)
  printf '# INCOMPLETE: sort failed rc=%s site=%s\n' "$2" "$1" >>"$SORT_FAILURES_TMP" || true
}

snapshot() { # snapshot <dir> <outfile>   (manifest: size path; mtime churn excluded)
  local dir="$1" out="$2" rc=0 entries=0 errfile="" stagefile="" bundle_rel=""
  local f_rc="" h_rc="" s_rc="" loop_only=0 loop_lines=0 line=""
  : >"$out"
  if [ -d "$dir" ]; then
    # #1245: never snapshot the harness's own bundle when it lives inside a
    # snapshotted scope (workspace == audited repo root).
    bundle_rel="$(relative_within "${BUNDLE:-}" "$dir")"
    # Fail-closed (#661 P1): pipefail is scoped to this subshell so a
    # find/sort death (e.g. sort temp quota) surfaces in rc instead of
    # being masked, without changing the harness's other pipelines.
    # The marker leads with a newline so it starts its own line even
    # when a dying sort left a prefix-truncated partial last line.
    # Bounded traversal (#661 P2), keeping the find|sort -k2 pipeline:
    # symlinks stay followed (legitimate symlinked state dirs are
    # captured), but (a) virtual-FS roots and "/" are pruned when
    # reached via a symlink (-samefile compares the resolved inode, so
    # ./link -> /proc, /sys, /dev, or /proc/<pid>/root -> / never
    # descend; -xdev was rejected because under -follow it also drops
    # legitimate cross-device symlinked dirs), (b) `timeout` bounds
    # find wall-time (rc=124 surfaces via pipefail), and (c) `head`
    # caps find output at MAX+1 lines BEFORE sort, bounding sort temp
    # as well; the +1 sentinel plus the post-count below makes cap
    # truncation deterministically detectable (a SIGPIPE race with
    # <=pipe-buffer excess lines would otherwise pass rc=0).
    errfile="$(mktemp "$RAW_DIR/snapshot-stderr.XXXXXX")" || errfile="$RAW_DIR/snapshot-stderr.$$"
    stagefile="$(mktemp "$RAW_DIR/snapshot-stage.XXXXXX")" || stagefile="$RAW_DIR/snapshot-stage.$$"
    : >"$errfile"
    : >"$stagefile"
    (
      set -o pipefail
      cd "$dir" || exit 1
      if [ -n "$bundle_rel" ]; then
        LC_ALL=C timeout -k "$KILL_AFTER_SECS" -- "$SNAPSHOT_TIMEOUT_SECS" find . -follow \( -samefile /proc -o -samefile /sys -o -samefile /dev -o -samefile / \) -prune -printf '# PRUNED-VIRTUAL: %p\n' -o -path "./$bundle_rel" -prune -o -type f -printf '%s %p\n' 2>"$errfile" | head -n "$((SNAPSHOT_MAX_ENTRIES + 1))" | sort -k2 >>"$out"
      else
        LC_ALL=C timeout -k "$KILL_AFTER_SECS" -- "$SNAPSHOT_TIMEOUT_SECS" find . -follow \( -samefile /proc -o -samefile /sys -o -samefile /dev -o -samefile / \) -prune -printf '# PRUNED-VIRTUAL: %p\n' -o -type f -printf '%s %p\n' 2>"$errfile" | head -n "$((SNAPSHOT_MAX_ENTRIES + 1))" | sort -k2 >>"$out"
      fi
      st=("${PIPESTATUS[@]}")
      printf '%s %s %s\n' "${st[0]:-1}" "${st[1]:-1}" "${st[2]:-1}" >"$stagefile"
      rc_stage=0
      for code in "${st[@]}"; do
        if [ "$code" -ne 0 ]; then rc_stage="$code"; fi
      done
      exit "$rc_stage"
    ) || rc=$?
    # #795: GNU `find -follow` reports a symlink cycle on stderr and exits
    # 1 even though every non-cyclic entry was printed. Treat that as
    # benign ONLY when find was the failing stage (rc=1), head and sort
    # both succeeded, and stderr contains nothing but GNU loop
    # diagnostics (LC_ALL=C pins the diagnostic text). A sort/head
    # failure, timeout (rc=124), find death with no message, or mixed
    # stderr still produces the INCOMPLETE marker below.
    if [ "$rc" -eq 1 ] && [ -s "$errfile" ] && [ -s "$stagefile" ]; then
      read -r f_rc h_rc s_rc <"$stagefile" || true
      if [ "$f_rc" = "1" ] && [ "$h_rc" = "0" ] && [ "$s_rc" = "0" ]; then
        loop_only=1
        loop_lines=0
        while IFS= read -r line || [ -n "$line" ]; do
          [ -n "$line" ] || continue
          loop_lines=$((loop_lines + 1))
          case "$line" in
          "find: File system loop detected"*) ;;
          *) loop_only=0 ;;
          esac
        done <"$errfile"
        if [ "$loop_only" -eq 1 ] && [ "$loop_lines" -gt 0 ]; then
          rc=0
        fi
      fi
    fi
    rm -f -- "$errfile" "$stagefile"
    entries="$(awk '{n++} END {print n + 0}' "$out" 2>/dev/null || echo 0)"
    case "$entries" in
    '' | *[!0-9]*) entries=0 ;;
    esac
    if [ "$entries" -gt "$SNAPSHOT_MAX_ENTRIES" ]; then
      printf '\n# INCOMPLETE: snapshot entry cap %s exceeded scope=%s\n' "$SNAPSHOT_MAX_ENTRIES" "$dir" >>"$out" || true
    elif [ "$rc" -ne 0 ]; then
      printf '\n# INCOMPLETE: snapshot pipeline failed rc=%s scope=%s\n' "$rc" "$dir" >>"$out" || true
    fi
  else
    echo "# absent: $dir" >>"$out"
  fi
  redact_in_place "$out"
}

# Content-hash snapshot for the brain swarm subtree only. The whole-tree
# snapshot above stays size-only (hashing every file under the state dirs
# would blow up runtime); swarm state files (members.json, swarm.json,
# subagents/*.json, messages/*.json under */.system_generated/swarm/) are
# small, so sha256 them: a same-size content edit is then visible in fs-diff.
snapshot_hashed_swarm() { # snapshot_hashed_swarm <brain-dir> <outfile>
  local brain="$1" out="$2" rc=0
  : >"$out"
  if [ -d "$brain" ]; then
    # Fail-closed (#661 P3): pipefail scoped to this subshell, same
    # pattern as snapshot() — a find/sort death leaves an INCOMPLETE
    # marker inside the hashed manifest instead of a silent empty or
    # prefix-truncated one that diffs falsely clean. Per-file sha256sum/stat
    # failures (#1244) are also fail-closed: no blank-digest line is emitted
    # and the pipeline exits non-zero so the scope cannot diff falsely clean.
    (
      set -o pipefail
      cd "$brain" || exit 1
      find . -path '*/.system_generated/swarm/*' -type f -print0 2>/dev/null | sort -z | {
        failed=0
        while IFS= read -r -d '' f; do
          hash="$(sha256sum -- "$f" 2>/dev/null | awk 'NR == 1 { print substr($1, 1, 1) == "\\" ? substr($1, 2) : $1 }')"
          size="$(stat -c %s "$f" 2>/dev/null)"
          case "$hash" in '' | *[!0-9a-f]*) hash="" ;; esac
          case "$size" in '' | *[!0-9]*) size="" ;; esac
          if [ "${#hash}" -ne 64 ] || [ -z "$size" ]; then
            printf '# INCOMPLETE: swarm hash failed for %s\n' "$f"
            failed=1
            continue
          fi
          printf '%s %s %s\n' "$hash" "$size" "$f"
        done
        exit "$failed"
      } >>"$out"
    ) || rc=$?
    if [ "$rc" -ne 0 ]; then
      printf '\n# INCOMPLETE: swarm hash pipeline failed rc=%s scope=%s\n' "$rc" "$brain" >>"$out" || true
    fi
  else
    echo "# absent: $brain" >>"$out"
  fi
  redact_in_place "$out"
}

brain_signature() { # brain_signature <dir>: cheap change signature (size+mtime+path, no content reads)
  local brain="$1" out="" rc=0
  if [ -d "$brain" ]; then
    # Fail-closed (#661 P3): pipefail scoped to the command substitution
    # so a find/sort/sha256sum death surfaces as an INCOMPLETE token
    # instead of a constant hash-of-partial-input that quiesce_brain
    # would misread as a stable signature.
    out="$( (
      set -o pipefail
      cd "$brain" && find . -type f -printf '%s %T@ %p\0' 2>/dev/null | sort -z | sha256sum | awk '{print $1}'
    ) 2>/dev/null)" || rc=$?
    if [ "$rc" -ne 0 ]; then
      printf 'INCOMPLETE-sort-failed-rc=%s' "$rc"
    else
      printf '%s' "$out"
    fi
  else
    echo absent
  fi
}

quiesce_brain() { # quiesce_brain <brain-dir> <logfile>: post-exit settling poll
  local brain="$1" log="$2" stable=0 elapsed=0 sig="" prev=""
  if [ ! -d "$brain" ]; then
    echo "# post-exit quiescence: brain dir absent; skipping" >>"$log"
    return 0
  fi
  if [ "$QUIESCE_SECS" -eq 0 ]; then
    echo "# post-exit quiescence: QUIESCE_SECS=0; no settling wait" >>"$log"
    return 0
  fi
  echo "# --- post-exit quiescence (brain): QUIESCE_SECS=$QUIESCE_SECS hard_cap=${QUIESCE_HARD_CAP_SECS}s ---" >>"$log"
  # Poll at elapsed == hard cap as well so QUIESCE_SECS=120 (the clamped
  # maximum) can satisfy the stability check; never sleep past the cap.
  while [ "$elapsed" -le "$QUIESCE_HARD_CAP_SECS" ]; do
    sig="$(brain_signature "$brain")"
    case "$sig" in
    INCOMPLETE-*)
      # #661 P3: a dead signature pipeline must never read as "stable";
      # log the failure in-bundle and stop polling (the final
      # copy-missing pass still records any owed-but-missing copies).
      echo "# INCOMPLETE: brain signature pipeline failed (sig=$sig) at elapsed=${elapsed}s; quiescence unverifiable, stopping poll" >>"$log"
      return 0
      ;;
    esac
    if [ "$sig" = "$prev" ]; then
      stable=$((stable + 1))
    else
      stable=0
      prev="$sig"
    fi
    echo "# quiesce poll elapsed=${elapsed}s stable=${stable}/${QUIESCE_SECS}s sig=$sig" >>"$log"
    if [ "$stable" -ge "$QUIESCE_SECS" ]; then
      echo "# quiesce: brain stable for ${QUIESCE_SECS}s after ${elapsed}s of polling" >>"$log"
      return 0
    fi
    if [ "$elapsed" -ge "$QUIESCE_HARD_CAP_SECS" ]; then
      break
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "# quiesce: hard cap ${QUIESCE_HARD_CAP_SECS}s reached; brain may still be changing (capture may be incomplete; see skipped-files.log)" >>"$log"
}

extract_conversation_ids() { # extract_conversation_ids <file...>: print conversation_id values from structured JSON-line records (#1057/#1208)
  python3 - "$@" <<'PYEOF' || true
import json, re, sys
uuid_pat = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
def collect_nested_conversation_ids(record):
    # #1208: invoke_subagent emits the spawned conversation id nested in
    # step_update.subagent_info.subagents[].conversation_id; traverse nested
    # dict/list values iteratively so structured observations are not dropped.
    stack = [record]
    while stack:
        current = stack.pop()
        if isinstance(current, dict):
            value = current.get("conversation_id")
            if isinstance(value, str) and uuid_pat.fullmatch(value):
                print(value)
            for key, nested in current.items():
                if key != "conversation_id" and isinstance(nested, (dict, list)):
                    stack.append(nested)
        elif isinstance(current, list):
            for nested in current:
                if isinstance(nested, (dict, list)):
                    stack.append(nested)
for path in sys.argv[1:]:
    try:
        text = open(path, "rb").read().decode("utf-8", "replace")
    except OSError:
        continue
    for raw in text.splitlines():
        line = raw.strip()
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict):
            continue
        collect_nested_conversation_ids(record)
PYEOF
}

is_attributed() { # is_attributed <id>: true iff <id> was observed in this run (#474)
  [ -n "$1" ] && [ -f "$OBSERVED_IDS_FILE" ] && grep -Fxq -- "$1" "$OBSERVED_IDS_FILE"
}

conversation_id_of() { # conversation_id_of <path>: file stem before the first dot (uuid ids carry no dots)
  local base="${1##*/}"
  printf '%s' "${base%%.*}"
}

# /proc cmdline capture for a pid tree. pstree -a truncates and merges argv
# ("--dangerously-skip-permissions--print=You are th"); reading the
# NUL-separated /proc/<pid>/cmdline and joining with spaces (shlex-quoted)
# preserves each argument. NOTE: swarm workers are conversations inside the
# single agy process, not child processes — this cannot attribute a
# conversation_id / spawn / kill to a pid. Per-worker evidence is the brain
# swarm .json + transcripts copied into agent-traces/.
capture_proc_tree() { # capture_proc_tree <rootpid> <logfile>
  python3 - "$1" >>"$2" 2>/dev/null <<'PYEOF' || true
import os, re, shlex, sys
from collections import defaultdict
# CR #488: redact each argv ELEMENT before shlex.join renders it.
# shlex encodes an embedded apostrophe as '"'"', splitting the value so
# the later whole-line redact() masks only the head and leaks the suffix
# (e.g. --print=OPENAI_API_KEY=abc'def -> ...abc'"'"'def). The credential
# patterns mirror redact()'s list (env-assignment + Authorization rules);
# keep in sync with redact() above.
_argv_patterns = [
    # #655 P3: PEM blocks and URL-userinfo passwords first, so the
    # generic key/value rules below can never partially consume them
    # (leaving a PEM body or credential URL behind a mangled prefix).
    (r'(?i)-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----', r'[REDACTED]'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://[^\s/:@]*):[^\s/@]+@', r'\1:[REDACTED]@'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://)[^\s/:@]+@', r'\1[REDACTED]@'),
    # #1205/#1220/#1322: URL query credential params keep their delimiter and
    # following query params while scrubbing the value (key/sig/auth and all
    # other credential-shaped names).
    (r'''(?i)([?&](?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|x-amz-credential|x-amz-signature|x-goog-signature|key|auth|sig|signature)=)(?![ \t]*\[REDACTED\])([^&#\s"'<>]+)''', r'\1[REDACTED]'),
    # #1153: YAML block-scalar credential values (`password: |`, `api_key: >-`)
    # keep the value on indented continuation lines; scrub the whole block
    # before the single-line colon rules can consume only the marker.
    (r'''(?im)^((?P<yamlindent>[ \t]*)[^\r\n]*?(?<![A-Za-z0-9_-])(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)[ \t]*:[ \t]*)[|>][-+0-9]*[ \t]*(?:\r?\n(?:(?=[ \t]*\r?$)|(?P=yamlindent)[ \t]+[^\r\n]*))*''', r'\1[REDACTED]'),
    (r'(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'"\1"\2[REDACTED]"'),
    (r"(?i)'([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))'(\s*:\s*')(?:[^'\\]|\\[\s\S])*'", r"'\1'\2[REDACTED]'"),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\[\s\S])*?(\\+)"(?=\s*(?:[,}\]]|\.\.\.|\||$))', r'\1"\2\3"\4\5"[REDACTED]\6"'),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\(?!")[\s\S])*?(?="(?:\.\.\.|\s*[,\]]))', r'\1"\2\3"\4\5"[REDACTED]'),
    # #966: JSON/escaped-JSON credential arrays and objects (all credential
    # keys, including nested shapes) are scrubbed before the scalar
    # rules can mangle them; arrays keep an array value, objects a
    # redacted string, so valid JSON stays valid.
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\]))*\])*\])*\]', r'\1"\2\3"\4[\1"[REDACTED]\3"]'),
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\{(?:(?:\\[\s\S]|[^{}\\])|\{(?:(?:\\[\s\S]|[^{}\\]))*\})*\}', r'\1"\2\3"\4\1"[REDACTED]\3"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\])*\])*\]''', r'"\1"\2["[REDACTED]"]'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\})*\}''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)(?P<qv>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[,\s}\]])[^\s\"',}\]]*''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)[^\s\"',}\]]+''', r'"\1"\2[REDACTED]'),
    # #836: multi-value Cookie/Set-Cookie header values are redacted through
    # end-of-header-value (not just the first pair); Digest Authorization
    # parameters are scrubbed before the generic Authorization rule can
    # partially consume them and leak the trailing response=... parameters.
    # #836/CR: quoted/JSON field rule preserves outer quote boundaries and
    # escape pairs; fallback consumes unquoted/plain headers to line end and
    # stops before unescaped closing quotes in JSON structural positions.
    # #912: also fold RFC 7230 obs-fold continuation lines for Cookie/Set-Cookie
    # and Digest Authorization, scrub multi-pair cookie= values, and guard the
    # generic Authorization rule against re-matching [REDACTED] (stray ']').
    (r'''(?i)(?P<lead>[:=][ \t]*|[\[{,][ \t]*|^[ \t]*)(?P<q>["'])(?P<prefix>(?:\\[\s\S]|[^"'\\\r\n])*?\b(?:set-)?cookie\b[ \t]*:[ \t]*)(?P<value>(?:\\[\s\S]|(?!(?P=q))[^\\\r\n])*?)(?=(?P=q))''', r'\g<lead>\g<q>\g<prefix>[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)\b([ \t]*:[ \t]*)(?![ \t]*\[REDACTED\])(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))*(?:\r?\n(?![ \t]*(?:[}\]]|[\"'][^\"'\r\n]*[\"'][ \t]*:|(?!(?:set-)?cookie\b)[A-Za-z0-9_-]+[ \t]*:))[ \t]+(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))+)*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)([ \t]*=[ \t]*)(?![ \t]*\[REDACTED\])(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*(?:[ \t]*;[ \t]*(?:\r?\n[ \t]+)?(?!(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*)*(?:[ \t]*;(?=[ \t]*(?:(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))))?''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)([ \t]*[:=][ \t]*)([A-Za-z][A-Za-z0-9_-]*)(?:[ \t]+|\r?\n[ \t]*)[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+)(?:[ \t]*(?:\r?\n[ \t]*)?,[ \t]*(?:\r?\n[ \t]*)?[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+))*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)(\s*[:=]\s*)(?![ \t]*\[REDACTED\])(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s\"',}\]]+''', r'\1\2[REDACTED]'),
    (r'''(?i)(x-goog-api-key|x-goog-signature|x-amz-signature|x-amz-credential|api-key|signature|credential)\s*[:=]\s*(?![ \t]*\[REDACTED\])[^\s\"',}]+''', r'\1=[REDACTED]'),
    # #611: env assignments with arbitrary prefixes (OPENAI_API_KEY=,
    # GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=). Require a credential suffix at
    # the end of the key so max_tokens=, token_count=, password_policy= stay
    # untouched. Keep this block identical in all three synced pattern lists.
    (r'''(?i)\b((?:[A-Za-z0-9_]*(?:SECRET_ACCESS_KEY|SECRET_KEY|API_KEY|ACCESS_KEY_ID|ACCESS_KEY|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL|SIGNATURE|AUTHORIZATION|COOKIE|TOKEN|SECRET|_KEY|_AUTH|_SIG)|KEY|AUTH|SIG))(\s*=\s*)(?![ \t]*\[REDACTED\])(?:\\?\"(?:[^\"\\]|\\[\s\S])*\\?\"|\\?'(?:[^'\\]|\\[\s\S])*\\?'|(?:\\[\s\S]|[^\s\",}\]])+(?:\"(?![ \t]*(?:[,:}\]]|\r?\n|$))[^\n]*)?)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*)(?!(?:\[REDACTED\]|\\*[\"']))[^\s\"',}]+''', r'\1\2[REDACTED]'),
    (r'(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'\1\2[REDACTED]"'),
    (r"(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*')(?:[^'\\]|\\[\s\S])*'", r"\1\2[REDACTED]'"),
    (r'(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', r'Bearer [REDACTED]'),
    (r'sk-[A-Za-z0-9_\-]{8,}', r'[REDACTED]'),
    (r'(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}', r'[REDACTED]'),
    (r'github_pat_[A-Za-z0-9_]{20,}', r'[REDACTED]'),
    (r'AIza[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    # #836: unkeyed OAuth/Slack/GitLab/npm token prefixes.
    (r'ya29\.[A-Za-z0-9._\-]{10,}', r'[REDACTED]'),
    (r'xox[baprs]-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'glpat-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'npm_[A-Za-z0-9_]{10,}', r'[REDACTED]'),
    (r'eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*', r'[REDACTED-JWT]'),
    # #655 P3: separated-flag (`--password VALUE`, `--api-key VALUE`) and
    # bare (`token VALUE`) credential values, which the `[:=]` rules
    # above miss; the flag form requires the credential name to end the
    # flag token so `--password-policy strict` stays untouched. AKIA:
    # an AKIA-prefixed run of 16+ uppercase/digits is an AWS key ID
    # (short AKIA-like strings stay untouched).
    (r'''(?i)(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\s+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|x-goog-api-key))([ \t]+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    # #1030/CI: strace execve argv renders flags and values as quoted,
    # comma-separated list elements (`"--password", "VALUE"`), so the
    # whitespace-separated argv rule above misses it. Pair the quoted flag
    # with the following quoted value (strace escaping included).
    (r'''(?i)"(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature|x-goog-api-key))"(\s*,\s*)"(?:[^"\\]|\\[\s\S])*"''', r'"\1"\2"[REDACTED]"'),
    (r'\b(?:AKIA|ASIA)[0-9A-Z]{16,}', r'[REDACTED]'),
]
# Credential arrays/objects at any nesting depth: the regexes cannot
# count brackets, so a string-aware scan drops the whole value first.
# An unterminated value is dropped up to the end of the string that
# embeds it, or of the text. Keep all three copies identical.
def _scrub_credential_containers(text):
    opener = re.compile(r'''(?i)(?<!\\)(\\*)(["'])[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)\1\2\s*:\s*([\[{])''')
    marks = re.compile(r'''(\\*)(["'])|[\[\]{}]''')
    out, pos = [], 0
    while True:
        start = opener.search(text, pos)
        if start is None:
            return "".join(out) + text[pos:]
        escape, quote, bracket = start.group(1), start.group(2), start.group(3)
        depth, inside, at = 1, None, start.end()
        while depth:
            mark = marks.search(text, at)
            if mark is None:
                at = len(text)
                break
            if mark.group(2) is None:
                if inside is None:
                    depth += 1 if mark.group(0) in "[{" else -1
            else:
                run = len(mark.group(1))
                if mark.group(2) == '"' and run < len(escape):
                    at = mark.start()
                    break
                if inside is None:
                    inside = (mark.group(2), run)
                elif mark.group(2) == inside[0] and run % (2 * inside[1] + 2) == inside[1]:
                    inside = None
            at = mark.end()
        value = escape + quote + "[REDACTED]" + escape + quote
        out.append(text[pos:start.end() - 1] + ("[" + value + "]" if bracket == "[" else value))
        pos = at
def _redact_pem_private_key(text):
    match = re.search(r"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----", text)
    return text if match is None else text[:match.start()] + "[REDACTED]"
def _scrub_argv_element(part):
    part = re.sub(_argv_patterns[0][0], _argv_patterns[0][1], part)
    part = _redact_pem_private_key(part)
    part = _scrub_credential_containers(part)
    for _pat, _repl in _argv_patterns[1:]:
        part = re.sub(_pat, _repl, part)
    return part
# #1030: separated credential flags (--password VALUE, --api-key VALUE) are
# distinct /proc cmdline argv elements, so per-element redaction cannot pair
# them; scrub the following element as the flag's value.
_credential_flag_re = re.compile(r'(?i)^[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature|x-goog-api-key)$')
def _scrub_argv_parts(parts):
    out = []
    redact_next = False
    for part in parts:
        if redact_next:
            out.append("[REDACTED]")
            redact_next = False
            continue
        out.append(_scrub_argv_element(part))
        if _credential_flag_re.match(part):
            redact_next = True
    return out
try:
    root = int(sys.argv[1])
except ValueError:
    sys.exit(0)
children = defaultdict(list)
ppid_of = {}
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    pid = int(name)
    try:
        with open("/proc/%d/status" % pid, "rb") as f:
            for line in f:
                if line.startswith(b"PPid:"):
                    ppid = int(line.split()[1])
                    ppid_of[pid] = ppid
                    children[ppid].append(pid)
                    break
    except (OSError, ValueError, IndexError):
        continue
queue = [root]
seen = set()
order = []
while queue:
    pid = queue.pop(0)
    if pid in seen:
        continue
    seen.add(pid)
    order.append(pid)
    queue.extend(sorted(children.get(pid, [])))
for pid in sorted(order):
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            raw = f.read()
    except OSError:
        continue
    parts = _scrub_argv_parts([p.decode("utf-8", "replace") for p in raw.split(b"\0") if p])
    argv = shlex.join(parts) if parts else "(empty cmdline: kernel thread or zombie)"
    print("proc pid=%d ppid=%d argv=%s" % (pid, ppid_of.get(pid, -1), argv))
PYEOF
}

# --- model lock ------------------------------------------------------------
# Parse the flag region of argv up to a separated --print/-p form or the
# first non-flag (subcommand/positional prompt) argument, so a --model token
# in positional prompt text cannot spoof the lock decision. Known agy 1.6.3
# separated-value flags and hidden root value flags from GT §2 (#716:
# --app_data_dir, --gemini_dir, --release_base_url, --csrf_token,
# --host_bridge_url, --remote-control-name) consume their value. An
# attached --print=... (or
# -p...) does NOT end the scan: agy parses trailing flags, so any token
# after an attached prompt flag rejects fail-closed (#610). The separated
# `--print <prompt>` form is rejected outright: agy consumes the next token
# as the prompt and ignores the real prompt (exit 2), so the harness
# mandates the attached --print='...' form. Duplicate --model in the flag
# region rejects (agy precedence unverified; never last-wins).
# Env tier: a set AGY_MODEL (or ANTIGRAVITY_MODEL/GEMINI_MODEL) must exactly
# equal the argv-resolved model; any other gemini-helium-* tier rejects even
# with --allow-helium-tier, unless argv itself resolves to that tier and env
# matches argv exactly.
MODEL=""
MODEL_COUNT=0
EFFORT=""
EFFORT_COUNT=0
SEPARATED_PRINT=0
LOCK_MODE=""
LOCK_DECISION="accept"
LOCK_REASON=""
NORM_FLAG=""

normalize_agy_flag() { # normalize single-dash Go long flags to double-dash form (#1218)
  local arg="$1" body="" name="" rest="" has_eq=0
  NORM_FLAG="$arg"
  case "$arg" in
  --* | -?*) ;;
  *) return 0 ;;
  esac
  case "$arg" in
  --*) return 0 ;;
  esac
  body="${arg#-}"
  case "$body" in
  *'='*)
    name="${body%%=*}"
    rest="${body#*=}"
    has_eq=1
    ;;
  *) name="$body" ;;
  esac
  case "$name" in
  model | effort | mode | input-format | output-format | print-timeout | json-schema | hub-port | settings | add-dir | agent | conversation | resume | prompt | prompt-interactive | log-file | project | app_data_dir | gemini_dir | release_base_url | csrf_token | host_bridge_url | remote-control-name | cdp_port | local_chrome_user_data_dir | print | help | version)
    if [ "$has_eq" = "1" ]; then
      NORM_FLAG="--${name}=${rest}"
    else
      NORM_FLAG="--${name}"
    fi
    ;;
  esac
}

evaluate_model_lock() {
  local first="" a="" i=0 v="" val="" required="" attached_print=0 trailing_after_print=0 meta_flag="" arg="" model_tier=""
  MODEL=""
  MODEL_COUNT=0
  EFFORT=""
  EFFORT_COUNT=0
  SEPARATED_PRINT=0
  LOCK_MODE=""
  LOCK_DECISION="accept"
  LOCK_REASON=""
  while [ "$i" -lt "${#AGY_ARGS[@]}" ]; do
    a="${AGY_ARGS[$i]}"
    normalize_agy_flag "$a"
    a="$NORM_FLAG"
    if [ "$attached_print" = "1" ]; then
      trailing_after_print=1
    fi
    case "$a" in
    --)
      break
      ;;
    --print)
      SEPARATED_PRINT=1
      break
      ;;
    --print=*)
      # Attached prompt: keep scanning so trailing flags/models cannot
      # reach agy unvalidated (#610); any token after it rejects below.
      attached_print=1
      i=$((i + 1))
      ;;
    --model)
      MODEL_COUNT=$((MODEL_COUNT + 1))
      if [ $((i + 1)) -lt "${#AGY_ARGS[@]}" ]; then
        MODEL="${AGY_ARGS[$((i + 1))]}"
        i=$((i + 2))
      else
        MODEL=""
        i=$((i + 1))
      fi
      ;;
    --model=*)
      MODEL_COUNT=$((MODEL_COUNT + 1))
      MODEL="${a#--model=}"
      i=$((i + 1))
      ;;
    --effort)
      EFFORT_COUNT=$((EFFORT_COUNT + 1))
      if [ $((i + 1)) -lt "${#AGY_ARGS[@]}" ]; then
        EFFORT="${AGY_ARGS[$((i + 1))]}"
        i=$((i + 2))
      else
        EFFORT=""
        i=$((i + 1))
      fi
      ;;
    --effort=*)
      EFFORT_COUNT=$((EFFORT_COUNT + 1))
      EFFORT="${a#--effort=}"
      i=$((i + 1))
      ;;
    --mode | --input-format | --output-format | --print-timeout | --json-schema | --hub-port | --settings | --add-dir | --agent | --conversation | --resume | -r | --prompt | --prompt-interactive | -i | --log-file | --project | --app_data_dir | --gemini_dir | --release_base_url | --csrf_token | --host_bridge_url | --remote-control-name | --cdp_port | --local_chrome_user_data_dir)
      # Known flags taking a separated value: consume the value so it is
      # neither mistaken for a prompt nor scanned as a flag (#735 aliases:
      # --resume/-r, --prompt, --prompt-interactive/-i; #1056 hidden root
      # value flags from GT §2 #716; #1219 cdp_port/
      # local_chrome_user_data_dir non-bool root flags).
      i=$((i + 2))
      ;;
    -p)
      SEPARATED_PRINT=1
      break
      ;;
    -p*)
      attached_print=1
      i=$((i + 1))
      ;;
    --*)
      # Boolean flag or --flag=value: still in the flag region.
      i=$((i + 1))
      ;;
    -*)
      i=$((i + 1))
      ;;
    *)
      # First non-flag (subcommand or prompt) ends the pre-prompt region.
      break
      ;;
    esac
  done
  first="${AGY_ARGS[0]:-}"
  case "$first" in
  --version | --help | -h | help | models | model | agent | agents | changelog | usage | conversations | plugin | plugins | install | acp | agentview | login | logout | mcp | mic-serve | remote-control | server | update)
    # #832: meta commands take no model and never take a prompt. Continue
    # scanning the FULL argv (past the first meta subcommand token) for any
    # trailing --model/--print/prompt flag; reject fail-closed instead of
    # granting meta-no-model while agy could parse the smuggled flags.
    for arg in "${AGY_ARGS[@]}"; do
      normalize_agy_flag "$arg"
      case "$NORM_FLAG" in
      --model | --model=* | --print | --print=* | -p | -p* | --prompt | --prompt=* | --prompt-interactive | --prompt-interactive=* | -i | -i*)
        meta_flag="$arg"
        break
        ;;
      esac
    done
    if [ -n "$meta_flag" ]; then
      LOCK_DECISION="reject"
      LOCK_MODE="locked"
      LOCK_REASON="meta command '$first' must not take model/prompt flag '$meta_flag'; meta invocations require lock_mode=meta-no-model"
    elif [ -z "$MODEL" ] && [ "$MODEL_COUNT" -eq 0 ]; then LOCK_MODE="meta-no-model"; fi
    ;;
  esac
  if [ "$SEPARATED_PRINT" = "1" ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    LOCK_REASON="separated --print/-p form rejected; use attached --print='...' form (agy consumes the next token as the prompt and ignores the real prompt, exit 2)"
  elif [ "$trailing_after_print" = "1" ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    LOCK_REASON="token(s) after attached --print=... form rejected fail-closed (agy parses trailing flags; model lock cannot verify the trailing region)"
  elif [ "$MODEL_COUNT" -gt 1 ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    LOCK_REASON="duplicate --model ($MODEL_COUNT occurrences in pre-prompt flag region); rejecting instead of last-wins (agy precedence unverified)"
  elif [ "$MODEL_COUNT" -eq 1 ] && [ -z "$MODEL" ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    LOCK_REASON="--model given without a value in pre-prompt flag region"
  elif [ -n "$MODEL" ]; then
    if [ -n "$GATEWAY_MODEL" ]; then
      if [ -z "${AGY_LLM_GATEWAY_URL:-}" ]; then
        LOCK_DECISION="reject"
        LOCK_MODE="locked"
        LOCK_REASON="--gateway-model '$GATEWAY_MODEL' requires AGY_LLM_GATEWAY_URL to be set (refusing non-gateway fallback)"
      elif [ "$MODEL" = "$GATEWAY_MODEL" ]; then
        LOCK_MODE="gateway-model"
        LOCK_REASON="--gateway-model: $MODEL"
      else
        LOCK_DECISION="reject"
        LOCK_MODE="locked"
        LOCK_REASON="model '$MODEL' != --gateway-model '$GATEWAY_MODEL'"
      fi
    elif [ "$MODEL" = "$LOCKED_MODEL" ]; then
      LOCK_MODE="locked"
      LOCK_REASON="exact $LOCKED_MODEL"
    elif [ "$ALLOW_ANY_HELIUM_TIER" = "1" ] && printf '%s' "$MODEL" | grep -Eq '^gemini-helium-(low|medium|high|xhigh)$'; then
      LOCK_MODE="helium-tier-allowed"
      LOCK_REASON="--allow-helium-tier: $MODEL"
    else
      LOCK_DECISION="reject"
      LOCK_MODE="locked"
      LOCK_REASON="model '$MODEL' != required '$LOCKED_MODEL'"
    fi
  elif [ -z "$LOCK_MODE" ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    if [ -n "$GATEWAY_MODEL" ]; then
      LOCK_REASON="no --model given for a model-taking invocation; --gateway-model '$GATEWAY_MODEL' requires explicit --model $GATEWAY_MODEL"
    else
      LOCK_REASON="no --model given for a model-taking invocation; harness requires explicit --model $LOCKED_MODEL"
    fi
  fi
  # #838: a tier-suffixed --model conflicts with --effort unless the effort
  # matches the model's suffix tier (GT §2 #482). Reject discordant or
  # duplicate/empty --effort in pre-flight so agy is never spawned for it.
  if [ "$LOCK_DECISION" = "accept" ] && [ -n "$MODEL" ] && [ "$EFFORT_COUNT" -gt 0 ]; then
    if [ "$EFFORT_COUNT" -gt 1 ]; then
      LOCK_DECISION="reject"
      LOCK_MODE="locked"
      LOCK_REASON="duplicate --effort ($EFFORT_COUNT occurrences in pre-prompt flag region); rejecting instead of last-wins (agy precedence unverified)"
    elif [ -z "$EFFORT" ]; then
      LOCK_DECISION="reject"
      LOCK_MODE="locked"
      LOCK_REASON="--effort given without a value in pre-prompt flag region"
    else
      model_tier=""
      # #989: cover every tier-suffixed model id (helium and gateway-model
      # allowlisted ids such as gemini-4-neon-high), not only Helium names.
      case "$MODEL" in
      *-low | *-medium | *-high | *-xhigh)
        model_tier="${MODEL##*-}"
        ;;
      esac
      if [ -n "$model_tier" ] && [ "$EFFORT" != "$model_tier" ]; then
        LOCK_DECISION="reject"
        LOCK_MODE="locked"
        LOCK_REASON="--model '$MODEL' tier '$model_tier' conflicts with --effort=$EFFORT (tier-suffixed --model requires matching --effort; fail closed)"
      fi
    fi
  fi
  # Env-var model overrides must not smuggle a different model.
  if [ "$LOCK_DECISION" = "accept" ]; then
    if [ -n "$MODEL" ]; then required="$MODEL"; else required="$LOCKED_MODEL"; fi
    for v in AGY_MODEL ANTIGRAVITY_MODEL GEMINI_MODEL; do
      val="$(printenv "$v" || true)"
      [ -n "$val" ] || continue
      if [ "$val" != "$required" ]; then
        LOCK_DECISION="reject"
        LOCK_REASON="env $v=$val does not exactly match argv-resolved model '$required' (required '$LOCKED_MODEL' unless argv itself resolves to an allowed helium tier and env matches argv exactly)"
        break
      fi
    done
  fi
  # #832: meta-command rejection stays final even when later model branches
  # would otherwise rewrite mode/reason for a matching locked model token.
  if [ -n "$meta_flag" ]; then
    LOCK_DECISION="reject"
    LOCK_MODE="locked"
    LOCK_REASON="meta command '$first' must not take model/prompt flag '$meta_flag'; meta invocations require lock_mode=meta-no-model"
  fi
}
evaluate_model_lock

START_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
MARKER="$RAW_DIR/marker"
: >"$MARKER"
sleep 0.05

write_command_json() { # write_command_json <exit> <end_iso> <extra_note>
  python3 - "$BUNDLE/command.json" "$TEAM_ID" "$RUN_ID" "$WORKSPACE" "$AGY_BIN" "$AGY_SHA256" \
    "$LOCKED_MODEL" "$LOCK_MODE" "$LOCK_DECISION" "$LOCK_REASON" "$START_ISO" "$2" "$1" "$3" \
    "${AGY_ARGS[@]}" <<'PYEOF'
import json, os, re, sys
(out, team, run_id, workspace, agy_bin, agy_sha, locked, lock_mode, decision,
 reason, start, end, exit_code, note) = sys.argv[1:15]
argv = sys.argv[15:]
# Scrub credential-bearing metadata (the prompt argv above all) BEFORE
# serialization, on both accepted and rejected paths — the same patterns
# as redact() above; keep in sync.
_redact_patterns = [
    # #655 P3: PEM blocks and URL-userinfo passwords first, so the
    # generic key/value rules below can never partially consume them
    # (leaving a PEM body or credential URL behind a mangled prefix).
    (r'(?i)-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----', r'[REDACTED]'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://[^\s/:@]*):[^\s/@]+@', r'\1:[REDACTED]@'),
    (r'(?i)\b([a-z][a-z0-9+.\-]*://)[^\s/:@]+@', r'\1[REDACTED]@'),
    # #1205/#1220/#1322: URL query credential params keep their delimiter and
    # following query params while scrubbing the value (key/sig/auth and all
    # other credential-shaped names).
    (r'''(?i)([?&](?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|x-amz-credential|x-amz-signature|x-goog-signature|key|auth|sig|signature)=)(?![ \t]*\[REDACTED\])([^&#\s"'<>]+)''', r'\1[REDACTED]'),
    # #1153: YAML block-scalar credential values (`password: |`, `api_key: >-`)
    # keep the value on indented continuation lines; scrub the whole block
    # before the single-line colon rules can consume only the marker.
    (r'''(?im)^((?P<yamlindent>[ \t]*)[^\r\n]*?(?<![A-Za-z0-9_-])(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)[ \t]*:[ \t]*)[|>][-+0-9]*[ \t]*(?:\r?\n(?:(?=[ \t]*\r?$)|(?P=yamlindent)[ \t]+[^\r\n]*))*''', r'\1[REDACTED]'),
    (r'(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'"\1"\2[REDACTED]"'),
    (r"(?i)'([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))'(\s*:\s*')(?:[^'\\]|\\[\s\S])*'", r"'\1'\2[REDACTED]'"),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\[\s\S])*?(\\+)"(?=\s*(?:[,}\]]|\.\.\.|\||$))', r'\1"\2\3"\4\5"[REDACTED]\6"'),
    (r'(?i)(\\+)"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)"(\s*:\s*)(\\+)"(?:[^"\\]|\\(?!")[\s\S])*?(?="(?:\.\.\.|\s*[,\]]))', r'\1"\2\3"\4\5"[REDACTED]'),
    # #966: JSON/escaped-JSON credential arrays and objects (all credential
    # keys, including nested shapes) are scrubbed before the scalar
    # rules can mangle them; arrays keep an array value, objects a
    # redacted string, so valid JSON stays valid.
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\])|\[(?:(?:\\[\s\S]|[^\[\]\\]))*\])*\])*\]', r'\1"\2\3"\4[\1"[REDACTED]\3"]'),
    (r'(?i)(\\+)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\\+)\"(\s*:\s*)\{(?:(?:\\[\s\S]|[^{}\\])|\{(?:(?:\\[\s\S]|[^{}\\]))*\})*\}', r'\1"\2\3"\4\1"[REDACTED]\3"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\[(?:(?:[^\[\]"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\])*\])*\]''', r'"\1"\2["[REDACTED]"]'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*:\s*)\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|\{(?:(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))*\})*\}''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)(?P<qv>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[,\s}\]])[^\s\"',}\]]*''', r'"\1"\2"[REDACTED]"'),
    (r'''(?i)\"([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\"(\s*[:=]\s*)(?!\[|\{)[^\s\"',}\]]+''', r'"\1"\2[REDACTED]'),
    # #836: multi-value Cookie/Set-Cookie header values are redacted through
    # end-of-header-value (not just the first pair); Digest Authorization
    # parameters are scrubbed before the generic Authorization rule can
    # partially consume them and leak the trailing response=... parameters.
    # #836/CR: quoted/JSON field rule preserves outer quote boundaries and
    # escape pairs; fallback consumes unquoted/plain headers to line end and
    # stops before unescaped closing quotes in JSON structural positions.
    # #912: also fold RFC 7230 obs-fold continuation lines for Cookie/Set-Cookie
    # and Digest Authorization, scrub multi-pair cookie= values, and guard the
    # generic Authorization rule against re-matching [REDACTED] (stray ']').
    (r'''(?i)(?P<lead>[:=][ \t]*|[\[{,][ \t]*|^[ \t]*)(?P<q>["'])(?P<prefix>(?:\\[\s\S]|[^"'\\\r\n])*?\b(?:set-)?cookie\b[ \t]*:[ \t]*)(?P<value>(?:\\[\s\S]|(?!(?P=q))[^\\\r\n])*?)(?=(?P=q))''', r'\g<lead>\g<q>\g<prefix>[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)\b([ \t]*:[ \t]*)(?![ \t]*\[REDACTED\])(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))*(?:\r?\n(?![ \t]*(?:[}\]]|[\"'][^\"'\r\n]*[\"'][ \t]*:|(?!(?:set-)?cookie\b)[A-Za-z0-9_-]+[ \t]*:))[ \t]+(?:\\[\s\S]|[^\"'\r\n\\]|[\"'](?![ \t]*(?:[}\]])(?=[ \t]*(?:[,}\]\r\n]|$))|,(?=[ \t]*\"[^\"\r\n]*\"\s*:)))+)*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b((?:set-)?cookie)([ \t]*=[ \t]*)(?![ \t]*\[REDACTED\])(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*(?:[ \t]*;[ \t]*(?:\r?\n[ \t]+)?(?!(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|[^\s"',;}\]={]|'(?=[^\s"',;}\]]))(?:(?:=(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\;]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\})|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\{(?:[^{}"'\\]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\})*\}|=|[^\s"',;}\]={]|'(?=[^\s"',;}\]])))*)*(?:[ \t]*;(?=[ \t]*(?:(?:authorization\b|bearer\b|[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|key|auth|sig|_KEY)\b))))?''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)([ \t]*[:=][ \t]*)([A-Za-z][A-Za-z0-9_-]*)(?:[ \t]+|\r?\n[ \t]*)[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+)(?:[ \t]*(?:\r?\n[ \t]*)?,[ \t]*(?:\r?\n[ \t]*)?[A-Za-z0-9_-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^,\s]+))*''', r'\1\2[REDACTED]'),
    (r'''(?i)\b(authorization)(\s*[:=]\s*)(?![ \t]*\[REDACTED\])(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s\"',}\]]+''', r'\1\2[REDACTED]'),
    (r'''(?i)(x-goog-api-key|x-goog-signature|x-amz-signature|x-amz-credential|api-key|signature|credential)\s*[:=]\s*(?![ \t]*\[REDACTED\])[^\s\"',}]+''', r'\1=[REDACTED]'),
    # #611: env assignments with arbitrary prefixes (OPENAI_API_KEY=,
    # GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=). Require a credential suffix at
    # the end of the key so max_tokens=, token_count=, password_policy= stay
    # untouched. Keep this block identical in all three synced pattern lists.
    (r'''(?i)\b((?:[A-Za-z0-9_]*(?:SECRET_ACCESS_KEY|SECRET_KEY|API_KEY|ACCESS_KEY_ID|ACCESS_KEY|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL|SIGNATURE|AUTHORIZATION|COOKIE|TOKEN|SECRET|_KEY|_AUTH|_SIG)|KEY|AUTH|SIG))(\s*=\s*)(?![ \t]*\[REDACTED\])(?:\\?\"(?:[^\"\\]|\\[\s\S])*\\?\"|\\?'(?:[^'\\]|\\[\s\S])*\\?'|(?:\\[\s\S]|[^\s\",}\]])+(?:\"(?![ \t]*(?:[,:}\]]|\r?\n|$))[^\n]*)?)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*)(?!(?:\[REDACTED\]|\\*[\"']))[^\s\"',}]+''', r'\1\2[REDACTED]'),
    (r'(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*\")(?:[^\"\\]|\\[\s\S])*\"', r'\1\2[REDACTED]"'),
    (r"(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))\b(\s*[:=]\s*')(?:[^'\\]|\\[\s\S])*'", r"\1\2[REDACTED]'"),
    (r'(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', r'Bearer [REDACTED]'),
    (r'sk-[A-Za-z0-9_\-]{8,}', r'[REDACTED]'),
    (r'(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}', r'[REDACTED]'),
    (r'github_pat_[A-Za-z0-9_]{20,}', r'[REDACTED]'),
    (r'AIza[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    # #836: unkeyed OAuth/Slack/GitLab/npm token prefixes.
    (r'ya29\.[A-Za-z0-9._\-]{10,}', r'[REDACTED]'),
    (r'xox[baprs]-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'glpat-[A-Za-z0-9_\-]{10,}', r'[REDACTED]'),
    (r'npm_[A-Za-z0-9_]{10,}', r'[REDACTED]'),
    (r'eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*', r'[REDACTED-JWT]'),
    # #655 P3: separated-flag (`--password VALUE`, `--api-key VALUE`) and
    # bare (`token VALUE`) credential values, which the `[:=]` rules
    # above miss; the flag form requires the credential name to end the
    # flag token so `--password-policy strict` stays untouched. AKIA:
    # an AKIA-prefixed run of 16+ uppercase/digits is an AWS key ID
    # (short AKIA-like strings stay untouched).
    (r'''(?i)(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature))(\s+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    (r'''(?i)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|x-goog-api-key))([ \t]+)(?:\"(?:[^\"\\]|\\[\s\S])*\"|'(?:[^'\\]|\\[\s\S])*'|[^\s\"',}]+)''', r'\1\2[REDACTED]'),
    # #1030/CI: strace execve argv renders flags and values as quoted,
    # comma-separated list elements (`"--password", "VALUE"`), so the
    # whitespace-separated argv rule above misses it. Pair the quoted flag
    # with the following quoted value (strace escaping included).
    (r'''(?i)"(--[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature|x-goog-api-key))"(\s*,\s*)"(?:[^"\\]|\\[\s\S])*"''', r'"\1"\2"[REDACTED]"'),
    (r'\b(?:AKIA|ASIA)[0-9A-Z]{16,}', r'[REDACTED]'),
]
# Credential arrays/objects at any nesting depth: the regexes cannot
# count brackets, so a string-aware scan drops the whole value first.
# An unterminated value is dropped up to the end of the string that
# embeds it, or of the text. Keep all three copies identical.
def _scrub_credential_containers(text):
    opener = re.compile(r'''(?i)(?<!\\)(\\*)(["'])[A-Za-z0-9_-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature)\1\2\s*:\s*([\[{])''')
    marks = re.compile(r'''(\\*)(["'])|[\[\]{}]''')
    out, pos = [], 0
    while True:
        start = opener.search(text, pos)
        if start is None:
            return "".join(out) + text[pos:]
        escape, quote, bracket = start.group(1), start.group(2), start.group(3)
        depth, inside, at = 1, None, start.end()
        while depth:
            mark = marks.search(text, at)
            if mark is None:
                at = len(text)
                break
            if mark.group(2) is None:
                if inside is None:
                    depth += 1 if mark.group(0) in "[{" else -1
            else:
                run = len(mark.group(1))
                if mark.group(2) == '"' and run < len(escape):
                    at = mark.start()
                    break
                if inside is None:
                    inside = (mark.group(2), run)
                elif mark.group(2) == inside[0] and run % (2 * inside[1] + 2) == inside[1]:
                    inside = None
            at = mark.end()
        value = escape + quote + "[REDACTED]" + escape + quote
        out.append(text[pos:start.end() - 1] + ("[" + value + "]" if bracket == "[" else value))
        pos = at
def _redact_pem_private_key(text):
    match = re.search(r"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----", text)
    return text if match is None else text[:match.start()] + "[REDACTED]"
def _redact_text(s):
    if not isinstance(s, str):
        return s
    s = re.sub(_redact_patterns[0][0], _redact_patterns[0][1], s)
    s = _redact_pem_private_key(s)
    s = _scrub_credential_containers(s)
    for _pat, _repl in _redact_patterns[1:]:
        s = re.sub(_pat, _repl, s)
    return s
# #1030: separated credential flags (--password VALUE, --api-key VALUE) are
# separate argv elements; scrub the following element as the flag's value
# before serializing command.json.
_credential_flag_re = re.compile(r'(?i)^[\w-]*?(?:secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|passwd|password|token|secret|authorization|cookie|credentials|credential|key|auth|sig|signature|x-goog-api-key)$')
def _redact_argv(argv_list):
    out = []
    redact_next = False
    for value in argv_list:
        if redact_next:
            out.append("[REDACTED]")
            redact_next = False
            continue
        out.append(_redact_text(value))
        if _credential_flag_re.match(value):
            redact_next = True
    return out
argv = _redact_argv(argv)
note = _redact_text(note)
reason = _redact_text(reason)
workspace = _redact_text(workspace)
env_names = sorted(k for k in os.environ.keys())
doc = {
  "team_id": team, "run_id": run_id, "workspace": workspace,
  "agy_bin": agy_bin, "agy_sha256": agy_sha, "agy_argv": argv,
  "cwd": workspace, "started_utc": start, "ended_utc": end,
  "exit_code": int(exit_code) if str(exit_code).lstrip("-").isdigit() else exit_code,
  "model_lock": {"locked_model": locked, "mode": lock_mode,
                 "decision": decision, "reason": reason},
  "env_var_names_redacted_values": env_names,
  "harness": "trace-agy.sh", "note": note,
  # #474/#476 evidence: which conversation ids this run exposed (the only
  # ids eligible for agent-traces capture) and which output format the
  # pre-prompt --output-format flag requested (stream.jsonl labels
  # against this). Env-fed so the positional argv contract above is
  # unchanged; empty on the rejected-before-spawn path.
  "attributed_conversation_ids": [_redact_text(v) for v in os.environ.get("TRACE_ATTRIBUTED_IDS_CSV", "").split(",") if v],
  "output_format_requested": _redact_text(os.environ.get("TRACE_OUTPUT_FORMAT", "")) or None,
  "gateway": {
    "model": _redact_text(os.environ.get("TRACE_GATEWAY_MODEL", "")) or None,
    "url_set": os.environ.get("TRACE_GATEWAY_URL_SET", "0") == "1",
    "wire_protocol": _redact_text(os.environ.get("TRACE_GATEWAY_WIRE_PROTOCOL", "")) or None,
  },
}
with open(out, "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2, sort_keys=True)
PYEOF
}

manifest_expected_count() { # bundle files the MANIFEST must list (recipe excludes MANIFEST.sha256 + .MANIFEST.tmp)
  (cd "$BUNDLE" && find . -type f ! -name MANIFEST.sha256 ! -name .MANIFEST.tmp ! -path ./INCOMPLETE.txt -print0 2>/dev/null | tr -cd '\000' | wc -c) | awk '{print $1 + 0}'
}

finish_manifest() {
  # Completeness cross-check (#661 P2): `sha256sum -c` alone validates
  # only listed entries, so a truncated generation (find/sort/xargs or
  # sha256sum death, stderr no longer suppressed) would pass silently.
  # Compare MANIFEST line count against the bundle file count (same
  # exclusion recipe as generation); on mismatch record
  # MANIFEST-INCOMPLETE.txt in-bundle, regenerate once (the retry
  # counts the marker file itself, so a recovered manifest lists it),
  # and fail non-zero if any attempt mismatched or the pipeline died.
  local attempt=0 gen_rc=0 mismatch=0 expected=0 manifest_lines=0 inner_rc=0
  while [ "$attempt" -lt 2 ]; do
    attempt=$((attempt + 1))
    gen_rc=0
    (
      set -o pipefail
      cd "$BUNDLE" || exit 1
      find . -type f ! -name MANIFEST.sha256 ! -name .MANIFEST.tmp ! -path ./INCOMPLETE.txt -print0 | sort -z | xargs -0 sha256sum >".MANIFEST.tmp"
      inner_rc=$?
      mv ".MANIFEST.tmp" MANIFEST.sha256 || exit 1
      exit "$inner_rc"
    ) || gen_rc=$?
    expected="$(manifest_expected_count)"
    case "$expected" in
    '' | *[!0-9]*) expected=0 ;;
    esac
    if [ -f "$BUNDLE/MANIFEST.sha256" ]; then
      manifest_lines="$(awk 'END {print NR + 0}' "$BUNDLE/MANIFEST.sha256")"
    else
      manifest_lines=0
    fi
    case "$manifest_lines" in
    '' | *[!0-9]*) manifest_lines=0 ;;
    esac
    if [ "$gen_rc" -eq 0 ] && [ "$expected" = "$manifest_lines" ]; then
      rm -f "$BUNDLE/INCOMPLETE.txt"
      if [ "$mismatch" -eq 0 ]; then
        return 0
      fi
      return 1
    fi
    mismatch=1
    printf '# MANIFEST INCOMPLETE: manifest_lines=%s bundle_files=%s gen_rc=%s (bundle_files excludes MANIFEST.sha256/.MANIFEST.tmp)\n' "$manifest_lines" "$expected" "$gen_rc" >"$BUNDLE/MANIFEST-INCOMPLETE.txt" || true
  done
  return 1
}

if [ "$LOCK_DECISION" = "reject" ]; then
  echo "TRACE-AGY REJECTED (model lock): $LOCK_REASON" | tee "$RAW_DIR/stderr.raw" >&2
  redact "$RAW_DIR/stderr.raw" "$BUNDLE/stderr.log"
  : >"$BUNDLE/stdout.log"
  echo "# rejected before spawn (#476): no stream was produced; see stderr.log/command.json" >"$BUNDLE/stream.jsonl"
  : >"$BUNDLE/subprocesses.log"
  echo "# rejected before spawn; no agy process ran" >"$BUNDLE/fs-diff.patch"
  echo "# rejected before spawn; no copy attempted (no files considered, none skipped)" >"$BUNDLE/skipped-files.log"
  write_command_json 2 "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "rejected-by-model-lock; agy never spawned"
  finish_manifest
  echo "bundle: $BUNDLE"
  exit 2
fi

# --- agy --version probe (pre-trace, labelled) ------------------------------
# Runs BEFORE the before-snapshots: its filesystem effects are then excluded
# from fs-diff/agent-traces (the start marker is refreshed after it), and
# subprocesses.log carries a labelled pre-trace section, instead of the probe
# landing unattributed between before/after snapshots.
AGY_VERSION_PROBE="$(timeout -k "$KILL_AFTER_SECS" -- 20 "$AGY_BIN" --version 2>/dev/null || echo unknown)"
touch "$MARKER"

# --- snapshots (before) -----------------------------------------------------
STATE_SNAPSHOT_DIRS=("$WORKSPACE")
# conversations + the whole antigravity-cli root (covers daemon/, log/,
# implicit/, annotations/, root *.pb/*.pbtxt, conversation_summaries.db*)
# plus ~/.gemini/config (#470): size manifests only, never copied.
# #631: these snapshot-only scopes are ALWAYS registered even when absent
# before the run, so dirs created during the run are captured by the after
# manifests and fs-diff (snapshot() records `# absent:` for the before side).
for d in "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli" "$HOME/.gemini/config"; do
  STATE_SNAPSHOT_DIRS+=("$d")
done
for d in "${STATE_DIRS[@]}"; do STATE_SNAPSHOT_DIRS+=("$d"); done
i=0
for d in "${STATE_SNAPSHOT_DIRS[@]}"; do
  snapshot "$d" "$RAW_DIR/before-$i.txt"
  printf '%s\n' "$(safe_bundle_path "$d")" >>"$BUNDLE/state-snapshot/directories.txt"
  i=$((i + 1))
done
cp "$RAW_DIR"/before-*.txt "$BUNDLE/state-snapshot/" 2>/dev/null || true
snapshot_hashed_swarm "$HOME/.gemini/antigravity-cli/brain" "$RAW_DIR/before-brain-swarm-sha256.txt"
cp "$RAW_DIR/before-brain-swarm-sha256.txt" "$BUNDLE/state-snapshot/" 2>/dev/null || true
git_status_snapshot >"$RAW_DIR/git-before.txt"

# --- run (subprocess capture) ----------------------------------------------
{
  echo "# trace-agy subprocess capture for $TEAM_ID/$RUN_ID"
  echo "# --- pre-trace probe (ran before before-snapshots; effects excluded from fs-diff) ---"
  echo "# agy_version_probe: $AGY_VERSION_PROBE"
  echo "# NOTE: swarm workers are conversations inside the single agy pid, not child processes; pstree//proc capture cannot correlate a conversation_id/spawn/kill to a pid (see agent-traces brain swarm .json/transcripts for per-worker evidence)"
  echo "# agy_sha256: $AGY_SHA256"
  if command -v strace >/dev/null 2>&1; then
    echo "# strace: present (execve/openat appended to subprocesses.strace)"
  else
    echo "# strace: NOT INSTALLED on this host; using pstree/ps polling only (known harness limitation)"
  fi
} >"$RAW_DIR/subproc.log"

(
  cd "$WORKSPACE" || exit 126
  if command -v strace >/dev/null 2>&1; then
    # `-s 65536`: default strace -s 32 truncates argv strings mid-credential,
    # so redaction cannot see/close the value (CI #731/#769 leak). The
    # truncated-form redaction patterns above also scrub any remaining
    # strace truncation delimiter defensively.
    timeout -k "$KILL_AFTER_SECS" -- "$TIMEOUT_SECS" strace -f -s 65536 -e trace=execve,openat -o "$RAW_DIR/subprocesses.strace" \
      "$AGY_BIN" "${AGY_ARGS[@]}" >"$RAW_DIR/stdout.raw" 2>"$RAW_DIR/stderr.raw"
  else
    timeout -k "$KILL_AFTER_SECS" -- "$TIMEOUT_SECS" "$AGY_BIN" "${AGY_ARGS[@]}" >"$RAW_DIR/stdout.raw" 2>"$RAW_DIR/stderr.raw" &
    AGY_PID=$!
    while kill -0 "$AGY_PID" 2>/dev/null; do
      echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) pid=$AGY_PID ===" >>"$RAW_DIR/subproc.log"
      # Filter Go thread pseudo-entries (-{name},<tid> at end of line: leaf
      # thread lines only) out of the pstree dump; real process lines stay.
      # /proc cmdline capture below carries argv (pstree truncates/merges it).
      pstree -ap "$AGY_PID" 2>/dev/null | grep -vE -- '-{[A-Za-z0-9_.-]+\},[0-9]+[[:space:]]*$' >>"$RAW_DIR/subproc.log" || true
      echo "# /proc cmdlines (tree rooted at $AGY_PID; NUL-separated argv joined with spaces):" >>"$RAW_DIR/subproc.log"
      capture_proc_tree "$AGY_PID" "$RAW_DIR/subproc.log"
      sleep "$TRACE_PROC_POLL_SECS"
    done
    wait "$AGY_PID"
  fi
)
EXIT_CODE=$?

# Post-exit quiescence: server-side swarm workers can land brain files after
# the main agy process exits. Poll the brain dir until its signature is
# stable for QUIESCE_SECS (env-overridable, default 10, hard cap 120s)
# BEFORE the after-snapshot/agent-traces copy/MANIFEST, so late-landing
# workers are not missed. END_ISO is taken after quiescence.
quiesce_brain "$HOME/.gemini/antigravity-cli/brain" "$RAW_DIR/subproc.log"

END_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[ -f "$RAW_DIR/subprocesses.strace" ] && cat "$RAW_DIR/subprocesses.strace" >>"$RAW_DIR/subproc.log"

# --- artifacts --------------------------------------------------------------
redact "$RAW_DIR/stdout.raw" "$BUNDLE/stdout.log"
redact "$RAW_DIR/stderr.raw" "$BUNDLE/stderr.log"
# Stream detection (#476): parse ONLY the pre-prompt --output-format flag
# (same boundary rules as the model lock: stop at --print*/-p*/-- or the
# first non-flag token; all known agy 1.6.3 separated-value flags consume
# their value, including --settings/--add-dir/--agent/--conversation/
# --log-file/--project and #735 aliases --resume/-r, --prompt,
# --prompt-interactive/-i, plus hidden root value flags from GT §2 (#716:
# --app_data_dir, --gemini_dir, --release_base_url, --csrf_token,
# --host_bridge_url, --remote-control-name; #1056). Both
# `--output-format stream-json` and
# `--output-format=stream-json` count; `--input-format stream-json` alone
# does NOT (its value is consumed as the input-format value, never mistaken
# for the output format), and a `stream-json` token inside the prompt text
# cannot qualify the run.
WANT_STREAM=0
OUTPUT_FORMAT_REQUESTED=""
STREAM_I=0
while [ "$STREAM_I" -lt "${#AGY_ARGS[@]}" ]; do
  STREAM_A="${AGY_ARGS[$STREAM_I]}"
  normalize_agy_flag "$STREAM_A"
  STREAM_A="$NORM_FLAG"
  case "$STREAM_A" in
  -- | --print | --print=* | -p | -p*)
    break
    ;;
  --output-format)
    if [ $((STREAM_I + 1)) -lt "${#AGY_ARGS[@]}" ]; then
      OUTPUT_FORMAT_REQUESTED="${AGY_ARGS[$((STREAM_I + 1))]}"
    else
      OUTPUT_FORMAT_REQUESTED=""
    fi
    # #1243: duplicate --output-format is last-wins (agy honors the last
    # value); the first stream-json occurrence must not stick when a later
    # text/other value overrides it.
    if [ "$OUTPUT_FORMAT_REQUESTED" = "stream-json" ]; then WANT_STREAM=1; else WANT_STREAM=0; fi
    STREAM_I=$((STREAM_I + 2))
    ;;
  --output-format=*)
    OUTPUT_FORMAT_REQUESTED="${STREAM_A#--output-format=}"
    if [ "$OUTPUT_FORMAT_REQUESTED" = "stream-json" ]; then WANT_STREAM=1; else WANT_STREAM=0; fi
    STREAM_I=$((STREAM_I + 1))
    ;;
  --model | --mode | --effort | --input-format | --print-timeout | --json-schema | --hub-port | --settings | --add-dir | --agent | --conversation | --resume | -r | --prompt | --prompt-interactive | -i | --log-file | --project | --app_data_dir | --gemini_dir | --release_base_url | --csrf_token | --host_bridge_url | --remote-control-name | --cdp_port | --local_chrome_user_data_dir)
    STREAM_I=$((STREAM_I + 2))
    ;;
  --* | -*)
    STREAM_I=$((STREAM_I + 1))
    ;;
  *)
    break
    ;;
  esac
done
[ "$WANT_STREAM" = "1" ] && OUTPUT_FORMAT_REQUESTED="stream-json"
TRACE_OUTPUT_FORMAT="$OUTPUT_FORMAT_REQUESTED"
export TRACE_OUTPUT_FORMAT
if [ "$WANT_STREAM" = "1" ]; then
  redact "$RAW_DIR/stdout.raw" "$BUNDLE/stream.jsonl"
elif [ -n "$OUTPUT_FORMAT_REQUESTED" ]; then
  printf '# stream-json not requested (actual --output-format: %s); stdout.log holds the captured %s stdout\n' \
    "$OUTPUT_FORMAT_REQUESTED" "$OUTPUT_FORMAT_REQUESTED" >"$RAW_DIR/stream-placeholder.raw"
  redact "$RAW_DIR/stream-placeholder.raw" "$BUNDLE/stream.jsonl"
else
  echo "# stream-json not requested (actual --output-format: absent); see stdout.log" >"$BUNDLE/stream.jsonl"
fi
redact "$RAW_DIR/subproc.log" "$BUNDLE/subprocesses.log"

# fs diff (manifests + optional git status)
: >"$BUNDLE/fs-diff.patch"
i=0
for d in "${STATE_SNAPSHOT_DIRS[@]}"; do
  snapshot "$d" "$RAW_DIR/after-$i.txt"
  sd="$(safe_bundle_path "$d")"
  {
    echo "# state dir: $sd"
    echo "# NOTE: size-only manifest (size+path) for this scope; same-size content edits are NOT visible in this diff (content hashes cover only the brain-swarm section below)"
    diff -u --label "a/$sd" --label "b/$sd" "$RAW_DIR/before-$i.txt" "$RAW_DIR/after-$i.txt" || true
    if grep -q '^# INCOMPLETE:' "$RAW_DIR/before-$i.txt" "$RAW_DIR/after-$i.txt" 2>/dev/null; then
      echo "# INCOMPLETE: snapshot pipeline failed for state dir $sd (marker in state-snapshot manifest); this scope's diff must not be read as clean/unchanged"
    fi
  } >>"$BUNDLE/fs-diff.patch"
  cp "$RAW_DIR/after-$i.txt" "$BUNDLE/state-snapshot/" 2>/dev/null || true
  i=$((i + 1))
done
snapshot_hashed_swarm "$HOME/.gemini/antigravity-cli/brain" "$RAW_DIR/after-brain-swarm-sha256.txt"
cp "$RAW_DIR/after-brain-swarm-sha256.txt" "$BUNDLE/state-snapshot/" 2>/dev/null || true
{
  echo "# brain swarm sha256 (content hashes under */.system_generated/swarm/; same-size edits visible)"
  diff -u --label a/brain-swarm-sha256 --label b/brain-swarm-sha256 "$RAW_DIR/before-brain-swarm-sha256.txt" "$RAW_DIR/after-brain-swarm-sha256.txt" || true
  if grep -q '^# INCOMPLETE:' "$RAW_DIR/before-brain-swarm-sha256.txt" "$RAW_DIR/after-brain-swarm-sha256.txt" 2>/dev/null; then
    echo "# INCOMPLETE: swarm hash pipeline failed for brain scope (marker in state-snapshot manifest); this scope's diff must not be read as clean/unchanged"
  fi
} >>"$BUNDLE/fs-diff.patch"
git_status_snapshot >"$RAW_DIR/git-after.txt"
{
  echo "# git status (workspace)"
  diff -u --label a/git-status --label b/git-status "$RAW_DIR/git-before.txt" "$RAW_DIR/git-after.txt" || true
} >>"$BUNDLE/fs-diff.patch"
redact_in_place "$BUNDLE/fs-diff.patch"

# agent-traces: changed workspace files + briefing/handoff artifacts + transcripts
mkdir -p "$BUNDLE/agent-traces"
# Workspace traces (all extensions, including .db/.sqlite*/.pb) get uniform
# capture rules (#629): >=10M omitted+logged size, NUL/non-UTF-8 omitted+
# logged binary, text redacted before entering the bundle.
WORKSPACE_SKIPPED_TMP="$RAW_DIR/workspace-skipped.tmp"
: >"$WORKSPACE_SKIPPED_TMP"
ws_skip_log() { # ws_skip_log <rel> <reason detail>
  local rel="$1" detail="$2" safe_rel line
  safe_rel="$(safe_workspace_bundle_path "$rel")"
  line="$(printf 'workspace/%s\t%s' "$safe_rel" "$detail")"
  if ! grep -Fqx -- "$line" "$WORKSPACE_SKIPPED_TMP" 2>/dev/null; then
    printf '%s\n' "$line" >>"$WORKSPACE_SKIPPED_TMP"
  fi
}
is_text_trace() { # is_text_trace <file>: 0=UTF-8 text, 1=binary (NUL/non-UTF-8), 2=unreadable
  python3 - "$1" 2>/dev/null <<'PYEOF'
import sys
try:
    data = open(sys.argv[1], "rb").read()
except OSError:
    sys.exit(2)
if b"\x00" in data:
    sys.exit(1)
try:
    data.decode("utf-8")
except UnicodeDecodeError:
    sys.exit(1)
PYEOF
}
# #1028: workspace capture writes under agent-traces/<rel>, which collides
# with the attributed gemini trace namespaces. Route colliding workspace
# paths (and paths already under the escape namespace itself, keeping the
# mapping injective) through agent-traces/workspace/ so workspace evidence
# and gemini evidence can never overwrite each other; all other workspace
# paths keep their historical agent-traces/<rel> location.
workspace_trace_dst() { # workspace_trace_dst <rel>: print bundle-relative destination
  local rel="$1" first="${1%%/*}"
  case "$first" in
  gemini-brain | gemini-conversations | gemini-root | gemini-implicit | gemini-annotations | workspace)
    printf 'agent-traces/workspace/%s' "$rel"
    ;;
  *)
    printf 'agent-traces/%s' "$rel"
    ;;
  esac
}

capture_workspace_trace() { # capture_workspace_trace <src> <rel>
  local src="$1" rel="$2" safe_rel dst fsize text_rc
  safe_rel="$(safe_workspace_bundle_path "$rel")"
  dst="$BUNDLE/$(workspace_trace_dst "$safe_rel")"
  fsize="$(stat -c %s "$src" 2>/dev/null || echo 0)"
  if [ "$fsize" -ge 10485760 ]; then
    ws_skip_log "$rel" "size (oversized >=10M; omitted unredacted)"
    return 0
  fi
  is_text_trace "$src"
  text_rc=$?
  if [ "$text_rc" -eq 1 ]; then
    ws_skip_log "$rel" "binary (omitted; not safely text-redactable)"
    return 0
  fi
  if [ "$text_rc" -ne 0 ]; then
    # Unreadable/vanished source: leave copy to the final completeness pass
    # (copy-missing), not mislabeled as binary.
    return 0
  fi
  mkdir -p "$(dirname "$dst")"
  redact "$src" "$dst"
}
(cd "$WORKSPACE" && find . -type f -newer "$MARKER" \
  ! -path './.git/*' ! -path './node_modules/*' ! -path './.audit-traces/*' \
  -print0 2>/dev/null | while IFS= read -r -d '' f; do
    rel="${f#./}"
    capture_workspace_trace "$WORKSPACE/$rel" "$rel"
  done)
(cd "$WORKSPACE" && find . -path './.audit-traces' -prune -o -type f \( -iname 'BRIEFING.md' -o -iname 'DISPATCH.md' -o -iname 'handoff*.md' -o -iname 'progress.md' \) \
  ! -path './.git/*' ! -path './node_modules/*' -print0 2>/dev/null | while IFS= read -r -d '' f; do
    rel="${f#./}"
    capture_workspace_trace "$WORKSPACE/$rel" "$rel"
  done)
# #767: the workspace copy scans above use `find -type f` without -follow,
# so symlinked workspace files/directories are silently omitted. Enumerate
# symlinks without following them (no -follow: symlink loops cannot hang
# and targets outside the workspace are never copied) and log each omission
# with reason=symlink so the bundle is self-evident.
(cd "$WORKSPACE" && find . -type l \
  ! -path './.git' ! -path './.git/*' \
  ! -path './node_modules' ! -path './node_modules/*' \
  ! -path './.audit-traces' ! -path './.audit-traces/*' \
  -print0 2>/dev/null) | while IFS= read -r -d '' f; do
    rel="${f#./}"
    ws_skip_log "$rel" "symlink (workspace symlink; not followed/copied)"
  done
# #1242: the workspace copy/symlink/final scans prune .git/, node_modules/
# and .audit-traces/ by design. Enumerate newer files (and briefing/handoff
# artifacts) in those pruned trees and log each omission reason=pruned so a
# bundle cannot silently drop workspace payloads. The harness's own bundle
# (#1245) is harness output, not workspace evidence, and is excluded here too.
BUNDLE_REL_WS="$(relative_within "$BUNDLE" "$WORKSPACE")"
if [ -n "$BUNDLE_REL_WS" ]; then
  (cd "$WORKSPACE" && find . \( -type f -o -type l \) \
    \( -path './.git/*' -o -path './node_modules/*' -o -path './.audit-traces/*' \) \
    ! -path "./$BUNDLE_REL_WS" ! -path "./$BUNDLE_REL_WS/*" \
    \( -newer "$MARKER" -o \( -iname 'BRIEFING.md' -o -iname 'DISPATCH.md' -o -iname 'handoff*.md' -o -iname 'progress.md' \) \) \
    -print0 2>/dev/null) | while IFS= read -r -d '' f; do
      rel="${f#./}"
      ws_skip_log "$rel" "pruned (workspace scan excludes .git/, node_modules/ and .audit-traces/ by design)"
    done
else
  (cd "$WORKSPACE" && find . \( -type f -o -type l \) \
    \( -path './.git/*' -o -path './node_modules/*' -o -path './.audit-traces/*' \) \
    \( -newer "$MARKER" -o \( -iname 'BRIEFING.md' -o -iname 'DISPATCH.md' -o -iname 'handoff*.md' -o -iname 'progress.md' \) \) \
    -print0 2>/dev/null) | while IFS= read -r -d '' f; do
      rel="${f#./}"
      ws_skip_log "$rel" "pruned (workspace scan excludes .git/, node_modules/ and .audit-traces/ by design)"
    done
fi
GEM_CONV="$HOME/.gemini/antigravity-cli/conversations"
GEM_BRAIN="$HOME/.gemini/antigravity-cli/brain"
GEM_ROOT="$HOME/.gemini/antigravity-cli"
GEM_CONFIG="$HOME/.gemini/config"
# Attribution (#474): ids observed in THIS run only — conversation_id
# fields in structured JSON-line stdout/stderr records (#1057), bare
# conversation-id argv tokens, then
# closure over swarm registries under already-attributed brain dirs
# (members.json names every worker conversation_id). Foreign concurrent
# conversations on the shared ~/.gemini are never copied; the skipped
# pass below logs them reason=unattributed.
# #1159: in explicit --output-format text (or any unknown format agy treats
# as text) stdout is model prose and stderr is not a structured stream; a
# standalone JSON object line there must not attribute a conversation.
# stream-json/json (and legacy absent format) keep structured-line parsing.
OBSERVED_IDS_FILE="$RAW_DIR/observed-conversation-ids.txt"
: >"$OBSERVED_IDS_FILE"
case "${OUTPUT_FORMAT_REQUESTED:-}" in
'' | stream-json | json)
  extract_conversation_ids "$RAW_DIR/stdout.raw" "$RAW_DIR/stderr.raw" >>"$OBSERVED_IDS_FILE" || true
  ;;
esac
python3 - "${AGY_ARGS[@]}" >>"$OBSERVED_IDS_FILE" <<'PYEOF' || true
import re, sys
uuid_pat = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
conversation_flags = {"--conversation", "-conversation", "--resume", "-resume", "-r"}
prompt_flags = {"--print", "-print", "-p", "--prompt", "-prompt", "--prompt-interactive", "-prompt-interactive", "-i"}
value_flags = {
    "--model", "-model", "--mode", "-mode", "--effort", "-effort",
    "--input-format", "-input-format", "--output-format", "-output-format",
    "--print-timeout", "-print-timeout", "--json-schema", "-json-schema",
    "--hub-port", "-hub-port", "--settings", "-settings",
    "--add-dir", "-add-dir", "--agent", "-agent", "--log-file", "-log-file",
    "--project", "-project",
    # Hidden root value flags from GT §2 (#716/#1056/#1219).
    "--app_data_dir", "-app_data_dir", "--gemini_dir", "-gemini_dir",
    "--release_base_url", "-release_base_url", "--csrf_token", "-csrf_token",
    "--host_bridge_url", "-host_bridge_url", "--remote-control-name", "-remote-control-name",
    "--cdp_port", "-cdp_port", "--local_chrome_user_data_dir", "-local_chrome_user_data_dir",
}
def emit(value):
    if uuid_pat.fullmatch(value):
        print(value)
args = sys.argv[1:]
i = 0
while i < len(args):
    tok = args[i]
    if tok == "--":
        break
    if tok in conversation_flags:
        if i + 1 < len(args):
            emit(args[i + 1])
            i += 2
        else:
            i += 1
        continue
    if tok.startswith(("--conversation=", "-conversation=", "--resume=", "-resume=", "-r=")):
        emit(tok.split("=", 1)[1])
        i += 1
        continue
    if tok in prompt_flags:
        i += 2
        continue
    if tok.startswith(("--print=", "-print=", "--prompt=", "-prompt=", "--prompt-interactive=", "-prompt-interactive=", "-p=", "-i=")) or (
        (tok.startswith("-p") or tok.startswith("-i"))
        and not tok.startswith("--")
        and tok not in value_flags
    ):
        i += 1
        continue
    if tok in value_flags:
        i += 2
        continue
    if tok.startswith("-"):
        i += 1
        continue
    emit(tok)
    i += 1
PYEOF
sort -u "$OBSERVED_IDS_FILE" -o "$OBSERVED_IDS_FILE" 2>/dev/null || note_sort_failure observed-ids-pre "$?"
if [ -d "$GEM_BRAIN" ]; then
  python3 - "$GEM_BRAIN" "$MARKER" "$OBSERVED_IDS_FILE" <<'PYEOF' || true
import os, re, stat, sys
brain, marker, ids_path = sys.argv[1:4]
try:
    marker_mtime = os.stat(marker).st_mtime
except OSError:
    marker_mtime = 0
observed = set()
try:
    with open(ids_path, encoding="utf-8") as f:
        observed = {line.strip() for line in f if line.strip()}
except OSError:
    pass
pat = re.compile(r'"conversation_id"\s*:\s*"([^"\s]+)"')
uuid_pat = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
for _ in range(5):
    grew = False
    for root, _dirs, files in os.walk(brain):
        parts = os.path.relpath(root, brain).split(os.sep)
        if len(parts) < 3 or parts[1] != ".system_generated" or parts[2] != "swarm":
            continue
        if parts[0] not in observed:
            continue
        for fn in files:
            if not fn.endswith(".json"):
                continue
            p = os.path.join(root, fn)
            try:
                # #837: never follow symlinked swarm JSON (or non-regular
                # entries) into foreign conversation ids; fail closed on
                # lstat + O_NOFOLLOW + fstat regular-file checks.
                st = os.lstat(p)
                if not stat.S_ISREG(st.st_mode):
                    continue
                if st.st_mtime <= marker_mtime:
                    continue
                fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                try:
                    fst = os.fstat(fd)
                    if not stat.S_ISREG(fst.st_mode):
                        continue
                    with os.fdopen(fd, "rb") as fh:
                        fd = -1
                        text = fh.read().decode("utf-8", "replace")
                finally:
                    if fd >= 0:
                        os.close(fd)
            except OSError:
                continue
            for m in pat.finditer(text):
                if not uuid_pat.fullmatch(m.group(1)):
                    continue
                if m.group(1) not in observed:
                    observed.add(m.group(1))
                    grew = True
    if not grew:
        break
with open(ids_path, "w", encoding="utf-8") as f:
    for v in sorted(observed):
        f.write(v + "\n")
PYEOF
fi
sort -u "$OBSERVED_IDS_FILE" -o "$OBSERVED_IDS_FILE" 2>/dev/null || note_sort_failure observed-ids-post "$?"
TRACE_ATTRIBUTED_IDS_CSV="$(paste -sd, "$OBSERVED_IDS_FILE" 2>/dev/null || true)"
export TRACE_ATTRIBUTED_IDS_CSV
if [ -d "$GEM_CONV" ]; then
  mkdir -p "$BUNDLE/agent-traces/gemini-conversations"
  # *.json added alongside the text types; *.db (conversation databases) up
  # to the same exact <10 MiB (10,485,760 bytes) cap. DBs are copied byte-for-byte: text-mode
  # redaction would corrupt the sqlite file (bundle stays local-only).
  # Relative paths are preserved (not flattened by basename, #474) so
  # same-named files in different subdirs cannot silently overwrite.
  find "$GEM_CONV" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' -o -name '*.db' \) -size -10485760c \
    -print0 2>/dev/null | while IFS= read -r -d '' f; do
      is_attributed "$(conversation_id_of "$f")" || continue
      rel="${f#"$GEM_CONV"/}"
      dst="$BUNDLE/agent-traces/gemini-conversations/$rel"
      mkdir -p "$(dirname "$dst")"
      case "$rel" in
      *.db) cp "$f" "$dst" 2>/dev/null || true ;;
      *) redact "$f" "$dst" ;;
      esac
    done
fi
if [ -d "$GEM_BRAIN" ]; then
  # *.json included under brain (covers .system_generated/swarm state:
  # members.json, swarm.json, subagents/*.json, messages/*.json) subject to
  # the same exact <10 MiB (10,485,760 bytes) cap as the other copied types. Attribution (#474):
  # only files under an observed conversation's brain dir are copied.
  find "$GEM_BRAIN" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' \) -size -10485760c \
    -print0 2>/dev/null | while IFS= read -r -d '' f; do
      brain_rel="${f#"$GEM_BRAIN"/}"
      case "$brain_rel" in
      */*) is_attributed "${brain_rel%%/*}" || continue ;;
      *) continue ;;
      esac
      rel="gemini-brain/$brain_rel"
      mkdir -p "$BUNDLE/agent-traces/$(dirname "$rel")"
      redact "$f" "$BUNDLE/agent-traces/$rel"
    done
fi
# Root summary/annotation stores (#470): *.pb copied byte-for-byte
# (protobuf; text redaction would corrupt them — local-only bundle,
# same rule as *.db), *.pbtxt redacted like other text traces.
if [ -d "$GEM_ROOT" ]; then
  find "$GEM_ROOT" -maxdepth 1 -type f -newer "$MARKER" \( -name '*.pb' -o -name '*.pbtxt' \) -size -10485760c \
    -print0 2>/dev/null | while IFS= read -r -d '' f; do
      base="$(basename "$f")"
      dst="$BUNDLE/agent-traces/gemini-root/$base"
      mkdir -p "$BUNDLE/agent-traces/gemini-root"
      case "$base" in
      *.pb) cp "$f" "$dst" 2>/dev/null || true ;;
      *) redact "$f" "$dst" ;;
      esac
    done
  for scope in implicit annotations; do
    [ -d "$GEM_ROOT/$scope" ] || continue
    find "$GEM_ROOT/$scope" -type f -newer "$MARKER" \( -name '*.pb' -o -name '*.pbtxt' \) -size -10485760c \
      -print0 2>/dev/null | while IFS= read -r -d '' f; do
        rel="${f#"$GEM_ROOT/$scope"/}"
        dst="$BUNDLE/agent-traces/gemini-$scope/$rel"
        mkdir -p "$(dirname "$dst")"
        case "$rel" in
        *.pb) cp "$f" "$dst" 2>/dev/null || true ;;
        *) redact "$f" "$dst" ;;
        esac
      done
  done
fi
# skipped-files.log: every file newer than the start marker (or briefing/
# handoff artifact) in a copy or snapshot scope that was NOT copied, with
# path + reason (size/binary/symlink/pruned/filter/unattributed/snapshot-only/
# copy-missing), so the bundle itself proves when the capture is incomplete.
# This file is covered by MANIFEST.sha256 (written after it), unlike a
# silently incomplete agent-traces/ whose MANIFEST would merely verify as
# all-OK.
{
  echo "# trace-agy skipped-files log for $TEAM_ID/$RUN_ID"
  echo "# scope: workspace files newer than the start marker plus briefing/dispatch/handoff/progress artifacts, and files newer than the start marker under brain/, conversations/, root/, implicit/, annotations/ that were not copied into agent-traces/, plus snapshot-only scopes (root conversation_summaries.db*, all non-copy antigravity-cli subdirectories outside brain/conversations/implicit/annotations, and config/)"
  echo "# format: <path><TAB><reason>  workspace/<path> entries use reason=size (>=10M; omitted unredacted) | binary (NUL/non-UTF-8; omitted, never text-decoded) | symlink (workspace symlink; not followed/copied, #767) | pruned (intentional .git/, node_modules/, .audit-traces/ exclusion, #1242) | copy-missing; gemini-scope entries use reason=size (at/above the exact 10,485,760-byte / <10 MiB copy cap) | filter (extension not in copy allowlist) | symlink (gemini symlink; not followed/copied, #1031) | unattributed (conversation id not observed in this run, #474) | snapshot-only (size-manifested in state-snapshot/, never copied by design, #470/#1179) | copy-missing (final completeness pass)"
} >"$BUNDLE/skipped-files.log"
SKIP_TMP="$RAW_DIR/skipped.tmp"
: >"$SKIP_TMP"
if [ -d "$GEM_BRAIN" ]; then
  find "$GEM_BRAIN" -type f -newer "$MARKER" ! -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'brain/%s\tsize\n' "${f#"$GEM_BRAIN"/}" >>"$SKIP_TMP"
  done
  find "$GEM_BRAIN" -type f -newer "$MARKER" -size -10485760c ! \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' \) -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'brain/%s\tfilter\n' "${f#"$GEM_BRAIN"/}" >>"$SKIP_TMP"
  done
  find "$GEM_BRAIN" -type l -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'brain/%s\tsymlink\n' "${f#"$GEM_BRAIN"/}" >>"$SKIP_TMP"
  done
fi
if [ -d "$GEM_CONV" ]; then
  find "$GEM_CONV" -type f -newer "$MARKER" ! -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'conversations/%s\tsize\n' "${f#"$GEM_CONV"/}" >>"$SKIP_TMP"
  done
  find "$GEM_CONV" -type f -newer "$MARKER" -size -10485760c ! \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' -o -name '*.db' \) -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'conversations/%s\tfilter\n' "${f#"$GEM_CONV"/}" >>"$SKIP_TMP"
  done
  find "$GEM_CONV" -type l -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'conversations/%s\tsymlink\n' "${f#"$GEM_CONV"/}" >>"$SKIP_TMP"
  done
fi
# Unattributed allowlisted files (#474): newer than marker and inside
# the size cap but their conversation id was not observed in this run —
# concurrent foreign conversations on the shared ~/.gemini. Logged,
# never copied; the final completeness pass must not re-log them.
if [ -d "$GEM_BRAIN" ]; then
  find "$GEM_BRAIN" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    brain_rel="${f#"$GEM_BRAIN"/}"
    case "$brain_rel" in
    */*) is_attributed "${brain_rel%%/*}" && continue ;;
    esac
    printf 'brain/%s\tunattributed\n' "$brain_rel" >>"$SKIP_TMP"
  done
fi
if [ -d "$GEM_CONV" ]; then
  find "$GEM_CONV" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' -o -name '*.db' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    is_attributed "$(conversation_id_of "$f")" && continue
    printf 'conversations/%s\tunattributed\n' "${f#"$GEM_CONV"/}" >>"$SKIP_TMP"
  done
fi
# #470 copy scopes: oversize / filtered root+implicit+annotations files.
# #1031: root files outside *.pb/*.pbtxt and symlinks in any gemini copy
# scope were omitted with zero skip counters; log them (excluding the
# snapshot-only conversation_summaries.db* names logged below).
if [ -d "$GEM_ROOT" ]; then
  find "$GEM_ROOT" -maxdepth 1 -type f -newer "$MARKER" ! \( -name '*.pb' -o -name '*.pbtxt' \) \
    ! -name 'conversation_summaries.db' ! -name 'conversation_summaries.db-shm' ! -name 'conversation_summaries.db-wal' \
    -print0 2>/dev/null | while IFS= read -r -d '' f; do
      printf 'root/%s\tfilter\n' "$(basename "$f")" >>"$SKIP_TMP"
    done
  find "$GEM_ROOT" -maxdepth 1 -type l -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'root/%s\tsymlink\n' "$(basename "$f")" >>"$SKIP_TMP"
  done
  find "$GEM_ROOT" -maxdepth 1 -type f -newer "$MARKER" ! -size -10485760c \( -name '*.pb' -o -name '*.pbtxt' \) -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'root/%s\tsize\n' "$(basename "$f")" >>"$SKIP_TMP"
  done
fi
for scope in implicit annotations; do
  [ -d "$GEM_ROOT/$scope" ] || continue
  find "$GEM_ROOT/$scope" -type f -newer "$MARKER" ! -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf '%s/%s\tsize\n' "$scope" "${f#"$GEM_ROOT/$scope"/}" >>"$SKIP_TMP"
  done
  find "$GEM_ROOT/$scope" -type f -newer "$MARKER" -size -10485760c ! \( -name '*.pb' -o -name '*.pbtxt' \) -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf '%s/%s\tfilter\n' "$scope" "${f#"$GEM_ROOT/$scope"/}" >>"$SKIP_TMP"
  done
  find "$GEM_ROOT/$scope" -type l -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf '%s/%s\tsymlink\n' "$scope" "${f#"$GEM_ROOT/$scope"/}" >>"$SKIP_TMP"
  done
done
# #470 snapshot-only scopes: size-manifested in state-snapshot/ (fs-diff
# proves they changed) but never copied — live conversation_summaries
# db (torn-copy risk), churning daemon/log state, and ~/.gemini/config
# (may hold credential-shaped config; paths+sizes only, no content).
# #1179: the whole antigravity-cli root is snapshotted, so every direct
# subdirectory outside the copy scopes (brain/conversations/implicit/
# annotations) is snapshot-only too (mcp/, presence/, updater/, plugin_data/,
# plugin_cli_shims/, knowledge/, media_cas/, cache/, builtin/, ...). Newer
# files there must be logged reason=snapshot-only, not silently omitted.
for dbpat in conversation_summaries.db conversation_summaries.db-shm conversation_summaries.db-wal; do
  [ -f "$GEM_ROOT/$dbpat" ] || continue
  [ "$GEM_ROOT/$dbpat" -nt "$MARKER" ] || continue
  printf 'root/%s\tsnapshot-only\n' "$dbpat" >>"$SKIP_TMP"
done
if [ -d "$GEM_ROOT" ]; then
  find "$GEM_ROOT" -mindepth 1 -maxdepth 1 -type d \
    ! -name conversations ! -name brain ! -name implicit ! -name annotations -print0 2>/dev/null |
    while IFS= read -r -d '' d; do
      scope="${d#"$GEM_ROOT"/}"
      find "$d" \( -type f -o -type l \) -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
        printf '%s/%s\tsnapshot-only\n' "$scope" "${f#"$d"/}" >>"$SKIP_TMP"
      done
    done
fi
if [ -d "$GEM_CONFIG" ]; then
  find "$GEM_CONFIG" -type f -newer "$MARKER" -print0 2>/dev/null | while IFS= read -r -d '' f; do
    printf 'config/%s\tsnapshot-only\n' "${f#"$GEM_CONFIG"/}" >>"$SKIP_TMP"
  done
fi
sort "$SKIP_TMP" >>"$BUNDLE/skipped-files.log" 2>/dev/null || note_sort_failure skipped-files "$?"
echo "# skipped count: $(awk 'END {print NR + 0}' "$SKIP_TMP")" >>"$BUNDLE/skipped-files.log"
# Workspace traces were size-capped, binary-screened and redacted at copy
# time for ALL extensions (including *.db/*.sqlite*/*.pb, #629); workspace
# symlinks were logged reason=symlink at enumeration time (#767). Append
# their size/binary/symlink skip entries (deduped by ws_skip_log); the
# workspace skipped count is emitted after the final completeness pass so
# copy-missing entries are included (#732).
sort -u "$WORKSPACE_SKIPPED_TMP" >>"$BUNDLE/skipped-files.log" 2>/dev/null || note_sort_failure workspace-skipped "$?"

# Final completeness pass (#355): re-scan for allowlisted <10M files
# newer than the marker whose bundle counterpart is MISSING (copy/redact
# failures above are swallowed by `|| true`, and files landing after
# the copy scan would otherwise vanish) or EMPTY while the source is
# non-empty (redact() turns a vanished source into an empty payload).
# Every such file is recorded in skipped-files.log as copy-missing
# BEFORE finish_manifest, so a MANIFEST-valid bundle can no longer
# silently omit payloads the snapshot proves existed (Run-1 team-09
# bundles omitted members.json/swarm.json this way). Workspace entries
# already logged at copy time (size/binary) are not repeated.
# Scope note (#474/#470/#629): only files owed a copy are checked here —
# attributed brain/conversations plus root/implicit/annotations stores,
# plus workspace newer-than-marker files (<10 MiB / 10,485,760 bytes) and
# briefing/dispatch/handoff/progress artifacts regardless of mtime (#734).
# Unattributed files are logged reason=unattributed above, snapshot-only
# scopes reason=snapshot-only; neither is owed a copy.
FINAL_TMP="$RAW_DIR/final-missing.tmp"
: >"$FINAL_TMP"
# Unattributed files (#474) are excluded here: already logged
# reason=unattributed above, never owed a bundle copy. Snapshot-only
# scopes (#470) are likewise not owed copies.
if [ -d "$GEM_BRAIN" ]; then
  find "$GEM_BRAIN" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    brain_rel="${f#"$GEM_BRAIN"/}"
    case "$brain_rel" in
    */*) is_attributed "${brain_rel%%/*}" || continue ;;
    *) continue ;;
    esac
    dst="$BUNDLE/agent-traces/gemini-brain/$brain_rel"
    if [ ! -f "$dst" ]; then
      printf 'brain/%s\tcopy-missing\n' "$brain_rel" >>"$FINAL_TMP"
    elif [ -s "$f" ] && [ ! -s "$dst" ]; then
      rm -f "$dst"
      printf 'brain/%s\tcopy-missing\n' "$brain_rel" >>"$FINAL_TMP"
    fi
  done
fi
if [ -d "$GEM_CONV" ]; then
  find "$GEM_CONV" -type f -newer "$MARKER" \( -name '*.jsonl' -o -name '*.md' -o -name '*.txt' -o -name '*.json' -o -name '*.db' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    is_attributed "$(conversation_id_of "$f")" || continue
    dst="$BUNDLE/agent-traces/gemini-conversations/${f#"$GEM_CONV"/}"
    if [ ! -f "$dst" ]; then
      printf 'conversations/%s\tcopy-missing\n' "${f#"$GEM_CONV"/}" >>"$FINAL_TMP"
    elif [ -s "$f" ] && [ ! -s "$dst" ]; then
      rm -f "$dst"
      printf 'conversations/%s\tcopy-missing\n' "${f#"$GEM_CONV"/}" >>"$FINAL_TMP"
    fi
  done
fi
# #470 copy scopes owe copies exactly like brain/conversations above.
if [ -d "$GEM_ROOT" ]; then
  find "$GEM_ROOT" -maxdepth 1 -type f -newer "$MARKER" \( -name '*.pb' -o -name '*.pbtxt' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
    dst="$BUNDLE/agent-traces/gemini-root/$(basename "$f")"
    if [ ! -f "$dst" ]; then
      printf 'root/%s\tcopy-missing\n' "$(basename "$f")" >>"$FINAL_TMP"
    elif [ -s "$f" ] && [ ! -s "$dst" ]; then
      rm -f "$dst"
      printf 'root/%s\tcopy-missing\n' "$(basename "$f")" >>"$FINAL_TMP"
    fi
  done
  for scope in implicit annotations; do
    [ -d "$GEM_ROOT/$scope" ] || continue
    find "$GEM_ROOT/$scope" -type f -newer "$MARKER" \( -name '*.pb' -o -name '*.pbtxt' \) -size -10485760c -print0 2>/dev/null | while IFS= read -r -d '' f; do
      rel="${f#"$GEM_ROOT/$scope"/}"
      dst="$BUNDLE/agent-traces/gemini-$scope/$rel"
      if [ ! -f "$dst" ]; then
        printf '%s/%s\tcopy-missing\n' "$scope" "$rel" >>"$FINAL_TMP"
      elif [ -s "$f" ] && [ ! -s "$dst" ]; then
        rm -f "$dst"
        printf '%s/%s\tcopy-missing\n' "$scope" "$rel" >>"$FINAL_TMP"
      fi
    done
  done
fi
# #734: also re-check briefing/dispatch/handoff/progress artifacts regardless
# of mtime, so an old unreadable or failed-copy artifact is logged
# copy-missing instead of being silently omitted. Prune excluded trees
# consistently with the copy scans.
(cd "$WORKSPACE" && find . \
  \( -path './.git' -o -path './node_modules' -o -path './.audit-traces' \) -prune -o \
  -type f -size -10485760c \
  \( -newer "$MARKER" -o \( -iname 'BRIEFING.md' -o -iname 'DISPATCH.md' -o -iname 'handoff*.md' -o -iname 'progress.md' \) \) \
  -print0 2>/dev/null) | while IFS= read -r -d '' f; do
    rel="${f#./}"
    safe_rel="$(safe_workspace_bundle_path "$rel")"
    dst="$BUNDLE/$(workspace_trace_dst "$safe_rel")"
    if [ -f "$dst" ] && { [ ! -s "$WORKSPACE/$rel" ] || [ -s "$dst" ]; }; then
      continue
    fi
    if cut -f1 "$BUNDLE/skipped-files.log" 2>/dev/null | grep -Fxq -- "workspace/$safe_rel"; then
      continue
    fi
    [ -f "$dst" ] && rm -f "$dst"
    printf 'workspace/%s\tcopy-missing\n' "$safe_rel" >>"$FINAL_TMP"
  done
sort "$FINAL_TMP" >>"$BUNDLE/skipped-files.log" 2>/dev/null || note_sort_failure final-missing "$?"
echo "# final copy-missing count: $(awk 'END {print NR + 0}' "$FINAL_TMP")" >>"$BUNDLE/skipped-files.log"
# #732: workspace skipped count must include the copy-missing entries just
# appended by the final completeness pass (including #734 old artifacts).
echo "# workspace skipped count: $(awk '/^workspace\// {n++} END {print n + 0}' "$BUNDLE/skipped-files.log")" >>"$BUNDLE/skipped-files.log"
# Flush staged sort-failure markers (#661 P3) so every sibling sort
# death above is self-evident inside this bundle's completeness log.
if [ -s "$SORT_FAILURES_TMP" ]; then
  cat "$SORT_FAILURES_TMP" >>"$BUNDLE/skipped-files.log" 2>/dev/null || true
fi
redact_in_place "$BUNDLE/skipped-files.log"

write_command_json "$EXIT_CODE" "$END_ISO" "agy_version_probe=$AGY_VERSION_PROBE; output_format_requested=${OUTPUT_FORMAT_REQUESTED:-absent}"
MANIFEST_RC=0
finish_manifest || MANIFEST_RC=$?
echo "bundle: $BUNDLE"
echo "agy exit: $EXIT_CODE"
if [ "$MANIFEST_RC" -ne 0 ]; then
  echo "manifest incomplete: see MANIFEST-INCOMPLETE.txt in bundle" >&2
  exit 3
fi
exit "$EXIT_CODE"
