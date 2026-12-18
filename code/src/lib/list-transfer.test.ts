// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListEntry } from "@/lib/anilist/types";

vi.mock("@/lib/anilist/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anilist/api")>();
  return {
    ...actual,
    fetchMediaSummaries: vi.fn(),
  };
});

import { fetchMediaSummaries } from "@/lib/anilist/api";
import {
  BACKUP_FORMAT,
  buildBackup,
  buildMalXml,
  exportFileName,
  parseImportFile,
  toPoint10,
} from "./list-transfer";

const mockedFetchMediaSummaries = vi.mocked(fetchMediaSummaries);

function makeMedia(overrides: Partial<Media> = {}): Media {
  return {
    id: 154587,
    idMal: 52991,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 28,
    chapters: null,
    duration: 24,
    genres: ["Adventure", "Drama", "Fantasy"],
    averageScore: 91,
    meanScore: 91,
    season: "FALL",
    seasonYear: 2023,
    title: {
      romaji: "Sousou no Frieren",
      english: "Frieren: Beyond Journey's End",
      native: "葬送のフリーレン",
      userPreferred: "Sousou no Frieren",
    },
    coverImage: {
      large: "https://example.com/large.jpg",
      medium: "https://example.com/medium.jpg",
      color: "#abcdef",
    },
    siteUrl: "https://anilist.co/anime/154587",
    ...overrides,
  };
}

function makeEntry(overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  const media = overrides.media ?? makeMedia();
  return {
    id: media.id,
    mediaId: media.id,
    status: "COMPLETED",
    score: 9.5,
    progress: 28,
    progressVolumes: null,
    repeat: 1,
    notes: "Great pacing",
    private: false,
    updatedAt: 1710000000,
    startedAt: { year: 2023, month: 9, day: 29 },
    completedAt: { year: 2024, month: 3, day: 22 },
    media,
    ...overrides,
  };
}

function makeFile(content: string, name: string, type = "text/plain"): File {
  return new File([content], name, { type });
}

