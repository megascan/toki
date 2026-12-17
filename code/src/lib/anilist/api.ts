import { getPrefs } from "@/lib/prefs";
import { AniListError, anilistRequest, isAbortError, type AniListRequestOptions } from "./client";
import type {
  FuzzyDate,
  Media,
  MediaListCollection,
  MediaListEntry,
  MediaListStatus,
  Viewer,
} from "./types";

export const MEDIA_FIELDS = `
  id
  idMal
  type
  format
  status
  episodes
  chapters
  duration
  genres
  averageScore
  meanScore
  season
  seasonYear
  siteUrl
  bannerImage
  title { romaji english native userPreferred }
  synonyms
  coverImage { large medium color }
  nextAiringEpisode { airingAt timeUntilAiring episode }
`;

/** Richer fields for the show page only (keep list payloads light). */
const MEDIA_DETAIL_FIELDS = `
  ${MEDIA_FIELDS}
  description
  countryOfOrigin
  source
  studios(isMain: true) { nodes { id name } }
  startDate { year month day }
  endDate { year month day }
  coverImage { extraLarge }
  popularity
  favourites
  tags { name rank isMediaSpoiler }
  airingSchedule(notYetAired: true, perPage: 30) { nodes { episode airingAt } }
  relations {
    edges {
      relationType(version: 2)
      node { id type format status episodes seasonYear title { romaji english native userPreferred } synonyms coverImage { large medium color } }
    }
  }
  recommendations(perPage: 12, sort: [RATING_DESC]) {
    nodes {
      rating
      mediaRecommendation { id format status episodes averageScore seasonYear title { romaji english native userPreferred } synonyms coverImage { large medium color } }
    }
  }
  characters(perPage: 12, sort: [ROLE, RELEVANCE, ID]) {
    edges {
      role
      node { id name { full userPreferred } image { medium } }
      voiceActors(language: JAPANESE, sort: [RELEVANCE, ID]) { id name { full userPreferred } image { medium } }
    }
  }
  streamingEpisodes { title }
`;

const ENTRY_FIELDS = `
  id
  mediaId
  status
  score
  progress
  progressVolumes
  repeat
  notes
  private
  updatedAt
  startedAt { year month day }
  completedAt { year month day }
  media { ${MEDIA_FIELDS} }
`;

const VIEWER_QUERY = `
query Viewer {
  Viewer {
    id
    name
    avatar { large medium }
    mediaListOptions { scoreFormat }
  }
}
`;

const MEDIA_LIST_COLLECTION_QUERY = `
query MediaListCollection($userId: Int, $type: MediaType) {
  MediaListCollection(userId: $userId, type: $type) {
    user {
      id
      name
      avatar { large medium }
    }
    lists {
      name
      isCustomList
      isSplitCompletedList
      entries { ${ENTRY_FIELDS} }
    }
  }
}
`;

const TRENDING_COVERS_QUERY = `
query TrendingCovers($perPage: Int) {
  Page(page: 1, perPage: $perPage) {
    media(type: ANIME, sort: TRENDING_DESC, isAdult: false, genre_not_in: ["Ecchi", "Hentai"]) {
      id
      title { romaji english native userPreferred }
      synonyms
      coverImage { large medium color }
    }
  }
}
`;

/** Home's "Hot right now": what's trending among shows airing this moment. */
const HOT_AIRING_QUERY = `
query HotAiring($perPage: Int) {
  Page(page: 1, perPage: $perPage) {
    media(type: ANIME, status: RELEASING, sort: [TRENDING_DESC, POPULARITY_DESC], isAdult: false, genre_not_in: ["Ecchi", "Hentai"]) {
      ${MEDIA_FIELDS}
      coverImage { extraLarge }
      description(asHtml: false)
      studios(isMain: true) { nodes { id name } }
      popularity
    }
  }
}
`;

const MEDIA_BY_ID_QUERY = `
query MediaById($id: Int) {
  Media(id: $id, type: ANIME) {
    ${MEDIA_DETAIL_FIELDS}
  }
}
`;

