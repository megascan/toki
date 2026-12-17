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
import { AniListError } from "@/lib/anilist/client";
import {
  GENRE_TILES,
  THEME_TILES,
  browseAnime,
  fetchCatalogue,
  fetchCategoryArt,
  type BrowseFilters,
} from "@/lib/anilist/browse";
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import type {
  Media,
  MediaListCollection,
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

function patchCollectionEntry(
  data: AnimeListsData | undefined,
  entryId: number | undefined,
  mediaId: number | undefined,
  patch: Partial<MediaListEntry>,
  serverEntry?: MediaListEntry,
): AnimeListsData | undefined {
  if (!data) return data;
  const lists = data.collection.lists.map((group) => {
    let entries = group.entries.map((e) => {
      const match =
        (entryId != null && e.id === entryId) ||
        (mediaId != null && e.mediaId === mediaId);
      if (!match) return e;
      if (serverEntry) return { ...serverEntry, media: serverEntry.media ?? e.media };
      return { ...e, ...patch, media: e.media };
    });

    // New entry (add from search) — only when we have a full server entry
    if (
      serverEntry &&
      mediaId != null &&
      !group.entries.some((e) => e.mediaId === mediaId || e.id === serverEntry.id) &&
      group.name &&
      !group.isCustomList
    ) {
      // AniList groups by status name; match loosely
      const statusName = (serverEntry.status || "").toLowerCase();
      const groupName = group.name.toLowerCase();
      if (
        groupName.includes(statusName) ||
        (serverEntry.status === "CURRENT" && groupName.includes("watching")) ||
        (serverEntry.status === "PLANNING" && groupName.includes("plan")) ||
        (serverEntry.status === "COMPLETED" && groupName.includes("complet"))
      ) {
        entries = [serverEntry, ...entries];
      }
    }

    return { ...group, entries };
  });

  return {
    ...data,
    collection: { ...data.collection, lists },
    fromCache: false,
  };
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

export async function fetchAnimeListsWithFallback(
  token: string,
  userId: number,
  deps: {
    fetchCollection?: typeof fetchAnimeListCollection;
    readCache?: typeof getListCache;
    writeCache?: typeof setListCache;
  } = {},
): Promise<AnimeListsData> {
  const fetchCollection = deps.fetchCollection ?? fetchAnimeListCollection;
  const readCache = deps.readCache ?? getListCache;
  const writeCache = deps.writeCache ?? setListCache;
  try {
    const collection = await fetchCollection(token, userId);
    await writeCache(userId, collection);
    return { collection, fromCache: false, cachedAt: null };
  } catch (err) {
    if (err instanceof AniListError && err.status === 401) {
      throw err;
    }
    const snap = await readCache(userId);
    if (snap) {
      return {
        collection: snap.collection,
        fromCache: true,
        cachedAt: snap.cachedAt,
      };
    }
    throw err;
  }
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
      return fetchAnimeListsWithFallback(token!, userId!);
    },
    enabled: Boolean((token || isLocal) && userId),
    retry: (failureCount, error) => !(error instanceof AniListError && error.status === 401) && failureCount < 3,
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
      if (prevLists) {
        queryClient.setQueryData(listsKeyFull, removeCollectionEntry(prevLists, id));
      }
      return { prevLists, listsKeyFull };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prevLists) queryClient.setQueryData(ctx.listsKeyFull, ctx.prevLists);
    },
    onSettled: async () => {
      void queryClient.invalidateQueries({ queryKey: ["anilist", "lists"] });
      void queryClient.invalidateQueries({ queryKey: ["anilist", "entry"] });
    },
  });
}
