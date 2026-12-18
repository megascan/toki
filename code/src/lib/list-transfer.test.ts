import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListCollection, MediaListEntry } from "@/lib/anilist/types";
import { AniListError } from "@/lib/anilist/client";
import type { WatchPrefs } from "@/lib/prefs";

const mockFetchAnimeListCollection = vi.fn();
const mockFetchMediaSummaries = vi.fn();
const mockImportMediaListEntry = vi.fn();
const mockInTauri = vi.fn(() => false);
const mockInvoke = vi.fn();
const mockRevealItemInDir = vi.fn();

vi.mock("@/lib/anilist/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anilist/api")>();
  return {
    ...actual,
    fetchAnimeListCollection: (...args: unknown[]) => mockFetchAnimeListCollection(...args),
    fetchMediaSummaries: (...args: unknown[]) => mockFetchMediaSummaries(...args),
    importMediaListEntry: (...args: unknown[]) => mockImportMediaListEntry(...args),
  };
});

vi.mock("@/lib/secrets", () => ({
  inTauri: () => mockInTauri(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: (...args: unknown[]) => mockRevealItemInDir(...args),
}));

import {
  BACKUP_FORMAT,
  buildBackup,
  buildMalXml,
  cancelUpload,
  exportFileName,
  parseImportFile,
  resetUpload,
  revealFile,
  saveExportFile,
  startUpload,
  toPoint10,
  useUploadState,
} from "@/lib/list-transfer";

function makeMedia(overrides: Partial<Media> = {}): Media {
  return {
    id: 101,
    idMal: 1001,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 84,
    meanScore: 83,
    season: "SPRING",
    seasonYear: 2024,
    title: {
      romaji: "Sousou no Frieren",
      english: "Frieren: Beyond Journey's End",
      native: "葬送のフリーレン",
      userPreferred: "Sousou no Frieren",
    },
    synonyms: null,
    coverImage: {
      large: "https://example.com/large.jpg",
      medium: "https://example.com/medium.jpg",
      color: "#112233",
    },
    siteUrl: "https://anilist.co/anime/101",
    ...overrides,
  };
}

function makeEntry(overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  const media = overrides.media ?? makeMedia({ id: overrides.mediaId ?? 101 });
  return {
    id: overrides.id ?? media.id,
    mediaId: overrides.mediaId ?? media.id,
    status: "CURRENT",
    score: 8.5,
    progress: 5,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1_700_000_000,
    startedAt: { year: 2024, month: 1, day: 5 },
    completedAt: null,
    ...overrides,
    media,
  };
}

function makeCollection(mediaIds: number[]): MediaListCollection {
  return {
    user: { id: 42, name: "Tester", avatar: { large: null, medium: null } },
    lists: [
      {
        name: "Watching",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: mediaIds.map((id) => makeEntry({ id, mediaId: id, media: makeMedia({ id }) })),
      },
    ],
  };
}

async function gzipText(text: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }).pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function makeFile(data: string | Uint8Array, name: string, type = "text/plain"): File {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  const file = new File([bytes], name, { type });
  if (typeof file.stream !== "function") {
    Object.defineProperty(file, "stream", {
      value: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
    });
  }
  return file;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockInTauri.mockReturnValue(false);
  resetUpload();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetUpload();
});

