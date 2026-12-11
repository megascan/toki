// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaListCollection } from "../types";

const storeMockState = {
  data: new Map<string, unknown>(),
  loadCalls: 0,
  getCalls: 0,
  setCalls: 0,
  deleteCalls: 0,
  saveCalls: 0,
  failNextLoad: false,
  getDelayMs: 0,
};

function makeFakeStore() {
  return {
    get: vi.fn(async <T,>(key: string): Promise<T | undefined> => {
      storeMockState.getCalls += 1;
      if (storeMockState.getDelayMs > 0) {
        await new Promise((r) => setTimeout(r, storeMockState.getDelayMs));
      }
      return storeMockState.data.get(key) as T | undefined;
    }),
    set: vi.fn(async (key: string, value: unknown) => {
      storeMockState.setCalls += 1;
      storeMockState.data.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      storeMockState.deleteCalls += 1;
      return storeMockState.data.delete(key);
    }),
    keys: vi.fn(async () => Array.from(storeMockState.data.keys())),
    save: vi.fn(async () => {
      storeMockState.saveCalls += 1;
    }),
  };
}

vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: vi.fn(async () => {
      storeMockState.loadCalls += 1;
      if (storeMockState.failNextLoad) {
        storeMockState.failNextLoad = false;
        throw new Error("simulated store load failure");
      }
      return makeFakeStore();
    }),
  },
}));

function makeCollection(entryId: number, title: string): MediaListCollection {
  return {
    user: {
      id: 1,
      name: "TestUser",
      avatar: { large: null, medium: null },
    },
    lists: [
      {
        name: "Watching",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: [
          {
            id: entryId,
            mediaId: entryId * 10,
            status: "CURRENT",
            score: 8,
            progress: 3,
            progressVolumes: null,
            repeat: 0,
            notes: null,
            private: false,
            updatedAt: 1_700_000_000,
            startedAt: null,
            completedAt: null,
            media: {
              id: entryId * 10,
              idMal: null,
              type: "ANIME",
              format: "TV",
              status: "RELEASING",
              episodes: 12,
              chapters: null,
              duration: 24,
              genres: ["Action"],
              averageScore: 80,
              meanScore: 80,
              season: "FALL",
              seasonYear: 2025,
              title: {
                romaji: title,
                english: title,
                native: title,
                userPreferred: title,
              },
              coverImage: { large: null, medium: null, color: null },
              siteUrl: null,
            },
          },
        ],
      },
    ],
  };
}