export const MEDIA_PREVIEW_QUERY = `
query MediaPreview($id: Int) {
  Media(id: $id, type: ANIME) {
    ${MEDIA_FIELDS}
    description(asHtml: false)
    studios(isMain: true) { nodes { id name } }
  }
}
`;

const ENTRY_FOR_MEDIA_QUERY = `
query EntryForMedia($userId: Int, $mediaId: Int) {
  MediaList(userId: $userId, mediaId: $mediaId) {
    ${ENTRY_FIELDS}
  }
}
`;

const SAVE_MEDIA_LIST_ENTRY = `
mutation SaveMediaListEntry(
  $id: Int
  $mediaId: Int
  $status: MediaListStatus
  $score: Float
  $progress: Int
  $notes: String
) {
  SaveMediaListEntry(
    id: $id
    mediaId: $mediaId
    status: $status
    score: $score
    progress: $progress
    notes: $notes
  ) {
    ${ENTRY_FIELDS}
  }
}
`;

/** Moving a list to AniList: everything a Toki export carries. */
const IMPORT_MEDIA_LIST_ENTRY = `
mutation ImportMediaListEntry(
  $mediaId: Int
  $status: MediaListStatus
  $scoreRaw: Int
  $progress: Int
  $repeat: Int
  $notes: String
  $startedAt: FuzzyDateInput
  $completedAt: FuzzyDateInput
) {
  SaveMediaListEntry(
    mediaId: $mediaId
    status: $status
    scoreRaw: $scoreRaw
    progress: $progress
    repeat: $repeat
    notes: $notes
    startedAt: $startedAt
    completedAt: $completedAt
  ) {
    id
    mediaId
  }
}
`;

/** Media summaries by id, 50 per page (AniList's max). Anonymous: public catalogue data only. */
const MEDIA_BY_IDS_QUERY = `
query MediaByIds($ids: [Int], $malIds: [Int]) {
  Page(page: 1, perPage: 50) {
    media(id_in: $ids, idMal_in: $malIds, type: ANIME) {
      ${MEDIA_FIELDS}
    }
  }
}
`;

const DELETE_MEDIA_LIST_ENTRY = `
mutation DeleteMediaListEntry($id: Int) {
  DeleteMediaListEntry(id: $id) {
    deleted
  }
}
`;

export async function fetchViewer(token: string): Promise<Viewer> {
  const data = await anilistRequest<{ Viewer: Viewer }>(VIEWER_QUERY, undefined, token);
  return data.Viewer;
}

export async function fetchAnimeListCollection(
  token: string,
  userId: number,
  options?: AniListRequestOptions,
): Promise<MediaListCollection> {
  const data = await anilistRequest<{ MediaListCollection: MediaListCollection }>(
    MEDIA_LIST_COLLECTION_QUERY,
    { userId, type: "ANIME" },
    token,
    options,
  );
  return data.MediaListCollection;
}

export type TrendingCover = Pick<Media, "id" | "title" | "synonyms" | "coverImage">;

/**
 * Trending artwork (onboarding backdrop, empty Home). Works without a token;
 * with one, `userPreferred` follows the viewer's AniList title setting.
 */
export async function fetchTrendingCovers(token: string | null = null, perPage = 18): Promise<TrendingCover[]> {
  const data = await anilistRequest<{ Page: { media: TrendingCover[] } }>(
    TRENDING_COVERS_QUERY,
    { perPage },
    token,
  );
  return data.Page.media ?? [];
}

export async function fetchHotAiring(token: string | null, perPage = 15): Promise<Media[]> {
  const data = await anilistRequest<{ Page: { media: Media[] } }>(HOT_AIRING_QUERY, { perPage }, token);
  return data.Page.media ?? [];
}

export async function fetchMediaById(
  token: string | null,
  id: number,
): Promise<Media> {
  const data = await anilistRequest<{ Media: Media }>(
    MEDIA_BY_ID_QUERY,
    { id },
    token,
  );
  return data.Media;
}

