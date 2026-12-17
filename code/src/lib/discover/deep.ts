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

import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { useAllEntries } from "@/lib/anilist/hooks";
import { useAuth } from "@/lib/auth-context";
import { formatAllowed, usePrefs } from "@/lib/prefs";
import { rankCandidates, type Scored } from "./engine";
import {
  type CandidateMedia,
  fetchDeepCandidates,
  GEM_MAX_POPULARITY,
  GEM_MIN_SCORE,
} from "./fetch";
import { useDiscover } from "./hooks";

/** Matches to aim for per load, and the most requests one load may make. */
const BATCH = 12;
const MAX_REQUESTS_PER_LOAD = 4;
/** How deep to page each tag × lane before calling it done. */
const MAX_PAGE = 10;
const PACE_MS = 350;

export type DeepPick = Scored<CandidateMedia> & { gem: boolean };
type Cursor = { step: number; exhausted: string[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    (e) =>
      (e.relationType === "PREQUEL" || e.relationType === "PARENT") &&
      e.node?.type === "ANIME",
  );
}

/** Words that mark a sequel / cut rather than a different show. */
const SEQUEL_WORDS = new Set([
  "season",
  "seasons",
  "part",
  "cour",
  "final",
  "the",
  "movie",
  "film",
  "special",
  "specials",
  "ova",
  "ona",
  "chapter",
  "arc",
  "hen",
  "shou",
  "ki",
  "dai",
  "zoku",
  "kan",
  "ii",
  "iii",
  "iv",
  "v",
  "vi",
  "2nd",
  "3rd",
]);

/**
 * One key per franchise: "Gintama", "Gintama Season 4" and "Gintama°" all map
 * to "gintama". Text before a colon only when it's a real name (not "Re" of
 * Re:Zero); sequel words, numbers and ordinals dropped; first three words.
 */
export function seriesKey(title: {
  romaji: string | null;
  english: string | null;
}): string {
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

export function useDeepDive() {
  const { token } = useAuth();
  const { data } = useDiscover();
  const { all } = useAllEntries();
  const prefs = usePrefs();
  const profile = useMemo(() => data?.profile ?? [], [data?.profile]);
  const settings = data?.settings;
  // Everything already on your list or in your feed (incl. hidden) never comes back;
  // read through a ref in queryFn so list edits don't restart the dig.
  const excludeSet = useMemo(
    () => new Set([...all.map((e) => e.mediaId), ...(data?.pickedIds ?? [])]),
    [all, data?.pickedIds],
  );
  const exclude = useRef(excludeSet);
  exclude.current = excludeSet;
  const shown = useRef(new Set<number>());
  const shownSeries = useRef(new Set<string>());
  const listedSeries = useRef(new Set<string>());
  listedSeries.current = new Set(all.map((e) => seriesKey(e.media.title)));

  const query = useInfiniteQuery({
    queryKey: [
      "discover",
      "deep",
      profile.map((t) => t.tagName).join("|"),
      settings?.minTagRank,
      settings?.includeAdult,
    ],
    enabled: profile.length > 0 && Boolean(settings),
    initialPageParam: { step: 0, exhausted: [] } as Cursor,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: 1,
    queryFn: async ({
      pageParam,
    }): Promise<{ picks: DeepPick[]; next: Cursor | null }> => {
      const tags = profile.map((t) => t.tagName);
      const maxSteps = tags.length * 2 * MAX_PAGE;
      const exhausted = new Set(pageParam.exhausted);
      const picks: DeepPick[] = [];
      let step = pageParam.step;
      let requests = 0;
      while (
        picks.length < BATCH &&
        requests < MAX_REQUESTS_PER_LOAD &&
        step < maxSteps
      ) {
        const { tag, lane, page } = stepAt(step, tags.length);
        const key = `${tag}:${lane}`;
        step += 1;
        if (exhausted.has(key)) continue;
        if (requests > 0) await sleep(PACE_MS);
        requests += 1;
        const res = await fetchDeepCandidates(token, {
          tags: [tags[tag]],
          page,
          gems: lane === "gems",
          includeAdult: settings?.includeAdult ?? false,
        });
        if (!res.hasNextPage) exhausted.add(key);
        const skip = new Set([...exclude.current, ...shown.current]);
        const ranked = rankCandidates(res.media, profile, {
          minTagRank: settings?.minTagRank ?? 60,
          excludeIds: skip,
          limit: 50,
        }).filter((s) => formatAllowed(s.media.format, prefs));
        // Only a series' entry point (no anime prequel / parent story), one per
        // franchise — its earliest — and none you already have on your list.
        const firstOfSeries = new Map<string, (typeof ranked)[number]>();
        for (const s of ranked) {
          if (isContinuation(s.media)) continue;
          const key = seriesKey(s.media.title);
          if (
            !key ||
            listedSeries.current.has(key) ||
            shownSeries.current.has(key)
          )
            continue;
          const held = firstOfSeries.get(key);
          if (
            !held ||
            (s.media.seasonYear ?? Infinity) <
              (held.media.seasonYear ?? Infinity)
          )
            firstOfSeries.set(key, s);
        }
        for (const [key, s] of firstOfSeries) {
          shownSeries.current.add(key);
          shown.current.add(s.media.id);
          picks.push({
            ...s,
            gem:
              (s.media.popularity ?? Infinity) < GEM_MAX_POPULARITY &&
              (s.media.averageScore ?? 0) >= GEM_MIN_SCORE,
          });
        }
      }
      picks.sort((a, b) => b.score - a.score);
      return {
        picks,
        next: step < maxSteps ? { step, exhausted: [...exhausted] } : null,
      };
    },
    getNextPageParam: (last) => last.next ?? undefined,
  });

  // Flatten, and drop anything added to your list / hidden since it was found.
  const picks = useMemo(
    () =>
      (query.data?.pages ?? [])
        .flatMap((p) => p.picks)
        .filter((p) => !excludeSet.has(p.media.id)),
    [query.data, excludeSet],
  );
  return { ...query, picks };
}
