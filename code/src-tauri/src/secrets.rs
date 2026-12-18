//! OS credential store (Secret Service / Keychain / Credential Manager) for
//! secrets that must not sit in plaintext plugin-store JSON: the AniList
//! access token ((almost) full-account scope) and the Discord webhook URL
//! (anyone holding it can post to the channel).
//!
//! Keys are allowlisted so the WebView can't use this as a general keychain
//! reader. Each may be scoped to a profile (AniList user id): `key:12345`. Callers fall back to plugin-store when no credential store is
//! available (e.g. a Linux session without a Secret Service daemon).

use keyring::Entry;
use std::sync::Arc;

const SERVICE: &str = "com.toki.app";
const ALLOWED_KEYS: &[&str] = &["anilist_access_token", "discord_webhook_url"];

pub trait SecretStore: Send + Sync {
    fn get(&self, service: &str, key: &str) -> Result<Option<String>, String>;
    fn set(&self, service: &str, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, service: &str, key: &str) -> Result<(), String>;
}

pub struct KeyringStore;

impl KeyringStore {
    fn entry(service: &str, key: &str) -> Result<Entry, String> {
        Entry::new(service, key).map_err(|e| format!("credential store: {e}"))
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, service: &str, key: &str) -> Result<Option<String>, String> {
        match Self::entry(service, key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("credential store: {e}")),
        }
    }

    fn set(&self, service: &str, key: &str, value: &str) -> Result<(), String> {
        Self::entry(service, key)?
            .set_password(value)
            .map_err(|e| format!("credential store: {e}"))
    }

    fn delete(&self, service: &str, key: &str) -> Result<(), String> {
        match Self::entry(service, key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("credential store: {e}")),
        }
    }
}

pub struct SecretsService {
    store: Arc<dyn SecretStore>,
}

impl Default for SecretsService {
    fn default() -> Self {
        Self::new(Arc::new(KeyringStore))
    }
}

impl SecretsService {
    pub fn new(store: Arc<dyn SecretStore>) -> Self {
        Self { store }
    }

    fn check_key(key: &str) -> Result<(), String> {
        if !allowed(key) {
            return Err(format!("secret key not allowed: {key}"));
        }
        Ok(())
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        Self::check_key(key)?;
        self.store.get(SERVICE, key)
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        Self::check_key(key)?;
        self.store.set(SERVICE, key, value)
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        Self::check_key(key)?;
        self.store.delete(SERVICE, key)
    }
}

#[cfg(test)]
pub struct InMemorySecretStore {
    entries: std::sync::Mutex<std::collections::HashMap<(String, String), String>>,
}

#[cfg(test)]
impl InMemorySecretStore {
    pub fn new() -> Self {
        Self {
            entries: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

#[cfg(test)]
impl SecretStore for InMemorySecretStore {
    fn get(&self, service: &str, key: &str) -> Result<Option<String>, String> {
        Ok(self
            .entries
            .lock()
            .map_err(|_| "secret store lock poisoned".to_string())?
            .get(&(service.to_string(), key.to_string()))
            .cloned())
    }

    fn set(&self, service: &str, key: &str, value: &str) -> Result<(), String> {
        self.entries
            .lock()
            .map_err(|_| "secret store lock poisoned".to_string())?
            .insert((service.to_string(), key.to_string()), value.to_string());
        Ok(())
    }

    fn delete(&self, service: &str, key: &str) -> Result<(), String> {
        self.entries
            .lock()
            .map_err(|_| "secret store lock poisoned".to_string())?
            .remove(&(service.to_string(), key.to_string()));
        Ok(())
    }
}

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

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable.
#[tauri::command(async)]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    SecretsService::default().get(&key)
}

#[tauri::command(async)]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    SecretsService::default().set(&key, &value)
}

#[tauri::command(async)]
pub fn secret_delete(key: String) -> Result<(), String> {
    SecretsService::default().delete(&key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unlisted_keys() {
        let svc = SecretsService::new(Arc::new(InMemorySecretStore::new()));
        assert!(svc.get("ssh_private_key").is_err());
        assert!(svc.set("anything", "x").is_err());
        assert!(svc.delete("anything").is_err());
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
    fn keyring_round_trip() {
        let svc = SecretsService::new(Arc::new(InMemorySecretStore::new()));
        let key = "anilist_access_token:42";
        assert_eq!(svc.get(key).expect("missing"), None);
        svc.set(key, "s3cret").expect("set");
        assert_eq!(svc.get(key).expect("get").as_deref(), Some("s3cret"));
        svc.delete(key).expect("delete");
        assert_eq!(svc.get(key).expect("after delete"), None);
        // Deleting an already-absent key is a no-op.
        svc.delete(key).expect("delete missing");
    }
}
