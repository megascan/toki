import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueryClient, dehydrate } from "@tanstack/react-query";
import { persistQueryClientRestore, type PersistedClient } from "@tanstack/react-query-persist-client";
import {
  MAX_PERSISTED_MEDIA,
  MAX_QUERY_CACHE_BYTES,
  QUERY_CACHE_BUSTER,
  QUERY_CACHE_MAX_AGE,
  clearQueryCache,
  configurePersistedQueries,
  deserializePersistedClient,
  queryCacheBytes,
  queryPersister,
  serializePersistedClient,
  shouldPersistQuery,
} from "@/lib/query-cache";
import type { Media } from "@/lib/anilist/types";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return store;
}

function makeFullDetailMedia(id: number, extraDescription = ""): Media {
  const cover = {
    extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx${id}.jpg`,
    large: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx${id}.jpg`,
    medium: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx${id}.jpg`,
    color: "#e4a15d",
  };
  return {
    id,
    idMal: id + 1000,
    type: "ANIME",
    format: "TV",
    status: "RELEASING",
    episodes: 24,
    chapters: null,
    duration: 24,
    genres: ["Adventure", "Drama", "Fantasy"],
    averageScore: 88,
    meanScore: 87,
    season: "FALL",
    seasonYear: 2025,
    siteUrl: `https://anilist.co/anime/${id}`,
    bannerImage: `https://s4.anilist.co/file/anilistcdn/media/anime/banner/${id}.jpg`,
    title: {
      romaji: `Sample Anime ${id}`,
      english: `Sample Anime ${id}`,
      native: `サンプルアニメ ${id}`,
      userPreferred: `Sample Anime ${id}`,
    },
    synonyms: [],
    coverImage: cover,
    nextAiringEpisode: { airingAt: 1_800_000_000, timeUntilAiring: 86_400, episode: 5 },
    description:
      "An elven mage reflects on the bonds formed with her party over a decade-long journey." + extraDescription,
    studios: { nodes: [{ id: 11, name: "Madhouse" }] },
    countryOfOrigin: "JP",
    source: "MANGA",
    startDate: { year: 2025, month: 10, day: 1 },
    endDate: { year: 2026, month: 3, day: 28 },
    popularity: 420_000,
    favourites: 32_000,
    tags: Array.from({ length: 18 }, (_, i) => ({
      name: `Tag ${i + 1}`,
      rank: 95 - i * 3,
      isMediaSpoiler: i > 14,
    })),
    airingSchedule: {
      nodes: Array.from({ length: 24 }, (_, i) => ({
        episode: i + 1,
        airingAt: 1_799_000_000 + i * 604_800,
      })),
    },
    relations: {
      edges: Array.from({ length: 6 }, (_, i) => ({
        relationType: i === 0 ? "PREQUEL" : "SIDE_STORY",
        node: {
          id: id * 100 + i,
          type: "ANIME",
          format: "TV",
          status: "FINISHED",
          episodes: 12,
          seasonYear: 2023,
          title: {
            romaji: `Related ${i}`,
            english: `Related ${i}`,
            native: `関連 ${i}`,
            userPreferred: `Related ${i}`,
          },
          synonyms: [],
          coverImage: cover,
        },
      })),
    },
    recommendations: {
      nodes: Array.from({ length: 12 }, (_, i) => ({
        rating: 100 - i * 5,
        mediaRecommendation: {
          id: id * 200 + i,
          format: "TV",
          status: "FINISHED",
          episodes: 24,
          averageScore: 84,
          seasonYear: 2022,
          title: {
            romaji: `Recommendation ${i}`,
            english: `Recommendation ${i}`,
            native: `おすすめ ${i}`,
            userPreferred: `Recommendation ${i}`,
          },
          synonyms: [],
          coverImage: cover,
        },
      })),
    },
    characters: {
      edges: Array.from({ length: 12 }, (_, i) => ({
        role: i < 3 ? "MAIN" : "SUPPORTING",
        node: {
          id: i + 1,
          name: { full: `Character ${i + 1}`, userPreferred: `Character ${i + 1}` },
          image: { medium: `https://s4.anilist.co/file/anilistcdn/character/medium/b${i + 1}.jpg` },
        },
        voiceActors: [
          {
            id: 100 + i,
            name: { full: `Voice Actor ${i + 1}`, userPreferred: `Voice Actor ${i + 1}` },
            image: { medium: `https://s4.anilist.co/file/anilistcdn/staff/medium/n${100 + i}.jpg` },
          },
        ],
      })),
    },
    streamingEpisodes: Array.from({ length: 24 }, (_, i) => ({
      title: `Episode ${i + 1} - The Journey Continues`,
    })),
  };
}

