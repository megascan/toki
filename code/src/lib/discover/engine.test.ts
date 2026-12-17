import { describe, expect, it } from "vitest";
import {
  MIN_MATCH_SCORE,
  buildTagProfile,
  entryProgressFactor,
  isWithinLookback,
  rankCandidates,
  scoreMediaAgainstProfile,
  type MediaTag,
  type ProfileEntry,
} from "./engine";

function tag(name: string, rank: number | null, isMediaSpoiler = false): MediaTag {
  return { name, rank, isMediaSpoiler };
}

describe("entryProgressFactor", () => {
  it("returns 1 for COMPLETED and REPEATING regardless of casing", () => {
    expect(entryProgressFactor({ score: 8, progress: 0, status: "COMPLETED", media: null })).toBe(1);
    expect(entryProgressFactor({ score: 8, progress: 2, status: "repeating", media: null })).toBe(1);
  });

  it("returns 0 for non-active statuses and CURRENT with zero/null progress", () => {
    expect(entryProgressFactor({ score: 9, progress: 5, status: "PAUSED", media: { episodes: 12, tags: [] } })).toBe(0);
    expect(entryProgressFactor({ score: 9, progress: 5, status: "DROPPED", media: { episodes: 12, tags: [] } })).toBe(0);
    expect(entryProgressFactor({ score: 9, progress: 5, status: "PLANNING", media: { episodes: 12, tags: [] } })).toBe(0);
    expect(entryProgressFactor({ score: 9, progress: 0, status: "CURRENT", media: { episodes: 12, tags: [] } })).toBe(0);
    expect(entryProgressFactor({ score: 9, progress: null, status: "CURRENT", media: { episodes: 12, tags: [] } })).toBe(0);
  });

  it("scales CURRENT entries by progress/episodes with a 0.12 floor and 1.0 cap", () => {
    expect(entryProgressFactor({ score: 8, progress: 1, status: "CURRENT", media: { episodes: 24, tags: [] } })).toBe(0.12);
    expect(entryProgressFactor({ score: 8, progress: 6, status: "CURRENT", media: { episodes: 12, tags: [] } })).toBe(0.5);
    expect(entryProgressFactor({ score: 8, progress: 15, status: "CURRENT", media: { episodes: 12, tags: [] } })).toBe(1);
  });

  it("ramps CURRENT entries with unknown episode count toward 0.8", () => {
    expect(entryProgressFactor({ score: 8, progress: 4, status: "CURRENT", media: { episodes: null, tags: [] } })).toBeCloseTo(0.37, 5);
    expect(entryProgressFactor({ score: 8, progress: 20, status: "CURRENT", media: { episodes: null, tags: [] } })).toBe(0.8);
  });
});

describe("buildTagProfile", () => {
  it("weights tags by score, rank, and progress while skipping spoilers and low-rank tags", () => {
    const entries: ProfileEntry[] = [
      {
        score: 8, // boost 0.8
        progress: 12,
        status: "COMPLETED", // progressFactor 1
        media: {
          episodes: 12,
          tags: [
            tag("Time Manipulation", 90), // 0.8 * 0.9 * 1 = 0.72
            tag("Plot Twist", 95, true), // spoiler -> skipped
            tag("Low Rank", 40), // < 60 -> skipped
            tag("", 90), // empty name -> skipped
          ],
        },
      },
      {
        score: 0, // unscored -> boost 1
        progress: 6,
        status: "CURRENT", // progressFactor 0.5
        media: {
          episodes: 12,
          tags: [
            tag("Time Manipulation", 80), // 1 * 0.8 * 0.5 = 0.40 -> total 1.12, count 2
            tag("Detective", 100), // 1 * 1.0 * 0.5 = 0.50, count 1
          ],
        },
      },
      {
        score: 10,
        progress: 12,
        status: "DROPPED", // ignored
        media: { episodes: 12, tags: [tag("Dropped Tag", 100)] },
      },
    ];

    expect(buildTagProfile(entries, { minTagRank: 60, topN: 10 })).toEqual([
      { tagName: "Time Manipulation", weight: 1.12, count: 2 },
      { tagName: "Detective", weight: 0.5, count: 1 },
    ]);
  });

  it("breaks weight ties by higher count and caps output at topN", () => {
    const entries: ProfileEntry[] = [
      {
        score: 10,
        progress: 12,
        status: "COMPLETED",
        media: { episodes: 12, tags: [tag("Single", 100), tag("Double", 50)] },
      },
      {
        score: 10,
        progress: 12,
        status: "COMPLETED",
        media: { episodes: 12, tags: [tag("Double", 50), tag("Third", 80)] },
      },
    ];

    expect(buildTagProfile(entries, { minTagRank: 50, topN: 2 })).toEqual([
      { tagName: "Double", weight: 1, count: 2 },
      { tagName: "Single", weight: 1, count: 1 },
    ]);
  });
});

