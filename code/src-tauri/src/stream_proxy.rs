//! Localhost HLS proxy — injects Referer/UA the CDN requires so the WebView
//! can play streams in-app (browser forbids setting Referer on XHR).
//! Binds 127.0.0.1 only (server mode reaches the same session through
//! `lan_reply`, on the LAN server's port). Never persists URLs.
//!
//! Every path is prefixed with a random per-session token. Without it, any
//! local process or web page could use the proxy as an open relay (to any
//! http(s) host, with permissive CORS) while a stream is playing.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use std::fmt;
use std::io::{self, Cursor, Read};
use std::net::{SocketAddr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use tiny_http::{Header, Method, Response, Server, StatusCode};
use url::Url;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const PROXY_WORKERS: usize = 16;
const PROXY_QUEUE_CAP: usize = 64;
const SNIFF_BYTES: usize = 256;
const MAX_BUFFERED_TEXT_BYTES: usize = 8 * 1024 * 1024;

pub struct ProxySession {
    pub port: u16,
    token: String,
    referrer: String,
    stop: Arc<AtomicBool>,
    server: Arc<Server>,
}

impl fmt::Debug for ProxySession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProxySession")
            .field("port", &self.port)
            .field("stop", &self.stop.load(Ordering::Relaxed))
            .finish()
    }
}

impl Drop for ProxySession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Ends the accept loop immediately; in-flight workers exit when done.
        self.server.unblock();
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

struct UpstreamResponse {
    status: u16,
    content_type: String,
    content_range: Option<String>,
    accept_ranges: Option<String>,
    content_length: Option<u64>,
    reader: Box<dyn Read + Send + Sync>,
}

fn fetch_upstream(
    method: &Method,
    target: &str,
    referrer: &str,
    range: Option<&str>,
) -> Result<UpstreamResponse, String> {
    let agent = crate::dns::stream_agent();
    let mut req = match method {
        Method::Head => agent.head(target),
        _ => agent.get(target),
    }
    .set("User-Agent", UA)
    .set("Accept", "*/*");
    if let Some(range) = range {
        req = req.set("Range", range);
    }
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
    let resp = match req.call() {
        Ok(resp) => resp,
        Err(ureq::Error::Status(416, resp)) => resp,
        Err(e) => return Err(format!("upstream fetch: {e}")),
    };
    let status = resp.status();
    let content_type = resp
        .header("content-type")
        .unwrap_or("application/octet-stream")
        .to_string();
    let content_range = resp.header("content-range").map(str::to_string);
    let accept_ranges = resp.header("accept-ranges").map(str::to_string);
    let content_length = resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok());
    Ok(UpstreamResponse {
        status,
        content_type,
        content_range,
        accept_ranges,
        content_length,
        reader: resp.into_reader(),
    })
}

