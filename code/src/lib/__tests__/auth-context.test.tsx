import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { getLegacyToken, getStoredToken, setStoredToken } from "@/lib/anilist/auth";
import { getListCache, setListCache } from "@/lib/anilist/list-cache";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { getLocalEntries, saveLocalEntry } from "@/lib/local-list";
import { getProfiles, setProfilePin, upsertProfile } from "@/lib/profiles";
import {
  createTestQueryClient,
  jsonResponse,
  makeCollection,
  makeJwt,
  makeMedia,
  makeViewer,
  setFetchMock,
} from "@/test/harness";

function makeAuthWrapper() {
  const queryClient = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(AuthProvider, null, children),
    );
  return { queryClient, wrapper };
}

describe("auth-context", () => {
  it("migrates legacy unscoped token offline via JWT sub, adopts unscoped localStorage, and signs in", async () => {
    const legacyJwt = makeJwt({ sub: 777 });
    localStorage.setItem("anilist_access_token", legacyJwt);
    localStorage.setItem("toki:prefs", JSON.stringify({ audio: "dub" }));
    localStorage.setItem("toki:discover", JSON.stringify({ seenAt: 123 }));

    const viewer = makeViewer({ id: 777, name: "LegacyUser" });
    setFetchMock(() => jsonResponse({ data: { Viewer: viewer } }));

    const { wrapper } = makeAuthWrapper();
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.signedIn).toBe(true);
    expect(result.current.viewer?.id).toBe(777);
    expect(result.current.viewer?.name).toBe("LegacyUser");

    await expect(getLegacyToken()).resolves.toBeNull();
    await expect(getStoredToken(777)).resolves.toBe(legacyJwt);
    expect(localStorage.getItem("toki:prefs")).toBeNull();
    expect(localStorage.getItem("toki:prefs:777")).toBe(JSON.stringify({ audio: "dub" }));
    expect(getProfiles().map((p) => p.id)).toEqual([777]);
  });

  it("does not auto-switch when single profile is PIN-locked", async () => {
    upsertProfile({ id: 55, name: "Locked", avatar: null });
    await setProfilePin(55, "1234");
    await setStoredToken(55, makeJwt({ sub: 55 }));

    const { wrapper } = makeAuthWrapper();
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.signedIn).toBe(false);
    expect(result.current.activeProfile).toBeNull();
  });

  it("ingests OAuth callback, adopts unscoped prefs for first profile, and handles invalid/network errors", async () => {
    localStorage.setItem("toki:prefs", JSON.stringify({ titleLanguage: "english" }));
    const viewer = makeViewer({ id: 88, name: "Haru" });
    setFetchMock(() => jsonResponse({ data: { Viewer: viewer } }));

    const { wrapper } = makeAuthWrapper();
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.ready).toBe(true));

    let accepted = false;
    await act(async () => {
      accepted = await result.current.ingestOAuthCallback("not a valid callback with spaces");
    });
    expect(accepted).toBe(false);

    await act(async () => {
      accepted = await result.current.ingestOAuthCallback("toki://auth/callback#access_token=good-tok");
    });
    expect(accepted).toBe(true);
    expect(result.current.signedIn).toBe(true);
    expect(result.current.viewer?.id).toBe(88);
    expect(result.current.signInError).toBeNull();
    expect(localStorage.getItem("toki:prefs:88")).toBe(JSON.stringify({ titleLanguage: "english" }));

    // Auth failure sets friendly signInError
    setFetchMock(() => jsonResponse({ errors: [{ message: "Invalid token" }] }, { status: 401 }));
    await act(async () => {
      await result.current.ingestOAuthCallback("bad-token");
    });
    expect(result.current.signInError).toContain("didn't accept");
  });

  it("signs out and clears stored token when viewer query fails with 401 revoked token", async () => {
    upsertProfile({ id: 99, name: "Revoked", avatar: null });
    await setStoredToken(99, "revoked-tok");

    setFetchMock(() =>
      jsonResponse({ errors: [{ message: "Unauthorized" }] }, { status: 401 }),
    );

    const { wrapper } = makeAuthWrapper();
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => expect(result.current.ready).toBe(true));
    await waitFor(() => expect(result.current.signedIn).toBe(false));

    expect(getProfiles().find((p) => p.id === 99)?.signedOut).toBe(true);
    await expect(getStoredToken(99)).resolves.toBeNull();
  });

  it("removeProfile clears session, tokens, list caches, local list, profile storage, and React Query caches", async () => {
    const viewer = makeViewer({ id: 61, name: "Sora" });
    upsertProfile({ id: 61, name: "Sora", avatar: null });
    await setStoredToken(61, "tok-61");
    await setListCache(61, makeCollection());
    await saveLocalEntry(61, { mediaId: 101, status: "CURRENT" }, makeMedia({ id: 101 }));
    localStorage.setItem("toki:prefs:61", JSON.stringify({ audio: "dub" }));

    setFetchMock(() => jsonResponse({ data: { Viewer: viewer } }));

    const { queryClient, wrapper } = makeAuthWrapper();
    queryClient.setQueryData(["anilist", "lists", 61], { collection: makeCollection(), fromCache: false, cachedAt: null });
    queryClient.setQueryData(["anilist", "entry", 61, 101], { id: 1 });
    queryClient.setQueryData(["discover", 61], { picks: [] });

    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.signedIn).toBe(true));

    await act(async () => {
      await result.current.removeProfile(61);
    });

    expect(result.current.signedIn).toBe(false);
    expect(getProfiles().find((p) => p.id === 61)).toBeUndefined();
    await expect(getStoredToken(61)).resolves.toBeNull();
    await expect(getListCache(61)).resolves.toBeNull();
    await expect(getLocalEntries(61)).resolves.toEqual([]);
    expect(localStorage.getItem("toki:prefs:61")).toBeNull();
    expect(queryClient.getQueryData(["anilist", "lists", 61])).toBeUndefined();
    expect(queryClient.getQueryData(["anilist", "entry", 61, 101])).toBeUndefined();
    expect(queryClient.getQueryData(["discover", 61])).toBeUndefined();
  });

  it("creates and leaves a local profile with synthetic viewer", async () => {
    const { wrapper } = makeAuthWrapper();
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.ready).toBe(true));

    let localId = 0;
    await act(async () => {
      localId = await result.current.createLocalProfile("Offline Me");
    });

    expect(localId).toBeLessThan(0);
    expect(result.current.signedIn).toBe(true);
    expect(result.current.isLocal).toBe(true);
    expect(result.current.viewer?.name).toBe("Offline Me");

    act(() => {
      result.current.leaveProfile();
    });
    expect(result.current.signedIn).toBe(false);
  });
});
