# Feature expectations

What Toki is meant to do. Product explanation, not a how-to.
Update this when scope changes. Pair with `stack.md` (tech) and `progress.md` (status).

## Product shape

Toki is a **FOSS desktop client** for watching and tracking anime.

- **AniList** is the cloud source of truth for lists, progress, scores, and status.
- **Local JSON stores & artwork cache** (`tauri-plugin-store`: `toki-lists.json` for AniList list snapshots and `toki-query-cache.json` for public AniList queries, both falling back to `localStorage` outside Tauri; `toki-local.json` for local-only profiles; plus a 512 MB LRU `tokiimg://` disk cache for AniList artwork) keep the UI fast and support offline reads of already-synced data. Local SQLite is planned for future Toki-owned session history and Pace plans.
- **Player** uses **ani-cli** (optional Player module) to resolve streams and plays them **in-app** with `hls.js` through a token-gated loopback HLS proxy (`127.0.0.1`) with direct AniSkip support, or optionally launches external `mpv`. It is not the tracker.
- **Self-hostable / LAN companion** means: you own the binary and data with no Toki cloud required, plus an opt-in LAN HTTP server (default port `7330`) so phones and tablets on the same network can use Toki as a mobile PWA. It does **not** mean a Jellyfin-style media library server.

Preferred architecture label: **local-first desktop + AniList sync + separable player**.

## Build priority

1. **AniList tracker (the meat)** — OAuth, load lists, search, add/remove entries, change status/score/progress/notes. Every edit **writes to AniList immediately** (optimistic UI → confirm/rollback). Local JSON caches (`toki-lists.json`, `toki-query-cache.json`) are cache, not a second list.
2. **Shell UI** — design.md layouts on top of that live data (library, show page, currently watching).
3. **Player (in-app `hls.js` + ani-cli)** — resolve streams via `ani-cli`, play in-app through the loopback HLS proxy (or external `mpv`), quality + direct AniSkip + progress bump after watch. See `player-ani-cli.md`.
4. **Discovery / Pace / notifications / onboarding polish** — after the tracker loop feels solid.
5. **Watch together** — **low priority**. Spec stays in this doc for later; do not block tracker, player, or Discovery on it.

## Core loop (must earn a place in v1)

1. Sign in with AniList (desktop OAuth; prefer implicit grant + custom URI scheme; token in OS keyring).
2. Load and browse your lists (watching, planning, completed, …) with the design language in `/design.md`.
3. Search / open a title; **add to list**, change status, score, progress, notes. Every mutation hits AniList promptly (optimistic UI, then confirm).
4. Play an episode through the Player path (`ani-cli` stream resolve): quality choice, then in-app `hls.js` playback via the loopback HLS proxy with direct AniSkip (or optional external `mpv` / configured player).
5. On episode complete (or explicit mark), bump AniList progress and append local watch history.

## Feature inventory

### Tracker (AniList)

