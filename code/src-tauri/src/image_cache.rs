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
use std::error::Error as StdError;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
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
/// Maximum number of HTTP redirects followed per image fetch.
const MAX_REDIRECTS: usize = 3;
/// Timeout for each outbound HTTP request.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Only re-stamp a hit's mtime (the LRU clock) when it's older than this.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

type FetchResult = Result<Vec<u8>, (u16, String)>;
type InFlightSlot = Arc<(Mutex<Option<FetchResult>>, Condvar)>;

static DIR: OnceLock<PathBuf> = OnceLock::new();
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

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

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || a == 0 // 0.0.0.0/8 ("this network")
        || (a == 100 && (b & 0b1100_0000) == 64) // 100.64.0.0/10 (CGNAT / shared)
        || (a == 192 && b == 0 && ip.octets()[2] == 0) // 192.0.0.0/24 (IETF protocol)
        || (a == 198 && (b & 0b1111_1110) == 18) // 198.18.0.0/15 (benchmarking)
        || a >= 240) // 240.0.0.0/4 (reserved)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    // Deprecated IPv4-compatible IPv6 addresses (::a.b.c.d).
    if let Some(v4) = ip.to_ipv4() {
        return is_public_v4(v4);
    }
    let seg = ip.segments();
    let unique_local = (seg[0] & 0xfe00) == 0xfc00; // fc00::/7
    let link_local = (seg[0] & 0xffc0) == 0xfe80; // fe80::/10
    let documentation = seg[0] == 0x2001 && seg[1] == 0x0db8; // 2001:db8::/32
    !(unique_local || link_local || documentation)
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

/// Custom ureq resolver that rejects loopback, private, link-local, unspecified,
/// and other non-public IP addresses before any TCP connection is opened.
fn resolve_public(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    let addrs: Vec<SocketAddr> = netloc.to_socket_addrs()?.collect();
    if addrs.is_empty() || addrs.iter().any(|addr| !is_public_ip(addr.ip())) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "blocked non-public IP address",
        ));
    }
    Ok(addrs)
}

fn agent_builder() -> ureq::AgentBuilder {
    ureq::AgentBuilder::new().redirects(0).timeout(REQUEST_TIMEOUT)
}

fn image_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| agent_builder().resolver(resolve_public).build())
}

