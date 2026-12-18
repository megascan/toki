import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

// ─── Modal coordination ─────────────────────────────────────────────────────

let openModalCount = 0;

/** Track an open modal surface so global shortcuts and inline Escape handlers stay quiet. */
export function registerOpenModal(): () => void {
  openModalCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openModalCount = Math.max(0, openModalCount - 1);
  };
}

/** True while any native modal `<dialog>` or `ModalSurface` is open. */
export function isModalOpen(): boolean {
  if (openModalCount > 0) return true;
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector("dialog[open]"));
}

// ─── Focus helpers ──────────────────────────────────────────────────────────

function isFocusableElement(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute("aria-disabled") === "true") return false;
  if (el.closest("[inert]")) return false;
  return true;
}

/** Focus `el` if it is connected and enabled; returns true if focus landed on it. */
export function focusElement(el: HTMLElement | null | undefined): boolean {
  if (!isFocusableElement(el)) return false;
  el.focus();
  return document.activeElement === el;
}

/** Fallback target when no trigger or explicit fallback exists (e.g. initial launch modals). */
export function focusMainLandmark(): boolean {
  if (typeof document === "undefined") return false;
  const main = document.querySelector<HTMLElement>("main");
  if (!main || !main.isConnected) return false;
  if (!main.hasAttribute("tabindex")) main.tabIndex = -1;
  main.focus();
  return document.activeElement === main;
}

function captureActiveElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (active === document.body || active === document.documentElement) return null;
  return active;
}

export interface RestoreFocusTargets {
  restoreFocusTarget?: HTMLElement | null;
  previousFocus?: HTMLElement | null;
  getFallbackFocus?: () => HTMLElement | null;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

/** Restore focus to the best available target without dropping to `document.body`. */
export function restoreFocus(targets: RestoreFocusTargets): boolean {
  if (focusElement(targets.restoreFocusTarget)) return true;
  if (focusElement(targets.previousFocus)) return true;
  if (focusElement(targets.getFallbackFocus?.())) return true;
  if (focusElement(targets.fallbackFocusRef?.current)) return true;
  return focusMainLandmark();
}

// ─── Hooks ──────────────────────────────────────────────────────────────────

export interface UseFocusRestoreOptions {
  /** Element to move focus to when `active` becomes true. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Static fallback ref if the original trigger unmounted before close. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /** Dynamic fallback resolver (e.g. next remaining item in a list). */
  getFallbackFocus?: () => HTMLElement | null;
  /** Explicit element to restore focus to before falling back to the captured trigger. */
  restoreFocusTarget?: HTMLElement | null;
  /** Set false to suppress restoration (e.g. when navigating away or handing off to another flow). */
  restoreOnClose?: boolean;
}

/**
 * Captures `document.activeElement` when a surface or inline flow opens,
 * moves focus to `initialFocusRef` if provided, and restores focus on close
 * (or unmount while active) with safe fallback so focus never drops to `document.body`.
 */
export function useFocusRestore(active: boolean, options: UseFocusRestoreOptions = {}): void {
  const {
    initialFocusRef,
    fallbackFocusRef,
    getFallbackFocus,
    restoreFocusTarget,
    restoreOnClose = true,
  } = options;

  const wasActiveRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Keep latest options in refs so unmount cleanup always reads fresh callbacks/flags.
  const optsRef = useRef({
    fallbackFocusRef,
    getFallbackFocus,
    restoreFocusTarget,
    restoreOnClose,
  });
  optsRef.current = {
    fallbackFocusRef,
    getFallbackFocus,
    restoreFocusTarget,
    restoreOnClose,
  };

  // Capture the trigger before commit so child `autoFocus` or `showModal()` can't overwrite it.
  if (active && !wasActiveRef.current && previousFocusRef.current === null) {
    previousFocusRef.current = captureActiveElement();
  }

  useLayoutEffect(() => {
    if (active && !wasActiveRef.current) {
      wasActiveRef.current = true;
      if (initialFocusRef?.current) {
        focusElement(initialFocusRef.current);
      }
      return;
    }

    if (!active && wasActiveRef.current) {
      wasActiveRef.current = false;
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (optsRef.current.restoreOnClose) {
        restoreFocus({
          restoreFocusTarget: optsRef.current.restoreFocusTarget,
          previousFocus,
          getFallbackFocus: optsRef.current.getFallbackFocus,
          fallbackFocusRef: optsRef.current.fallbackFocusRef,
        });
      }
    }
  }, [active, initialFocusRef]);

  // If the surface unmounts while still active, restore focus after unmount.
  useLayoutEffect(() => {
    return () => {
      if (!wasActiveRef.current) return;
      wasActiveRef.current = false;
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (optsRef.current.restoreOnClose) {
        restoreFocus({
          restoreFocusTarget: optsRef.current.restoreFocusTarget,
          previousFocus,
          getFallbackFocus: optsRef.current.getFallbackFocus,
          fallbackFocusRef: optsRef.current.fallbackFocusRef,
        });
      }
    };
  }, []);
}

export interface UseInlineFlowFocusOptions extends UseFocusRestoreOptions {
  /** Called when Escape is pressed while the inline flow is active. */
  onDismiss: () => void;
  /** Disable Escape dismissal while an async action is in flight. */
  disabled?: boolean;
}

/**
 * Coordinates focus entry, Escape dismissal (without colliding with open modals),
 * and focus restoration for inline forms, confirmations, and PIN flows.
 */
export function useInlineFlowFocus(active: boolean, options: UseInlineFlowFocusOptions): void {
  const { onDismiss, disabled = false, ...restoreOptions } = options;

  useFocusRestore(active, restoreOptions);

  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!active || disabled) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (isModalOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      dismissRef.current();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, disabled]);
}
