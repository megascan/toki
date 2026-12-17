import { runtimeInTauri, runtimeLoadStore, runtimeLocalStorage, type RuntimeStore } from "@/lib/runtime";
import type { MediaListCollection } from "./types";

const STORE_FILE = "toki-lists.json";
const KEY_PREFIX = "list:";
const LS_PREFIX = "toki:anilist:list:";

export type ListCacheSnapshot = {
  userId: number;
  cachedAt: number;
  collection: MediaListCollection;
};

async function getStore(): Promise<RuntimeStore | null> {
  if (!runtimeInTauri()) return null;
  return runtimeLoadStore(STORE_FILE);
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

/** Read a durable snapshot of MediaListCollection for a user (Tauri store or localStorage). */
export async function getListCache(userId: number): Promise<ListCacheSnapshot | null> {
  if (!Number.isFinite(userId)) return null;
  try {
    const store = await getStore();
    if (!store) {
      const raw = runtimeLocalStorage()?.getItem(lsKey(userId));
      if (!raw) return null;
      return parseSnapshot(JSON.parse(raw) as unknown);
    }
    return parseSnapshot(await store.get<ListCacheSnapshot>(storeKey(userId)));
  } catch {
    return null;
  }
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
  try {
    const store = await getStore();
    if (!store) {
      runtimeLocalStorage()?.setItem(lsKey(userId), JSON.stringify(snapshot));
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
  try {
    const store = await getStore();
    if (!store) {
      runtimeLocalStorage()?.removeItem(lsKey(userId));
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
  try {
    const store = await getStore();
    if (!store) {
      const ls = runtimeLocalStorage();
      if (!ls) return;
      const toRemove: string[] = [];
      const len = ls.length ?? 0;
      for (let i = 0; i < len; i++) {
        const k = ls.key?.(i);
        if (k?.startsWith(LS_PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) ls.removeItem(k);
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
