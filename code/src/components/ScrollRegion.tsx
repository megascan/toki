import type { ComponentPropsWithRef } from "react";
import { getScrollRegionAttrs } from "@/lib/scroll-region";

export type ScrollRegionProps = ComponentPropsWithRef<"div"> & {
  /**
   * When true (default), makes the scroll container keyboard-focusable and
   * exposes it as a named landmark region. Set to false when content does not
   * overflow to avoid extra tab stops and landmark noise.
   */
  focusable?: boolean;
};

/**
 * Shared focusable scroll container wrapper so keyboard-only and assistive
 * technology users can focus and scroll overflow regions (WCAG 2.2 SC 2.1.1).
 */
export function ScrollRegion({
  focusable = true,
  role,
  tabIndex,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  ...rest
}: ScrollRegionProps) {
  const attrs = getScrollRegionAttrs({
    focusable,
    role,
    tabIndex,
    ariaLabel,
    ariaLabelledBy,
  });

  return <div {...rest} {...attrs} />;
}
