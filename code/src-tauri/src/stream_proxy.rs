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
use std::net::{SocketAddr, TcpListener};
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

fn decode_target(s: &str) -> Result<String, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(s.trim())
        .map_err(|e| format!("bad target encoding: {e}"))?;
    let u = String::from_utf8(bytes).map_err(|e| format!("bad target utf8: {e}"))?;
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("target must be http(s)".into());
    }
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
        return Some(t.to_string());
    }
    base.join(t).ok().map(|u| u.to_string())
}

/// Rewrite m3u8 so media/playlist URIs go back through this proxy.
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
            if let Some(rewritten) = rewrite_hash_line(line, base, origin) {
                out.push_str(&rewritten);
            } else {
                out.push_str(line);
            }
            out.push('\n');
            continue;
        }
        if let Some(abs) = absolute_from(base, trimmed) {
            out.push_str(&format!("{origin}{}", proxy_path_for(&abs)));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn rewrite_hash_line(line: &str, base: &Url, origin: &str) -> Option<String> {
    // Only touch lines that contain URI="
    if !line.contains("URI=\"") {
        return None;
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
                result.push_str(uri);
            }
            result.push('"');
            rest = &rest[end + 1..];
        } else {
            result.push_str(rest);
            rest = "";
            break;
        }
    }
    result.push_str(rest);
    if changed {
        Some(result)
    } else {
        None
    }
}

fn fetch_upstream(target: &str, referrer: &str) -> Result<(String, Vec<u8>), String> {
    let mut req = crate::dns::stream_agent().get(target)
        .set("User-Agent", UA)
        .set(
            "Accept",
            "*/*",
        )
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
    let resp = req.call().map_err(|e| format!("upstream fetch: {e}"))?;
    let content_type = resp
        .header("content-type")
        .unwrap_or("application/octet-stream")
        .to_string();
    let mut body = Vec::new();
    resp.into_reader()
        .take(64 * 1024 * 1024)
        .read_to_end(&mut body)
        .map_err(|e| format!("upstream read: {e}"))?;
    Ok((content_type, body))
}

