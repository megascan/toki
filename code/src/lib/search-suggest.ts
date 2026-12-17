/**
 * Turns what you type in the toolbar search into Browse filters: genres and
 * themes (AniList tags, with friendly aliases), seasons ("fall 2024", "this
 * season"), years and decades ("2019", "90s"), formats ("movies") and airing
 * status ("upcoming") — and combinations of them ("isekai 2024", "romance
 * movies"). Pure; QuickSearch turns each suggestion into a Browse link.
 */
import {
  type BrowseFilters,
  GENRE_TILES,
  type MediaStatusFilter,
  MIN_YEAR,
  maxYear,
  nextSeason,
  type Season,
  seasonLabel,
  seasonOf,
  type TagInfo,
  THEME_TILES,
} from "@/lib/anilist/browse";
import { CATEGORY_BLURBS } from "@/lib/anilist/categories";

export type SuggestionKind =
  "genre" | "theme" | "season" | "year" | "format" | "status" | "combo";

export type FilterSuggestion = {
  key: string;
  kind: SuggestionKind;
  label: string;
  /** Short type label shown at the right ("Genre", "Season" …). */
  detail: string;
  description?: string;
  filters: BrowseFilters;
  /** The query names this exactly (or is a season / year / combination) — rank it above titles. */
  strong: boolean;
};

/** Words people type for a category that isn't its AniList name. */
const ALIASES: Record<string, string> = {
  "time travel": "Time Manipulation",
  "time loop": "Time Manipulation",
  "time loops": "Time Manipulation",
  superpowers: "Super Power",
  "super powers": "Super Power",
  powers: "Super Power",
  cooking: "Food",
  robots: "Mecha",
  robot: "Mecha",
  "giant robots": "Mecha",
  "magical girl": "Mahou Shoujo",
  "magical girls": "Mahou Shoujo",
  scifi: "Sci-Fi",
  "sci fi": "Sci-Fi",
  "science fiction": "Sci-Fi",
  sol: "Slice of Life",
  healing: "Iyashikei",
  comfy: "Iyashikei",
  cozy: "Iyashikei",
  vampires: "Vampire",
  idols: "Idol",
  detectives: "Detective",
  gaming: "Video Games",
  games: "Video Games",
  apocalypse: "Post-Apocalyptic",
  "post apocalyptic": "Post-Apocalyptic",
  "found family": "Found Family",
  monsters: "Kaiju",
  romcom: "Romance",
  scary: "Horror",
  funny: "Comedy",
  sad: "Tragedy",
  "coming-of-age": "Coming of Age",
};

const SEASON_WORDS: Record<string, Season> = {
  winter: "WINTER",
  spring: "SPRING",
  summer: "SUMMER",
  fall: "FALL",
  autumn: "FALL",
};

const FORMAT_WORDS: Record<string, { value: string; label: string }> = {
  movie: { value: "MOVIE", label: "Movies" },
  movies: { value: "MOVIE", label: "Movies" },
  film: { value: "MOVIE", label: "Movies" },
  films: { value: "MOVIE", label: "Movies" },
  tv: { value: "TV", label: "TV series" },
  series: { value: "TV", label: "TV series" },
  ova: { value: "OVA", label: "OVAs" },
  ovas: { value: "OVA", label: "OVAs" },
  ona: { value: "ONA", label: "ONAs" },
  onas: { value: "ONA", label: "ONAs" },
  special: { value: "SPECIAL", label: "Specials" },
  specials: { value: "SPECIAL", label: "Specials" },
  short: { value: "TV_SHORT", label: "Shorts" },
  shorts: { value: "TV_SHORT", label: "Shorts" },
};

const STATUS_WORDS: Record<
  string,
  { value: MediaStatusFilter; label: string }
> = {
  airing: { value: "RELEASING", label: "Airing now" },
  ongoing: { value: "RELEASING", label: "Airing now" },
  releasing: { value: "RELEASING", label: "Airing now" },
  upcoming: { value: "NOT_YET_RELEASED", label: "Upcoming" },
  unreleased: { value: "NOT_YET_RELEASED", label: "Upcoming" },
  announced: { value: "NOT_YET_RELEASED", label: "Upcoming" },
  finished: { value: "FINISHED", label: "Finished airing" },
};

/** Filler words that shouldn't count as part of a category name. */
const STOPWORDS = new Set([
  "anime",
  "shows",
  "show",
  "from",
  "in",
  "of",
  "the",
  "and",
  "with",
]);

const SEASON_ORDER: Season[] = ["WINTER", "SPRING", "SUMMER", "FALL"];

