import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dehydrate, QueryClient } from "@tanstack/react-query";
import {
  fetchMediaPreviewById,
  MEDIA_FIELDS,
  MEDIA_PREVIEW_QUERY,
} from "@/lib/anilist/api";
import type { Media } from "@/lib/anilist/types";
import {
  QUERY_CACHE_BUSTER,
  queryCacheBytes,
  queryPersister,
  shouldPersistQuery,
} from "@/lib/query-cache";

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

function makePreviewMedia(id: number): Media {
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
    coverImage: {
      large: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx${id}.jpg`,
      medium: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx${id}.jpg`,
      color: "#e4a15d",
    },
    nextAiringEpisode: {
      airingAt: 1_800_000_000,
      timeUntilAiring: 86_400,
      episode: 5,
    },
    description:
      "An elven mage reflects on the bonds formed with her party over a decade-long journey.",
    studios: { nodes: [{ id: 11, name: "Madhouse" }] },
  };
}

function makeFullDetailMedia(id: number): Media {
  const base = makePreviewMedia(id);
  return {
    ...base,
    countryOfOrigin: "JP",
    source: "MANGA",
    startDate: { year: 2025, month: 10, day: 1 },
    endDate: { year: 2026, month: 3, day: 28 },
    coverImage: {
      ...base.coverImage,
      extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx${id}.jpg`,
    },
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
          coverImage: base.coverImage,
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
          coverImage: base.coverImage,
        },
      })),
    },
    characters: {
      edges: Array.from({ length: 12 }, (_, i) => ({
        role: i < 3 ? "MAIN" : "SUPPORTING",
        node: {
          id: i + 1,
          name: {
            full: `Character ${i + 1}`,
            userPreferred: `Character ${i + 1}`,
          },
          image: {
            medium: `https://s4.anilist.co/file/anilistcdn/character/medium/b${i + 1}.jpg`,
          },
        },
        voiceActors: [
          {
            id: 100 + i,
            name: {
              full: `Voice Actor ${i + 1}`,
              userPreferred: `Voice Actor ${i + 1}`,
            },
            image: {
              medium: `https://s4.anilist.co/file/anilistcdn/staff/medium/n${100 + i}.jpg`,
            },
          },
        ],
      })),
    },
    streamingEpisodes: Array.from({ length: 24 }, (_, i) => ({
      title: `Episode ${i + 1} - The Journey Continues`,
    })),
  };
}

describe("MEDIA_PREVIEW_QUERY and payload footprint", () => {
  it("selects only MEDIA_FIELDS, description(asHtml: false), and main studios", () => {
    assert.ok(MEDIA_PREVIEW_QUERY.includes(MEDIA_FIELDS.trim()));
    assert.ok(MEDIA_PREVIEW_QUERY.includes("description(asHtml: false)"));
    assert.ok(
      MEDIA_PREVIEW_QUERY.includes(
        "studios(isMain: true) { nodes { id name } }",
      ),
    );

    for (const forbidden of [
      "tags",
      "airingSchedule",
      "relations",
      "recommendations",
      "characters",
      "streamingEpisodes",
      "extraLarge",
    ]) {
      assert.equal(
        MEDIA_PREVIEW_QUERY.includes(forbidden),
        false,
        `MEDIA_PREVIEW_QUERY must omit ${forbidden}`,
      );
    }

    assert.equal(
      MEDIA_FIELDS.includes("description"),
      false,
      "MEDIA_FIELDS must not include description",
    );
    assert.equal(
      MEDIA_FIELDS.includes("studios"),
      false,
      "MEDIA_FIELDS must not include studios",
    );
  });

  it("drastically reduces hover response payload size compared to full detail payloads", () => {
    const beforeBytes = Buffer.byteLength(
      JSON.stringify({ data: { Media: makeFullDetailMedia(154587) } }),
      "utf8",
    );
    const afterBytes = Buffer.byteLength(
      JSON.stringify({ data: { Media: makePreviewMedia(154587) } }),
      "utf8",
    );
    const reductionPct = ((beforeBytes - afterBytes) / beforeBytes) * 100;
    assert.ok(
      afterBytes < beforeBytes * 0.25,
      `Expected preview payload (${afterBytes} B) to be <25% of full detail payload (${beforeBytes} B); reduction was ${reductionPct.toFixed(1)}%`,
    );
  });

  it("fetchMediaPreviewById sends MEDIA_PREVIEW_QUERY to AniList", async () => {
    const preview = makePreviewMedia(42);
    const captured: {
      body: { query?: string; variables?: { id?: number } } | null;
    } = { body: null };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      captured.body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ data: { Media: preview } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const result = await fetchMediaPreviewById(null, 42);
      assert.equal(result.id, 42);
      assert.ok(captured.body);
      assert.equal(captured.body.query, MEDIA_PREVIEW_QUERY);
      assert.deepEqual(captured.body.variables, { id: 42 });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("query-cache persistence and hover sweep benchmark", () => {
  it("never persists media-preview queries and keeps QUERY_CACHE_BUSTER at 5", async () => {
    assert.equal(QUERY_CACHE_BUSTER, "5");
    installMemoryLocalStorage();

    const client = new QueryClient();
    // Seed one visited show page (persisted).
    const visited = makeFullDetailMedia(1);
    client.setQueryData(["anilist", "media", 1], visited);

    const persistNow = async () => {
      const dehydrated = dehydrate(client, {
        shouldDehydrateQuery: shouldPersistQuery,
      });
      await queryPersister.persistClient({
        timestamp: Date.now(),
        buster: QUERY_CACHE_BUSTER,
        clientState: dehydrated,
      });
    };

    await persistNow();
    const baselineBytes = await queryCacheBytes();
    assert.ok(
      baselineBytes > 0,
      "Expected baseline persisted cache to contain visited show",
    );

    const visitedQuery = client
      .getQueryCache()
      .find({ queryKey: ["anilist", "media", 1] });
    assert.ok(visitedQuery);
    assert.equal(shouldPersistQuery(visitedQuery), true);

    // Simulate hovering 20 unvisited cards.
    for (let id = 100; id < 120; id++) {
      client.setQueryData(
        ["anilist", "media-preview", id],
        makePreviewMedia(id),
      );
      const previewQuery = client
        .getQueryCache()
        .find({ queryKey: ["anilist", "media-preview", id] });
      assert.ok(previewQuery);
      assert.equal(shouldPersistQuery(previewQuery), false);
    }

    await persistNow();
    const afterHoverBytes = await queryCacheBytes();
    assert.equal(
      afterHoverBytes - baselineBytes,
      0,
      `Hovering 20 unvisited cards must add 0 bytes to toki:query-cache (delta: ${afterHoverBytes - baselineBytes})`,
    );
  });
});
