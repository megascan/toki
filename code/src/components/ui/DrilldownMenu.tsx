import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useRovingFocus } from "./useRovingFocus";

interface DrilldownMenuContextValue {
  open: boolean;
  view: string;
  rootView: string;
  menuId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  openMenu: (focusEdge?: "first" | "last") => void;
  closeMenu: (options?: { restoreFocus?: boolean }) => void;
  toggleMenu: () => void;
  enterSubmenu: (subView: string) => void;
  goBack: () => void;
  pendingFocusEdgeRef: RefObject<"first" | "last">;
  lastSubmenuRef: RefObject<string | null>;
}

const DrilldownMenuContext = createContext<DrilldownMenuContextValue | null>(null);

function useDrilldownMenuContext(component: string): DrilldownMenuContextValue {
  const ctx = useContext(DrilldownMenuContext);
  if (!ctx) throw new Error(`${component} must be used inside <DrilldownMenu>`);
  return ctx;
}

const MENU_ITEM_SELECTOR = '[role^="menuitem"]';

function getEnabledMenuItems(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true",
  );
}

export interface DrilldownMenuProps<V extends string = string> {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  view?: V;
  onViewChange?: (view: V) => void;
  rootView?: V;
  className?: string;
  children: ReactNode;
}

/**
 * Accessible multi-view drilldown menu primitive.
 * Manages aria-haspopup/expanded/controls, arrow-key navigation, submenu drilldown
 * and back navigation, Escape/Tab dismissal, and deterministic focus restoration.
 */
export function DrilldownMenu<V extends string = string>({
  open: controlledOpen,
  onOpenChange,
  view: controlledView,
  onViewChange,
  rootView = "main" as V,
  className,
  children,
}: DrilldownMenuProps<V>) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledView, setUncontrolledView] = useState<string>(rootView);

  const open = controlledOpen ?? uncontrolledOpen;
  const view = controlledView ?? uncontrolledView;

  const menuId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusEdgeRef = useRef<"first" | "last">("first");
  const lastSubmenuRef = useRef<string | null>(null);
  const shouldRestoreTriggerRef = useRef(false);
  const prevOpenRef = useRef(open);

  const setViewState = useCallback(
    (next: string) => {
      if (controlledView === undefined) setUncontrolledView(next);
      onViewChange?.(next as V);
    },
    [controlledView, onViewChange],
  );

  const setOpenState = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const openMenu = useCallback(
    (focusEdge: "first" | "last" = "first") => {
      pendingFocusEdgeRef.current = focusEdge;
      lastSubmenuRef.current = null;
      setViewState(rootView);
      setOpenState(true);
    },
    [rootView, setViewState, setOpenState],
  );

  const closeMenu = useCallback(
    (options?: { restoreFocus?: boolean }) => {
      shouldRestoreTriggerRef.current = options?.restoreFocus ?? true;
      lastSubmenuRef.current = null;
      setViewState(rootView);
      setOpenState(false);
    },
    [rootView, setViewState, setOpenState],
  );

  const toggleMenu = useCallback(() => {
    if (open) closeMenu({ restoreFocus: true });
    else openMenu("first");
  }, [open, closeMenu, openMenu]);

  const enterSubmenu = useCallback(
    (subView: string) => {
      lastSubmenuRef.current = subView;
      setViewState(subView);
    },
    [setViewState],
  );

  const goBack = useCallback(() => {
    setViewState(rootView);
  }, [rootView, setViewState]);

  // Restore focus to the trigger when transitioning open -> closed.
  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open) {
      const shouldRestore = shouldRestoreTriggerRef.current;
      shouldRestoreTriggerRef.current = false;
      if (shouldRestore) {
        triggerRef.current?.focus();
      }
    }
  }, [open]);

  // Outside pointer dismissal and capture-phase Escape handling (runs before player/fullscreen handlers).
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        const activeInside = menuRef.current?.contains(document.activeElement);
        closeMenu({ restoreFocus: Boolean(activeInside) });
      }
    };

    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (view === rootView) closeMenu({ restoreFocus: true });
      else goBack();
    };

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [open, view, rootView, closeMenu, goBack]);

  const ctx = useMemo<DrilldownMenuContextValue>(
    () => ({
      open,
      view,
      rootView,
      menuId,
      containerRef,
      triggerRef,
      menuRef,
      openMenu,
      closeMenu,
      toggleMenu,
      enterSubmenu,
      goBack,
      pendingFocusEdgeRef,
      lastSubmenuRef,
    }),
    [open, view, rootView, menuId, openMenu, closeMenu, toggleMenu, enterSubmenu, goBack],
  );

  return (
    <DrilldownMenuContext.Provider value={ctx}>
      <div ref={containerRef} className={className} data-drilldown-menu="">
        {children}
      </div>
    </DrilldownMenuContext.Provider>
  );
}

export type DrilldownMenuTriggerProps = ComponentPropsWithoutRef<"button">;

