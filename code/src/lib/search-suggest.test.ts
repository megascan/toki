import { describe, expect, it } from "vitest";
import { maxYear } from "@/lib/anilist/browse";
import { categoryIndex, parseFacets, suggestFilters } from "./search-suggest";

describe("parseFacets", () => {
  const summer2026 = new Date(Date.UTC(2026, 6, 15)); // July 2026 -> SUMMER 2026

  it("parses relative seasons ('this season', 'next season')", () => {
    expect(parseFacets("this season", summer2026)).toEqual({
      facets: { season: "SUMMER", yearFrom: 2026, yearTo: 2026 },
      rest: "",
    });
    expect(parseFacets("next season", summer2026)).toEqual({
      facets: { season: "FALL", yearFrom: 2026, yearTo: 2026 },
      rest: "",
    });
  });

  it("parses season words with explicit year or nearest upcoming occurrence", () => {
    expect(parseFacets("fall 2024", summer2026)).toEqual({
      facets: { season: "FALL", yearFrom: 2024, yearTo: 2024 },
      rest: "",
    });
    // Autumn alias + no year -> FALL 2026 (>= SUMMER 2026)
    expect(parseFacets("autumn", summer2026)).toEqual({
      facets: { season: "FALL", yearFrom: 2026, yearTo: 2026 },
      rest: "",
    });
    // Spring is earlier in the year than Summer -> rolls to 2027
    expect(parseFacets("spring", summer2026)).toEqual({
      facets: { season: "SPRING", yearFrom: 2027, yearTo: 2027 },
      rest: "",
    });
  });

  it("parses years, decades, formats, statuses, and removes stopwords", () => {
    expect(parseFacets("90s anime", summer2026)).toEqual({
      facets: { yearFrom: 1990, yearTo: 1999 },
      rest: "",
    });
    expect(parseFacets("2020s shows", summer2026)).toEqual({
      facets: { yearFrom: 2020, yearTo: Math.min(2029, maxYear()) },
      rest: "",
    });
    expect(parseFacets("romance movies from 2019", summer2026)).toEqual({
      facets: {
        yearFrom: 2019,
        yearTo: 2019,
        format: { value: "MOVIE", label: "Movies" },
      },
      rest: "romance",
    });
    expect(parseFacets("upcoming isekai shows", summer2026)).toEqual({
      facets: {
        status: { value: "NOT_YET_RELEASED", label: "Upcoming" },
      },
      rest: "isekai",
    });
    // Out-of-range year stays in rest
    expect(parseFacets("1800", summer2026)).toEqual({
      facets: {},
      rest: "1800",
    });
  });
});

describe("categoryIndex", () => {
  it("excludes Hentai and Ecchi genres and adult tags while keeping curated labels", () => {
    const idx = categoryIndex({
      genres: ["Action", "Ecchi", "Hentai", "Slice of Life"],
      tags: [
        { name: "Isekai", category: "Theme-Fantasy", description: "Transported", isAdult: false },
        { name: "Adult Only", category: "Sexual Content", description: "NSFW", isAdult: true },
        { name: "Custom Tag", category: "Theme", description: "Non-curated", isAdult: false },
      ],
    });

    const genreNames = idx.filter((c) => c.kind === "genre").map((c) => c.name);
    expect(genreNames).toEqual(["Action", "Slice of Life"]);

    const tagNames = idx.filter((c) => c.kind === "tag").map((c) => c.name);
    expect(tagNames).toEqual(["Isekai", "Custom Tag"]);
    expect(idx.find((c) => c.name === "Isekai")?.curated).toBe(true);
    expect(idx.find((c) => c.name === "Custom Tag")?.curated).toBe(false);
  });

  it("falls back to curated genre and theme tiles when no catalogue is provided", () => {
    const idx = categoryIndex();
    expect(idx.some((c) => c.kind === "genre" && c.name === "Action")).toBe(true);
    expect(idx.some((c) => c.kind === "tag" && c.name === "Isekai")).toBe(true);
    expect(idx.some((c) => c.name === "Hentai" || c.name === "Ecchi")).toBe(false);
  });
});

