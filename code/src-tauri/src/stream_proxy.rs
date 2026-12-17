//! Localhost HLS proxy — injects Referer/UA the CDN requires so the WebView
//! can play streams in-app (browser forbids setting Referer on XHR).
//! Binds 127.0.0.1 only (server mode reaches the same session through
//! `lan_reply`, on the LAN server's port). Never persists URLs.
//!
//! Every path is prefixed with a random per-session token. Without it, any
//! local process or web page could use the proxy as an open relay (to any
//! http(s) host, with permissive CORS) while a stream is playing.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use std::io::Read;
use std::net::{IpAddr, SocketAddr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tiny_http::{Header, Method, Response, Server, StatusCode};
use url::Url;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

#[derive(Debug)]
pub struct ProxySession {
    pub port: u16,
    token: String,
    referrer: String,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl Drop for ProxySession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the server with a local request so accept unblocks promptly.
        let _ = ureq::get(&format!("http://127.0.0.1:{}/__toki_stop", self.port))
            .timeout(Duration::from_millis(200))
            .call();
        if let Some(h) = self.join.take() {
            let _ = h.join();
        }
    }
}

static PROXY: Mutex<Option<ProxySession>> = Mutex::new(None);

/// Tests that start a stream share PROXY; they take this to run one at a time.
#[cfg(test)]
pub static TEST_STREAM: Mutex<()> = Mutex::new(());

fn encode_target(url: &str) -> String {
    URL_SAFE_NO_PAD.encode(url.as_bytes())
}

/// Validate that a stream/subtitle/redirect URL uses http(s) and does not target
/// loopback, private, link-local, or local/internal hostnames.
pub(crate) fn validate_stream_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("target must be http(s)".into());
    }
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) => {
            if !crate::dns::is_public_ip(IpAddr::V4(v4)) {
                return Err("target IP is not public".into());
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if !crate::dns::is_public_ip(IpAddr::V6(v6)) {
                return Err("target IP is not public".into());
            }
        }
        Some(url::Host::Domain(domain)) => {
            if crate::dns::is_blocked_host(domain) {
                return Err("target host is not public".into());
            }
        }
        None => return Err("target missing host".into()),
    }
    Ok(parsed)
}

fn decode_target(s: &str) -> Result<String, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(s.trim())
        .map_err(|e| format!("bad target encoding: {e}"))?;
    let u = String::from_utf8(bytes).map_err(|e| format!("bad target utf8: {e}"))?;
    validate_stream_url(&u)?;
    Ok(u)
}

/// 128-bit URL-safe token from the OS RNG.
fn session_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("proxy token: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn proxy_path_for(target: &str) -> String {
    format!("/v/{}", encode_target(target))
}

fn master_path_for(video: &str, audio: &str) -> String {
    format!("/m/{}/{}", encode_target(video), encode_target(audio))
}

fn synth_master(video: &str, audio: &str, origin: &str) -> String {
    format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Audio\",DEFAULT=YES,AUTOSELECT=YES,URI=\"{origin}{}\"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO=\"aud\"\n{origin}{}\n",
        proxy_path_for(audio),
        proxy_path_for(video),
    )
}

fn ass_time(t: &str) -> Option<String> {
    let (hms, frac) = t.trim().split_once('.').unwrap_or((t.trim(), "0"));
    let mut parts = hms.split(':').map(|p| p.parse::<u32>().ok());
    let (h, m, sec) = (parts.next()??, parts.next()??, parts.next()??);
    let cs: u32 = format!("{frac:0<2}")[..2].parse().ok()?;
    Some(format!("{h:02}:{m:02}:{sec:02}.{:03}", cs * 10))
}

fn ass_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for c in raw.chars() {
        match c {
            '{' => in_tag = true,
            '}' if in_tag => in_tag = false,
            _ if in_tag => {}
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            _ => out.push(c),
        }
    }
    out.replace("\\N", "\n").replace("\\n", "\n").replace("\\h", " ")
}

fn ass_is_typesetting(raw: &str) -> bool {
    ["\\pos(", "\\move(", "\\clip(", "\\iclip(", "\\org("].iter().any(|t| raw.contains(t))
        || raw.match_indices("\\p").any(|(i, _)| raw[i + 2..].starts_with(|c: char| ('1'..='9').contains(&c)))
}

fn ass_to_vtt(ass: &str) -> String {
    let mut out = String::from("WEBVTT\n\n");
    let mut in_events = false;
    let mut fields: Vec<String> = Vec::new();
    let mut cues: Vec<(String, String, String)> = Vec::new();
    for line in ass.lines() {
        let line = line.trim_start_matches('\u{feff}').trim_end();
        if line.starts_with('[') {
            in_events = line.eq_ignore_ascii_case("[Events]");
            continue;
        }
        if !in_events {
            continue;
        }
        if let Some(f) = line.strip_prefix("Format:") {
            fields = f.split(',').map(|x| x.trim().to_ascii_lowercase()).collect();
            continue;
        }
        let Some(rest) = line.strip_prefix("Dialogue:") else { continue };
        if fields.is_empty() {
            continue;
        }
        let cols: Vec<&str> = rest.trim_start().splitn(fields.len(), ',').collect();
        let col = |name: &str| fields.iter().position(|f| f == name).and_then(|i| cols.get(i).copied());
        let (Some(start), Some(end), Some(text)) = (col("start"), col("end"), col("text")) else { continue };
        if ass_is_typesetting(text) {
            continue;
        }
        let (Some(start), Some(end)) = (ass_time(start), ass_time(end)) else { continue };
        let text = ass_text(text);
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        cues.push((start, end, text.to_string()));
    }
    cues.sort();
    cues.dedup();
    for (start, end, text) in cues {
        out.push_str(&format!("{start} --> {end}\n{text}\n\n"));
    }
    out
}

