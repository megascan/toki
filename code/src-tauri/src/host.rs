//! Tauri runtime implementation of `toki_core::host` traits.

use keyring::Entry;
use serde_json::Value;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use toki_core::host::{AssetResolver, HostPaths, KeyValueStore, SecretStore, StaticAsset};

/// OS credential store backed by `keyring`.
#[derive(Clone, Copy, Default)]
pub struct KeyringSecretStore;

impl KeyringSecretStore {
    fn entry(service: &str, key: &str) -> Result<Entry, String> {
        Entry::new(service, key).map_err(|e| format!("credential store: {e}"))
    }
}

impl SecretStore for KeyringSecretStore {
    fn get_secret(&self, service: &str, key: &str) -> Result<Option<String>, String> {
        match Self::entry(service, key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("credential store: {e}")),
        }
    }

    fn set_secret(&self, service: &str, key: &str, value: &str) -> Result<(), String> {
        Self::entry(service, key)?
            .set_password(value)
            .map_err(|e| format!("credential store: {e}"))
    }

    fn delete_secret(&self, service: &str, key: &str) -> Result<(), String> {
        match Self::entry(service, key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("credential store: {e}")),
        }
    }
}

/// Tauri host adapter implementing paths, plugin-store, asset resolver, and OS secrets.
#[derive(Clone)]
pub struct TauriHost {
    app: AppHandle,
}

impl TauriHost {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl HostPaths for TauriHost {
    fn app_config_dir(&self) -> Result<PathBuf, String> {
        self.app.path().app_config_dir().map_err(|e| e.to_string())
    }

    fn app_data_dir(&self) -> Result<PathBuf, String> {
        self.app.path().app_data_dir().map_err(|e| e.to_string())
    }

    fn app_cache_dir(&self) -> Result<PathBuf, String> {
        self.app.path().app_cache_dir().map_err(|e| e.to_string())
    }

    fn download_dir(&self) -> Result<PathBuf, String> {
        self.app.path().download_dir().map_err(|e| e.to_string())
    }

    fn home_dir(&self) -> Result<PathBuf, String> {
        self.app.path().home_dir().map_err(|e| e.to_string())
    }
}

impl KeyValueStore for TauriHost {
    fn store_get(&self, store_name: &str, key: &str) -> Result<Option<Value>, String> {
        let store = self.app.store(store_name).map_err(|e| e.to_string())?;
        Ok(store.get(key))
    }

    fn store_get_many(&self, store_name: &str, keys: &[String]) -> Result<Vec<Option<Value>>, String> {
        let store = self.app.store(store_name).map_err(|e| e.to_string())?;
        Ok(keys.iter().map(|key| store.get(key)).collect())
    }

    fn store_set(&self, store_name: &str, key: String, value: Value) -> Result<(), String> {
        let store = self.app.store(store_name).map_err(|e| e.to_string())?;
        store.set(key, value);
        store.save().map_err(|e| e.to_string())
    }

    fn store_delete(&self, store_name: &str, key: &str) -> Result<(), String> {
        let store = self.app.store(store_name).map_err(|e| e.to_string())?;
        store.delete(key);
        store.save().map_err(|e| e.to_string())
    }
}

impl AssetResolver for TauriHost {
    fn resolve_asset(&self, path: &str) -> Option<StaticAsset> {
        let asset = self.app.asset_resolver().get(path.to_string())?;
        Some(StaticAsset {
            bytes: asset.bytes().to_vec(),
            mime_type: asset.mime_type().to_string(),
        })
    }
}

impl SecretStore for TauriHost {
    fn get_secret(&self, service: &str, key: &str) -> Result<Option<String>, String> {
        KeyringSecretStore.get_secret(service, key)
    }

    fn set_secret(&self, service: &str, key: &str, value: &str) -> Result<(), String> {
        KeyringSecretStore.set_secret(service, key, value)
    }

    fn delete_secret(&self, service: &str, key: &str) -> Result<(), String> {
        KeyringSecretStore.delete_secret(service, key)
    }
}
