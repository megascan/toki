import { useCallback, useEffect, useMemo, useState } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  deleteMediaListEntry,
  fetchAnimeListCollection,
  fetchEntryForMedia,
  fetchHotAiring,
  fetchMediaById,
  fetchTrendingCovers,
  saveMediaListEntry,
  type SaveListInput,
} from "@/lib/anilist/api";
import {
  GENRE_TILES,
  THEME_TILES,
  browseAnime,
  fetchCatalogue,
  fetchCategoryArt,
  type BrowseFilters,
} from "@/lib/anilist/browse";
import { AniListError } from "@/lib/anilist/client";
import {
  findMediaIdInCollection,
  patchCollectionEntry,
  removeCollectionEntry,
  type AnimeListsData,
} from "@/lib/anilist/collection-cache";
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import type {
  Media,
  MediaListEntry,
  MediaListStatus,
} from "@/lib/anilist/types";
import { useAuth, useOptionalAuth } from "@/lib/auth-context";
import {
  deleteLocalEntry,
  getLocalCollection,
  getLocalEntry,
  refreshLocalMedia,
  saveLocalEntry,
} from "@/lib/local-list";

const STATUS_ORDER: MediaListStatus[] = [
  "CURRENT",
  "REPEATING",
  "PLANNING",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
];

export type { AnimeListsData };

type ListsQueryKey = readonly ["anilist", "lists", number | undefined];
type EntryQueryKey = readonly ["anilist", "entry", number | undefined, number];

function listsKey(userId: number | undefined): ListsQueryKey {
  return ["anilist", "lists", userId] as const;
}

function entryKey(userId: number | undefined, mediaId: number): EntryQueryKey {
  return ["anilist", "entry", userId, mediaId] as const;
}

let mutationSeqCounter = 0;
const mutationSeqByClient = new WeakMap<QueryClient, Map<string, number>>();

function getSeqMap(queryClient: QueryClient): Map<string, number> {
  let map = mutationSeqByClient.get(queryClient);
  if (!map) {
    map = new Map();
    mutationSeqByClient.set(queryClient, map);
  }
  return map;
}

function entrySeqKeys(
  userId: number | undefined,
  entryId: number | undefined,
  mediaId: number | undefined,
): string[] {
  const keys: string[] = [];
  const scope = userId ?? "anon";
  if (entryId != null) keys.push(`entry:${scope}:${entryId}`);
  if (mediaId != null) keys.push(`media:${scope}:${mediaId}`);
  return keys;
}

function claimMutationToken(queryClient: QueryClient, keys: string[]): number {
  const token = ++mutationSeqCounter;
  const map = getSeqMap(queryClient);
  for (const key of keys) map.set(key, token);
  return token;
}

