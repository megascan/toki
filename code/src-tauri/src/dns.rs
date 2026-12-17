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
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Cloudflare's resolver by IP, so reaching it needs no DNS lookup itself.
const DOH_URL: &str = "https://1.1.1.1/dns-query";
const CACHE_TTL: Duration = Duration::from_secs(300);

/// curl names ani-cli 5.1 tries (`dep_ch_failover`), in its order.
const CURL_NAMES: [&str; 5] = ["curl_firefox135", "curl_chrome136", "curl_chrome116", "curl_ff117", "curl"];

pub struct DnsResolver {
    doh_url: String,
    cache: Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>,
    agent: ureq::Agent,
    shim_dir: OnceLock<Option<PathBuf>>,
}

impl Default for DnsResolver {
    fn default() -> Self {
        Self::new(
            DOH_URL,
            ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build(),
        )
    }
}

impl DnsResolver {
    pub fn new(doh_url: impl Into<String>, agent: ureq::Agent) -> Self {
        Self {
            doh_url: doh_url.into(),
            cache: Mutex::new(HashMap::new()),
            agent,
            shim_dir: OnceLock::new(),
        }
    }

    pub fn doh_lookup(&self, host: &str) -> Result<Vec<IpAddr>, String> {
        if let Some((at, ips)) = self.cache.lock().ok().and_then(|c| c.get(host).cloned()) {
            if at.elapsed() < CACHE_TTL {
                return Ok(ips);
            }
        }
        let mut ips = Vec::new();
        for kind in ["A", "AAAA"] {
            let text = self
                .agent
                .get(&self.doh_url)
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
        if let Ok(mut c) = self.cache.lock() {
            c.insert(host.to_string(), (Instant::now(), ips.clone()));
        }
        Ok(ips)
    }

    /// ureq resolver: DoH for names, system resolver for IPs/localhost or on failure.
    pub fn resolve(&self, netloc: &str) -> io::Result<Vec<SocketAddr>> {
        if let Some((host, port)) = netloc.rsplit_once(':') {
            let bare = host.trim_start_matches('[').trim_end_matches(']');
            if let (Ok(port), false) = (port.parse::<u16>(), bare.parse::<IpAddr>().is_ok() || bare == "localhost") {
                if let Ok(ips) = self.doh_lookup(bare) {
                    return Ok(ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect());
                }
            }
        }
        netloc.to_socket_addrs().map(|a| a.collect())
    }

    pub fn build_stream_agent(self: &Arc<Self>) -> ureq::Agent {
        let resolver = Arc::clone(self);
        ureq::AgentBuilder::new()
            .resolver(move |netloc: &str| resolver.resolve(netloc))
            .build()
    }

    fn write_shims(&self, dir: &Path) -> io::Result<()> {
        std::fs::create_dir(dir)?;
        for name in CURL_NAMES {
            let Some(real) = find_on_path(name) else { continue };
            let shim = dir.join(name);
            let body = format!(
                "#!/bin/sh\nexec '{}' --doh-url {} \"$@\"\n",
                real.display().to_string().replace('\'', r"'\''"),
                self.doh_url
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

    pub fn ani_cli_path_env(&self) -> Option<std::ffi::OsString> {
        let dir = self.shim_dir.get_or_init(|| {
            let mut tag = [0u8; 8];
            getrandom::fill(&mut tag).ok()?;
            let hex: String = tag.iter().map(|b| format!("{b:02x}")).collect();
            // Random name + create_dir (fails if it exists) so nobody can pre-plant it.
            let dir = std::env::temp_dir().join(format!("toki-doh-{hex}"));
            self.write_shims(&dir).ok().map(|_| dir)
        });
        let dir = dir.as_ref()?;
        let rest = std::env::var_os("PATH").unwrap_or_default();
        std::env::join_paths(std::iter::once(dir.clone()).chain(std::env::split_paths(&rest))).ok()
    }
}

fn default_resolver() -> &'static Arc<DnsResolver> {
    static RESOLVER: OnceLock<Arc<DnsResolver>> = OnceLock::new();
    RESOLVER.get_or_init(|| Arc::new(DnsResolver::default()))
}

/// Agent for stream traffic (playlists, segments).
pub fn stream_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| default_resolver().build_stream_agent())
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// PATH for ani-cli runs: a private dir of curl wrappers that add
/// `--doh-url`, then the real PATH. None (system DNS) if the shims can't be made.
pub fn ani_cli_path_env() -> Option<std::ffi::OsString> {
    default_resolver().ani_cli_path_env()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;
    use tiny_http::{Header, Response, Server};

    #[test]
    fn literals_skip_doh() {
        let resolver = DnsResolver::default();
        assert_eq!(resolver.resolve("127.0.0.1:80").unwrap(), vec!["127.0.0.1:80".parse().unwrap()]);
        assert!(resolver.resolve("[::1]:80").unwrap().iter().all(|a| a.ip().is_loopback()));
    }

    #[test]
    fn live_doh() {
        let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_t = Arc::clone(&hits);
        let srv = Arc::clone(&server);
        let handle = thread::spawn(move || {
            for req in srv.incoming_requests() {
                hits_t.fetch_add(1, Ordering::SeqCst);
                let url = req.url().to_string();
                let body = if url.contains("type=AAAA") {
                    r#"{"Answer":[{"type":28,"data":"2606:2800:220:1:248:1893:25c8:1946"}]}"#
                } else {
                    r#"{"Answer":[{"type":5,"data":"alias.example."},{"type":1,"data":"93.184.216.34"}]}"#
                };
                let mut resp = Response::from_string(body);
                if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"application/dns-json"[..]) {
                    resp.add_header(h);
                }
                let _ = req.respond(resp);
            }
        });

        let resolver = DnsResolver::new(
            format!("http://127.0.0.1:{port}/dns-query"),
            ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build(),
        );
        let ips = resolver.doh_lookup("cloudflare.com").unwrap();
        assert_eq!(
            ips,
            vec![
                "93.184.216.34".parse::<IpAddr>().unwrap(),
                "2606:2800:220:1:248:1893:25c8:1946".parse::<IpAddr>().unwrap(),
            ]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // Cached result does not hit the DoH server again.
        let cached = resolver.doh_lookup("cloudflare.com").unwrap();
        assert_eq!(cached, ips);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // Resolve maps host:port through DoH.
        let addrs = resolver.resolve("cloudflare.com:443").unwrap();
        assert_eq!(addrs.len(), 2);
        assert!(addrs.iter().all(|a| a.port() == 443));

        server.unblock();
        let _ = handle.join();
    }
}
