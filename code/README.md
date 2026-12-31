# Toki app (`code/`)

Tauri 2 shell (`src-tauri/`, Rust) + Vite/React frontend (`src/`). Product docs live one level up: `../docs/` and `../design.md`.

## Develop

```bash
npm install
npm run tauri dev    # desktop app; needs webkit2gtk-4.1 on Linux
npm run dev          # browser-only preview at http://localhost:1420 (no player, no deep links)
npm run build        # typecheck + production frontend build
npm run preview      # preview the production Vite build locally
npm run release      # release binary (--no-bundle) via scripts/release.sh; links ~/.local/bin/toki
```

Frontend tests (from `code/`):

```bash
node --import ./tests/register-loader.mjs --test tests/*.test.ts   # preview, query-cache, siteUrl, backup import
node --test src/lib/anilist/list-index.test.ts                     # AniList list-index derivation
```

Check the frontend from `code/`:

```bash
bunx tsc --noEmit
bun run test
```

The test command runs Node's test runner with a shared loader for `@/` imports and `import.meta.env`. TypeScript checks both `src/` and `tests/`.

Rust tests (from `src-tauri/`):

```bash
cargo test                                                                        # unit tests
cargo test -- --ignored keyring_round_trip                                        # touches the real OS keyring
TOKI_TEST_M3U8=<url> TOKI_TEST_REF=<referrer> cargo test live_proxy               # live HLS proxy check
TOKI_TEST_VARIANT=<variant.m3u8> TOKI_TEST_REF=<referrer> cargo test -- --ignored master_live
TOKI_TEST_VARIANT=<variant.m3u8> TOKI_TEST_REF=<referrer> cargo test -- --ignored master_audio_through_proxy
TOKI_TEST_QUERY=Frieren TOKI_TEST_EPISODE=1 cargo test -- --ignored split_audio_live
```

## Layout

```text
src/
  pages/             Home, ForYou, Library, Search, Media (watch page), Profiles, Settings,
                     onboarding/ (OnboardingPage, SetupPage)
  components/        AppShell, EmbeddedPlayer (hls.js), show/ (hero, episodes, list card, extras),
                     shelves/cards/hover previews, discovery & taste model, setup/codecs,
                     settings/devices/list transfer, RemoteGate
  lib/anilist/       GraphQL client, auth/token storage, browse/categories, Query hooks, list cache & index
  lib/discover/      on-device taste model, scan/explore/deep recommendations, Discord webhooks
  lib/player/        Tauri player commands, title matching, resume state, AniSkip
  lib/               local lists & backup/MAL transfer, profiles, setup/codecs, prefs, remote server
                     helpers, image/query caches, secrets, search helpers
scripts/
  release.sh         builds release binary (--no-bundle) and symlinks ~/.local/bin/toki (`run` launches)
  match-batch.ts     live stream-matching batch check against top AniList titles
tests/               Node test runner specs and TS path-alias loader (`register-loader.mjs`)
src-tauri/src/
  codecs.rs          Linux GStreamer H.264/AAC codec probe and install hints
  discord.rs         opt-in Discord webhook delivery for discovery picks
  dns.rs             Cloudflare DoH resolver for stream hosts (ani-cli + proxy)
  embedder.rs        on-device EmbeddingGemma 2 ONNX taste-model downloads, inference, cache
  export.rs          writes allowlisted JSON/XML list exports to Downloads
  image_cache.rs     disk LRU cache for AniList artwork (`tokiimg://` protocol)
  player.rs          ani-cli probe/resolve, mpv + JSON IPC session
  secrets.rs         OS keyring commands (allowlisted keys)
  server.rs          LAN HTTP server mode (UI, `/api/*` bridge, `/p/*` stream, pairing)
  stream_proxy.rs    loopback HLS proxy (referrer injection, session token, split audio)
  lib.rs             plugin setup, Linux WebKit/GStreamer workarounds
src-tauri/gst/       fallback autoaudiosink GStreamer plugin (Linux)
```

Runtime player deps (not bundled): `ani-cli`, `fzf`, `mpv` (for "Open in mpv"), optional `ani-skip`.
