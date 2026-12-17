# Agent & Local Validation Guide

Run these validation commands locally before pushing changes. They match the checks enforced by `.github/workflows/ci.yml` on pull requests and pushes to `main`.

## Frontend (`code/`)

```bash
cd code
npm ci
npx tsc --noEmit
npm run build
```

## Rust (`code/src-tauri/`)

On Ubuntu 24.04, install the Linux Tauri system dependencies if they are not already present:

```bash
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  patchelf \
  libdbus-1-dev \
  libgstreamer1.0-dev
```

`tauri_build::build()` requires `code/dist` to exist (matching `frontendDist: "../dist"` in `code/src-tauri/tauri.conf.json`). If you have not run `npm run build` in `code/`, create an empty `code/dist` directory first:

```bash
mkdir -p code/dist
cd code/src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
```

### Ignored Rust tests

Tests marked `#[ignore]` (such as `keyring_round_trip` and `live_proxy`, documented in `code/README.md`) touch the real OS keyring or live network streams. They are skipped by `cargo test` and are intentionally not run in CI.
