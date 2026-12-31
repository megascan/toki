//! Server mode: lets phones and tablets on the same network open Toki in a
//! browser (and add it to their home screen). Off by default.
//!
//! One HTTP port serves three things:
//! - the UI itself (the same frontend the window shows), with a marker that
//!   tells it to talk to this server instead of Tauri;
//! - `/api/*`, a small allowlisted bridge for what a browser can't do alone
//!   (ani-cli resolve, starting the HLS proxy, shared title maps);
//! - `/p/*`, the current stream from stream_proxy, so the phone never needs
//!   the loopback port.
//!
//! Access is by pairing: Settings shows a QR code per profile whose link
//! carries a random key. A paired device acts as that profile — it receives
//! the profile's AniList token — so keys are 128-bit, stored only in
//! `server.json`, and revoked with "Unlink devices". The UI shell and icons
//! are public; everything under `/api` and `/p` needs a key or a stream token.
//!
//! Or by signing in: an unpaired device sees this computer's profiles
//! (`/api/profiles`, names and avatars only) and claims one by proving it's
//! that AniList account (`/api/claim`: a token AniList says belongs to the
//! same user id). That hands it the profile's pairing key. Local profiles
//! have no account to prove, so they can't be claimed.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;

use crate::{player, secrets, stream_proxy};

pub const DEFAULT_PORT: u16 = 7330;
const CONFIG_FILE: &str = "server.json";
const MAX_BODY: u64 = 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_REQUESTS: usize = 64;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(10);
const RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(120);
const REJECT_WRITE_TIMEOUT: Duration = Duration::from_millis(200);
const CLAIM_WINDOW: Duration = Duration::from_secs(60);
const CLAIM_MAX_PER_IP: usize = 10;
const CLAIM_MAX_GLOBAL: usize = 30;
const CLAIM_MAX_TRACKED_IPS: usize = 256;
const CLAIM_MAX_IN_FLIGHT_ANILIST: usize = 4;
const ANILIST_TIMEOUT: Duration = Duration::from_secs(8);
/// Shared with the frontend (lib/player/api.ts).
const PLAYER_STORE: &str = "toki-player-maps.json";
/// Plaintext token fallback (lib/anilist/auth.ts) when no keyring is usable.
const AUTH_STORE: &str = "toki-auth.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedProfile {
    pub id: u64,
    pub name: String,
    pub avatar: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pairing {
    key: String,
    profile: SharedProfile,
    /// Per-profile localStorage (prefs, setup) copied to a new device so it
    /// doesn't ask "what do you like to watch?" again.
    #[serde(default)]
    seed: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    enabled: bool,
    port: u16,
    #[serde(default)]
    pairings: Vec<Pairing>,
}

impl Default for Config {
    fn default() -> Self {
        Config { enabled: false, port: DEFAULT_PORT, pairings: Vec::new() }
    }
}

/// A profile on this computer, as the desktop window last published it
/// (`server_set_profiles`). In memory only: the window re-sends on launch.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostProfile {
    /// AniList user id, or negative for a local profile.
    id: i64,
    name: String,
    avatar: Option<String>,
    local: bool,
    #[serde(default)]
    seed: HashMap<String, String>,
}

#[derive(Clone, Copy)]
struct ServerLimits {
    max_concurrent: usize,
    read_timeout: Duration,
    write_timeout: Duration,
    stream_write_timeout: Duration,
    claim_window: Duration,
    claim_max_per_ip: usize,
    claim_max_global: usize,
    claim_max_tracked_ips: usize,
    claim_max_in_flight_anilist: usize,
}

const DEFAULT_LIMITS: ServerLimits = ServerLimits {
    max_concurrent: MAX_CONCURRENT_REQUESTS,
    read_timeout: REQUEST_READ_TIMEOUT,
    write_timeout: RESPONSE_WRITE_TIMEOUT,
    stream_write_timeout: STREAM_WRITE_TIMEOUT,
    claim_window: CLAIM_WINDOW,
    claim_max_per_ip: CLAIM_MAX_PER_IP,
    claim_max_global: CLAIM_MAX_GLOBAL,
    claim_max_tracked_ips: CLAIM_MAX_TRACKED_IPS,
    claim_max_in_flight_anilist: CLAIM_MAX_IN_FLIGHT_ANILIST,
};

struct ActiveSlot {
    counter: Arc<AtomicUsize>,
}

impl ActiveSlot {
    fn try_acquire(counter: &Arc<AtomicUsize>, limit: usize) -> Option<Self> {
        let mut cur = counter.load(Ordering::Acquire);
        loop {
            if cur >= limit {
                return None;
            }
            match counter.compare_exchange_weak(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return Some(ActiveSlot { counter: Arc::clone(counter) }),
                Err(next) => cur = next,
            }
        }
    }
}

impl Drop for ActiveSlot {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

struct ClaimRateLimiter {
    window: Duration,
    max_per_ip: usize,
    max_global: usize,
    max_tracked_ips: usize,
    global: VecDeque<Instant>,
    per_ip: HashMap<IpAddr, VecDeque<Instant>>,
}

impl ClaimRateLimiter {
    fn new(window: Duration, max_per_ip: usize, max_global: usize, max_tracked_ips: usize) -> Self {
        ClaimRateLimiter {
            window,
            max_per_ip,
            max_global,
            max_tracked_ips,
            global: VecDeque::new(),
            per_ip: HashMap::new(),
        }
    }

    fn prune_queue(queue: &mut VecDeque<Instant>, window: Duration, now: Instant) {
        while let Some(&ts) = queue.front() {
            if now.saturating_duration_since(ts) >= window {
                queue.pop_front();
            } else {
                break;
            }
        }
    }

    fn retry_after_secs(oldest: Option<&Instant>, window: Duration, now: Instant) -> u64 {
        let rem = oldest
            .map(|&ts| window.saturating_sub(now.saturating_duration_since(ts)))
            .unwrap_or(Duration::from_secs(1));
        rem.as_secs().max(1)
    }

    fn check_and_record(&mut self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        Self::prune_queue(&mut self.global, self.window, now);
        self.per_ip.retain(|_, queue| {
            Self::prune_queue(queue, self.window, now);
            !queue.is_empty()
        });

        if self.global.len() >= self.max_global {
            return Err(Self::retry_after_secs(self.global.front(), self.window, now));
        }
        if let Some(queue) = self.per_ip.get(&ip) {
            if queue.len() >= self.max_per_ip {
                return Err(Self::retry_after_secs(queue.front(), self.window, now));
            }
        } else if self.per_ip.len() >= self.max_tracked_ips {
            // Evict the least recently active IP so rotating LAN IPs cannot grow memory unboundedly.
            if let Some(evict_ip) = self
                .per_ip
                .iter()
                .min_by_key(|(_, q)| q.back().copied())
                .map(|(&addr, _)| addr)
            {
                self.per_ip.remove(&evict_ip);
            }
        }

        self.global.push_back(now);
        self.per_ip.entry(ip).or_default().push_back(now);
        Ok(())
    }
}

struct ServerContext {
    bound_port: u16,
    limits: ServerLimits,
    active: Arc<AtomicUsize>,
    claim_limiter: Mutex<ClaimRateLimiter>,
    anilist_in_flight: Arc<AtomicUsize>,
}

impl ServerContext {
    fn new(bound_port: u16, limits: ServerLimits) -> Self {
        ServerContext {
            bound_port,
            limits,
            active: Arc::new(AtomicUsize::new(0)),
            claim_limiter: Mutex::new(ClaimRateLimiter::new(
                limits.claim_window,
                limits.claim_max_per_ip,
                limits.claim_max_global,
                limits.claim_max_tracked_ips,
            )),
            anilist_in_flight: Arc::new(AtomicUsize::new(0)),
        }
    }
}

struct Running {
    port: u16,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
    #[cfg(test)]
    active: Arc<AtomicUsize>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the blocking accept() call so the accept thread exits promptly.
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(200),
        );
        if let Some(h) = self.join.take() {
            let _ = h.join();
        }
    }
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static CONFIG: Mutex<Option<Config>> = Mutex::new(None);
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static PROFILES: Mutex<Vec<HostProfile>> = Mutex::new(Vec::new());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    enabled: bool,
    running: bool,
    port: u16,
    /// `http://<lan-ip>:<port>` while running (None when no network is up).
    address: Option<String>,
    error: Option<String>,
}

