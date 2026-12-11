#!/bin/sh
# Builds the release binary with the building machine's folders taken out.
#
# The compiler writes the source path of every crate into the binary, for its
# panic messages, and those paths sit under the builder's home folder. They are
# rewritten here to fixed names, and the result is checked: a binary that still
# names the home folder fails the build.
#
#   dev/build-release.sh [further cargo arguments]
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SHELL_DIR=$(cd "$HERE/.." && pwd)
CARGO_FOLDER=${CARGO_HOME:-$HOME/.cargo}

# Where several prefixes match, the compiler applies the last one given.
RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/home --remap-path-prefix=$CARGO_FOLDER=/cargo --remap-path-prefix=$SHELL_DIR=/dive-shell"
export RUSTFLAGS
cargo build --release --features custom-protocol --manifest-path "$SHELL_DIR/Cargo.toml" "$@"

BINARY="$SHELL_DIR/target/release/dive-shell"
if strings "$BINARY" | grep -qF "$HOME"; then
  echo "the binary still names this machine's home folder" >&2
  exit 1
fi
echo "built $(basename "$BINARY") with no local paths in it"
