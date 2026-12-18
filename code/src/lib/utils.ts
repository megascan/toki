import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import { runtimeSetTimeout } from "@/lib/runtime";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    runtimeSetTimeout(resolve, ms);
  });
}

export function statusLabel(status: string): string {
  switch (status) {
    case "CURRENT":
      return "Watching";
    case "PLANNING":
      return "Plan to Watch";
    case "COMPLETED":
      return "Completed";
    case "DROPPED":
      return "Dropped";
    case "PAUSED":
      return "Paused";
    case "REPEATING":
      return "Rewatching";
    default:
      return status;
  }
}