fn is_ass(body: &[u8]) -> bool {
    let body = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body);
    body.starts_with(b"[Script Info]")
}

fn srt_timestamp(time: &str) -> Option<String> {
    let bytes = time.as_bytes();
    if bytes.len() != 12 || bytes[2] != b':' || bytes[5] != b':' || bytes[8] != b',' {
        return None;
    }
    if !bytes.iter().enumerate().all(|(i, byte)| matches!(i, 2 | 5 | 8) || byte.is_ascii_digit()) {
        return None;
    }
    Some(time.replace(',', "."))
}

fn srt_to_vtt(srt: &str) -> Option<String> {
    let srt = srt.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<_> = srt.lines().collect();
    let mut out = String::from("WEBVTT\n\n");
    let header_len = out.len();
    for cue in lines.split(|line| line.trim().is_empty()) {
        let [number, timing, text @ ..] = cue else { continue };
        if number.trim().parse::<u32>().is_err() || text.is_empty() {
            continue;
        }
        let Some((start, end)) = timing.split_once("-->") else { continue };
        let Some(start) = srt_timestamp(start.trim()) else { continue };
        let Some(end) = end.split_ascii_whitespace().next().and_then(srt_timestamp) else { continue };
        out.push_str(&format!("{start} --> {end}\n"));
        for line in text {
            out.push_str(line);
            out.push('\n');
        }
        out.push('\n');
    }
    (out.len() > header_len).then_some(out)
}

fn is_mpeg_ts(body: &[u8]) -> bool {
    body.len() > 188 && body[0] == 0x47 && body[188] == 0x47
}

fn absolute_from(base: &Url, maybe_rel: &str) -> Option<String> {
    let t = maybe_rel.trim();
    if t.is_empty() {
        return None;
    }
    if t.starts_with("http://") || t.starts_with("https://") {
        validate_stream_url(t).ok()?;
        return Some(t.to_string());
    }
    let joined = base.join(t).ok()?;
    validate_stream_url(joined.as_str()).ok()?;
    Some(joined.to_string())
}

enum HashLineRewrite {
    Unchanged,
    Rewritten(String),
    Drop,
}

/// Rewrite m3u8 so media/playlist URIs go back through this proxy.
/// Non-public or unsafe URI targets are stripped.
fn rewrite_m3u8(body: &str, base: &Url, origin: &str) -> String {
    let mut out = String::with_capacity(body.len() + 256);
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            // Rewrite URI="..." attributes (keyframes, media, etc.)
            match rewrite_hash_line(line, base, origin) {
                HashLineRewrite::Rewritten(rewritten) => {
                    out.push_str(&rewritten);
                    out.push('\n');
                }
                HashLineRewrite::Unchanged => {
                    out.push_str(line);
                    out.push('\n');
                }
                HashLineRewrite::Drop => {}
            }
            continue;
        }
        if let Some(abs) = absolute_from(base, trimmed) {
            out.push_str(&format!("{origin}{}", proxy_path_for(&abs)));
            out.push('\n');
        }
    }
    out
}

fn rewrite_hash_line(line: &str, base: &Url, origin: &str) -> HashLineRewrite {
    // Only touch lines that contain URI="
    if !line.contains("URI=\"") {
        return HashLineRewrite::Unchanged;
    }
    let mut result = String::new();
    let mut rest = line;
    let mut changed = false;
    while let Some(idx) = rest.find("URI=\"") {
        result.push_str(&rest[..idx + 5]); // include URI="
        rest = &rest[idx + 5..];
        if let Some(end) = rest.find('"') {
            let uri = &rest[..end];
            if let Some(abs) = absolute_from(base, uri) {
                result.push_str(&format!("{origin}{}", proxy_path_for(&abs)));
                changed = true;
            } else {
                // Drop tag lines referencing non-public or invalid URIs so they never leak through.
                return HashLineRewrite::Drop;
            }
            result.push('"');
            rest = &rest[end + 1..];
        } else {
            return HashLineRewrite::Drop;
        }
    }
    result.push_str(rest);
    if changed {
        HashLineRewrite::Rewritten(result)
    } else {
        HashLineRewrite::Unchanged
    }
}

const MAX_REDIRECTS: usize = 5;

#[derive(Debug)]
enum UpstreamError {
    Blocked(String),
    Fetch(String),
}

impl UpstreamError {
    fn status(&self) -> u16 {
        match self {
            UpstreamError::Blocked(_) => 403,
            UpstreamError::Fetch(_) => 502,
        }
    }

    fn message(self) -> String {
        match self {
            UpstreamError::Blocked(m) | UpstreamError::Fetch(m) => m,
        }
    }
}

