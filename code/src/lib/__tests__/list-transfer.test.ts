import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Media, MediaListEntry } from "@/lib/anilist/types";
import {
  BACKUP_FORMAT,
  buildBackup,
  buildMalXml,
  cancelUpload,
  exportFileName,
  parseImportFile,
  resetUpload,
  saveExportFile,
  startUpload,
  toPoint10,
  useUploadState,
} from "@/lib/list-transfer";
import { mockInvoke, mockTauriCommand, setTauriMode } from "@/test/tauri-mocks";

function makeMedia(id: number, idMal: number | null = id + 1_000, overrides: Partial<Media> = {}): Media {
  return {
    id,
    idMal,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Drama"],
    averageScore: 86,
    meanScore: 85,
    season: "FALL",
    seasonYear: 2023,
    siteUrl: `https://anilist.co/anime/${id}`,
    bannerImage: null,
    title: {
      romaji: `Anime ${id}`,
      english: `Anime ${id} English`,
      native: `アニメ${id}`,
      userPreferred: `Anime ${id}`,
    },
    synonyms: null,
    coverImage: {
      large: `https://example.com/${id}.jpg`,
      medium: `https://example.com/${id}-sm.jpg`,
      color: "#223344",
    },
    nextAiringEpisode: null,
    ...overrides,
  };
}

function makeEntry(media: Media, overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  return {
    id: media.id,
    mediaId: media.id,
    status: "COMPLETED",
    score: 8.5,
    progress: 12,
    progressVolumes: null,
    repeat: 0,
    notes: "Loved it",
    private: false,
    updatedAt: 1_700_000_000,
    startedAt: { year: 2024, month: 1, day: 5 },
    completedAt: { year: 2024, month: 2, day: 10 },
    media,
    ...overrides,
  };
}

function makeTextFile(content: string, name: string, type = "text/plain"): File {
  return new File([content], name, { type });
}

async function gzipString(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetUpload();
});

