# Progress

Living recovery file. Cursor chats die; this file is what survived. Update after every meaningful decision or chunk of work.

## Status

**Phase:** Tracker solid + hybrid player (ani-cli resolve → in-app hls.js via loopback proxy; mpv IPC fallback)  
**App code:** `code/` — Tauri 2 + Vite/React; AniList OAuth/lists/CRUD; list cache; player probe/resolve/play; token in OS keyring  
**Last updated:** 2026-10-12  
**Priority north star:** finish the v1 core loop — auto mark-watched → SQLite watch history — before Discovery/Pace.

## Current plan

1. ~~Scaffold Tauri 2 + Vite React TypeScript in `code/`.~~
2. ~~Tailwind tokens from `/design.md`.~~
3. ~~AniList OAuth + lists + search + save/delete with optimistic UI.~~
4. Verify live AniList with a real developer client ID (user machine).
5. ~~Local list cache (plugin-store / localStorage) — SQLite still later.~~
6. ~~Player probe + resolve + play (in-app default, mpv IPC fallback).~~
7. ~~Hardening pass: async player commands, proxy session token, token → OS keyring, no AniList write on Play.~~
8. Auto mark-watched on episode end (in-app `ended` / mpv IPC percent) with a min-watch threshold.
9. SQLite: watch history (session rows), then move title maps / list cache off plugin-store.
10. Title rematch / confirm-flow UX.
11. Discovery / Pace → Watch together last.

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
- **True in-window libmpv embed** on Linux vs keeping in-app hls.js + external mpv long-term.
- ~~OP/ED skip in the in-app player (ani-skip chapters → hls.js seek) — today skip only applies to the mpv fallback.~~ **Resolved:** shipped in `code/src/lib/player/aniskip.ts` and `code/src/components/EmbeddedPlayer.tsx` (manual skip + `autoSkip` from `api.aniskip.com`).
- ~~shadcn/ui + Radix are "mandatory" in `stack.md` but not adopted (hand-rolled Tailwind so far): adopt, or relax the stack rule.~~ **Resolved:** relaxed the mandatory rule in `docs/stack.md` in favor of hand-rolled Tailwind CSS 4 components.

## Settled (recent)

- **UI kit & stack reconciliation (`docs/stack.md`):** Relaxed the mandatory `shadcn/ui + Radix` rule because the shipped frontend already delivers its full component library (`code/src/components/`, `code/src/components/show/`) with hand-rolled **Tailwind CSS 4**, `lucide-react`, `clsx`, `tailwind-merge`, and `class-variance-authority` and zero `@radix-ui/*` dependencies. Reconciled `docs/stack.md` to match the shipped architecture: `tauri-plugin-store` JSON persistence (`localStorage` in browser preview, SQLite deferred), the 10-module / 28-command Rust backend, in-app AniSkip, offline local profiles + export/import, LAN server mode, on-device EmbeddingGemma 2 (ONNX Runtime 1.28.3), `tokiimg://` artwork caching, and opt-in Discord webhooks.
- **Repo layout:** app lives under `code/` (not flattened to root).
- **Build order:** AniList tracker → UI → Player → Discovery/Pace → Watch together last.
- Watch together remains specified but **low priority**.
- Player contract: `docs/player-ani-cli.md`.
- **Player architecture (hybrid B, revised):** ani-cli resolves (fake-mpv argv capture for URL + `--referrer`). **Default playback is in-app**: loopback HLS proxy (127.0.0.1, per-session random path token) injects Referer/UA, hls.js plays in the stage. **Open in mpv** (JSON IPC) is the fallback and the only path that honors ani-skip. Not vendored scrapers. libmpv pixel-embed still deferred (Linux embed flaky).
- **AniList token storage:** OS credential store via Rust `secret_*` commands (`keyring` crate; allowlisted keys). plugin-store only as fallback when no keyring is usable; legacy plaintext token migrates on first read.
- **Play never writes AniList.** Planning/unlisted → Watching happens on the first progress mark, not on Play.
- Product id: `com.toki.app`; deep link scheme `toki://` → `toki://auth/callback` (**registered** at runtime on Linux/Windows via `register_all` + JS `register("toki")`; single-instance plugin forwards links to the open window).
- Auth: built-in AniList client `50558` → `toki://auth/callback` (deep link in desktop; paste the `toki://` address as manual fallback). No per-user API client setup.

## Session log

### 2026-10-12 — desktop app was software-rendered (WebKit acceleration off)

