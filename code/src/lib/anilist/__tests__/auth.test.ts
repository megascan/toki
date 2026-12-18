import { describe, expect, it, vi } from "vitest";
import {
  ANILIST_CLIENT_ID,
  buildAuthorizeUrl,
  clearLegacyToken,
  clearStoredToken,
  getLegacyToken,
  getStoredToken,
  openExternal,
  parseOAuthCallback,
  setStoredToken,
  tokenUserId,
} from "@/lib/anilist/auth";
import {
  enableRemote,
  enableTauri,
  getMockStoreMap,
  makeJwt,
  mockKeyring,
  mockKeyringFailure,
  openUrlMock,
} from "@/test/harness";

describe("anilist/auth", () => {
  describe("browser & remote token storage", () => {
    it("stores and clears profile tokens in localStorage when not in Tauri or remote mode", async () => {
      await setStoredToken(7, "browser-tok");
      expect(localStorage.getItem("anilist_access_token:7")).toBe("browser-tok");
      await expect(getStoredToken(7)).resolves.toBe("browser-tok");

      await clearStoredToken(7);
      expect(localStorage.getItem("anilist_access_token:7")).toBeNull();
      await expect(getStoredToken(7)).resolves.toBeNull();
    });

    it("keeps tokens in memory only (not localStorage) in remote mode", async () => {
      enableRemote();
      await setStoredToken(9, "remote-tok");
      expect(localStorage.getItem("anilist_access_token:9")).toBeNull();
      await expect(getStoredToken(9)).resolves.toBe("remote-tok");
    });

    it("reads and clears legacy unscoped tokens", async () => {
      localStorage.setItem("anilist_access_token", "legacy-tok");
      await expect(getLegacyToken()).resolves.toBe("legacy-tok");
      await clearLegacyToken();
      await expect(getLegacyToken()).resolves.toBeNull();
    });
  });

  describe("Tauri keyring & plaintext store fallbacks", () => {
    it("writes to OS keyring and removes stale plaintext copy from plugin-store", async () => {
      enableTauri();
      const keyring = mockKeyring();
      const storeMap = getMockStoreMap("toki-auth.json");
      storeMap.set("anilist_access_token:12", "old-plaintext");

      await setStoredToken(12, "fresh-keyring-tok");
      expect(keyring.get("anilist_access_token:12")).toBe("fresh-keyring-tok");
      expect(storeMap.has("anilist_access_token:12")).toBe(false);
      await expect(getStoredToken(12)).resolves.toBe("fresh-keyring-tok");

      await clearStoredToken(12);
      expect(keyring.has("anilist_access_token:12")).toBe(false);
      await expect(getStoredToken(12)).resolves.toBeNull();
    });

    it("falls back to plaintext plugin-store when OS keyring throws", async () => {
      enableTauri();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mockKeyringFailure("No Secret Service");

      await setStoredToken(15, "fallback-tok");
      expect(getMockStoreMap("toki-auth.json").get("anilist_access_token:15")).toBe("fallback-tok");
      await expect(getStoredToken(15)).resolves.toBe("fallback-tok");

      await clearStoredToken(15);
      expect(getMockStoreMap("toki-auth.json").has("anilist_access_token:15")).toBe(false);
      expect(warn).toHaveBeenCalled();
    });
  });

  describe("tokenUserId base64url JWT decoding", () => {
    it("decodes valid base64url JWT payloads (including -/_ chars and unpadded length)", () => {
      const jwt = makeJwt({ sub: "123456", note: "a+b/c???" });
      expect(tokenUserId(jwt)).toBe(123456);
    });

    it("returns null for invalid, non-positive, or non-integer sub claims", () => {
      expect(tokenUserId("not-a-jwt")).toBeNull();
      expect(tokenUserId("a.!!!invalid!!!.c")).toBeNull();
      expect(tokenUserId(makeJwt({ sub: "0" }))).toBeNull();
      expect(tokenUserId(makeJwt({ sub: -5 }))).toBeNull();
      expect(tokenUserId(makeJwt({ sub: "abc" }))).toBeNull();
      expect(tokenUserId(makeJwt({}))).toBeNull();
    });
  });

  describe("parseOAuthCallback", () => {
    it("parses bare tokens, hash fragments, deep links, and query strings", () => {
      expect(parseOAuthCallback("  bare.jwt.token  ")).toBe("bare.jwt.token");
      expect(
        parseOAuthCallback("toki://auth/callback#access_token=hashTok&token_type=Bearer&expires_in=31536000"),
      ).toBe("hashTok");
      expect(parseOAuthCallback("#access_token=justHash")).toBe("justHash");
      expect(parseOAuthCallback("https://example.com/cb?access_token=queryTok&state=1")).toBe("queryTok");
      expect(parseOAuthCallback("access_token=rawParam&token_type=Bearer")).toBe("rawParam");
    });

    it("returns null for empty, whitespace-only, or tokenless URLs", () => {
      expect(parseOAuthCallback("")).toBeNull();
      expect(parseOAuthCallback("   ")).toBeNull();
      expect(parseOAuthCallback("toki://auth/callback#error=access_denied")).toBeNull();
      expect(parseOAuthCallback("not a token with spaces")).toBeNull();
    });
  });

  describe("buildAuthorizeUrl & openExternal", () => {
    it("builds implicit grant authorize URL with default or custom client id", () => {
      const url = new URL(buildAuthorizeUrl());
      expect(url.origin + url.pathname).toBe("https://anilist.co/api/v2/oauth/authorize");
      expect(url.searchParams.get("client_id")).toBe(ANILIST_CLIENT_ID);
      expect(url.searchParams.get("response_type")).toBe("token");

      const custom = new URL(buildAuthorizeUrl("99999"));
      expect(custom.searchParams.get("client_id")).toBe("99999");
    });

    it("opens external URL via plugin-opener in Tauri and window.open in browser", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      await openExternal("https://anilist.co");
      expect(openSpy).toHaveBeenCalledWith("https://anilist.co/", "_blank", "noopener,noreferrer");
      expect(openUrlMock).not.toHaveBeenCalled();

      enableTauri();
      await openExternal("https://anilist.co");
      expect(openUrlMock).toHaveBeenCalledWith("https://anilist.co/");
    });
  });
});
