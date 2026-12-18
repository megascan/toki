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
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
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

type FetchResult = Result<Vec<u8>, (u16, String)>;
type InFlightSlot = Arc<(Mutex<Option<FetchResult>>, Condvar)>;

static DIR: OnceLock<PathBuf> = OnceLock::new();
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).build())
}

fn inflight() -> &'static Mutex<HashMap<PathBuf, InFlightSlot>> {
    static INFLIGHT: OnceLock<Mutex<HashMap<PathBuf, InFlightSlot>>> = OnceLock::new();
    INFLIGHT.get_or_init(Default::default)
}

/// Ensures the leader always removes its in-flight key and wakes waiters, even on panic.
struct InFlightGuard {
    key: PathBuf,
    slot: InFlightSlot,
    completed: bool,
}

impl InFlightGuard {
    fn finish(mut self, result: &FetchResult) {
        self.completed = true;
        inflight().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
        let (lock, cvar) = &*self.slot;
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(result.clone());
        cvar.notify_all();
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            inflight().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
            let (lock, cvar) = &*self.slot;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(Err((502, "image fetch panicked".to_string())));
            cvar.notify_all();
        }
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

fn read_image_body<R: Read>(content_type: &str, reader: R) -> FetchResult {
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
    Ok(bytes)
}

fn fetch_url(url: &Url) -> Result<(String, Box<dyn Read + Send>), (u16, String)> {
    let resp = agent().get(url.as_str()).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => (code, format!("AniList returned {code}")),
        other => (502, other.to_string()),
    })?;
    let content_type = resp.content_type().to_string();
    Ok((content_type, Box::new(resp.into_reader())))
}

#[cfg(test)]
fn fetch_remote(url: &str) -> FetchResult {
    let resp = agent().get(url).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => (code, format!("AniList returned {code}")),
        other => (502, other.to_string()),
    })?;
    let content_type = resp.content_type().to_string();
    read_image_body(&content_type, resp.into_reader())
}

fn get_or_fetch<F>(dir: &Path, url: &str, fetch: F) -> FetchResult
where
    F: FnOnce(&str) -> FetchResult,
{
    let file = path_for(dir, url);

    if let Ok(bytes) = fs::read(&file) {
        touch(&file);
        return Ok(bytes);
    }

    let (slot, is_leader) = {
        let mut map = inflight().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&file) {
            (Arc::clone(existing), false)
        } else {
            let created = Arc::new((Mutex::new(None), Condvar::new()));
            map.insert(file.clone(), Arc::clone(&created));
            (created, true)
        }
    };

    if !is_leader {
        let (lock, cvar) = &*slot;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while state.is_none() {
            state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        return state.as_ref().expect("in-flight slot populated").clone();
    }

    let guard = InFlightGuard {
        key: file.clone(),
        slot,
        completed: false,
    };

    if let Ok(bytes) = fs::read(&file) {
        touch(&file);
        let res = Ok(bytes);
        guard.finish(&res);
        return res;
    }

    let res = fetch(url);
    if let Ok(bytes) = &res {
        // Write-then-rename so a half-written file is never served.
        if let Some(parent) = file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = file.with_extension(format!("tmp{}-{seq}", std::process::id()));
        let saved = fs::File::create(&tmp)
            .and_then(|mut f| f.write_all(bytes))
            .and_then(|_| fs::rename(&tmp, &file));
        if let Err(e) = saved {
            let _ = fs::remove_file(&tmp);
            eprintln!("toki: couldn't cache {url}: {e}");
        }
    }

    guard.finish(&res);
    res
}

fn get_with<R: Read>(
    raw: &str,
    dir: Option<&Path>,
    fetch: impl FnOnce(&Url) -> Result<(String, R), (u16, String)>,
) -> FetchResult {
    let url = Url::parse(raw).map_err(|_| (400, "not a URL".to_string()))?;
    if !allowed(&url) {
        return Err((403, "only AniList images are cached".into()));
    }
    let dir = dir.ok_or((503, "image cache unavailable".to_string()))?;
    get_or_fetch(dir, url.as_str(), |_| {
        let (content_type, reader) = fetch(&url)?;
        read_image_body(&content_type, reader)
    })
}

/// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
fn get(raw: &str) -> FetchResult {
    get_with(raw, DIR.get().map(PathBuf::as_path), fetch_url)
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

    fn test_dir(name: &str) -> PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("toki-img-{name}-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    type TestFetch = Result<(String, std::io::Cursor<Vec<u8>>), (u16, String)>;

    #[test]
    fn get_with_validates_url_host_dir_and_content_type() {
        let dir = test_dir("validate");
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
        let dir = test_dir("max");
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
        let dir = test_dir("hit-stats-clear");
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

    #[test]
    fn deduplicates_concurrent_misses() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Barrier;

        let dir = test_dir("dedup");
        let url = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/dedup.jpg";
        let payload = vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4];
        let callers = 8;
        let start = Arc::new(Barrier::new(callers));
        let fetch_calls = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::with_capacity(callers);
        for _ in 0..callers {
            let dir = dir.clone();
            let payload = payload.clone();
            let start = Arc::clone(&start);
            let fetch_calls = Arc::clone(&fetch_calls);
            handles.push(std::thread::spawn(move || {
                start.wait();
                get_or_fetch(&dir, url, |_| {
                    fetch_calls.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(80));
                    Ok(payload)
                })
            }));
        }

        for h in handles {
            assert_eq!(h.join().unwrap().unwrap(), payload);
        }
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read(path_for(&dir, url)).unwrap(), payload);
        assert!(scan(&dir).1.is_empty(), "no leftover temp files");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn propagates_errors_without_caching_and_allows_retry() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Barrier;

        let dir = test_dir("err-retry");
        let url = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/err.jpg";
        let callers = 4;
        let start = Arc::new(Barrier::new(callers));
        let fetch_calls = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::with_capacity(callers);
        for _ in 0..callers {
            let dir = dir.clone();
            let start = Arc::clone(&start);
            let fetch_calls = Arc::clone(&fetch_calls);
            handles.push(std::thread::spawn(move || {
                start.wait();
                get_or_fetch(&dir, url, |_| {
                    fetch_calls.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(60));
                    Err((502, "upstream down".to_string()))
                })
            }));
        }

        for h in handles {
            assert_eq!(h.join().unwrap(), Err((502, "upstream down".to_string())));
        }
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 1);
        assert!(!path_for(&dir, url).exists(), "failed fetch must not be cached");

        // Subsequent retry should invoke the fetcher again and cache on success.
        let payload = vec![0x89, b'P', b'N', b'G', 1, 2, 3];
        let retry = get_or_fetch(&dir, url, |_| {
            fetch_calls.fetch_add(1, Ordering::SeqCst);
            Ok(payload.clone())
        });
        assert_eq!(retry.unwrap(), payload);
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 2);
        assert_eq!(fs::read(path_for(&dir, url)).unwrap(), payload);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn leader_panic_wakes_followers_and_cleans_up() {
        use std::sync::Barrier;

        let dir = test_dir("panic-guard");
        let url = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/panic.jpg";
        let entered_fetch = Arc::new(Barrier::new(2));

        let dir_leader = dir.clone();
        let entered_leader = Arc::clone(&entered_fetch);
        let leader = std::thread::spawn(move || {
            let _ = std::panic::catch_unwind(|| {
                let _ = get_or_fetch(&dir_leader, url, |_| {
                    entered_leader.wait();
                    std::thread::sleep(Duration::from_millis(50));
                    panic!("simulated leader panic");
                });
            });
        });

        // Wait until leader has inserted the in-flight entry and entered fetch.
        entered_fetch.wait();
        let dir_follower = dir.clone();
        let follower = std::thread::spawn(move || {
            get_or_fetch(&dir_follower, url, |_| {
                unreachable!("follower should wait on leader, not fetch")
            })
        });

        leader.join().unwrap();
        let follower_res = follower.join().unwrap();
        assert_eq!(follower_res.unwrap_err().0, 502);

        // In-flight entry was cleaned up, so a follow-up request succeeds.
        let payload = vec![0xFF, 0xD8, 0xFF, 0xDB];
        let recovered = get_or_fetch(&dir, url, |_| Ok(payload.clone())).unwrap();
        assert_eq!(recovered, payload);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_removes_unique_tmp_files_and_concurrent_distinct_writes_succeed() {
        use std::sync::Barrier;

        let dir = test_dir("unique-tmp");
        let workers = 8;
        let start = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);

        for i in 0..workers {
            let dir = dir.clone();
            let start = Arc::clone(&start);
            handles.push(std::thread::spawn(move || {
                let url = format!("https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/item-{i}.jpg");
                let payload = vec![0xFF, 0xD8, 0xFF, i as u8];
                start.wait();
                let res = get_or_fetch(&dir, &url, |_| Ok(payload.clone())).unwrap();
                assert_eq!(res, payload);
                assert_eq!(fs::read(path_for(&dir, &url)).unwrap(), payload);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert!(scan(&dir).1.is_empty());

        // Verify scan/prune recognizes tmp{pid}-{seq} leftover files.
        let sample = path_for(&dir, "https://s4.anilist.co/leftover.jpg");
        fs::create_dir_all(sample.parent().unwrap()).unwrap();
        let leftover = sample.with_extension(format!("tmp{}-999999", std::process::id()));
        fs::write(&leftover, b"partial").unwrap();
        assert_eq!(scan(&dir).1.len(), 1);
        prune(&dir, MAX_BYTES);
        assert!(!leftover.exists());
        assert!(scan(&dir).1.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_agent_reuses_tcp_connections_on_loopback() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let accepted = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicBool::new(false));
        let body: &'static [u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];

        let accepted_srv = Arc::clone(&accepted);
        let done_srv = Arc::clone(&done);
        let server = std::thread::spawn(move || {
            let mut conn_threads = Vec::new();
            while !done_srv.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        accepted_srv.fetch_add(1, Ordering::SeqCst);
                        let done_conn = Arc::clone(&done_srv);
                        conn_threads.push(std::thread::spawn(move || {
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
                            let mut writer = stream.try_clone().unwrap();
                            let mut reader = BufReader::new(stream);
                            let mut line = String::new();
                            while !done_conn.load(Ordering::Relaxed) {
                                line.clear();
                                match reader.read_line(&mut line) {
                                    Ok(0) => break,
                                    Ok(_) => {
                                        // Drain remaining headers until blank line.
                                        while line != "\r\n" && line != "\n" {
                                            line.clear();
                                            match reader.read_line(&mut line) {
                                                Ok(0) | Err(_) => return,
                                                Ok(_) => {}
                                            }
                                        }
                                        let header = format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                            body.len()
                                        );
                                        if writer.write_all(header.as_bytes()).is_err()
                                            || writer.write_all(body).is_err()
                                            || writer.flush().is_err()
                                        {
                                            break;
                                        }
                                    }
                                    Err(ref e)
                                        if e.kind() == std::io::ErrorKind::WouldBlock
                                            || e.kind() == std::io::ErrorKind::TimedOut =>
                                    {
                                        continue;
                                    }
                                    Err(_) => break,
                                }
                            }
                        }));
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            for t in conn_threads {
                let _ = t.join();
            }
        });

        let dir = test_dir("conn-reuse");
        let total_requests = 6;
        for i in 0..total_requests {
            let url = format!("http://{addr}/img/{i}.jpg");
            let bytes = get_or_fetch(&dir, &url, fetch_remote).unwrap();
            assert_eq!(bytes, body);
        }

        let conns = accepted.load(Ordering::SeqCst);
        done.store(true, Ordering::Relaxed);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&dir);

        assert!(
            conns > 0 && conns < total_requests,
            "expected pooled agent to reuse TCP connections: accepted {conns} for {total_requests} requests"
        );
    }

    /// Benchmarks cold-cache AniList loads (unpooled `ureq::get` vs shared `agent()`).
    /// Run with: `cargo test --manifest-path code/src-tauri/Cargo.toml --lib image_cache::tests::benchmark_cold_cache_anilist_loads -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn benchmark_cold_cache_anilist_loads() {
        use std::time::Instant;

        let urls: Vec<String> = (0..12)
            .map(|i| {
                format!(
                    "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx154587-qQTzQnEJJ3oB.jpg?bench={i}"
                )
            })
            .collect();

        // Baseline: unpooled ureq::get (fresh agent/TLS handshake per request).
        let t0 = Instant::now();
        for url in &urls {
            let mut bytes = Vec::new();
            ureq::get(url)
                .timeout(Duration::from_secs(20))
                .call()
                .unwrap()
                .into_reader()
                .take(MAX_IMAGE + 1)
                .read_to_end(&mut bytes)
                .unwrap();
            assert!(!bytes.is_empty());
        }
        let unpooled = t0.elapsed();

        // Optimized: shared pooled agent() via get_or_fetch into a cold cache dir.
        let dir = test_dir("bench-pooled");
        let t1 = Instant::now();
        for url in &urls {
            let bytes = get_or_fetch(&dir, url, fetch_remote).unwrap();
            assert!(!bytes.is_empty());
        }
        let pooled = t1.elapsed();
        let _ = fs::remove_dir_all(&dir);

        println!(
            "Cold-cache {} AniList URLs: unpooled={:?}, pooled={:?}",
            urls.len(),
            unpooled,
            pooled
        );
    }
}
