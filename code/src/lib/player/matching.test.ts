import { describe, expect, it, vi } from "vitest";
import {
  EXACT_MATCH,
  MAX_QUERIES,
  anotherRelease,
  chooseHit,
  dateFit,
  daysFromStart,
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
  seasonLabelFit,
  seasonOf,
  titleQueryCandidates,
  unconfirmedOneOff,
  type MatchTarget,
  type RankedCandidate,
  type SearchListing,
} from "./matching";

describe("matchIndices", () => {
  it("defaults to [1, 2, 3] when selectNth is omitted or non-positive", () => {
    expect(matchIndices()).toEqual([1, 2, 3]);
    expect(matchIndices(0)).toEqual([1, 2, 3]);
    expect(matchIndices(-2)).toEqual([1, 2, 3]);
  });

  it("places a saved selectNth first without duplicates", () => {
    expect(matchIndices(2)).toEqual([2, 1, 3]);
    expect(matchIndices(5)).toEqual([5, 1, 2, 3]);
  });

  it("filters out indices greater than 8", () => {
    expect(matchIndices(9)).toEqual([1, 2, 3]);
    expect(matchIndices(8)).toEqual([8, 1, 2, 3]);
  });
});

describe("defaultQueryFromTitles", () => {
  it("prefers english, then userPreferred, then romaji, then native", () => {
    expect(
      defaultQueryFromTitles({
        english: "  Frieren: Beyond Journey's End  ",
        userPreferred: "Sousou no Frieren",
        romaji: "Sousou no Frieren",
        native: "葬送のフリーレン",
      }),
    ).toBe("Frieren: Beyond Journey's End");

    expect(
      defaultQueryFromTitles({
        english: "   ",
        userPreferred: "Sousou no Frieren",
        romaji: "Other",
        native: "葬送のフリーレン",
      }),
    ).toBe("Sousou no Frieren");

    expect(
      defaultQueryFromTitles({
        english: null,
        userPreferred: null,
        romaji: "Sousou no Frieren",
        native: "葬送のフリーレン",
      }),
    ).toBe("Sousou no Frieren");

    expect(
      defaultQueryFromTitles({
        english: null,
        userPreferred: null,
        romaji: null,
        native: "葬送のフリーレン",
      }),
    ).toBe("葬送のフリーレン");

    expect(defaultQueryFromTitles({})).toBe("");
  });
});

describe("titleQueryCandidates", () => {
  it("builds deduplicated query variants including season-stripped and punctuation-cleaned forms", () => {
    const queries = titleQueryCandidates(
      {
        english: "[Oshi no Ko] Season 2",
        romaji: "Oshi no Ko 2nd Season",
        userPreferred: "Oshi no Ko 2nd Season",
      },
      "[Oshi no Ko] Season 2",
    );

    expect(queries[0]).toBe("[Oshi no Ko] Season 2");
    expect(queries).toContain("Oshi no Ko 2nd Season");
    expect(queries).toContain("[Oshi no Ko]");
    expect(queries).toContain("Oshi no Ko");
    expect(queries).toContain("Oshi no Ko Season 2");
    expect(queries.length).toBeLessThanOrEqual(MAX_QUERIES);
  });

  it("generates looser spelling variants for years, German und, letter-digit joins, and subtitles", () => {
    const fruits = titleQueryCandidates({ english: "Fruits Basket (2019)" });
    expect(fruits).toContain("Fruits Basket");

    const panzer = titleQueryCandidates({ english: "Girls und Panzer" });
    expect(panzer).toContain("Girls & Panzer");

    const persona = titleQueryCandidates({ english: "PERSONA5 the Animation" });
    expect(persona).toContain("PERSONA 5 the Animation");

    const subtitle = titleQueryCandidates({
      english: "Re:ZERO -Starting Life in Another World-",
    });
    expect(subtitle).toContain("Re:ZERO Starting Life in Another World-");
  });

  it("includes close Latin synonyms and falls back to Latin synonyms when English is absent", () => {
    const withEnglish = titleQueryCandidates({
      english: "Mo Dao Zu Shi",
      romaji: "Mo Dao Zu Shi",
      synonyms: ["Modao Zushi", "Llegando a ti: Temporada 2", "魔道祖师"],
    });
    expect(withEnglish).toContain("Modao Zushi");
    expect(withEnglish).not.toContain("Llegando a ti: Temporada 2");
    expect(withEnglish).not.toContain("魔道祖师");

    const withoutEnglish = titleQueryCandidates({
      romaji: "Dawang Raoming",
      synonyms: ["Spare Me, Great Lord!", "大王饶命"],
    });
    expect(withoutEnglish).toContain("Spare Me, Great Lord!");
    expect(withoutEnglish).not.toContain("大王饶命");
  });

  it("caps returned candidates at MAX_QUERIES", () => {
    const queries = titleQueryCandidates(
      {
        english: "Title A: Part One - Subtitle (2020)",
        romaji: "Title B: Dai Ichi - Sub (2020)",
        userPreferred: "Title C: Extra - More (2021)",
        synonyms: ["Title A Part One", "Title B Dai Ichi", "Title C Extra"],
      },
      "Primary Title: Something (2022)",
    );
    expect(queries.length).toBeLessThanOrEqual(MAX_QUERIES);
  });
});

