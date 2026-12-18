import { describe, expect, it, vi } from "vitest";
import {
  MAX_QUERIES,
  findEpisodeByTitle,
  isWrongSeason,
  listingFit,
  matchScore,
  rankListings,
  resolveRanked,
  seasonOf,
  titleQueryCandidates,
  type ListingInfo,
  type MatchTarget,
  type SearchListing,
} from "./matching";

describe("titleQueryCandidates", () => {
  it("prioritizes primary/english/userPreferred/romaji, generates variants, deduplicates, and caps at MAX_QUERIES", () => {
    const queries = titleQueryCandidates(
      {
        english: "Re:ZERO -Starting Life in Another World- Season 2",
        romaji: "Re:Zero kara Hajimeru Isekai Seikatsu 2nd Season",
        userPreferred: "Re:Zero kara Hajimeru Isekai Seikatsu 2nd Season",
        synonyms: ["Re:Zero 2", "リゼロ", "Unrelated Translation Title"],
      },
      "Re:ZERO Season 2",
    );

    expect(queries[0]).toBe("Re:ZERO Season 2");
    expect(queries).toContain("Re:ZERO -Starting Life in Another World- Season 2");
    expect(queries).toContain("Re:ZERO -Starting Life in Another World-");
    expect(queries).toContain("Re:Zero kara Hajimeru Isekai Seikatsu");
    expect(queries).not.toContain("リゼロ");
    expect(queries).not.toContain("Unrelated Translation Title");
    expect(queries.length).toBeLessThanOrEqual(MAX_QUERIES);
  });

  it("applies punctuation/spacing variants and falls back to Latin synonyms when English title is missing", () => {
    const variants = titleQueryCandidates({
      english: "Girls und Panzer (2012)",
      romaji: "PERSONA5 the Animation",
    });
    expect(variants).toContain("Girls & Panzer (2012)");
    expect(variants).toContain("Girls und Panzer");
    expect(variants).toContain("PERSONA 5 the Animation");

    const noEnglish = titleQueryCandidates({
      romaji: "Dawang Raoming",
      synonyms: ["Spare Me, Great Lord!", "大王饶命"],
    });
    expect(noEnglish).toContain("Spare Me, Great Lord!");
    expect(noEnglish).not.toContain("大王饶命");
  });
});

describe("seasonOf", () => {
  it("extracts explicit season numbers across formats", () => {
    expect(seasonOf("Attack on Titan Season 3")).toBe(3);
    expect(seasonOf("Jujutsu Kaisen 2nd Season")).toBe(2);
    expect(seasonOf("Mob Psycho 100 Third Season")).toBe(3);
    expect(seasonOf("Code Geass II")).toBe(2);
    expect(seasonOf("Overlord IV: Sacred Kingdom")).toBe(4);
    expect(seasonOf("My Hero Academia 2")).toBe(2);
    expect(seasonOf("Bleach 12")).toBe(12);
  });

  it("ignores non-season numbers like Kaiju No. 8, Part 2, Vol. 3, and unnumbered titles", () => {
    expect(seasonOf("Kaiju No. 8")).toBeNull();
    expect(seasonOf("Attack on Titan Part 2")).toBeNull();
    expect(seasonOf("OVA Vol. 3")).toBeNull();
    expect(seasonOf("Show Episode 2")).toBeNull();
    expect(seasonOf("Frieren: Beyond Journey's End")).toBeNull();
  });
});

describe("matchScore", () => {
  it("returns 100 for exact matches and strips trailing Episode N suffixes", () => {
    const target: MatchTarget = {
      english: "Frieren: Beyond Journey's End",
      romaji: "Sousou no Frieren",
      format: "TV",
      year: 2023,
    };
    expect(matchScore("Frieren: Beyond Journey's End Episode 5", target)).toBe(100);
    expect(matchScore("Sousou no Frieren", target)).toBe(100);
    expect(matchScore("   ", target)).toBe(0);
  });

  it("penalizes season mismatches, side words on TV shows, sequel words, and wrong years", () => {
    const tvTarget: MatchTarget = {
      english: "Fruits Basket",
      format: "TV",
      year: 2019,
    };
    const exact = matchScore("Fruits Basket", tvTarget);
    const wrongSeason = matchScore("Fruits Basket Season 2", tvTarget);
    const recap = matchScore("Fruits Basket Recap", tvTarget);
    const wrongYear = matchScore("Fruits Basket (2001)", tvTarget);
    const sequelWord = matchScore("Fruits Basket Final", tvTarget);

    expect(exact).toBe(100);
    expect(wrongSeason).toBeLessThan(exact - 40);
    expect(recap).toBeLessThan(exact - 25);
    expect(wrongYear).toBeLessThan(exact - 25);
    expect(sequelWord).toBeLessThan(exact - 20);
  });

  it("rewards movie/side words when target format is MOVIE or OVA", () => {
    const movieTarget: MatchTarget = { english: "Spirited Away", format: "MOVIE" };
    expect(matchScore("Spirited Away Movie", movieTarget)).toBeGreaterThan(80);

    const ovaTarget: MatchTarget = { english: "Non Non Biyori", format: "OVA" };
    expect(matchScore("Non Non Biyori OVA", ovaTarget)).toBeGreaterThan(80);
  });
});

