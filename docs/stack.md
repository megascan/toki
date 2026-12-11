# Stack decisions

Locked choices for Toki. Change these only with an explicit decision and a note in `progress.md`.

## Product

Desktop-first anime watch tracker + optional ani-cli player. AniList is the cloud list source of truth; local SQLite is cache + Toki session/analytics. Visual language: `/design.md`. Brand feel: Letterboxd meets Leetify for anime. Feature inventory: `docs/features.md`.

## Shell

**Tauri 2 (Rust)** over Wails (Go).

- Thin native shell: SQLite, HTTP sync, filesystem/cache, updater later
- Smaller install and RAM than Electron; stronger plugin/packaging story than Wails
- Frontend is the real product surface; little custom Rust unless needed

Cross-platform target: Windows, macOS, Linux (system WebView). The **tracker ships day-one on all three**; the **ani-cli player path is Linux/macOS first** — ani-cli rates Windows Tier-2 (scoop + Git Bash profile + Windows Terminal, pinned curl versions), so player-on-Windows is documented best-effort, not a launch promise. Mobile is optional later via Tauri 2, not a day-one goal.

## License

MIT for the Toki core (provisional — final call tracked in `progress.md`). GPL-licensed tools (ani-cli) stay outside the binary via arm's-length shell-out.

## Frontend

**Vite + React + TanStack Router + TanStack Query.**

- Not Astro. This is an interactive app, not a content site with islands.
- Not TanStack Start SSR for the desktop build. Client bundle only inside Tauri.
- Router for library / show / season / settings views.
- Query for remote APIs (AniList/MAL-style), local cache, optimistic “mark watched” updates.

## UI kit (mandatory)

**Tailwind + shadcn/ui + Radix.**

- Own the component source under something like `components/ui` (shadcn copy-in model).
- Pure / presentational components: props in, events out. No data fetching inside cards.
- Screens compose primitives; data lives in Query hooks or a thin store.

## Reference UI (not starter code)

`interface-sample/` is an Arena.ai visual sample we liked. Treat it as mood and layout reference. Rebuild against the stack above and `/design.md`. Do not grow the real app inside that folder.

## Integrations (planned)

- **AniList GraphQL:** OAuth (implicit + custom URI), list mutations as primary write path. Access token stored in the OS credential store (`keyring` crate), plugin-store fallback only when none is available
- **Player (hybrid B):** system **ani-cli** resolves streams (fake-mpv argv capture for URL + referrer; `ANI_CLI_PLAYER=debug` fallback). **Default playback is in-app:** a loopback HLS proxy (session-token paths) injects Referer/UA and **hls.js** plays in the WebView. System **mpv** under Toki JSON IPC is the fallback (and the only path honoring ani-skip). Scrapers stay outside the binary. libmpv pixel-embed deferred. Contract: `docs/player-ani-cli.md`
- **Self-host:** no Toki SaaS; optional later sync of Toki-owned state only

## Out of scope for now

- Wails / Go shell
- Astro frontend
- Electron
- Heavy component libraries (MUI, Chakra, Ant) that fight the owned-shadcn model
- Jellyfin-style media library server
- Competing standalone tracker that demotes AniList to import-only
