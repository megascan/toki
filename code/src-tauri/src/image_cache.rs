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

static CACHE: OnceLock<ImageCache> = OnceLock::new();

pub struct ImageCache {
    dir: PathBuf,
    agent: ureq::Agent,
    #[cfg(test)]
    allow_test_hosts: Vec<String>,
    #[cfg(test)]
    allow_http: bool,
}

impl ImageCache {
    pub fn new(dir: PathBuf, agent: ureq::Agent) -> Self {
        Self {
            dir,
            agent,
            #[cfg(test)]
            allow_test_hosts: Vec::new(),
            #[cfg(test)]
            allow_http: false,
        }
    }

    #[cfg(test)]
    fn with_test_hosts(dir: PathBuf, agent: ureq::Agent, hosts: Vec<String>, allow_http: bool) -> Self {
        Self {
            dir,
            agent,
            allow_test_hosts: hosts,
            allow_http,
        }
    }

    fn url_allowed(&self, url: &Url) -> bool {
        if allowed(url) {
            return true;
        }
        #[cfg(test)]
        {
            let scheme_ok = url.scheme() == "https" || (self.allow_http && url.scheme() == "http");
            let host = url.host_str().unwrap_or_default();
            if scheme_ok && self.allow_test_hosts.iter().any(|h| h == host) {
                return true;
            }
        }
        false
    }

    /// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
    pub fn get(&self, raw: &str) -> Result<Vec<u8>, (u16, String)> {
        let url = Url::parse(raw).map_err(|_| (400, "not a URL".to_string()))?;
        if !self.url_allowed(&url) {
            return Err((403, "only AniList images are cached".into()));
        }
        let file = path_for(&self.dir, url.as_str());

        if let Ok(bytes) = fs::read(&file) {
            touch(&file);
            return Ok(bytes);
        }

        let resp = self
            .agent
            .get(url.as_str())
            .timeout(Duration::from_secs(20))
            .call()
            .map_err(|e| match e {
                ureq::Error::Status(code, _) => (code, format!("AniList returned {code}")),
                other => (502, other.to_string()),
            })?;
        if !resp.content_type().starts_with("image/") {
            return Err((502, format!("not an image ({})", resp.content_type())));
        }
        let mut bytes = Vec::new();
        resp.into_reader()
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

    pub fn stats(&self) -> ImageCacheStats {
        let (files, _) = scan(&self.dir);
        ImageCacheStats {
            bytes: files.iter().map(|f| f.1).sum(),
            files: files.len() as u64,
            max_bytes: MAX_BYTES,
        }
    }

    pub fn clear(&self) -> Result<(), String> {
        for shard in fs::read_dir(&self.dir).map_err(|e| e.to_string())?.flatten() {
            let _ = fs::remove_dir_all(shard.path());
        }
        Ok(())
    }
}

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
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).build();
    let _ = CACHE.set(ImageCache::new(dir.clone(), agent));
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

/// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
fn get(raw: &str) -> Result<Vec<u8>, (u16, String)> {
    let cache = CACHE.get().ok_or((503, "image cache unavailable".to_string()))?;
    cache.get(raw)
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

#[tauri::command(async)]
pub fn image_cache_stats() -> ImageCacheStats {
    CACHE.get().map(ImageCache::stats).unwrap_or(ImageCacheStats {
        bytes: 0,
        files: 0,
        max_bytes: MAX_BYTES,
    })
}

#[tauri::command(async)]
pub fn image_cache_clear() -> Result<(), String> {
    let cache = CACHE.get().ok_or("image cache unavailable")?;
    cache.clear()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;
    use tiny_http::{Header, Response as HttpResponse, Server, StatusCode};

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

    #[test]
    fn downloads_once_then_serves_from_disk() {
        let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_t = Arc::clone(&hits);
        let srv = Arc::clone(&server);
        let jpeg_bytes = b"\xFF\xD8\xFF\xE0mock-jpeg-data".to_vec();
        let jpeg_t = jpeg_bytes.clone();
        let handle = thread::spawn(move || {
            for req in srv.incoming_requests() {
                if req.url() == "/cover.jpg" {
                    hits_t.fetch_add(1, Ordering::SeqCst);
                    let mut resp = HttpResponse::from_data(jpeg_t.clone());
                    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"image/jpeg"[..]) {
                        resp.add_header(h);
                    }
                    let _ = req.respond(resp);
                } else {
                    let _ = req.respond(HttpResponse::from_string("not found").with_status_code(StatusCode(404)));
                }
            }
        });

        let mut tag = [0u8; 6];
        getrandom::fill(&mut tag).unwrap();
        let hex: String = tag.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("toki-img-net-{}-{hex}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();

        let cache = ImageCache::with_test_hosts(
            dir.clone(),
            ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build(),
            vec!["127.0.0.1".into()],
            true,
        );
        let url = format!("http://127.0.0.1:{port}/cover.jpg");
        let first = cache.get(&url).unwrap();
        assert_eq!(first, jpeg_bytes);
        assert_eq!(sniff(&first), "image/jpeg");
        assert_eq!(fs::read(path_for(&dir, &url)).unwrap(), first);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Second request is served from disk without hitting the server again.
        let second = cache.get(&url).unwrap();
        assert_eq!(first, second);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        assert_eq!(cache.stats().files, 1);
        assert_eq!(cache.get("https://example.com/x.jpg").unwrap_err().0, 403);
        assert_eq!(cache.get(&format!("http://127.0.0.1:{port}/missing.jpg")).unwrap_err().0, 404);

        cache.clear().unwrap();
        assert_eq!(cache.stats().files, 0);

        server.unblock();
        let _ = handle.join();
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
}
