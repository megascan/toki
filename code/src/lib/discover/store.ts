/**
 * Local discovery state: settings, last taste profile, the picks feed, scan
 * history. plugin-store on desktop, localStorage in the browser preview.
 * Never leaves the machine (except picks the user opts to send to Discord).
 *
 * Per profile, and every call names the profile explicitly: a scan started by
 * one person must land in their feed even if someone else switched in meanwhile.
 */
import { Store } from "@tauri-apps/plugin-store";
import { inTauri, keyringDelete, keyringGet, keyringSet, type SecretKey } from "@/lib/secrets";
import type { TagWeight } from "./engine";
import type { ExploreReason } from "./explore";
import type { CandidateMedia } from "./fetch";
import type { Because } from "./similarity";

export type DiscoverSettings = {
  /** Run a scan automatically when Toki is open and the last one is >24h old. */
  dailyScan: boolean;
  includeAdult: boolean;
  topNTags: number;
  minTagRank: number;
  lookbackDays: number;
};

/** animewatch defaults. */
export const DEFAULT_SETTINGS: DiscoverSettings = {
  dailyScan: true,
  includeAdult: false,
  topNTags: 12,
  minTagRank: 60,
  lookbackDays: 90,
};

/** Media snapshot kept with a pick (tags + synopsis dropped — matchedTags / because carry what matters). */
export type PickMedia = Omit<CandidateMedia, "tags" | "description">;

export type Pick = {
  media: PickMedia;
  score: number;
  matchedTags: string[];
  /** Set when the taste model ranked this scan: the closest show on your list. */
  because?: Because | null;
  /** Unix seconds. */
  foundAt: number;
  scanId: number;
};

/** "Outside your usual" pick — replaced wholesale each scan (no history). */
export type ExplorePick = {
  media: PickMedia;
  /** AniList average score, or MIN_QUALITY for hyped upcoming shows. */
  quality: number;
  reason: ExploreReason;
  foundAt: number;
};

export type ScanRecord = {
  id: number;
  startedAt: number;
  finishedAt: number;
  status: "success" | "error";
  found: number;
  /** Picks delivered to Discord (0 when no webhook). */
  sent: number;
  tagsBuilt: number;
  candidates: number;
  error?: string;
};

export type DiscoverState = {
  settings: DiscoverSettings;
  profile: TagWeight[];
  /** Newest first. */
  picks: Pick[];
  /** Every media ever picked — never re-recommended, even after the feed is trimmed. */
  pickedIds: number[];
  /** Latest "Outside your usual" set. */
  explore: ExplorePick[];
  lastScan: ScanRecord | null;
  /** Unix seconds Home last showed the For you section (drives the "new" pills). */
  seenAt: number;
};

const EMPTY: DiscoverState = {
  settings: DEFAULT_SETTINGS,
  profile: [],
  picks: [],
  pickedIds: [],
  explore: [],
  lastScan: null,
  seenAt: 0,
};

const MAX_PICKS = 200;
const STORE_FILE = "toki-discover.json";
const KEY = "state";
const LS_KEY = "toki:discover";

async function store(): Promise<Store | null> {
  return inTauri() ? Store.load(STORE_FILE) : null;
}

const storeKey = (profileId: number | null) => (profileId == null ? KEY : `${KEY}:${profileId}`);
const lsKey = (profileId: number | null) => (profileId == null ? LS_KEY : `${LS_KEY}:${profileId}`);

export async function loadDiscover(profileId: number | null): Promise<DiscoverState> {
  try {
    const s = await store();
    const raw = s
      ? await s.get<DiscoverState>(storeKey(profileId))
      : (JSON.parse(localStorage.getItem(lsKey(profileId)) ?? "null") as DiscoverState | null);
    if (!raw) return EMPTY;
    // Merge so settings added later get their defaults.
    return { ...EMPTY, ...raw, settings: { ...DEFAULT_SETTINGS, ...raw.settings } };
  } catch {
    return EMPTY;
  }
}

