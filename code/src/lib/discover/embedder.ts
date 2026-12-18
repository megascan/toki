/**
 * On-device taste model (src-tauri/src/embedder.rs): EmbeddingGemma 2 turns a
 * show's synopsis + tags into a vector, so For you can match on what shows are
 * about, not only shared tags. Optional — a one-time download from setup or
 * Settings; without it discovery runs on tags alone. Desktop only.
 */
import { useSyncExternalStore } from "react";
import { inTauri } from "@/lib/secrets";
import type { MediaTag } from "./engine";

export type EmbedderStatus = {
  supported: boolean;
  installed: boolean;
  /** Bytes still to download. */
  downloadBytes: number;
  installing: boolean;
};

export type Progress = { done: number; total: number };

const DIM = 768;

async function tauri() {
  return import("@tauri-apps/api/core");
}

export async function embedderStatus(): Promise<EmbedderStatus> {
  if (!inTauri())
    return {
      supported: false,
      installed: false,
      downloadBytes: 0,
      installing: false,
    };
  const { invoke } = await tauri();
  return invoke<EmbedderStatus>("embedder_status");
}

export async function embedderReady(): Promise<boolean> {
  return embedderStatus()
    .then((s) => s.installed)
    .catch(() => false);
}

export async function removeEmbedder(): Promise<void> {
  const { invoke } = await tauri();
  await invoke("embedder_remove");
  setInstall({ phase: "idle", progress: null, error: null });
}

/** Vectors for `texts`, in order (cached on disk; only new texts hit the model). */
export async function embedTexts(
  texts: string[],
  onProgress?: (p: Progress) => void,
): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const { invoke, Channel } = await tauri();
  const channel = new Channel<Progress>();
  if (onProgress) channel.onmessage = onProgress;
  const buf = await invoke<ArrayBuffer>("embedder_embed", {
    texts,
    onProgress: channel,
  });
  const all = new Float32Array(buf);
  return texts.map((_, i) => all.subarray(i * DIM, (i + 1) * DIM));
}

// ─── Download, observable from anywhere (setup step + Settings) ─────────────

export type InstallState = {
  phase: "idle" | "downloading" | "done" | "error";
  progress: Progress | null;
  error: string | null;
};

let install: InstallState = { phase: "idle", progress: null, error: null };
const listeners = new Set<() => void>();
function setInstall(next: InstallState) {
  install = next;
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useEmbedderInstall(): InstallState {
  return useSyncExternalStore(subscribe, () => install);
}

/** Single-flight: keeps going in the background if the screen that started it closes. */
export async function startEmbedderInstall(): Promise<void> {
  if (install.phase === "downloading") return;
  setInstall({ phase: "downloading", progress: null, error: null });
  try {
    const { invoke, Channel } = await tauri();
    const channel = new Channel<Progress>();
    channel.onmessage = (progress) => setInstall({ ...install, progress });
    await invoke("embedder_install", { onProgress: channel });
    setInstall({ phase: "done", progress: install.progress, error: null });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    setInstall({
      phase: error === "Download cancelled" ? "idle" : "error",
      progress: null,
      error,
    });
  }
}

export async function cancelEmbedderInstall(): Promise<void> {
  const { invoke } = await tauri();
  await invoke("embedder_cancel");
}

// ─── What gets embedded ─────────────────────────────────────────────────────

/** AniList synopsis → plain text: no spoiler blocks, markup, or source credits. */
export function cleanDescription(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/~!.*?!~/gs, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\((Source|Written by)[^)]*\)/gi, " ")
    .replace(/\[Written by[^\]]*\]/gi, " ")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type DocMedia = {
  title: {
    english?: string | null;
    romaji?: string | null;
    userPreferred?: string | null;
  };
  description?: string | null;
  genres: string[] | null;
  tags: MediaTag[] | null;
};

export function docTitle(m: DocMedia): string {
  return m.title.english || m.title.romaji || m.title.userPreferred || "none";
}

/** AniList tag category prefix → the label it gets in the document. */
const TAG_GROUPS: Record<string, string> = {
  Setting: "Setting",
  Cast: "Cast",
  Demographic: "Audience",
  Technical: "Style",
};

/** Strong non-spoiler tags grouped by category: "Setting: Urban. Cast: Ensemble Cast." */
function groupedTags(tags: MediaTag[] | null, minTagRank: number): string {
  const groups = new Map<string, string[]>();
  for (const t of (tags ?? [])
    .filter((t) => !t.isMediaSpoiler && (t.rank ?? 0) >= minTagRank)
    .slice(0, 12)) {
    const label = TAG_GROUPS[(t.category ?? "").split("-")[0]] ?? "Themes";
    groups.set(label, [...(groups.get(label) ?? []), t.name]);
  }
  return [...groups]
    .map(([label, names]) => `${label}: ${names.join(", ")}.`)
    .join(" ");
}

/**
 * EmbeddingGemma's document format: genres and category-grouped tags, then
 * the synopsis. Measured against AniList community recommendations, grouped
 * tags + synopsis beat synopsis alone and flat tag lists.
 */
export function showDocument(m: DocMedia, minTagRank = 60): string {
  const text = [
    m.genres?.length ? `Genres: ${m.genres.join(", ")}.` : "",
    groupedTags(m.tags, minTagRank),
    // The model truncates at 192 tokens anyway; don't ship whole essays over IPC.
    cleanDescription(m.description).slice(0, 1200),
  ]
    .filter(Boolean)
    .join(" ");
  return `title: ${docTitle(m)} | text: ${text}`;
}
