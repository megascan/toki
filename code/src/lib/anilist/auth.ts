import { Store } from "@tauri-apps/plugin-store";
import { inRemote } from "@/lib/remote";
import { inTauri, keyringDelete, keyringGet, keyringSet, type SecretKey } from "@/lib/secrets";

const LEGACY_KEY = "anilist_access_token";
const STORE_FILE = "toki-auth.json";

const memory = new Map<string, string>();

/** Each profile's token has its own entry (lib/profiles). */
function tokenKey(profileId: number): SecretKey {
  return `anilist_access_token:${profileId}`;
}

async function getStore(): Promise<Store | null> {
  if (!inTauri()) return null;
  return Store.load(STORE_FILE);
}

// The token is (almost) full-account scope, so on desktop it lives in the OS
// credential store (lib/secrets). plugin-store is only a fallback when no
// keyring is usable (e.g. no Secret Service daemon).

async function readToken(key: SecretKey): Promise<string | null> {
  const store = await getStore();
  if (!store) return memory.get(key) ?? localStorage.getItem(key);
  try {
    const fromKeyring = await keyringGet(key);
    if (fromKeyring) return fromKeyring;
  } catch (e) {
    console.warn("toki: keyring unavailable, using plaintext store", e);
  }
  // Plaintext fallback, or a pre-keyring token (re-saved to the keyring by setStoredToken).
  return (await store.get<string>(key)) ?? null;
}

async function deleteToken(key: SecretKey): Promise<void> {
  const store = await getStore();
  if (!store) {
    memory.delete(key);
    localStorage.removeItem(key);
    return;
  }
  try {
    await keyringDelete(key);
  } catch (e) {
    console.warn("toki: keyring delete failed", e);
  }
  if (await store.has(key)) {
    await store.delete(key);
    await store.save();
  }
}

export function getStoredToken(profileId: number): Promise<string | null> {
  return readToken(tokenKey(profileId));
}

export async function setStoredToken(profileId: number, token: string): Promise<void> {
  const key = tokenKey(profileId);
  const store = await getStore();
  if (!store) {
    memory.set(key, token);
    // A paired phone gets the token fresh from the computer each launch.
    if (!inRemote()) localStorage.setItem(key, token);
    return;
  }
  try {
    await keyringSet(key, token);
    // Never leave a stale plaintext copy behind once the keyring has it.
    if (await store.has(key)) {
      await store.delete(key);
      await store.save();
    }
  } catch (e) {
    console.warn("toki: keyring unavailable, storing token in plaintext store", e);
    await store.set(key, token);
    await store.save();
  }
}

export function clearStoredToken(profileId: number): Promise<void> {
  return deleteToken(tokenKey(profileId));
}

/** The single token from before profiles existed (migrated into the first profile). */
export function getLegacyToken(): Promise<string | null> {
  return readToken(LEGACY_KEY);
}

export function clearLegacyToken(): Promise<void> {
  return deleteToken(LEGACY_KEY);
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

export type PendingOAuthLogin = {
  state: string;
  expiresAt: number;
};

const PENDING_OAUTH_KEY = "toki:pending-oauth-login";
export const PENDING_OAUTH_TTL_MS = 5 * 60 * 1000;

let memoryPendingLogin: PendingOAuthLogin | null = null;

function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function readPendingLogin(): PendingOAuthLogin | null {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(PENDING_OAUTH_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PendingOAuthLogin>;
      if (typeof parsed.state === "string" && parsed.state.length > 0 && typeof parsed.expiresAt === "number") {
        return { state: parsed.state, expiresAt: parsed.expiresAt };
      }
      return null;
    }
  } catch {
    // Fall back to in-memory state when localStorage is unavailable.
  }
  return memoryPendingLogin;
}

function writePendingLogin(pending: PendingOAuthLogin | null): void {
  memoryPendingLogin = pending;
  try {
    if (typeof localStorage !== "undefined") {
      if (pending) localStorage.setItem(PENDING_OAUTH_KEY, JSON.stringify(pending));
      else localStorage.removeItem(PENDING_OAUTH_KEY);
    }
  } catch {
    // In-memory state is already updated.
  }
}

export function startPendingOAuthLogin(now = Date.now()): PendingOAuthLogin {
  const pending: PendingOAuthLogin = {
    state: generateOAuthState(),
    expiresAt: now + PENDING_OAUTH_TTL_MS,
  };
  writePendingLogin(pending);
  return pending;
}

export function getPendingOAuthLogin(now = Date.now()): PendingOAuthLogin | null {
  const pending = readPendingLogin();
  if (!pending) return null;
  if (pending.expiresAt <= now) {
    clearPendingOAuthLogin();
    return null;
  }
  return pending;
}

export function hasPendingOAuthLogin(now = Date.now()): boolean {
  return getPendingOAuthLogin(now) !== null;
}

export function clearPendingOAuthLogin(): void {
  writePendingLogin(null);
}

export function buildAuthorizeUrl(clientId = ANILIST_CLIENT_ID, state?: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "token",
    state: state ?? generateOAuthState(),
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
  const { state } = startPendingOAuthLogin();
  try {
    await openExternal(buildAuthorizeUrl(ANILIST_CLIENT_ID, state));
  } catch (err) {
    clearPendingOAuthLogin();
    throw err;
  }
}

/**
 * Strict parser for desktop OAuth deep links (`toki://auth/callback#access_token=...`).
 * Requires an active, unexpired pending desktop login and validates a matching
 * `state` parameter whenever returned by AniList.
 */
export function parseDeepLinkOAuthCallback(input: string, now = Date.now()): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "toki:" ||
    parsed.hostname !== "auth" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/callback"
  ) {
    return null;
  }

  if (!parsed.hash.startsWith("#") || parsed.hash.length <= 1) return null;

  const hashParams = new URLSearchParams(parsed.hash.slice(1));
  const accessToken = hashParams.get("access_token")?.trim() || null;
  if (!accessToken) return null;

  const pending = getPendingOAuthLogin(now);
  if (!pending) return null;

  if (hashParams.has("state") && hashParams.get("state") !== pending.state) return null;
  if (parsed.searchParams.has("state") && parsed.searchParams.get("state") !== pending.state) return null;

  return accessToken;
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
