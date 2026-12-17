use crate::host::TauriHost;
use tauri::AppHandle;

/// Writes `contents` to Downloads (home folder if there's none) and returns the full path.
#[tauri::command]
pub fn export_save(app: AppHandle, file_name: String, contents: String) -> Result<String, String> {
    toki_core::export::export_save(&TauriHost::new(app), &file_name, &contents)
}
