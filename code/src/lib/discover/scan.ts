/**
 * One discovery scan (animewatch's pipeline, run locally):
 * taste → tag profile → candidates → exclude listed + already picked → rank
 * → save picks → optional Discord. Also refreshes "Outside your usual"
 * (explore.ts) from the same candidate pool.
 *
 * With the taste model installed (embedder.ts), ranking blends tag matches
 * with synopsis similarity (similarity.ts); otherwise it's tags alone.
 */
import { buildTagProfile, entryProgressFactor, rankCandidates, type Scored, type TagWeight } from "./engine";
import { docTitle, embedderReady, embedTexts, showDocument, type Progress } from "./embedder";
import { exploreCandidates, genreShares, matchCeiling, pickExploreGenres } from "./explore";
import {
  fetchCandidates,
  fetchGenreStandouts,
  fetchTasteList,
  localTasteList,
  type CandidateMedia,
  type TasteNode,
} from "./fetch";
import type { MediaListEntry } from "@/lib/anilist/types";
import { blendRank, type Because, type Blended } from "./similarity";
import { sendDiscordPicks } from "./discord";
import { formatAllowed } from "@/lib/prefs";
import { formatTimeAgo } from "@/lib/time";
import { getWebhookUrl, loadDiscover, updateDiscover, type ExplorePick, type Pick, type ScanRecord } from "./store";

export type ScanPhase = "taste" | "candidates" | "learning" | "ranking" | "delivering";

export const PHASE_TEXT: Record<ScanPhase, string> = {
  taste: "Reading your taste…",
  candidates: "Scanning airing & upcoming…",
  learning: "Reading synopses…",
  ranking: "Ranking matches…",
  delivering: "Sending to Discord…",
};

export function formatScanStatus({
  running,
  phase,
  progress,
  lastFinishedAt,
  idleSuffix,
}: {
  running: boolean;
  phase: ScanPhase | null;
  progress?: Progress;
  lastFinishedAt?: number | null;
  idleSuffix?: string;
}): string {
  if (running && phase) {
    return phase === "learning" && progress?.total
      ? `Reading synopses ${progress.done}/${progress.total}…`
      : PHASE_TEXT[phase];
  }
  return lastFinishedAt != null
    ? `Scanned ${formatTimeAgo(lastFinishedAt)}${idleSuffix ?? ""}`
    : "Never scanned";
}

/** Taste-model ranking, or null to fall back to tags (not installed, or it failed). */
async function rankByTasteModel(
  taste: TasteNode[],
  candidates: CandidateMedia[],
  profile: TagWeight[],
  options: { minTagRank: number; excludeIds: Set<number> },
  onProgress: (p: Progress) => void,
): Promise<Blended<CandidateMedia>[] | null> {
  if (!(await embedderReady())) return null;
  try {
    const sources = taste.filter((t) => t.media && entryProgressFactor(t) > 0);
    const pool = candidates.filter((m) => !options.excludeIds.has(m.id));
    const vecs = await embedTexts(
      [...sources.map((t) => showDocument(t.media!, options.minTagRank)), ...pool.map((m) => showDocument(m, options.minTagRank))],
      onProgress,
    );
    const tasteVecs = sources.map((t, i) => ({
      mediaId: t.mediaId,
      title: docTitle(t.media!),
      weight: entryProgressFactor(t) * (typeof t.score === "number" && t.score > 0 ? t.score / 10 : 1),
      vec: vecs[i],
    }));
    const scored = pool.map((media, i) => ({ media, vec: vecs[sources.length + i] }));
    return blendRank(scored, profile, tasteVecs, options);
  } catch (e) {
    console.warn("toki: taste model unavailable, ranking by tags only", e);
    return null;
  }
}