describe("isWrongSeason", () => {
  it("flags Season 2+ listings for unnumbered Season 1 targets unless synonyms indicate a sequel", () => {
    const s1: MatchTarget = { english: "Spy x Family", romaji: "SPY×FAMILY" };
    expect(isWrongSeason("Spy x Family Season 2 Episode 1", s1)).toBe(true);
    expect(isWrongSeason("Spy x Family Episode 1", s1)).toBe(false);

    const kaguyaS2: MatchTarget = {
      english: "Kaguya-sama: Love is War?",
      synonyms: ["Kaguya-sama: Love is War Season 2"],
    };
    expect(isWrongSeason("Kaguya-sama: Love is War Season 2", kaguyaS2)).toBe(false);
  });

  it("flags mismatched season numbers and bare Season 1 titles when a sequel is requested", () => {
    const s2: MatchTarget = { english: "Black Clover Season 2", romaji: "Black Clover 2nd Season" };
    expect(isWrongSeason("Black Clover Season 3", s2)).toBe(true);
    expect(isWrongSeason("Black Clover Episode 1", s2)).toBe(true);
    expect(isWrongSeason("Black Clover Season 2 Episode 1", s2)).toBe(false);
    // Arc-named unnumbered sequel is left to matchScore
    expect(isWrongSeason("Black Clover: Spade Kingdom", s2)).toBe(false);
  });
});

describe("listingFit", () => {
  it("scores kind, episode count, target episode coverage, and year alignment", () => {
    const target: MatchTarget = {
      english: "Hunter x Hunter",
      format: "TV",
      episodes: 148,
      episode: 10,
      year: 2011,
    };

    // Exact kind (+8), exact episodes (+12), year within 1 (+5) = 25
    expect(
      listingFit({ title: "Hunter x Hunter", jname: "Hunter x Hunter (2011)", kind: "TV", episodes: 148 }, target),
    ).toBe(25);

    // Incompatible kind (-12), large ep diff (-8), episodes < target episode (-25), wrong year (-25)
    expect(
      listingFit({ title: "Hunter x Hunter", id: "hunter-x-hunter-1999-12", kind: "Movie", episodes: 1 }, target),
    ).toBe(-70);

    // Compatible TV/ONA (0), ep diff 1 (+6), year off by 1 (+5) = 11
    expect(listingFit({ title: "Hunter x Hunter", kind: "ONA", episodes: 147, year: 2012 }, target)).toBe(11);
  });
});

describe("findEpisodeByTitle", () => {
  it("matches episode titles across accents, Roman numerals, and Part One/1 normalization", () => {
    const listings = [
      {
        id: "haruhi-2006",
        episodes: [
          { number: "1", title: "The Melancholy of Haruhi Suzumiya Part One" },
          { number: "2", title: "Mysterique Sign" },
        ],
      },
    ];

    expect(findEpisodeByTitle("Episode 1 - The Melancholy of Haruhi Suzumiya I", listings)).toMatchObject({
      id: "haruhi-2006",
      number: "1",
    });
    expect(findEpisodeByTitle("Episode 2 - Mystérique Sign", listings)).toMatchObject({
      id: "haruhi-2006",
      number: "2",
    });
    expect(findEpisodeByTitle("Episode 12", listings)).toBeNull();
  });

  it("maps numbered repeated titles ('Endless Eight IV') to the Nth occurrence", () => {
    const listings = [
      {
        id: "haruhi-2009",
        episodes: Array.from({ length: 8 }, (_, i) => ({
          number: String(i + 10),
          title: "Endless Eight",
        })),
      },
    ];

    expect(findEpisodeByTitle("Episode 15 - Endless Eight IV", listings)).toMatchObject({
      id: "haruhi-2009",
      number: "13",
    });
  });
});

