#!/bin/sh
# Starts the original Node server for `rust-anything app record` and
# `app replay`, cut off from the real Dive on this machine.
#
# - HOME and DIVE_DATA_DIR point into a throwaway folder, so nothing under the
#   real home folder (the ~/dive data, Pi sessions, Agent Skills) is read or
#   written.
# - seed-data.sh points every model backend at the recorder's stand-in
#   (RUST_ANYTHING_HTTP_SINK) or, without one, at a port nothing listens on.
# - The port comes from PORT, which the recorder sets.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
TMP=${TMPDIR:-/tmp}
TMP=${TMP%/}
BASE=$(mktemp -d "$TMP/dive-original.XXXXXX")
DATA="$BASE/home/dive"
export HOME="$BASE/home"
export DIVE_DATA_DIR="$DATA"
sh "$HERE/seed-data.sh" "$DATA" "${RUST_ANYTHING_HTTP_SINK:-http://127.0.0.1:9}"

# Run the server as a child so the throwaway folder can be removed when the
# recorder stops it. (If the recorder kills this script outright the folder
# stays, and the system clears its temp folder in its own time.)
node "$REPO/server.js" &
PID=$!
cleanup() {
  kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  case "$BASE" in
    /*/dive-original.*) rm -rf "$BASE" ;;
  esac
}
trap cleanup EXIT
trap 'exit 0' INT TERM
wait "$PID"