| Feature | Intent |
|---------|--------|
| Login / logout | AniList account is identity |
| Profiles (**shipped**) | Netflix-style "Who's watching?": several AniList accounts on one install. Each profile has its own token (keyring), prefs, setup, discovery and list cache. Player setup is shared. Picker on launch when there are 2+ profiles |
| Import lists | Watching, planning, completed, dropped, paused, repeating |
| Local profiles (**shipped**) | No account, no sync: the list lives only on this computer (`lib/local-list.ts`, plugin-store `toki-local.json`), hooks branch on `isLocal` so every page works. Negative profile ids. Show snapshots refresh anonymously from AniList's public catalogue (no token). Can't be paired to a phone. "Move to AniList" uploads it to an account later |
| Export / import (**shipped**) | Any profile: Toki backup (.json, full fidelity + prefs) and MyAnimeList XML (AniList, MAL, Kitsu… import it; shows without a MAL id are left out and counted). Imports read both (and MAL's .xml.gz): merged locally for local profiles, uploaded via `SaveMediaListEntry` for AniList ones |
| Instant writeback | Bookmark, status, progress, score, notes → `SaveMediaListEntry`; remove → `DeleteMediaListEntry` |
| Search / discovery | Against AniList, not a local catalog empire |
| Optimistic UI | Feel instant; coalesce rapid +1 spam; budget for ~90 req/min (often ~30 when degraded); last-write-wins |
| Auth lifetime | Implicit JWT ~1 year, no refresh token; re-login on expiry. Token is (almost) full-account scope — no granular scopes, revoke is site-wide. Store in OS keyring |
| Local caches & artwork (**shipped**) | `tauri-plugin-store` JSON files: `toki-lists.json` (`lib/anilist/list-cache.ts`) caches per-profile AniList list snapshots and `toki-query-cache.json` (`lib/query-cache.ts`) caches public AniList queries (both fall back to `localStorage` outside Tauri). AniList artwork (covers, banners, avatars) is cached on disk via the `tokiimg://` protocol (`src-tauri/src/image_cache.rs`) with a 512 MB LRU budget |
| Offline | Read cached lists, public query data, and `tokiimg://` artwork; queue writes for later if we add that; no fake second SoT |

### Player (in-app `hls.js` + ani-cli)

| Feature | Intent |
|---------|--------|
| In-app playback (**shipped**) | `hls.js` player (`components/EmbeddedPlayer.tsx`) fed by a token-gated `127.0.0.1` loopback HLS proxy (`src-tauri/src/stream_proxy.rs`) that injects CDN `Referer` / `User-Agent` headers and never persists stream URLs. External `mpv` launch remains available as an option |
| Quality dropdown | Drive `-q` / `ANI_CLI_QUALITY` (`best\|worst\|360\|480\|720\|1080`) |
| Play / continue | Resolve streams via `ani-cli` non-interactive args (`-e`, `-S`, custom/`debug` player) where possible; avoid fzf inside the GUI |
| Direct AniSkip (**shipped**) | Fetches OP/ED/recap skip times directly from `https://api.aniskip.com/v2/skip-times` by MAL id (`lib/player/aniskip.ts`, using AniList `idMal`) with manual skip buttons and automatic segment skipping in `EmbeddedPlayer`. External `mpv` launches can still use `--skip` / `ANI_CLI_SKIP_INTRO` → `ani-skip` |
| Download | Optional path via ani-cli `-d` (yt-dlp/ffmpeg) |
| Watch together (low prio) | Spec only for later; Syncplay-style shared pause/seek — see Watch together below. **Not** on the critical path |
| Syncplay fallback | Can still shell to ani-cli Syncplay (`-s`) when Toki session isn’t used |
| Chromecast | Only if `catt` is available; not a v1 promise |

Hard facts from ani-cli today: GPL-3 shell script, provider scrapers churn, no AniList sync, no JSON IPC, heavy host deps (mpv, curl often with impersonation, often yt-dlp, **fzf required even for non-interactive runs**). Windows is ani-cli Tier-2: the player there is documented best-effort (see `stack.md`); the tracker is unaffected. Toki owns tracking and in-app playback; ani-cli is the stream resolver (and optional external launcher).

Integration contract (argv, mapping, lifecycle, failures): [`player-ani-cli.md`](./player-ani-cli.md).


#### Watch together (P2P) — low priority

Deferred co-watch sessions — Syncplay *feel* (shared pause/seek/play), not a hosted movie server.

- **Host** creates a room for a title/episode; **friends join** with a friendly invite code (see below).
- Playback control is shared: anyone pausing/seeking pauses/seeks for the room (host can optionally lock controls later).
- **Peer-to-peer** for session signaling + sync. Prefer LAN discovery on the same network; otherwise peers dial the host over WAN.
- Each peer resolves/plays their **own** stream (ani-cli/mpv locally). Toki syncs **timeline/control state only** — not media bytes. No Toki stream CDN.

**Port & auto-forward (host)**

- Listen port is **user-configurable**. Ship a **unique default** in a high ephemeral range (not 25565/7777/32400 clichés) — e.g. a Toki-picked default like `38427` — so it rarely collides with common apps. Persist the user’s choice in Settings.
- On “Host room”, try **every practical automatic opener in sequence** until one succeeds, for example: NAT-PMP → PCP → UPnP IGD. (Order can be tuned; goal is “automate the process,” not pick a favorite protocol.)
- If any method maps the port: show success, which method worked, public endpoint, and keep the mapping only for the room lifetime (delete on end/crash cleanup best-effort).
- If **all** auto methods fail or are disabled: clear UI — “We couldn’t open a port automatically. Forward **TCP/UDP &lt;port&gt;** on your router to this machine, then continue.” Show the exact port, local LAN IP, and a short how-to link. No fake “connected” state.

**Invite code (friendly endpoint)**

- Compress/encode `publicIP:port` (+ short room secret) into a **human-friendly code** (chunked, unambiguous alphabet, checksum) so friends type/paste something like `TOKI-7K2M-9QWX` instead of a raw socket string.
- Decoder restores endpoint for join. Optional QR of the same payload.
- Always show a plaintext fallback (`ip:port` + room key) for power users.

**IP exposure warning (no surprises)**

- Before hosting or sharing an invite, show an explicit warning: **Watch together reveals your public IP to people who join** (the invite encodes how to reach you). LAN-only rooms can omit WAN IP from the code when peers are local-discovered.
- Don’t hide this in a footnote. Confirm checkbox / primary button copy should make the tradeoff obvious. Settings can remember “don’t warn every time” after first acknowledge.

**Other**

- Optional: chat / “ready?” gate; soft desync warning if a peer lags.
- Security: invite-only rooms; auto-forward is host-initiated; expose only the watch-session port; tear down mappings when the room ends.


### Local / Toki-owned

| Feature | Intent |
|---------|--------|
| Session / episode history | Precise timestamps AniList does not store |
| Episode ratings / notes | Per-episode scores and tags you set in Toki (local only) |
| Achievements / analytics | From local sessions (design.md), not from AniList dump |
| Telemetry | None built in: no analytics, no crash reporting out of the box. Any future diagnostics are local-only and explicitly opt-in |
| Settings | Player path, quality default, skip on/off, theme, pace defaults |
| Pace / binge stretch | Stretch a show (or your day) so watching stays intentional — stay productive, or stay aligned with the airing calendar |

#### Pace / binge stretch

Toki-owned plans in SQLite (planned). AniList still owns list progress; Pace only decides **when you’re “due” another episode** and how the UI nudges you.

**Modes**

| Mode | Intent |
|------|--------|
| Fixed cadence | e.g. 1–2 episodes / day (or / weekday) for this title |
| Stretch to date | Spread remaining episodes evenly until a target day (trip, finale night, exam week end) |
| Pace to airing | For catching up a show still airing: burn backlog so you land on “watched up to latest” without finishing weeks early and sitting idle |
| Daily watch budget | Soft cap across titles (e.g. 2 eps or ~45 minutes today) so a binge doesn’t eat the whole evening |
| Multi-show stretch | One plan over **several** watching titles: shared budget + rotation so you advance a slate without burning any one show (or your day) |

**Entry paths (pace-to-airing + groups)**

- **Auto-offer:** when you start / resume an airing title with a backlog, Toki proposes pace-to-airing (dismissible, never forced).
- **Habit timeline offer:** from **local** watch stats only (“You seem to be watching A, B, C, D — create a timeline?”). Suggests a multi-show slate + stretch. Dismissible; never uploads those stats.
- **Explicit:** always available from the show page and the Pace board — create or edit plans without waiting for a prompt.
- All paths lead to the same plan model.

**Multi-show stretch (detail)**

- You pick a set (e.g. 3–5 Currently Watching). Toki holds a shared allowance (eps or minutes per day/week).
- Each day it proposes **which** show(s) are due — round-robin and airing-urgency both selectable; feel both before locking a default.
- Per-title chips still work; the digest shows a small “today’s slate” instead of only one title.
- Mixing modes is allowed: show A pace-to-airing inside the group, shows B/C plain rotation, all under one daily budget.

**Timeline (multi-show over time)**

- A timeline is the calendar view of a multi-show slate: which title/episode is due on which day under the shared budget.
- Can be created from the habit offer, from the drag slate, or from an explicit “Create timeline” action.
- Editable: drag days, pin a fire episode to tonight, push a weak episode later.
- Purely local planning UI. AniList only sees normal progress writebacks when you actually watch (or explicitly mark).

**Episode taste → priority (local)**

- After (or while) watching, you can rate episodes in Toki. Ratings, “fire” marks, and skips live in **local SQLite only (planned)** — not sent to AniList, Toki cloud, or analytics.
- New airing episodes enter a **priority queue** inside the slate/timeline:
  - High local affinity / fire → pull forward (watch first within the budget).
  - Mid → normal slot.
  - Low / previously similar eps you rated poorly → offer **watch later** or **skip**.
- “Fire ep dropped” can temporarily beat round-robin / stretch so you watch what you’ll love while it’s hot.
- Skip means: leave it in a local skip/defer bin; do **not** silently bump AniList progress. User can later watch, keep skipped, or manually adjust list progress if they want the counter to move.
- Cold start (no episode ratings yet): fall back to title-level score, your completion rate on that show, and airing urgency — still all computed locally.

**Privacy**

- Habit detection, timelines, episode ratings, skip bins, and allocator choices stay on device.
- Sync to AniList is only the list fields the user already expects (progress/status/score for the *title*). Episode-level taste never leaves the machine unless we later add an explicit, opt-in export.

**Airing slate board (UI)**

- A Pace board where airing (and optionally other watching) titles appear as cards.
- **Drag titles onto a slate** to form a multi-show stretch group; drag out to leave.
- Dropping onto an empty slate creates the group; dropping onto an existing slate joins it.
- While dragging/editing, show a live preview: shared budget, suggested allocator, and “due today” under the current settings.
- Reorder within a slate to hint rotation priority; airing badges / next-ep time stay visible on cards.
- This is the delightful path for “make several airing shows work together” — keyboard/add-menu remains as a non-drag fallback.

**Surfaces**

- Per-title pace chip (“1 left today”, “next window tomorrow 18:00”, “catch-up: 2/day → live by Fri”)
- Drag-together airing slate board (create/edit multi-show groups)
- Group slate card: “Today: Show A ep 4, Show B ep 12 (1 slot left)”
- Auto-offer toast/sheet for pace-to-airing on airing backlog; always-on explicit Pace controls
- Habit prompt: “Watching A, B, C, D — create a timeline?” (local stats only)
- Timeline view of the slate; episode fire/low marks feeding due order
- Per-episode rate / fire / defer / skip controls (local)
- Over-budget Play gate: **user chooses soft or hard**
  - Soft: warn / confirm, one-click continue
  - Hard: block until the next window, with an explicit “break pace once” escape
- Digest line: due titles from single-show plans **and** multi-show groups
- Uses local history + AniList progress + `nextAiringEpisode` / episode counts — no extra AniList SoT

**v1 vs later (Pace)**

| Ship early | Later | Avoid |
|------------|-------|-------|
| Per-show fixed cadence + pace-to-airing (auto-offer **and** explicit) | ML cloud “productivity” scores | Shame UX, streak punishment, locks with no escape |
| Multi-show stretch + **drag-together airing slate** + habit→timeline offer; both allocators selectable | Heavier timeline auto-layout beyond simple stretch | Uploading watch habits or episode ratings anywhere |
| Soft **or** hard over-budget as a setting; local episode fire/defer/skip in the due queue | Cross-device sync of episode taste (only if explicit opt-in later) | Silent AniList progress bumps on skip; parental-control framing; drag-only with no fallback |

**Rules**

- Pace is local preference, not a second list. Finishing an episode still writebacks real AniList progress.
- Soft vs hard is **user-chosen**. Soft is the provisional install default; hard always keeps a one-shot override.
- Pace-to-airing is offered **both** automatically (dismissible) and via explicit controls.
- “Pace to airing” needs honest episode counts + airing data; if unknown, fall back to fixed cadence and say why.
- Multi-show groups share one budget; a single override play still counts against the group allowance.
- Multi-show allocation (rotation vs airing urgency) is user-selectable; pick the shipping default only after trying both on a real slate.
- Slate membership is local UX only; it does not change AniList custom lists unless the user separately asks for that later.
- Habit→timeline prompts and episode taste signals are computed and stored **only locally**.
- Episode skip/defer never auto-writes AniList progress; fire priority only reorders local due windows.

### Discovery (recommendations, schedule, alerts)

Goal: help you **find the next watch** and **never miss what you already care about**, using your AniList lists as the signal source. Not a competing AniList social graph.

**Signals (inputs)**

- List buckets: watching, completed, dropped, planning (and paused/repeating where useful)
- Your scores / repeats on completed titles
- Genres, tags, studios from those entries (and negative signal from dropped); `User.statistics` helps without rescanning every entry
- AniList-native **crowdsourced** edges: `Media.recommendations` (sort `RATING_DESC`), `Page.recommendations` with `onList` to drop already-listed noise. There is **no** public “recommendations for Viewer” ranker; `userId` on those queries is the edge creator, not the recipient
- Relations: `SEQUEL` / `PREQUEL` / `SIDE_STORY` / etc. on titles you liked (`relationType` version matters for newer relation kinds)
- Airing facts: `Media.nextAiringEpisode`, `Media.airingSchedule`, `Page.airingSchedules` with time windows (future airings are what AniList aims to keep accurate)
- Pull-only notifications: `AIRING` (watching list only), `RELATED_MEDIA_ADDITION` (related title **added to the site**, not “sequel started airing”)

**Surfaces (outputs)**

| Feature | Intent |
|---------|--------|
| Personal recommendations (**shipped: For you**) | Tag-profile taste scout ported from animewatch (`lib/discover/engine.ts`, parity-tested against the original). Profile = top N tags from COMPLETED / CURRENT (progress-weighted) / REPEATING, weighted score × tag rank × progress; candidates = RELEASING (started within lookback) + NOT_YET_RELEASED, ≤3 pages each; match = Σ profile weight × tag rank; ≥1.5, top 15 per scan; never re-suggests listed or previously picked titles. Runs locally (daily while open + manual), optional Discord webhook. Lives on Home as its own section. Later: blend in AniList rec edges |
| Outside your usual (**shipped**) | Counterweight to the taste engine (`lib/discover/explore.ts`, Toki-native). Pool is the scan's candidates plus top-rated standouts (SCORE_DESC, popularity > 15k) from up to 4 genres under 10% of your watched titles, rotated daily. A show qualifies with ≥1 rarely-watched genre and a taste match below half the median For you score (an absolute cut-off fails because engine scores are unbounded sums). Quality is an AniList score ≥ 70, or top-half popularity for upcoming shows. At most 2 per lead genre, 1 per franchise; Ecchi skipped unless adult is on. Each card states its reason |
| Airing schedule | Calendar / list for titles you care about (watching from cache + `nextAiringEpisode`; planning needs its own `airingSchedules(mediaId_in: …)` path because `AIRING` notifications skip it) |
| Episode release alerts | Desktop + in-app notice when an ep you track is out **and watchable** (aired + resolve/play path ready — not just “AniList says it aired”) |
| Interest alerts | Configurable pings for new/upcoming titles you might like (sequels, related additions, seasonal picks matching local taste) |
| Daily digest | Optional rollup of “new for you” + airing soon + related/sequel news (instead of or in addition to per-event alerts) |
| Sequel / related watch | Combine relations + `RELATED_MEDIA_ADDITION` + airing/status checks; surface when announced or starting; optionally add to Planning |
| “Why this?” | Short explanation (shared tags, sequel of X, community rec from Y) so the algo feels honest |

**Notifications (configurable)**

- Master toggle + per-kind toggles in Settings (defaults conservative; onboarding can opt you in).
- Kinds (each on/off, with quiet hours):
  - Episode released / watchable (watching slate; optional planning)
  - Pace due / fire-ep priority nudges
  - Sequel / related interest
  - “For you” / seasonal interest (throttled)
  - Daily digest (time-of-day picker)
- Channels: OS notification, in-app inbox, or both — user choice.
- “Watchable” means: airing time passed **and** Toki’s play path can offer Play (provider resolve succeeded or last-known-good). If only metadata says aired but stream isn’t ready, show a softer “aired — checking sources” state or wait — never cry wolf.
- No Toki push server required: local scheduler + AniList pulls while the app/OS job runs. Deep link into show / Play / timeline.

**v1 vs later (Discovery)**

| Ship early | Later | Avoid |
|------------|-------|-------|
| Schedule for **Currently Watching** (+ toggle Planning) | Heavier affinity (on-device embeddings shipped as an optional re-ranker — see progress 2026-10-12); full seasonal calendar paging | Silent auto-write to AniList without an explicit setting |
| Episode **watchable** alerts + interest alerts (all settings-gated) | Remote push microservice | Spammy alerts; “aired” pings when Play still fails |
| Sequel / related **suggestions** from relations + notifications + airing status | `SaveRecommendation` contribution UI | Mass catalog crawl to train a private model (ToS / rate limits) |
| Thin “For you” shelf: capped seed fan-out of AniList recs ∩ taste filters | Fancy CF beyond AniList’s edges | Opaque scores with no reason string; per-title rec fan-out every digest |
| Local daily job in the desktop app (single-digit requests after list cache) | Multi-device digest sync | Treating Discovery as a second list SoT; idle poll every few minutes |

**Rules**

- AniList remains list SoT. Discovery may **propose** `PLANNING` / status changes; writeback only on user confirm, or one clear opt-in (“auto-add sequels of 8+ completed”).
- Daily alerts run as a **local** scheduler in the Tauri app (no Toki cloud required). Prefer notification pull + cached `nextAiringEpisode` over fan-out scraping. Budget ~90 req/min (often ~30 degraded); Discovery jobs should stay cheap after the list is cached. On 429, honor `Retry-After` / `X-RateLimit-Reset` headers and back off for the full window — never retry into the penalty minute.
- `RELATED_MEDIA_ADDITION` ≠ “sequel started airing.” Confirm with relations + airing/status before alerting “it’s out.”
- Dropped titles are negative signal, not recommendation seeds.
- Client-side ranking is fine; cache user lists + sparse edges only — do not mirror the global catalog to disk.

### LAN companion server (opt-in, **shipped**)

| Feature | Intent |
|---------|--------|
| Embedded LAN HTTP server | Off by default (`src-tauri/src/server.rs`, default port `7330`); lets phones and tablets on the same network open Toki in a browser and add it to their home screen as a mobile PWA |
| `/api/*` bridge | Allowlisted HTTP bridge for actions a phone browser cannot perform alone (`ani-cli` stream resolve, starting the HLS proxy, shared title maps) |
| `/p/*` stream proxy | Relays the active `stream_proxy` session over the LAN port so paired devices never need direct access to the desktop loopback port |
| QR pairing & `/api/claim` | Settings displays a per-profile QR code carrying a 128-bit pairing key stored in `server.json` (revocable via "Unlink devices"). Unpaired devices can also browse host profiles (`/api/profiles`) and claim one via `/api/claim` by proving AniList account ownership with a matching AniList token |
| Profile constraint | **Local profiles cannot pair or be claimed** over LAN (they have no AniList account to prove) |

### FOSS / distribution

| Feature | Intent |
|---------|--------|
| Open source | MIT (provisional) core + shell-out to system ani-cli (keeps GPL outside the binary) |
| Self-host / no SaaS | Desktop runs fully without a Toki backend |
| Disclaimer | Honest about third-party streams; user is responsible under local law |
| Channels | GitHub / AUR (and similar). Curated app stores deferred |

## Later (not v1 blockers)

- **Watch together (P2P)** — full room/UPnP/invite implementation; keep product notes above, ship after tracker + player + core Discovery/Pace
- Optional headless sync of Toki-owned prefs/history across machines
- Watch-together privacy relay for hard NATs (still not a stream host / library server)
- Provider failover UI, Discord RPC
- MAL as a second tracker (conflict rules are expensive)
- Deeper recommendation ranking (beyond AniList edges + tag/score heuristics)
- Cross-device daily digest delivery

## Refuse / defer

| Item | Why |
|------|-----|
| Jellyfin/Plex-like library server | Different product; years of scope |
| Competing standalone tracker that only dumps AniList | Conflicts with AniList API ToS (complementary client required) |
| Mass AniList catalog mirror | ToS: no hoarding / API-as-storage |
| Vendoring full scrapers into core by default | GPL infection + endless breakage; shell-out first |
| “Legal free anime” marketing | Undermines FOSS honesty |
| App Store / Play / Microsoft Store as goals | Adult metadata + scraper policy mismatch |

### Settings (notification + Pace + Player)

Everything alert-related is user-configurable; nothing “helpful” bypasses Settings.

| Area | Examples |
|------|----------|
| Notifications | Master on/off; per-kind toggles; quiet hours; OS vs in-app vs both; digest time |
| Discovery | Schedule scope; interest alert aggressiveness; sequel auto-suggest vs auto-Planning opt-in |
| Pace | Soft/hard gate; default allocator; habit→timeline on/off; episode fire priority on/off |
| Player | ani-cli path, quality default, skip; Watch together port settings when that feature ships |
| Privacy | Reminder that episode taste / habits stay local; export only if explicit |

### Onboarding

A short, polished first-run that makes Toki feel alive without dumping every setting.

1. **Welcome + vibe** — brand, one-liner (track + watch + pace + watch together), FOSS/local-first note.
2. **What do you like to watch?** (**shipped**) — formats (series / movies / OVAs & specials / shorts → filters discovery), audio (sub / dub → default for Play), title language (English / romaji / Japanese / match AniList → every title in the app). Same controls in Settings. *(Planned extension:)* tick genre/tag/mood categories (action, romance, sports, “comfort”, seasonal, etc.). Builds a **local** taste seed for Discovery/interest alerts. Skippable.
3. **Optionally connect AniList** — “Sync your watchlist” OAuth; live “lists incoming” moment. Not required to finish onboarding; can link later. If connected, merge list signals with category ticks (AniList remains list SoT when linked).
4. **Permissions** — OS notifications (optional, with preview); explain local-only taste/habits.
5. **Watching snapshot** — if AniList linked and several airing titles exist, offer **Create a timeline / slate** (drag board teaser) or skip. If not linked, light demo slate using picks from categories.
6. **Alert preferences** — “Episodes when watchable”, “Shows I might like”, “Daily digest” (each on/off).
7. **Player check** — detect ani-cli/mpv; “set up later” allowed. (Watch together setup is out of onboarding until that feature is prioritized.)
8. **Land on home** — one clear next action (Continue watching / Browse for you / Finish setup).

Rules: skippable steps, back allowed, AniList optional at first run, no dark-pattern forced notifications or forced account, revisit via Settings → “Run setup again” (**shipped**).

**Setup catch-up (shipped).** Setup steps are versioned in `lib/setup.ts` (`SETUP_STEPS`). Existing users who onboarded before a step existed get a short catch-up on launch: “Welcome back — Toki learned a new trick”, then only the missing steps, then back where they were. "Not now" snoozes for 7 days, but a step added later re-prompts even during a snooze. A Home banner keeps the way back in, and Settings replays every step. Brand-new users get every registered step in normal onboarding.

*Adding a setup step for a new feature:* add an entry to `SETUP_STEPS` (id, title, one-line blurb, optional `alreadyDone` for data that already counts) and map its component in `pages/onboarding/setupSteps.tsx`. It then appears in first-run onboarding (after Welcome), in the catch-up for existing users, and in Settings replay — nothing else to wire. Cool ≠ long: a few delightful beats, not a wizard novel.

## Domain split

```text
Tracker   ←OAuth/GraphQL→  AniList (list SoT; optional at onboarding)
   │ play(media, episode, quality)
Player    ←resolve/proxy→ ani-cli → loopback HLS proxy → in-app hls.js (+ direct AniSkip) | external mpv
   │ watch-together session (P2P sync; UPnP host opt-in)
WatchTogether ←timeline sync only→  peers (each resolves own stream)
   │ signals from lists / relations / airing / local taste ticks
Discovery ←rules + AniList edges→  schedule, alerts, digest, sequel prompts, “for you”
   │ local due windows / budgets
Pace      ←SQLite plans (planned)→  cadence, stretch-to-date, pace-to-airing, daily budget
   │ opt-in LAN server (port 7330, shipped)
LAN server ←HTTP/QR pairing→ phones/tablets (PWA + /api/* bridge + /p/* stream proxy; AniList profiles only)
   │ optional later
Self-host (headless multi-machine state sync) — never replaces AniList or becomes a NAS
```

Contracts:

- Tracker never stores stream URLs as product data.
- Player never owns the list of record.
- Episode complete → AniList writeback + local history row.
- Discovery proposes; Tracker writes. No silent list mutation unless the user opted in.
- Pace nudges Play timing only; it never fakes AniList progress.
- Episode ratings, skips, timelines, habit detection, and onboarding category ticks stay local unless the user explicitly exports later.
- Watch together syncs playback clock/control only; each peer keeps their own stream URLs.
- Host port auto-forward tries NAT-PMP/PCP/UPnP (etc.) then falls back to honest manual-forward instructions; mappings torn down with the room.
- Hosting/sharing an invite warns that peers learn your public IP; invite codes are compressed IP:port (+ room secret), not magic anonymity.

## Open product calls

1. License for Toki core (MIT/Apache vs GPL-all).
2. How strict “instant”: always online mutation vs offline queue in v1.
3. Title matching AniList ↔ ani-cli search (manual pick vs heuristics).
4. Whether Player is required or optional at install time.
5. Sequel handling: suggest-only vs opt-in auto-add to Planning (and score threshold, e.g. only if completed ≥ 8).
6. Schedule scope: watching only vs watching + planning (+ custom lists).
7. Multi-show stretch **shipping default** after living with both allocators (rotation vs airing urgency) — both remain selectable either way.
8. Habit→timeline sensitivity: how strong the local signal must be before “create a timeline?” appears (and snooze rules).
9. Episode skip UX: local defer-only vs optional guided AniList progress fix when the user wants the counter to skip ahead.
10. Default notification pack after onboarding (which kinds start on vs off).
11. “Watchable” strictness: notify only when Play resolve succeeds, or also when airing time hits with a “checking sources” state.
### Settled (Pace + alerts + onboarding)

- Soft vs hard over-budget gate: **user chooses** (soft is provisional install default; hard keeps a one-shot escape).
- Multi-show allocation: **ship both** (rotation and airing-urgency bias); feel them before locking which is the default.
- Pace-to-airing entry: **both** auto-offer (dismissible) and explicit controls.
- Multi-show composition UX: **drag airing titles onto a shared slate** (with non-drag fallback); live preview of budget / due-today while editing.
- Habit timeline offer + episode fire/defer/skip priority: in scope; **all local**, no off-device taste data.
- Notifications: episode watchable + interest alerts + digest; **all configurable** in Settings (master, per-kind, quiet hours, channel).
- Onboarding: **Show us what you like** (category ticks) first; **AniList optional** to sync watchlist; then alerts / optional slate / player; skippable, replayable.
- Watch together: product rules settled (P2P, auto port try-all, invite code, IP warning) but **implementation is low priority** — after AniList tracker + player + core Discovery/Pace.

## Evidence pointers

- ani-cli: https://github.com/pystardust/ani-cli
- Player ↔ ani-cli contract: [`player-ani-cli.md`](./player-ani-cli.md)
- AniList auth / mutations / ToS: https://docs.anilist.co/
- ani-skip / AniSkip: https://github.com/synacktraa/ani-skip , https://api.aniskip.com/api-docs
