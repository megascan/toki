/**
 * Search & browse: the filter model behind /search, kept in the URL so every
 * filtered view is linkable and survives back/forward.
 */

import { MEDIA_FIELDS } from "./api";
import { anilistRequest } from "./client";
import type { Media } from "./types";

export type Season = "WINTER" | "SPRING" | "SUMMER" | "FALL";
export type MediaStatusFilter =
  "RELEASING" | "FINISHED" | "NOT_YET_RELEASED" | "HIATUS" | "CANCELLED";
export type Country = "JP" | "KR" | "CN" | "TW";
export type OnListFilter = "hide" | "only";

export type BrowseSort =
  | "relevance"
  | "popularity"
  | "trending"
  | "score"
  | "favourites"
  | "newest"
  | "oldest"
  | "title"
  | "episodes";

export const SORTS: { key: BrowseSort; label: string; api: string[] }[] = [
  {
    key: "relevance",
    label: "Best match",
    api: ["SEARCH_MATCH", "POPULARITY_DESC"],
  },
  { key: "popularity", label: "Most popular", api: ["POPULARITY_DESC"] },
  {
    key: "trending",
    label: "Trending",
    api: ["TRENDING_DESC", "POPULARITY_DESC"],
  },
  {
    key: "score",
    label: "Highest rated",
    api: ["SCORE_DESC", "POPULARITY_DESC"],
  },
  { key: "favourites", label: "Most favourited", api: ["FAVOURITES_DESC"] },
  {
    key: "newest",
    label: "Newest",
    api: ["START_DATE_DESC", "POPULARITY_DESC"],
  },
  { key: "oldest", label: "Oldest", api: ["START_DATE", "POPULARITY_DESC"] },
  { key: "title", label: "Title A–Z", api: ["TITLE_ROMAJI"] },
  {
    key: "episodes",
    label: "Most episodes",
    api: ["EPISODES_DESC", "POPULARITY_DESC"],
  },
];

export const FORMATS: { value: string; label: string }[] = [
  { value: "TV", label: "TV" },
  { value: "TV_SHORT", label: "TV Short" },
  { value: "MOVIE", label: "Movie" },
  { value: "OVA", label: "OVA" },
  { value: "ONA", label: "ONA" },
  { value: "SPECIAL", label: "Special" },
  { value: "MUSIC", label: "Music" },
];

export const STATUSES: { value: MediaStatusFilter; label: string }[] = [
  { value: "RELEASING", label: "Airing" },
  { value: "FINISHED", label: "Finished" },
  { value: "NOT_YET_RELEASED", label: "Upcoming" },
  { value: "HIATUS", label: "On hiatus" },
  { value: "CANCELLED", label: "Cancelled" },
];

export const SEASONS: { value: Season; label: string }[] = [
  { value: "WINTER", label: "Winter" },
  { value: "SPRING", label: "Spring" },
  { value: "SUMMER", label: "Summer" },
  { value: "FALL", label: "Fall" },
];

export const COUNTRIES: { value: Country; label: string }[] = [
  { value: "JP", label: "Japan" },
  { value: "KR", label: "South Korea" },
  { value: "CN", label: "China" },
  { value: "TW", label: "Taiwan" },
];

export const SOURCES: { value: string; label: string }[] = [
  { value: "ORIGINAL", label: "Original" },
  { value: "MANGA", label: "Manga" },
  { value: "LIGHT_NOVEL", label: "Light novel" },
  { value: "WEB_NOVEL", label: "Web novel" },
  { value: "NOVEL", label: "Novel" },
  { value: "VISUAL_NOVEL", label: "Visual novel" },
  { value: "VIDEO_GAME", label: "Video game" },
  { value: "GAME", label: "Game" },
  { value: "WEB_MANGA", label: "Web manga" },
  { value: "MANHWA", label: "Manhwa" },
  { value: "COMIC", label: "Comic" },
  { value: "MULTIMEDIA_PROJECT", label: "Multimedia project" },
  { value: "PICTURE_BOOK", label: "Picture book" },
  { value: "LIVE_ACTION", label: "Live action" },
  { value: "OTHER", label: "Other" },
];

/** First year AniList has meaningful anime for. */
export const MIN_YEAR = 1940;
export const maxYear = () => new Date().getFullYear() + 2;

