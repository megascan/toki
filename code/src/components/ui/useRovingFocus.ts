import { useCallback, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";

export type RovingOrientation = "horizontal" | "vertical" | "both";

export interface UseRovingFocusOptions {
  /** CSS selector matching focusable items inside the container. */
  selector: string;
  /** Which arrow keys navigate items. Defaults to "horizontal". */
  orientation?: RovingOrientation;
  /** Wrap around from last item to first and vice versa. Defaults to true. */
  loop?: boolean;
  /** Allow Home / End to jump to the first / last enabled item. Defaults to true. */
  homeEnd?: boolean;
  /** Called right after focus moves to the target element. */
  onMove?: (element: HTMLElement, index: number, items: HTMLElement[]) => void;
}

function isEnabled(el: HTMLElement): boolean {
  return !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true";
}

/**
 * Roving focus keyboard handler for composite ARIA widgets (tablist, radiogroup, menu).
 * Queries live DOM order inside `containerRef` so dynamically hidden or disabled items
 * are automatically skipped.
 */
export function useRovingFocus<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  {
    selector,
    orientation = "horizontal",
    loop = true,
    homeEnd = true,
    onMove,
  }: UseRovingFocusOptions,
) {
  const getItems = useCallback((): HTMLElement[] => {
    const root = containerRef.current;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(isEnabled);
  }, [containerRef, selector]);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      const items = getItems();
      if (items.length === 0) return;

      const active = document.activeElement as HTMLElement | null;
      const currentIndex = active ? items.indexOf(active) : -1;

      const allowHorizontal = orientation === "horizontal" || orientation === "both";
      const allowVertical = orientation === "vertical" || orientation === "both";

      let targetIndex: number | null = null;

      if ((allowHorizontal && e.key === "ArrowRight") || (allowVertical && e.key === "ArrowDown")) {
        targetIndex = currentIndex === -1 ? 0 : currentIndex + 1;
      } else if ((allowHorizontal && e.key === "ArrowLeft") || (allowVertical && e.key === "ArrowUp")) {
        targetIndex = currentIndex === -1 ? items.length - 1 : currentIndex - 1;
      } else if (homeEnd && e.key === "Home") {
        targetIndex = 0;
      } else if (homeEnd && e.key === "End") {
        targetIndex = items.length - 1;
      } else {
        return;
      }

      if (loop) {
        targetIndex = ((targetIndex % items.length) + items.length) % items.length;
      } else {
        targetIndex = Math.max(0, Math.min(items.length - 1, targetIndex));
      }

      const target = items[targetIndex];
      if (!target) return;

      e.preventDefault();
      target.focus();
      onMove?.(target, targetIndex, items);
    },
    [getItems, orientation, loop, homeEnd, onMove],
  );

  return { getItems, onKeyDown };
}
