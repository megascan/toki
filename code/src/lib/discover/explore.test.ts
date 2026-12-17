import { describe, expect, it } from "vitest";
import type { TagWeight } from "./engine";
import {
  ANILIST_GENRES,
  GENRES_PER_SCAN,
  MIN_QUALITY,
  UNFAMILIAR_SHARE,
  exploreCandidates,
  franchiseKey,
  genreShares,
  matchCeiling,
  pickExploreGenres,
  reasonText,
} from "./explore";
import type { CandidateMedia, TasteNode } from "./fetch";

function makeTaste(id: number, genres: string[], status = "COMPLETED", progress = 12): TasteNode {
  return {
    mediaId: id,
    status,
    score: 8,
    progress,
    media: {
      episodes: 12,
      genres,
      tags: [],
      title: { romaji: `Show ${id}`, english: `Show ${id}`, userPreferred: `Show ${id}` },
      description: null,
    },
  };
}

function makeCandidate(overrides: Partial<CandidateMedia> & { id: number }): CandidateMedia {
  return {
    title: {
      romaji: `Candidate ${overrides.id}`,
      english: `Candidate ${overrides.id}`,
      native: null,
      userPreferred: `Candidate ${overrides.id}`,
    },
    coverImage: { large: null, medium: null, color: null },
    bannerImage: null,
    siteUrl: null,
    status: "RELEASING",
    format: "TV",
    episodes: 12,
    averageScore: 80,
    popularity: 10000,
    season: "SPRING",
    seasonYear: 2026,
    startDate: { year: 2026, month: 4, day: 1 },
    genres: ["Mecha"],
    tags: [],
    nextAiringEpisode: null,
    description: null,
    ...overrides,
  };
}

describe("pickExploreGenres", () => {
  it("filters out familiar genres and Ecchi unless includeAdult is true, rotating by day", () => {
    const shares = new Map<string, number>([
      ["Action", 0.5],
      ["Fantasy", UNFAMILIAR_SHARE], // not strictly below threshold
      ["Comedy", 0.05],
    ]);

    const day0 = pickExploreGenres(shares, { includeAdult: false, day: 0 });
    const day1 = pickExploreGenres(shares, { includeAdult: false, day: 1 });

    expect(day0).toHaveLength(GENRES_PER_SCAN);
    expect(day0).not.toContain("Action");
    expect(day0).not.toContain("Fantasy");
    expect(day0).not.toContain("Ecchi");
    expect(day0).not.toEqual(day1);

    const adultPool = new Set<string>();
    for (let d = 0; d < ANILIST_GENRES.length; d++) {
      for (const g of pickExploreGenres(shares, { includeAdult: true, day: d })) adultPool.add(g);
    }
    expect(adultPool.has("Ecchi")).toBe(true);
  });

  it("returns the entire pool when fewer than GENRES_PER_SCAN genres are unfamiliar", () => {
    const shares = new Map(ANILIST_GENRES.map((g) => [g, 0.5]));
    shares.set("Mecha", 0);
    shares.set("Sports", 0.02);

    expect(pickExploreGenres(shares, { includeAdult: false, day: 3 })).toEqual(["Mecha", "Sports"]);
  });
});

describe("genreShares", () => {
  it("computes genre fractions across active entries and deduplicates repeated genres per entry", () => {
    const taste: TasteNode[] = [
      makeTaste(1, ["Action", "Action", "Drama"]),
      makeTaste(2, ["Action", "Comedy"]),
      makeTaste(3, ["Horror"], "PLANNING", 0), // ignored (progress factor 0)
    ];

    const shares = genreShares(taste);
    expect(shares.get("Action")).toBe(1);
    expect(shares.get("Drama")).toBe(0.5);
    expect(shares.get("Comedy")).toBe(0.5);
    expect(shares.has("Horror")).toBe(false);
  });

  it("returns an empty map when no entries qualify", () => {
    expect(genreShares([makeTaste(1, ["Action"], "DROPPED", 3)]).size).toBe(0);
  });
});

