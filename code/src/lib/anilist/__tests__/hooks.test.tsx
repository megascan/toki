import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useAllEntries,
  useAnimeLists,
  useBumpProgress,
  useDeleteListEntry,
  useEntriesByStatus,
  useSaveListEntry,
  type AnimeListsData,
} from "@/lib/anilist/hooks";
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import type { Viewer } from "@/lib/anilist/types";
import { saveLocalEntry } from "@/lib/local-list";
import {
  createQueryWrapper,
  jsonResponse,
  makeCollection,
  makeEntry,
  makeMedia,
  makeViewer,
  setFetchMock,
} from "@/test/harness";

const authState = {
  token: "tok-user" as string | null,
  signedIn: true,
  isLocal: false,
  viewer: makeViewer({ id: 42, name: "Mina" }) as Viewer | null,
};

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => authState,
  useOptionalAuth: () => authState,
}));

describe("anilist/hooks", () => {
  beforeEach(() => {
    authState.token = "tok-user";
    authState.signedIn = true;
    authState.isLocal = false;
    authState.viewer = makeViewer({ id: 42, name: "Mina" });
  });

  it("useAnimeLists fetches live collection, updates durable cache, and falls back to cache on network error", async () => {
    const liveEntry = makeEntry({ id: 10, mediaId: 100, progress: 4 });
    const liveCol = makeCollection([liveEntry]);
    setFetchMock(() => jsonResponse({ data: { MediaListCollection: liveCol } }));

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(() => useAnimeLists(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.fromCache).toBe(false);
    expect(result.current.data?.collection.lists[0].entries[0].id).toBe(10);

    const cached = await getListCache(42);
    expect(cached?.collection.lists[0].entries[0].id).toBe(10);

    // Next render: network fails -> falls back to durable cache
    setFetchMock(() => Promise.reject(new Error("offline")));
    const { wrapper: wrapper2 } = createQueryWrapper();
    const { result: result2 } = renderHook(() => useAnimeLists(), { wrapper: wrapper2 });

    await waitFor(() => expect(result2.current.isSuccess).toBe(true));
    expect(result2.current.data?.fromCache).toBe(true);
    expect(result2.current.data?.cachedAt).toBeGreaterThan(0);
    expect(result2.current.data?.collection.lists[0].entries[0].id).toBe(10);
  });

  it("useAnimeLists reads local list when profile is local", async () => {
    authState.token = null;
    authState.isLocal = true;
    authState.viewer = makeViewer({ id: -7, name: "Guest" });

    const media = makeMedia({ id: 55 });
    await saveLocalEntry(-7, { mediaId: 55, status: "CURRENT", progress: 2 }, media);
    setFetchMock(() => jsonResponse({ data: { Page: { media: [media] } } }));

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(() => useAnimeLists(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.fromCache).toBe(false);
    expect(result.current.data?.collection.lists[0].entries[0].mediaId).toBe(55);
  });

  it("useEntriesByStatus and useAllEntries deduplicate custom list repeats and sort by updatedAt desc", async () => {
    const e1 = makeEntry({ id: 1, mediaId: 101, status: "CURRENT", updatedAt: 100 });
    const e2 = makeEntry({ id: 2, mediaId: 102, status: "CURRENT", updatedAt: 300 });
    const col = makeCollection([e1, e2]);
    col.lists.push({
      name: "Favorites",
      isCustomList: true,
      isSplitCompletedList: false,
      entries: [e1],
    });
    setFetchMock(() => jsonResponse({ data: { MediaListCollection: col } }));

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(
      () => ({ byStatus: useEntriesByStatus(), all: useAllEntries() }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.byStatus.isSuccess).toBe(true));
    const current = result.current.byStatus.byStatus.get("CURRENT") ?? [];
    expect(current.map((e) => e.id)).toEqual([2, 1]);
    expect(result.current.all.all.map((e) => e.id)).toEqual([2, 1]);
  });

  it("useBumpProgress transitions PLANNING -> CURRENT and completes on final episode", async () => {
    const savedInputs: Array<Record<string, unknown>> = [];
    setFetchMock(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
      savedInputs.push(body.variables);
      return jsonResponse({
        data: {
          SaveMediaListEntry: makeEntry({
            id: Number(body.variables.id),
            mediaId: Number(body.variables.mediaId),
            progress: Number(body.variables.progress),
            status: body.variables.status as "CURRENT" | "COMPLETED",
          }),
        },
      });
    });

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(() => useBumpProgress(), { wrapper });

    const planning = makeEntry({
      id: 1,
      mediaId: 101,
      status: "PLANNING",
      progress: 0,
      media: makeMedia({ id: 101, episodes: 12 }),
    });
    await act(async () => {
      await result.current.bump(planning);
    });
    expect(savedInputs[0]).toMatchObject({ id: 1, mediaId: 101, progress: 1, status: "CURRENT" });

    const penultimate = makeEntry({
      id: 2,
      mediaId: 102,
      status: "CURRENT",
      progress: 11,
      media: makeMedia({ id: 102, episodes: 12 }),
    });
    await act(async () => {
      await result.current.bump(penultimate);
    });
    expect(savedInputs[1]).toMatchObject({ id: 2, mediaId: 102, progress: 12, status: "COMPLETED" });
  });

  it("useSaveListEntry patches lists and entry optimistically and rolls back both on error", async () => {
    const original = makeEntry({ id: 10, mediaId: 100, progress: 3, score: 7 });
    const initialLists: AnimeListsData = {
      collection: makeCollection([original]),
      fromCache: false,
      cachedAt: null,
    };

    const { queryClient, wrapper } = createQueryWrapper();
    queryClient.setQueryData(["anilist", "lists", 42], initialLists);
    queryClient.setQueryData(["anilist", "entry", 42, 100], original);

    let rejectFetch!: (reason?: unknown) => void;
    setFetchMock(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );

    const { result } = renderHook(() => useSaveListEntry(), { wrapper });

    let mutationPromise!: Promise<unknown>;
    act(() => {
      mutationPromise = result.current
        .mutateAsync({ id: 10, mediaId: 100, progress: 4, score: 9 })
        .catch(() => undefined);
    });

    // Mid-flight: optimistic patch is visible in both caches
    await waitFor(() => {
      const lists = queryClient.getQueryData<AnimeListsData>(["anilist", "lists", 42]);
      expect(lists?.collection.lists[0].entries[0].progress).toBe(4);
      expect(lists?.collection.lists[0].entries[0].score).toBe(9);
    });
    expect(queryClient.getQueryData<typeof original>(["anilist", "entry", 42, 100])?.progress).toBe(4);

    // Reject network request -> rolls back to previous snapshots
    rejectFetch(new Error("server down"));
    await act(async () => {
      await mutationPromise;
    });

    const rolledBackLists = queryClient.getQueryData<AnimeListsData>(["anilist", "lists", 42]);
    expect(rolledBackLists?.collection.lists[0].entries[0].progress).toBe(3);
    expect(rolledBackLists?.collection.lists[0].entries[0].score).toBe(7);
    expect(queryClient.getQueryData<typeof original>(["anilist", "entry", 42, 100])?.progress).toBe(3);
  });

  it("useSaveListEntry reconciles server entry (including adding a new show to matching status group)", async () => {
    const initialLists: AnimeListsData = {
      collection: makeCollection([]),
      fromCache: false,
      cachedAt: null,
    };
    const { queryClient, wrapper } = createQueryWrapper();
    queryClient.setQueryData(["anilist", "lists", 42], initialLists);
    await setListCache(42, initialLists.collection);

    const added = makeEntry({ id: 77, mediaId: 777, status: "PLANNING", progress: 0 });
    setFetchMock(() => jsonResponse({ data: { SaveMediaListEntry: added } }));

    const { result } = renderHook(() => useSaveListEntry(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ mediaId: 777, status: "PLANNING" });
    });

    const updated = queryClient.getQueryData<AnimeListsData>(["anilist", "lists", 42]);
    const planningGroup = updated?.collection.lists.find((g) => g.name === "Planning");
    expect(planningGroup?.entries.map((e) => e.id)).toContain(77);
    expect(queryClient.getQueryData(["anilist", "entry", 42, 777])).toEqual(added);
  });

  it("useDeleteListEntry removes entry optimistically and rolls back on failure", async () => {
    const entry = makeEntry({ id: 33, mediaId: 333, status: "CURRENT" });
    const initialLists: AnimeListsData = {
      collection: makeCollection([entry]),
      fromCache: false,
      cachedAt: null,
    };

    const { queryClient, wrapper } = createQueryWrapper();
    queryClient.setQueryData(["anilist", "lists", 42], initialLists);

    let rejectFetch!: (reason?: unknown) => void;
    setFetchMock(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );

    const { result } = renderHook(() => useDeleteListEntry(), { wrapper });

    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.mutateAsync(33).catch(() => undefined);
    });

    await waitFor(() => {
      const lists = queryClient.getQueryData<AnimeListsData>(["anilist", "lists", 42]);
      expect(lists?.collection.lists[0].entries).toHaveLength(0);
    });

    rejectFetch(new Error("delete failed"));
    await act(async () => {
      await pending;
    });

    const restored = queryClient.getQueryData<AnimeListsData>(["anilist", "lists", 42]);
    expect(restored?.collection.lists[0].entries.map((e) => e.id)).toEqual([33]);
  });
});
