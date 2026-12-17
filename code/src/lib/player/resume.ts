/**
 * Where you stopped inside an episode, per profile and show — so you can pick
 * up mid-episode, including on the other device. Lives in the computer's
 * player store; a paired phone reads and writes it through server.rs, which
 * pins the record to the profile that phone was paired as.
 */
import { Store } from "@tauri-apps/plugin-store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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

type ResumeTombstone = {
  deleted: true;
  updatedAt: number;
};

type StoredResume = ResumePoint | ResumeTombstone;

function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

export function valid(v: unknown): ResumePoint | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Partial<ResumePoint> & { deleted?: unknown };
  if (r.deleted) return null;
  if (!isFiniteNonNeg(r.episode) || r.episode < 1 || !isFiniteNonNeg(r.at)) return null;
  const duration = r.duration ?? 0;
  const updatedAt = r.updatedAt ?? 0;
  if (!isFiniteNonNeg(duration) || !isFiniteNonNeg(updatedAt)) return null;
  return { episode: r.episode, at: r.at, duration, updatedAt };
}

function parseStored(v: unknown): StoredResume | null {
  if (!v || typeof v !== "object") return null;
  const r = v as { deleted?: unknown; updatedAt?: unknown };
  if (r.deleted === true) {
    return isFiniteNonNeg(r.updatedAt) ? { deleted: true, updatedAt: r.updatedAt } : null;
  }
  return valid(v);
}

function shouldApplyWrite(existing: StoredResume | null, incoming: StoredResume): boolean {
  if (!existing) return true;
  if (incoming.updatedAt < existing.updatedAt) return false;
  if ("deleted" in existing && !("deleted" in incoming) && incoming.updatedAt === existing.updatedAt) {
    return false;
  }
  return true;
}

const writeQueues = new Map<string, Promise<void>>();

function enqueueWrite(queueKey: string, task: () => Promise<void>): Promise<void> {
  const prev = writeQueues.get(queueKey) ?? Promise.resolve();
  const run = prev.then(task);
  const cleanup = run
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (writeQueues.get(queueKey) === cleanup) {
        writeQueues.delete(queueKey);
      }
    });
  writeQueues.set(queueKey, cleanup);
  return run;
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
    if (!inTauri()) return valid(JSON.parse(localStorage.getItem(LS_PREFIX + k) ?? "null"));
    return valid(await (await Store.load(STORE)).get(k));
  } catch {
    return null;
  }
}

export async function getResumes(mediaIds: readonly number[]): Promise<Record<number, ResumePoint>> {
  const ids = normalizeIds(mediaIds);
  if (!ids.length) return {};
  try {
    if (inRemote()) {
      const raw = await remoteInvoke<Record<string, unknown> | null>("resume_get_many", { mediaIds: ids });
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
export async function setResume(mediaId: number, point: ResumePoint | null, updatedAt?: number): Promise<void> {
  const normalized = point === null ? null : valid(point);
  if (point !== null && !normalized) {
    throw new Error("Invalid resume point");
  }
  const deleteTs = updatedAt ?? Date.now();
  if (point === null && !isFiniteNonNeg(deleteTs)) {
    throw new Error("Invalid resume timestamp");
  }
  const incoming: StoredResume = normalized ?? { deleted: true, updatedAt: deleteTs };
  const k = key(mediaId);
  const queueKey = k ?? `resume:remote:${mediaId}`;

  return enqueueWrite(queueKey, async () => {
    if (inRemote()) {
      await remoteInvoke("resume_set", {
        mediaId,
        point: normalized,
        updatedAt: incoming.updatedAt,
      });
      return;
    }
    if (!k) return;
    if (!inTauri()) {
      let existing: StoredResume | null = null;
      try {
        existing = parseStored(JSON.parse(localStorage.getItem(LS_PREFIX + k) ?? "null"));
      } catch {
        existing = null;
      }
      if (!shouldApplyWrite(existing, incoming)) return;
      localStorage.setItem(LS_PREFIX + k, JSON.stringify(incoming));
      return;
    }
    const store = await Store.load(STORE);
    const existing = parseStored(await store.get(k));
    if (!shouldApplyWrite(existing, incoming)) return;
    await store.set(k, incoming);
    await store.save();
  });
}

/** What to remember for a position report, or null when there's nothing worth resuming. */
export function resumePointFor(episode: number, at: number, duration: number): ResumePoint | null {
  if (at < MIN_RESUME_SECS) return null;
  if (duration > 0 && at > duration - END_MARGIN_SECS) return null;
  return { episode, at: Math.floor(at), duration: Math.floor(duration), updatedAt: Date.now() };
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
  return async (mediaId: number, point: ResumePoint | null, updatedAt?: number) => {
    const qk = resumeQueryKey(mediaId);
    const previous = qc.getQueryData<ResumePoint | null>(qk);
    const ts = point ? point.updatedAt : (updatedAt ?? Date.now());
    const staleAgainstCache = previous != null && ts < previous.updatedAt;
    if (!staleAgainstCache) {
      qc.setQueryData(qk, point);
    }
    try {
      await setResume(mediaId, point, ts);
    } catch (err) {
      if (!staleAgainstCache) {
        qc.setQueryData(qk, previous);
      }
      throw err;
    }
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