function setTauriMode(enabled: boolean) {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

describe("list-cache memoization and deduplication", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    storeMockState.data.clear();
    storeMockState.loadCalls = 0;
    storeMockState.getCalls = 0;
    storeMockState.setCalls = 0;
    storeMockState.deleteCalls = 0;
    storeMockState.saveCalls = 0;
    storeMockState.failNextLoad = false;
    storeMockState.getDelayMs = 0;
    setTauriMode(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTauriMode(false);
  });

  it("deduplicates 15 concurrent getListCache calls in browser mode and caches in memory", async () => {
    const userId = 42;
    const snap = { userId, cachedAt: 1_700_000_123_000, collection: makeCollection(1, "Frieren") };
    localStorage.setItem(`toki:anilist:list:${userId}`, JSON.stringify(snap));

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const parseSpy = vi.spyOn(JSON, "parse");

    const mod = await import("../list-cache");
    const results = await Promise.all(Array.from({ length: 15 }, () => mod.getListCache(userId)));

    expect(results).toHaveLength(15);
    for (const r of results) {
      expect(r).toEqual(snap);
    }
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Subsequent reads hit memory only
    const second = await mod.getListCache(userId);
    expect(second).toEqual(snap);
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("memoizes Store.load and deduplicates 15 concurrent getListCache calls in Tauri mode", async () => {
    setTauriMode(true);
    const userId = 99;
    const snap = { userId, cachedAt: 1_700_000_456_000, collection: makeCollection(2, "Dandadan") };
    storeMockState.data.set(`list:${userId}`, snap);
    storeMockState.getDelayMs = 10;

    const mod = await import("../list-cache");
    const results = await Promise.all(Array.from({ length: 15 }, () => mod.getListCache(userId)));

    expect(results).toHaveLength(15);
    for (const r of results) {
      expect(r).toEqual(snap);
    }
    expect(storeMockState.loadCalls).toBe(1);
    expect(storeMockState.getCalls).toBe(1);

    // Subsequent reads hit memory only
    const again = await mod.getListCache(userId);
    expect(again).toEqual(snap);
    expect(storeMockState.loadCalls).toBe(1);
    expect(storeMockState.getCalls).toBe(1);
  });

  it("clears the memoized Store.load promise when Store.load rejects so later calls recover", async () => {
    setTauriMode(true);
    const userId = 7;
    const snap = { userId, cachedAt: 1_700_000_777_000, collection: makeCollection(3, "Mob Psycho") };
    storeMockState.data.set(`list:${userId}`, snap);
    storeMockState.failNextLoad = true;

    const mod = await import("../list-cache");

    const first = await mod.getListCache(userId);
    expect(first).toBeNull();
    expect(storeMockState.loadCalls).toBe(1);

    const recovered = await mod.getListCache(userId);
    expect(recovered).toEqual(snap);
    expect(storeMockState.loadCalls).toBe(2);
    expect(storeMockState.getCalls).toBe(1);

    // Store.load stays memoized after recovery
    await mod.setListCache(userId, makeCollection(4, "Updated"));
    expect(storeMockState.loadCalls).toBe(2);
  });

  it("keeps in-memory snapshots synchronized across setListCache, clearListCache, and clearAllListCache", async () => {
    const userA = 10;
    const userB = 20;
    const mod = await import("../list-cache");

    const colA1 = makeCollection(1, "Alpha 1");
    const colA2 = makeCollection(2, "Alpha 2");
    const colB1 = makeCollection(3, "Beta 1");

    await mod.setListCache(userA, colA1);
    await mod.setListCache(userB, colB1);

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

    expect((await mod.getListCache(userA))?.collection).toEqual(colA1);
    expect((await mod.getListCache(userB))?.collection).toEqual(colB1);
    // Served from memory without touching localStorage
    expect(getItemSpy).not.toHaveBeenCalled();

    // Update userA
    await mod.setListCache(userA, colA2);
    expect((await mod.getListCache(userA))?.collection).toEqual(colA2);
    expect(getItemSpy).not.toHaveBeenCalled();

    // Clear userA only
    await mod.clearListCache(userA);
    expect(localStorage.getItem(`toki:anilist:list:${userA}`)).toBeNull();
    expect(await mod.getListCache(userA)).toBeNull();
    expect((await mod.getListCache(userB))?.collection).toEqual(colB1);

    // Clear all
    await mod.clearAllListCache();
    expect(localStorage.getItem(`toki:anilist:list:${userB}`)).toBeNull();
    expect(await mod.getListCache(userB)).toBeNull();
  });

  it("prevents a slow in-flight read from clobbering a concurrent setListCache or clearListCache", async () => {
    setTauriMode(true);
    const userId = 55;
    const oldSnap = { userId, cachedAt: 1000, collection: makeCollection(1, "Old") };
    const newCol = makeCollection(2, "New");
    storeMockState.data.set(`list:${userId}`, oldSnap);
    storeMockState.getDelayMs = 30;

    const mod = await import("../list-cache");

    const inFlight = mod.getListCache(userId);
    await mod.setListCache(userId, newCol);
    await inFlight;

    const afterSet = await mod.getListCache(userId);
    expect(afterSet?.collection).toEqual(newCol);

    // Now test clearListCache during an in-flight read
    await mod.clearListCache(userId);
    storeMockState.data.set(`list:${userId}`, oldSnap);
    const inFlight2 = mod.getListCache(userId);
    await mod.clearListCache(userId);
    await inFlight2;

    expect(await mod.getListCache(userId)).toBeNull();
  });
});
