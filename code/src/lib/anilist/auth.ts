import { Store } from "@tauri-apps/plugin-store";
import { inRemote } from "@/lib/remote";
import { inTauri, keyringDelete, keyringGet, keyringSet, type SecretKey } from "@/lib/secrets";

const LEGACY_KEY = "anilist_access_token";
const STORE_FILE = "toki-auth.json";

export type TokenMeta = {
  source: "keyring" | "fallback";
  updatedAt: number;
};

export type KeyValueStore = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  save(): Promise<void>;
};

export type TokenStorageDeps = {
  inTauri: () => boolean;
  inRemote: () => boolean;
  keyringGet: (key: SecretKey) => Promise<string | null>;
  keyringSet: (key: SecretKey, value: string) => Promise<void>;
  keyringDelete: (key: SecretKey) => Promise<void>;
  loadStore: () => Promise<KeyValueStore>;
  getLocalStorage: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  now: () => number;
};

function metaKey(key: SecretKey): string {
  return `meta:${key}`;
}

/** Each profile's token has its own entry (lib/profiles). */
function tokenKey(profileId: number): SecretKey {
  return `anilist_access_token:${profileId}`;
}

// The token is (almost) full-account scope, so on desktop it lives in the OS
// credential store (lib/secrets). plugin-store is only a fallback when no
// keyring is usable (e.g. no Secret Service daemon).

export function createTokenStorage(deps: TokenStorageDeps) {
  const memory = new Map<string, string>();

  async function getStoreSafe(): Promise<KeyValueStore | null> {
    try {
      return await deps.loadStore();
    } catch (e) {
      console.warn("toki: auth fallback store unavailable", e);
      return null;
    }
  }

  async function readFallback(
    store: KeyValueStore | null,
    key: SecretKey,
  ): Promise<{ fallbackToken: string | null; meta: TokenMeta | null }> {
    if (!store) return { fallbackToken: null, meta: null };
    try {
      const [token, meta] = await Promise.all([
        store.get<string>(key),
        store.get<TokenMeta>(metaKey(key)),
      ]);
      return {
        fallbackToken: typeof token === "string" && token ? token : null,
        meta: meta && (meta.source === "keyring" || meta.source === "fallback") ? meta : null,
      };
    } catch (e) {
      console.warn("toki: failed to read auth fallback store", e);
      return { fallbackToken: null, meta: null };
    }
  }

  async function promoteToKeyring(
    key: SecretKey,
    token: string,
    store: KeyValueStore | null,
  ): Promise<void> {
    try {
      await deps.keyringSet(key, token);
      if (store) {
        try {
          if (await store.has(key)) await store.delete(key);
          await store.set(metaKey(key), { source: "keyring", updatedAt: deps.now() } satisfies TokenMeta);
          await store.save();
        } catch (e) {
          console.warn("toki: failed to clear promoted fallback token", e);
        }
      }
    } catch (e) {
      console.warn("toki: keyring unavailable during fallback promotion", e);
    }
  }

  async function readToken(key: SecretKey): Promise<string | null> {
    if (!deps.inTauri()) {
      return memory.get(key) ?? deps.getLocalStorage()?.getItem(key) ?? null;
    }

    const store = await getStoreSafe();
    const { fallbackToken, meta } = await readFallback(store, key);

    if (fallbackToken && meta?.source === "fallback") {
      await promoteToKeyring(key, fallbackToken, store);
      return fallbackToken;
    }

    try {
      const fromKeyring = await deps.keyringGet(key);
      if (fromKeyring) return fromKeyring;
      if (fallbackToken) {
        // Keyring is healthy (returned null) and a pre-metadata fallback token exists.
        await promoteToKeyring(key, fallbackToken, store);
        return fallbackToken;
      }
      return null;
    } catch (e) {
      console.warn("toki: keyring unavailable, using plaintext store", e);
      return fallbackToken;
    }
  }

  async function writeToken(key: SecretKey, token: string): Promise<void> {
    if (!deps.inTauri()) {
      memory.set(key, token);
      // A paired phone gets the token fresh from the computer each launch.
      if (!deps.inRemote()) deps.getLocalStorage()?.setItem(key, token);
      return;
    }

    try {
      await deps.keyringSet(key, token);
      // Never leave a stale plaintext copy behind once the keyring has it.
      const store = await getStoreSafe();
      if (store) {
        try {
          if (await store.has(key)) await store.delete(key);
          await store.set(metaKey(key), { source: "keyring", updatedAt: deps.now() } satisfies TokenMeta);
          await store.save();
        } catch (e) {
          console.warn("toki: failed to update auth metadata after keyring write", e);
        }
      }
    } catch (e) {
      console.warn("toki: keyring unavailable, storing token in plaintext store", e);
      const store = await deps.loadStore();
      await store.set(key, token);
      await store.set(metaKey(key), { source: "fallback", updatedAt: deps.now() } satisfies TokenMeta);
      await store.save();
    }
  }

  async function deleteToken(key: SecretKey, expectedToken?: string): Promise<void> {
    if (!deps.inTauri()) {
      const ls = deps.getLocalStorage();
      if (expectedToken === undefined) {
        memory.delete(key);
        ls?.removeItem(key);
      } else {
        if (memory.get(key) === expectedToken) memory.delete(key);
        if (ls?.getItem(key) === expectedToken) ls.removeItem(key);
      }
      return;
    }

    let deletedFromKeyring = false;
    try {
      if (expectedToken === undefined) {
        await deps.keyringDelete(key);
        deletedFromKeyring = true;
      } else {
        const current = await deps.keyringGet(key);
        if (current === expectedToken) {
          await deps.keyringDelete(key);
          deletedFromKeyring = true;
        }
      }
    } catch (e) {
      console.warn("toki: keyring delete failed", e);
    }

    const store = await getStoreSafe();
    if (!store) return;
    try {
      let dirty = false;
      if (expectedToken === undefined) {
        if (await store.has(key)) {
          await store.delete(key);
          dirty = true;
        }
        if (await store.has(metaKey(key))) {
          await store.delete(metaKey(key));
          dirty = true;
        }
      } else {
        const currentFallback = await store.get<string>(key);
        const meta = await store.get<TokenMeta>(metaKey(key));
        if (currentFallback === expectedToken) {
          await store.delete(key);
          dirty = true;
          if (meta?.source === "fallback") {
            await store.delete(metaKey(key));
          }
        } else if (!currentFallback && deletedFromKeyring && meta?.source === "keyring") {
          await store.delete(metaKey(key));
          dirty = true;
        }
      }
      if (dirty) await store.save();
    } catch (e) {
      console.warn("toki: fallback store delete failed", e);
    }
  }

  return {
    getStoredToken: (profileId: number) => readToken(tokenKey(profileId)),
    setStoredToken: (profileId: number, token: string) => writeToken(tokenKey(profileId), token),
    clearStoredToken: (profileId: number, expectedToken?: string) =>
      deleteToken(tokenKey(profileId), expectedToken),
    getLegacyToken: () => readToken(LEGACY_KEY),
    clearLegacyToken: (expectedToken?: string) => deleteToken(LEGACY_KEY, expectedToken),
  };
}

