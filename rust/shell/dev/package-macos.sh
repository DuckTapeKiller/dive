#!/bin/sh
# Builds Dive.app for this Mac's processor: the shell, the app's files and the
# pinned Node, with the building machine's folders taken out of the binary.
#
#   dev/package-macos.sh [further `tauri build` arguments]
#
# The result is target/release/bundle/macos/Dive.app. It is not signed.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SHELL_DIR=$(cd "$HERE/.." && pwd)
TAURI_CLI=2.13.0

sh "$HERE/fetch-node.sh"
sh "$HERE/stage-app.sh"

# As in build-release.sh: the compiler's source paths are rewritten, and where
# several prefixes match the last one given applies.
CARGO_FOLDER=${CARGO_HOME:-$HOME/.cargo}
RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/home --remap-path-prefix=$CARGO_FOLDER=/cargo --remap-path-prefix=$SHELL_DIR=/dive-shell"
export RUSTFLAGS

cd "$SHELL_DIR"
npx --yes "@tauri-apps/cli@$TAURI_CLI" build \
  --config tauri.bundle.conf.json --features custom-protocol --bundles app "$@"

APP="$SHELL_DIR/target/release/bundle/macos/Dive.app"
[ -d "$APP" ] || { echo "no app was produced" >&2; exit 1; }
if strings "$APP/Contents/MacOS/Dive" | grep -qF "$HOME"; then
  echo "the app's program still names this machine's home folder" >&2
  exit 1
fi
if grep -rIlF "$HOME" "$APP" >/dev/null 2>&1; then
  echo "a file in the app names this machine's home folder:" >&2
  grep -rIlF "$HOME" "$APP" | head -5 >&2
  exit 1
fi
echo "built Dive.app ($(du -sh "$APP" | cut -f1)) with no local paths in it"
