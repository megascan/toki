# Player ↔ ani-cli contract

Engineering contract for Toki’s Player module. Product intent lives in `features.md`. This file locks **how** Toki talks to ani-cli so implementation is not guesswork.

Update when flags, env vars, or the invoke strategy change. Re-verify against [pystardust/ani-cli](https://github.com/pystardust/ani-cli) (manpage + script) before shipping a Player bump.

## Role split

| Owner | Responsibility |
|-------|----------------|
| Toki Tracker | AniList identity, lists, progress writeback |
| Toki Player | Build argv/env, spawn ani-cli **resolve**, spawn/control **mpv via JSON IPC**, report lifecycle to UI |
| Toki Watch together (low prio) | Later: sync pause/seek across peers; each peer still runs this Player path locally |
| ani-cli | Search/scrape, pick stream URL (`ANI_CLI_PLAYER=debug` for resolve-only) |
| mpv / configured player | Actual playback (Toki-owned session + IPC; not “fire and forget ani-cli → mpv” only) |
| ani-skip | Optional OP/ED skip flags for mpv |

**Architecture (updated 2026-09-15):** ani-cli **resolves** streams. **Default play is in-app:** a loopback HLS proxy injects the CDN `Referer` (WebView cannot set it), then **hls.js** plays in the media stage. **Open in mpv** remains the external IPC fallback. Scrapers stay outside the binary. Never persist stream URLs.

**In-app player (2026-10-12):** `EmbeddedPlayer` draws its own controls over a bare `<video>` (keyboard shortcuts, speed, subs, fullscreen, up-next → progress writeback). OP/ED/recap skip comes straight from the AniSkip API by AniList `idMal`, not via ani-skip; it picks the submission whose `episodeLength` is within 20s of the real duration. On Linux, WebKitGTK needs `gst-libav` + `gst-plugins-good` + `gst-plugins-bad` for H.264/AAC; without them the player says so instead of retrying. At launch `CodecSetupModal` checks the WebView (`MediaSource.isTypeSupported`); if it can't decode, the modal shows the distro install command and polls `codec_probe` (`gst-inspect-1.0`, live) until every component is present, then offers `app_restart`, because WebKit only reads the GStreamer registry when it starts.

**Phones and tablets (server mode):** with a coarse pointer the player switches to touch controls. A tap shows or hides them; double-tapping a side third seeks ±10s (more taps add up). Center play/pause and ±10s replace the bar's buttons, the ±10s step aside while skip or up-next shows, the seek bar is 32px and `touch-none`, and there's no volume slider. The settings menu becomes a bottom sheet. Players narrower than 520px get a one-row up-next. Fullscreen locks Android to landscape and drops the overlay on `fullscreenchange` (back gesture). iOS/iPadOS use native HLS instead of hls.js, and iPhone fullscreen is the native player. Media Session drives lock-screen and notification controls (MPRIS on Linux); Picture-in-Picture appears in browsers only. Verified in Chromium's Android emulation (390×844 and landscape); not yet tried on a real phone or in iOS Safari.

Install commands (`codecs.rs`) list only the packages for **missing** components, and exist only for distros where each plugin → package mapping was checked against the official file lists (archlinux.org, packages.debian.org; Debian derivatives match ID_LIKE). On Arch, `h264parse` ships in `gst-plugins-bad-libs`, not `gst-plugins-bad`. Fedora and openSUSE get their codec guide instead of a command: H.264/AAC there depend on extra repos (Cisco OpenH264, RPM Fusion, Packman) that vary by release. Any other distro gets a description plus the GStreamer element names. Re-check the mapping when adding a distro; never add one from memory.

Toki does **not** vendor scrapers in v1. Prefer a **system** `ani-cli` on `PATH` (or a user-configured absolute path). That keeps GPL scrapers outside a permissive Toki core.

## Constraints (facts)

- No JSON IPC, no stable machine-readable search API.
- Interactive by default (fzf/rofi). GUI must drive **non-interactive** flags or a debug/custom player path.
- Provider backends churn (v5 moved scrapers). Expect breakage; isolate behind this module.
- Skip is mpv-oriented and often needs a MAL id scraped by ani-cli.
- Env vars are unstable across ani-cli versions; prefer flags when both exist. Re-check on upgrade.

## v1 cut

**In**

- Probe: is `ani-cli` + `mpv` available?
- Title map: AniList media → stored ani-cli query (+ optional `select-nth`)
- Play episode N at quality Q, sub default, optional `--skip`
- Detect play end / failure well enough to offer “Mark watched” / auto-bump
- User-visible errors from the failure matrix below

**Out of v1 (keep hooks, don’t block ship)**

- Download (`-d`)
- ani-cli Syncplay (`-s`)
- Toki Watch together (P2P) — **low priority**; product spec in `features.md`, not on the Player critical path
- Chromecast / `catt`
- ~~Dub toggle~~ — shipped: global default (Settings → Watching preferences) + per-show Sub/Dub override; resolve passes `--dub`, and if no dub listing resolves Toki retries sub and says so
- Re-implementing scrapers inside Toki

## Data Toki must store (local)

| Field | Purpose |
|-------|---------|
| `anilist_media_id` | Stable Toki/AniList key |
| `ani_cli_query` | Search string that worked (usually romanized title) |
| `ani_cli_select_nth` | Optional `-S` index when search is ambiguous |
| `preferred_quality` | Per-title or global: `best` / `worst` / `360` / `480` / `720` / `1080` |
| `dub` | Per-title audio override (unset = global preference); passed as `--dub` |
| `skip_intro` | bool |
| `last_played_episode` | Local convenience (AniList progress remains SoT when linked) |
| `ani_cli_path` | Optional override; else `PATH` |

Never persist stream URLs, cookies, or scraper HTML in the product DB.

## Happy-path invoke

### Play (preferred)

Non-interactive play of one episode:

```bash
ani-cli \
  -q "$QUALITY" \
  -e "$EPISODE" \
  -S "$SELECT_NTH" \
  --skip \                    # if skip_intro
  --no-detach \
  --exit-after-play \
  "$QUERY"
```

Notes:

- **No `--` before the query.** ani-cli (verified 5.1.0) has no end-of-options handling: `--` is appended to the search text (`--+Frieren`), the site falls back to its popular list, and `-S 1` silently plays the wrong show (Attack on Titan). `player.rs` passes the query bare.
- Omit `-S` when the mapping has no nth (only if the query is unique enough that ani-cli won’t open a menu — if it still menus, the mapping is incomplete; force a confirm UI).
- `--no-detach` + `--exit-after-play` (mpv) keep the process in the foreground so Toki can wait on exit code.
- Set env as backup/defaults, flags win:

| Env | Use |
|-----|-----|
| `ANI_CLI_QUALITY` | Default quality if flag omitted |
| `ANI_CLI_SKIP_INTRO=1` | Skip without `--skip` |
| `ANI_CLI_PLAYER` | `mpv` (default) or absolute player; `debug` for URL-only spike |
| `ANI_CLI_PLAYER_FLAGS` | Extra mpv flags (IPC socket path later) |
| `ANI_CLI_NO_DETACH=1` | Same family as `--no-detach` |
| `ANI_CLI_EXIT_AFTER_PLAY=1` | Same family as `--exit-after-play` |
| `ANI_CLI_MODE=sub` | Not set by Toki — audio is chosen per resolve via the `--dub` flag |

### Probe (onboarding / Settings)

```bash
command -v ani-cli && ani-cli -V
command -v mpv && mpv --version
command -v ani-skip   # optional; soft-fail if skip enabled but missing
command -v fzf        # REQUIRED — see note below
```

**fzf is a hard dependency even for fully non-interactive playback.** ani-cli checks for its menu program (`dep_ch "$menu_program"`, default `fzf`) unconditionally and dies before searching if it is missing — even when the query plus `-e`/`-S` would never open a menu. Probe `fzf` (or `rofi`/`dmenu` when the user sets `ANI_CLI_MENU` accordingly) and surface an install hint; do not treat a missing menu binary as a broken ani-cli install.

On Windows, document Git Bash / scoop / PATH expectations. Prefer resolving `ani_cli_path` from Settings when `PATH` is messy.

### Debug / resolve-only (spike & “watchable” checks)

```bash
ANI_CLI_PLAYER=debug ani-cli -q "$QUALITY" -e "$EPISODE" -S "$N" "$QUERY"
```

Use to verify a stream URL exists without opening a window. Do not log full URLs to disk in production builds.

## Title matching UX

AniList ids are not ani-cli ids. Mapping is Toki’s job.

1. Default query = AniList `title.romaji` (fallback `english`, then `native`).
2. Run a **confirm** flow the first time: show top search candidates (see Candidate listing below). User picks one → store `ani_cli_query` + `ani_cli_select_nth`.
3. Later plays reuse the mapping. Offer “Rematch title…” in the show menu when play fails or the user says it’s wrong.
4. Episode number = AniList progress target / explicit ep. Be aware of specials and cour splits — if play fails, offer episode override without destroying the title map.

### Candidate listing (until ani-cli grows JSON search)

Practical options, pick one in implementation order:

1. **Manual query edit + `-S` stepper** — user types query, Toki tries `-S 1`, preview via `debug`, bump nth on “wrong show.”
2. **Controlled menu** — spawn ani-cli search with a Toki-provided menu only if we can avoid hanging the GUI (harder; don’t block v1 on this).
3. **Remember last good pair** — after one successful play, never re-ask until failure.

v1 should ship (1) + (3). Do not pretend AniList → ani-cli is automatic and perfect.

**Shipped: ranked search.** `player_search` (`player.rs`) runs the installed ani-cli's own provider search and returns every listing with its `-S` number. The provider is read from the script: `miruro_search()` (ani-cli 5.2+, base from `miruro_base=`) or `hianime_search()` (5.1, base from `base_api=`); `agent=` is read either way. `resolveRanked` (`lib/player/matching.ts`) searches each AniList title variant once, scores every listing with `matchScore` (plus a small bonus for the provider's top 3), drops sure wrong-season listings, and runs ani-cli only for the best 3 at once (a second wave of 3 if none plays). If the script has neither function, or the search fails or finds nothing, it falls back to blind `-S 1..3` runs per query. Search results are cached for 10 minutes, so the dub → sub retry doesn't search again. `scripts/match-batch.ts` replays this flow against the live provider (`TOKI_PROVIDER=hianime` for the old one, `--blind` for the `-S 1..3` fallback).

