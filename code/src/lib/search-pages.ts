/**
 * Places in Toki the toolbar search can jump to — library tabs, settings
 * sections, profiles — matched by the words people actually type ("ptw",
 * "cache", "dub", "phone").
 */
import type { useNavigate } from "@tanstack/react-router";
import {
  Bookmark,
  CheckCircle2,
  Compass,
  Eye,
  HardDrive,
  House,
  Library,
  type LucideIcon,
  MonitorPlay,
  Pause,
  Play,
  RotateCcw,
  Settings,
  Smartphone,
  Sparkles,
  UserRound,
  Users,
  Wand2,
  XCircle,
} from "lucide-react";

type Navigate = ReturnType<typeof useNavigate>;

export type AppPage = {
  label: string;
  hint: string;
  icon: LucideIcon;
  /** Lower-case words and phrases that should find it. */
  keys: string[];
  go: (navigate: Navigate) => void;
};

const library =
  (
    status?:
      | "CURRENT"
      | "PLANNING"
      | "COMPLETED"
      | "PAUSED"
      | "DROPPED"
      | "REPEATING",
  ) =>
  (n: Navigate) =>
    void n({ to: "/library", search: status ? { status } : {} });
const settings =
  (
    tab: "account" | "watching" | "player" | "discovery" | "devices" | "about",
  ) =>
  (n: Navigate) =>
    void n({ to: "/settings", search: { tab } });

export const PAGES: AppPage[] = [
  {
    label: "Home",
    hint: "Page",
    icon: House,
    keys: ["home", "dashboard", "up next"],
    go: (n) => void n({ to: "/" }),
  },
  {
    label: "For you",
    hint: "Page",
    icon: Sparkles,
    keys: ["for you", "picks", "recommendations", "recommended", "suggestions"],
    go: (n) => void n({ to: "/for-you" }),
  },
  {
    label: "Browse",
    hint: "Page",
    icon: Compass,
    keys: ["browse", "discover", "explore", "categories", "genres"],
    go: (n) => void n({ to: "/search" }),
  },
  {
    label: "Library",
    hint: "Page",
    icon: Library,
    keys: ["library", "my list", "list", "collection"],
    go: library(),
  },
  {
    label: "Watching",
    hint: "Library",
    icon: Play,
    keys: ["watching", "currently watching", "in progress"],
    go: library("CURRENT"),
  },
  {
    label: "Plan to Watch",
    hint: "Library",
    icon: Bookmark,
    keys: ["plan to watch", "planning", "ptw", "backlog", "watch later"],
    go: library("PLANNING"),
  },
  {
    label: "Completed",
    hint: "Library",
    icon: CheckCircle2,
    keys: ["completed", "finished watching", "done", "watched"],
    go: library("COMPLETED"),
  },
  {
    label: "Paused",
    hint: "Library",
    icon: Pause,
    keys: ["paused", "on hold"],
    go: library("PAUSED"),
  },
  {
    label: "Dropped",
    hint: "Library",
    icon: XCircle,
    keys: ["dropped"],
    go: library("DROPPED"),
  },
  {
    label: "Rewatching",
    hint: "Library",
    icon: RotateCcw,
    keys: ["rewatching", "rewatch"],
    go: library("REPEATING"),
  },
  {
    label: "Settings",
    hint: "Settings",
    icon: Settings,
    keys: ["settings", "preferences", "options", "config"],
    go: settings("account"),
  },
  {
    label: "Account & profile lock",
    hint: "Settings",
    icon: UserRound,
    keys: [
      "account",
      "pin",
      "lock",
      "sign out",
      "log out",
      "logout",
      "anilist account",
    ],
    go: settings("account"),
  },
  {
    label: "Titles, formats & audio",
    hint: "Settings",
    icon: Eye,
    keys: [
      "titles",
      "title language",
      "english titles",
      "romaji",
      "dub",
      "sub",
      "audio",
      "formats",
    ],
    go: settings("watching"),
  },
  {
    label: "Player",
    hint: "Settings",
    icon: MonitorPlay,
    keys: [
      "player",
      "ani-cli",
      "ani cli",
      "mpv",
      "playback",
      "streams",
      "codecs",
    ],
    go: settings("player"),
  },
  {
    label: "For you & discovery",
    hint: "Settings",
    icon: Sparkles,
    keys: [
      "discovery",
      "for you",
      "recommendations",
      "taste",
      "taste model",
      "discord",
      "scan",
    ],
    go: settings("discovery"),
  },
  {
    label: "Phones & tablets",
    hint: "Settings",
    icon: Smartphone,
    keys: ["devices", "phone", "tablet", "remote", "pair", "server"],
    go: settings("devices"),
  },
  {
    label: "Storage & about",
    hint: "Settings",
    icon: HardDrive,
    keys: ["storage", "cache", "clear cache", "about", "version"],
    go: settings("about"),
  },
  {
    label: "Switch profile",
    hint: "Profiles",
    icon: Users,
    keys: [
      "profiles",
      "switch profile",
      "who's watching",
      "users",
      "add profile",
    ],
    go: (n) => void n({ to: "/profiles" }),
  },
  {
    label: "Run setup again",
    hint: "Setup",
    icon: Wand2,
    keys: ["setup", "onboarding", "run setup"],
    go: (n) => void n({ to: "/setup", search: { all: true, from: "/" } }),
  },
];

/** 3 = exact phrase, 2 = a phrase starts with it, 1 = a word in a phrase starts with it; 0 = no match. */
export function pageRank(page: AppPage, q: string): number {
  let best = 0;
  for (const k of [page.label.toLowerCase(), ...page.keys]) {
    if (k === q) return 3;
    if (k.startsWith(q)) best = Math.max(best, 2);
    else if (q.length >= 3 && k.split(" ").some((w) => w.startsWith(q)))
      best = Math.max(best, 1);
  }
  return best;
}
