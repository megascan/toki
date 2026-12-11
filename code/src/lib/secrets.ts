/**
 * OS keyring access via the Rust `secret_*` commands (allowlisted keys only —
 * see src-tauri/src/secrets.rs). Desktop only; callers own their fallback.
 */
type SecretBase = "anilist_access_token" | "discord_webhook_url";
/** Bare key (pre-profiles) or scoped to a profile: `anilist_access_token:12345`. */
export type SecretKey = SecretBase | `${SecretBase}:${number}`;

export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function keyringGet(key: SecretKey): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("secret_get", { key });
}

export async function keyringSet(key: SecretKey, value: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("secret_set", { key, value });
}

export async function keyringDelete(key: SecretKey): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("secret_delete", { key });
}
