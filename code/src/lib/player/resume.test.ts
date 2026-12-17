import { afterEach, describe, expect, it, vi } from "vitest";
import { END_MARGIN_SECS, MIN_RESUME_SECS, formatClock, resumePointFor } from "./resume";

describe("resumePointFor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null below MIN_RESUME_SECS and accepts the exact threshold", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    expect(resumePointFor(1, MIN_RESUME_SECS - 0.1, 1440)).toBeNull();
    expect(resumePointFor(1, 0, 1440)).toBeNull();
    expect(resumePointFor(1, MIN_RESUME_SECS, 1440)).toEqual({
      episode: 1,
      at: MIN_RESUME_SECS,
      duration: 1440,
      updatedAt: 1_700_000_000_000,
    });
  });

  it("enforces END_MARGIN_SECS when duration is known", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const duration = 1440;
    const boundary = duration - END_MARGIN_SECS;

    expect(resumePointFor(4, boundary, duration)).toEqual({
      episode: 4,
      at: boundary,
      duration,
      updatedAt: 1_700_000_000_000,
    });
    expect(resumePointFor(4, boundary + 0.1, duration)).toBeNull();
    expect(resumePointFor(4, duration, duration)).toBeNull();
  });

  it("skips end-margin check when duration is 0 (unknown) and floors fractional seconds", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    expect(resumePointFor(2, 500.9, 0)).toEqual({
      episode: 2,
      at: 500,
      duration: 0,
      updatedAt: 1_700_000_000_000,
    });
    expect(resumePointFor(2, 123.7, 1440.8)).toEqual({
      episode: 2,
      at: 123,
      duration: 1440,
      updatedAt: 1_700_000_000_000,
    });
  });
});

describe("formatClock", () => {
  it("formats zero and negative values as 0:00", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(-42)).toBe("0:00");
  });

  it("formats seconds and minutes with zero-padded seconds", () => {
    expect(formatClock(5)).toBe("0:05");
    expect(formatClock(59.9)).toBe("0:59");
    expect(formatClock(60)).toBe("1:00");
    expect(formatClock(605)).toBe("10:05");
    expect(formatClock(3599)).toBe("59:59");
  });

  it("formats hours with zero-padded minutes and seconds", () => {
    expect(formatClock(3600)).toBe("1:00:00");
    expect(formatClock(3665)).toBe("1:01:05");
    expect(formatClock(7322.8)).toBe("2:02:02");
  });
});
