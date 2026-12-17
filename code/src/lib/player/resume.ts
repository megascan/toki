/**
 * Where you stopped inside an episode, per profile and show — so you can pick
 * up mid-episode, including on the other device. Lives in the computer's
 * player store; a paired phone reads and writes it through server.rs, which
 * pins the record to the profile that phone was paired as.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Store } from "@tauri-apps/plugin-store";
import { getActiveProfileId } from "@/lib/profiles";
import { inRemote, remoteInvoke } from "@/lib/remote";
import { inTauri } from "@/lib/secrets";

export type ResumePoint = {
  episode: number;
  /** Seconds into the episode. */
  at: number;
  /** Episode length in seconds (0 = unknown). */
  duration: number;
  /** ms since epoch. */
  updatedAt: number;
};

const STORE = "toki-player-maps.json";
const LS_PREFIX = "toki:resume:";

/** Under this, starting over costs nothing — don't bother remembering. */
export const MIN_RESUME_SECS = 30;
/** Within this of the end the episode counts as finished (ED / preview). */
export const END_MARGIN_SECS = 90;

function key(mediaId: number): string | null {
  const profile = getActiveProfileId();
  return profile == null ? null : `resume:${profile}:${mediaId}`;
}

function valid(v: unknown): ResumePoint | null {
  const r = v as Partial<ResumePoint> | null;
  return r && typeof r.episode === "number" && typeof r.at === "number"
    ? {
        episode: r.episode,
        at: r.at,
        duration: r.duration ?? 0,
        updatedAt: r.updatedAt ?? 0,
      }
    : null;
}

function normalizeIds(mediaIds: readonly number[]): number[] {
  const unique = new Set<number>();
  for (const id of mediaIds) {
    if (Number.isInteger(id) && id > 0) unique.add(id);
  }
  return Array.from(unique).sort((a, b) => a - b);
}

export async function getResume(mediaId: number): Promise<ResumePoint | null> {
  try {
    if (inRemote()) return valid(await remoteInvoke("resume_get", { mediaId }));
    const k = key(mediaId);
    if (!k) return null;
    if (!inTauri())
      return valid(JSON.parse(localStorage.getItem(LS_PREFIX + k) ?? "null"));
    return valid(await (await Store.load(STORE)).get(k));
  } catch {
    return null;
  }
}

export async function getResumes(
  mediaIds: readonly number[],
): Promise<Record<number, ResumePoint>> {
  const ids = normalizeIds(mediaIds);
  if (!ids.length) return {};
  try {
    if (inRemote()) {
      const raw = await remoteInvoke<Record<string, unknown> | null>(
        "resume_get_many",
        { mediaIds: ids },
      );
      const out: Record<number, ResumePoint> = {};
      if (raw && typeof raw === "object") {
        for (const id of ids) {
          const point = valid(raw[String(id)]);
          if (point) out[id] = point;
        }
      }
      return out;
    }
    const profile = getActiveProfileId();
    if (profile == null) return {};
    if (!inTauri()) {
      const out: Record<number, ResumePoint> = {};
      for (const id of ids) {
        const raw = localStorage.getItem(`${LS_PREFIX}resume:${profile}:${id}`);
        if (!raw) continue;
        try {
          const point = valid(JSON.parse(raw));
          if (point) out[id] = point;
        } catch {
          // ignore malformed entry
        }
      }
      return out;
    }
    const store = await Store.load(STORE);
    const entries = await store.entries();
    const prefix = `resume:${profile}:`;
    const wanted = new Set(ids);
    const out: Record<number, ResumePoint> = {};
    for (const [k, v] of entries) {
      if (!k.startsWith(prefix)) continue;
      const id = Number(k.slice(prefix.length));
      if (!Number.isInteger(id) || !wanted.has(id)) continue;
      const point = valid(v);
      if (point) out[id] = point;
    }
    return out;
  } catch {
    return {};
  }
}

/** `null` forgets it (episode finished or marked watched). */
export async function setResume(
  mediaId: number,
  point: ResumePoint | null,
): Promise<void> {
  try {
    if (inRemote()) {
      await remoteInvoke("resume_set", { mediaId, point });
      return;
    }
    const k = key(mediaId);
    if (!k) return;
    if (!inTauri()) {
      if (point) localStorage.setItem(LS_PREFIX + k, JSON.stringify(point));
      else localStorage.removeItem(LS_PREFIX + k);
      return;
    }
    const store = await Store.load(STORE);
    if (point) await store.set(k, point);
    else await store.delete(k);
    await store.save();
  } catch {
    // best-effort
  }
}

/** What to remember for a position report, or null when there's nothing worth resuming. */
export function resumePointFor(
  episode: number,
  at: number,
  duration: number,
): ResumePoint | null {
  if (at < MIN_RESUME_SECS) return null;
  if (duration > 0 && at > duration - END_MARGIN_SECS) return null;
  return {
    episode,
    at: Math.floor(at),
    duration: Math.floor(duration),
    updatedAt: Date.now(),
  };
}

export function resumeQueryKey(mediaId: number) {
  return ["resume", getActiveProfileId(), mediaId] as const;
}

export function resumesQueryKey(mediaIds: readonly number[]) {
  return ["resumes", getActiveProfileId(), normalizeIds(mediaIds)] as const;
}

/** Always refetched on mount/focus, so a phone sees what the computer just saved. */
export function useResume(mediaId: number | null | undefined) {
  return useQuery({
    queryKey: resumeQueryKey(mediaId ?? 0),
    queryFn: () => getResume(mediaId!),
    enabled: mediaId != null && mediaId > 0,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    gcTime: 5 * 60_000,
  });
}

/** Batch lookup for shelves — one store/HTTP read instead of one per card. */
export function useResumes(mediaIds: readonly number[]) {
  const ids = normalizeIds(mediaIds);
  const profile = getActiveProfileId();
  return useQuery({
    queryKey: ["resumes", profile, ids] as const,
    queryFn: () => getResumes(ids),
    enabled: ids.length > 0 && (inRemote() || profile != null),
    staleTime: 0,
    refetchOnWindowFocus: "always",
    gcTime: 5 * 60_000,
  });
}

export function useSetResume() {
  const qc = useQueryClient();
  return async (mediaId: number, point: ResumePoint | null) => {
    qc.setQueryData(resumeQueryKey(mediaId), point);
    await setResume(mediaId, point);
    void qc.invalidateQueries({ queryKey: ["resumes", getActiveProfileId()] });
  };
}

export function formatClock(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
