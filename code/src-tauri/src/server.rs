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
use std::io::Read;
use std::net::{IpAddr, SocketAddr, TcpListener, UdpSocket};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

use crate::{player, secrets, stream_proxy};

pub const DEFAULT_PORT: u16 = 7330;
const CONFIG_FILE: &str = "server.json";
const MAX_BODY: u64 = 1024 * 1024;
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

struct Running {
    port: u16,
    server: Arc<Server>,
}

impl Drop for Running {
    fn drop(&mut self) {
        // Ends the accept loop; in-flight requests finish on their own threads.
        self.server.unblock();
    }
}

const ANILIST_GRAPHQL_URL: &str = "https://graphql.anilist.co";

pub struct ServerService {
    app: OnceLock<AppHandle>,
    config: Mutex<Option<Config>>,
    running: Mutex<Option<Running>>,
    last_error: Mutex<Option<String>>,
    profiles: Mutex<Vec<HostProfile>>,
    anilist_url: String,
    agent: ureq::Agent,
    stream_proxy: Arc<stream_proxy::StreamProxyService>,
    player: Arc<player::PlayerService>,
    secrets: Arc<secrets::SecretsService>,
}

impl Default for ServerService {
    fn default() -> Self {
        Self::new(
            ANILIST_GRAPHQL_URL,
            ureq::AgentBuilder::new()
                .timeout(std::time::Duration::from_secs(15))
                .build(),
            Arc::clone(stream_proxy::default_proxy()),
            Arc::clone(player::default_player()),
            Arc::new(secrets::SecretsService::default()),
        )
    }
}

impl ServerService {
    pub fn new(
        anilist_url: impl Into<String>,
        agent: ureq::Agent,
        stream_proxy: Arc<stream_proxy::StreamProxyService>,
        player: Arc<player::PlayerService>,
        secrets: Arc<secrets::SecretsService>,
    ) -> Self {
        Self {
            app: OnceLock::new(),
            config: Mutex::new(None),
            running: Mutex::new(None),
            last_error: Mutex::new(None),
            profiles: Mutex::new(Vec::new()),
            anilist_url: anilist_url.into(),
            agent,
            stream_proxy,
            player,
            secrets,
        }
    }

    fn with_config<T>(&self, f: impl FnOnce(&mut Config) -> T) -> T {
        let mut slot = self.config.lock().unwrap_or_else(|e| e.into_inner());
        let cfg = slot.get_or_insert_with(|| self.app.get().map(load_config).unwrap_or_default());
        f(cfg)
    }

    fn pairing_for(&self, key: &str) -> Option<Pairing> {
        if key.is_empty() {
            return None;
        }
        self.with_config(|c| c.pairings.iter().find(|p| same_key(&p.key, key)).cloned())
    }

    fn start(self: &Arc<Self>, port: u16) -> Result<(), String> {
        let mut slot = self.running.lock().map_err(|_| "server lock poisoned")?;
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
        let server = Arc::new(Server::from_listener(listener, None).map_err(|e| format!("server: {e}"))?);
        let accept = Arc::clone(&server);
        let service = Arc::clone(self);
        thread::Builder::new()
            .name("toki-lan-server".into())
            .spawn(move || {
                for req in accept.incoming_requests() {
                    // ani-cli resolves take seconds and segments stream in
                    // parallel, so every request gets its own thread.
                    let svc = Arc::clone(&service);
                    let _ = thread::Builder::new()
                        .name("toki-lan-req".into())
                        .spawn(move || svc.handle(req));
                }
            })
            .map_err(|e| format!("spawn server thread: {e}"))?;
        *slot = Some(Running { port, server });
        println!("toki: server mode on port {port}");
        Ok(())
    }

    fn stop(&self) {
        if let Ok(mut slot) = self.running.lock() {
            *slot = None;
        }
    }

    fn apply(self: &Arc<Self>, cfg_enabled: bool, port: u16) {
        let result = if cfg_enabled {
            self.start(port)
        } else {
            self.stop();
            Ok(())
        };
        let mut err = self.last_error.lock().unwrap_or_else(|e| e.into_inner());
        *err = result.err();
        if let Some(e) = err.as_ref() {
            eprintln!("toki: server mode: {e}");
        }
    }

    pub fn init(self: &Arc<Self>, app: &AppHandle) {
        let _ = self.app.set(app.clone());
        let (enabled, port) = self.with_config(|c| (c.enabled, c.port));
        if enabled {
            self.apply(true, port);
        }
    }

