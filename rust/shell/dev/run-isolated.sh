#!/bin/sh
# Runs the development build of the shell beside an installed Dive without
# touching it: its own data folder, its own port, a throwaway home folder for
# the server it starts, and every model backend pointed at a closed port.
# Build first with `cargo build --features selfcheck`.
#
#   DIVE_TEST_OUT=<folder> dev/run-isolated.sh [seconds to stay open]
#
# The folder receives shell.log, report.json and page.png (see
# src/selfcheck.rs). DIVE_TEST_PORT changes the port from 8097, and
# DIVE_SHELL_CHECK_SCRIPT and DIVE_SHELL_CHECK_DELAY pass straight through.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SHELL_DIR=$(cd "$HERE/.." && pwd)
REPO=$(cd "$SHELL_DIR/../.." && pwd)
PORT=${DIVE_TEST_PORT:-8097}
STAY=${1:-12}
OUT=${DIVE_TEST_OUT:?set DIVE_TEST_OUT to a folder for the log, report and snapshot}
BIN="$SHELL_DIR/target/debug/dive-shell"
[ -x "$BIN" ] || { echo "build the shell first: cargo build --features selfcheck" >&2; exit 1; }
if nc -z -G 1 127.0.0.1 "$PORT" >/dev/null 2>&1; then
  echo "port $PORT is in use" >&2
  exit 1
fi
mkdir -p "$OUT"
TMP=${TMPDIR:-/tmp}
TMP=${TMP%/}
BASE=$(mktemp -d "$TMP/dive-shell-run.XXXXXX")
mkdir -p "$BASE/home"
sh "$REPO/rust/record/seed-data.sh" "$BASE/home/dive" "http://127.0.0.1:9"
printf '{\n  "serverPort": %s\n}\n' "$PORT" > "$BASE/home/dive/pi-settings.json"

# The server gets the throwaway home; the window keeps the real one, because a
# web view started with a false home asks the system for a keychain it cannot
# find.
NODE=$(command -v node)
printf '#!/bin/sh\nexport HOME="%s"\nexec "%s" "$@"\n' "$BASE/home" "$NODE" > "$BASE/node.sh"
chmod +x "$BASE/node.sh"

DIVE_DATA_DIR="$BASE/home/dive" PI_CHAT_NODE_PATH="$BASE/node.sh" \
  DIVE_SHELL_REPORT="$OUT/report.json" DIVE_SHELL_SNAPSHOT="$OUT/page.png" \
  "$BIN" > "$OUT/shell.log" 2>&1 &
PID=$!
sleep "$STAY"
CHILDREN=$(pgrep -P "$PID" || true)
kill "$PID" 2>/dev/null || true
sleep 1
for child in $CHILDREN; do
  kill "$child" 2>/dev/null || true
done
case "$BASE" in
  /*/dive-shell-run.*) rm -rf "$BASE" ;;
esac
