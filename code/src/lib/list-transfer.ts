/**
 * Getting a list in and out of Toki, for any profile:
 *
 * - Toki backup (.json): everything — entries, show snapshots, preferences.
 *   Restores into a local profile without touching the network.
 * - MyAnimeList XML (.xml): the de-facto interchange format. AniList
 *   (anilist.co/settings/import), MyAnimeList, Kitsu and most trackers import
 *   it. Shows MAL doesn't have can't go in it (they're counted as skipped).
 *
 * Imports read either (MAL's own .xml.gz too). Into a local profile they merge
 * on this computer; into an AniList profile they upload (`startUpload`), which
 * is also how a local profile moves to AniList.
 */
import { useSyncExternalStore } from "react";
import {
  fetchAnimeListCollection,
  fetchMediaSummaries,
  importMediaListEntry,
  mediaDisplayTitle,
  mediaSummary,
} from "@/lib/anilist/api";
import { AniListError } from "@/lib/anilist/client";
import type { FuzzyDate, Media, MediaListEntry, MediaListStatus, ScoreFormat } from "@/lib/anilist/types";
import type { WatchPrefs } from "@/lib/prefs";
import { runtimeInvoke, runtimeParseXml, runtimeSetTimeout } from "@/lib/runtime";
import { inTauri } from "@/lib/secrets";

// ─── Scores ─────────────────────────────────────────────────────────────────
// Exports always carry 0–10 with one decimal (POINT_10_DECIMAL), whatever the
// AniList account scores in; AniList's own list scores come in its format.

const POINT_3_AS_10: Record<number, number> = { 1: 3.5, 2: 6, 3: 8.5 };

export function toPoint10(score: number, format: ScoreFormat | null | undefined): number {
  if (!score) return 0;
  switch (format) {
    case "POINT_100":
      return Math.round(score) / 10;
    case "POINT_5":
      return score * 2;
    case "POINT_3":
      return POINT_3_AS_10[score] ?? 0;
    default:
      return score;
  }
}

// ─── Toki backup ────────────────────────────────────────────────────────────

export const BACKUP_FORMAT = "toki-list";

type BackupEntry = Pick<
  MediaListEntry,
  "mediaId" | "status" | "score" | "progress" | "repeat" | "notes" | "startedAt" | "completedAt" | "updatedAt"
> & { media: Media };

export type TokiBackup = {
  format: typeof BACKUP_FORMAT;
  version: 1;
  exportedAt: string;
  scoreFormat: "POINT_10_DECIMAL";
  profile: { name: string; kind: "local" | "anilist" };
  prefs?: WatchPrefs;
  entries: BackupEntry[];
};

export function buildBackup(input: {
  name: string;
  kind: "local" | "anilist";
  entries: MediaListEntry[];
  scoreFormat: ScoreFormat | null | undefined;
  prefs?: WatchPrefs;
}): TokiBackup {
  return {
    format: BACKUP_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    scoreFormat: "POINT_10_DECIMAL",
    profile: { name: input.name, kind: input.kind },
    prefs: input.prefs,
    entries: input.entries.map((e) => ({
      mediaId: e.mediaId,
      status: e.status,
      score: toPoint10(e.score, input.scoreFormat),
      progress: e.progress,
      repeat: e.repeat ?? 0,
      notes: e.notes,
      startedAt: e.startedAt,
      completedAt: e.completedAt,
      updatedAt: e.updatedAt,
      media: mediaSummary(e.media),
    })),
  };
}

// ─── MyAnimeList XML ────────────────────────────────────────────────────────

const MAL_STATUS: Record<MediaListStatus, string> = {
  CURRENT: "Watching",
  REPEATING: "Completed",
  COMPLETED: "Completed",
  PAUSED: "On-Hold",
  DROPPED: "Dropped",
  PLANNING: "Plan to Watch",
};

const MAL_TYPE: Record<string, string> = {
  TV: "TV",
  TV_SHORT: "TV",
  MOVIE: "Movie",
  SPECIAL: "Special",
  OVA: "OVA",
  ONA: "ONA",
  MUSIC: "Music",
};

