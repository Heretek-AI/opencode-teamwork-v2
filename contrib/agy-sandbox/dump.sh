#!/usr/bin/env bash
# Package an interactive agy-sandbox run directory into a timestamped dump
# archive under .audit-traces/<team-id>/ (local-only, ignored by git).
set -euo pipefail
# Raw sandbox home/workspace state is private to the owning user: never let the
# caller's umask publish dump dirs, archives, or digests group/world-accessible.
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../.." && pwd -P) )"

RUN_DIR=""
WORKSPACE=""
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
  --workspace DIR        workspace directory to archive as workspace/ (default: <run-dir>/workspace)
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
  --workspace)
    [ "$#" -ge 2 ] || die "--workspace needs a value"
    WORKSPACE="$2"; shift 2
    ;;
  --workspace=*)
    WORKSPACE="${1#--workspace=}"; shift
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
if [ -n "$WORKSPACE" ]; then
  [ -d "$WORKSPACE" ] || die "workspace directory not found: $WORKSPACE"
  WORKSPACE="$(cd "$WORKSPACE" && pwd -P)"
elif [ -d "$RUN_DIR/workspace" ]; then
  WORKSPACE="$RUN_DIR/workspace"
fi
mkdir -p "$AUDIT_TRACES/$TEAM_ID"
chmod 0700 "$AUDIT_TRACES/$TEAM_ID"
AUDIT_TRACES="$(cd "$AUDIT_TRACES" && pwd -P)"
if [ -z "$OUTPUT" ]; then
  OUTPUT="$AUDIT_TRACES/$TEAM_ID/$(date -u +%Y%m%dT%H%M%SZ)-interactive-dump.tar.gz"
fi
[ ! -d "$OUTPUT" ] || die "output path is a directory: $OUTPUT"
[ ! -d "${OUTPUT}.sha256" ] || die "checksum path is a directory: ${OUTPUT}.sha256"
mkdir -p "$(dirname "$OUTPUT")"
OUTPUT_DIR="$(cd "$(dirname "$OUTPUT")" && pwd -P)"
OUTPUT_ABS="$OUTPUT_DIR/$(basename "$OUTPUT")"

path_within() {
  case "$1" in
  "$2" | "$2"/*) return 0 ;;
  esac
  return 1
}

# If the output (and its sibling temp/meta paths) would sit inside an archived
# tree, stage the archive/metadata outside it so tar never walks its own inputs.
STAGE_OUTSIDE=0
if [ -n "$WORKSPACE" ] && [ "$SKIP_WORKSPACE" -eq 0 ] && path_within "$OUTPUT_ABS" "$WORKSPACE"; then
  STAGE_OUTSIDE=1
fi
if [ -d "$RUN_DIR/home" ] && path_within "$OUTPUT_ABS" "$RUN_DIR/home"; then
  STAGE_OUTSIDE=1
fi

STAGE_DIR=""
META_DIR=""
TAR_OUTPUT=""
TMP_OUTPUT="${OUTPUT_ABS}.tmp.$$"
TMP_SHA="${OUTPUT_ABS}.sha256.tmp.$$"

cleanup() {
  if [ -n "$STAGE_DIR" ]; then
    rm -rf -- "$STAGE_DIR"
  fi
  if [ -n "$META_DIR" ]; then
    rm -rf -- "$META_DIR"
  fi
  if [ -n "$TMP_OUTPUT" ]; then
    rm -f "$TMP_OUTPUT"
  fi
  if [ -n "$TMP_SHA" ]; then
    rm -f "$TMP_SHA"
  fi
}
trap cleanup EXIT INT TERM

if [ "$STAGE_OUTSIDE" -eq 1 ]; then
  STAGE_BASE="${TMPDIR:-/tmp}"
  if [ -n "$WORKSPACE" ] && path_within "$STAGE_BASE" "$WORKSPACE"; then
    STAGE_BASE="/tmp"
  fi
  if [ -d "$RUN_DIR/home" ] && path_within "$STAGE_BASE" "$RUN_DIR/home"; then
    STAGE_BASE="/tmp"
  fi
  STAGE_DIR="$(mktemp -d "$STAGE_BASE/agy-dump.XXXXXX")"
  META_DIR="$STAGE_DIR/meta"
  mkdir -p "$META_DIR"
  TAR_OUTPUT="$STAGE_DIR/archive.tar.gz"
else
  META_DIR="$(mktemp -d "${OUTPUT_ABS}.meta.XXXXXX")"
  TAR_OUTPUT="$TMP_OUTPUT"
fi
python3 - "$META_DIR/interactive-dump.meta.json" "$TEAM_ID" "$RUN_DIR" "$OUTPUT" <<'PYEOF'
import json
import os
import sys
import time

meta_path, team_id, run_dir, output = sys.argv[1:5]
flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
fd = os.open(meta_path, flags, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as handle:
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

: >"$TAR_OUTPUT"
chmod 0600 "$TAR_OUTPUT"
TAR_ARGS=(-czf "$TAR_OUTPUT" -C "$META_DIR")
if [ "$INCLUDE_CACHES" -eq 0 ]; then
  TAR_ARGS+=(
    --anchored
    --exclude=home/.cache
    --exclude=home/.local
    --exclude=home/.npm
  )
fi
TAR_ARGS+=(interactive-dump.meta.json)
if [ -d "$RUN_DIR/home" ]; then
  TAR_ARGS+=(-C "$RUN_DIR" home)
fi
if [ "$SKIP_WORKSPACE" -eq 0 ] && [ -n "$WORKSPACE" ]; then
  if [ "$WORKSPACE" = "$RUN_DIR/workspace" ]; then
    TAR_ARGS+=(-C "$RUN_DIR" workspace)
  else
    TAR_ARGS+=(-C "$WORKSPACE" --transform='flags=rh;s,^\.,workspace,' .)
  fi
fi
tar "${TAR_ARGS[@]}"
SHA="$(sha256sum "$TAR_OUTPUT" | awk '{print $1}')"
if [ "$TAR_OUTPUT" != "$TMP_OUTPUT" ]; then
  cp -p -- "$TAR_OUTPUT" "$TMP_OUTPUT"
fi
printf '%s  %s\n' "$SHA" "$(basename "$OUTPUT_ABS")" >"$TMP_SHA"
chmod 0600 "$TMP_SHA"
mv -fT "$TMP_OUTPUT" "$OUTPUT_ABS"
TMP_OUTPUT=""
mv -fT "$TMP_SHA" "${OUTPUT_ABS}.sha256"
TMP_SHA=""
echo "dump: $OUTPUT"
echo "sha256: $SHA"
