use crate::host::TauriHost;
use tauri::ipc::{Channel, Response};
use tauri::AppHandle;
use toki_core::embedder::{EmbedderStatus, Progress};

#[tauri::command]
pub fn embedder_status(app: AppHandle) -> Result<EmbedderStatus, String> {
    toki_core::embedder::embedder_status(&TauriHost::new(app))
}

/// Download whatever is missing, reporting bytes on `on_progress`.
#[tauri::command(async)]
pub fn embedder_install(app: AppHandle, on_progress: Channel<Progress>) -> Result<(), String> {
    toki_core::embedder::embedder_install(&TauriHost::new(app), &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub fn embedder_cancel() {
    toki_core::embedder::embedder_cancel();
}

/// Delete the model, runtime and cached vectors (Settings → Discovery).
#[tauri::command(async)]
pub fn embedder_remove(app: AppHandle) -> Result<(), String> {
    toki_core::embedder::embedder_remove(&TauriHost::new(app))
}

/// Embed `texts` (already in EmbeddingGemma's `title: … | text: …` / `task: …`
/// format). Returns the vectors as little-endian f32s, `DIM` per text, in order;
/// `on_progress` counts texts that actually needed the model (cache misses).
#[tauri::command(async)]
pub fn embedder_embed(
    app: AppHandle,
    texts: Vec<String>,
    on_progress: Channel<Progress>,
) -> Result<Response, String> {
    let bytes = toki_core::embedder::embedder_embed(&TauriHost::new(app), &texts, &mut |p| {
        let _ = on_progress.send(p);
    })?;
    Ok(Response::new(bytes))
}
