import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import type { Media, MediaListCollection, MediaListEntry, Viewer } from "@/lib/anilist/types";
import { invokeMock, mockStoreFiles } from "./tauri-mocks";

export { invokeMock, mockStoreFiles, mockStoreInstances, openUrlMock, revealItemInDirMock, StoreMock } from "./tauri-mocks";

export function enableTauri(): void {
  (window as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {};
}

export function disableTauri(): void {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
}

export function enableRemote(flag = 1): void {
  window.__TOKI_REMOTE__ = flag;
}

export function disableRemote(): void {
  delete window.__TOKI_REMOTE__;
}

export function mockKeyring(initial?: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  invokeMock.mockImplementation(async (cmd, args) => {
    const key = String(args?.key ?? "");
    if (cmd === "secret_get") return map.get(key) ?? null;
    if (cmd === "secret_set") {
      map.set(key, String(args?.value ?? ""));
      return null;
    }
    if (cmd === "secret_delete") {
      map.delete(key);
      return null;
    }
    throw new Error(`Unexpected Tauri invoke: ${cmd}`);
  });
  return map;
}

export function mockKeyringFailure(message = "Secret Service unavailable"): void {
  invokeMock.mockRejectedValue(new Error(message));
}

export function getMockStoreMap(file: string): Map<string, unknown> {
  let map = mockStoreFiles.get(file);
  if (!map) {
    map = new Map<string, unknown>();
    mockStoreFiles.set(file, map);
  }
  return map;
}

export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const status = init.status ?? 200;
  const headers = new Headers({ "Content-Type": "application/json", ...init.headers });
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, { status, headers });
}

export function setFetchMock(
  impl: (...args: Parameters<typeof fetch>) => Promise<Response> | Response,
) {
  const fn = vi.fn(impl);
  vi.stubGlobal("fetch", fn);
  return fn;
}

export function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

export function makeViewer(overrides: Partial<Viewer> = {}): Viewer {
  return {
    id: 42,
    name: "Mina",
    avatar: { large: "https://img.example/large.png", medium: "https://img.example/med.png" },
    mediaListOptions: { scoreFormat: "POINT_10_DECIMAL" },
    ...overrides,
  };
}

export function makeMedia(overrides: Partial<Media> = {}): Media {
  const id = overrides.id ?? 101;
  return {
    id,
    idMal: id + 1000,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action", "Sci-Fi"],
    averageScore: 84,
    meanScore: 83,
    season: "SPRING",
    seasonYear: 2024,
    siteUrl: `https://anilist.co/anime/${id}`,
    bannerImage: null,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id} EN`,
      native: `番組 ${id}`,
      userPreferred: `Show ${id}`,
    },
    synonyms: [],
    coverImage: {
      large: `https://img.example/${id}-l.jpg`,
      medium: `https://img.example/${id}-m.jpg`,
      color: "#336699",
    },
    nextAiringEpisode: null,
    ...overrides,
  };
}

export function makeEntry(overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  const media = overrides.media ?? makeMedia({ id: overrides.mediaId ?? 101 });
  return {
    id: overrides.id ?? media.id * 10,
    mediaId: overrides.mediaId ?? media.id,
    status: "CURRENT",
    score: 8,
    progress: 3,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1_700_000_000,
    startedAt: { year: 2024, month: 4, day: 1 },
    completedAt: null,
    media,
    ...overrides,
  };
}

export function makeCollection(
  entries: MediaListEntry[] = [],
  user: MediaListCollection["user"] = { id: 42, name: "Mina", avatar: { large: null, medium: null } },
): MediaListCollection {
  return {
    user,
    lists: [
      {
        name: "Watching",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "CURRENT"),
      },
      {
        name: "Planning",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "PLANNING"),
      },
      {
        name: "Completed",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "COMPLETED"),
      },
      {
        name: "Paused",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "PAUSED"),
      },
      {
        name: "Dropped",
        isCustomList: false,
        isSplitCompletedList: false,
        entries: entries.filter((e) => e.status === "DROPPED"),
      },
    ],
  };
}

export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
}

export function createQueryWrapper(client: QueryClient = createTestQueryClient()) {
  return {
    queryClient: client,
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  };
}