    pub fn status(&self) -> ServerStatus {
        let (enabled, port) = self.with_config(|c| (c.enabled, c.port));
        let running = self.running.lock().map(|r| r.is_some()).unwrap_or(false);
        ServerStatus {
            enabled,
            running,
            port,
            address: running.then(lan_ip).flatten().map(|ip| format!("http://{ip}:{port}")),
            error: self.last_error.lock().ok().and_then(|e| e.clone()),
        }
    }

    pub fn configure(self: &Arc<Self>, app: &AppHandle, enabled: bool, port: Option<u16>) -> Result<ServerStatus, String> {
        let port = port.unwrap_or(DEFAULT_PORT);
        if port < 1024 {
            return Err("Use a port from 1024 to 65535.".into());
        }
        let cfg = self.with_config(|c| {
            c.enabled = enabled;
            c.port = port;
            c.clone()
        });
        save_config(app, &cfg)?;
        self.apply(enabled, port);
        Ok(self.status())
    }

    pub fn pair(
        &self,
        app: &AppHandle,
        profile: SharedProfile,
        seed: HashMap<String, String>,
    ) -> Result<PairLink, String> {
        let address = self
            .status()
            .address
            .ok_or("Server mode isn't running, or this computer has no network.")?;
        let key = new_key()?;
        let cfg = self.with_config(|c| {
            match c.pairings.iter_mut().find(|p| p.profile.id == profile.id) {
                Some(p) => {
                    p.profile = profile.clone();
                    p.seed = seed.clone();
                }
                None => c.pairings.push(Pairing { key, profile: profile.clone(), seed: seed.clone() }),
            }
            c.clone()
        });
        save_config(app, &cfg)?;
        let key = cfg
            .pairings
            .iter()
            .find(|p| p.profile.id == profile.id)
            .map(|p| p.key.clone())
            .unwrap_or_default();
        Ok(PairLink { url: format!("{address}/?key={key}") })
    }

    pub fn set_profiles(&self, profiles: Vec<HostProfile>) {
        *self.profiles.lock().unwrap_or_else(|e| e.into_inner()) = profiles;
    }

    fn ensure_pairing(&self, profile: SharedProfile, seed: HashMap<String, String>) -> Result<String, String> {
        let new = new_key()?;
        let cfg = self.with_config(|c| {
            if !c.pairings.iter().any(|p| p.profile.id == profile.id) {
                c.pairings.push(Pairing { key: new, profile: profile.clone(), seed });
            }
            c.clone()
        });
        if let Some(app) = self.app.get() {
            save_config(app, &cfg)?;
        }
        Ok(cfg
            .pairings
            .iter()
            .find(|p| p.profile.id == profile.id)
            .map(|p| p.key.clone())
            .unwrap_or_default())
    }

    pub fn unpair(&self, app: &AppHandle, profile_id: u64) -> Result<(), String> {
        let cfg = self.with_config(|c| {
            c.pairings.retain(|p| p.profile.id != profile_id);
            c.clone()
        });
        save_config(app, &cfg)
    }

