import { describe, expect, it } from "vitest";
import { inTauri, keyringDelete, keyringGet, keyringSet } from "@/lib/secrets";
import { disableTauri, enableTauri, invokeMock } from "@/test/harness";

describe("secrets", () => {
  it("detects Tauri runtime via window.__TAURI_INTERNALS__", () => {
    expect(inTauri()).toBe(false);
    enableTauri();
    expect(inTauri()).toBe(true);
    disableTauri();
    expect(inTauri()).toBe(false);
  });

  it("delegates keyringGet, keyringSet, and keyringDelete to Tauri invoke commands", async () => {
    invokeMock.mockResolvedValueOnce("stored-secret");
    await expect(keyringGet("anilist_access_token:42")).resolves.toBe("stored-secret");
    expect(invokeMock).toHaveBeenCalledWith("secret_get", { key: "anilist_access_token:42" });

    invokeMock.mockResolvedValueOnce(undefined);
    await keyringSet("anilist_access_token:42", "new-secret");
    expect(invokeMock).toHaveBeenCalledWith("secret_set", {
      key: "anilist_access_token:42",
      value: "new-secret",
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await keyringDelete("discord_webhook_url");
    expect(invokeMock).toHaveBeenCalledWith("secret_delete", { key: "discord_webhook_url" });
  });
});
