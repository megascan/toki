# Toki

**Track it. Watch it. Pace yourself.** A FOSS, local-first desktop client for watching and tracking anime — Letterboxd meets Leetify, built for anime.

- **AniList** is the cloud source of truth for lists, progress, and scores.
- **Local SQLite** caches that data and holds Toki-owned history, analytics, and plans.
- **Player** shells out to a system [ani-cli](https://github.com/pystardust/ani-cli) install — Toki never vendors scrapers.

## Status

AniList tracker scaffold lives in `code/`. Next: sign in with a real AniList API client and verify list load + instant save/delete.

## Connect AniList (first run)

**Desktop (`npm run tauri dev`)** registers `toki://` with the OS. Prefer that path.

1. **Account** — [Create an AniList account](https://anilist.co/signup) (skip if you already have one).
2. **API client** — Open [AniList Developer settings](https://anilist.co/settings/developer) → **Create New Application**.
   - Name: anything (e.g. `Toki`)
   - Redirect URL: `toki://auth/callback` (copy exactly)
   - You only need the **Client ID** (not the secret). Overview: [AniList auth docs](https://docs.anilist.co/guide/auth/).
3. **Paste Client ID** into Toki’s login screen and save.
4. **Sign in** — **Open AniList login**, then Approve. Toki should return automatically.
5. **If Approve stuck on `toki://…`** — paste the full address (or the token) into step 5.
6. **Browser-only Vite** (`npm run dev` without Tauri): set redirect to [`https://anilist.co/api/v2/oauth/pin`](https://anilist.co/api/v2/oauth/pin) and paste the token AniList shows after Approve.

## Run (frontend)

```bash
cd code
npm install
npm run dev          # http://localhost:1420
# optional prefill:
# export VITE_ANILIST_CLIENT_ID=your_client_id
npm run tauri dev    # needs system WebView (webkit2gtk on Linux)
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
