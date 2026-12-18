import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  ANILIST_CLIENT_ID,
  PENDING_OAUTH_TTL_MS,
  beginOAuthLogin,
  buildAuthorizeUrl,
  clearPendingOAuthLogin,
  getPendingOAuthLogin,
  getStoredToken,
  hasPendingOAuthLogin,
  parseDeepLinkOAuthCallback,
  parseOAuthCallback,
  startPendingOAuthLogin,
} from "@/lib/anilist/auth";
import { getActiveProfileId, setActiveProfileId, upsertProfile } from "@/lib/profiles";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

const openedUrls: string[] = [];
let throwOnOpen = false;

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    open(url: string) {
      if (throwOnOpen) throw new Error("browser launch failed");
      openedUrls.push(url);
      return null;
    },
  },
  configurable: true,
});

describe("desktop OAuth deep-link gating", () => {
  beforeEach(() => {
    storage.clear();
    clearPendingOAuthLogin();
    openedUrls.length = 0;
    throwOnOpen = false;
    setActiveProfileId(null);
  });

  it("includes a cryptographic state parameter in buildAuthorizeUrl", () => {
    const first = new URL(buildAuthorizeUrl());
    const second = new URL(buildAuthorizeUrl());

    assert.equal(first.origin, "https://anilist.co");
    assert.equal(first.pathname, "/api/v2/oauth/authorize");
    assert.equal(first.searchParams.get("client_id"), ANILIST_CLIENT_ID);
    assert.equal(first.searchParams.get("response_type"), "token");

    const state1 = first.searchParams.get("state");
    const state2 = second.searchParams.get("state");
    assert.ok(state1 && state1.length >= 24, "expected non-empty cryptographic state");
    assert.ok(state2 && state2.length >= 24);
    assert.notEqual(state1, state2);

    const explicit = new URL(buildAuthorizeUrl("12345", "custom-nonce"));
    assert.equal(explicit.searchParams.get("client_id"), "12345");
    assert.equal(explicit.searchParams.get("state"), "custom-nonce");
  });

  it("rejects unsolicited toki://auth/callback deep links when beginOAuthLogin was not called", async () => {
    upsertProfile({ id: 1001, name: "ExistingUser", avatar: null });
    setActiveProfileId(1001);

    const unsolicitedDeepLink = "toki://auth/callback#access_token=inert_test_token_value";
    assert.equal(hasPendingOAuthLogin(), false);
    assert.equal(parseDeepLinkOAuthCallback(unsolicitedDeepLink), null);

    // Active profile remains unchanged and no token is written for an attacker profile.
    assert.equal(getActiveProfileId(), 1001);
    assert.equal(await getStoredToken(999999), null);
  });

  it("records pending login on beginOAuthLogin and accepts a matching callback once", async () => {
    await beginOAuthLogin();

    assert.equal(hasPendingOAuthLogin(), true);
    assert.equal(openedUrls.length, 1);

    const opened = new URL(openedUrls[0]);
    const expectedState = opened.searchParams.get("state");
    assert.ok(expectedState);
    assert.equal(getPendingOAuthLogin()?.state, expectedState);

    const callbackWithState = `toki://auth/callback#access_token=valid_tok_123&token_type=Bearer&state=${encodeURIComponent(expectedState)}`;
    assert.equal(parseDeepLinkOAuthCallback(callbackWithState), "valid_tok_123");

    // Simulate ingestOAuthCallback clearing pending state on consumption.
    clearPendingOAuthLogin();
    assert.equal(hasPendingOAuthLogin(), false);
    assert.equal(parseDeepLinkOAuthCallback(callbackWithState), null);
  });

  it("clears pending login if beginOAuthLogin fails to open the browser", async () => {
    throwOnOpen = true;
    await assert.rejects(() => beginOAuthLogin(), /browser launch failed/);
    assert.equal(hasPendingOAuthLogin(), false);
    assert.equal(parseDeepLinkOAuthCallback("toki://auth/callback#access_token=tok"), null);
  });

  it("accepts callbacks without echoed state during an active pending login, but rejects mismatched state", () => {
    const t0 = 1_700_000_000_000;
    const pending = startPendingOAuthLogin(t0);

    // AniList implicit grant may omit state in the redirect fragment.
    assert.equal(
      parseDeepLinkOAuthCallback("toki://auth/callback#access_token=no_state_tok", t0 + 1_000),
      "no_state_tok",
    );

    // Matching state in fragment or query succeeds.
    assert.equal(
      parseDeepLinkOAuthCallback(`toki://auth/callback#access_token=frag_tok&state=${pending.state}`, t0 + 1_000),
      "frag_tok",
    );
    assert.equal(
      parseDeepLinkOAuthCallback(`toki://auth/callback?state=${pending.state}#access_token=query_tok`, t0 + 1_000),
      "query_tok",
    );

    // Mismatched or empty state is rejected.
    assert.equal(
      parseDeepLinkOAuthCallback("toki://auth/callback#access_token=bad_tok&state=wrong-state", t0 + 1_000),
      null,
    );
    assert.equal(
      parseDeepLinkOAuthCallback("toki://auth/callback#access_token=bad_tok&state=", t0 + 1_000),
      null,
    );
    assert.equal(
      parseDeepLinkOAuthCallback("toki://auth/callback?state=wrong-state#access_token=bad_tok", t0 + 1_000),
      null,
    );
  });

  it("rejects and clears expired pending logins", () => {
    const t0 = 1_700_000_000_000;
    const pending = startPendingOAuthLogin(t0);
    const url = `toki://auth/callback#access_token=late_tok&state=${pending.state}`;

    assert.equal(parseDeepLinkOAuthCallback(url, t0 + PENDING_OAUTH_TTL_MS - 1), "late_tok");
    assert.equal(parseDeepLinkOAuthCallback(url, t0 + PENDING_OAUTH_TTL_MS), null);
    assert.equal(hasPendingOAuthLogin(t0 + PENDING_OAUTH_TTL_MS), false);
    assert.equal(storage.getItem("toki:pending-oauth-login"), null);
  });

  it("rejects non-toki://auth/callback URIs even during an active pending login", () => {
    const t0 = 1_700_000_000_000;
    const { state } = startPendingOAuthLogin(t0);

    const invalidUris = [
      `https://anilist.co/auth/callback#access_token=tok&state=${state}`,
      `toki://other/callback#access_token=tok&state=${state}`,
      `toki://auth/other#access_token=tok&state=${state}`,
      `toki://auth/callback/extra#access_token=tok&state=${state}`,
      `toki://auth:8080/callback#access_token=tok&state=${state}`,
      `toki://user@auth/callback#access_token=tok&state=${state}`,
      `toki://auth/callback?access_token=tok&state=${state}`,
      "toki://auth/callback#access_token=",
      "toki://auth/callback#access_token=%20%20",
      "toki://auth/callback",
      "bare_token_without_scheme",
      "",
      "   ",
    ];

    for (const uri of invalidUris) {
      assert.equal(parseDeepLinkOAuthCallback(uri, t0 + 1_000), null, `expected rejection for ${uri}`);
    }
  });

  it("persists pending login in localStorage for cold-start getCurrent() handling", () => {
    const t0 = 1_700_000_000_000;
    const { state } = startPendingOAuthLogin(t0);

    const persisted = storage.getItem("toki:pending-oauth-login");
    assert.ok(persisted, "expected pending login to be stored in localStorage");
    const parsed = JSON.parse(persisted) as { state: string; expiresAt: number };
    assert.equal(parsed.state, state);
    assert.equal(parsed.expiresAt, t0 + PENDING_OAUTH_TTL_MS);

    assert.equal(
      parseDeepLinkOAuthCallback(`toki://auth/callback#access_token=cold_start_tok&state=${state}`, t0 + 5_000),
      "cold_start_tok",
    );
  });

  it("keeps manual token paste working via parseOAuthCallback without a pending login", () => {
    assert.equal(hasPendingOAuthLogin(), false);
    assert.equal(parseOAuthCallback("bare_pin_token_abc"), "bare_pin_token_abc");
    assert.equal(
      parseOAuthCallback("toki://auth/callback#access_token=pasted_tok&token_type=Bearer"),
      "pasted_tok",
    );
    assert.equal(parseOAuthCallback("#access_token=fragment_tok"), "fragment_tok");
    assert.equal(parseOAuthCallback("?access_token=query_tok"), "query_tok");
    assert.equal(parseOAuthCallback("   "), null);
  });
});
