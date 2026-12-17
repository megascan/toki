#!/usr/bin/env bash
# Build a release binary (no installer bundles) and optionally run it.
#
#   scripts/release.sh                 run tests, then build
#   scripts/release.sh --skip-tests    build without running tests (or SKIP_TESTS=1)
#   scripts/release.sh run             run tests, build, then launch
#   scripts/release.sh run dmabuf      run tests, build, then launch with WebKit's DMA-BUF renderer on
#                                      (overrides the Wayland workaround in src-tauri/src/lib.rs)
set -euo pipefail

cd "$(dirname "$0")/.."

skip_tests="${SKIP_TESTS:-0}"
args=()
for arg in "$@"; do
  if [[ "$arg" == "--skip-tests" ]]; then
    skip_tests=1
  else
    args+=("$arg")
  fi
done

if [[ "$skip_tests" != "1" ]]; then
  npm test
fi

npm run tauri build -- --no-bundle

bin=src-tauri/target/release/toki
echo "Built $bin"

# The system-wide `toki` (and toki.desktop / toki:// handler) is a symlink to
# this build, so every rebuild is picked up. A copy would go stale and lose the
# gst-plugins dir that lib.rs looks for beside the real exe.
mkdir -p "$HOME/.local/bin"
ln -sfn "$PWD/$bin" "$HOME/.local/bin/toki"
echo "Linked ~/.local/bin/toki -> $PWD/$bin"

if [[ "${args[0]:-}" == "run" ]]; then
  if [[ "${args[1]:-}" == "dmabuf" ]]; then
    export WEBKIT_DISABLE_DMABUF_RENDERER=0
    echo "Running with WEBKIT_DISABLE_DMABUF_RENDERER=0"
  fi
  exec "$bin"
fi
