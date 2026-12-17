import { describe, expect, it } from "vitest";
import {
  ANILIST_GENRES,
  GENRES_PER_SCAN,
  MIN_QUALITY,
  exploreCandidates,
  franchiseKey,
  genreShares,
  matchCeiling,
  pickExploreGenres,
  reasonText,
} from "./explore";
import type { CandidateMedia, TasteNode } from "./fetch";

function makeTaste(genres: string[], status = "COMPLETED", progress = 12): TasteNode {
  return {
    mediaId: Math.floor(Math.random() * 100_000),
    score: 8,
    progress,
    status,
    media: {
      episodes: 12,
      genres,
      tags: [],
      title: { romaji: "Sample", english: "Sample", userPreferred: "Sample" },
      description: null,
    },
  };
}

function makeCandidate(overrides: Partial<CandidateMedia> & { id: number; titleRomaji: string }): CandidateMedia {
  const { id, titleRomaji, ...rest } = overrides;
  return {
    id,
    title: { romaji: titleRomaji, english: null, native: null, userPreferred: titleRomaji },
    coverImage: { extraLarge: null, large: null, medium: null, color: null },
    bannerImage: null,
    siteUrl: null,
    status: "RELEASING",
    format: "TV",
    episodes: 12,
    averageScore: 80,
    popularity: 5000,
    season: "SPRING",
    seasonYear: 2026,
    startDate: { year: 2026, month: 4, day: 1 },
    genres: ["Sports"],
    tags: [],
    nextAiringEpisode: null,
    description: null,
    ...rest,
  };
}

describe("pickExploreGenres", () => {
  it("excludes Ecchi unless includeAdult is true and rotates unfamiliar genres by day", () => {
    const shares = new Map<string, number>([
      ["Action", 0.5],
      ["Comedy", 0.2],
      ["Drama", 0.05], // < 0.1 unfamiliar, but after 0-share genres
    ]);

    const day0 = pickExploreGenres(shares, { includeAdult: false, day: 0 });
    const day1 = pickExploreGenres(shares, { includeAdult: false, day: 1 });
    expect(day0).toHaveLength(GENRES_PER_SCAN);
    expect(day1).toHaveLength(GENRES_PER_SCAN);
    expect(day0).not.toEqual(day1);
    expect(day0[1]).toBe(day1[0]);

    // Check Ecchi exclusion across all rotations when includeAdult is false
    const allDaysNoAdult = new Set<string>();
    for (let d = 0; d < ANILIST_GENRES.length; d++) {
      for (const g of pickExploreGenres(shares, { includeAdult: false, day: d })) {
        allDaysNoAdult.add(g);
      }
    }
    expect(allDaysNoAdult.has("Ecchi")).toBe(false);
    expect(allDaysNoAdult.has("Action")).toBe(false);
    expect(allDaysNoAdult.has("Comedy")).toBe(false);

    // Ecchi is eligible when includeAdult is true
    const allDaysAdult = new Set<string>();
    for (let d = 0; d < ANILIST_GENRES.length; d++) {
      for (const g of pickExploreGenres(shares, { includeAdult: true, day: d })) {
        allDaysAdult.add(g);
      }
    }
    expect(allDaysAdult.has("Ecchi")).toBe(true);
  });

  it("returns the entire unfamiliar pool without rotating when pool size <= GENRES_PER_SCAN", () => {
    const shares = new Map<string, number>(
      ANILIST_GENRES.filter((g) => g !== "Sports" && g !== "Mecha").map((g) => [g, 0.5]),
    );
    expect(pickExploreGenres(shares, { includeAdult: false, day: 99 })).toEqual(["Mecha", "Sports"]);
  });
});

describe("genreShares", () => {
  it("computes shares over active entries only and deduplicates genres per entry", () => {
    const taste: TasteNode[] = [
      makeTaste(["Action", "Action", "Drama"], "COMPLETED"),
      makeTaste(["Action", "Comedy"], "CURRENT", 4),
      makeTaste(["Horror"], "DROPPED", 2), // ignored (progressFactor = 0)
      makeTaste(["Sports"], "CURRENT", 0), // ignored (progress = 0)
    ];

    const shares = genreShares(taste);
    expect(shares.get("Action")).toBe(1);
    expect(shares.get("Drama")).toBe(0.5);
    expect(shares.get("Comedy")).toBe(0.5);
    expect(shares.has("Horror")).toBe(false);
    expect(shares.has("Sports")).toBe(false);
  });

  it("returns an empty map when there are no active entries", () => {
    expect(genreShares([makeTaste(["Action"], "PLANNING")]).size).toBe(0);
  });
});