async function saveDiscover(profileId: number, state: DiscoverState): Promise<void> {
  const s = await store();
  if (!s) {
    localStorage.setItem(lsKey(profileId), JSON.stringify(state));
    return;
  }
  await s.set(storeKey(profileId), state);
  await s.save();
}

export async function updateDiscover(
  profileId: number,
  fn: (prev: DiscoverState) => DiscoverState,
): Promise<DiscoverState> {
  const next = fn(await loadDiscover(profileId));
  next.picks = next.picks.slice(0, MAX_PICKS);
  await saveDiscover(profileId, next);
  return next;
}

// ─── Discord webhook URL (a credential: anyone holding it can post) ────────

const LS_WEBHOOK = "toki:discord-webhook";

type WebhookMeta = {
  source: "keyring" | "fallback";
  updatedAt: number;
};

type WebhookStore = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  save(): Promise<void>;
};

export type WebhookStorageDeps = {
  inTauri: () => boolean;
  keyringGet: (key: SecretKey) => Promise<string | null>;
  keyringSet: (key: SecretKey, value: string) => Promise<void>;
  keyringDelete: (key: SecretKey) => Promise<void>;
  loadStore: () => Promise<WebhookStore>;
  getLocalStorage: () => {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  } | null;
  now: () => number;
};

const lsWebhook = (profileId: number | null) => (profileId == null ? LS_WEBHOOK : `${LS_WEBHOOK}:${profileId}`);
const webhookKey = (profileId: number | null): SecretKey =>
  profileId == null ? "discord_webhook_url" : `discord_webhook_url:${profileId}`;
const webhookMetaKey = (key: SecretKey) => `meta:${key}`;

export function createWebhookStorage(deps: WebhookStorageDeps) {
  async function getStoreSafe(): Promise<WebhookStore | null> {
    try {
      return await deps.loadStore();
    } catch (e) {
      console.warn("toki: discover fallback store unavailable", e);
      return null;
    }
  }

  async function readFallback(
    s: WebhookStore | null,
    key: SecretKey,
  ): Promise<{ fallbackUrl: string | null; meta: WebhookMeta | null }> {
    if (!s) return { fallbackUrl: null, meta: null };
    try {
      const [url, meta] = await Promise.all([
        s.get<string>(key),
        s.get<WebhookMeta>(webhookMetaKey(key)),
      ]);
      return {
        fallbackUrl: typeof url === "string" && url ? url : null,
        meta: meta && (meta.source === "keyring" || meta.source === "fallback") ? meta : null,
      };
    } catch (e) {
      console.warn("toki: failed to read webhook fallback store", e);
      return { fallbackUrl: null, meta: null };
    }
  }

  async function promoteToKeyring(key: SecretKey, url: string, s: WebhookStore | null): Promise<void> {
    try {
      await deps.keyringSet(key, url);
      if (s) {
        try {
          if (await s.has(key)) await s.delete(key);
          await s.set(webhookMetaKey(key), { source: "keyring", updatedAt: deps.now() } satisfies WebhookMeta);
          await s.save();
        } catch (e) {
          console.warn("toki: failed to clear promoted webhook fallback", e);
        }
      }
    } catch (e) {
      console.warn("toki: keyring unavailable during webhook promotion", e);
    }
  }

  async function getWebhookUrl(profileId: number | null): Promise<string | null> {
    if (!deps.inTauri()) return deps.getLocalStorage()?.getItem(lsWebhook(profileId)) ?? null;
    const key = webhookKey(profileId);
    const s = await getStoreSafe();
    const { fallbackUrl, meta } = await readFallback(s, key);

    if (fallbackUrl && meta?.source === "fallback") {
      await promoteToKeyring(key, fallbackUrl, s);
      return fallbackUrl;
    }

    try {
      const fromKeyring = await deps.keyringGet(key);
      if (fromKeyring) return fromKeyring;
      if (fallbackUrl) {
        await promoteToKeyring(key, fallbackUrl, s);
        return fallbackUrl;
      }
      return null;
    } catch (e) {
      console.warn("toki: keyring unavailable for webhook, using plaintext store", e);
      return fallbackUrl;
    }
  }

  async function setWebhookUrl(profileId: number | null, url: string | null): Promise<void> {
    if (!deps.inTauri()) {
      const ls = deps.getLocalStorage();
      if (url) ls?.setItem(lsWebhook(profileId), url);
      else ls?.removeItem(lsWebhook(profileId));
      return;
    }
    const key = webhookKey(profileId);
    if (url) {
      try {
        await deps.keyringSet(key, url);
        const s = await getStoreSafe();
        if (s) {
          try {
            if (await s.has(key)) await s.delete(key);
            await s.set(webhookMetaKey(key), { source: "keyring", updatedAt: deps.now() } satisfies WebhookMeta);
            await s.save();
          } catch (e) {
            console.warn("toki: failed to clear webhook fallback after keyring write", e);
          }
        }
      } catch (e) {
        console.warn("toki: keyring unavailable, storing webhook in plaintext store", e);
        const s = await deps.loadStore();
        await s.set(key, url);
        await s.set(webhookMetaKey(key), { source: "fallback", updatedAt: deps.now() } satisfies WebhookMeta);
        await s.save();
      }
    } else {
      try {
        await deps.keyringDelete(key);
      } catch (e) {
        console.warn("toki: keyring delete failed for webhook", e);
      }
      const s = await getStoreSafe();
      if (s) {
        try {
          let dirty = false;
          if (await s.has(key)) {
            await s.delete(key);
            dirty = true;
          }
          if (await s.has(webhookMetaKey(key))) {
            await s.delete(webhookMetaKey(key));
            dirty = true;
          }
          if (dirty) await s.save();
        } catch (e) {
          console.warn("toki: failed to clear webhook fallback", e);
        }
      }
    }
  }

  return { getWebhookUrl, setWebhookUrl };
}

