import { Store } from "@tauri-apps/plugin-store";
import { inTauri } from "@/lib/secrets";
import type { MediaListCollection } from "./types";

const STORE_FILE = "toki-lists.json";
const KEY_PREFIX = "list:";
const LS_PREFIX = "toki:anilist:list:";

export type ListCacheSnapshot = {
  userId: number;
  cachedAt: number;
  collection: MediaListCollection;
};

let storePromise: Promise<Store> | null = null;
const memoryCache = new Map<number, ListCacheSnapshot | null>();
const inFlightReads = new Map<number, Promise<ListCacheSnapshot | null>>();

async function getStore(): Promise<Store | null> {
  if (!inTauri()) return null;
  if (!storePromise) {
    storePromise = Store.load(STORE_FILE).catch((err) => {
      storePromise = null;
      throw err;
    });
  }
  return storePromise;
}

function lsKey(userId: number): string {
  return `${LS_PREFIX}${userId}`;
}

function storeKey(userId: number): string {
  return `${KEY_PREFIX}${userId}`;
}

function parseSnapshot(raw: unknown): ListCacheSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<ListCacheSnapshot>;
  if (typeof s.userId !== "number" || !s.collection || typeof s.collection !== "object") {
    return null;
  }
  return {
    userId: s.userId,
    cachedAt: typeof s.cachedAt === "number" ? s.cachedAt : 0,
    collection: s.collection as MediaListCollection,
  };
}

async function readSnapshotFromStorage(userId: number): Promise<ListCacheSnapshot | null> {
  const store = await getStore();
  if (!store) {
    const raw = localStorage.getItem(lsKey(userId));
    if (!raw) return null;
    return parseSnapshot(JSON.parse(raw) as unknown);
  }
  return parseSnapshot(await store.get<ListCacheSnapshot>(storeKey(userId)));
}

/** Read a durable snapshot of MediaListCollection for a user (Tauri store or localStorage). */
export async function getListCache(userId: number): Promise<ListCacheSnapshot | null> {
  if (!Number.isFinite(userId)) return null;
  if (memoryCache.has(userId)) return memoryCache.get(userId)!;
  const existing = inFlightReads.get(userId);
  if (existing) return existing;

  const pending = readSnapshotFromStorage(userId).then(
    (snap) => {
      if (inFlightReads.get(userId) === pending) {
        inFlightReads.delete(userId);
        memoryCache.set(userId, snap);
        return snap;
      }
      return memoryCache.get(userId) ?? null;
    },
    () => {
      if (inFlightReads.get(userId) === pending) {
        inFlightReads.delete(userId);
      }
      return null;
    },
  );
  inFlightReads.set(userId, pending);
  return pending;
}

/** Persist a successful network fetch for offline/fast UI reads. */
export async function setListCache(
  userId: number,
  collection: MediaListCollection,
): Promise<void> {
  if (!Number.isFinite(userId)) return;
  const snapshot: ListCacheSnapshot = {
    userId,
    cachedAt: Date.now(),
    collection,
  };
  inFlightReads.delete(userId);
  memoryCache.set(userId, snapshot);
  try {
    const store = await getStore();
    if (!store) {
      localStorage.setItem(lsKey(userId), JSON.stringify(snapshot));
      return;
    }
    await store.set(storeKey(userId), snapshot);
    await store.save();
  } catch {
    // Cache is best-effort; never block the UI path.
  }
}

/** Drop one user's list snapshot. */
export async function clearListCache(userId: number): Promise<void> {
  if (!Number.isFinite(userId)) return;
  inFlightReads.delete(userId);
  memoryCache.delete(userId);
  try {
    const store = await getStore();
    if (!store) {
      localStorage.removeItem(lsKey(userId));
      return;
    }
    await store.delete(storeKey(userId));
    await store.save();
  } catch {
    // ignore
  }
}

/** Clear every stored list snapshot (e.g. on logout). */
export async function clearAllListCache(): Promise<void> {
  inFlightReads.clear();
  memoryCache.clear();
  try {
    const store = await getStore();
    if (!store) {
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(LS_PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) localStorage.removeItem(k);
      return;
    }
    const keys = await store.keys();
    for (const k of keys) {
      if (typeof k === "string" && k.startsWith(KEY_PREFIX)) {
        await store.delete(k);
      }
    }
    await store.save();
  } catch {
    // ignore
  }
}
