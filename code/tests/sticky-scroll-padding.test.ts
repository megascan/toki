import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  STICKY_SCROLL_OFFSET_PX,
  STICKY_SCROLL_VAR,
  attachStickyScrollPadding,
  computeStickyScrollPaddingPx,
} from "@/lib/sticky-scroll-padding";

type MockStyle = {
  props: Map<string, string>;
  setCalls: number;
  removeCalls: number;
  setProperty: (k: string, v: string) => void;
  removeProperty: (k: string) => void;
};

function makeContainer() {
  const style: MockStyle = {
    props: new Map(),
    setCalls: 0,
    removeCalls: 0,
    setProperty(k: string, v: string) {
      this.setCalls += 1;
      this.props.set(k, v);
    },
    removeProperty(k: string) {
      this.removeCalls += 1;
      this.props.delete(k);
    },
  };
  return { style } as unknown as HTMLElement & { style: MockStyle };
}

function makeSticky(initialHeight: number) {
  let height = initialHeight;
  return {
    setHeight(next: number) {
      height = next;
    },
    getBoundingClientRect() {
      return { height } as DOMRect;
    },
  } as unknown as HTMLElement & { setHeight: (next: number) => void };
}

describe("computeStickyScrollPaddingPx", () => {
  it("rounds fractional heights up and adds the 8px default breathing offset", () => {
    assert.equal(STICKY_SCROLL_OFFSET_PX, 8);
    assert.equal(computeStickyScrollPaddingPx(95), 103);
    assert.equal(computeStickyScrollPaddingPx(95.2), 104);
    assert.equal(computeStickyScrollPaddingPx(60, 12), 72);
  });

  it("returns 0 for zero, negative, or non-finite heights", () => {
    assert.equal(computeStickyScrollPaddingPx(0), 0);
    assert.equal(computeStickyScrollPaddingPx(-10), 0);
    assert.equal(computeStickyScrollPaddingPx(Number.NaN), 0);
    assert.equal(computeStickyScrollPaddingPx(Number.POSITIVE_INFINITY), 0);
  });
});

describe("attachStickyScrollPadding", () => {
  it("sets initial height, updates on ResizeObserver notifications, deduplicates, and cleans up", () => {
    const origRO = globalThis.ResizeObserver;
    const origRAF = globalThis.requestAnimationFrame;
    const origCancelRAF = globalThis.cancelAnimationFrame;

    const state: {
      roCallback: ResizeObserverCallback | null;
      pendingRaf: FrameRequestCallback | null;
    } = {
      roCallback: null,
      pendingRaf: null,
    };
    let observedTarget: Element | null = null;
    let disconnected = false;
    let nextRafId = 1;
    let cancelledRafId: number | null = null;

    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        state.roCallback = cb;
      }
      observe(target: Element) {
        observedTarget = target;
      }
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    }

    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      state.pendingRaf = cb;
      return nextRafId++;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelledRafId = id;
      state.pendingRaf = null;
    }) as typeof cancelAnimationFrame;

    try {
      const container = makeContainer();
      const sticky = makeSticky(95);

      const cleanup = attachStickyScrollPadding(container, sticky, "top");
      assert.equal(observedTarget, sticky);
      assert.equal(container.style.props.get(STICKY_SCROLL_VAR.top), "103px");
      assert.equal(container.style.setCalls, 1);

      // Same height via ResizeObserver should not cause a redundant DOM write.
      state.roCallback?.(
        [{ borderBoxSize: [{ blockSize: 95, inlineSize: 1280 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      state.pendingRaf?.(16);
      assert.equal(container.style.setCalls, 1);

      // Wrapping toolbar grows to 135.4px -> ceil(135.4) + 8 = 144px.
      state.roCallback?.(
        [{ borderBoxSize: [{ blockSize: 135.4, inlineSize: 390 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      state.pendingRaf?.(32);
      assert.equal(container.style.props.get(STICKY_SCROLL_VAR.top), "144px");
      assert.equal(container.style.setCalls, 2);

      // Schedule a pending rAF then clean up before it runs.
      state.roCallback?.(
        [{ borderBoxSize: [{ blockSize: 80, inlineSize: 1280 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      cleanup();
      assert.equal(disconnected, true);
      assert.ok(cancelledRafId !== null, "Expected pending rAF to be cancelled on cleanup");
      assert.equal(container.style.props.has(STICKY_SCROLL_VAR.top), false);
    } finally {
      globalThis.ResizeObserver = origRO;
      globalThis.requestAnimationFrame = origRAF;
      globalThis.cancelAnimationFrame = origCancelRAF;
    }
  });

  it("sets bottom property and cleans up gracefully when ResizeObserver is absent", () => {
    const origRO = globalThis.ResizeObserver;
    // @ts-expect-error simulating environment without ResizeObserver
    globalThis.ResizeObserver = undefined;
    try {
      const container = makeContainer();
      const sticky = makeSticky(60);
      const cleanup = attachStickyScrollPadding(container, sticky, "bottom");
      assert.equal(container.style.props.get(STICKY_SCROLL_VAR.bottom), "68px");
      cleanup();
      assert.equal(container.style.props.has(STICKY_SCROLL_VAR.bottom), false);
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});
