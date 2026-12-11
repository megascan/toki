import { Store } from "@tauri-apps/plugin-store";
import type { MediaListCollection } from "./types";

const STORE_FILE = "toki-lists.json";
const KEY_PREFIX = "list:";
const LS_PREFIX = "toki:anilist:list:";

export type ListCacheSnapshot = {
  userId: number;
  cachedAt: number;
  collection: MediaListCollection;
};

async function inTauri(): Promise<boolean> {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function getStore(): Promise<Store | null> {
  if (!(await inTauri())) return null;
  return Store.load(STORE_FILE);
}

function lsKey(userId: number): string {
  return `${LS_PREFIX}${userId}`;
}

function storeKey(userId: number): string {
  return `${KEY_PREFIX}${userId}`;
}

export function parseSnapshot(raw: unknown): ListCacheSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<ListCacheSnapshot>;
  if (typeof s.userId !== "number" || !s.collection || typeof s.collection !== "object") {
    return null;
  }
  const lists = (s.collection as { lists?: unknown }).lists;
  if (
    !Array.isArray(lists) ||
    !lists.every(
      (g) =>
        g != null &&
        typeof g === "object" &&
        Array.isArray((g as { entries?: unknown }).entries),
    )
  ) {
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
      const raw = localStorage.getItem(lsKey(userId));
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
