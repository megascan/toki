#!/usr/bin/env bash
# Build a release binary (no installer bundles) and optionally run it.
#
#   scripts/release.sh            build only
#   scripts/release.sh run        build, then launch
#   scripts/release.sh run dmabuf build, then launch with WebKit's DMA-BUF renderer on
#                                 (overrides the Wayland workaround in src-tauri/src/lib.rs)
set -euo pipefail

cd "$(dirname "$0")/.."

npm run tauri build -- --no-bundle

bin=src-tauri/target/release/toki
echo "Built $bin"

# The system-wide `toki` (and toki.desktop / toki:// handler) is a symlink to
# this build, so every rebuild is picked up. A copy would go stale and lose the
# gst-plugins dir that lib.rs looks for beside the real exe.
mkdir -p "$HOME/.local/bin"
ln -sfn "$PWD/$bin" "$HOME/.local/bin/toki"
echo "Linked ~/.local/bin/toki -> $PWD/$bin"

if [[ "${1:-}" == "run" ]]; then
  if [[ "${2:-}" == "dmabuf" ]]; then
    export WEBKIT_DISABLE_DMABUF_RENDERER=0
    echo "Running with WEBKIT_DISABLE_DMABUF_RENDERER=0"
  fi
  exec "$bin"
fi
