import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Store } from "@tauri-apps/plugin-store";
import { fetchEntryForMedia } from "@/lib/anilist/api";
import { AniListError } from "@/lib/anilist/client";
import { patchCollectionEntry, type AnimeListsData } from "@/lib/anilist/hooks";
import { parseSnapshot } from "@/lib/anilist/list-cache";
import type { Media, MediaListEntry, MediaListGroup, MediaListStatus } from "@/lib/anilist/types";
import {
  clearLocalList,
  getLocalEntries,
  refreshLocalMedia,
  saveLocalEntry,
} from "@/lib/local-list";
import { getProfiles, upsertProfile } from "@/lib/profiles";
import { queryCacheBytes, shouldPersistQuery } from "@/lib/query-cache";

// ─── Minimal localStorage polyfill for Node ─────────────────────────────────

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

const memStorage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  value: memStorage,
  configurable: true,
  writable: true,
});

function makeMedia(id: number, overrides: Partial<Media> = {}): Media {
  return {
    id,
    idMal: id * 10,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 80,
    meanScore: 80,
    season: "SPRING",
    seasonYear: 2024,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id}`,
      native: `Show ${id}`,
      userPreferred: `Show ${id}`,
    },
    synonyms: [],
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
    ...overrides,
  };
}

function makeEntry(id: number, mediaId: number, status: MediaListStatus, mediaOverrides?: Partial<Media>): MediaListEntry {
  return {
    id,
    mediaId,
    status,
    score: 8,
    progress: 3,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1000,
    startedAt: null,
    completedAt: null,
    media: makeMedia(mediaId, mediaOverrides),
  };
}

function makeListsData(lists: MediaListGroup[]): AnimeListsData {
  return {
    collection: {
      user: { id: 42, name: "Tester", avatar: { large: null, medium: null } },
      lists,
    },
    fromCache: false,
    cachedAt: null,
  };
}

function countOccurrences(data: AnimeListsData, entryId: number, includeCustom = false): number {
  let count = 0;
  for (const g of data.collection.lists) {
    if (!includeCustom && g.isCustomList) continue;
    for (const e of g.entries) {
      if (e.id === entryId) count++;
    }
  }
  return count;
}

describe("patchCollectionEntry", () => {
  const ALL_STATUSES: MediaListStatus[] = [
    "CURRENT",
    "REPEATING",
    "PLANNING",
    "COMPLETED",
    "PAUSED",
    "DROPPED",
  ];

  const EXPECTED_CANONICAL: Record<MediaListStatus, string> = {
    CURRENT: "Watching",
    REPEATING: "Rewatching",
    PLANNING: "Planning",
    COMPLETED: "Completed",
    PAUSED: "Paused",
    DROPPED: "Dropped",
  };

  it("moves an entry across all six MediaListStatus values and creates missing groups", () => {
    const entry = makeEntry(101, 1001, "PLANNING");
    let data: AnimeListsData | undefined = makeListsData([
      { name: "Planning", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
    ]);

    for (const nextStatus of ALL_STATUSES) {
      data = patchCollectionEntry(data, entry.id, entry.mediaId, { status: nextStatus });
      assert.ok(data);
      // Exactly one copy across all non-custom groups
      assert.equal(countOccurrences(data, entry.id), 1, `expected 1 occurrence after moving to ${nextStatus}`);
      const targetGroup = data.collection.lists.find(
        (g) => !g.isCustomList && g.name === EXPECTED_CANONICAL[nextStatus],
      );
      assert.ok(targetGroup, `expected canonical group ${EXPECTED_CANONICAL[nextStatus]} to exist`);
      assert.equal(targetGroup.entries.length, 1);
      assert.equal(targetGroup.entries[0].status, nextStatus);
    }
  });

  it("does not match Rewatching when moving an entry to CURRENT", () => {
    const entry = makeEntry(102, 1002, "REPEATING");
    const data = makeListsData([
      { name: "Rewatching", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
    ]);

    const patched = patchCollectionEntry(data, entry.id, entry.mediaId, { status: "CURRENT" });
    assert.ok(patched);
    assert.equal(countOccurrences(patched, entry.id), 1);
    const rewatching = patched.collection.lists.find((g) => g.name === "Rewatching");
    const watching = patched.collection.lists.find((g) => g.name === "Watching");
    assert.equal(rewatching?.entries.length, 0);
    assert.equal(watching?.entries.length, 1);
    assert.equal(watching?.entries[0].status, "CURRENT");
  });

  it("does not duplicate entries across split completed lists", () => {
    const movieEntry = makeEntry(103, 1003, "CURRENT", { format: "MOVIE" });
    const data = makeListsData([
      { name: "Watching", isCustomList: false, isSplitCompletedList: false, entries: [movieEntry] },
      { name: "Completed TV", isCustomList: false, isSplitCompletedList: true, entries: [] },
      { name: "Completed Movie", isCustomList: false, isSplitCompletedList: true, entries: [] },
    ]);

    const serverEntry: MediaListEntry = { ...movieEntry, status: "COMPLETED", progress: 1 };
    const patched = patchCollectionEntry(data, movieEntry.id, movieEntry.mediaId, {}, serverEntry);
    assert.ok(patched);
    assert.equal(countOccurrences(patched, movieEntry.id), 1);
    assert.equal(patched.collection.lists[0].entries.length, 0);
    assert.equal(patched.collection.lists[1].entries.length, 0);
    assert.equal(patched.collection.lists[2].entries.length, 1);
    assert.equal(patched.collection.lists[2].entries[0].id, movieEntry.id);
  });

  it("keeps custom AniList lists intact while moving between non-custom status groups", () => {
    const entry = makeEntry(104, 1004, "CURRENT");
    const data = makeListsData([
      { name: "Watching", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
      { name: "Favorites", isCustomList: true, isSplitCompletedList: false, entries: [entry] },
    ]);

    const patched = patchCollectionEntry(data, entry.id, entry.mediaId, { status: "COMPLETED", score: 10 });
    assert.ok(patched);
    assert.equal(countOccurrences(patched, entry.id, false), 1);
    const custom = patched.collection.lists.find((g) => g.isCustomList);
    assert.equal(custom?.entries.length, 1);
    assert.equal(custom?.entries[0].status, "COMPLETED");
    assert.equal(custom?.entries[0].score, 10);
  });

  it("inserts a brand-new serverEntry into the canonical group without duplication", () => {
    const serverEntry = makeEntry(105, 1005, "REPEATING");
    const data = makeListsData([
      { name: "Watching", isCustomList: false, isSplitCompletedList: false, entries: [] },
    ]);

    const patched = patchCollectionEntry(data, undefined, serverEntry.mediaId, {}, serverEntry);
    assert.ok(patched);
    assert.equal(countOccurrences(patched, serverEntry.id), 1);
    const rewatching = patched.collection.lists.find((g) => g.name === "Rewatching");
    assert.equal(rewatching?.entries.length, 1);
  });
});

describe("parseSnapshot", () => {
  it("accepts valid snapshots", () => {
    const snap = parseSnapshot({
      userId: 7,
      cachedAt: 12345,
      collection: {
        user: { id: 7, name: "A", avatar: { large: null, medium: null } },
        lists: [{ name: "Watching", isCustomList: false, isSplitCompletedList: false, entries: [] }],
      },
    });
    assert.ok(snap);
    assert.equal(snap.userId, 7);
    assert.equal(snap.cachedAt, 12345);
  });

  it("rejects snapshots where collection.lists is not an array", () => {
    assert.equal(parseSnapshot({ userId: 7, cachedAt: 1, collection: {} }), null);
    assert.equal(parseSnapshot({ userId: 7, cachedAt: 1, collection: { lists: "bad" } }), null);
    assert.equal(parseSnapshot({ userId: 7, cachedAt: 1, collection: { lists: null } }), null);
  });

  it("rejects snapshots where any group is invalid or entries is not an array", () => {
    assert.equal(parseSnapshot({ userId: 7, cachedAt: 1, collection: { lists: [null] } }), null);
    assert.equal(parseSnapshot({ userId: 7, cachedAt: 1, collection: { lists: [{ name: "Watching" }] } }), null);
    assert.equal(
      parseSnapshot({ userId: 7, cachedAt: 1, collection: { lists: [{ name: "Watching", entries: {} }] } }),
      null,
    );
  });
});

describe("fetchEntryForMedia", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns null on AniList 404", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ errors: [{ message: "Not Found.", status: 404 }] }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const entry = await fetchEntryForMedia("tok", 1, 2);
    assert.equal(entry, null);
  });

  for (const status of [401, 500]) {
    it(`propagates AniListError with status ${status}`, async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ errors: [{ message: `Err ${status}`, status }] }), {
          status,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      await assert.rejects(
        () => fetchEntryForMedia("tok", 1, 2),
        (err: unknown) => err instanceof AniListError && err.status === status,
      );
    });
  }

  it("propagates AniListError 429 after retry", async () => {
    globalThis.fetch = (async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "1" },
      })) as typeof fetch;

    await assert.rejects(
      () => fetchEntryForMedia("tok", 1, 2),
      (err: unknown) => err instanceof AniListError && err.status === 429,
    );
  });

  it("propagates network errors", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;

    await assert.rejects(
      () => fetchEntryForMedia("tok", 1, 2),
      (err: unknown) => err instanceof TypeError && err.message === "Failed to fetch",
    );
  });
});

describe("local-list hardening", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    memStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns an empty list on invalid JSON in localStorage", async () => {
    memStorage.setItem("toki:local:list:-10", "{not-valid-json");
    const entries = await getLocalEntries(-10);
    assert.deepEqual(entries, []);
  });

  it("serializes clearLocalList behind in-flight writes", async () => {
    let resolveFetch!: (res: Response) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      markFetchStarted = r;
    });
    globalThis.fetch = (() => {
      markFetchStarted();
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const writePromise = saveLocalEntry(-11, { mediaId: 500, status: "CURRENT", progress: 1 });
    await fetchStarted;
    const clearPromise = clearLocalList(-11);

    resolveFetch(
      new Response(JSON.stringify({ data: { Page: { media: [makeMedia(500)] } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await writePromise;
    await clearPromise;

    const after = await getLocalEntries(-11);
    assert.deepEqual(after, []);
  });

  it("does not advance refreshedAt on partial refreshLocalMedia fetches, and advances on full fetches", async () => {
    await saveLocalEntry(-12, { mediaId: 601, status: "CURRENT" }, makeMedia(601));
    await saveLocalEntry(-12, { mediaId: 602, status: "PLANNING" }, makeMedia(602));

    // Partial response: only 601 returned, 602 missing
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ data: { Page: { media: [makeMedia(601, { episodes: 24 })] } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const changedPartial = await refreshLocalMedia(-12, { force: true });
    assert.equal(changedPartial, true);
    const afterPartial = JSON.parse(memStorage.getItem("toki:local:list:-12")!) as {
      refreshedAt: number;
      entries: MediaListEntry[];
    };
    assert.equal(afterPartial.refreshedAt, 0, "refreshedAt must stay 0 on partial fetch");
    assert.equal(afterPartial.entries.find((e) => e.mediaId === 601)?.media.episodes, 24);

    // Full response: both 601 and 602 returned
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: { Page: { media: [makeMedia(601, { episodes: 24 }), makeMedia(602, { episodes: 13 })] } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const changedFull = await refreshLocalMedia(-12, { force: true });
    assert.equal(changedFull, true);
    const afterFull = JSON.parse(memStorage.getItem("toki:local:list:-12")!) as { refreshedAt: number };
    assert.ok(afterFull.refreshedAt > 0, "refreshedAt must advance when all summaries return");
  });
});

describe("query-cache hardening", () => {
  const originalWindow = globalThis.window;
  const originalLoad = Store.load;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
    Store.load = originalLoad;
  });

  it("retries Store.load after an initial rejection", async () => {
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
    let attempts = 0;
    Store.load = (async () => {
      attempts++;
      if (attempts === 1) throw new Error("transient load failure");
      return {
        get: async () => "cached-payload",
        set: async () => undefined,
        delete: async () => true,
        save: async () => undefined,
      } as unknown as Store;
    }) as typeof Store.load;

    await assert.rejects(() => queryCacheBytes(), /transient load failure/);
    const bytes = await queryCacheBytes();
    assert.equal(attempts, 2);
    assert.equal(bytes, "cached-payload".length);
  });

  it("excludes onList-filtered browse queries from shared persistence while keeping public browse queries", () => {
    const mkQuery = (queryKey: unknown[]) =>
      ({ queryKey, state: { status: "success" } }) as unknown as Parameters<typeof shouldPersistQuery>[0];

    assert.equal(shouldPersistQuery(mkQuery(["anilist", "browse", { q: "frieren" }])), true);
    assert.equal(shouldPersistQuery(mkQuery(["anilist", "browse", { onList: "only" }, 42])), false);
    assert.equal(shouldPersistQuery(mkQuery(["anilist", "browse", { onList: "hide" }, 42])), false);
    assert.equal(shouldPersistQuery(mkQuery(["anilist", "browse", { onList: "only" }])), false);
  });
});

describe("profiles scoreFormat persistence", () => {
  it("persists and preserves scoreFormat across upserts", () => {
    upsertProfile({ id: 9001, name: "Alice", avatar: null, scoreFormat: "POINT_10_DECIMAL" });
    const first = getProfiles().find((p) => p.id === 9001);
    assert.equal(first?.scoreFormat, "POINT_10_DECIMAL");

    // Upsert without scoreFormat (e.g. remote pairing) preserves existing scoreFormat
    upsertProfile({ id: 9001, name: "Alice Renamed", avatar: "https://example.com/a.png" });
    const second = getProfiles().find((p) => p.id === 9001);
    assert.equal(second?.name, "Alice Renamed");
    assert.equal(second?.scoreFormat, "POINT_10_DECIMAL");

    // Explicit update changes scoreFormat
    upsertProfile({ id: 9001, name: "Alice Renamed", avatar: "https://example.com/a.png", scoreFormat: "POINT_100" });
    const third = getProfiles().find((p) => p.id === 9001);
    assert.equal(third?.scoreFormat, "POINT_100");
  });
});
