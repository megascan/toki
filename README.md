# Toki

**Track it. Watch it. Pace yourself.** A FOSS, local-first desktop client for watching and tracking anime — Letterboxd meets Leetify, built for anime.

- **AniList** is the cloud source of truth for lists, progress, and scores.
- **Local SQLite** caches that data and holds Toki-owned history, analytics, and plans.
- **Player** shells out to a system [ani-cli](https://github.com/pystardust/ani-cli) install — Toki never vendors scrapers.

## Status

Product scoping. App code has not started; the next milestone is the AniList tracker loop (OAuth → load lists → add/update/delete entries with instant writeback).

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
code/                Future app scaffold (empty)
```

## License

MIT — see [LICENSE](./LICENSE). Provisional pending the final core-license call tracked in `docs/progress.md`; GPL-licensed tools like ani-cli stay outside the binary via shell-out.
