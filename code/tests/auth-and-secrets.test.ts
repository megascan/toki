import test from "node:test";
import assert from "node:assert/strict";
import { KEYRING_IPC_TIMEOUT_MS, withTimeout } from "@/lib/secrets";
import { createTokenStorage, type KeyValueStore } from "@/lib/anilist/auth";
import { createWebhookStorage } from "@/lib/discover/store";
import { AniListError, anilistRequest, isAuthFailure, onAniListUnauthorized } from "@/lib/anilist/client";
import { fetchAnimeListsWithFallback } from "@/lib/anilist/hooks";

function createMemoryStore(initial: Record<string, unknown> = {}): KeyValueStore & { data: Map<string, unknown>; saves: number } {
  const data = new Map<string, unknown>(Object.entries(initial));
  const store = {
    data,
    saves: 0,
    async get<T>(key: string): Promise<T | undefined> {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      data.set(key, value);
    },
    async has(key: string): Promise<boolean> {
      return data.has(key);
    },
    async delete(key: string): Promise<boolean> {
      return data.delete(key);
    },
    async save(): Promise<void> {
      store.saves += 1;
    },
  };
  return store;
}

function createFakeLocalStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

test("secrets.ts withTimeout rejects a simulated 10s stall within 3s", async () => {
  assert.equal(KEYRING_IPC_TIMEOUT_MS, 3_000);
  const start = Date.now();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<string>((resolve) => {
    stallTimer = setTimeout(() => resolve("too-late"), 10_000);
  });
  await assert.rejects(
    () => withTimeout(stalled, KEYRING_IPC_TIMEOUT_MS, "secret_get"),
    /secret_get timed out after 3000ms/,
  );
  if (stallTimer) clearTimeout(stallTimer);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 2_800 && elapsed < 4_000, `expected ~3s timeout, took ${elapsed}ms`);
});

test("auth.ts: corrupt toki-auth.json does not block reading or saving when keyring works", async () => {
  const keyring = new Map<string, string>();
  const storage = createTokenStorage({
    inTauri: () => true,
    inRemote: () => false,
    keyringGet: async (k) => keyring.get(k) ?? null,
    keyringSet: async (k, v) => {
      keyring.set(k, v);
    },
    keyringDelete: async (k) => {
      keyring.delete(k);
    },
    loadStore: async () => {
      throw new Error("corrupt toki-auth.json");
    },
    getLocalStorage: () => null,
    now: () => 1_000,
  });

  await storage.setStoredToken(42, "tok-good");
  assert.equal(keyring.get("anilist_access_token:42"), "tok-good");
  assert.equal(await storage.getStoredToken(42), "tok-good");
});

test("auth.ts: newer fallback token wins over stale keyring entry and promotes on recovery", async () => {
  const keyring = new Map<string, string>([["anilist_access_token:7", "old-keyring-tok"]]);
  const store = createMemoryStore();
  let keyringDown = true;
  let clock = 1000;

  const storage = createTokenStorage({
    inTauri: () => true,
    inRemote: () => false,
    keyringGet: async (k) => {
      if (keyringDown) throw new Error("secret_get timed out after 3000ms");
      return keyring.get(k) ?? null;
    },
    keyringSet: async (k, v) => {
      if (keyringDown) throw new Error("secret_set timed out after 3000ms");
      keyring.set(k, v);
    },
    keyringDelete: async (k) => {
      if (keyringDown) throw new Error("secret_delete timed out after 3000ms");
      keyring.delete(k);
    },
    loadStore: async () => store,
    getLocalStorage: () => null,
    now: () => ++clock,
  });

  // Save new token while keyring is down -> lands in fallback with metadata.
  await storage.setStoredToken(7, "new-fallback-tok");
  assert.equal(store.data.get("anilist_access_token:7"), "new-fallback-tok");
  assert.deepEqual(store.data.get("meta:anilist_access_token:7"), {
    source: "fallback",
    updatedAt: 1001,
  });

  // Restore keyring (which still holds old-keyring-tok).
  keyringDown = false;
  const read = await storage.getStoredToken(7);
  assert.equal(read, "new-fallback-tok");
  // Opportunistically promoted into keyring and plaintext fallback cleared!
  assert.equal(keyring.get("anilist_access_token:7"), "new-fallback-tok");
  assert.equal(store.data.has("anilist_access_token:7"), false);
  assert.equal((store.data.get("meta:anilist_access_token:7") as { source: string }).source, "keyring");
});

