mod codecs;
mod discord;
mod dns;
mod embedder;
mod export;
mod image_cache;
mod player;
mod process;
mod secrets;
mod server;
mod stream_proxy;

/// WebKitGTK on Wayland with NVIDIA dies at startup with:
/// `Gdk-Message: Error 71 (Protocol error) dispatching to Wayland display.`
/// Disabling NVIDIA explicit sync is enough to fix it and keeps GPU
/// compositing. Don't also set `WEBKIT_DISABLE_DMABUF_RENDERER`: on WebKitGTK
/// 2.52 that drops the hardware acceleration policy to "never", so every frame
/// is painted on the CPU (janky scrolling, CSS animations skipped). If a setup
/// still hits Error 71, launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1` by hand.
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

    if std::env::var_os("__NV_DISABLE_EXPLICIT_SYNC").is_none() {
        // SAFETY: single-threaded startup, before any other threads / webview.
        unsafe {
            std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
        }
        eprintln!("toki: Wayland — set __NV_DISABLE_EXPLICIT_SYNC=1");
    }
}

#[cfg(target_os = "linux")]
const GST_STARTUP_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

#[cfg(target_os = "linux")]
fn probe_system_autoaudiosink(gst_inspect_bin: &str, timeout: std::time::Duration) -> bool {
    let mut cmd = std::process::Command::new(gst_inspect_bin);
    cmd.args(["autoaudiosink"])
        .env_remove("GST_PLUGIN_PATH")
        .env_remove("GST_PLUGIN_SYSTEM_PATH")
        .env("GST_REGISTRY_FORK", "yes");
    match process::run_command_bounded(&mut cmd, timeout, None) {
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
        Err(process::RunError::TimedOut(d)) => {
            eprintln!(
                "toki: WARNING — {gst_inspect_bin} autoaudiosink timed out after {}s; using fallback",
                d.as_secs().max(1)
            );
            false
        }
        Err(_) => false,
    }
}

/// Point GStreamer at Toki's fallback autoaudiosink plugin when the system
/// gst-plugins-good package is missing (WebKit aborts without autoaudiosink).
#[cfg(target_os = "linux")]
fn apply_gstreamer_embed_workarounds() {
    // A restart (codecs::app_restart) inherits the env set below on the last
    // launch. Undo it first, so freshly installed system plugins aren't
    // shadowed by the fallback and its private registry.
    if let Some(orig) = std::env::var_os("TOKI_GST_FALLBACK") {
        unsafe {
            if orig.is_empty() {
                std::env::remove_var("GST_PLUGIN_PATH");
            } else {
                std::env::set_var("GST_PLUGIN_PATH", &orig);
            }
            for k in ["GST_REGISTRY_FORK", "GST_REGISTRY", "GST_REGISTRY_1_0", "TOKI_GST_FALLBACK"] {
                std::env::remove_var(k);
            }
        }
    }

    // Real system check: ignore any GST_PLUGIN_PATH (may already point at Toki).
    let has_real = probe_system_autoaudiosink("gst-inspect-1.0", GST_STARTUP_PROBE_TIMEOUT);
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
    let original = std::env::var_os("GST_PLUGIN_PATH");
    let merged = match original.clone() {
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
        // Marks the vars above as ours (value = the user's own GST_PLUGIN_PATH).
        std::env::set_var("TOKI_GST_FALLBACK", original.unwrap_or_default());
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
        .register_asynchronous_uri_scheme_protocol(image_cache::SCHEME, image_cache::handle)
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
            server::init(app.handle());
            image_cache::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            player::player_probe,
            player::player_resolve,
            player::player_cancel_resolve,
            player::player_search,
            player::player_listing,
            player::player_play,
            player::player_play_embedded,
            player::player_stop,
            player::player_ipc,
            player::player_session_active,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            discord::discord_post,
            codecs::codec_probe,
            codecs::app_restart,
            embedder::embedder_status,
            embedder::embedder_install,
            embedder::embedder_cancel,
            embedder::embedder_remove,
            embedder::embedder_embed,
            server::server_status,
            server::server_configure,
            server::server_pair,
            server::server_unpair,
            server::server_set_profiles,
            image_cache::image_cache_stats,
            image_cache::image_cache_clear,
            export::export_save,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    #[test]
    fn hung_gst_inspect_times_out_and_falls_back() {
        let dir = std::env::temp_dir().join(format!(
            "toki-gst-hang-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let fake_gst = dir.join("gst-inspect-1.0");
        std::fs::write(&fake_gst, "#!/bin/sh\nsleep 30\n").unwrap();
        let mut perms = std::fs::metadata(&fake_gst).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_gst, perms).unwrap();

        let started = Instant::now();
        let ok = probe_system_autoaudiosink(
            fake_gst.to_str().unwrap(),
            Duration::from_millis(300),
        );
        let elapsed = started.elapsed();

        let _ = std::fs::remove_dir_all(&dir);

        assert!(!ok, "hung gst-inspect-1.0 should fall back (return false)");
        assert!(elapsed < Duration::from_secs(3), "probe hung for {elapsed:?}");
    }
}
