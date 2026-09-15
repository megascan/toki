export type MediaListStatus =
  | "CURRENT"
  | "PLANNING"
  | "COMPLETED"
  | "DROPPED"
  | "PAUSED"
  | "REPEATING";

export type MediaTitle = {
  romaji: string | null;
  english: string | null;
  native: string | null;
  userPreferred: string | null;
};

export type CoverImage = {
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

export type Viewer = {
  id: number;
  name: string;
  avatar: { large: string | null; medium: string | null };
};