describe("seasonOf", () => {
  it("detects explicit numeric, ordinal, word, roman, and trailing digit seasons", () => {
    expect(seasonOf("Attack on Titan Season 3")).toBe(3);
    expect(seasonOf("Boku no Hero Academia 4th Season")).toBe(4);
    expect(seasonOf("Mob Psycho 100 Second Season")).toBe(2);
    expect(seasonOf("Mob Psycho 100 II")).toBe(2);
    expect(seasonOf("My Hero Academia 2")).toBe(2);
  });

  it("ignores non-season numbers like Kaiju No. 8, Part 2, or Movie 3", () => {
    expect(seasonOf("Kaiju No. 8")).toBeNull();
    expect(seasonOf("Attack on Titan Final Season Part 2")).toBeNull();
    expect(seasonOf("Made in Abyss Movie 3")).toBeNull();
    expect(seasonOf("Frieren: Beyond Journey's End")).toBeNull();
  });
});

describe("matchScore and isWrongSeason", () => {
  const targetS2: MatchTarget = {
    english: "Jujutsu Kaisen Season 2",
    romaji: "Jujutsu Kaisen 2nd Season",
    format: "TV",
    year: 2023,
  };

  it("scores exact title and season match at 100 and penalizes side releases or wrong years", () => {
    expect(matchScore("Jujutsu Kaisen Season 2 Episode 1", targetS2)).toBe(EXACT_MATCH);
    expect(matchScore("Jujutsu Kaisen Season 2 Recap Episode 1", targetS2)).toBeLessThan(80);
    expect(matchScore("Jujutsu Kaisen Season 2 (2020) Episode 1", targetS2)).toBeLessThan(80);
  });

  it("detects wrong seasons for both numbered sequels and season-1 targets", () => {
    expect(isWrongSeason("Jujutsu Kaisen Episode 1", targetS2)).toBe(true);
    expect(isWrongSeason("Jujutsu Kaisen Season 3 Episode 1", targetS2)).toBe(true);
    expect(isWrongSeason("Jujutsu Kaisen 2nd Season Episode 5", targetS2)).toBe(false);

    const targetS1: MatchTarget = { english: "Jujutsu Kaisen", romaji: "Jujutsu Kaisen" };
    expect(isWrongSeason("Jujutsu Kaisen Season 2 Episode 1", targetS1)).toBe(true);
    expect(isWrongSeason("Jujutsu Kaisen Episode 1", targetS1)).toBe(false);
  });

  it("allows OVA/movie side words when the target format is OVA or MOVIE", () => {
    const movieTarget: MatchTarget = {
      english: "Jujutsu Kaisen 0",
      format: "MOVIE",
    };
    expect(matchScore("Jujutsu Kaisen 0 Movie Episode 1", movieTarget)).toBeGreaterThanOrEqual(90);
  });
});