test("auth.ts: clearing a rejected stale token removes only the matching copy", async () => {
  // Case 1: stale token in keyring, newer token in fallback.
  {
    const keyring = new Map<string, string>([["anilist_access_token:9", "stale-tok"]]);
    const store = createMemoryStore({
      "anilist_access_token:9": "newer-fallback-tok",
      "meta:anilist_access_token:9": { source: "fallback", updatedAt: 500 },
    });
    const storage = createTokenStorage({
      inTauri: () => true,
      inRemote: () => false,
      keyringGet: async (k) => keyring.get(k) ?? null,
      keyringSet: async (k, v) => {
        keyring.set(k, v);
      },
      keyringDelete: async (k) => {
        keyring.delete(k);
      },
      loadStore: async () => store,
      getLocalStorage: () => null,
      now: () => 600,
    });

    await storage.clearStoredToken(9, "stale-tok");
    assert.equal(keyring.has("anilist_access_token:9"), false);
    assert.equal(store.data.get("anilist_access_token:9"), "newer-fallback-tok");
  }

  // Case 2: stale token in fallback, newer token in keyring.
  {
    const keyring = new Map<string, string>([["anilist_access_token:9", "newer-keyring-tok"]]);
    const store = createMemoryStore({
      "anilist_access_token:9": "stale-tok",
      "meta:anilist_access_token:9": { source: "fallback", updatedAt: 500 },
    });
    const storage = createTokenStorage({
      inTauri: () => true,
      inRemote: () => false,
      keyringGet: async (k) => keyring.get(k) ?? null,
      keyringSet: async (k, v) => {
        keyring.set(k, v);
      },
      keyringDelete: async (k) => {
        keyring.delete(k);
      },
      loadStore: async () => store,
      getLocalStorage: () => null,
      now: () => 600,
    });

    await storage.clearStoredToken(9, "stale-tok");
    assert.equal(keyring.get("anilist_access_token:9"), "newer-keyring-tok");
    assert.equal(store.data.has("anilist_access_token:9"), false);
    assert.equal(store.data.has("meta:anilist_access_token:9"), false);
  }
});

test("auth.ts: preserves browser-only and remote storage when inTauri() is false", async () => {
  // Browser-only (not remote): writes to localStorage.
  const ls1 = createFakeLocalStorage();
  const browserStorage = createTokenStorage({
    inTauri: () => false,
    inRemote: () => false,
    keyringGet: async () => {
      throw new Error("should not call keyring");
    },
    keyringSet: async () => {
      throw new Error("should not call keyring");
    },
    keyringDelete: async () => {
      throw new Error("should not call keyring");
    },
    loadStore: async () => {
      throw new Error("should not load tauri store");
    },
    getLocalStorage: () => ls1,
    now: () => 1,
  });
  await browserStorage.setStoredToken(1, "browser-tok");
  assert.equal(ls1.getItem("anilist_access_token:1"), "browser-tok");
  assert.equal(await browserStorage.getStoredToken(1), "browser-tok");

  // Remote paired phone: keeps in memory only, never localStorage.
  const ls2 = createFakeLocalStorage();
  const remoteStorage = createTokenStorage({
    inTauri: () => false,
    inRemote: () => true,
    keyringGet: async () => {
      throw new Error("should not call keyring");
    },
    keyringSet: async () => {
      throw new Error("should not call keyring");
    },
    keyringDelete: async () => {
      throw new Error("should not call keyring");
    },
    loadStore: async () => {
      throw new Error("should not load tauri store");
    },
    getLocalStorage: () => ls2,
    now: () => 1,
  });
  await remoteStorage.setStoredToken(2, "remote-tok");
  assert.equal(ls2.getItem("anilist_access_token:2"), null);
  assert.equal(await remoteStorage.getStoredToken(2), "remote-tok");
});

