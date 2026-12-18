import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKDROP_WIDE_REM,
  CROSSFADE_MS,
  POSTER_REM,
  mountedSlideIndices,
  resolveHeroLayout,
} from "@/components/hot-hero-model";

describe("mountedSlideIndices", () => {
  it("returns an empty array when there are no slides", () => {
    assert.deepEqual(mountedSlideIndices(0, 0, null), []);
    assert.deepEqual(mountedSlideIndices(-1, 0, null), []);
  });

  it("mounts only index 0 without duplicate keys for single-slide lists", () => {
    assert.deepEqual(mountedSlideIndices(1, 0, null), [0]);
    assert.deepEqual(mountedSlideIndices(1, 0, 0), [0]);
  });

  it("mounts only active and next slides on initial load at rest", () => {
    assert.deepEqual(mountedSlideIndices(8, 0, null), [0, 1]);
    assert.deepEqual(mountedSlideIndices(8, 3, null), [3, 4]);
    assert.deepEqual(mountedSlideIndices(2, 0, null), [0, 1]);
    assert.deepEqual(mountedSlideIndices(2, 1, null), [0, 1]);
  });

  it("wraps around from the last slide to index 0", () => {
    assert.deepEqual(mountedSlideIndices(8, 7, null), [0, 7]);
  });

  it("keeps the outgoing slide mounted during crossfade and drops it after cleanup", () => {
    assert.equal(CROSSFADE_MS, 700);
    // Advance 0 -> 1: outgoing=0, active=1, next=2
    assert.deepEqual(mountedSlideIndices(8, 1, 0), [0, 1, 2]);
    // After 700ms cleanup: outgoing=null
    assert.deepEqual(mountedSlideIndices(8, 1, null), [1, 2]);

    // Wrap-around 7 -> 0: outgoing=7, active=0, next=1
    assert.deepEqual(mountedSlideIndices(8, 0, 7), [0, 1, 7]);
    assert.deepEqual(mountedSlideIndices(8, 0, null), [0, 1]);

    // Rapid jump 0 -> 5: outgoing=0, active=5, next=6
    assert.deepEqual(mountedSlideIndices(8, 5, 0), [0, 5, 6]);
    // Rapid jump 5 -> 2 before timer expires: outgoing=5, active=2, next=3
    assert.deepEqual(mountedSlideIndices(8, 2, 5), [2, 3, 5]);
    assert.deepEqual(mountedSlideIndices(8, 2, null), [2, 3]);
  });

  it("ignores out-of-range outgoing indices when the slide list shrinks", () => {
    assert.deepEqual(mountedSlideIndices(3, 1, 7), [1, 2]);
    assert.deepEqual(mountedSlideIndices(3, 1, -1), [1, 2]);
  });
});

describe("resolveHeroLayout", () => {
  it("defers image selection before the first layout measurement", () => {
    assert.deepEqual(resolveHeroLayout(null), { backdrop: "none", showPoster: false });
    assert.deepEqual(resolveHeroLayout(0), { backdrop: "none", showPoster: false });
    assert.deepEqual(resolveHeroLayout(-100), { backdrop: "none", showPoster: false });
  });

  it("selects portrait backdrop and hides poster below 48rem (@3xl)", () => {
    assert.equal(BACKDROP_WIDE_REM, 48);
    assert.deepEqual(resolveHeroLayout(390), { backdrop: "portrait", showPoster: false });
    assert.deepEqual(resolveHeroLayout(767.9), { backdrop: "portrait", showPoster: false });
  });

  it("switches to wide backdrop at 48rem (@3xl) while still hiding poster below 56rem (@4xl)", () => {
    assert.equal(POSTER_REM, 56);
    assert.deepEqual(resolveHeroLayout(768), { backdrop: "wide", showPoster: false });
    assert.deepEqual(resolveHeroLayout(895.9), { backdrop: "wide", showPoster: false });
  });

  it("enables both wide backdrop and poster at 56rem (@4xl) and above", () => {
    assert.deepEqual(resolveHeroLayout(896), { backdrop: "wide", showPoster: true });
    assert.deepEqual(resolveHeroLayout(1280), { backdrop: "wide", showPoster: true });
  });

  it("respects non-default root font sizes when converting px to rem", () => {
    // At 20px root font size: 48rem = 960px, 56rem = 1120px
    assert.deepEqual(resolveHeroLayout(959, 20), { backdrop: "portrait", showPoster: false });
    assert.deepEqual(resolveHeroLayout(960, 20), { backdrop: "wide", showPoster: false });
    assert.deepEqual(resolveHeroLayout(1119, 20), { backdrop: "wide", showPoster: false });
    assert.deepEqual(resolveHeroLayout(1120, 20), { backdrop: "wide", showPoster: true });
  });
});