function isLatestMutation(
  queryClient: QueryClient,
  keys: string[],
  token: number,
): boolean {
  const map = getSeqMap(queryClient);
  for (const key of keys) {
    const current = map.get(key);
    if (current != null && current > token) return false;
  }
  return true;
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function shouldReconcileError(err: unknown): boolean {
  return err instanceof AniListError && err.status !== 429 && isOnline();
}

function reconcileOnError(
  queryClient: QueryClient,
  userId: number | undefined,
  mediaId: number | undefined,
): void {
  void queryClient.invalidateQueries({ queryKey: listsKey(userId) });
  if (mediaId != null) {
    void queryClient.invalidateQueries({ queryKey: entryKey(userId, mediaId) });
  }
}

function findMediaIdInEntryCache(
  queryClient: QueryClient,
  userId: number | undefined,
  entryId: number,
): number | undefined {
  const entries = queryClient.getQueriesData<MediaListEntry | null>({
    queryKey: ["anilist", "entry", userId],
  });
  for (const [, entry] of entries) {
    if (entry && entry.id === entryId) return entry.mediaId;
  }
  return undefined;
}

export function useAnimeLists() {
  const { token, viewer, isLocal } = useAuth();
  const userId = viewer?.id;
  const queryClient = useQueryClient();
  const [cachePlaceholder, setCachePlaceholder] = useState<AnimeListsData | undefined>();

  // A local list's show snapshots (airing times, new episodes) refresh in the
  // background from the public catalogue; the list itself never leaves here.
  useEffect(() => {
    if (!isLocal || !userId) return;
    let cancelled = false;
    void refreshLocalMedia(userId)
      .then((changed) => {
        if (changed && !cancelled) void queryClient.invalidateQueries({ queryKey: listsKey(userId) });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isLocal, userId, queryClient]);

  useEffect(() => {
    if (!userId || isLocal) {
      setCachePlaceholder(undefined);
      return;
    }
    let cancelled = false;
    void getListCache(userId).then((snap) => {
      if (cancelled || !snap) return;
      setCachePlaceholder({
        collection: snap.collection,
        fromCache: true,
        cachedAt: snap.cachedAt,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [userId, isLocal]);

  return useQuery({
    queryKey: listsKey(userId),
    queryFn: async (): Promise<AnimeListsData> => {
      if (isLocal) {
        return { collection: await getLocalCollection(userId!, viewer!.name), fromCache: false, cachedAt: null };
      }
      try {
        const collection = await fetchAnimeListCollection(token!, userId!);
        await setListCache(userId!, collection);
        return { collection, fromCache: false, cachedAt: null };
      } catch (err) {
        const snap = await getListCache(userId!);
        if (snap) {
          return {
            collection: snap.collection,
            fromCache: true,
            cachedAt: snap.cachedAt,
          };
        }
        throw err;
      }
    },
    enabled: Boolean((token || isLocal) && userId),
    staleTime: 30_000,
    placeholderData: cachePlaceholder,
  });
}

export function useEntriesByStatus() {
  const query = useAnimeLists();
  const byStatus = new Map<MediaListStatus, MediaListEntry[]>();
  for (const status of STATUS_ORDER) byStatus.set(status, []);

  for (const group of query.data?.collection.lists ?? []) {
    for (const entry of group.entries) {
      const bucket = byStatus.get(entry.status) ?? [];
      if (!bucket.some((e) => e.id === entry.id)) bucket.push(entry);
      byStatus.set(entry.status, bucket);
    }
  }

  for (const [status, entries] of byStatus) {
    entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    byStatus.set(status, entries);
  }

  const fromCache = Boolean(query.data?.fromCache) || query.isPlaceholderData;

  return {
    ...query,
    byStatus,
    statusOrder: STATUS_ORDER,
    fromCache,
    cachedAt: query.data?.cachedAt ?? null,
  };
}

/** Every list entry once (custom lists can repeat an entry across groups). */
export function useAllEntries() {
  const query = useEntriesByStatus();
  const all = useMemo(
    () => query.statusOrder.flatMap((s) => query.byStatus.get(s) ?? []),
    // byStatus is rebuilt from query.data on every render; key off the data instead.
    [query.data],
  );
  return { ...query, all };
}

/** "+1 episode": completes the entry on its final episode, Planning → Watching on the first. */
export function useBumpProgress() {
  const save = useSaveListEntry();
  const bump = useCallback(
    async (entry: MediaListEntry) => {
      const total = entry.media.episodes;
      const next = total != null ? Math.min(entry.progress + 1, total) : entry.progress + 1;
      const completed = total != null && next >= total;
      await save.mutateAsync({
        id: entry.id,
        mediaId: entry.mediaId,
        progress: next,
        status: completed ? "COMPLETED" : entry.status === "PLANNING" ? "CURRENT" : entry.status,
      });
    },
    [save],
  );
  return { bump, isPending: save.isPending };
}

/** Search & browse with infinite paging. Filters are the query key, so each view caches separately. */
export function useBrowseAnime(filters: BrowseFilters) {
  const { token } = useAuth();
  return useInfiniteQuery({
    queryKey: ["anilist", "browse", filters],
    queryFn: ({ pageParam }) => browseAnime(token, filters, pageParam),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasNextPage ? last.page + 1 : undefined),
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Every AniList genre and tag — changes rarely, so cache for the session. */
export function useCatalogue() {
  return useQuery({
    queryKey: ["anilist", "catalogue"],
    queryFn: fetchCatalogue,
    staleTime: Infinity,
    gcTime: Infinity,
  });
}

/** Banner art for the Search category tiles. Decorative — tiles fall back to a colour. */
export function useCategoryArt() {
  const { token } = useAuth();
  return useQuery({
    queryKey: ["anilist", "category-art"],
    queryFn: () => fetchCategoryArt([...GENRE_TILES, ...THEME_TILES], token),
    staleTime: 24 * 60 * 60_000,
    retry: false,
  });
}

/** Trending artwork (onboarding, empty Home). Decorative — never retried or surfaced as an error. */
export function useTrendingCovers() {
  // Also shown on the phone's pairing screen, which sits outside AuthProvider.
  const token = useOptionalAuth()?.token ?? null;
  return useQuery({
    queryKey: ["anilist", "trending-covers", Boolean(token)],
    queryFn: () => fetchTrendingCovers(token),
    staleTime: 60 * 60_000,
    retry: false,
  });
}

/** Trending shows that are airing right now (Home carousel). Refreshes every half hour. */
export function useHotAiring() {
  const { token } = useAuth();
  return useQuery({
    queryKey: ["anilist", "hot-airing"],
    queryFn: () => fetchHotAiring(token),
    staleTime: 30 * 60_000,
  });
}

export function useMedia(mediaId: number) {
  const { token } = useAuth();
  return useQuery({
    queryKey: ["anilist", "media", mediaId],
    queryFn: () => fetchMediaById(token, mediaId),
    enabled: Number.isFinite(mediaId) && mediaId > 0,
    staleTime: 60_000,
  });
}

export function useEntryForMedia(mediaId: number) {
  const { token, viewer, isLocal } = useAuth();
  return useQuery({
    queryKey: ["anilist", "entry", viewer?.id, mediaId],
    queryFn: () => (isLocal ? getLocalEntry(viewer!.id, mediaId) : fetchEntryForMedia(token!, viewer!.id, mediaId)),
    enabled: Boolean((token || isLocal) && viewer?.id && mediaId > 0),
    staleTime: 30_000,
  });
}

export function useSaveListEntry() {
  const { token, viewer, isLocal } = useAuth();
  const queryClient = useQueryClient();
  const userId = viewer?.id;

  return useMutation({
    mutationFn: (input: SaveListInput) =>
      isLocal
        ? // A show page's data saves the lookup when adding a new show.
          saveLocalEntry(userId!, input, input.mediaId ? queryClient.getQueryData<Media>(["anilist", "media", input.mediaId]) : null)
        : saveMediaListEntry(token!, input),
    onMutate: async (input) => {
      const listsKeyFull = listsKey(userId);
      await queryClient.cancelQueries({ queryKey: listsKeyFull });

      const prevLists = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      const mediaId = input.mediaId ?? findMediaIdInCollection(prevLists, input.id);
      const entryKeyFull = mediaId != null ? entryKey(userId, mediaId) : undefined;
      if (entryKeyFull) {
        await queryClient.cancelQueries({ queryKey: entryKeyFull });
      }

      const seqKeys = entrySeqKeys(userId, input.id, mediaId);
      const seqToken = claimMutationToken(queryClient, seqKeys);

      const prevEntry = entryKeyFull
        ? queryClient.getQueryData<MediaListEntry | null>(entryKeyFull)
        : undefined;

      const optimisticPatch: Partial<MediaListEntry> = {
        ...(input.status != null ? { status: input.status } : {}),
        ...(input.progress != null ? { progress: input.progress } : {}),
        ...(input.score != null ? { score: input.score } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updatedAt: Math.floor(Date.now() / 1000),
      };

      if (prevLists) {
        queryClient.setQueryData(
          listsKeyFull,
          patchCollectionEntry(prevLists, input.id, mediaId, optimisticPatch),
        );
      }

      if (entryKeyFull && prevEntry) {
        queryClient.setQueryData(entryKeyFull, { ...prevEntry, ...optimisticPatch });
      }

      return {
        prevLists,
        prevEntry,
        listsKeyFull,
        entryKeyFull,
        mediaId,
        seqKeys,
        seqToken,
      };
    },
    onError: (err, _input, ctx) => {
      if (ctx) {
        if (isLatestMutation(queryClient, ctx.seqKeys, ctx.seqToken)) {
          if (ctx.prevLists) queryClient.setQueryData(ctx.listsKeyFull, ctx.prevLists);
          if (ctx.entryKeyFull && ctx.prevEntry !== undefined) {
            queryClient.setQueryData(ctx.entryKeyFull, ctx.prevEntry);
          }
        }
      }
      if (shouldReconcileError(err)) {
        reconcileOnError(queryClient, userId, ctx?.mediaId);
      }
    },
    onSuccess: (serverEntry, input, ctx) => {
      const mid = serverEntry.mediaId ?? ctx?.mediaId ?? input.mediaId;
      const checkKeys = entrySeqKeys(userId, serverEntry.id ?? input.id, mid);
      if (ctx && !isLatestMutation(queryClient, checkKeys, ctx.seqToken)) {
        return;
      }

      const listsKeyFull = listsKey(userId);
      const current = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      let updated: AnimeListsData | undefined = current;
      if (current) {
        updated = patchCollectionEntry(current, serverEntry.id, mid, {}, serverEntry);
        queryClient.setQueryData(listsKeyFull, updated);
      }
      if (mid != null) {
        queryClient.setQueryData(entryKey(userId, mid), serverEntry);
      }
      // Refresh durable cache in background (a local list is its own store)
      if (userId && !isLocal && updated?.collection) {
        void setListCache(userId, updated.collection);
      }
    },
  });
}

export function useDeleteListEntry() {
  const { token, viewer, isLocal } = useAuth();
  const queryClient = useQueryClient();
  const userId = viewer?.id;

  return useMutation({
    mutationFn: (id: number) => (isLocal ? deleteLocalEntry(userId!, id) : deleteMediaListEntry(token!, id)),
    onMutate: async (id) => {
      const listsKeyFull = listsKey(userId);
      await queryClient.cancelQueries({ queryKey: listsKeyFull });

      const prevLists = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      const mediaId =
        findMediaIdInCollection(prevLists, id) ??
        findMediaIdInEntryCache(queryClient, userId, id);
      const entryKeyFull = mediaId != null ? entryKey(userId, mediaId) : undefined;
      if (entryKeyFull) {
        await queryClient.cancelQueries({ queryKey: entryKeyFull });
      }

      const seqKeys = entrySeqKeys(userId, id, mediaId);
      const seqToken = claimMutationToken(queryClient, seqKeys);

      const prevEntry = entryKeyFull
        ? queryClient.getQueryData<MediaListEntry | null>(entryKeyFull)
        : undefined;

      if (prevLists) {
        queryClient.setQueryData(listsKeyFull, removeCollectionEntry(prevLists, id));
      }
      if (entryKeyFull) {
        queryClient.setQueryData(entryKeyFull, null);
      }

      return {
        prevLists,
        prevEntry,
        listsKeyFull,
        entryKeyFull,
        mediaId,
        seqKeys,
        seqToken,
      };
    },
    onError: (err, _id, ctx) => {
      if (ctx) {
        if (isLatestMutation(queryClient, ctx.seqKeys, ctx.seqToken)) {
          if (ctx.prevLists) queryClient.setQueryData(ctx.listsKeyFull, ctx.prevLists);
          if (ctx.entryKeyFull) {
            if (ctx.prevEntry !== undefined) {
              queryClient.setQueryData(ctx.entryKeyFull, ctx.prevEntry);
            } else {
              queryClient.removeQueries({ queryKey: ctx.entryKeyFull, exact: true });
            }
          }
        }
      }
      if (shouldReconcileError(err)) {
        reconcileOnError(queryClient, userId, ctx?.mediaId);
      }
    },
    onSuccess: (_deleted, id, ctx) => {
      if (ctx && !isLatestMutation(queryClient, ctx.seqKeys, ctx.seqToken)) {
        return;
      }

      const listsKeyFull = listsKey(userId);
      const current = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      let updated: AnimeListsData | undefined = current;
      if (current) {
        updated = removeCollectionEntry(current, id);
        queryClient.setQueryData(listsKeyFull, updated);
      }
      if (ctx?.entryKeyFull) {
        queryClient.setQueryData(ctx.entryKeyFull, null);
      }
      if (userId && !isLocal && updated?.collection) {
        void setListCache(userId, updated.collection);
      }
    },
  });
}
