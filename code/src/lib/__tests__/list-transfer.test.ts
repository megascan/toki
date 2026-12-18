import { describe, expect, it, vi } from "vitest";
import {
  buildBackup,
  buildMalXml,
  cancelUpload,
  exportFileName,
  parseImportFile,
  startUpload,
  toPoint10,
} from "@/lib/list-transfer";
import { jsonResponse, makeCollection, makeEntry, makeMedia, setFetchMock } from "@/test/harness";

function makeTextFile(content: string, name: string): File {
  const file = new File([content], name, { type: "text/plain" });
  // Ensure arrayBuffer/text work consistently in jsdom
  if (typeof file.text !== "function") {
    Object.defineProperty(file, "text", { value: async () => content });
  }
  return file;
}

describe("list-transfer", () => {
  it("converts AniList score formats to 0–10 scale and formats export filenames", () => {
    expect(toPoint10(0, "POINT_100")).toBe(0);
    expect(toPoint10(85, "POINT_100")).toBe(8.5);
    expect(toPoint10(4, "POINT_5")).toBe(8);
    expect(toPoint10(3, "POINT_3")).toBe(8.5);
    expect(toPoint10(7.5, "POINT_10_DECIMAL")).toBe(7.5);

    expect(exportFileName("Mina's List!", "json")).toMatch(/^toki-mina-s-list-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(exportFileName("Mina", "xml")).toMatch(/^toki-mina-myanimelist-\d{4}-\d{2}-\d{2}\.xml$/);
  });

  it("builds and round-trips Toki JSON backups", async () => {
    const entry = makeEntry({ id: 10, mediaId: 101, score: 85, progress: 6, notes: "Great!" });
    const backup = buildBackup({
      name: "Mina",
      kind: "local",
      entries: [entry],
      scoreFormat: "POINT_100",
    });

    expect(backup.format).toBe("toki-list");
    expect(backup.entries[0].score).toBe(8.5);

    const parsed = await parseImportFile(makeTextFile(JSON.stringify(backup), "backup.json"));
    expect(parsed.source).toBe("toki");
    expect(parsed.unmatched).toBe(0);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({ mediaId: 101, score: 8.5, progress: 6, notes: "Great!" });
  });

  it("builds MAL XML (skipping shows without idMal, escaping CDATA) and parses MAL XML imports", async () => {
    const withMal = makeEntry({
      id: 1,
      mediaId: 101,
      status: "REPEATING",
      progress: 4,
      repeat: 1,
      score: 9,
      notes: "Note with ]]> end",
      media: makeMedia({ id: 101, idMal: 5001, episodes: 12 }),
    });
    const noMal = makeEntry({
      id: 2,
      mediaId: 102,
      media: makeMedia({ id: 102, idMal: null }),
    });

    const { xml, included, skipped } = buildMalXml([withMal, noMal], "POINT_10_DECIMAL");
    expect(included).toBe(1);
    expect(skipped).toBe(1);
    expect(xml).toContain("<series_animedb_id>5001</series_animedb_id>");
    expect(xml).toContain("<my_rewatching>1</my_rewatching>");
    expect(xml).toContain("]]]]><![CDATA[>");

    setFetchMock(() =>
      jsonResponse({
        data: { Page: { media: [makeMedia({ id: 101, idMal: 5001 })] } },
      }),
    );

    const parsed = await parseImportFile(makeTextFile(xml, "mal.xml"));
    expect(parsed.source).toBe("mal");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({ mediaId: 101, status: "REPEATING", progress: 4, score: 9 });

    // Rejects manga lists and invalid JSON
    await expect(
      parseImportFile(makeTextFile("<myanimelist><manga></manga></myanimelist>", "manga.xml")),
    ).rejects.toThrow("manga list");
    await expect(parseImportFile(makeTextFile("{broken", "bad.json"))).rejects.toThrow("not valid JSON");
  });

  it("startUpload skips existing entries when replace=false, stops on 401, and supports cancellation", async () => {
    vi.useFakeTimers();

    const existingEntry = makeEntry({ id: 1, mediaId: 101 });
    const newEntry = makeEntry({ id: 2, mediaId: 102 });

    const fetchMock = setFetchMock(() => jsonResponse({ data: { SaveMediaListEntry: { id: 2, mediaId: 102 } } }))
      .mockResolvedValueOnce(jsonResponse({ data: { MediaListCollection: makeCollection([existingEntry]) } }))
      .mockResolvedValueOnce(jsonResponse({ data: { SaveMediaListEntry: { id: 2, mediaId: 102 } } }));

    const uploadPromise = startUpload({
      token: "tok",
      userId: 42,
      entries: [existingEntry, newEntry],
      replace: false,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await uploadPromise;
    expect(result).toMatchObject({ status: "done", total: 2, done: 2, added: 1, updated: 0, skipped: 1, failed: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Revoked token (401) stops upload immediately
    setFetchMock(() => jsonResponse({ errors: [{ message: "Unauthorized" }] }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ data: { MediaListCollection: makeCollection([]) } }));

    const failedUpload = await startUpload({
      token: "revoked",
      userId: 42,
      entries: [existingEntry, newEntry],
      replace: true,
    });
    expect(failedUpload.status).toBe("error");
    expect(failedUpload.error).toContain("stopped accepting");
    expect(failedUpload.done).toBe(1);

    // Cancellation stops before remaining entries
    setFetchMock(() => jsonResponse({ data: { SaveMediaListEntry: { id: 1, mediaId: 101 } } }))
      .mockResolvedValueOnce(jsonResponse({ data: { MediaListCollection: makeCollection([]) } }));

    const cancelPromise = startUpload({
      token: "tok",
      userId: 42,
      entries: [existingEntry, newEntry],
      replace: true,
    });
    await vi.advanceTimersByTimeAsync(100);
    cancelUpload();
    await vi.advanceTimersByTimeAsync(1_000);
    const cancelled = await cancelPromise;
    expect(cancelled.status).toBe("cancelled");
  });
});
