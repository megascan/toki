import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ScrollRegion } from "@/components/ScrollRegion";
import { extractShelfLabel, getScrollBehavior, shelfArrowLabel } from "@/lib/scroll-region";
import { cn } from "@/lib/utils";

function shelfKeyStep(el: HTMLElement): number {
  const first = el.firstElementChild as HTMLElement | null;
  if (!first) return Math.max(200, Math.round(el.clientWidth * 0.5));
  const gap = Number.parseFloat(getComputedStyle(el).columnGap || "0") || 0;
  return Math.max(160, Math.round(first.getBoundingClientRect().width + gap));
}

/**
 * Horizontal, snap-scrolling row of cards with paging arrows in the header
 * (design.md §28). Edges fade only on the side that has more to scroll to.
 */
export function Shelf({
  title,
  count,
  subtitle,
  action,
  children,
  className,
}: {
  title: ReactNode;
  count?: number;
  subtitle?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const overflows = edges.start || edges.end;
  const shelfLabel = extractShelfLabel(title);

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft > 2;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, children]);

  function page(dir: 1 | -1) {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: getScrollBehavior() });
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!overflows || e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const el = ref.current;
    if (!el) return;
    e.preventDefault();
    const dir = e.key === "ArrowLeft" ? -1 : 1;
    el.scrollBy({ left: dir * shelfKeyStep(el), behavior: getScrollBehavior() });
  }

  const mask =
    edges.start && edges.end
      ? "linear-gradient(to right, transparent, #000 32px, #000 calc(100% - 32px), transparent)"
      : edges.end
        ? "linear-gradient(to right, #000 calc(100% - 32px), transparent)"
        : edges.start
          ? "linear-gradient(to right, transparent, #000 32px)"
          : undefined;

  return (
    <section className={cn("min-w-0 space-y-3", className)}>
      <SectionHeading
        id={headingId}
        title={title}
        count={count}
        subtitle={subtitle}
        action={
          <>
            {action}
            {overflows ? (
              <div className="ml-1 flex items-center gap-0.5">
                <ShelfArrow dir={-1} shelfLabel={shelfLabel} disabled={!edges.start} onClick={() => page(-1)} />
                <ShelfArrow dir={1} shelfLabel={shelfLabel} disabled={!edges.end} onClick={() => page(1)} />
              </div>
            ) : null}
          </>
        }
      />
      <div className="toki-shelf-frame rounded-lg">
        <ScrollRegion
          ref={ref}
          focusable={overflows}
          aria-labelledby={headingId}
          onScroll={measure}
          onKeyDown={onKeyDown}
          className="toki-shelf -my-2 flex gap-3 overflow-x-auto py-2"
          style={{ maskImage: mask, WebkitMaskImage: mask }}
        >
          {children}
        </ScrollRegion>
      </div>
    </section>
  );
}

/** Section title row shared by shelves and Home's other sections: title + count, a quiet subtitle, actions right. */
export function SectionHeading({
  title,
  count,
  subtitle,
  action,
  id,
}: {
  title: ReactNode;
  count?: number;
  subtitle?: ReactNode;
  action?: ReactNode;
  id?: string;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
      <div className="min-w-0 max-w-full">
        <h2 id={id} className="text-[17px] font-semibold tracking-tight text-text">
          {title}
          {count != null ? <span className="ml-2 text-sm font-normal tabular-nums text-text-muted">{count}</span> : null}
        </h2>
        {subtitle ? <p className="mt-0.5 truncate text-[13px] text-text-muted">{subtitle}</p> : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
    </div>
  );
}

function ShelfArrow({
  dir,
  shelfLabel,
  disabled,
  onClick,
}: {
  dir: 1 | -1;
  shelfLabel?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const Icon = dir < 0 ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={shelfArrowLabel(dir, shelfLabel)}
      className="toki-hit flex size-7 items-center justify-center rounded-md border border-border text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text disabled:pointer-events-none disabled:opacity-35"
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}
