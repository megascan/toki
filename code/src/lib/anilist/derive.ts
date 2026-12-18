/**
 * Pure derivations over the user's AniList list — dashboard stats, "new
 * episodes" counts, airing schedule, recent activity. No fetching here.
 */
import type { MediaListEntry, MediaListStatus } from "./types";

/** Statuses where the user is actively moving through episodes. */
export const IN_PROGRESS: MediaListStatus[] = ["CURRENT", "REPEATING"];

export function isInProgress(entry: MediaListEntry): boolean {
  return IN_PROGRESS.includes(entry.status);
}

/** Highest episode that has actually aired (null when unknown). */
export function airedEpisodes(entry: MediaListEntry): number | null {
  const next = entry.media.nextAiringEpisode?.episode;
  if (next != null) return Math.max(0, next - 1);
  if (entry.media.status === "FINISHED" && entry.media.episodes != null)
    return entry.media.episodes;
  return null;
}

/** Aired episodes the user hasn't watched yet (only for in-progress entries). */
export function newEpisodes(entry: MediaListEntry): number {
  if (!isInProgress(entry)) return 0;
  const aired = airedEpisodes(entry);
  return aired == null ? 0 : Math.max(0, aired - entry.progress);
}

export function progressRatio(entry: MediaListEntry): number | null {
  const total = entry.media.episodes;
  if (total == null || total <= 0) return null;
  return Math.min(1, Math.max(0, entry.progress / total));
}

/**
 * The user's score on a 0–10 scale. AniList returns scores in the user's own
 * format (10, 10-decimal, 100, 5, 3); anything above 10 is treated as /100.
 */
export function userScore10(entry: MediaListEntry): number | null {
  if (!(entry.score > 0)) return null;
  return entry.score > 10 ? entry.score / 10 : entry.score;
}

export function formatScore(score: number): string {
  return score % 1 === 0 ? String(score) : score.toFixed(1);
}

export type ListStats = {
  total: number;
  episodes: number;
  minutes: number;
  completed: number;
  meanScore: number | null;
};

export function listStats(entries: MediaListEntry[]): ListStats {
  let episodes = 0;
  let minutes = 0;
  let completed = 0;
  let scoreSum = 0;
  let scored = 0;
  for (const e of entries) {
    episodes += e.progress;
    // Unknown durations fall back to a standard TV episode.
    minutes += e.progress * (e.media.duration ?? 24);
    if (e.status === "COMPLETED") completed += 1;
    const s = userScore10(e);
    if (s != null) {
      scoreSum += s;
      scored += 1;
    }
  }
  return {
    total: entries.length,
    episodes,
    minutes,
    completed,
    meanScore: scored ? scoreSum / scored : null,
  };
}

export function formatWatchTime(minutes: number): {
  value: string;
  unit: string;
} {
  const hours = minutes / 60;
  if (hours >= 100)
    return { value: String(Math.round(hours / 24)), unit: "days" };
  return { value: String(Math.round(hours)), unit: "hours" };
}

/** Continue-watching order: unwatched aired episodes first, then most recently touched. */
export function continueOrder(entries: MediaListEntry[]): MediaListEntry[] {
  return entries.filter(isInProgress).sort((a, b) => {
    const na = newEpisodes(a) > 0 ? 1 : 0;
    const nb = newEpisodes(b) > 0 ? 1 : 0;
    if (na !== nb) return nb - na;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
}

// ─── Day grouping (schedule + activity) ─────────────────────────────────────

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

const DAY_MS = 86_400_000;

/** "Today" / "Tomorrow" / "Yesterday" / weekday / short date, relative to now. */
export function dayLabel(unixSeconds: number, now = new Date()): string {
  const diff = Math.round(
    (startOfDay(new Date(unixSeconds * 1000)) - startOfDay(now)) / DAY_MS,
  );
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  const d = new Date(unixSeconds * 1000);
  if (Math.abs(diff) < 7)
    return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clockTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export type DayGroup<T> = { label: string; items: T[] };

export function groupByDay<T>(
  items: T[],
  at: (item: T) => number,
): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const label = dayLabel(at(item));
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** Next 7 days of airings for titles you're watching or planning. */
export function airingThisWeek(
  entries: MediaListEntry[],
  nowSeconds = Date.now() / 1000,
) {
  const horizon = nowSeconds + 7 * 86_400;
  return entries
    .filter(
      (e) =>
        e.status === "CURRENT" ||
        e.status === "REPEATING" ||
        e.status === "PLANNING",
    )
    .filter((e) => {
      const at = e.media.nextAiringEpisode?.airingAt;
      return at != null && at >= nowSeconds && at <= horizon;
    })
    .sort(
      (a, b) =>
        a.media.nextAiringEpisode!.airingAt! -
        b.media.nextAiringEpisode!.airingAt!,
    );
}

export type ScheduleDay = {
  date: Date;
  isToday: boolean;
  items: MediaListEntry[];
};

/** The next seven calendar days (today first), each with its airings from your list. */
export function weekSchedule(
  entries: MediaListEntry[],
  now = new Date(),
): ScheduleDay[] {
  const today = startOfDay(now);
  const days: ScheduleDay[] = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() + i);
    return { date, isToday: i === 0, items: [] };
  });
  for (const e of airingThisWeek(entries, now.getTime() / 1000)) {
    const at = new Date(e.media.nextAiringEpisode!.airingAt! * 1000);
    const i = Math.round((startOfDay(at) - today) / DAY_MS);
    if (i >= 0 && i < 7) days[i].items.push(e);
  }
  return days;
}

// ─── Milestones + taste (§14, §17) ──────────────────────────────────────────

const MILESTONES = {
  episodes: [50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000],
  completed: [5, 10, 25, 50, 100, 250, 500, 1000],
} as const;

export type Milestone = {
  kind: keyof typeof MILESTONES;
  current: number;
  /** Last milestone passed (0 before the first). */
  previous: number;
  target: number;
};

/** Whichever upcoming milestone (episodes or completed) you're proportionally closest to. */
export function nextMilestone(stats: ListStats): Milestone | null {
  let best: Milestone | null = null;
  let bestRatio = -1;
  for (const kind of Object.keys(MILESTONES) as Milestone["kind"][]) {
    const current = kind === "episodes" ? stats.episodes : stats.completed;
    const steps = MILESTONES[kind];
    const i = steps.findIndex((t) => t > current);
    if (i < 0) continue;
    const previous = i > 0 ? steps[i - 1] : 0;
    const ratio = (current - previous) / (steps[i] - previous);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = { kind, current, previous, target: steps[i] };
    }
  }
  return best;
}

/** Genres you watch most: completed, watching and rewatching entries, one vote each. */
export function topGenres(entries: MediaListEntry[], n = 3): string[] {
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.status !== "COMPLETED" && !isInProgress(e)) continue;
    for (const g of e.media.genres ?? [])
      counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([g]) => g);
}

/** One line describing an entry's latest change (AniList keeps only the last update). */
export function activityText(entry: MediaListEntry): string {
  switch (entry.status) {
    case "CURRENT":
      return entry.progress > 0
        ? `Watched episode ${entry.progress}`
        : "Started watching";
    case "REPEATING":
      return `Rewatching · episode ${entry.progress}`;
    case "COMPLETED":
      return "Completed";
    case "PLANNING":
      return "Added to Plan to Watch";
    case "PAUSED":
      return `Paused at episode ${entry.progress}`;
    case "DROPPED":
      return entry.progress > 0
        ? `Dropped at episode ${entry.progress}`
        : "Dropped";
    default:
      return "Updated";
  }
}

export function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 5) return "Up late";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}
