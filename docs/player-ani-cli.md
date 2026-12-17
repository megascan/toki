# Player ↔ ani-cli contract

Engineering contract for Toki’s Player module. Product intent lives in `features.md`. This file locks **how** Toki talks to ani-cli so implementation is not guesswork.

Update when flags, env vars, or the invoke strategy change. Re-verify against [pystardust/ani-cli](https://github.com/pystardust/ani-cli) (manpage + script) before shipping a Player bump.

## Role split

| Owner | Responsibility |
|-------|----------------|
| Toki Tracker | AniList identity, lists, progress writeback |
| Toki Player | Build argv/env, run `ani-cli` capture-resolve (`player_resolve`), start the in-app loopback HLS proxy (`player_play_embedded`) or spawn/control external `mpv` via Unix-socket JSON IPC (`player_play` / `player_ipc`), and report lifecycle/resume state to UI |
| Toki Watch together (low prio) | Later: sync pause/seek across peers; each peer still runs this Player path locally |
| ani-cli | Search/scrape and resolve stream arguments (`ANI_CLI_PLAYER=<tmp>/toki-capture-mpv` primary capture, `ANI_CLI_PLAYER=debug` fallback) |
| EmbeddedPlayer / mpv | Default playback is in-app (`EmbeddedPlayer` + `hls.js` via loopback proxy); external `mpv` is the optional Toki-owned session with `--input-ipc-server` JSON IPC |
| AniSkip API / ani-skip | In-app OP/ED/recap skip queries `api.aniskip.com` directly by AniList `media.idMal`; `ani-skip` on `PATH` is optional and only used for external `mpv` skip flags |

**Architecture (updated 2026-09-15):** ani-cli **resolves** streams. **Default play is in-app:** a loopback HLS proxy injects the CDN `Referer` (WebView cannot set it), then **hls.js** plays in the media stage. **Open in mpv** remains the external IPC fallback. Scrapers stay outside the binary. Never persist stream URLs.

**In-app player (2026-10-12):** `EmbeddedPlayer` draws its own controls over a bare `<video>` (keyboard shortcuts, speed, subs, fullscreen, up-next → progress writeback). OP/ED/recap skip comes straight from the AniSkip API by AniList `idMal`, not via ani-skip; it picks the submission whose `episodeLength` is within 20s of the real duration. On Linux, WebKitGTK needs `gst-libav` + `gst-plugins-good` + `gst-plugins-bad` for H.264/AAC; without them the player says so instead of retrying. At launch `CodecSetupModal` checks the WebView (`MediaSource.isTypeSupported`); if it can't decode, the modal shows the distro install command and polls `codec_probe` (`gst-inspect-1.0`, live) until every component is present, then offers `app_restart`, because WebKit only reads the GStreamer registry when it starts.

**Phones and tablets (server mode):** with a coarse pointer the player switches to touch controls. A tap shows or hides them; double-tapping a side third seeks ±10s (more taps add up). Center play/pause and ±10s replace the bar's buttons, the ±10s step aside while skip or up-next shows, the seek bar is 32px and `touch-none`, and there's no volume slider. The settings menu becomes a bottom sheet. Players narrower than 520px get a one-row up-next. Fullscreen locks Android to landscape and drops the overlay on `fullscreenchange` (back gesture). iOS/iPadOS use native HLS instead of hls.js, and iPhone fullscreen is the native player. Media Session drives lock-screen and notification controls (MPRIS on Linux); Picture-in-Picture appears in browsers only. Verified in Chromium's Android emulation (390×844 and landscape); not yet tried on a real phone or in iOS Safari.

Install commands (`codecs.rs`) list only the packages for **missing** components, and exist only for distros where each plugin → package mapping was checked against the official file lists (archlinux.org, packages.debian.org; Debian derivatives match ID_LIKE). On Arch, `h264parse` ships in `gst-plugins-bad-libs`, not `gst-plugins-bad`. Fedora and openSUSE get their codec guide instead of a command: H.264/AAC there depend on extra repos (Cisco OpenH264, RPM Fusion, Packman) that vary by release. Any other distro gets a description plus the GStreamer element names. Re-check the mapping when adding a distro; never add one from memory.

Toki does **not** vendor scrapers in v1. Prefer a **system** `ani-cli` on `PATH` (or a user-configured absolute path). That keeps GPL scrapers outside a permissive Toki core.

## Constraints (facts)

- No JSON IPC, no stable machine-readable search API.
- Interactive by default (fzf/rofi). GUI must drive **non-interactive** flags or a debug/custom player path.
- Provider backends churn (v5 moved scrapers). Expect breakage; isolate behind this module.
- Skip has two paths: in-app playback queries the AniSkip API directly using AniList `media.idMal` (`code/src/lib/player/aniskip.ts`), whereas external `mpv` skip flags (`--skip`) rely on `ani-cli` + optional `ani-skip` on `PATH` (soft-degraded to no-skip when `ani-skip` is absent).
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
| `ani_cli_query` | Search string that worked (defaults to `title.english`, then `userPreferred`, `romaji`, `native`) |
| `ani_cli_select_nth` | Optional `-S` index when search is ambiguous |
| `preferred_quality` | Per-title or global: `best` / `worst` / `360` / `480` / `720` / `1080` |
| `dub` | Per-title audio override (unset = global preference); passed as `--dub` |
| `skip_intro` | bool |
| `last_played_episode` | Local convenience (AniList progress remains SoT when linked) |
| `ani_cli_path` | Optional override; else `PATH` |

Never persist stream URLs, cookies, or scraper HTML in the product DB.

## Happy-path invoke

### Resolve & handoff (shipped capture-resolve pipeline)

Toki does **not** let `ani-cli` launch the video player directly. Instead, `player_resolve` (`code/src-tauri/src/player.rs`) runs `ani-cli` in a capture-only mode and hands the resolved stream to either the in-app loopback proxy (`player_play_embedded`) or a Toki-owned `mpv` process (`player_play`).

1. **Primary capture (`write_capture_player` + `run_ani_cli_capture`):**
   - Creates a per-run temp directory (`toki-ani-capture-<pid>-<ep>-<seq>`) so concurrent title/match variants do not collide.
   - Writes an executable `/bin/sh` script named `toki-capture-mpv` (the filename contains `"mpv"` so `ani-cli` emits `--referrer`, `--sub-file`, `--audio-file`, and `ani-skip` flags) that dumps `"$@"` line-by-line to `$TOKI_MPV_CAPTURE` (`args.txt`) and exits `0`.
   - Invokes `ani-cli` non-interactively with `stdin` null and piped stdout/stderr:

```bash
ANI_CLI_PLAYER="/tmp/toki-ani-capture-…/toki-capture-mpv" \
TOKI_MPV_CAPTURE="/tmp/toki-ani-capture-…/args.txt" \
ANI_CLI_NO_DETACH=1 \
ANI_CLI_EXIT_AFTER_PLAY=1 \
TERM=xterm-256color \
ani-cli \
  --no-detach \
  --exit-after-play \
  -q "$QUALITY" \
  -e "$EPISODE" \
  "$QUERY"
```

Add optional flags before `"$QUERY"`. Use `-S "$SELECT_NTH"` for a nonzero match index, `--dub` for dubbed audio, and `--skip` if intro skipping is enabled and `ani-skip` is on `PATH`.

2. **Debug fallback (`run_ani_cli_debug`):**
   - If `toki-capture-mpv` captures no stream URL, `player_resolve` falls back to `ANI_CLI_PLAYER=debug` (`code/src-tauri/src/player.rs`).
   - This fallback returns only what debug output exposes (stream/audio/subtitle URLs and optional quality label) **without** referrer or skip arguments (`referrer: None`, `mpv_extra_args: []`, `skip_applied: false`).
   - If both capture and debug fail and output reports an invalid episode, `find_max_provider_episode` binary-searches the highest episode the provider accepts via `run_ani_cli_debug`.

3. **Playback handoff:**
   - **In-app (default):** `player_play_embedded` stops any active external `mpv` session, starts the loopback HLS proxy (`stream_proxy::start_proxy`) to inject the CDN `Referer` and handle split audio/subtitles, and returns localhost playlist/subtitle URLs to `EmbeddedPlayer` (`hls.js`).
   - **External `mpv` (fallback):** `player_play` spawns `mpv` directly with `--input-ipc-server=<tmp>/toki-mpv-<pid>.sock`, `--force-window=yes`, `--keep-open=yes`, `--no-terminal`, `--idle=once`, a browser-like `--user-agent`, optional `--title`/`--force-media-title`, `--referrer` + derived `Origin` header, `--audio-file`, filtered `ani-skip` flags (`is_skip_flag`), optional `--start`, `--sub-file`, and `-- <url>`, waiting up to 5s for the IPC socket to appear.

Notes:

- **No `--` before the query.** `ani-cli` (verified 5.1.0) has no end-of-options handling: `--` is appended to the search text (`--+Frieren`), the site falls back to its popular list, and `-S 1` silently plays the wrong show (Attack on Titan). `player.rs` passes the query bare.
- Omit `-S` when the mapping has no nth (only if the query is unique enough that `ani-cli` won’t open a menu — if it still menus, the mapping is incomplete; force a confirm UI).
- `ani-cli` dies outright when `--skip` is set and `ani-skip` is missing, so `player_resolve` checks `find_on_path("ani-skip")` first and degrades to no-skip rather than failing the resolve.
- Env vars used on `ani-cli` resolve runs:

| Env | Use |
|-----|-----|
| `ANI_CLI_PLAYER` | Temporary `toki-capture-mpv` script on primary resolve; `debug` on fallback |
| `TOKI_MPV_CAPTURE` | Output path (`args.txt`) where `toki-capture-mpv` records the captured `mpv` argv |
| `ANI_CLI_NO_DETACH=1` | Paired with `--no-detach` so `ani-cli` stays synchronous until capture finishes |
| `ANI_CLI_EXIT_AFTER_PLAY=1` | Paired with `--exit-after-play` so `ani-cli` exits immediately after invoking the capture script |
| `TERM=xterm-256color` | Keeps a TTY-like `TERM` so `ani-cli` does not switch to `dmenu`/`rofi` |
| `ANI_CLI_PLAYER_FLAGS` | Not used by Toki — `player_play` spawns `mpv` directly with `--input-ipc-server` |
| `ANI_CLI_MODE` | Not set by Toki — audio is chosen per resolve via the `--dub` flag |

### Probe (onboarding / Settings)

```bash
command -v ani-cli && ani-cli -V
command -v mpv && mpv --version
command -v ani-skip   # optional; external mpv skip flags only (soft-degraded if missing)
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

1. Default query = AniList `title.english`, falling back to `userPreferred`, `romaji`, and `native` (`defaultQueryFromTitles` in `code/src/lib/player/matching.ts`). Ranked candidate generation (`titleQueryCandidates`) uses the same English-first precedence (`primary`, `title.english`, `title.userPreferred`, `title.romaji`, plus punctuation/season variants and filtered Latin synonyms).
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
  → player_resolve (ani-cli via toki-capture-mpv; ANI_CLI_PLAYER=debug fallback)
  → In-app (default): player_play_embedded → loopback HLS proxy → EmbeddedPlayer (hls.js + AniSkip API)
  → External (fallback): player_play → mpv (--input-ipc-server) → player_ipc Unix-socket JSON IPC polling
  → UI: resume sync | up-next | mark watched | retry / rematch on failure
```

**In-app playback & AniSkip**

- `MediaPage` (`code/src/pages/MediaPage.tsx`) queries skip timestamps via `useSkipTimes(media?.idMal, embed?.episode ?? null)` (`code/src/lib/player/aniskip.ts`, calling `https://api.aniskip.com/v2/skip-times/<malId>/<episode>` for `op`, `ed`, `mixed-op`, `mixed-ed`, and `recap`) and passes `skipTimes` and `autoSkip` into `EmbeddedPlayer`.
- `EmbeddedPlayer` (`code/src/components/EmbeddedPlayer.tsx`) runs `pickSegments(skipTimes, Math.round(duration))` (picking submissions whose `episodeLength` is within 20s of real duration) to render manual skip controls and perform one-shot automatic OP/ED/recap skipping.
- Resume position and completion come from `<video>` playback events (`onPosition`, up-next writeback, and explicit **Mark watched** / **+1**).

**External `mpv` & active JSON IPC**

- `player_play` (`code/src-tauri/src/player.rs`) spawns `mpv` directly with `--input-ipc-server=<tmp>/toki-mpv-<pid>.sock`.
- `ipc_send` and `player_ipc` (`code/src-tauri/src/player.rs`) exchange newline-delimited JSON commands over the Unix domain socket (2s read/write timeout).
- `player_ipc` and `ipc_send` reject all commands except `["cycle", "pause"]`, `["get_property", "time-pos"]`, `["get_property", "duration"]`, and `["get_property", "pause"]`. Each command must contain exactly two case-sensitive JSON strings.
- Frontend wrappers in `code/src/lib/player/api.ts` (`playerIpc`, `playerGetTimePos`, `playerGetDuration`) expose `mpv` JSON IPC queries to the UI.
- `MediaPage` polls `playerGetTimePos()` and `playerGetDuration()` every 15s (`MPV_POLL_MS`) while an external `mpv` session is active, and performs one final read inside `onStop()` before stopping the session, saving or clearing the resume point.
- **Non-Unix fallback:** On non-Unix platforms (Windows), `ipc_send` returns an error (`"mpv IPC on Windows is not wired yet"`), so IPC polling gracefully yields `null` until Windows named-pipe IPC is implemented.
- Always offer explicit **Mark watched** / **+1**; never auto-bump AniList progress on process exit code alone.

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
| Skip does nothing | In-app: missing `media.idMal`, 404, or no AniSkip submission within 20s of duration. External `mpv`: `ani-skip` missing from `PATH` or no skip flags emitted | In-app: plays normally with no skip button/auto-skip. External `mpv`: degrades cleanly to no-skip |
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
- Before launching ani-cli, Toki validates the title query and quality. Quality accepts `best`, `worst`, or a numeric resolution with an optional `p` suffix.
- The second-instance argument log strips URL credentials, queries and fragments. The original deep link still reaches the app.
- Watch together still does not share stream URLs between peers.

## Platform notes

| Platform | Notes |
|----------|--------|
| Linux | `mpv` + `ani-cli` on PATH; Flatpak mpv may need `flatpak_mpv` / docs |
| macOS | Default player in ani-cli may be iina; Toki should force `ANI_CLI_PLAYER=mpv` or iina explicitly |
| Windows | Expect Git Bash/WSL/scoop quirks; absolute `ani_cli_path` strongly recommended; `ipc_send` returns `"mpv IPC on Windows is not wired yet"` on non-Unix builds |

## Spike checklist (before building UI chrome)

1. Probe binaries on a dev machine.
2. `ANI_CLI_PLAYER=debug` one known title + episode; confirm URLs print.
3. Full play with `--no-detach --exit-after-play`; confirm Toki can wait and see exit.
4. Fail deliberately (bad query); confirm stderr/exit usable.
5. Record the exact argv that worked in this doc’s “Known-good examples” appendix (machine-specific, optional).

## Open engineering calls

1. Minimum watch duration before auto “played” (seconds).
2. ~~Whether early Player uses process-exit only, or mpv IPC~~ — shipped on Unix: `player_play` spawns `mpv` with `--input-ipc-server` and `MediaPage` polls `time-pos`/`duration` over `player_ipc`. Remaining gap: Windows named-pipe IPC (`ipc_send` currently errors on non-Unix).
3. Windows distribution story for ani-cli (document-only vs helper installer).
4. How hard to fail onboarding if Player is missing (Player optional vs required — also a product call in `features.md`).

## Related docs

- `features.md` — Player feature intent + Watch together product rules
- `stack.md` — Tauri shell, shell-out policy
- `progress.md` — implementation phase tracking
