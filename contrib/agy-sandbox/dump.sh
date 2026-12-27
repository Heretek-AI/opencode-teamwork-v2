#!/usr/bin/env bash
# Package an interactive agy-sandbox run directory into a timestamped dump
# archive under .audit-traces/<team-id>/ (local-only, ignored by git).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../.." && pwd -P) )"

RUN_DIR=""
TEAM_ID="interactive"
AUDIT_TRACES="${REPO_ROOT}/.audit-traces"
OUTPUT=""
SKIP_WORKSPACE=0
INCLUDE_CACHES=0

die() {
  echo "ERROR: $*" >&2
  exit 64
}

usage() {
  cat <<'EOF'
usage: dump.sh --run-dir DIR [options]

options:
  --run-dir DIR          agy-sandbox run directory containing home/ and workspace/
  --team-id ID           subdirectory under --audit-traces (default: interactive)
  --audit-traces DIR     host audit traces root (default: <repo>/.audit-traces)
  --output FILE          explicit .tar.gz output path
  --skip-workspace       omit workspace/ from the dump (smaller; logs/state still included)
  --include-caches       include home/.cache, home/.local, and home/.npm in the dump
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
  --run-dir)
    [ "$#" -ge 2 ] || die "--run-dir needs a value"
    RUN_DIR="$2"; shift 2
    ;;
  --run-dir=*)
    RUN_DIR="${1#--run-dir=}"; shift
    ;;
  --team-id)
    [ "$#" -ge 2 ] || die "--team-id needs a value"
    TEAM_ID="$2"; shift 2
    ;;
  --team-id=*)
    TEAM_ID="${1#--team-id=}"; shift
    ;;
  --audit-traces)
    [ "$#" -ge 2 ] || die "--audit-traces needs a value"
    AUDIT_TRACES="$2"; shift 2
    ;;
  --audit-traces=*)
    AUDIT_TRACES="${1#--audit-traces=}"; shift
    ;;
  --output)
    [ "$#" -ge 2 ] || die "--output needs a value"
    OUTPUT="$2"; shift 2
    ;;
  --output=*)
    OUTPUT="${1#--output=}"; shift
    ;;
  --skip-workspace)
    SKIP_WORKSPACE=1; shift
    ;;
  --include-caches)
    INCLUDE_CACHES=1; shift
    ;;
  -h | --help)
    usage; exit 0
    ;;
  *)
    die "unknown option '$1' (use --help)"
    ;;
  esac
done

[ -n "$RUN_DIR" ] || die "--run-dir is required"
[ -d "$RUN_DIR" ] || die "run directory not found: $RUN_DIR"
case "$TEAM_ID" in
'' | *[!a-z0-9-]*) die "bad team-id '$TEAM_ID' (lowercase a-z, 0-9, - only)" ;;
esac
RUN_DIR="$(cd "$RUN_DIR" && pwd -P)"
mkdir -p "$AUDIT_TRACES/$TEAM_ID"
AUDIT_TRACES="$(cd "$AUDIT_TRACES" && pwd -P)"
if [ -z "$OUTPUT" ]; then
  OUTPUT="$AUDIT_TRACES/$TEAM_ID/$(date -u +%Y%m%dT%H%M%SZ)-interactive-dump.tar.gz"
fi
[ ! -d "$OUTPUT" ] || die "output path is a directory: $OUTPUT"
[ ! -d "${OUTPUT}.sha256" ] || die "checksum path is a directory: ${OUTPUT}.sha256"
mkdir -p "$(dirname "$OUTPUT")"

META="$RUN_DIR/interactive-dump.meta.json"
TMP_OUTPUT="${OUTPUT}.tmp.$$"
TMP_SHA="${OUTPUT}.sha256.tmp.$$"

cleanup() {
  rm -f "$META"
  if [ -n "$TMP_OUTPUT" ]; then
    rm -f "$TMP_OUTPUT"
  fi
  if [ -n "$TMP_SHA" ]; then
    rm -f "$TMP_SHA"
  fi
}
trap cleanup EXIT INT TERM

python3 - "$META" "$TEAM_ID" "$RUN_DIR" "$OUTPUT" <<'PYEOF'
import json
import sys
import time

meta_path, team_id, run_dir, output = sys.argv[1:5]
with open(meta_path, "w", encoding="utf-8") as handle:
    json.dump(
        {
            "team_id": team_id,
            "run_dir": run_dir,
            "output": output,
            "created_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "kind": "interactive-dump",
        },
        handle,
        indent=2,
        sort_keys=True,
    )
    handle.write("\n")
PYEOF

: >"$TMP_OUTPUT"
if [ -e "$OUTPUT" ]; then
  chmod --reference="$OUTPUT" "$TMP_OUTPUT"
fi
TAR_ARGS=(-czf "$TMP_OUTPUT" -C "$RUN_DIR")
if [ "$INCLUDE_CACHES" -eq 0 ]; then
  TAR_ARGS+=(
    --exclude=home/.cache
    --exclude=home/.local
    --exclude=home/.npm
  )
fi
TAR_ARGS+=(interactive-dump.meta.json)
if [ -d "$RUN_DIR/home" ]; then
  TAR_ARGS+=(home)
fi
if [ "$SKIP_WORKSPACE" -eq 0 ] && [ -d "$RUN_DIR/workspace" ]; then
  TAR_ARGS+=(workspace)
fi
tar "${TAR_ARGS[@]}"
rm -f "$META"
SHA="$(sha256sum "$TMP_OUTPUT" | awk '{print $1}')"
printf '%s  %s\n' "$SHA" "$(basename "$OUTPUT")" >"$TMP_SHA"
mv -fT "$TMP_OUTPUT" "$OUTPUT"
TMP_OUTPUT=""
mv -fT "$TMP_SHA" "${OUTPUT}.sha256"
TMP_SHA=""
echo "dump: $OUTPUT"
echo "sha256: $SHA"