describe("scoreMediaAgainstProfile", () => {
  it("returns zero when media has no tags or profile is empty", () => {
    expect(scoreMediaAgainstProfile({ tags: null }, [{ tagName: "Mecha", weight: 2, count: 1 }], 60)).toEqual({
      score: 0,
      matchedTags: [],
    });
    expect(scoreMediaAgainstProfile({ tags: [tag("Mecha", 90)] }, [], 60)).toEqual({
      score: 0,
      matchedTags: [],
    });
  });

  it("filters spoilers/low ranks, sums contributions, and caps matchedTags at 8", () => {
    const profile = Array.from({ length: 10 }, (_, i) => ({
      tagName: `Tag${i}`,
      weight: i + 1,
      count: 1,
    }));
    const mediaTags = [
      ...Array.from({ length: 10 }, (_, i) => tag(`Tag${i}`, 80)),
      tag("Tag9", 100, true), // spoiler -> ignored
      tag("Tag0", 50), // below minTagRank -> ignored
    ];

    const res = scoreMediaAgainstProfile({ tags: mediaTags }, profile, 60);
    // Sum of (1..10) * 0.8 = 55 * 0.8 = 44
    expect(res.score).toBe(44);
    expect(res.matchedTags).toHaveLength(8);
    expect(res.matchedTags[0]).toBe("Tag9");
    expect(res.matchedTags[7]).toBe("Tag2");
  });
});

describe("isWithinLookback", () => {
  const now = new Date(Date.UTC(2026, 5, 15)); // 2026-06-15

  it("returns true when startDate or year is missing", () => {
    expect(isWithinLookback(null, 90, now)).toBe(true);
    expect(isWithinLookback(undefined, 90, now)).toBe(true);
    expect(isWithinLookback({ year: null, month: 5, day: 1 }, 90, now)).toBe(true);
  });

  it("evaluates lookback window boundaries and defaults missing month/day to 1", () => {
    expect(isWithinLookback({ year: 2026, month: 3, day: 17 }, 90, now)).toBe(true); // exactly 90 days ago
    expect(isWithinLookback({ year: 2026, month: 3, day: 16 }, 90, now)).toBe(false); // 91 days ago
    expect(isWithinLookback({ year: 2026, month: null, day: null }, 170, now)).toBe(true); // 2026-01-01 is 165d ago
    expect(isWithinLookback({ year: 2026, month: null, day: null }, 160, now)).toBe(false);
  });
});

describe("rankCandidates", () => {
  it("excludes listed ids, filters below MIN_MATCH_SCORE, sorts descending, and respects limit", () => {
    const profile = [{ tagName: "Cyberpunk", weight: 2, count: 2 }];
    const candidates = [
      { id: 1, tags: [tag("Cyberpunk", 100)] }, // score 2.0 (excluded)
      { id: 2, tags: [tag("Cyberpunk", 70)] }, // score 1.4 (< MIN_MATCH_SCORE = 1.5)
      { id: 3, tags: [tag("Cyberpunk", 80)] }, // score 1.6
      { id: 4, tags: [tag("Cyberpunk", 95)] }, // score 1.9
      { id: 5, tags: [tag("Cyberpunk", 90)] }, // score 1.8
    ];

    expect(MIN_MATCH_SCORE).toBe(1.5);
    const ranked = rankCandidates(candidates, profile, {
      minTagRank: 60,
      excludeIds: new Set([1]),
      limit: 2,
    });

    expect(ranked.map((r) => r.media.id)).toEqual([4, 5]);
    expect(ranked.map((r) => r.score)).toEqual([1.9, 1.8]);
  });
});