    fn handle(&self, mut req: Request) {
        let url = req.url().to_string();
        let (path, query) = url.split_once('?').unwrap_or((&url, ""));
        let path = path.to_string();
        let query = query.to_string();
        // The phone reached us by this name; URLs we hand back must use it too.
        let host = header(&req, "Host").unwrap_or_else(|| "localhost".into());

        let reply = if let Some(rest) = path.strip_prefix("/p/") {
            let r = self
                .stream_proxy
                .lan_reply(&format!("/{rest}?{query}"), &format!("http://{host}/p"));
            Reply {
                status: r.status,
                content_type: r.content_type.unwrap_or_else(|| "text/plain".into()),
                body: r.body,
                cache: "no-store",
            }
        } else if path == "/api/profiles" {
            Reply::json(200, &self.host_profiles())
        } else if path == "/api/claim" {
            self.claim(&mut req)
        } else if path.starts_with("/api/") {
            match header(&req, "X-Toki-Key").and_then(|k| self.pairing_for(&k)) {
                None => Reply::error(401, "This device isn't paired with Toki."),
                Some(pairing) => self.api(&mut req, &path, &host, &pairing),
            }
        } else if path == "/manifest.webmanifest" {
            self.manifest(query_param(&query, "key").as_deref())
        } else if req.method() == &Method::Get || req.method() == &Method::Head {
            self.asset(&path)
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

    /// What an unpaired device may see: who uses this Toki, nothing more.
    fn host_profiles(&self) -> Value {
        let list = self.profiles.lock().unwrap_or_else(|e| e.into_inner());
        Value::Array(
            list.iter()
                .map(|p| json!({ "id": p.id, "name": p.name, "avatar": p.avatar, "local": p.local }))
                .collect(),
        )
    }

    /// Pair this device as a profile, given an AniList token for that account.
    fn claim(&self, req: &mut Request) -> Reply {
        if req.method() != &Method::Post {
            return Reply::error(405, "use POST");
        }
        let args = match read_json(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        let (Some(id), Some(token)) = (args["profileId"].as_i64(), args["token"].as_str()) else {
            return Reply::error(400, "needs profileId and token");
        };
        let Some(host) = self
            .profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|p| p.id == id)
            .cloned()
        else {
            return Reply::error(404, "That profile isn't on this Toki anymore.");
        };
        if host.local || id <= 0 {
            return Reply::error(403, format!("{} is a local profile, so it only opens on the computer.", host.name));
        }
        match self.anilist_viewer_id(token) {
            Ok(v) if v == id => {}
            Ok(_) => {
                return Reply::error(403, format!("That's a different AniList account than {}'s.", host.name));
            }
            Err(e) => return Reply::error(502, e),
        }
        if self.profile_token(id as u64).is_none() {
            return Reply::error(409, format!("{} is signed out on your computer. Sign in there first.", host.name));
        }
        let profile = SharedProfile { id: id as u64, name: host.name, avatar: host.avatar };
        match self.ensure_pairing(profile, host.seed) {
            Ok(key) => Reply::json(200, &json!({ "key": key })),
            Err(e) => Reply::error(500, e),
        }
    }

    /// Whose token this is, according to AniList (never the unverified JWT `sub`).
    fn anilist_viewer_id(&self, token: &str) -> Result<i64, String> {
        let res = self
            .agent
            .post(&self.anilist_url)
            .timeout(std::time::Duration::from_secs(15))
            .set("Authorization", &format!("Bearer {token}"))
            .set("Content-Type", "application/json")
            .send_string(r#"{"query":"{ Viewer { id } }"}"#);
        match res {
            Ok(r) => {
                let body = r.into_string().map_err(|e| format!("AniList answered oddly: {e}"))?;
                let v: Value = serde_json::from_str(&body).map_err(|e| format!("AniList answered oddly: {e}"))?;
                v["data"]["Viewer"]["id"]
                    .as_i64()
                    .ok_or_else(|| "AniList didn't accept that sign-in.".into())
            }
            Err(ureq::Error::Status(400 | 401 | 403, _)) => Err("AniList didn't accept that sign-in. Try again?".into()),
            Err(e) => Err(format!("Your computer couldn't reach AniList: {e}")),
        }
    }

    fn api(&self, req: &mut Request, path: &str, host: &str, pairing: &Pairing) -> Reply {
        if path == "/api/session" {
            return match self.profile_token(pairing.profile.id) {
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
        let args = match read_json(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        match self.invoke(cmd, args, host, pairing.profile.id) {
            Ok(v) => Reply::json(200, &v),
            Err(e) => Reply::error(500, e),
        }
    }

    /// The commands a paired device may run — the same functions the window
    /// invokes, minus anything that acts on this computer's screen (mpv, restart)
    /// or its secrets beyond the paired profile's own token.
    fn invoke(&self, cmd: &str, args: Value, host: &str, profile_id: u64) -> Result<Value, String> {
        fn arg<T: serde::de::DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
            serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("bad `{name}`: {e}"))
        }
        let to_json = |v: Result<Value, serde_json::Error>| v.map_err(|e| e.to_string());
        match cmd {
            "player_probe" => {
                let p: Option<String> = arg(&args, "aniCliPath")?;
                to_json(serde_json::to_value(self.player.probe(p.as_deref())))
            }
            "player_resolve" => to_json(serde_json::to_value(self.player.resolve(arg(&args, "args")?)?)),
            "player_search" => to_json(serde_json::to_value(self.player.search(arg(&args, "args")?)?)),
            "player_listing" => to_json(serde_json::to_value(self.player.listing(arg(&args, "args")?)?)),
            "player_play_embedded" => {
                let mut v = serde_json::to_value(self.player.play_embedded(arg(&args, "args")?)?)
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
                self.stream_proxy.stop_proxy();
                Ok(Value::Null)
            }
            "player_session_active" => Ok(Value::Bool(self.stream_proxy.proxy_active())),
            "maps_get" => {
                let key: String = arg(&args, "key")?;
                if !(key == "settings" || is_map_key(&key)) {
                    return Err("key not allowed".into());
                }
                Ok(self.player_store()?.get(&key).unwrap_or(Value::Null))
            }
            "maps_set" => {
                let key: String = arg(&args, "key")?;
                if !is_map_key(&key) {
                    return Err("key not allowed".into());
                }
                let store = self.player_store()?;
                store.set(key, args.get("value").cloned().unwrap_or(Value::Null));
                store.save().map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            // Resume points are personal: the key comes from the pairing, never the phone.
            "resume_get" => {
                let key = resume_key(profile_id, arg(&args, "mediaId")?);
                Ok(self.player_store()?.get(&key).unwrap_or(Value::Null))
            }
            "resume_get_many" => {
                let media_ids: Vec<u64> = arg(&args, "mediaIds")?;
                if media_ids.is_empty() {
                    return Ok(Value::Object(serde_json::Map::new()));
                }
                let store = self.player_store()?;
                Ok(resume_many_from(profile_id, &media_ids, |key| store.get(key)))
            }
            "resume_set" => {
                let key = resume_key(profile_id, arg(&args, "mediaId")?);
                let store = self.player_store()?;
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

    fn player_store(&self) -> Result<Arc<tauri_plugin_store::Store<tauri::Wry>>, String> {
        self.app
            .get()
            .ok_or("app not ready")?
            .store(PLAYER_STORE)
            .map_err(|e| e.to_string())
    }

    /// The profile's AniList token, read where lib/anilist/auth.ts keeps it.
    fn profile_token(&self, id: u64) -> Option<String> {
        let key = format!("anilist_access_token:{id}");
        if let Ok(Some(t)) = self.secrets.get(&key) {
            return Some(t);
        }
        self.app
            .get()?
            .store(AUTH_STORE)
            .ok()?
            .get(&key)
            .and_then(|v| v.as_str().map(String::from))
    }

    /// Install metadata. A valid key goes into `start_url`, so the home-screen
    /// app opens already paired (iOS gives it storage separate from Safari's).
    fn manifest(&self, key: Option<&str>) -> Reply {
        let start = match key.filter(|k| self.pairing_for(k).is_some()) {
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
    fn asset(&self, path: &str) -> Reply {
        let Some(app) = self.app.get() else {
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
}

fn default_server() -> &'static Arc<ServerService> {
    static SERVER: OnceLock<Arc<ServerService>> = OnceLock::new();
    SERVER.get_or_init(|| Arc::new(ServerService::default()))
}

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

fn new_key() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("pairing key: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// Constant-time, so response timing can't be used to guess a key.
fn same_key(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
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

/// Called from `setup()`: remember the app handle and resume server mode.
pub fn init(app: &AppHandle) {
    default_server().init(app);
}

// ─── Commands (desktop window only) ─────────────────────────────────────────

#[tauri::command]
pub fn server_status() -> ServerStatus {
    default_server().status()
}

#[tauri::command(async)]
pub fn server_configure(app: AppHandle, enabled: bool, port: Option<u16>) -> Result<ServerStatus, String> {
    default_server().configure(&app, enabled, port)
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
    default_server().pair(&app, profile, seed)
}

/// The window's profile list (and each one's prefs seed), for unpaired devices to pick from.
#[tauri::command]
pub fn server_set_profiles(profiles: Vec<HostProfile>) {
    default_server().set_profiles(profiles);
}

/// Revoke every device paired to this profile (the next link gets a new key).
#[tauri::command(async)]
pub fn server_unpair(app: AppHandle, profile_id: u64) -> Result<(), String> {
    default_server().unpair(&app, profile_id)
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

fn read_json(req: &mut Request) -> Result<Value, Reply> {
    let mut body = Vec::new();
    if req.as_reader().take(MAX_BODY).read_to_end(&mut body).is_err() {
        return Err(Reply::error(400, "bad body"));
    }
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&body).map_err(|e| Reply::error(400, format!("bad JSON: {e}")))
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
#[cfg(test)]
mod tests {
    use super::*;

    fn test_server_service(anilist_url: &str) -> (Arc<ServerService>, Arc<secrets::SecretsService>) {
        let agent = ureq::AgentBuilder::new()
            .timeout(std::time::Duration::from_secs(5))
            .build();
        let proxy = Arc::new(stream_proxy::StreamProxyService::new(agent.clone()));
        let player_svc = Arc::new(player::PlayerService::new(
            Arc::new(player::OsProcessRunner),
            agent.clone(),
            "https://hianime.at",
            "https://miruro.cx",
            Arc::clone(&proxy),
        ));
        let secrets_svc = Arc::new(secrets::SecretsService::new(Arc::new(secrets::InMemorySecretStore::new())));
        let server_svc = Arc::new(ServerService::new(
            anilist_url,
            agent,
            proxy,
            player_svc,
            Arc::clone(&secrets_svc),
        ));
        (server_svc, secrets_svc)
    }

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
        let (svc, _secrets) = test_server_service(ANILIST_GRAPHQL_URL);
        *svc.config.lock().unwrap() = Some(Config {
            enabled: true,
            port: 0,
            pairings: vec![Pairing {
                key: "k".repeat(22),
                profile: SharedProfile { id: 999_999_999, name: "Test".into(), avatar: None },
                seed: HashMap::new(),
            }],
        });
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        svc.start(port).expect("start");
        let base = format!("http://127.0.0.1:{port}");
        let key = "k".repeat(22);
        let client = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(5)).build();
        let status = |r: Result<ureq::Response, ureq::Error>| match r {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        };

        assert_eq!(status(client.get(&format!("{base}/api/session")).call()), 401);
        assert_eq!(status(client.get(&format!("{base}/api/session")).set("X-Toki-Key", "nope").call()), 401);
        // Paired, but no token stored for this profile on "the computer".
        assert_eq!(status(client.get(&format!("{base}/api/session")).set("X-Toki-Key", &key).call()), 409);
        let get_json = |url: &str| -> Value {
            serde_json::from_str(&client.get(url).call().unwrap().into_string().unwrap()).unwrap()
        };
        let active: Value = serde_json::from_str(
            &client
                .post(&format!("{base}/api/invoke/player_session_active"))
                .set("X-Toki-Key", &key)
                .call()
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(active, Value::Bool(false));
        assert_eq!(
            status(
                client
                    .post(&format!("{base}/api/invoke/secret_get"))
                    .set("X-Toki-Key", &key)
                    .send_string("{}")
            ),
            500,
            "only allowlisted commands"
        );
        assert_eq!(
            status(client.post(&format!("{base}/api/invoke/resume_get_many")).send_string(r#"{"mediaIds":[1,2]}"#)),
            401,
            "resume_get_many requires pairing key"
        );
        assert_eq!(
            status(
                client
                    .post(&format!("{base}/api/invoke/resume_get_many"))
                    .set("X-Toki-Key", "nope")
                    .send_string(r#"{"mediaIds":[1,2]}"#)
            ),
            401,
            "resume_get_many rejects invalid pairing key"
        );
        let empty_resumes: Value = serde_json::from_str(
            &client
                .post(&format!("{base}/api/invoke/resume_get_many"))
                .set("X-Toki-Key", &key)
                .send_string(r#"{"mediaIds":[]}"#)
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(empty_resumes, json!({}));

        // Unpaired devices see the profile list, but can't claim a local profile or an unknown one.
        svc.set_profiles(vec![
            HostProfile { id: -5, name: "Couch".into(), avatar: None, local: true, seed: HashMap::new() },
            HostProfile { id: 999_999_999, name: "Test".into(), avatar: None, local: false, seed: HashMap::new() },
        ]);
        let listed = get_json(&format!("{base}/api/profiles"));
        assert_eq!(listed.as_array().map(Vec::len), Some(2));
        assert!(listed[0].get("seed").is_none(), "seeds stay on the computer");
        let claim = |body: Value| status(client.post(&format!("{base}/api/claim")).send_string(&body.to_string()));
        assert_eq!(claim(json!({ "profileId": -5, "token": "t" })), 403);
        assert_eq!(claim(json!({ "profileId": 42, "token": "t" })), 404);
        assert_eq!(claim(json!({})), 400);
        svc.set_profiles(Vec::new());

        let m = get_json(&format!("{base}/manifest.webmanifest?key={key}"));
        assert_eq!(m["start_url"], format!("/?key={key}"));
        let m = get_json(&format!("{base}/manifest.webmanifest?key=guess"));
        assert_eq!(m["start_url"], "/");

        // A fake CDN serving a one-segment playlist.
        let cdn = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_t = Arc::clone(&cdn);
        let cdn_handle = thread::spawn(move || {
            for req in cdn_t.incoming_requests() {
                let body = if req.url().ends_with(".m3u8") { "#EXTM3U\n#EXTINF:4,\nseg0.ts\n" } else { "SEGMENT" };
                let _ = req.respond(Response::from_string(body));
            }
        });
        let embedded: Value = serde_json::from_str(
            &client
                .post(&format!("{base}/api/invoke/player_play_embedded"))
                .set("X-Toki-Key", &key)
                .send_string(&json!({ "args": { "url": format!("http://127.0.0.1:{cdn_port}/x/index.m3u8") } }).to_string())
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        let playlist = embedded["playlistUrl"].as_str().unwrap();
        assert!(playlist.starts_with(&format!("{base}/p/")), "{playlist}");
        let body = client.get(playlist).call().unwrap().into_string().unwrap();
        let seg = body.lines().find(|l| l.starts_with("http")).expect("segment line");
        assert!(seg.starts_with(&format!("{base}/p/")), "{body}");
        assert_eq!(client.get(seg).call().unwrap().into_string().unwrap(), "SEGMENT");
        // Without the stream token the proxy is not an open relay.
        assert_eq!(status(client.get(&format!("{base}/p/x/v/aHR0cDovL2V4YW1wbGUuY29t")).call()), 404);

        svc.stream_proxy.stop_proxy();
        svc.stop();
        cdn.unblock();
        let _ = cdn_handle.join();
    }

    #[test]
    fn claims_profile_against_mock_anilist() {
        let anilist = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let anilist_port = anilist.server_addr().to_ip().unwrap().port();
        let anilist_t = Arc::clone(&anilist);
        let anilist_handle = thread::spawn(move || {
            for req in anilist_t.incoming_requests() {
                let auth = header(&req, "Authorization").unwrap_or_default();
                let resp = match auth.as_str() {
                    "Bearer good-token" => Response::from_string(r#"{"data":{"Viewer":{"id":12345}}}"#),
                    "Bearer other-user" => Response::from_string(r#"{"data":{"Viewer":{"id":99999}}}"#),
                    _ => Response::from_string("unauthorized").with_status_code(StatusCode(401)),
                };
                let _ = req.respond(resp);
            }
        });

        let (svc, secrets_svc) = test_server_service(&format!("http://127.0.0.1:{anilist_port}"));
        let mut seed = HashMap::new();
        seed.insert("theme".into(), "dark".into());
        svc.set_profiles(vec![HostProfile {
            id: 12345,
            name: "Frieren".into(),
            avatar: None,
            local: false,
            seed,
        }]);
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        svc.start(port).expect("start");
        let base = format!("http://127.0.0.1:{port}");
        let client = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(5)).build();
        let status = |r: Result<ureq::Response, ureq::Error>| match r {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        };

        // Different AniList account -> 403
        assert_eq!(
            status(
                client
                    .post(&format!("{base}/api/claim"))
                    .send_string(&json!({ "profileId": 12345, "token": "other-user" }).to_string())
            ),
            403
        );
        // Invalid token -> 502
        assert_eq!(
            status(
                client
                    .post(&format!("{base}/api/claim"))
                    .send_string(&json!({ "profileId": 12345, "token": "bad" }).to_string())
            ),
            502
        );
        // Signed out on host -> 409
        assert_eq!(
            status(
                client
                    .post(&format!("{base}/api/claim"))
                    .send_string(&json!({ "profileId": 12345, "token": "good-token" }).to_string())
            ),
            409
        );

        // Signed in on host -> 200 with pairing key, then /api/session returns token + seed
        secrets_svc.set("anilist_access_token:12345", "host-secret").unwrap();
        let claimed: Value = serde_json::from_str(
            &client
                .post(&format!("{base}/api/claim"))
                .send_string(&json!({ "profileId": 12345, "token": "good-token" }).to_string())
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        let key = claimed["key"].as_str().expect("pairing key");
        let session: Value = serde_json::from_str(
            &client
                .get(&format!("{base}/api/session"))
                .set("X-Toki-Key", key)
                .call()
                .unwrap()
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(session["token"], "host-secret");
        assert_eq!(session["profile"]["id"], 12345);
        assert_eq!(session["seed"]["theme"], "dark");

        svc.stop();
        anilist.unblock();
        let _ = anilist_handle.join();
    }

    #[test]
    fn query_params() {
        assert_eq!(query_param("a=1&key=x%2By", "key").as_deref(), Some("x+y"));
        assert_eq!(query_param("", "key"), None);
    }
}
