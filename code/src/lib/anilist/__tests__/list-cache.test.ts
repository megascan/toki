import { describe, expect, it } from "vitest";
import { clearAllListCache, clearListCache, getListCache, setListCache } from "@/lib/anilist/list-cache";
import { enableTauri, getMockStoreMap, makeCollection, makeEntry } from "@/test/harness";

describe("anilist/list-cache", () => {
  it("persists, reads, and clears snapshots in localStorage", async () => {
    const col = makeCollection([makeEntry({ id: 1, mediaId: 101 })]);
    await setListCache(42, col);

    const snap = await getListCache(42);
    expect(snap?.userId).toBe(42);
    expect(snap?.cachedAt).toBeGreaterThan(0);
    expect(snap?.collection.lists[0].entries).toHaveLength(1);

    await clearListCache(42);
    await expect(getListCache(42)).resolves.toBeNull();
  });

  it("clearAllListCache removes only list cache keys in localStorage", async () => {
    await setListCache(1, makeCollection());
    await setListCache(2, makeCollection());
    localStorage.setItem("toki:unrelated", "keep");

    await clearAllListCache();
    await expect(getListCache(1)).resolves.toBeNull();
    await expect(getListCache(2)).resolves.toBeNull();
    expect(localStorage.getItem("toki:unrelated")).toBe("keep");
  });

  it("returns null on corrupt JSON, invalid snapshot shapes, or non-finite userId", async () => {
    localStorage.setItem("toki:anilist:list:7", "{not valid json");
    await expect(getListCache(7)).resolves.toBeNull();

    localStorage.setItem("toki:anilist:list:8", JSON.stringify({ userId: "bad" }));
    await expect(getListCache(8)).resolves.toBeNull();

    await expect(getListCache(Number.NaN)).resolves.toBeNull();
  });

  it("uses Tauri plugin-store when in Tauri", async () => {
    enableTauri();
    const col = makeCollection([makeEntry({ id: 5, mediaId: 202 })]);
    await setListCache(99, col);

    const storeMap = getMockStoreMap("toki-lists.json");
    expect(storeMap.has("list:99")).toBe(true);
    expect(localStorage.getItem("toki:anilist:list:99")).toBeNull();

    const snap = await getListCache(99);
    expect(snap?.userId).toBe(99);

    storeMap.set("other:key", "stay");
    await clearAllListCache();
    expect(storeMap.has("list:99")).toBe(false);
    expect(storeMap.get("other:key")).toBe("stay");
  });
});
