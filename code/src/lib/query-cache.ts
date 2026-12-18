/**
 * On-disk copy of public AniList data (show pages, trending, category art,
 * the genre/tag catalogue), so revisits and launches paint instantly and pages
 * you've seen still open offline. Queries refresh in the background as usual
 * once their staleTime passes.
 *
 * Ephemeral browse/search infinite queries stay in memory for the session and
 * are not persisted. Persisted `media` entries are bounded by an LRU count cap
 * and a hard UTF-8 byte budget so serialization stays fast and never overflows
 * the browser `localStorage` quota.
 *
 * Your list has its own cache (list-cache.ts), and per-person queries (list
 * entries) are never written here. Desktop keeps it in a plugin-store file
 * (no WebKit localStorage quota); the browser preview uses localStorage.
 */
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import type { DehydratedState, Query, QueryClient } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";
import { Store } from "@tauri-apps/plugin-store";
import { inTauri } from "@/lib/secrets";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Persisted data older than this is dropped on launch. */
export const QUERY_CACHE_MAX_AGE = 7 * DAY;
/**
 * Bump when a persisted query's data shape or persistence policy changes, to
 * discard old copies. Persisted data must be plain JSON — a Map or Set comes
 * back as `{}`.
 * 2: category art was a Map. 3: category art gained `top` shows. 4: hot-airing gained extraLarge art.
 * 5: show pages gained relations / recommendations / characters / schedule.
 * 6: bounded cache with LRU eviction, byte budget, and browse removed from disk persistence.
 */
export const QUERY_CACHE_BUSTER = "6";

/** Maximum number of `["anilist", "media", id]` entries persisted on disk (most recently updated kept). */
export const MAX_PERSISTED_MEDIA = 20;
/** Hard UTF-8 byte budget for the serialized cache payload (well under the ~5 MB localStorage quota). */
export const MAX_QUERY_CACHE_BYTES = 1024 * 1024;

const STORE_FILE = "toki-query-cache.json";
const KEY = "toki:query-cache";

/**
 * Which `["anilist", <kind>, …]` queries are saved, and how long each stays
 * valid both in memory unused and on disk.
 */
const PERSISTED: Record<string, number> = {
  media: QUERY_CACHE_MAX_AGE,
  "trending-covers": DAY,
  "hot-airing": DAY,
  "category-art": DAY,
  catalogue: QUERY_CACHE_MAX_AGE,
};

type DehydratedQuery = DehydratedState["queries"][number];

const textEncoder = new TextEncoder();
function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function queryKind(queryKey: unknown): string | null {
  if (!Array.isArray(queryKey) || queryKey[0] !== "anilist" || typeof queryKey[1] !== "string") {
    return null;
  }
  return queryKey[1];
}

function isFreshPersistedQuery(query: DehydratedQuery, now: number): boolean {
  if (query?.state?.status !== "success") return false;
  const kind = queryKind(query.queryKey);
  if (!kind || !(kind in PERSISTED)) return false;
  const updatedAt = query.state.dataUpdatedAt;
  return typeof updatedAt === "number" && updatedAt > 0 && now - updatedAt <= PERSISTED[kind];
}

function updatedAtOf(query: DehydratedQuery): number {
  return typeof query?.state?.dataUpdatedAt === "number" ? query.state.dataUpdatedAt : 0;
}

/**
 * Drops unpersisted/expired queries and caps `media` entries to the most
 * recently updated `maxMedia` items.
 */
export function prunePersistedClient(
  client: PersistedClient,
  opts?: { now?: number; maxMedia?: number },
): PersistedClient {
  const now = opts?.now ?? Date.now();
  const maxMedia = opts?.maxMedia ?? MAX_PERSISTED_MEDIA;
  const queries = Array.isArray(client?.clientState?.queries) ? client.clientState.queries : [];

  const other: DehydratedQuery[] = [];
  const media: DehydratedQuery[] = [];

  for (const query of queries) {
    if (!isFreshPersistedQuery(query, now)) continue;
    if (queryKind(query.queryKey) === "media") {
      media.push(query);
    } else {
      other.push(query);
    }
  }

  media.sort((a, b) => updatedAtOf(b) - updatedAtOf(a));
  const keptMedia = media.slice(0, Math.max(0, maxMedia));

  return {
    ...client,
    clientState: {
      ...client.clientState,
      queries: [...other, ...keptMedia],
    },
  };
}

