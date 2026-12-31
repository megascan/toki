/**
 * Player frontend — hybrid B:
 * ani-cli resolves streams; default play is in-app (proxy + hls.js).
 * External mpv via IPC remains available as a fallback.
 * Stream URLs must never be written to durable storage.
 */

import { Store } from "@tauri-apps/plugin-store";
import { inRemote, remoteInvoke } from "@/lib/remote";
import { inTauri } from "@/lib/secrets";
import {
  chooseHit,
  EPISODE_SUFFIX,
  EXACT_MATCH,
  isWrongSeason,
  matchIndices,
  matchScore,
  onlyWrongSeason,
  pickBest,
  RANKED_WAVE,
  resolveRanked,
  titleQueryCandidates,
  type MatchTarget,
  type RankedCandidate,
  type SearchListing,
  type ListingInfo,
} from "@/lib/player/matching";

export { defaultQueryFromTitles, isWrongSeason, seasonOf, titleQueryCandidates } from "@/lib/player/matching";

export type BinStatus = {
  found: boolean;
  path?: string;
  version?: string;
};

export type PlayerProbeResult = {
  aniCli: BinStatus;
  mpv: BinStatus;
  fzf: BinStatus;
  aniSkip: BinStatus;
  ready: boolean;
};

export type ResolveResult = {
  url: string;
  subtitleUrl?: string;
  /** Separate audio playlist when the provider splits video and audio. */
  audioUrl?: string;
  /** Embed-site origin required by many HLS CDNs (mpv --referrer). */
  referrer?: string;
  /** Provider listing title ani-cli actually selected. */
  matchedTitle?: string;
  qualityLabel?: string;
  /** ani-skip mpv flags (chapters/script opts); only honored by external mpv. */
  mpvExtraArgs: string[];
  /** Skip was requested and ani-skip was installed to honor it. */
  skipApplied: boolean;
  ok: boolean;
  /** Which query / -S actually worked (for saving the title map). */
  usedQuery?: string;
  usedSelectNth?: number;
  /** Highest episode the provider accepted for this mapping, if discovered. */
  providerMax?: number;
};

