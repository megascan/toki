use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    tauri_build::build();
    build_gstreamer_fallback_plugin();
}

/// Build a tiny libgsttokiautoaudio.so that registers `autoaudiosink` when
/// gst-plugins-good is not installed (WebKitGTK aborts without it).
fn build_gstreamer_fallback_plugin() {
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "linux" {
        return;
    }

    let Ok(cflags) = Command::new("pkg-config")
        .args(["--cflags", "gstreamer-1.0"])
        .output()
    else {
        println!(
            "cargo:warning=toki: pkg-config gstreamer-1.0 missing — skip autoaudiosink plugin"
        );
        return;
    };
    if !cflags.status.success() {
        println!("cargo:warning=toki: gstreamer-1.0 not found — skip autoaudiosink plugin");
        return;
    }
    let libs = Command::new("pkg-config")
        .args(["--libs", "gstreamer-1.0"])
        .output()
        .expect("pkg-config libs");
    if !libs.status.success() {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let plugin_dir = out_dir.join("gst-plugins");
    let _ = std::fs::create_dir_all(&plugin_dir);
    let so_path = plugin_dir.join("libgsttokiautoaudio.so");

    let cflags_str = String::from_utf8_lossy(&cflags.stdout);
    let libs_str = String::from_utf8_lossy(&libs.stdout);
    let mut args: Vec<String> = vec![
        "-shared".into(),
        "-fPIC".into(),
        "-o".into(),
        so_path.to_string_lossy().into_owned(),
        "gst/toki_autoaudiosink.c".into(),
    ];
    for flag in cflags_str.split_whitespace() {
        args.push(flag.to_string());
    }
    for flag in libs_str.split_whitespace() {
        args.push(flag.to_string());
    }

    println!("cargo:rerun-if-changed=gst/toki_autoaudiosink.c");
    let status = Command::new("cc").args(&args).status();
    match status {
        Ok(s) if s.success() => {
            println!(
                "cargo:rustc-env=TOKI_GST_PLUGIN_DIR={}",
                plugin_dir.to_string_lossy()
            );
            // Also copy beside target/{debug,release}/ for easy discovery at runtime.
            if let Ok(profile) = env::var("PROFILE") {
                let dest_dir = PathBuf::from(format!("target/{profile}/gst-plugins"));
                let _ = std::fs::create_dir_all(&dest_dir);
                let dest = dest_dir.join("libgsttokiautoaudio.so");
                let _ = std::fs::copy(&so_path, &dest);
            }
            println!("cargo:warning=toki: built fallback GStreamer autoaudiosink at {so_path:?}");
        }
        Ok(s) => {
            println!("cargo:warning=toki: cc failed building autoaudiosink plugin (status {s})");
        }
        Err(e) => {
            println!("cargo:warning=toki: cc not available for autoaudiosink plugin: {e}");
        }
    }
}
