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

type DnsCache = HashMap<String, (Instant, Vec<IpAddr>)>;

static CACHE: OnceLock<Mutex<DnsCache>> = OnceLock::new();

fn doh_lookup(host: &str) -> Result<Vec<IpAddr>, String> {
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, ips)) = cache.lock().ok().and_then(|c| c.get(host).cloned()) {
        if at.elapsed() < CACHE_TTL {
            return Ok(ips);
        }
    }
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build();
    let mut ips = Vec::new();
    for kind in ["A", "AAAA"] {
        let text = agent
            .get(DOH_URL)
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
    AGENT.get_or_init(|| ureq::AgentBuilder::new().resolver(resolve).build())
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

fn write_shims(dir: &Path) -> io::Result<()> {
    for name in CURL_NAMES {
        let Some(real) = find_on_path(name) else { continue };
        let shim = dir.join(name);
        let body = format!(
            "#!/bin/sh\nexec '{}' --doh-url {DOH_URL} \"$@\"\n",
            real.display().to_string().replace('\'', r"'\''")
        );
        crate::temp_dir::write_private_executable(&shim, body.as_bytes())?;
    }
    Ok(())
}

/// PATH for ani-cli runs: a private dir of curl wrappers that add
/// `--doh-url`, then the real PATH. None (system DNS) if the shims can't be made.
pub fn ani_cli_path_env() -> Option<std::ffi::OsString> {
    static SHIM_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    let dir = SHIM_DIR.get_or_init(|| {
        // Random name + atomic 0o700 create_dir so nobody can pre-plant it.
        let dir = crate::temp_dir::create_private_temp_dir("toki-doh").ok()?;
        match write_shims(&dir) {
            Ok(()) => Some(dir),
            Err(_) => {
                let _ = std::fs::remove_dir_all(&dir);
                None
            }
        }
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
    fn doh_shim_dir_is_private() {
        let dir = crate::temp_dir::create_private_temp_dir("toki-doh").expect("create doh dir");
        write_shims(&dir).expect("write shims");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "expected 0o700 on doh dir, got {mode:o}");
            for ent in std::fs::read_dir(&dir).unwrap().flatten() {
                let smode = ent.metadata().unwrap().permissions().mode() & 0o777;
                assert_eq!(smode, 0o700, "expected 0o700 on shim, got {smode:o}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "network"]
    fn live_doh() {
        assert!(!doh_lookup("cloudflare.com").unwrap().is_empty());
    }
}