// ─── Config ─────────────────────────────────────────────────────────────────

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(CONFIG_FILE))
}

fn load_config(app: &AppHandle) -> Config {
    config_path(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, cfg: &Config) -> Result<(), String> {
    let path = config_path(app).ok_or("no config directory")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("config dir: {e}"))?;
    }
    let body = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    // Holds pairing keys: owner-only where the OS lets us say so.
    write_private(&path, &body).map_err(|e| format!("save {CONFIG_FILE}: {e}"))
}

#[cfg(unix)]
fn write_private(path: &PathBuf, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(body)
}

#[cfg(not(unix))]
fn write_private(path: &PathBuf, body: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, body)
}

fn with_config<T>(f: impl FnOnce(&mut Config) -> T) -> T {
    let mut slot = CONFIG.lock().unwrap_or_else(|e| e.into_inner());
    let cfg = slot.get_or_insert_with(|| APP.get().map(load_config).unwrap_or_default());
    f(cfg)
}

fn new_key() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("pairing key: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// Constant-time, so response timing can't be used to guess a key.
fn same_key(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn pairing_for(key: &str) -> Option<Pairing> {
    if key.is_empty() {
        return None;
    }
    with_config(|c| c.pairings.iter().find(|p| same_key(&p.key, key)).cloned())
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

/// The address other devices reach this machine at: the source IP of the
/// default route (UDP connect sends nothing).
fn lan_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("10.255.255.255:9").or_else(|_| s.connect("8.8.8.8:80")).ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

fn spawn_http_server(listener: TcpListener, limits: ServerLimits) -> Result<Running, String> {
    let port = listener
        .local_addr()
        .map_err(|e| format!("server addr: {e}"))?
        .port();
    let stop = Arc::new(AtomicBool::new(false));
    let ctx = Arc::new(ServerContext::new(port, limits));
    let accept_stop = Arc::clone(&stop);
    let accept_ctx = Arc::clone(&ctx);
    let join = thread::Builder::new()
        .name("toki-lan-server".into())
        .spawn(move || {
            loop {
                let accepted = listener.accept();
                if accept_stop.load(Ordering::SeqCst) {
                    break;
                }
                match accepted {
                    Ok((mut stream, peer)) => {
                        let Some(slot) = ActiveSlot::try_acquire(&accept_ctx.active, accept_ctx.limits.max_concurrent) else {
                            let _ = stream.set_write_timeout(Some(REJECT_WRITE_TIMEOUT));
                            let reply = Reply::error(503, "Server is busy. Try again shortly.").with_retry_after(1);
                            let _ = write_http_response(&mut stream, &reply, false);
                            continue;
                        };
                        let req_ctx = Arc::clone(&accept_ctx);
                        // `slot` moves into the closure and drops automatically on spawn failure or exit.
                        let _ = thread::Builder::new()
                            .name("toki-lan-req".into())
                            .spawn(move || {
                                let _slot = slot;
                                handle_connection(stream, Some(peer), &req_ctx);
                            });
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        })
        .map_err(|e| format!("spawn server thread: {e}"))?;
    Ok(Running {
        port,
        stop,
        join: Some(join),
        #[cfg(test)]
        active: Arc::clone(&ctx.active),
    })
}

fn start(port: u16) -> Result<(), String> {
    let mut slot = RUNNING.lock().map_err(|_| "server lock poisoned")?;
    if slot.as_ref().is_some_and(|r| r.port == port) {
        return Ok(());
    }
    *slot = None;
    let listener = TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            format!("Port {port} is already in use — pick another.")
        } else {
            format!("Couldn't open port {port}: {e}")
        }
    })?;
    let running = spawn_http_server(listener, DEFAULT_LIMITS)?;
    *slot = Some(running);
    println!("toki: server mode on port {port}");
    Ok(())
}

fn stop() {
    if let Ok(mut slot) = RUNNING.lock() {
        *slot = None;
    }
}

fn apply(cfg_enabled: bool, port: u16) {
    let result = if cfg_enabled {
        start(port)
    } else {
        stop();
        Ok(())
    };
    let mut err = LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner());
    *err = result.err();
    if let Some(e) = err.as_ref() {
        eprintln!("toki: server mode: {e}");
    }
}

/// Called from `setup()`: remember the app handle and resume server mode.
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let (enabled, port) = with_config(|c| (c.enabled, c.port));
    if enabled {
        apply(true, port);
    }
}

fn status() -> ServerStatus {
    let (enabled, port) = with_config(|c| (c.enabled, c.port));
    let running = RUNNING.lock().map(|r| r.is_some()).unwrap_or(false);
    ServerStatus {
        enabled,
        running,
        port,
        address: running.then(lan_ip).flatten().map(|ip| format!("http://{ip}:{port}")),
        error: LAST_ERROR.lock().ok().and_then(|e| e.clone()),
    }
}

// ─── Commands (desktop window only) ─────────────────────────────────────────

#[tauri::command]
pub fn server_status() -> ServerStatus {
    status()
}

#[tauri::command(async)]
pub fn server_configure(app: AppHandle, enabled: bool, port: Option<u16>) -> Result<ServerStatus, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    if port < 1024 {
        return Err("Use a port from 1024 to 65535.".into());
    }
    let cfg = with_config(|c| {
        c.enabled = enabled;
        c.port = port;
        c.clone()
    });
    save_config(&app, &cfg)?;
    apply(enabled, port);
    Ok(status())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairLink {
    /// Open this on the phone (also what the QR code encodes).
    url: String,
}

/// The pairing link for a profile, creating its key on first use. Refreshes
/// the name/avatar/seed a newly paired device starts from.
#[tauri::command(async)]
pub fn server_pair(
    app: AppHandle,
    profile: SharedProfile,
    seed: HashMap<String, String>,
) -> Result<PairLink, String> {
    let address = status().address.ok_or("Server mode isn't running, or this computer has no network.")?;
    let key = new_key()?;
    let cfg = with_config(|c| {
        match c.pairings.iter_mut().find(|p| p.profile.id == profile.id) {
            Some(p) => {
                p.profile = profile.clone();
                p.seed = seed.clone();
            }
            None => c.pairings.push(Pairing { key, profile: profile.clone(), seed: seed.clone() }),
        }
        c.clone()
    });
    save_config(&app, &cfg)?;
    let key = cfg.pairings.iter().find(|p| p.profile.id == profile.id).map(|p| p.key.clone()).unwrap_or_default();
    Ok(PairLink { url: format!("{address}/?key={key}") })
}

/// The window's profile list (and each one's prefs seed), for unpaired devices to pick from.
#[tauri::command]
pub fn server_set_profiles(profiles: Vec<HostProfile>) {
    *PROFILES.lock().unwrap_or_else(|e| e.into_inner()) = profiles;
}

/// The pairing key for a profile, creating its pairing on first use.
fn ensure_pairing(profile: SharedProfile, seed: HashMap<String, String>) -> Result<String, String> {
    let new = new_key()?;
    let cfg = with_config(|c| {
        if !c.pairings.iter().any(|p| p.profile.id == profile.id) {
            c.pairings.push(Pairing { key: new, profile: profile.clone(), seed });
        }
        c.clone()
    });
    if let Some(app) = APP.get() {
        save_config(app, &cfg)?;
    }
    Ok(cfg.pairings.iter().find(|p| p.profile.id == profile.id).map(|p| p.key.clone()).unwrap_or_default())
}

/// Revoke every device paired to this profile (the next link gets a new key).
#[tauri::command(async)]
pub fn server_unpair(app: AppHandle, profile_id: u64) -> Result<(), String> {
    let cfg = with_config(|c| {
        c.pairings.retain(|p| p.profile.id != profile_id);
        c.clone()
    });
    save_config(&app, &cfg)
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

struct Reply {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    cache: &'static str,
    retry_after: Option<u64>,
}

impl Reply {
    fn json(status: u16, v: &Value) -> Self {
        Reply {
            status,
            content_type: "application/json".into(),
            body: serde_json::to_vec(v).unwrap_or_default(),
            cache: "no-store",
            retry_after: None,
        }
    }
    fn error(status: u16, msg: impl Into<String>) -> Self {
        Reply::json(status, &json!({ "error": msg.into() }))
    }
    fn with_retry_after(mut self, secs: u64) -> Self {
        self.retry_after = Some(secs.max(1));
        self
    }
}

struct HttpRequest {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    remote_addr: Option<SocketAddr>,
    stream: TcpStream,
    leftover: Vec<u8>,
    leftover_pos: usize,
    read_timeout: Duration,
}

fn header(req: &HttpRequest, name: &str) -> Option<String> {
    req.headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.clone())
}

fn query_param(query: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        206 => "Partial Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

fn write_http_response(stream: &mut TcpStream, reply: &Reply, head_only: bool) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nCache-Control: {}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Length: {}\r\nConnection: close\r\n",
        reply.status,
        status_reason(reply.status),
        reply.content_type,
        reply.cache,
        reply.body.len(),
    );
    if let Some(secs) = reply.retry_after {
        head.push_str(&format!("Retry-After: {secs}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    if !head_only && !reply.body.is_empty() {
        stream.write_all(&reply.body)?;
    }
    stream.flush()
}

fn read_chunk_with_deadline(stream: &mut TcpStream, buf: &mut [u8], deadline: Instant) -> std::io::Result<usize> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(std::io::Error::new(ErrorKind::TimedOut, "read deadline exceeded"));
        }
        let rem = deadline.saturating_duration_since(now);
        let _ = stream.set_read_timeout(Some(rem));
        match stream.read(buf) {
            Ok(n) => return Ok(n),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_request_head(
    mut stream: TcpStream,
    peer: Option<SocketAddr>,
    read_timeout: Duration,
) -> Result<Option<HttpRequest>, (TcpStream, Reply)> {
    let deadline = Instant::now() + read_timeout;
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err((stream, Reply::error(431, "request headers too large")));
        }
        let max_read = (MAX_HEADER_BYTES - buf.len()).min(tmp.len());
        match read_chunk_with_deadline(&mut stream, &mut tmp[..max_read], deadline) {
            Ok(0) => {
                if buf.is_empty() {
                    return Ok(None);
                }
                return Err((stream, Reply::error(400, "incomplete request")));
            }
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Err((stream, Reply::error(408, "request timeout")));
            }
            Err(_) => return Ok(None),
        }
    };

    let head_str = match std::str::from_utf8(&buf[..header_end]) {
        Ok(s) => s,
        Err(_) => return Err((stream, Reply::error(400, "invalid headers"))),
    };
    let mut lines = head_str.split("\r\n");
    let Some(request_line) = lines.next() else {
        return Err((stream, Reply::error(400, "missing request line")));
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(url), Some(version)) = (parts.next(), parts.next(), parts.next()) else {
        return Err((stream, Reply::error(400, "bad request line")));
    };
    if !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return Err((stream, Reply::error(400, "unsupported HTTP version")));
    }

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err((stream, Reply::error(400, "malformed header")));
        };
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }

    let leftover = buf[header_end + 4..].to_vec();
    Ok(Some(HttpRequest {
        method: method.to_ascii_uppercase(),
        url: url.to_string(),
        headers,
        remote_addr: peer,
        stream,
        leftover,
        leftover_pos: 0,
        read_timeout,
    }))
}

