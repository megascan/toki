import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { anilistRequest } from "@/lib/anilist/client";
import { useAllEntries, useAnimeLists } from "@/lib/anilist/hooks";
import { deriveListIndex } from "@/lib/anilist/list-index";
import type { MediaListEntry } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { formatAllowed, usePrefs } from "@/lib/prefs";
import { toast } from "@/lib/toast";
import type { Progress } from "./embedder";
import { runScan, type ScanPhase } from "./scan";
import {
  loadDiscover,
  updateDiscover,
  type DiscoverSettings,
  type DiscoverState,
  type PickMedia,
} from "./store";

const DAY_S = 86_400;
const discoverKey = (profileId: number | null) => ["discover", profileId] as const;

/** Active profile's discovery state. */
export function useDiscover() {
  const profileId = useAuth().activeProfile?.id ?? null;
  return useQuery({
    queryKey: discoverKey(profileId),
    queryFn: () => loadDiscover(profileId),
    enabled: profileId != null,
    staleTime: Infinity,
  });
}

// ─── Single-flight scan, observable from anywhere ───────────────────────────

type ScanState = { running: boolean; phase: ScanPhase | null; progress?: Progress };
let scanState: ScanState = { running: false, phase: null };
const listeners = new Set<() => void>();
function setScanState(next: ScanState) {
  scanState = next;
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useScanState(): ScanState {
  return useSyncExternalStore(subscribe, () => scanState);
}

export function useRunScan() {
  const { token, viewer, isLocal } = useAuth();
  const { all } = useAllEntries();
  const queryClient = useQueryClient();
  const listedRef = useRef<Set<number>>(new Set());
  listedRef.current = useMemo(() => new Set(all.map((e) => e.mediaId)), [all]);
  const entriesRef = useRef(all);
  entriesRef.current = all;

  return useCallback(async () => {
    if (scanState.running || !(token || isLocal) || !viewer) return null;
    setScanState({ running: true, phase: "taste" });
    try {
      const record = await runScan({
        token,
        userId: viewer.id,
        localEntries: isLocal ? entriesRef.current : undefined,
        listedIds: listedRef.current,
        onPhase: (phase) => setScanState({ running: true, phase }),
        onProgress: (progress) => setScanState({ ...scanState, progress }),
      });
      await queryClient.invalidateQueries({ queryKey: discoverKey(viewer.id) });
      return record;
    } finally {
      setScanState({ running: false, phase: null });
    }
  }, [token, isLocal, viewer, queryClient]);
}

/**
 * Daily scan while Toki is open (no server, no cron): once the list has synced
 * live, scan if the last one is more than a day old. Runs at most once per session.
 */
export function useAutoScan() {
  const { data } = useDiscover();
  const lists = useAnimeLists();
  const fromCache = Boolean(lists.data?.fromCache) || lists.isPlaceholderData;
  const run = useRunScan();
  const attempted = useRef(false);

  useEffect(() => {
    if (attempted.current || !data || !lists.data || fromCache) return;
    if (!data.settings.dailyScan) return;
    const last = data.lastScan?.finishedAt ?? 0;
    if (Date.now() / 1000 - last < DAY_S) return;
    attempted.current = true;
    void run();
  }, [data, lists.data, fromCache, run]);
}

export function useUpdateDiscover() {
  const queryClient = useQueryClient();
  const profileId = useAuth().activeProfile?.id ?? null;
  return useCallback(
    async (fn: (prev: DiscoverState) => DiscoverState) => {
      if (profileId == null) throw new Error("No profile is active");
      const next = await updateDiscover(profileId, fn);
      queryClient.setQueryData(discoverKey(profileId), next);
      return next;
    },
    [queryClient, profileId],
  );
}

export function useSaveDiscoverSettings() {
  const update = useUpdateDiscover();
  return useCallback(
    (patch: Partial<DiscoverSettings>) =>
      update((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } })),
    [update],
  );
}

const PICK_TITLES_QUERY = `
query PickTitles($ids: [Int]) {
  Page(perPage: 50) {
    media(id_in: $ids) { id format title { romaji english native userPreferred } synonyms }
  }
}
`;

type PickTitles = Pick<PickMedia, "id" | "format" | "title" | "synonyms">;
const backfilled = new Set<number>();

/** Fetch missing title/synonym fields in concurrent 50-ID chunks; failed chunks are skipped. */
export async function fetchBackfillPickTitles(
  staleIds: number[],
  token: string | null,
): Promise<Map<number, PickTitles>> {
  const fresh = new Map<number, PickTitles>();
  const ids = [...new Set(staleIds)];
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  const pages = await Promise.all(
    chunks.map((chunk) =>
      anilistRequest<{ Page: { media: PickTitles[] } }>(
        PICK_TITLES_QUERY,
        { ids: chunk },
        token,
      ).catch(() => null),
    ),
  );
  for (const res of pages) {
    for (const m of res?.Page.media ?? []) fresh.set(m.id, m);
  }
  return fresh;
}

