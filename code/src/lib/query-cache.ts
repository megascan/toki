/**
 * On-disk copy of public AniList data (show pages, browse/search results,
 * trending, category art, the genre/tag catalogue), so revisits and launches
 * paint instantly and pages you've seen still open offline. Queries refresh in
 * the background as usual once their staleTime passes.
 *
 * Your list has its own cache (list-cache.ts), and per-person queries (list
 * entries) are never written here. Desktop keeps it in a plugin-store file
 * (no WebKit localStorage quota); the browser preview uses localStorage.
 */
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import type { Query, QueryClient } from "@tanstack/react-query";
import { Store } from "@tauri-apps/plugin-store";
import { inTauri } from "@/lib/secrets";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Persisted data older than this is dropped on launch. */
export const QUERY_CACHE_MAX_AGE = 7 * DAY;
/**
 * Bump when a persisted query's data shape changes, to discard old copies.
 * Persisted data must be plain JSON — a Map or Set comes back as `{}`.
 * 2: category art was a Map. 3: category art gained `top` shows. 4: hot-airing gained extraLarge art.
 * 5: show pages gained relations / recommendations / characters / schedule.
 */
export const QUERY_CACHE_BUSTER = "5";

const STORE_FILE = "toki-query-cache.json";
const KEY = "toki:query-cache";

/**
 * Which `["anilist", <kind>, …]` queries are saved, and how long each stays in
 * memory unused (a query only stays persisted while it's in memory).
 */
const PERSISTED: Record<string, number> = {
  media: QUERY_CACHE_MAX_AGE,
  browse: DAY,
  "trending-covers": DAY,
  "hot-airing": DAY,
  "category-art": DAY,
  catalogue: QUERY_CACHE_MAX_AGE,
};

let store: Promise<Store> | null = null;
function getStore(): Promise<Store> {
  if (!store) {
    store = Store.load(STORE_FILE).catch((err) => {
      store = null;
      throw err;
    });
  }
  return store;
}

const storage = {
  async getItem(key: string): Promise<string | null> {
    if (!inTauri()) return localStorage.getItem(key);
    return (await (await getStore()).get<string>(key)) ?? null;
  },
  async setItem(key: string, value: string): Promise<void> {
    if (!inTauri()) {
      try {
        localStorage.setItem(key, value);
      } catch {
        // Over the browser's quota: skip this write; memory still has everything.
      }
      return;
    }
    const s = await getStore();
    await s.set(key, value);
    await s.save();
  },
  async removeItem(key: string): Promise<void> {
    if (!inTauri()) return localStorage.removeItem(key);
    const s = await getStore();
    await s.delete(key);
    await s.save();
  },
};

export const queryPersister = createAsyncStoragePersister({ storage, key: KEY, throttleTime: 2000 });

export function shouldPersistQuery(query: Query): boolean {
  const [scope, kind, filters] = query.queryKey;
  if (query.state.status !== "success" || scope !== "anilist" || typeof kind !== "string" || !(kind in PERSISTED)) {
    return false;
  }
  if (
    kind === "browse" &&
    filters &&
    typeof filters === "object" &&
    "onList" in filters &&
    (filters as { onList?: unknown }).onList != null
  ) {
    return false;
  }
  return true;
}

/** Keep persisted kinds in memory long enough to be worth saving. */
export function configurePersistedQueries(client: QueryClient) {
  for (const [kind, gcTime] of Object.entries(PERSISTED)) {
    client.setQueryDefaults(["anilist", kind], { gcTime });
  }
}

/** Approximate size of the saved data, in bytes. */
export async function queryCacheBytes(): Promise<number> {
  return (await storage.getItem(KEY))?.length ?? 0;
}

export async function clearQueryCache(): Promise<void> {
  await storage.removeItem(KEY);
}