fn is_permission_denied_transport(err: &ureq::Error) -> bool {
    if let ureq::Error::Transport(t) = err {
        let mut src = std::error::Error::source(t);
        while let Some(e) = src {
            if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
                if io_err.kind() == std::io::ErrorKind::PermissionDenied {
                    return true;
                }
            }
            src = e.source();
        }
        let msg = t.to_string();
        if msg.contains("blocked non-public") {
            return true;
        }
    }
    false
}

fn fetch_upstream_with(
    agent: &ureq::Agent,
    target: &str,
    referrer: &str,
) -> Result<(String, Vec<u8>), UpstreamError> {
    let mut current = validate_stream_url(target).map_err(UpstreamError::Blocked)?;

    for hop in 0..=MAX_REDIRECTS {
        let mut req = agent
            .get(current.as_str())
            .set("User-Agent", UA)
            .set("Accept", "*/*")
            .timeout(Duration::from_secs(30));
        if !referrer.is_empty() {
            req = req.set("Referer", referrer);
            // Some CDNs also check Origin
            if let Ok(u) = Url::parse(referrer) {
                let origin = format!(
                    "{}://{}",
                    u.scheme(),
                    u.host_str().unwrap_or_default()
                );
                req = req.set("Origin", &origin);
            }
        }
        let resp = req.call().map_err(|e| {
            if is_permission_denied_transport(&e) {
                UpstreamError::Blocked(format!("upstream blocked: {e}"))
            } else {
                UpstreamError::Fetch(format!("upstream fetch: {e}"))
            }
        })?;

        if matches!(resp.status(), 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECTS {
                return Err(UpstreamError::Fetch(
                    "upstream fetch: too many redirects".into(),
                ));
            }
            let loc = resp
                .header("location")
                .ok_or_else(|| UpstreamError::Fetch("upstream fetch: redirect missing Location".into()))?;
            let next = current
                .join(loc.trim())
                .map_err(|e| UpstreamError::Blocked(format!("unsafe redirect: {e}")))?;
            validate_stream_url(next.as_str())
                .map_err(|e| UpstreamError::Blocked(format!("unsafe redirect: {e}")))?;
            current = next;
            continue;
        }

        let content_type = resp
            .header("content-type")
            .unwrap_or("application/octet-stream")
            .to_string();
        let mut body = Vec::new();
        resp.into_reader()
            .take(64 * 1024 * 1024)
            .read_to_end(&mut body)
            .map_err(|e| UpstreamError::Fetch(format!("upstream read: {e}")))?;
        return Ok((content_type, body));
    }

    Err(UpstreamError::Fetch("upstream fetch: too many redirects".into()))
}

fn fetch_upstream(target: &str, referrer: &str) -> Result<(String, Vec<u8>), UpstreamError> {
    fetch_upstream_with(crate::dns::stream_agent(), target, referrer)
}

/// Some sources (ani-cli 5.1's hianime) hand out one quality's playlist —
/// `…/1080/index.m3u8` — whose segments are video only: the audio lives in
/// separate renditions that only the master playlist (`…/master.m3u8`)
/// declares. A player given the variant plays silently (and WebKit's MSE may
/// not start at all), so when the master names an audio group, use it.
pub(crate) fn master_with_audio(url: &str, referrer: Option<&str>) -> Option<String> {
    let mut master = validate_stream_url(url).ok()?;
    let path = master.path().to_string();
    let (dir, file) = path.rsplit_once('/')?;
    let (parent, quality) = dir.rsplit_once('/')?;
    if !file.ends_with(".m3u8") || quality.is_empty() || !quality.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    master.set_path(&format!("{parent}/master.m3u8"));
    let (_, body) = fetch_upstream(master.as_str(), referrer.unwrap_or("")).ok()?;
    let text = String::from_utf8_lossy(&body);
    let separate_audio = text.lines().any(|l| l.starts_with("#EXT-X-MEDIA:") && l.contains("TYPE=AUDIO") && l.contains("URI="));
    let variants_use_it = text.lines().any(|l| l.starts_with("#EXT-X-STREAM-INF") && l.contains("AUDIO="));
    (text.starts_with("#EXTM3U") && separate_audio && variants_use_it).then(|| master.to_string())
}

fn is_m3u8(content_type: &str, target: &str, body: &[u8]) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("mpegurl") || ct.contains("m3u8") {
        return true;
    }
    if target.contains(".m3u8") {
        return true;
    }
    body.starts_with(b"#EXTM3U")
}

/// A proxied response, before CORS headers are added.
pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

impl Reply {
    fn text(status: u16, body: impl Into<String>) -> Self {
        Reply { status, content_type: None, body: body.into().into_bytes() }
    }

    fn vtt(body: Vec<u8>) -> Self {
        Reply { status: 200, content_type: Some("text/vtt; charset=utf-8".into()), body }
    }
}

fn subtitle_reply(content_type: String, body: Vec<u8>) -> Reply {
    let text = String::from_utf8_lossy(&body);
    let signature = text.trim_start_matches('\u{feff}').lines().next().unwrap_or_default();
    if signature == "WEBVTT" || signature.starts_with("WEBVTT ") || signature.starts_with("WEBVTT\t") {
        return Reply::vtt(body);
    }
    if is_ass(&body) {
        return Reply::vtt(ass_to_vtt(&text).into_bytes());
    }
    if let Some(vtt) = srt_to_vtt(&text) {
        return Reply::vtt(vtt.into_bytes());
    }
    Reply { status: 200, content_type: Some(content_type), body }
}

