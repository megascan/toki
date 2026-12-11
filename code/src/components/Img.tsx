import { useState, type ImgHTMLAttributes } from "react";
import { cachedImageUrl } from "@/lib/images";
import { cn } from "@/lib/utils";

/** Remote URLs already painted this session — those appear instantly instead of fading in again. */
const shown = new Set<string>();

/**
 * Every remote image in Toki. Loads through the disk cache (lib/images.ts),
 * falls back to the direct URL if the cache can't serve it, and fades in only
 * the first time an image appears in a session — so revisiting a page doesn't
 * look like it's reloading.
 */
export function Img({
  src,
  fade = true,
  alt = "",
  className,
  onLoad,
  onError,
  ...rest
}: Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  /** Original (AniList) URL. */
  src: string | null | undefined;
  /** Fade in on first load. Off for tiny UI images (avatars) that should just appear. */
  fade?: boolean;
}) {
  const [direct, setDirect] = useState<string | null>(null);
  if (!src) return null;
  const url = direct === src ? src : cachedImageUrl(src);
  const instant = !fade || shown.has(src);
  return (
    <img
      {...rest}
      src={url}
      alt={alt}
      decoding="async"
      draggable={false}
      data-loaded={instant ? "" : undefined}
      className={cn(fade && "toki-img", className)}
      onLoad={(e) => {
        shown.add(src);
        e.currentTarget.dataset.loaded = "";
        onLoad?.(e);
      }}
      onError={(e) => {
        if (url !== src) setDirect(src);
        onError?.(e);
      }}
    />
  );
}