export type BrowseFilters = {
  q?: string;
  genres?: string[];
  xgenres?: string[];
  tags?: string[];
  xtags?: string[];
  formats?: string[];
  status?: MediaStatusFilter;
  season?: Season;
  yearFrom?: number;
  yearTo?: number;
  /** AniList average score, 0–100. */
  scoreMin?: number;
  epMin?: number;
  epMax?: number;
  country?: Country;
  source?: string;
  onList?: OnListFilter;
  adult?: boolean;
  sort?: BrowseSort;
};

// ─── URL (de)serialisation ──────────────────────────────────────────────────

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function strList(v: unknown): string[] | undefined {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const out = arr.filter(
    (x): x is string => typeof x === "string" && x.trim() !== "",
  );
  return out.length ? [...new Set(out)] : undefined;
}

function int(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

function oneOf<T extends string>(
  v: unknown,
  values: readonly T[],
): T | undefined {
  return typeof v === "string" && (values as readonly string[]).includes(v)
    ? (v as T)
    : undefined;
}

/** `validateSearch` for /search: drop anything malformed rather than erroring. */
export function parseBrowseFilters(
  raw: Record<string, unknown>,
): BrowseFilters {
  const f: BrowseFilters = {
    q: str(raw.q),
    genres: strList(raw.genres),
    xgenres: strList(raw.xgenres),
    tags: strList(raw.tags),
    xtags: strList(raw.xtags),
    formats: strList(raw.formats)?.filter((x) =>
      FORMATS.some((o) => o.value === x),
    ),
    status: oneOf(
      raw.status,
      STATUSES.map((s) => s.value),
    ),
    season: oneOf(
      raw.season,
      SEASONS.map((s) => s.value),
    ),
    yearFrom: int(raw.yearFrom, MIN_YEAR, maxYear()),
    yearTo: int(raw.yearTo, MIN_YEAR, maxYear()),
    scoreMin: int(raw.scoreMin, 1, 100),
    epMin: int(raw.epMin, 1, 5000),
    epMax: int(raw.epMax, 1, 5000),
    country: oneOf(
      raw.country,
      COUNTRIES.map((c) => c.value),
    ),
    source: oneOf(
      raw.source,
      SOURCES.map((s) => s.value),
    ),
    onList: oneOf(raw.onList, ["hide", "only"] as const),
    adult: raw.adult === true || raw.adult === "true" ? true : undefined,
    sort: oneOf(
      raw.sort,
      SORTS.map((s) => s.key),
    ),
  };
  if (f.formats && !f.formats.length) f.formats = undefined;
  return compact(f);
}

/** Drop empty keys so URLs stay short and equality checks are stable. */
export function compact(f: BrowseFilters): BrowseFilters {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) {
    if (v === undefined || v === "" || (Array.isArray(v) && v.length === 0))
      continue;
    out[k] = v;
  }
  return out as BrowseFilters;
}

/** Number of narrowing filters set (text query and sort excluded). */
export function activeFilterCount(f: BrowseFilters): number {
  const { q: _q, sort: _s, ...rest } = compact(f);
  return Object.keys(rest).length;
}

/** "relevance" only means something with a text query. */
export function effectiveSort(f: BrowseFilters): BrowseSort {
  if (f.sort && (f.sort !== "relevance" || f.q)) return f.sort;
  return f.q ? "relevance" : "popularity";
}

// ─── Seasons ────────────────────────────────────────────────────────────────

/** AniList seasons are calendar quarters: Winter = Jan–Mar … Fall = Oct–Dec. */
export function seasonOf(date = new Date()): { season: Season; year: number } {
  const order: Season[] = ["WINTER", "SPRING", "SUMMER", "FALL"];
  return {
    season: order[Math.floor(date.getMonth() / 3)],
    year: date.getFullYear(),
  };
}

export function nextSeason(date = new Date()): {
  season: Season;
  year: number;
} {
  const d = new Date(date.getFullYear(), date.getMonth() + 3, 1);
  return seasonOf(d);
}

export function seasonLabel(
  season: Season | string,
  year?: number | null,
): string {
  const s = season.charAt(0) + season.slice(1).toLowerCase();
  return year ? `${s} ${year}` : s;
}

// ─── Query ──────────────────────────────────────────────────────────────────