describe("franchiseKey", () => {
  it("normalizes punctuation, strips subtitles after colons, and keeps the first three words", () => {
    expect(franchiseKey({ romaji: "Gintama°" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Gintama'" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Gintama: THE FINAL" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Kimi no Na wa." })).toBe("kimi no na");
    expect(franchiseKey({ romaji: "Kimi no Suizou wo Tabetai" })).toBe("kimi no suizou");
    expect(franchiseKey({ english: "Fallback Title" })).toBe("fallback title");
  });
});

describe("matchCeiling", () => {
  it("returns Infinity when there are no picks and half the median otherwise", () => {
    expect(matchCeiling([])).toBe(Infinity);
    expect(matchCeiling([2, 10, 6])).toBe(3);
    expect(matchCeiling([2, 4, 8, 10])).toBe(4);
  });
});

describe("exploreCandidates", () => {
  const taste: TasteNode[] = Array.from({ length: 12 }, (_, i) =>
    makeTaste(i + 1, i === 0 ? ["Action", "Sci-Fi"] : ["Action", "Fantasy"]),
  );
  // Action: 1.0, Fantasy: 11/12, Sci-Fi: 1/12 (< 0.1, seen before), Mecha/Sports: 0 (brandNew)
  const profile: TagWeight[] = [{ tagName: "Swordplay", weight: 5, count: 5 }];

  it("returns empty array when taste has no qualifying entries", () => {
    expect(
      exploreCandidates([makeCandidate({ id: 1 })], [], {
        profile,
        minTagRank: 60,
        excludeIds: new Set(),
        matchCeiling: 2,
        includeAdult: false,
      }),
    ).toEqual([]);
  });

  it("filters by excludeIds, adult setting, matchCeiling, quality, franchise dedup, and per-genre cap", () => {
    const candidates: CandidateMedia[] = [
      makeCandidate({ id: 1, genres: ["Mecha"], averageScore: 85 }), // excluded
      makeCandidate({ id: 2, genres: ["Ecchi", "Mecha"], averageScore: 90 }), // filtered when includeAdult=false
      makeCandidate({
        id: 3,
        genres: ["Mecha"],
        averageScore: 90,
        tags: [{ name: "Swordplay", rank: 80, isMediaSpoiler: false }], // score 4 >= ceiling 2
      }),
      makeCandidate({ id: 4, genres: ["Action", "Fantasy"], averageScore: 95 }), // no unfamiliar genre
      makeCandidate({ id: 5, genres: ["Mecha"], averageScore: MIN_QUALITY - 1 }), // too low quality
      makeCandidate({
        id: 6,
        title: { romaji: "Gundam: Alpha", english: null, native: null, userPreferred: null },
        genres: ["Mecha"],
        averageScore: 88,
      }),
      makeCandidate({
        id: 7,
        title: { romaji: "Gundam: Beta", english: null, native: null, userPreferred: null },
        genres: ["Mecha"],
        averageScore: 86, // duplicate franchise "gundam"
      }),
      makeCandidate({ id: 8, genres: ["Mecha"], averageScore: 84 }), // 2nd Mecha allowed
      makeCandidate({ id: 9, genres: ["Mecha"], averageScore: 82 }), // 3rd Mecha capped (MAX_PER_GENRE = 2)
      makeCandidate({
        id: 10,
        genres: ["Sci-Fi"],
        averageScore: 80, // seen once before -> brandNew = false
      }),
      makeCandidate({
        id: 11,
        status: "NOT_YET_RELEASED",
        averageScore: null,
        popularity: 50000, // above upcoming median -> quality = MIN_QUALITY
        genres: ["Sports"],
      }),
      makeCandidate({
        id: 12,
        status: "NOT_YET_RELEASED",
        averageScore: null,
        popularity: 1000, // below upcoming median -> dropped
        genres: ["Sports"],
      }),
    ];

    const picks = exploreCandidates(candidates, taste, {
      profile,
      minTagRank: 60,
      excludeIds: new Set([1]),
      matchCeiling: 2,
      includeAdult: false,
    });

    expect(picks.map((p) => p.media.id)).toEqual([6, 8, 10, 11]);
    expect(picks[0].reason).toEqual({ genres: ["Mecha"], brandNew: true });
    expect(picks[2].reason).toEqual({ genres: ["Sci-Fi"], brandNew: false });
    expect(picks[3].quality).toBe(MIN_QUALITY);
  });
});

describe("reasonText", () => {
  it("formats brand-new and rarely-watched genre reasons", () => {
    expect(reasonText({ genres: ["Mecha"], brandNew: true })).toBe("Mecha — new for you");
    expect(reasonText({ genres: ["Mecha", "Sci-Fi"], brandNew: false })).toBe(
      "You rarely watch Mecha & Sci-Fi",
    );
  });
});