export function providerMaxFromError(message: string): number | null {
  const m = message.match(/\[providerMax=(\d+)\]/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

type InvalidEpisodeCandidate = {
  query: string;
  selectNth: number;
  episode: number;
};

export class PlayerResolveError extends Error {
  providerMax: number | null;
  candidate?: InvalidEpisodeCandidate;
  constructor(message: string, candidate?: InvalidEpisodeCandidate) {
    super(message);
    this.name = "PlayerResolveError";
    this.providerMax = providerMaxFromError(message);
    this.candidate = candidate;
  }
}


export type PlaySession = {
  ipcPath: string;
  pid: number;
};

export type TitleMap = {
  anilistMediaId: number;
  aniCliQuery: string;
  aniCliSelectNth?: number;
  preferredQuality?: string;
  skipIntro?: boolean;
  /** Per-show audio override; unset = Settings → Watching preferences. */
  dub?: boolean;
};

const MAP_STORE = "toki-player-maps.json";
const MAP_PREFIX = "map:";
const LS_PREFIX = "toki:player:map:";

const NOT_FOUND: BinStatus = { found: false };

/** The desktop app, or a phone paired with it (server mode runs the same commands). */
function hasPlayer(): boolean {
  return inTauri() || inRemote();
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (inRemote()) return remoteInvoke<T>(cmd, args);
  if (!inTauri()) {
    throw new Error("Player commands require the desktop app (Tauri).");
  }
  const { invoke: inv } = await import("@tauri-apps/api/core");
  return inv<T>(cmd, args);
}

function asBin(raw: unknown): BinStatus {
  if (!raw || typeof raw !== "object") return NOT_FOUND;
  const o = raw as Record<string, unknown>;
  return {
    found: Boolean(o.found),
    path: typeof o.path === "string" ? o.path : undefined,
    version: typeof o.version === "string" ? o.version : undefined,
  };
}

export async function playerProbe(aniCliPath?: string): Promise<PlayerProbeResult> {
  if (!hasPlayer()) {
    return {
      aniCli: NOT_FOUND,
      mpv: NOT_FOUND,
      fzf: NOT_FOUND,
      aniSkip: NOT_FOUND,
      ready: false,
    };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("player_probe", {
      aniCliPath: inRemote() ? null : aniCliPath?.trim() || null,
    });
    const aniCli = asBin(raw.aniCli ?? raw.ani_cli);
    const mpv = asBin(raw.mpv);
    const fzf = asBin(raw.fzf);
    const aniSkip = asBin(raw.aniSkip ?? raw.ani_skip);
    const ready =
      typeof raw.ready === "boolean" ? raw.ready : aniCli.found && mpv.found && fzf.found;
    return { aniCli, mpv, fzf, aniSkip, ready };
  } catch {
    return {
      aniCli: NOT_FOUND,
      mpv: NOT_FOUND,
      fzf: NOT_FOUND,
      aniSkip: NOT_FOUND,
      ready: false,
    };
  }
}

export async function playerResolve(input: {
  query: string;
  episode: number;
  quality?: string;
  selectNth?: number;
  aniCliPath?: string;
  skip?: boolean;
  dub?: boolean;
  probeMaxEpisode?: boolean;
}): Promise<ResolveResult> {
  const raw = await invoke<Record<string, unknown>>("player_resolve", {
    args: {
      query: input.query,
      episode: input.episode,
      quality: input.quality ?? null,
      selectNth: input.selectNth ?? null,
      aniCliPath: inRemote() ? null : input.aniCliPath?.trim() || null,
      skip: input.skip ?? false,
      dub: input.dub ?? false,
      probeMaxEpisode: input.probeMaxEpisode ?? false,
    },
  });
  const str = (a: unknown, b?: unknown) =>
    typeof a === "string" ? a : typeof b === "string" ? b : undefined;
  return {
    url: String(raw.url ?? ""),
    subtitleUrl: str(raw.subtitleUrl, raw.subtitle_url),
    audioUrl: str(raw.audioUrl, raw.audio_url),
    referrer: str(raw.referrer),
    matchedTitle: str(raw.matchedTitle, raw.matched_title),
    qualityLabel: str(raw.qualityLabel, raw.quality_label),
    mpvExtraArgs: Array.isArray(raw.mpvExtraArgs)
      ? raw.mpvExtraArgs.filter((a): a is string => typeof a === "string")
      : [],
    skipApplied: Boolean(raw.skipApplied),
    ok: Boolean(raw.ok),
    usedQuery: input.query,
    usedSelectNth: input.selectNth,
  };
}

/** Search results are reused for a few minutes (dub → sub retry, next episode). */
const SEARCH_TTL_MS = 10 * 60_000;
const searchCache = new Map<string, { at: number; listings: Promise<SearchListing[]> }>();

/** The provider search ani-cli runs for `query` — every listing, with its `-S` number. */
export function playerSearch(query: string, aniCliPath?: string): Promise<SearchListing[]> {
  const effectivePath = inRemote() ? null : aniCliPath?.trim() || null;
  const key = `${effectivePath ?? ""}\n${query.trim().toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.listings;
  const listings = invoke<SearchListing[]>("player_search", {
    args: { query, aniCliPath: effectivePath },
  });
  searchCache.set(key, { at: Date.now(), listings });
  listings.catch(() => searchCache.delete(key));
  return listings;
}

export type FallbackInput = {
  primaryQuery: string;
  title?: MatchTarget;
  episode: number;
  quality?: string;
  selectNth?: number;
  aniCliPath?: string;
  skip?: boolean;
  dub?: boolean;
  /** Probe/report providerMax if every candidate fails with invalid episode. Defaults to true. */
  probeMaxOnFailure?: boolean;
  onAttempt?: (msg: string) => void;
};

function knownRankedEpisodeCount(
  ranked: RankedCandidate[],
  listingCounts: Map<string, number>,
  candidate: InvalidEpisodeCandidate,
  requestedEpisode: number,
): number | null {
  if (candidate.episode !== requestedEpisode) return null;
  const matched = ranked.find(
    (c) => c.query === candidate.query && c.selectNth === candidate.selectNth,
  );
  if (!matched) return null;
  const count = listingCounts.get(matched.id) ?? matched.episodes;
  return count != null && count > 0 && count < requestedEpisode ? count : null;
}

/**
 * Search every AniList title variant once, score every listing, and run
 * ani-cli only for the best few. An exact title match wins straight away;
 * otherwise the listing whose title best fits the AniList entry does.
 * Providers often index English better than romaji (and vice versa). If the
 * search itself is unavailable, falls back to blind `-S 1..3` runs.
 */
export async function playerResolveWithFallback(input: FallbackInput): Promise<ResolveResult> {
  const queries = titleQueryCandidates(input.title, input.primaryQuery);
  const target: MatchTarget = { ...(input.title ?? {}), episode: input.episode };
  const probeMaxOnFailure = input.probeMaxOnFailure ?? true;
  const run = (query: string, selectNth: number, episode = input.episode) =>
    playerResolve({
      query,
      episode,
      quality: input.quality,
      selectNth,
      aniCliPath: input.aniCliPath,
      skip: input.skip,
      dub: input.dub,
      probeMaxEpisode: false,
    }).then(
      (hit) => (hit.url ? hit : null),
      (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlayerResolveError(msg, { query, selectNth, episode });
      },
    );
  const errors = resolveErrors();
  let rankedCandidates: RankedCandidate[] = [];
  const listingCounts = new Map<string, number>();

  async function failResolve(played: (string | undefined)[]): Promise<ResolveResult> {
    const range = errors.range();
    if (range) {
      if (range.err.providerMax != null || !probeMaxOnFailure || !range.candidate) {
        throw range.err;
      }
      const knownMax = knownRankedEpisodeCount(
        rankedCandidates,
        listingCounts,
        range.candidate,
        input.episode,
      );
      if (knownMax != null) {
        throw new PlayerResolveError(
          `Episode ${input.episode} isn't on this stream listing. Provider only has episodes 1–${knownMax} for this title (AniList may list more — cour split or upload lag). Try ep ${knownMax} or lower. [providerMax=${knownMax}]`,
        );
      }
      try {
        const probed = await playerResolve({
          query: range.candidate.query,
          episode: range.candidate.episode,
          quality: input.quality,
          selectNth: range.candidate.selectNth,
          aniCliPath: input.aniCliPath,
          skip: input.skip,
          dub: input.dub,
          probeMaxEpisode: true,
        });
        if (probed.url) {
          return {
            ...probed,
            usedQuery: range.candidate.query,
            usedSelectNth: range.candidate.selectNth,
          };
        }
      } catch (probeErr) {
        const probeMsg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        const wrapped = new PlayerResolveError(probeMsg);
        if (wrapped.providerMax != null) throw wrapped;
      }
      throw range.err;
    }
    return errors.fail(played, target);
  }

  input.onAttempt?.(`Searching ${queries.length} title${queries.length === 1 ? "" : "s"}…`);

  const ranked = await resolveRanked({
    queries,
    target,
    pinned:
      input.selectNth && input.selectNth > 1
        ? { query: queries[0], selectNth: input.selectNth }
        : undefined,
    search: (q) => playerSearch(q, inRemote() ? undefined : input.aniCliPath),
    listing: (id) =>
      invoke<ListingInfo>("player_listing", {
        args: { id, aniCliPath: inRemote() ? null : input.aniCliPath?.trim() || null },
      }).then((info) => {
        if (typeof info.episodeCount === "number" && info.episodeCount > 0) {
          listingCounts.set(id, info.episodeCount);
        }
        return info;
      }),
    run,
    onError: errors.onError,
    onRanked: (c) => {
      rankedCandidates = c;
      input.onAttempt?.(`Trying the best ${Math.min(c.length, 3)} of ${c.length} matches…`);
    },
  });
  if (ranked.kind === "hit") {
    // A mapped episode (episode 0, a split cour's next part) played from another
    // listing than the show's own — don't remember that one as the show's match.
    if (ranked.mapping) return { ...ranked.hit, usedQuery: undefined, usedSelectNth: undefined };
    return { ...ranked.hit, usedQuery: ranked.query, usedSelectNth: ranked.selectNth };
  }
  if (ranked.kind === "miss" && ranked.numbering) {
    throw new Error(
      `“${ranked.numbering}” numbers this show's episodes differently from AniList, so episode ${input.episode} there may be another episode — open Match and pick the listing and episode by hand.`,
    );
  }
  if (ranked.kind === "miss") return await failResolve([ranked.wrongSeason ?? undefined]);

  // Search unavailable (provider changed, Cloudflare): try -S 1..3 blind in bounded waves.
  const nths = matchIndices(input.selectNth);
  // Blind runs are costly (one ani-cli each): only the main title spellings.
  const attempts = queries.slice(0, 6).flatMap((query) => nths.map((selectNth) => ({ query, selectNth })));
  input.onAttempt?.(
    `Searching ${queries.length} title${queries.length === 1 ? "" : "s"} × ${nths.length} matches…`,
  );
  const played: (string | undefined)[] = [];
  const waveHits: { hit: ResolveResult; index: number; matchedTitle?: string }[] = [];
  for (let start = 0; start < attempts.length; start += RANKED_WAVE) {
    const wave = attempts.slice(start, start + RANKED_WAVE);
    const tracked = wave.map(({ query, selectNth }) =>
      run(query, selectNth).then((hit) => (played.push(hit?.matchedTitle), hit)),
    );
    for (const r of tracked) r.catch(() => undefined);
    const chosen = await chooseHit(tracked, target, errors.onError);
    if (!chosen) continue;
    const index = start + chosen.index;
    if (
      chosen.hit.matchedTitle &&
      !isWrongSeason(chosen.hit.matchedTitle, target) &&
      matchScore(chosen.hit.matchedTitle, target) >= EXACT_MATCH
    ) {
      const { query, selectNth } = attempts[index];
      return { ...chosen.hit, usedQuery: query, usedSelectNth: selectNth };
    }
    waveHits.push({ hit: chosen.hit, index, matchedTitle: chosen.hit.matchedTitle });
  }
  const best = pickBest(waveHits, target);
  if (best) {
    const { query, selectNth } = attempts[best.index];
    return { ...best.hit, usedQuery: query, usedSelectNth: selectNth };
  }
  return await failResolve(played);
}

