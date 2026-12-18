//! Stream hosts resolved over Cloudflare DNS-over-HTTPS.
//!
//! DNS filters (NextDNS, Pi-hole, AdGuard…) often block the CDNs scrapers
//! hand out, answering with a block page whose TLS cert can't verify. Toki
//! resolves stream traffic itself — ani-cli's curl via `--doh-url`, the HLS
//! proxy via a ureq resolver — and falls back to the system resolver if DoH
//! fails. Everything else in the app keeps using system DNS.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Cloudflare's resolver by IP, so reaching it needs no DNS lookup itself.
const DOH_URL: &str = "https://1.1.1.1/dns-query";
const CACHE_TTL: Duration = Duration::from_secs(300);

/// curl names ani-cli 5.1 tries (`dep_ch_failover`), in its order.
const CURL_NAMES: [&str; 5] = ["curl_firefox135", "curl_chrome136", "curl_chrome116", "curl_ff117", "curl"];

static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>> = OnceLock::new();

fn doh_lookup(host: &str) -> Result<Vec<IpAddr>, String> {
    let cache = CACHE.get_or_init(Default::default);
    doh_lookup_with(host, DOH_URL, cache, Duration::from_secs(5))
}

fn doh_lookup_with(
    host: &str,
    doh_url: &str,
    cache: &Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>,
    timeout: Duration,
) -> Result<Vec<IpAddr>, String> {
    if let Some((at, ips)) = cache.lock().ok().and_then(|c| c.get(host).cloned()) {
        if at.elapsed() < CACHE_TTL {
            return Ok(ips);
        }
    }
    let agent = ureq::AgentBuilder::new().timeout(timeout).build();
    let mut ips = Vec::new();
    for kind in ["A", "AAAA"] {
        let text = agent
            .get(doh_url)
            .query("name", host)
            .query("type", kind)
            .set("Accept", "application/dns-json")
            .call()
            .map_err(|e| format!("DoH: {e}"))?
            .into_string()
            .map_err(|e| format!("DoH: {e}"))?;
        let body: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("DoH: {e}"))?;
        // Answer also carries CNAME records; only addresses parse as IpAddr.
        ips.extend(
            body["Answer"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|a| a["data"].as_str()?.parse::<IpAddr>().ok()),
        );
    }
    if ips.is_empty() {
        return Err(format!("DoH: no address for {host}"));
    }
    if let Ok(mut c) = cache.lock() {
        c.insert(host.to_string(), (Instant::now(), ips.clone()));
    }
    Ok(ips)
}

/// ureq resolver: DoH for names, system resolver for IPs/localhost or on failure.
fn resolve(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    let cache = CACHE.get_or_init(Default::default);
    resolve_with(netloc, DOH_URL, cache, Duration::from_secs(5))
}

fn resolve_with(
    netloc: &str,
    doh_url: &str,
    cache: &Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>,
    timeout: Duration,
) -> io::Result<Vec<SocketAddr>> {
    if let Some((host, port)) = netloc.rsplit_once(':') {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if let (Ok(port), false) = (port.parse::<u16>(), bare.parse::<IpAddr>().is_ok() || bare == "localhost") {
            if let Ok(ips) = doh_lookup_with(bare, doh_url, cache, timeout) {
                return Ok(ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect());
            }
        }
    }
    netloc.to_socket_addrs().map(|a| a.collect())
}

/// Agent for stream traffic (playlists, segments).
pub fn stream_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().resolver(resolve).build())
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