export function DrilldownMenuTrigger({ onClick, onKeyDown, disabled, ...props }: DrilldownMenuTriggerProps) {
  const { open, menuId, triggerRef, toggleMenu, openMenu } = useDrilldownMenuContext("DrilldownMenuTrigger");

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!disabled && !open) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openMenu("first");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        openMenu("last");
      }
    }
    onKeyDown?.(e);
  };

  return (
    <button
      {...props}
      ref={triggerRef}
      type="button"
      disabled={disabled}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      onClick={(e) => {
        if (!disabled) toggleMenu();
        onClick?.(e);
      }}
      onKeyDown={handleKeyDown}
    />
  );
}

export interface DrilldownMenuContentProps extends ComponentPropsWithoutRef<"div"> {
  /** Accessible name for the role="menu" surface (WCAG ARIA14). */
  "aria-label": string;
}

export function DrilldownMenuContent({ onKeyDown, ...props }: DrilldownMenuContentProps) {
  const {
    open,
    view,
    rootView,
    menuId,
    menuRef,
    closeMenu,
    enterSubmenu,
    goBack,
    pendingFocusEdgeRef,
    lastSubmenuRef,
  } = useDrilldownMenuContext("DrilldownMenuContent");

  // Deterministic focus management after open and view transitions.
  useLayoutEffect(() => {
    if (!open) return;
    const root = menuRef.current;
    if (!root) return;

    if (view !== rootView) {
      const checked = root.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]:not([disabled]):not([aria-disabled="true"])',
      );
      if (checked) {
        checked.focus();
        return;
      }
      getEnabledMenuItems(root)[0]?.focus();
      return;
    }

    const returningFrom = lastSubmenuRef.current;
    if (returningFrom) {
      lastSubmenuRef.current = null;
      const parentRow = root.querySelector<HTMLElement>(
        `[data-submenu-trigger="${CSS.escape(returningFrom)}"]:not([disabled]):not([aria-disabled="true"])`,
      );
      if (parentRow) {
        parentRow.focus();
        return;
      }
    }

    const items = getEnabledMenuItems(root);
    const target = pendingFocusEdgeRef.current === "last" ? items[items.length - 1] : items[0];
    pendingFocusEdgeRef.current = "first";
    target?.focus();
  }, [open, view, rootView, menuRef, lastSubmenuRef, pendingFocusEdgeRef]);

  const { onKeyDown: onRovingKeyDown } = useRovingFocus(menuRef, {
    selector: MENU_ITEM_SELECTOR,
    orientation: "vertical",
    loop: true,
    homeEnd: true,
  });

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight" && view === rootView) {
      const active = document.activeElement as HTMLElement | null;
      const targetSubmenu = active?.dataset.submenuTrigger;
      if (targetSubmenu) {
        e.preventDefault();
        enterSubmenu(targetSubmenu);
        return;
      }
    }

    if (e.key === "ArrowLeft" && view !== rootView) {
      e.preventDefault();
      goBack();
      return;
    }

    if (e.key === "Tab") {
      e.preventDefault();
      closeMenu({ restoreFocus: true });
      return;
    }

    onRovingKeyDown(e);
    onKeyDown?.(e);
  };

  if (!open) return null;

  return (
    <div
      {...props}
      ref={menuRef}
      id={menuId}
      role="menu"
      onKeyDown={handleKeyDown}
    />
  );
}

export interface DrilldownMenuSubmenuTriggerProps extends ComponentPropsWithoutRef<"button"> {
  submenu: string;
}

export function DrilldownMenuSubmenuTrigger({
  submenu,
  onClick,
  ...props
}: DrilldownMenuSubmenuTriggerProps) {
  const { enterSubmenu } = useDrilldownMenuContext("DrilldownMenuSubmenuTrigger");

  return (
    <button
      {...props}
      type="button"
      role="menuitem"
      tabIndex={-1}
      data-submenu-trigger={submenu}
      onClick={(e) => {
        enterSubmenu(submenu);
        onClick?.(e);
      }}
    />
  );
}

export type DrilldownMenuBackProps = ComponentPropsWithoutRef<"button">;

export function DrilldownMenuBack({ onClick, ...props }: DrilldownMenuBackProps) {
  const { goBack } = useDrilldownMenuContext("DrilldownMenuBack");

  return (
    <button
      {...props}
      type="button"
      role="menuitem"
      tabIndex={-1}
      onClick={(e) => {
        goBack();
        onClick?.(e);
      }}
    />
  );
}

export interface DrilldownMenuRadioItemProps extends ComponentPropsWithoutRef<"button"> {
  checked: boolean;
  /** Return to the root view after selecting. Defaults to true. */
  returnOnSelect?: boolean;
}

export function DrilldownMenuRadioItem({
  checked,
  returnOnSelect = true,
  onClick,
  ...props
}: DrilldownMenuRadioItemProps) {
  const { goBack } = useDrilldownMenuContext("DrilldownMenuRadioItem");

  return (
    <button
      {...props}
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={-1}
      onClick={(e) => {
        onClick?.(e);
        if (returnOnSelect) goBack();
      }}
    />
  );
}

export interface DrilldownMenuCheckboxItemProps extends ComponentPropsWithoutRef<"button"> {
  checked: boolean;
}

export function DrilldownMenuCheckboxItem({ checked, ...props }: DrilldownMenuCheckboxItemProps) {
  return (
    <button
      {...props}
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      tabIndex={-1}
    />
  );
}
