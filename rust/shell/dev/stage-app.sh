#!/bin/sh
# Collects into staging/ what the packaged app carries besides the shell:
#
#   - the app's own files: the list in package.json's build.files that
#     electron-builder packaged, without the Electron shell;
#   - the npm packages the server needs at run time, and none of the
#     development ones;
#   - the Node fetched by dev/fetch-node.sh.
#
# tauri.bundle.conf.json puts the folder in the app as Resources/app.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SHELL_DIR=$(cd "$HERE/.." && pwd)
REPO=$(cd "$SHELL_DIR/../.." && pwd)
STAGE="$SHELL_DIR/staging"
NODE_DIR="$SHELL_DIR/resources/node"
[ -x "$NODE_DIR/bin/node" ] || { echo "run dev/fetch-node.sh first" >&2; exit 1; }

case "$STAGE" in
  /*/rust/shell/staging) rm -rf "$STAGE" ;;
  *) echo "unexpected staging folder: $STAGE" >&2; exit 1 ;;
esac
mkdir -p "$STAGE"

cd "$REPO"
node -e '
  const files = require("./package.json").build.files;
  for (const entry of files) {
    const path = entry.replace(/\/\*\*\/\*$/, "");
    if (path !== "electron") console.log(path);
  }
' | while IFS= read -r path; do
  [ -e "$path" ] || { echo "listed in build.files but missing: $path" >&2; exit 1; }
  mkdir -p "$STAGE/$(dirname "$path")"
  cp -R "$path" "$STAGE/$path"
done

cp package.json package-lock.json "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
rm "$STAGE/package-lock.json"

cp -R "$NODE_DIR" "$STAGE/node"
echo "staged $(find "$STAGE" -type f | wc -l | tr -d ' ') files in rust/shell/staging"