beforeEach(() => {
  mockedFetchMediaSummaries.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("toPoint10", () => {
  it("returns 0 for unscored entries", () => {
    expect(toPoint10(0, "POINT_100")).toBe(0);
    expect(toPoint10(0, "POINT_5")).toBe(0);
  });

  it("converts POINT_100, POINT_5, POINT_3, and passes through POINT_10/decimal", () => {
    expect(toPoint10(85, "POINT_100")).toBe(8.5);
    expect(toPoint10(4, "POINT_5")).toBe(8);
    expect(toPoint10(1, "POINT_3")).toBe(3.5);
    expect(toPoint10(2, "POINT_3")).toBe(6);
    expect(toPoint10(3, "POINT_3")).toBe(8.5);
    expect(toPoint10(99, "POINT_3")).toBe(0);
    expect(toPoint10(8.5, "POINT_10_DECIMAL")).toBe(8.5);
    expect(toPoint10(8, "POINT_10")).toBe(8);
    expect(toPoint10(7, null)).toBe(7);
  });
});

describe("buildBackup", () => {
  it("normalizes scores to POINT_10_DECIMAL and strips detail-only media fields", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T12:00:00.000Z"));

    const entry = makeEntry({
      score: 92,
      media: makeMedia({
        description: "Long description that mediaSummary strips",
        favourites: 12345,
      }),
    });

    const backup = buildBackup({
      name: "Alex",
      kind: "local",
      entries: [entry],
      scoreFormat: "POINT_100",
    });

    expect(backup.format).toBe(BACKUP_FORMAT);
    expect(backup.version).toBe(1);
    expect(backup.exportedAt).toBe("2026-04-15T12:00:00.000Z");
    expect(backup.scoreFormat).toBe("POINT_10_DECIMAL");
    expect(backup.profile).toEqual({ name: "Alex", kind: "local" });
    expect(backup.entries).toHaveLength(1);
    expect(backup.entries[0].score).toBe(9.2);
    expect(backup.entries[0].media.description).toBeUndefined();
    expect(backup.entries[0].media.favourites).toBeUndefined();
  });
});

describe("buildMalXml", () => {
  it("exports MAL XML with status counts, rewatching fields, CDATA escaping, and skipped count", () => {
    const completed = makeEntry({
      status: "COMPLETED",
      score: 86,
      notes: "Contains ]]> sequence",
    });
    const rewatching = makeEntry({
      mediaId: 2,
      id: 2,
      status: "REPEATING",
      score: 90,
      progress: 5,
      repeat: 2,
      startedAt: null,
      completedAt: null,
      media: makeMedia({ id: 2, idMal: 200, episodes: 12, format: "TV_SHORT" }),
    });
    const noMalId = makeEntry({
      mediaId: 3,
      id: 3,
      media: makeMedia({ id: 3, idMal: null }),
    });

    const { xml, included, skipped } = buildMalXml([completed, rewatching, noMalId], "POINT_100");
    expect(included).toBe(2);
    expect(skipped).toBe(1);
    expect(xml).toContain("<user_total_anime>2</user_total_anime>");
    expect(xml).toContain("<user_total_completed>2</user_total_completed>");
    expect(xml).toContain("<my_score>9</my_score>");
    expect(xml).toContain("<![CDATA[Contains ]]]]><![CDATA[> sequence]]>");
    expect(xml).toContain("<my_rewatching>1</my_rewatching>");
    expect(xml).toContain("<my_rewatching_ep>5</my_rewatching_ep>");
    expect(xml).toContain("<my_watched_episodes>12</my_watched_episodes>");
    expect(xml).toContain("<my_start_date>0000-00-00</my_start_date>");
  });
});

describe("exportFileName", () => {
  it("sanitizes profile names and formats json and xml filenames with the UTC date", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T12:00:00.000Z"));

    expect(exportFileName("Alex's List!", "json")).toBe("toki-alex-s-list-backup-2026-04-15.json");
    expect(exportFileName("Alex's List!", "xml")).toBe("toki-alex-s-list-myanimelist-2026-04-15.xml");
    expect(exportFileName("   !!!  ", "json")).toBe("toki-list-backup-2026-04-15.json");
  });
});

