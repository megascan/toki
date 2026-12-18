use crate::host::TauriHost;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::AppHandle;
use toki_core::server::{HostProfile, PairLink, ServerStatus, SharedProfile};

/// Called from `setup()`: remember the app handle and resume server mode.
pub fn init(app: &AppHandle) {
    toki_core::server::init(Arc::new(TauriHost::new(app.clone())));
}

#[tauri::command]
pub fn server_status() -> ServerStatus {
    toki_core::server::server_status()
}

#[tauri::command(async)]
pub fn server_configure(app: AppHandle, enabled: bool, port: Option<u16>) -> Result<ServerStatus, String> {
    toki_core::server::server_configure(&TauriHost::new(app), enabled, port)
}

/// The pairing link for a profile, creating its key on first use. Refreshes
/// the name/avatar/seed a newly paired device starts from.
#[tauri::command(async)]
pub fn server_pair(
    app: AppHandle,
    profile: SharedProfile,
    seed: HashMap<String, String>,
) -> Result<PairLink, String> {
    toki_core::server::server_pair(&TauriHost::new(app), profile, seed)
}

/// The window's profile list (and each one's prefs seed), for unpaired devices to pick from.
#[tauri::command]
pub fn server_set_profiles(profiles: Vec<HostProfile>) {
    toki_core::server::server_set_profiles(profiles);
}

/// Revoke every device paired to this profile (the next link gets a new key).
#[tauri::command(async)]
pub fn server_unpair(app: AppHandle, profile_id: u64) -> Result<(), String> {
    toki_core::server::server_unpair(&TauriHost::new(app), profile_id)
}