const cdata = (s: string) => `<![CDATA[${s.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
const pad = (n: number | null | undefined, len: number) => String(n ?? 0).padStart(len, "0");
const malDate = (d: FuzzyDate | null | undefined) =>
  d?.year ? `${pad(d.year, 4)}-${pad(d.month, 2)}-${pad(d.day, 2)}` : "0000-00-00";

/** MAL export XML. Shows with no MyAnimeList id are left out and counted. */
export function buildMalXml(
  entries: MediaListEntry[],
  scoreFormat: ScoreFormat | null | undefined,
): { xml: string; included: number; skipped: number } {
  const rows = entries.filter((e) => e.media.idMal);
  const count = (s: string) => rows.filter((e) => MAL_STATUS[e.status] === s).length;
  const anime = rows.map((e) => {
    const rewatching = e.status === "REPEATING";
    const episodes = e.media.episodes ?? 0;
    return `  <anime>
    <series_animedb_id>${e.media.idMal}</series_animedb_id>
    <series_title>${cdata(e.media.title.romaji ?? mediaDisplayTitle(e.media))}</series_title>
    <series_type>${MAL_TYPE[e.media.format ?? ""] ?? "Unknown"}</series_type>
    <series_episodes>${episodes}</series_episodes>
    <my_id>0</my_id>
    <my_watched_episodes>${rewatching ? episodes || e.progress : e.progress}</my_watched_episodes>
    <my_start_date>${malDate(e.startedAt)}</my_start_date>
    <my_finish_date>${malDate(e.completedAt)}</my_finish_date>
    <my_score>${Math.round(toPoint10(e.score, scoreFormat))}</my_score>
    <my_status>${MAL_STATUS[e.status]}</my_status>
    <my_comments>${cdata(e.notes ?? "")}</my_comments>
    <my_times_watched>${e.repeat ?? 0}</my_times_watched>
    <my_rewatching>${rewatching ? 1 : 0}</my_rewatching>
    <my_rewatching_ep>${rewatching ? e.progress : 0}</my_rewatching_ep>
    <update_on_import>1</update_on_import>
  </anime>`;
  });
  const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<!-- Exported from Toki. Import at anilist.co/settings/import or myanimelist.net/import.php -->
<myanimelist>
  <myinfo>
    <user_export_type>1</user_export_type>
    <user_total_anime>${rows.length}</user_total_anime>
    <user_total_watching>${count("Watching")}</user_total_watching>
    <user_total_completed>${count("Completed")}</user_total_completed>
    <user_total_onhold>${count("On-Hold")}</user_total_onhold>
    <user_total_dropped>${count("Dropped")}</user_total_dropped>
    <user_total_plantowatch>${count("Plan to Watch")}</user_total_plantowatch>
  </myinfo>
${anime.join("\n")}
</myanimelist>
`;
  return { xml, included: rows.length, skipped: entries.length - rows.length };
}

// ─── Saving files ───────────────────────────────────────────────────────────

/**
 * Desktop: writes to Downloads (src-tauri/src/export.rs) and returns the path.
 * Browser / paired phone: a normal download (returns null).
 */