/// Answer one proxied GET. Media uses `/<token>/v/<target>`, subtitles use
/// `/<token>/s/<target>`, and rewritten playlist
/// URIs hang off `base` (`http://127.0.0.1:<port>`, or the LAN server's `/p`).
fn reply(path: &str, token: &str, referrer: &str, base: &str) -> Reply {
    let target_prefix = format!("/{token}/v/");
    let subtitle_prefix = format!("/{token}/s/");
    let origin = format!("{base}/{token}");
    if let Some(enc) = path.strip_prefix(&format!("/{token}/m/")) {
        let enc = enc.split('?').next().unwrap_or(enc);
        let Some((v, a)) = enc.split_once('/') else {
            return Reply::text(400, "bad master path");
        };
        return match (decode_target(v), decode_target(a)) {
            (Ok(v), Ok(a)) => Reply {
                status: 200,
                content_type: Some("application/vnd.apple.mpegurl".into()),
                body: synth_master(&v, &a, &origin).into_bytes(),
            },
            _ => Reply::text(400, "bad master path"),
        };
    }
    // Requests without the session token are refused.
    let subtitle = path.strip_prefix(&subtitle_prefix);
    let Some(enc) = subtitle.or_else(|| path.strip_prefix(&target_prefix)) else {
        return Reply::text(404, "not found");
    };
    let target = match decode_target(enc.split('?').next().unwrap_or(enc)) {
        Ok(t) => t,
        Err(e) => return Reply::text(400, e),
    };
    match fetch_upstream(&target, referrer) {
        Ok((ct, body)) if subtitle.is_some() => subtitle_reply(ct, body),
        Ok((ct, body)) if is_m3u8(&ct, &target, &body) => {
            let text = String::from_utf8_lossy(&body);
            let rewritten = match Url::parse(&target) {
                Ok(base) => rewrite_m3u8(&text, &base, &origin),
                Err(_) => text.into_owned(),
            };
            Reply {
                status: 200,
                content_type: Some("application/vnd.apple.mpegurl".into()),
                body: rewritten.into_bytes(),
            }
        }
        Ok((_, body)) if is_ass(&body) => Reply::vtt(ass_to_vtt(&String::from_utf8_lossy(&body)).into_bytes()),
        Ok((_, body)) if is_mpeg_ts(&body) => Reply { status: 200, content_type: Some("video/mp2t".into()), body },
        Ok((ct, body)) => Reply { status: 200, content_type: Some(ct), body },
        Err(e) => Reply::text(e.status(), e.message()),
    }
}

fn respond(request: tiny_http::Request, r: Reply) {
    let mut response = Response::from_data(r.body).with_status_code(StatusCode(r.status));
    if let Some(ct) = r.content_type {
        if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], ct.into_bytes()) {
            response.add_header(h);
        }
    }
    add_cors(&mut response);
    let _ = request.respond(response);
}

fn handle_one(request: tiny_http::Request, token: &str, referrer: &str, base: &str, stop: &AtomicBool) {
    let url_path = request.url().to_string();
    if url_path.starts_with("/__toki_stop") {
        let _ = request.respond(Response::from_string("bye").with_status_code(StatusCode(200)));
        return;
    }
    if stop.load(Ordering::SeqCst) {
        let _ = request.respond(Response::from_string("stopped").with_status_code(StatusCode(503)));
        return;
    }

    // CORS preflight
    if request.method() == &Method::Options {
        let mut response = Response::empty(StatusCode(204));
        add_cors(&mut response);
        let _ = request.respond(response);
        return;
    }

    respond(request, reply(&url_path, token, referrer, base));
}

/// The current stream, served through the LAN server (server.rs) instead of
/// the loopback port. `path` is what followed the server's `/p` prefix.
pub fn lan_reply(path: &str, base: &str) -> Reply {
    let session = PROXY
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| (s.token.clone(), s.referrer.clone())));
    match session {
        Some((token, referrer)) => reply(path, &token, &referrer, base),
        None => Reply::text(404, "no stream playing"),
    }
}

fn add_cors<R: std::io::Read>(response: &mut Response<R>) {
    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]) {
        response.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, OPTIONS"[..]) {
        response.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(
        &b"Access-Control-Allow-Headers"[..],
        &b"Content-Type, Range"[..],
    ) {
        response.add_header(h);
    }
}