describe("franchiseKey", () => {
  it("normalizes NFKD, strips punctuation and colon subtitles, and keeps up to three words", () => {
    expect(franchiseKey({ romaji: "Gintama°" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Gintama'" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Gintama: THE FINAL" })).toBe("gintama");
    expect(franchiseKey({ romaji: "Kimi no Na wa." })).toBe("kimi no na");
    expect(franchiseKey({ romaji: "Kimi no Suizou wo Tabetai" })).toBe("kimi no suizou");
    expect(franchiseKey({ romaji: "Pokémon: Indigo League" })).toBe("pokemon");
    expect(franchiseKey({ romaji: null, english: "Attack on Titan: Final", userPreferred: null })).toBe(
      "attack on titan",
    );
  });
});

describe("matchCeiling", () => {
  it("returns Infinity when there are no picks and half the median otherwise", () => {
    expect(matchCeiling([])).toBe(Number.POSITIVE_INFINITY);
    expect(matchCeiling([2, 6, 10])).toBe(3);
    expect(matchCeiling([1, 4, 8, 12])).toBe(4);
  });
});

describe("exploreCandidates", () => {
  it("enforces quality floors, upcoming popularity median, match ceiling, adult filter, franchise dedup, and per-genre cap", () => {
    // 10 Action shows + 1 Music show -> Action share 1.0 (familiar), Music share 0.0909 (< 0.1 unfamiliar, not brandNew)
    const taste: TasteNode[] = [
      ...Array.from({ length: 10 }, () => makeTaste(["Action"])),
      makeTaste(["Action", "Music"]),
    ];

    const profile = [{ tagName: "Swordplay", weight: 4, count: 4 }];

    const candidates: CandidateMedia[] = [
      // Excluded by id
      makeCandidate({ id: 1, titleRomaji: "Excluded Sports", genres: ["Sports"], averageScore: 90 }),
      // Below MIN_QUALITY (69 < 70) -> dropped
      makeCandidate({ id: 2, titleRomaji: "Low Score Sports", genres: ["Sports"], averageScore: MIN_QUALITY - 1 }),
      // Above matchCeiling (score 4 * 0.8 = 3.2 >= 3) -> dropped
      makeCandidate({
        id: 3,
        titleRomaji: "Too Familiar Tag",
        genres: ["Sports"],
        averageScore: 88,
        tags: [{ name: "Swordplay", rank: 80, isMediaSpoiler: false }],
      }),
      // Ecchi excluded when includeAdult is false
      makeCandidate({ id: 4, titleRomaji: "Adult Show", genres: ["Ecchi", "Sports"], averageScore: 85 }),
      // Familiar genre only -> dropped
      makeCandidate({ id: 5, titleRomaji: "Pure Action", genres: ["Action"], averageScore: 95 }),
      // Franchise dedup: higher score wins, sibling dropped
      makeCandidate({ id: 6, titleRomaji: "Haikyuu!!: Karasuno", genres: ["Sports"], averageScore: 89 }),
      makeCandidate({ id: 7, titleRomaji: "Haikyuu!!: Nekoma", genres: ["Sports"], averageScore: 85 }),
      // Second distinct Sports show -> allowed (MAX_PER_GENRE = 2)
      makeCandidate({ id: 8, titleRomaji: "Ping Pong", genres: ["Sports"], averageScore: 86 }),
      // Third Sports show -> dropped by MAX_PER_GENRE
      makeCandidate({ id: 9, titleRomaji: "Slam Dunk", genres: ["Sports"], averageScore: 84 }),
      // Rarely watched (Music, share ~0.091) -> brandNew: false
      makeCandidate({ id: 10, titleRomaji: "Bocchi Concert", genres: ["Music"], averageScore: 82 }),
      // Upcoming without score: popMedian of [1000, 9000] is 9000 -> id 11 qualifies at MIN_QUALITY (70), id 12 dropped
      makeCandidate({
        id: 11,
        titleRomaji: "Hyped Upcoming Mecha",
        status: "NOT_YET_RELEASED",
        genres: ["Mecha"],
        averageScore: null,
        popularity: 9000,
      }),
      makeCandidate({
        id: 12,
        titleRomaji: "Obscure Upcoming Mecha",
        status: "NOT_YET_RELEASED",
        genres: ["Mecha"],
        averageScore: null,
        popularity: 1000,
      }),
    ];

    const out = exploreCandidates(candidates, taste, {
      profile,
      minTagRank: 60,
      excludeIds: new Set([1]),
      matchCeiling: 3,
      includeAdult: false,
    });

    expect(out.map((o) => o.media.id)).toEqual([6, 8, 10, 11]);
    expect(out[0].reason).toEqual({ genres: ["Sports"], brandNew: true });
    expect(out[2].reason).toEqual({ genres: ["Music"], brandNew: false });
    expect(out[3].quality).toBe(MIN_QUALITY);
  });

  it("returns empty when taste has no active entries", () => {
    const out = exploreCandidates(
      [makeCandidate({ id: 1, titleRomaji: "Sports Show", genres: ["Sports"], averageScore: 85 })],
      [],
      { profile: [], minTagRank: 60, excludeIds: new Set(), matchCeiling: Infinity, includeAdult: false },
    );
    expect(out).toEqual([]);
  });
});

describe("reasonText", () => {
  it("formats brand-new and rarely-watched explore reasons", () => {
    expect(reasonText({ genres: ["Mecha"], brandNew: true })).toBe("Mecha — new for you");
    expect(reasonText({ genres: ["Sports", "Music"], brandNew: false })).toBe("You rarely watch Sports & Music");
  });
});
