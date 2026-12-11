import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AniListError } from "@/lib/anilist/client";
import type { AnimeListsData } from "@/lib/anilist/collection-cache";
import type { Media, MediaListCollection, MediaListEntry } from "@/lib/anilist/types";

const mockAnilistRequest = vi.fn();
const mockGetListCache = vi.fn();
const mockSetListCache = vi.fn();
const mockUseAuth = vi.fn();
const mockSaveLocalEntry = vi.fn();
const mockDeleteLocalEntry = vi.fn();
const mockGetLocalCollection = vi.fn();
const mockGetLocalEntry = vi.fn();
const mockRefreshLocalMedia = vi.fn();

vi.mock("@/lib/anilist/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anilist/client")>();
  return {
    ...actual,
    anilistRequest: (...args: unknown[]) => mockAnilistRequest(...args),
  };
});

vi.mock("@/lib/anilist/list-cache", () => ({
  getListCache: (...args: unknown[]) => mockGetListCache(...args),
  setListCache: (...args: unknown[]) => mockSetListCache(...args),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockUseAuth(),
  useOptionalAuth: () => mockUseAuth(),
}));

vi.mock("@/lib/local-list", () => ({
  saveLocalEntry: (...args: unknown[]) => mockSaveLocalEntry(...args),
  deleteLocalEntry: (...args: unknown[]) => mockDeleteLocalEntry(...args),
  getLocalCollection: (...args: unknown[]) => mockGetLocalCollection(...args),
  getLocalEntry: (...args: unknown[]) => mockGetLocalEntry(...args),
  refreshLocalMedia: (...args: unknown[]) => mockRefreshLocalMedia(...args),
}));

import {
  useAnimeLists,
  useDeleteListEntry,
  useEntryForMedia,
  useSaveListEntry,
} from "@/lib/anilist/hooks";

const USER_ID = 7;

function makeMedia(id: number): Media {
  return {
    id,
    idMal: id + 1000,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 82,
    meanScore: 82,
    season: "SPRING",
    seasonYear: 2025,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id}`,
      native: `番組 ${id}`,
      userPreferred: `Show ${id}`,
    },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: `https://anilist.co/anime/${id}`,
  };
}

function makeEntry(overrides: Partial<MediaListEntry> & { id: number; mediaId: number }): MediaListEntry {
  return {
    status: "CURRENT",
    score: 8,
    progress: 3,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1700000000,
    startedAt: null,
    completedAt: null,
    media: makeMedia(overrides.mediaId),
    ...overrides,
  };
}

function makeCollection(entries: MediaListEntry[]): MediaListCollection {
  return {
    user: { id: USER_ID, name: "Viewer", avatar: { large: null, medium: null } },
    lists: [
      {
        name: "Watching",
        status: "CURRENT",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "CURRENT"),
      },
      {
        name: "Planning",
        status: "PLANNING",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "PLANNING"),
      },
      {
        name: "Completed",
        status: "COMPLETED",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "COMPLETED"),
      },
    ],
  };
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

