# Progress

Living recovery file. Cursor chats die; this file is what survived. Update after every meaningful decision or chunk of work.

## Status

**Phase:** Tracker solid (AniList + local profiles) + Discovery + LAN server mode + hybrid player (ani-cli 5.2 miruro ranked search → in-app hls.js with AniSkip via loopback proxy; allowlisted mpv IPC fallback)\
**App code:** `code/` — Tauri 2 + Vite/React; built-in AniList OAuth (`50558`) + multi-profile / local profiles (`local-list.ts`) with export/import; Discovery (`ForYouPage`, `lib/discover/`, on-device EmbeddingGemma 2 in `embedder.rs`); LAN server mode (`server.rs`); list/image/query caches; player probe/ranked search/resolve/play with in-app AniSkip; token in OS keyring  
**Last updated:** 2026-12-18\
**Priority north star:** finish the v1 core loop — auto mark-watched → SQLite watch history — before Pace and Watch together.

## Current plan

1. ~~Scaffold Tauri 2 + Vite React TypeScript in `code/`.~~
2. ~~Tailwind tokens from `/design.md`.~~
3. ~~AniList OAuth + lists + search + save/delete with optimistic UI.~~
4. ~~Built-in AniList client (`50558` → `toki://auth/callback`, `lib/anilist/auth.ts`) verified live.~~
5. ~~Local list cache (plugin-store / localStorage) — SQLite still later.~~
6. ~~Player probe + resolve + play (in-app default with AniSkip, mpv IPC fallback).~~
7. ~~Hardening pass: async player commands, proxy session token, token → OS keyring, no AniList write on Play.~~
8. ~~Discovery (`ForYouPage`, `lib/discover/`, on-device EmbeddingGemma 2 in `embedder.rs`), local profiles (`lib/local-list.ts`), LAN server mode (`server.rs`), and ranked player search (`player.rs`, `lib/player/matching.ts`).~~
9. Auto mark-watched on episode end (in-app `ended` / mpv IPC percent) with a min-watch threshold.
10. SQLite: watch history (session rows), then move title maps / list cache off plugin-store.
11. Title rematch / confirm-flow UX polish (ranked search + AniList ID match shipped; confirm-flow polish open).
12. Pace → Watch together last.

## Open questions

- Toki core license (permissive + system ani-cli vs GPL-all). **MIT is in place provisionally** (root `LICENSE`); revisit before publishing.
- Offline write queue in v1 vs online-only mutations (instant AniList is the default path).
- AniList ↔ ani-cli title matching UX (manual query + `-S` and ranked search with miruro AniList ID match shipped; confirm-flow polish open).
- Player required vs optional install.
- Sequels: suggest-only vs opt-in auto-Planning (score gate?).
- Schedule: watching only vs + planning.
- Multi-show stretch **default** after trying both allocators (both stay selectable).
- Habit→timeline prompt threshold / snooze.
- Episode skip: local defer-only vs optional AniList progress adjust.
- Default notification pack after onboarding (which kinds start on).
- “Watchable” alert: only after Play resolve, or airing-time + softer “checking sources”.
- **True in-window libmpv embed** on Linux vs keeping in-app hls.js + external mpv long-term.

## Settled (recent)