export async function fetchMediaPreviewById(
  token: string | null,
  id: number,
): Promise<Media> {
  const data = await anilistRequest<{ Media: Media }>(
    MEDIA_PREVIEW_QUERY,
    { id },
    token,
  );
  return data.Media;
}

export async function fetchEntryForMedia(
  token: string,
  userId: number,
  mediaId: number,
): Promise<MediaListEntry | null> {
  try {
    const data = await anilistRequest<{ MediaList: MediaListEntry | null }>(
      ENTRY_FOR_MEDIA_QUERY,
      { userId, mediaId },
      token,
    );
    return data.MediaList;
  } catch {
    return null;
  }
}

export type SaveListInput = {
  id?: number;
  mediaId?: number;
  status?: MediaListStatus;
  score?: number;
  progress?: number;
  notes?: string | null;
};

export async function saveMediaListEntry(
  token: string,
  input: SaveListInput,
): Promise<MediaListEntry> {
  const data = await anilistRequest<{ SaveMediaListEntry: MediaListEntry }>(
    SAVE_MEDIA_LIST_ENTRY,
    input,
    token,
  );
  return data.SaveMediaListEntry;
}

export type ImportListInput = {
  mediaId: number;
  status: MediaListStatus;
  /** 0–100, whatever the account's score format. */
  scoreRaw: number;
  progress: number;
  repeat: number;
  notes: string | null;
  startedAt: FuzzyDate | null;
  completedAt: FuzzyDate | null;
};

export async function importMediaListEntry(
  token: string,
  input: ImportListInput,
  options?: AniListRequestOptions,
): Promise<void> {
  await anilistRequest(IMPORT_MEDIA_LIST_ENTRY, input, token, options);
}

/**
 * Show summaries (list-entry fields) for AniList ids, or for MyAnimeList ids
 * when importing a MAL export. Never sends a token: local profiles use this,
 * and it's the same public data any show page loads.
 *
 * Each 50-ID chunk runs through the shared coordinator (with transient retries);
 * if a single chunk still fails, completed chunks are preserved rather than
 * discarding the whole batch.
 */
export async function fetchMediaSummaries(
  ids: number[],
  by: "anilist" | "mal" = "anilist",
  options?: AniListRequestOptions,
): Promise<Media[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  const out: Media[] = [];
  let firstError: unknown = null;
  let succeededChunks = 0;

  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    try {
      const data = await anilistRequest<{ Page: { media: Media[] } }>(
        MEDIA_BY_IDS_QUERY,
        by === "mal" ? { malIds: chunk } : { ids: chunk },
        null,
        options,
      );
      out.push(...(data.Page.media ?? []));
      succeededChunks += 1;
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) {
        throw err;
      }
      if (err instanceof AniListError && (err.status === 401 || err.status === 403)) {
        throw err;
      }
      if (firstError === null) {
        firstError = err;
      }
    }
  }

  if (succeededChunks === 0 && firstError !== null) {
    throw firstError;
  }
  return out;
}

/** Only allow canonical https://anilist.co URLs (no credentials, non-default ports, or foreign origins). */
export function sanitizeAniListUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "anilist.co" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Keep only the list-entry fields of a (possibly detail) Media, so stored snapshots stay small. */
export function mediaSummary(m: Media): Media {
  return {
    id: m.id,
    idMal: m.idMal ?? null,
    type: m.type ?? "ANIME",
    format: m.format ?? null,
    status: m.status ?? null,
    episodes: m.episodes ?? null,
    chapters: m.chapters ?? null,
    duration: m.duration ?? null,
    genres: m.genres ?? null,
    averageScore: m.averageScore ?? null,
    meanScore: m.meanScore ?? null,
    season: m.season ?? null,
    seasonYear: m.seasonYear ?? null,
    siteUrl: sanitizeAniListUrl(m.siteUrl),
    bannerImage: m.bannerImage ?? null,
    title: m.title,
    synonyms: m.synonyms ?? null,
    coverImage: {
      large: m.coverImage?.large ?? null,
      medium: m.coverImage?.medium ?? null,
      color: m.coverImage?.color ?? null,
    },
    nextAiringEpisode: m.nextAiringEpisode ?? null,
  };
}

