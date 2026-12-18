/**
 * "Keep digging" — For you that doesn't run out. Daily scans only look at
 * airing and upcoming shows; this walks the whole catalogue (finished +
 * airing) for shows carrying your taste tags, scores every one with the same
 * engine (`rankCandidates`), and keeps the real matches.
 *
 * AniList's `tag_in` means *all* the tags, so it digs one tag at a time,
 * round-robin through your profile: tag 1, tag 2, … then the hidden-gems lane
 * (well rated, few people list it) for each, then a page deeper. Each load
 * stops once it has a batch of new matches, or after a few requests to stay
 * inside AniList's rate limit.
 */
import { useMemo, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useAllEntries } from "@/lib/anilist/hooks";
import { useAuth } from "@/lib/auth-context";
import { formatAllowed, usePrefs, type WatchPrefs } from "@/lib/prefs";
import { rankCandidates, type Scored, type TagWeight } from "./engine";
import { fetchDeepCandidates, GEM_MAX_POPULARITY, GEM_MIN_SCORE, type CandidateMedia } from "./fetch";
import { useDiscover } from "./hooks";

/** Matches to aim for per load, and the most requests one load may make. */
const BATCH = 12;
const MAX_REQUESTS_PER_LOAD = 4;
/** How deep to page each tag × lane before calling it done. */
const MAX_PAGE = 10;

export type DeepPick = Scored<CandidateMedia> & { gem: boolean };
export type DeepCursor = { step: number; exhausted: string[] };

/**
 * Step k → lane, tag, page. Lanes alternate every step (so hidden gems mix in
 * from the first load), then tags rotate, then each goes a page deeper.
 */
function stepAt(k: number, tagCount: number) {
  const lane = k % 2 === 0 ? "acclaimed" : "gems";
  const tag = Math.floor(k / 2) % tagCount;
  const page = Math.floor(k / (tagCount * 2)) + 1;
  return { tag, lane, page } as const;
}

/** A later season, second cour or side story: it has an anime it follows on from. */
function isContinuation(m: CandidateMedia): boolean {
  return (m.lineage?.edges ?? []).some(
    (e) => (e.relationType === "PREQUEL" || e.relationType === "PARENT") && e.node?.type === "ANIME",
  );
}

/** Words that mark a sequel / cut rather than a different show. */
const SEQUEL_WORDS = new Set([
  "season", "seasons", "part", "cour", "final", "the", "movie", "film", "special", "specials", "ova", "ona",
  "chapter", "arc", "hen", "shou", "ki", "dai", "zoku", "kan", "ii", "iii", "iv", "v", "vi", "2nd", "3rd",
]);

/**
 * One key per franchise: "Gintama", "Gintama Season 4" and "Gintama°" all map
 * to "gintama". Text before a colon only when it's a real name (not "Re" of
 * Re:Zero); sequel words, numbers and ordinals dropped; first three words.
 */
export function seriesKey(title: { romaji: string | null; english: string | null }): string {
  const raw = title.romaji || title.english || "";
  const head = raw.split(":")[0];
  const base = head.trim().length >= 4 ? head : raw;
  return base
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(" ")
    .filter((w) => w && !SEQUEL_WORDS.has(w) && !/^\d+(st|nd|rd|th)?$/.test(w))
    .slice(0, 3)
    .join(" ");
}

/**
 * Fetch and process one Keep digging batch: selects up to MAX_REQUESTS_PER_LOAD
 * non-exhausted steps with distinct `tag:lane` keys, fetches them concurrently,
 * processes pages in step order, and advances the cursor only through consumed steps.
 */
