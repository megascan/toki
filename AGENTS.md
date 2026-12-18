# Agent Guidelines (`toki`)

Run these validation commands locally before pushing changes. They match the checks enforced by `.github/workflows/ci.yml` on pull requests and pushes to `main`.

## Frontend (`code/`)

Run the frontend checks from `code/`:

```bash
cd code
npm ci
npx tsc --noEmit
npm test
npm run build
```

When running fast local checks with Bun, you can also run:

```bash
bunx tsc --noEmit
bun run test
```

### Frontend test conventions

- Place new frontend unit tests under `code/src/**/*.test.ts` or `code/tests/**/*.test.ts` using `node:test` and `node:assert/strict`.
- All frontend unit tests share the single custom Node ESM loader (`code/tests/register-loader.mjs` + `code/tests/ts-loader.mjs`), which resolves `@/` path aliases and guards `import.meta.env`. Do not add duplicate custom Node loaders.
- Keep `code/tsconfig.json` strict flags intact and ensure both `code/src/` and `code/tests/` pass `npx tsc --noEmit` / `bunx tsc --noEmit` before pushing.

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
