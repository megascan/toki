import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";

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
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft > 2;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end },
    );
  }, []);

  useEffect(() => {
    void children;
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
    el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: "smooth" });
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
        title={title}
        count={count}
        subtitle={subtitle}
        action={
          <>
            {action}
            {edges.start || edges.end ? (
              <div className="ml-1 flex items-center gap-0.5 pointer-coarse:hidden">
                <ShelfArrow
                  dir={-1}
                  disabled={!edges.start}
                  onClick={() => page(-1)}
                />
                <ShelfArrow
                  dir={1}
                  disabled={!edges.end}
                  onClick={() => page(1)}
                />
              </div>
            ) : null}
          </>
        }
      />
      <div
        ref={ref}
        onScroll={measure}
        className="toki-shelf -my-2 flex gap-3 overflow-x-auto py-2"
        style={{ maskImage: mask, WebkitMaskImage: mask }}
      >
        {children}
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
        <h2
          id={id}
          className="text-[17px] font-semibold tracking-tight text-text"
        >
          {title}
          {count != null ? (
            <span className="ml-2 text-sm font-normal tabular-nums text-text-muted">
              {count}
            </span>
          ) : null}
        </h2>
        {subtitle ? (
          <p className="mt-0.5 truncate text-[13px] text-text-muted">
            {subtitle}
          </p>
        ) : null}
      </div>
      {action ? (
        <div className="flex shrink-0 items-center gap-1">{action}</div>
      ) : null}
    </div>
  );
}

function ShelfArrow({
  dir,
  disabled,
  onClick,
}: {
  dir: 1 | -1;
  disabled: boolean;
  onClick: () => void;
}) {
  const Icon = dir < 0 ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={dir < 0 ? "Scroll left" : "Scroll right"}
      className="flex size-7 items-center justify-center rounded-md border border-border text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text disabled:pointer-events-none disabled:opacity-35"
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}
