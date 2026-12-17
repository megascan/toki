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

enum StoreError {
    NoEntry,
    Backend(String),
}

trait SecretStore {
    fn get_password(&self, key: &str) -> Result<String, StoreError>;
    fn set_password(&self, key: &str, value: &str) -> Result<(), StoreError>;
    fn delete_credential(&self, key: &str) -> Result<(), StoreError>;
}

struct KeyringStore;

impl SecretStore for KeyringStore {
    fn get_password(&self, key: &str) -> Result<String, StoreError> {
        let entry = Entry::new(SERVICE, key).map_err(|e| StoreError::Backend(e.to_string()))?;
        entry.get_password().map_err(|e| match e {
            keyring::Error::NoEntry => StoreError::NoEntry,
            other => StoreError::Backend(other.to_string()),
        })
    }

    fn set_password(&self, key: &str, value: &str) -> Result<(), StoreError> {
        let entry = Entry::new(SERVICE, key).map_err(|e| StoreError::Backend(e.to_string()))?;
        entry.set_password(value).map_err(|e| StoreError::Backend(e.to_string()))
    }

    fn delete_credential(&self, key: &str) -> Result<(), StoreError> {
        let entry = Entry::new(SERVICE, key).map_err(|e| StoreError::Backend(e.to_string()))?;
        entry.delete_credential().map_err(|e| match e {
            keyring::Error::NoEntry => StoreError::NoEntry,
            other => StoreError::Backend(other.to_string()),
        })
    }
}

fn check_key(key: &str) -> Result<(), String> {
    if !allowed(key) {
        return Err(format!("secret key not allowed: {key}"));
    }
    Ok(())
}

fn secret_get_with(store: &dyn SecretStore, key: &str) -> Result<Option<String>, String> {
    check_key(key)?;
    match store.get_password(key) {
        Ok(v) => Ok(Some(v)),
        Err(StoreError::NoEntry) => Ok(None),
        Err(StoreError::Backend(e)) => Err(format!("credential store: {e}")),
    }
}

fn secret_set_with(store: &dyn SecretStore, key: &str, value: &str) -> Result<(), String> {
    check_key(key)?;
    store
        .set_password(key, value)
        .map_err(|e| match e {
            StoreError::NoEntry => "credential store: no entry".to_string(),
            StoreError::Backend(msg) => format!("credential store: {msg}"),
        })
}

fn secret_delete_with(store: &dyn SecretStore, key: &str) -> Result<(), String> {
    check_key(key)?;
    match store.delete_credential(key) {
        Ok(()) | Err(StoreError::NoEntry) => Ok(()),
        Err(StoreError::Backend(e)) => Err(format!("credential store: {e}")),
    }
}

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable.
#[tauri::command(async)]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    secret_get_with(&KeyringStore, &key)
}

#[tauri::command(async)]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    secret_set_with(&KeyringStore, &key, &value)
}

#[tauri::command(async)]
pub fn secret_delete(key: String) -> Result<(), String> {
    secret_delete_with(&KeyringStore, &key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct MemStore {
        entries: Mutex<HashMap<String, String>>,
        fail_with: Option<String>,
    }

    impl MemStore {
        fn new() -> Self {
            Self { entries: Mutex::new(HashMap::new()), fail_with: None }
        }

        fn failing(msg: &str) -> Self {
            Self { entries: Mutex::new(HashMap::new()), fail_with: Some(msg.to_string()) }
        }
    }

    impl SecretStore for MemStore {
        fn get_password(&self, key: &str) -> Result<String, StoreError> {
            if let Some(msg) = &self.fail_with {
                return Err(StoreError::Backend(msg.clone()));
            }
            self.entries
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .ok_or(StoreError::NoEntry)
        }

        fn set_password(&self, key: &str, value: &str) -> Result<(), StoreError> {
            if let Some(msg) = &self.fail_with {
                return Err(StoreError::Backend(msg.clone()));
            }
            self.entries.lock().unwrap().insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete_credential(&self, key: &str) -> Result<(), StoreError> {
            if let Some(msg) = &self.fail_with {
                return Err(StoreError::Backend(msg.clone()));
            }
            self.entries
                .lock()
                .unwrap()
                .remove(key)
                .map(|_| ())
                .ok_or(StoreError::NoEntry)
        }
    }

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

    #[test]
    fn in_memory_store_handles_no_entry_and_round_trip() {
        let store = MemStore::new();
        let key = "anilist_access_token:42";
        assert_eq!(secret_get_with(&store, key).unwrap(), None);
        assert!(secret_delete_with(&store, key).is_ok());

        secret_set_with(&store, key, "tok_abc").unwrap();
        assert_eq!(secret_get_with(&store, key).unwrap().as_deref(), Some("tok_abc"));

        secret_delete_with(&store, key).unwrap();
        assert_eq!(secret_get_with(&store, key).unwrap(), None);
    }

    #[test]
    fn in_memory_store_surfaces_backend_errors() {
        let store = MemStore::failing("daemon locked");
        let key = "discord_webhook_url:7";

        let get_err = secret_get_with(&store, key).unwrap_err();
        assert!(get_err.contains("credential store: daemon locked"), "{get_err}");

        let set_err = secret_set_with(&store, key, "https://discord.com/api/webhooks/1/a").unwrap_err();
        assert!(set_err.contains("credential store: daemon locked"), "{set_err}");

        let del_err = secret_delete_with(&store, key).unwrap_err();
        assert!(del_err.contains("credential store: daemon locked"), "{del_err}");

        // Allowlist check still runs before touching the store.
        let unlisted = secret_get_with(&store, "ssh_key").unwrap_err();
        assert!(unlisted.contains("not allowed"), "{unlisted}");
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
