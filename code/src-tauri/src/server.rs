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
use std::collections::{HashMap, HashSet};
use std::io::{ErrorKind, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

use crate::{player, secrets, stream_proxy};

pub const DEFAULT_PORT: u16 = 7330;
const CONFIG_FILE: &str = "server.json";
const MAX_BODY: u64 = 1024 * 1024;
const WORKER_THREADS: usize = 16;
const REQUEST_QUEUE_CAP: usize = 32;
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(10);
const BIND_RETRY_ATTEMPTS: usize = 15;
const BIND_RETRY_DELAY: Duration = Duration::from_millis(10);
/// Shared with the frontend (lib/player/api.ts).
const PLAYER_STORE: &str = "toki-player-maps.json";
/// Plaintext token fallback (lib/anilist/auth.ts) when no keyring is usable.
const AUTH_STORE: &str = "toki-auth.json";

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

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

struct Running {
    port: u16,
    server: Option<Arc<Server>>,
    accept_thread: Option<JoinHandle<()>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        // Ends the accept loop and joins it before releasing the listener;
        // in-flight requests finish on their worker threads.
        if let Some(server) = self.server.as_ref() {
            server.unblock();
        }
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
        self.server.take();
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

fn set_last_error(msg: Option<String>) {
    if let Some(ref e) = msg {
        eprintln!("toki: server mode: {e}");
    }
    let mut err = LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner());
    *err = msg;
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(CONFIG_FILE))
}

fn backup_corrupt_config(path: &Path) -> std::io::Result<PathBuf> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(CONFIG_FILE);
    let mut backup = path.with_file_name(format!("{base_name}.corrupt.{ts}"));
    let mut suffix = 1u32;
    while backup.exists() {
        backup = path.with_file_name(format!("{base_name}.corrupt.{ts}.{suffix}"));
        suffix += 1;
    }
    if std::fs::rename(path, &backup).is_err() {
        std::fs::copy(path, &backup)?;
    }
    Ok(backup)
}

fn load_config_from_path(path: &Path) -> Config {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Config::default(),
        Err(e) => {
            set_last_error(Some(format!("Couldn't read {CONFIG_FILE}: {e}")));
            return Config::default();
        }
    };
    match serde_json::from_slice(&bytes) {
        Ok(cfg) => cfg,
        Err(e) => {
            let detail = match backup_corrupt_config(path) {
                Ok(backup) => {
                    let name = backup
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("backup");
                    format!("Couldn't parse {CONFIG_FILE}: {e} (preserved as {name})")
                }
                Err(be) => {
                    format!("Couldn't parse {CONFIG_FILE}: {e} (backup failed: {be})")
                }
            };
            set_last_error(Some(detail));
            Config::default()
        }
    }
}

fn load_config(app: &AppHandle) -> Config {
    match config_path(app) {
        Some(path) => load_config_from_path(&path),
        None => {
            set_last_error(Some(format!("Couldn't locate config directory for {CONFIG_FILE}")));
            Config::default()
        }
    }
}

fn save_config_to_path(path: &Path, cfg: &Config) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("config dir: {e}"))?;
    }
    let body = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    // Holds pairing keys: owner-only where the OS lets us say so.
    write_private(path, &body).map_err(|e| format!("save {CONFIG_FILE}: {e}"))
}

fn save_config(app: &AppHandle, cfg: &Config) -> Result<(), String> {
    let path = config_path(app).ok_or("no config directory")?;
    save_config_to_path(&path, cfg)
}

fn temp_sibling_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(CONFIG_FILE);
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!(".{file_name}.tmp.{}.{n}", std::process::id()))
}