export async function loadDeepDiveBatch(params: {
  pageParam: DeepCursor;
  profile: TagWeight[];
  token: string | null;
  includeAdult: boolean;
  minTagRank: number;
  prefs: WatchPrefs;
  exclude: Set<number>;
  shown: Set<number>;
  shownSeries: Set<string>;
  listedSeries: Set<string>;
  fetchPage?: typeof fetchDeepCandidates;
}): Promise<{ picks: DeepPick[]; next: DeepCursor | null }> {
  const { pageParam, profile, token, includeAdult, minTagRank, prefs, exclude, shown, shownSeries, listedSeries } =
    params;
  const fetchPage = params.fetchPage ?? fetchDeepCandidates;
  const tags = profile.map((t) => t.tagName);
  const maxSteps = tags.length * 2 * MAX_PAGE;
  const exhausted = new Set(pageParam.exhausted);
  const picks: DeepPick[] = [];
  let step = pageParam.step;
  let requests = 0;

  while (picks.length < BATCH && requests < MAX_REQUESTS_PER_LOAD && step < maxSteps) {
    const budget = MAX_REQUESTS_PER_LOAD - requests;
    const batch: Array<{ step: number; tag: number; lane: "acclaimed" | "gems"; page: number; key: string }> = [];
    const seenKeys = new Set<string>();
    let scan = step;
    while (batch.length < budget && scan < maxSteps) {
      const { tag, lane, page } = stepAt(scan, tags.length);
      const key = `${tag}:${lane}`;
      if (exhausted.has(key)) {
        scan += 1;
        continue;
      }
      // Never fetch two pages of the same tag:lane in the same concurrent batch
      // (e.g. when a user has only one taste tag).
      if (seenKeys.has(key)) break;
      seenKeys.add(key);
      batch.push({ step: scan, tag, lane, page, key });
      scan += 1;
    }

    if (batch.length === 0) {
      step = scan;
      break;
    }

    requests += batch.length;
    const results = await Promise.all(
      batch.map((item) =>
        fetchPage(token, {
          tags: [tags[item.tag]],
          page: item.page,
          gems: item.lane === "gems",
          includeAdult,
        }),
      ),
    );

    let stoppedEarly = false;
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      const res = results[i];
      step = item.step + 1;
      if (!res.hasNextPage) exhausted.add(item.key);
      const skip = new Set([...exclude, ...shown]);
      const ranked = rankCandidates(res.media, profile, { minTagRank, excludeIds: skip, limit: 50 }).filter((s) =>
        formatAllowed(s.media.format, prefs),
      );
      // Only a series' entry point (no anime prequel / parent story), one per
      // franchise — its earliest — and none you already have on your list.
      const firstOfSeries = new Map<string, (typeof ranked)[number]>();
      for (const s of ranked) {
        if (isContinuation(s.media)) continue;
        const sKey = seriesKey(s.media.title);
        if (!sKey || listedSeries.has(sKey) || shownSeries.has(sKey)) continue;
        const held = firstOfSeries.get(sKey);
        if (!held || (s.media.seasonYear ?? Infinity) < (held.media.seasonYear ?? Infinity)) firstOfSeries.set(sKey, s);
      }
      for (const [sKey, s] of firstOfSeries) {
        shownSeries.add(sKey);
        shown.add(s.media.id);
        picks.push({
          ...s,
          gem: (s.media.popularity ?? Infinity) < GEM_MAX_POPULARITY && (s.media.averageScore ?? 0) >= GEM_MIN_SCORE,
        });
      }
      if (picks.length >= BATCH) {
        stoppedEarly = true;
        break;
      }
    }
    if (!stoppedEarly && scan > step) {
      step = scan;
    }
  }

  picks.sort((a, b) => b.score - a.score);
  return { picks, next: step < maxSteps ? { step, exhausted: [...exhausted] } : null };
}

export function useDeepDive() {
  const { token } = useAuth();
  const { data } = useDiscover();
  const { all } = useAllEntries();
  const prefs = usePrefs();
  const profile = useMemo(() => data?.profile ?? [], [data?.profile]);
  const settings = data?.settings;
  // Everything already on your list or in your feed (incl. hidden) never comes back;
  // read through a ref so list edits don't restart the dig.
  const exclude = useRef(new Set<number>());
  exclude.current = new Set([...all.map((e) => e.mediaId), ...(data?.pickedIds ?? [])]);
  const shown = useRef(new Set<number>());
  const shownSeries = useRef(new Set<string>());
  const listedSeries = useRef(new Set<string>());
  listedSeries.current = new Set(all.map((e) => seriesKey(e.media.title)));

  const query = useInfiniteQuery({
    queryKey: ["discover", "deep", profile.map((t) => t.tagName).join("|"), settings?.minTagRank, settings?.includeAdult],
    enabled: profile.length > 0 && Boolean(settings),
    initialPageParam: { step: 0, exhausted: [] } as DeepCursor,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: 1,
    queryFn: ({ pageParam }) =>
      loadDeepDiveBatch({
        pageParam,
        profile,
        token,
        includeAdult: settings?.includeAdult ?? false,
        minTagRank: settings?.minTagRank ?? 60,
        prefs,
        exclude: exclude.current,
        shown: shown.current,
        shownSeries: shownSeries.current,
        listedSeries: listedSeries.current,
      }),
    getNextPageParam: (last) => last.next ?? undefined,
  });

  // Flatten, and drop anything added to your list / hidden since it was found.
  const picks = useMemo(
    () => (query.data?.pages ?? []).flatMap((p) => p.picks).filter((p) => !exclude.current.has(p.media.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-filter when the list or hidden set changes
    [query.data, all, data?.pickedIds],
  );
  return { ...query, picks };
}
