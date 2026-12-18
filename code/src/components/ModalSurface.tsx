import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { registerOpenModal, useFocusRestore } from "@/lib/focus";
import { cn } from "@/lib/utils";

export interface ModalSurfaceProps {
  open: boolean;
  onClose: () => void;
  labelledBy?: string;
  describedBy?: string;
  label?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  getFallbackFocus?: () => HTMLElement | null;
  /** Set false if the parent handles focus restoration itself (e.g. list-item fallback). */
  restoreFocus?: boolean;
  variant?: "dialog" | "sheet";
  className?: string;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDialogElement>) => void;
  children: ReactNode;
}

const TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function getTabbableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)].filter((el) => {
    if (el.getAttribute("aria-disabled") === "true") return false;
    if (el.closest("[inert], [hidden]")) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

/**
 * Native `<dialog>` modal surface backed by `showModal()`.
 *
 * Places the surface in the browser top layer, makes background content inert
 * automatically, intercepts `cancel` / `Escape` so React stays in sync, supports
 * backdrop click dismissal, and restores focus on close.
 */
export function ModalSurface({
  open,
  onClose,
  labelledBy,
  describedBy,
  label,
  initialFocusRef,
  fallbackFocusRef,
  getFallbackFocus,
  restoreFocus = true,
  variant = "dialog",
  className,
  onKeyDown,
  children,
}: ModalSurfaceProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pointerDownOnBackdropRef = useRef(false);

  // Run showModal()/close() BEFORE useFocusRestore's layout effects so:
  // 1) on open, dialog.showModal() runs before initialFocusRef is focused;
  // 2) on close or unmount, dialog.close() removes modal inertness before focus is restored.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      const releaseModal = registerOpenModal();
      if (!dialog.open) {
        dialog.showModal();
      }
      return () => {
        if (dialog.open) {
          dialog.close();
        }
        releaseModal();
      };
    }

    if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useFocusRestore(open, {
    initialFocusRef,
    fallbackFocusRef,
    getFallbackFocus,
    restoreOnClose: restoreFocus,
  });

  if (!open) return null;

  function handlePointerDown(e: ReactPointerEvent<HTMLDialogElement>) {
    pointerDownOnBackdropRef.current = e.target === dialogRef.current;
  }

  function handleClick(e: React.MouseEvent<HTMLDialogElement>) {
    const clickedBackdrop = e.target === dialogRef.current && pointerDownOnBackdropRef.current;
    pointerDownOnBackdropRef.current = false;
    if (clickedBackdrop) onClose();
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLDialogElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab" && dialogRef.current) {
      const tabbables = getTabbableElements(dialogRef.current);
      if (tabbables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = tabbables[0];
      const last = tabbables[tabbables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !dialogRef.current.contains(active)) {
          e.preventDefault();
          last.focus();
          return;
        }
      } else if (!active || active === last || !dialogRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
        return;
      }
    }
    onKeyDown?.(e);
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        // Reset UA <dialog> defaults cleanly without discrete ::backdrop transitions (WebKitGTK safe).
        "m-0 border-0 bg-transparent p-0 text-text outline-none",
        variant === "sheet"
          ? "fixed inset-x-0 bottom-0 top-auto mt-auto max-h-[85vh] w-full max-w-none overflow-visible backdrop:bg-black/55"
          : "m-auto max-h-[calc(100dvh-3rem)] w-[calc(100%-3rem)] max-w-lg overflow-visible backdrop:bg-black/60 backdrop:backdrop-blur-sm",
      )}
    >
      <div
        className={cn(
          "toki-step-in",
          variant === "sheet"
            ? "max-h-[85vh] w-full overflow-y-auto rounded-t-xl border-t border-border bg-surface pb-[calc(env(safe-area-inset-bottom)+0.5rem)] pt-2"
            : "w-full rounded-lg border border-border bg-surface p-5 shadow-2xl",
          className,
        )}
      >
        {children}
      </div>
    </dialog>
  );
}
