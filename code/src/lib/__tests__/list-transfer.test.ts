import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListEntry } from "@/lib/anilist/types";

const mockFetchMediaSummaries = vi.fn<(ids: number[], by?: "anilist" | "mal") => Promise<Media[]>>();

vi.mock("@/lib/anilist/api", () => ({
  fetchAnimeListCollection: vi.fn(),
  fetchMediaSummaries: (ids: number[], by?: "anilist" | "mal") => mockFetchMediaSummaries(ids, by),
  importMediaListEntry: vi.fn(),
  mediaDisplayTitle: (m: Media) => m.title.english ?? m.title.romaji ?? "Unknown",
  mediaSummary: (m: Media) => m,
}));

import {
  BACKUP_FORMAT,
  buildBackup,
  buildMalXml,
  exportFileName,
  parseImportFile,
  toPoint10,
} from "@/lib/list-transfer";

function makeMedia(id: number, idMal: number | null, romaji: string, format = "TV"): Media {
  return {
    id,
    idMal,
    type: "ANIME",
    format,
    status: "FINISHED",
    episodes: 24,
    chapters: null,
    duration: 24,
    genres: ["Drama"],
    averageScore: 85,
    meanScore: 84,
    season: "FALL",
    seasonYear: 2023,
    title: { romaji, english: romaji, native: null, userPreferred: romaji },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
  };
}

function makeEntry(media: Media, overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  return {
    id: media.id,
    mediaId: media.id,
    status: "CURRENT",
    score: 8.5,
    progress: 6,
    progressVolumes: null,
    repeat: 0,
    notes: "Good pacing",
    private: false,
    updatedAt: 1_700_000_000,
    startedAt: { year: 2025, month: 4, day: 2 },
    completedAt: null,
    media,
    ...overrides,
  };
}

function textFile(content: string, name: string): File {
  return new File([content], name, { type: "text/plain" });
}