/** The current season if it's this one, otherwise its next occurrence. */
function nearestYearFor(season: Season, now = new Date()): number {
  const cur = seasonOf(now);
  return SEASON_ORDER.indexOf(season) >= SEASON_ORDER.indexOf(cur.season)
    ? cur.year
    : cur.year + 1;
}

type Facets = {
  season?: Season;
  yearFrom?: number;
  yearTo?: number;
  format?: { value: string; label: string };
  status?: { value: MediaStatusFilter; label: string };
};

/** Pull season / year / decade / format / status words out of the query; what's left may name a category. */
export function parseFacets(
  query: string,
  now = new Date(),
): { facets: Facets; rest: string } {
  let text = ` ${query.toLowerCase().replace(/\s+/g, " ").trim()} `;
  const f: Facets = {};
  const take = (re: RegExp) => {
    const m = text.match(re);
    if (m) text = text.replace(m[0], " ");
    return m;
  };

  if (take(/ this season /))
    Object.assign(
      f,
      ((s) => ({ season: s.season, yearFrom: s.year, yearTo: s.year }))(
        seasonOf(now),
      ),
    );
  else if (take(/ next season /))
    Object.assign(
      f,
      ((s) => ({ season: s.season, yearFrom: s.year, yearTo: s.year }))(
        nextSeason(now),
      ),
    );

  const rest: string[] = [];
  for (const tok of text.trim().split(" ").filter(Boolean)) {
    const year = /^\d{4}$/.test(tok) ? Number(tok) : NaN;
    const decade = tok.match(/^(?:(19|20))?(\d)0s$/);
    if (SEASON_WORDS[tok] && !f.season) f.season = SEASON_WORDS[tok];
    else if (year >= MIN_YEAR && year <= maxYear() && f.yearFrom == null)
      f.yearFrom = f.yearTo = year;
    else if (decade && f.yearFrom == null) {
      const d = Number(decade[2]);
      const century = decade[1]
        ? Number(decade[1]) * 100
        : d >= 4
          ? 1900
          : 2000;
      f.yearFrom = century + d * 10;
      f.yearTo = Math.min(f.yearFrom + 9, maxYear());
    } else if (FORMAT_WORDS[tok] && !f.format) f.format = FORMAT_WORDS[tok];
    else if (STATUS_WORDS[tok] && !f.status) f.status = STATUS_WORDS[tok];
    else if (!STOPWORDS.has(tok)) rest.push(tok);
  }
  // A season with no year means the nearest one.
  if (f.season && f.yearFrom == null)
    f.yearFrom = f.yearTo = nearestYearFor(f.season, now);
  return { facets: f, rest: rest.join(" ") };
}

function facetCount(f: Facets): number {
  return [f.season || f.yearFrom != null, f.format, f.status].filter(Boolean)
    .length;
}

function facetFilters(f: Facets): BrowseFilters {
  return {
    ...(f.season ? { season: f.season } : {}),
    ...(f.yearFrom != null ? { yearFrom: f.yearFrom, yearTo: f.yearTo } : {}),
    ...(f.format ? { formats: [f.format.value] } : {}),
    ...(f.status ? { status: f.status.value } : {}),
  };
}

/** Human label for a set of facets: "Fall 2024 · Movies", "1990s", "Anime from 2019". */
function facetLabel(f: Facets): string {
  const parts: string[] = [];
  if (f.season && f.yearFrom != null)
    parts.push(seasonLabel(f.season, f.yearFrom));
  else if (f.yearFrom != null && f.yearTo !== f.yearFrom)
    parts.push(`${f.yearFrom}s`);
  else if (f.yearFrom != null) parts.push(String(f.yearFrom));
  if (f.format) parts.push(f.format.label);
  if (f.status) parts.push(f.status.label);
  return parts.join(" · ");
}

// ─── Categories ─────────────────────────────────────────────────────────────

type Category = {
  kind: "genre" | "tag";
  name: string;
  label: string;
  curated: boolean;
  description?: string | null;
};