export async function runScan(input: {
  /** Null for a local profile — then `localEntries` is the taste source. */
  token: string | null;
  userId: number;
  localEntries?: MediaListEntry[];
  /** Every mediaId already on the user's list (any status). */
  listedIds: Set<number>;
  onPhase?: (phase: ScanPhase) => void;
  /** Shows embedded so far while the taste model reads new synopses. */
  onProgress?: (p: Progress) => void;
  /** Optional override for taste-model ranking (used in tests/benchmarks). */
  rankModel?: typeof rankByTasteModel;
}): Promise<ScanRecord> {
  const startedAt = Math.floor(Date.now() / 1000);
  const { settings, pickedIds } = await loadDiscover(input.userId);
  const scanId = startedAt;

  const finish = async (
    rec: Omit<ScanRecord, "id" | "startedAt" | "finishedAt">,
    picks: Pick[] = [],
    explore?: ExplorePick[],
  ) => {
    const record: ScanRecord = {
      id: scanId,
      startedAt,
      finishedAt: Math.floor(Date.now() / 1000),
      ...rec,
    };
    await updateDiscover(input.userId, (prev) => ({
      ...prev,
      picks: [...picks, ...prev.picks],
      pickedIds: [...new Set([...picks.map((p) => p.media.id), ...prev.pickedIds])],
      explore: explore ?? prev.explore,
      lastScan: record,
    }));
    return record;
  };

  try {
    input.onPhase?.("taste");
    // Candidates depend only on settings, so start them alongside taste fetching.
    const candidatesPromise = fetchCandidates(input.token, {
      includeAdult: settings.includeAdult,
      lookbackDays: settings.lookbackDays,
    });
    // Attach a rejection handler so an early return on empty profile (or taste failure)
    // never triggers an unhandled promise rejection.
    candidatesPromise.catch(() => {});

    const taste = input.localEntries
      ? await localTasteList(input.localEntries)
      : await fetchTasteList(input.token!, input.userId);
    const excludeIds = new Set([...input.listedIds, ...pickedIds]);
    for (const t of taste) if (t.mediaId > 0) excludeIds.add(t.mediaId);

    const profile = buildTagProfile(taste, {
      minTagRank: settings.minTagRank,
      topN: settings.topNTags,
    });
    await updateDiscover(input.userId, (prev) => ({ ...prev, profile }));
    if (profile.length === 0) {
      return finish({
        status: "success",
        found: 0,
        sent: 0,
        tagsBuilt: 0,
        candidates: 0,
        error: "No tags yet — complete or watch a few shows first.",
      });
    }

    // Genre standouts only depend on `taste` and `settings.includeAdult`, so start
    // fetching them as soon as `taste` resolves to overlap with ranking.
    const exploreGenres = pickExploreGenres(genreShares(taste), { includeAdult: settings.includeAdult });
    const standoutsPromise = fetchGenreStandouts(input.token, exploreGenres, {
      includeAdult: settings.includeAdult,
    });
    standoutsPromise.catch(() => {});

    input.onPhase?.("candidates");
    const candidates = await candidatesPromise;

    // Only formats the user watches (Settings → Watching preferences).
    const wanted = candidates.filter((m) => formatAllowed(m.format));
    const rankOptions = { minTagRank: settings.minTagRank, excludeIds };
    input.onPhase?.("learning");
    const ranker = input.rankModel ?? rankByTasteModel;
    const blended = await ranker(taste, wanted, profile, rankOptions, (p) => input.onProgress?.(p));
    input.onPhase?.("ranking");
    const top: Array<Scored<CandidateMedia> & { because?: Because | null }> =
      blended ?? rankCandidates(wanted, profile, rankOptions);
    const picks: Pick[] = top.map((t) => {
      const { tags: _tags, description: _description, ...media } = t.media;
      return {
        media,
        score: t.score,
        matchedTags: t.matchedTags,
        because: t.because,
        foundAt: startedAt,
        scanId,
      };
    });

    // Outside your usual: the scan's pool plus standouts from a few genres you
    // rarely watch, minus anything listed or just picked.
    const standouts = await standoutsPromise;
    const pool = new Map<number, CandidateMedia>();
    for (const m of [...wanted, ...standouts.filter((s) => formatAllowed(s.format))]) pool.set(m.id, m);
    const explore: ExplorePick[] = exploreCandidates([...pool.values()], taste, {
      profile,
      minTagRank: settings.minTagRank,
      excludeIds: new Set([...excludeIds, ...picks.map((p) => p.media.id)]),
      matchCeiling: matchCeiling(top.map((t) => t.score)),
      includeAdult: settings.includeAdult,
    }).map(({ media: { tags: _tags, description: _description, ...media }, quality, reason }) => ({
      media,
      quality,
      reason,
      foundAt: startedAt,
    }));

    let sent = 0;
    let deliveryError: string | undefined;
    const webhook = picks.length ? await getWebhookUrl(input.userId).catch(() => null) : null;
    if (webhook) {
      input.onPhase?.("delivering");
      try {
        await sendDiscordPicks(webhook, picks);
        sent = picks.length;
      } catch (e) {
        // Picks are still saved in-app; just report the delivery failure.
        deliveryError = e instanceof Error ? e.message : String(e);
      }
    }

    return finish(
      {
        status: "success",
        found: picks.length,
        sent,
        tagsBuilt: profile.length,
        candidates: candidates.length,
        error: deliveryError,
      },
      picks,
      explore,
    );
  } catch (e) {
    return finish({
      status: "error",
      found: 0,
      sent: 0,
      tagsBuilt: 0,
      candidates: 0,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
