//! Runtime host abstractions so `toki-core` stays decoupled from Tauri,
//! desktop plugins, and OS keyring bindings.

use serde_json::Value;
use std::path::PathBuf;

/// Standard application directory paths provided by the host runtime.
pub trait HostPaths: Send + Sync {
    fn app_config_dir(&self) -> Result<PathBuf, String>;
    fn app_data_dir(&self) -> Result<PathBuf, String>;
    fn app_cache_dir(&self) -> Result<PathBuf, String>;
    fn download_dir(&self) -> Result<PathBuf, String>;
    fn home_dir(&self) -> Result<PathBuf, String>;
}

/// Persistent JSON key-value stores (e.g. `toki-player-maps.json`, `toki-auth.json`).
pub trait KeyValueStore: Send + Sync {
    fn store_get(&self, store_name: &str, key: &str) -> Result<Option<Value>, String>;
    fn store_get_many(&self, store_name: &str, keys: &[String]) -> Result<Vec<Option<Value>>, String> {
        keys.iter().map(|k| self.store_get(store_name, k)).collect()
    }
    fn store_set(&self, store_name: &str, key: String, value: Value) -> Result<(), String>;
    fn store_delete(&self, store_name: &str, key: &str) -> Result<(), String>;
}

/// A static frontend asset served by the LAN server.
pub struct StaticAsset {
    pub bytes: Vec<u8>,
    pub mime_type: String,
}

/// Frontend asset lookup (embedded in release builds or read from `frontendDist` in dev).
pub trait AssetResolver: Send + Sync {
    fn resolve_asset(&self, path: &str) -> Option<StaticAsset>;
}

/// OS credential store backend (Secret Service / Keychain / Credential Manager).
pub trait SecretStore: Send + Sync {
    fn get_secret(&self, service: &str, key: &str) -> Result<Option<String>, String>;
    fn set_secret(&self, service: &str, key: &str, value: &str) -> Result<(), String>;
    fn delete_secret(&self, service: &str, key: &str) -> Result<(), String>;
}

/// Combined runtime host capabilities required by the LAN server.
pub trait ServerHost: HostPaths + KeyValueStore + AssetResolver + SecretStore + Send + Sync {}

impl<T: HostPaths + KeyValueStore + AssetResolver + SecretStore + Send + Sync> ServerHost for T {}