/** Failure bookkeeping shared by the ranked and blind paths. */
function resolveErrors() {
  let lastErr: Error | null = null;
  /** First "episode out of range" in priority order — the likely real listing's range. */
  let rangeErr: PlayerResolveError | null = null;
  let rangeCandidate: InvalidEpisodeCandidate | null = null;
  return {
    onError(e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const err = e instanceof PlayerResolveError ? e : new PlayerResolveError(msg);
      lastErr = err;
      // Out of range on *this* listing — which may be a movie or another season,
      // so keep looking; it only becomes the answer if nothing else plays.
      if (err.providerMax != null || /invalid episode|isn't on this stream listing/i.test(msg)) {
        if (!rangeErr) {
          rangeErr = err;
          rangeCandidate = err.candidate ?? null;
        }
        return;
      }
      // Broken install — other title variants would fail identically.
      if (/not found on PATH|not an executable|fzf not found/i.test(msg)) throw err;
    },
    range(): { err: PlayerResolveError; candidate: InvalidEpisodeCandidate | null } | null {
      return rangeErr ? { err: rangeErr, candidate: rangeCandidate } : null;
    },
    fail(played: (string | undefined)[], target: MatchTarget): never {
      if (rangeErr) throw rangeErr;
      const wrongSeason = onlyWrongSeason(played, target);
      if (wrongSeason) {
        throw new Error(
          `Only found “${wrongSeason.replace(EPISODE_SUFFIX, "")}”, which looks like a different season — open Match and set the query / Match # by hand.`,
        );
      }
      throw lastErr ?? new Error("Could not resolve a stream for any title variant.");
    },
  };
}

