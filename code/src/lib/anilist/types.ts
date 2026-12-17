export type MediaListStatus =
  "CURRENT" | "PLANNING" | "COMPLETED" | "DROPPED" | "PAUSED" | "REPEATING";

export type MediaTitle = {
  romaji: string | null;
  english: string | null;
  native: string | null;
  userPreferred: string | null;
};

export type CoverImage = {
  /** Highest-resolution key art; only fetched where it's shown big (Home hero). */
  extraLarge?: string | null;
  large: string | null;
  medium: string | null;
  color: string | null;
};

export type FuzzyDate = {
  year: number | null;
  month: number | null;
  day: number | null;
};

export type NextAiringEpisode = {
  airingAt: number | null;
  timeUntilAiring: number | null;
  episode: number | null;
};

export type Media = {
  id: number;
  idMal: number | null;
  type: "ANIME" | "MANGA" | null;
  format: string | null;
  status: string | null;
  episodes: number | null;
  chapters: number | null;
  duration: number | null;
  genres: string[] | null;
  averageScore: number | null;
  meanScore: number | null;
  season: string | null;
  seasonYear: number | null;
  title: MediaTitle;
  /** Alternative titles — the English fallback when `title.english` is missing. */
  synonyms?: string[] | null;
  /** Per-episode titles from the licensed streaming sites ("Episode 1 - …"), when AniList has them. */
  streamingEpisodes?: { title: string | null }[] | null;
  coverImage: CoverImage;
  siteUrl: string | null;
  /** Detail-only (MediaById) */
  description?: string | null;
  bannerImage?: string | null;
  countryOfOrigin?: string | null;
  source?: string | null;
  studios?: { nodes: Array<{ id: number; name: string }> } | null;
  startDate?: FuzzyDate | null;
  endDate?: FuzzyDate | null;
  nextAiringEpisode?: NextAiringEpisode | null;
  popularity?: number | null;
  /** Show page only (MediaById) from here down. */
  favourites?: number | null;
  tags?: Array<{
    name: string;
    rank: number | null;
    isMediaSpoiler: boolean | null;
  }> | null;
  airingSchedule?: {
    nodes: Array<{ episode: number; airingAt: number }>;
  } | null;
  relations?: {
    edges: Array<{ relationType: string | null; node: RelatedMedia | null }>;
  } | null;
  recommendations?: {
    nodes: Array<{
      rating: number | null;
      mediaRecommendation: RelatedMedia | null;
    }>;
  } | null;
  characters?: { edges: Array<CharacterEdge> } | null;
};

/** A show linked from another (relations, recommendations). */
export type RelatedMedia = {
  id: number;
  type?: "ANIME" | "MANGA" | null;
  format: string | null;
  status: string | null;
  episodes?: number | null;
  averageScore?: number | null;
  seasonYear: number | null;
  title: MediaTitle;
  synonyms?: string[] | null;
  coverImage: CoverImage;
};

type Person = {
  id: number;
  name: { full: string | null; userPreferred: string | null };
  image: { medium: string | null } | null;
};

export type CharacterEdge = {
  role: "MAIN" | "SUPPORTING" | "BACKGROUND" | null;
  node: Person | null;
  voiceActors: Person[] | null;
};

export type MediaListEntry = {
  id: number;
  mediaId: number;
  status: MediaListStatus;
  score: number;
  progress: number;
  progressVolumes: number | null;
  repeat: number;
  notes: string | null;
  private: boolean;
  updatedAt: number | null;
  startedAt: FuzzyDate | null;
  completedAt: FuzzyDate | null;
  media: Media;
};

export type MediaListGroup = {
  name: string;
  isCustomList: boolean;
  /** AniList renamed isCompletedList → isSplitCompletedList */
  isSplitCompletedList: boolean;
  entries: MediaListEntry[];
};

export type MediaListCollection = {
  user: {
    id: number;
    name: string;
    avatar: { large: string | null; medium: string | null };
  };
  lists: MediaListGroup[];
};

/** How the user scores on AniList; list scores come back in this format. */
export type ScoreFormat =
  "POINT_100" | "POINT_10_DECIMAL" | "POINT_10" | "POINT_5" | "POINT_3";

export type Viewer = {
  id: number;
  name: string;
  avatar: { large: string | null; medium: string | null };
  mediaListOptions?: { scoreFormat: ScoreFormat | null } | null;
};
