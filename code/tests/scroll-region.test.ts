import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import {
  extractShelfLabel,
  getScrollBehavior,
  getScrollRegionAttrs,
  shelfArrowLabel,
} from "../src/lib/scroll-region.ts";

describe("getScrollRegionAttrs", () => {
  it("sets tabIndex=0 and role=region with accessible name when focusable", () => {
    assert.deepEqual(
      getScrollRegionAttrs({ focusable: true, ariaLabelledBy: "shelf-heading-1" }),
      {
        role: "region",
        tabIndex: 0,
        "aria-label": undefined,
        "aria-labelledby": "shelf-heading-1",
      },
    );

    assert.deepEqual(
      getScrollRegionAttrs({ ariaLabel: "Failed uploads" }),
      {
        role: "region",
        tabIndex: 0,
        "aria-label": "Failed uploads",
        "aria-labelledby": undefined,
      },
    );
  });

  it("omits tabIndex, role, and aria names when not focusable", () => {
    assert.deepEqual(
      getScrollRegionAttrs({ focusable: false, ariaLabelledBy: "shelf-heading-1", ariaLabel: "Cast" }),
      {
        role: undefined,
        tabIndex: undefined,
        "aria-label": undefined,
        "aria-labelledby": undefined,
      },
    );
  });
});

describe("extractShelfLabel", () => {
  it("extracts plain string titles", () => {
    assert.equal(extractShelfLabel("Characters & voice cast"), "Characters & voice cast");
  });

  it("extracts text from nested React elements and skips aria-hidden icons", () => {
    const title = createElement(
      "span",
      null,
      createElement("svg", { "aria-hidden": true }, "icon-text"),
      "Outside your usual",
    );
    assert.equal(extractShelfLabel(title), "Outside your usual");
  });

  it("collapses whitespace across nested badges", () => {
    const title = createElement(
      "span",
      null,
      createElement("svg", { "aria-hidden": "true" }, "compass"),
      "For you",
      createElement("span", null, 3, " new"),
    );
    assert.equal(extractShelfLabel(title), "For you 3 new");
  });
});

describe("shelfArrowLabel", () => {
  it("includes shelf name when present", () => {
    assert.equal(shelfArrowLabel(-1, "Characters & voice cast"), "Scroll Characters & voice cast left");
    assert.equal(shelfArrowLabel(1, "Characters & voice cast"), "Scroll Characters & voice cast right");
  });

  it("falls back to generic directional label when shelf name is empty", () => {
    assert.equal(shelfArrowLabel(-1, ""), "Scroll left");
    assert.equal(shelfArrowLabel(1), "Scroll right");
  });
});

describe("getScrollBehavior", () => {
  it("returns instant when prefers-reduced-motion is active and smooth otherwise", () => {
    assert.equal(getScrollBehavior(true), "instant");
    assert.equal(getScrollBehavior(false), "smooth");
  });
});