const defaultWebhookStorage = createWebhookStorage({
  inTauri,
  keyringGet,
  keyringSet,
  keyringDelete,
  loadStore: () => Store.load(STORE_FILE),
  getLocalStorage: () => (typeof localStorage !== "undefined" ? localStorage : null),
  now: () => Date.now(),
});

export function getWebhookUrl(profileId: number | null): Promise<string | null> {
  return defaultWebhookStorage.getWebhookUrl(profileId);
}

export function setWebhookUrl(profileId: number | null, url: string | null): Promise<void> {
  return defaultWebhookStorage.setWebhookUrl(profileId, url);
}

// ─── Profiles ───────────────────────────────────────────────────────────────

/** Hand pre-profiles discovery state + webhook to the first profile. */
export async function adoptUnscopedDiscover(profileId: number): Promise<void> {
  const s = await store();
  const legacy = s
    ? await s.get<DiscoverState>(KEY)
    : (JSON.parse(localStorage.getItem(LS_KEY) ?? "null") as DiscoverState | null);
  if (legacy) {
    await saveDiscover(profileId, legacy);
    if (s) {
      await s.delete(KEY);
      await s.save();
    } else localStorage.removeItem(LS_KEY);
  }
  const webhook = await getWebhookUrl(null).catch(() => null);
  if (webhook) {
    await setWebhookUrl(profileId, webhook);
    await setWebhookUrl(null, null);
  }
}

/** Forget a removed profile's picks, settings and webhook. */
export async function clearDiscover(profileId: number): Promise<void> {
  const s = await store();
  if (s) {
    await s.delete(storeKey(profileId));
    await s.save();
  } else localStorage.removeItem(lsKey(profileId));
  await setWebhookUrl(profileId, null).catch(() => undefined);
}
