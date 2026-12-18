#[tauri::command(async)]
pub fn discord_post(url: String, payload: serde_json::Value) -> Result<(), String> {
    toki_core::discord::discord_post(url, payload)
}