/**
 * Serializes a persisted client while enforcing per-entry TTLs, the `media`
 * LRU entry cap, and the hard total UTF-8 byte budget (evicting oldest `media`
 * entries first).
 */
export function serializePersistedClient(
  client: PersistedClient,
  opts?: { now?: number; maxBytes?: number; maxMedia?: number },
): string {
  const maxBytes = opts?.maxBytes ?? MAX_QUERY_CACHE_BYTES;
  const pruned = prunePersistedClient(client, opts);

  const fast = JSON.stringify(pruned);
  if (fast.length * 3 <= maxBytes || utf8ByteLength(fast) <= maxBytes) return fast;

  const other: DehydratedQuery[] = [];
  const media: DehydratedQuery[] = [];
  for (const query of pruned.clientState.queries) {
    if (queryKind(query.queryKey) === "media") {
      media.push(query);
    } else {
      other.push(query);
    }
  }

  const withQueries = (queries: DehydratedQuery[]): PersistedClient => ({
    ...pruned,
    clientState: {
      ...pruned.clientState,
      queries,
    },
  });

  // Evict oldest media entries first (media is already sorted newest-first).
  const baseJson = JSON.stringify(withQueries(other));
  let usedBytes = utf8ByteLength(baseJson);
  const keptMedia: DehydratedQuery[] = [];

  if (usedBytes <= maxBytes) {
    for (const entry of media) {
      const entryBytes = utf8ByteLength(JSON.stringify(entry)) + (other.length > 0 || keptMedia.length > 0 ? 1 : 0);
      if (usedBytes + entryBytes > maxBytes) break;
      keptMedia.push(entry);
      usedBytes += entryBytes;
    }

    let result = JSON.stringify(withQueries([...other, ...keptMedia]));
    while (keptMedia.length > 0 && utf8ByteLength(result) > maxBytes) {
      keptMedia.pop();
      result = JSON.stringify(withQueries([...other, ...keptMedia]));
    }
    if (utf8ByteLength(result) <= maxBytes) return result;
  }

  // Fallback: if non-media queries alone exceed maxBytes, evict oldest non-media entries.
  const keptOther = [...other].sort((a, b) => updatedAtOf(b) - updatedAtOf(a));
  let result = JSON.stringify(withQueries(keptOther));
  while (keptOther.length > 0 && utf8ByteLength(result) > maxBytes) {
    keptOther.pop();
    result = JSON.stringify(withQueries(keptOther));
  }
  return result;
}

/** Parses a persisted cache blob and prunes any entries past their family TTL. */
export function deserializePersistedClient(
  raw: string,
  opts?: { now?: number; maxMedia?: number },
): PersistedClient {
  const parsed = JSON.parse(raw) as PersistedClient;
  return prunePersistedClient(parsed, opts);
}

let store: Promise<Store> | null = null;
const getStore = () => (store ??= Store.load(STORE_FILE));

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

export const queryPersister = createAsyncStoragePersister({
  storage,
  key: KEY,
  throttleTime: 2000,
  serialize: serializePersistedClient,
  deserialize: deserializePersistedClient,
});

export function shouldPersistQuery(query: Query): boolean {
  if (query.state.status !== "success") return false;
  const kind = queryKind(query.queryKey);
  if (!kind || !(kind in PERSISTED)) return false;
  const updatedAt = query.state.dataUpdatedAt;
  return typeof updatedAt === "number" && updatedAt > 0 && Date.now() - updatedAt <= PERSISTED[kind];
}

/** Keep persisted kinds in memory long enough to be worth saving. */
export function configurePersistedQueries(client: QueryClient) {
  for (const [kind, gcTime] of Object.entries(PERSISTED)) {
    client.setQueryDefaults(["anilist", kind], { gcTime });
  }
}

/** Approximate size of the saved data, in bytes. */
export async function queryCacheBytes(): Promise<number> {
  const raw = await storage.getItem(KEY);
  return raw ? utf8ByteLength(raw) : 0;
}

export async function clearQueryCache(): Promise<void> {
  await storage.removeItem(KEY);
}
