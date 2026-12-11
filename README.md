# Toki

**Track it. Watch it. Pace yourself.** A FOSS, local-first desktop client for watching and tracking anime — Letterboxd meets Leetify, built for anime.

- **AniList** is the cloud source of truth for lists, progress, and scores.
- **Local SQLite** (planned) caches that data and holds Toki-owned history, analytics, and plans.
- **Player** shells out to a system [ani-cli](https://github.com/pystardust/ani-cli) install — Toki never vendors scrapers.

## Status

Early but usable on Linux. Working: AniList sign-in (token kept in the OS keyring), library/search/title pages with instant optimistic writeback, offline read of cached lists, and playback — ani-cli resolves the stream, Toki plays it in-app (or in mpv on request).

Not yet: auto mark-watched on episode end, SQLite watch history, Discovery, Pace, Watch together. Details in [`docs/progress.md`](./docs/progress.md).

## Connect AniList (first run)

Toki ships with its own AniList API client (Client ID `50558`, redirect `toki://auth/callback`), so there's nothing to register: open Toki, hit **Sign in with AniList**, Approve, and the desktop app picks the session up via `toki://`. If the browser gets stuck on the `toki://…` page, copy that address into the "Didn't come back?" box.

The Client ID is public by design (AniList's implicit grant puts it in the sign-in URL); the client **secret** is never used and must never be committed. Forks can use their own client by setting `VITE_ANILIST_CLIENT_ID` — register it with the same `toki://auth/callback` redirect.

## Run (frontend)

```bash
cd code
npm install
npm run dev          # http://localhost:1420 (browser preview: paste the toki:// address after Approve)
npm run tauri dev    # needs system WebView (webkit2gtk on Linux)
# optional: export VITE_ANILIST_CLIENT_ID=<your own AniList client id>
```

## Layout

```text
design.md            Design language (normative for all UI work)
docs/
  stack.md           Locked stack choices (Tauri 2 + Vite/React, Tailwind/shadcn)
  features.md        Feature inventory, scope, and rules
  progress.md        Living status file — read first, update after every session
  player-ani-cli.md  Player ↔ ani-cli engineering contract
interface-sample/    Arena.ai visual reference only — NOT app code. Do not grow it.
assets/              Brand marks
code/                Tauri 2 + Vite/React app (AniList tracker in progress)
```

## License

MIT — see [LICENSE](./LICENSE). Provisional pending the final core-license call tracked in `docs/progress.md`; GPL-licensed tools like ani-cli stay outside the binary via shell-out.
