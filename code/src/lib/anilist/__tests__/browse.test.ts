import { describe, expect, it } from "vitest";
import {
  activeFilterCount,
  browseAnime,
  browseVariables,
  compact,
  effectiveSort,
  fetchCatalogue,
  fetchCategoryArt,
  nextSeason,
  parseBrowseFilters,
  seasonLabel,
  seasonOf,
} from "@/lib/anilist/browse";
import { jsonResponse, makeMedia, setFetchMock } from "@/test/harness";

describe("anilist/browse", () => {
  it("parseBrowseFilters drops malformed values and compacts empty keys", () => {
    const parsed = parseBrowseFilters({
      q: "  frieren ",
      genres: ["Fantasy", "Fantasy", ""],
      formats: ["TV", "BOGUS"],
      status: "FINISHED",
      season: "FALL",
      yearFrom: "2023",
      yearTo: 1800, // below MIN_YEAR -> dropped
      scoreMin: 80,
      epMin: "12",
      country: "JP",
      onList: "hide",
      adult: "true",
      sort: "score",
    });

    expect(parsed).toEqual({
      q: "  frieren ",
      genres: ["Fantasy"],
      formats: ["TV"],
      status: "FINISHED",
      season: "FALL",
      yearFrom: 2023,
      scoreMin: 80,
      epMin: 12,
      country: "JP",
      onList: "hide",
      adult: true,
      sort: "score",
    });

    expect(activeFilterCount(parsed)).toBe(10);
    expect(compact({ q: "", genres: [], sort: "popularity" })).toEqual({ sort: "popularity" });
  });

  it("effectiveSort falls back from relevance to popularity when there is no text query", () => {
    expect(effectiveSort({ sort: "relevance" })).toBe("popularity");
    expect(effectiveSort({ q: "mob", sort: "relevance" })).toBe("relevance");
    expect(effectiveSort({ q: "mob" })).toBe("relevance");
    expect(effectiveSort({})).toBe("popularity");
  });

  it("computes seasons, nextSeason, seasonLabel, and browseVariables", () => {
    expect(seasonOf(new Date(2026, 0, 15))).toEqual({ season: "WINTER", year: 2026 });
    expect(seasonOf(new Date(2026, 9, 1))).toEqual({ season: "FALL", year: 2026 });
    expect(nextSeason(new Date(2026, 10, 1))).toEqual({ season: "WINTER", year: 2027 });
    expect(seasonLabel("SPRING", 2026)).toBe("Spring 2026");

    const sameYearSeason = browseVariables(
      { season: "SPRING", yearFrom: 2025, yearTo: 2025, scoreMin: 80, epMin: 12, epMax: 24, onList: "only" },
      2,
      20,
    );
    expect(sameYearSeason).toMatchObject({
      page: 2,
      perPage: 20,
      season: "SPRING",
      seasonYear: 2025,
      startDate_greater: undefined,
      startDate_lesser: undefined,
      averageScore_greater: 79,
      episodes_greater: 11,
      episodes_lesser: 25,
      onList: true,
      isAdult: false,
    });
  });

  it("fetches browse pages, catalogue, and deduplicated category art", async () => {
    const m1 = makeMedia({ id: 1, bannerImage: "https://img/b1.jpg" });
    const m2 = makeMedia({ id: 2, bannerImage: "https://img/b2.jpg" });

    setFetchMock(() => jsonResponse({ data: {} }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: { Page: { pageInfo: { currentPage: 1, hasNextPage: true }, media: [m1] } },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            GenreCollection: ["Action"],
            MediaTagCollection: [{ name: "Isekai", category: "Theme", description: null, isAdult: false }],
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            c0: { media: [m1, m2] },
            c1: { media: [m1, m2] },
          },
        }),
      );

    await expect(browseAnime(null, { genres: ["Action"] }, 1, 10)).resolves.toEqual({
      media: [m1],
      page: 1,
      hasNextPage: true,
    });

    await expect(fetchCatalogue()).resolves.toEqual({
      genres: ["Action"],
      tags: [{ name: "Isekai", category: "Theme", description: null, isAdult: false }],
    });

    const art = await fetchCategoryArt([
      { kind: "genre", name: "Action", label: "Action" },
      { kind: "tag", name: "Isekai", label: "Isekai" },
    ]);
    expect(art["genre:Action"].image).toBe("https://img/b1.jpg");
    // Second tile skips m1 since it was already used by the first tile
    expect(art["tag:Isekai"].image).toBe("https://img/b2.jpg");
  });
});
