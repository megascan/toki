import { useCallback, useEffect, useMemo, useState } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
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
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import type {
  Media,
  MediaListCollection,
  MediaListEntry,
  MediaListGroup,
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

/** Query payload: live collection plus cache provenance for offline UI. */
export type AnimeListsData = {
  collection: MediaListCollection;
  /** True when this payload came from durable local cache after a network failure (or as placeholder). */
  fromCache: boolean;
  cachedAt: number | null;
};

type ListsQueryKey = readonly ["anilist", "lists", number | undefined];

function listsKey(userId: number | undefined): ListsQueryKey {
  return ["anilist", "lists", userId] as const;
}

const CANONICAL_GROUP_NAME: Record<MediaListStatus, string> = {
  CURRENT: "Watching",
  REPEATING: "Rewatching",
  PLANNING: "Planning",
  COMPLETED: "Completed",
  PAUSED: "Paused",
  DROPPED: "Dropped",
};

function findCanonicalGroupIndex(
  lists: MediaListGroup[],
  status: MediaListStatus,
  mediaFormat: string | null | undefined,
  preferredIndex: number,
): number {
  if (preferredIndex >= 0 && preferredIndex < lists.length && !lists[preferredIndex].isCustomList) {
    return preferredIndex;
  }

  const canonicalLower = CANONICAL_GROUP_NAME[status].toLowerCase();
  const exactIdx = lists.findIndex(
    (g) => !g.isCustomList && !g.isSplitCompletedList && g.name.trim().toLowerCase() === canonicalLower,
  );
  if (exactIdx >= 0) return exactIdx;

  if (status === "COMPLETED") {
    const plainCompletedIdx = lists.findIndex(
      (g) => !g.isCustomList && !g.isSplitCompletedList && g.name.toLowerCase().includes("complet"),
    );
    if (plainCompletedIdx >= 0) return plainCompletedIdx;

    if (mediaFormat) {
      const formatToken = mediaFormat.replace(/_/g, " ").toLowerCase();
      const formatIdx = lists.findIndex(
        (g) =>
          !g.isCustomList &&
          (g.isSplitCompletedList || g.name.toLowerCase().includes("complet")) &&
          g.name.toLowerCase().includes(formatToken),
      );
      if (formatIdx >= 0) return formatIdx;
    }

    const splitIdx = lists.findIndex(
      (g) => !g.isCustomList && (g.isSplitCompletedList || g.name.toLowerCase().includes("complet")),
    );
    if (splitIdx >= 0) return splitIdx;
    return -1;
  }

  return lists.findIndex((g) => {
    if (g.isCustomList) return false;
    const name = g.name.trim().toLowerCase();
    switch (status) {
      case "CURRENT":
        return name === "current" || (name.includes("watching") && !name.includes("rewatch"));
      case "REPEATING":
        return name === "repeating" || name.includes("rewatch") || name.includes("repeat");
      case "PLANNING":
        return name.includes("plan");
      case "PAUSED":
        return name.includes("paus");
      case "DROPPED":
        return name.includes("drop");
    }
  });
}

export function patchCollectionEntry(
  data: AnimeListsData | undefined,
  entryId: number | undefined,
  mediaId: number | undefined,
  patch: Partial<MediaListEntry>,
  serverEntry?: MediaListEntry,
): AnimeListsData | undefined {
  if (!data) return data;

  const isMatch = (e: MediaListEntry) =>
    (entryId != null && e.id === entryId) ||
    (mediaId != null && e.mediaId === mediaId) ||
    (serverEntry != null && (e.id === serverEntry.id || e.mediaId === serverEntry.mediaId));

  let existing: MediaListEntry | undefined;
  let originalNonCustomIdx = -1;
  for (let i = 0; i < data.collection.lists.length; i++) {
    const group = data.collection.lists[i];
    const found = group.entries.find(isMatch);
    if (found) {
      if (!existing) existing = found;
      if (!group.isCustomList && originalNonCustomIdx === -1) {
        originalNonCustomIdx = i;
      }
    }
  }

  if (!serverEntry && !existing) return data;

  const updated: MediaListEntry = serverEntry
    ? { ...serverEntry, media: serverEntry.media ?? existing!.media }
    : { ...existing!, ...patch, media: existing!.media };

  // Keep custom lists intact (updating matching entries in place),
  // and remove matching entries from all non-custom groups before reinserting.
  const lists = data.collection.lists.map((group) => {
    if (group.isCustomList) {
      return {
        ...group,
        entries: group.entries.map((e) => (isMatch(e) ? updated : e)),
      };
    }
    return {
      ...group,
      entries: group.entries.filter((e) => !isMatch(e)),
    };
  });

  const sameStatus = existing != null && existing.status === updated.status;
  const targetIdx = findCanonicalGroupIndex(
    lists,
    updated.status,
    updated.media?.format,
    sameStatus ? originalNonCustomIdx : -1,
  );

  if (targetIdx >= 0) {
    lists[targetIdx] = {
      ...lists[targetIdx],
      entries: [updated, ...lists[targetIdx].entries],
    };
  } else {
    lists.push({
      name: CANONICAL_GROUP_NAME[updated.status],
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [updated],
    });
  }

  return {
    ...data,
    collection: { ...data.collection, lists },
    fromCache: false,
  };
}

function findEntryInCollection(collection: MediaListCollection, mediaId: number): MediaListEntry | null {
  for (const group of collection.lists) {
    const found = group.entries.find((e) => e.mediaId === mediaId);
    if (found) return found;
  }
  return null;
}

function removeCollectionEntry(
  data: AnimeListsData | undefined,
  entryId: number,
): AnimeListsData | undefined {
  if (!data) return data;
  return {
    ...data,
    collection: {
      ...data.collection,
      lists: data.collection.lists.map((g) => ({
        ...g,
        entries: g.entries.filter((e) => e.id !== entryId),
      })),
    },
    fromCache: false,
  };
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
  const { token, viewer } = useAuth();
  const queryKey = filters.onList
    ? (["anilist", "browse", filters, viewer?.id ?? null] as const)
    : (["anilist", "browse", filters] as const);
  return useInfiniteQuery({
    queryKey,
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
  const queryClient = useQueryClient();
  const userId = viewer?.id;
  return useQuery({
    queryKey: ["anilist", "entry", userId, mediaId],
    queryFn: async () => {
      if (isLocal) return getLocalEntry(userId!, mediaId);
      try {
        return await fetchEntryForMedia(token!, userId!, mediaId);
      } catch (err) {
        if (err instanceof AniListError && (err.status === 401 || err.status === 403)) {
          throw err;
        }
        const memCollection = queryClient.getQueryData<AnimeListsData>(listsKey(userId))?.collection;
        if (memCollection) {
          return findEntryInCollection(memCollection, mediaId);
        }
        const snap = await getListCache(userId!);
        if (snap) {
          return findEntryInCollection(snap.collection, mediaId);
        }
        throw err;
      }
    },
    enabled: Boolean((token || isLocal) && userId && mediaId > 0),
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
      await queryClient.cancelQueries({ queryKey: ["anilist", "lists"] });
      await queryClient.cancelQueries({ queryKey: ["anilist", "entry"] });

      const listsKeyFull = listsKey(userId);
      const prevLists = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      const entryKey = ["anilist", "entry", userId, input.mediaId] as const;
      const prevEntry = input.mediaId
        ? queryClient.getQueryData<MediaListEntry | null>(entryKey)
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
          patchCollectionEntry(prevLists, input.id, input.mediaId, optimisticPatch),
        );
      }

      if (input.mediaId != null && prevEntry) {
        queryClient.setQueryData(entryKey, { ...prevEntry, ...optimisticPatch });
      }

      return { prevLists, prevEntry, listsKeyFull, entryKey, mediaId: input.mediaId };
    },
    onError: (_err, _input, ctx) => {
      if (!ctx) return;
      if (ctx.prevLists) queryClient.setQueryData(ctx.listsKeyFull, ctx.prevLists);
      if (ctx.mediaId != null && ctx.prevEntry !== undefined) {
        queryClient.setQueryData(ctx.entryKey, ctx.prevEntry);
      }
    },
    onSuccess: (serverEntry, input) => {
      const listsKeyFull = listsKey(userId);
      const current = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      if (current) {
        queryClient.setQueryData(
          listsKeyFull,
          patchCollectionEntry(current, serverEntry.id, serverEntry.mediaId, {}, serverEntry),
        );
      }
      if (serverEntry.mediaId || input.mediaId) {
        const mid = serverEntry.mediaId ?? input.mediaId!;
        queryClient.setQueryData(["anilist", "entry", userId, mid], serverEntry);
      }
      // Refresh durable cache in background (a local list is its own store)
      if (userId && !isLocal) {
        const data = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
        if (data?.collection) void setListCache(userId, data.collection);
      }
    },
    onSettled: async () => {
      // Soft reconcile — don't block UI
      void queryClient.invalidateQueries({ queryKey: ["anilist", "lists"] });
      void queryClient.invalidateQueries({ queryKey: ["anilist", "entry"] });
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
      await queryClient.cancelQueries({ queryKey: ["anilist", "lists"] });
      await queryClient.cancelQueries({ queryKey: ["anilist", "entry"] });
      const listsKeyFull = listsKey(userId);
      const prevLists = queryClient.getQueryData<AnimeListsData>(listsKeyFull);

      let mediaId: number | undefined;
      if (prevLists) {
        for (const group of prevLists.collection.lists) {
          const found = group.entries.find((e) => e.id === id);
          if (found) {
            mediaId = found.mediaId;
            break;
          }
        }
        queryClient.setQueryData(listsKeyFull, removeCollectionEntry(prevLists, id));
      }

      if (mediaId == null && userId != null) {
        const entryQueries = queryClient.getQueriesData<MediaListEntry | null>({
          queryKey: ["anilist", "entry", userId],
        });
        for (const [, entry] of entryQueries) {
          if (entry && entry.id === id) {
            mediaId = entry.mediaId;
            break;
          }
        }
      }

      const entryKey = mediaId != null ? (["anilist", "entry", userId, mediaId] as const) : undefined;
      const prevEntry = entryKey ? queryClient.getQueryData<MediaListEntry | null>(entryKey) : undefined;
      if (entryKey) {
        queryClient.setQueryData(entryKey, null);
      }

      return { prevLists, listsKeyFull, entryKey, prevEntry };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prevLists) queryClient.setQueryData(ctx.listsKeyFull, ctx.prevLists);
      if (ctx?.entryKey && ctx.prevEntry !== undefined) {
        queryClient.setQueryData(ctx.entryKey, ctx.prevEntry);
      }
    },
    onSuccess: (_deleted, id, ctx) => {
      const listsKeyFull = ctx?.listsKeyFull ?? listsKey(userId);
      const current = queryClient.getQueryData<AnimeListsData>(listsKeyFull);
      const next = current ? removeCollectionEntry(current, id) : undefined;
      if (next) {
        queryClient.setQueryData(listsKeyFull, next);
      }
      if (ctx?.entryKey) {
        queryClient.setQueryData(ctx.entryKey, null);
      }
      if (userId && !isLocal) {
        if (next?.collection) {
          void setListCache(userId, next.collection);
        } else {
          void getListCache(userId).then((snap) => {
            if (!snap) return;
            const patched = removeCollectionEntry(
              { collection: snap.collection, fromCache: true, cachedAt: snap.cachedAt },
              id,
            );
            if (patched?.collection) void setListCache(userId, patched.collection);
          });
        }
      }
    },
    onSettled: async () => {
      void queryClient.invalidateQueries({ queryKey: ["anilist", "lists"] });
      void queryClient.invalidateQueries({ queryKey: ["anilist", "entry"] });
    },
  });
}