- **Cause:** the Wayland workaround also set `WEBKIT_DISABLE_DMABUF_RENDERER=1`. On WebKitGTK 2.52 that sets the hardware acceleration policy to **never** (`webkit://gpu`), so all painting and compositing ran on the CPU: sluggish UI and skipped CSS animations, while the same frontend in a browser was smooth.
- **Measured** (Hyprland, NVIDIA 610 + Intel hybrid, a bare WebKitGTK test view): no env → Error 71 on 3 of 3 launches. `__NV_DISABLE_EXPLICIT_SYNC=1` alone → 5 of 5 OK, policy *always*, DMABuf hardware buffers on the RTX 4060.
- **Fix:** `lib.rs` sets only `__NV_DISABLE_EXPLICIT_SYNC=1`. If a setup still hits Error 71, launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1` by hand. `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` (still accelerated) is the gentler thing to try first.

### 2026-10-12 — local profiles + list export / import

- A profile can now be **local**: no AniList account, no token, no sync. Onboarding's account step has a third choice ("Keep it on this computer") → name → done; Sign in also offers "Use Toki without an account". Registry entries get `kind: "local"` and a negative id, so per-profile keys (prefs, setup, discovery, keyring webhook — Rust allowlist now accepts `-<digits>`) can't collide with AniList ids.
- `lib/local-list.ts` holds the list (plugin-store `toki-local.json` / localStorage in the browser): AniList-shaped entries with a trimmed show snapshot, POINT_10_DECIMAL scores, entry id = media id, writes serialised per profile. Saves mimic AniList: start date when you start or finish, completion date, rewatch count on finishing a rewatch. Snapshots refresh (≤ every 6 h) from the public catalogue without a token.
- `lib/anilist/hooks.ts` branches reads/writes on `useAuth().isLocal`; `AuthState` gained `signedIn`, `isLocal`, `createLocalProfile`, and a stand-in `viewer` for local profiles. Route gates use `signedIn`. Discovery builds the taste profile from the local list (`localTasteList`, show details fetched anonymously by id).
- Export/import (`lib/list-transfer.ts`, Settings → Account → Your list), for every profile: Toki backup (.json) and MyAnimeList XML; files go to Downloads via the new `export_save` command (bare name, json/xml only, never overwrites; unit-tested). Imports accept both plus .xml.gz; MAL ids map to AniList ids anonymously. Local: merge (keep existing unless "replace"). AniList: background upload job (paced, waits out 429s, stops on auth failure, cancellable).
- **Move to AniList** (`/profiles/add?upgrade=<id>`): sign in → choose replace / remove → upload → prefs and picks carry over → local profile removed only if every show made it.
- Local-specific: no phone pairing (Devices explains), no sync button in Library, delete asks for confirmation (it's the only copy), and no "Forgot PIN?" — there's no account to prove who you are, and Settings warns about this.
- Verified: `tsc`, `vite build`, `cargo test` (export, secrets), and a throwaway harness against the real modules with fetch/storage stubbed (26 checks: save semantics, concurrent writes, no token on lookups, backup + MAL round trips, gzip, merge modes, bad files). The MAL output parses with a strict XML parser. The UI flow has not been clicked through yet.

### 2026-10-12 — For you: Keep digging (endless, whole catalogue)

- Daily scans only cover airing + upcoming shows. `lib/discover/deep.ts` (`useDeepDive`, React Query infinite query) walks AniList's **whole catalogue** (`status_in: [FINISHED, RELEASING]`) one taste tag at a time (`tag_in` is AND, so single tags), scores every show with the same engine (`rankCandidates`, MIN_MATCH_SCORE, minTagRank), and keeps the matches. Cursor = step k → lane (alternates: **acclaimed** — score > 59, score-sorted; **hidden gems** — score ≥ 72 and popularity < 25k), tag (round-robin over the profile), page (up to 10 deep); exhausted lanes are skipped. Each load aims for 12 new matches in ≤ 4 requests, paced 350 ms.
- Quality: only a series' **entry point** (skips anything with an anime PREQUEL/PARENT — `lineage: relations` aliased in `fetchDeepCandidates`), **one per franchise** (`seriesKey`: sequel words / ordinals / numerals stripped, first 3 words, colon-aware for *Re:Zero*), none from franchises already on your list, nothing listed / already picked / hidden, your formats only.
- UI: "Keep digging" section at the end of For you (count, hidden-gem total, poster tiles with **Hidden gem** / status badge, match bar, tags, Plan / Watch, Not interested), auto-loads ~2 screens before the end (IntersectionObserver), skeleton tiles, Load more / Try again / end-of-catalogue states. Not interested now also adds the id to `pickedIds` (so scans and digging never suggest it again); Undo removes it again.
- Verified against live AniList with the real profile: 5 scrolls → 29 / 46 / 61 / 76 / 91 matches, 0 duplicates, 0 already listed, 41 hidden gems, 14 requests; recommendations are entry points (Lord of Mysteries, Heaven Official's Blessing, Ranking of Kings, Vinland Saga, Frieren, FMA:B, Monster, Steins;Gate, Re:ZERO S1, Bleach) instead of "Season 3 / Part 2".

### 2026-10-12 — Plan / Watch buttons match

- `components/PlanWatchButtons.tsx` replaces three hand-made copies (Home For you cards, Browse results, For you page tiles) that differed in height (28 vs 32 px), padding, background, and width (Plan had an icon, Watch didn't). Now: same 32 px height (40 on touch), same padding and border box (Watch has a transparent border), + / ▶ icons, equal width — fixed 76 px side by side, or a 2-column grid filling poster tiles (`stretch`). Measured in all three places: Plan and Watch identical (76×32 ×12 on Home, ×23 on Browse; 103×32 ×12 on For you).

### 2026-10-12 — For you is a page

- `pages/ForYouPage.tsx`, route `/for-you`: header (count, "N new since your last visit", scan status, Scan now, Tune → Settings), scan progress / last-scan error, **Top pick** (best match of the latest scan: art backdrop, poster, "Because you watched X" or the matched tags, Start watching / Plan to Watch / Not interested), **Your picks** grid (filters All · New · Airing · Upcoming with counts; sort Best match · Newest found · Airing soonest; poster tiles with NEW + status badges, ★, match bar relative to the best, Plan / Watch, hover "×" Not interested), **Outside your usual** grid, **Your taste** panel (TasteProfile + how it's built + last scan's candidate count), onboarding-voice empty states.
- `lib/discover/hooks.ts`: `useVisiblePicks()` (unlisted, in your formats, + new count vs `seenAt`), `useMarkPicksSeen()` (only the page moves `seenAt` — Home just reads it, so the badge survives until you look), `useDismissPick()` (drops from picks/explore; stays in `pickedIds` so it never returns; Undo restores in place).
- Nav: **For you** in the sidebar (between Home and Browse) with an "N new" pill / dot on the rail (aria "For you, N new"), 5th phone tab with a dot, search shortcut ("for you", "picks", "recommendations"). Home strip: max 12, "See all N" → the page, taste dropdown moved to the page.
- Verified headless: badge "For you, 12 new" → page → cleared; 12 picks (formats filter), filters 12/12/2/10, Not interested → 11 + toast → Undo → back in place; phone tab bar + dot, no overflow.

### 2026-10-12 — in-app player: ani-cli 5.1 streams (video-only variants → master + audio track)

- **Symptom:** in-app player stopped working (Overgeared ep 2); mpv "worked".
- **Cause:** ani-cli 5.1 (installed 2026-10-12 06:50) switched source to hianime.at (ZokoAnime embed; referrer `https://zokoanime.video/`). It hands players one quality's playlist (`…/1080/index.m3u8`) whose `.ts.jpg` segments (other host) are **video only** — audio is separate renditions (Japanese `aud/a0`, English `aud/a1`) declared only in `…/master.m3u8`. Chromium played it silently (0 audio bytes decoded); WebKitGTK's MSE didn't cope; mpv was almost certainly silent too. Proxy + headers were fine (verified with the real Rust proxy).
- **Fix:** `stream_proxy::master_with_audio()` — for `…/<digits>/<file>.m3u8`, fetch the sibling `master.m3u8` (with referrer); if it declares an `#EXT-X-MEDIA TYPE=AUDIO … URI=` group used by its variants, `player_resolve` returns the master. `EmbeddedPlayer` (hls.js): on MANIFEST_PARSED lock the level nearest the chosen quality (Best = highest); on AUDIO_TRACKS_UPDATED pick English for dub / Japanese for sub (`preferDub`), and report a found dub track (`onDubTrack` → MediaPage marks the stream as dub, drops the "no dub found" note). mpv gets `--alang=ja,jpn` / `en,eng`.
- Tests: unit (only quality-variant paths considered), live `master_live` + `master_audio_through_proxy` (`#[ignore]`, env-driven: master found; audio rendition URI rewritten through the proxy; audio segment served). End-to-end in Chromium with the real stream: sub → 1080p, `a0`, 342 KB audio decoded in 14 s; dub → `a1` (English). 32 Rust tests pass.

### 2026-10-12 — images and links aren't drag sources

- `index.css`: `img, a { -webkit-user-drag: none; user-drag: none }`; `<Img>` and the Toki logo `<img>`s also set `draggable={false}` (Firefox ignores the CSS). Verified: mouse-dragging a poster, a sidebar cover and a card link fires no `dragstart`.

### 2026-10-12 — show page overhaul

