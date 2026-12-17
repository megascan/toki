//! Disk cache for AniList artwork (covers, banners, avatars), served to the
//! webview through the `tokiimg://` protocol. Each image is downloaded once and
//! read from disk afterwards — instant on revisits, and still there offline.
//!
//! The webview asks for `tokiimg://localhost/<percent-encoded https URL>` (the
//! frontend builds it with `convertFileSrc(url, "tokiimg")`). Only AniList's
//! image hosts are fetched, so the protocol can't be used to reach anything
//! else. Files are keyed by the URL's SHA-256 (AniList URLs are content-hashed,
//! so a URL never changes meaning) and evicted least-recently-used once the
//! cache passes `MAX_BYTES`.

use percent_encoding::percent_decode_str;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};
use tauri::http::{header, Request, Response};
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use url::Url;

pub const SCHEME: &str = "tokiimg";

/// Whole cache. Pruned (oldest first) to 80% of this at startup.
const MAX_BYTES: u64 = 512 * 1024 * 1024;
/// One image. AniList banners are well under 2 MB.
const MAX_IMAGE: u64 = 20 * 1024 * 1024;
/// Only re-stamp a hit's mtime (the LRU clock) when it's older than this.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Resolve the cache directory and prune it in the background.
pub fn init(app: &AppHandle) {
    let Ok(base) = app.path().app_cache_dir() else {
        eprintln!("toki: no cache dir; images load straight from AniList");
        return;
    };
    let dir = base.join("images");
    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("toki: image cache unavailable: {e}");
        return;
    }
    let _ = DIR.set(dir.clone());
    std::thread::spawn(move || prune(&dir, MAX_BYTES));
}

fn allowed(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && (host == "anilist.co" || host.ends_with(".anilist.co") || host == "anili.st" || host.ends_with(".anili.st"))
}

fn path_for(dir: &Path, url: &str) -> PathBuf {
    let hash: String = Sha256::digest(url.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    dir.join(&hash[..2]).join(hash)
}

/// Content type from the file's magic bytes (we don't store headers).
fn sniff(bytes: &[u8]) -> &'static str {
    match bytes {
        [0xFF, 0xD8, ..] => "image/jpeg",
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [b'G', b'I', b'F', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        _ => "application/octet-stream",
    }
}

fn touch(file: &Path) {
    let stale = fs::metadata(file)
        .and_then(|m| m.modified())
        .map(|t| t.elapsed().unwrap_or_default() > TOUCH_AFTER)
        .unwrap_or(false);
    if stale {
        let _ = fs::File::options().write(true).open(file).and_then(|f| f.set_modified(SystemTime::now()));
    }
}

fn fetch_url(url: &Url) -> Result<(String, Box<dyn Read + Send>), (u16, String)> {
    let resp = ureq::get(url.as_str())
        .timeout(Duration::from_secs(20))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code, _) => (code, format!("AniList returned {code}")),
            other => (502, other.to_string()),
        })?;
    let content_type = resp.content_type().to_string();
    Ok((content_type, Box::new(resp.into_reader())))
}

/// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
fn get(raw: &str) -> Result<Vec<u8>, (u16, String)> {
    get_with(raw, DIR.get().map(PathBuf::as_path), fetch_url)
}

fn get_with<R: Read>(
    raw: &str,
    dir: Option<&Path>,
    fetch: impl FnOnce(&Url) -> Result<(String, R), (u16, String)>,
) -> Result<Vec<u8>, (u16, String)> {
    let url = Url::parse(raw).map_err(|_| (400, "not a URL".to_string()))?;
    if !allowed(&url) {
        return Err((403, "only AniList images are cached".into()));
    }
    let dir = dir.ok_or((503, "image cache unavailable".to_string()))?;
    let file = path_for(dir, url.as_str());

    if let Ok(bytes) = fs::read(&file) {
        touch(&file);
        return Ok(bytes);
    }

    let (content_type, reader) = fetch(&url)?;
    if !content_type.starts_with("image/") {
        return Err((502, format!("not an image ({content_type})")));
    }
    let mut bytes = Vec::new();
    reader
        .take(MAX_IMAGE + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| (502, e.to_string()))?;
    if bytes.len() as u64 > MAX_IMAGE {
        return Err((502, "image too large".into()));
    }

    // Write-then-rename so a half-written file is never served.
    if let Some(parent) = file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = file.with_extension(format!("tmp{}", std::process::id()));
    let saved = fs::File::create(&tmp).and_then(|mut f| f.write_all(&bytes)).and_then(|_| fs::rename(&tmp, &file));
    if let Err(e) = saved {
        let _ = fs::remove_file(&tmp);
        eprintln!("toki: couldn't cache {url}: {e}");
    }
    Ok(bytes)
}

