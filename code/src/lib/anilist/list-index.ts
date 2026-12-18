/**
 * Pure, WeakMap-cached derivation of the user's anime list into status buckets,
 * a flat deduplicated array, and a mediaId lookup map.
 *
 * Keyed by `AnimeListsData` object identity so TanStack Query updates (fetches,
 * optimistic mutations, profile switches) naturally invalidate the cache while
 * every hook consumer reading the same snapshot shares O(1) cached references.
 */
import type {
  MediaListCollection,
  MediaListEntry,
  MediaListStatus,
} from "./types";

export const STATUS_ORDER: MediaListStatus[] = [
  "CURRENT",
  "REPEATING",
  "PLANNING",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
];

/** Query payload: live collection plus cache provenance for offline UI. */
export type AnimeListsData = {
  collection: MediaListCollection;
  /** True when this payload came from durable local cache after a network failure (or as placeholder). */
  fromCache: boolean;
  cachedAt: number | null;
};

export type DerivedListIndex = {
  byStatus: Map<MediaListStatus, MediaListEntry[]>;
  all: MediaListEntry[];
  byMediaId: Map<number, MediaListEntry>;
};

const EMPTY_INDEX: DerivedListIndex = {
  byStatus: new Map(STATUS_ORDER.map((status) => [status, []])),
  all: [],
  byMediaId: new Map(),
};

const indexCache = new WeakMap<AnimeListsData, DerivedListIndex>();

function buildListIndex(data: AnimeListsData): DerivedListIndex {
  const byStatus = new Map<MediaListStatus, MediaListEntry[]>();
  const seenByStatus = new Map<MediaListStatus, Set<number>>();
  for (const status of STATUS_ORDER) {
    byStatus.set(status, []);
    seenByStatus.set(status, new Set());
  }

  let lastStatus: MediaListStatus | undefined;
  let lastBucket: MediaListEntry[] | undefined;
  let lastSeen: Set<number> | undefined;

  for (const group of data.collection.lists ?? []) {
    const entries = group.entries;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const status = entry.status;
      if (status !== lastStatus) {
        lastStatus = status;
        lastBucket = byStatus.get(status);
        lastSeen = seenByStatus.get(status);
        if (!lastBucket) {
          lastBucket = [];
          byStatus.set(status, lastBucket);
        }
        if (!lastSeen) {
          lastSeen = new Set();
          seenByStatus.set(status, lastSeen);
        }
      }
      if (!lastSeen!.has(entry.id)) {
        lastSeen!.add(entry.id);
        lastBucket!.push(entry);
      }
    }
  }

  for (const entries of byStatus.values()) {
    entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  const all: MediaListEntry[] = [];
  const byMediaId = new Map<number, MediaListEntry>();
  for (const status of STATUS_ORDER) {
    const bucket = byStatus.get(status);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i++) {
      const entry = bucket[i];
      all.push(entry);
      byMediaId.set(entry.mediaId, entry);
    }
  }

  return { byStatus, all, byMediaId };
}

export function deriveListIndex(
  data: AnimeListsData | undefined,
): DerivedListIndex {
  if (!data) return EMPTY_INDEX;
  const cached = indexCache.get(data);
  if (cached) return cached;
  const derived = buildListIndex(data);
  indexCache.set(data, derived);
  return derived;
}
