/**
 * AniList artwork goes through the desktop app's disk cache (src-tauri
 * image_cache.rs, `tokiimg://`): downloaded once, then served from disk —
 * fast on revisits and available offline. In a browser (server mode, Vite
 * preview) images load directly and the browser's own HTTP cache applies.
 */
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { inTauri } from "@/lib/secrets";

export function cachedImageUrl(url: string): string {
  return inTauri() ? convertFileSrc(url, "tokiimg") : url;
}

export type ImageCacheStats = {
  bytes: number;
  files: number;
  maxBytes: number;
};

export function imageCacheStats(): Promise<ImageCacheStats> {
  return invoke<ImageCacheStats>("image_cache_stats");
}

export function clearImageCache(): Promise<void> {
  return invoke("image_cache_clear");
}
