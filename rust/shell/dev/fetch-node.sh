#!/bin/sh
# Fetches the Node that is shipped inside the app, into resources/node.
#
# The version is the one in node-version, from nodejs.org, and the download
# must match the SHA-256 pinned in node-checksums.txt or it is refused. Only
# the `node` program and its licence are kept.
#
#   dev/fetch-node.sh [darwin-arm64 | darwin-x64 | linux-x64 | linux-arm64]
#
# Without an argument it fetches the build for this machine.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SHELL_DIR=$(cd "$HERE/.." && pwd)
VERSION=$(tr -d ' \n' < "$SHELL_DIR/node-version")

if [ $# -ge 1 ]; then
  TARGET=$1
else
  case "$(uname -s)" in
    Darwin) OS=darwin ;;
    Linux) OS=linux ;;
    *) echo "name the target: this script does not know $(uname -s)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) ARCH=arm64 ;;
    x86_64) ARCH=x64 ;;
    *) echo "name the target: this script does not know $(uname -m)" >&2; exit 1 ;;
  esac
  TARGET="$OS-$ARCH"
fi
case "$TARGET" in
  darwin-*) EXT=tar.gz ;;
  linux-*) EXT=tar.xz ;;
  *) echo "unsupported target: $TARGET" >&2; exit 1 ;;
esac

NAME="node-v$VERSION-$TARGET"
ARCHIVE="$NAME.$EXT"
EXPECTED=$(awk -v file="$ARCHIVE" '$2 == file { print $1 }' "$SHELL_DIR/node-checksums.txt")
[ -n "$EXPECTED" ] || { echo "no pinned checksum for $ARCHIVE in node-checksums.txt" >&2; exit 1; }

CACHE="$SHELL_DIR/resources/.cache"
mkdir -p "$CACHE"
if [ ! -f "$CACHE/$ARCHIVE" ]; then
  curl --fail --location --silent --show-error --output "$CACHE/$ARCHIVE.part" \
    "https://nodejs.org/dist/v$VERSION/$ARCHIVE"
  mv "$CACHE/$ARCHIVE.part" "$CACHE/$ARCHIVE"
fi
ACTUAL=$(shasum -a 256 "$CACHE/$ARCHIVE" | cut -d' ' -f1)
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "checksum mismatch for $ARCHIVE" >&2
  echo "  pinned: $EXPECTED" >&2
  echo "  got:    $ACTUAL" >&2
  exit 1
fi

DEST="$SHELL_DIR/resources/node"
mkdir -p "$DEST/bin"
STAGE=$(mktemp -d "$CACHE/unpack.XXXXXX")
tar -xf "$CACHE/$ARCHIVE" -C "$STAGE" "$NAME/bin/node" "$NAME/LICENSE"
mv -f "$STAGE/$NAME/bin/node" "$DEST/bin/node"
mv -f "$STAGE/$NAME/LICENSE" "$DEST/LICENSE"
rmdir "$STAGE/$NAME/bin" "$STAGE/$NAME" "$STAGE"
printf '%s\n' "$VERSION $TARGET" > "$DEST/VERSION"
echo "Node $VERSION for $TARGET is in resources/node (checksum verified)"
