/**
 * Server mode, phone side: this build was opened in a browser from Toki's LAN
 * server (src-tauri/src/server.rs), not inside the desktop window. Commands
 * the browser can't run itself go over HTTP to the computer running Toki;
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
 * Take the pairing key from the link (`/?key=…`), keep it, and drop it from
 * the address bar. Also points the install manifest at a key-carrying
 * start_url, so a home-screen copy opens already paired.
 *
 * The home-screen copy launches with its start_url key forever, so after an
 * unpair that key is ignored there: getting back in takes a sign-in or a
 * fresh link. Returns true when it was. (A scanned QR code opens in a browser
 * tab, not standalone — that's someone pairing on purpose.)
 */
export function captureRemoteKey(): boolean {
  if (!inRemote()) return false;
  const url = new URL(window.location.href);
  const fromLink = url.searchParams.get("key");
  let declined = false;
  if (fromLink) {
    if (isStandalone() && fromLink === readLs(UNPAIRED_LS)) declined = true;
    else setRemoteKey(fromLink);
    url.searchParams.delete("key");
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
    const k = new URL(t).searchParams.get("key");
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
  const key = remoteKey();
  link.href = key ? `/manifest.webmanifest?key=${encodeURIComponent(key)}` : "/manifest.webmanifest";
}

export const DEFAULT_REMOTE_TIMEOUT_MS = 10_000;

export type RemoteRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export class RemoteUnpairedError extends Error {
  constructor(message = "This device isn't paired with Toki.") {
    super(message);
    this.name = "RemoteUnpairedError";
  }
}

export class RemoteTimeoutError extends Error {
  constructor(message = "Timed out reaching Toki on your computer. Is it running, and on the same network?") {
    super(message);
    this.name = "RemoteTimeoutError";
  }
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

async function fetchWithTimeout(
  path: string,
  init: RequestInit,
  options: RemoteRequestOptions = {},
): Promise<Response> {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    throw makeAbortError(callerSignal.reason);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(path, { ...init, signal: controller.signal });
  } catch {
    if (timedOut) {
      throw new RemoteTimeoutError();
    }
    if (callerSignal?.aborted) {
      throw makeAbortError(callerSignal.reason);
    }
    throw new Error("Can't reach Toki on your computer. Is it running, and on the same network?");
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

async function parseRemoteJson<T>(res: Response, handleUnauthorized: boolean): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  let jsonValid = false;
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
      jsonValid = true;
    } catch {
      jsonValid = false;
    }
  }
  const errMsg =
    jsonValid && data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : undefined;

  if (handleUnauthorized && res.status === 401) {
    throw new RemoteUnpairedError(errMsg);
  }
  if (!res.ok) {
    throw new Error(errMsg ?? `Toki on your computer answered ${res.status}.`);
  }
  if (!jsonValid) {
    throw new Error("Toki on your computer returned an invalid response (expected JSON).");
  }
  return data as T;
}

async function request<T>(path: string, body?: unknown, options?: RemoteRequestOptions): Promise<T> {
  const key = remoteKey();
  if (!key) throw new RemoteUnpairedError();
  const res = await fetchWithTimeout(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Toki-Key": key, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    options,
  );
  return parseRemoteJson<T>(res, true);
}

/** Same contract as Tauri's `invoke`, for the commands server.rs allows. */
export function remoteInvoke<T>(
  cmd: string,
  args: Record<string, unknown> = {},
  options?: RemoteRequestOptions,
): Promise<T> {
  return request<T>(`/api/invoke/${encodeURIComponent(cmd)}`, args, options);
}

export type RemoteSession = {
  profile: { id: number; name: string; avatar: string | null };
  token: string;
  /** Per-profile localStorage from the computer (prefs, setup). */
  seed: Record<string, string>;
};

export function fetchRemoteSession(options?: RemoteRequestOptions): Promise<RemoteSession> {
  return request<RemoteSession>("/api/session", undefined, options);
}

// ─── Unpaired: pick a profile and sign in as it ─────────────────────────────

export type HostProfile = { id: number; name: string; avatar: string | null; local: boolean };

/** No key needed: the server answers these for unpaired devices. */
async function publicRequest<T>(path: string, body?: unknown, options?: RemoteRequestOptions): Promise<T> {
  const res = await fetchWithTimeout(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    options,
  );
  return parseRemoteJson<T>(res, false);
}

/** Who uses Toki on the computer (names and avatars only). */
export function fetchHostProfiles(options?: RemoteRequestOptions): Promise<HostProfile[]> {
  return publicRequest<HostProfile[]>("/api/profiles", undefined, options);
}

/** Prove this device is the profile's AniList account; returns its pairing key. */
export async function claimHostProfile(
  profileId: number,
  token: string,
  options?: RemoteRequestOptions,
): Promise<string> {
  const { key } = await publicRequest<{ key: string }>("/api/claim", { profileId, token }, options);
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
