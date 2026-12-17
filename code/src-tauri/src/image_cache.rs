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
use std::error::Error as StdError;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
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
/// Maximum number of HTTP redirects followed per image fetch.
const MAX_REDIRECTS: usize = 3;
/// Timeout for each outbound HTTP request.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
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

fn image_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(REQUEST_TIMEOUT)
            .resolver(resolve_public)
            .build()
    })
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

fn fetch_with<F>(initial_url: &Url, mut request: F) -> Result<Vec<u8>, (u16, String)>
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

/// Cached bytes for an AniList image URL, downloading on a miss. Err is (HTTP status, reason).
fn get(raw: &str) -> Result<Vec<u8>, (u16, String)> {
    let url = Url::parse(raw).map_err(|_| (400, "not a URL".to_string()))?;
    if !allowed(&url) {
        return Err((403, "only AniList images are cached".into()));
    }
    let dir = DIR.get().ok_or((503, "image cache unavailable".to_string()))?;
    let file = path_for(dir, url.as_str());

    if let Ok(bytes) = fs::read(&file) {
        touch(&file);
        return Ok(bytes);
    }

    let agent = image_agent();
    let bytes = fetch_with(&url, |hop| fetch_single_hop(agent, hop))?;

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

        let test_agent = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(5)).build();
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
}
