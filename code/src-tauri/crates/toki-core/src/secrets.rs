//! OS credential store (Secret Service / Keychain / Credential Manager) for
//! secrets that must not sit in plaintext plugin-store JSON: the AniList
//! access token ((almost) full-account scope) and the Discord webhook URL
//! (anyone holding it can post to the channel).
//!
//! Keys are allowlisted so the WebView can't use this as a general keychain
//! reader. Each may be scoped to a profile (AniList user id): `key:12345`. Callers fall back to plugin-store when no credential store is
//! available (e.g. a Linux session without a Secret Service daemon).

use crate::host::SecretStore;

pub const SERVICE: &str = "com.toki.app";
const ALLOWED_KEYS: &[&str] = &["anilist_access_token", "discord_webhook_url"];

pub fn allowed(key: &str) -> bool {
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

fn ensure_allowed(key: &str) -> Result<(), String> {
    if !allowed(key) {
        return Err(format!("secret key not allowed: {key}"));
    }
    Ok(())
}

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable.
pub fn secret_get(store: &dyn SecretStore, key: &str) -> Result<Option<String>, String> {
    ensure_allowed(key)?;
    store.get_secret(SERVICE, key)
}

pub fn secret_set(store: &dyn SecretStore, key: &str, value: &str) -> Result<(), String> {
    ensure_allowed(key)?;
    store.set_secret(SERVICE, key, value)
}

pub fn secret_delete(store: &dyn SecretStore, key: &str) -> Result<(), String> {
    ensure_allowed(key)?;
    store.delete_secret(SERVICE, key)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PanicStore;

    impl SecretStore for PanicStore {
        fn get_secret(&self, _service: &str, _key: &str) -> Result<Option<String>, String> {
            panic!("unlisted key must be rejected before calling store");
        }
        fn set_secret(&self, _service: &str, _key: &str, _value: &str) -> Result<(), String> {
            panic!("unlisted key must be rejected before calling store");
        }
        fn delete_secret(&self, _service: &str, _key: &str) -> Result<(), String> {
            panic!("unlisted key must be rejected before calling store");
        }
    }

    #[test]
    fn rejects_unlisted_keys() {
        let store = PanicStore;
        assert!(secret_get(&store, "ssh_private_key").is_err());
        assert!(secret_set(&store, "anything", "x").is_err());
        assert!(secret_delete(&store, "anything").is_err());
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
}
