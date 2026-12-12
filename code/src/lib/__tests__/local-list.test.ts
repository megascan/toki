import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "@/lib/anilist/types";

const mockStore = {
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  save: vi.fn(),
};

const mockStoreLoad = vi.fn(async (..._args: unknown[]) => mockStore);
const mockFetchMediaSummaries = vi.fn<(...args: unknown[]) => Promise<Media[]>>();

vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: (...args: unknown[]) => mockStoreLoad(...args),
  },
}));

vi.mock("@/lib/anilist/api", () => ({
  fetchMediaSummaries: (...args: unknown[]) => mockFetchMediaSummaries(...args),
  mediaSummary: (m: Media) => m,
}));

import {
  applySave,
  blankEntry,
  clearLocalList,
  deleteLocalEntry,
  getLocalCollection,
  getLocalEntries,
  getLocalEntry,
  mergeLocalEntries,
  saveLocalEntry,
} from "@/lib/local-list";

function makeMedia(id: number, overrides: Partial<Media> = {}): Media {
  return {
    id,
    idMal: id + 1000,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 82,
    meanScore: 81,
    season: "SPRING",
    seasonYear: 2024,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id} EN`,
      native: null,
      userPreferred: `Show ${id}`,
    },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
    ...overrides,
  };
}

describe("local-list", () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    mockStore.get.mockReset();
    mockStore.set.mockReset();
    mockStore.delete.mockReset();
    mockStore.save.mockReset();
    mockStoreLoad.mockClear();
    mockFetchMediaSummaries.mockReset();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  describe("applySave", () => {
    const fixedNow = new Date(2026, 5, 15, 10, 30, 0); // 2026-06-15 local

    it("stamps startedAt when transitioning from PLANNING to CURRENT without overwriting existing dates", () => {
      const base = blankEntry(makeMedia(1));
      const watching = applySave(base, { status: "CURRENT", progress: 1 }, fixedNow);
      expect(watching.status).toBe("CURRENT");
      expect(watching.progress).toBe(1);
      expect(watching.startedAt).toEqual({ year: 2026, month: 6, day: 15 });
      expect(watching.completedAt).toBeNull();

      const later = new Date(2026, 6, 20);
      const completed = applySave(watching, { status: "COMPLETED", progress: 12 }, later);
      expect(completed.startedAt).toEqual({ year: 2026, month: 6, day: 15 });
      expect(completed.completedAt).toEqual({ year: 2026, month: 7, day: 20 });
    });

    it("stamps both startedAt and completedAt when jumping straight to COMPLETED", () => {
      const base = blankEntry(makeMedia(2));
      const completed = applySave(base, { status: "COMPLETED", progress: 12 }, fixedNow);
      expect(completed.startedAt).toEqual({ year: 2026, month: 6, day: 15 });
      expect(completed.completedAt).toEqual({ year: 2026, month: 6, day: 15 });
    });

    it("increments repeat count when completing a REPEATING entry", () => {
      const base = {
        ...blankEntry(makeMedia(3)),
        status: "REPEATING" as const,
        repeat: 2,
        startedAt: { year: 2025, month: 1, day: 1 },
        completedAt: { year: 2025, month: 2, day: 1 },
      };
      const done = applySave(base, { status: "COMPLETED" }, fixedNow);
      expect(done.repeat).toBe(3);
      expect(done.completedAt).toEqual({ year: 2025, month: 2, day: 1 });
    });

    it("clamps progress and score and normalizes empty notes to null", () => {
      const base = blankEntry(makeMedia(4));
      const saved = applySave(
        base,
        { progress: -5.8, score: 12.46, notes: "" },
        fixedNow,
      );
      expect(saved.progress).toBe(0);
      expect(saved.score).toBe(10);
      expect(saved.notes).toBeNull();

      const decimal = applySave(saved, { progress: 3.9, score: 7.86, notes: "great" }, fixedNow);
      expect(decimal.progress).toBe(3);
      expect(decimal.score).toBe(7.9);
      expect(decimal.notes).toBe("great");
    });
  });

  describe("localStorage fallback and locking", () => {
    it("persists, reads, groups, merges, deletes, and clears entries in localStorage outside Tauri", async () => {
      const m1 = makeMedia(10);
      const m2 = makeMedia(20);

      await saveLocalEntry(-1, { mediaId: 10, status: "CURRENT", progress: 2, score: 8.5 }, m1);
      await saveLocalEntry(-1, { mediaId: 20, status: "COMPLETED", progress: 12, score: 9 }, m2);

      const entries = await getLocalEntries(-1);
      expect(entries).toHaveLength(2);
      expect((await getLocalEntry(-1, 10))?.progress).toBe(2);

      const col = await getLocalCollection(-1, "Local User");
      expect(col.user.name).toBe("Local User");
      expect(col.lists.find((g) => g.name === "Watching")?.entries).toHaveLength(1);
      expect(col.lists.find((g) => g.name === "Completed")?.entries).toHaveLength(1);

      // Merge: replace=false skips existing, replace=true updates existing
      const incoming = [
        { ...blankEntry(m1), progress: 9, status: "CURRENT" as const },
        { ...blankEntry(makeMedia(30)), progress: 1, status: "PLANNING" as const },
      ];
      expect(await mergeLocalEntries(-1, incoming, { replace: false })).toEqual({
        added: 1,
        updated: 0,
        skipped: 1,
      });
      expect((await getLocalEntry(-1, 10))?.progress).toBe(2);

      expect(await mergeLocalEntries(-1, incoming, { replace: true })).toEqual({
        added: 0,
        updated: 2,
        skipped: 0,
      });
      expect((await getLocalEntry(-1, 10))?.progress).toBe(9);

      expect(await deleteLocalEntry(-1, 20)).toBe(true);
      expect(await deleteLocalEntry(-1, 999)).toBe(false);
      expect(await getLocalEntries(-1)).toHaveLength(2);

      await clearLocalList(-1);
      expect(await getLocalEntries(-1)).toEqual([]);
    });

    it("serializes concurrent per-profile writes via withLock and recovers after a rejected write", async () => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      let persisted: unknown = { version: 1, entries: [], refreshedAt: 0 };

      // Introduce async delay in store.get/set to expose any race condition if locking were missing
      mockStore.get.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 10));
        return structuredClone(persisted);
      });
      mockStore.set.mockImplementation(async (_k: string, val: unknown) => {
        await new Promise((r) => setTimeout(r, 10));
        persisted = structuredClone(val);
      });
      mockStore.save.mockResolvedValue(undefined);

      const m1 = makeMedia(101);
      await saveLocalEntry(-2, { mediaId: 101, status: "CURRENT", progress: 1, score: 5 }, m1);

      // Concurrent progress bump + score change + failing write + follow-up write
      const pProgress = saveLocalEntry(-2, { mediaId: 101, progress: 2 }, m1);
      const pFail = saveLocalEntry(-2, { id: 999999, progress: 1 }); // missing mediaId -> rejects
      const pScore = saveLocalEntry(-2, { mediaId: 101, score: 9.5 }, m1);

      await expect(pFail).rejects.toThrow("That entry isn't on this list anymore.");
      await Promise.all([pProgress, pScore]);

      const final = await getLocalEntry(-2, 101);
      expect(final?.progress).toBe(2);
      expect(final?.score).toBe(9.5);
      expect(mockStoreLoad).toHaveBeenCalledWith("toki-local.json");
      expect(mockStore.save).toHaveBeenCalled();
    });

    it("uses Tauri Store delete + save on clearLocalList when inTauri() is true", async () => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      mockStore.delete.mockResolvedValue(true);
      mockStore.save.mockResolvedValue(undefined);

      await clearLocalList(-3);
      expect(mockStore.delete).toHaveBeenCalledWith("list:-3");
      expect(mockStore.save).toHaveBeenCalledTimes(1);
    });
  });
});