fn single_host_header(req: &HttpRequest) -> Option<String> {
    let mut hosts = req
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("Host"));
    let (_, first) = hosts.next()?;
    if hosts.next().is_some() {
        return None;
    }
    Some(first.clone())
}

fn is_allowed_ip(ip: IpAddr, lan: Option<IpAddr>) -> bool {
    if lan.is_some_and(|l| l == ip) {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // unique local (fc00::/7)
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local (fe80::/10)
        }
    }
}

fn port_matches(port_str: Option<&str>, bound_port: u16) -> bool {
    match port_str {
        None => bound_port == 80,
        Some(p) => {
            !p.is_empty()
                && !p.starts_with('0')
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u16>() == Ok(bound_port)
        }
    }
}

fn is_allowed_host_with_lan(host: &str, bound_port: u16, lan: Option<IpAddr>) -> bool {
    if host.is_empty()
        || host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '@' | '/' | '\\' | '?' | '#'))
    {
        return false;
    }

    if let Some(rest) = host.strip_prefix('[') {
        let Some((ipv6_str, after)) = rest.split_once(']') else {
            return false;
        };
        let port_str = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        };
        if !port_matches(port_str, bound_port) {
            return false;
        }
        return ipv6_str
            .parse::<std::net::Ipv6Addr>()
            .is_ok_and(|v6| is_allowed_ip(IpAddr::V6(v6), lan));
    }

    if host.contains('[') || host.contains(']') {
        return false;
    }

    let (host_part, port_str) = match host.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host, None),
    };
    if !port_matches(port_str, bound_port) {
        return false;
    }

    if host_part.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host_part
        .parse::<std::net::Ipv4Addr>()
        .is_ok_and(|v4| is_allowed_ip(IpAddr::V4(v4), lan))
}

fn is_allowed_host(host: &str, bound_port: u16) -> bool {
    is_allowed_host_with_lan(host, bound_port, lan_ip())
}

fn handle_connection(stream: TcpStream, peer: Option<SocketAddr>, ctx: &ServerContext) {
    let _ = stream.set_read_timeout(Some(ctx.limits.read_timeout));
    let _ = stream.set_write_timeout(Some(ctx.limits.write_timeout));

    let mut req = match parse_request_head(stream, peer, ctx.limits.read_timeout) {
        Ok(Some(req)) => req,
        Ok(None) => return,
        Err((mut stream, reply)) => {
            let _ = write_http_response(&mut stream, &reply, false);
            return;
        }
    };

    let head_only = req.method == "HEAD";
    let is_stream_proxy = req.url.starts_with("/p/");
    let reply = handle(&mut req, ctx);

    if is_stream_proxy {
        // Streaming responses can carry multi-megabyte media segments over slow Wi-Fi.
        let _ = req.stream.set_write_timeout(Some(ctx.limits.stream_write_timeout));
    }
    let _ = write_http_response(&mut req.stream, &reply, head_only);
}

