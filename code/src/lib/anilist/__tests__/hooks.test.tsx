import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListCollection, MediaListEntry } from "@/lib/anilist/types";

const mockAuth = {
  token: "test-token" as string | null,
  viewer: { id: 42, name: "Alice", avatar: { large: null, medium: null } } as {
    id: number;
    name: string;
    avatar: { large: null; medium: null };
  } | null,
  isLocal: false,
};

const mockFetchAnimeListCollection = vi.fn<(...args: unknown[]) => Promise<MediaListCollection>>();
const mockSaveMediaListEntry = vi.fn<(...args: unknown[]) => Promise<MediaListEntry>>();
const mockDeleteMediaListEntry = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockGetListCache = vi.fn();
const mockSetListCache = vi.fn();
const mockGetLocalCollection = vi.fn();
const mockSaveLocalEntry = vi.fn();
const mockDeleteLocalEntry = vi.fn();
const mockRefreshLocalMedia = vi.fn();

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockAuth,
  useOptionalAuth: () => mockAuth,
}));

vi.mock("@/lib/anilist/api", () => ({
  MEDIA_FIELDS: "id",
  fetchAnimeListCollection: (...args: unknown[]) => mockFetchAnimeListCollection(...args),
  saveMediaListEntry: (...args: unknown[]) => mockSaveMediaListEntry(...args),
  deleteMediaListEntry: (...args: unknown[]) => mockDeleteMediaListEntry(...args),
  fetchEntryForMedia: vi.fn(),
  fetchHotAiring: vi.fn(),
  fetchMediaById: vi.fn(),
  fetchTrendingCovers: vi.fn(),
}));

vi.mock("@/lib/anilist/list-cache", () => ({
  getListCache: (...args: unknown[]) => mockGetListCache(...args),
  setListCache: (...args: unknown[]) => mockSetListCache(...args),
}));

vi.mock("@/lib/local-list", () => ({
  getLocalCollection: (...args: unknown[]) => mockGetLocalCollection(...args),
  getLocalEntry: vi.fn(),
  saveLocalEntry: (...args: unknown[]) => mockSaveLocalEntry(...args),
  deleteLocalEntry: (...args: unknown[]) => mockDeleteLocalEntry(...args),
  refreshLocalMedia: (...args: unknown[]) => mockRefreshLocalMedia(...args),
}));

import {
  useAllEntries,
  useAnimeLists,
  useBumpProgress,
  useDeleteListEntry,
  useSaveListEntry,
} from "@/lib/anilist/hooks";

function makeMedia(id: number, episodes: number | null = 12): Media {
  return {
    id,
    idMal: id + 100,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 80,
    meanScore: 80,
    season: "SPRING",
    seasonYear: 2025,
    title: { romaji: `Anime ${id}`, english: `Anime ${id}`, native: null, userPreferred: `Anime ${id}` },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
  };
}

function makeEntry(id: number, overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  return {
    id,
    mediaId: id,
    status: "CURRENT",
    score: 8,
    progress: 3,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1000 + id,
    startedAt: null,
    completedAt: null,
    media: makeMedia(id),
    ...overrides,
  };
}

function makeCollection(entries: MediaListEntry[]): MediaListCollection {
  return {
    user: { id: 42, name: "Alice", avatar: { large: null, medium: null } },
    lists: [
      { name: "Watching", isCustomList: false, isSplitCompletedList: false, entries },
      { name: "Custom Favs", isCustomList: true, isSplitCompletedList: false, entries: entries.slice(0, 1) },
    ],
  };
}

function createWrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("anilist/hooks", () => {
  beforeEach(() => {
    mockAuth.token = "test-token";
    mockAuth.viewer = { id: 42, name: "Alice", avatar: { large: null, medium: null } };
    mockAuth.isLocal = false;
    mockFetchAnimeListCollection.mockReset();
    mockSaveMediaListEntry.mockReset();
    mockDeleteMediaListEntry.mockReset();
    mockGetListCache.mockReset().mockResolvedValue(null);
    mockSetListCache.mockReset().mockResolvedValue(undefined);
    mockGetLocalCollection.mockReset();
    mockSaveLocalEntry.mockReset();
    mockDeleteLocalEntry.mockReset();
    mockRefreshLocalMedia.mockReset().mockResolvedValue(false);
  });

  it("useAnimeLists fetches live collection, caches it, and falls back to durable cache on error", async () => {
    const col = makeCollection([makeEntry(1)]);
    mockFetchAnimeListCollection.mockResolvedValueOnce(col);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useAnimeLists(), { wrapper: createWrapper(client) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.fromCache).toBe(false);
    expect(mockSetListCache).toHaveBeenCalledWith(42, col);

    // Offline fallback path
    const cachedAt = 1_700_000_000_000;
    mockFetchAnimeListCollection.mockRejectedValueOnce(new Error("offline"));
    mockGetListCache.mockResolvedValue({ collection: col, cachedAt });

    const offlineClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result: offline } = renderHook(() => useAnimeLists(), { wrapper: createWrapper(offlineClient) });

    await waitFor(() => expect(offline.current.isSuccess).toBe(true));
    expect(offline.current.data).toEqual({ collection: col, fromCache: true, cachedAt });
  });

  it("useAllEntries deduplicates entries across custom lists and sorts by updatedAt descending", async () => {
    const e1 = makeEntry(1, { updatedAt: 100 });
    const e2 = makeEntry(2, { updatedAt: 500 });
    mockFetchAnimeListCollection.mockResolvedValueOnce(makeCollection([e1, e2]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useAllEntries(), { wrapper: createWrapper(client) });

    await waitFor(() => expect(result.current.all).toHaveLength(2));
    expect(result.current.all.map((e) => e.id)).toEqual([2, 1]);
  });

  it("useSaveListEntry applies optimistic updates and rolls back on failure", async () => {
    const initial = makeEntry(10, { progress: 4 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["anilist", "lists", 42], {
      collection: makeCollection([initial]),
      fromCache: false,
      cachedAt: null,
    });
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([initial]));

    let rejectSave!: (err: Error) => void;
    mockSaveMediaListEntry.mockImplementationOnce(
      () => new Promise<MediaListEntry>((_res, rej) => (rejectSave = rej)),
    );

    const { result } = renderHook(() => useSaveListEntry(), { wrapper: createWrapper(client) });

    let pending!: Promise<MediaListEntry>;
    act(() => {
      pending = result.current.mutateAsync({ id: 10, mediaId: 10, progress: 5 });
    });

    await waitFor(() => {
      const data = client.getQueryData<{ collection: MediaListCollection }>(["anilist", "lists", 42]);
      expect(data?.collection.lists[0].entries[0].progress).toBe(5);
    });

    rejectSave(new Error("server 500"));
    await expect(pending).rejects.toThrow("server 500");

    const rolledBack = client.getQueryData<{ collection: MediaListCollection }>(["anilist", "lists", 42]);
    expect(rolledBack?.collection.lists[0].entries[0].progress).toBe(4);
  });

  it("useBumpProgress transitions PLANNING -> CURRENT and completes on final episode in local mode", async () => {
    mockAuth.token = null;
    mockAuth.isLocal = true;
    mockAuth.viewer = { id: -1, name: "Local", avatar: { large: null, medium: null } };

    const planning = makeEntry(11, { status: "PLANNING", progress: 0, media: makeMedia(11, 12) });
    const penultimate = makeEntry(12, { status: "CURRENT", progress: 11, media: makeMedia(12, 12) });
    mockSaveLocalEntry.mockImplementation(async (_uid: number, input: Partial<MediaListEntry>) => ({
      ...planning,
      ...input,
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useBumpProgress(), { wrapper: createWrapper(client) });

    await act(async () => {
      await result.current.bump(planning);
      await result.current.bump(penultimate);
    });

    expect(mockSaveLocalEntry).toHaveBeenNthCalledWith(
      1,
      -1,
      { id: 11, mediaId: 11, progress: 1, status: "CURRENT" },
      undefined,
    );
    expect(mockSaveLocalEntry).toHaveBeenNthCalledWith(
      2,
      -1,
      { id: 12, mediaId: 12, progress: 12, status: "COMPLETED" },
      undefined,
    );
  });

  it("useDeleteListEntry optimistically removes an entry and restores it on error", async () => {
    const initial = makeEntry(20);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["anilist", "lists", 42], {
      collection: makeCollection([initial]),
      fromCache: false,
      cachedAt: null,
    });
    mockFetchAnimeListCollection.mockResolvedValue(makeCollection([initial]));

    let rejectDel!: (err: Error) => void;
    mockDeleteMediaListEntry.mockImplementationOnce(
      () => new Promise<boolean>((_res, rej) => (rejectDel = rej)),
    );

    const { result } = renderHook(() => useDeleteListEntry(), { wrapper: createWrapper(client) });

    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.mutateAsync(20);
    });

    await waitFor(() => {
      const data = client.getQueryData<{ collection: MediaListCollection }>(["anilist", "lists", 42]);
      expect(data?.collection.lists[0].entries).toHaveLength(0);
    });

    rejectDel(new Error("delete failed"));
    await expect(pending).rejects.toThrow("delete failed");

    const restored = client.getQueryData<{ collection: MediaListCollection }>(["anilist", "lists", 42]);
    expect(restored?.collection.lists[0].entries).toHaveLength(1);
  });
});