/**
 * Picks saved before Toki kept synonyms have no English fallback, and an
 * upcoming show's format or English title may have been announced since.
 * Refresh those fields once per profile per session; the picks keep everything else.
 */
export function useBackfillPickTitles() {
  const { data } = useDiscover();
  const { token } = useAuth();
  const profileId = useAuth().activeProfile?.id ?? null;
  const update = useUpdateDiscover();

  useEffect(() => {
    if (!data || profileId == null || backfilled.has(profileId)) return;
    const stale = [...data.picks, ...data.explore].filter((p) => p.media.synonyms === undefined).map((p) => p.media.id);
    backfilled.add(profileId);
    if (!stale.length) return;
    void (async () => {
      const fresh = await fetchBackfillPickTitles(stale, token);
      if (!fresh.size) return;
      const patch = <T extends { media: PickMedia }>(p: T): T => {
        const m = fresh.get(p.media.id);
        return m ? { ...p, media: { ...p.media, ...m, synonyms: m.synonyms ?? [] } } : p;
      };
      await update((prev) => ({ ...prev, picks: prev.picks.map(patch), explore: prev.explore.map(patch) }));
    })();
  }, [data, profileId, token, update]);
}

/** Your current list entry per media, so picks show "On Plan to Watch" live. */
export function useListedMap(): Map<number, MediaListEntry> {
  const query = useAnimeLists();
  return deriveListIndex(query.data).byMediaId;
}

// ─── The For you feed ───────────────────────────────────────────────────────

/**
 * Picks you can act on — not on your list, in the formats you watch (prefs can
 * change after a scan) — newest scan first, plus how many are new since you
 * last opened For you.
 */
export function useVisiblePicks() {
  const { data } = useDiscover();
  const listed = useListedMap();
  const prefs = usePrefs();
  return useMemo(() => {
    const ok = (m: { id: number; format: string | null }) => !listed.has(m.id) && formatAllowed(m.format, prefs);
    const picks = (data?.picks ?? []).filter((p) => ok(p.media));
    const explore = (data?.explore ?? []).filter((p) => ok(p.media));
    const seenAt = data?.seenAt ?? 0;
    return { picks, explore, seenAt, newCount: picks.filter((p) => p.foundAt > seenAt).length };
  }, [data, listed, prefs]);
}

/**
 * Opening For you marks the feed seen (Home only reads it, so the sidebar
 * badge lasts until you actually look). Returns the mark from before this
 * visit, so the page can still highlight what's new. Re-marks when a scan
 * lands mid-visit.
 */
export function useMarkPicksSeen(): number | null {
  const { data } = useDiscover();
  const update = useUpdateDiscover();
  const [before, setBefore] = useState<number | null>(null);
  const lastScanId = data?.lastScan?.id;
  useEffect(() => {
    if (!data) return;
    setBefore((b) => b ?? data.seenAt);
    void update((prev) => ({ ...prev, seenAt: Math.floor(Date.now() / 1000) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- first load + each new scan only
  }, [Boolean(data), lastScanId]);
  return before;
}

/**
 * "Not interested": drop a pick from the feed and make sure it's in pickedIds,
 * so neither scans nor Keep digging ever suggest it again. Undo restores it.
 */
export function useDismissPick() {
  const update = useUpdateDiscover();
  return useCallback(
    async (mediaId: number, title: string) => {
      let removed: { picks: DiscoverState["picks"]; explore: DiscoverState["explore"]; wasPicked: boolean } | null = null;
      await update((prev) => {
        const wasPicked = prev.pickedIds.includes(mediaId);
        removed = { picks: prev.picks, explore: prev.explore, wasPicked };
        return {
          ...prev,
          picks: prev.picks.filter((p) => p.media.id !== mediaId),
          explore: prev.explore.filter((p) => p.media.id !== mediaId),
          pickedIds: wasPicked ? prev.pickedIds : [...prev.pickedIds, mediaId],
        };
      });
      toast(`Hid ${title} from For you.`, {
        action: {
          label: "Undo",
          run: () =>
            void update((prev) => ({
              ...prev,
              picks: removed ? restore(prev.picks, removed.picks, mediaId) : prev.picks,
              explore: removed ? restore(prev.explore, removed.explore, mediaId) : prev.explore,
              pickedIds: removed && !removed.wasPicked ? prev.pickedIds.filter((id) => id !== mediaId) : prev.pickedIds,
            })),
        },
      });
    },
    [update],
  );
}

/** Put one item back where it was in `original`, keeping anything that changed since. */
function restore<T extends { media: { id: number } }>(current: T[], original: T[], mediaId: number): T[] {
  const at = original.findIndex((p) => p.media.id === mediaId);
  if (at < 0 || current.some((p) => p.media.id === mediaId)) return current;
  const next = [...current];
  next.splice(Math.min(at, next.length), 0, original[at]);
  return next;
}
