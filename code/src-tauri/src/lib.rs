mod player;
mod stream_proxy;

/// WebKitGTK on Wayland (esp. NVIDIA) can die at startup with:
/// `Gdk-Message: Error 71 (Protocol error) dispatching to Wayland display.`
/// Apply the least invasive env workarounds before the webview is created.
/// See https://v2.tauri.app/develop/debug/linux-graphics/
#[cfg(target_os = "linux")]
fn apply_linux_webview_graphics_workarounds() {
    let on_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false);
    if !on_wayland {
        return;
    }

    // Prefer keeping acceleration: disable NVIDIA explicit sync first.
    if std::env::var_os("__NV_DISABLE_EXPLICIT_SYNC").is_none() {
        // SAFETY: single-threaded startup, before any other threads / webview.
        unsafe {
            std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
        }
        eprintln!("toki: Wayland — set __NV_DISABLE_EXPLICIT_SYNC=1");
    }

    // DMA-BUF renderer is the common Error 71 trigger with WebKitGTK.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        unsafe {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        eprintln!("toki: Wayland — set WEBKIT_DISABLE_DMABUF_RENDERER=1");
    }
}

/// Point GStreamer at Toki's fallback autoaudiosink plugin when the system
/// gst-plugins-good package is missing (WebKit aborts without autoaudiosink).
#[cfg(target_os = "linux")]
fn apply_gstreamer_embed_workarounds() {
    // Real system check: ignore any GST_PLUGIN_PATH (may already point at Toki).
    let has_real = {
        let out = std::process::Command::new("gst-inspect-1.0")
            .args(["autoaudiosink"])
            .env_remove("GST_PLUGIN_PATH")
            .env_remove("GST_PLUGIN_SYSTEM_PATH")
            .env("GST_REGISTRY_FORK", "yes")
            .output();
        match out {
            Ok(o) => {
                let text = String::from_utf8_lossy(&o.stdout);
                let is_toki = text.contains("Toki Auto Audio Sink")
                    || text.contains("tokiautoaudio");
                o.status.success()
                    && text.contains("Factory Details")
                    && !is_toki
                    && !text.to_lowercase().contains("no such element")
                    && !text.contains("couldn't be loaded")
            }
            Err(_) => false,
        }
    };
    if has_real {
        eprintln!("toki: GStreamer autoaudiosink OK (system)");
        return;
    }

    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(dir) = option_env!("TOKI_GST_PLUGIN_DIR") {
        candidates.push(std::path::PathBuf::from(dir));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(target_dir) = exe.parent() {
            let build = target_dir.join("build");
            if let Ok(entries) = std::fs::read_dir(&build) {
                for ent in entries.flatten() {
                    let p = ent.path().join("out").join("gst-plugins");
                    if p.join("libgsttokiautoaudio.so").is_file() {
                        candidates.push(p);
                    }
                }
            }
            // Also copy-friendly path if build.rs placed one next to the binary.
            let beside = target_dir.join("gst-plugins");
            if beside.join("libgsttokiautoaudio.so").is_file() {
                candidates.push(beside);
            }
        }
    }

    let plugin_dir = candidates
        .into_iter()
        .find(|p| p.join("libgsttokiautoaudio.so").is_file());

    let Some(plugin_dir) = plugin_dir else {
        eprintln!(
            "toki: WARNING — no autoaudiosink (install gst-plugins-good) and no Toki fallback plugin; in-app video may crash WebKit"
        );
        return;
    };

    let dir_str = plugin_dir.to_string_lossy().into_owned();
    let merged = match std::env::var_os("GST_PLUGIN_PATH") {
        Some(existing) => {
            let mut v = dir_str.clone();
            v.push(':');
            v.push_str(&existing.to_string_lossy());
            v
        }
        None => dir_str.clone(),
    };

    // Private registry so a stale user cache cannot hide/block our factory.
    let reg = std::env::temp_dir().join(format!(
        "toki-gst-registry-{}-.bin",
        std::process::id()
    ));

    unsafe {
        std::env::set_var("GST_PLUGIN_PATH", &merged);
        // Plugin-scanner fork drops our element type; load in-process.
        std::env::set_var("GST_REGISTRY_FORK", "no");
        std::env::set_var("GST_REGISTRY", &reg);
        std::env::set_var("GST_REGISTRY_1_0", &reg);
    }
    eprintln!("toki: GStreamer fallback autoaudiosink from {dir_str}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    apply_linux_webview_graphics_workarounds();
    #[cfg(target_os = "linux")]
    apply_gstreamer_embed_workarounds();

    let mut builder = tauri::Builder::default();

    // Single-instance must be first so deep links open the existing window
    // instead of spawning a second process (Linux/Windows).
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|_app, argv, _cwd| {
            println!("toki: second instance argv={argv:?} (deep link forwarded)");
        }));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            // Bundled installs register schemes from tauri.conf.json.
            // Dev / unpackaged builds need an explicit runtime register on Linux/Windows.
            #[cfg(any(target_os = "linux", windows))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(err) = app.deep_link().register_all() {
                    eprintln!("toki: failed to register deep link schemes: {err}");
                } else {
                    println!("toki: registered deep link scheme toki://");
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            player::player_probe,
            player::player_resolve,
            player::player_play,
            player::player_play_embedded,
            player::player_stop,
            player::player_ipc,
            player::player_session_active,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
