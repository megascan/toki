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

fn doh_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .build()
    })
}

fn doh_query_kind(agent: &ureq::Agent, doh_url: &str, host: &str, kind: &str) -> Result<Vec<IpAddr>, String> {
    let text = agent
        .get(doh_url)
        .query("name", host)
        .query("type", kind)
        .set("Accept", "application/dns-json")
        .call()
        .map_err(|e| format!("DoH {kind}: {e}"))?
        .into_string()
        .map_err(|e| format!("DoH {kind}: {e}"))?;
    let body: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("DoH {kind}: {e}"))?;
    // Answer also carries CNAME records; only addresses parse as IpAddr.
    Ok(body["Answer"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["data"].as_str()?.parse::<IpAddr>().ok())
        .collect())
}

fn doh_lookup_with_url(agent: &ureq::Agent, doh_url: &str, host: &str) -> Result<Vec<IpAddr>, String> {
    let mut ips = Vec::new();
    let mut last_err = None;
    for kind in ["A", "AAAA"] {
        match doh_query_kind(agent, doh_url, host, kind) {
            Ok(found) => ips.extend(found),
            Err(e) => last_err = Some(e),
        }
    }
    if ips.is_empty() {
        return Err(last_err.unwrap_or_else(|| format!("DoH: no address for {host}")));
    }
    Ok(ips)
}

fn doh_lookup(host: &str) -> Result<Vec<IpAddr>, String> {
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, ips)) = cache.lock().ok().and_then(|c| c.get(host).cloned()) {
        if at.elapsed() < CACHE_TTL {
            return Ok(ips);
        }
    }
    let ips = doh_lookup_with_url(doh_agent(), DOH_URL, host)?;
    if let Ok(mut c) = cache.lock() {
        c.insert(host.to_string(), (Instant::now(), ips.clone()));
    }
    Ok(ips)
}

/// ureq resolver: DoH for names, system resolver for IPs/localhost or on failure.
fn resolve(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    if let Some((host, port)) = netloc.rsplit_once(':') {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if let (Ok(port), false) = (port.parse::<u16>(), bare.parse::<IpAddr>().is_ok() || bare == "localhost") {
            if let Ok(ips) = doh_lookup(bare) {
                return Ok(ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect());
            }
        }
    }
    netloc.to_socket_addrs().map(|a| a.collect())
}

/// Agent for stream traffic (playlists, segments).
pub fn stream_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .resolver(resolve)
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(15))
            .build()
    })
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
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn spawn_mock_doh(handler: impl Fn(&str) -> (u16, String) + Send + 'static, expected_requests: usize) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock doh");
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            for _ in 0..expected_requests {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = handler(first_line);
                let reason = if status == 200 { "OK" } else { "Internal Server Error" };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/dns-json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}/dns-query"), handle)
    }

    #[test]
    fn literals_skip_doh() {
        assert_eq!(resolve("127.0.0.1:80").unwrap(), vec!["127.0.0.1:80".parse().unwrap()]);
        assert!(resolve("[::1]:80").unwrap().iter().all(|a| a.ip().is_loopback()));
    }

    #[test]
    fn doh_retains_ipv4_when_aaaa_fails() {
        let (url, handle) = spawn_mock_doh(
            |line| {
                if line.contains("type=A&") || line.contains("type=A ") {
                    (200, r#"{"Answer":[{"data":"1.2.3.4"}]}"#.to_string())
                } else {
                    (500, "upstream failure".to_string())
                }
            },
            2,
        );
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).build();
        let ips = doh_lookup_with_url(&agent, &url, "cdn.example").expect("should keep A record");
        assert_eq!(ips, vec!["1.2.3.4".parse::<IpAddr>().unwrap()]);
        handle.join().unwrap();
    }

    #[test]
    fn doh_retains_ipv6_when_a_fails() {
        let (url, handle) = spawn_mock_doh(
            |line| {
                if line.contains("type=AAAA") {
                    (200, r#"{"Answer":[{"data":"2001:db8::1"}]}"#.to_string())
                } else {
                    (200, "not-json".to_string())
                }
            },
            2,
        );
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).build();
        let ips = doh_lookup_with_url(&agent, &url, "cdn.example").expect("should keep AAAA record");
        assert_eq!(ips, vec!["2001:db8::1".parse::<IpAddr>().unwrap()]);
        handle.join().unwrap();
    }

    #[test]
    fn doh_errors_when_both_a_and_aaaa_fail() {
        let (url, handle) = spawn_mock_doh(|_| (500, "fail".to_string()), 2);
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).build();
        assert!(doh_lookup_with_url(&agent, &url, "cdn.example").is_err());
        handle.join().unwrap();
    }

    #[test]
    #[ignore = "network"]
    fn live_doh() {
        assert!(!doh_lookup("cloudflare.com").unwrap().is_empty());
    }
}