const BROWSE_QUERY = `
query Browse(
  $page: Int, $perPage: Int, $search: String, $sort: [MediaSort],
  $genre_in: [String], $genre_not_in: [String], $tag_in: [String], $tag_not_in: [String],
  $format_in: [MediaFormat], $status: MediaStatus, $season: MediaSeason, $seasonYear: Int,
  $startDate_greater: FuzzyDateInt, $startDate_lesser: FuzzyDateInt,
  $averageScore_greater: Int, $episodes_greater: Int, $episodes_lesser: Int,
  $countryOfOrigin: CountryCode, $source: MediaSource, $onList: Boolean, $isAdult: Boolean
) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { currentPage hasNextPage }
    media(
      type: ANIME, search: $search, sort: $sort,
      genre_in: $genre_in, genre_not_in: $genre_not_in, tag_in: $tag_in, tag_not_in: $tag_not_in,
      format_in: $format_in, status: $status, season: $season, seasonYear: $seasonYear,
      startDate_greater: $startDate_greater, startDate_lesser: $startDate_lesser,
      averageScore_greater: $averageScore_greater,
      episodes_greater: $episodes_greater, episodes_lesser: $episodes_lesser,
      countryOfOrigin: $countryOfOrigin, source: $source, onList: $onList, isAdult: $isAdult
    ) {
      ${MEDIA_FIELDS}
      popularity
      startDate { year month day }
      studios(isMain: true) { nodes { id name } }
    }
  }
}
`;

/** Filters → AniList variables. `undefined` keys are dropped by JSON, so AniList ignores them. */
export function browseVariables(
  f: BrowseFilters,
  page: number,
  perPage: number,
) {
  const sort = SORTS.find((s) => s.key === effectiveSort(f))!.api;
  const sameYear = f.yearFrom != null && f.yearFrom === f.yearTo;
  return {
    page,
    perPage,
    search: f.q?.trim() || undefined,
    sort,
    genre_in: f.genres,
    genre_not_in: f.xgenres,
    tag_in: f.tags,
    tag_not_in: f.xtags,
    format_in: f.formats,
    status: f.status,
    season: f.season,
    // A single year with a season means "that season", which is how AniList files it.
    seasonYear: sameYear && f.season ? f.yearFrom : undefined,
    // FuzzyDateInt is YYYYMMDD; bounds are exclusive.
    startDate_greater:
      f.yearFrom != null && !(sameYear && f.season)
        ? f.yearFrom * 10000
        : undefined,
    startDate_lesser:
      f.yearTo != null && !(sameYear && f.season)
        ? (f.yearTo + 1) * 10000
        : undefined,
    // `_greater` is exclusive; the UI means "at least".
    averageScore_greater: f.scoreMin != null ? f.scoreMin - 1 : undefined,
    episodes_greater: f.epMin != null ? f.epMin - 1 : undefined,
    episodes_lesser: f.epMax != null ? f.epMax + 1 : undefined,
    countryOfOrigin: f.country,
    source: f.source,
    onList:
      f.onList === "hide" ? false : f.onList === "only" ? true : undefined,
    isAdult: f.adult ? undefined : false,
  };
}

export type BrowsePage = { media: Media[]; page: number; hasNextPage: boolean };

export async function browseAnime(
  token: string | null,
  f: BrowseFilters,
  page = 1,
  perPage = 30,
): Promise<BrowsePage> {
  const data = await anilistRequest<{
    Page: {
      pageInfo: { currentPage: number; hasNextPage: boolean };
      media: Media[];
    };
  }>(BROWSE_QUERY, browseVariables(f, page, perPage), token);
  return {
    media: data.Page.media ?? [],
    page: data.Page.pageInfo.currentPage,
    hasNextPage: data.Page.pageInfo.hasNextPage,
  };
}

// ─── Genre & tag catalogue ─────────────────────────────────────────────────

export type TagInfo = {
  name: string;
  category: string;
  description: string | null;
  isAdult: boolean;
};

const CATALOGUE_QUERY = `
query Catalogue {
  GenreCollection
  MediaTagCollection { name category description isAdult }
}
`;

export async function fetchCatalogue(): Promise<{
  genres: string[];
  tags: TagInfo[];
}> {
  const data = await anilistRequest<{
    GenreCollection: string[];
    MediaTagCollection: TagInfo[];
  }>(CATALOGUE_QUERY, undefined, null);
  return {
    genres: data.GenreCollection ?? [],
    tags: data.MediaTagCollection ?? [],
  };
}

