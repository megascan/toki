import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Staggered entrance slot — sections settle in top to bottom on first paint. */
export function Rise({
  i,
  cap,
  className,
  children,
}: {
  i: number;
  cap?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("toki-rise", className)}
      style={
        { "--i": cap !== undefined ? Math.min(i, cap) : i } as CSSProperties
      }
    >
      {children}
    </div>
  );
}
