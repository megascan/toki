export interface Anime {
  id: string;
  title: string;
  coverImage: string;
  bannerImage?: string;
  episodesWatched: number;
  /** 0 means unknown/ongoing — AniList returns null episode counts for airing shows */
  totalEpisodes: number;
  status: 'Watching' | 'Completed' | 'Plan to Watch' | 'On Hold' | 'Dropped' | 'Rewatching';
  rating: number;
  genres: string[];
  studio: string;
  year: number;
  /** True when the title is already on the user's list (Discovery items may not be) */
  onList?: boolean;
  /** Short explanation string for Discovery surfaces ("Why this?") */
  matchReason?: string;
}

export interface Achievement {
  id: string;
  title: string;
  description: string;
  value: string | number;
  icon: string;
}

export interface HistoryEntry {
  id: string;
  animeTitle: string;
  episode: number;
  /** ISO datetime of the watch event */
  watchedAt: string;
}

export interface UserStatItem {
  label: string;
  value: string;
}

export type UserStats = UserStatItem[];
