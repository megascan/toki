/** Duration of the HotHero backdrop opacity crossfade (matches Tailwind `duration-700`). */
export const CROSSFADE_MS = 700;

/** Container-width breakpoints matching Tailwind v4 `@3xl` (48rem) and `@4xl` (56rem). */
export const BACKDROP_WIDE_REM = 48;
export const POSTER_REM = 56;

export type BackdropVariant = "none" | "portrait" | "wide";

export interface HeroLayout {
  backdrop: BackdropVariant;
  showPoster: boolean;
}

/**
 * Compute the deduplicated, ascending-sorted slide indices to keep mounted in
 * `HotHero`: the active slide, the next slide (preloaded for instant next-slide
 * crossfades), and the outgoing slide while its 700ms opacity transition runs.
 */
export function mountedSlideIndices(
  count: number,
  activeIndex: number,
  outgoingIndex: number | null,
): number[] {
  if (count <= 0) return [];
  const active = ((activeIndex % count) + count) % count;
  const next = (active + 1) % count;
  const set = new Set<number>([active, next]);
  if (outgoingIndex !== null && Number.isInteger(outgoingIndex) && outgoingIndex >= 0 && outgoingIndex < count) {
    set.add(outgoingIndex);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Determine which backdrop art variant and whether the side poster should mount
 * based on the measured hero container width (matching `@3xl` / `@4xl` on
 * `AppShell`'s `@container` main element). Returns `backdrop: "none"` before
 * the initial `useLayoutEffect` measurement so the browser never fetches the
 * wrong breakpoint variant.
 */
export function resolveHeroLayout(containerWidthPx: number | null, rootFontSizePx = 16): HeroLayout {
  if (containerWidthPx === null || !Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return { backdrop: "none", showPoster: false };
  }
  const remPx = Number.isFinite(rootFontSizePx) && rootFontSizePx > 0 ? rootFontSizePx : 16;
  const widthRem = containerWidthPx / remPx;
  return {
    backdrop: widthRem >= BACKDROP_WIDE_REM ? "wide" : "portrait",
    showPoster: widthRem >= POSTER_REM,
  };
}