describe("rankListings", () => {
  it("deduplicates by id, drops wrong-season listings, prioritizes pinned and anilistId matches, and ranks exact hits first", () => {
    const target: MatchTarget = {
      english: "Black Clover Season 2",
      romaji: "Black Clover 2nd Season",
      format: "TV",
      episodes: 12,
      anilistId: 999,
    };

    const results: { query: string; listings: SearchListing[] }[] = [
      {
        query: "Black Clover Season 2",
        listings: [
          { index: 1, id: "bc-s1", title: "Black Clover", kind: "TV", episodes: 170 }, // wrong season -> dropped
          { index: 2, id: "bc-s2", title: "Black Clover Season 2", kind: "TV", episodes: 12 },
          { index: 3, id: "bc-id", title: "BC Second Cour", kind: "TV", episodes: 12, anilistId: 999 },
        ],
      },
      {
        query: "Black Clover 2nd Season",
        listings: [
          // Duplicate id ignored
          { index: 1, id: "bc-s2", title: "Black Clover Season 2", kind: "TV", episodes: 12 },
          { index: 2, id: "bc-pinned", title: "Black Clover 2nd Season", kind: "TV", episodes: 12 },
        ],
      },
    ];

    const ranked = rankListings(results, target, { query: "Black Clover 2nd Season", selectNth: 2 });
    expect(ranked.map((c) => c.id)).toEqual(["bc-pinned", "bc-id", "bc-s2"]);
    expect(ranked[0].score).toBe(Number.POSITIVE_INFINITY);
    expect(ranked[1].idMatch).toBe(true);
  });
});

