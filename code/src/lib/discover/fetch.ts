/**
 * AniList reads for discovery. Toki runs on the user's own machine, so these
 * go straight to AniList (animewatch needed a proxy only because AniList bans
 * Cloudflare/cloud egress IPs).
 */
import { anilistRequest } from "@/lib/anilist/client";
import type {
  CoverImage,
  FuzzyDate,
  MediaTitle,
  NextAiringEpisode,
} from "@/lib/anilist/types";
import {
  CANDIDATES_PER_PAGE,
  isWithinLookback,
  MAX_PAGES_PER_STATUS,
  type MediaTag,
  type ProfileEntry,
} from "./engine";

/** Candidate media — enough to render a pick card and to score it. */
export type CandidateMedia = {
  id: number;
  title: MediaTitle;
  synonyms?: string[] | null;
  coverImage: CoverImage;
  bannerImage: string | null;
  siteUrl: string | null;
  status: string | null;
  format: string | null;
  episodes: number | null;
  averageScore: number | null;
  popularity: number | null;
  season: string | null;
  seasonYear: number | null;
  startDate: FuzzyDate | null;
  genres: string[] | null;
  tags: MediaTag[] | null;
  nextAiringEpisode: NextAiringEpisode | null;
  /** Synopsis, for the taste model (embedder.ts). Not kept with picks. */
  description: string | null;
  /** Deep dive only: lets Keep digging recommend a series' entry point, not season 3. */
  lineage?: {
    edges: Array<{
      relationType: string | null;
      node: { type: string | null } | null;
    }>;
  } | null;
};

const TASTE_QUERY = `
query DiscoverTaste($userId: Int!, $status: MediaListStatus) {
  MediaListCollection(userId: $userId, type: ANIME, status: $status) {
    lists {
      entries {
        mediaId
        status
        progress
        score(format: POINT_10_DECIMAL)
        media {
          id
          episodes
          genres
          tags { name rank isMediaSpoiler category }
          title { romaji english userPreferred }
          description(asHtml: false)
        }
      }
    }
  }
}
`;

export type TasteNode = Omit<ProfileEntry, "media"> & {
  mediaId: number;
  media:
    | (NonNullable<ProfileEntry["media"]> & {
        genres: string[] | null;
        title: Pick<MediaTitle, "romaji" | "english" | "userPreferred">;
        description: string | null;
      })
    | null;
};

/** Taste sources: finished + watching + rewatching (fetched in parallel). */
export async function fetchTasteList(
  token: string,
  userId: number,
): Promise<TasteNode[]> {
  const statuses = ["COMPLETED", "CURRENT", "REPEATING"] as const;
  const results = await Promise.all(
    statuses.map((status) =>
      anilistRequest<{
        MediaListCollection: {
          lists: Array<{ entries: TasteNode[] | null }> | null;
        };
      }>(TASTE_QUERY, { userId, status }, token),
    ),
  );
  const out: TasteNode[] = [];
  for (const data of results) {
    for (const list of data.MediaListCollection.lists ?? []) {
      for (const entry of list.entries ?? []) out.push(entry);
    }
  }
  return out;
}

const TASTE_MEDIA_QUERY = `
query DiscoverTasteMedia($ids: [Int]) {
  Page(perPage: 50) {
    media(id_in: $ids) {
      id
      episodes
      genres
      tags { name rank isMediaSpoiler category }
      title { romaji english userPreferred }
      description(asHtml: false)
    }
  }
}
`;

/**
 * Taste sources for a local profile: the same statuses as fetchTasteList, from
 * the list on this computer. Only the shows' public details (tags, synopsis)
 * are fetched, by id and without a token — never the list itself.
 */
export async function localTasteList(
  entries: Array<Pick<TasteNode, "mediaId" | "status" | "progress" | "score">>,
): Promise<TasteNode[]> {
  const sources = entries.filter(
    (e) =>
      e.status === "COMPLETED" ||
      e.status === "CURRENT" ||
      e.status === "REPEATING",
  );
  const media = new Map<number, NonNullable<TasteNode["media"]>>();
  const ids = [...new Set(sources.map((e) => e.mediaId))];
  for (let i = 0; i < ids.length; i += 50) {
    const data = await anilistRequest<{
      Page: { media: Array<NonNullable<TasteNode["media"]> & { id: number }> };
    }>(TASTE_MEDIA_QUERY, { ids: ids.slice(i, i + 50) }, null);
    for (const { id, ...m } of data.Page.media ?? []) media.set(id, m);
  }
  return sources.map((e) => ({
    mediaId: e.mediaId,
    status: e.status,
    progress: e.progress,
    score: e.score,
    media: media.get(e.mediaId) ?? null,
  }));
}