/** Genres + every non-adult AniList tag; curated tiles keep their friendlier labels. */
export function categoryIndex(catalogue?: {
  genres: string[];
  tags: TagInfo[];
}): Category[] {
  const tileLabel = new Map(
    [...GENRE_TILES, ...THEME_TILES].map((t) => [
      `${t.kind}:${t.name}`,
      t.label,
    ]),
  );
  const genres = (
    catalogue?.genres.length ? catalogue.genres : GENRE_TILES.map((t) => t.name)
  ).filter((g) => g !== "Hentai" && g !== "Ecchi");
  const tags = catalogue?.tags.length
    ? catalogue.tags.filter((t) => !t.isAdult)
    : THEME_TILES.map(
        (t) =>
          ({ name: t.name, description: null }) as Pick<
            TagInfo,
            "name" | "description"
          >,
      );
  return [
    ...genres.map((name) => ({
      kind: "genre" as const,
      name,
      label: tileLabel.get(`genre:${name}`) ?? name,
      curated: true,
    })),
    ...tags.map((t) => ({
      kind: "tag" as const,
      name: t.name,
      label: tileLabel.get(`tag:${t.name}`) ?? t.name,
      curated: tileLabel.has(`tag:${t.name}`),
      description: t.description,
    })),
  ];
}

const norm = (s: string) =>
  s.toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();

function matchScore(c: Category, q: string): number {
  const names = [norm(c.name), norm(c.label)];
  const alias = ALIASES[q];
  if (alias && alias === c.name) return 3;
  if (names.includes(q)) return 3;
  if (names.some((n) => n.startsWith(q))) return 2;
  if (
    q.length >= 3 &&
    names.some((n) => n.split(" ").some((w) => w.startsWith(q)))
  )
    return 1.5;
  if (q.length >= 4 && names.some((n) => n.includes(q))) return 1;
  return 0;
}

function toSuggestion(
  c: Category,
  extra: BrowseFilters = {},
  extraLabel = "",
  strong = false,
): FilterSuggestion {
  const theme = c.kind === "tag";
  return {
    key: `${extraLabel ? "combo" : c.kind}:${c.name}:${extraLabel}`,
    kind: extraLabel ? "combo" : theme ? "theme" : "genre",
    label: extraLabel ? `${c.label} · ${extraLabel}` : c.label,
    detail: extraLabel ? "Filter" : theme ? "Theme" : "Genre",
    description:
      CATEGORY_BLURBS[c.name] ??
      c.description?.replace(/\s+/g, " ").trim() ??
      undefined,
    filters: {
      ...(theme ? { tags: [c.name] } : { genres: [c.name] }),
      ...extra,
      sort: "popularity",
    },
    strong: strong || Boolean(extraLabel),
  };
}

/** Up to `limit` Browse filters for the query, best first. */
export function suggestFilters(
  query: string,
  catalogue?: { genres: string[]; tags: TagInfo[] },
  limit = 4,
  now = new Date(),
): FilterSuggestion[] {
  const q = norm(query);
  if (q.length < 2) return [];
  const { facets, rest } = parseFacets(q, now);
  const restQ = norm(rest);
  const index = categoryIndex(catalogue);

  const ranked = (text: string) =>
    index
      .map((c) => ({
        c,
        s:
          matchScore(c, text) +
          (c.kind === "genre" ? 0.3 : c.curated ? 0.2 : 0),
      }))
      .filter((x) => x.s >= 1)
      .sort((a, b) => b.s - a.s || a.c.label.length - b.c.label.length)
      .map((x) => x.c);

  const out: FilterSuggestion[] = [];
  if (facetCount(facets)) {
    const label = facetLabel(facets);
    if (!restQ) {
      // Only facets: "fall 2024", "movies", "90s", "upcoming".
      const kind: SuggestionKind =
        facetCount(facets) > 1
          ? "combo"
          : facets.season
            ? "season"
            : facets.yearFrom != null
              ? "year"
              : facets.format
                ? "format"
                : "status";
      out.push({
        key: `facets:${label}`,
        kind,
        label:
          facets.yearFrom != null &&
          !facets.season &&
          facets.yearTo === facets.yearFrom
            ? `Anime from ${label}`
            : label,
        detail:
          {
            season: "Season",
            year: "Year",
            format: "Format",
            status: "Status",
            combo: "Filter",
          }[kind] ?? "Filter",
        filters: { ...facetFilters(facets), sort: "popularity" },
        strong: true,
      });
    } else {
      // Category + facets: "isekai 2024", "romance movies".
      const best = ranked(restQ)[0];
      if (best) out.push(toSuggestion(best, facetFilters(facets), label));
    }
  }
  if (!facetCount(facets) || restQ) {
    for (const c of ranked(restQ || q)) {
      if (out.length >= limit) break;
      if (
        !out.some((o) => o.key.includes(`:${c.name}:`) && o.kind !== "combo")
      ) {
        out.push(toSuggestion(c, {}, "", matchScore(c, restQ || q) >= 3));
      }
    }
  }
  return out.slice(0, limit);
}