// ─── Category tiles ─────────────────────────────────────────────────────────

export type CategoryTile = {
  kind: "genre" | "tag";
  name: string;
  label: string;
};

const tile = (
  kind: CategoryTile["kind"],
  name: string,
  label = name,
): CategoryTile => ({ kind, name, label });

export const GENRE_TILES: CategoryTile[] = [
  "Action",
  "Adventure",
  "Comedy",
  "Drama",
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
].map((g) => tile("genre", g));

/** Hand-picked AniList tags (names must match MediaTagCollection exactly). */
export const THEME_TILES: CategoryTile[] = [
  tile("tag", "Isekai"),
  tile("tag", "Time Manipulation", "Time travel"),
  tile("tag", "Super Power", "Superpowers"),
  tile("tag", "Survival"),
  tile("tag", "Military"),
  tile("tag", "Cyberpunk"),
  tile("tag", "Space"),
  tile("tag", "Post-Apocalyptic"),
  tile("tag", "Vampire", "Vampires"),
  tile("tag", "Detective"),
  tile("tag", "Crime"),
  tile("tag", "Martial Arts"),
  tile("tag", "Samurai"),
  tile("tag", "Mythology"),
  tile("tag", "Magic"),
  tile("tag", "Video Games"),
  tile("tag", "Iyashikei", "Iyashikei (healing)"),
  tile("tag", "Coming of Age"),
  tile("tag", "Found Family"),
  tile("tag", "Revenge"),
  tile("tag", "Tragedy"),
  tile("tag", "School"),
  tile("tag", "Idol", "Idols"),
  tile("tag", "Food", "Food & cooking"),
  tile("tag", "Kaiju"),
  tile("tag", "Gore"),
  tile("tag", "Shounen"),
  tile("tag", "Seinen"),
  tile("tag", "Shoujo"),
  tile("tag", "Josei"),
];

/** A popular show in a category (for the category hover panel). */
export type CategoryShow = Pick<
  Media,
  "id" | "title" | "synonyms" | "coverImage"
>;
export type CategoryArt = {
  image: string | null;
  color: string | null;
  top: CategoryShow[];
};

/**
 * Artwork for every tile in one request (aliased Pages). Each tile takes the
 * most popular show not already used by an earlier tile, so they don't repeat.
 */
/**
 * Keyed `kind:name`. A plain object, not a Map: it's persisted as JSON (lib/query-cache.ts).
 * Fetched in batches: AniList caps a query's complexity at 500, and all tiles
 * with titles in one query come to ~650.
 */
export async function fetchCategoryArt(
  tiles: CategoryTile[],
  token: string | null = null,
): Promise<Record<string, CategoryArt>> {
  type Node = CategoryShow & { bannerImage: string | null };
  const BATCH = 16;
  const batches: CategoryTile[][] = [];
  for (let i = 0; i < tiles.length; i += BATCH)
    batches.push(tiles.slice(i, i + BATCH));
  const results = await Promise.all(
    batches.map((batch) => {
      const parts = batch.map(
        (t, i) =>
          `c${i}: Page(perPage: 6) { media(type: ANIME, ${t.kind}: ${JSON.stringify(t.name)}, sort: POPULARITY_DESC, isAdult: false) { id bannerImage title { romaji english native userPreferred } synonyms coverImage { large medium color } } }`,
      );
      return anilistRequest<Record<string, { media: Node[] }>>(
        `query CategoryArt {\n${parts.join("\n")}\n}`,
        undefined,
        token,
      );
    }),
  );
  // In tile order, so each tile's banner differs from the ones before it.
  const used = new Set<number>();
  const out: Record<string, CategoryArt> = {};
  batches.forEach((batch, b) => {
    batch.forEach((t, i) => {
      const media = results[b][`c${i}`]?.media ?? [];
      const pick =
        media.find((m) => !used.has(m.id) && m.bannerImage) ??
        media.find((m) => !used.has(m.id)) ??
        media[0];
      if (pick) used.add(pick.id);
      out[`${t.kind}:${t.name}`] = {
        image: pick?.bannerImage ?? pick?.coverImage.large ?? null,
        color: pick?.coverImage.color ?? null,
        top: media.slice(0, 4).map(({ id, title, synonyms, coverImage }) => ({
          id,
          title,
          synonyms,
          coverImage,
        })),
      };
    });
  });
  return out;
}
