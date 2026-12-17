/**
 * Local discovery state: settings, last taste profile, the picks feed, scan
 * history. plugin-store on desktop, localStorage in the browser preview.
 * Never leaves the machine (except picks the user opts to send to Discord).
 *
 * Per profile, and every call names the profile explicitly: a scan started by
 * one person must land in their feed even if someone else switched in meanwhile.
 */
import { runtimeLoadStore, runtimeLocalStorage, type RuntimeStore } from "@/lib/runtime";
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

async function store(): Promise<RuntimeStore | null> {
  return inTauri() ? runtimeLoadStore(STORE_FILE) : null;
}

const storeKey = (profileId: number | null) => (profileId == null ? KEY : `${KEY}:${profileId}`);
const lsKey = (profileId: number | null) => (profileId == null ? LS_KEY : `${LS_KEY}:${profileId}`);

export async function loadDiscover(profileId: number | null): Promise<DiscoverState> {
  try {
    const s = await store();
    const raw = s
      ? await s.get<DiscoverState>(storeKey(profileId))
      : (JSON.parse(runtimeLocalStorage()?.getItem(lsKey(profileId)) ?? "null") as DiscoverState | null);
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
    runtimeLocalStorage()?.setItem(lsKey(profileId), JSON.stringify(state));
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

export async function getWebhookUrl(profileId: number | null): Promise<string | null> {
  if (!inTauri()) return runtimeLocalStorage()?.getItem(lsWebhook(profileId)) ?? null;
  return keyringGet(webhookKey(profileId));
}

export async function setWebhookUrl(profileId: number | null, url: string | null): Promise<void> {
  if (!inTauri()) {
    if (url) runtimeLocalStorage()?.setItem(lsWebhook(profileId), url);
    else runtimeLocalStorage()?.removeItem(lsWebhook(profileId));
    return;
  }
  if (url) await keyringSet(webhookKey(profileId), url);
  else await keyringDelete(webhookKey(profileId));
}

const lsWebhook = (profileId: number | null) => (profileId == null ? LS_WEBHOOK : `${LS_WEBHOOK}:${profileId}`);
const webhookKey = (profileId: number | null): SecretKey =>
  profileId == null ? "discord_webhook_url" : `discord_webhook_url:${profileId}`;

// ─── Profiles ───────────────────────────────────────────────────────────────

/** Hand pre-profiles discovery state + webhook to the first profile. */
export async function adoptUnscopedDiscover(profileId: number): Promise<void> {
  const s = await store();
  const legacy = s
    ? await s.get<DiscoverState>(KEY)
    : (JSON.parse(runtimeLocalStorage()?.getItem(LS_KEY) ?? "null") as DiscoverState | null);
  if (legacy) {
    await saveDiscover(profileId, legacy);
    if (s) {
      await s.delete(KEY);
      await s.save();
    } else runtimeLocalStorage()?.removeItem(LS_KEY);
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
  } else runtimeLocalStorage()?.removeItem(lsKey(profileId));
  await setWebhookUrl(profileId, null).catch(() => undefined);
}
