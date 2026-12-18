import { describe, expect, it, vi } from "vitest";
import {
  MAX_QUERIES,
  anotherRelease,
  chooseHit,
  dateFit,
  defaultQueryFromTitles,
  episodeTitleFor,
  episodeTitleTokens,
  findEpisodeByTitle,
  isWrongSeason,
  listingFit,
  matchIndices,
  matchScore,
  onlyWrongSeason,
  pickBest,
  rankListings,
  resolveRanked,
  seasonLabelFit,
  seasonOf,
  titleQueryCandidates,
  type ListingInfo,
  type MatchTarget,
  type SearchListing,
} from "@/lib/player/matching";

describe("matching.ts", () => {
  describe("query helpers & season parsing", () => {
    it("orders matchIndices with saved selection first and clamps to 1..8", () => {
      expect(matchIndices()).toEqual([1, 2, 3]);
      expect(matchIndices(4)).toEqual([4, 1, 2, 3]);
      expect(matchIndices(2)).toEqual([2, 1, 3]);
      expect(matchIndices(99)).toEqual([1, 2, 3]);
    });

    it("picks defaultQueryFromTitles in priority order", () => {
      expect(defaultQueryFromTitles({ english: " Frieren ", romaji: "Sousou no Frieren" })).toBe("Frieren");
      expect(defaultQueryFromTitles({ userPreferred: "Sousou no Frieren", romaji: "Other" })).toBe("Sousou no Frieren");
      expect(defaultQueryFromTitles({ native: "葬送のフリーレン" })).toBe("葬送のフリーレン");
      expect(defaultQueryFromTitles({})).toBe("");
    });

    it("generates deduplicated titleQueryCandidates with variants, Latin synonyms, and MAX_QUERIES cap", () => {
      const candidates = titleQueryCandidates({
        english: "[Oshi no Ko] Season 2",
        romaji: "Oshi no Ko 2nd Season",
        synonyms: ["Oshi no Ko Project", "日本語タイトル", "Completely Different Translation"],
      });
      expect(candidates[0]).toBe("[Oshi no Ko] Season 2");
      expect(candidates).toContain("Oshi no Ko Season 2");
      expect(candidates).toContain("[Oshi no Ko]");
      expect(candidates).toContain("Oshi no Ko Project");
      expect(candidates).not.toContain("日本語タイトル");
      expect(candidates).not.toContain("Completely Different Translation");
      expect(candidates.length).toBeLessThanOrEqual(MAX_QUERIES);
    });

    it("parses season numbers from words, ordinals, roman numerals, and trailing digits while ignoring non-seasons", () => {
      expect(seasonOf("Jujutsu Kaisen Season 2")).toBe(2);
      expect(seasonOf("Bakuman. 2nd Season")).toBe(2);
      expect(seasonOf("Mob Psycho 100 Third Season")).toBe(3);
      expect(seasonOf("Overlord IV")).toBe(4);
      expect(seasonOf("My Hero Academia 5")).toBe(5);
      expect(seasonOf("Kaiju No. 8")).toBeNull();
      expect(seasonOf("Attack on Titan Part 2")).toBeNull();
      expect(seasonOf("Vol. 3")).toBeNull();
    });

    it("detects wrong seasons for both season 1 and numbered sequels", () => {
      const s1: MatchTarget = { english: "Black Clover", romaji: "Black Clover" };
      expect(isWrongSeason("Black Clover Season 2 Episode 1", s1)).toBe(true);
      expect(isWrongSeason("Black Clover Episode 1", s1)).toBe(false);

      const s2: MatchTarget = { english: "Black Clover Season 2", romaji: "Black Clover 2nd Season" };
      expect(isWrongSeason("Black Clover Episode 1", s2)).toBe(true);
      expect(isWrongSeason("Black Clover Season 3 Episode 1", s2)).toBe(true);
      expect(isWrongSeason("Black Clover Season 2 Episode 1", s2)).toBe(false);

      expect(onlyWrongSeason(["Black Clover Episode 1"], s2)).toBe("Black Clover Episode 1");
    });
  });

  describe("scoring, pickBest, and chooseHit", () => {
    it("scores exact matches at 100 and penalizes season mismatches, side releases, sequel words, and wrong years", () => {
      const target: MatchTarget = {
        english: "Fruits Basket",
        romaji: "Fruits Basket",
        format: "TV",
        year: 2019,
      };
      expect(matchScore("Fruits Basket Episode 1", target)).toBe(100);
      expect(matchScore("Fruits Basket Season 2 Episode 1", target)).toBeLessThan(65);
      expect(matchScore("Fruits Basket Recap Special Episode 1", target)).toBeLessThan(70);
      expect(matchScore("Fruits Basket Final Episode 1", target)).toBeLessThan(75);
      expect(matchScore("Fruits Basket (2001) Episode 1", target)).toBeLessThan(70);

      const movieTarget: MatchTarget = { english: "Your Name", format: "MOVIE" };
      expect(matchScore("Your Name Movie Episode 1", movieTarget)).toBeGreaterThan(80);
    });

    it("pickBest drops wrong seasons and keeps debug fallback behind verified matches", () => {
      const target: MatchTarget = { english: "Demon Slayer Season 2" };
      const best = pickBest(
        [
          { id: "wrong", matchedTitle: "Demon Slayer Episode 1" },
          { id: "debug" },
          { id: "right", matchedTitle: "Demon Slayer Season 2 Episode 1" },
        ],
        target,
      );
      expect(best?.id).toBe("right");

      const fallbackOnly = pickBest([{ id: "wrong", matchedTitle: "Demon Slayer Episode 1" }, { id: "debug" }], target);
      expect(fallbackOnly?.id).toBe("debug");
    });

    it("chooseHit returns immediately on an exact match and reports errors via onError", async () => {
      const onError = vi.fn();
      const neverSettling = new Promise<{ matchedTitle?: string } | null>(() => {});
      const res = await chooseHit(
        [
          Promise.reject(new Error("transient")),
          Promise.resolve({ matchedTitle: "Frieren Episode 1" }),
          neverSettling,
        ],
        { english: "Frieren" },
        onError,
      );
      expect(onError).toHaveBeenCalledTimes(1);
      expect(res).toEqual({ hit: { matchedTitle: "Frieren Episode 1" }, index: 1 });
    });

    it("evaluates listingFit, dateFit, seasonLabelFit, and anotherRelease", () => {
      const tvTarget: MatchTarget = {
        english: "Hunter x Hunter",
        format: "TV",
        episodes: 148,
        episode: 50,
        year: 2011,
        start: { year: 2011, month: 10, day: 2 },
      };
      expect(listingFit({ title: "Hunter x Hunter", jname: "Hunter x Hunter (2011)", kind: "TV", episodes: 148 }, tvTarget)).toBe(25);
      expect(listingFit({ title: "Hunter x Hunter", jname: "Hunter x Hunter (1999)", kind: "TV", episodes: 62 }, tvTarget)).toBeLessThan(0);

      expect(dateFit({ year: 2011, month: 10, day: 4 }, tvTarget)).toBe(30);
      expect(dateFit({ year: 2011, month: 11, day: 10 }, tvTarget)).toBe(10);
      expect(dateFit({ year: 1999, month: 10, day: 16 }, tvTarget)).toBe(-30);

      expect(seasonLabelFit("Season 1", tvTarget)).toBe(25);
      expect(seasonLabelFit("Season 2", tvTarget)).toBe(-25);
      expect(seasonLabelFit("OVA", { english: "Test", format: "OVA" })).toBe(15);

      expect(anotherRelease({ kind: "TV", episodes: 12 }, { english: "Test OVA", format: "OVA", episodes: 1 })).toBe(true);
      expect(anotherRelease({ kind: "OVA", episodes: 1 }, { english: "Test OVA", format: "OVA", episodes: 1 })).toBe(false);
    });
  });

  describe("episode title matching", () => {
    it("normalizes accents, roman numerals, and Part numbers", () => {
      expect(episodeTitleTokens("Episode 1 - The Melancholy of Haruhi Suzumiya I")).toEqual([
        "the",
        "melancholy",
        "of",
        "haruhi",
        "suzumiya",
        "1",
      ]);
      expect(episodeTitleTokens("The Melancholy of Haruhi Suzumiya Part One")).toEqual([
        "the",
        "melancholy",
        "of",
        "haruhi",
        "suzumiya",
        "1",
      ]);
      expect(
        findEpisodeByTitle("Episode 1 - The Melancholy of Haruhi Suzumiya I", [
          {
            id: "haruhi",
            episodes: [{ number: "1", title: "The Melancholy of Haruhi Suzumiya Part One" }],
          },
        ]),
      ).toEqual({ id: "haruhi", number: "1", fit: 1 });
    });

    it("locates episode titles from streamingEpisodes and handles repeated titles by occurrence", () => {
      const streaming = [
        { title: "Episode 1 - Bamboo Leaf Rhapsody" },
        { title: "Episode 4 - Endless Eight IV" },
      ];
      expect(episodeTitleFor(streaming, 4)).toBe("Episode 4 - Endless Eight IV");
      expect(episodeTitleFor(streaming, 9)).toBeNull();

      const found = findEpisodeByTitle("Episode 4 - Endless Eight IV", [
        {
          id: "haruhi-2009",
          episodes: [
            { number: "12", title: "Endless Eight" },
            { number: "13", title: "Endless Eight" },
            { number: "14", title: "Endless Eight" },
            { number: "15", title: "Endless Eight" },
          ],
        },
      ]);
      expect(found).toEqual({ id: "haruhi-2009", number: "15", fit: 0.85 });
    });
  });

  describe("rankListings and resolveRanked", () => {
    it("prioritizes pinned matches, anilistId matches, and exact Japanese names over weaker listings", () => {
      const target: MatchTarget = {
        english: "Gintama Season 4",
        romaji: "Gintama°",
        anilistId: 20996,
      };
      const listings: SearchListing[] = [
        { index: 1, id: "gintama-1", title: "Gintama", kind: "TV", episodes: 201 },
        { index: 2, id: "gintama-4", title: "Gintama°", jname: "Gintama°", anilistId: 20996, kind: "TV", episodes: 51 },
        { index: 3, id: "gintama-pinned", title: "Gintama°", kind: "TV", episodes: 51 },
      ];
      const ranked = rankListings([{ query: "Gintama", listings }], target);
      expect(ranked[0].id).toBe("gintama-4");
      expect(ranked[0].idMatch).toBe(true);

      const withPin = rankListings([{ query: "Gintama", listings }], target, { query: "Gintama", selectNth: 3 });
      expect(withPin[0].id).toBe("gintama-pinned");
      expect(withPin[0].score).toBe(Infinity);
    });

    it("uses idShortcut when provider search returns matching anilistId", async () => {
      const run = vi.fn(async (query: string, selectNth: number) => ({
        matchedTitle: `${query} #${selectNth}`,
      }));
      const outcome = await resolveRanked({
        queries: ["Frieren"],
        target: { english: "Frieren", anilistId: 154587, episode: 1 },
        search: async () => [
          { index: 1, id: "other", title: "Frieren Mini", anilistId: 999 },
          { index: 2, id: "main", title: "Frieren: Beyond Journey's End", anilistId: 154587 },
        ],
        run,
        onError: vi.fn(),
      });
      expect(outcome.kind).toBe("hit");
      if (outcome.kind === "hit") {
        expect(outcome.selectNth).toBe(2);
        expect(outcome.idMatch).toBe(true);
      }
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("maps split-cour continuation episodes across listings by air date", async () => {
      const target: MatchTarget = {
        english: "Tower of God Season 2",
        format: "TV",
        episodes: 26,
        episode: 15,
        start: { year: 2024, month: 7, day: 7 },
      };
      const listings: SearchListing[] = [
        { index: 1, id: "tog-s2-p1", title: "Tower of God Season 2", kind: "TV", episodes: 13 },
        { index: 2, id: "tog-s2-p2", title: "Tower of God Season 2: Workshop Battle", kind: "TV", episodes: 13 },
      ];
      const pages: Record<string, ListingInfo> = {
        "tog-s2-p1": {
          aired: { year: 2024, month: 7, day: 7 },
          episodeCount: 13,
          seasons: [{ id: "tog-s2-p2", title: "Tower of God Season 2: Workshop Battle", label: "Part 2" }],
        },
        "tog-s2-p2": {
          aired: { year: 2024, month: 10, day: 6 },
          episodeCount: 13,
          seasons: [],
        },
      };

      const run = vi.fn(async (_q: string, selectNth: number, ep?: number) => ({
        matchedTitle: `Tower of God Season 2 #${selectNth} ep ${ep}`,
      }));

      const outcome = await resolveRanked({
        queries: ["Tower of God Season 2"],
        target,
        search: async () => listings,
        listing: async (id) => pages[id],
        run,
        onError: vi.fn(),
      });

      expect(outcome.kind).toBe("hit");
      if (outcome.kind === "hit") {
        expect(outcome.mapping).toBe("continuation");
        expect(outcome.selectNth).toBe(2);
        expect(outcome.episode).toBe(2);
        expect(outcome.anchorId).toBe("tog-s2-p1");
      }
    });

    it("returns unsearchable when all searches fail or return empty results", async () => {
      const err = new Error("provider 503");
      const outcome = await resolveRanked({
        queries: ["Show"],
        target: { english: "Show" },
        search: async () => {
          throw err;
        },
        run: vi.fn(),
        onError: vi.fn(),
      });
      expect(outcome).toEqual({ kind: "unsearchable", error: err });
    });
  });
});
