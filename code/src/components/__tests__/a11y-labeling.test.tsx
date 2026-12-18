import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import type { AnchorHTMLAttributes, ReactNode } from "react";

// Mock TanStack Router Link for unit tests of MediaPosterLink / ProfileTile.
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
  } & AnchorHTMLAttributes<HTMLAnchorElement>) => {
    const href = params ? Object.entries(params).reduce((u, [k, v]) => u.replace(`$${k}`, v), to) : to;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
}));

const bumpMock = vi.fn().mockResolvedValue(undefined);
const mutateAsyncMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/anilist/hooks", () => ({
  useBumpProgress: () => ({ bump: bumpMock }),
  useSaveListEntry: () => ({ mutateAsync: mutateAsyncMock, isPending: false }),
}));

import { SettingsRow, Switch } from "@/components/settings";
import { EpisodeGrid } from "@/components/show/EpisodeGrid";
import { PlaybackMenu } from "@/components/PlaybackMenu";
import { MarkWatchedButton } from "@/components/MarkWatched";
import { PlanWatchButtons } from "@/components/PlanWatchButtons";
import { ProfileTile } from "@/pages/ProfilesPage";
import { MediaPosterLink, NewBadge } from "@/components/anime";
import type { MediaListEntry } from "@/lib/anilist/types";
import type { Profile } from "@/lib/profiles";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SettingsRow and Switch (ARIA16 / ARIA1 / ARIA14)", () => {
  it("binds aria-labelledby and aria-describedby automatically inside SettingsRow without aria-label", () => {
    render(
      <SettingsRow
        htmlFor="server-mode"
        label="Let other devices open Toki"
        hint="Off. Nothing on your network can reach Toki."
      >
        <Switch id="server-mode" checked={false} onChange={() => undefined} />
      </SettingsRow>,
    );

    const sw = screen.getByRole("switch");
    expect(sw.hasAttribute("aria-label")).toBe(false);
    expect(sw.getAttribute("aria-labelledby")).toBeTruthy();
    expect(sw.getAttribute("aria-describedby")).toBeTruthy();
    expect(computeAccessibleName(sw)).toBe("Let other devices open Toki");
    expect(computeAccessibleDescription(sw)).toBe("Off. Nothing on your network can reach Toki.");
  });

  it("ignores fallback label prop when inside SettingsRow so visible label always wins", () => {
    render(
      <SettingsRow htmlFor="pause-on-blur" label="Pause when unfocused" hint="Pauses on window switch.">
        <Switch id="pause-on-blur" label="Conflicting label" checked={true} onChange={() => undefined} />
      </SettingsRow>,
    );

    const sw = screen.getByRole("switch");
    expect(sw.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(sw)).toBe("Pause when unfocused");
    expect(computeAccessibleDescription(sw)).toBe("Pauses on window switch.");
  });

  it("supports explicit labelledBy and describedBy IDs outside SettingsRow", () => {
    render(
      <div>
        <label htmlFor="import-replace">
          <span id="import-replace-label">Replace shows already on my list</span>
          <span id="import-replace-hint">Off: your current entries win.</span>
        </label>
        <Switch
          id="import-replace"
          labelledBy="import-replace-label"
          describedBy="import-replace-hint"
          checked={false}
          onChange={() => undefined}
        />
      </div>,
    );

    const sw = screen.getByRole("switch");
    expect(sw.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(sw)).toBe("Replace shows already on my list");
    expect(computeAccessibleDescription(sw)).toBe("Off: your current entries win.");
  });

  it("falls back to aria-label only when no visible label association exists", () => {
    render(<Switch checked={false} onChange={() => undefined} label="Standalone toggle" />);

    const sw = screen.getByRole("switch");
    expect(sw.getAttribute("aria-label")).toBe("Standalone toggle");
    expect(computeAccessibleName(sw)).toBe("Standalone toggle");
  });
});

