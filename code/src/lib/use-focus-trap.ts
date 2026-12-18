import { useEffect, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(", ");

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute("hidden") || el.closest("[inert]")) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return el.getClientRects().length > 0;
}

/** Returns keyboard-focusable descendants inside `container` in DOM order. */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

/**
 * Contains Tab / Shift+Tab focus inside `containerRef` while `active` is true,
 * marks sibling subtrees outside the container `inert`, and restores focus to
 * the previously focused element on exit.
 */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Mark sibling subtrees along the ancestor chain up to document.body as inert
    // so screen readers and Tab navigation cannot escape into background content.
    const inerted: HTMLElement[] = [];
    let current: HTMLElement | null = container;
    while (current && current !== document.body && current.parentElement) {
      const parent: HTMLElement = current.parentElement;
      for (const child of Array.from(parent.children)) {
        if (child !== current && child instanceof HTMLElement) {
          try {
            if ("inert" in child && !child.inert) {
              child.inert = true;
              inerted.push(child);
            }
          } catch {
            // Older engines without HTML inert fall back to Tab wrapping below.
          }
        }
      }
      current = parent;
    }

    if (!container.contains(document.activeElement)) {
      const focusables = getFocusableElements(container);
      (focusables[0] ?? container).focus({ preventScroll: true });
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusables = getFocusableElements(container);
      if (!focusables.length) {
        e.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeEl = document.activeElement;
      const inside = activeEl instanceof Node && container.contains(activeEl);

      if (e.shiftKey) {
        if (!inside || activeEl === first || activeEl === container) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else {
        if (!inside || activeEl === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      for (const el of inerted) {
        try {
          if ("inert" in el) el.inert = false;
        } catch {
          // ignore
        }
      }
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [containerRef, active]);
}