#[cfg(unix)]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;

    let tmp_path = temp_sibling_path(path);
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(body)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Some(dir) = path.parent() {
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let tmp_path = temp_sibling_path(path);
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        f.write_all(body)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

fn with_config<T>(f: impl FnOnce(&mut Config) -> T) -> T {
    let mut slot = CONFIG.lock().unwrap_or_else(|e| e.into_inner());
    let cfg = slot.get_or_insert_with(|| APP.get().map(load_config).unwrap_or_default());
    f(cfg)
}

/// Mutate `CONFIG` and persist via `save_fn` while holding the `CONFIG` lock,
/// rolling back the in-memory `Config` if `save_fn` fails.
fn update_config_with<R>(
    save_fn: impl FnOnce(&Config) -> Result<(), String>,
    mutate: impl FnOnce(&mut Config) -> R,
) -> Result<R, String> {
    let mut slot = CONFIG.lock().unwrap_or_else(|e| e.into_inner());
    let cfg = slot.get_or_insert_with(|| APP.get().map(load_config).unwrap_or_default());
    let prev = cfg.clone();
    let res = mutate(cfg);
    if let Err(e) = save_fn(cfg) {
        *cfg = prev;
        return Err(e);
    }
    Ok(res)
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

/// Configure socket timeouts on the listening socket so accepted connections
/// inherit write (and, where safe, read) timeouts.
///
/// Note: on Linux, `SO_RCVTIMEO` on a listening socket also acts as an
/// `accept()` timeout returning `EAGAIN`, which causes `tiny_http` 0.12's
/// internal accept thread to terminate. Therefore on Linux we only set
/// `SO_SNDTIMEO` on the listener and enforce request body deadlines in
/// `read_json`.
#[cfg(unix)]
fn configure_listener_timeouts(listener: &TcpListener, timeout: Duration) {
    use std::os::unix::io::AsRawFd;

    #[repr(C)]
    struct Timeval {
        tv_sec: i64,
        tv_usec: i64,
    }

    extern "C" {
        fn setsockopt(
            socket: i32,
            level: i32,
            name: i32,
            value: *const std::ffi::c_void,
            option_len: u32,
        ) -> i32;
    }

    #[cfg(target_os = "linux")]
    const SOL_SOCKET: i32 = 1;
    #[cfg(target_os = "linux")]
    const SO_SNDTIMEO: i32 = 21;

    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const SOL_SOCKET: i32 = 0xffff;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const SO_SNDTIMEO: i32 = 0x1005;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const SO_RCVTIMEO: i32 = 0x1006;

    let tv = Timeval {
        tv_sec: timeout.as_secs() as i64,
        tv_usec: timeout.subsec_micros() as i64,
    };
    let fd = listener.as_raw_fd();
    let len = std::mem::size_of::<Timeval>() as u32;
    #[cfg(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    unsafe {
        let _ = setsockopt(
            fd,
            SOL_SOCKET,
            SO_SNDTIMEO,
            (&tv as *const Timeval).cast(),
            len,
        );
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    unsafe {
        let _ = setsockopt(
            fd,
            SOL_SOCKET,
            SO_RCVTIMEO,
            (&tv as *const Timeval).cast(),
            len,
        );
    }
}

#[cfg(not(unix))]
fn configure_listener_timeouts(_listener: &TcpListener, _timeout: Duration) {}

fn bind_listener(port: u16) -> Result<TcpListener, String> {
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    for attempt in 0..BIND_RETRY_ATTEMPTS {
        match TcpListener::bind(addr) {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == ErrorKind::AddrInUse && attempt + 1 < BIND_RETRY_ATTEMPTS => {
                // tiny_http's internal accept thread exits asynchronously on Server::drop;
                // retry briefly so immediate stop()+start(same_port) never flakes.
                thread::sleep(BIND_RETRY_DELAY);
            }
            Err(e) if e.kind() == ErrorKind::AddrInUse => {
                return Err(format!("Port {port} is already in use — pick another."));
            }
            Err(e) => {
                return Err(format!("Couldn't open port {port}: {e}"));
            }
        }
    }
    Err(format!("Port {port} is already in use — pick another."))
}

fn respond_busy(req: Request) {
    let body = serde_json::to_vec(&json!({ "error": "Server is busy. Try again shortly." }))
        .unwrap_or_default();
    let mut response = Response::from_data(body).with_status_code(StatusCode(503));
    for (k, v) in [
        ("Content-Type", "application/json"),
        ("Cache-Control", "no-store"),
        ("Retry-After", "1"),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "no-referrer"),
    ] {
        if let Ok(h) = Header::from_bytes(k.as_bytes(), v.as_bytes()) {
            response.add_header(h);
        }
    }
    let _ = req.respond(response);
}

fn start(port: u16) -> Result<(), String> {
    start_with_limits(port, WORKER_THREADS, REQUEST_QUEUE_CAP, BODY_READ_TIMEOUT)
}

fn start_with_limits(
    port: u16,
    workers: usize,
    queue_cap: usize,
    body_timeout: Duration,
) -> Result<(), String> {
    let mut slot = RUNNING.lock().map_err(|_| "server lock poisoned")?;
    if slot.as_ref().is_some_and(|r| r.port == port) {
        return Ok(());
    }
    let listener = bind_listener(port)?;
    configure_listener_timeouts(&listener, SOCKET_TIMEOUT);
    let server = Arc::new(Server::from_listener(listener, None).map_err(|e| format!("server: {e}"))?);

    let (tx, rx) = mpsc::sync_channel::<Request>(queue_cap);
    let rx = Arc::new(Mutex::new(rx));
    let worker_count = workers.max(1);
    for _ in 0..worker_count {
        let rx = Arc::clone(&rx);
        thread::Builder::new()
            .name("toki-lan-worker".into())
            .spawn(move || loop {
                let req = {
                    let guard = rx.lock().unwrap_or_else(|e| e.into_inner());
                    guard.recv()
                };
                match req {
                    Ok(req) => handle_with_timeout(req, body_timeout),
                    Err(_) => break,
                }
            })
            .map_err(|e| format!("spawn worker thread: {e}"))?;
    }

    let accept = Arc::clone(&server);
    let accept_thread = thread::Builder::new()
        .name("toki-lan-server".into())
        .spawn(move || {
            for req in accept.incoming_requests() {
                match tx.try_send(req) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Full(req)) => respond_busy(req),
                    Err(mpsc::TrySendError::Disconnected(_)) => break,
                }
            }
        })
        .map_err(|e| format!("spawn server thread: {e}"))?;

    // Replace previous server only after the new listener and pool are ready.
    *slot = Some(Running {
        port,
        server: Some(server),
        accept_thread: Some(accept_thread),
    });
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
    set_last_error(result.err());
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

