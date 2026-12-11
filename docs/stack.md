# Stack decisions

Locked choices for Toki. Change these only with an explicit decision and a note in `progress.md`.

## Product

Desktop-first anime watch tracker + optional ani-cli player. Supports both **AniList cloud profiles** (AniList as the cloud list source of truth) and **offline local profiles** (negative profile IDs, no account or sync required; `code/src/lib/profiles.ts`, `code/src/lib/local-list.ts`). Current local persistence uses JSON files via `tauri-plugin-store` on desktop (`toki-query-cache.json`, `toki-local.json`, `toki-player-maps.json`, and `toki-auth.json`) and `localStorage` in browser preview (`code/src/lib/query-cache.ts`). Local SQLite remains a future option rather than current storage. Visual language: `/design.md`. Brand feel: Letterboxd meets Leetify for anime. Feature inventory: `docs/features.md`.

## Shell

**Tauri 2 (Rust)** over Wails (Go).

- Native Rust backend (`code/src-tauri/src/lib.rs`, `code/src-tauri/Cargo.toml`) spans **10 feature modules** (`codecs`, `discord`, `dns`, `embedder`, `export`, `image_cache`, `player`, `secrets`, `server`, and `stream_proxy`) and exposes **28 Tauri commands**, plus the async `tokiimg://` URI scheme protocol and plugins (`tauri-plugin-store`, `tauri-plugin-deep-link`, `tauri-plugin-opener`, `tauri-plugin-single-instance`).
- Smaller install and RAM than Electron; stronger plugin/packaging story than Wails.
- SQLite and auto-updater remain future options rather than shipped dependencies.

Cross-platform target: Windows, macOS, Linux (system WebView). The **tracker ships day-one on all three**; the **ani-cli player path is Linux/macOS first** — ani-cli rates Windows Tier-2 (scoop + Git Bash profile + Windows Terminal, pinned curl versions), so player-on-Windows is documented best-effort, not a launch promise. Mobile is optional later via Tauri 2, not a day-one goal.

## License

MIT for the Toki core (provisional — final call tracked in `progress.md`). GPL-licensed tools (ani-cli) stay outside the binary via arm's-length shell-out.

## Frontend

**Vite + React + TanStack Router + TanStack Query.**

- Not Astro. This is an interactive app, not a content site with islands.
- Not TanStack Start SSR for the desktop build. Client bundle only inside Tauri.
- Router for library / show / season / settings views.
- Query for remote APIs (AniList/MAL-style), persisted JSON cache (`@tanstack/react-query-persist-client`), optimistic “mark watched” updates.

## UI kit

**Hand-rolled Tailwind CSS 4 components** (mandatory `shadcn/ui + Radix` rule relaxed — see `docs/progress.md`).

- Built with `tailwindcss` (v4 via `@tailwindcss/vite`), `lucide-react`, `clsx`, `tailwind-merge`, and `class-variance-authority` (`code/package.json`), with no `@radix-ui/*` packages.
- Owned component source lives under `code/src/components/` and `code/src/components/show/`.
- Pure / presentational components: props in, events out. No data fetching inside cards.
- Screens compose primitives; data lives in Query hooks or a thin store.

## Reference UI (not starter code)

`interface-sample/` is an Arena.ai visual sample we liked. Treat it as mood and layout reference. Rebuild against the stack above and `/design.md`. Do not grow the real app inside that folder.

## Integrations

**Shipped:**

- **AniList GraphQL:** OAuth (implicit + `toki://` custom URI deep link), list mutations as the primary write path for AniList profiles. Access token stored in the OS credential store (`keyring` crate in `code/src-tauri/Cargo.toml`), with `toki-auth.json` (`tauri-plugin-store`) fallback only when no keyring is available.
- **Player (hybrid B):** system **ani-cli** resolves streams (fake-mpv argv capture for URL + referrer; `ANI_CLI_PLAYER=debug` fallback). **Default playback is in-app:** a loopback HLS proxy (`stream_proxy`, session-token paths) injects Referer/UA and **hls.js** plays in the WebView. System **mpv** under Toki JSON IPC is the fallback. Scrapers stay outside the binary; libmpv pixel-embed remains deferred. Contract: `docs/player-ani-cli.md`.
- **AniSkip (in-app + mpv):** in-app OP/ED/recap timestamps fetched from `api.aniskip.com` (`code/src/lib/player/aniskip.ts`) and wired into `code/src/components/EmbeddedPlayer.tsx` for both manual skip and `autoSkip`, alongside `mpv` fallback support.

**Planned / deferred:**

- **Self-host:** no Toki SaaS; optional later sync of Toki-owned state only.

## Shipped native & local subsystems

- **Offline local profiles & list transfer:** local profiles with negative IDs stored in `toki-local.json` (`code/src/lib/local-list.ts`, `code/src/lib/profiles.ts`), plus Toki JSON backup and MyAnimeList XML export/import via `export_save` (`code/src-tauri/src/lib.rs`).
- **LAN server mode:** opt-in embedded `tiny_http` HTTP server on port `7330` (`code/src-tauri/src/server.rs`) serving the built UI/PWA with QR-code pairing (`128-bit` keys in `server.json`), `/api/*` allowlisted bridge, and `/p/*` stream proxy.
- **On-device taste embeddings:** optional local **EmbeddingGemma 2** (q8 ONNX, 768-dim) via `ort` (dynamically loaded ONNX Runtime `1.28.3`) and `tokenizers` (`code/src-tauri/src/embedder.rs`, `code/src-tauri/Cargo.toml`), downloading pinned SHA-256-verified assets into app data and caching vectors by text hash.
- **Artwork disk cache:** asynchronous `tokiimg://` URI scheme protocol (`code/src-tauri/src/image_cache.rs`, `code/src-tauri/src/lib.rs`) caching allowlisted AniList artwork (`*.anilist.co` / `*.anili.st`) with a 512 MB LRU cap.
- **Discord webhooks:** opt-in discovery pick delivery via `discord_post` (`code/src-tauri/src/discord.rs`) with HTTPS host and `/api/webhooks/` path validation.

## Out of scope for now

- Wails / Go shell
- Astro frontend
- Electron
- Heavy component libraries (MUI, Chakra, Ant) that fight the owned custom Tailwind component model
- Jellyfin-style media library server
- Demoting AniList to import-only (AniList stays the primary cloud tracker; offline local profiles remain an optional local-only mode)