/// Start (or replace) the proxy for this stream. Returns playlist URL on localhost.
pub fn start_proxy(
    stream_url: &str,
    audio_url: Option<&str>,
    referrer: Option<&str>,
    subtitle_url: Option<&str>,
) -> Result<(String, Option<String>, u16), String> {
    let stream_url = stream_url.trim();
    validate_stream_url(stream_url).map_err(|_| "Invalid stream URL".to_string())?;
    let audio_url = match audio_url.map(str::trim).filter(|a| !a.is_empty()) {
        Some(a) => {
            validate_stream_url(a).map_err(|_| "Invalid audio URL".to_string())?;
            Some(a)
        }
        None => None,
    };
    let subtitle_url = match subtitle_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => {
            validate_stream_url(s).map_err(|_| "Invalid subtitle URL".to_string())?;
            Some(s)
        }
        None => None,
    };
    let referrer = referrer.unwrap_or("").trim().to_string();

    // Bind ephemeral port on loopback only.
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| format!("bind proxy: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("proxy addr: {e}"))?
        .port();
    // tiny_http needs ownership of the listener via from_listener
    let server = Server::from_listener(listener, None).map_err(|e| format!("proxy server: {e}"))?;

    let token = session_token()?;
    let base = format!("http://127.0.0.1:{port}");
    let origin = format!("{base}/{token}");

    let stop = Arc::new(AtomicBool::new(false));
    let stop_t = Arc::clone(&stop);
    let referrer_t = referrer.clone();
    let token_t = token.clone();

    let join = thread::Builder::new()
        .name("toki-stream-proxy".into())
        .spawn(move || {
            // tiny_http recv blocks; check stop between requests.
            while !stop_t.load(Ordering::SeqCst) {
                // recv_timeout yields Ok(None) on timeout; errors are transient.
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(500)) {
                    handle_one(req, &token_t, &referrer_t, &base, &stop_t);
                }
            }
        })
        .map_err(|e| format!("spawn proxy thread: {e}"))?;

    let playlist_url = match audio_url {
        Some(a) => format!("{origin}{}", master_path_for(stream_url, a)),
        None => format!("{origin}{}", proxy_path_for(stream_url)),
    };
    let subtitle_path = subtitle_url.map(|s| format!("{origin}/s/{}", encode_target(s)));

    let session = ProxySession {
        port,
        token,
        referrer,
        stop,
        join: Some(join),
    };

    let mut slot = PROXY.lock().map_err(|_| "proxy lock poisoned")?;
    // Drop previous session (stops thread).
    *slot = Some(session);

    Ok((playlist_url, subtitle_path, port))
}

pub fn stop_proxy() {
    if let Ok(mut slot) = PROXY.lock() {
        *slot = None;
    }
}

