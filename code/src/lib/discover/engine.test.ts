import { describe, expect, it } from "vitest";
import {
  MAX_PICKS_PER_SCAN,
  MIN_MATCH_SCORE,
  buildTagProfile,
  entryProgressFactor,
  isWithinLookback,
  rankCandidates,
  scoreMediaAgainstProfile,
  type MediaTag,
  type ProfileEntry,
  type TagWeight,
} from "./engine";

function tag(name: string, rank: number | null, isMediaSpoiler = false): MediaTag {
  return { name, rank, isMediaSpoiler };
}

describe("entryProgressFactor", () => {
  it("returns 1 for COMPLETED and REPEATING regardless of casing", () => {
    expect(entryProgressFactor({ status: "COMPLETED", score: 8, progress: 0, media: null })).toBe(1);
    expect(entryProgressFactor({ status: "repeating", score: 8, progress: 2, media: null })).toBe(1);
  });

  it("returns 0 for non-active statuses and CURRENT with zero progress", () => {
    expect(entryProgressFactor({ status: "PLANNING", score: 0, progress: 0, media: null })).toBe(0);
    expect(entryProgressFactor({ status: "DROPPED", score: 4, progress: 5, media: { episodes: 12, tags: null } })).toBe(0);
    expect(entryProgressFactor({ status: "PAUSED", score: 7, progress: 6, media: { episodes: 12, tags: null } })).toBe(0);
    expect(entryProgressFactor({ status: "CURRENT", score: 7, progress: 0, media: { episodes: 12, tags: null } })).toBe(0);
    expect(entryProgressFactor({ status: "CURRENT", score: 7, progress: null, media: { episodes: 12, tags: null } })).toBe(0);
  });

  it("scales CURRENT entries by progress/episodes with a 0.12 floor and 1.0 ceiling", () => {
    expect(entryProgressFactor({ status: "CURRENT", score: 8, progress: 1, media: { episodes: 24, tags: null } })).toBe(0.12);
    expect(entryProgressFactor({ status: "CURRENT", score: 8, progress: 6, media: { episodes: 12, tags: null } })).toBe(0.5);
    expect(entryProgressFactor({ status: "CURRENT", score: 8, progress: 15, media: { episodes: 12, tags: null } })).toBe(1);
  });

  it("ramps CURRENT entries with unknown episode count up to 0.8", () => {
    expect(entryProgressFactor({ status: "CURRENT", score: 8, progress: 4, media: { episodes: null, tags: null } })).toBeCloseTo(
      0.37,
    );
    expect(entryProgressFactor({ status: "CURRENT", score: 8, progress: 20, media: { episodes: null, tags: null } })).toBe(0.8);
  });
});

describe("buildTagProfile", () => {
  it("weights tags by score, rank, and progress, skips spoilers/low-rank tags, and caps at topN", () => {
    const entries: ProfileEntry[] = [
      {
        status: "COMPLETED",
        score: 8,
        progress: 12,
        media: {
          episodes: 12,
          tags: [
            tag("Time Manipulation", 90),
            tag("Plot Twist", 95, true), // spoiler skipped
            tag("Minor Tag", 40), // below minTagRank
          ],
        },
      },
      {
        status: "CURRENT",
        score: 0, // unscored -> scoreBoost = 1
        progress: 6,
        media: {
          episodes: 12, // progressFactor = 0.5
          tags: [tag("Time Manipulation", 80), tag("Ensemble Cast", 80)],
        },
      },
      {
        status: "PLANNING",
        score: 10,
        progress: 0,
        media: { episodes: 12, tags: [tag("Ignored", 100)] },
      },
    ];

    const profile = buildTagProfile(entries, { minTagRank: 60, topN: 2 });
    // Time Manipulation: (0.8 * 0.9 * 1) + (1 * 0.8 * 0.5) = 0.72 + 0.40 = 1.12, count 2
    // Ensemble Cast: 1 * 0.8 * 0.5 = 0.40, count 1
    expect(profile).toEqual([
      { tagName: "Time Manipulation", weight: 1.12, count: 2 },
      { tagName: "Ensemble Cast", weight: 0.4, count: 1 },
    ]);
  });

  it("breaks weight ties by tag count and respects topN", () => {
    const entries: ProfileEntry[] = [
      { status: "COMPLETED", score: 10, progress: 12, media: { episodes: 12, tags: [tag("Single", 100)] } },
      { status: "COMPLETED", score: 5, progress: 12, media: { episodes: 12, tags: [tag("Double", 100)] } },
      { status: "COMPLETED", score: 5, progress: 12, media: { episodes: 12, tags: [tag("Double", 100)] } },
    ];

    const profile = buildTagProfile(entries, { minTagRank: 50, topN: 1 });
    expect(profile).toEqual([{ tagName: "Double", weight: 1, count: 2 }]);
  });
});