describe("suggestFilters", () => {
  const now = new Date(Date.UTC(2026, 6, 15));
  const catalogue = {
    genres: ["Action", "Comedy", "Horror", "Mahou Shoujo", "Mecha", "Romance", "Sci-Fi", "Slice of Life"],
    tags: [
      { name: "Isekai", category: "Theme", description: "Another world", isAdult: false },
      { name: "Iyashikei", category: "Theme", description: "Soothing", isAdult: false },
      { name: "Time Manipulation", category: "Theme", description: "Time travel", isAdult: false },
      { name: "Romance Novel", category: "Theme", description: "Non-curated", isAdult: false },
    ],
  };

  it("returns empty for queries shorter than 2 characters", () => {
    expect(suggestFilters("", catalogue, 4, now)).toEqual([]);
    expect(suggestFilters("a", catalogue, 4, now)).toEqual([]);
    expect(suggestFilters("   ", catalogue, 4, now)).toEqual([]);
  });

  it("matches friendly aliases as strong exact matches", () => {
    const timeTravel = suggestFilters("time travel", catalogue, 4, now);
    expect(timeTravel[0]).toMatchObject({
      kind: "theme",
      strong: true,
      filters: { tags: ["Time Manipulation"], sort: "popularity" },
    });

    const robots = suggestFilters("robots", catalogue, 4, now);
    expect(robots[0]).toMatchObject({
      kind: "genre",
      label: "Mecha",
      strong: true,
      filters: { genres: ["Mecha"], sort: "popularity" },
    });

    const comfy = suggestFilters("comfy", catalogue, 4, now);
    expect(comfy[0]).toMatchObject({
      kind: "theme",
      strong: true,
      filters: { tags: ["Iyashikei"], sort: "popularity" },
    });
  });

  it("builds facet-only suggestions for years, decades, seasons, formats, statuses, and multi-facet combos", () => {
    expect(suggestFilters("2019", catalogue, 4, now)[0]).toMatchObject({
      kind: "year",
      label: "Anime from 2019",
      detail: "Year",
      strong: true,
      filters: { yearFrom: 2019, yearTo: 2019, sort: "popularity" },
    });

    expect(suggestFilters("90s", catalogue, 4, now)[0]).toMatchObject({
      kind: "year",
      label: "1990s",
      detail: "Year",
      strong: true,
      filters: { yearFrom: 1990, yearTo: 1999, sort: "popularity" },
    });

    expect(suggestFilters("fall 2024 movies", catalogue, 4, now)[0]).toMatchObject({
      kind: "combo",
      label: "Fall 2024 · Movies",
      detail: "Filter",
      strong: true,
      filters: { season: "FALL", yearFrom: 2024, yearTo: 2024, formats: ["MOVIE"], sort: "popularity" },
    });
  });

  it("combines category + facets first and ranks genres ahead of non-curated tags", () => {
    const combo = suggestFilters("romance movies", catalogue, 4, now);
    expect(combo[0]).toMatchObject({
      kind: "combo",
      label: "Romance · Movies",
      detail: "Filter",
      strong: true,
      filters: { genres: ["Romance"], formats: ["MOVIE"], sort: "popularity" },
    });
    // Standalone Romance genre also appears after the combo, ahead of non-curated "Romance Novel"
    expect(combo[1]).toMatchObject({
      kind: "genre",
      label: "Romance",
      strong: true,
    });
    expect(combo.map((s) => s.label)).toContain("Romance Novel");
    expect(combo.indexOf(combo[1])).toBeLessThan(combo.findIndex((s) => s.label === "Romance Novel"));
  });

  it("respects the limit parameter", () => {
    const limited = suggestFilters("romance movies", catalogue, 2, now);
    expect(limited).toHaveLength(2);
  });
});