pub fn proxy_active() -> bool {
    PROXY
        .lock()
        .ok()
        .map(|g| g.is_some())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrite_playlist_lines() {
        let base = Url::parse("https://cdn.example/a/b/index.m3u8").unwrap();
        let body = "#EXTM3U\n#EXTINF:4,\nseg0.ts\nhttps://cdn.example/a/b/seg1.ts\n";
        let out = rewrite_m3u8(body, &base, "http://127.0.0.1:9/tok");
        assert!(out.contains("http://127.0.0.1:9/tok/v/"));
        let media_lines: Vec<_> = out
            .lines()
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .collect();
        assert_eq!(media_lines.len(), 2);
        assert!(media_lines
            .iter()
            .all(|l| l.starts_with("http://127.0.0.1:9/tok/v/")));
    }

    #[test]
    fn ass_converts_to_vtt() {
        let ass = "\u{feff}[Script Info]\nTitle: x\n\n[V4+ Styles]\nFormat: Name\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:12.30,0:00:14.05,Default,,0,0,0,,{\\i1}Hello, world{\\i0}\\NA <b> & c\\hd\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,First\nComment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,skip\nDialogue: 0,0:00:05.00,0:00:06.00,Signs,,0,0,0,,{\\pos(10,20)}Sign\nDialogue: 0,0:00:05.00,0:00:06.00,Signs,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}\n";
        assert!(is_ass(ass.as_bytes()));
        let vtt = ass_to_vtt(ass);
        assert_eq!(
            vtt,
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst\n\n00:00:12.300 --> 00:00:14.050\nHello, world\nA &lt;b> &amp; c d\n\n"
        );
    }

    #[test]
    fn subtitle_response_serves_srt_and_mislabeled_vtt_as_webvtt() {
        let srt = "\u{feff}1\r\n00:00:01,123 --> 00:00:02,456\r\n<i>First</i>\r\nSecond line\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000 X1:100 X2:200\r\nLast";
        let expected = b"WEBVTT\n\n00:00:01.123 --> 00:00:02.456\n<i>First</i>\nSecond line\n\n00:00:03.000 --> 00:00:04.000\nLast\n\n";
        let converted = subtitle_reply("application/x-subrip".into(), srt.as_bytes().to_vec());
        assert_eq!(converted.content_type.as_deref(), Some("text/vtt; charset=utf-8"));
        assert_eq!(converted.body, expected);

        let supplied = subtitle_reply("application/octet-stream".into(), expected.to_vec());
        assert_eq!(supplied.content_type, converted.content_type);
        assert_eq!(supplied.body, expected);
    }

    #[test]
    fn synth_master_routes_both_tracks_through_proxy() {
        let token = "tok";
        let base = "http://127.0.0.1:9";
        let path = format!("/{token}{}", master_path_for("https://cdn.x/v.m3u8", "https://cdn.x/a.m3u8"));
        let r = reply(&path, token, "", base);
        assert_eq!(r.status, 200);
        let body = String::from_utf8(r.body).unwrap();
        let audio = format!("URI=\"{base}/{token}{}\"", proxy_path_for("https://cdn.x/a.m3u8"));
        assert!(body.contains(&audio), "{body}");
        assert!(body.contains(&format!("{base}/{token}{}", proxy_path_for("https://cdn.x/v.m3u8"))));
        assert!(body.contains("AUDIO=\"aud\""));
        assert_eq!(reply(&format!("/other{}", master_path_for("https://a/", "https://b/")), token, "", base).status, 404);
    }

    #[test]
    fn tokens_are_unique_and_url_safe() {
        let a = session_token().unwrap();
        let b = session_token().unwrap();
        assert_ne!(a, b);
        assert!(a.len() >= 22);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn rejects_requests_without_session_token() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let target = "https://example.invalid/index.m3u8";
        let (playlist, _, port) = start_proxy(target, None, None, None).expect("start");
        let tokenless = format!("http://127.0.0.1:{port}{}", proxy_path_for(target));
        assert_ne!(playlist, tokenless, "playlist URL must carry the token");
        match ureq::get(&tokenless)
            .timeout(Duration::from_secs(5))
            .call()
        {
            Err(ureq::Error::Status(code, _)) => assert_eq!(code, 404),
            other => panic!("expected 404 for tokenless request, got {other:?}"),
        }
        stop_proxy();
    }

    #[test]
    fn rewrite_m3u8_strips_non_public_targets_and_keeps_multi_cdn() {
        let base = Url::parse("https://cdn-a.example/a/b/index.m3u8").unwrap();
        let body = "\
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"Good\",URI=\"https://cdn-b.example/audio.m3u8\"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"b\",NAME=\"Evil\",URI=\"http://127.0.0.1:8080/secret.m3u8\"
#EXT-X-KEY:METHOD=AES-128,URI=\"http://169.254.169.254/latest/meta-data/\"
#EXTINF:4,
seg0.ts
#EXTINF:4,
http://127.0.0.1:8080/internal.ts
#EXTINF:4,
http://10.0.0.1/private.ts
#EXTINF:4,
https://cdn-c.example/seg1.ts
";
        let out = rewrite_m3u8(body, &base, "http://127.0.0.1:9/tok");
        assert!(out.contains(&proxy_path_for("https://cdn-b.example/audio.m3u8")));
        assert!(out.contains(&proxy_path_for("https://cdn-a.example/a/b/seg0.ts")));
        assert!(out.contains(&proxy_path_for("https://cdn-c.example/seg1.ts")));
        assert!(!out.contains("127.0.0.1:8080"), "{out}");
        assert!(!out.contains("169.254.169.254"), "{out}");
        assert!(!out.contains("10.0.0.1"), "{out}");
        assert!(!out.contains("Evil"), "{out}");
    }

    #[test]
    fn rejects_non_public_targets_without_connecting() {
        use std::sync::atomic::AtomicUsize;

        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let canary = Server::http("127.0.0.1:0").unwrap();
        let canary_port = canary.server_addr().to_ip().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_t = Arc::clone(&hits);
        thread::spawn(move || {
            for req in canary.incoming_requests() {
                hits_t.fetch_add(1, Ordering::SeqCst);
                let _ = req.respond(Response::from_string("SECRET"));
            }
        });

        let canary_url = format!("http://127.0.0.1:{canary_port}/toki-ssrf-canary");
        let playlist_src = format!("http://127.0.0.1:{canary_port}/1080/index.m3u8");

        // Check A: start_proxy and master_with_audio reject loopback URLs.
        assert!(start_proxy(&playlist_src, None, None, None).is_err());
        assert!(start_proxy("http://10.0.0.1/index.m3u8", None, None, None).is_err());
        assert!(start_proxy("http://169.254.169.254/latest/meta-data/", None, None, None).is_err());
        assert!(start_proxy("http://localhost:8080/index.m3u8", None, None, None).is_err());
        assert!(start_proxy("http://printer.local/index.m3u8", None, None, None).is_err());
        assert!(start_proxy("http://metadata.google.internal/index.m3u8", None, None, None).is_err());
        assert!(start_proxy("file:///etc/passwd", None, None, None).is_err());
        assert!(start_proxy("https://cdn.example/v.m3u8", Some(&canary_url), None, None).is_err());
        assert!(start_proxy("https://cdn.example/v.m3u8", None, None, Some(&canary_url)).is_err());
        assert_eq!(master_with_audio(&playlist_src, None), None);

        // Start a valid proxy session so lan_reply has an active token.
        let (playlist, _, _) = start_proxy("https://cdn.example/index.m3u8", None, None, None).expect("start");
        let token = playlist.split('/').nth(3).expect("token").to_string();

        // Check B: reply and lan_reply reject encoded loopback / RFC1918 / link-local URLs with 400.
        for bad in [
            canary_url.as_str(),
            "http://10.0.0.1/secret",
            "http://172.16.0.1/secret",
            "http://192.168.1.1/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]:80/secret",
            "http://[::ffff:127.0.0.1]/secret",
            "http://localhost/secret",
            "file:///etc/passwd",
        ] {
            let path = format!("/{token}/v/{}", URL_SAFE_NO_PAD.encode(bad.as_bytes()));
            let r = lan_reply(&path, "http://127.0.0.1:7330/p");
            assert_eq!(r.status, 400, "expected 400 for {bad}");
            let r2 = reply(&path, &token, "", "http://127.0.0.1:9");
            assert_eq!(r2.status, 400, "expected 400 for {bad}");
        }

        stop_proxy();
        assert_eq!(hits.load(Ordering::SeqCst), 0, "canary must receive zero hits");
    }

    #[test]
    fn fetch_upstream_blocks_unsafe_redirects_and_allows_public_redirects() {
        use std::sync::atomic::AtomicUsize;

        let canary = Server::http("127.0.0.1:0").unwrap();
        let canary_port = canary.server_addr().to_ip().unwrap().port();
        let canary_hits = Arc::new(AtomicUsize::new(0));
        let canary_hits_t = Arc::clone(&canary_hits);
        thread::spawn(move || {
            for req in canary.incoming_requests() {
                canary_hits_t.fetch_add(1, Ordering::SeqCst);
                let _ = req.respond(Response::from_string("SECRET"));
            }
        });

        let upstream = Server::http("127.0.0.1:0").unwrap();
        let upstream_port = upstream.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for req in upstream.incoming_requests() {
                let url = req.url().to_string();
                let resp = match url.as_str() {
                    "/to-loopback" => Response::from_string("")
                        .with_status_code(StatusCode(302))
                        .with_header(
                            Header::from_bytes(
                                &b"Location"[..],
                                format!("http://127.0.0.1:{canary_port}/toki-ssrf-canary").into_bytes(),
                            )
                            .unwrap(),
                        ),
                    "/to-file" => Response::from_string("")
                        .with_status_code(StatusCode(302))
                        .with_header(
                            Header::from_bytes(&b"Location"[..], &b"file:///etc/passwd"[..]).unwrap(),
                        ),
                    "/to-rel" => Response::from_string("")
                        .with_status_code(StatusCode(302))
                        .with_header(
                            Header::from_bytes(&b"Location"[..], &b"/final"[..]).unwrap(),
                        ),
                    "/loop" => Response::from_string("")
                        .with_status_code(StatusCode(302))
                        .with_header(
                            Header::from_bytes(&b"Location"[..], &b"/loop"[..]).unwrap(),
                        ),
                    "/final" => Response::from_string("OK_PUBLIC"),
                    _ => Response::from_string("").with_status_code(StatusCode(404)),
                };
                let _ = req.respond(resp);
            }
        });

        // Test agent with redirects(0) that resolves `public-cdn.test` to the mock upstream.
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .resolver(move |netloc: &str| {
                if netloc == format!("public-cdn.test:{upstream_port}") {
                    return Ok(vec![SocketAddr::from(([127, 0, 0, 1], upstream_port))]);
                }
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "blocked in test resolver",
                ))
            })
            .build();

        // 302 to 127.0.0.1 must be rejected with zero canary hits.
        let err = fetch_upstream_with(
            &agent,
            &format!("http://public-cdn.test:{upstream_port}/to-loopback"),
            "",
        )
        .unwrap_err();
        assert_eq!(err.status(), 403);
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 302 to non-http scheme must be rejected.
        let err = fetch_upstream_with(
            &agent,
            &format!("http://public-cdn.test:{upstream_port}/to-file"),
            "",
        )
        .unwrap_err();
        assert_eq!(err.status(), 403);

        // Redirect loop > MAX_REDIRECTS must fail.
        assert!(fetch_upstream_with(
            &agent,
            &format!("http://public-cdn.test:{upstream_port}/loop"),
            "",
        )
        .is_err());

        // Valid relative redirect on public host succeeds.
        let (_, body) = fetch_upstream_with(
            &agent,
            &format!("http://public-cdn.test:{upstream_port}/to-rel"),
            "",
        )
        .expect("relative public redirect should succeed");
        assert_eq!(body, b"OK_PUBLIC");
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);
    }
}

