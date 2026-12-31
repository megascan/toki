# Toki

**Track it. Watch it. Pace yourself.** A FOSS, local-first desktop client for watching and tracking anime — Letterboxd meets Leetify, built for anime.

- **AniList** is the cloud source of truth for lists, progress, and scores.
- **Local SQLite** (planned) caches that data and holds Toki-owned history, analytics, and plans.
- **Player** shells out to a system [ani-cli](https://github.com/pystardust/ani-cli) install — Toki never vendors scrapers.

## Status

Early but usable on Linux. Working: AniList sign-in (built-in client, token kept in the OS keyring), local profiles (no account required, with backup/MAL export-import), library/search/title pages with instant optimistic writeback, offline read of cached lists, Discovery (For you taste scans, Keep digging, optional on-device EmbeddingGemma 2), LAN server mode for phones and tablets, and playback — ani-cli ranked search resolves the stream, Toki plays it in-app with AniSkip (or in mpv on request).

Not yet: auto mark-watched on episode end, SQLite watch history, Pace, Watch together. Details in [`docs/progress.md`](./docs/progress.md).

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

## Releases

Automated prereleases (`build-<run number>`) are built by [`.github/workflows/release.yml`](./.github/workflows/release.yml) for Linux (`x86_64`), Windows (`x86_64`), and macOS (`aarch64` and `x86_64`) only when a push to `main` changes:

- `code/**`
- `.github/workflows/release.yml`

Documentation-only and non-app commits (such as `docs/**`, root `*.md`, `LICENSE`, `assets/**`, `interface-sample/**`, and `.cursor/**`) do not trigger release builds. Newer pushes to `main` cancel superseded in-progress `build` jobs so `main` HEAD starts promptly, while the separate `publish` job uses `cancel-in-progress: false` so active release uploads finish cleanly.

To run an on-demand release build even when no `code/**` files changed, trigger **Release build** manually from the GitHub Actions tab via **Run workflow** (`workflow_dispatch`).

## Layout

```text
design.md                Design language (normative for all UI work)
docs/
  stack.md               Locked stack choices (Tauri 2 + Vite/React, Tailwind/shadcn)
  features.md            Feature inventory, scope, and rules
  progress.md            Living status file — read first, update after every session
  session-log-archive.md Archived session log entries (2026-09-01 through 2026-10-12)
  player-ani-cli.md      Player ↔ ani-cli engineering contract
interface-sample/        Arena.ai visual reference only — NOT app code. Do not grow it.
assets/                  Brand marks
code/                    Tauri 2 + Vite/React app (AniList tracker in progress)
```

## License

MIT — see [LICENSE](./LICENSE). Provisional pending the final core-license call tracked in `docs/progress.md`; GPL-licensed tools like ani-cli stay outside the binary via shell-out.