describe("scoreMediaAgainstProfile", () => {
  const profile: TagWeight[] = Array.from({ length: 10 }, (_, i) => ({
    tagName: `Tag${i}`,
    weight: 10 - i,
    count: 1,
  }));

  it("returns 0 for missing media tags or empty profile", () => {
    expect(scoreMediaAgainstProfile({ tags: null }, profile, 60)).toEqual({ score: 0, matchedTags: [] });
    expect(scoreMediaAgainstProfile({ tags: [tag("Tag0", 90)] }, [], 60)).toEqual({ score: 0, matchedTags: [] });
  });

  it("sums weight * rankFactor, ignores spoilers/low rank, and caps matchedTags at 8 sorted by contribution", () => {
    const mediaTags: MediaTag[] = [
      ...Array.from({ length: 9 }, (_, i) => tag(`Tag${i}`, 80)),
      tag("Tag9", 90, true), // spoiler ignored
      tag("Tag9", 50, false), // below minTagRank ignored
    ];

    const result = scoreMediaAgainstProfile({ tags: mediaTags }, profile, 60);
    // Sum of weights 10..2 = 54; * 0.8 = 43.2
    expect(result.score).toBe(43.2);
    expect(result.matchedTags).toHaveLength(8);
    expect(result.matchedTags[0]).toBe("Tag0");
    expect(result.matchedTags[7]).toBe("Tag7");
  });
});

describe("isWithinLookback", () => {
  const now = new Date("2026-04-15T00:00:00.000Z");

  it("returns true when startDate or year is missing", () => {
    expect(isWithinLookback(null, 90, now)).toBe(true);
    expect(isWithinLookback({ year: null, month: 4, day: 1 }, 90, now)).toBe(true);
  });

  it("checks whether the start date falls on or after the lookback cutoff", () => {
    expect(isWithinLookback({ year: 2026, month: 3, day: 1 }, 90, now)).toBe(true);
    expect(isWithinLookback({ year: 2026, month: 1, day: 15 }, 90, now)).toBe(true);
    expect(isWithinLookback({ year: 2025, month: 12, day: 1 }, 90, now)).toBe(false);
    // Missing month/day defaults to Jan 1
    expect(isWithinLookback({ year: 2026, month: null, day: null }, 120, now)).toBe(true);
    expect(isWithinLookback({ year: 2026, month: null, day: null }, 30, now)).toBe(false);
  });
});

describe("rankCandidates", () => {
  const profile: TagWeight[] = [
    { tagName: "Fantasy", weight: 3, count: 4 },
    { tagName: "Mystery", weight: 1, count: 2 },
  ];

  it("filters excluded ids and sub-threshold scores, sorts best first, and respects limit", () => {
    const candidates = [
      { id: 1, tags: [tag("Fantasy", 90)] }, // score 2.7 (excluded)
      { id: 2, tags: [tag("Mystery", 80)] }, // score 0.8 (< MIN_MATCH_SCORE)
      { id: 3, tags: [tag("Fantasy", 60)] }, // score 1.8
      { id: 4, tags: [tag("Fantasy", 90), tag("Mystery", 80)] }, // score 3.5
      { id: 5, tags: [tag("Fantasy", 80)] }, // score 2.4
    ];

    const ranked = rankCandidates(candidates, profile, {
      minTagRank: 50,
      excludeIds: new Set([1]),
      limit: 2,
    });

    expect(ranked.map((r) => r.media.id)).toEqual([4, 5]);
    expect(ranked[0].score).toBe(3.5);
    expect(ranked[1].score).toBe(2.4);
    expect(ranked.every((r) => r.score >= MIN_MATCH_SCORE)).toBe(true);
  });

  it("caps results at MAX_PICKS_PER_SCAN by default", () => {
    const candidates = Array.from({ length: MAX_PICKS_PER_SCAN + 5 }, (_, i) => ({
      id: i + 1,
      tags: [tag("Fantasy", 80)],
    }));

    const ranked = rankCandidates(candidates, profile, {
      minTagRank: 50,
      excludeIds: new Set(),
    });
    expect(ranked).toHaveLength(MAX_PICKS_PER_SCAN);
  });
});