- **UI kit & stack reconciliation (`docs/stack.md`):** Relaxed the mandatory `shadcn/ui + Radix` rule because the shipped frontend already delivers its full component library (`code/src/components/`, `code/src/components/show/`) with hand-rolled **Tailwind CSS 4**, `lucide-react`, `clsx`, and `tailwind-merge` and zero `@radix-ui/*` dependencies. Reconciled `docs/stack.md` to match the shipped architecture: `tauri-plugin-store` JSON persistence (`localStorage` in browser preview, SQLite deferred), the 10-module / 28-command Rust backend, in-app AniSkip, offline local profiles + export/import, LAN server mode, on-device EmbeddingGemma 2 (ONNX Runtime 1.28.3), `tokiimg://` artwork caching, and opt-in Discord webhooks.
- **Repo layout:** app lives under `code/` (not flattened to root).
- **Build order:** AniList tracker → UI → Player → Discovery (shipped) → v1 core loop (auto mark-watched + SQLite) → Pace → Watch together last.
- Watch together remains specified but **low priority**.
- Player contract: `docs/player-ani-cli.md`.
- **Player architecture (hybrid B, revised):** ani-cli resolves (fake-mpv argv capture for URL, `--referrer`, `--audio-file`, `--sub-file`), backed by ranked provider search (`player_search` + `resolveRanked` with miruro AniList ID match). **Default playback is in-app**: loopback HLS proxy (127.0.0.1, per-session random path token) injects Referer/Origin/UA, synthesizes split-audio masters, converts ASS→WebVTT, and hls.js plays in the stage with built-in **AniSkip** OP/ED/recap skip (`lib/player/aniskip.ts`, `EmbeddedPlayer.tsx`). **Open in mpv** (JSON IPC) remains the external fallback (honoring `ani-skip` flags). Not vendored scrapers. libmpv pixel-embed still deferred (Linux embed flaky).
- **Discovery:** shipped in `ForYouPage.tsx`, `lib/discover/` (daily taste-profile scans, Outside your usual, Keep digging whole-catalogue infinite dive), and optional on-device **EmbeddingGemma 2** (`embedder.rs`, q8 ONNX via dynamic ORT).
- **Profiles & local mode:** multi-profile switcher with optional PIN (`lib/profiles.ts`) plus **local profiles** (`lib/local-list.ts`, no AniList account required) with Toki JSON / MAL XML export-import and Move to AniList.
- **LAN server mode:** opt-in HTTP server (`server.rs`, default port `7330`) serving the UI, allowlisted `/api/*` bridge, and `/p/*` stream relay to paired phones/tablets on the LAN (QR key pairing or AniList PIN claim, touch player controls, installable PWA).
- **AniList token storage:** OS credential store via Rust `secret_*` commands (`keyring` crate; allowlisted keys). plugin-store only as fallback when no keyring is usable; legacy plaintext token migrates on first read.
- **Play never writes AniList.** Planning/unlisted → Watching happens on the first progress mark, not on Play.
- Product id: `com.toki.app`; deep link scheme `toki://` → `toki://auth/callback` (**registered** at runtime on Linux/Windows via `register_all` + JS `register("toki")`; single-instance plugin forwards links to the open window).
- Auth: built-in AniList client `50558` → `toki://auth/callback` (deep link in desktop; paste the `toki://` address as manual fallback). No per-user API client setup.

## Session log

_Rotation rule: keep only the most recent entries here (up to ~5 entries / keep `docs/progress.md` under 150 lines). Move older entries verbatim to [`docs/session-log-archive.md`](./session-log-archive.md) (contains `2026-09-01` through `2026-10-12`)._

### 2026-12-18 — Frontend test runner

- Run frontend tests through `bun run test` from `code/`. The Node test suites share one loader, and the TypeScript check includes test files.
- The test loader resolves directory imports to their index files and supports `.mjs` aliases.

### 2026-12-17 — Player validation and control contrast

- Restrict mpv IPC to pause toggling and reads of position, duration, and pause state. On Linux, the mock Unix socket test and player suite passed. The app and Vite config also passed TypeScript checks.

- Improve control border contrast across the app. Validate ani-cli playback queries and quality arguments before launch. Remove URL credentials, queries and fragments from second-instance argument logs.

### 2026-11-29 — ani-cli 5.2 (miruro ranked search, split audio, ASS → WebVTT)

- **Ranked search & miruro (`player.rs`, `lib/player/matching.ts`):** `player_search` detects `miruro_search()` (ani-cli 5.2+) or `hianime_search()` (5.1) from the installed script, parses miruro hits (`anilistId`, `malId`, format, episode counts, year), and `resolveRanked` shortcuts straight to an `anilistId === media.id` match (`ID_MATCH_BONUS`) instead of falling back to title-similar siblings or stale hianime pins. Batch check on top 300 shows (576 checks): 574/576 ok in 1 run per check (vs 7.85 blind runs).
- **Split audio & ASS → WebVTT (`stream_proxy.rs`, `player.rs`):** captured `--audio-file` from miruro as `audioUrl` and forwarded `--audio-file` + derived `Origin` header to external mpv. In-app, the loopback proxy serves a synthesized master playlist (`/<token>/m/<video>/<audio>`) so hls.js plays separate audio renditions, sniffs MPEG-TS behind `.jpg` URLs as `video/mp2t`, and converts ASS subtitles to WebVTT (dropping typesetting commands like `\pos`/`\move`/`\clip`/`\org`/`\pN`).
- **Details & live tests:** full contract and batch numbers live in [`docs/player-ani-cli.md`](./player-ani-cli.md); verified with `live_miruro_parity` and `split_audio_live` (`--ignored`).
