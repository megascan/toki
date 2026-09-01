# Progress

Living recovery file. Cursor chats die; this file is what survived. Update after every meaningful decision or chunk of work.

## Status

**Phase:** product scoping → next: AniList tracker implementation  
**App code:** none yet (`code/` empty)  
**Last updated:** 2026-09-01  
**Priority north star:** AniList load / edit / instant save. Everything else waits its turn.

## Current plan

1. Scaffold Tauri 2 + Vite React TypeScript (layout: `code/` vs root — still open).
2. Tailwind + shadcn/Radix from `/design.md`.
3. **AniList first:** OAuth, fetch MediaListCollection, search media, add/update/delete list entries with optimistic UI and instant AniList writeback; SQLite cache.
4. Library / show UI on live AniList data (not mocks).
5. Player against `docs/player-ani-cli.md` (probe → map → play → completion → progress bump).
6. Discovery / Pace / notifications / onboarding polish once tracker + play loop work.
7. **Watch together:** low priority — keep the spec in `features.md`; implement only after the above.

## Open questions

- Repo layout: `code/` vs flatten to root.
- Toki core license (permissive + system ani-cli vs GPL-all). **MIT is in place provisionally** (root `LICENSE`); revisit before publishing.
- Offline write queue in v1 vs online-only mutations (instant AniList is the default path).
- AniList ↔ ani-cli title matching UX.
- Player required vs optional install.
- Sequels: suggest-only vs opt-in auto-Planning (score gate?).
- Schedule: watching only vs + planning.
- Multi-show stretch **default** after trying both allocators (both stay selectable).
- Habit→timeline prompt threshold / snooze.
- Episode skip: local defer-only vs optional AniList progress adjust.
- Default notification pack after onboarding (which kinds start on).
- “Watchable” alert: only after Play resolve, or airing-time + softer “checking sources”.

## Settled (recent)

- **Build order:** AniList tracker (load/modify/save instantly) → UI → Player → Discovery/Pace → Watch together last.
- Watch together remains specified but **low priority**.
- Pace soft/hard, multi-show allocators, habit→timeline, notifications, onboarding taste+optional AniList — as before.
- Player contract: `docs/player-ani-cli.md`.

## Session log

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