test("discover/store.ts: getWebhookUrl and setWebhookUrl fall back to plugin store and promote on recovery", async () => {
  const keyring = new Map<string, string>();
  const store = createMemoryStore();
  let keyringDown = true;

  const webhooks = createWebhookStorage({
    inTauri: () => true,
    keyringGet: async (k) => {
      if (keyringDown) throw new Error("secret_get timed out after 3000ms");
      return keyring.get(k) ?? null;
    },
    keyringSet: async (k, v) => {
      if (keyringDown) throw new Error("secret_set timed out after 3000ms");
      keyring.set(k, v);
    },
    keyringDelete: async (k) => {
      if (keyringDown) throw new Error("secret_delete timed out after 3000ms");
      keyring.delete(k);
    },
    loadStore: async () => store,
    getLocalStorage: () => null,
    now: () => 999,
  });

  await webhooks.setWebhookUrl(5, "https://discord.com/api/webhooks/123/abc");
  assert.equal(store.data.get("discord_webhook_url:5"), "https://discord.com/api/webhooks/123/abc");
  assert.equal(await webhooks.getWebhookUrl(5), "https://discord.com/api/webhooks/123/abc");

  // Restore keyring -> read promotes and clears plaintext fallback.
  keyringDown = false;
  assert.equal(await webhooks.getWebhookUrl(5), "https://discord.com/api/webhooks/123/abc");
  assert.equal(keyring.get("discord_webhook_url:5"), "https://discord.com/api/webhooks/123/abc");
  assert.equal(store.data.has("discord_webhook_url:5"), false);

  // Clear removes from both stores.
  await webhooks.setWebhookUrl(5, null);
  assert.equal(keyring.has("discord_webhook_url:5"), false);
  assert.equal(store.data.has("discord_webhook_url:5"), false);
});

test("client.ts: emits unauthorized event on HTTP 401 for authenticated requests only", async () => {
  const originalFetch = globalThis.fetch;
  const events: Array<{ token: string; status: number }> = [];
  const unsubscribe = onAniListUnauthorized((ev) => {
    events.push({ token: ev.token, status: ev.error.status });
  });

  try {
    // Authenticated 401 -> emits event.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ message: "Invalid token", status: 401 }] }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => anilistRequest("query { Viewer { id } }", undefined, "expired-tok"), (err: unknown) => {
      return err instanceof AniListError && err.status === 401;
    });
    assert.deepEqual(events, [{ token: "expired-tok", status: 401 }]);

    // Unauthenticated 401 -> does NOT emit event.
    await assert.rejects(() => anilistRequest("query { Viewer { id } }", undefined, null));
    assert.equal(events.length, 1);

    // Authenticated 403 -> does NOT emit event.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ message: "Forbidden", status: 403 }] }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => anilistRequest("query { Viewer { id } }", undefined, "valid-tok"), (err: unknown) => {
      return err instanceof AniListError && err.status === 403;
    });
    assert.equal(events.length, 1);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test("auth-context.tsx: isAuthFailure is strictly restricted to HTTP 401", () => {
  assert.equal(isAuthFailure(new AniListError("Invalid token", 401)), true);
  assert.equal(isAuthFailure(new AniListError("Forbidden", 403)), false);
  assert.equal(isAuthFailure(new AniListError("Unauthorized", 403)), false);
  assert.equal(isAuthFailure(new AniListError("Server error", 500)), false);
  assert.equal(isAuthFailure(new Error("Unauthorized 401")), false);
});

test("hooks.ts: fetchAnimeListsWithFallback rethrows HTTP 401 instead of returning cached snapshot", async () => {
  const cachedCollection = {
    user: { id: 123, name: "Test", avatar: { large: null, medium: null } },
    lists: [],
  };

  // 401 must rethrow and NOT return fromCache: true.
  await assert.rejects(
    () =>
      fetchAnimeListsWithFallback("expired-tok", 123, {
        fetchCollection: async () => {
          throw new AniListError("AniList HTTP 401: Invalid token", 401);
        },
        readCache: async () => ({ userId: 123, collection: cachedCollection, cachedAt: 12345 }),
        writeCache: async () => undefined,
      }),
    (err: unknown) => err instanceof AniListError && err.status === 401,
  );

  // Transient 403 or network error still falls back to cached snapshot.
  const offline = await fetchAnimeListsWithFallback("valid-tok", 123, {
    fetchCollection: async () => {
      throw new AniListError("AniList HTTP 403", 403);
    },
    readCache: async () => ({ userId: 123, collection: cachedCollection, cachedAt: 12345 }),
    writeCache: async () => undefined,
  });
  assert.equal(offline.fromCache, true);
  assert.equal(offline.cachedAt, 12345);
});
