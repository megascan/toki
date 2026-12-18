import { isValidElement, type ReactNode } from "react";

/**
 * Compute keyboard-focus and landmark attributes for a scrollable region.
 */
export function getScrollRegionAttrs({
  focusable = true,
  role,
  tabIndex,
  ariaLabel,
  ariaLabelledBy,
}: {
  focusable?: boolean;
  role?: string;
  tabIndex?: number;
  ariaLabel?: string;
  ariaLabelledBy?: string;
}) {
  if (!focusable) {
    return {
      role: undefined,
      tabIndex: undefined,
      "aria-label": undefined,
      "aria-labelledby": undefined,
    };
  }
  return {
    role: role ?? "region",
    tabIndex: tabIndex ?? 0,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledBy,
  };
}

/** Extract plain text from a ReactNode title, ignoring aria-hidden icons. */
export function extractShelfLabel(node: ReactNode): string {
  const parts: string[] = [];
  function walk(n: ReactNode) {
    if (n == null || typeof n === "boolean") return;
    if (typeof n === "string" || typeof n === "number") {
      parts.push(String(n));
      return;
    }
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (isValidElement<{ "aria-hidden"?: boolean | "true" | "false"; children?: ReactNode }>(n)) {
      const hidden = n.props["aria-hidden"];
      if (hidden === true || hidden === "true") return;
      walk(n.props.children);
    }
  }
  walk(node);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function shelfArrowLabel(dir: 1 | -1, shelfLabel?: string): string {
  const direction = dir < 0 ? "left" : "right";
  const name = shelfLabel?.trim();
  return name ? `Scroll ${name} ${direction}` : `Scroll ${direction}`;
}

export function getScrollBehavior(prefersReducedMotion?: boolean): ScrollBehavior {
  const reduced =
    prefersReducedMotion ??
    (typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches));
  return reduced ? "instant" : "smooth";
}
