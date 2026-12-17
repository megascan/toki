import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { useRovingFocus } from "./useRovingFocus";

export type TabsOrientation = "horizontal" | "vertical";

interface TabsContextValue {
  baseId: string;
  value: string;
  onValueChange: (value: string) => void;
  orientation: TabsOrientation;
  getTabId: (value: string) => string;
  panelId: string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(component: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) throw new Error(`${component} must be used inside <Tabs>`);
  return ctx;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

export interface TabsProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  orientation?: TabsOrientation;
  /** Optional prefix for generated tab and panel IDs. */
  idPrefix?: string;
  children: ReactNode;
}

/**
 * Pure context provider for an accessible WAI-ARIA Tabs widget.
 * Renders no wrapper DOM element so existing flex, sticky, and spacing layouts stay intact.
 */
export function Tabs<T extends string = string>({
  value,
  onValueChange,
  orientation = "horizontal",
  idPrefix,
  children,
}: TabsProps<T>) {
  const autoId = useId();
  const baseId = idPrefix ?? autoId;
  const handleValueChange = useCallback((next: string) => onValueChange(next as T), [onValueChange]);

  const ctx = useMemo<TabsContextValue>(
    () => ({
      baseId,
      value,
      onValueChange: handleValueChange,
      orientation,
      getTabId: (v: string) => `${baseId}-tab-${v}`,
      panelId: `${baseId}-panel`,
    }),
    [baseId, value, handleValueChange, orientation],
  );

  return <TabsContext.Provider value={ctx}>{children}</TabsContext.Provider>;
}

export interface TabsListProps extends ComponentPropsWithoutRef<"div"> {
  ref?: Ref<HTMLDivElement>;
}

export function TabsList({ onKeyDown, ref, ...props }: TabsListProps) {
  const { orientation, onValueChange } = useTabsContext("TabsList");
  const innerRef = useRef<HTMLDivElement | null>(null);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node;
      assignRef(ref, node);
    },
    [ref],
  );

  const { onKeyDown: onRovingKeyDown } = useRovingFocus(innerRef, {
    selector: '[role="tab"]',
    orientation,
    loop: true,
    homeEnd: true,
    onMove: (el) => {
      const next = el.dataset.tabValue;
      if (next != null) onValueChange(next);
    },
  });

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    onRovingKeyDown(e);
    onKeyDown?.(e);
  };

  return (
    <div
      {...props}
      ref={setRef}
      role="tablist"
      aria-orientation={orientation}
      onKeyDown={handleKeyDown}
    />
  );
}

export interface TabsTriggerProps extends Omit<ComponentPropsWithoutRef<"button">, "value"> {
  value: string;
}

export function TabsTrigger({ value, onClick, ...props }: TabsTriggerProps) {
  const ctx = useTabsContext("TabsTrigger");
  const selected = ctx.value === value;

  return (
    <button
      {...props}
      type="button"
      role="tab"
      id={ctx.getTabId(value)}
      aria-selected={selected}
      aria-controls={ctx.panelId}
      tabIndex={selected ? 0 : -1}
      data-tab-value={value}
      onClick={(e) => {
        ctx.onValueChange(value);
        onClick?.(e);
      }}
    />
  );
}

export interface TabsPanelProps extends ComponentPropsWithoutRef<"div"> {
  /** Render as a different container element (e.g. "ol" for EpisodeGrid). */
  as?: "div" | "ol" | "section";
}

export function TabsPanel({ as = "div", ...props }: TabsPanelProps) {
  const ctx = useTabsContext("TabsPanel");
  const common = {
    id: ctx.panelId,
    role: "tabpanel" as const,
    "aria-labelledby": ctx.getTabId(ctx.value),
  };

  if (as === "ol") {
    return <ol {...(props as ComponentPropsWithoutRef<"ol">)} {...common} />;
  }
  if (as === "section") {
    return <section {...(props as ComponentPropsWithoutRef<"section">)} {...common} />;
  }
  return <div {...props} {...common} />;
}