export async function saveExportFile(fileName: string, contents: string, mime: string): Promise<string | null> {
  if (inTauri()) {
    return runtimeInvoke<string>("export_save", { fileName, contents });
  }
  const url = URL.createObjectURL(new Blob([contents], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return null;
}

export async function revealFile(path: string): Promise<void> {
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

export function exportFileName(profileName: string, ext: "json" | "xml"): string {
  const slug = profileName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "list";
  const day = new Date().toISOString().slice(0, 10);
  return ext === "xml" ? `toki-${slug}-myanimelist-${day}.xml` : `toki-${slug}-backup-${day}.json`;
}

// ─── Reading imports ────────────────────────────────────────────────────────

export type ParsedImport = {
  source: "toki" | "mal";
  entries: MediaListEntry[];
  /** Rows we couldn't match to an AniList show (MAL ids AniList doesn't know). */
  unmatched: number;
  prefs?: WatchPrefs;
  profileName?: string;
};

const STATUSES: MediaListStatus[] = ["CURRENT", "PLANNING", "COMPLETED", "DROPPED", "PAUSED", "REPEATING"];
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;

async function readText(file: File): Promise<string> {
  if (file.size > MAX_IMPORT_BYTES) throw new Error("That file is too big to be a list export.");
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  // MAL hands out its export gzipped (.xml.gz).
  if (head[0] === 0x1f && head[1] === 0x8b) {
    if (typeof DecompressionStream === "undefined") throw new Error("Unzip the .gz file first, then import the .xml inside.");
    const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).text();
  }
  return file.text();
}

export type ParseBackupDeps = {
  fetchMediaSummaries?: typeof fetchMediaSummaries;
};

export type ParseMalXmlDeps = {
  fetchMediaSummaries?: typeof fetchMediaSummaries;
  DOMParser?: new () => Pick<DOMParser, "parseFromString">;
  parseXml?: (text: string, mimeType?: DOMParserSupportedType) => Document;
};

export async function parseImportFile(file: File, deps?: ParseMalXmlDeps): Promise<ParsedImport> {
  const text = (await readText(file)).replace(/^﻿/, "").trim();
  if (text.startsWith("{")) return parseBackup(text, deps);
  if (/<myanimelist[\s>]/.test(text)) return parseMalXml(text, deps);
  throw new Error("Toki can read its own backups (.json) and MyAnimeList exports (.xml). This file is neither.");
}

const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

function fuzzy(v: unknown): FuzzyDate | null {
  if (!v || typeof v !== "object") return null;
  const d = v as Partial<FuzzyDate>;
  if (!d.year) return null;
  return { year: num(d.year) || null, month: num(d.month) || null, day: num(d.day) || null };
}

export async function parseBackup(text: string, deps: ParseBackupDeps = {}): Promise<ParsedImport> {
  let raw: Partial<TokiBackup>;
  try {
    raw = JSON.parse(text) as Partial<TokiBackup>;
  } catch {
    throw new Error("That backup file is damaged (not valid JSON).");
  }
  if (raw.format !== BACKUP_FORMAT || !Array.isArray(raw.entries)) {
    throw new Error("That JSON file isn't a Toki backup.");
  }
  if ((raw.version ?? 1) > 1) throw new Error("That backup is from a newer Toki. Update Toki, then import it.");
  const rows = raw.entries.filter(
    (e): e is BackupEntry => Boolean(e) && Number.isInteger(e.mediaId) && e.mediaId > 0 && STATUSES.includes(e.status),
  );
  // Snapshots make a backup self-contained; look up any that are missing.
  const lookupMedia = deps.fetchMediaSummaries ?? fetchMediaSummaries;
  const missing = rows.filter((e) => !e.media?.title).map((e) => e.mediaId);
  const looked = new Map((missing.length ? await lookupMedia(missing) : []).map((m) => [m.id, m]));
  const entries: MediaListEntry[] = [];
  let unmatched = raw.entries.length - rows.length;
  for (const e of rows) {
    const media = e.media?.title ? { ...e.media, id: e.mediaId } : looked.get(e.mediaId);
    if (!media) {
      unmatched++;
      continue;
    }
    entries.push({
      id: e.mediaId,
      mediaId: e.mediaId,
      status: e.status,
      score: Math.min(10, Math.max(0, num(e.score))),
      progress: Math.max(0, Math.floor(num(e.progress))),
      progressVolumes: null,
      repeat: Math.max(0, Math.floor(num(e.repeat))),
      notes: typeof e.notes === "string" && e.notes ? e.notes : null,
      private: false,
      updatedAt: num(e.updatedAt) || Math.floor(Date.now() / 1000),
      startedAt: fuzzy(e.startedAt),
      completedAt: fuzzy(e.completedAt),
      media: mediaSummary(media),
    });
  }
  return {
    source: "toki",
    entries,
    unmatched,
    prefs: raw.prefs && typeof raw.prefs === "object" ? raw.prefs : undefined,
    profileName: typeof raw.profile?.name === "string" ? raw.profile.name : undefined,
  };
}

/** MAL writes statuses as words, or as numbers in some exports. */
export function malStatus(raw: string, rewatching: boolean): MediaListStatus | null {
  const s = raw.trim().toLowerCase();
  if (s === "watching" || s === "1") return "CURRENT";
  if (s === "completed" || s === "2") return rewatching ? "REPEATING" : "COMPLETED";
  if (s === "on-hold" || s === "on hold" || s === "3") return "PAUSED";
  if (s === "dropped" || s === "4") return "DROPPED";
  if (s === "plan to watch" || s === "6") return "PLANNING";
  return null;
}

export function parseMalDate(s: string): FuzzyDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m || m[1] === "0000") return null;
  return { year: Number(m[1]), month: Number(m[2]) || null, day: Number(m[3]) || null };
}

