/**
 * Watching preferences form (formats · audio · title language). Controlled —
 * onboarding keeps a draft, Settings saves on change.
 */
import {
  Check,
  Clapperboard,
  Disc3,
  type LucideIcon,
  Timer,
  Tv,
} from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import type {
  AudioPref,
  FormatPref,
  TitleLanguage,
  WatchPrefs,
} from "@/lib/prefs";
import { cn } from "@/lib/utils";

const FORMATS: {
  key: FormatPref;
  label: string;
  hint: string;
  icon: LucideIcon;
}[] = [
  { key: "TV", label: "Series", hint: "TV seasons", icon: Tv },
  { key: "MOVIE", label: "Movies", hint: "Feature films", icon: Clapperboard },
  {
    key: "OVA",
    label: "OVAs & specials",
    hint: "OVA, ONA, specials",
    icon: Disc3,
  },
  { key: "SHORT", label: "Shorts", hint: "Under ~15 min", icon: Timer },
];

const AUDIO: { key: AudioPref; label: string; hint: string }[] = [
  { key: "sub", label: "Sub", hint: "Japanese audio, subtitles" },
  { key: "dub", label: "Dub", hint: "English audio when there is one" },
];

/** Frieren as the live example — every option shows what titles will look like. */
const TITLES: { key: TitleLanguage; label: string; example: string }[] = [
  {
    key: "english",
    label: "English",
    example: "Frieren: Beyond Journey's End",
  },
  { key: "romaji", label: "Romaji", example: "Sousou no Frieren" },
  { key: "native", label: "Japanese", example: "葬送のフリーレン" },
  {
    key: "anilist",
    label: "Match my AniList",
    example: "Uses your AniList title setting",
  },
];

const option =
  "relative flex items-start gap-3 rounded-lg border bg-surface p-3 text-left transition-colors duration-150 hover:bg-surface-hover focus-visible:outline-2";
const on = "border-accent/60 bg-accent/5 hover:bg-accent/10";
const off = "border-border-control";

function Tick({ shown }: { shown: boolean }) {
  return (
    <span
      className={cn(
        "ml-auto flex size-4 shrink-0 items-center justify-center rounded-full transition-colors",
        shown ? "bg-accent text-accent-fg" : "border border-border-control",
      )}
      aria-hidden
    >
      {shown ? <Check className="size-3" strokeWidth={3} /> : null}
    </span>
  );
}

export function WatchPrefsFields({
  value,
  onChange,
}: {
  value: WatchPrefs;
  onChange: (next: WatchPrefs) => void;
}) {
  const { isLocal } = useAuth();
  function toggleFormat(key: FormatPref) {
    const has = value.formats.includes(key);
    // Keep at least one format — "recommend nothing" isn't a preference.
    if (has && value.formats.length === 1) return;
    onChange({
      ...value,
      formats: has
        ? value.formats.filter((f) => f !== key)
        : [...value.formats, key],
    });
  }

  return (
    <div className="space-y-6">
      <fieldset className="space-y-2">
        <legend className="toki-label mb-2">What you watch</legend>
        <div className="grid grid-cols-2 gap-2">
          {FORMATS.map(({ key, label, hint, icon: Icon }) => {
            const selected = value.formats.includes(key);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selected}
                onClick={() => toggleFormat(key)}
                className={cn(option, selected ? on : off)}
              >
                <Icon
                  className={cn(
                    "mt-0.5 size-4 shrink-0",
                    selected ? "text-accent" : "text-text-muted",
                  )}
                  aria-hidden
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-text">
                    {label}
                  </span>
                  <span className="block text-xs text-text-muted">{hint}</span>
                </span>
                <Tick shown={selected} />
              </button>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="toki-label mb-2">Audio</legend>
        <div className="grid grid-cols-2 gap-2">
          {AUDIO.map(({ key, label, hint }) => {
            const selected = value.audio === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selected}
                onClick={() => onChange({ ...value, audio: key })}
                className={cn(option, selected ? on : off)}
              >
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-text">
                    {label}
                  </span>
                  <span className="block text-xs text-text-muted">{hint}</span>
                </span>
                <Tick shown={selected} />
              </button>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="toki-label mb-2">Show titles in</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {TITLES.map((t) => {
            // Without an AniList account, "your AniList setting" is AniList's default: romaji.
            const { key, label, example } =
              isLocal && t.key === "anilist"
                ? {
                    ...t,
                    label: "AniList default",
                    example: "Romaji, as AniList lists it",
                  }
                : t;
            const selected = value.titleLanguage === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selected}
                onClick={() => onChange({ ...value, titleLanguage: key })}
                className={cn(option, selected ? on : off)}
              >
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-text">
                    {label}
                  </span>
                  <span
                    className={cn(
                      "block truncate text-xs",
                      key === "anilist"
                        ? "text-text-muted"
                        : "text-text-secondary",
                    )}
                    lang={key === "native" ? "ja" : undefined}
                  >
                    {example}
                  </span>
                </span>
                <Tick shown={selected} />
              </button>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
