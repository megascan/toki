import { anilistRequest } from "./client";
import type {
  Media,
  MediaListCollection,
  MediaListEntry,
  MediaListStatus,
  Viewer,
} from "./types";

const MEDIA_FIELDS = `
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

const SEARCH_MEDIA_QUERY = `
query SearchMedia($search: String, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
      ${MEDIA_FIELDS}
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
): Promise<MediaListCollection> {
  const data = await anilistRequest<{ MediaListCollection: MediaListCollection }>(
    MEDIA_LIST_COLLECTION_QUERY,
    { userId, type: "ANIME" },
    token,
  );
  return data.MediaListCollection;
}

export async function searchAnime(
  token: string | null,
  search: string,
  page = 1,
  perPage = 20,
): Promise<Media[]> {
  const data = await anilistRequest<{ Page: { media: Media[] } }>(
    SEARCH_MEDIA_QUERY,
    { search, page, perPage },
    token,
  );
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

export async function deleteMediaListEntry(token: string, id: number): Promise<boolean> {
  const data = await anilistRequest<{ DeleteMediaListEntry: { deleted: boolean } }>(
    DELETE_MEDIA_LIST_ENTRY,
    { id },
    token,
  );
  return Boolean(data.DeleteMediaListEntry?.deleted);
}

export function mediaDisplayTitle(media: Pick<Media, "title">): string {
  return (
    media.title.userPreferred ||
    media.title.english ||
    media.title.romaji ||
    media.title.native ||
    "Untitled"
  );
}