describe("toPoint10", () => {
  it("returns 0 for zero scores regardless of format", () => {
    expect(toPoint10(0, "POINT_100")).toBe(0);
    expect(toPoint10(0, "POINT_5")).toBe(0);
    expect(toPoint10(0, "POINT_3")).toBe(0);
    expect(toPoint10(0, "POINT_10_DECIMAL")).toBe(0);
    expect(toPoint10(0, null)).toBe(0);
  });

  it("converts POINT_100 scores to 10-point scale with one decimal", () => {
    expect(toPoint10(85, "POINT_100")).toBe(8.5);
    expect(toPoint10(84.6, "POINT_100")).toBe(8.5);
    expect(toPoint10(100, "POINT_100")).toBe(10);
  });

  it("converts POINT_5 scores by doubling", () => {
    expect(toPoint10(1, "POINT_5")).toBe(2);
    expect(toPoint10(3.5, "POINT_5")).toBe(7);
    expect(toPoint10(5, "POINT_5")).toBe(10);
  });

  it("maps POINT_3 scores and falls back to 0 for out-of-range values", () => {
    expect(toPoint10(1, "POINT_3")).toBe(3.5);
    expect(toPoint10(2, "POINT_3")).toBe(6);
    expect(toPoint10(3, "POINT_3")).toBe(8.5);
    expect(toPoint10(4, "POINT_3")).toBe(0);
  });

  it("passes through POINT_10, POINT_10_DECIMAL, null, and undefined", () => {
    expect(toPoint10(9, "POINT_10")).toBe(9);
    expect(toPoint10(7.5, "POINT_10_DECIMAL")).toBe(7.5);
    expect(toPoint10(8, null)).toBe(8);
    expect(toPoint10(8.2, undefined)).toBe(8.2);
  });
});

describe("buildBackup", () => {
  it("builds a v1 Toki backup with converted scores, prefs, and summarized media", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:30:00.000Z"));

    const prefs: WatchPrefs = {
      formats: ["TV", "MOVIE"],
      audio: "dub",
      titleLanguage: "english",
      pauseOnBlur: true,
    };
    const detailedMedia = makeMedia({
      id: 201,
      description: "Long synopsis that should be stripped",
      popularity: 99999,
      favourites: 1234,
    });
    const entry = makeEntry({
      mediaId: 201,
      score: 85,
      repeat: undefined as unknown as number,
      notes: "Great show",
      media: detailedMedia,
    });

    const backup = buildBackup({
      name: "Alice",
      kind: "anilist",
      entries: [entry],
      scoreFormat: "POINT_100",
      prefs,
    });

    expect(backup.format).toBe(BACKUP_FORMAT);
    expect(backup.version).toBe(1);
    expect(backup.exportedAt).toBe("2026-05-10T12:30:00.000Z");
    expect(backup.scoreFormat).toBe("POINT_10_DECIMAL");
    expect(backup.profile).toEqual({ name: "Alice", kind: "anilist" });
    expect(backup.prefs).toEqual(prefs);
    expect(backup.entries).toHaveLength(1);
    expect(backup.entries[0]).toMatchObject({
      mediaId: 201,
      status: "CURRENT",
      score: 8.5,
      progress: 5,
      repeat: 0,
      notes: "Great show",
    });
    expect(backup.entries[0].media.description).toBeUndefined();
    expect(backup.entries[0].media.popularity).toBeUndefined();
    expect(backup.entries[0].media.id).toBe(201);
  });
});

