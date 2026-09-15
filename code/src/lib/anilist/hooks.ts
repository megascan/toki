import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteMediaListEntry,
  fetchAnimeListCollection,
  fetchEntryForMedia,
  fetchMediaById,
  saveMediaListEntry,
  searchAnime,
  type SaveListInput,
} from "@/lib/anilist/api";
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import type {
  MediaListCollection,
  MediaListEntry,
  MediaListStatus,
} from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";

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

export function useAnimeLists() {
  const { token, viewer } = useAuth();
  const userId = viewer?.id;
  const [cachePlaceholder, setCachePlaceholder] = useState<AnimeListsData | undefined>();

  useEffect(() => {
    if (!userId) {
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
  }, [userId]);

  return useQuery({
    queryKey: listsKey(userId),
    queryFn: async (): Promise<AnimeListsData> => {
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
    enabled: Boolean(token && userId),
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

export function useSearchAnime(search: string) {
  const { token } = useAuth();
  return useQuery({
    queryKey: ["anilist", "search", search.trim()],
    queryFn: () => searchAnime(token, search.trim()),
    enabled: search.trim().length >= 2,
    staleTime: 60_000,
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
  const { token, viewer } = useAuth();
  return useQuery({
    queryKey: ["anilist", "entry", viewer?.id, mediaId],
    queryFn: () => fetchEntryForMedia(token!, viewer!.id, mediaId),
    enabled: Boolean(token && viewer?.id && mediaId > 0),
    staleTime: 30_000,
  });
}

export function useSaveListEntry() {
  const { token, viewer } = useAuth();
  const queryClient = useQueryClient();
  const userId = viewer?.id;

  return useMutation({
    mutationFn: (input: SaveListInput) => saveMediaListEntry(token!, input),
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
      // Refresh durable cache in background
      if (userId) {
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
  const { token, viewer } = useAuth();
  const queryClient = useQueryClient();
  const userId = viewer?.id;

  return useMutation({
    mutationFn: (id: number) => deleteMediaListEntry(token!, id),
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
