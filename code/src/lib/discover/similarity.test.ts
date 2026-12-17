import { describe, expect, it } from "vitest";
import {
  SIMILARITY_WEIGHT,
  blendRank,
  dot,
  percentiles,
  tasteSimilarity,
  type TasteVector,
} from "./similarity";

function vec(...values: number[]): Float32Array {
  return new Float32Array(values);
}

describe("dot", () => {
  it("computes dot product for orthogonal, identical, and general vectors", () => {
    expect(dot(vec(1, 0, 0), vec(0, 1, 0))).toBe(0);
    expect(dot(vec(0.6, 0.8), vec(0.6, 0.8))).toBeCloseTo(1, 6);
    expect(dot(vec(1, 2, -3), vec(4, -5, 6))).toBe(-24);
    expect(dot(vec(), vec())).toBe(0);
  });
});

describe("tasteSimilarity", () => {
  it("returns zero similarity and null reason when no positive-weight taste vectors exist", () => {
    expect(tasteSimilarity(vec(1, 0), [])).toEqual({ similarity: 0, because: null });
    expect(
      tasteSimilarity(vec(1, 0), [
        { mediaId: 1, title: "Ignored", weight: 0, vec: vec(1, 0) },
        { mediaId: 2, title: "Negative", weight: -1, vec: vec(1, 0) },
      ]),
    ).toEqual({ similarity: 0, because: null });
  });

  it("averages top-k weighted dot products divided by k and returns best neighbour as because", () => {
    const taste: TasteVector[] = [
      { mediaId: 10, title: "Show A", weight: 1.0, vec: vec(1, 0) }, // s = 1.0
      { mediaId: 20, title: "Show B", weight: 0.8, vec: vec(0.5, 0.5) }, // s = 0.4
      { mediaId: 30, title: "Show C", weight: 0.5, vec: vec(0, 1) }, // s = 0.0
    ];

    const res = tasteSimilarity(vec(1, 0), taste, 2);
    expect(res.similarity).toBeCloseTo((1.0 + 0.4) / 2, 6);
    expect(res.because).toEqual({ mediaId: 10, title: "Show A" });
  });
});

describe("percentiles", () => {
  it("handles empty and single-element lists", () => {
    expect(percentiles([])).toEqual([]);
    expect(percentiles([42])).toEqual([1]);
  });

  it("maps distinct values to [0..1] and assigns ties their shared upper rank", () => {
    expect(percentiles([10, 20, 30])).toEqual([0, 0.5, 1]);
    expect(percentiles([30, 10, 20])).toEqual([1, 0, 0.5]);
    // Ties: sorted = [10, 10, 20] -> last index of 10 is 1 -> 1/2 = 0.5
    expect(percentiles([10, 20, 10])).toEqual([0.5, 1, 0.5]);
    // All equal -> everyone gets 1
    expect(percentiles([5, 5, 5])).toEqual([1, 1, 1]);
  });
});

describe("blendRank", () => {
  it("blends tag and similarity percentiles with 35% similarity weight and excludes low-tag/excluded items", () => {
    expect(SIMILARITY_WEIGHT).toBe(0.35);

    const profile = [{ tagName: "Sci-Fi", weight: 3, count: 3 }];
    const taste: TasteVector[] = [
      { mediaId: 99, title: "Steins;Gate", weight: 1, vec: vec(1, 0) },
    ];

    const candidates = [
      // Excluded id
      {
        media: { id: 1, tags: [{ name: "Sci-Fi", rank: 100, isMediaSpoiler: false }] },
        vec: vec(1, 0),
      },
      // Highest tag score (3.0) but orthogonal vector (sim = 0)
      {
        media: { id: 2, tags: [{ name: "Sci-Fi", rank: 100, isMediaSpoiler: false }] },
        vec: vec(0, 1),
      },
      // Slightly lower tag score (2.4) but perfect vector match (sim = 1/5)
      {
        media: { id: 3, tags: [{ name: "Sci-Fi", rank: 80, isMediaSpoiler: false }] },
        vec: vec(1, 0),
      },
      // Below MIN_MATCH_SCORE (0.9) even though vector matches -> dropped
      {
        media: { id: 4, tags: [{ name: "Sci-Fi", rank: 30, isMediaSpoiler: false }] },
        vec: vec(1, 0),
      },
    ];

    // Pool has ids [2, 3, 4]:
    // tag scores: [3.0, 2.4, 0] (id 4 rank 30 < minTagRank 60 -> score 0)
    // tagPct:     [1.0, 0.5, 0.0]
    // sim scores: [0, 0.2, 0.2] -> simPct: [0.0, 1.0, 1.0]
    // blend(2) = 0.65 * 1.0 + 0.35 * 0.0 = 0.65
    // blend(3) = 0.65 * 0.5 + 0.35 * 1.0 = 0.675 -> id 3 overtakes id 2!
    const ranked = blendRank(candidates, profile, taste, {
      minTagRank: 60,
      excludeIds: new Set([1]),
      limit: 5,
    });

    expect(ranked.map((r) => r.media.id)).toEqual([3, 2]);
    expect(ranked[0].blend).toBeCloseTo(0.675, 6);
    expect(ranked[1].blend).toBeCloseTo(0.65, 6);
    expect(ranked[0].because).toEqual({ mediaId: 99, title: "Steins;Gate" });
  });
});