describe("resolveRanked and planEpisode modes", () => {
  const mkHit = (matchedTitle: string) => ({ matchedTitle });

  it("returns unsearchable when all searches fail or return empty", async () => {
    const err = new Error("offline");
    const res = await resolveRanked({
      queries: ["Frieren"],
      target: { english: "Frieren" },
      search: vi.fn().mockRejectedValue(err),
      run: vi.fn(),
      onError: vi.fn(),
    });
    expect(res).toEqual({ kind: "unsearchable", error: err });
  });

  it("uses idShortcut when anilistId matches and verifies episode presence", async () => {
    const run = vi.fn().mockResolvedValue(mkHit("My Show Episode 3"));
    const res = await resolveRanked({
      queries: ["My Show"],
      target: { english: "My Show", anilistId: 42, episode: 3 },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "my-show-1", title: "My Show", anilistId: 42, episodes: 12, kind: "TV" },
      ]),
      listing: vi.fn().mockResolvedValue({
        seasons: [],
        episodes: [
          { number: "1", title: "A" },
          { number: "2", title: "B" },
          { number: "3", title: "C" },
        ],
      } satisfies ListingInfo),
      run,
      onError: vi.fn(),
    });

    expect(res).toMatchObject({ kind: "hit", idMatch: true, query: "My Show", selectNth: 1 });
    expect(run).toHaveBeenCalledWith("My Show", 1);
  });

  it("maps absolute episode numbers (planEpisode absolute mode)", async () => {
    const run = vi.fn().mockResolvedValue(mkHit("Pokemon Unova Episode 47"));
    const res = await resolveRanked({
      queries: ["Pokemon Unova"],
      target: {
        english: "Pokemon Unova",
        format: "TV",
        episodes: 20,
        episode: 2,
        start: { year: 2013, month: 2, day: 2 },
      },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "unova-1", title: "Pokemon Unova", kind: "TV", episodes: 20 },
      ]),
      listing: vi.fn().mockResolvedValue({
        aired: { year: 2013, month: 2, day: 2 },
        seasons: [],
        episodeCount: 20,
        episodes: [
          { number: "46", title: "Start" },
          { number: "47", title: "Second" },
        ],
      } satisfies ListingInfo),
      run,
      onError: vi.fn(),
    });

    expect(res).toMatchObject({ kind: "hit", mapping: "absolute", episode: 47, anchorId: "unova-1" });
    expect(run).toHaveBeenCalledWith("Pokemon Unova", 1, 47);
  });

  it("maps episode 0 specials for episode 1 and shifts later episodes by -1 (planEpisode ep0 mode)", async () => {
    const search = vi.fn().mockResolvedValue([
      { index: 1, id: "saekano-tv", title: "Saekano", kind: "TV", episodes: 12 },
      { index: 2, id: "saekano-ep0", title: "Saekano Episode 0", kind: "Special", episodes: 1 },
    ]);
    const listing = vi.fn().mockImplementation(async (id: string): Promise<ListingInfo> =>
      id === "saekano-tv"
        ? { aired: { year: 2015, month: 1, day: 16 }, seasons: [], episodeCount: 12 }
        : { aired: { year: 2015, month: 1, day: 9 }, seasons: [], episodeCount: 1 },
    );

    const baseTarget: MatchTarget = {
      english: "Saekano",
      format: "TV",
      episodes: 13,
      start: { year: 2015, month: 1, day: 9 },
    };

    const runEp1 = vi.fn().mockResolvedValue(mkHit("Saekano Episode 0 Episode 1"));
    const resEp1 = await resolveRanked({
      queries: ["Saekano"],
      target: { ...baseTarget, episode: 1 },
      search,
      listing,
      run: runEp1,
      onError: vi.fn(),
    });
    expect(resEp1).toMatchObject({ kind: "hit", mapping: "ep0", selectNth: 2, episode: 1 });
    expect(runEp1).toHaveBeenCalledWith("Saekano", 2, 1);

    const runEp3 = vi.fn().mockResolvedValue(mkHit("Saekano Episode 2"));
    const resEp3 = await resolveRanked({
      queries: ["Saekano"],
      target: { ...baseTarget, episode: 3 },
      search,
      listing,
      run: runEp3,
      onError: vi.fn(),
    });
    expect(resEp3).toMatchObject({ kind: "hit", mapping: "ep0", selectNth: 1, episode: 2, anchorId: "saekano-tv" });
    expect(runEp3).toHaveBeenCalledWith("Saekano", 1, 2);
  });

  it("maps merged prequel+sequel listings via prequelEpisodes (planEpisode tail mode)", async () => {
    const run = vi.fn().mockResolvedValue(mkHit("Haikyuu!! To the Top Episode 15"));
    const res = await resolveRanked({
      queries: ["Haikyuu!! To the Top"],
      target: {
        english: "Haikyuu!! To the Top",
        format: "TV",
        episodes: 12,
        prequelEpisodes: 13,
        episode: 2,
        start: { year: 2020, month: 10, day: 3 },
      },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "haikyuu-top", title: "Haikyuu!! To the Top", kind: "TV", episodes: 25 },
      ]),
      listing: vi.fn().mockResolvedValue({
        aired: { year: 2020, month: 1, day: 11 }, // > 7 days before part 2 start
        seasons: [],
        episodeCount: 25,
      } satisfies ListingInfo),
      run,
      onError: vi.fn(),
    });

    expect(res).toMatchObject({ kind: "hit", mapping: "tail", episode: 15, anchorId: "haikyuu-top" });
    expect(run).toHaveBeenCalledWith("Haikyuu!! To the Top", 1, 15);
  });

  it("maps split-cour episodes onto the following part by air date (planEpisode continuation mode)", async () => {
    const run = vi.fn().mockResolvedValue(mkHit("Tower of God Season 2 Workshop Battle Episode 2"));
    const res = await resolveRanked({
      queries: ["Tower of God Season 2"],
      target: {
        english: "Tower of God Season 2",
        format: "TV",
        episodes: 26,
        episode: 15,
        start: { year: 2024, month: 7, day: 7 },
      },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "tog-p1", title: "Tower of God Season 2", kind: "TV", episodes: 13 },
        { index: 2, id: "tog-p2", title: "Tower of God Season 2: Workshop Battle", kind: "TV", episodes: 13 },
      ]),
      listing: vi.fn().mockImplementation(async (id: string): Promise<ListingInfo> =>
        id === "tog-p1"
          ? {
              aired: { year: 2024, month: 7, day: 7 },
              seasons: [{ id: "tog-p2", title: "Tower of God Season 2: Workshop Battle", label: "Part 2" }],
              episodeCount: 13,
            }
          : {
              aired: { year: 2024, month: 10, day: 6 },
              seasons: [],
              episodeCount: 13,
            },
      ),
      run,
      onError: vi.fn(),
    });

    expect(res).toMatchObject({
      kind: "hit",
      mapping: "continuation",
      selectNth: 2,
      episode: 2,
      anchorId: "tog-p1",
    });
    expect(run).toHaveBeenCalledWith("Tower of God Season 2", 2, 2);
  });

  it("reports wrongSeason on miss when all search results were ruled out by season", async () => {
    const res = await resolveRanked({
      queries: ["Spy x Family"],
      target: { english: "Spy x Family", format: "TV" },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "sxf-s2", title: "Spy x Family Season 2", kind: "TV", episodes: 12 },
      ]),
      run: vi.fn(),
      onError: vi.fn(),
    });

    expect(res).toEqual({ kind: "miss", wrongSeason: "Spy x Family Season 2 Episode 1" });
  });

  it("invokes onError and falls back to the next candidate in the wave when run throws or returns null", async () => {
    const boom = new Error("stream timeout");
    const onError = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce(mkHit("Mob Psycho 100 Episode 1"));

    const res = await resolveRanked({
      queries: ["Mob Psycho 100"],
      target: { english: "Mob Psycho 100", format: "TV", episodes: 12 },
      search: vi.fn().mockResolvedValue([
        { index: 1, id: "mob-1", title: "Mob Psycho 100 (Sub)", kind: "TV", episodes: 12 },
        { index: 2, id: "mob-2", title: "Mob Psycho 100 (Uncensored)", kind: "TV", episodes: 12 },
      ]),
      run,
      onError,
    });

    expect(onError).toHaveBeenCalledWith(boom);
    expect(res).toMatchObject({ kind: "hit", selectNth: 2 });
  });
});