**Miruro (ani-cli 5.2).** `parse_miruro_search` ports `miruro_search`'s sed pipeline with string ops: last `items:[` on the line, cut at `],entityItems:`, split on `},{id:"`, greedy `external_ids`/`title`/`format` groups, English title if non-empty else romaji, MAL id only if `mal:["<one id>"]`, and rows without a single `anilist:["…"]` dropped (they take no `-S` number). The query goes out as ani-cli sends it: spaces → `+`, then URL-encoded (`q=a%2Bb`). `cargo test --lib live_miruro_parity -- --ignored` runs ani-cli's own `miruro_search`/`miruro_episodes` from the installed script on 10 queries and asserts the same rows in the same order, and the same episode list. Each hit carries `anilistId`, `malId`, `kind` (AniList format), `episodes` (`episode_counts.sub`, else `episode_count`) and `year` (`season_year`). `player_listing` reads `/watch/<id>/x?ep=1`: episode numbers by ani-cli's own grep (`[,{;]number:` / `.number=`, numeric sort, unique), titles from the `episodesData` deferred block, `aired` from `media.startDate`, and the season strip from `seasonsData` (label `Season N[ Part P]`; entries without a season number get an empty label).

**AniList id match.** `MatchTarget.anilistId` (MediaPage passes `media.id`) is compared with each listing's `anilistId`. A match is `exact` and gets `ID_MATCH_BONUS` (1000), so it outranks any title, and `resolveRanked` takes a shortcut: no keyword, season-strip or air-date lookups and no episode remapping. It runs that listing (and a pinned match whose AniList id agrees, or that has none) and reports a miss if it doesn't play, instead of falling back to a title-similar sibling. The shortcut is skipped only when the listing's episode list lacks the requested episode; then the full title/date/mapping flow runs. With no id match (the entry isn't in any result set), title scoring runs as before. A pinned `(query, -S)` saved under hianime points at a different listing order on miruro. When an id match exists, a pin that resolves to another AniList entry is ignored.

