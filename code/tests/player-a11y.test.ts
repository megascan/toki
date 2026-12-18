import test from "node:test";
import assert from "node:assert/strict";
import { computeSeekTarget, formatTime } from "../src/lib/player/seek.ts";

test("computeSeekTarget handles arrow, shift+arrow, page, home, and end keys", () => {
  const duration = 1450; // 24:10

  assert.equal(computeSeekTarget("ArrowRight", false, 100, duration), 105);
  assert.equal(computeSeekTarget("ArrowUp", false, 100, duration), 105);
  assert.equal(computeSeekTarget("ArrowLeft", false, 100, duration), 95);
  assert.equal(computeSeekTarget("ArrowDown", false, 100, duration), 95);

  assert.equal(computeSeekTarget("ArrowRight", true, 100, duration), 115);
  assert.equal(computeSeekTarget("ArrowUp", true, 100, duration), 115);
  assert.equal(computeSeekTarget("ArrowLeft", true, 100, duration), 85);
  assert.equal(computeSeekTarget("ArrowDown", true, 100, duration), 85);

  assert.equal(computeSeekTarget("PageUp", false, 100, duration), 130);
  assert.equal(computeSeekTarget("PageDown", false, 100, duration), 70);

  assert.equal(computeSeekTarget("Home", false, 252, duration), 0);
  assert.equal(computeSeekTarget("End", false, 252, duration), duration);

  // Clamping at boundaries
  assert.equal(computeSeekTarget("ArrowLeft", false, 2, duration), 0);
  assert.equal(computeSeekTarget("PageDown", false, 10, duration), 0);
  assert.equal(computeSeekTarget("ArrowRight", false, 1448, duration), duration);
  assert.equal(computeSeekTarget("PageUp", false, 1440, duration), duration);

  // Zero duration returns 0 for handled keys
  assert.equal(computeSeekTarget("ArrowRight", false, 0, 0), 0);

  // Unhandled keys return null
  assert.equal(computeSeekTarget("k", false, 100, duration), null);
  assert.equal(computeSeekTarget(" ", false, 100, duration), null);
});

test("formatTime formats seconds into m:ss and h:mm:ss", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(252), "4:12");
  assert.equal(formatTime(1450), "24:10");
  assert.equal(formatTime(3661), "1:01:01");
  assert.equal(formatTime(-5), "0:00");
  assert.equal(formatTime(Number.NaN), "0:00");
});