const CANDIDATES_QUERY = `
query DiscoverCandidates($page: Int, $perPage: Int, $status: MediaStatus, $isAdult: Boolean, $sort: [MediaSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    media(type: ANIME, status: $status, isAdult: $isAdult, sort: $sort) {
      id
      title { romaji english native userPreferred }
      synonyms
      coverImage { large medium color }
      bannerImage
      siteUrl
      status
      format
      episodes
      averageScore
      popularity
      season
      seasonYear
      startDate { year month day }
      genres
      tags { name rank isMediaSpoiler category }
      nextAiringEpisode { airingAt timeUntilAiring episode }
      description(asHtml: false)
    }
  }
}
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One status stream: pages sequential (paced), filtered by lookback for airing shows. */
async function collectStatus(
  token: string | null,
  status: "RELEASING" | "NOT_YET_RELEASED",
  opts: { includeAdult: boolean; lookbackDays: number },
): Promise<CandidateMedia[]> {
  const out: CandidateMedia[] = [];
  for (let page = 1; page <= MAX_PAGES_PER_STATUS; page++) {
    const data = await anilistRequest<{
      Page: { pageInfo: { hasNextPage: boolean }; media: CandidateMedia[] };
    }>(
      CANDIDATES_QUERY,
      {
        page,
        perPage: CANDIDATES_PER_PAGE,
        status,
        isAdult: opts.includeAdult ? undefined : false,
        sort:
          status === "RELEASING"
            ? ["START_DATE_DESC", "POPULARITY_DESC"]
            : ["POPULARITY_DESC", "START_DATE_DESC"],
      },
      token,
    );
    for (const item of data.Page.media ?? []) {
      if (
        status === "RELEASING" &&
        !isWithinLookback(item.startDate, opts.lookbackDays)
      )
        continue;
      out.push(item);
    }
    if (!data.Page.pageInfo.hasNextPage) break;
    await sleep(250); // stay well inside AniList's ~90 req/min
  }
  return out;
}

const GENRE_STANDOUTS_QUERY = `
query DiscoverGenreStandouts($genre: String, $perPage: Int, $isAdult: Boolean) {
  Page(page: 1, perPage: $perPage) {
    media(
      type: ANIME
      genre: $genre
      isAdult: $isAdult
      format_in: [TV, MOVIE, ONA]
      popularity_greater: 15000
      sort: [SCORE_DESC]
    ) {
      id
      title { romaji english native userPreferred }
      synonyms
      coverImage { large medium color }
      bannerImage
      siteUrl
      status
      format
      episodes
      averageScore
      popularity
      season
      seasonYear
      startDate { year month day }
      genres
      tags { name rank isMediaSpoiler category }
      nextAiringEpisode { airingAt timeUntilAiring episode }
      description(asHtml: false)
    }
  }
}
`;

/**
 * Top-rated, reasonably popular shows in each genre (for "Outside your usual").
 * Genres run in parallel; a failed genre is skipped, never fails the scan.
 */
export async function fetchGenreStandouts(
  token: string | null,
  genres: string[],
  opts: { includeAdult: boolean; perPage?: number },
): Promise<CandidateMedia[]> {
  const results = await Promise.all(
    genres.map((genre) =>
      anilistRequest<{ Page: { media: CandidateMedia[] } }>(
        GENRE_STANDOUTS_QUERY,
        {
          genre,
          perPage: opts.perPage ?? 12,
          isAdult: opts.includeAdult ? undefined : false,
        },
        token,
      )
        .then((d) => d.Page.media ?? [])
        .catch(() => [] as CandidateMedia[]),
    ),
  );
  return results.flat();
}

/** Airing (recent) + upcoming candidates, de-duplicated. Statuses run in parallel. */
export async function fetchCandidates(
  token: string | null,
  opts: { includeAdult: boolean; lookbackDays: number },
): Promise<CandidateMedia[]> {
  const [releasing, upcoming] = await Promise.all([
    collectStatus(token, "RELEASING", opts),
    collectStatus(token, "NOT_YET_RELEASED", opts),
  ]);
  const byId = new Map<number, CandidateMedia>();
  for (const item of [...releasing, ...upcoming]) byId.set(item.id, item);
  return [...byId.values()];
}

// ─── Deep dive (For you → Keep digging) ─────────────────────────────────────

/** "Hidden gem": well rated, but few people have it on a list. */
export const GEM_MAX_POPULARITY = 25_000;
export const GEM_MIN_SCORE = 72;

const DEEP_QUERY = `
query DeepDive($page: Int, $perPage: Int, $tags: [String], $isAdult: Boolean, $popularityBelow: Int, $scoreAbove: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    media(
      type: ANIME
      tag_in: $tags
      isAdult: $isAdult
      status_in: [FINISHED, RELEASING]
      averageScore_greater: $scoreAbove
      popularity_lesser: $popularityBelow
      sort: [SCORE_DESC, POPULARITY_DESC]
    ) {
      id
      title { romaji english native userPreferred }
      synonyms
      coverImage { large medium color }
      bannerImage
      siteUrl
      status
      format
      episodes
      averageScore
      popularity
      season
      seasonYear
      startDate { year month day }
      genres
      tags { name rank isMediaSpoiler category }
      nextAiringEpisode { airingAt timeUntilAiring episode }
      description(asHtml: false)
      lineage: relations { edges { relationType(version: 2) node { type } } }
    }
  }
}
`;

/**
 * One page of the whole catalogue (finished + airing) carrying any of `tags`,
 * best rated first. `gems` limits it to well-rated shows few people list.
 */
export async function fetchDeepCandidates(
  token: string | null,
  opts: { tags: string[]; page: number; gems: boolean; includeAdult: boolean },
): Promise<{ media: CandidateMedia[]; hasNextPage: boolean }> {
  const data = await anilistRequest<{
    Page: { pageInfo: { hasNextPage: boolean }; media: CandidateMedia[] };
  }>(
    DEEP_QUERY,
    {
      page: opts.page,
      perPage: CANDIDATES_PER_PAGE,
      tags: opts.tags,
      isAdult: opts.includeAdult ? undefined : false,
      popularityBelow: opts.gems ? GEM_MAX_POPULARITY : undefined,
      scoreAbove: opts.gems ? GEM_MIN_SCORE - 1 : 59,
    },
    token,
  );
  return {
    media: data.Page.media ?? [],
    hasNextPage: data.Page.pageInfo.hasNextPage,
  };
}