/// `tokiimg://` handler. Disk and network work happen off the webview's thread.
pub fn handle<R: Runtime>(_ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let path = req.uri().path().trim_start_matches('/').to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let raw = percent_decode_str(&path).decode_utf8_lossy().into_owned();
        let resp = match get(&raw) {
            Ok(bytes) => Response::builder()
                .status(200)
                .header(header::CONTENT_TYPE, sniff(&bytes))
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

/// Every cached file as (last used, size, path), plus leftover temp files.
fn scan(dir: &Path) -> (Vec<(SystemTime, u64, PathBuf)>, Vec<PathBuf>) {
    let mut files = Vec::new();
    let mut temps = Vec::new();
    for shard in fs::read_dir(dir).into_iter().flatten().flatten() {
        for entry in fs::read_dir(shard.path()).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e.to_string_lossy().starts_with("tmp")) {
                temps.push(path);
            } else if let Ok(meta) = entry.metadata() {
                files.push((meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len(), path));
            }
        }
    }
    (files, temps)
}

fn prune(dir: &Path, max: u64) {
    let (mut files, temps) = scan(dir);
    for t in temps {
        let _ = fs::remove_file(t);
    }
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= max {
        return;
    }
    files.sort_by_key(|f| f.0);
    for (_, size, path) in files {
        if total <= max / 10 * 8 {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageCacheStats {
    bytes: u64,
    files: u64,
    max_bytes: u64,
}

fn stats_in(dir: Option<&Path>) -> ImageCacheStats {
    let (files, _) = dir.map(scan).unwrap_or_default();
    ImageCacheStats {
        bytes: files.iter().map(|f| f.1).sum(),
        files: files.len() as u64,
        max_bytes: MAX_BYTES,
    }
}

fn clear_in(dir: Option<&Path>) -> Result<(), String> {
    let dir = dir.ok_or("image cache unavailable")?;
    for shard in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let _ = fs::remove_dir_all(shard.path());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn image_cache_stats() -> ImageCacheStats {
    stats_in(DIR.get().map(PathBuf::as_path))
}

#[tauri::command(async)]
pub fn image_cache_clear() -> Result<(), String> {
    clear_in(DIR.get().map(PathBuf::as_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_anilist_https_hosts() {
        let ok = |s: &str| allowed(&Url::parse(s).unwrap());
        assert!(ok("https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx1.jpg"));
        assert!(ok("https://img.anili.st/media/1"));
        assert!(!ok("http://s4.anilist.co/x.jpg"));
        assert!(!ok("https://anilist.co.evil.com/x.jpg"));
        assert!(!ok("https://127.0.0.1/x.jpg"));
        assert!(!ok("https://example.com/x.jpg"));
    }

    #[test]
    fn sniffs_formats() {
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF]), "image/jpeg");
        assert_eq!(sniff(b"\x89PNG\r\n"), "image/png");
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8"), "image/webp");
        assert_eq!(sniff(b"<html>"), "application/octet-stream");
    }

    /// Hits the real CDN: `cargo test --lib image_cache -- --ignored`.
    #[test]
    #[ignore]
    fn downloads_once_then_serves_from_disk() {
        let dir = std::env::temp_dir().join(format!("toki-img-net-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        DIR.set(dir.clone()).unwrap();
        let url = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx154587-qQTzQnEJJ3oB.jpg";
        let first = get(url).unwrap();
        assert_eq!(sniff(&first), "image/jpeg");
        assert_eq!(fs::read(path_for(&dir, url)).unwrap(), first);
        // Same bytes from disk, even with the network unreachable for this host.
        let second = get(url).unwrap();
        assert_eq!(first, second);
        assert_eq!(get("https://example.com/x.jpg").unwrap_err().0, 403);
        assert!(get("https://s4.anilist.co/file/does-not-exist.jpg").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_oldest_first() {
        let dir = std::env::temp_dir().join(format!("toki-img-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let now = SystemTime::now();
        for (i, age) in [(0u8, 300u64), (1, 200), (2, 100)] {
            let p = path_for(&dir, &format!("https://s4.anilist.co/{i}"));
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, vec![i; 100]).unwrap();
            fs::File::options().write(true).open(&p).unwrap().set_modified(now - Duration::from_secs(age)).unwrap();
        }
        prune(&dir, 250); // 300 bytes > 250 → down to ≤200: drop the oldest (i=0) only
        let left: Vec<u8> = scan(&dir).0.iter().map(|f| fs::read(&f.2).unwrap()[0]).collect();
        assert_eq!(left.len(), 2);
        assert!(!left.contains(&0));
        let _ = fs::remove_dir_all(&dir);
    }

    fn temp_cache_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "toki-img-{label}-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    type TestFetch = Result<(String, std::io::Cursor<Vec<u8>>), (u16, String)>;

    #[test]
    fn get_with_validates_url_host_dir_and_content_type() {
        let dir = temp_cache_dir("validate");
        let empty = |_: &Url| -> TestFetch {
            panic!("fetcher should not run")
        };

        assert_eq!(get_with("not a url", Some(&dir), empty).unwrap_err().0, 400);
        assert_eq!(get_with("https://example.com/a.jpg", Some(&dir), empty).unwrap_err().0, 403);
        assert_eq!(
            get_with("https://s4.anilist.co/a.jpg", None, empty).unwrap_err().0,
            503
        );

        let err = get_with("https://s4.anilist.co/not-image.html", Some(&dir), |_| {
            Ok(("text/html".to_string(), std::io::Cursor::new(b"<html></html>".to_vec())))
        })
        .unwrap_err();
        assert_eq!(err.0, 502);
        assert!(err.1.contains("not an image"), "{}", err.1);
        assert!(!path_for(&dir, "https://s4.anilist.co/not-image.html").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_with_enforces_max_image_cap() {
        let dir = temp_cache_dir("max");
        let url = "https://s4.anilist.co/huge.jpg";
        let err = get_with(url, Some(&dir), |_| {
            Ok(("image/jpeg".to_string(), std::io::repeat(0xFF).take(MAX_IMAGE + 1)))
        })
        .unwrap_err();
        assert_eq!(err, (502, "image too large".to_string()));
        assert!(!path_for(&dir, url).exists(), "oversized image must not be cached");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_with_caches_hits_and_stats_clear_work() {
        let dir = temp_cache_dir("hit-stats-clear");
        let url = "https://s4.anilist.co/cover.png";
        let png = b"\x89PNG\r\n\x1a\npayload".to_vec();
        let mut fetches = 0usize;

        let first = get_with(url, Some(&dir), |_| {
            fetches += 1;
            Ok(("image/png".to_string(), std::io::Cursor::new(png.clone())))
        })
        .unwrap();
        assert_eq!(first, png);
        assert_eq!(fetches, 1);

        // Second call serves from disk without invoking the fetcher.
        let second = get_with(url, Some(&dir), |_| -> TestFetch {
            fetches += 1;
            panic!("cache hit should not call fetcher")
        })
        .unwrap();
        assert_eq!(second, png);
        assert_eq!(fetches, 1);

        let stats = stats_in(Some(&dir));
        assert_eq!(stats.files, 1);
        assert_eq!(stats.bytes, png.len() as u64);
        assert_eq!(stats.max_bytes, MAX_BYTES);

        let empty_stats = stats_in(None);
        assert_eq!(empty_stats.files, 0);
        assert_eq!(empty_stats.bytes, 0);

        assert!(clear_in(None).is_err());
        clear_in(Some(&dir)).unwrap();
        let cleared = stats_in(Some(&dir));
        assert_eq!(cleared.files, 0);
        assert_eq!(cleared.bytes, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
