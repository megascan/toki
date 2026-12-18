//! List exports (lib/list-transfer.ts): the WebView can't write files itself,
//! so it hands the finished text here and we drop it in the user's Downloads
//! folder. Only a bare file name with an allowlisted extension is accepted,
//! and an existing file is never overwritten ("name (2).xml" instead).

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const ALLOWED_EXT: &[&str] = &["json", "xml"];
const MAX_BYTES: usize = 64 * 1024 * 1024;

/// Writes `contents` to Downloads (home folder if there's none) and returns the full path.
#[tauri::command]
pub fn export_save(app: AppHandle, file_name: String, contents: String) -> Result<String, String> {
    if contents.len() > MAX_BYTES {
        return Err("That export is too large to save.".into());
    }
    let dir = resolve_export_dir(app.path().download_dir(), || app.path().home_dir())?;
    export_save_to(&dir, &file_name, &contents)
}

fn resolve_export_dir<E1, E2: std::fmt::Display>(
    download: Result<PathBuf, E1>,
    home: impl FnOnce() -> Result<PathBuf, E2>,
) -> Result<PathBuf, String> {
    download
        .or_else(|_| home())
        .map_err(|e| format!("Couldn't find your Downloads folder: {e}"))
}

fn export_save_to(dir: &Path, file_name: &str, contents: &str) -> Result<String, String> {
    if contents.len() > MAX_BYTES {
        return Err("That export is too large to save.".into());
    }
    let name = sanitize(file_name)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't open {}: {e}", dir.display()))?;
    let path = unique_path(dir, &name);
    std::fs::write(&path, contents).map_err(|e| format!("Couldn't save {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// A plain file name: no directories, no hidden files, an allowed extension.
fn sanitize(name: &str) -> Result<String, String> {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') { c } else { '_' })
        .collect();
    let cleaned = cleaned.trim_start_matches('.').to_string();
    let ext = Path::new(&cleaned).extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    match ext {
        Some(ext) if ALLOWED_EXT.contains(&ext.as_str()) && cleaned.len() > ext.len() + 1 && cleaned.len() <= 120 => {
            Ok(cleaned)
        }
        _ => Err(format!("Can't save a file called {name:?}.")),
    }
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("export");
    let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("txt");
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}).{ext}")))
        .find(|candidate| !candidate.exists())
        .expect("unbounded range always yields")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize("toki-list-2026-10-12.json").unwrap(), "toki-list-2026-10-12.json");
        assert_eq!(sanitize("My List.XML").unwrap(), "My List.XML");
        assert_eq!(sanitize("../../etc/passwd.json").unwrap(), "_.._etc_passwd.json");
        assert_eq!(sanitize(".hidden.json").unwrap(), "hidden.json");
        assert!(sanitize("run.sh").is_err());
        assert!(sanitize("noext").is_err());
        assert!(sanitize(".json").is_err());
        assert!(sanitize(&format!("{}.json", "a".repeat(200))).is_err());
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("toki-export-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = unique_path(&dir, "list.xml");
        assert_eq!(a, dir.join("list.xml"));
        std::fs::write(&a, "x").unwrap();
        let b = unique_path(&dir, "list.xml");
        assert_eq!(b, dir.join("list (2).xml"));
        std::fs::write(&b, "x").unwrap();
        assert_eq!(unique_path(&dir, "list.xml"), dir.join("list (3).xml"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn temp_export_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "toki-export-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn export_save_to_rejects_oversized_payload_and_bad_names() {
        let dir = temp_export_dir("limits");
        let oversized = "a".repeat(MAX_BYTES + 1);
        let err = export_save_to(&dir, "list.json", &oversized).unwrap_err();
        assert_eq!(err, "That export is too large to save.");
        assert!(!dir.exists(), "oversized export should not create directory");

        let bad_ext = export_save_to(&dir, "evil.sh", "{}").unwrap_err();
        assert!(bad_ext.contains("Can't save"), "{bad_ext}");
        assert!(!dir.exists());
    }

    #[test]
    fn export_save_to_sanitizes_and_writes_unique_files() {
        let dir = temp_export_dir("unique");
        let first = export_save_to(&dir, "../my/list.json", r#"{"v":1}"#).unwrap();
        assert_eq!(Path::new(&first), dir.join("_my_list.json"));
        assert_eq!(std::fs::read_to_string(&first).unwrap(), r#"{"v":1}"#);

        let second = export_save_to(&dir, "../my/list.json", r#"{"v":2}"#).unwrap();
        assert_eq!(Path::new(&second), dir.join("_my_list (2).json"));
        assert_eq!(std::fs::read_to_string(&second).unwrap(), r#"{"v":2}"#);
        assert_eq!(std::fs::read_to_string(&first).unwrap(), r#"{"v":1}"#);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_export_dir_falls_back_to_home_and_writes() {
        let fallback = temp_export_dir("fallback");
        let dir = resolve_export_dir::<&str, &str>(Err("no downloads"), || Ok(fallback.clone())).unwrap();
        assert_eq!(dir, fallback);

        let saved = export_save_to(&dir, "backup.xml", "<myanimelist/>").unwrap();
        assert_eq!(Path::new(&saved), fallback.join("backup.xml"));
        assert_eq!(std::fs::read_to_string(&saved).unwrap(), "<myanimelist/>");

        let err = resolve_export_dir::<&str, &str>(Err("no downloads"), || Err("no home")).unwrap_err();
        assert!(err.contains("Couldn't find your Downloads folder: no home"), "{err}");

        let _ = std::fs::remove_dir_all(&fallback);
    }
}
