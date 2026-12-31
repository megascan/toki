import { useLayoutEffect, type RefObject } from "react";

/** Breathing room (in px) added beyond the sticky bar's border-box height so focus rings stay clear. */
export const STICKY_SCROLL_OFFSET_PX = 8;

export type StickyScrollEdge = "top" | "bottom";

export const STICKY_SCROLL_VAR: Record<StickyScrollEdge, `--sticky-scroll-pad-${StickyScrollEdge}`> = {
  top: "--sticky-scroll-pad-top",
  bottom: "--sticky-scroll-pad-bottom",
};

/** Computes the scroll-padding pixel value from a sticky element's rendered height. */
export function computeStickyScrollPaddingPx(height: number, offset = STICKY_SCROLL_OFFSET_PX): number {
  if (!Number.isFinite(height) || height <= 0) return 0;
  return Math.ceil(height) + offset;
}

/**
 * Observes a sticky header or footer element's border-box height and writes its
 * height plus a breathing offset to `--sticky-scroll-pad-{top|bottom}` on the
 * scroll container. Returns a cleanup function that disconnects the observer
 * and removes the custom property.
 */
export function attachStickyScrollPadding(
  container: HTMLElement,
  sticky: HTMLElement,
  edge: StickyScrollEdge,
  offset = STICKY_SCROLL_OFFSET_PX,
): () => void {
  const prop = STICKY_SCROLL_VAR[edge];
  let lastValue = "";

  const apply = (height: number) => {
    const px = computeStickyScrollPaddingPx(height, offset);
    const next = px > 0 ? `${px}px` : "";
    if (next === lastValue) return;
    lastValue = next;
    if (next) container.style.setProperty(prop, next);
    else container.style.removeProperty(prop);
  };

  apply(sticky.getBoundingClientRect().height);

  if (typeof ResizeObserver === "undefined") {
    return () => {
      container.style.removeProperty(prop);
    };
  }

  let rafId: number | null = null;
  const schedule = (height: number) => {
    if (typeof requestAnimationFrame === "undefined") {
      apply(height);
      return;
    }
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = null;
      apply(height);
    });
  };

  const ro = new ResizeObserver((entries) => {
    const entry = entries[entries.length - 1];
    const borderBox = entry?.borderBoxSize?.[0];
    const height = borderBox ? borderBox.blockSize : sticky.getBoundingClientRect().height;
    schedule(height);
  });
  ro.observe(sticky);

  return () => {
    if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(rafId);
    }
    ro.disconnect();
    container.style.removeProperty(prop);
  };
}

export type StickyScrollPaddingOptions = {
  offset?: number;
  enabled?: boolean;
};

/**
 * Keeps keyboard-focused controls clear of a sticky header or footer inside a
 * vertical scroll container (WCAG 2.2 SC 2.4.11 / Technique C43).
 */
export function useStickyScrollPadding(
  scrollRef: RefObject<HTMLElement | null>,
  stickyRef: RefObject<HTMLElement | null>,
  edge: StickyScrollEdge,
  options?: StickyScrollPaddingOptions,
) {
  const offset = options?.offset ?? STICKY_SCROLL_OFFSET_PX;
  const enabled = options?.enabled ?? true;

  useLayoutEffect(() => {
    const container = scrollRef.current;
    const sticky = stickyRef.current;
    if (!container) return;

    if (!enabled || !sticky) {
      container.style.removeProperty(STICKY_SCROLL_VAR[edge]);
      return;
    }

    return attachStickyScrollPadding(container, sticky, edge, offset);
  }, [scrollRef, stickyRef, edge, offset, enabled]);
}