fn server_configure_with_saver(
    enabled: bool,
    port: Option<u16>,
    save_fn: impl FnOnce(&Config) -> Result<(), String>,
) -> Result<ServerStatus, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    if port < 1024 {
        return Err("Use a port from 1024 to 65535.".into());
    }
    {
        let mut slot = CONFIG.lock().unwrap_or_else(|e| e.into_inner());
        let cfg = slot.get_or_insert_with(|| APP.get().map(load_config).unwrap_or_default());
        let prev = cfg.clone();

        if enabled {
            if let Err(e) = start(port) {
                set_last_error(Some(e.clone()));
                return Err(e);
            }
        } else {
            stop();
        }

        cfg.enabled = enabled;
        cfg.port = port;
        if let Err(e) = save_fn(cfg) {
            *cfg = prev.clone();
            if prev.enabled {
                let _ = start(prev.port);
            } else {
                stop();
            }
            set_last_error(Some(e.clone()));
            return Err(e);
        }
        set_last_error(None);
    }
    Ok(status())
}

#[tauri::command(async)]
pub fn server_configure(app: AppHandle, enabled: bool, port: Option<u16>) -> Result<ServerStatus, String> {
    server_configure_with_saver(enabled, port, |cfg| save_config(&app, cfg))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairLink {
    /// Open this on the phone (also what the QR code encodes).
    url: String,
}

fn server_pair_with_saver(
    profile: SharedProfile,
    seed: HashMap<String, String>,
    save_fn: impl FnOnce(&Config) -> Result<(), String>,
) -> Result<String, String> {
    let key = new_key()?;
    update_config_with(save_fn, |c| {
        match c.pairings.iter_mut().find(|p| p.profile.id == profile.id) {
            Some(p) => {
                p.profile = profile.clone();
                p.seed = seed.clone();
                p.key.clone()
            }
            None => {
                c.pairings.push(Pairing {
                    key: key.clone(),
                    profile: profile.clone(),
                    seed: seed.clone(),
                });
                key
            }
        }
    })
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
    let key = server_pair_with_saver(profile, seed, |cfg| save_config(&app, cfg))?;
    Ok(PairLink { url: format!("{address}/?key={key}") })
}

/// The window's profile list (and each one's prefs seed), for unpaired devices to pick from.
#[tauri::command]
pub fn server_set_profiles(profiles: Vec<HostProfile>) {
    *PROFILES.lock().unwrap_or_else(|e| e.into_inner()) = profiles;
}

fn ensure_pairing_with_saver(
    profile: SharedProfile,
    seed: HashMap<String, String>,
    save_fn: impl FnOnce(&Config) -> Result<(), String>,
) -> Result<String, String> {
    let new = new_key()?;
    update_config_with(save_fn, |c| {
        if let Some(existing) = c.pairings.iter().find(|p| p.profile.id == profile.id) {
            return existing.key.clone();
        }
        c.pairings.push(Pairing { key: new.clone(), profile: profile.clone(), seed });
        new
    })
}

/// The pairing key for a profile, creating its pairing on first use.
fn ensure_pairing(profile: SharedProfile, seed: HashMap<String, String>) -> Result<String, String> {
    ensure_pairing_with_saver(profile, seed, |cfg| match APP.get() {
        Some(app) => save_config(app, cfg),
        None => Ok(()),
    })
}

fn server_unpair_with_saver(
    profile_id: u64,
    save_fn: impl FnOnce(&Config) -> Result<(), String>,
) -> Result<(), String> {
    update_config_with(save_fn, |c| {
        c.pairings.retain(|p| p.profile.id != profile_id);
    })
}

/// Revoke every device paired to this profile (the next link gets a new key).
#[tauri::command(async)]
pub fn server_unpair(app: AppHandle, profile_id: u64) -> Result<(), String> {
    server_unpair_with_saver(profile_id, |cfg| save_config(&app, cfg))
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

struct Reply {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    cache: &'static str,
}

impl Reply {
    fn json(status: u16, v: &Value) -> Self {
        Reply {
            status,
            content_type: "application/json".into(),
            body: serde_json::to_vec(v).unwrap_or_default(),
            cache: "no-store",
        }
    }
    fn error(status: u16, msg: impl Into<String>) -> Self {
        Reply::json(status, &json!({ "error": msg.into() }))
    }
}

fn header(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn query_param(query: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

fn handle_with_timeout(mut req: Request, body_timeout: Duration) {
    let url = req.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let path = path.to_string();
    let query = query.to_string();
    // The phone reached us by this name; URLs we hand back must use it too.
    let host = header(&req, "Host").unwrap_or_else(|| "localhost".into());

    let reply = if let Some(rest) = path.strip_prefix("/p/") {
        let r = stream_proxy::lan_reply(&format!("/{rest}?{query}"), &format!("http://{host}/p"));
        Reply {
            status: r.status,
            content_type: r.content_type.unwrap_or_else(|| "text/plain".into()),
            body: r.body,
            cache: "no-store",
        }
    } else if path == "/api/profiles" {
        Reply::json(200, &host_profiles())
    } else if path == "/api/claim" {
        claim(&mut req, body_timeout)
    } else if path.starts_with("/api/") {
        match header(&req, "X-Toki-Key").and_then(|k| pairing_for(&k)) {
            None => Reply::error(401, "This device isn't paired with Toki."),
            Some(pairing) => api(&mut req, &path, &host, &pairing, body_timeout),
        }
    } else if path == "/manifest.webmanifest" {
        manifest(query_param(&query, "key").as_deref())
    } else if req.method() == &Method::Get || req.method() == &Method::Head {
        asset(&path)
    } else {
        Reply::error(405, "method not allowed")
    };

    let mut response = Response::from_data(reply.body).with_status_code(StatusCode(reply.status));
    for (k, v) in [
        ("Content-Type", reply.content_type.as_str()),
        ("Cache-Control", reply.cache),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "no-referrer"),
    ] {
        if let Ok(h) = Header::from_bytes(k.as_bytes(), v.as_bytes()) {
            response.add_header(h);
        }
    }
    let _ = req.respond(response);
}

fn read_json(req: &mut Request, timeout: Duration) -> Result<Value, Reply> {
    if req.body_length().is_some_and(|len| len as u64 > MAX_BODY) {
        return Err(Reply::error(413, "request body too large"));
    }
    let deadline = Instant::now() + timeout;
    let mut body = Vec::new();
    let mut chunk = [0u8; 4096];
    let reader = req.as_reader();
    loop {
        if Instant::now() > deadline {
            return Err(Reply::error(408, "request body timed out"));
        }
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if Instant::now() > deadline {
                    return Err(Reply::error(408, "request body timed out"));
                }
                if (body.len() + n) as u64 > MAX_BODY {
                    return Err(Reply::error(413, "request body too large"));
                }
                body.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Err(Reply::error(408, "request body timed out"));
            }
            Err(_) => return Err(Reply::error(400, "bad body")),
        }
    }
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
fn claim(req: &mut Request, body_timeout: Duration) -> Reply {
    if req.method() != &Method::Post {
        return Reply::error(405, "use POST");
    }
    let args = match read_json(req, body_timeout) {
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
        .timeout(std::time::Duration::from_secs(15))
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

fn api(req: &mut Request, path: &str, host: &str, pairing: &Pairing, body_timeout: Duration) -> Reply {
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
    if req.method() != &Method::Post {
        return Reply::error(405, "use POST");
    }
    let args = match read_json(req, body_timeout) {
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
    let owner = stream_proxy::SessionOwner::Profile(profile_id);
    match cmd {
        "player_probe" => to_json(serde_json::to_value(player::player_probe(arg(&args, "aniCliPath")?))),
        "player_resolve" => to_json(serde_json::to_value(player::player_resolve(arg(&args, "args")?)?)),
        "player_search" => to_json(serde_json::to_value(player::player_search(arg(&args, "args")?)?)),
        "player_listing" => to_json(serde_json::to_value(player::player_listing(arg(&args, "args")?)?)),
        "player_play_embedded" => {
            let mut v = serde_json::to_value(player::player_play_embedded_remote(arg(&args, "args")?, owner)?)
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
            stream_proxy::stop_proxy_for(owner);
            Ok(Value::Null)
        }
        "player_session_active" => Ok(Value::Bool(stream_proxy::proxy_active_for(owner))),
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
        return Reply { status: 200, content_type: mime, body: html.into_bytes(), cache: "no-cache" };
    }
    let cache = if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    Reply { status: 200, content_type: mime, body: a.bytes().to_vec(), cache }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn temp_test_dir(name: &str) -> PathBuf {
        let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("toki-server-test-{name}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn write_private_is_atomic_and_restricts_permissions() {
        let dir = temp_test_dir("write-private");
        let path = dir.join(CONFIG_FILE);

        write_private(&path, b"{\"v\":1}").expect("first write");
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"v\":1}");

        write_private(&path, b"{\"v\":2,\"ok\":true}").expect("second write");
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"v\":2,\"ok\":true}");

        // No leftover temp sibling files.
        let entries: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![CONFIG_FILE.to_string()]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "expected 0o600, got {mode:o}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_preserves_corrupt_file_and_reports_error() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_test_dir("load-corrupt");
        let path = dir.join(CONFIG_FILE);

        // Missing file returns default without setting LAST_ERROR.
        set_last_error(None);
        let missing = load_config_from_path(&path);
        assert!(!missing.enabled);
        assert_eq!(missing.port, DEFAULT_PORT);
        assert!(LAST_ERROR.lock().unwrap().is_none());

        // Corrupt JSON is backed up and reported in LAST_ERROR.
        let corrupt_bytes = b"{not valid json!!!";
        std::fs::write(&path, corrupt_bytes).unwrap();
        let loaded = load_config_from_path(&path);
        assert!(!loaded.enabled);
        assert!(loaded.pairings.is_empty());
        let err = LAST_ERROR.lock().unwrap().clone();
        assert!(err.is_some(), "expected LAST_ERROR to be set on corrupt config");

        let backups: Vec<PathBuf> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("server.json.corrupt."))
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected one backup file in {dir:?}");
        assert_eq!(std::fs::read(&backups[0]).unwrap(), corrupt_bytes);

        set_last_error(None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_pairings_never_lose_entries_and_rollback_on_failure() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_test_dir("concurrent-pairings");
        let path = dir.join(CONFIG_FILE);

        *CONFIG.lock().unwrap() = Some(Config::default());

        let mut handles = Vec::new();
        for i in 1u64..=8 {
            let p = path.clone();
            handles.push(thread::spawn(move || {
                let profile = SharedProfile {
                    id: i,
                    name: format!("User {i}"),
                    avatar: None,
                };
                if i % 2 == 0 {
                    server_pair_with_saver(profile, HashMap::new(), |cfg| save_config_to_path(&p, cfg))
                } else {
                    ensure_pairing_with_saver(profile, HashMap::new(), |cfg| save_config_to_path(&p, cfg))
                }
            }));
        }

        let mut keys = HashMap::new();
        for (idx, h) in handles.into_iter().enumerate() {
            let key = h.join().unwrap().expect("pairing save");
            keys.insert((idx + 1) as u64, key);
        }

        let on_disk = load_config_from_path(&path);
        assert_eq!(on_disk.pairings.len(), 8, "all 8 concurrent pairings must be persisted");
        for (id, key) in &keys {
            assert!(
                on_disk.pairings.iter().any(|p| p.profile.id == *id && p.key == *key),
                "missing pairing for profile {id}"
            );
        }

        // Verify rollback when save fails for pair, ensure_pairing, and unpair.
        let fail_pair = server_pair_with_saver(
            SharedProfile { id: 99, name: "Fail".into(), avatar: None },
            HashMap::new(),
            |_| Err("disk full".into()),
        );
        assert!(fail_pair.is_err());
        assert_eq!(with_config(|c| c.pairings.len()), 8);
        assert!(!with_config(|c| c.pairings.iter().any(|p| p.profile.id == 99)));

        let fail_ensure = ensure_pairing_with_saver(
            SharedProfile { id: 100, name: "Fail2".into(), avatar: None },
            HashMap::new(),
            |_| Err("disk full".into()),
        );
        assert!(fail_ensure.is_err());
        assert!(!with_config(|c| c.pairings.iter().any(|p| p.profile.id == 100)));

        let fail_unpair = server_unpair_with_saver(1, |_| Err("disk full".into()));
        assert!(fail_unpair.is_err());
        assert!(with_config(|c| c.pairings.iter().any(|p| p.profile.id == 1)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_configure_binds_before_saving_and_rolls_back_on_save_error() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        stop();
        *CONFIG.lock().unwrap() = Some(Config {
            enabled: false,
            port: DEFAULT_PORT,
            pairings: Vec::new(),
        });

        // Occupy a port so start() fails with AddrInUse.
        let occupied = TcpListener::bind("0.0.0.0:0").unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        let save_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let save_flag = Arc::clone(&save_called);

        let res = server_configure_with_saver(true, Some(occupied_port), |_| {
            save_flag.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert!(res.is_err(), "expected bind failure");
        assert!(!save_called.load(Ordering::SeqCst), "save must not run when bind fails");
        assert_eq!(with_config(|c| (c.enabled, c.port)), (false, DEFAULT_PORT));
        drop(occupied);

        // Bind succeeds, then save fails -> config & running server roll back.
        let free_port = TcpListener::bind("0.0.0.0:0").unwrap().local_addr().unwrap().port();
        let res = server_configure_with_saver(true, Some(free_port), |_| Err("io error".into()));
        assert!(res.is_err());
        assert_eq!(with_config(|c| (c.enabled, c.port)), (false, DEFAULT_PORT));
        assert!(!status().running, "server must be stopped after save rollback");

        set_last_error(None);
        stop();
    }

    #[test]
    fn rapid_stop_and_start_same_port_succeeds_repeatedly() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        stop();
        let port = TcpListener::bind("0.0.0.0:0").unwrap().local_addr().unwrap().port();

        for i in 0..12 {
            start(port).unwrap_or_else(|e| panic!("iteration {i} start failed: {e}"));
            let resp = ureq::get(&format!("http://127.0.0.1:{port}/api/profiles"))
                .timeout(Duration::from_secs(2))
                .call()
                .unwrap_or_else(|e| panic!("iteration {i} request failed: {e}"));
            assert_eq!(resp.status(), 200);
            stop();
        }
    }

    #[test]
    fn worker_pool_saturation_returns_503_and_slow_body_times_out() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        stop();

        // Slow CDN that blocks until we release it, occupying the worker thread.
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let cdn = Server::http("127.0.0.1:0").unwrap();
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_release = Arc::clone(&release_rx);
        thread::spawn(move || {
            for req in cdn.incoming_requests() {
                let _ = entered_tx.send(());
                let _ = cdn_release.lock().unwrap().recv_timeout(Duration::from_secs(5));
                let _ = req.respond(Response::from_string("SEGMENT"));
            }
        });

        let (pl, _, _) = stream_proxy::start_proxy_for(
            stream_proxy::SessionOwner::Profile(777),
            &format!("http://127.0.0.1:{cdn_port}/slow.ts"),
            None,
            None,
            None,
        )
        .expect("start proxy");
        let lan_path = pl.strip_prefix("http://127.0.0.1:0").unwrap().to_string();

        // 1 worker, queue capacity 1, short body timeout 200ms.
        let port = TcpListener::bind("0.0.0.0:0").unwrap().local_addr().unwrap().port();
        start_with_limits(port, 1, 1, Duration::from_millis(200)).expect("start");
        let base = format!("http://127.0.0.1:{port}");

        // Request 1 occupies the single worker thread.
        let url_slow = format!("{base}/p{lan_path}");
        let h1 = thread::spawn(move || ureq::get(&url_slow).timeout(Duration::from_secs(5)).call());
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("worker entered slow handler");

        // Fire burst of requests while worker is busy; queue holds 1, extras must get 503.
        let mut burst = Vec::new();
        for _ in 0..4 {
            let u = format!("{base}/api/profiles");
            burst.push(thread::spawn(move || {
                match ureq::get(&u).timeout(Duration::from_secs(5)).call() {
                    Ok(r) => r.status(),
                    Err(ureq::Error::Status(c, _)) => c,
                    Err(e) => panic!("unexpected error: {e}"),
                }
            }));
        }

        // Wait briefly so burst hits the accept loop while worker is still blocked.
        thread::sleep(Duration::from_millis(100));
        let _ = release_tx.send(());

        let _ = h1.join().unwrap();
        let statuses: Vec<u16> = burst.into_iter().map(|h| h.join().unwrap()).collect();
        assert!(
            statuses.contains(&503),
            "expected at least one 503 under worker pool saturation, got {statuses:?}"
        );

        // Slow-trickle request body (> 1024 bytes so tiny_http streams it) must time out with 408.
        {
            use std::io::Read as _;
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let headers = format!(
                "POST /api/claim HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2048\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(headers.as_bytes()).unwrap();
            // Trickle bytes past the 200ms body deadline.
            for _ in 0..8 {
                if stream.write_all(b"{").is_err() {
                    break;
                }
                let _ = stream.flush();
                thread::sleep(Duration::from_millis(60));
            }
            let mut resp = String::new();
            let _ = stream.read_to_string(&mut resp);
            assert!(
                resp.starts_with("HTTP/1.1 408") || resp.starts_with("HTTP/1.0 408"),
                "expected 408 timeout for slow request body, got: {resp:?}"
            );
        }

        stream_proxy::stop_proxy_for(stream_proxy::SessionOwner::Profile(777));
        stop();
    }

    #[test]
    fn lan_playback_isolates_desktop_mpv_and_other_paired_devices() {
        let _serial = stream_proxy::TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        stop();

        let key_a = "a".repeat(22);
        let key_b = "b".repeat(22);
        *CONFIG.lock().unwrap() = Some(Config {
            enabled: true,
            port: 0,
            pairings: vec![
                Pairing {
                    key: key_a.clone(),
                    profile: SharedProfile { id: 1001, name: "Alice".into(), avatar: None },
                    seed: HashMap::new(),
                },
                Pairing {
                    key: key_b.clone(),
                    profile: SharedProfile { id: 1002, name: "Bob".into(), avatar: None },
                    seed: HashMap::new(),
                },
            ],
        });

        let cdn = Server::http("127.0.0.1:0").unwrap();
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for req in cdn.incoming_requests() {
                let body = if req.url().contains("a.m3u8") {
                    "#EXTM3U\n#EXTINF:4,\nseg_a.ts\n"
                } else if req.url().contains("b.m3u8") {
                    "#EXTM3U\n#EXTINF:4,\nseg_b.ts\n"
                } else if req.url().contains("seg_a.ts") {
                    "SEG_A"
                } else {
                    "SEG_B"
                };
                let _ = req.respond(Response::from_string(body));
            }
        });

        // Start a live desktop mpv session and a desktop loopback proxy session.
        player::test_install_dummy_mpv_session();
        assert!(player::test_mpv_session_alive());
        let (_desk_pl, _, _) = stream_proxy::start_proxy(
            &format!("http://127.0.0.1:{cdn_port}/a.m3u8"),
            None,
            None,
            None,
        )
        .expect("desktop proxy");
        assert!(stream_proxy::proxy_active());

        let port = TcpListener::bind("0.0.0.0:0").unwrap().local_addr().unwrap().port();
        start(port).expect("start");
        let base = format!("http://127.0.0.1:{port}");

        // Alice starts LAN playback.
        let emb_a: Value = serde_json::from_str(
            &ureq::post(&format!("{base}/api/invoke/player_play_embedded"))
                .set("X-Toki-Key", &key_a)
                .send_string(
                    &json!({ "args": { "url": format!("http://127.0.0.1:{cdn_port}/a.m3u8") } })
                        .to_string(),
                )
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        let pl_a = emb_a["playlistUrl"].as_str().unwrap().to_string();
        assert!(player::test_mpv_session_alive(), "LAN play must not kill desktop mpv");
        assert!(stream_proxy::proxy_active(), "LAN play must not stop desktop proxy");

        // Bob starts LAN playback.
        let emb_b: Value = serde_json::from_str(
            &ureq::post(&format!("{base}/api/invoke/player_play_embedded"))
                .set("X-Toki-Key", &key_b)
                .send_string(
                    &json!({ "args": { "url": format!("http://127.0.0.1:{cdn_port}/b.m3u8") } })
                        .to_string(),
                )
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        let pl_b = emb_b["playlistUrl"].as_str().unwrap().to_string();

        // Both Alice and Bob can fetch their streams concurrently.
        let body_a = ureq::get(&pl_a).call().unwrap().into_string().unwrap();
        let seg_a = body_a.lines().find(|l| l.starts_with("http")).unwrap();
        assert_eq!(ureq::get(seg_a).call().unwrap().into_string().unwrap(), "SEG_A");

        let body_b = ureq::get(&pl_b).call().unwrap().into_string().unwrap();
        let seg_b = body_b.lines().find(|l| l.starts_with("http")).unwrap();
        assert_eq!(ureq::get(seg_b).call().unwrap().into_string().unwrap(), "SEG_B");

        // Alice stops her playback.
        let _ = ureq::post(&format!("{base}/api/invoke/player_stop"))
            .set("X-Toki-Key", &key_a)
            .send_string("{}")
            .unwrap();

        let active = |k: &str| -> bool {
            serde_json::from_str::<Value>(
                &ureq::post(&format!("{base}/api/invoke/player_session_active"))
                    .set("X-Toki-Key", k)
                    .send_string("{}")
                    .unwrap()
                    .into_string()
                    .unwrap(),
            )
            .unwrap()
            .as_bool()
            .unwrap()
        };
        assert!(!active(&key_a), "Alice's session should be stopped");
        assert!(active(&key_b), "Bob's session must remain active");
        assert!(player::test_mpv_session_alive(), "LAN stop must not kill desktop mpv");
        assert!(stream_proxy::proxy_active(), "LAN stop must not stop desktop proxy");

        // Bob's stream still serves segments after Alice stopped.
        assert_eq!(ureq::get(seg_b).call().unwrap().into_string().unwrap(), "SEG_B");

        // Alice's token now returns 404.
        match ureq::get(&pl_a).call() {
            Err(ureq::Error::Status(404, _)) => {}
            other => panic!("expected 404 for stopped Alice stream, got {other:?}"),
        }

        // Clean up.
        stream_proxy::stop_proxy_for(stream_proxy::SessionOwner::Profile(1002));
        stream_proxy::stop_proxy();
        player::test_clear_mpv_session();
        stop();
    }
}
