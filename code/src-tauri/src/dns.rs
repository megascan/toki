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

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || a == 0
        || (a == 100 && (b & 0b1100_0000) == 64)
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let seg = ip.segments();
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg[0] & 0xfe00) == 0xfc00
        || (seg[0] & 0xffc0) == 0xfe80
        || (seg[0] & 0xffc0) == 0xfec0
        || (seg[0] == 0x2001 && seg[1] == 0x0db8)
        || (seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0))
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => is_public_v4(v4),
            None => is_public_v6(v6),
        },
    }
}

#[cfg(test)]
static ALLOWED_LOOPBACK_PORTS: OnceLock<Mutex<Vec<u16>>> = OnceLock::new();

#[cfg(test)]
pub(crate) struct AllowLoopbackPortGuard(u16);

#[cfg(test)]
impl Drop for AllowLoopbackPortGuard {
    fn drop(&mut self) {
        if let Some(ports) = ALLOWED_LOOPBACK_PORTS.get() {
            if let Ok(mut guard) = ports.lock() {
                if let Some(pos) = guard.iter().position(|&p| p == self.0) {
                    guard.remove(pos);
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn allow_loopback_port_for_test(port: u16) -> AllowLoopbackPortGuard {
    let ports = ALLOWED_LOOPBACK_PORTS.get_or_init(Default::default);
    ports.lock().unwrap_or_else(|e| e.into_inner()).push(port);
    AllowLoopbackPortGuard(port)
}

#[cfg(test)]
pub(crate) fn is_loopback_port_allowed_for_test(port: u16) -> bool {
    ALLOWED_LOOPBACK_PORTS
        .get()
        .and_then(|ports| ports.lock().ok())
        .map(|guard| guard.contains(&port))
        .unwrap_or(false)
}

fn is_allowed_addr(ip: IpAddr, #[allow(unused_variables)] port: u16) -> bool {
    if is_public_ip(ip) {
        return true;
    }
    #[cfg(test)]
    if ip.is_loopback() && is_loopback_port_allowed_for_test(port) {
        return true;
    }
    false
}

fn is_localhost(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "localhost" || lower.ends_with(".localhost")
}

/// ureq resolver: DoH for public names, system resolver fallback, blocking non-public IPs.
fn resolve(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    if let Some((host, port_str)) = netloc.rsplit_once(':') {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if is_localhost(bare) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("blocked host: {bare}"),
            ));
        }
        if let Ok(port) = port_str.parse::<u16>() {
            if let Ok(ip) = bare.parse::<IpAddr>() {
                return if is_allowed_addr(ip, port) {
                    Ok(vec![SocketAddr::new(ip, port)])
                } else {
                    Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!("blocked non-public address: {ip}"),
                    ))
                };
            }
            if let Ok(ips) = doh_lookup(bare) {
                let addrs: Vec<SocketAddr> = ips
                    .into_iter()
                    .filter(|&ip| is_allowed_addr(ip, port))
                    .map(|ip| SocketAddr::new(ip, port))
                    .collect();
                return if addrs.is_empty() {
                    Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!("blocked non-public address for {bare}"),
                    ))
                } else {
                    Ok(addrs)
                };
            }
        }
    }
    let addrs: Vec<SocketAddr> = netloc
        .to_socket_addrs()?
        .filter(|a| is_allowed_addr(a.ip(), a.port()))
        .collect();
    if addrs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("blocked non-public address for {netloc}"),
        ));
    }
    Ok(addrs)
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
        assert_eq!(resolve("1.1.1.1:443").unwrap(), vec!["1.1.1.1:443".parse().unwrap()]);
        assert_eq!(
            resolve("[2606:4700:4700::1111]:443").unwrap(),
            vec!["[2606:4700:4700::1111]:443".parse().unwrap()]
        );
    }

    #[test]
    fn is_public_ip_filters_non_public_ranges() {
        for public in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "::ffff:1.1.1.1"] {
            assert!(is_public_ip(public.parse().unwrap()), "expected public: {public}");
        }
        for blocked in [
            "127.0.0.1",
            "127.255.255.254",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.254",
            "0.0.0.0",
            "0.1.2.3",
            "224.0.0.1",
            "255.255.255.255",
            "192.0.2.1",
            "198.51.100.1",
            "203.0.113.1",
            "198.18.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::1",
            "2001:db8::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:100.64.0.1",
        ] {
            assert!(!is_public_ip(blocked.parse().unwrap()), "expected blocked: {blocked}");
        }
    }

    #[test]
    fn resolve_blocks_localhost_and_non_public_literals() {
        for target in [
            "127.0.0.1:80",
            "[::1]:80",
            "[::ffff:127.0.0.1]:80",
            "10.0.0.1:80",
            "192.168.1.1:80",
            "169.254.169.254:80",
            "100.64.0.1:80",
            "localhost:80",
            "LOCALHOST.:80",
            "sub.localhost:80",
        ] {
            let err = resolve(target).expect_err(&format!("expected {target} to be blocked"));
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "target={target} err={err}");
        }
    }

    #[test]
    #[ignore = "network"]
    fn live_doh() {
        assert!(!doh_lookup("cloudflare.com").unwrap().is_empty());
    }
}