fn read_prefix(reader: &mut dyn Read, max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut prefix = vec![0u8; max_bytes];
    let mut filled = 0;
    while filled < max_bytes {
        match reader.read(&mut prefix[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    prefix.truncate(filled);
    Ok(prefix)
}

fn read_capped_with_prefix(
    mut prefix: Vec<u8>,
    mut reader: impl Read,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if prefix.len() > max_bytes {
        return Err(format!("upstream text response exceeded {max_bytes} byte limit"));
    }
    let remaining = (max_bytes - prefix.len()) as u64;
    reader
        .by_ref()
        .take(remaining.saturating_add(1))
        .read_to_end(&mut prefix)
        .map_err(|e| format!("upstream read: {e}"))?;
    if prefix.len() > max_bytes {
        return Err(format!("upstream text response exceeded {max_bytes} byte limit"));
    }
    Ok(prefix)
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
    let upstream = fetch_upstream(&Method::Get, master.as_str(), referrer.unwrap_or(""), None).ok()?;
    if upstream.status != 200 || upstream.content_length.is_some_and(|n| n > MAX_BUFFERED_TEXT_BYTES as u64) {
        return None;
    }
    let body = read_capped_with_prefix(Vec::new(), upstream.reader, MAX_BUFFERED_TEXT_BYTES).ok()?;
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

pub enum ReplyBody {
    Bytes(Vec<u8>),
    Stream(Box<dyn Read + Send>),
}

/// A proxied response, before CORS headers are added.
pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub content_range: Option<String>,
    pub accept_ranges: Option<String>,
    pub content_length: Option<u64>,
    pub body: ReplyBody,
}

impl Reply {
    fn bytes(status: u16, content_type: Option<String>, body: Vec<u8>) -> Self {
        let content_length = Some(body.len() as u64);
        Reply {
            status,
            content_type,
            content_range: None,
            accept_ranges: None,
            content_length,
            body: ReplyBody::Bytes(body),
        }
    }

    fn text(status: u16, body: impl Into<String>) -> Self {
        Reply::bytes(status, None, body.into().into_bytes())
    }

    fn vtt(body: Vec<u8>) -> Self {
        Reply::bytes(200, Some("text/vtt; charset=utf-8".into()), body)
    }

    #[cfg(test)]
    fn into_bytes(self) -> Vec<u8> {
        match self.body {
            ReplyBody::Bytes(b) => b,
            ReplyBody::Stream(mut r) => {
                let mut b = Vec::new();
                let _ = r.read_to_end(&mut b);
                b
            }
        }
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
    Reply::bytes(200, Some(content_type), body)
}

/// Answer one proxied GET/HEAD. Media uses `/<token>/v/<target>`, subtitles use
/// `/<token>/s/<target>`, and rewritten playlist
/// URIs hang off `base` (`http://127.0.0.1:<port>`, or the LAN server's `/p`).
fn reply(method: &Method, path: &str, range: Option<&str>, token: &str, referrer: &str, base: &str) -> Reply {
    if method != &Method::Get && method != &Method::Head {
        return Reply::text(405, "method not allowed");
    }
    let target_prefix = format!("/{token}/v/");
    let subtitle_prefix = format!("/{token}/s/");
    let origin = format!("{base}/{token}");
    if let Some(enc) = path.strip_prefix(&format!("/{token}/m/")) {
        let enc = enc.split('?').next().unwrap_or(enc);
        let Some((v, a)) = enc.split_once('/') else {
            return Reply::text(400, "bad master path");
        };
        return match (decode_target(v), decode_target(a)) {
            (Ok(v), Ok(a)) => {
                let body = synth_master(&v, &a, &origin).into_bytes();
                if method == &Method::Head {
                    Reply {
                        status: 200,
                        content_type: Some("application/vnd.apple.mpegurl".into()),
                        content_range: None,
                        accept_ranges: None,
                        content_length: Some(body.len() as u64),
                        body: ReplyBody::Stream(Box::new(io::empty())),
                    }
                } else {
                    Reply::bytes(200, Some("application/vnd.apple.mpegurl".into()), body)
                }
            }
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
    let mut upstream = match fetch_upstream(method, &target, referrer, range) {
        Ok(u) => u,
        Err(e) => return Reply::text(502, e),
    };

    if method == &Method::Head {
        return Reply {
            status: upstream.status,
            content_type: Some(upstream.content_type),
            content_range: upstream.content_range,
            accept_ranges: upstream.accept_ranges,
            content_length: upstream.content_length,
            body: ReplyBody::Stream(Box::new(io::empty())),
        };
    }

    if upstream.status == 416 {
        return Reply {
            status: 416,
            content_type: Some(upstream.content_type),
            content_range: upstream.content_range,
            accept_ranges: upstream.accept_ranges,
            content_length: upstream.content_length,
            body: ReplyBody::Stream(upstream.reader),
        };
    }

    if subtitle.is_some() {
        if upstream.content_length.is_some_and(|n| n > MAX_BUFFERED_TEXT_BYTES as u64) {
            return Reply::text(502, "upstream subtitle exceeded size limit");
        }
        return match read_capped_with_prefix(Vec::new(), upstream.reader, MAX_BUFFERED_TEXT_BYTES) {
            Ok(body) => subtitle_reply(upstream.content_type, body),
            Err(e) => Reply::text(502, e),
        };
    }

    let prefix = match read_prefix(upstream.reader.as_mut(), SNIFF_BYTES) {
        Ok(p) => p,
        Err(e) => return Reply::text(502, format!("upstream read: {e}")),
    };

    if upstream.status == 200 && is_m3u8(&upstream.content_type, &target, &prefix) {
        if upstream.content_length.is_some_and(|n| n > MAX_BUFFERED_TEXT_BYTES as u64) {
            return Reply::text(502, "upstream playlist exceeded size limit");
        }
        let body = match read_capped_with_prefix(prefix, upstream.reader, MAX_BUFFERED_TEXT_BYTES) {
            Ok(b) => b,
            Err(e) => return Reply::text(502, e),
        };
        let text = String::from_utf8_lossy(&body);
        let rewritten = match Url::parse(&target) {
            Ok(base) => rewrite_m3u8(&text, &base, &origin),
            Err(_) => text.into_owned(),
        };
        return Reply::bytes(200, Some("application/vnd.apple.mpegurl".into()), rewritten.into_bytes());
    }

    if upstream.status == 200 && is_ass(&prefix) {
        if upstream.content_length.is_some_and(|n| n > MAX_BUFFERED_TEXT_BYTES as u64) {
            return Reply::text(502, "upstream subtitle exceeded size limit");
        }
        let body = match read_capped_with_prefix(prefix, upstream.reader, MAX_BUFFERED_TEXT_BYTES) {
            Ok(b) => b,
            Err(e) => return Reply::text(502, e),
        };
        return Reply::vtt(ass_to_vtt(&String::from_utf8_lossy(&body)).into_bytes());
    }

    let content_type = if is_mpeg_ts(&prefix) {
        "video/mp2t".to_string()
    } else {
        upstream.content_type
    };
    let reader: Box<dyn Read + Send> = Box::new(Cursor::new(prefix).chain(upstream.reader));
    Reply {
        status: upstream.status,
        content_type: Some(content_type),
        content_range: upstream.content_range,
        accept_ranges: upstream.accept_ranges,
        content_length: upstream.content_length,
        body: ReplyBody::Stream(reader),
    }
}

pub(crate) fn respond_with_headers(request: tiny_http::Request, r: Reply, extra_headers: &[(&str, &str)]) {
    let mut headers = Vec::new();
    if let Some(ct) = r.content_type {
        if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], ct.into_bytes()) {
            headers.push(h);
        }
    }
    if let Some(cr) = r.content_range {
        if let Ok(h) = Header::from_bytes(&b"Content-Range"[..], cr.into_bytes()) {
            headers.push(h);
        }
    }
    if let Some(ar) = r.accept_ranges {
        if let Ok(h) = Header::from_bytes(&b"Accept-Ranges"[..], ar.into_bytes()) {
            headers.push(h);
        }
    }
    for (k, v) in extra_headers {
        if let Ok(h) = Header::from_bytes(k.as_bytes(), v.as_bytes()) {
            headers.push(h);
        }
    }
    let data_length = r.content_length.and_then(|n| usize::try_from(n).ok());
    let reader: Box<dyn Read + Send> = match r.body {
        ReplyBody::Bytes(b) => Box::new(Cursor::new(b)),
        ReplyBody::Stream(s) => s,
    };
    let mut response = Response::new(StatusCode(r.status), headers, reader, data_length, None)
        .with_chunked_threshold(usize::MAX);
    add_cors(&mut response);
    let _ = request.respond(response);
}

fn respond(request: tiny_http::Request, r: Reply) {
    respond_with_headers(request, r, &[]);
}

fn request_header(req: &tiny_http::Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn handle_one(request: tiny_http::Request, token: &str, referrer: &str, base: &str, stop: &AtomicBool) {
    if stop.load(Ordering::SeqCst) {
        let mut resp = Response::from_string("stopped").with_status_code(StatusCode(503));
        add_cors(&mut resp);
        let _ = request.respond(resp);
        return;
    }

    // CORS preflight
    if request.method() == &Method::Options {
        let mut response = Response::empty(StatusCode(204));
        add_cors(&mut response);
        let _ = request.respond(response);
        return;
    }

    let url_path = request.url().to_string();
    let method = request.method().clone();
    let range = request_header(&request, "Range");
    respond(request, reply(&method, &url_path, range.as_deref(), token, referrer, base));
}

/// The current stream, served through the LAN server (server.rs) instead of
/// the loopback port. `path` is what followed the server's `/p` prefix.
pub fn lan_reply(method: &Method, path: &str, range: Option<&str>, base: &str) -> Reply {
    let session = PROXY
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| (s.token.clone(), s.referrer.clone())));
    match session {
        Some((token, referrer)) => reply(method, path, range, &token, &referrer, base),
        None => Reply::text(404, "no stream playing"),
    }
}

pub(crate) fn add_cors<R: std::io::Read>(response: &mut Response<R>) {
    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]) {
        response.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, HEAD, OPTIONS"[..]) {
        response.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(
        &b"Access-Control-Allow-Headers"[..],
        &b"Content-Type, Range"[..],
    ) {
        response.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(
        &b"Access-Control-Expose-Headers"[..],
        &b"Content-Length, Content-Range, Accept-Ranges"[..],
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
    let server = Arc::new(Server::from_listener(listener, None).map_err(|e| format!("proxy server: {e}"))?);

    let token = session_token()?;
    let base = format!("http://127.0.0.1:{port}");
    let origin = format!("{base}/{token}");

    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::sync_channel::<tiny_http::Request>(PROXY_QUEUE_CAP);
    let rx = Arc::new(Mutex::new(rx));

    for i in 0..PROXY_WORKERS {
        let rx_w = Arc::clone(&rx);
        let token_w = token.clone();
        let referrer_w = referrer.clone();
        let base_w = base.clone();
        let stop_w = Arc::clone(&stop);
        thread::Builder::new()
            .name(format!("toki-proxy-w{i}"))
            .spawn(move || loop {
                let req = {
                    let Ok(guard) = rx_w.lock() else { break };
                    guard.recv()
                };
                match req {
                    Ok(req) => handle_one(req, &token_w, &referrer_w, &base_w, &stop_w),
                    Err(_) => break,
                }
            })
            .map_err(|e| format!("spawn proxy worker: {e}"))?;
    }

    let accept = Arc::clone(&server);
    let stop_a = Arc::clone(&stop);
    thread::Builder::new()
        .name("toki-stream-proxy".into())
        .spawn(move || {
            for req in accept.incoming_requests() {
                if stop_a.load(Ordering::SeqCst) {
                    let mut resp = Response::from_string("stopped").with_status_code(StatusCode(503));
                    add_cors(&mut resp);
                    let _ = req.respond(resp);
                    continue;
                }
                if req.method() == &Method::Options {
                    let mut resp = Response::empty(StatusCode(204));
                    add_cors(&mut resp);
                    let _ = req.respond(resp);
                    continue;
                }
                if let Err(mpsc::TrySendError::Full(req)) = tx.try_send(req) {
                    let mut resp = Response::from_string("proxy busy").with_status_code(StatusCode(503));
                    add_cors(&mut resp);
                    let _ = req.respond(resp);
                }
            }
            // Dropping `tx` unblocks and terminates all idle worker threads.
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
        server,
    };

    let old = {
        let mut slot = PROXY.lock().map_err(|_| "proxy lock poisoned")?;
        slot.replace(session)
    };
    // Drop previous session outside the lock so teardown never blocks PROXY.lock().
    drop(old);

    Ok((playlist_url, subtitle_path, port))
}

pub fn stop_proxy() {
    let old = PROXY.lock().ok().and_then(|mut slot| slot.take());
    drop(old);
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
    use std::sync::Condvar;
    use std::time::{Duration, Instant};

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
        assert_eq!(converted.into_bytes(), expected);

        let supplied = subtitle_reply("application/octet-stream".into(), expected.to_vec());
        assert_eq!(supplied.content_type.as_deref(), Some("text/vtt; charset=utf-8"));
        assert_eq!(supplied.into_bytes(), expected);
    }

    #[test]
    fn synth_master_routes_both_tracks_through_proxy() {
        let token = "tok";
        let base = "http://127.0.0.1:9";
        let path = format!("/{token}{}", master_path_for("https://cdn.x/v.m3u8", "https://cdn.x/a.m3u8"));
        let r = reply(&Method::Get, &path, None, token, "", base);
        assert_eq!(r.status, 200);
        let body = String::from_utf8(r.into_bytes()).unwrap();
        let audio = format!("URI=\"{base}/{token}{}\"", proxy_path_for("https://cdn.x/a.m3u8"));
        assert!(body.contains(&audio), "{body}");
        assert!(body.contains(&format!("{base}/{token}{}", proxy_path_for("https://cdn.x/v.m3u8"))));
        assert!(body.contains("AUDIO=\"aud\""));
        assert_eq!(
            reply(&Method::Get, &format!("/other{}", master_path_for("https://a/", "https://b/")), None, token, "", base).status,
            404
        );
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

    struct PatternReader {
        remaining: usize,
        offset: usize,
    }

    impl Read for PatternReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.remaining == 0 {
                return Ok(0);
            }
            let n = buf.len().min(self.remaining);
            for (i, byte) in buf[..n].iter_mut().enumerate() {
                *byte = ((self.offset + i) % 251) as u8;
            }
            self.offset += n;
            self.remaining -= n;
            Ok(n)
        }
    }

    #[test]
    fn concurrent_requests_do_not_block_on_slow_upstream() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let arrived = Arc::new((Mutex::new(false), Condvar::new()));

        let cdn = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_t = Arc::clone(&cdn);
        let gate_t = Arc::clone(&gate);
        let arrived_t = Arc::clone(&arrived);
        thread::spawn(move || {
            for req in cdn_t.incoming_requests() {
                let gate_r = Arc::clone(&gate_t);
                let arrived_r = Arc::clone(&arrived_t);
                thread::spawn(move || match req.url() {
                    "/slow.ts" => {
                        {
                            let (lock, cv) = &*arrived_r;
                            *lock.lock().unwrap() = true;
                            cv.notify_all();
                        }
                        let (lock, cv) = &*gate_r;
                        let mut released = lock.lock().unwrap();
                        while !*released {
                            released = cv.wait(released).unwrap();
                        }
                        let _ = req.respond(Response::from_string("SLOW"));
                    }
                    "/fast.ts" => {
                        let _ = req.respond(Response::from_string("FAST"));
                    }
                    "/sub.vtt" => {
                        let _ = req.respond(Response::from_string("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n"));
                    }
                    _ => {
                        let _ = req.respond(Response::empty(StatusCode(404)));
                    }
                });
            }
        });

        let slow_url = format!("http://127.0.0.1:{cdn_port}/slow.ts");
        let fast_url = format!("http://127.0.0.1:{cdn_port}/fast.ts");
        let sub_url = format!("http://127.0.0.1:{cdn_port}/sub.vtt");
        let (playlist, sub_proxy, port) = start_proxy(&slow_url, None, None, Some(&sub_url)).expect("start");
        let token = playlist
            .strip_prefix(&format!("http://127.0.0.1:{port}/"))
            .unwrap()
            .split('/')
            .next()
            .unwrap()
            .to_string();

        let slow_proxy = format!("http://127.0.0.1:{port}/{token}{}", proxy_path_for(&slow_url));
        let fast_proxy = format!("http://127.0.0.1:{port}/{token}{}", proxy_path_for(&fast_url));
        let sub_proxy = sub_proxy.unwrap();

        let slow_handle = thread::spawn(move || {
            ureq::get(&slow_proxy)
                .timeout(Duration::from_secs(5))
                .call()
                .expect("slow")
                .into_string()
                .unwrap()
        });

        // Wait until the slow request is actively stalled at the upstream CDN.
        {
            let (lock, cv) = &*arrived;
            let mut seen = lock.lock().unwrap();
            while !*seen {
                let (guard, timeout) = cv.wait_timeout(seen, Duration::from_secs(3)).unwrap();
                assert!(!timeout.timed_out(), "slow request never reached upstream");
                seen = guard;
            }
        }

        let start = Instant::now();
        let opt = ureq::request("OPTIONS", &fast_proxy)
            .timeout(Duration::from_secs(2))
            .call()
            .expect("OPTIONS");
        assert_eq!(opt.status(), 204);
        assert_eq!(opt.header("access-control-allow-methods"), Some("GET, HEAD, OPTIONS"));
        assert_eq!(
            opt.header("access-control-expose-headers"),
            Some("Content-Length, Content-Range, Accept-Ranges")
        );

        let fast = ureq::get(&fast_proxy)
            .timeout(Duration::from_secs(2))
            .call()
            .expect("fast segment")
            .into_string()
            .unwrap();
        assert_eq!(fast, "FAST");

        let sub = ureq::get(&sub_proxy)
            .timeout(Duration::from_secs(2))
            .call()
            .expect("subtitle");
        assert_eq!(sub.header("content-type"), Some("text/vtt; charset=utf-8"));
        assert!(sub.into_string().unwrap().starts_with("WEBVTT"));
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "concurrent requests took too long: {:?}",
            start.elapsed()
        );

        // Release stalled upstream.
        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        assert_eq!(slow_handle.join().unwrap(), "SLOW");
        stop_proxy();
        cdn.unblock();
    }

    #[test]
    fn teardown_does_not_block_on_stalled_upstream() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let arrived = Arc::new((Mutex::new(false), Condvar::new()));

        let cdn = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_t = Arc::clone(&cdn);
        let gate_t = Arc::clone(&gate);
        let arrived_t = Arc::clone(&arrived);
        thread::spawn(move || {
            for req in cdn_t.incoming_requests() {
                let gate_r = Arc::clone(&gate_t);
                let arrived_r = Arc::clone(&arrived_t);
                thread::spawn(move || {
                    {
                        let (lock, cv) = &*arrived_r;
                        *lock.lock().unwrap() = true;
                        cv.notify_all();
                    }
                    let (lock, cv) = &*gate_r;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = cv.wait(released).unwrap();
                    }
                    let _ = req.respond(Response::from_string("DONE"));
                });
            }
        });

        let target = format!("http://127.0.0.1:{cdn_port}/stalled.ts");
        let (playlist, _, _) = start_proxy(&target, None, None, None).expect("start 1");
        let _stalled = thread::spawn(move || {
            let _ = ureq::get(&playlist).timeout(Duration::from_secs(5)).call();
        });

        {
            let (lock, cv) = &*arrived;
            let mut seen = lock.lock().unwrap();
            while !*seen {
                let (guard, timeout) = cv.wait_timeout(seen, Duration::from_secs(3)).unwrap();
                assert!(!timeout.timed_out(), "stalled request never reached upstream");
                seen = guard;
            }
        }

        // Switching episode (start_proxy) must complete in < 50ms.
        let t0 = Instant::now();
        let _ = start_proxy(&target, None, None, None).expect("start 2");
        assert!(
            t0.elapsed() < Duration::from_millis(50),
            "start_proxy blocked for {:?}",
            t0.elapsed()
        );
        assert!(proxy_active());

        // Stopping proxy must complete in < 50ms and not block proxy_active or lan_reply.
        let t1 = Instant::now();
        stop_proxy();
        assert!(
            t1.elapsed() < Duration::from_millis(50),
            "stop_proxy blocked for {:?}",
            t1.elapsed()
        );
        assert!(!proxy_active());
        assert_eq!(lan_reply(&Method::Get, "/x/v/aHR0cDovL2V4YW1wbGUuY29t", None, "http://127.0.0.1/p").status, 404);

        // Release upstream so the detached worker finishes promptly.
        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        cdn.unblock();
    }

    #[test]
    fn range_head_and_416_forwarded_on_loopback() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        let data: Vec<u8> = (0..4096usize).map(|i| (i % 251) as u8).collect();
        let data_c = Arc::new(data.clone());

        let cdn = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_t = Arc::clone(&cdn);
        thread::spawn(move || {
            for req in cdn_t.incoming_requests() {
                let range = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("Range"))
                    .map(|h| h.value.as_str().to_string());
                if req.method() == &Method::Head {
                    let headers = vec![
                        Header::from_bytes(&b"Content-Type"[..], &b"video/mp4"[..]).unwrap(),
                        Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                    ];
                    let _ = req.respond(Response::new(
                        StatusCode(200),
                        headers,
                        io::empty(),
                        Some(data_c.len()),
                        None,
                    ));
                    continue;
                }
                match range.as_deref() {
                    Some("bytes=0-1023") => {
                        let slice = data_c[..1024].to_vec();
                        let headers = vec![
                            Header::from_bytes(&b"Content-Type"[..], &b"video/mp4"[..]).unwrap(),
                            Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                            Header::from_bytes(&b"Content-Range"[..], b"bytes 0-1023/4096".as_slice()).unwrap(),
                        ];
                        let _ = req.respond(Response::new(
                            StatusCode(206),
                            headers,
                            Cursor::new(slice),
                            Some(1024),
                            None,
                        ));
                    }
                    Some("bytes=5000-6000") => {
                        let headers = vec![
                            Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                            Header::from_bytes(&b"Content-Range"[..], b"bytes */4096".as_slice()).unwrap(),
                        ];
                        let _ = req.respond(Response::new(
                            StatusCode(416),
                            headers,
                            io::empty(),
                            Some(0),
                            None,
                        ));
                    }
                    _ => {
                        let headers = vec![
                            Header::from_bytes(&b"Content-Type"[..], &b"video/mp4"[..]).unwrap(),
                            Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                        ];
                        let _ = req.respond(Response::new(
                            StatusCode(200),
                            headers,
                            Cursor::new((*data_c).clone()),
                            Some(data_c.len()),
                            None,
                        ));
                    }
                }
            }
        });

        let target = format!("http://127.0.0.1:{cdn_port}/video.mp4");
        let (url, _, _) = start_proxy(&target, None, None, None).expect("start");

        // 206 Partial Content
        let resp = ureq::get(&url)
            .set("Range", "bytes=0-1023")
            .timeout(Duration::from_secs(5))
            .call()
            .expect("range 206");
        assert_eq!(resp.status(), 206);
        assert_eq!(resp.header("content-range"), Some("bytes 0-1023/4096"));
        assert_eq!(resp.header("accept-ranges"), Some("bytes"));
        assert_eq!(resp.header("content-length"), Some("1024"));
        assert_eq!(
            resp.header("access-control-expose-headers"),
            Some("Content-Length, Content-Range, Accept-Ranges")
        );
        let mut body = Vec::new();
        resp.into_reader().read_to_end(&mut body).unwrap();
        assert_eq!(body, data[..1024]);

        // 416 Range Not Satisfiable
        match ureq::get(&url)
            .set("Range", "bytes=5000-6000")
            .timeout(Duration::from_secs(5))
            .call()
        {
            Err(ureq::Error::Status(416, resp)) => {
                assert_eq!(resp.header("content-range"), Some("bytes */4096"));
                assert_eq!(resp.header("accept-ranges"), Some("bytes"));
                assert_eq!(
                    resp.header("access-control-expose-headers"),
                    Some("Content-Length, Content-Range, Accept-Ranges")
                );
            }
            other => panic!("expected 416, got {other:?}"),
        }

        // HEAD
        let head = ureq::head(&url)
            .timeout(Duration::from_secs(5))
            .call()
            .expect("HEAD");
        assert_eq!(head.status(), 200);
        assert_eq!(head.header("content-length"), Some("4096"));
        assert_eq!(head.header("accept-ranges"), Some("bytes"));
        let mut head_body = Vec::new();
        head.into_reader().read_to_end(&mut head_body).unwrap();
        assert!(head_body.is_empty());

        stop_proxy();
        cdn.unblock();
    }

    #[test]
    fn streams_over_64_mib_and_rejects_oversized_playlist() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());
        const LARGE_LEN: usize = 65 * 1024 * 1024;
        const OVERSIZED_PLAYLIST_LEN: usize = MAX_BUFFERED_TEXT_BYTES + 1024;

        let cdn = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let cdn_port = cdn.server_addr().to_ip().unwrap().port();
        let cdn_t = Arc::clone(&cdn);
        thread::spawn(move || {
            for req in cdn_t.incoming_requests() {
                thread::spawn(move || match req.url() {
                    "/large.bin" => {
                        let headers = vec![
                            Header::from_bytes(&b"Content-Type"[..], &b"application/octet-stream"[..]).unwrap(),
                        ];
                        let reader = PatternReader { remaining: LARGE_LEN, offset: 0 };
                        let _ = req.respond(
                            Response::new(
                                StatusCode(200),
                                headers,
                                reader,
                                Some(LARGE_LEN),
                                None,
                            )
                            .with_chunked_threshold(usize::MAX),
                        );
                    }
                    "/huge.m3u8" => {
                        let headers = vec![
                            Header::from_bytes(&b"Content-Type"[..], &b"application/vnd.apple.mpegurl"[..]).unwrap(),
                        ];
                        let header = Cursor::new(b"#EXTM3U\n".to_vec());
                        let filler = io::repeat(b'a').take(OVERSIZED_PLAYLIST_LEN as u64);
                        let _ = req.respond(Response::new(
                            StatusCode(200),
                            headers,
                            header.chain(filler),
                            None,
                            None,
                        ));
                    }
                    _ => {
                        let _ = req.respond(Response::empty(StatusCode(404)));
                    }
                });
            }
        });

        let large_url = format!("http://127.0.0.1:{cdn_port}/large.bin");
        let huge_m3u8_url = format!("http://127.0.0.1:{cdn_port}/huge.m3u8");
        let (large_proxy, _, port) = start_proxy(&large_url, None, None, None).expect("start");
        let token = large_proxy
            .strip_prefix(&format!("http://127.0.0.1:{port}/"))
            .unwrap()
            .split('/')
            .next()
            .unwrap()
            .to_string();
        let huge_proxy = format!("http://127.0.0.1:{port}/{token}{}", proxy_path_for(&huge_m3u8_url));

        // Stream 65 MiB (> 64 MiB) and verify every byte without buffering all 65 MiB.
        let resp = ureq::get(&large_proxy).call().expect("large stream");
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.header("content-length"), Some(&LARGE_LEN.to_string() as &str));
        let mut reader = resp.into_reader();
        let mut buf = vec![0u8; 64 * 1024];
        let mut total = 0usize;
        loop {
            let n = reader.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            for (i, &b) in buf[..n].iter().enumerate() {
                assert_eq!(b, ((total + i) % 251) as u8, "mismatch at byte {}", total + i);
            }
            total += n;
        }
        assert_eq!(total, LARGE_LEN);

        // Oversized playlist returns 502 Bad Gateway instead of truncated text.
        match ureq::get(&huge_proxy).timeout(Duration::from_secs(10)).call() {
            Err(ureq::Error::Status(code, _)) => assert_eq!(code, 502),
            other => panic!("expected 502 for oversized playlist, got {other:?}"),
        }

        stop_proxy();
        cdn.unblock();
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