fn handle(req: &mut HttpRequest, ctx: &ServerContext) -> Reply {
    let url = req.url.clone();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let path = path.to_string();
    let query = query.to_string();

    // Reject missing, duplicate, malformed, or unexpected Host headers (DNS rebinding protection).
    match single_host_header(req).filter(|h| is_allowed_host(h, ctx.bound_port)) {
        None => Reply::error(403, "invalid host"),
        // The phone reached us by this validated name; URLs we hand back use it too.
        Some(host) => {
            if let Some(rest) = path.strip_prefix("/p/") {
                let r = stream_proxy::lan_reply(&format!("/{rest}?{query}"), &format!("http://{host}/p"));
                Reply {
                    status: r.status,
                    content_type: r.content_type.unwrap_or_else(|| "text/plain".into()),
                    body: r.body,
                    cache: "no-store",
                    retry_after: None,
                }
            } else if path == "/api/profiles" {
                Reply::json(200, &host_profiles())
            } else if path == "/api/claim" {
                claim(req, ctx)
            } else if path.starts_with("/api/") {
                match header(req, "X-Toki-Key").and_then(|k| pairing_for(&k)) {
                    None => Reply::error(401, "This device isn't paired with Toki."),
                    Some(pairing) => api(req, &path, &host, &pairing),
                }
            } else if path == "/manifest.webmanifest" {
                manifest(query_param(&query, "key").as_deref())
            } else if req.method == "GET" || req.method == "HEAD" {
                asset(&path)
            } else {
                Reply::error(405, "method not allowed")
            }
        }
    }
}

fn read_body_bytes(req: &mut HttpRequest, buf: &mut [u8], deadline: Instant) -> std::io::Result<usize> {
    if req.leftover_pos < req.leftover.len() {
        let avail = &req.leftover[req.leftover_pos..];
        let n = avail.len().min(buf.len());
        buf[..n].copy_from_slice(&avail[..n]);
        req.leftover_pos += n;
        return Ok(n);
    }
    read_chunk_with_deadline(&mut req.stream, buf, deadline)
}

fn read_exact_bounded(req: &mut HttpRequest, len: usize, deadline: Instant) -> Result<Vec<u8>, Reply> {
    let mut out = vec![0u8; len];
    let mut read = 0;
    while read < len {
        match read_body_bytes(req, &mut out[read..], deadline) {
            Ok(0) => return Err(Reply::error(400, "incomplete body")),
            Ok(n) => read += n,
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Err(Reply::error(408, "request timeout"));
            }
            Err(_) => return Err(Reply::error(400, "bad body")),
        }
    }
    Ok(out)
}

fn read_line_crlf(req: &mut HttpRequest, max_len: usize, deadline: Instant) -> Result<String, Reply> {
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if line.len() > max_len {
            return Err(Reply::error(400, "bad chunked body"));
        }
        match read_body_bytes(req, &mut byte, deadline) {
            Ok(0) => return Err(Reply::error(400, "incomplete body")),
            Ok(_) => {
                line.push(byte[0]);
                if line.ends_with(b"\r\n") {
                    line.truncate(line.len() - 2);
                    return String::from_utf8(line).map_err(|_| Reply::error(400, "bad chunked body"));
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Err(Reply::error(408, "request timeout"));
            }
            Err(_) => return Err(Reply::error(400, "bad body")),
        }
    }
}

fn read_chunked_body(req: &mut HttpRequest, deadline: Instant) -> Result<Vec<u8>, Reply> {
    let mut out = Vec::new();
    loop {
        let size_line = read_line_crlf(req, 64, deadline)?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| Reply::error(400, "bad chunk size"))?;
        if chunk_len == 0 {
            // Drain trailing headers until empty line.
            loop {
                if read_line_crlf(req, 1024, deadline)?.is_empty() {
                    break;
                }
            }
            return Ok(out);
        }
        if (out.len() as u64).saturating_add(chunk_len as u64) > MAX_BODY {
            return Err(Reply::error(413, "request body too large"));
        }
        let chunk = read_exact_bounded(req, chunk_len, deadline)?;
        out.extend_from_slice(&chunk);
        let crlf = read_exact_bounded(req, 2, deadline)?;
        if crlf != b"\r\n" {
            return Err(Reply::error(400, "bad chunk terminator"));
        }
    }
}

fn read_json(req: &mut HttpRequest) -> Result<Value, Reply> {
    if header(req, "Expect").is_some_and(|v| v.eq_ignore_ascii_case("100-continue")) {
        let _ = req.stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = req.stream.flush();
    }

    let is_chunked = req
        .headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("Transfer-Encoding") && v.to_ascii_lowercase().contains("chunked"));
    let deadline = Instant::now() + req.read_timeout;

    let body = if is_chunked {
        read_chunked_body(req, deadline)?
    } else {
        let mut content_length: Option<u64> = None;
        for (k, v) in &req.headers {
            if k.eq_ignore_ascii_case("Content-Length") {
                let parsed = v
                    .parse::<u64>()
                    .map_err(|_| Reply::error(400, "bad Content-Length"))?;
                if content_length.is_some_and(|prev| prev != parsed) {
                    return Err(Reply::error(400, "conflicting Content-Length"));
                }
                content_length = Some(parsed);
            }
        }
        match content_length {
            None | Some(0) => Vec::new(),
            Some(len) if len > MAX_BODY => return Err(Reply::error(413, "request body too large")),
            Some(len) => read_exact_bounded(req, len as usize, deadline)?,
        }
    };

    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&body).map_err(|e| Reply::error(400, format!("bad JSON: {e}")))
}

/// What an unpaired device may see: who uses this Toki, nothing more.
fn host_profiles() -> Value {
    let list = PROFILES.lock().unwrap_or_else(|e| e.into_inner());
    Value::Array(
        list.iter()
            .map(|p| json!({ "id": p.id, "name": p.name, "avatar": p.avatar, "local": p.local }))
            .collect(),
    )
}

/// Pair this device as a profile, given an AniList token for that account.
fn claim(req: &mut HttpRequest, ctx: &ServerContext) -> Reply {
    if req.method != "POST" {
        return Reply::error(405, "use POST");
    }
    let ip = req
        .remote_addr
        .map(|a| a.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    {
        let mut limiter = ctx.claim_limiter.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(retry_after) = limiter.check_and_record(ip, Instant::now()) {
            return Reply::error(429, "Too many sign-in attempts. Wait a moment and try again.")
                .with_retry_after(retry_after);
        }
    }
    let args = match read_json(req) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (Some(id), Some(token)) = (args["profileId"].as_i64(), args["token"].as_str()) else {
        return Reply::error(400, "needs profileId and token");
    };
    let Some(host) = PROFILES.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|p| p.id == id).cloned() else {
        return Reply::error(404, "That profile isn't on this Toki anymore.");
    };
    if host.local || id <= 0 {
        return Reply::error(403, format!("{} is a local profile, so it only opens on the computer.", host.name));
    }
    let Some(_anilist_slot) = ActiveSlot::try_acquire(&ctx.anilist_in_flight, ctx.limits.claim_max_in_flight_anilist) else {
        return Reply::error(429, "Too many sign-in checks in progress. Try again shortly.")
            .with_retry_after(1);
    };
    match anilist_viewer_id(token) {
        Ok(v) if v == id => {}
        Ok(_) => {
            return Reply::error(403, format!("That's a different AniList account than {}'s.", host.name));
        }
        Err(e) => return Reply::error(502, e),
    }
    if profile_token(id as u64).is_none() {
        return Reply::error(409, format!("{} is signed out on your computer. Sign in there first.", host.name));
    }
    let profile = SharedProfile { id: id as u64, name: host.name, avatar: host.avatar };
    match ensure_pairing(profile, host.seed) {
        Ok(key) => Reply::json(200, &json!({ "key": key })),
        Err(e) => Reply::error(500, e),
    }
}

