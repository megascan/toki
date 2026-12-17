/**
 * Server mode, phone side: this build was opened in a browser from Toki's LAN
 * server (src-tauri/src/server.rs), not inside the desktop window. Commands
 * the browser can't run itself go over HTTPS to the computer running Toki;
 * the device is authorised by the pairing key from the QR code in
 * Settings → Devices, and acts as the profile that link was made for.
 */
import { inTauri } from "@/lib/secrets";

declare global {
  interface Window {
    /** Injected into index.html by the LAN server. */
    __TOKI_REMOTE__?: number;
  }
}

const KEY_LS = "toki:remote:key";

export function inRemote(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TOKI_REMOTE__) && !inTauri();
}

export function remoteKey(): string | null {
  try {
    return localStorage.getItem(KEY_LS);
  } catch {
    return null;
  }
}

/** The key this device was unpaired from — its home-screen copy still launches with it. */
const UNPAIRED_LS = "toki:remote:unpaired";

/**
 * Take the pairing key from the URL fragment (`/#key=…`), keep it, and drop it
 * from the address bar.
 *
 * After an unpair in standalone mode, re-opening with that unpaired key is
 * declined so getting back in takes a sign-in or a fresh link. Returns true
 * when it was. (A scanned QR code opens in a browser tab, not standalone —
 * that's someone pairing on purpose.)
 */
export function captureRemoteKey(): boolean {
  if (!inRemote()) return false;
  const url = new URL(window.location.href);
  const hashParams = new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);
  const fromLink = hashParams.get("key");
  let declined = false;
  if (fromLink) {
    if (isStandalone() && fromLink === readLs(UNPAIRED_LS)) declined = true;
    else setRemoteKey(fromLink);
    hashParams.delete("key");
    const nextHash = hashParams.toString();
    url.hash = nextHash ? `#${nextHash}` : "";
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
  linkManifest();
  return declined;
}

/** Pair with a key (or forget it). Pairing on purpose also lifts an earlier unpair. */
export function setRemoteKey(key: string | null) {
  try {
    if (key) {
      localStorage.setItem(KEY_LS, key);
      localStorage.removeItem(UNPAIRED_LS);
    } else {
      localStorage.removeItem(KEY_LS);
    }
  } catch {
    // Private mode: paired for this tab only.
  }
  linkManifest();
}

/** Settings → Unpair: forget the key, and keep it from coming back via the home-screen link. */
export function unpairThisDevice() {
  const key = remoteKey();
  try {
    if (key) localStorage.setItem(UNPAIRED_LS, key);
  } catch {
    // Private mode: nothing persists anyway.
  }
  setRemoteKey(null);
}

function readLs(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Accepts the full pairing link or just the key. */
export function keyFromPairingInput(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const u = new URL(t);
    const hash = u.hash.startsWith("#") ? u.hash.slice(1) : u.hash;
    const k = new URLSearchParams(hash).get("key");
    if (k) return k;
  } catch {
    // Not a URL — a bare key.
  }
  return /^[A-Za-z0-9_-]{16,}$/.test(t) ? t : null;
}

function linkManifest() {
  let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "manifest";
    document.head.appendChild(link);
  }
  link.href = "/manifest.webmanifest";
}

function requireHttps() {
  if (typeof window === "undefined" || window.location.protocol !== "https:") {
    throw new Error("Toki server mode requires an HTTPS connection.");
  }
}

export class RemoteUnpairedError extends Error {
  constructor(message = "This device isn't paired with Toki.") {
    super(message);
    this.name = "RemoteUnpairedError";
  }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  requireHttps();
  const key = remoteKey();
  if (!key) throw new RemoteUnpairedError();
  let res: Response;
  try {
    res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Toki-Key": key, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach Toki on your computer. Is it running, and on the same network?");
  }
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (res.status === 401) throw new RemoteUnpairedError(data?.error);
  if (!res.ok) throw new Error(data?.error ?? `Toki on your computer answered ${res.status}.`);
  return data as T;
}

/** Same contract as Tauri's `invoke`, for the commands server.rs allows. */
export function remoteInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return request<T>(`/api/invoke/${encodeURIComponent(cmd)}`, args);
}

export type RemoteSession = {
  profile: { id: number; name: string; avatar: string | null };
  token: string;
  /** Per-profile localStorage from the computer (prefs, setup). */
  seed: Record<string, string>;
};

export function fetchRemoteSession(): Promise<RemoteSession> {
  return request<RemoteSession>("/api/session");
}

// ─── Unpaired: pick a profile and sign in as it ─────────────────────────────

export type HostProfile = { id: number; name: string; avatar: string | null; local: boolean };

/** No key needed: the server answers these for unpaired devices. */
async function publicRequest<T>(path: string, body?: unknown): Promise<T> {
  requireHttps();
  let res: Response;
  try {
    res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach Toki on your computer. Is it running, and on the same network?");
  }
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(data?.error ?? `Toki on your computer answered ${res.status}.`);
  return data as T;
}

/** Who uses Toki on the computer (names and avatars only). */
export function fetchHostProfiles(): Promise<HostProfile[]> {
  return publicRequest<HostProfile[]>("/api/profiles");
}

/** Prove this device is the profile's AniList account; returns its pairing key. */
export async function claimHostProfile(profileId: number, token: string): Promise<string> {
  const { key } = await publicRequest<{ key: string }>("/api/claim", { profileId, token });
  return key;
}

// ─── Install ("Add to Home Screen") ─────────────────────────────────────────

export function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

export type InstallPlatform = "ios" | "android" | "other";

export function installPlatform(): InstallPlatform {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; touch points give it away.
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "ios";
  if (/Android/.test(ua)) return "android";
  return "other";
}