describe("list-transfer", () => {
  beforeEach(() => {
    mockFetchMediaSummaries.mockReset();
  });

  describe("toPoint10", () => {
    it("converts all AniList score formats to 0-10 scale", () => {
      expect(toPoint10(0, "POINT_100")).toBe(0);
      expect(toPoint10(87, "POINT_100")).toBe(8.7);
      expect(toPoint10(4, "POINT_5")).toBe(8);
      expect(toPoint10(1, "POINT_3")).toBe(3.5);
      expect(toPoint10(2, "POINT_3")).toBe(6);
      expect(toPoint10(3, "POINT_3")).toBe(8.5);
      expect(toPoint10(9, "POINT_3")).toBe(0);
      expect(toPoint10(7.5, "POINT_10_DECIMAL")).toBe(7.5);
      expect(toPoint10(8, "POINT_10")).toBe(8);
      expect(toPoint10(6.5, null)).toBe(6.5);
    });
  });

  describe("Toki JSON backup round-trip", () => {
    it("exports and re-imports Toki JSON backup without network calls when snapshots are present", async () => {
      const m1 = makeMedia(101, 5001, "Frieren");
      const entry = makeEntry(m1, { score: 92, status: "COMPLETED", completedAt: { year: 2025, month: 5, day: 1 } });

      const backup = buildBackup({
        name: "My Profile",
        kind: "anilist",
        entries: [entry],
        scoreFormat: "POINT_100",
        prefs: { theme: "dark" } as never,
      });

      expect(backup.format).toBe(BACKUP_FORMAT);
      expect(backup.entries[0].score).toBe(9.2);

      const parsed = await parseImportFile(textFile(JSON.stringify(backup), "backup.json"));
      expect(mockFetchMediaSummaries).not.toHaveBeenCalled();
      expect(parsed.source).toBe("toki");
      expect(parsed.profileName).toBe("My Profile");
      expect(parsed.unmatched).toBe(0);
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0]).toMatchObject({
        mediaId: 101,
        status: "COMPLETED",
        score: 9.2,
        progress: 6,
        notes: "Good pacing",
        startedAt: { year: 2025, month: 4, day: 2 },
        completedAt: { year: 2025, month: 5, day: 1 },
      });
    });

    it("rejects malformed JSON, non-Toki JSON, and unsupported backup versions", async () => {
      await expect(parseImportFile(textFile("{broken json", "bad.json"))).rejects.toThrow("not valid JSON");
      await expect(parseImportFile(textFile(JSON.stringify({ hello: "world" }), "other.json"))).rejects.toThrow(
        "isn't a Toki backup",
      );
      await expect(
        parseImportFile(textFile(JSON.stringify({ format: BACKUP_FORMAT, version: 2, entries: [] }), "v2.json")),
      ).rejects.toThrow("newer Toki");
    });
  });

  describe("MyAnimeList XML export and import", () => {
    it("exports MAL XML, skips entries without idMal, escapes CDATA, and round-trips via parseImportFile", async () => {
      const m1 = makeMedia(201, 5114, "Fullmetal Alchemist: Brotherhood");
      const m2 = makeMedia(202, 9253, "Steins;Gate");
      const mNoMal = makeMedia(203, null, "AniList Only OVA", "OVA");

      const entries: MediaListEntry[] = [
        makeEntry(m1, {
          status: "REPEATING",
          score: 95,
          progress: 10,
          repeat: 2,
          notes: "Watch ]]> carefully",
        }),
        makeEntry(m2, {
          status: "PAUSED",
          score: 80,
          progress: 12,
          notes: null,
          startedAt: null,
        }),
        makeEntry(mNoMal),
      ];

      const { xml, included, skipped } = buildMalXml(entries, "POINT_100");
      expect(included).toBe(2);
      expect(skipped).toBe(1);
      expect(xml).toContain("<user_total_anime>2</user_total_anime>");
      expect(xml).toContain("<my_rewatching>1</my_rewatching>");
      expect(xml).toContain("<my_rewatching_ep>10</my_rewatching_ep>");
      expect(xml).toContain("<my_score>10</my_score>");
      expect(xml).toContain("<my_start_date>0000-00-00</my_start_date>");
      expect(xml).toContain("]]]]><![CDATA[>");

      mockFetchMediaSummaries.mockResolvedValueOnce([m1, m2]);
      const parsed = await parseImportFile(textFile(xml, "mal.xml"));

      expect(mockFetchMediaSummaries).toHaveBeenCalledWith([5114, 9253], "mal");
      expect(parsed.source).toBe("mal");
      expect(parsed.unmatched).toBe(0);
      expect(parsed.entries).toHaveLength(2);
      expect(parsed.entries[0]).toMatchObject({
        mediaId: 201,
        status: "REPEATING",
        progress: 10,
        repeat: 2,
        score: 10,
        notes: "Watch ]]> carefully",
      });
      expect(parsed.entries[1]).toMatchObject({
        mediaId: 202,
        status: "PAUSED",
        progress: 12,
        score: 8,
        startedAt: null,
      });
    });

    it("parses numeric MAL statuses and counts unmatched MAL IDs", async () => {
      const m1 = makeMedia(301, 1, "Cowboy Bebop");
      mockFetchMediaSummaries.mockResolvedValueOnce([m1]);

      const xml = `<?xml version="1.0" encoding="UTF-8" ?>
        <myanimelist>
          <anime>
            <series_animedb_id>1</series_animedb_id>
            <my_watched_episodes>26</my_watched_episodes>
            <my_score>9</my_score>
            <my_status>2</my_status>
            <my_rewatching>0</my_rewatching>
          </anime>
          <anime>
            <series_animedb_id>999999</series_animedb_id>
            <my_watched_episodes>1</my_watched_episodes>
            <my_score>5</my_score>
            <my_status>6</my_status>
          </anime>
        </myanimelist>`;

      const parsed = await parseImportFile(textFile(xml, "numeric.xml"));
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0].status).toBe("COMPLETED");
      expect(parsed.unmatched).toBe(1);
    });

    it("rejects malformed XML, manga lists, empty anime lists, and unknown file types", async () => {
      await expect(parseImportFile(textFile("<myanimelist><anime></myanimelist>", "bad.xml"))).rejects.toThrow(
        "not valid XML",
      );
      await expect(
        parseImportFile(textFile("<myanimelist><manga><manga_mangadb_id>1</manga_mangadb_id></manga></myanimelist>", "manga.xml")),
      ).rejects.toThrow("manga list");
      await expect(parseImportFile(textFile("<myanimelist></myanimelist>", "empty.xml"))).rejects.toThrow(
        "no anime in it",
      );
      await expect(parseImportFile(textFile("plain text", "notes.txt"))).rejects.toThrow("This file is neither");
    });
  });

  it("formats export file names safely", () => {
    expect(exportFileName("Alice & Bob!", "json")).toMatch(/^toki-alice-bob-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(exportFileName("!!!", "xml")).toMatch(/^toki-list-myanimelist-\d{4}-\d{2}-\d{2}\.xml$/);
  });
});