#[cfg(test)]
mod master_tests {
    use super::*;

    #[test]
    fn only_quality_variant_paths_are_considered() {
        // Not ".../<digits>/<name>.m3u8": returns None without any network request.
        assert_eq!(master_with_audio("https://cdn.example/a/index.m3u8", None), None);
        assert_eq!(master_with_audio("https://cdn.example/a/hd/index.m3u8", None), None);
        assert_eq!(master_with_audio("https://cdn.example/a/1080/video.mp4", None), None);
        assert_eq!(master_with_audio("not a url", None), None);
    }

    /// `TOKI_TEST_VARIANT=<…/1080/index.m3u8> TOKI_TEST_REF=<referrer> cargo test --lib master_live -- --ignored`
    #[test]
    #[ignore]
    fn master_live() {
        let url = std::env::var("TOKI_TEST_VARIANT").expect("TOKI_TEST_VARIANT");
        let referrer = std::env::var("TOKI_TEST_REF").ok();
        let m = master_with_audio(&url, referrer.as_deref());
        eprintln!("master = {m:?}");
        assert!(m.as_deref().is_some_and(|m| m.ends_with("/master.m3u8")));
    }

    /// The master's audio renditions (`#EXT-X-MEDIA … URI="…"`) must go back through the proxy too.
    #[test]
    #[ignore]
    fn master_audio_through_proxy() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let url = std::env::var("TOKI_TEST_VARIANT").expect("TOKI_TEST_VARIANT");
        let referrer = std::env::var("TOKI_TEST_REF").ok();
        let master = master_with_audio(&url, referrer.as_deref()).expect("master");
        let (playlist, _, _) = start_proxy(&master, None, referrer.as_deref(), None).expect("start");
        let body = ureq::get(&playlist).call().expect("master via proxy").into_string().unwrap();
        let audio = body
            .lines()
            .find(|l| l.starts_with("#EXT-X-MEDIA:") && l.contains("TYPE=AUDIO"))
            .and_then(|l| l.split("URI=\"").nth(1))
            .and_then(|r| r.split('"').next())
            .expect("audio rendition URI")
            .to_string();
        eprintln!("audio uri = {audio}");
        assert!(audio.starts_with("http://127.0.0.1"), "audio URI not proxied: {audio}");
        let audio_pl = ureq::get(&audio).call().expect("audio playlist").into_string().unwrap();
        let seg = audio_pl.lines().find(|l| l.starts_with("http://127.0.0.1")).expect("audio segment");
        let r = ureq::get(seg).call().expect("audio segment via proxy");
        eprintln!("audio segment ct = {:?}", r.header("content-type"));
        stop_proxy();
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    #[test]
    fn live_proxy_serves_playlist() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let url = std::env::var("TOKI_TEST_M3U8").unwrap_or_default();
        let referrer = std::env::var("TOKI_TEST_REF").unwrap_or_default();
        if url.is_empty() {
            eprintln!("skip: set TOKI_TEST_M3U8");
            return;
        }
        let (playlist, _, port) = start_proxy(&url, None, Some(&referrer), None).expect("start");
        eprintln!("playlist={playlist} port={port}");
        std::thread::sleep(std::time::Duration::from_millis(100));
        let body = ureq::get(&playlist)
            .timeout(std::time::Duration::from_secs(20))
            .call()
            .expect("get playlist")
            .into_string()
            .expect("str");
        eprintln!("body_len={} head={}", body.len(), body.chars().take(80).collect::<String>());
        assert!(body.contains("#EXTM3U"), "{body}");
        assert!(body.contains("127.0.0.1"), "segments should be rewritten: {}", &body[..body.len().min(200)]);
        // fetch first media line
        let media = body.lines().find(|l| l.starts_with("http://127.0.0.1")).expect("media line");
        let seg = ureq::get(media)
            .timeout(std::time::Duration::from_secs(30))
            .call()
            .expect("seg");
        let mut buf = Vec::new();
        seg.into_reader().take(64).read_to_end(&mut buf).ok();
        eprintln!("seg_status_bytes={}", buf.len());
        assert!(!buf.is_empty());
        stop_proxy();
    }

    /// ani-cli 5.2 split streams: resolve live, then walk master → audio/video → one segment each, plus subs.
    /// Set `TOKI_TEST_QUERY` and `TOKI_TEST_EPISODE` to check a specific episode.
    #[test]
    #[ignore]
    fn split_audio_live() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let query = std::env::var("TOKI_TEST_QUERY").unwrap_or_else(|_| "Frieren".into());
        let episode = std::env::var("TOKI_TEST_EPISODE").map_or(1, |value| value.parse::<u32>().expect("episode number"));
        let r: crate::player::ResolveArgs = serde_json::from_value(serde_json::json!({
            "query": query, "episode": episode, "quality": "best", "selectNth": 1
        }))
        .unwrap();
        let res = crate::player::player_resolve(r).expect("resolve");
        eprintln!("audio={:?} sub={:?} ref={:?}", res.audio_url.is_some(), res.subtitle_url.is_some(), res.referrer);
        let (playlist, sub, _) =
            start_proxy(&res.url, res.audio_url.as_deref(), res.referrer.as_deref(), res.subtitle_url.as_deref()).expect("start");
        let master = ureq::get(&playlist).call().expect("master").into_string().unwrap();
        let first_segment = |pl: &str| -> Vec<u8> {
            let body = ureq::get(pl).call().expect("playlist").into_string().unwrap();
            let seg = body.lines().find(|l| l.starts_with("http://127.0.0.1")).expect("segment").to_string();
            let resp = ureq::get(&seg).call().expect("segment fetch");
            eprintln!("segment ct={:?}", resp.header("content-type"));
            let mut buf = Vec::new();
            resp.into_reader().take(1 << 20).read_to_end(&mut buf).unwrap();
            buf
        };
        if res.audio_url.is_some() {
            let audio = master.split("URI=\"").nth(1).and_then(|r| r.split('"').next()).expect("audio uri");
            let video = master.lines().find(|l| l.starts_with("http://127.0.0.1")).expect("video uri");
            assert!(is_mpeg_ts(&first_segment(audio)));
            assert!(is_mpeg_ts(&first_segment(video)));
        }
        let sub = sub.expect("subtitle URL");
        let resp = ureq::get(&sub).call().expect("sub");
        assert!(resp.header("content-type").unwrap_or("").contains("vtt"));
        let body = resp.into_string().unwrap();
        assert!(body.trim_start_matches('\u{feff}').starts_with("WEBVTT") && body.contains(" --> "));
        stop_proxy();
    }
}
