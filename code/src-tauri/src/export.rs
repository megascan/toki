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
    let name = sanitize(&file_name)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|e| format!("Couldn't find your Downloads folder: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't open {}: {e}", dir.display()))?;
    let path = unique_path(&dir, &name);
    std::fs::write(&path, contents)
        .map_err(|e| format!("Couldn't save {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// A plain file name: no directories, no hidden files, an allowed extension.
fn sanitize(name: &str) -> Result<String, String> {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim_start_matches('.').to_string();
    let ext = Path::new(&cleaned)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext {
        Some(ext)
            if ALLOWED_EXT.contains(&ext.as_str())
                && cleaned.len() > ext.len() + 1
                && cleaned.len() <= 120 =>
        {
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
        assert_eq!(
            sanitize("toki-list-2026-10-12.json").unwrap(),
            "toki-list-2026-10-12.json"
        );
        assert_eq!(sanitize("My List.XML").unwrap(), "My List.XML");
        assert_eq!(
            sanitize("../../etc/passwd.json").unwrap(),
            "_.._etc_passwd.json"
        );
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
}
