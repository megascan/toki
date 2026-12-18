/**
 * Taste-model ranking for For you. Pure functions — vectors in, ranking out.
 *
 * A candidate's similarity is to its nearest shows on your list (not to one
 * averaged "taste" vector, which would blur mecha and iyashikei into neither),
 * weighted like the tag profile: score × how much of it you watched. The
 * nearest one becomes the "Because you watched…" reason.
 *
 * Similarity re-ranks tag matches rather than replacing them: against AniList
 * community recommendations (300 popular shows, sequels excluded), tags alone
 * beat embeddings alone (recall@10 0.39 vs 0.31), and tags + ~35% embedding
 * beat both (0.41, MRR 0.53 → 0.59). So candidates still need a tag match.
 */
import {
  MAX_PICKS_PER_SCAN,
  type MediaTag,
  MIN_MATCH_SCORE,
  scoreMediaAgainstProfile,
  type TagWeight,
} from "./engine";

export type TasteVector = {
  mediaId: number;
  title: string;
  /** entryProgressFactor × score boost — same weighting as the tag profile. */
  weight: number;
  vec: Float32Array;
};

export type Because = { mediaId: number; title: string };

/** Neighbours that count toward a candidate's similarity. */
export const NEIGHBOURS = 5;
/** Share of the blend given to similarity (the rest is the tag score). */
export const SIMILARITY_WEIGHT = 0.35;

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Mean of weight × cosine over the k best neighbours, plus the best one. */
export function tasteSimilarity(
  vec: Float32Array,
  taste: TasteVector[],
  k = NEIGHBOURS,
): { similarity: number; because: Because | null } {
  const scored = taste
    .filter((t) => t.weight > 0)
    .map((t) => ({ t, s: t.weight * dot(vec, t.vec) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, k);
  if (!scored.length) return { similarity: 0, because: null };
  const similarity = scored.reduce((sum, x) => sum + x.s, 0) / k;
  const best = scored[0].t;
  return { similarity, because: { mediaId: best.mediaId, title: best.title } };
}

/** Each value's rank in the list as 0 (lowest) … 1 (highest); ties share a rank. */
export function percentiles(values: number[]): number[] {
  if (values.length < 2) return values.map(() => 1);
  const sorted = [...values].sort((a, b) => a - b);
  return values.map((v) => {
    // Index of the first element > v, minus one → last position of v.
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    return (lo - 1) / (sorted.length - 1);
  });
}

export type Blended<M> = {
  media: M;
  /** Tag match (engine.ts scale) — kept so "Outside your usual" still has its ceiling. */
  score: number;
  matchedTags: string[];
  similarity: number;
  because: Because | null;
  /** 0–1: tag and similarity percentiles, weighted by SIMILARITY_WEIGHT. */
  blend: number;
};

export function blendRank<M extends { id: number; tags: MediaTag[] | null }>(
  candidates: Array<{ media: M; vec: Float32Array }>,
  profile: TagWeight[],
  taste: TasteVector[],
  options: { minTagRank: number; excludeIds: Set<number>; limit?: number },
): Blended<M>[] {
  const pool = candidates.filter((c) => !options.excludeIds.has(c.media.id));
  const rows = pool.map(({ media, vec }) => ({
    media,
    ...scoreMediaAgainstProfile(media, profile, options.minTagRank),
    ...tasteSimilarity(vec, taste),
  }));
  const tagPct = percentiles(rows.map((r) => r.score));
  const simPct = percentiles(rows.map((r) => r.similarity));

  return rows
    .map((r, i) => ({
      ...r,
      blend:
        (1 - SIMILARITY_WEIGHT) * tagPct[i] + SIMILARITY_WEIGHT * simPct[i],
    }))
    .filter((r) => r.score >= MIN_MATCH_SCORE && r.matchedTags.length > 0)
    .sort((a, b) => b.blend - a.blend)
    .slice(0, options.limit ?? MAX_PICKS_PER_SCAN);
}