/// Whose token this is, according to AniList (never the unverified JWT `sub`).
fn anilist_viewer_id(token: &str) -> Result<i64, String> {
    let res = ureq::post("https://graphql.anilist.co")
        .timeout(ANILIST_TIMEOUT)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(r#"{"query":"{ Viewer { id } }"}"#);
    match res {
        Ok(r) => {
            let body = r.into_string().map_err(|e| format!("AniList answered oddly: {e}"))?;
            let v: Value = serde_json::from_str(&body).map_err(|e| format!("AniList answered oddly: {e}"))?;
            v["data"]["Viewer"]["id"].as_i64().ok_or_else(|| "AniList didn't accept that sign-in.".into())
        }
        Err(ureq::Error::Status(400 | 401 | 403, _)) => Err("AniList didn't accept that sign-in. Try again?".into()),
        Err(e) => Err(format!("Your computer couldn't reach AniList: {e}")),
    }
}

fn api(req: &mut HttpRequest, path: &str, host: &str, pairing: &Pairing) -> Reply {
    if path == "/api/session" {
        return match profile_token(pairing.profile.id) {
            Some(token) => Reply::json(
                200,
                &json!({ "profile": pairing.profile, "token": token, "seed": pairing.seed }),
            ),
            None => Reply::error(409, "This profile is signed out on your computer. Sign in there, then reload."),
        };
    }
    let Some(cmd) = path.strip_prefix("/api/invoke/") else {
        return Reply::error(404, "not found");
    };
    if req.method != "POST" {
        return Reply::error(405, "use POST");
    }
    let args = match read_json(req) {
        Ok(v) => v,
        Err(r) => return r,
    };
    match invoke(cmd, args, host, pairing.profile.id) {
        Ok(v) => Reply::json(200, &v),
        Err(e) => Reply::error(500, e),
    }
}

/// The commands a paired device may run — the same functions the window
/// invokes, minus anything that acts on this computer's screen (mpv, restart)
/// or its secrets beyond the paired profile's own token.
fn invoke(cmd: &str, args: Value, host: &str, profile_id: u64) -> Result<Value, String> {
    fn arg<T: serde::de::DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
        serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
            .map_err(|e| format!("bad `{name}`: {e}"))
    }
    let to_json = |v: Result<Value, serde_json::Error>| v.map_err(|e| e.to_string());
    match cmd {
        "player_probe" => to_json(serde_json::to_value(player::player_probe(host_ani_cli_path()))),
        "player_resolve" => {
            let mut a: player::ResolveArgs = arg(&args, "args")?;
            a.ani_cli_path = host_ani_cli_path();
            to_json(serde_json::to_value(player::player_resolve(a)?))
        }
        "player_search" => {
            let mut a: player::SearchArgs = arg(&args, "args")?;
            a.ani_cli_path = host_ani_cli_path();
            to_json(serde_json::to_value(player::player_search(a)?))
        }
        "player_listing" => {
            let mut a: player::SeasonsArgs = arg(&args, "args")?;
            a.ani_cli_path = host_ani_cli_path();
            to_json(serde_json::to_value(player::player_listing(a)?))
        }
        "player_play_embedded" => {
            let mut v = serde_json::to_value(player::player_play_embedded(arg(&args, "args")?)?)
                .map_err(|e| e.to_string())?;
            // The proxy hands out loopback URLs; the phone gets the same stream via /p.
            for field in ["playlistUrl", "subtitleUrl"] {
                if let Some(Value::String(u)) = v.get_mut(field) {
                    if let Some(rest) = u.strip_prefix("http://127.0.0.1:") {
                        let path = rest.split_once('/').map(|(_, p)| p).unwrap_or("");
                        *u = format!("http://{host}/p/{path}");
                    }
                }
            }
            Ok(v)
        }
        "player_stop" => {
            stream_proxy::stop_proxy();
            Ok(Value::Null)
        }
        "player_session_active" => Ok(Value::Bool(stream_proxy::proxy_active())),
        "maps_get" => {
            let key: String = arg(&args, "key")?;
            if !(key == "settings" || is_map_key(&key)) {
                return Err("key not allowed".into());
            }
            Ok(player_store()?.get(&key).unwrap_or(Value::Null))
        }
        "maps_set" => {
            let key: String = arg(&args, "key")?;
            if !is_map_key(&key) {
                return Err("key not allowed".into());
            }
            let store = player_store()?;
            store.set(key, args.get("value").cloned().unwrap_or(Value::Null));
            store.save().map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        // Resume points are personal: the key comes from the pairing, never the phone.
        "resume_get" => {
            let key = resume_key(profile_id, arg(&args, "mediaId")?);
            Ok(player_store()?.get(&key).unwrap_or(Value::Null))
        }
        "resume_get_many" => {
            let media_ids: Vec<u64> = arg(&args, "mediaIds")?;
            if media_ids.is_empty() {
                return Ok(Value::Object(serde_json::Map::new()));
            }
            let store = player_store()?;
            Ok(resume_many_from(profile_id, &media_ids, |key| store.get(key)))
        }
        "resume_set" => {
            let key = resume_key(profile_id, arg(&args, "mediaId")?);
            let store = player_store()?;
            match args.get("point") {
                Some(p @ Value::Object(_)) => store.set(key, p.clone()),
                _ => {
                    store.delete(&key);
                }
            }
            store.save().map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        _ => Err(format!("`{cmd}` isn't available from another device")),
    }
}

fn is_map_key(key: &str) -> bool {
    key.strip_prefix("map:")
        .is_some_and(|id| !id.is_empty() && id.len() <= 12 && id.bytes().all(|b| b.is_ascii_digit()))
}

/// Same key lib/player/resume.ts uses on the computer.
fn resume_key(profile_id: u64, media_id: u64) -> String {
    format!("resume:{profile_id}:{media_id}")
}

fn resume_many_from<F>(profile_id: u64, media_ids: &[u64], mut get: F) -> Value
where
    F: FnMut(&str) -> Option<Value>,
{
    let mut seen = HashSet::with_capacity(media_ids.len());
    let mut out = serde_json::Map::new();
    for &id in media_ids {
        if !seen.insert(id) {
            continue;
        }
        let key = resume_key(profile_id, id);
        if let Some(val) = get(&key) {
            if !val.is_null() {
                out.insert(id.to_string(), val);
            }
        }
    }
    Value::Object(out)
}

fn player_store() -> Result<Arc<tauri_plugin_store::Store<tauri::Wry>>, String> {
    APP.get().ok_or("app not ready")?.store(PLAYER_STORE).map_err(|e| e.to_string())
}

fn host_ani_cli_path() -> Option<String> {
    player_store()
        .ok()?
        .get("settings")?
        .get("aniCliPath")?
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(String::from)
}

/// The profile's AniList token, read where lib/anilist/auth.ts keeps it.
fn profile_token(id: u64) -> Option<String> {
    let key = format!("anilist_access_token:{id}");
    if let Ok(Some(t)) = secrets::secret_get(key.clone()) {
        return Some(t);
    }
    APP.get()?.store(AUTH_STORE).ok()?.get(&key).and_then(|v| v.as_str().map(String::from))
}

/// Install metadata. A valid key goes into `start_url`, so the home-screen
/// app opens already paired (iOS gives it storage separate from Safari's).
fn manifest(key: Option<&str>) -> Reply {
    let start = match key.filter(|k| pairing_for(k).is_some()) {
        Some(k) => format!("/?key={k}"),
        None => "/".into(),
    };
    let m = json!({
        "name": "Toki",
        "short_name": "Toki",
        "description": "Track and watch anime with your AniList.",
        "start_url": start,
        "scope": "/",
        "display": "standalone",
        "orientation": "any",
        "background_color": "#111016",
        "theme_color": "#17151d",
        "icons": [
            { "src": "/icons/icon-256.png", "sizes": "256x256", "type": "image/png" },
            { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
            { "src": "/toki.svg", "sizes": "any", "type": "image/svg+xml" }
        ]
    });
    Reply {
        content_type: "application/manifest+json".into(),
        cache: "no-store",
        ..Reply::json(200, &m)
    }
}

/// The frontend build (embedded in release; read from `frontendDist` in dev,
/// so run `npm run build` once first). Unknown paths fall back to index.html.
fn asset(path: &str) -> Reply {
    let Some(app) = APP.get() else {
        return Reply::error(503, "starting");
    };
    // Dev builds read dist/ straight off disk and don't drop `..` (release
    // assets are embedded, so this only bites there — but it's on the LAN).
    if path.split(['/', '\\']).any(|seg| seg == ".." || seg.contains('%')) {
        return Reply::error(400, "bad path");
    }
    // App routes (/library, /media/1, and `/` itself) are the SPA's index.html.
    // Release builds fall back to it on their own; dev builds don't.
    let is_file = path.rsplit('/').next().is_some_and(|last| last.contains('.'));
    let path = if is_file { path } else { "/index.html" };
    let Some(a) = app.asset_resolver().get(path.to_string()) else {
        return Reply::error(
            404,
            "Toki's UI isn't built. Run `npm run build` in code/ (dev builds read dist/).",
        );
    };
    let mime = a.mime_type().to_string();
    if mime.starts_with("text/html") {
        // Marks this as the browser-on-another-device build (lib/remote.ts).
        let html = String::from_utf8_lossy(a.bytes())
            .replacen("<head>", "<head><script>window.__TOKI_REMOTE__=1</script>", 1);
        return Reply { status: 200, content_type: mime, body: html.into_bytes(), cache: "no-cache", retry_after: None };
    }
    let cache = if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    Reply { status: 200, content_type: mime, body: a.bytes().to_vec(), cache, retry_after: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiny_http::{Response, Server};

    #[test]
    fn map_keys() {
        assert!(is_map_key("map:21"));
        assert!(!is_map_key("map:"));
        assert!(!is_map_key("map:1x"));
        assert!(!is_map_key("settings"));
    }

    #[test]
    fn resume_keys() {
        assert_eq!(resume_key(7, 159042), "resume:7:159042");
    }

    #[test]
    fn resume_many_empty_skips_lookups() {
        let mut calls = 0;
        let out = resume_many_from(7, &[], |_| {
            calls += 1;
            Some(json!({ "episode": 1, "at": 100 }))
        });
        assert_eq!(out, json!({}));
        assert_eq!(calls, 0);
    }

    #[test]
    fn resume_many_deduplicates_isolates_profile_and_skips_missing() {
        let store: HashMap<String, Value> = HashMap::from([
            (resume_key(7, 10), json!({ "episode": 2, "at": 420, "duration": 1440, "updatedAt": 1 })),
            (resume_key(7, 20), Value::Null),
            (resume_key(8, 10), json!({ "episode": 9, "at": 900, "duration": 1440, "updatedAt": 2 })),
            (resume_key(8, 30), json!({ "episode": 4, "at": 300, "duration": 1440, "updatedAt": 3 })),
        ]);
        let mut requested_keys = Vec::new();
        let out = resume_many_from(7, &[10, 20, 10, 30, 40, 20], |k| {
            requested_keys.push(k.to_string());
            store.get(k).cloned()
        });
        assert_eq!(
            out,
            json!({
                "10": { "episode": 2, "at": 420, "duration": 1440, "updatedAt": 1 }
            })
        );
        assert_eq!(
            requested_keys,
            vec!["resume:7:10", "resume:7:20", "resume:7:30", "resume:7:40"]
        );
    }

    #[test]
    fn keys_compare() {
        assert!(same_key("abc", "abc"));
        assert!(!same_key("abc", "abd"));
        assert!(!same_key("abc", "ab"));
        assert!(new_key().unwrap().len() >= 22);
    }

    #[test]
    fn allowed_hosts() {
        let lan: IpAddr = "192.168.1.42".parse().unwrap();
        let port = 7330;

        // Valid loopback, localhost, LAN, RFC 1918, and link-local hosts with matching port.
        assert!(is_allowed_host_with_lan("127.0.0.1:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("localhost:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("LOCALHOST:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("[::1]:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("192.168.1.42:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("10.0.0.5:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("172.16.4.8:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("169.254.1.2:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("[fd00::1]:7330", port, Some(lan)));
        assert!(is_allowed_host_with_lan("[fe80::1]:7330", port, Some(lan)));

        // Current machine's lan_ip() works through is_allowed_host directly.
        if let Some(actual_lan) = lan_ip() {
            let formatted = match actual_lan {
                IpAddr::V4(v4) => format!("{v4}:{port}"),
                IpAddr::V6(v6) => format!("[{v6}]:{port}"),
            };
            assert!(is_allowed_host(&formatted, port));
        }

        // Omitted port is allowed only when bound_port == 80.
        assert!(is_allowed_host_with_lan("localhost", 80, Some(lan)));
        assert!(is_allowed_host_with_lan("127.0.0.1", 80, Some(lan)));
        assert!(is_allowed_host_with_lan("[::1]", 80, Some(lan)));
        assert!(is_allowed_host_with_lan("192.168.1.42", 80, Some(lan)));
        assert!(!is_allowed_host_with_lan("localhost", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[::1]", port, Some(lan)));

        // Arbitrary domains, public IPs, and unspecified addresses are rejected.
        assert!(!is_allowed_host_with_lan("rebind.example:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("localhost.evil.com:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("8.8.8.8:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("0.0.0.0:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[::]:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[2001:db8::1]:7330", port, Some(lan)));

        // Wrong or malformed ports are rejected.
        assert!(!is_allowed_host_with_lan("127.0.0.1:7331", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("localhost:80", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[::1]:7331", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:+7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:07330", port, Some(lan)));

        // Malformed values (whitespace, @, /, control chars, bad brackets) are rejected.
        assert!(!is_allowed_host_with_lan("", port, Some(lan)));
        assert!(!is_allowed_host_with_lan(" 127.0.0.1:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:7330 ", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("evil@127.0.0.1:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:7330/path", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("127.0.0.1:7330\r\n", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("::1:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[::1:7330", port, Some(lan)));
        assert!(!is_allowed_host_with_lan("[::1]extra:7330", port, Some(lan)));
    }

    fn send_raw_http(port: u16, path: &str, host_headers: &[&str]) -> std::io::Result<(u16, String)> {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port))?;
        let mut req = format!("GET {path} HTTP/1.1\r\n");
        for h in host_headers {
            req.push_str(&format!("Host: {h}\r\n"));
        }
        req.push_str("Connection: close\r\n\r\n");
        stream.write_all(req.as_bytes())?;
        let mut resp = String::new();
        stream.read_to_string(&mut resp)?;
        let status = resp
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or(0);
        let body = resp.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
        Ok((status, body))
    }

    /// Real HTTP against a running server: pairing, the bridge, and a stream
    /// played through `/p` with playlist URIs rewritten to the LAN address.
    #[test]
    fn serves_paired_devices() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        *CONFIG.lock().unwrap() = Some(Config {
            enabled: true,
            port: 0,
            pairings: vec![Pairing {
                key: "k".repeat(22),
                profile: SharedProfile { id: 999_999_999, name: "Test".into(), avatar: None },
                seed: HashMap::new(),
            }],
        });
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        start(port).expect("start");
        let base = format!("http://127.0.0.1:{port}");
        let key = "k".repeat(22);
        let status = |r: Result<ureq::Response, ureq::Error>| match r {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        };

        assert_eq!(status(ureq::get(&format!("{base}/api/session")).call()), 401);
        assert_eq!(status(ureq::get(&format!("{base}/api/session")).set("X-Toki-Key", "nope").call()), 401);
        // Paired, but no token stored for this profile on "the computer".
        assert_eq!(status(ureq::get(&format!("{base}/api/session")).set("X-Toki-Key", &key).call()), 409);
        let get_json = |url: &str| -> Value {
            serde_json::from_str(&ureq::get(url).call().unwrap().into_string().unwrap()).unwrap()
        };
        let active: Value = serde_json::from_str(
            &ureq::post(&format!("{base}/api/invoke/player_session_active"))
                .set("X-Toki-Key", &key)
                .call()
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(active, Value::Bool(false));
        assert_eq!(
            status(ureq::post(&format!("{base}/api/invoke/secret_get")).set("X-Toki-Key", &key).send_string("{}")),
            500,
            "only allowlisted commands"
        );
        assert_eq!(
            status(ureq::post(&format!("{base}/api/invoke/resume_get_many")).send_string(r#"{"mediaIds":[1,2]}"#)),
            401,
            "resume_get_many requires pairing key"
        );
        assert_eq!(
            status(
                ureq::post(&format!("{base}/api/invoke/resume_get_many"))
                    .set("X-Toki-Key", "nope")
                    .send_string(r#"{"mediaIds":[1,2]}"#)
            ),
            401,
            "resume_get_many rejects invalid pairing key"
        );
        let empty_resumes: Value = serde_json::from_str(
            &ureq::post(&format!("{base}/api/invoke/resume_get_many"))
                .set("X-Toki-Key", &key)
                .send_string(r#"{"mediaIds":[]}"#)
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(empty_resumes, json!({}));

        // Unpaired devices see the profile list, but can't claim a local profile or an unknown one.
        server_set_profiles(vec![
            HostProfile { id: -5, name: "Couch".into(), avatar: None, local: true, seed: HashMap::new() },
            HostProfile { id: 999_999_999, name: "Test".into(), avatar: None, local: false, seed: HashMap::new() },
        ]);
        let listed = get_json(&format!("{base}/api/profiles"));
        assert_eq!(listed.as_array().map(Vec::len), Some(2));
        assert!(listed[0].get("seed").is_none(), "seeds stay on the computer");

        // DNS-rebinding, missing, or duplicate Host headers are rejected before routing.
        let rebind_host = format!("rebind.example:{port}");
        let (rebind_status, rebind_body) = send_raw_http(port, "/api/profiles", &[&rebind_host]).unwrap();
        assert_eq!(rebind_status, 403, "{rebind_body}");
        assert!(!rebind_body.contains("Couch"), "{rebind_body}");
        let (missing_status, _) = send_raw_http(port, "/api/profiles", &[]).unwrap();
        assert_eq!(missing_status, 403);
        let valid_host = format!("127.0.0.1:{port}");
        let (dup_status, _) = send_raw_http(port, "/api/profiles", &[&valid_host, &rebind_host]).unwrap();
        assert_eq!(dup_status, 403);

        let claim = |body: Value| status(ureq::post(&format!("{base}/api/claim")).send_string(&body.to_string()));
        assert_eq!(claim(json!({ "profileId": -5, "token": "t" })), 403);
        assert_eq!(claim(json!({ "profileId": 42, "token": "t" })), 404);
        assert_eq!(claim(json!({})), 400);
        server_set_profiles(Vec::new());

        let m = get_json(&format!("{base}/manifest.webmanifest?key={key}"));
        assert_eq!(m["start_url"], format!("/?key={key}"));
        let m = get_json(&format!("{base}/manifest.webmanifest?key=guess"));
        assert_eq!(m["start_url"], "/");

        // A fake CDN serving a one-segment playlist.
        let cdn = Server::http("127.0.0.1:0").unwrap();
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for req in cdn.incoming_requests() {
                let body = if req.url().ends_with(".m3u8") { "#EXTM3U\n#EXTINF:4,\nseg0.ts\n" } else { "SEGMENT" };
                let _ = req.respond(Response::from_string(body));
            }
        });
        let embedded: Value = serde_json::from_str(
            &ureq::post(&format!("{base}/api/invoke/player_play_embedded"))
                .set("X-Toki-Key", &key)
                .send_string(&json!({ "args": { "url": format!("http://127.0.0.1:{cdn_port}/x/index.m3u8") } }).to_string())
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        let playlist = embedded["playlistUrl"].as_str().unwrap();
        assert!(playlist.starts_with(&format!("{base}/p/")), "{playlist}");
        let proxy_rel_path = playlist.strip_prefix(&format!("{base}/p/")).unwrap();
        let (p_status, p_body) = send_raw_http(port, &format!("/p/{proxy_rel_path}"), &[&rebind_host]).unwrap();
        assert_eq!(p_status, 403, "{p_body}");
        assert!(!p_body.contains("rebind.example"), "{p_body}");
        let body = ureq::get(playlist).call().unwrap().into_string().unwrap();
        let seg = body.lines().find(|l| l.starts_with("http")).expect("segment line");
        assert!(seg.starts_with(&format!("{base}/p/")), "{body}");
        assert_eq!(ureq::get(seg).call().unwrap().into_string().unwrap(), "SEGMENT");
        // Without the stream token the proxy is not an open relay.
        assert_eq!(status(ureq::get(&format!("{base}/p/x/v/aHR0cDovL2V4YW1wbGUuY29t")).call()), 404);

        stream_proxy::stop_proxy();
        stop();
    }

    #[test]
    fn query_params() {
        assert_eq!(query_param("a=1&key=x%2By", "key").as_deref(), Some("x+y"));
        assert_eq!(query_param("", "key"), None);
    }

    fn wait_until(timeout: Duration, cond: impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if cond() {
                return true;
            }
            thread::sleep(Duration::from_millis(10));
        }
        cond()
    }

    #[test]
    fn concurrency_cap_returns_503_and_releases_slots() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let limits = ServerLimits {
            max_concurrent: 2,
            read_timeout: Duration::from_secs(2),
            ..DEFAULT_LIMITS
        };
        let running = spawn_http_server(listener, limits).expect("spawn");
        let addr = SocketAddr::from(([127, 0, 0, 1], running.port));
        let base = format!("http://127.0.0.1:{}", running.port);

        // Occupy both worker slots with stalled connections.
        let mut s1 = TcpStream::connect(addr).unwrap();
        s1.write_all(b"GET /api/profiles HTTP/1.1\r\nHost: localhost").unwrap();
        let mut s2 = TcpStream::connect(addr).unwrap();
        s2.write_all(b"GET /api/profiles HTTP/1.1\r\nHost: localhost").unwrap();
        assert!(
            wait_until(Duration::from_secs(1), || running.active.load(Ordering::Acquire) == 2),
            "expected 2 active worker slots"
        );

        // Third concurrent request is immediately rejected with 503.
        let res = ureq::get(&format!("{base}/api/profiles"))
            .timeout(Duration::from_secs(2))
            .call();
        match res {
            Err(ureq::Error::Status(503, r)) => {
                assert!(r.header("Retry-After").is_some());
            }
            other => panic!("expected 503 Service Unavailable, got {other:?}"),
        }

        // Dropping the stalled sockets releases the slots and normal requests succeed again.
        drop(s1);
        drop(s2);
        assert!(
            wait_until(Duration::from_secs(1), || running.active.load(Ordering::Acquire) == 0),
            "expected worker slots to be released"
        );
        let ok = ureq::get(&format!("{base}/api/profiles"))
            .timeout(Duration::from_secs(2))
            .call()
            .expect("request after slot release");
        assert_eq!(ok.status(), 200);
    }

    #[test]
    fn stalled_partial_body_times_out_and_releases_slot() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let limits = ServerLimits {
            max_concurrent: 2,
            read_timeout: Duration::from_millis(200),
            ..DEFAULT_LIMITS
        };
        let running = spawn_http_server(listener, limits).expect("spawn");
        let addr = SocketAddr::from(([127, 0, 0, 1], running.port));

        let mut client = TcpStream::connect(addr).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        // Advertise 100 bytes of JSON body, send only 11, then stall.
        let req = format!(
            "POST /api/claim HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 100\r\n\r\n{{\"partial\":",
            running.port
        );
        client.write_all(req.as_bytes()).unwrap();

        let started = Instant::now();
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "stalled body did not time out promptly"
        );
        assert!(resp.starts_with("HTTP/1.1 408 "), "expected 408 timeout response, got: {resp}");
        assert!(
            wait_until(Duration::from_secs(1), || running.active.load(Ordering::Acquire) == 0),
            "expected worker slot to be released after timeout"
        );
    }

    #[test]
    fn stalled_partial_headers_time_out_and_releases_slot() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let limits = ServerLimits {
            max_concurrent: 2,
            read_timeout: Duration::from_millis(200),
            ..DEFAULT_LIMITS
        };
        let running = spawn_http_server(listener, limits).expect("spawn");
        let addr = SocketAddr::from(([127, 0, 0, 1], running.port));

        let mut client = TcpStream::connect(addr).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        client.write_all(b"GET /api/profiles HTTP/1.1\r\nHost: loc").unwrap();

        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 408 "), "expected 408 timeout response, got: {resp}");
        assert!(
            wait_until(Duration::from_secs(1), || running.active.load(Ordering::Acquire) == 0),
            "expected worker slot to be released after header timeout"
        );
    }

    #[test]
    fn claim_rate_limit_returns_429() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let limits = ServerLimits {
            claim_max_per_ip: 3,
            claim_max_global: 10,
            claim_window: Duration::from_secs(60),
            ..DEFAULT_LIMITS
        };
        let running = spawn_http_server(listener, limits).expect("spawn");
        let url = format!("http://127.0.0.1:{}/api/claim", running.port);
        let status = |r: Result<ureq::Response, ureq::Error>| match r {
            Ok(r) => (r.status(), r.header("Retry-After").map(str::to_string)),
            Err(ureq::Error::Status(c, r)) => (c, r.header("Retry-After").map(str::to_string)),
            Err(e) => panic!("{e}"),
        };

        for _ in 0..3 {
            let (code, _) = status(ureq::post(&url).send_string("{}"));
            assert_eq!(code, 400);
        }
        let (code, retry_after) = status(ureq::post(&url).send_string("{}"));
        assert_eq!(code, 429);
        assert!(retry_after.is_some());
    }

    #[test]
    fn claim_rate_limiter_enforces_per_ip_global_and_evicts_stale() {
        let mut limiter = ClaimRateLimiter::new(Duration::from_secs(60), 2, 3, 2);
        let t0 = Instant::now();
        let ip1 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10));
        let ip2 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 11));
        let ip3 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 12));

        assert!(limiter.check_and_record(ip1, t0).is_ok());
        assert!(limiter.check_and_record(ip1, t0 + Duration::from_secs(1)).is_ok());
        // Per-IP cap (2) blocks a 3rd attempt from ip1.
        assert!(limiter.check_and_record(ip1, t0 + Duration::from_secs(2)).is_err());
        // Different IP succeeds until global cap (3) is reached.
        assert!(limiter.check_and_record(ip2, t0 + Duration::from_secs(2)).is_ok());
        assert!(limiter.check_and_record(ip3, t0 + Duration::from_secs(3)).is_err());

        // After window elapses, stale entries are evicted and requests are allowed again.
        let t1 = t0 + Duration::from_secs(65);
        assert!(limiter.check_and_record(ip3, t1).is_ok());
        assert_eq!(limiter.per_ip.len(), 1);
        assert!(limiter.per_ip.contains_key(&ip3));

        // Bounded tracked IP map evicts oldest IP when max_tracked_ips (2) is reached.
        assert!(limiter.check_and_record(ip2, t1 + Duration::from_secs(1)).is_ok());
        assert_eq!(limiter.per_ip.len(), 2);
        assert!(limiter.check_and_record(ip1, t1 + Duration::from_secs(2)).is_ok());
        assert_eq!(limiter.per_ip.len(), 2);
        assert!(!limiter.per_ip.contains_key(&ip3));
    }

    #[test]
    fn claim_in_flight_cap_limits_concurrent_lookups() {
        let counter = Arc::new(AtomicUsize::new(0));
        let mut guards = Vec::new();
        for _ in 0..CLAIM_MAX_IN_FLIGHT_ANILIST {
            guards.push(
                ActiveSlot::try_acquire(&counter, CLAIM_MAX_IN_FLIGHT_ANILIST)
                    .expect("slot within cap"),
            );
        }
        assert!(ActiveSlot::try_acquire(&counter, CLAIM_MAX_IN_FLIGHT_ANILIST).is_none());
        guards.pop();
        assert!(ActiveSlot::try_acquire(&counter, CLAIM_MAX_IN_FLIGHT_ANILIST).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn ignores_client_ani_cli_path() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicBool, Ordering};

        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let key = "k".repeat(22);
        *CONFIG.lock().unwrap() = Some(Config {
            enabled: true,
            port: 0,
            pairings: vec![Pairing {
                key: key.clone(),
                profile: SharedProfile { id: 999_999_999, name: "Test".into(), avatar: None },
                seed: HashMap::new(),
            }],
        });
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        start(port).expect("start");
        let base = format!("http://127.0.0.1:{port}");

        // Canary HTTP server: if player_search or player_listing reads our canary
        // ani-cli script, it will extract miruro_base and hit this server.
        let canary_srv = Server::http("127.0.0.1:0").unwrap();
        let canary_port = canary_srv.server_addr().to_ip().unwrap().port();
        let canary_hit = Arc::new(AtomicBool::new(false));
        let canary_hit_bg = Arc::clone(&canary_hit);
        thread::spawn(move || {
            if let Ok(req) = canary_srv.recv() {
                canary_hit_bg.store(true, Ordering::SeqCst);
                let _ = req.respond(Response::from_string("hit"));
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "toki-server-aniclipath-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("marker");
        let script_body = format!(
            "#!/bin/sh\ntouch '{}'\nmiruro_base=\"http://127.0.0.1:{canary_port}\"\nmiruro_search() {{ :; }}\n",
            marker.display()
        );

        let canary_sh = dir.join("canary.sh");
        let canary_ani_cli = dir.join("ani-cli");
        for path in [&canary_sh, &canary_ani_cli] {
            std::fs::write(path, &script_body).unwrap();
            let mut perms = std::fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(path, perms).unwrap();
        }

        for canary in [&canary_sh, &canary_ani_cli] {
            let canary_str = canary.to_str().unwrap();
            let _ = ureq::post(&format!("{base}/api/invoke/player_probe"))
                .set("X-Toki-Key", &key)
                .set("Content-Type", "application/json")
                .send_string(&json!({ "aniCliPath": canary_str }).to_string());
            let _ = ureq::post(&format!("{base}/api/invoke/player_resolve"))
                .set("X-Toki-Key", &key)
                .set("Content-Type", "application/json")
                .send_string(
                    &json!({ "args": { "query": "test", "episode": 1, "aniCliPath": canary_str } })
                        .to_string(),
                );
            let _ = ureq::post(&format!("{base}/api/invoke/player_search"))
                .set("X-Toki-Key", &key)
                .set("Content-Type", "application/json")
                .send_string(
                    &json!({ "args": { "query": "test", "aniCliPath": canary_str } }).to_string(),
                );
            let _ = ureq::post(&format!("{base}/api/invoke/player_listing"))
                .set("X-Toki-Key", &key)
                .set("Content-Type", "application/json")
                .send_string(
                    &json!({ "args": { "id": "test-1", "aniCliPath": canary_str } }).to_string(),
                );
        }

        assert!(!marker.exists(), "client-supplied canary script must not execute");
        assert!(!canary_hit.load(Ordering::SeqCst), "client-supplied canary script must not be read");

        stop();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