export async function deleteMediaListEntry(token: string, id: number): Promise<boolean> {
  const data = await anilistRequest<{ DeleteMediaListEntry: { deleted: boolean } }>(
    DELETE_MEDIA_LIST_ENTRY,
    { id },
    token,
  );
  return Boolean(data.DeleteMediaListEntry?.deleted);
}

// ─── English fallback from synonyms ─────────────────────────────────────────
// New seasons and upcoming shows often have no `english` title on AniList yet,
// but their synonyms usually carry the official one ("The Eminence in Shadow:
// Lost Echoes"). Synonyms also hold romaji variants, pinyin, nicknames and other
// languages, so only accept one that reads as English.

/** One Hepburn mora: (consonant/digraph)? + vowel, syllabic n, or a doubled consonant (sokuon). */
const ROMAJI_WORD = /^(?:(?:[kgsztdnhbpmr]y|sh|ch|ts|[jf]|[kgsztdnhbpmyrwv])?[aeiou]|n|m(?=[bp])|t(?=ch)|([kstpgdbcz])(?=\1))+$/;
/** Words that say nothing about the language (and appear in every naming scheme). */
const NEUTRAL = new Set(["season", "part", "cour", "arc", "movie", "film", "special", "specials", "ova", "ona", "tv", "final", "new", "edition", "version", "series", "chapter", "nd", "rd", "th", "st", "ii", "iii", "iv", "vi"]);
const ENGLISH = new Set(["the", "of", "a", "an", "and", "in", "on", "to", "my", "is", "with", "from", "for", "i", "you", "your", "me", "we", "at", "as", "be", "not", "how", "why", "what", "who", "this", "that", "into", "world", "story", "love", "life", "lord", "king", "hero", "girl", "girls", "boy", "demon", "sword", "magic", "school", "academy", "beyond", "end"]);
/** Function words of other languages AniList synonyms commonly use. */
const FOREIGN = new Set(["le", "la", "les", "des", "du", "de", "el", "los", "las", "und", "der", "die", "das", "il", "di", "del", "une", "un"]);
const NON_LATIN = /[^\u0000-ɏ‘-‟…]/;

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The synonym most clearly in English, or null. */
export function englishSynonym(media: Pick<Media, "title" | "synonyms">): string | null {
  const known = new Set(words([media.title.romaji, media.title.userPreferred].filter(Boolean).join(" ")));
  let best: string | null = null;
  let bestScore = 0;
  for (const raw of media.synonyms ?? []) {
    const syn = raw?.trim();
    if (!syn || NON_LATIN.test(syn)) continue;
    const ws = words(syn);
    if (ws.some((w) => FOREIGN.has(w))) continue;
    const novel = ws.filter((w) => !known.has(w) && !NEUTRAL.has(w) && !/^\d+$/.test(w));
    const englishLike = novel.filter((w) => ENGLISH.has(w) || !ROMAJI_WORD.test(w)).length;
    const common = ws.some((w) => ENGLISH.has(w));
    // One odd word could be pinyin or a nickname; two, or a common English word, is English.
    if ((englishLike >= 2 || (englishLike >= 1 && common)) && englishLike > bestScore) {
      best = syn;
      bestScore = englishLike;
    }
  }
  return best;
}

/** Title in the user's chosen language (prefs), falling back through the others. */
export function mediaDisplayTitle(media: Pick<Media, "title"> & { synonyms?: string[] | null }): string {
  const t = media.title;
  const lang = getPrefs().titleLanguage;
  const order: Array<string | null | undefined> =
    lang === "english"
      ? [t.english, t.english ? null : englishSynonym(media), t.romaji, t.native]
      : lang === "romaji"
        ? [t.romaji, t.english, t.native]
        : lang === "native"
          ? [t.native, t.romaji, t.english]
          : [t.userPreferred, t.english, t.romaji, t.native];
  return order.find((s) => s?.trim())?.trim() || "Untitled";
}