describe("pickBest, onlyWrongSeason, and chooseHit", () => {
  const target: MatchTarget = {
    english: "Black Clover Season 2",
    romaji: "Black Clover 2nd Season",
  };

  it("pickBest filters out hard season mismatches and breaks ties by earlier hit", () => {
    const hits = [
      { id: "s1", matchedTitle: "Black Clover Episode 1" },
      { id: "s2a", matchedTitle: "Black Clover Season 2 Episode 1" },
      { id: "s2b", matchedTitle: "Black Clover 2nd Season Episode 1" },
    ];
    expect(pickBest(hits, target)?.id).toBe("s2a");
    expect(onlyWrongSeason(["Black Clover Episode 1"], target)).toBe("Black Clover Episode 1");
    expect(onlyWrongSeason(["Black Clover Season 2 Episode 1"], target)).toBeNull();
  });

  it("chooseHit returns immediately on an exact match and forwards errors via onError", async () => {
    const onError = vi.fn();
    const runs = [
      Promise.reject(new Error("timeout")),
      Promise.resolve({ matchedTitle: "Black Clover Season 2 Episode 1", stream: "ok" }),
      Promise.resolve({ matchedTitle: "Black Clover 2nd Season Episode 1", stream: "later" }),
    ];

    const res = await chooseHit(runs, target, onError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      hit: { matchedTitle: "Black Clover Season 2 Episode 1", stream: "ok" },
      index: 1,
    });
  });
});

describe("listingFit, anotherRelease, unconfirmedOneOff, and rankListings", () => {
  it("scores kind, episode count, requested episode, and year in listingFit", () => {
    const target: MatchTarget = {
      english: "Hunter x Hunter",
      format: "TV",
      episodes: 148,
      episode: 10,
      year: 2011,
    };

    const good = listingFit(
      { title: "Hunter x Hunter", jname: "Hunter x Hunter (2011)", kind: "TV", episodes: 148 },
      target,
    );
    const oldRemake = listingFit(
      { title: "Hunter x Hunter", jname: "Hunter x Hunter (1999)", kind: "TV", episodes: 62 },
      target,
    );
    const tooFewEps = listingFit(
      { title: "Hunter x Hunter", kind: "Movie", episodes: 1, year: 2013 },
      target,
    );

    expect(good).toBe(25);
    expect(oldRemake).toBeLessThan(0);
    expect(tooFewEps).toBeLessThan(oldRemake);
  });

  it("flags a multi-episode TV series as anotherRelease for a 1-episode OVA", () => {
    const ovaTarget: MatchTarget = { english: "Non Non Biyori OVA", format: "OVA", episodes: 1 };
    expect(anotherRelease({ kind: "TV", episodes: 12 }, ovaTarget)).toBe(true);
    expect(anotherRelease({ kind: "OVA", episodes: 1 }, ovaTarget)).toBe(false);
  });

  it("requires confirmation evidence for one-off releases in unconfirmedOneOff", () => {
    const movieTarget: MatchTarget = { english: "Some Movie", format: "MOVIE", episodes: 1 };
    const weak: RankedCandidate = {
      query: "Some Movie",
      selectNth: 1,
      id: "some-movie-1",
      title: "Some Movie: Other",
      score: 70,
      titleScore: 65,
      hasAllDistinct: false,
      kind: "Movie",
      episodes: 1,
    };
    expect(unconfirmedOneOff(weak, movieTarget)).toBe(true);
    expect(unconfirmedOneOff({ ...weak, exact: true }, movieTarget)).toBe(false);
    expect(unconfirmedOneOff({ ...weak, dateFit: 30 }, movieTarget)).toBe(false);
    expect(
      unconfirmedOneOff({ ...weak, hasAllDistinct: true, titleScore: 95 }, movieTarget),
    ).toBe(false);
  });

  it("ranks listings by pinned status, anilistId match, exact match, and title fit", () => {
    const target: MatchTarget = {
      english: "Frieren: Beyond Journey's End",
      romaji: "Sousou no Frieren",
      format: "TV",
      episodes: 28,
      year: 2023,
      anilistId: 154587,
    };
    const listings: SearchListing[] = [
      {
        index: 1,
        id: "frieren-mini-1",
        title: "Frieren Mini Anime",
        kind: "ONA",
        episodes: 12,
        year: 2023,
      },
      {
        index: 2,
        id: "frieren-2023-2",
        title: "Frieren: Beyond Journey's End",
        jname: "Sousou no Frieren",
        kind: "TV",
        episodes: 28,
        year: 2023,
        anilistId: 154587,
      },
    ];

    const ranked = rankListings([{ query: "Frieren", listings }], target);
    expect(ranked[0].id).toBe("frieren-2023-2");
    expect(ranked[0].idMatch).toBe(true);
    expect(ranked[0].exact).toBe(true);

    const pinned = rankListings([{ query: "Frieren", listings }], target, {
      query: "Frieren",
      selectNth: 1,
    });
    expect(pinned[0].id).toBe("frieren-mini-1");
    expect(pinned[0].score).toBe(Infinity);
  });
});

