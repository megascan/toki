//! OS credential store (Secret Service / Keychain / Credential Manager) for
//! secrets that must not sit in plaintext plugin-store JSON: the AniList
//! access token ((almost) full-account scope) and the Discord webhook URL
//! (anyone holding it can post to the channel).
//!
//! Keys are allowlisted so the WebView can't use this as a general keychain
//! reader. Each may be scoped to a profile (AniList user id): `key:12345`. Callers fall back to plugin-store when no credential store is
//! available (e.g. a Linux session without a Secret Service daemon).

use keyring::Entry;

const SERVICE: &str = "com.toki.app";
const ALLOWED_KEYS: &[&str] = &["anilist_access_token", "discord_webhook_url"];

fn allowed(key: &str) -> bool {
    let (base, profile) = match key.split_once(':') {
        Some((base, id)) => (base, Some(id)),
        None => (key, None),
    };
    ALLOWED_KEYS.contains(&base)
        && profile.is_none_or(|id| {
            // Local (no-account) profiles have negative ids (lib/profiles.ts).
            let digits = id.strip_prefix('-').unwrap_or(id);
            !digits.is_empty() && digits.len() <= 12 && digits.bytes().all(|b| b.is_ascii_digit())
        })
}

fn entry(key: &str) -> Result<Entry, String> {
    if !allowed(key) {
        return Err(format!("secret key not allowed: {key}"));
    }
    Entry::new(SERVICE, key).map_err(|e| format!("credential store: {e}"))
}

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable.
#[tauri::command(async)]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("credential store: {e}")),
    }
}

#[tauri::command(async)]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?
        .set_password(&value)
        .map_err(|e| format!("credential store: {e}"))
}

#[tauri::command(async)]
pub fn secret_delete(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("credential store: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unlisted_keys() {
        assert!(secret_get("ssh_private_key".into()).is_err());
        assert!(secret_set("anything".into(), "x".into()).is_err());
        assert!(secret_delete("anything".into()).is_err());
    }

    #[test]
    fn profile_scoped_keys() {
        assert!(allowed("anilist_access_token"));
        assert!(allowed("anilist_access_token:12345"));
        assert!(allowed("discord_webhook_url:7"));
        assert!(allowed("discord_webhook_url:-123456"));
        assert!(!allowed("discord_webhook_url:-"));
        assert!(!allowed("discord_webhook_url:--1"));
        assert!(!allowed("anilist_access_token:"));
        assert!(!allowed("anilist_access_token:abc"));
        assert!(!allowed("anilist_access_token:1:2"));
        assert!(!allowed("anilist_access_token:1234567890123"));
        assert!(!allowed("ssh_private_key:1"));
    }

    /// Hits the real OS store: `cargo test -- --ignored keyring_round_trip`.
    #[test]
    #[ignore]
    fn keyring_round_trip() {
        let e = Entry::new("com.toki.app.test", "round_trip").unwrap();
        e.set_password("s3cret").expect("set");
        assert_eq!(e.get_password().expect("get"), "s3cret");
        e.delete_credential().expect("delete");
        assert!(matches!(e.get_password(), Err(keyring::Error::NoEntry)));
    }
}