describe("lib/list-transfer", () => {
  describe("toPoint10 and exportFileName", () => {
    it("normalizes AniList score formats to POINT_10_DECIMAL", () => {
      expect(toPoint10(0, "POINT_100")).toBe(0);
      expect(toPoint10(87, "POINT_100")).toBe(8.7);
      expect(toPoint10(4, "POINT_5")).toBe(8);
      expect(toPoint10(1, "POINT_3")).toBe(3.5);
      expect(toPoint10(2, "POINT_3")).toBe(6);
      expect(toPoint10(3, "POINT_3")).toBe(8.5);
      expect(toPoint10(9.2, "POINT_10_DECIMAL")).toBe(9.2);
    });

    it("builds slugified export filenames for json and xml", () => {
      const jsonName = exportFileName("Alex's Profile!", "json");
      const xmlName = exportFileName("   ", "xml");
      expect(jsonName).toMatch(/^toki-alex-s-profile-backup-\d{4}-\d{2}-\d{2}\.json$/);
      expect(xmlName).toMatch(/^toki-list-myanimelist-\d{4}-\d{2}-\d{2}\.xml$/);
    });
  });

  describe("Toki JSON backup round trip", () => {
    it("round-trips entries, normalized scores, dates, notes, and prefs without network calls", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const m1 = makeMedia(10, 5010);
      const backup = buildBackup({
        name: "Sora",
        kind: "local",
        entries: [makeEntry(m1, { score: 85, notes: "Great pacing" })],
        scoreFormat: "POINT_100",
        prefs: { formats: ["TV", "MOVIE"], audio: "sub", titleLanguage: "english", pauseOnBlur: true },
      });

      expect(backup.format).toBe(BACKUP_FORMAT);
      expect(backup.entries[0].score).toBe(8.5);

      const parsed = await parseImportFile(makeTextFile(JSON.stringify(backup), "backup.json", "application/json"));
      expect(parsed.source).toBe("toki");
      expect(parsed.unmatched).toBe(0);
      expect(parsed.profileName).toBe("Sora");
      expect(parsed.prefs).toEqual({ formats: ["TV", "MOVIE"], audio: "sub", titleLanguage: "english", pauseOnBlur: true });
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0]).toMatchObject({
        mediaId: 10,
        status: "COMPLETED",
        score: 8.5,
        progress: 12,
        notes: "Great pacing",
        startedAt: { year: 2024, month: 1, day: 5 },
        completedAt: { year: 2024, month: 2, day: 10 },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("looks up missing media snapshots anonymously when importing a stripped backup", async () => {
      const remoteMedia = makeMedia(20, 5020);
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: { Page: { media: [remoteMedia] } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const strippedBackup = {
        format: BACKUP_FORMAT,
        version: 1,
        entries: [{ mediaId: 20, status: "CURRENT", score: 7.5, progress: 3 }],
      };

      const parsed = await parseImportFile(makeTextFile(JSON.stringify(strippedBackup), "stripped.json"));
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0].media.title.romaji).toBe("Anime 20");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = (fetchMock.mock.calls[0][1]?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
    });

    it("rejects damaged JSON, non-Toki JSON, future versions, unknown formats, and oversized files", async () => {
      await expect(parseImportFile(makeTextFile("{broken", "bad.json"))).rejects.toThrow(/not valid JSON/i);
      await expect(parseImportFile(makeTextFile(JSON.stringify({ hello: "world" }), "other.json"))).rejects.toThrow(
        /isn't a Toki backup/i,
      );
      await expect(
        parseImportFile(makeTextFile(JSON.stringify({ format: BACKUP_FORMAT, version: 2, entries: [] }), "v2.json")),
      ).rejects.toThrow(/newer Toki/i);
      await expect(parseImportFile(makeTextFile("plain text", "notes.txt"))).rejects.toThrow(/neither/i);

      const hugeFile = { size: 33 * 1024 * 1024 } as File;
      await expect(parseImportFile(hugeFile)).rejects.toThrow(/too big/i);
    });
  });

  describe("MyAnimeList XML and gzip round trip", () => {
    it("exports strict XML, escapes CDATA, skips entries without idMal, and round-trips via anonymous MAL lookup", async () => {
      const m1 = makeMedia(30, 3000, {
        title: { romaji: "Frieren ]]> Special", english: "Frieren", native: null, userPreferred: "Frieren" },
      });
      const m2 = makeMedia(31, 3001, { episodes: 24 });
      const noMal = makeMedia(32, null);

      const entries: MediaListEntry[] = [
        makeEntry(m1, { status: "CURRENT", progress: 5, score: 9.2, notes: "note ]]> end" }),
        makeEntry(m2, { status: "REPEATING", progress: 7, repeat: 2, score: 10 }),
        makeEntry(noMal, { status: "PLANNING", progress: 0, score: 0 }),
      ];

      const { xml, included, skipped } = buildMalXml(entries, "POINT_10_DECIMAL");
      expect(included).toBe(2);
      expect(skipped).toBe(1);

      // Strict XML validation via DOMParser.
      const parsedDoc = new DOMParser().parseFromString(xml, "application/xml");
      expect(parsedDoc.querySelector("parsererror")).toBeNull();
      expect(parsedDoc.getElementsByTagName("user_total_anime")[0]?.textContent).toBe("2");

      // Round-trip import mapping MAL ids -> AniList media anonymously.
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: { Page: { media: [m1, m2] } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const imported = await parseImportFile(makeTextFile(xml, "list.xml", "application/xml"));
      expect(imported.source).toBe("mal");
      expect(imported.unmatched).toBe(0);
      expect(imported.entries).toHaveLength(2);
      expect(imported.entries[0]).toMatchObject({
        mediaId: 30,
        status: "CURRENT",
        progress: 5,
        score: 9,
        notes: "note ]]> end",
      });
      expect(imported.entries[1]).toMatchObject({
        mediaId: 31,
        status: "REPEATING",
        progress: 7,
        repeat: 2,
        score: 10,
      });
      const headers = (fetchMock.mock.calls[0][1]?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
    });

    it("decompresses and imports gzipped .xml.gz MAL exports", async () => {
      const m1 = makeMedia(40, 4000);
      const { xml } = buildMalXml([makeEntry(m1, { status: "PAUSED", progress: 4, score: 7 })], "POINT_10_DECIMAL");
      const gzBytes = await gzipString(xml);
      const gzFile = new File([gzBytes], "animelist.xml.gz", { type: "application/gzip" });

      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(JSON.stringify({ data: { Page: { media: [m1] } } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );

      const imported = await parseImportFile(gzFile);
      expect(imported.source).toBe("mal");
      expect(imported.entries).toHaveLength(1);
      expect(imported.entries[0].mediaId).toBe(40);
      expect(imported.entries[0].status).toBe("PAUSED");
    });

    it("rejects damaged XML, empty MAL lists, and manga MAL exports", async () => {
      await expect(parseImportFile(makeTextFile("<myanimelist><anime></myanimelist>", "bad.xml"))).rejects.toThrow(
        /not valid XML/i,
      );
      await expect(parseImportFile(makeTextFile("<myanimelist><myinfo/></myanimelist>", "empty.xml"))).rejects.toThrow(
        /no anime in it/i,
      );
      await expect(
        parseImportFile(makeTextFile("<myanimelist><manga><manga_mangadb_id>1</manga_mangadb_id></manga></myanimelist>", "manga.xml")),
      ).rejects.toThrow(/manga list/i);
    });
  });

  describe("saveExportFile", () => {
    it("invokes Tauri export_save in desktop mode", async () => {
      setTauriMode(true);
      mockTauriCommand("export_save", (args) => `/home/user/Downloads/${String(args?.fileName)}`);

      const savedPath = await saveExportFile("toki-backup.json", "{}", "application/json");
      expect(savedPath).toBe("/home/user/Downloads/toki-backup.json");
      expect(mockInvoke).toHaveBeenCalledWith("export_save", {
        fileName: "toki-backup.json",
        contents: "{}",
      });
    });

    it("triggers a browser download and returns null outside Tauri", async () => {
      setTauriMode(false);
      const createObjectURL = vi.fn(() => "blob:toki-test");
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

      const result = await saveExportFile("toki-backup.json", "{}", "application/json");
      expect(result).toBeNull();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("startUpload and useUploadState (React 19 hook)", () => {
    it("tracks upload progress, skips existing entries when replace is false, and supports reset", async () => {
      vi.useFakeTimers();
      const existingMedia = makeMedia(50, 5000);
      const newMedia = makeMedia(51, 5001);

      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
        if (body.query.includes("MediaListCollection")) {
          return new Response(
            JSON.stringify({
              data: {
                MediaListCollection: {
                  user: { id: 7, name: "User", avatar: { large: null, medium: null } },
                  lists: [
                    {
                      name: "Completed",
                      isCustomList: false,
                      isSplitCompletedList: false,
                      entries: [makeEntry(existingMedia)],
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: { SaveMediaListEntry: { id: 1 } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const { result } = renderHook(() => useUploadState());
      expect(result.current.status).toBe("idle");

      let uploadPromise!: Promise<ReturnType<typeof useUploadState>>;
      act(() => {
        uploadPromise = startUpload({
          token: "test-token",
          userId: 7,
          entries: [makeEntry(existingMedia), makeEntry(newMedia)],
          replace: false,
        });
      });

      await act(async () => {
        await vi.runAllTimersAsync();
        await uploadPromise;
      });

      expect(result.current).toMatchObject({
        status: "done",
        total: 2,
        done: 2,
        added: 1,
        updated: 0,
        skipped: 1,
        failed: [],
      });

      act(() => {
        cancelUpload(); // no-op when already done
        resetUpload();
      });
      expect(result.current.status).toBe("idle");
    });
  });
});