describe("buildMalXml", () => {
  it("serializes MAL XML with CDATA escaping, REPEATING rows, fuzzy dates, score rounding, and skipped entries", () => {
    const entries: MediaListEntry[] = [
      // Watching with CDATA edge case and partial/full dates
      makeEntry({
        mediaId: 1,
        status: "CURRENT",
        score: 85,
        progress: 4,
        notes: "Watch ]]> carefully",
        startedAt: { year: 2024, month: 3, day: 7 },
        completedAt: { year: 2024, month: null, day: null },
        media: makeMedia({
          id: 1,
          idMal: 5001,
          format: "TV_SHORT",
          episodes: 12,
          title: { romaji: "Title ]]> One", english: "Title One", native: null, userPreferred: "Title One" },
        }),
      }),
      // REPEATING with known episodes
      makeEntry({
        mediaId: 2,
        status: "REPEATING",
        score: 90,
        progress: 3,
        repeat: 2,
        startedAt: null,
        completedAt: { year: null, month: 5, day: 1 },
        media: makeMedia({
          id: 2,
          idMal: 5002,
          format: "MOVIE",
          episodes: 24,
          title: { romaji: null, english: "Fallback English", native: null, userPreferred: "Fallback English" },
        }),
      }),
      // REPEATING with unknown episodes (falls back to progress)
      makeEntry({
        mediaId: 3,
        status: "REPEATING",
        score: 70,
        progress: 6,
        repeat: 1,
        media: makeMedia({
          id: 3,
          idMal: 5003,
          format: "UNKNOWN_FMT",
          episodes: null,
        }),
      }),
      // PAUSED, DROPPED, PLANNING for myinfo counts
      makeEntry({
        mediaId: 4,
        status: "PAUSED",
        score: 0,
        progress: 1,
        media: makeMedia({ id: 4, idMal: 5004, format: "OVA" }),
      }),
      makeEntry({
        mediaId: 5,
        status: "DROPPED",
        score: 30,
        progress: 2,
        media: makeMedia({ id: 5, idMal: 5005, format: "ONA" }),
      }),
      makeEntry({
        mediaId: 6,
        status: "PLANNING",
        score: 0,
        progress: 0,
        media: makeMedia({ id: 6, idMal: 5006, format: "MUSIC" }),
      }),
      // No idMal -> skipped
      makeEntry({
        mediaId: 7,
        status: "COMPLETED",
        score: 100,
        progress: 10,
        media: makeMedia({ id: 7, idMal: null, format: "SPECIAL" }),
      }),
    ];

    const result = buildMalXml(entries, "POINT_100");
    expect(result.included).toBe(6);
    expect(result.skipped).toBe(1);

    const doc = new DOMParser().parseFromString(result.xml, "application/xml");
    expect(doc.querySelector("parsererror")).toBeNull();

    const text = (el: Element | Document, tag: string) => el.getElementsByTagName(tag)[0]?.textContent;
    expect(text(doc, "user_total_anime")).toBe("6");
    expect(text(doc, "user_total_watching")).toBe("1");
    expect(text(doc, "user_total_completed")).toBe("2");
    expect(text(doc, "user_total_onhold")).toBe("1");
    expect(text(doc, "user_total_dropped")).toBe("1");
    expect(text(doc, "user_total_plantowatch")).toBe("1");

    const animeNodes = [...doc.getElementsByTagName("anime")];
    expect(animeNodes).toHaveLength(6);

    // Entry 1: CDATA escaping, TV_SHORT -> TV, rounded score 8.5 -> 9, padded dates
    expect(result.xml).toContain("<![CDATA[Title ]]]]><![CDATA[> One]]>");
    expect(result.xml).toContain("<![CDATA[Watch ]]]]><![CDATA[> carefully]]>");
    expect(text(animeNodes[0], "series_title")).toBe("Title ]]> One");
    expect(text(animeNodes[0], "my_comments")).toBe("Watch ]]> carefully");
    expect(text(animeNodes[0], "series_type")).toBe("TV");
    expect(text(animeNodes[0], "my_score")).toBe("9");
    expect(text(animeNodes[0], "my_start_date")).toBe("2024-03-07");
    expect(text(animeNodes[0], "my_finish_date")).toBe("2024-00-00");
    expect(text(animeNodes[0], "my_rewatching")).toBe("0");

    // Entry 2: REPEATING with episodes=24
    expect(text(animeNodes[1], "series_title")).toBe("Fallback English");
    expect(text(animeNodes[1], "series_type")).toBe("Movie");
    expect(text(animeNodes[1], "my_status")).toBe("Completed");
    expect(text(animeNodes[1], "my_watched_episodes")).toBe("24");
    expect(text(animeNodes[1], "my_rewatching")).toBe("1");
    expect(text(animeNodes[1], "my_rewatching_ep")).toBe("3");
    expect(text(animeNodes[1], "my_times_watched")).toBe("2");
    expect(text(animeNodes[1], "my_start_date")).toBe("0000-00-00");
    expect(text(animeNodes[1], "my_finish_date")).toBe("0000-00-00");

    // Entry 3: REPEATING with episodes=null -> my_watched_episodes falls back to progress
    expect(text(animeNodes[2], "series_type")).toBe("Unknown");
    expect(text(animeNodes[2], "series_episodes")).toBe("0");
    expect(text(animeNodes[2], "my_watched_episodes")).toBe("6");
    expect(text(animeNodes[2], "my_rewatching_ep")).toBe("6");
  });
});