**Degraded on miruro:** no Japanese name with a year (the romaji is used as `jname`, which `exactName` still compares), no per-listing slug (`slugTitle` only reads hianime-style `name-123` ids), and air dates are AniList's own, so `dateFit` confirms rather than tests. Episode-0 and split-cour mappings rarely apply, because miruro lists AniList entries one-to-one.

**Batch (2026-11-29, top 300 by popularity, ep 1 + last, 576 checks):** hianime ranked 564 ok + 11 date-fuzzy, 1 absent (date oracle). Miruro blind `-S 1..3` (what shipped once 5.2 broke the hianime search): 570 ok, 4 wrong, 2 none, 7.85 ani-cli runs per check. Miruro ranked: 574 ok (all through the id shortcut; the oracle is `anilistId === media.id`), 1 run per check. The other two: Saiki K. ep 120 isn't in the listing's episode list (AniList counts 120 shorts, miruro numbers them differently), and Mushoku Tensei S2 ep 13 was mapped to the separate "Part 2" entry's ep 1.

**ani-cli 5.2 (2026-11-29):** the miruro provider hands mpv `--referrer`, `--http-header-fields=Origin: …`, `--audio-file=<audio m3u8>` and an ASS `--sub-file` (URL ends `.jpeg`; segments are MPEG-TS behind `.jpg` URLs). Toki captures `--audio-file` as `audioUrl`. In-app, the proxy serves a synthesized master at `/<token>/m/<video>/<audio>` (one `EXT-X-MEDIA TYPE=AUDIO` group) so hls.js plays both; it sniffs TS bodies as `video/mp2t` and converts ASS to WebVTT, dropping typesetting events (`\pos`, `\move`, `\clip`, `\org`, `\pN` drawings), so signs and OP/ED lyrics are lost in-app. External mpv gets `--audio-file` plus an `Origin` header derived from the referrer. Debug output lines are now `label >url|referer|origin|hls|audio|sub` with an `Audio:` section. Live check: `cargo test --lib split_audio_live -- --ignored`.