fn write_shims(dir: &Path) -> io::Result<()> {
    std::fs::create_dir(dir)?;
    for name in CURL_NAMES {
        let Some(real) = find_on_path(name) else { continue };
        let shim = dir.join(name);
        let body = format!(
            "#!/bin/sh\nexec '{}' --doh-url {DOH_URL} \"$@\"\n",
            real.display().to_string().replace('\'', r"'\''")
        );
        std::fs::write(&shim, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// PATH for ani-cli runs: a private dir of curl wrappers that add
/// `--doh-url`, then the real PATH. None (system DNS) if the shims can't be made.
pub fn ani_cli_path_env() -> Option<std::ffi::OsString> {
    static SHIM_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    let dir = SHIM_DIR.get_or_init(|| {
        let mut tag = [0u8; 8];
        getrandom::fill(&mut tag).ok()?;
        let hex: String = tag.iter().map(|b| format!("{b:02x}")).collect();
        // Random name + create_dir (fails if it exists) so nobody can pre-plant it.
        let dir = std::env::temp_dir().join(format!("toki-doh-{hex}"));
        write_shims(&dir).ok().map(|_| dir)
    });
    let dir = dir.as_ref()?;
    let rest = std::env::var_os("PATH").unwrap_or_default();
    std::env::join_paths(std::iter::once(dir.clone()).chain(std::env::split_paths(&rest))).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_skip_doh() {
        assert_eq!(resolve("127.0.0.1:80").unwrap(), vec!["127.0.0.1:80".parse().unwrap()]);
        assert!(resolve("[::1]:80").unwrap().iter().all(|a| a.ip().is_loopback()));
    }

    #[test]
    #[ignore = "network"]
    fn live_doh() {
        assert!(!doh_lookup("cloudflare.com").unwrap().is_empty());
    }

    struct MockDohServer {
        url: String,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        join: Option<std::thread::JoinHandle<()>>,
    }

    impl MockDohServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(tiny_http::Request) + Send + 'static,
        {
            let listener = std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).expect("bind doh");
            let port = listener.local_addr().unwrap().port();
            let server = tiny_http::Server::from_listener(listener, None).expect("doh server");
            let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_t = std::sync::Arc::clone(&stop);
            let join = std::thread::spawn(move || {
                while !stop_t.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(50)) {
                        if req.url() == "/__stop" {
                            let _ = req.respond(tiny_http::Response::from_string("bye"));
                            break;
                        }
                        handler(req);
                    }
                }
            });
            Self {
                url: format!("http://127.0.0.1:{port}/dns-query"),
                stop,
                join: Some(join),
            }
        }
    }

    impl Drop for MockDohServer {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
            let stop_url = self.url.replace("/dns-query", "/__stop");
            let _ = ureq::get(&stop_url).timeout(Duration::from_millis(150)).call();
            if let Some(h) = self.join.take() {
                let _ = h.join();
            }
        }
    }

    #[test]
    fn doh_caches_results_and_ignores_cname_records() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_t = std::sync::Arc::clone(&hits);

        let srv = MockDohServer::start(move |req| {
            hits_t.fetch_add(1, Ordering::SeqCst);
            let url = req.url().to_string();
            let body = if url.contains("type=AAAA") {
                r#"{"Answer":[{"type":28,"data":"2001:db8::1"}]}"#
            } else {
                r#"{"Answer":[{"type":5,"data":"alias.example."},{"type":1,"data":"198.51.100.42"}]}"#
            };
            let _ = req.respond(tiny_http::Response::from_string(body));
        });

        let cache = Mutex::new(HashMap::new());
        let first = doh_lookup_with("cdn.example", &srv.url, &cache, Duration::from_secs(1)).expect("first");
        assert_eq!(
            first,
            vec![
                "198.51.100.42".parse::<IpAddr>().unwrap(),
                "2001:db8::1".parse::<IpAddr>().unwrap(),
            ]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // Second lookup is served from cache with zero additional DoH requests.
        let second = doh_lookup_with("cdn.example", &srv.url, &cache, Duration::from_secs(1)).expect("second");
        assert_eq!(second, first);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn doh_handles_partial_a_without_aaaa_and_partial_aaaa_error() {
        // Case 1: A returns IPv4, AAAA returns empty Answer -> succeeds with IPv4
        let srv_ok = MockDohServer::start(|req| {
            let body = if req.url().contains("type=AAAA") {
                r#"{"Answer":[]}"#
            } else {
                r#"{"Answer":[{"type":1,"data":"203.0.113.7"}]}"#
            };
            let _ = req.respond(tiny_http::Response::from_string(body));
        });
        let cache1 = Mutex::new(HashMap::new());
        let ips = doh_lookup_with("v4only.example", &srv_ok.url, &cache1, Duration::from_secs(1)).expect("v4only");
        assert_eq!(ips, vec!["203.0.113.7".parse::<IpAddr>().unwrap()]);

        // Case 2: A returns IPv4, AAAA returns HTTP 500 -> returns Err and does not cache
        let srv_fail = MockDohServer::start(|req| {
            if req.url().contains("type=AAAA") {
                let _ = req.respond(tiny_http::Response::from_string("err").with_status_code(tiny_http::StatusCode(500)));
            } else {
                let _ = req.respond(tiny_http::Response::from_string(
                    r#"{"Answer":[{"type":1,"data":"203.0.113.7"}]}"#,
                ));
            }
        });
        let cache2 = Mutex::new(HashMap::new());
        let err = doh_lookup_with("partial.example", &srv_fail.url, &cache2, Duration::from_secs(1)).unwrap_err();
        assert!(err.starts_with("DoH:"), "{err}");
        assert!(cache2.lock().unwrap().is_empty());
    }

    #[test]
    fn doh_rejects_malformed_json_and_resolve_falls_back_to_system_resolver() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_t = std::sync::Arc::clone(&hits);

        let srv = MockDohServer::start(move |req| {
            hits_t.fetch_add(1, Ordering::SeqCst);
            let _ = req.respond(tiny_http::Response::from_string("{not valid json"));
        });
        let cache = Mutex::new(HashMap::new());

        // Malformed JSON -> Err
        let err = doh_lookup_with("broken.example", &srv.url, &cache, Duration::from_secs(1)).unwrap_err();
        assert!(err.starts_with("DoH:"), "{err}");
        let after_broken = hits.load(Ordering::SeqCst);
        assert!(after_broken >= 1);

        // IP literals and localhost skip DoH completely (0 additional requests)
        assert_eq!(
            resolve_with("127.0.0.1:443", &srv.url, &cache, Duration::from_millis(200)).unwrap(),
            vec!["127.0.0.1:443".parse::<SocketAddr>().unwrap()]
        );
        assert!(!resolve_with("localhost:443", &srv.url, &cache, Duration::from_millis(200))
            .unwrap()
            .is_empty());
        assert_eq!(hits.load(Ordering::SeqCst), after_broken);

        // Non-localhost name whose DoH lookup fails falls back to system resolver.
        let started = Instant::now();
        let fallback_host = std::fs::read_to_string("/etc/hosts")
            .ok()
            .and_then(|s| {
                s.lines()
                    .filter(|l| !l.trim_start().starts_with('#'))
                    .flat_map(|l| l.split_whitespace().skip(1))
                    .find(|name| *name != "localhost" && name.parse::<IpAddr>().is_err())
                    .map(|s| s.to_string())
            });
        if let Some(host) = fallback_host {
            let addrs = resolve_with(&format!("{host}:8080"), &srv.url, &cache, Duration::from_millis(200))
                .expect("system fallback should resolve /etc/hosts alias");
            assert!(!addrs.is_empty());
            assert!(hits.load(Ordering::SeqCst) > after_broken, "should have tried DoH before fallback");
        } else {
            let res = resolve_with("definitely-nonexistent.invalid:80", &srv.url, &cache, Duration::from_millis(200));
            assert!(res.is_err());
            assert!(hits.load(Ordering::SeqCst) > after_broken);
        }
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
