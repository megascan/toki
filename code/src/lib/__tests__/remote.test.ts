import { describe, expect, it, vi } from "vitest";
import {
  captureRemoteKey,
  claimHostProfile,
  fetchHostProfiles,
  fetchRemoteSession,
  inRemote,
  keyFromPairingInput,
  remoteInvoke,
  remoteKey,
  RemoteUnpairedError,
  setRemoteKey,
  unpairThisDevice,
} from "@/lib/remote";
import { enableRemote, enableTauri, jsonResponse, setFetchMock } from "@/test/harness";

describe("remote", () => {
  it("inRemote is true only when __TOKI_REMOTE__ is set and not in Tauri", () => {
    expect(inRemote()).toBe(false);
    enableRemote();
    expect(inRemote()).toBe(true);
    enableTauri();
    expect(inRemote()).toBe(false);
  });

  it("captureRemoteKey stores ?key=, strips it from URL, updates manifest link, and declines unpaired key in standalone mode", () => {
    enableRemote();
    window.history.replaceState(null, "", "/?key=pair_key_1234567890&foo=1");

    expect(captureRemoteKey()).toBe(false);
    expect(remoteKey()).toBe("pair_key_1234567890");
    expect(window.location.search).toBe("?foo=1");

    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    expect(manifest?.getAttribute("href")).toBe("/manifest.webmanifest?key=pair_key_1234567890");

    // Unpair remembers the key; launching standalone with that same start_url key declines it
    unpairThisDevice();
    expect(remoteKey()).toBeNull();
    expect(manifest?.getAttribute("href")).toBe("/manifest.webmanifest");

    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: true,
      media: "(display-mode: standalone)",
    } as MediaQueryList);

    window.history.replaceState(null, "", "/?key=pair_key_1234567890");
    expect(captureRemoteKey()).toBe(true);
    expect(remoteKey()).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("keyFromPairingInput extracts keys from full URLs or valid bare keys", () => {
    expect(keyFromPairingInput("http://192.168.1.5:1420/?key=abc123")).toBe("abc123");
    expect(keyFromPairingInput("  abcdefghijklmnop_123  ")).toBe("abcdefghijklmnop_123");
    expect(keyFromPairingInput("short")).toBeNull();
    expect(keyFromPairingInput("")).toBeNull();
  });

  it("remoteInvoke and fetchRemoteSession attach X-Toki-Key and throw RemoteUnpairedError on missing key or HTTP 401", async () => {
    await expect(remoteInvoke("play_episode")).rejects.toBeInstanceOf(RemoteUnpairedError);

    setRemoteKey("valid_pairing_key_1234");
    const fetchMock = setFetchMock(() => jsonResponse({ ok: true }));

    await expect(remoteInvoke<{ ok: boolean }>("play_episode", { ep: 1 })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/invoke/play_episode",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Toki-Key": "valid_pairing_key_1234" }),
      }),
    );

    // HTTP 401 -> RemoteUnpairedError with server message
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Pairing revoked" }, { status: 401 }));
    await expect(fetchRemoteSession()).rejects.toMatchObject({
      name: "RemoteUnpairedError",
      message: "Pairing revoked",
    });

    // HTTP 500 -> Error with status/message
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Boom" }, { status: 500 }));
    await expect(fetchRemoteSession()).rejects.toThrow("Boom");

    // Network failure -> friendly offline message
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(fetchRemoteSession()).rejects.toThrow("Can't reach Toki");
  });

  it("fetchHostProfiles and claimHostProfile call public endpoints without a pairing key", async () => {
    const fetchMock = setFetchMock(() => jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse([{ id: 1, name: "Mina", avatar: null, local: false }]))
      .mockResolvedValueOnce(jsonResponse({ key: "claimed_key_999999" }));

    const profiles = await fetchHostProfiles();
    expect(profiles).toHaveLength(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/profiles");

    const key = await claimHostProfile(1, "anilist-tok");
    expect(key).toBe("claimed_key_999999");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/claim");
  });
});
