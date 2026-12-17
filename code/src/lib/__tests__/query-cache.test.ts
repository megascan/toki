import type { Query } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  clearQueryCache,
  configurePersistedQueries,
  QUERY_CACHE_MAX_AGE,
  queryCacheBytes,
  queryPersister,
  shouldPersistQuery,
} from "@/lib/query-cache";
import { createTestQueryClient, enableTauri, getMockStoreMap } from "@/test/harness";

function fakeQuery(queryKey: unknown[], status: "success" | "pending" | "error" = "success"): Query {
  return { queryKey, state: { status } } as unknown as Query;
}

describe("query-cache", () => {
  it("shouldPersistQuery allows only successful public AniList queries and rejects private/non-success ones", () => {
    expect(shouldPersistQuery(fakeQuery(["anilist", "media", 101]))).toBe(true);
    expect(shouldPersistQuery(fakeQuery(["anilist", "browse", {}]))).toBe(true);
    expect(shouldPersistQuery(fakeQuery(["anilist", "trending-covers", false]))).toBe(true);
    expect(shouldPersistQuery(fakeQuery(["anilist", "hot-airing"]))).toBe(true);
    expect(shouldPersistQuery(fakeQuery(["anilist", "category-art"]))).toBe(true);
    expect(shouldPersistQuery(fakeQuery(["anilist", "catalogue"]))).toBe(true);

    // Private per-user queries must never be persisted
    expect(shouldPersistQuery(fakeQuery(["anilist", "lists", 42]))).toBe(false);
    expect(shouldPersistQuery(fakeQuery(["anilist", "entry", 42, 101]))).toBe(false);
    expect(shouldPersistQuery(fakeQuery(["anilist", "viewer", "tok"]))).toBe(false);

    // Other scopes or non-success queries are rejected
    expect(shouldPersistQuery(fakeQuery(["discover", 42]))).toBe(false);
    expect(shouldPersistQuery(fakeQuery(["anilist", "media", 101], "error"))).toBe(false);
    expect(shouldPersistQuery(fakeQuery(["anilist", "media", 101], "pending"))).toBe(false);
  });

  it("configurePersistedQueries registers gcTime defaults on QueryClient", () => {
    const client = createTestQueryClient();
    configurePersistedQueries(client);
    expect(client.getQueryDefaults(["anilist", "media"]).gcTime).toBe(QUERY_CACHE_MAX_AGE);
    expect(client.getQueryDefaults(["anilist", "browse"]).gcTime).toBe(24 * 60 * 60_000);
    expect(client.getQueryDefaults(["anilist", "catalogue"]).gcTime).toBe(QUERY_CACHE_MAX_AGE);
  });

  it("measures and clears persisted cache in both localStorage and Tauri plugin-store modes", async () => {
    localStorage.setItem("toki:query-cache", "abcdef");
    await expect(queryCacheBytes()).resolves.toBe(6);
    await clearQueryCache();
    await expect(queryCacheBytes()).resolves.toBe(0);

    enableTauri();
    await queryPersister.persistClient({
      timestamp: Date.now(),
      buster: "5",
      clientState: { mutations: [], queries: [] },
    });
    expect(getMockStoreMap("toki-query-cache.json").has("toki:query-cache")).toBe(true);
    expect(await queryCacheBytes()).toBeGreaterThan(0);

    await clearQueryCache();
    await expect(queryCacheBytes()).resolves.toBe(0);
    expect(getMockStoreMap("toki-query-cache.json").has("toki:query-cache")).toBe(false);
  });
});
