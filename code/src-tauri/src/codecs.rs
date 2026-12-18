use toki_core::codecs::CodecProbe;

#[tauri::command(async)]
pub fn codec_probe() -> CodecProbe {
    toki_core::codecs::codec_probe()
}

/// WebKit only picks up newly installed GStreamer plugins in a fresh process.
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) {
    app.restart();
}
