import { useQuery } from "@tanstack/react-query";

/**
 * OP/ED/recap timestamps from AniSkip (the same source ani-skip feeds mpv).
 * Keyed by MAL id; AniList exposes it as `idMal`.
 */

const API = "https://api.aniskip.com/v2/skip-times";
const TYPES = ["op", "ed", "mixed-op", "mixed-ed", "recap"] as const;

type SkipType = (typeof TYPES)[number];
export type SkipKind = "intro" | "credits" | "recap";

export type SkipTime = {
  type: SkipType;
  start: number;
  end: number;
  /** Length of the encode the timestamps were submitted against (0 = unknown). */
  episodeLength: number;
};

export type SkipSegment = {
  id: string;
  kind: SkipKind;
  start: number;
  end: number;
};

type ApiResult = {
  found: boolean;
  results?: {
    interval: { startTime: number; endTime: number };
    skipType: SkipType;
    skipId: string;
    episodeLength: number;
  }[];
};

const ANISKIP_TIMEOUT_MS = 8_000;

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  const ctrl = new AbortController();
  const abort = (s: AbortSignal) => ctrl.abort(s.reason);
  if (signal.aborted) abort(signal);
  else if (timeout.aborted) abort(timeout);
  else {
    signal.addEventListener("abort", () => abort(signal), { once: true });
    timeout.addEventListener("abort", () => abort(timeout), { once: true });
  }
  return ctrl.signal;
}

async function fetchSkipTimes(
  malId: number,
  episode: number,
  signal?: AbortSignal,
): Promise<SkipTime[]> {
  const qs = TYPES.map((t) => `types[]=${t}`).join("&");
  // episodeLength=0 returns every submission; we pick by real duration once the video loads.
  const res = await fetch(`${API}/${malId}/${episode}?${qs}&episodeLength=0`, {
    signal: withTimeout(signal, ANISKIP_TIMEOUT_MS),
  });
  // 404 = nobody has submitted times for this episode yet; 429 = rate-limited, skip silently.
  if (res.status === 404 || res.status === 429) return [];
  if (!res.ok) throw new Error(`AniSkip ${res.status}`);
  const body = (await res.json()) as ApiResult;
  if (!body.found || !body.results) return [];
  return body.results.map((r) => ({
    type: r.skipType,
    start: r.interval.startTime,
    end: r.interval.endTime,
    episodeLength: r.episodeLength,
  }));
}

export function useSkipTimes(malId: number | null | undefined, episode: number | null) {
  return useQuery({
    queryKey: ["aniskip", malId, episode],
    queryFn: ({ signal }) => fetchSkipTimes(malId!, episode!, signal),
    enabled: malId != null && malId > 0 && episode != null && episode > 0,
    staleTime: Infinity,
    retry: 1,
  });
}

const KIND: Record<SkipType, SkipKind> = {
  op: "intro",
  "mixed-op": "intro",
  ed: "credits",
  "mixed-ed": "credits",
  recap: "recap",
};

/** Submissions for a different encode (e.g. with/without a preview) drift; ignore past this. */
const MAX_LENGTH_DRIFT = 20;

/**
 * One segment per kind, from the submission whose encode length best matches
 * the video we're actually playing. Plain op/ed beat mixed-* on ties.
 */
export function pickSegments(times: SkipTime[], duration: number): SkipSegment[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const best = new Map<SkipKind, { t: SkipTime; drift: number }>();
  for (const t of times) {
    const drift = t.episodeLength > 0 ? Math.abs(t.episodeLength - duration) : MAX_LENGTH_DRIFT;
    if (drift > MAX_LENGTH_DRIFT) continue;
    const kind = KIND[t.type];
    const cur = best.get(kind);
    const mixed = t.type.startsWith("mixed");
    if (!cur || drift < cur.drift || (drift === cur.drift && !mixed)) best.set(kind, { t, drift });
  }
  return [...best.entries()]
    .map(([kind, { t }]) => ({
      id: `${kind}:${t.start}`,
      kind,
      start: Math.max(0, t.start),
      end: Math.min(duration, t.end),
    }))
    .filter((s) => s.end - s.start > 1)
    .sort((a, b) => a.start - b.start);
}