/// Some sources (ani-cli 5.1's hianime) hand out one quality's playlist —
/// `…/1080/index.m3u8` — whose segments are video only: the audio lives in
/// separate renditions that only the master playlist (`…/master.m3u8`)
/// declares. A player given the variant plays silently (and WebKit's MSE may
/// not start at all), so when the master names an audio group, use it.
pub(crate) fn master_with_audio(url: &str, referrer: Option<&str>) -> Option<String> {
    let mut master = Url::parse(url).ok()?;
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
        Err(e) => Reply::text(502, e),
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
    if !(stream_url.starts_with("http://") || stream_url.starts_with("https://")) {
        return Err("Invalid stream URL".into());
    }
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

    let audio_url = audio_url.map(str::trim).filter(|a| a.starts_with("http://") || a.starts_with("https://"));
    let playlist_url = match audio_url {
        Some(a) => format!("{origin}{}", master_path_for(stream_url, a)),
        None => format!("{origin}{}", proxy_path_for(stream_url)),
    };
    let subtitle_path = subtitle_url.and_then(|s| {
        let s = s.trim();
        if s.starts_with("http://") || s.starts_with("https://") {
            Some(format!("{origin}/s/{}", encode_target(s)))
        } else {
            None
        }
    });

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

#[cfg(test)]
mod loopback_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct MockUpstream {
        base: String,
        stop: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    impl MockUpstream {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(tiny_http::Request) + Send + 'static,
        {
            let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).expect("bind mock");
            let port = listener.local_addr().unwrap().port();
            let server = Server::from_listener(listener, None).expect("mock server");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_t = Arc::clone(&stop);
            let join = thread::spawn(move || {
                while !stop_t.load(Ordering::SeqCst) {
                    if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(50)) {
                        if req.url() == "/__stop" {
                            let _ = req.respond(Response::from_string("bye"));
                            break;
                        }
                        handler(req);
                    }
                }
            });
            Self {
                base: format!("http://127.0.0.1:{port}"),
                stop,
                join: Some(join),
            }
        }
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = ureq::get(&format!("{}/__stop", self.base))
                .timeout(Duration::from_millis(150))
                .call();
            if let Some(h) = self.join.take() {
                let _ = h.join();
            }
        }
    }

    struct ProxyGuard;
    impl Drop for ProxyGuard {
        fn drop(&mut self) {
            stop_proxy();
        }
    }

    fn fake_ts_packet() -> Vec<u8> {
        let mut buf = vec![0u8; 376];
        buf[0] = 0x47;
        buf[188] = 0x47;
        buf[1] = 0x40;
        buf
    }

    #[test]
    fn rewrites_hls_playlist_forwards_referrer_and_serves_mpeg_ts() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let _proxy_guard = ProxyGuard;
        let seen_ref = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let seen_ref_t = Arc::clone(&seen_ref);

        let upstream = MockUpstream::start(move |req| {
            let referer = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("Referer"))
                .map(|h| h.value.as_str().to_string())
                .unwrap_or_default();
            let origin = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("Origin"))
                .map(|h| h.value.as_str().to_string())
                .unwrap_or_default();
            seen_ref_t.lock().unwrap().push((referer, origin));

            match req.url() {
                "/hls/index.m3u8" => {
                    let body = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:4.0,\nseg0.ts\n";
                    let resp = Response::from_string(body)
                        .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/vnd.apple.mpegurl"[..]).unwrap());
                    let _ = req.respond(resp);
                }
                "/hls/seg0.ts" => {
                    let resp = Response::from_data(fake_ts_packet())
                        .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/octet-stream"[..]).unwrap());
                    let _ = req.respond(resp);
                }
                _ => {
                    let _ = req.respond(Response::from_string("not found").with_status_code(StatusCode(404)));
                }
            }
        });

        let stream_url = format!("{}/hls/index.m3u8", upstream.base);
        let (playlist_url, _, port) =
            start_proxy(&stream_url, None, Some("https://cdn.example/watch/1"), None).expect("start_proxy");

        let resp = ureq::get(&playlist_url).timeout(Duration::from_secs(2)).call().expect("playlist");
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.header("access-control-allow-origin"), Some("*"));
        let body = resp.into_string().unwrap();

        let prefix = format!("http://127.0.0.1:{port}/");
        assert!(body.contains(&format!("URI=\"{prefix}")), "key URI not rewritten: {body}");
        let seg_url = body.lines().find(|l| l.starts_with(&prefix)).expect("rewritten segment URL");

        let seg_resp = ureq::get(seg_url).timeout(Duration::from_secs(2)).call().expect("segment");
        assert_eq!(seg_resp.status(), 200);
        assert_eq!(seg_resp.header("content-type"), Some("video/mp2t"));
        let mut bytes = Vec::new();
        seg_resp.into_reader().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, fake_ts_packet());

        let headers = seen_ref.lock().unwrap();
        assert_eq!(headers.len(), 2);
        assert!(headers.iter().all(|(r, o)| r == "https://cdn.example/watch/1" && o == "https://cdn.example"));
    }

    #[test]
    fn converts_ass_and_srt_subtitles_through_live_proxy() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let _proxy_guard = ProxyGuard;

        let upstream = MockUpstream::start(|req| match req.url() {
            "/sub.ass" => {
                let ass = "[Script Info]\nTitle: test\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello ASS\n";
                let _ = req.respond(Response::from_string(ass));
            }
            "/sub.srt" => {
                let srt = "1\n00:00:02,000 --> 00:00:04,000\nHello SRT\n";
                let _ = req.respond(Response::from_string(srt));
            }
            _ => {
                let _ = req.respond(Response::from_string("ok"));
            }
        });

        let (_, sub_ass, _) = start_proxy(
            &format!("{}/v.m3u8", upstream.base),
            None,
            None,
            Some(&format!("{}/sub.ass", upstream.base)),
        )
        .expect("start ass");
        let r1 = ureq::get(&sub_ass.unwrap()).timeout(Duration::from_secs(2)).call().expect("ass");
        assert_eq!(r1.header("content-type"), Some("text/vtt; charset=utf-8"));
        assert!(r1.into_string().unwrap().contains("00:00:01.000 --> 00:00:03.500\nHello ASS"));

        let (_, sub_srt, _) = start_proxy(
            &format!("{}/v.m3u8", upstream.base),
            None,
            None,
            Some(&format!("{}/sub.srt", upstream.base)),
        )
        .expect("start srt");
        let r2 = ureq::get(&sub_srt.unwrap()).timeout(Duration::from_secs(2)).call().expect("srt");
        assert_eq!(r2.header("content-type"), Some("text/vtt; charset=utf-8"));
        assert!(r2.into_string().unwrap().contains("00:00:02.000 --> 00:00:04.000\nHello SRT"));
    }

    #[test]
    fn returns_502_on_upstream_error_and_handles_range_and_preflight() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let _proxy_guard = ProxyGuard;

        let upstream = MockUpstream::start(|req| match req.url() {
            "/fail" => {
                let _ = req.respond(Response::from_string("boom").with_status_code(StatusCode(500)));
            }
            "/data.bin" => {
                let resp = Response::from_data(b"0123456789abcdef".to_vec())
                    .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/octet-stream"[..]).unwrap());
                let _ = req.respond(resp);
            }
            _ => {
                let _ = req.respond(Response::from_string("nope").with_status_code(StatusCode(404)));
            }
        });

        // Upstream 500 -> proxy returns 502 with CORS header
        let (fail_url, _, _) = start_proxy(&format!("{}/fail", upstream.base), None, None, None).expect("start");
        match ureq::get(&fail_url).timeout(Duration::from_secs(2)).call() {
            Err(ureq::Error::Status(code, resp)) => {
                assert_eq!(code, 502);
                assert_eq!(resp.header("access-control-allow-origin"), Some("*"));
            }
            other => panic!("expected 502, got {other:?}"),
        }

        // CORS preflight allows Range header, and GET with Range returns 200 + payload
        let (data_url, _, _) = start_proxy(&format!("{}/data.bin", upstream.base), None, None, None).expect("start");
        let opt = ureq::request("OPTIONS", &data_url)
            .set("Access-Control-Request-Headers", "Range")
            .timeout(Duration::from_secs(2))
            .call()
            .expect("preflight");
        assert_eq!(opt.status(), 204);
        assert!(opt
            .header("access-control-allow-headers")
            .unwrap_or("")
            .contains("Range"));

        let ranged = ureq::get(&data_url)
            .set("Range", "bytes=0-7")
            .timeout(Duration::from_secs(2))
            .call()
            .expect("range get");
        assert_eq!(ranged.status(), 200);
        assert_eq!(ranged.header("access-control-allow-origin"), Some("*"));
        assert_eq!(ranged.into_string().unwrap(), "0123456789abcdef");
    }

    #[test]
    fn handles_concurrent_requests_and_cleans_up_on_stop() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_t = Arc::clone(&hits);

        let upstream = MockUpstream::start(move |req| {
            let n = hits_t.fetch_add(1, Ordering::SeqCst);
            let _ = req.respond(Response::from_string(format!("chunk-{n}")));
        });

        let (url, _, _) = start_proxy(&format!("{}/seg", upstream.base), None, None, None).expect("start");
        assert!(proxy_active());

        let handles: Vec<_> = (0..6)
            .map(|_| {
                let u = url.clone();
                thread::spawn(move || {
                    let resp = ureq::get(&u).timeout(Duration::from_secs(2)).call().expect("concurrent get");
                    assert_eq!(resp.status(), 200);
                    let body = resp.into_string().unwrap();
                    assert!(body.starts_with("chunk-"), "unexpected body: {body}");
                })
            })
            .collect();

        for h in handles {
            h.join().expect("worker thread panicked");
        }
        assert_eq!(hits.load(Ordering::SeqCst), 6);

        stop_proxy();
        assert!(!proxy_active());
    }
}
