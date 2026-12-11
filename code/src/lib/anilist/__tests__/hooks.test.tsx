// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaListCollection, Viewer } from "../types";

// React 19 requires IS_REACT_ACT_ENVIRONMENT for act() in jsdom
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const storeMockState = {
  data: new Map<string, unknown>(),
  loadCalls: 0,
  getCalls: 0,
};

function makeFakeStore() {
  return {
    get: vi.fn(async <T,>(key: string): Promise<T | undefined> => {
      storeMockState.getCalls += 1;
      return storeMockState.data.get(key) as T | undefined;
    }),
    set: vi.fn(async (key: string, value: unknown) => {
      storeMockState.data.set(key, value);
    }),
    delete: vi.fn(async (key: string) => storeMockState.data.delete(key)),
    keys: vi.fn(async () => Array.from(storeMockState.data.keys())),
    save: vi.fn(async () => undefined),
  };
}

vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: vi.fn(async () => {
      storeMockState.loadCalls += 1;
      return makeFakeStore();
    }),
  },
}));

const apiMocks = {
  fetchAnimeListCollection: vi.fn(),
  fetchViewer: vi.fn(),
};

vi.mock("@/lib/anilist/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/anilist/api")>();
  return {
    ...actual,
    fetchAnimeListCollection: (...args: unknown[]) => apiMocks.fetchAnimeListCollection(...args),
    fetchViewer: (...args: unknown[]) => apiMocks.fetchViewer(...args),
  };
});

const localListMocks = {
  getLocalCollection: vi.fn(),
  refreshLocalMedia: vi.fn(async () => false),
  clearLocalList: vi.fn(async () => undefined),
};

vi.mock("@/lib/local-list", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-list")>();
  return {
    ...actual,
    getLocalCollection: (...args: unknown[]) => localListMocks.getLocalCollection(...args),
    refreshLocalMedia: () => localListMocks.refreshLocalMedia(),
    clearLocalList: () => localListMocks.clearLocalList(),
  };
});

const authStateMock = {
  token: "test-token" as string | null,
  isLocal: false,
  viewer: {
    id: 101,
    name: "TestUser",
    avatar: { large: null, medium: null },
    mediaListOptions: { scoreFormat: "POINT_10" },
  } as Viewer | null,
};

vi.mock("@/lib/auth-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-context")>();
  return {
    ...actual,
    useAuth: () => ({
      token: authStateMock.token,
      signedIn: Boolean(authStateMock.viewer),
      isLocal: authStateMock.isLocal,
      viewer: authStateMock.viewer,
      viewerError: null,
      signInError: null,
      ready: true,
      profiles: [],
      activeProfile: null,
      switchProfile: vi.fn(async () => true),
      leaveProfile: vi.fn(),
      removeProfile: vi.fn(async () => undefined),
      ingestOAuthCallback: vi.fn(async () => true),
      createLocalProfile: vi.fn(async () => -1),
    }),
  };
});

function makeCollection(entryId: number, title: string): MediaListCollection {
  return {
    user: {
      id: 101,
      name: "TestUser",
      avatar: { large: null, medium: null },
    },
    lists: [
      {
        name: "Watching",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: [
          {
            id: entryId,
            mediaId: entryId * 10,
            status: "CURRENT",
            score: 9,
            progress: 5,
            progressVolumes: null,
            repeat: 0,
            notes: null,
            private: false,
            updatedAt: 1_700_000_000,
            startedAt: null,
            completedAt: null,
            media: {
              id: entryId * 10,
              idMal: null,
              type: "ANIME",
              format: "TV",
              status: "RELEASING",
              episodes: 12,
              chapters: null,
              duration: 24,
              genres: ["Action"],
              averageScore: 85,
              meanScore: 85,
              season: "FALL",
              seasonYear: 2025,
              title: {
                romaji: title,
                english: title,
                native: title,
                userPreferred: title,
              },
              coverImage: { large: null, medium: null, color: null },
              siteUrl: null,
            },
          },
        ],
      },
    ],
  };
}