export async function parseMalXml(text: string, deps: ParseMalXmlDeps = {}): Promise<ParsedImport> {
  const doc = deps.parseXml
    ? deps.parseXml(text, "application/xml")
    : deps.DOMParser
      ? new deps.DOMParser().parseFromString(text, "application/xml")
      : runtimeParseXml(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("That MyAnimeList export is damaged (not valid XML).");
  const field = (el: Element, name: string) => el.getElementsByTagName(name)[0]?.textContent?.trim() ?? "";
  const rows = [...doc.getElementsByTagName("anime")].map((el) => {
    const rewatching = field(el, "my_rewatching") === "1";
    const status = malStatus(field(el, "my_status"), rewatching);
    const watched = Number(field(el, "my_watched_episodes")) || 0;
    return {
      malId: Number(field(el, "series_animedb_id")),
      status,
      score: Math.min(10, Math.max(0, Number(field(el, "my_score")) || 0)),
      progress: rewatching ? Number(field(el, "my_rewatching_ep")) || 0 : watched,
      repeat: Number(field(el, "my_times_watched")) || 0,
      notes: field(el, "my_comments") || null,
      startedAt: parseMalDate(field(el, "my_start_date")),
      completedAt: parseMalDate(field(el, "my_finish_date")),
    };
  });
  if (!rows.length) {
    throw new Error(
      doc.getElementsByTagName("manga").length
        ? "That's a manga list. Toki tracks anime, so import your anime list export."
        : "That MyAnimeList export has no anime in it.",
    );
  }
  const valid = rows.filter((r) => Number.isInteger(r.malId) && r.malId > 0 && r.status);
  const lookupMedia = deps.fetchMediaSummaries ?? fetchMediaSummaries;
  const byMal = new Map<number, Media>();
  for (const m of await lookupMedia(valid.map((r) => r.malId), "mal")) if (m.idMal) byMal.set(m.idMal, m);
  const now = Math.floor(Date.now() / 1000);
  const entries: MediaListEntry[] = [];
  for (const r of valid) {
    const media = byMal.get(r.malId);
    if (!media) continue;
    entries.push({
      id: media.id,
      mediaId: media.id,
      status: r.status!,
      score: r.score,
      progress: r.progress,
      progressVolumes: null,
      repeat: r.repeat,
      notes: r.notes,
      private: false,
      updatedAt: now,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      media: mediaSummary(media),
    });
  }
  return { source: "mal", entries, unmatched: rows.length - entries.length };
}

// ─── Uploading to AniList ───────────────────────────────────────────────────
// One job at a time, module-level so it keeps going while you move around the
// app. AniList rate-limits (30–90 requests a minute), so a big list takes a
// few minutes; anilistRequest waits out 429s.

export type UploadState = {
  status: "idle" | "running" | "done" | "error" | "cancelled";
  total: number;
  done: number;
  added: number;
  updated: number;
  /** Already on the AniList list and not replaced. */
  skipped: number;
  failed: Array<{ title: string; error: string }>;
  error?: string;
};

const IDLE: UploadState = { status: "idle", total: 0, done: 0, added: 0, updated: 0, skipped: 0, failed: [] };
let upload: UploadState = IDLE;
let cancelRequested = false;
const uploadListeners = new Set<() => void>();

function setUpload(next: UploadState) {
  upload = next;
  for (const l of uploadListeners) l();
}

export function useUploadState(): UploadState {
  return useSyncExternalStore(
    (l) => {
      uploadListeners.add(l);
      return () => uploadListeners.delete(l);
    },
    () => upload,
  );
}

export function cancelUpload() {
  if (upload.status === "running") cancelRequested = true;
}

export function resetUpload() {
  if (upload.status !== "running") setUpload(IDLE);
}

/** Reset upload state, cancellation flag, and listeners unconditionally (intended for tests). */
export function resetListTransfer(): void {
  upload = IDLE;
  cancelRequested = false;
  uploadListeners.clear();
}

const sleep = (ms: number) => new Promise<void>((r) => { runtimeSetTimeout(r, ms); });
const PACE_MS = 700;

/** Entries are POINT_10_DECIMAL (local lists, parsed imports). */
export async function startUpload(input: {
  token: string;
  userId: number;
  entries: MediaListEntry[];
  /** Overwrite shows that are already on the AniList list. */
  replace: boolean;
}): Promise<UploadState> {
  if (upload.status === "running") throw new Error("An import is already running.");
  cancelRequested = false;
  let state: UploadState = { ...IDLE, status: "running", total: input.entries.length };
  setUpload(state);
  try {
    const existing = new Set<number>();
    const current = await fetchAnimeListCollection(input.token, input.userId);
    for (const g of current.lists) for (const e of g.entries) existing.add(e.mediaId);

    for (const e of input.entries) {
      if (cancelRequested) {
        state = { ...state, status: "cancelled" };
        setUpload(state);
        return state;
      }
      const had = existing.has(e.mediaId);
      if (had && !input.replace) {
        state = { ...state, done: state.done + 1, skipped: state.skipped + 1 };
        setUpload(state);
        continue;
      }
      try {
        await uploadOne(input.token, e);
        state = { ...state, done: state.done + 1, added: state.added + (had ? 0 : 1), updated: state.updated + (had ? 1 : 0) };
      } catch (err) {
        const title = mediaDisplayTitle(e.media);
        state = {
          ...state,
          done: state.done + 1,
          failed: [...state.failed, { title, error: err instanceof Error ? err.message : String(err) }],
        };
        // A revoked token fails every row the same way — stop instead of hammering.
        if (err instanceof AniListError && (err.status === 401 || err.status === 403)) {
          state = { ...state, status: "error", error: "AniList stopped accepting this sign-in. Sign in again and retry." };
          setUpload(state);
          return state;
        }
      }
      setUpload(state);
      await sleep(PACE_MS);
    }
    state = { ...state, status: "done" };
  } catch (err) {
    state = { ...state, status: "error", error: err instanceof Error ? err.message : String(err) };
  }
  setUpload(state);
  return state;
}

async function uploadOne(token: string, e: MediaListEntry) {
  const input = {
    mediaId: e.mediaId,
    status: e.status,
    scoreRaw: Math.round(e.score * 10),
    progress: e.progress,
    repeat: e.repeat ?? 0,
    notes: e.notes,
    startedAt: e.startedAt ?? { year: null, month: null, day: null },
    completedAt: e.completedAt ?? { year: null, month: null, day: null },
  };
  try {
    await importMediaListEntry(token, input);
  } catch (err) {
    // Still rate-limited after anilistRequest's own wait: give it a full minute once more.
    if (!(err instanceof AniListError) || err.status !== 429) throw err;
    await sleep(60_000);
    await importMediaListEntry(token, input);
  }
}
