use crate::host::TauriHost;
use tauri::http::{header, Request, Response};
use tauri::{AppHandle, Runtime, UriSchemeContext, UriSchemeResponder};
use toki_core::image_cache::ImageCacheStats;

pub const SCHEME: &str = toki_core::image_cache::SCHEME;

/// Resolve the cache directory and prune it in the background.
pub fn init(app: &AppHandle) {
    toki_core::image_cache::init(&TauriHost::new(app.clone()));
}

/// `tokiimg://` handler. Disk and network work happen off the webview's thread.
pub fn handle<R: Runtime>(_ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let path = req.uri().path().trim_start_matches('/').to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let resp = match toki_core::image_cache::fetch_uri_path(&path) {
            Ok((bytes, content_type)) => Response::builder()
                .status(200)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .body(bytes),
            Err((code, reason)) => Response::builder()
                .status(code)
                .header(header::CONTENT_TYPE, "text/plain")
                .body(reason.into_bytes()),
        };
        responder.respond(resp.expect("static response parts are valid"));
    });
}

#[tauri::command(async)]
pub fn image_cache_stats() -> ImageCacheStats {
    toki_core::image_cache::image_cache_stats()
}

#[tauri::command(async)]
pub fn image_cache_clear() -> Result<(), String> {
    toki_core::image_cache::image_cache_clear()
}