const defaultStorage = createTokenStorage({
  inTauri,
  inRemote,
  keyringGet,
  keyringSet,
  keyringDelete,
  loadStore: () => Store.load(STORE_FILE),
  getLocalStorage: () => (typeof localStorage !== "undefined" ? localStorage : null),
  now: () => Date.now(),
});

export function getStoredToken(profileId: number): Promise<string | null> {
  return defaultStorage.getStoredToken(profileId);
}

export function setStoredToken(profileId: number, token: string): Promise<void> {
  return defaultStorage.setStoredToken(profileId, token);
}

export function clearStoredToken(profileId: number, expectedToken?: string): Promise<void> {
  return defaultStorage.clearStoredToken(profileId, expectedToken);
}

/** The single token from before profiles existed (migrated into the first profile). */
export function getLegacyToken(): Promise<string | null> {
  return defaultStorage.getLegacyToken();
}

export function clearLegacyToken(expectedToken?: string): Promise<void> {
  return defaultStorage.clearLegacyToken(expectedToken);
}

/**
 * AniList tokens are JWTs whose `sub` is the user id — lets the legacy token
 * migrate into a profile without a network round trip. Not verified (no need:
 * it only picks a storage slot; AniList still authenticates every request).
 */
export function tokenUserId(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="))) as { sub?: unknown };
    const id = Number(json.sub);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Toki's AniList API client. Public by design: the implicit grant puts it in
 * the authorize URL and never uses the client secret (which must stay private).
 * Forks can point at their own client with VITE_ANILIST_CLIENT_ID.
 */
export const ANILIST_CLIENT_ID =
  (import.meta.env.VITE_ANILIST_CLIENT_ID as string | undefined)?.trim() || "50558";

/** Must match the Redirect URL registered on the AniList client above. */
export const ANILIST_REDIRECT_URI = "toki://auth/callback";

/**
 * A second client for browsers on other devices (server mode), which can't
 * open toki:// links. Its Redirect URL is AniList's pin page, which shows the
 * token for the person to copy back into Toki. Unset → phones pair by QR only.
 */
export const ANILIST_PIN_CLIENT_ID =
  (import.meta.env.VITE_ANILIST_PIN_CLIENT_ID as string | undefined)?.trim() || null;

export function buildAuthorizeUrl(clientId = ANILIST_CLIENT_ID): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "token",
  });
  return `https://anilist.co/api/v2/oauth/authorize?${params.toString()}`;
}

/** Open in the system browser (Tauri) or a new tab (browser-only Vite). */
export async function openExternal(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
  const safeUrl = parsed.toString();
  if (inTauri()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(safeUrl);
    return;
  }
  window.open(safeUrl, "_blank", "noopener,noreferrer");
}

export async function beginOAuthLogin(): Promise<void> {
  await openExternal(buildAuthorizeUrl());
}

export function parseOAuthCallback(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Pin page: user pastes the bare token (no query/hash).
  if (
    !trimmed.includes("access_token=") &&
    !trimmed.includes("#") &&
    !trimmed.includes("://") &&
    !/\s/.test(trimmed)
  ) {
    return trimmed;
  }

  let hash = trimmed;
  if (trimmed.includes("#")) hash = trimmed.slice(trimmed.indexOf("#") + 1);
  else if (trimmed.includes("access_token=")) {
    hash = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
  }
  return new URLSearchParams(hash).get("access_token")?.trim() || null;
}
