import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { _resetAuthMemoryForTest } from "@/lib/anilist/auth";
import { resetUpload } from "@/lib/list-transfer";
import { _resetPrefsForTest } from "@/lib/prefs";
import { _resetProfilesForTest } from "@/lib/profiles";
import { _resetQueryCacheStoreForTest } from "@/lib/query-cache";
import { resetTauriMocks } from "./tauri-mocks";

vi.mock("@tauri-apps/plugin-store", async () => {
  const { StoreMock } = await import("./tauri-mocks");
  return { Store: StoreMock };
});

vi.mock("@tauri-apps/api/core", async () => {
  const { invokeMock } = await import("./tauri-mocks");
  return { invoke: invokeMock };
});

vi.mock("@tauri-apps/plugin-opener", async () => {
  const { openUrlMock, revealItemInDirMock } = await import("./tauri-mocks");
  return { openUrl: openUrlMock, revealItemInDir: revealItemInDirMock };
});

function installDefaultMatchMedia(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  });
}

function installOfflineFetchGuard(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`Unexpected real network request in test: ${String(input)}`);
    }),
  );
}

beforeEach(() => {
  installDefaultMatchMedia();
  installOfflineFetchGuard();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();

  localStorage.clear();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete window.__TOKI_REMOTE__;
  window.history.replaceState(null, "", "/");
  document.querySelectorAll('link[rel="manifest"]').forEach((el) => el.remove());

  resetTauriMocks();
  _resetAuthMemoryForTest();
  _resetProfilesForTest();
  _resetPrefsForTest();
  _resetQueryCacheStoreForTest();
  resetUpload();
});