describe("parseImportFile", () => {
  it("parses a self-contained Toki JSON backup including BOM and clamps numeric fields", async () => {
    const backup = buildBackup({
      name: "Alex",
      kind: "local",
      entries: [makeEntry({ score: 15, progress: -3, repeat: 2.9 })],
      scoreFormat: "POINT_10_DECIMAL",
    });
    const raw = `\uFEFF${JSON.stringify({
      ...backup,
      entries: [...backup.entries, { mediaId: -1, status: "INVALID" }],
    })}`;

    const parsed = await parseImportFile(makeFile(raw, "backup.json", "application/json"));
    expect(parsed.source).toBe("toki");
    expect(parsed.profileName).toBe("Alex");
    expect(parsed.unmatched).toBe(1);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].score).toBe(10);
    expect(parsed.entries[0].progress).toBe(0);
    expect(parsed.entries[0].repeat).toBe(2);
    expect(mockedFetchMediaSummaries).not.toHaveBeenCalled();
  });

  it("looks up missing media snapshots for Toki backups via fetchMediaSummaries", async () => {
    const lookedUp = makeMedia({ id: 42 });
    mockedFetchMediaSummaries.mockResolvedValueOnce([lookedUp]);

    const raw = JSON.stringify({
      format: BACKUP_FORMAT,
      version: 1,
      entries: [
        { mediaId: 42, status: "CURRENT", score: 8, progress: 4, repeat: 0 },
        { mediaId: 99, status: "PLANNING", score: 0, progress: 0, repeat: 0 },
      ],
    });

    const parsed = await parseImportFile(makeFile(raw, "backup.json", "application/json"));
    expect(mockedFetchMediaSummaries).toHaveBeenCalledWith([42, 99]);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].mediaId).toBe(42);
    expect(parsed.unmatched).toBe(1);
  });

  it("parses MAL XML via DOMParser including rewatching, numeric statuses, dates, and unmatched ids", async () => {
    const media1 = makeMedia({ id: 101, idMal: 52991 });
    const media2 = makeMedia({ id: 102, idMal: 200 });
    mockedFetchMediaSummaries.mockResolvedValueOnce([media1, media2]);

    const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<myanimelist>
  <anime>
    <series_animedb_id>52991</series_animedb_id>
    <my_watched_episodes>28</my_watched_episodes>
    <my_start_date>2023-09-29</my_start_date>
    <my_finish_date>2024-03-22</my_finish_date>
    <my_score>9</my_score>
    <my_status>Completed</my_status>
    <my_comments><![CDATA[Loved it]]></my_comments>
    <my_times_watched>1</my_times_watched>
    <my_rewatching>0</my_rewatching>
    <my_rewatching_ep>0</my_rewatching_ep>
  </anime>
  <anime>
    <series_animedb_id>200</series_animedb_id>
    <my_watched_episodes>12</my_watched_episodes>
    <my_start_date>0000-00-00</my_start_date>
    <my_finish_date>0000-00-00</my_finish_date>
    <my_score>8</my_score>
    <my_status>2</my_status>
    <my_comments></my_comments>
    <my_times_watched>1</my_times_watched>
    <my_rewatching>1</my_rewatching>
    <my_rewatching_ep>4</my_rewatching_ep>
  </anime>
  <anime>
    <series_animedb_id>999999</series_animedb_id>
    <my_watched_episodes>1</my_watched_episodes>
    <my_score>0</my_score>
    <my_status>Watching</my_status>
  </anime>
</myanimelist>`;

    const parsed = await parseImportFile(makeFile(xml, "list.xml", "application/xml"));
    expect(mockedFetchMediaSummaries).toHaveBeenCalledWith([52991, 200, 999999], "mal");
    expect(parsed.source).toBe("mal");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.unmatched).toBe(1);
    expect(parsed.entries[0]).toMatchObject({
      mediaId: 101,
      status: "COMPLETED",
      score: 9,
      progress: 28,
      notes: "Loved it",
      startedAt: { year: 2023, month: 9, day: 29 },
      completedAt: { year: 2024, month: 3, day: 22 },
    });
    expect(parsed.entries[1]).toMatchObject({
      mediaId: 102,
      status: "REPEATING",
      score: 8,
      progress: 4,
      startedAt: null,
      completedAt: null,
    });
  });

  it("rejects invalid JSON, wrong backup format/version, damaged XML, manga XML, and unknown files", async () => {
    await expect(parseImportFile(makeFile("{bad json", "a.json"))).rejects.toThrow("not valid JSON");
    await expect(parseImportFile(makeFile(JSON.stringify({ format: "other", entries: [] }), "b.json"))).rejects.toThrow(
      "isn't a Toki backup",
    );
    await expect(
      parseImportFile(makeFile(JSON.stringify({ format: BACKUP_FORMAT, version: 2, entries: [] }), "c.json")),
    ).rejects.toThrow("newer Toki");
    await expect(parseImportFile(makeFile("<myanimelist><anime></myanimelist>", "bad.xml"))).rejects.toThrow(
      "not valid XML",
    );
    await expect(
      parseImportFile(makeFile("<myanimelist><manga><manga_mangadb_id>1</manga_mangadb_id></manga></myanimelist>", "m.xml")),
    ).rejects.toThrow("manga list");
    await expect(parseImportFile(makeFile("<myanimelist></myanimelist>", "empty.xml"))).rejects.toThrow(
      "no anime in it",
    );
    await expect(parseImportFile(makeFile("plain text", "notes.txt"))).rejects.toThrow("neither");
  });
});
