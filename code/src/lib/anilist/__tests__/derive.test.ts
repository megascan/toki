import { describe, expect, it } from "vitest";
import {
  activityText,
  airedEpisodes,
  airingThisWeek,
  continueOrder,
  dayLabel,
  formatScore,
  formatWatchTime,
  greeting,
  listStats,
  newEpisodes,
  nextMilestone,
  progressRatio,
  topGenres,
  userScore10,
  weekSchedule,
} from "@/lib/anilist/derive";
import { makeEntry, makeMedia } from "@/test/harness";

describe("anilist/derive", () => {
  it("computes airedEpisodes, newEpisodes, progressRatio, and normalized scores", () => {
    const airing = makeEntry({
      status: "CURRENT",
      progress: 4,
      score: 85,
      media: makeMedia({
        status: "RELEASING",
        episodes: 12,
        nextAiringEpisode: { episode: 7, airingAt: 2_000_000_000, timeUntilAiring: 1000 },
      }),
    });
    expect(airedEpisodes(airing)).toBe(6);
    expect(newEpisodes(airing)).toBe(2);
    expect(progressRatio(airing)).toBeCloseTo(4 / 12);
    expect(userScore10(airing)).toBe(8.5);
    expect(formatScore(8.5)).toBe("8.5");
    expect(formatScore(8)).toBe("8");

    const planning = makeEntry({ status: "PLANNING", progress: 0, score: 0 });
    expect(newEpisodes(planning)).toBe(0);
    expect(userScore10(planning)).toBeNull();
  });

  it("aggregates listStats, formatWatchTime, continueOrder, milestones, and topGenres", () => {
    const e1 = makeEntry({
      id: 1,
      status: "COMPLETED",
      progress: 12,
      score: 9,
      updatedAt: 100,
      media: makeMedia({ id: 1, duration: 24, genres: ["Action", "Drama"] }),
    });
    const e2 = makeEntry({
      id: 2,
      status: "CURRENT",
      progress: 3,
      score: 7,
      updatedAt: 200,
      media: makeMedia({
        id: 2,
        duration: 24,
        status: "RELEASING",
        genres: ["Action"],
        nextAiringEpisode: { episode: 6, airingAt: 1_800_000_000, timeUntilAiring: 100 },
      }),
    });
    const e3 = makeEntry({
      id: 3,
      status: "CURRENT",
      progress: 5,
      score: 0,
      updatedAt: 500,
      media: makeMedia({ id: 3, status: "RELEASING", nextAiringEpisode: { episode: 6, airingAt: 1_800_000_000, timeUntilAiring: 100 } }),
    });

    const stats = listStats([e1, e2, e3]);
    expect(stats).toEqual({
      total: 3,
      episodes: 20,
      minutes: 20 * 24,
      completed: 1,
      meanScore: 8,
    });
    expect(formatWatchTime(120)).toEqual({ value: "2", unit: "hours" });
    expect(formatWatchTime(60 * 120)).toEqual({ value: "5", unit: "days" });

    // e2 has unwatched aired episodes so it ranks ahead of e3 despite older updatedAt
    expect(continueOrder([e1, e3, e2]).map((e) => e.id)).toEqual([2, 3]);
    expect(nextMilestone(stats)).toEqual({ kind: "episodes", current: 20, previous: 0, target: 50 });
    expect(topGenres([e1, e2], 2)).toEqual(["Action", "Drama"]);
  });

  it("computes dayLabel, airingThisWeek, weekSchedule, activityText, and greeting", () => {
    const now = new Date(2026, 4, 10, 14, 0, 0);
    const nowSec = Math.floor(now.getTime() / 1000);
    expect(dayLabel(nowSec, now)).toBe("Today");
    expect(dayLabel(nowSec + 86_400, now)).toBe("Tomorrow");
    expect(dayLabel(nowSec - 86_400, now)).toBe("Yesterday");

    const soon = makeEntry({
      id: 1,
      status: "CURRENT",
      media: makeMedia({
        id: 1,
        nextAiringEpisode: { episode: 2, airingAt: nowSec + 3600, timeUntilAiring: 3600 },
      }),
    });
    const later = makeEntry({
      id: 2,
      status: "PLANNING",
      media: makeMedia({
        id: 2,
        nextAiringEpisode: { episode: 1, airingAt: nowSec + 2 * 86_400, timeUntilAiring: 2 * 86_400 },
      }),
    });
    const dropped = makeEntry({
      id: 3,
      status: "DROPPED",
      media: makeMedia({
        id: 3,
        nextAiringEpisode: { episode: 5, airingAt: nowSec + 1000, timeUntilAiring: 1000 },
      }),
    });

    expect(airingThisWeek([later, soon, dropped], nowSec).map((e) => e.id)).toEqual([1, 2]);
    const schedule = weekSchedule([later, soon, dropped], now);
    expect(schedule).toHaveLength(7);
    expect(schedule[0].isToday).toBe(true);
    expect(schedule[0].items.map((e) => e.id)).toEqual([1]);
    expect(schedule[2].items.map((e) => e.id)).toEqual([2]);

    expect(activityText(makeEntry({ status: "CURRENT", progress: 4 }))).toBe("Watched episode 4");
    expect(activityText(makeEntry({ status: "COMPLETED" }))).toBe("Completed");
    expect(activityText(makeEntry({ status: "PLANNING" }))).toBe("Added to Plan to Watch");

    expect(greeting(new Date(2026, 0, 1, 2, 0))).toBe("Up late");
    expect(greeting(new Date(2026, 0, 1, 9, 0))).toBe("Good morning");
    expect(greeting(new Date(2026, 0, 1, 15, 0))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 0, 1, 21, 0))).toBe("Good evening");
  });
});