describe("EpisodeGrid (DOM-first episode tiles)", () => {
  it("computes accessible names from visible Ep, number, and live states without aria-label", () => {
    const airUnix = Math.floor(Date.UTC(2026, 11, 20, 12, 0, 0) / 1000);
    const airing = new Map<number, number>([[6, airUnix]]);

    render(
      <EpisodeGrid
        episodes={[1, 2, 3, 4, 5, 6, 7]}
        watched={3}
        selected={4}
        playing={1}
        busyEpisode={2}
        maxReleased={5}
        airing={airing}
        onPlay={() => undefined}
      />,
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(7);
    for (const btn of buttons) {
      expect(btn.hasAttribute("aria-label")).toBe(false);
    }

    expect(computeAccessibleName(buttons[0])).toBe("Ep 1, Playing");
    expect(computeAccessibleName(buttons[1])).toBe("Ep 2, Finding stream…");
    expect(computeAccessibleName(buttons[2])).toBe("Ep 3, Watched");
    expect(computeAccessibleName(buttons[3])).toBe("Ep 4, Up next");
    expect(computeAccessibleName(buttons[4])).toBe("Ep 5");
    expect(computeAccessibleName(buttons[5])).toMatch(/^Ep 6, /);
    expect(computeAccessibleName(buttons[6])).toBe("Ep 7, Not out yet");
  });
});

describe("PlaybackMenu", () => {
  const baseProps = {
    quality: "best",
    onQuality: () => undefined,
    dub: false,
    onDub: () => undefined,
    autoSkip: true,
    onAutoSkip: () => undefined,
  };

  it("exposes visible summary text first on pill variant without overriding aria-label", () => {
    render(<PlaybackMenu {...baseProps} variant="pill" />);
    const trigger = screen.getByRole("button");
    expect(trigger.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(trigger)).toBe("Best · Sub · Auto-skip, Playback settings");
  });

  it("keeps aria-label on icon-only variant", () => {
    render(<PlaybackMenu {...baseProps} variant="icon" />);
    const trigger = screen.getByRole("button");
    expect(trigger.getAttribute("aria-label")).toBe("Playback settings");
    expect(computeAccessibleName(trigger)).toBe("Playback settings");
  });
});

describe("MarkWatchedButton", () => {
  const entry = {
    id: 1,
    mediaId: 16498,
    status: "CURRENT",
    score: 0,
    progress: 3,
    repeat: 0,
    updatedAt: 0,
    media: {
      id: 16498,
      title: { romaji: "Shingeki no Kyojin", english: "Attack on Titan", native: null },
      coverImage: { large: null, medium: null, color: null },
      bannerImage: null,
      episodes: 25,
      status: "FINISHED",
      format: "TV",
      seasonYear: 2013,
      averageScore: 85,
      nextAiringEpisode: null,
    },
  } as unknown as MediaListEntry;

  it("starts with Ep N when idle and switches to Watched during confirmation flash", async () => {
    render(<MarkWatchedButton entry={entry} />);
    const btn = screen.getByRole("button");
    expect(btn.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(btn)).toBe("Ep 4, mark watched for Attack on Titan");

    fireEvent.click(btn);
    await waitFor(() => {
      expect(computeAccessibleName(btn)).toBe("Watched, episode 4 of Attack on Titan");
    });
  });
});

describe("PlanWatchButtons", () => {
  it("leads accessible names with visible Plan and Watch text", () => {
    render(<PlanWatchButtons title="Frieren" onAdd={() => undefined} />);
    const [planBtn, watchBtn] = screen.getAllByRole("button");
    expect(planBtn.hasAttribute("aria-label")).toBe(false);
    expect(watchBtn.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(planBtn)).toBe("Plan, add Frieren to Plan to Watch");
    expect(computeAccessibleName(watchBtn)).toBe("Watch, start watching Frieren");
  });
});

describe("ProfileTile", () => {
  const baseProfile: Profile = {
    id: -1,
    kind: "local",
    name: "Guest",
    avatar: null,
    addedAt: 0,
    pin: { salt: "s", hash: "h" },
    signedOut: false,
  };

  it("hides fallback initial and Lock icon while exposing name, PIN locked, and Local", () => {
    render(<ProfileTile profile={baseProfile} active={false} managing={false} disabled={false} onClick={() => undefined} />);
    const btn = screen.getByRole("button");
    expect(btn.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(btn)).toBe("Guest, PIN locked, Local");
  });

  it("exposes Sign in again for signed-out AniList profiles", () => {
    const signedOutProfile: Profile = { id: 42, name: "Alice", avatar: null, addedAt: 0, signedOut: true };
    render(<ProfileTile profile={signedOutProfile} active={false} managing={false} disabled={false} onClick={() => undefined} />);
    const btn = screen.getByRole("button");
    expect(computeAccessibleName(btn)).toBe("Alice, Sign in again");
  });

  it("exposes Active badge and aria-current for the active profile", () => {
    const activeProfile: Profile = { id: 42, name: "Alice", avatar: null, addedAt: 0 };
    render(<ProfileTile profile={activeProfile} active={true} managing={false} disabled={false} onClick={() => undefined} />);
    const btn = screen.getByRole("button");
    expect(btn.hasAttribute("aria-label")).toBe(false);
    expect(btn.getAttribute("aria-current")).toBe("true");
    expect(computeAccessibleName(btn)).toBe("Alice, Active");
  });

  it("exposes remove profile context in managing mode", () => {
    const normalProfile: Profile = { id: 42, name: "Alice", avatar: null, addedAt: 0 };
    render(<ProfileTile profile={normalProfile} active={false} managing={true} disabled={false} onClick={() => undefined} />);
    const btn = screen.getByRole("button");
    expect(computeAccessibleName(btn)).toBe("Alice, remove profile");
  });
});

describe("MediaPosterLink", () => {
  it("omits aria-label and exposes sr-only title plus child badges without decorative star glyph", () => {
    render(
      <MediaPosterLink mediaId={16498} title="Attack on Titan">
        <NewBadge count={2} />{" "}
        <span>
          <span aria-hidden="true">★</span> 8.5
        </span>
      </MediaPosterLink>,
    );
    const link = screen.getByRole("link");
    expect(link.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(link)).toBe("Attack on Titan 2 new 8.5");
  });

  it("omits sr-only title when hasVisibleTitle is true", () => {
    render(
      <MediaPosterLink mediaId={16498} title="Attack on Titan" hasVisibleTitle>
        <NewBadge count={1} />
        <div>
          Attack on Titan<span className="sr-only">, continue from episode 5</span>
        </div>
      </MediaPosterLink>,
    );
    const link = screen.getByRole("link");
    expect(link.hasAttribute("aria-label")).toBe(false);
    expect(computeAccessibleName(link)).toBe("1 new Attack on Titan, continue from episode 5");
  });
});