- `pages/MediaPage.tsx` re-laid out (playback / list logic unchanged: resolve + fallbacks, dub→sub fallback, provider episode cap, title maps, quality/audio/auto-skip, mpv). New presentational pieces in `components/show/`:
  - `ShowHero` — banner backdrop + `extraLarge` key-art poster (phones: key art full-bleed), status + next-ep countdown, 30–48 px title + alt title, ★ · format · episodes · duration · season · studio, genres, synopsis with Read more, and the play row: **Play / Continue / Rewatch · Ep N** (disabled "isn't out yet"), Plan to Watch when unlisted, PlaybackMenu, Open in mpv / Stop mpv.
  - Watching = **theatre**: player pinned above the page at `min(full width, 66svh × 16/9)`, then a Now playing bar (Mark ep N watched / Next · Ep N+1 / Close player).
  - `EpisodeGrid` — click-to-play tiles: Up next / Playing / Watched ✓ / announced air date (`airingSchedule`) / Not out yet; 100-episode range tabs + "Go to ep" for long shows.
  - `ListCard` — status picker with icons, progress stepper + bar, score in the viewer's **AniList score format** (`Viewer.mediaListOptions.scoreFormat`: 10-segment bar, 5 stars, 3 smileys, or 0–100 / 0–10.0 field), notes saved on blur, Remove with Undo toast (no `confirm()`).
  - `ShowExtras` — Characters & voice cast, Related (anime only, prequel/sequel first, no music videos), "If you like this" (AniList recommendations, with your list status), Details card (aired range, source, popularity, favourites, non-spoiler tags → Browse), Streaming source card (ani-cli query + result #).
- `MEDIA_DETAIL_FIELDS` gained extraLarge, popularity, favourites, tags, airingSchedule, relations, recommendations, characters (one request; One Piece returns 65 relations, capped in UI). Query cache buster → 5.
- Verified headless (desktop + phone, remote mode, real player with test HLS): Overgeared (airing, dates on future tiles), Frieren (unlisted → Add to your list, related + recommendations), One Piece (12 ranges, jump to 1105), watch mode theatre + Now playing bar.

### 2026-10-12 — player: fullscreen fills the window, no scrollbar over the video

- **Cause:** "fullscreen" was a `position: fixed; inset: 0` overlay, but AppShell's `<main>` is a size container (`@container`), which is the containing block for fixed descendants — the overlay only covered the content panel (measured 1190×942 at 241,49 in a 1440×1000 window), and it sat inside the watch column's scroller, whose (GTK overlay) scrollbar painted over it.
- **Fix:** `EmbeddedPlayer` promotes its root to the browser **top layer** via the Popover API while fullscreen (`popover="manual"` + `showPopover()`, removed on exit; UA popover box overridden). The node doesn't move, so the `<video>` keeps playing; the Tauri window still goes OS-fullscreen as before. WebKitGTK here is 2.52 (Popover API supported).
- **MediaPage:** from @4xl the stage is pinned and only the content below it scrolls, so the column's scrollbar never overlaps the video inline either.
- Verified headless with the real player (remote mode, test HLS stream): fullscreen box 0,0 1440×1000 in the top layer, the right-edge pixel belongs to the player; exit → back inline with the same `<video>` element; stage no longer inside a scroller. Not yet verified inside the Tauri webview itself.

### 2026-10-12 — Home: full-height trending hero (replaces the carousel + Up next spotlight)

- `components/HotHero.tsx` opens Home: full visible height (`100svh − toolbar`, cap 920 px; phone `100svh − toolbar − tab bar − insets`). One trending-airing show at a time, crossfading (all backdrops mounted). Art: AniList banners are ~1900×400, too soft for a tall hero → wide panels show the banner as a dimmed backdrop + crisp `coverImage.extraLarge` key art as a poster; phones show the portrait key art full-bleed. Details: #rank · Trending now · next-ep countdown, 34–56 px title, ★ · season · format · episodes · studio, genres, synopsis, Continue/Open + status or Start watching / Plan to Watch (toast + Undo) + Details. Picker: key-art thumbnails + arrows (mouse), dots + horizontal swipe (touch), ←/→. No autoplay. `extraLarge` added to `CoverImage` + hot-airing query; query cache buster → 4.
- User's choice: hero on top, **Up next becomes Continue watching** — greeting + one shelf of every in-progress show (`ContinueCard`, "✓ Ep N"), or "Start something from your list" from Plan to watch. Removed: Spotlight, queue panel, Also watching, `HotNow` carousel. Install / setup / offline notices moved under the hero so it always opens at full height. Home skeleton reshaped.
- Verified: desktop hero 920 px tall, thumbnails / arrows / ← keys; phone hero exactly between toolbar and tab bar, swipe → 2/8 without opening the show, no overflow, no small targets.

### 2026-10-12 — Home "Hot right now" carousel

- `components/HotNow.tsx`, on Home after Also watching. `fetchHotAiring` / `useHotAiring` (api.ts, hooks.ts): RELEASING, `TRENDING_DESC` then popularity, no adult / Ecchi / Hentai, with description + main studio; stale after 30 min, persisted (`hot-airing` in query-cache). Filtered by format prefs, top 10.
- Slides: banner art → gradient → text (cover blurred if no banner), cover poster from @3xl, #rank + "Trending", next-episode countdown, ★ score · season · format · studio, genres, synopsis; on your list → "Continue · Ep N" / "Open" + status; otherwise Start watching / Plan to Watch (toast + Undo) + Details. `animeTarget` → right-click / long-press menu.
- Carousel: native scroll-snap track with the next slide peeking (88% / 80% / 70% widths), counter + arrows (hidden on touch), dots (tabs), ←/→ keys; inactive slides dimmed. No autoplay (design.md §29).
- Verified headless: 10 live slides; next ×2 → 3/10, ← → 2/10, dot → 6/10; Start watching → toast; phone swipe → 2/10 without opening the show, no overflow.

### 2026-10-12 — phone pass (mobile-native-ui skill, megascan/claude-config)

Audited as a paired phone sees it (server mode emulated: `__TOKI_REMOTE__`, mocked `/api/session` + `/api/invoke`, iPhone 13 viewport, touch), every screen measured for clipped/overflowing content, tap targets < 32 px and text < 11 px, then reviewed by eye.

- **Global touch CSS** (`index.css`, `main.tsx`): no tap highlight; `touch-action: manipulation` on controls; pressed state (`opacity .72`) under `(hover: none)`; iOS `:active` hook; inputs/selects/textareas 16 px on coarse pointers (iOS zoom); `.toki-hit` / `.toki-hit-lg` invisible hit-slop.
- **Touch sizes** (`pointer-coarse:` only — desktop unchanged): ✓ Ep button 36 px + slop, View/See all, For you actions, pick Plan/Watch, Browse chips + filter chips + result actions, Library tabs / filter / sort / view toggle / sync, toolbar back, search field 44 px + clear, toasts, banners, settings switches (slop), show page status pills / stepper / buttons / episode play; shelf arrows hidden on touch (swipe).
- **Layout fixes**: Home stats + Recently no longer clipped (grid `minmax(0,1fr)`, stats wrap); This week → day agenda below @3xl; section headings wrap their actions; Library controls wrap (filter full row, sort + view below); Browse tiles 2-up on phones; **show page is one scroll on narrow panels** (was two nested scrollers); badges/labels 11 px on touch.
- **Flows**: phone search is a full-screen overlay between toolbar and tab bar; long-press sheet has a sticky Cancel; Browse no longer autofocuses (keyboard) on touch; "Tap to select · ▶ to play" wording on touch.
- Results: overflow 0 on every screen (Home's one hit is the deliberately scaled blurred spotlight art); small targets Home 139 → 15, Library 48 → 12, show page 21 → 2, Browse 90 → 23 (remaining are title links with invisible slop the metric can't see); tiny text Home 170 → 4. Desktop re-checked unchanged.

Review checklist (skill):
- [x] Interactive elements sized/placed per thumb zone — 44–48 px targets via size or slop (touch-targets.md); bottom tab bar 4 tabs, 56 px (mobile-navigation.md: 3–5, 48 px min).
- [x] Safe areas — `viewport-fit=cover`, tab bar/toolbar/toasts/sheet/search overlay padded with `env(safe-area-inset-*)`; no `100vh` (viewport-safe-areas.md).
- [x] Gestures — long-press 500 ms (gestures-native-feel.md default) with visible alternatives (show page status/remove) and explicit Cancel (mobile-navigation.md); no edge-swipe widgets; shelves keep native horizontal scroll.
- [x] Loading / offline / error — skeletons, OfflineNotice + retry, error toasts with rollback (performance-loading.md).
- [x] Anti-patterns — no hover-only actions (hover cards are supplementary), no zoom lock, inputs ≥ 16 px (site-to-mobile.md).
- [x] Numbers cited from references above.

### 2026-10-12 — search understands categories, seasons, formats + app pages

- `lib/search-suggest.ts` (pure): `suggestFilters(query, catalogue)` → Browse filters. Categories = 19 genres + every non-adult AniList tag (curated tile labels, aliases like "time travel" → Time Manipulation, "magical girl" → Mahou Shoujo, "cooking" → Food, "healing" → Iyashikei), with Toki's blurbs or AniList's tag text. `parseFacets` pulls out seasons ("fall 2024", bare "winter" = nearest one, "this/next season"), years, decades ("90s"), formats ("movies", "ova", "shorts"), status ("airing", "upcoming"); facets + a category combine ("isekai 2024", "romance movies", "mecha 80s"). Title-like queries ("frieren", "attack on titan") produce nothing. `strong` = exact category or facet/combination → shown above title matches.
- `lib/search-pages.ts`: Home, Browse, Library + every status tab ("ptw", "on hold"), Settings sections ("dub", "titles", "mpv", "cache", "phone", "discord"), Switch profile, Run setup again — ranked exact > prefix > word-prefix, top 3.
- QuickSearch sections: Categories & filters (two-line rows: icon per kind, highlighted name, description, type chip) · On your list · Go to · From AniList · See all. Picking a filter/page remembers the query in Recent.
- Verified headless: suggestion engine over 29 queries against the live catalogue; in-app "isekai" (category first), "romance movies" (combo), "fall 2024", "ptw" → /library?status=PLANNING, "cache" → Storage, "mushoku" (titles unchanged), Enter on "action fall 2025" → Browse with Action + Fall 2025 applied.

### 2026-10-12 — search bar restyle (command-palette)

- `QuickSearch.tsx` restyled: solid `bg-surface` h-9 bar with keycaps (Ctrl K / ⌘ K); widens 26 → 36 rem on focus (toolbar column now `minmax(0,36rem)`); when open, the results panel attaches flush under the field at the same width (one surface; no pink focus ring). Empty field shows **Recent** + **Jump to** (Trending now, this season, What you're watching) — all keyboard-navigable. Results: matched text highlighted in the accent, 40×56 covers, status/progress chips, ↵ hint on the active row (hidden on touch), key-hint footer. Phone keeps the full-width panel.
- Note: "Magic of ??" titles are AniList's own English synonym for *Sousou no Frieren: ●● no Mahou*, not a Toki bug.

### 2026-10-12 — "+1" buttons → "✓ Ep N"

- `components/MarkWatched.tsx`: `MarkWatchedButton` says which episode it marks ("✓ Ep 4"; aria "Mark episode 4 of <title> watched"), flashes "✓ Watched" on success (~1.1 s), owns its saving state (one click no longer disables every button on the page), and stops the click from opening the card. `useMarkWatched()` = +1 with a toast ("Marked episode 4 of X watched." / "Finished X. Nice!") and Undo. `canMarkNext(entry)` = watching/rewatching and not on the last episode.
- Used by PosterCard (`quickMark` prop replaces `onBump`/`busy`), Library list rows (fixed 72 px so columns align; progress column 220 px), Home Also watching; the spotlight's "Mark ep N watched" uses `useMarkWatched` (toast + Undo, Check icon). The `onBump`/`busy` plumbing through Library and Home is gone.

### 2026-10-12 — Browse category hover panels

- Every genre / theme tile on Browse gets a hover panel (same timing as anime hover cards — `useHoverAnchor` + `placeBeside` now exported from `AnimeHoverCard.tsx`): art header with Genre/Theme + name, a hand-written description (`lib/anilist/categories.ts`, all 17 genres + 30 themes; AniList tag description as fallback), a personal line (genres: "64 on your list", plus "you rate it 7.8 on average" once ≥ 3 scores; themes: "#3 in your taste profile" from the For you profile), the 4 most popular shows (covers + titles), "Click to browse …". Descriptions also go into each tile's accessible name (sr-only).
- `fetchCategoryArt` keeps each tile's top 4 shows (`CategoryArt.top`) and now runs in batches of 16: with titles, one 47-tile query hit AniList's complexity cap (658 > 500) and failed outright. Query cache buster → 3.

### 2026-10-12 — anime context menu (right-click / press-and-hold) + toasts

- `components/AnimeMenu.tsx`: one `<AnimeMenuHost>` in the shell; cards opt in with `{...animeTarget(media)}` (a `data-anime-id` attribute + a media registry), so no per-card handlers and no clash with hover cards. Opens on right-click, a 500 ms touch hold (cancelled past 10 px; the lift's click is swallowed; Android's own contextmenu de-duplicated), and Menu / Shift+F10 on a focused card. Text fields keep the native menu.
- Listed shows: Progress −/+ (+ uses `useBumpProgress`, completes on the last ep), Move to any status (current ticked; Completed fills progress), Open details, Open on AniList, Copy title, Remove from list. Unlisted: Start watching / Plan to Watch / Completed + the same links. Reads the live list entry. Mouse/keyboard: floating menu clamped to the viewport, roving focus (↑/↓/Home/End), Esc/Tab close and refocus. Touch or phone: bottom sheet with 44 px rows and a backdrop.
- Tagged: PosterCard, Library list rows, Home spotlight / queue rows / Also watching / airing / recent / trending wall, sidebar Watching, For you + Outside your usual cards, Browse results.
- **Toasts** (`lib/toast.ts`, `components/Toaster.tsx`): bottom-centre (above the phone tab bar), max 3, 3.5 s / 6 s with an action. Move, add and remove all offer **Undo** (remove restores status, progress, score, notes).
- CSS: `[data-anime-id]` gets `-webkit-touch-callout: none`, and no text selection on coarse pointers.
- Verified headless against mocked AniList mutations: right-click → +/− → Completed → Undo → Remove → Undo (restored progress 8) → keyboard Shift+F10/↓/Esc → unlisted Browse result → Plan to Watch; phone 390px real touch hold → sheet without navigating, quick tap still opens the show.

### 2026-10-12 — side nav + top bar (real search)

- **Top bar search** (`components/QuickSearch.tsx`): the fake link-styled field is now a combobox. Your list answers instantly ("On your list", up to 4, with status / "Ep x / y"); AniList results follow (debounced 250 ms, `["anilist","quick-search",q]`, 6 shown, listed ones get a status chip); last row "See all results for “q”" → `/search?q=`. ↑/↓ (wraps), Enter, Esc (clears, then closes); `/` and Ctrl/⌘+K focus it from anywhere (moved out of AppShell). Empty field → recent searches (`toki:recent-searches`, 6, Clear). ARIA combobox/listbox/activedescendant. Phone: panel spans the width under the toolbar, no key hints.
- **Sidebar**: nav is Home / **Browse** (/search — page and phone tab renamed to match) / Library. Watching list: count + "See all", started shows first (new episodes on top), rows read "Ep 3 / 12" or "Not started", "+N more in your library".
- Verified headless with the real list: Ctrl+K → "mushoku" → own Season 3 first, AniList seasons after; ↓↓ Enter opens the show; recent remembered; "See all" → /search?q=dandadan; collapsed rail; phone 390px.

### 2026-10-12 — Library redesign

- `pages/LibraryPage.tsx` rewritten. Header: "92 anime · 341 episodes · 6 days watched" + "Synced 2m ago" / sync button; `OfflineNotice` when on the cached copy. **Sticky toolbar**: status tabs with counts, filter (titles + synonyms, Esc clears), sort (recently updated, title, your score, AniList score, progress, newest, airing soonest), **Grid / List** toggle — sort and view remembered per device (`toki:library:sort`, `toki:library:view`).
- **All** = overview: one `Shelf` per status with "See all" (a filter switches it to full grids). **Watching / Rewatching** tab splits into *New episodes* (with total waiting), *Caught up*, *Not started*.
- **List view**: cover, title + new badge, status (All only), format · season · genres, progress bar + next airing + +1, your score, AniList score, updated; sortable column headers; AniList/Updated columns drop on narrow panels.
- `PosterCard` gained `hideStatus`; +1 now sits beside the episode count. Status-specific empty states in the onboarding voice; a no-match filter offers "Search AniList" with the query. `formatTimeAgo` now says "4mo ago" / "2y ago" past 60 days.

### 2026-10-12 — image + data caching

- **Artwork disk cache** (`src-tauri/src/image_cache.rs`): `tokiimg://localhost/<encoded URL>` async protocol. Downloads each AniList image once (https, `*.anilist.co` / `*.anili.st` only), stores it under the app cache dir `images/<sha256[..2]>/<sha256>` (write-then-rename), serves from disk afterwards. LRU by mtime (re-stamped at most daily), pruned to 80% of 512 MB at startup. Commands `image_cache_stats`, `image_cache_clear`. Tests: host allowlist, sniffing, pruning, plus an `#[ignore]` live-CDN test (download once → disk hit → 403 for other hosts).
- **`<Img>`** (`components/Img.tsx`, `lib/images.ts`): every remote image (Cover, banners, avatars, category art, mosaic) goes through `convertFileSrc(url, "tokiimg")` on desktop; falls back to the direct URL on error; fades in only the first time an image is shown per session (revisits no longer look like reloads). `markLoaded` removed. Browser/server mode loads directly.
- **Data persistence** (`lib/query-cache.ts`): `PersistQueryClientProvider` saves `["anilist", media | browse | trending-covers | category-art | catalogue]` (success only) to `toki-query-cache.json` (plugin-store; localStorage in the browser), max age 7 days, buster "1"; those kinds get longer `gcTime` so they stay persisted. List entries (per person) are never saved; the list keeps its own cache.
- Settings → About → **Storage**: artwork size / count / cap and saved data size, each with Clear.
- **Fix (buster 2):** `fetchCategoryArt` returned a `Map`; persisted as JSON it came back as `{}` and Browse crashed (`art.data?.get is not a function`). Now a plain `Record`; persisted query data must stay plain JSON.
- Verified: real desktop app filled `~/.cache/com.toki.app/images` with valid JPEG/PNG files, no temp leftovers; headless: a show page opened once renders fully after reload with AniList blocked; 31 Rust tests + vite build pass.
- Not yet: phones in server mode still load artwork straight from AniList (their browser cache applies).

### 2026-10-12 — titles + formats always follow prefs

- **English fallback:** new seasons/upcoming shows often have `title.english = null` (9 of 15 For you picks), so English mode showed romaji. `mediaDisplayTitle` now tries `englishSynonym()` (api.ts) first: picks the AniList synonym that reads as English (non-romaji words via a Hepburn mora check, common English words; rejects CJK, pinyin-only, French/Spanish/German). `synonyms` added to `MEDIA_FIELDS`, trending covers and discovery candidate queries.
- **Old picks:** `useBackfillPickTitles` (discover/hooks.ts) refreshes title/synonyms/format of stored picks once per profile per session.
- **Formats:** For you / Outside your usual re-check `formatAllowed` at render (picks from scans run before a prefs change showed a MOVIE and a TV_SHORT for a TV+OVA profile).
- Trending covers send the token when signed in, so `userPreferred` follows the AniList setting.
- Audit (headless, real cached list + feed, English prefs): Home, Library ×6, Search ×3, Media ×3, Settings ×2, Profiles — no Japanese script, no romaji where an English title exists. Only intentional romaji: the secondary "original title" line on the show page, and the player's "matched …" source note.

### 2026-10-12 — Home redesign (onboarding's language, one focal point)

- `pages/HomePage.tsx` rewritten. Order: **Spotlight** (full-bleed art, greeting built in, Up next details + **Your queue** panel of the next 5 shows; picking one swaps it into the spotlight, +1 pins it; with nothing in progress it spotlights Plan to watch with "Start watching") → **Also watching** shelf (queue overflow) → **This week** 7-day airing calendar → **Your watching** (episodes dominant, watch time / completed / mean score, **next milestone** bar, "You mostly watch" genre links) beside **Recently** → For you → Outside your usual → Plan to watch.
- Empty list: onboarding-style "Your list is empty — let's fix that." with three ways in (trending, this season, search) and a clickable trending cover wall. Skeleton matches the new layout.
- `derive.ts`: `weekSchedule`, `nextMilestone`, `topGenres`. `Shelf.tsx`: shared `SectionHeading` (17px title + subtitle), used by For you / Outside your usual too.
- Verified in headless Chromium against the dev server with a mocked profile and a list built from real AniList media: 1440px, 900px (queue becomes a strip under the spotlight), empty list, queue swap.

### 2026-10-12 — server mode (phones and tablets on the LAN)

- Settings → Devices turns on a LAN server (`src-tauri/src/server.rs`, tiny_http, default port 7330, `0.0.0.0`). It is off by default, and the setting persists in `server.json` in the app config dir.
- One port serves:
  - the built UI, with `window.__TOKI_REMOTE__` injected into index.html;
  - `/api/*`, an allowlisted bridge: `player_probe/resolve/play_embedded/stop/session_active`, plus `maps_get/set` for shared title maps;
  - `/p/*`, the current stream via `stream_proxy::lan_reply`. Playlist URIs are rewritten to the LAN host, so the loopback proxy port never has to be exposed.
- Pairing is per profile. The QR code or link carries a 128-bit key (`/?key=…`), and the device acts as that profile: `/api/session` returns the profile's AniList token, read from the keyring at request time, plus that profile's prefs and setup state. "Unlink" revokes the key. Keys are compared in constant time, and `server.json` is mode 0600.
- Or sign in instead of scanning. An unpaired device gets "Who's watching?" from `/api/profiles`: names, avatars and a local flag only. The desktop window publishes that list with `server_set_profiles`, in memory only. Picking an AniList profile runs AniList sign-in on the device. That uses a second client, `VITE_ANILIST_PIN_CLIENT_ID`, whose Redirect URL is `https://anilist.co/api/v2/oauth/pin`, because phones can't open `toki://`. The person pastes the code into Toki, and `/api/claim` asks AniList whose token it is. If it's the same user id, the device gets the profile's pairing key. Local profiles can't be claimed. Without the pin client, the picker tells people to use the QR code.
- Phone side (`lib/remote.ts`, `RemoteGate`):
  - The browser's profile registry is replaced by the paired profile, and the token is held in memory only.
  - Hidden on the phone: Player and Devices tabs, profile PIN, add profile, mpv.
  - Below 640px a bottom tab bar replaces the sidebar, with safe-area insets. On iPhone, fullscreen uses the native player.
- Install: static PWA meta in index.html and icons in `public/icons`. A dynamic `/manifest.webmanifest` puts the key in `start_url`, so the home-screen copy opens already paired (iOS gives it separate storage). `InstallHint` on Home gives iOS and Android "Add to Home Screen" steps. Browsers won't fire an install prompt over plain-HTTP LAN.
- Limits:
  - There is one stream at a time: starting playback on the phone stops the desktop's in-app stream.
  - Dev builds serve `dist/`, so run `npm run build` first.
  - The firewall must allow the port.
- Verified: `cargo test` (an HTTP test covers pairing, the allowlist, the manifest and a stream through `/p`), `tsc`, `vite build`, and a screenshot of the pairing screen at 390×844. Not yet tried on a real phone.

### 2026-10-12 — on-device taste model (EmbeddingGemma 2)

- Optional local embeddings for For you: Google's open **EmbeddingGemma 2** (Apache 2.0), text-only, q8 ONNX. This is not the Gemini Embedding API: nothing leaves the machine and no key is needed.
- `src-tauri/src/embedder.rs`:
  - Downloads pinned, SHA-256-checked files into app data (~352 MB): the HF revision `daa72c5`, plus Microsoft's ONNX Runtime 1.28.3 for linux x64/arm64, macOS arm64 and win x64.
  - ORT is loaded dynamically (`ort` `load-dynamic`). pyke's build-time binary CDN returns 403, and loading at runtime keeps the bundle small.
  - Vectors are cached by text hash in `models/<model>.vectors` (10k cap). Commands: `embedder_status/install/cancel/remove/embed`.
- `lib/discover/embedder.ts` holds the bindings, a single-flight download store and the document builder: `title: … | text: Genres. Setting/Cast/Themes (tags grouped by AniList category). synopsis`.
- `lib/discover/similarity.ts`:
  - Similarity is weight × cosine to the 5 nearest shows on your list, weighted like the tag profile. The nearest one becomes "Because you watched X".
  - The final ranking is 65% tag-score percentile + 35% similarity percentile, and a tag match is still required.
  - `engine.ts` is untouched (keeps animewatch parity). Scans fall back to tags-only when the model is absent or fails.
- **Measured** on 300 popular shows against AniList community recommendations (sequels and relations excluded):

  | Ranking | recall@10 | MRR |
  |---|---|---|
  | Tag overlap only | 0.39 | 0.53 |
  | Embeddings only, best document format | 0.31 | 0.46 |
  | Tags + ~35% embeddings | 0.41 | 0.59 |

  Grouped tags in the document beat a flat tag list, which beat synopsis-only (0.29 / 0.26 / 0.22 alone). Embeddings re-rank tag matches; they don't replace them.
- Speed is about 7 docs/s on CPU at 192 tokens, so the first scan embeds the whole list (about a minute). For you shows a "Reading synopses n/m" bar, and later scans only embed new shows.
- UI:
  - Setup step `taste-model` (first-run plus catch-up for existing users) with a download progress bar that keeps running in the background.
  - Settings → Discovery row for download / remove.
- Discovery queries now also fetch `description`, `title` (taste list) and tag `category`. Picks store `because` but no synopsis.
- Not yet verified in the running app. A user-level hold-out test (does a hidden favourite rank higher?) is still to do.
- Next idea: a "What hooked you?" wizard. Chips from a show's own tags go to tag-weight boosts, free text to aspect vectors, Animation/Music to studio/staff affinity. Ask about ~8 high-signal shows, then one tap on completion.

### 2026-10-12 — profiles ("Who's watching?")

- A profile is an AniList account. The registry lives in `lib/profiles.ts` (localStorage: id, name, avatar, `signedOut`). The active id is published module-wide so prefs and setup can read it synchronously.
- Per profile:
  - Token: keyring key `anilist_access_token:<id>`. The Rust allowlist now accepts `base` or `base:<digits>`, and is unit-tested.
  - Prefs and setup state: `scopedKey()`.
  - Discovery state and Discord webhook: `store.ts` takes an explicit profile id, so a scan started by one person lands in their feed even if someone switches profile mid-scan.
  - List cache was already keyed by user.
- Shared by the device: player path, title maps, volume, sidebar.
- Launch: one profile goes straight in. Two or more open `/profiles` ("Who's watching?") every launch. The sidebar's switch button and Settings also link there.
- Adding a profile (`/profiles/add`) reuses onboarding in an add mode: account → sign in → that person's missing setup steps → done. Prefs come after sign-in so they save to the new profile. If AniList returns someone who already has a profile, Toki explains that the browser is still logged in as them. There's a "Copy sign-in link" for a private window.
- An expired token no longer deletes anything. The profile is flagged "Sign in again" and `?reauth=<id>` re-signs it.
- Remove (Manage profiles, or Settings → Sign out) clears that profile's token, list cache, discovery and prefs. AniList is untouched.
- Migration: the old unscoped token becomes the first profile. The user id is read from the JWT `sub`, so this works offline. Unscoped prefs, setup and discovery are adopted. First-run onboarding prefs, saved before sign-in, are adopted the same way.
- Verified end to end in the browser preview with AniList mocked (15 checks): legacy migration, add, picker on relaunch, duplicate-account detection, expiry → reauth, remove. Also `tsc`, `vite build`, and `cargo test secrets`.
- Open: whether profiles should share one Discord webhook.

### 2026-10-12 — optional profile PIN

- A household lock like Netflix's, not real security: anyone with the OS account can reach the keyring and local storage. The copy in Settings says so.
- Storage: a 4-digit PIN kept as a salted PBKDF2-SHA256 hash (100k iterations, WebCrypto) on the profile entry. The digits are never stored.
- Asked when opening a locked profile from "Who's watching?" and when removing it under Manage. Changing or removing it in Settings (Profile lock) needs the current PIN.
- A single locked profile no longer auto-enters at launch; the picker shows instead.
- After 5 wrong tries there's a 30-second cooldown (kept in memory only).
- Forgot PIN: the "Forgot PIN?" link opens `/profiles/add?reauth=<id>&resetPin=1`. Signing in as that AniList account clears the PIN. Any AniList sign-in as that person bypasses the PIN anyway, by design: the AniList sign-in is the stronger proof.
- Verified end to end in the browser preview with AniList mocked (10 checks): set, mismatch, hashed at rest, prompt, wrong/right PIN, cooldown, remove-needs-PIN, single-profile launch, forgot-PIN reset, change/remove.

### 2026-10-12 — versioned setup + catch-up flow

- `lib/setup.ts` is a registry of setup steps (today `prefs`), with completion and snooze state in localStorage, as pure functions over an injectable storage. Unit-tested (9 cases), including "a new step beats a snooze" and corrupt storage.
- First-run onboarding now derives its order from the registry (`ORDER = welcome, …SETUP_STEPS, account, signin, done`). `SetupStepView` marks a step done as it completes.
- `/setup` (`SetupPage.tsx`) has three modes:
  - Catch-up: intro listing what's new, then the missing steps, then done, returning to `from`.
  - "Not now": snoozes for 7 days.
  - `?all=1`: replay from Settings.
  Shared `OnboardingLayout` with onboarding.
- Launch prompt in `AuthedLayout`. Bugs the end-to-end test caught and fixed:
  - **StrictMode:** a once-per-session flag flipped during render made the second render drop the redirect (it never fired in dev, and would have behaved differently in prod). Now a stable per-session decision, cleared by an effect on the setup page.
  - **Return path:** a mid-navigation re-render recorded `from=/setup`, so "Back to Toki" and "Not now" bounced. The layout now skips the redirect when already at `/setup`, and `from` rejects `/setup*`.
- `SetupBanner` on Home while steps are missing ("Finish setting up Toki · New: …"); Settings → Run setup again.
- Verified end to end:
  - Existing user: prompted, finishes, returns to `/library`, no re-prompt after reload.
  - Not now: snoozed, banner shown, no redirect on reload, banner opens setup.
  - Replay works.
  - New user: the step is recorded during first run.

### 2026-10-12 — watching preferences (onboarding + Settings)

- `lib/prefs.ts`: formats, audio and title language in localStorage with a sync cache (titles render everywhere, so reads must be synchronous). The signed-in UI is keyed on title language so every title re-renders; onboarding sits outside that key, so it isn't reset.
- Onboarding step 1/3, "What do you like to watch?" (`PrefsStep`); a matching Settings section (`#preferences`); a shared `WatchPrefsFields` with a live Frieren example per title language.
- Formats → discovery: candidates and standouts pass `formatAllowed` before ranking (the engine itself is unchanged; parity still identical with default prefs).
- Audio → player:
  - Rust `AniTarget` struct (query/quality/select/dub) replaces the repeated parameters; `--dub` is applied to capture, debug and episode-range probes. Test `ani_target_flags`; Rust 14/14.
  - MediaPage gets a Sub/Dub toggle beside Quality, stored per show (unset = follow Settings); a failed dub resolve falls back to sub with a note.
- Title language → `mediaDisplayTitle`: English / romaji / native / AniList userPreferred, with fallbacks. Japanese CJK fonts come first after Inter so kanji get Japanese glyph shapes.
- Onboarding mosaic: `genre_not_in: [Ecchi, Hentai]` (an Ecchi cover was showing on the first screen).
- Verified end to end:
  - Onboarding saves the picks and advances.
  - Japanese titles appear across Home, the sidebar and shelves.
  - A show page opens on Dub.
  - Switching to English in Settings re-renders live.
  - Format filter unit cases 8/8; tsc and build pass.

### 2026-10-12 — For you merged into Home + "Outside your usual"

- **Merged into Home:**
  - The `/discover` route, `DiscoverPage.tsx` and the sidebar entry are removed.
  - Home gets a **For you** shelf (`components/ForYou.tsx`): picks, an "N new" pill, Scan / Your taste (expandable tag chart) / tune link, empty and error states.
  - The sparkle ("AI") icon is replaced by a compass; Outside your usual uses a shuffle icon.
- **Outside your usual** (`lib/discover/explore.ts`), a new Toki-native ranker kept separate so the animewatch parity guarantee is untouched:
  - Pool: the scan's candidates plus top-rated standouts from up to 4 rarely-watched genres (+4 requests per scan, about 13 in total).
  - Filters: a rarely-watched genre, a relative taste ceiling, quality ≥ 70.
  - Variety: genre cap 2, franchise dedupe, Ecchi only when adult is on.
  - Each card has a reason line.
  - Tuned against live data:
    - The absolute 1.5 cut-off rejected all 48 standouts → relative ceiling.
    - Five Gintamas → franchise key.
    - A two-word key merged unrelated titles → three words.
    - Ecchi-for-being-Ecchi picks → filtered.
- **Verified:**
  - Unit checks for every explore rule and the boundaries, plus daily genre rotation.
  - Engine parity 201,556/201,556.
  - Home end-to-end on a fresh profile: auto-scan gives For you with picks identical to animewatch, and Outside your usual returns 8 (Aoashi, Uma Musume, Hibike! Euphonium, Bocchi the Rock!, Takopii, Made in Abyss, Perfect Blue, Kaiju No. 8).
  - tsc and build pass.
- Coordinated HomePage/AppShell edits with session toki-67 (it held off while I edited, then I released the files back).

### 2026-10-12 — For you: animewatch recommendation engine

- Ported the taste scout from the user's private `megascan/animewatch` repo into Toki as a local feature; its server parts (Railway, Go AniList proxy, OAuth code exchange, cron) are dropped because the desktop app calls AniList directly from the user's IP.
- `lib/discover/`:
  - `engine.ts`: verbatim scoring logic, pure.
  - `fetch.ts`: taste lists with `score(format: POINT_10_DECIMAL)` so 100-point accounts weigh the same, plus paced candidate pages.
  - `scan.ts`: the pipeline.
  - `store.ts`: plugin-store / localStorage state, webhook URL in the keyring.
  - `discord.ts`: embeds.
  - `hooks.ts`: single-flight scan state, daily auto-scan, new-pick count.
- Rust:
  - `discord.rs` `discord_post`, which only accepts https Discord `/api/webhooks/` URLs, with tests.
  - `secrets.rs` allowlist adds `discord_webhook_url`.
  - Shared `lib/secrets.ts` keyring helpers; `auth.ts` now uses them.
- UI:
  - `/discover` "For you" page: picks with matched tags and Plan/Watch, the taste profile as bars, a scan-now button with phase text.
  - "Picked for you" on Home.
  - Settings → Discovery section: daily scan, include adult, top tags, min tag rank, lookback, Discord webhook + test.
- Verified:
  - Randomised parity against the original `tags.ts`: 201,556 comparisons, identical.
  - End-to-end scan in the browser preview against live AniList candidates (252), with picks recomputed by the original code: identical profile and identical 15 picks.
  - Rust 13/13 tests pass; tsc and build pass.
- Coordination: session toki-67 redesigned AppShell/HomePage at the same time (top toolbar, inset panel, shelves) and re-added the For you nav item, badge, `useAutoScan()` and Picked for you in its layout. Re-verified afterwards: on a fresh profile, opening Home auto-scans → sidebar "For you (15 new)" → badge clears on visit; picks still identical to animewatch.
- Deviations from animewatch:
  - No title-language setting (Toki already uses AniList's userPreferred title).
  - Score normalised to a 10-point scale.
  - Picks persist in plugin-store until SQLite lands.

### 2026-10-12 — typography: Inter, bundled

- Font was Manrope loaded from Google Fonts in `index.html` — a third-party request on every launch (contradicts the no-tracking / local-first stance) and a silent fallback offline.
- Compared Manrope, Inter, Geist, Plus Jakarta Sans, and Inter + Bricolage Grotesque on the real Home screen; **picked Inter**. Bundled via `@fontsource-variable/inter` (OFL-1.1, `opsz.css`: weight + optical-size axes), imported in `main.tsx`; `--font-sans: "Inter Variable"`. Google Fonts links removed. Verified with Google font hosts blocked: Inter renders, zero font CDN requests. design.md §7 updated.
- Favicon: Vite logo → Toki mark (`public/toki.svg`).

### 2026-10-12 — main layout redesign

- **Shell** (`components/AppShell.tsx`): 240px labelled sidebar per design.md §8/§20 (logo, search button with `/` shortcut, Home, Library, live "Watching" list with "N new" badges, Settings, user row + logout); collapses to a 64px icon rail below `lg`. Old top search bar removed. `main` is a Tailwind `@container`, so pages lay out against the space they actually get.
- **Home** (`pages/HomePage.tsx`, new, route `/`): greeting + "N new episodes waiting", Up next hero (Continue · Ep N, Mark watched), stats strip (episodes dominant; watch time, completed, mean score — all derived from the AniList list), Continue watching cards with +1, Plan to watch, Airing this week (grouped by day), Recent activity (from AniList `updatedAt` — last change per entry, not a full history).
- **Library** (`pages/LibraryPage.tsx`, rewritten, route `/library?status=`): status tabs with counts, title filter, sort (updated / title / score / progress), poster grid; "All" groups by status. Home's "View all" deep-links a tab.
- **Show page**: container-query layout — stage over episodes (narrow) → stage | episodes (≥56rem) → meta | stage | episodes (≥72rem). Episode list keeps the selected episode in view (One Piece opened at ep 1 before).
- Shared: `components/anime.tsx` (ProgressBar, StatusLabel with §12 glyphs, Cover, NewBadge, PosterCard, skeletons), `components/PageHeader.tsx`, `lib/anilist/derive.ts` (stats, new-episode counts, schedule/activity grouping), `useAllEntries` + `useBumpProgress` hooks.
- Verified by headless screenshots at 900×700, 1280×800, 1680×1000 against a fixture built from real AniList titles; no console errors. Not yet seen inside `tauri dev`.

### 2026-10-12 — built-in AniList client

- Toki now ships its own AniList API client: Client ID `50558` hard-coded in `lib/anilist/auth.ts` (`ANILIST_CLIENT_ID`), redirect `toki://auth/callback`. Implicit grant → the ID is public; the secret is never used. `VITE_ANILIST_CLIENT_ID` still overrides it for forks.
- Onboarding drops the "Give Toki a key" + "Paste Client ID" steps: Welcome → Account → Sign in → You're in. "Welcome back" now keys off a `toki:onboarded` localStorage flag (was: saved Client ID). Removed stored-Client-ID plumbing (`getClientId`/`setClientId`, auth-context `clientId`/`saveClientId`) and the AniList pin-page path.
- Assumes client 50558 is registered with exactly `toki://auth/callback` — if it isn't, sign-in returns to the wrong place.

### 2026-10-12 — stepped onboarding

- Replaced the single-screen `LoginPage` (5 stacked sections) with `pages/onboarding/`: Welcome → AniList account → Register Toki (API client checklist + copy redirect) → Paste Client ID → Sign in → You're in (list count + player probe). One task per screen, progress bar + Back, keyed step remount with 200ms entrance (off under reduced motion), focus moves to each step heading.
- Returning users (Client ID saved, signed out) land straight on a "Welcome back!" sign-in screen.
- Right pane: trending AniList covers (public query, decorative, logo fallback) so artwork carries the colour.
- `LoginGate` keeps the flow mounted after sign-in so "You're in" shows; `openExternal()` helper replaces `target=_blank` links (opens the system browser in Tauri).
- Not yet built from the `features.md` onboarding spec: taste-category ticks, notification permissions/alert prefs, optional slate — those features don't exist yet; AniList is still required to enter the app.
- Verified by headless walkthrough in browser-only mode (mocked Viewer/list): all steps render, no console errors. Desktop-only states (toki:// auto-return spinner, "Didn't come back?" disclosure, player probe card) not yet seen in `tauri dev`.

### 2026-10-12 — review fixes (hardening pass)

- Project review; fixed everything it flagged:
  - All player Tauri commands now `#[tauri::command(async)]` — sync commands ran on the main thread, so a multi-attempt resolve froze the UI.
  - Stream proxy: every path carries a random 128-bit session token; token-less requests 404. Previously any local process/page could use it as an open relay while playing.
  - Removed the AniList write on Play (set CURRENT + progress ep−1); Planning/unlisted → Watching now happens on Mark watched.
  - Episode list: nested `<button>` in `<button>` split into sibling buttons.
  - Token → OS keyring (`keyring` v3, Secret Service/Keychain/Credential Manager) with plaintext fallback + one-time migration.
  - Wired dead settings: Settings → ani-cli path override (probe + resolve use it); per-title "Skip OP/ED (mpv)" toggle passes `--skip` and forwards captured ani-skip flags (`--chapters-file`/`--script-opts`/`--script`, allowlisted) to mpv.
  - Crate renamed `code` → `toki` (`toki_lib`); template author removed; `code/README.md` replaced; deprecated `lib/player/probe.ts` shim removed.
- Verified: `cargo test` 12/12 (incl. live keyring round-trip, opt-in `--ignored`), `npm run build` green. Not yet click-tested in `tauri dev` / against a live ani-cli (none installed on the review machine).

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
