import { afterEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListEntry } from "@/lib/anilist/types";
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
import { getMockStore, setTauriMode } from "@/test/tauri-mocks";

function makeMedia(id: number, overrides: Partial<Media> = {}): Media {
  return {
    id,
    idMal: id + 10_000,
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
    siteUrl: `https://anilist.co/anime/${id}`,
    bannerImage: null,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id} EN`,
      native: `作品${id}`,
      userPreferred: `Show ${id}`,
    },
    synonyms: null,
    coverImage: {
      large: `https://example.com/${id}-lg.jpg`,
      medium: `https://example.com/${id}-md.jpg`,
      color: "#112233",
    },
    nextAiringEpisode: null,
    ...overrides,
  };
}

function mockGraphqlFetch(mediaList: Media[]) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(
      JSON.stringify({
        data: { Page: { media: mediaList } },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lib/local-list", () => {
  describe("applySave semantics", () => {
    it("stamps startedAt when transitioning to CURRENT and completedAt on COMPLETED", () => {
      const base = blankEntry(makeMedia(1));
      const d1 = new Date(2026, 2, 15, 10, 0, 0);
      const watching = applySave(base, { status: "CURRENT", progress: 1 }, d1);
      expect(watching.status).toBe("CURRENT");
      expect(watching.startedAt).toEqual({ year: 2026, month: 3, day: 15 });
      expect(watching.completedAt).toBeNull();

      const d2 = new Date(2026, 3, 2, 18, 0, 0);
      const completed = applySave(watching, { status: "COMPLETED", progress: 12, score: 8.76 }, d2);
      expect(completed.startedAt).toEqual({ year: 2026, month: 3, day: 15 });
      expect(completed.completedAt).toEqual({ year: 2026, month: 4, day: 2 });
      expect(completed.score).toBe(8.8);
    });

    it("stamps both startedAt and completedAt when jumping straight from PLANNING to COMPLETED", () => {
      const base = blankEntry(makeMedia(2));
      const day = new Date(2026, 5, 1);
      const completed = applySave(base, { status: "COMPLETED" }, day);
      expect(completed.startedAt).toEqual({ year: 2026, month: 6, day: 1 });
      expect(completed.completedAt).toEqual({ year: 2026, month: 6, day: 1 });
    });

    it("increments repeat count when finishing a rewatch (REPEATING -> COMPLETED)", () => {
      const base: MediaListEntry = {
        ...blankEntry(makeMedia(3)),
        status: "REPEATING",
        repeat: 2,
        startedAt: { year: 2025, month: 1, day: 1 },
        completedAt: { year: 2025, month: 2, day: 1 },
      };
      const next = applySave(base, { status: "COMPLETED" }, new Date(2026, 6, 4));
      expect(next.repeat).toBe(3);
      // Existing dates are preserved.
      expect(next.startedAt).toEqual({ year: 2025, month: 1, day: 1 });
      expect(next.completedAt).toEqual({ year: 2025, month: 2, day: 1 });
    });

    it("clamps scores to [0, 10], floors non-negative progress, and normalizes empty notes to null", () => {
      const base = blankEntry(makeMedia(4));
      const clampedHigh = applySave(base, { score: 15, progress: 3.9, notes: "great" });
      expect(clampedHigh.score).toBe(10);
      expect(clampedHigh.progress).toBe(3);
      expect(clampedHigh.notes).toBe("great");

      const clampedLow = applySave(clampedHigh, { score: -2, progress: -5, notes: "" });
      expect(clampedLow.score).toBe(0);
      expect(clampedLow.progress).toBe(0);
      expect(clampedLow.notes).toBeNull();
    });
  });

  describe("CRUD, anonymous lookup, and concurrency", () => {
    it("saves, updates, groups, deletes, and clears entries in browser localStorage", async () => {
      const profileId = -10;
      const m1 = makeMedia(101);
      const m2 = makeMedia(102);

      const saved1 = await saveLocalEntry(profileId, { mediaId: 101, status: "CURRENT", progress: 4, score: 8.5 }, m1);
      expect(saved1.id).toBe(101);
      expect(saved1.startedAt).not.toBeNull();

      await saveLocalEntry(profileId, { mediaId: 102, status: "PLANNING" }, m2);

      const fetched = await getLocalEntry(profileId, 101);
      expect(fetched?.progress).toBe(4);

      const collection = await getLocalCollection(profileId, "Local User");
      expect(collection.user.id).toBe(profileId);
      expect(collection.user.name).toBe("Local User");
      expect(collection.lists.find((l) => l.name === "Watching")?.entries).toHaveLength(1);
      expect(collection.lists.find((l) => l.name === "Planning")?.entries).toHaveLength(1);

      expect(await deleteLocalEntry(profileId, 101)).toBe(true);
      expect(await deleteLocalEntry(profileId, 999)).toBe(false);
      expect(await getLocalEntries(profileId)).toHaveLength(1);

      await clearLocalList(profileId);
      expect(await getLocalEntries(profileId)).toEqual([]);
    });

    it("looks up missing media anonymously without sending an Authorization header", async () => {
      const profileId = -11;
      const remoteMedia = makeMedia(201);
      const fetchMock = mockGraphqlFetch([remoteMedia]);

      const entry = await saveLocalEntry(profileId, { mediaId: 201, status: "CURRENT", progress: 1 });
      expect(entry.media.title.romaji).toBe("Show 201");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const [, init] = fetchMock.mock.calls[0];
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
    });

    it("throws clear errors when updating a missing entry without mediaId or when lookup fails", async () => {
      const profileId = -12;
      await expect(saveLocalEntry(profileId, { id: 999, progress: 2 })).rejects.toThrow(/isn't on this list/i);

      mockGraphqlFetch([]);
      await expect(saveLocalEntry(profileId, { mediaId: 999, status: "PLANNING" })).rejects.toThrow(
        /Couldn't look up that show/i,
      );
    });

    it("serializes concurrent writes for the same profile without losing updates", async () => {
      const profileId = -13;
      const media = makeMedia(301);
      await saveLocalEntry(profileId, { mediaId: 301, status: "CURRENT", progress: 1, score: 0 }, media);

      await Promise.all([
        saveLocalEntry(profileId, { mediaId: 301, progress: 5 }),
        saveLocalEntry(profileId, { mediaId: 301, score: 9.5 }),
        saveLocalEntry(profileId, { mediaId: 301, notes: "binged" }),
      ]);

      const finalEntry = await getLocalEntry(profileId, 301);
      expect(finalEntry?.progress).toBe(5);
      expect(finalEntry?.score).toBe(9.5);
      expect(finalEntry?.notes).toBe("binged");
    });

    it("persists to @tauri-apps/plugin-store when running in Tauri mode", async () => {
      setTauriMode(true);
      const profileId = -14;
      const media = makeMedia(401);

      await saveLocalEntry(profileId, { mediaId: 401, status: "PLANNING" }, media);
      const store = getMockStore("toki-local.json");
      expect(store.saveCount).toBe(1);
      expect(await getLocalEntries(profileId)).toHaveLength(1);
      expect(localStorage.getItem(`toki:local:list:${profileId}`)).toBeNull();

      await clearLocalList(profileId);
      expect(await getLocalEntries(profileId)).toEqual([]);
      expect(store.saveCount).toBe(2);
    });
  });

  describe("mergeLocalEntries and refreshLocalMedia", () => {
    it("respects replace: false (keep existing) vs replace: true (overwrite existing)", async () => {
      const profileId = -15;
      const m1 = makeMedia(501);
      const m2 = makeMedia(502);
      await saveLocalEntry(profileId, { mediaId: 501, status: "CURRENT", progress: 3, score: 7 }, m1);

      const incoming: MediaListEntry[] = [
        { ...blankEntry(m1), id: 99999, status: "COMPLETED", progress: 12, score: 9.5 },
        { ...blankEntry(m2), id: 88888, status: "PLANNING", progress: 0, score: 0 },
      ];

      const keepResult = await mergeLocalEntries(profileId, incoming, { replace: false });
      expect(keepResult).toEqual({ added: 1, updated: 0, skipped: 1 });
      expect((await getLocalEntry(profileId, 501))?.progress).toBe(3);
      expect((await getLocalEntry(profileId, 502))?.id).toBe(502);

      const replaceResult = await mergeLocalEntries(profileId, incoming, { replace: true });
      expect(replaceResult).toEqual({ added: 0, updated: 2, skipped: 0 });
      const updated = await getLocalEntry(profileId, 501);
      expect(updated?.id).toBe(501);
      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.score).toBe(9.5);
    });

    it("refreshes stale snapshots anonymously and skips when recently refreshed", async () => {
      const profileId = -16;
      const oldMedia = makeMedia(601, { episodes: 12 });
      const freshMedia = makeMedia(601, { episodes: 24 });

      await saveLocalEntry(profileId, { mediaId: 601, status: "CURRENT", progress: 6 }, oldMedia);
      const fetchMock = mockGraphqlFetch([freshMedia]);

      // First refresh runs because refreshedAt starts at 0.
      expect(await refreshLocalMedia(profileId)).toBe(true);
      expect((await getLocalEntry(profileId, 601))?.media.episodes).toBe(24);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = (fetchMock.mock.calls[0][1]?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();

      // Within 6h window, non-forced refresh is a no-op.
      expect(await refreshLocalMedia(profileId)).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Forced refresh runs immediately.
      expect(await refreshLocalMedia(profileId, { force: true })).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