export type EmbeddedPlaySession = {
  playlistUrl: string;
  subtitleUrl?: string;
  port: number;
};

export async function playerPlay(input: {
  url: string;
  subtitleUrl?: string;
  audioUrl?: string;
  referrer?: string;
  title?: string;
  /** ani-skip flags from resolve (OP/ED skip). */
  mpvExtraArgs?: string[];
  /** Seconds to start at (continuing from the in-app player). */
  start?: number;
}): Promise<PlaySession> {
  const raw = await invoke<Record<string, unknown>>("player_play", {
    args: {
      url: input.url,
      subtitleUrl: input.subtitleUrl ?? null,
      audioUrl: input.audioUrl ?? null,
      referrer: input.referrer ?? null,
      title: input.title ?? null,
      mpvExtraArgs: input.mpvExtraArgs ?? [],
      start: input.start ?? null,
    },
  });
  return {
    ipcPath: String(raw.ipcPath ?? raw.ipc_path ?? ""),
    pid: Number(raw.pid ?? 0),
  };
}

/** In-app playback via loopback HLS proxy + hls.js (default path). */
export async function playerPlayEmbedded(input: {
  url: string;
  subtitleUrl?: string;
  audioUrl?: string;
  referrer?: string;
  title?: string;
}): Promise<EmbeddedPlaySession> {
  const raw = await invoke<Record<string, unknown>>("player_play_embedded", {
    args: {
      url: input.url,
      subtitleUrl: input.subtitleUrl ?? null,
      audioUrl: input.audioUrl ?? null,
      referrer: input.referrer ?? null,
      title: input.title ?? null,
    },
  });
  const playlistUrl = String(raw.playlistUrl ?? raw.playlist_url ?? "");
  if (!playlistUrl) throw new Error("No playlist URL from embed proxy");
  const sub =
    typeof raw.subtitleUrl === "string"
      ? raw.subtitleUrl
      : typeof raw.subtitle_url === "string"
        ? raw.subtitle_url
        : undefined;
  return {
    playlistUrl,
    subtitleUrl: sub,
    port: Number(raw.port ?? 0),
  };
}