describe("dateFit, seasonLabelFit, and episode title matching", () => {
  it("computes daysFromStart and dateFit bands", () => {
    const target: MatchTarget = { start: { year: 2023, month: 9, day: 29 } };
    expect(daysFromStart({ year: 2023, month: 9, day: 29 }, target)).toBe(0);
    expect(dateFit({ year: 2023, month: 10, day: 2 }, target)).toBe(30);
    expect(dateFit({ year: 2023, month: 11, day: 1 }, target)).toBe(10);
    expect(dateFit({ year: 2024, month: 3, day: 1 }, target)).toBe(0);
    expect(dateFit({ year: 2025, month: 1, day: 1 }, target)).toBe(-30);
  });

  it("scores season labels against series and side formats", () => {
    expect(seasonLabelFit("Season 2", { english: "Show Season 2", format: "TV" })).toBe(25);
    expect(seasonLabelFit("Season 1", { english: "Show Season 2", format: "TV" })).toBe(-25);
    expect(seasonLabelFit("Specials", { english: "Show OVA", format: "OVA" })).toBe(15);
    expect(seasonLabelFit("Specials", { english: "Show", format: "TV" })).toBe(-15);
  });

  it("normalizes episode titles and finds repeated titles by roman numeral occurrence", () => {
    expect(episodeTitleTokens("Episode 1 - The Melancholy of Haruhi Suzumiya I")).toEqual(
      episodeTitleTokens("The Melancholy of Haruhi Suzumiya Part One"),
    );
    expect(episodeTitleTokens("Mystérique Sign")).toEqual(
      episodeTitleTokens("Mysterique Sign"),
    );

    expect(
      episodeTitleFor(
        [{ title: "Episode 1 - First" }, { title: "Episode 2 - Second" }],
        2,
      ),
    ).toBe("Episode 2 - Second");

    const found = findEpisodeByTitle("Endless Eight IV", [
      {
        id: "haruhi",
        episodes: [
          { number: "12", title: "Endless Eight" },
          { number: "13", title: "Endless Eight" },
          { number: "14", title: "Endless Eight" },
          { number: "15", title: "Endless Eight" },
        ],
      },
    ]);
    expect(found).toMatchObject({ id: "haruhi", number: "15" });
  });
});