fn is_blocked_address_error(err: &ureq::Transport) -> bool {
    let mut cur: Option<&(dyn StdError + 'static)> = err.source();
    while let Some(source) = cur {
        if let Some(io_err) = source.downcast_ref::<io::Error>() {
            if io_err.kind() == io::ErrorKind::PermissionDenied {
                return true;
            }
        }
        cur = source.source();
    }
    false
}

fn map_ureq_error(err: ureq::Error) -> (u16, String) {
    match err {
        ureq::Error::Status(code, _) => (code, "upstream error".into()),
        ureq::Error::Transport(t) if is_blocked_address_error(&t) => {
            (403, "only public AniList images are cached".into())
        }
        ureq::Error::Transport(_) => (502, "upstream request failed".into()),
    }
}

fn is_image_content_type(content_type: &str) -> bool {
    content_type.get(..6).is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
}

#[derive(Debug)]
enum FetchStep {
    Redirect(Option<String>),
    Image(Vec<u8>),
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn fetch_single_hop(agent: &ureq::Agent, url: &Url) -> Result<FetchStep, (u16, String)> {
    let resp = agent.get(url.as_str()).call().map_err(map_ureq_error)?;
    let status = resp.status();
    if is_redirect_status(status) {
        return Ok(FetchStep::Redirect(resp.header("location").map(str::to_string)));
    }
    if !(200..300).contains(&status) {
        return Err((502, "unexpected upstream response".into()));
    }
    if !is_image_content_type(resp.content_type()) {
        return Err((502, "upstream response is not an image".into()));
    }
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(MAX_IMAGE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| (502, "failed to read image".to_string()))?;
    if bytes.len() as u64 > MAX_IMAGE {
        return Err((502, "image too large".into()));
    }
    Ok(FetchStep::Image(bytes))
}

fn fetch_with<F>(initial_url: &Url, mut request: F) -> FetchResult
where
    F: FnMut(&Url) -> Result<FetchStep, (u16, String)>,
{
    let mut current_url = initial_url.clone();
    let mut visited = vec![current_url.clone()];

    for hops in 0..=MAX_REDIRECTS {
        if !allowed(&current_url) {
            return Err((403, "only AniList images are cached".into()));
        }
        match request(&current_url)? {
            FetchStep::Image(bytes) => return Ok(bytes),
            FetchStep::Redirect(location) => {
                if hops == MAX_REDIRECTS {
                    return Err((502, "too many redirects".into()));
                }
                let Some(location) = location else {
                    return Err((502, "invalid redirect".into()));
                };
                let next_url = current_url
                    .join(&location)
                    .map_err(|_| (502, "invalid redirect".to_string()))?;
                if !allowed(&next_url) {
                    return Err((403, "only AniList images are cached".into()));
                }
                if visited.contains(&next_url) {
                    return Err((502, "redirect loop".into()));
                }
                visited.push(next_url.clone());
                current_url = next_url;
            }
        }
    }

    Err((502, "too many redirects".into()))
}

fn fetch_remote(url: &str) -> FetchResult {
    let parsed = Url::parse(url).map_err(|_| (400, "not a URL".to_string()))?;
    let agent = image_agent();
    fetch_with(&parsed, |hop| fetch_single_hop(agent, hop))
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

/// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
fn get(raw: &str) -> FetchResult {
    let url = Url::parse(raw).map_err(|_| (400, "not a URL".to_string()))?;
    if !allowed(&url) {
        return Err((403, "only AniList images are cached".into()));
    }
    let dir = DIR.get().ok_or((503, "image cache unavailable".to_string()))?;
    get_or_fetch(dir, url.as_str(), fetch_remote)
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
    let (files, _) = DIR.get().map(|d| scan(d)).unwrap_or_default();
    ImageCacheStats {
        bytes: files.iter().map(|f| f.1).sum(),
        files: files.len() as u64,
        max_bytes: MAX_BYTES,
    }
}

#[tauri::command(async)]
pub fn image_cache_clear() -> Result<(), String> {
    let dir = DIR.get().ok_or("image cache unavailable")?;
    for shard in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let _ = fs::remove_dir_all(shard.path());
    }
    Ok(())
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

    #[test]
    fn public_ip_filter_rejects_non_public_addresses() {
        let public = |s: &str| is_public_ip(s.parse().unwrap());
        // Public IPv4 / IPv6
        assert!(public("1.1.1.1"));
        assert!(public("104.18.20.1"));
        assert!(public("2606:4700::1"));
        assert!(public("::ffff:1.1.1.1"));

        // Loopback, private, link-local, unspecified, CGNAT, broadcast, multicast
        for blocked in [
            "127.0.0.1",
            "127.255.255.254",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "255.255.255.255",
            "224.0.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
        ] {
            assert!(!public(blocked), "expected {blocked} to be blocked");
        }
    }

    #[test]
    fn resolve_public_rejects_loopback_and_private_ips() {
        for addr in ["127.0.0.1:443", "[::1]:443", "10.0.0.1:443", "169.254.169.254:443", "0.0.0.0:443"] {
            let err = resolve_public(addr).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "expected PermissionDenied for {addr}");
        }
        let ok = resolve_public("1.1.1.1:443").unwrap();
        assert_eq!(ok, vec!["1.1.1.1:443".parse::<SocketAddr>().unwrap()]);
    }

    #[test]
    fn image_agent_blocks_loopback_with_403() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let url = Url::parse(&format!("http://{addr}/image.jpg")).unwrap();
        let (code, _) = fetch_single_hop(image_agent(), &url).unwrap_err();
        assert_eq!(code, 403);
    }

    #[test]
    fn redirects_to_disallowed_targets_return_403() {
        let start = Url::parse("https://s4.anilist.co/file/cover.jpg").unwrap();
        for location in [
            "https://example.com/evil.jpg",
            "https://anilist.co.evil.com/evil.jpg",
            "//evil.com/evil.jpg",
            "http://s4.anilist.co/file/cover.jpg",
            "https://127.0.0.1/secret.jpg",
            "https://10.0.0.1/internal.jpg",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/secret.jpg",
        ] {
            let mut calls = 0;
            let err = fetch_with(&start, |_| {
                calls += 1;
                Ok(FetchStep::Redirect(Some(location.to_string())))
            })
            .unwrap_err();
            assert_eq!(err.0, 403, "expected 403 for redirect to {location}");
            assert_eq!(calls, 1, "must not follow disallowed redirect to {location}");
        }
    }

    #[test]
    fn valid_https_anilist_redirects_succeed() {
        let start = Url::parse("https://s4.anilist.co/file/old.jpg").unwrap();
        let expected = b"\xFF\xD8\xFFvalid-jpeg".to_vec();
        let mut seen = Vec::new();
        let bytes = fetch_with(&start, |url| {
            seen.push(url.as_str().to_string());
            match url.as_str() {
                "https://s4.anilist.co/file/old.jpg" => Ok(FetchStep::Redirect(Some("/file/mid.jpg".into()))),
                "https://s4.anilist.co/file/mid.jpg" => {
                    Ok(FetchStep::Redirect(Some("https://img.anili.st/final.jpg".into())))
                }
                "https://img.anili.st/final.jpg" => Ok(FetchStep::Image(expected.clone())),
                other => panic!("unexpected hop: {other}"),
            }
        })
        .unwrap();
        assert_eq!(bytes, expected);
        assert_eq!(
            seen,
            vec![
                "https://s4.anilist.co/file/old.jpg",
                "https://s4.anilist.co/file/mid.jpg",
                "https://img.anili.st/final.jpg",
            ]
        );
    }

    #[test]
    fn redirect_loops_and_excess_hops_return_502() {
        let start = Url::parse("https://s4.anilist.co/a.jpg").unwrap();

        // Loop: a -> b -> a
        let err = fetch_with(&start, |url| match url.as_str() {
            "https://s4.anilist.co/a.jpg" => Ok(FetchStep::Redirect(Some("/b.jpg".into()))),
            "https://s4.anilist.co/b.jpg" => Ok(FetchStep::Redirect(Some("/a.jpg".into()))),
            other => panic!("unexpected hop: {other}"),
        })
        .unwrap_err();
        assert_eq!(err.0, 502);

        // Chain exceeding MAX_REDIRECTS (4 redirects)
        let mut hop_num = 0usize;
        let err = fetch_with(&start, |_| {
            hop_num += 1;
            Ok(FetchStep::Redirect(Some(format!("/hop-{hop_num}.jpg"))))
        })
        .unwrap_err();
        assert_eq!(err.0, 502);
        assert_eq!(hop_num, MAX_REDIRECTS + 1);
    }

    #[test]
    fn non_image_and_upstream_errors_do_not_expose_internal_details() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhtml",
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let test_agent = agent_builder().timeout(Duration::from_secs(5)).build();
        let url = Url::parse(&format!("http://{addr}/test")).unwrap();

        // Non-image Content-Type -> 502 with generic message (no "text/html")
        let (code, msg) = fetch_single_hop(&test_agent, &url).unwrap_err();
        assert_eq!(code, 502);
        assert!(!msg.contains("text/html"), "error leaked content-type: {msg}");

        // 302 with redirects(0) -> returned as FetchStep::Redirect, not auto-followed
        match fetch_single_hop(&test_agent, &url).unwrap() {
            FetchStep::Redirect(loc) => assert_eq!(loc.as_deref(), Some("http://127.0.0.1/other")),
            FetchStep::Image(_) => panic!("expected redirect step"),
        }

        // 404 upstream error -> generic message
        let (code, msg) = fetch_single_hop(&test_agent, &url).unwrap_err();
        assert_eq!(code, 404);
        assert!(!msg.contains("application/json"), "error leaked content-type: {msg}");

        server.join().unwrap();
    }

    fn test_dir(name: &str) -> PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("toki-img-{name}-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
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
        let pooled = agent_builder().build();
        let total_requests = 6;
        for i in 0..total_requests {
            let url = format!("http://{addr}/img/{i}.jpg");
            let bytes = get_or_fetch(&dir, &url, |u| match fetch_single_hop(&pooled, &Url::parse(u).unwrap())? {
                FetchStep::Image(b) => Ok(b),
                FetchStep::Redirect(_) => Err((502, "unexpected redirect".into())),
            })
            .unwrap();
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
