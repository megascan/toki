/**
 * OS keyring access via the Rust `secret_*` commands (allowlisted keys only —
 * see src-tauri/src/secrets.rs). Desktop only; callers own their fallback.
 */
type SecretBase = "anilist_access_token" | "discord_webhook_url";
/** Bare key (pre-profiles) or scoped to a profile: `anilist_access_token:12345`. */
export type SecretKey = SecretBase | `${SecretBase}:${number}`;

export const KEYRING_IPC_TIMEOUT_MS = 3_000;

export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms = KEYRING_IPC_TIMEOUT_MS,
  label = "keyring",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function invokeSecret<T>(
  cmd: string,
  args: Record<string, unknown>,
  timeoutMs = KEYRING_IPC_TIMEOUT_MS,
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return withTimeout(invoke<T>(cmd, args), timeoutMs, cmd);
}

export async function keyringGet(key: SecretKey): Promise<string | null> {
  return invokeSecret<string | null>("secret_get", { key });
}

export async function keyringSet(key: SecretKey, value: string): Promise<void> {
  await invokeSecret<void>("secret_set", { key, value });
}

export async function keyringDelete(key: SecretKey): Promise<void> {
  await invokeSecret<void>("secret_delete", { key });
}
