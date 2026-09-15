/**
 * Player frontend — hybrid B:
 * ani-cli resolves streams; default play is in-app (proxy + hls.js).
 * External mpv via IPC remains available as a fallback.
 * Stream URLs must never be written to durable storage.
 */

import { Store } from "@tauri-apps/plugin-store";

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
  /** Embed-site origin required by many HLS CDNs (mpv --referrer). */
  referrer?: string;
  /** Provider listing title ani-cli actually selected. */
  matchedTitle?: string;
  qualityLabel?: string;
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

export class PlayerResolveError extends Error {
  providerMax: number | null;
  constructor(message: string) {
    super(message);
    this.name = "PlayerResolveError";
    this.providerMax = providerMaxFromError(message);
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
};

const MAP_STORE = "toki-player-maps.json";
const MAP_PREFIX = "map:";
const LS_PREFIX = "toki:player:map:";

const NOT_FOUND: BinStatus = { found: false };

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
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

export async function playerProbe(): Promise<PlayerProbeResult> {
  if (!isTauri()) {
    return {
      aniCli: NOT_FOUND,
      mpv: NOT_FOUND,
      fzf: NOT_FOUND,
      aniSkip: NOT_FOUND,
      ready: false,
    };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("player_probe");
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
}): Promise<ResolveResult> {
  const raw = await invoke<Record<string, unknown>>("player_resolve", {
    args: {
      query: input.query,
      episode: input.episode,
      quality: input.quality ?? null,
      selectNth: input.selectNth ?? null,
      aniCliPath: input.aniCliPath ?? null,
    },
  });
  const str = (a: unknown, b?: unknown) =>
    typeof a === "string" ? a : typeof b === "string" ? b : undefined;
  return {
    url: String(raw.url ?? ""),
    subtitleUrl: str(raw.subtitleUrl, raw.subtitle_url),
    referrer: str(raw.referrer),
    matchedTitle: str(raw.matchedTitle, raw.matched_title),
    qualityLabel: str(raw.qualityLabel, raw.quality_label),
    ok: Boolean(raw.ok),
    usedQuery: input.query,
    usedSelectNth: input.selectNth,
  };
}

/**
 * Try primary query, then alternate AniList titles and a few -S indices.
 * Providers often index English better than romaji (and vice versa).
 */
export async function playerResolveWithFallback(input: {
  primaryQuery: string;
  title?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
    userPreferred?: string | null;
  };
  episode: number;
  quality?: string;
  selectNth?: number;
  onAttempt?: (msg: string) => void;
}): Promise<ResolveResult> {
  const queries = titleQueryCandidates(input.title, input.primaryQuery);
  const nthStart = input.selectNth && input.selectNth > 0 ? input.selectNth : 1;
  const nths = Array.from(new Set([nthStart, 1, 2, 3])).filter((n) => n >= 1 && n <= 8);

  let lastErr: Error | null = null;
  for (const query of queries) {
    for (const selectNth of nths) {
      input.onAttempt?.(
        selectNth === 1 ? `Trying “${query}”…` : `Trying “${query}” (#${selectNth})…`,
      );
      try {
        const hit = await playerResolve({
          query,
          episode: input.episode,
          quality: input.quality,
          selectNth,
        });
        if (hit.url) {
          return { ...hit, usedQuery: query, usedSelectNth: selectNth };
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const err = new PlayerResolveError(msg);
        lastErr = err;
        // Provider range known — don't thrash other titles for a too-high ep.
        if (err.providerMax != null || /invalid episode|isn't on this stream listing/i.test(msg)) {
          throw err;
        }
      }
    }
  }
  throw lastErr ?? new Error("Could not resolve a stream for any title variant.");
}

export type EmbeddedPlaySession = {
  playlistUrl: string;
  subtitleUrl?: string;
  port: number;
};

export async function playerPlay(input: {
  url: string;
  subtitleUrl?: string;
  referrer?: string;
  title?: string;
}): Promise<PlaySession> {
  const raw = await invoke<Record<string, unknown>>("player_play", {
    args: {
      url: input.url,
      subtitleUrl: input.subtitleUrl ?? null,
      referrer: input.referrer ?? null,
      title: input.title ?? null,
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
  referrer?: string;
  title?: string;
}): Promise<EmbeddedPlaySession> {
  const raw = await invoke<Record<string, unknown>>("player_play_embedded", {
    args: {
      url: input.url,
      subtitleUrl: input.subtitleUrl ?? null,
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
  if (!isTauri()) return;
  try {
    await invoke("player_stop");
  } catch {
    // ignore
  }
}

export async function playerIpc(command: unknown[]): Promise<unknown> {
  const raw = await invoke<{ raw: unknown }>("player_ipc", {
    args: { command },
  });
  return raw.raw;
}

export async function playerSessionActive(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    return await invoke<boolean>("player_session_active");
  } catch {
    return false;
  }
}

/** Convenience helpers over IPC. */
export async function playerTogglePause(): Promise<void> {
  await playerIpc(["cycle", "pause"]);
}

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

export async function playerGetPaused(): Promise<boolean | null> {
  try {
    const res = (await playerIpc(["get_property", "pause"])) as {
      data?: boolean;
    };
    return typeof res?.data === "boolean" ? res.data : null;
  } catch {
    return null;
  }
}

// ─── Title map (no stream URLs) ─────────────────────────────────────────────

async function mapStore(): Promise<Store | null> {
  if (!isTauri()) return null;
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

export function defaultQueryFromTitles(title: {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
  userPreferred?: string | null;
}): string {
  return (
    title.english?.trim() ||
    title.userPreferred?.trim() ||
    title.romaji?.trim() ||
    title.native?.trim() ||
    ""
  );
}

export function titleQueryCandidates(
  title:
    | {
        romaji?: string | null;
        english?: string | null;
        native?: string | null;
        userPreferred?: string | null;
      }
    | undefined,
  primary?: string,
): string[] {
  const raw = [
    primary?.trim(),
    title?.english?.trim(),
    title?.userPreferred?.trim(),
    title?.romaji?.trim(),
    title?.english?.replace(/\s*Season\s+\d+/i, "").trim(),
    title?.romaji?.replace(/\s*\d+(st|nd|rd|th)\s+Season/i, "").trim(),
  ].filter((s): s is string => Boolean(s && s.length >= 2));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of raw) {
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
  }
  return out;
}