export async function playerStop(): Promise<void> {
  if (!hasPlayer()) return;
  try {
    await invoke("player_stop");
  } catch {
    // ignore
  }
}

export type MpvIpcCommand =
  | ["cycle", "pause"]
  | ["get_property", "time-pos" | "duration" | "pause"];

export async function playerIpc(command: MpvIpcCommand): Promise<unknown> {
  const raw = await invoke<{ raw: unknown }>("player_ipc", {
    args: { command },
  });
  return raw.raw;
}

export async function playerSessionActive(): Promise<boolean> {
  if (!hasPlayer()) return false;
  try {
    return await invoke<boolean>("player_session_active");
  } catch {
    return false;
  }
}

/** Convenience helpers over IPC. */
export async function playerGetTimePos(): Promise<number | null> {
  try {
    const res = (await playerIpc(["get_property", "time-pos"])) as {
      data?: number;
      error?: string;
    };
    return typeof res?.data === "number" ? res.data : null;
  } catch {
    return null;
  }
}

export async function playerGetDuration(): Promise<number | null> {
  try {
    const res = (await playerIpc(["get_property", "duration"])) as {
      data?: number;
      error?: string;
    };
    return typeof res?.data === "number" ? res.data : null;
  } catch {
    return null;
  }
}

// ─── Title map (no stream URLs) ─────────────────────────────────────────────

type MapStore = Pick<Store, "get" | "set" | "save">;

/** On a paired phone, title maps live on the computer so both stay in sync. */
const remoteMapStore: MapStore = {
  get: <T>(key: string) => remoteInvoke<T | null>("maps_get", { key }).then((v) => v ?? undefined),
  set: (key, value) => remoteInvoke("maps_set", { key, value }),
  save: async () => {},
};

async function mapStore(): Promise<MapStore | null> {
  if (inRemote()) return remoteMapStore;
  if (!inTauri()) return null;
  return Store.load(MAP_STORE);
}

export async function getTitleMap(mediaId: number): Promise<TitleMap | null> {
  try {
    const store = await mapStore();
    if (!store) {
      const raw = localStorage.getItem(LS_PREFIX + mediaId);
      if (!raw) return null;
      return JSON.parse(raw) as TitleMap;
    }
    return (await store.get<TitleMap>(MAP_PREFIX + mediaId)) ?? null;
  } catch {
    return null;
  }
}

export async function setTitleMap(map: TitleMap): Promise<void> {
  try {
    const store = await mapStore();
    if (!store) {
      localStorage.setItem(LS_PREFIX + map.anilistMediaId, JSON.stringify(map));
      return;
    }
    await store.set(MAP_PREFIX + map.anilistMediaId, map);
    await store.save();
  } catch {
    // best-effort
  }
}

// ─── Player settings ────────────────────────────────────────────────────────

export type PlayerSettings = {
  /** Absolute ani-cli path; blank = resolve from PATH. */
  aniCliPath?: string;
};

const SETTINGS_KEY = "settings";
const LS_SETTINGS = "toki:player:settings";

export async function getPlayerSettings(): Promise<PlayerSettings> {
  try {
    const store = await mapStore();
    if (!store) {
      const raw = localStorage.getItem(LS_SETTINGS);
      return raw ? (JSON.parse(raw) as PlayerSettings) : {};
    }
    return (await store.get<PlayerSettings>(SETTINGS_KEY)) ?? {};
  } catch {
    return {};
  }
}

export async function setPlayerSettings(settings: PlayerSettings): Promise<void> {
  const store = await mapStore();
  if (!store) {
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    return;
  }
  await store.set(SETTINGS_KEY, settings);
  await store.save();
}
