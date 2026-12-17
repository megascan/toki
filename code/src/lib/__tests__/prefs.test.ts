import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, formatAllowed, getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { setActiveProfileId } from "@/lib/profiles";

describe("prefs", () => {
  it("returns defaults, persists updates, guards empty formats, and resets cache on profile switch", () => {
    setActiveProfileId(1);
    expect(getPrefs()).toEqual(DEFAULT_PREFS);

    setPrefs({ audio: "dub", formats: ["TV"] });
    expect(getPrefs()).toMatchObject({ audio: "dub", formats: ["TV"] });

    // Empty formats falls back to DEFAULT_PREFS.formats
    setPrefs({ formats: [] });
    expect(getPrefs().formats).toEqual(DEFAULT_PREFS.formats);

    // Switching active profile resets in-memory cache and reads that profile's prefs
    setActiveProfileId(2);
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
    setPrefs({ titleLanguage: "english", pauseOnBlur: true });

    setActiveProfileId(1);
    expect(getPrefs().audio).toBe("dub");
    expect(getPrefs().titleLanguage).toBe("anilist");
  });

  it("filters known AniList formats and always allows null or unknown formats like MUSIC", () => {
    const tvAndOva = { ...DEFAULT_PREFS, formats: ["TV" as const, "OVA" as const] };
    expect(formatAllowed("TV", tvAndOva)).toBe(true);
    expect(formatAllowed("OVA", tvAndOva)).toBe(true);
    expect(formatAllowed("ONA", tvAndOva)).toBe(true);
    expect(formatAllowed("SPECIAL", tvAndOva)).toBe(true);
    expect(formatAllowed("MOVIE", tvAndOva)).toBe(false);
    expect(formatAllowed("TV_SHORT", tvAndOva)).toBe(false);
    expect(formatAllowed("MUSIC", tvAndOva)).toBe(true);
    expect(formatAllowed(null, tvAndOva)).toBe(true);
    expect(formatAllowed(undefined, tvAndOva)).toBe(true);
  });

  it("usePrefs reacts to setPrefs and active profile switches", () => {
    setActiveProfileId(10);
    const { result } = renderHook(() => usePrefs());
    expect(result.current.audio).toBe("sub");

    act(() => {
      setPrefs({ audio: "dub" });
    });
    expect(result.current.audio).toBe("dub");

    act(() => {
      setActiveProfileId(20);
    });
    expect(result.current.audio).toBe("sub");
  });
});
