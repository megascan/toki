import { afterEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { mockInvoke, mockStoreLoad, resetTauriMocks } from "./tauri-mocks";

// jsdom implements Blob.prototype.arrayBuffer/text but omits Blob.prototype.stream.
if (typeof Blob !== "undefined" && typeof Blob.prototype.stream !== "function") {
  Blob.prototype.stream = function stream() {
    const blob = this;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async start(controller) {
        const buf = await blob.arrayBuffer();
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    });
  };
}

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: mockStoreLoad,
  },
}));

afterEach(() => {
  cleanup();
  if (typeof localStorage !== "undefined") {
    localStorage.clear();
  }
  if (typeof sessionStorage !== "undefined") {
    sessionStorage.clear();
  }
  resetTauriMocks();
});
