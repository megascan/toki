import { describe, expect, it, vi } from "vitest";
import {
  applySave,
  blankEntry,
  clearLocalList,
  deleteLocalEntry,
  getLocalCollection,
  getLocalEntries,
  getLocalEntry,
  mergeLocalEntries,
  refreshLocalMedia,
  saveLocalEntry,
} from "@/lib/local-list";
import {
  enableTauri,
  getMockStoreMap,
  jsonResponse,
  makeEntry,
  makeMedia,
  setFetchMock,
} from "@/test/harness";

describe("local-list", () => {
  it("recovers safely from corrupted localStorage JSON by returning an empty list", async () => {
    localStorage.setItem("toki:local:list:-1", "{broken json!!!");
    await expect(getLocalEntries(-1)).resolves.toEqual([]);
    await expect(getLocalEntry(-1, 101)).resolves.toBeNull();
    const col = await getLocalCollection(-1, "Local");
    expect(col.lists.every((g) => g.entries.length === 0)).toBe(true);
  });

  it("applySave sets startedAt/completedAt on status transitions, increments repeat, and clamps score/progress", () => {
    const media = makeMedia({ id: 10 });
    const base = blankEntry(media);
    const d1 = new Date(2026, 2, 15, 12, 0, 0);

    // PLANNING -> CURRENT stamps startedAt
    const watching = applySave(base, { status: "CURRENT", progress: 2.9, score: 12 }, d1);
    expect(watching.status).toBe("CURRENT");
    expect(watching.progress).toBe(2);
    expect(watching.score).toBe(10);
    expect(watching.startedAt).toEqual({ year: 2026, month: 3, day: 15 });
    expect(watching.completedAt).toBeNull();

    // CURRENT -> COMPLETED stamps completedAt without overwriting startedAt
    const d2 = new Date(2026, 3, 20, 12, 0, 0);
    const completed = applySave(watching, { status: "COMPLETED", progress: -3, score: -1 }, d2);
    expect(completed.progress).toBe(0);
    expect(completed.score).toBe(0);
    expect(completed.startedAt).toEqual({ year: 2026, month: 3, day: 15 });
    expect(completed.completedAt).toEqual({ year: 2026, month: 4, day: 20 });

    // REPEATING -> COMPLETED increments repeat
    const rewatching = { ...completed, status: "REPEATING" as const, repeat: 1 };
    const finishedRewatch = applySave(rewatching, { status: "COMPLETED" }, d2);
    expect(finishedRewatch.repeat).toBe(2);
  });

  it("serializes concurrent writes via withLock without losing updates", async () => {
    const m1 = makeMedia({ id: 1 });
    const m2 = makeMedia({ id: 2 });
    const m3 = makeMedia({ id: 3 });

    await Promise.all([
      saveLocalEntry(-2, { mediaId: 1, status: "CURRENT", progress: 1 }, m1),
      saveLocalEntry(-2, { mediaId: 2, status: "PLANNING", progress: 0 }, m2),
      saveLocalEntry(-2, { mediaId: 1, progress: 5, score: 8.5 }, m1),
      saveLocalEntry(-2, { mediaId: 3, status: "COMPLETED", progress: 12 }, m3),
    ]);

    const entries = await getLocalEntries(-2);
    expect(entries).toHaveLength(3);
    expect(entries.find((e) => e.mediaId === 1)).toMatchObject({ progress: 5, score: 8.5 });
    expect(entries.find((e) => e.mediaId === 2)?.status).toBe("PLANNING");
    expect(entries.find((e) => e.mediaId === 3)?.status).toBe("COMPLETED");

    await expect(deleteLocalEntry(-2, 2)).resolves.toBe(true);
    await expect(deleteLocalEntry(-2, 999)).resolves.toBe(false);
    expect((await getLocalEntries(-2)).map((e) => e.mediaId).sort()).toEqual([1, 3]);
  });

  it("mergeLocalEntries deduplicates by mediaId, normalizes entry ids, and respects replace flag", async () => {
    const existing = makeEntry({ id: 9001, mediaId: 101, progress: 4, score: 7 });
    await saveLocalEntry(-3, { mediaId: 101, status: "CURRENT", progress: 4, score: 7 }, existing.media);

    const incoming = [
      makeEntry({ id: 5555, mediaId: 101, progress: 10, score: 9 }),
      makeEntry({ id: 6666, mediaId: 202, progress: 1, status: "PLANNING" }),
    ];

    const resKeep = await mergeLocalEntries(-3, incoming, { replace: false });
    expect(resKeep).toEqual({ added: 1, updated: 0, skipped: 1 });
    expect((await getLocalEntry(-3, 101))?.progress).toBe(4);
    expect((await getLocalEntry(-3, 202))?.id).toBe(202);

    const resReplace = await mergeLocalEntries(-3, incoming, { replace: true });
    expect(resReplace).toEqual({ added: 0, updated: 2, skipped: 0 });
    expect((await getLocalEntry(-3, 101))?.progress).toBe(10);
    expect((await getLocalEntry(-3, 101))?.id).toBe(101);
  });

  it("refreshLocalMedia coalesces concurrent refreshes and respects cooldown unless forced", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T00:00:00Z"));

    const m1 = makeMedia({ id: 301, episodes: 12 });
    await saveLocalEntry(-4, { mediaId: 301, status: "CURRENT", progress: 1 }, m1);

    let resolveFetch!: (res: Response) => void;
    const fetchMock = setFetchMock(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const p1 = refreshLocalMedia(-4);
    const p2 = refreshLocalMedia(-4);
    expect(p1).toBe(p2);

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveFetch(jsonResponse({ data: { Page: { media: [makeMedia({ id: 301, episodes: 24 })] } } }));

    await expect(p1).resolves.toBe(true);
    expect((await getLocalEntry(-4, 301))?.media.episodes).toBe(24);

    // Within 6h cooldown -> returns false without fetching
    await expect(refreshLocalMedia(-4)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Force bypasses cooldown
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: { Page: { media: [makeMedia({ id: 301, episodes: 26 })] } } }),
    );
    await expect(refreshLocalMedia(-4, { force: true })).resolves.toBe(true);
    expect((await getLocalEntry(-4, 301))?.media.episodes).toBe(26);
  });

  it("uses Tauri plugin-store for persistence and clearing when in Tauri", async () => {
    enableTauri();
    const media = makeMedia({ id: 404 });
    await saveLocalEntry(-5, { mediaId: 404, status: "PLANNING" }, media);
    expect(getMockStoreMap("toki-local.json").has("list:-5")).toBe(true);
    expect((await getLocalEntries(-5)).map((e) => e.mediaId)).toEqual([404]);

    await clearLocalList(-5);
    expect(getMockStoreMap("toki-local.json").has("list:-5")).toBe(false);
  });
});