describe("AniList mutation hooks: authoritative cache patching & error-only reconciliation", () => {
  beforeEach(() => {
    mockGetListCache.mockResolvedValue(null);
    mockSetListCache.mockResolvedValue(undefined);
    mockRefreshLocalMedia.mockResolvedValue(false);
    mockUseAuth.mockReturnValue({
      token: "test-token",
      viewer: { id: USER_ID, name: "Viewer", avatar: { large: null, medium: null } },
      isLocal: false,
    });
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("save fires exactly 1 GraphQL call (SaveMediaListEntry), 0 refetches, 1 setListCache, and no invalidateQueries", async () => {
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });
    const updatedServerEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 4 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    mockAnilistRequest.mockImplementation(async (query: string) => {
      if (query.includes("SaveMediaListEntry")) {
        return { SaveMediaListEntry: updatedServerEntry };
      }
      throw new Error(`Unexpected GraphQL query: ${query}`);
    });

    const { result } = renderHook(
      () => ({
        lists: useAnimeLists(),
        entry: useEntryForMedia(100),
        save: useSaveListEntry(),
      }),
      { wrapper: createWrapper(queryClient) },
    );

    // Clear any initial mount calls (queries are fresh from setQueryData with staleTime 30_000)
    mockAnilistRequest.mockClear();
    mockSetListCache.mockClear();

    await act(async () => {
      // Omit mediaId to verify Requirement 7 (resolve mediaId from prevLists)
      await result.current.save.mutateAsync({ id: 10, progress: 4 });
    });

    // Exactly 1 GraphQL call: SaveMediaListEntry; 0 MediaListCollection; 0 EntryForMedia
    expect(mockAnilistRequest).toHaveBeenCalledTimes(1);
    expect(mockAnilistRequest.mock.calls[0][0]).toContain("SaveMediaListEntry");

    // Exactly 1 durable cache write
    expect(mockSetListCache).toHaveBeenCalledTimes(1);
    expect(mockSetListCache.mock.calls[0][0]).toBe(USER_ID);

    // Regression assertion: no unconditional invalidateQueries on success
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Both lists and entry caches reflect authoritative serverEntry
    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(4);
    await waitFor(() => {
      expect(result.current.entry.data?.progress).toBe(4);
    });
    const watching = queryClient
      .getQueryData<AnimeListsData>(["anilist", "lists", USER_ID])
      ?.collection.lists.find((g) => g.status === "CURRENT");
    expect(watching?.entries[0].progress).toBe(4);
  });

  it("delete fires 1 GraphQL call (DeleteMediaListEntry), sets entry cache to null, and calls setListCache once", async () => {
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    mockAnilistRequest.mockImplementation(async (query: string) => {
      if (query.includes("DeleteMediaListEntry")) {
        return { DeleteMediaListEntry: { deleted: true } };
      }
      throw new Error(`Unexpected GraphQL query: ${query}`);
    });

    const { result } = renderHook(
      () => ({
        lists: useAnimeLists(),
        entry: useEntryForMedia(100),
        del: useDeleteListEntry(),
      }),
      { wrapper: createWrapper(queryClient) },
    );

    mockAnilistRequest.mockClear();
    mockSetListCache.mockClear();

    await act(async () => {
      await result.current.del.mutateAsync(10);
    });

    expect(mockAnilistRequest).toHaveBeenCalledTimes(1);
    expect(mockAnilistRequest.mock.calls[0][0]).toContain("DeleteMediaListEntry");
    expect(mockSetListCache).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    expect(queryClient.getQueryData(["anilist", "entry", USER_ID, 100])).toBeNull();
    const watching = queryClient
      .getQueryData<AnimeListsData>(["anilist", "lists", USER_ID])
      ?.collection.lists.find((g) => g.status === "CURRENT");
    expect(watching?.entries).toHaveLength(0);
  });

  it("rolls back optimistic cache state on HTTP 429 and fires 0 invalidation refetches", async () => {
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    mockAnilistRequest.mockRejectedValue(new AniListError("AniList rate limit hit", 429, 30));

    const { result } = renderHook(() => useSaveListEntry(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await expect(
        result.current.mutateAsync({ id: 10, mediaId: 100, progress: 4 }),
      ).rejects.toThrow("AniList rate limit hit");
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockSetListCache).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(3);
    const watching = queryClient
      .getQueryData<AnimeListsData>(["anilist", "lists", USER_ID])
      ?.collection.lists.find((g) => g.status === "CURRENT");
    expect(watching?.entries[0].progress).toBe(3);
  });

  it("rolls back optimistic state on non-429 server error (HTTP 404) while online and reconciles affected queries", async () => {
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    mockAnilistRequest.mockRejectedValue(new AniListError("Not Found", 404));

    const { result } = renderHook(() => useDeleteListEntry(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await expect(result.current.mutateAsync(10)).rejects.toThrow("Not Found");
    });

    // Rolled back
    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.id).toBe(10);
    const watching = queryClient
      .getQueryData<AnimeListsData>(["anilist", "lists", USER_ID])
      ?.collection.lists.find((g) => g.status === "CURRENT");
    expect(watching?.entries).toHaveLength(1);

    // Targeted reconciliation fired for lists and the affected entry
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "lists", USER_ID] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "entry", USER_ID, 100] });
  });

  it("does not trigger invalidation on server error when offline", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    mockAnilistRequest.mockRejectedValue(new AniListError("Server Error", 500));

    const { result } = renderHook(() => useSaveListEntry(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await expect(
        result.current.mutateAsync({ id: 10, mediaId: 100, progress: 4 }),
      ).rejects.toThrow("Server Error");
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(3);
  });

  it("prevents an older concurrent mutation response from overwriting a newer optimistic edit", async () => {
    const queryClient = createQueryClient();
    const initialEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", USER_ID], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData<MediaListEntry | null>(["anilist", "entry", USER_ID, 100], initialEntry);

    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    let callCount = 0;

    mockAnilistRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          callCount += 1;
          if (callCount === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        }),
    );

    const { result } = renderHook(() => useSaveListEntry(), {
      wrapper: createWrapper(queryClient),
    });

    // Fire mutation 1 (progress -> 4), then immediately mutation 2 (progress -> 5)
    let p1!: Promise<MediaListEntry>;
    let p2!: Promise<MediaListEntry>;
    act(() => {
      p1 = result.current.mutateAsync({ id: 10, mediaId: 100, progress: 4 });
      p2 = result.current.mutateAsync({ id: 10, mediaId: 100, progress: 5 });
    });

    await waitFor(() => {
      expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(5);
    });

    // First response arrives while second is still in flight — must NOT overwrite progress 5 with 4
    await act(async () => {
      resolveFirst({ SaveMediaListEntry: makeEntry({ id: 10, mediaId: 100, progress: 4 }) });
      await p1;
    });

    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(5);
    expect(mockSetListCache).not.toHaveBeenCalled();

    // Second response arrives — now commits progress 5 and persists once
    await act(async () => {
      resolveSecond({ SaveMediaListEntry: makeEntry({ id: 10, mediaId: 100, progress: 5 }) });
      await p2;
    });

    expect(queryClient.getQueryData<MediaListEntry>(["anilist", "entry", USER_ID, 100])?.progress).toBe(5);
    expect(mockSetListCache).toHaveBeenCalledTimes(1);
  });

  it("never calls setListCache for local profiles", async () => {
    mockUseAuth.mockReturnValue({
      token: null,
      viewer: { id: -1, name: "Local", avatar: { large: null, medium: null } },
      isLocal: true,
    });
    const queryClient = createQueryClient();
    const initialEntry = makeEntry({ id: 100, mediaId: 100, status: "CURRENT", progress: 1 });
    const updatedEntry = makeEntry({ id: 100, mediaId: 100, status: "CURRENT", progress: 2 });

    queryClient.setQueryData<AnimeListsData>(["anilist", "lists", -1], {
      collection: makeCollection([initialEntry]),
      fromCache: false,
      cachedAt: null,
    });

    mockSaveLocalEntry.mockResolvedValue(updatedEntry);
    mockDeleteLocalEntry.mockResolvedValue(true);

    const { result } = renderHook(
      () => ({
        save: useSaveListEntry(),
        del: useDeleteListEntry(),
      }),
      { wrapper: createWrapper(queryClient) },
    );

    await act(async () => {
      await result.current.save.mutateAsync({ id: 100, mediaId: 100, progress: 2 });
      await result.current.del.mutateAsync(100);
    });

    expect(mockSetListCache).not.toHaveBeenCalled();
  });
});
