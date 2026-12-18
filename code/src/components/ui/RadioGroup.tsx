import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useRovingFocus } from "./useRovingFocus";

interface RadioGroupContextValue {
  value: string | null;
  fallbackValue: string | null;
  disabled: boolean;
  allowClear: boolean;
  select: (rawValue: string) => void;
  activate: (rawValue: string) => void;
}

const RadioGroupContext = createContext<RadioGroupContextValue | null>(null);

function useRadioGroupContext(component: string): RadioGroupContextValue {
  const ctx = useContext(RadioGroupContext);
  if (!ctx) throw new Error(`${component} must be used inside <RadioGroup>`);
  return ctx;
}

export interface RadioGroupProps<T extends string | number = string>
  extends Omit<ComponentPropsWithoutRef<"div">, "onChange"> {
  value: T | null | undefined;
  onValueChange: (value: T) => void;
  /** When true, clicking or pressing Space on the already-checked radio clears selection via `onClear`. */
  allowClear?: boolean;
  onClear?: () => void;
  disabled?: boolean;
  children: ReactNode;
}

/**
 * Accessible WAI-ARIA RadioGroup with roving tabIndex, wraparound arrow-key selection,
 * first-item fallback when unset, and optional toggle-to-clear mode.
 */
export function RadioGroup<T extends string | number = string>({
  value,
  onValueChange,
  allowClear = false,
  onClear,
  disabled = false,
  onKeyDown,
  children,
  ...props
}: RadioGroupProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const valueMapRef = useRef<Map<string, T>>(new Map());
  const [fallbackValue, setFallbackValue] = useState<string | null>(null);

  const serializedValue = value == null ? null : String(value);

  const select = useCallback(
    (rawValue: string) => {
      if (disabled) return;
      const typed = valueMapRef.current.get(rawValue);
      if (typed !== undefined) onValueChange(typed);
    },
    [disabled, onValueChange],
  );

  const activate = useCallback(
    (rawValue: string) => {
      if (disabled) return;
      if (serializedValue === rawValue) {
        if (allowClear) onClear?.();
        return;
      }
      select(rawValue);
    },
    [disabled, serializedValue, allowClear, onClear, select],
  );

  // Ensure the first enabled radio is tabbable when no radio is currently checked.
  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const enabled = Array.from(root.querySelectorAll<HTMLElement>('[role="radio"]')).filter(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true",
    );
    const hasChecked = enabled.some((el) => el.getAttribute("aria-checked") === "true");
    if (hasChecked || enabled.length === 0) {
      setFallbackValue((prev) => (prev === null ? prev : null));
    } else {
      const firstVal = enabled[0].dataset.radioValue ?? null;
      setFallbackValue((prev) => (prev === firstVal ? prev : firstVal));
    }
  }, [serializedValue, disabled, children]);

  const { onKeyDown: onRovingKeyDown } = useRovingFocus(containerRef, {
    selector: '[role="radio"]',
    orientation: "both",
    loop: true,
    homeEnd: false,
    onMove: (el) => {
      const next = el.dataset.radioValue;
      if (next != null) select(next);
    },
  });

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!disabled) onRovingKeyDown(e);
    onKeyDown?.(e);
  };

  const ctx = useMemo<RadioGroupContextValue>(
    () => ({
      value: serializedValue,
      fallbackValue,
      disabled,
      allowClear,
      select,
      activate,
    }),
    [serializedValue, fallbackValue, disabled, allowClear, select, activate],
  );

  return (
    <RadioGroupValueMapContext.Provider value={valueMapRef.current as Map<string, string | number>}>
      <RadioGroupContext.Provider value={ctx}>
        <div {...props} ref={containerRef} role="radiogroup" onKeyDown={handleKeyDown}>
          {children}
        </div>
      </RadioGroupContext.Provider>
    </RadioGroupValueMapContext.Provider>
  );
}

const RadioGroupValueMapContext = createContext<Map<string, string | number> | null>(null);

export interface RadioGroupItemProps<T extends string | number = string>
  extends Omit<ComponentPropsWithoutRef<"button">, "value"> {
  value: T;
}

export function RadioGroupItem<T extends string | number = string>({
  value,
  disabled: itemDisabled,
  onClick,
  onKeyDown,
  ...props
}: RadioGroupItemProps<T>) {
  const ctx = useRadioGroupContext("RadioGroupItem");
  const valueMap = useContext(RadioGroupValueMapContext);
  const rawValue = String(value);

  if (valueMap) {
    valueMap.set(rawValue, value);
  }

  const disabled = ctx.disabled || Boolean(itemDisabled);
  const checked = ctx.value === rawValue;
  const tabIndex = disabled ? -1 : checked || ctx.fallbackValue === rawValue ? 0 : -1;

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === " ") {
      e.preventDefault();
      if (!disabled) ctx.activate(rawValue);
    }
    onKeyDown?.(e);
  };

  return (
    <button
      {...props}
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      tabIndex={tabIndex}
      data-radio-value={rawValue}
      onClick={(e) => {
        if (!disabled) ctx.activate(rawValue);
        onClick?.(e);
      }}
      onKeyDown={handleKeyDown}
    />
  );
}
