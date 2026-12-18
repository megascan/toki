/**
 * Taste → recommendation engine, ported from animewatch (src/lib/tags.ts +
 * scan constants). Pure functions only — no fetching, no storage — so the
 * scoring is identical wherever it runs.
 *
 * Inputs must use AniList's POINT_10_DECIMAL score format (0–10, 0 = unscored);
 * the taste query requests it explicitly so 100-point accounts weigh the same.
 */
import type { FuzzyDate } from "@/lib/anilist/types";

/** A candidate needs at least this summed match to be recommended. */
export const MIN_MATCH_SCORE = 1.5;
/** Most picks surfaced per scan. */
export const MAX_PICKS_PER_SCAN = 15;
/** Candidate pages fetched per media status (RELEASING / NOT_YET_RELEASED). */
export const MAX_PAGES_PER_STATUS = 3;
export const CANDIDATES_PER_PAGE = 50;

export type MediaTag = {
  name: string;
  rank: number | null;
  isMediaSpoiler: boolean | null;
  /** AniList tag category, e.g. "Setting-Universe", "Cast-Main Cast" (taste model only). */
  category?: string | null;
};

export type TagWeight = {
  tagName: string;
  weight: number;
  count: number;
};

export type ProfileEntry = {
  /** POINT_10_DECIMAL; null/0 = unscored. */
  score: number | null;
  progress: number | null;
  status: string;
  media: { episodes: number | null; tags: MediaTag[] | null } | null;
};

/**
 * How much this list entry counts toward taste.
 * - COMPLETED / REPEATING → full (1)
 * - CURRENT → scales with progress/episodes (or soft ramp if total unknown)
 * - else → 0
 */
export function entryProgressFactor(entry: ProfileEntry): number {
  const status = entry.status.toUpperCase();
  if (status === "COMPLETED" || status === "REPEATING") return 1;
  if (status !== "CURRENT") return 0;

  const progress = entry.progress ?? 0;
  if (progress <= 0) return 0;

  const total = entry.media?.episodes;
  if (typeof total === "number" && total > 0) {
    // 1 ep of 12 ≈ 0.15 floor so early watches still count a little
    const raw = progress / total;
    return Math.min(1, Math.max(0.12, raw));
  }

  // Ongoing / unknown length: ramp toward 0.8 over ~16 eps
  return Math.min(0.8, 0.12 + progress / 16);
}

/** Weight tags by score × rank × progress across the taste list; keep the top N. */
export function buildTagProfile(
  entries: ProfileEntry[],
  options: { minTagRank: number; topN: number },
): TagWeight[] {
  const map = new Map<string, { weight: number; count: number }>();

  for (const entry of entries) {
    const media = entry.media;
    if (!media?.tags) continue;

    const progressFactor = entryProgressFactor(entry);
    if (progressFactor <= 0) continue;

    const scoreBoost =
      typeof entry.score === "number" && entry.score > 0 ? entry.score / 10 : 1;

    for (const tag of media.tags) {
      if (!tag.name) continue;
      if (tag.isMediaSpoiler) continue;
      if ((tag.rank ?? 0) < options.minTagRank) continue;

      const rankFactor = (tag.rank ?? options.minTagRank) / 100;
      const add = scoreBoost * rankFactor * progressFactor;
      const prev = map.get(tag.name) ?? { weight: 0, count: 0 };
      map.set(tag.name, {
        weight: prev.weight + add,
        count: prev.count + 1,
      });
    }
  }

  return [...map.entries()]
    .map(([tagName, v]) => ({
      tagName,
      weight: Math.round(v.weight * 100) / 100,
      count: v.count,
    }))
    .sort((a, b) => b.weight - a.weight || b.count - a.count)
    .slice(0, options.topN);
}

/** Sum of (profile weight × candidate tag rank) over shared tags. */
export function scoreMediaAgainstProfile(
  media: { tags: MediaTag[] | null },
  profile: TagWeight[],
  minTagRank: number,
): { score: number; matchedTags: string[] } {
  if (!media.tags?.length || profile.length === 0) {
    return { score: 0, matchedTags: [] };
  }

  const profileMap = new Map(profile.map((t) => [t.tagName, t.weight]));
  const matched: Array<{ name: string; weight: number }> = [];

  for (const tag of media.tags) {
    if (tag.isMediaSpoiler) continue;
    if ((tag.rank ?? 0) < minTagRank) continue;
    const weight = profileMap.get(tag.name);
    if (weight === undefined) continue;
    const rankFactor = (tag.rank ?? minTagRank) / 100;
    matched.push({ name: tag.name, weight: weight * rankFactor });
  }

  matched.sort((a, b) => b.weight - a.weight);
  const score = matched.reduce((sum, m) => sum + m.weight, 0);
  return {
    score: Math.round(score * 100) / 100,
    matchedTags: matched.slice(0, 8).map((m) => m.name),
  };
}

/** Airing titles only count if they started within the lookback window. */
export function isWithinLookback(
  startDate: FuzzyDate | null | undefined,
  lookbackDays: number,
  now = new Date(),
): boolean {
  if (!startDate?.year) return true;
  const month = startDate.month ?? 1;
  const day = startDate.day ?? 1;
  const start = new Date(Date.UTC(startDate.year, month - 1, day));
  const cutoff = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
  return start >= cutoff;
}

export type Scored<M> = { media: M; score: number; matchedTags: string[] };

/**
 * Rank candidates: drop anything listed or already recommended, keep matches
 * ≥ MIN_MATCH_SCORE with at least one shared tag, best first, capped.
 */
export function rankCandidates<
  M extends { id: number; tags: MediaTag[] | null },
>(
  candidates: M[],
  profile: TagWeight[],
  options: { minTagRank: number; excludeIds: Set<number>; limit?: number },
): Scored<M>[] {
  const scored: Scored<M>[] = [];
  for (const media of candidates) {
    if (options.excludeIds.has(media.id)) continue;
    const { score, matchedTags } = scoreMediaAgainstProfile(
      media,
      profile,
      options.minTagRank,
    );
    if (score < MIN_MATCH_SCORE || matchedTags.length === 0) continue;
    scored.push({ media, score, matchedTags });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, options.limit ?? MAX_PICKS_PER_SCAN);
}