function makeBrowsePages(seed: number) {
  const makePage = (page: number) => ({
    page,
    hasNextPage: page === 1,
    media: Array.from({ length: 30 }, (_, i) => ({
      id: seed * 1000 + page * 100 + i,
      format: "TV",
      status: "FINISHED",
      episodes: 12,
      averageScore: 82,
      genres: ["Action", "Fantasy"],
      title: {
        romaji: `Browse Anime ${seed}-${page}-${i}`,
        english: `Browse Anime ${seed}-${page}-${i}`,
        native: `ブラウズアニメ ${seed}-${page}-${i}`,
        userPreferred: `Browse Anime ${seed}-${page}-${i}`,
      },
      coverImage: {
        large: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx${seed}${i}.jpg`,
        medium: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx${seed}${i}.jpg`,
        color: "#557799",
      },
    })),
  });
  return {
    pages: [makePage(1), makePage(2)],
    pageParams: [1, 2],
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe("query-cache bounded persistence", () => {
  it("excludes browse queries from persistence while keeping them in memory and persisting core families", () => {
    const client = new QueryClient();
    configurePersistedQueries(client);

    client.setQueryData(["anilist", "browse", { genre: "Action" }], makeBrowsePages(1));
    client.setQueryData(["anilist", "catalogue"], { genres: ["Action", "Drama"], tags: ["Magic"] });
    client.setQueryData(["anilist", "category-art"], { "genre:Action": { banner: "https://example.com/a.jpg" } });
    client.setQueryData(["anilist", "trending-covers", false], ["https://example.com/t1.jpg"]);
    client.setQueryData(["anilist", "hot-airing"], [makeFullDetailMedia(10)]);
    client.setQueryData(["anilist", "media", 1], makeFullDetailMedia(1));
    client.setQueryData(["anilist", "media-preview", 2], makeFullDetailMedia(2));
    client.setQueryData(["anilist", "entry", 99, 1], { id: 1, progress: 3 });

    const browseQuery = client.getQueryCache().find({ queryKey: ["anilist", "browse", { genre: "Action" }] });
    assert.ok(browseQuery, "browse query must remain cached in memory");
    assert.equal(shouldPersistQuery(browseQuery), false, "browse query must not persist");

    for (const key of [
      ["anilist", "catalogue"],
      ["anilist", "category-art"],
      ["anilist", "trending-covers", false],
      ["anilist", "hot-airing"],
      ["anilist", "media", 1],
    ]) {
      const q = client.getQueryCache().find({ queryKey: key });
      assert.ok(q);
      assert.equal(shouldPersistQuery(q), true, `Expected ${JSON.stringify(key)} to persist`);
    }

    const previewQuery = client.getQueryCache().find({ queryKey: ["anilist", "media-preview", 2] });
    const entryQuery = client.getQueryCache().find({ queryKey: ["anilist", "entry", 99, 1] });
    assert.ok(previewQuery && entryQuery);
    assert.equal(shouldPersistQuery(previewQuery), false);
    assert.equal(shouldPersistQuery(entryQuery), false);

    // Even if a browse query somehow appears in a PersistedClient, serialization drops it.
    const rawDehydrated = dehydrate(client, { shouldDehydrateQuery: () => true });
    client.clear();
    const serialized = serializePersistedClient({
      timestamp: Date.now(),
      buster: QUERY_CACHE_BUSTER,
      clientState: rawDehydrated,
    });
    const restored = deserializePersistedClient(serialized);
    const kinds = restored.clientState.queries.map((q) => q.queryKey[1]);
    assert.equal(kinds.includes("browse"), false);
    assert.equal(kinds.includes("media-preview"), false);
    assert.equal(kinds.includes("entry"), false);
    assert.deepEqual(
      new Set(kinds),
      new Set(["catalogue", "category-art", "trending-covers", "hot-airing", "media"]),
    );
  });

  it("caps persisted media entries with LRU eviction keeping the most recently updated shows", () => {
    const client = new QueryClient();
    const now = 1_800_000_000_000;
    const total = MAX_PERSISTED_MEDIA + 15;

    for (let id = 1; id <= total; id++) {
      client.setQueryData(["anilist", "media", id], makeFullDetailMedia(id), {
        updatedAt: now - (total - id) * 1000,
      });
    }

    const dehydrated = dehydrate(client, { shouldDehydrateQuery: () => true });
    client.clear();
    const serialized = serializePersistedClient(
      { timestamp: now, buster: QUERY_CACHE_BUSTER, clientState: dehydrated },
      { now },
    );
    const restored = deserializePersistedClient(serialized, { now });

    const mediaIds = restored.clientState.queries
      .filter((q) => q.queryKey[1] === "media")
      .map((q) => q.queryKey[2] as number);

    assert.equal(mediaIds.length, MAX_PERSISTED_MEDIA);
    // Most recent IDs (total down to total - MAX_PERSISTED_MEDIA + 1) must be kept.
    const expectedIds = Array.from({ length: MAX_PERSISTED_MEDIA }, (_, i) => total - i);
    assert.deepEqual(mediaIds, expectedIds);
  });

  it("enforces the hard byte budget by evicting oldest media entries first while preserving static families", () => {
    const client = new QueryClient();
    const now = 1_800_000_000_000;

    client.setQueryData(["anilist", "catalogue"], { genres: ["Action", "Drama"], tags: ["Isekai"] }, { updatedAt: now });
    client.setQueryData(["anilist", "hot-airing"], [{ id: 999 }], { updatedAt: now });

    // Create 10 large media entries (~60 KB each = ~600 KB total) and cap at 200 KB.
    const padding = "x".repeat(45_000);
    for (let id = 1; id <= 10; id++) {
      client.setQueryData(["anilist", "media", id], makeFullDetailMedia(id, padding), {
        updatedAt: now - (10 - id) * 1000,
      });
    }

    const maxBytes = 200 * 1024;
    const dehydrated = dehydrate(client, { shouldDehydrateQuery: () => true });
    client.clear();
    const serialized = serializePersistedClient(
      { timestamp: now, buster: QUERY_CACHE_BUSTER, clientState: dehydrated },
      { now, maxBytes },
    );

    const bytes = Buffer.byteLength(serialized, "utf8");
    assert.ok(bytes <= maxBytes, `Expected serialized bytes (${bytes}) <= ${maxBytes}`);

    const restored = deserializePersistedClient(serialized, { now });
    const kinds = restored.clientState.queries.map((q) => q.queryKey[1]);
    assert.ok(kinds.includes("catalogue"), "catalogue must be preserved");
    assert.ok(kinds.includes("hot-airing"), "hot-airing must be preserved");

    const mediaIds = restored.clientState.queries
      .filter((q) => q.queryKey[1] === "media")
      .map((q) => q.queryKey[2] as number);
    assert.ok(mediaIds.length > 0 && mediaIds.length < 10, `Expected partial eviction, kept ${mediaIds.length}`);
    // Kept media entries must be the newest contiguous suffix: [10, 9, ...].
    assert.deepEqual(
      mediaIds,
      Array.from({ length: mediaIds.length }, (_, i) => 10 - i),
    );
  });

  it("prunes entries older than their per-family lifetime during both serialization and restoration even when blob timestamp is fresh", () => {
    const client = new QueryClient();
    const now = 1_800_000_000_000;

    // Fresh media query updates the blob timestamp to `now`.
    client.setQueryData(["anilist", "media", 1], makeFullDetailMedia(1), { updatedAt: now });
    // Expired media query (8 days old > 7 day TTL).
    client.setQueryData(["anilist", "media", 2], makeFullDetailMedia(2), { updatedAt: now - 8 * DAY });
    // Expired 24h family queries (25 hours old > 24h TTL).
    client.setQueryData(["anilist", "hot-airing"], [{ id: 1 }], { updatedAt: now - 25 * HOUR });
    client.setQueryData(["anilist", "category-art"], { "genre:Action": {} }, { updatedAt: now - 25 * HOUR });
    client.setQueryData(["anilist", "trending-covers", false], ["https://example.com/1.jpg"], {
      updatedAt: now - 25 * HOUR,
    });
    // Fresh 24h family query (2 hours old <= 24h TTL) and fresh catalogue (6 days old <= 7d TTL).
    client.setQueryData(["anilist", "trending-covers", true], ["https://example.com/2.jpg"], {
      updatedAt: now - 2 * HOUR,
    });
    client.setQueryData(["anilist", "catalogue"], { genres: ["Action"], tags: [] }, { updatedAt: now - 6 * DAY });

    const dehydrated = dehydrate(client, { shouldDehydrateQuery: () => true });
    client.clear();
    const persisted: PersistedClient = {
      timestamp: now,
      buster: QUERY_CACHE_BUSTER,
      clientState: dehydrated,
    };

    // 1) Serialization prunes expired entries immediately.
    const serialized = serializePersistedClient(persisted, { now });
    const afterSerialize = JSON.parse(serialized) as PersistedClient;
    const serializedKeys = afterSerialize.clientState.queries.map((q) => JSON.stringify(q.queryKey));
    assert.deepEqual(
      new Set(serializedKeys),
      new Set([
        JSON.stringify(["anilist", "media", 1]),
        JSON.stringify(["anilist", "trending-covers", true]),
        JSON.stringify(["anilist", "catalogue"]),
      ]),
    );

    // 2) Restoration 2 days later prunes the 24h trending-covers AND the 6+2=8d catalogue,
    //    while keeping media 1 (2d old <= 7d) even though blob timestamp was refreshed.
    const twoDaysLater = now + 2 * DAY;
    const staleBlobWithFreshTimestamp = JSON.stringify({
      ...afterSerialize,
      timestamp: twoDaysLater,
    });
    const restored = deserializePersistedClient(staleBlobWithFreshTimestamp, { now: twoDaysLater });
    const restoredKeys = restored.clientState.queries.map((q) => JSON.stringify(q.queryKey));
    assert.deepEqual(restoredKeys, [JSON.stringify(["anilist", "media", 1])]);
  });

  it("increments QUERY_CACHE_BUSTER to 6 so legacy unbounded blobs are discarded on launch, and preserves queryCacheBytes/clearQueryCache", async () => {
    assert.equal(QUERY_CACHE_BUSTER, "6");
    const store = installMemoryLocalStorage();

    // Seed a legacy buster "5" blob in storage.
    const legacyBlob = JSON.stringify({
      timestamp: Date.now(),
      buster: "5",
      clientState: { mutations: [], queries: [] },
    });
    store.set("toki:query-cache", legacyBlob);
    assert.equal(await queryCacheBytes(), Buffer.byteLength(legacyBlob, "utf8"));

    // persistQueryClientRestore must discard the mismatched buster "5" blob.
    const client = new QueryClient();
    await persistQueryClientRestore({
      queryClient: client,
      persister: queryPersister,
      maxAge: QUERY_CACHE_MAX_AGE,
      buster: QUERY_CACHE_BUSTER,
    });
    client.clear();
    assert.equal(await queryCacheBytes(), 0, "Legacy buster 5 blob must be removed on restore");

    // Writing a fresh cache reports accurate UTF-8 byte count and clearQueryCache removes it.
    const freshClient = new QueryClient();
    freshClient.setQueryData(["anilist", "media", 42], makeFullDetailMedia(42));
    const dehydrated = dehydrate(freshClient, { shouldDehydrateQuery: shouldPersistQuery });
    freshClient.clear();
    const serialized = serializePersistedClient({
      timestamp: Date.now(),
      buster: QUERY_CACHE_BUSTER,
      clientState: dehydrated,
    });
    store.set("toki:query-cache", serialized);
    assert.equal(await queryCacheBytes(), Buffer.byteLength(serialized, "utf8"));

    await clearQueryCache();
    assert.equal(await queryCacheBytes(), 0);
  });

  it("bounds 200 media + 50 two-page browse queries under cap, byte budget, and 5 ms stringify/parse", () => {
    const client = new QueryClient();
    const now = Date.now();

    // Seed static families.
    client.setQueryData(
      ["anilist", "catalogue"],
      {
        genres: Array.from({ length: 20 }, (_, i) => `Genre ${i + 1}`),
        tags: Array.from({ length: 300 }, (_, i) => `Tag ${i + 1}`),
      },
      { updatedAt: now },
    );
    client.setQueryData(
      ["anilist", "category-art"],
      Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => [
          `genre:Genre ${i + 1}`,
          {
            banner: `https://s4.anilist.co/file/anilistcdn/media/anime/banner/${i + 1}.jpg`,
            top: Array.from({ length: 4 }, (_, j) => ({
              id: i * 10 + j,
              title: `Top Show ${i}-${j}`,
              cover: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx${i}${j}.jpg`,
            })),
          },
        ]),
      ),
      { updatedAt: now },
    );
    client.setQueryData(
      ["anilist", "trending-covers", false],
      Array.from({ length: 20 }, (_, i) => `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx${i}.jpg`),
      { updatedAt: now },
    );
    client.setQueryData(
      ["anilist", "hot-airing"],
      Array.from({ length: 10 }, (_, i) => ({
        id: 9000 + i,
        format: "TV",
        status: "RELEASING",
        episodes: 12,
        averageScore: 84,
        genres: ["Action", "Fantasy"],
        title: { romaji: `Hot Airing ${i}`, english: `Hot Airing ${i}`, native: `放送中 ${i}`, userPreferred: `Hot Airing ${i}` },
        coverImage: {
          extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx900${i}.jpg`,
          large: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx900${i}.jpg`,
          medium: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx900${i}.jpg`,
          color: "#e4a15d",
        },
        description: "Trending airing anime synopsis.",
        studios: { nodes: [{ id: 1, name: "MAPPA" }] },
      })),
      { updatedAt: now },
    );

    // Seed 200 visited show pages and 50 two-page browse queries.
    for (let id = 1; id <= 200; id++) {
      client.setQueryData(["anilist", "media", id], makeFullDetailMedia(id), {
        updatedAt: now - (200 - id) * 1000,
      });
    }
    for (let b = 1; b <= 50; b++) {
      client.setQueryData(["anilist", "browse", { genre: `Genre ${b}`, sort: "POPULARITY_DESC" }], makeBrowsePages(b), {
        updatedAt: now - b * 1000,
      });
    }

    const dehydrated = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery });
    client.clear();
    const persisted: PersistedClient = {
      timestamp: now,
      buster: QUERY_CACHE_BUSTER,
      clientState: dehydrated,
    };

    // Warmup JIT before timing.
    let serialized = "";
    for (let w = 0; w < 5; w++) {
      serialized = serializePersistedClient(persisted, { now });
      deserializePersistedClient(serialized, { now });
    }

    const stringifyTimes: number[] = [];
    const parseTimes: number[] = [];
    for (let r = 0; r < 25; r++) {
      const t0 = performance.now();
      serialized = serializePersistedClient(persisted, { now });
      const t1 = performance.now();
      deserializePersistedClient(serialized, { now });
      const t2 = performance.now();
      stringifyTimes.push(t1 - t0);
      parseTimes.push(t2 - t1);
    }

    const bytes = Buffer.byteLength(serialized, "utf8");
    const restored = deserializePersistedClient(serialized, { now });
    const mediaQueries = restored.clientState.queries.filter((q) => q.queryKey[1] === "media");
    const browseQueries = restored.clientState.queries.filter((q) => q.queryKey[1] === "browse");

    assert.equal(browseQueries.length, 0, "No browse queries should be persisted");
    assert.equal(mediaQueries.length, MAX_PERSISTED_MEDIA, `Expected ${MAX_PERSISTED_MEDIA} media queries`);
    assert.ok(bytes <= MAX_QUERY_CACHE_BYTES, `Expected bytes (${bytes}) <= ${MAX_QUERY_CACHE_BYTES}`);
    assert.ok(bytes < 1.5 * 1024 * 1024, `Expected bytes (${bytes}) < 1.5 MiB`);

    const medStringify = median(stringifyTimes);
    const medParse = median(parseTimes);
    assert.ok(medStringify < 5, `Expected median stringify (${medStringify.toFixed(2)} ms) < 5 ms`);
    assert.ok(medParse < 5, `Expected median parse (${medParse.toFixed(2)} ms) < 5 ms`);
  });
});
