import { Store } from "@tauri-apps/plugin-store";

const TOKEN_KEY = "anilist_access_token";
const CLIENT_ID_KEY = "anilist_client_id";
const STORE_FILE = "toki-auth.json";

const memory = new Map<string, string>();

async function inTauri(): Promise<boolean> {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function getStore(): Promise<Store | null> {
  if (!(await inTauri())) return null;
  return Store.load(STORE_FILE);
}

export async function getStoredToken(): Promise<string | null> {
  const store = await getStore();
  if (!store) return memory.get(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY);
  return (await store.get<string>(TOKEN_KEY)) ?? null;
}

export async function setStoredToken(token: string): Promise<void> {
  const store = await getStore();
  if (!store) {
    memory.set(TOKEN_KEY, token);
    localStorage.setItem(TOKEN_KEY, token);
    return;
  }
  await store.set(TOKEN_KEY, token);
  await store.save();
}

export async function clearStoredToken(): Promise<void> {
  const store = await getStore();
  if (!store) {
    memory.delete(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    return;
  }
  await store.delete(TOKEN_KEY);
  await store.save();
}

export async function getClientId(): Promise<string | null> {
  const fromEnv = import.meta.env.VITE_ANILIST_CLIENT_ID as string | undefined;
  if (fromEnv?.trim()) return fromEnv.trim();
  const store = await getStore();
  if (!store) return memory.get(CLIENT_ID_KEY) ?? localStorage.getItem(CLIENT_ID_KEY);
  return (await store.get<string>(CLIENT_ID_KEY)) ?? null;
}

export async function setClientId(clientId: string): Promise<void> {
  const store = await getStore();
  if (!store) {
    memory.set(CLIENT_ID_KEY, clientId);
    localStorage.setItem(CLIENT_ID_KEY, clientId);
    return;
  }
  await store.set(CLIENT_ID_KEY, clientId);
  await store.save();
}

export function buildAuthorizeUrl(clientId: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "token",
  });
  return `https://anilist.co/api/v2/oauth/authorize?${params.toString()}`;
}

export async function beginOAuthLogin(clientId: string): Promise<void> {
  const url = buildAuthorizeUrl(clientId);
  if (await inTauri()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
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