function setTauriMode(enabled: boolean) {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("useAnimeLists shared React Query cache and warm-cache behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    storeMockState.data.clear();
    storeMockState.loadCalls = 0;
    storeMockState.getCalls = 0;
    apiMocks.fetchAnimeListCollection.mockReset();
    localListMocks.getLocalCollection.mockReset();
    authStateMock.token = "test-token";
    authStateMock.isLocal = false;
    authStateMock.viewer = {
      id: 101,
      name: "TestUser",
      avatar: { large: null, medium: null },
      mediaListOptions: { scoreFormat: "POINT_10" },
    };
    setTauriMode(false);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    setTauriMode(false);
  });

  it("performs at most 1 durable read across 15 concurrent mounts in browser mode and 0 reads after live hydration", async () => {
    const userId = 101;
    const cachedCol = makeCollection(1, "Cached Show");
    const liveCol = makeCollection(2, "Live Show");
    const cachedAt = 1_700_000_000_000;
    localStorage.setItem(
      `toki:anilist:list:${userId}`,
      JSON.stringify({ userId, cachedAt, collection: cachedCol }),
    );

    let resolveLive!: (value: MediaListCollection) => void;
    apiMocks.fetchAnimeListCollection.mockImplementation(
      () =>
        new Promise<MediaListCollection>((resolve) => {
          resolveLive = resolve;
        }),
    );

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const parseSpy = vi.spyOn(JSON, "parse");

    const { useAnimeLists, useAllEntries } = await import("../hooks");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const latestStates: Array<{ fromCache: boolean; cachedAt: number | null; title: string | null }> = [];

    function ListConsumer({ index }: { index: number }) {
      const q = useAnimeLists();
      const title = q.data?.collection.lists[0]?.entries[0]?.media.title.userPreferred ?? null;
      latestStates[index] = {
        fromCache: Boolean(q.data?.fromCache) || q.isPlaceholderData,
        cachedAt: q.data?.cachedAt ?? null,
        title,
      };
      return createElement("div", { "data-testid": `list-${index}` }, title ?? "loading");
    }

    function AllEntriesConsumer({ index }: { index: number }) {
      const q = useAllEntries();
      const title = q.all[0]?.media.title.userPreferred ?? null;
      latestStates[index] = {
        fromCache: q.fromCache,
        cachedAt: q.cachedAt,
        title,
      };
      return createElement("div", { "data-testid": `all-${index}` }, title ?? "loading");
    }

    let triggerRemount!: () => void;
    let triggerOverlay!: () => void;

    function Harness() {
      const [routeKey, setRouteKey] = useState(0);
      const [showOverlays, setShowOverlays] = useState(false);
      triggerRemount = () => setRouteKey((k) => k + 1);
      triggerOverlay = () => setShowOverlays(true);

      return createElement(
        "div",
        { key: routeKey },
        Array.from({ length: 8 }, (_, i) => createElement(ListConsumer, { key: `l-${i}`, index: i })),
        Array.from({ length: 7 }, (_, i) => createElement(AllEntriesConsumer, { key: `a-${i}`, index: 8 + i })),
        showOverlays
          ? createElement(
              "div",
              null,
              createElement(AllEntriesConsumer, { key: "overlay-1", index: 15 }),
              createElement(AllEntriesConsumer, { key: "overlay-2", index: 16 }),
              createElement(ListConsumer, { key: "overlay-3", index: 17 }),
            )
          : null,
      );
    }

    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)));
    });
    await flushMicrotasks();

    // Concurrency verification: 15 concurrent mounts -> exactly 1 localStorage.getItem + 1 JSON.parse
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Cold start renders cached data with fromCache: true and cachedAt populated
    expect(latestStates[0]).toEqual({ fromCache: true, cachedAt, title: "Cached Show" });
    expect(latestStates[14]).toEqual({ fromCache: true, cachedAt, title: "Cached Show" });

    // Resolve live fetch
    await act(async () => {
      resolveLive(liveCol);
    });
    await flushMicrotasks();

    // Live data clears fromCache and cachedAt
    expect(latestStates[0]).toEqual({ fromCache: false, cachedAt: null, title: "Live Show" });
    expect(latestStates[14]).toEqual({ fromCache: false, cachedAt: null, title: "Live Show" });

    // Reset spies before warm-cache remounts and transient overlays
    getItemSpy.mockClear();
    parseSpy.mockClear();

    // Simulate route remount (AppShell key={pathname}) and transient hover overlays
    await act(async () => {
      triggerRemount();
    });
    await flushMicrotasks();

    await act(async () => {
      triggerOverlay();
    });
    await flushMicrotasks();

    // Warm-cache verification: 0 durable reads after live hydration
    expect(getItemSpy).toHaveBeenCalledTimes(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(latestStates[15]).toEqual({ fromCache: false, cachedAt: null, title: "Live Show" });
    expect(latestStates[17]).toEqual({ fromCache: false, cachedAt: null, title: "Live Show" });
  });

  it("performs at most 1 Store.load and 1 store.get across 15 concurrent mounts in Tauri mode and 0 after live hydration", async () => {
    setTauriMode(true);
    const userId = 101;
    const cachedCol = makeCollection(1, "Tauri Cached");
    const liveCol = makeCollection(2, "Tauri Live");
    const cachedAt = 1_700_000_000_000;
    storeMockState.data.set(`list:${userId}`, { userId, cachedAt, collection: cachedCol });

    let resolveLive!: (value: MediaListCollection) => void;
    apiMocks.fetchAnimeListCollection.mockImplementation(
      () =>
        new Promise<MediaListCollection>((resolve) => {
          resolveLive = resolve;
        }),
    );

    const { useAnimeLists, useAllEntries } = await import("../hooks");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Consumer({ all }: { all?: boolean }) {
      if (all) {
        useAllEntries();
      } else {
        useAnimeLists();
      }
      return null;
    }

    let remount!: () => void;
    function Harness() {
      const [k, setK] = useState(0);
      remount = () => setK((v) => v + 1);
      return createElement(
        "div",
        { key: k },
        Array.from({ length: 8 }, (_, i) => createElement(Consumer, { key: `l-${i}` })),
        Array.from({ length: 7 }, (_, i) => createElement(Consumer, { key: `a-${i}`, all: true })),
      );
    }

    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)));
    });
    await flushMicrotasks();

    expect(storeMockState.loadCalls).toBe(1);
    expect(storeMockState.getCalls).toBe(1);

    await act(async () => {
      resolveLive(liveCol);
    });
    await flushMicrotasks();

    const loadCallsAfterLive = storeMockState.loadCalls;
    const getCallsAfterLive = storeMockState.getCalls;

    await act(async () => {
      remount();
    });
    await flushMicrotasks();

    // 0 additional Store.load or store.get calls on remount
    expect(storeMockState.loadCalls).toBe(loadCallsAfterLive);
    expect(storeMockState.getCalls).toBe(getCallsAfterLive);
  });

  it("falls back to the latest setListCache snapshot on network error and renders OfflineNotice", async () => {
    const userId = 101;
    const initialCol = makeCollection(1, "Initial Cached");
    const updatedCol = makeCollection(2, "Updated Cached");

    const listCache = await import("../list-cache");
    await listCache.setListCache(userId, initialCol);
    await listCache.setListCache(userId, updatedCol);

    apiMocks.fetchAnimeListCollection.mockRejectedValue(new Error("offline"));

    const { useEntriesByStatus } = await import("../hooks");
    const { OfflineNotice } = await import("@/components/OfflineNotice");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function OfflineView() {
      const q = useEntriesByStatus();
      const title = q.byStatus.get("CURRENT")?.[0]?.media.title.userPreferred ?? "none";
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "title" }, title),
        q.fromCache
          ? createElement(OfflineNotice, {
              cachedAt: q.cachedAt,
              retrying: q.isFetching,
              onRetry: () => q.refetch(),
            })
          : null,
      );
    }

    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(OfflineView)));
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="title"]')?.textContent).toBe("Updated Cached");
    expect(container.textContent).toContain("Can't reach AniList");
  });

  it("never calls getListCache for local profiles (isLocal: true)", async () => {
    authStateMock.token = null;
    authStateMock.isLocal = true;
    authStateMock.viewer = {
      id: -1,
      name: "LocalUser",
      avatar: { large: null, medium: null },
      mediaListOptions: { scoreFormat: "POINT_10" },
    };

    const localCol = makeCollection(10, "Local Show");
    localListMocks.getLocalCollection.mockResolvedValue(localCol);

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

    const { useAllEntries } = await import("../hooks");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let seenTitle: string | null = null;
    let seenFromCache: boolean | null = null;

    function LocalConsumer() {
      const q = useAllEntries();
      seenTitle = q.all[0]?.media.title.userPreferred ?? null;
      seenFromCache = q.fromCache;
      return null;
    }

    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(LocalConsumer)));
    });
    await flushMicrotasks();

    expect(seenTitle).toBe("Local Show");
    expect(seenFromCache).toBe(false);
    expect(getItemSpy).not.toHaveBeenCalledWith("toki:anilist:list:-1");
    expect(queryClient.getQueryData(["anilist", "lists-cache", -1])).toBeUndefined();
  });

  it("removes both lists and lists-cache queries and clears list cache in removeProfile", async () => {
    vi.doUnmock("@/lib/auth-context");
    const { AuthProvider, useAuth } = await import("@/lib/auth-context");
    const listCache = await import("../list-cache");
    const userId = 303;
    const col = makeCollection(5, "Profile Show");

    await listCache.setListCache(userId, col);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["anilist", "lists", userId], {
      collection: col,
      fromCache: false,
      cachedAt: null,
    });
    queryClient.setQueryData(["anilist", "lists-cache", userId], {
      collection: col,
      fromCache: true,
      cachedAt: 1234,
    });

    let removeProfileFn!: (id: number) => Promise<void>;
    function GrabAuth() {
      const auth = useAuth();
      removeProfileFn = auth.removeProfile;
      return null;
    }

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(AuthProvider, null, createElement(GrabAuth)),
        ),
      );
    });
    await flushMicrotasks();

    await act(async () => {
      await removeProfileFn(userId);
    });

    expect(queryClient.getQueryData(["anilist", "lists", userId])).toBeUndefined();
    expect(queryClient.getQueryData(["anilist", "lists-cache", userId])).toBeUndefined();
    expect(await listCache.getListCache(userId)).toBeNull();
    expect(localStorage.getItem(`toki:anilist:list:${userId}`)).toBeNull();
  });
});