describe("exportFileName", () => {
  it("slugifies profile names, falls back to 'list', and appends formatted date", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T08:00:00.000Z"));

    expect(exportFileName("Alice's List!", "json")).toBe("toki-alice-s-list-backup-2026-12-17.json");
    expect(exportFileName("  My Profile 2  ", "xml")).toBe("toki-my-profile-2-myanimelist-2026-12-17.xml");
    expect(exportFileName("日本語!!!", "json")).toBe("toki-list-backup-2026-12-17.json");
  });
});

describe("saveExportFile and revealFile", () => {
  it("uses Tauri invoke when inTauri is true and revealItemInDir for revealFile", async () => {
    mockInTauri.mockReturnValue(true);
    mockInvoke.mockResolvedValue("/Users/test/Downloads/toki.json");

    const path = await saveExportFile("toki.json", "{}", "application/json");
    expect(path).toBe("/Users/test/Downloads/toki.json");
    expect(mockInvoke).toHaveBeenCalledWith("export_save", { fileName: "toki.json", contents: "{}" });

    await revealFile("/Users/test/Downloads/toki.json");
    expect(mockRevealItemInDir).toHaveBeenCalledWith("/Users/test/Downloads/toki.json");
  });
});

describe("parseImportFile (readText, parseBackup, parseMalXml)", () => {
  it("rejects files larger than 32 MiB", async () => {
    const file = makeFile("{}", "huge.json", "application/json");
    Object.defineProperty(file, "size", { value: 32 * 1024 * 1024 + 1 });

    await expect(parseImportFile(file)).rejects.toThrow("That file is too big to be a list export.");
  });

  it("decompresses gzip files via DecompressionStream", async () => {
    const media = makeMedia({ id: 301, idMal: 7001 });
    mockFetchMediaSummaries.mockResolvedValue([media]);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<myanimelist>
  <anime>
    <series_animedb_id>7001</series_animedb_id>
    <my_watched_episodes>10</my_watched_episodes>
    <my_score>8</my_score>
    <my_status>Watching</my_status>
    <my_start_date>2025-01-02</my_start_date>
    <my_finish_date>0000-00-00</my_finish_date>
  </anime>
</myanimelist>`;
    const gz = await gzipText(xml);
    const file = makeFile(gz, "export.xml.gz", "application/gzip");

    const parsed = await parseImportFile(file);
    expect(parsed.source).toBe("mal");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({
      mediaId: 301,
      status: "CURRENT",
      progress: 10,
      score: 8,
      startedAt: { year: 2025, month: 1, day: 2 },
      completedAt: null,
    });
    expect(mockFetchMediaSummaries).toHaveBeenCalledWith([7001], "mal");
  });

  it("throws a helpful error when DecompressionStream is unavailable for gzip files", async () => {
    const gz = await gzipText("{}");
    const file = makeFile(gz, "export.xml.gz", "application/gzip");
    vi.stubGlobal("DecompressionStream", undefined);

    try {
      await expect(parseImportFile(file)).rejects.toThrow("Unzip the .gz file first, then import the .xml inside.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("strips UTF-8 BOM and rejects unrecognized formats", async () => {
    const media = makeMedia({ id: 10 });
    const backup = buildBackup({
      name: "BOM User",
      kind: "local",
      entries: [makeEntry({ mediaId: 10, media })],
      scoreFormat: "POINT_10_DECIMAL",
    });
    const bomFile = makeFile(`\uFEFF${JSON.stringify(backup)}`, "backup.json", "application/json");
    const parsed = await parseImportFile(bomFile);
    expect(parsed.source).toBe("toki");
    expect(parsed.profileName).toBe("BOM User");
    expect(parsed.entries).toHaveLength(1);

    const unknownFile = makeFile("hello world", "notes.txt");
    await expect(parseImportFile(unknownFile)).rejects.toThrow(
      "Toki can read its own backups (.json) and MyAnimeList exports (.xml). This file is neither.",
    );
  });

  it("validates Toki backup JSON structure and version", async () => {
    await expect(parseImportFile(makeFile("{not valid json", "bad.json"))).rejects.toThrow(
      "That backup file is damaged (not valid JSON).",
    );

    await expect(parseImportFile(makeFile(JSON.stringify({ format: "other", entries: [] }), "wrong.json"))).rejects.toThrow(
      "That JSON file isn't a Toki backup.",
    );

    await expect(
      parseImportFile(makeFile(JSON.stringify({ format: BACKUP_FORMAT, version: 2, entries: [] }), "newer.json")),
    ).rejects.toThrow("That backup is from a newer Toki. Update Toki, then import it.");
  });

  it("parses Toki backups, fetches only missing media summaries, clamps values, and counts unmatched", async () => {
    const fetchedMedia = makeMedia({ id: 20, idMal: 200 });
    mockFetchMediaSummaries.mockResolvedValue([fetchedMedia]);

    const payload = {
      format: BACKUP_FORMAT,
      version: 1,
      profile: { name: "LocalOne", kind: "local" },
      prefs: { formats: ["TV"], audio: "sub", titleLanguage: "romaji", pauseOnBlur: false },
      entries: [
        // Self-contained entry with out-of-range score/progress/repeat
        {
          mediaId: 10,
          status: "COMPLETED",
          score: 15,
          progress: -3.7,
          repeat: 2.9,
          notes: "",
          startedAt: { year: 2023, month: 4, day: 0 },
          completedAt: { year: 0, month: 5, day: 1 },
          updatedAt: 123456,
          media: makeMedia({ id: 999 }),
        },
        // Missing media snapshot -> looked up via fetchMediaSummaries
        {
          mediaId: 20,
          status: "PLANNING",
          score: -2,
          progress: 1.9,
          repeat: -1,
          notes: "To watch",
        },
        // Missing media snapshot AND not found by AniList -> unmatched
        {
          mediaId: 30,
          status: "CURRENT",
          score: 7,
          progress: 1,
        },
        // Invalid mediaId -> unmatched
        {
          mediaId: 0,
          status: "CURRENT",
          score: 7,
          progress: 1,
        },
        // Invalid status -> unmatched
        {
          mediaId: 40,
          status: "BOGUS",
          score: 7,
          progress: 1,
        },
      ],
    };

    const parsed = await parseImportFile(makeFile(JSON.stringify(payload), "backup.json"));
    expect(mockFetchMediaSummaries).toHaveBeenCalledWith([20, 30]);
    expect(parsed.source).toBe("toki");
    expect(parsed.profileName).toBe("LocalOne");
    expect(parsed.prefs).toEqual(payload.prefs);
    expect(parsed.unmatched).toBe(3);
    expect(parsed.entries).toHaveLength(2);

    expect(parsed.entries[0]).toMatchObject({
      id: 10,
      mediaId: 10,
      status: "COMPLETED",
      score: 10,
      progress: 0,
      repeat: 2,
      notes: null,
      updatedAt: 123456,
      startedAt: { year: 2023, month: 4, day: null },
      completedAt: null,
    });
    expect(parsed.entries[0].media.id).toBe(10);

    expect(parsed.entries[1]).toMatchObject({
      id: 20,
      mediaId: 20,
      status: "PLANNING",
      score: 0,
      progress: 1,
      repeat: 0,
      notes: "To watch",
    });
  });

  it("rejects damaged XML, manga lists, and empty MAL exports", async () => {
    await expect(parseImportFile(makeFile("<myanimelist><anime></myanimelist>", "broken.xml"))).rejects.toThrow(
      "That MyAnimeList export is damaged (not valid XML).",
    );

    await expect(
      parseImportFile(makeFile("<myanimelist><manga><manga_mangadb_id>1</manga_mangadb_id></manga></myanimelist>", "manga.xml")),
    ).rejects.toThrow("That's a manga list. Toki tracks anime, so import your anime list export.");

    await expect(parseImportFile(makeFile("<myanimelist><myinfo /></myanimelist>", "empty.xml"))).rejects.toThrow(
      "That MyAnimeList export has no anime in it.",
    );
  });

  it("parses MAL XML with string and numeric statuses, rewatching, dates, and missing media lookups", async () => {
    const matchedMedia: Media[] = [
      makeMedia({ id: 101, idMal: 1 }),
      makeMedia({ id: 102, idMal: 2 }),
      makeMedia({ id: 103, idMal: 3 }),
      makeMedia({ id: 104, idMal: 4 }),
      makeMedia({ id: 105, idMal: 5 }),
      makeMedia({ id: 106, idMal: 6 }),
      makeMedia({ id: 107, idMal: 7 }),
    ];
    mockFetchMediaSummaries.mockResolvedValue(matchedMedia);

    const xml = `<myanimelist>
      <anime>
        <series_animedb_id>1</series_animedb_id>
        <my_status>Watching</my_status>
        <my_watched_episodes>4</my_watched_episodes>
        <my_score>8</my_score>
        <my_comments>Nice</my_comments>
        <my_start_date>2024-02-00</my_start_date>
        <my_finish_date>0000-00-00</my_finish_date>
      </anime>
      <anime>
        <series_animedb_id>2</series_animedb_id>
        <my_status>Completed</my_status>
        <my_watched_episodes>12</my_watched_episodes>
        <my_rewatching>1</my_rewatching>
        <my_rewatching_ep>3</my_rewatching_ep>
        <my_times_watched>2</my_times_watched>
        <my_score>9</my_score>
      </anime>
      <anime>
        <series_animedb_id>3</series_animedb_id>
        <my_status>2</my_status>
        <my_watched_episodes>24</my_watched_episodes>
        <my_score>10</my_score>
      </anime>
      <anime>
        <series_animedb_id>4</series_animedb_id>
        <my_status>On Hold</my_status>
        <my_watched_episodes>2</my_watched_episodes>
      </anime>
      <anime>
        <series_animedb_id>5</series_animedb_id>
        <my_status>3</my_status>
        <my_watched_episodes>1</my_watched_episodes>
      </anime>
      <anime>
        <series_animedb_id>6</series_animedb_id>
        <my_status>4</my_status>
        <my_watched_episodes>5</my_watched_episodes>
      </anime>
      <anime>
        <series_animedb_id>7</series_animedb_id>
        <my_status>6</my_status>
        <my_watched_episodes>0</my_watched_episodes>
      </anime>
      <anime>
        <series_animedb_id>999</series_animedb_id>
        <my_status>1</my_status>
        <my_watched_episodes>1</my_watched_episodes>
      </anime>
      <anime>
        <series_animedb_id>888</series_animedb_id>
        <my_status>UnknownStatus</my_status>
        <my_watched_episodes>1</my_watched_episodes>
      </anime>
    </myanimelist>`;

    const parsed = await parseImportFile(makeFile(xml, "mal.xml", "application/xml"));
    expect(mockFetchMediaSummaries).toHaveBeenCalledWith([1, 2, 3, 4, 5, 6, 7, 999], "mal");
    expect(parsed.source).toBe("mal");
    expect(parsed.entries).toHaveLength(7);
    expect(parsed.unmatched).toBe(2);

    expect(parsed.entries.map((e) => [e.mediaId, e.status, e.progress])).toEqual([
      [101, "CURRENT", 4],
      [102, "REPEATING", 3],
      [103, "COMPLETED", 24],
      [104, "PAUSED", 2],
      [105, "PAUSED", 1],
      [106, "DROPPED", 5],
      [107, "PLANNING", 0],
    ]);
    expect(parsed.entries[0].startedAt).toEqual({ year: 2024, month: 2, day: null });
    expect(parsed.entries[0].completedAt).toBeNull();
    expect(parsed.entries[0].notes).toBe("Nice");
    expect(parsed.entries[1].repeat).toBe(2);
  });
});

describe("upload state machine (startUpload, uploadOne, cancelUpload, resetUpload, useUploadState)", () => {
  it("enforces single-flight locking, 700ms pacing, and replace skipping/updating", async () => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([101]));
    mockImportMediaListEntry.mockResolvedValue(undefined);

    const e1 = makeEntry({ mediaId: 101, score: 8.5, progress: 6, startedAt: null, completedAt: null });
    const e2 = makeEntry({ mediaId: 102, score: 9.2, progress: 12, repeat: 1, notes: "Peak" });
    const e3 = makeEntry({ mediaId: 103, score: 7.0, progress: 3 });

    const runPromise = startUpload({
      token: "tok",
      userId: 42,
      entries: [e1, e2, e3],
      replace: false,
    });

    // Single-flight lock rejects concurrent run immediately
    await expect(
      startUpload({ token: "tok", userId: 42, entries: [e2], replace: false }),
    ).rejects.toThrow("An import is already running.");

    // Let fetchAnimeListCollection + skip e1 + upload e2 run, then pause at PACE_MS
    await vi.advanceTimersByTimeAsync(0);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);
    expect(mockImportMediaListEntry).toHaveBeenCalledWith("tok", {
      mediaId: 102,
      status: "CURRENT",
      scoreRaw: 92,
      progress: 12,
      repeat: 1,
      notes: "Peak",
      startedAt: { year: 2024, month: 1, day: 5 },
      completedAt: { year: null, month: null, day: null },
    });

    // Before 700 ms, e3 should not be uploaded yet
    await vi.advanceTimersByTimeAsync(699);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);

    // At 700 ms, e3 uploads; advance another 700 ms to finish loop
    await vi.advanceTimersByTimeAsync(1);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(700);

    const finalState = await runPromise;
    expect(finalState).toEqual({
      status: "done",
      total: 3,
      done: 3,
      added: 2,
      updated: 0,
      skipped: 1,
      failed: [],
    });

    // Now test replace: true updates existing entry
    mockImportMediaListEntry.mockClear();
    const replacePromise = startUpload({
      token: "tok",
      userId: 42,
      entries: [e1],
      replace: true,
    });
    await vi.advanceTimersByTimeAsync(700);
    const replaceState = await replacePromise;
    expect(replaceState).toEqual({
      status: "done",
      total: 1,
      done: 1,
      added: 0,
      updated: 1,
      skipped: 0,
      failed: [],
    });
  });

  it("cancels cleanly between items when cancelUpload is called", async () => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([]));
    mockImportMediaListEntry.mockResolvedValue(undefined);

    const entries = [makeEntry({ mediaId: 1 }), makeEntry({ mediaId: 2 })];
    const runPromise = startUpload({ token: "tok", userId: 42, entries, replace: false });

    await vi.advanceTimersByTimeAsync(0);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);

    // resetUpload should be a no-op while running
    resetUpload();
    cancelUpload();

    await vi.advanceTimersByTimeAsync(700);
    const result = await runPromise;
    expect(result.status).toBe("cancelled");
    expect(result.done).toBe(1);
    expect(result.added).toBe(1);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])("aborts immediately on HTTP %i AniListError without uploading remaining rows", async (status) => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([]));
    mockImportMediaListEntry.mockRejectedValueOnce(new AniListError("Invalid token", status));

    const entries = [makeEntry({ mediaId: 1 }), makeEntry({ mediaId: 2 })];
    const result = await startUpload({ token: "bad", userId: 42, entries, replace: false });

    expect(result.status).toBe("error");
    expect(result.error).toBe("AniList stopped accepting this sign-in. Sign in again and retry.");
    expect(result.done).toBe(1);
    expect(result.failed).toEqual([{ title: "Sousou no Frieren", error: "Invalid token" }]);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);
  });

  it("records non-auth per-entry failures and continues remaining uploads", async () => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([]));
    mockImportMediaListEntry
      .mockRejectedValueOnce(new AniListError("Server error", 500))
      .mockResolvedValueOnce(undefined);

    const entries = [
      makeEntry({ mediaId: 1, media: makeMedia({ id: 1, title: { romaji: "First", english: null, native: null, userPreferred: "First" } }) }),
      makeEntry({ mediaId: 2, media: makeMedia({ id: 2, title: { romaji: "Second", english: null, native: null, userPreferred: "Second" } }) }),
    ];

    const promise = startUpload({ token: "tok", userId: 42, entries, replace: false });
    await vi.advanceTimersByTimeAsync(1400);
    const result = await promise;

    expect(result.status).toBe("done");
    expect(result.done).toBe(2);
    expect(result.added).toBe(1);
    expect(result.failed).toEqual([{ title: "First", error: "Server error" }]);
  });

  it("transitions to error if initial fetchAnimeListCollection fails", async () => {
    mockFetchAnimeListCollection.mockRejectedValueOnce(new Error("Network down"));
    const result = await startUpload({ token: "tok", userId: 42, entries: [makeEntry()], replace: false });
    expect(result.status).toBe("error");
    expect(result.error).toBe("Network down");
  });

  it("retries once after 60 seconds on HTTP 429 in uploadOne", async () => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([]));
    mockImportMediaListEntry
      .mockRejectedValueOnce(new AniListError("Rate limited", 429))
      .mockResolvedValueOnce(undefined);

    const promise = startUpload({ token: "tok", userId: 42, entries: [makeEntry({ mediaId: 55 })], replace: false });

    await vi.advanceTimersByTimeAsync(0);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);

    // Still waiting just before 60 seconds
    await vi.advanceTimersByTimeAsync(59_999);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(1);

    // At 60 seconds, retries and succeeds, then finishes 700ms pace
    await vi.advanceTimersByTimeAsync(1);
    expect(mockImportMediaListEntry).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(700);

    const result = await promise;
    expect(result.status).toBe("done");
    expect(result.added).toBe(1);
    expect(result.failed).toEqual([]);
  });

  it("notifies React subscribers via useUploadState and resets via resetUpload", async () => {
    vi.useFakeTimers();
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([]));
    mockImportMediaListEntry.mockResolvedValue(undefined);

    const { result } = renderHook(() => useUploadState());
    expect(`${result.current.status}:${result.current.done}/${result.current.total}`).toBe("idle:0/0");

    let runPromise!: Promise<unknown>;
    await act(async () => {
      runPromise = startUpload({ token: "tok", userId: 42, entries: [makeEntry({ mediaId: 1 })], replace: false });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(`${result.current.status}:${result.current.done}/${result.current.total}`).toBe("running:1/1");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
      await runPromise;
    });
    expect(`${result.current.status}:${result.current.done}/${result.current.total}`).toBe("done:1/1");

    act(() => {
      resetUpload();
    });
    expect(`${result.current.status}:${result.current.done}/${result.current.total}`).toBe("idle:0/0");
  });
});
