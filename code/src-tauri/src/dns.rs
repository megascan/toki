//! Stream hosts resolved over Cloudflare DNS-over-HTTPS.
//!
//! DNS filters (NextDNS, Pi-hole, AdGuard…) often block the CDNs scrapers
//! hand out, answering with a block page whose TLS cert can't verify. Toki
//! resolves stream traffic itself — ani-cli's curl via `--doh-url`, the HLS
//! proxy via a ureq resolver — and falls back to the system resolver if DoH
//! fails. Everything else in the app keeps using system DNS.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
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

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    let is_this_network = a == 0; // 0.0.0.0/8 (includes 0.0.0.0 unspecified)
    let is_cgnat = a == 100 && (b & 0xc0) == 64; // 100.64.0.0/10
    let is_reserved = a >= 240; // 240.0.0.0/4 (includes 255.255.255.255 broadcast)
    !(is_this_network
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || is_cgnat
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || is_reserved)
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    // Handles both IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96).
    if let Some(v4) = ip.to_ipv4() {
        return is_public_ipv4(v4);
    }
    let segs = ip.segments();
    let is_ula = (segs[0] & 0xfe00) == 0xfc00; // fc00::/7
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80; // fe80::/10
    let is_site_local = (segs[0] & 0xffc0) == 0xfec0; // fec0::/10
    let is_documentation = segs[0] == 0x2001 && segs[1] == 0x0db8; // 2001:db8::/32
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_ula
        || is_link_local
        || is_site_local
        || is_documentation)
}

/// Returns true only if `ip` is a globally routable public IP address.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

/// Returns true for local/internal hostnames that should never be fetched by the stream proxy.
pub fn is_blocked_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h.is_empty()
        || h == "localhost"
        || h.ends_with(".localhost")
        || h == "local"
        || h.ends_with(".local")
        || h == "internal"
        || h.ends_with(".internal")
}

fn filter_public_addrs(addrs: Vec<SocketAddr>) -> io::Result<Vec<SocketAddr>> {
    if addrs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            "no resolved addresses",
        ));
    }
    if let Some(bad) = addrs.iter().find(|a| !is_public_ip(a.ip())) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("blocked non-public address: {}", bad.ip()),
        ));
    }
    Ok(addrs)
}

/// ureq resolver: DoH for names, system resolver for public IPs or on failure.
/// Rejects any resolution containing a non-public IP address.
fn resolve(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    if let Some((host, port)) = netloc.rsplit_once(':') {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if is_blocked_host(bare) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("blocked non-public host: {bare}"),
            ));
        }
        if let Ok(ip) = bare.parse::<IpAddr>() {
            if !is_public_ip(ip) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("blocked non-public address: {ip}"),
                ));
            }
            if let Ok(port) = port.parse::<u16>() {
                return Ok(vec![SocketAddr::new(ip, port)]);
            }
        } else if let Ok(port) = port.parse::<u16>() {
            if let Ok(ips) = doh_lookup(bare) {
                let addrs = ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect();
                return filter_public_addrs(addrs);
            }
        }
    }
    let addrs: Vec<SocketAddr> = netloc.to_socket_addrs()?.collect();
    filter_public_addrs(addrs)
}

/// Agent for stream traffic (playlists, segments).
/// Redirects are disabled here so `stream_proxy::fetch_upstream` can validate every hop.
pub fn stream_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().resolver(resolve).redirects(0).build())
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
        for blocked in [
            "127.0.0.1:80",
            "[::1]:80",
            "[::ffff:127.0.0.1]:80",
            "localhost:80",
            "LOCALHOST.:80",
            "foo.local:80",
            "metadata.google.internal:80",
            "169.254.169.254:80",
            "10.0.0.1:80",
            "172.16.0.1:80",
            "192.168.1.1:80",
            "100.64.0.1:80",
            "0.0.0.0:80",
            "0.1.2.3:80",
            "[::]:80",
            "[fc00::1]:80",
            "[fd12:3456::1]:80",
            "[fe80::1]:80",
            "255.255.255.255:80",
            "192.0.2.1:80",
            "198.51.100.1:80",
            "203.0.113.1:80",
        ] {
            let err = resolve(blocked).expect_err(&format!("expected {blocked} to be rejected"));
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{blocked}: {err}");
        }

        // Public IP literals still skip DoH and resolve directly.
        assert_eq!(
            resolve("1.1.1.1:443").unwrap(),
            vec!["1.1.1.1:443".parse().unwrap()]
        );
        assert_eq!(
            resolve("[2606:4700:4700::1111]:443").unwrap(),
            vec!["[2606:4700:4700::1111]:443".parse().unwrap()]
        );
    }

    #[test]
    fn filter_rejects_dual_record_with_private_ip() {
        let mixed = vec![
            "1.1.1.1:443".parse().unwrap(),
            "127.0.0.1:443".parse().unwrap(),
        ];
        let err = filter_public_addrs(mixed).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        let public_only = vec![
            "1.1.1.1:443".parse().unwrap(),
            "8.8.8.8:443".parse().unwrap(),
        ];
        assert_eq!(filter_public_addrs(public_only.clone()).unwrap(), public_only);
    }

    #[test]
    #[ignore = "network"]
    fn live_doh() {
        assert!(!doh_lookup("cloudflare.com").unwrap().is_empty());
    }
}
