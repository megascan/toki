# Toki app (`code/`)

Tauri 2 shell (`src-tauri/`, Rust) + Vite/React frontend (`src/`). Product docs live one level up: `../docs/` and `../design.md`.

## Develop

```bash
npm install
npm run tauri dev    # desktop app; needs webkit2gtk-4.1 on Linux
npm run dev          # browser-only preview at http://localhost:1420 (no player, no deep links)
npm run build        # typecheck + production frontend build
```

Check the frontend from `code/`:

```bash
bunx tsc --noEmit
bun run test
```

The test command runs Node's test runner with a shared loader for `@/` imports and `import.meta.env`. TypeScript checks both `src/` and `tests/`.

Rust tests (from `src-tauri/`):

```bash
cargo test                                   # unit tests
cargo test -- --ignored keyring_round_trip   # touches the real OS keyring
TOKI_TEST_M3U8=<url> TOKI_TEST_REF=<referrer> cargo test live_proxy   # live HLS proxy check
```

## Layout

```text
src/
  pages/             Library, Search, Media (watch page), Settings, Login
  components/        AppShell, EmbeddedPlayer (hls.js)
  lib/anilist/       GraphQL client, auth/token storage, Query hooks, list cache
  lib/player/        Tauri player commands, title maps, player settings
src-tauri/src/
  player.rs          ani-cli probe/resolve, mpv + JSON IPC session
  stream_proxy.rs    loopback HLS proxy (referrer injection, session token)
  secrets.rs         OS keyring commands (allowlisted keys)
  lib.rs             plugin setup, Linux WebKit/GStreamer workarounds
src-tauri/gst/       fallback autoaudiosink GStreamer plugin (Linux)
```

Runtime player deps (not bundled): `ani-cli`, `fzf`, `mpv` (for "Open in mpv"), optional `ani-skip`.
