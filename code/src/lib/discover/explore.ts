/**
 * "Outside your usual" — the counterweight to the taste engine. Surfaces
 * well-regarded airing/upcoming shows from genres you rarely or never watch.
 * Toki-native (not part of the animewatch port). Pool = the scan's airing /
 * upcoming candidates plus top-rated standouts from a few rarely-watched
 * genres (a handful of extra requests). Pure functions.
 */
import {
  entryProgressFactor,
  scoreMediaAgainstProfile,
  type TagWeight,
} from "./engine";
import type { CandidateMedia, TasteNode } from "./fetch";

/** A genre counts as "rarely watched" below this share of your taste list. */
export const UNFAMILIAR_SHARE = 0.1;
/** AniList average score (%) a show needs to be worth stepping outside for. */
export const MIN_QUALITY = 70;
export const MAX_EXPLORE = 10;
/** Keep one unfamiliar genre from filling the whole shelf. */
const MAX_PER_GENRE = 2;

/** AniList's fixed genre set (Hentai omitted — never explored). */
export const ANILIST_GENRES = [
  "Action",
  "Adventure",
  "Comedy",
  "Drama",
  "Ecchi",
  "Fantasy",
  "Horror",
  "Mahou Shoujo",
  "Mecha",
  "Music",
  "Mystery",
  "Psychological",
  "Romance",
  "Sci-Fi",
  "Slice of Life",
  "Sports",
  "Supernatural",
  "Thriller",
];
/** Genres queried for standouts per scan. */
export const GENRES_PER_SCAN = 4;

/**
 * Which rarely-watched genres to pull standouts from this scan: the least
 * watched first, rotated by day so the shelf changes over time.
 */
export function pickExploreGenres(
  shares: Map<string, number>,
  options: { includeAdult: boolean; day?: number },
): string[] {
  const pool = ANILIST_GENRES.filter(
    (g) => (shares.get(g) ?? 0) < UNFAMILIAR_SHARE,
  )
    .filter((g) => options.includeAdult || g !== "Ecchi")
    .sort(
      (a, b) =>
        (shares.get(a) ?? 0) - (shares.get(b) ?? 0) || a.localeCompare(b),
    );
  if (pool.length <= GENRES_PER_SCAN) return pool;
  const day = options.day ?? Math.floor(Date.now() / 86_400_000);
  const start = day % pool.length;
  return Array.from(
    { length: GENRES_PER_SCAN },
    (_, k) => pool[(start + k) % pool.length],
  );
}

export type ExploreReason = {
  /** Unfamiliar genres this show leans on (most novel first). */
  genres: string[];
  /** True when none of them appear anywhere in your taste list. */
  brandNew: boolean;
};

/** Share of your watched titles (completed/watching/rewatching) that carry each genre. */
export function genreShares(taste: TasteNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  let total = 0;
  for (const entry of taste) {
    if (entryProgressFactor(entry) <= 0) continue;
    total += 1;
    for (const g of new Set(entry.media?.genres ?? []))
      counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  const shares = new Map<string, number>();
  if (total === 0) return shares;
  for (const [g, n] of counts) shares.set(g, n / total);
  return shares;
}

/**
 * Quality signal: AniList average score, or — for upcoming shows that have
 * none yet — "hyped" (top half of upcoming popularity) counts as the floor.
 */
function quality(
  media: CandidateMedia,
  upcomingPopularityMedian: number,
): number | null {
  if (media.averageScore != null) return media.averageScore;
  if (
    media.status === "NOT_YET_RELEASED" &&
    (media.popularity ?? 0) >= upcomingPopularityMedian
  ) {
    return MIN_QUALITY;
  }
  return null;
}

/**
 * Franchise key so one series can't fill the shelf ("Gintama°", "Gintama'",
 * "Gintama: THE FINAL" → "gintama"): text before ":", letters/digits only,
 * first three words (two would merge "Kimi no Na wa" with "Kimi no Suizou").
 */
export function franchiseKey(title: {
  romaji?: string | null;
  english?: string | null;
  userPreferred?: string | null;
}): string {
  const raw = (
    title.romaji ||
    title.english ||
    title.userPreferred ||
    ""
  ).split(":")[0];
  const words = raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9 ]+/g, "")
    .split(" ")
    .filter(Boolean);
  return words.slice(0, 3).join(" ");
}

/**
 * Taste-match ceiling for this scan: half the median For you pick score. The
 * engine's scores are unbounded sums, so an absolute cut-off would reject
 * anything sharing even one generic tag; relative to the picks, it only drops
 * shows that genuinely fit your taste. No picks → nothing fits strongly → no ceiling.
 */
export function matchCeiling(pickScores: number[]): number {
  if (!pickScores.length) return Infinity;
  return median(pickScores) / 2;
}

function median(values: number[]): number {
  if (!values.length) return Infinity;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function exploreCandidates(
  candidates: CandidateMedia[],
  taste: TasteNode[],
  options: {
    profile: TagWeight[];
    minTagRank: number;
    excludeIds: Set<number>;
    /** From matchCeiling(); shows matching your taste this well belong in For you. */
    matchCeiling: number;
    /** Off → never suggest Ecchi as "something new" (mirrors the adult setting). */
    includeAdult: boolean;
    limit?: number;
  },
): Array<{ media: CandidateMedia; quality: number; reason: ExploreReason }> {
  const shares = genreShares(taste);
  if (!shares.size) return [];
  const popMedian = median(
    candidates
      .filter((c) => c.status === "NOT_YET_RELEASED")
      .map((c) => c.popularity ?? 0),
  );

  const ranked = [];
  for (const media of candidates) {
    if (options.excludeIds.has(media.id)) continue;
    const genres = media.genres ?? [];
    if (!genres.length) continue;
    if (!options.includeAdult && genres.includes("Ecchi")) continue;

    // Must be genuinely outside your taste, not a near-miss of a For you pick.
    const { score } = scoreMediaAgainstProfile(
      media,
      options.profile,
      options.minTagRank,
    );
    if (score >= options.matchCeiling) continue;

    const novel = genres
      .filter((g) => (shares.get(g) ?? 0) < UNFAMILIAR_SHARE)
      .sort((a, b) => (shares.get(a) ?? 0) - (shares.get(b) ?? 0));
    if (!novel.length) continue;

    const q = quality(media, popMedian);
    if (q == null || q < MIN_QUALITY) continue;

    const novelty = novel.length / genres.length;
    ranked.push({
      media,
      quality: q,
      rank: (q / 100) * (0.6 + 0.4 * novelty),
      reason: {
        genres: novel.slice(0, 2),
        brandNew: novel.every((g) => !shares.has(g)),
      },
    });
  }

  ranked.sort((a, b) => b.rank - a.rank);
  const perGenre = new Map<string, number>();
  const franchises = new Set<string>();
  const out = [];
  for (const r of ranked) {
    const franchise = franchiseKey(r.media.title);
    if (franchise && franchises.has(franchise)) continue;
    const lead = r.reason.genres[0];
    const used = perGenre.get(lead) ?? 0;
    if (used >= MAX_PER_GENRE) continue;
    perGenre.set(lead, used + 1);
    if (franchise) franchises.add(franchise);
    out.push({ media: r.media, quality: r.quality, reason: r.reason });
    if (out.length >= (options.limit ?? MAX_EXPLORE)) break;
  }
  return out;
}

export function reasonText(reason: ExploreReason): string {
  const names = reason.genres.join(" & ");
  return reason.brandNew
    ? `${names} — new for you`
    : `You rarely watch ${names}`;
}
