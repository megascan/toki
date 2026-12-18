import { describe, expect, it } from "vitest";
import { pickSegments, type SkipTime } from "./aniskip";

describe("pickSegments", () => {
  it("returns empty for non-positive or non-finite durations", () => {
    const times: SkipTime[] = [{ type: "op", start: 10, end: 100, episodeLength: 1440 }];
    expect(pickSegments(times, 0)).toEqual([]);
    expect(pickSegments(times, -120)).toEqual([]);
    expect(pickSegments(times, Number.NaN)).toEqual([]);
    expect(pickSegments(times, Number.POSITIVE_INFINITY)).toEqual([]);
  });

  it("filters out submissions whose episodeLength drifts past MAX_LENGTH_DRIFT (20s)", () => {
    const times: SkipTime[] = [
      { type: "op", start: 30, end: 120, episodeLength: 1460 }, // drift = 20 -> kept
      { type: "ed", start: 1320, end: 1410, episodeLength: 1461 }, // drift = 21 -> dropped
      { type: "recap", start: 0, end: 25, episodeLength: 1419 }, // drift = 21 -> dropped
    ];

    expect(pickSegments(times, 1440)).toEqual([
      { id: "intro:30", kind: "intro", start: 30, end: 120 },
    ]);
  });

  it("treats unknown episodeLength (0) as max drift (20s) and prefers closer known lengths", () => {
    const times: SkipTime[] = [
      { type: "op", start: 10, end: 100, episodeLength: 0 }, // drift = 20
      { type: "op", start: 20, end: 110, episodeLength: 1445 }, // drift = 5 -> wins
      { type: "ed", start: 1320, end: 1410, episodeLength: 0 }, // drift = 20 -> kept
    ];

    expect(pickSegments(times, 1440)).toEqual([
      { id: "intro:20", kind: "intro", start: 20, end: 110 },
      { id: "credits:1320", kind: "credits", start: 1320, end: 1410 },
    ]);
  });

  it("prefers plain op/ed over mixed-op/mixed-ed on drift ties regardless of input order", () => {
    const mixedFirst: SkipTime[] = [
      { type: "mixed-op", start: 15, end: 105, episodeLength: 1440 },
      { type: "op", start: 12, end: 102, episodeLength: 1440 },
      { type: "mixed-ed", start: 1300, end: 1390, episodeLength: 1442 },
      { type: "ed", start: 1310, end: 1400, episodeLength: 1438 },
    ];
    expect(pickSegments(mixedFirst, 1440)).toEqual([
      { id: "intro:12", kind: "intro", start: 12, end: 102 },
      { id: "credits:1310", kind: "credits", start: 1310, end: 1400 },
    ]);

    const plainFirst: SkipTime[] = [
      { type: "op", start: 12, end: 102, episodeLength: 1440 },
      { type: "mixed-op", start: 15, end: 105, episodeLength: 1440 },
    ];
    expect(pickSegments(plainFirst, 1440)).toEqual([
      { id: "intro:12", kind: "intro", start: 12, end: 102 },
    ]);

    // Closer drift on mixed-* still beats a worse-drifting plain submission
    const mixedCloser: SkipTime[] = [
      { type: "op", start: 12, end: 102, episodeLength: 1450 }, // drift = 10
      { type: "mixed-op", start: 15, end: 105, episodeLength: 1441 }, // drift = 1
    ];
    expect(pickSegments(mixedCloser, 1440)).toEqual([
      { id: "intro:15", kind: "intro", start: 15, end: 105 },
    ]);
  });

  it("clamps segment boundaries to [0, duration] and drops segments of 1 second or less", () => {
    const times: SkipTime[] = [
      { type: "op", start: -5, end: 90, episodeLength: 1440 }, // clamped start -> 0
      { type: "ed", start: 1380, end: 1460, episodeLength: 1440 }, // clamped end -> 1440
      { type: "recap", start: 50, end: 51, episodeLength: 1440 }, // length = 1 -> dropped
    ];

    expect(pickSegments(times, 1440)).toEqual([
      { id: "intro:-5", kind: "intro", start: 0, end: 90 },
      { id: "credits:1380", kind: "credits", start: 1380, end: 1440 },
    ]);

    // Clamping that shrinks a segment to <= 1s also drops it
    const clampedTooShort: SkipTime[] = [
      { type: "ed", start: 1439, end: 1450, episodeLength: 1440 }, // clamped to 1439..1440 (1s)
      { type: "recap", start: 10, end: 11.1, episodeLength: 1440 }, // 1.1s -> kept
    ];
    expect(pickSegments(clampedTooShort, 1440)).toEqual([
      { id: "recap:10", kind: "recap", start: 10, end: 11.1 },
    ]);
  });

  it("sorts selected segments by start time ascending", () => {
    const times: SkipTime[] = [
      { type: "ed", start: 1320, end: 1410, episodeLength: 1440 },
      { type: "op", start: 90, end: 180, episodeLength: 1440 },
      { type: "recap", start: 5, end: 45, episodeLength: 1440 },
    ];

    expect(pickSegments(times, 1440).map((s) => s.kind)).toEqual(["recap", "intro", "credits"]);
  });
});