## Playback lifecycle

```text
UI Play
  → Player builds argv/env
  → spawn ani-cli (piped stderr; no TTY fzf if mapping complete)
  → wait (no-detach / exit-after-play)
  → interpret exit + timing
  → UI: success | retry | rematch | mark watched manually
```

**Completion signal (v1)**

- Primary: process exit after `--exit-after-play` with a minimum watch duration threshold (e.g. > 2 minutes) → treat as “played.”
- The exit code itself is **not** a completion signal: mpv exits 0 both for natural end-of-playback and for a user quit at any point. Only the wall-clock duration distinguishes them (and even that can’t see percent-watched), so never auto-bump on exit code alone.
- `--exit-after-play` already implies `--no-detach` in current ani-cli; passing both is harmless redundancy.
- Always offer explicit **Mark watched** / **+1** so a wrong auto-bump isn’t the only path.
- Later: mpv IPC (`ANI_CLI_PLAYER_FLAGS=--input-ipc-server=…`) for true percent-watched and Watch together clock sync.

**Watch together (deferred)**

- When built later: room carries `anilist_media_id`, episode, quality, skip preference; each peer runs this Player path locally.
- Do not design or schedule Watch together work ahead of AniList tracker + single-player playback.

## Failure matrix

| Symptom | Likely cause | UI |
|---------|--------------|-----|
| `ani-cli` not found | Missing install / PATH | Install hint + path picker |
| `mpv` not found | Missing player | Install hint; allow player override |
| `fzf` (menu program) not found | ani-cli requires fzf/rofi/dmenu even when fully non-interactive | Install hint (fzf or a menu binary matching the user's `ANI_CLI_MENU`); not an ani-cli reinstall |
| Hangs with no window | Waiting on fzf/menu | Cancel; open rematch; ensure `-e`/`-S`/query set |
| No results / exit fast | Bad query or provider outage | Rematch title; “try again”; link to ani-cli status |
| Cloudflare / empty debug URLs | Scraper blocked | “Source blocked — retry later”; no fake watchable alert |
| Wrong show plays | Bad `-S` / query | Rematch; update mapping |
| Skip does nothing | No ani-skip / no MAL id / not mpv | Soft warning; play without skip |
| Exit immediately | Crash or URL dead | Retry once; then rematch / quality change |
| Long play then exit | Normal finish | Offer / auto progress bump per Settings |

Never mark AniList progress on spawn alone. Only after completion rules or explicit user action.

## Quality mapping

| Toki UI | ani-cli `-q` |
|---------|----------------|
| Best | `best` |
| 1080 | `1080` |
| 720 | `720` |
| 480 | `480` |
| 360 | `360` |
| Worst | `worst` |

If the source lacks the tier, ani-cli falls back (often to best). Surface a toast when fallback is detectable; otherwise ignore.

## Security & privacy

- Do not write stream URLs to SQLite, analytics, or crash reports.
- Redact URLs from verbose logs in release builds.
- Shell-out with argv array (no `shell: true` string concat of query).
- Watch together still does not share stream URLs between peers.

## Platform notes

| Platform | Notes |
|----------|--------|
| Linux | `mpv` + `ani-cli` on PATH; Flatpak mpv may need `flatpak_mpv` / docs |
| macOS | Default player in ani-cli may be iina; Toki should force `ANI_CLI_PLAYER=mpv` or iina explicitly |
| Windows | Expect Git Bash/WSL/scoop quirks; absolute `ani_cli_path` strongly recommended |

## Spike checklist (before building UI chrome)

1. Probe binaries on a dev machine.
2. `ANI_CLI_PLAYER=debug` one known title + episode; confirm URLs print.
3. Full play with `--no-detach --exit-after-play`; confirm Toki can wait and see exit.
4. Fail deliberately (bad query); confirm stderr/exit usable.
5. Record the exact argv that worked in this doc’s “Known-good examples” appendix (machine-specific, optional).

## Open engineering calls

1. Minimum watch duration before auto “played” (seconds).
2. Whether early Player uses process-exit only, or mpv IPC (IPC helps later Watch together; not a reason to prioritize that feature).
3. Windows distribution story for ani-cli (document-only vs helper installer).
4. How hard to fail onboarding if Player is missing (Player optional vs required — also a product call in `features.md`).

## Related docs

- `features.md` — Player feature intent + Watch together product rules
- `stack.md` — Tauri shell, shell-out policy
- `progress.md` — implementation phase tracking
