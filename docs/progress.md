# Progress

Living recovery file. Cursor chats die; this file is what survived. Update after every meaningful decision or chunk of work.

## Status

**Phase:** Tracker solid + hybrid player (ani-cli resolve → mpv IPC)  
**App code:** `code/` — Tauri 2 + Vite/React; AniList OAuth/lists/CRUD; list cache; player probe/resolve/play  
**Last updated:** 2026-09-15  
**Priority north star:** AniList load / edit / instant save remains core; player is now on the path (hybrid B).

## Current plan

1. ~~Scaffold Tauri 2 + Vite React TypeScript in `code/`.~~
2. ~~Tailwind tokens from `/design.md`.~~
3. ~~AniList OAuth + lists + search + save/delete with optimistic UI.~~
4. Verify live AniList with a real developer client ID (user machine).
5. ~~Local list cache (plugin-store / localStorage) — SQLite still later.~~
6. ~~Player probe + resolve + IPC-controlled mpv play.~~
7. Polish: auto mark-watched from percent, title rematch UX, true embed spike if Linux wid works.
8. Discovery / Pace → Watch together last.

## Open questions

- Toki core license (permissive + system ani-cli vs GPL-all). **MIT is in place provisionally** (root `LICENSE`); revisit before publishing.
- Offline write queue in v1 vs online-only mutations (instant AniList is the default path).
- AniList ↔ ani-cli title matching UX (manual query + `-S` shipped; confirm-flow polish open).
- Player required vs optional install.
- Sequels: suggest-only vs opt-in auto-Planning (score gate?).
- Schedule: watching only vs + planning.
- Multi-show stretch **default** after trying both allocators (both stay selectable).
- Habit→timeline prompt threshold / snooze.
- Episode skip: local defer-only vs optional AniList progress adjust.
- Default notification pack after onboarding (which kinds start on).
- “Watchable” alert: only after Play resolve, or airing-time + softer “checking sources”.
- **True in-window libmpv embed** on Linux (plugins mark embed experimental) vs shipping IPC mpv window long-term.

## Settled (recent)

- **Repo layout:** app lives under `code/` (not flattened to root).
- **Build order:** AniList tracker → UI → Player → Discovery/Pace → Watch together last.
- Watch together remains specified but **low priority**.
- Player contract: `docs/player-ani-cli.md`.
- **Player architecture (2026-09-15): hybrid B** — ani-cli resolves; Toki-controlled mpv via JSON IPC. Not WebView `<video>`. Not vendored scrapers. libmpv pixel-embed deferred (Linux embed flaky).
- Product id: `com.toki.app`; deep link scheme `toki://` → `toki://auth/callback` (**registered** at runtime on Linux/Windows via `register_all` + JS `register("toki")`; single-instance plugin forwards links to the open window).
- Auth redirect: prefer `toki://auth/callback` in desktop; pin URL remains browser-only / manual fallback.

## Session log

### 2026-09-15 — tracker harden + hybrid player B

- Optimistic list/entry mutations; 429 one-shot retry; invalid-token logout; notes on media page.
- List cache (`list-cache.ts`) for offline read of already-synced lists + library empty states / progress bars.
- Player probe in Settings; Rust `player_resolve` / `player_play` / `player_ipc` / `player_stop`.
- Media page Play: query + `-S` + quality → ani-cli debug resolve → mpv with IPC; title map stored without URLs; Mark watched.
- Frontend `npm run build` green. Documented hybrid B in `stack.md`.
- **Linux Wayland:** auto-set `__NV_DISABLE_EXPLICIT_SYNC=1` + `WEBKIT_DISABLE_DMABUF_RENDERER=1` before webview (Gdk Error 71 crash).
- **AniList HTTP 400:** schema renamed `MediaListGroup.isCompletedList` → `isSplitCompletedList`; query + types fixed. Client now surfaces GraphQL error text on non-OK HTTP.

### 2026-09-08 — tracker scaffold + AniList UI

- Scaffolded Tauri 2 + Vite React TS into `code/`; Tailwind v4 + design tokens; package renamed to `toki`.
- AniList module: GraphQL client (429/retry headers), auth store (Tauri plugin-store / localStorage fallback), Viewer + MediaListCollection + search + Save/Delete mutations.
- App shell + routes: Login (client ID, open OAuth, paste redirect/hash, paste token), Library (status tabs, +1 ep), Search (add Plan/Watching/Completed), Media detail (status/progress/score/delete), Settings.
- Tauri: productName Toki, deep-link + store + opener plugins, capabilities updated.
- Frontend `npm run build` green. Full `tauri dev` may still need system WebKit deps on Linux.
- **Auth:** desktop registers `toki://` (Rust `register_all` + JS `register`, single-instance for deep-link handoff). Login prefers `toki://auth/callback`; pin URL kept as browser/manual fallback. README/Settings updated.

### 2026-09-01 (2) — project review + fixes

- Full project review done against external sources (ani-cli master script, AniList docs): contract flags/env vars and rate-limit/auth claims verified accurate.
- **Ops:** git repo initialized (main) with `.gitignore`; added root `README.md` and provisional MIT `LICENSE`.
- **Player contract:** probe + failure matrix now cover fzf (ani-cli hard-requires a menu binary even non-interactive); documented that mpv exit code is not a completion signal (0 on both natural end and user quit) and that `--exit-after-play` implies `--no-detach`.
- **Design:** `--color-text-muted` darkened `#77717F` → `#8A8494` (passes 4.5:1 on bg/surfaces); primary button text now `#1A0710` on accent (white only reached 3.35:1); added §40 Accessibility.
- **Sample reconciled to design.md:** Sidebar rebuilt as 240px labeled nav (was 80px icon rail), glass blur + logo glow + >1.02 hover scales removed, durations within budget; WatchHistory day-grouping fixed (Yesterday header never rendered; timestamps now real ISO datetimes); AnimeCard guards unknown episode totals; a11y pass (aria-labels, focus-visible, reduced-motion, local avatar instead of dicebear, typed achievement icon map).
- **Features/stack:** explicit no-telemetry stance; player on Windows documented best-effort (ani-cli Tier-2) while tracker stays day-one cross-platform; AniList token-scope note; 429 `Retry-After`/`X-RateLimit-Reset` handling; MIT marked provisional.

### 2026-09-01

- Stack + feature inventory, Discovery, Pace, alerts, onboarding, Watch together spec, player-ani-cli contract.
- Priority call: **AniList CRUD + instant sync is the main meat**; Watch together is low prio and must not block tracker work.
