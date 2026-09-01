import { Anime, Achievement, HistoryEntry, UserStats } from '../types/anime';

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

export const MOCK_ANIME: Anime[] = [
  {
    id: '1',
    title: 'Frieren: Beyond Journey\'s End',
    coverImage: '/frieren.jpg',
    episodesWatched: 18,
    totalEpisodes: 28,
    status: 'Watching',
    rating: 4.8,
    genres: ['Adventure', 'Drama', 'Fantasy'],
    studio: 'Madhouse',
    year: 2023,
  },
  {
    id: '2',
    title: 'Jujutsu Kaisen Season 2',
    coverImage: '/jujutsu.jpg',
    episodesWatched: 23,
    totalEpisodes: 23,
    status: 'Completed',
    rating: 4.9,
    genres: ['Action', 'Fantasy'],
    studio: 'MAPPA',
    year: 2023,
    matchReason: 'Because you finished Dandadan',
  },
  {
    id: '3',
    title: 'Dandadan',
    coverImage: '/dandadan.jpg',
    episodesWatched: 12,
    totalEpisodes: 12,
    status: 'Completed',
    rating: 4.7,
    genres: ['Action', 'Comedy', 'Sci-Fi'],
    studio: 'Science SARU',
    year: 2024,
    onList: true,
  },
  {
    id: '4',
    title: 'Oshi no Ko',
    coverImage: '/oshi-no-ko.jpg',
    episodesWatched: 11,
    totalEpisodes: 11,
    status: 'Completed',
    rating: 4.8,
    genres: ['Drama', 'Supernatural'],
    studio: 'Doga Kobo',
    year: 2023,
  }
];

export const MOCK_ACHIEVEMENTS: Achievement[] = [
  {
    id: '1',
    title: 'BINGE MASTER',
    description: '12 Episodes in one sitting',
    value: '12 EPS',
    icon: 'Zap',
  },
  {
    id: '2',
    title: 'COMPLETIONIST',
    description: '10 Anime completed this month',
    value: '10',
    icon: 'CheckCircle',
  },
  {
    id: '3',
    title: 'NEW MILESTONE',
    description: '100 Anime Watched',
    value: '100',
    icon: 'Trophy',
  },
];

export const MOCK_HISTORY: HistoryEntry[] = [
  { id: '1', animeTitle: 'Frieren', episode: 18, watchedAt: hoursAgo(2.5) },
  { id: '2', animeTitle: 'Frieren', episode: 17, watchedAt: hoursAgo(3.8) },
  { id: '3', animeTitle: 'Frieren', episode: 16, watchedAt: hoursAgo(5) },
  { id: '4', animeTitle: 'Dandadan', episode: 12, watchedAt: hoursAgo(26) },
  { id: '5', animeTitle: 'Dandadan', episode: 11, watchedAt: hoursAgo(27.5) },
];

export const MOCK_STATS: UserStats = [
  { label: 'Anime Watched', value: '127' },
  { label: 'Episodes', value: '842' },
  { label: 'Watch Time', value: '186h' },
  { label: 'Average Rating', value: '4.6' },
];
