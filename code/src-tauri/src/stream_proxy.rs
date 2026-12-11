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
const DEFAULT_BANDWIDTH: u64 = 5_000_000;
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_PLAYLIST_MAX_BYTES: u64 = 2 * 1024 * 1024;
const PROBE_SEGMENT_MAX_BYTES: usize = 256 * 1024;
const PROBE_FALLBACK_MAX_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct StreamMetadata {
    bandwidth: u64,
    codecs: Option<String>,
}

#[derive(Debug)]
pub struct ProxySession {
    pub port: u16,
    token: String,
    referrer: String,
    master_meta: Option<StreamMetadata>,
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

fn synth_master(video: &str, audio: &str, origin: &str, meta: Option<&StreamMetadata>) -> String {
    let bandwidth = meta
        .map(|m| m.bandwidth)
        .filter(|&b| b > 0)
        .unwrap_or(DEFAULT_BANDWIDTH);
    let codecs_attr = meta
        .and_then(|m| m.codecs.as_deref())
        .map(|c| format!(",CODECS=\"{c}\""))
        .unwrap_or_default();
    format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Audio\",DEFAULT=YES,AUTOSELECT=YES,URI=\"{origin}{}\"\n#EXT-X-STREAM-INF:BANDWIDTH={bandwidth}{codecs_attr},AUDIO=\"aud\"\n{origin}{}\n",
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

#[derive(Debug, Clone, PartialEq)]
struct FirstSegment {
    url: String,
    duration: f64,
    byterange: Option<(u64, u64)>,
}

fn parse_byterange(value: &str) -> Option<(u64, u64)> {
    let value = value.trim();
    if let Some((len_s, off_s)) = value.split_once('@') {
        let len = len_s.trim().parse::<u64>().ok()?;
        let off = off_s.trim().parse::<u64>().ok()?;
        (len > 0).then_some((len, off))
    } else {
        let len = value.parse::<u64>().ok()?;
        (len > 0).then_some((len, 0))
    }
}

fn parse_first_segment(body: &str, base: &Url) -> Option<FirstSegment> {
    let mut duration: Option<f64> = None;
    let mut byterange: Option<(u64, u64)> = None;

    for raw_line in body.lines() {
        let line = raw_line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let dur_str = rest.split(',').next().unwrap_or("").trim();
            if let Ok(d) = dur_str.parse::<f64>() {
                if d.is_finite() && d > 0.0 {
                    duration = Some(d);
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            if let Some(br) = parse_byterange(rest) {
                byterange = Some(br);
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(dur) = duration {
            let url = absolute_from(base, line)?;
            return Some(FirstSegment {
                url,
                duration: dur,
                byterange,
            });
        }
    }
    None
}

fn ts_packet_payload(pkt: &[u8]) -> Option<(u16, bool, &[u8])> {
    if pkt.len() != 188 || pkt[0] != 0x47 {
        return None;
    }
    if (pkt[1] & 0x80) != 0 {
        return None; // Transport Error Indicator
    }
    let pusi = (pkt[1] & 0x40) != 0;
    let pid = (((pkt[1] & 0x1F) as u16) << 8) | (pkt[2] as u16);
    let afc = (pkt[3] >> 4) & 0x03;
    let payload_start = match afc {
        0b01 => 4,
        0b11 => {
            let af_len = pkt[4] as usize;
            5 + af_len
        }
        _ => return None,
    };
    if payload_start >= 188 {
        return None;
    }
    Some((pid, pusi, &pkt[payload_start..]))
}

fn parse_pat_pmt_pid(payload: &[u8]) -> Option<u16> {
    if payload.is_empty() {
        return None;
    }
    let pointer = payload[0] as usize;
    let sec = payload.get(1 + pointer..)?;
    if sec.len() < 8 || sec[0] != 0x00 {
        return None;
    }
    let section_len = (((sec[1] & 0x0F) as usize) << 8) | (sec[2] as usize);
    let end = (3 + section_len).saturating_sub(4).min(sec.len());
    let mut pos = 8;
    while pos + 4 <= end {
        let program_num = u16::from_be_bytes([sec[pos], sec[pos + 1]]);
        let pid = (((sec[pos + 2] & 0x1F) as u16) << 8) | (sec[pos + 3] as u16);
        if program_num != 0 {
            return Some(pid);
        }
        pos += 4;
    }
    None
}

fn parse_pmt_streams(payload: &[u8]) -> Vec<(u8, u16)> {
    let mut out = Vec::new();
    if payload.is_empty() {
        return out;
    }
    let pointer = payload[0] as usize;
    let Some(sec) = payload.get(1 + pointer..) else {
        return out;
    };
    if sec.len() < 12 || sec[0] != 0x02 {
        return out;
    }
    let section_len = (((sec[1] & 0x0F) as usize) << 8) | (sec[2] as usize);
    let end = (3 + section_len).saturating_sub(4).min(sec.len());
    let program_info_len = (((sec[10] & 0x0F) as usize) << 8) | (sec[11] as usize);
    let mut pos = 12 + program_info_len;
    while pos + 5 <= end {
        let stream_type = sec[pos];
        let elementary_pid = (((sec[pos + 1] & 0x1F) as u16) << 8) | (sec[pos + 2] as u16);
        let es_info_len = (((sec[pos + 3] & 0x0F) as usize) << 8) | (sec[pos + 4] as usize);
        out.push((stream_type, elementary_pid));
        pos += 5 + es_info_len;
    }
    out
}

fn extract_h264_codec(es: &[u8]) -> Option<String> {
    if es.len() < 7 {
        return None;
    }
    let mut i = 0;
    while i + 6 < es.len() {
        if es[i] == 0x00 && es[i + 1] == 0x00 && es[i + 2] == 0x01 {
            let nal_type = es[i + 3] & 0x1F;
            if nal_type == 7 {
                return Some(format!(
                    "avc1.{:02x}{:02x}{:02x}",
                    es[i + 4],
                    es[i + 5],
                    es[i + 6]
                ));
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    None
}

fn extract_adts_aac_codec(es: &[u8]) -> Option<String> {
    if es.len() < 7 {
        return None;
    }
    for i in 0..=es.len() - 7 {
        // 12-bit syncword 0xFFF, layer == 0b00
        if es[i] == 0xFF && (es[i + 1] & 0xF6) == 0xF0 {
            let sampling_freq_idx = (es[i + 2] >> 2) & 0x0F;
            if sampling_freq_idx < 13 {
                let aot = ((es[i + 2] >> 6) & 0x03) + 1;
                return Some(format!("mp4a.40.{aot}"));
            }
        }
    }
    None
}

fn append_pes_payload(buf: &mut Vec<u8>, started: &mut bool, pusi: bool, payload: &[u8], cap: usize) {
    if buf.len() >= cap {
        return;
    }
    if pusi {
        if payload.len() >= 9 && payload[0] == 0x00 && payload[1] == 0x00 && payload[2] == 0x01 {
            let header_data_len = payload[8] as usize;
            let es_start = 9 + header_data_len;
            *started = true;
            if es_start < payload.len() {
                let remain = cap - buf.len();
                let slice = &payload[es_start..];
                buf.extend_from_slice(&slice[..slice.len().min(remain)]);
            }
        }
    } else if *started {
        let remain = cap - buf.len();
        buf.extend_from_slice(&payload[..payload.len().min(remain)]);
    }
}

/// Extract `(video_codec, audio_codec)` RFC 6381 strings from MPEG-TS bytes.
fn parse_mpeg_ts_codecs(data: &[u8]) -> (Option<String>, Option<String>) {
    if !is_mpeg_ts(data) {
        return (None, None);
    }

    let mut pmt_pid: Option<u16> = None;
    for pkt in data.chunks_exact(188) {
        if let Some((pid, pusi, payload)) = ts_packet_payload(pkt) {
            if pid == 0x0000 && pusi {
                if let Some(found) = parse_pat_pmt_pid(payload) {
                    pmt_pid = Some(found);
                    break;
                }
            }
        }
    }
    let Some(pmt_pid) = pmt_pid else {
        return (None, None);
    };

    let mut video_stream: Option<(u8, u16)> = None;
    let mut audio_stream: Option<(u8, u16)> = None;
    for pkt in data.chunks_exact(188) {
        if let Some((pid, pusi, payload)) = ts_packet_payload(pkt) {
            if pid == pmt_pid && pusi {
                for (stream_type, es_pid) in parse_pmt_streams(payload) {
                    match stream_type {
                        0x1B | 0x24 if video_stream.is_none() => {
                            video_stream = Some((stream_type, es_pid));
                        }
                        0x0F if audio_stream.is_none() => {
                            audio_stream = Some((stream_type, es_pid));
                        }
                        _ => {}
                    }
                }
                if video_stream.is_some() || audio_stream.is_some() {
                    break;
                }
            }
        }
    }

    let video_pid = video_stream.and_then(|(st, pid)| (st == 0x1B).then_some(pid));
    let audio_pid = audio_stream.map(|(_, pid)| pid);

    const ES_CAP: usize = 16 * 1024;
    let mut video_es = Vec::new();
    let mut video_started = false;
    let mut audio_es = Vec::new();
    let mut audio_started = false;

    if video_pid.is_some() || audio_pid.is_some() {
        for pkt in data.chunks_exact(188) {
            let Some((pid, pusi, payload)) = ts_packet_payload(pkt) else {
                continue;
            };
            if Some(pid) == video_pid {
                append_pes_payload(&mut video_es, &mut video_started, pusi, payload, ES_CAP);
            } else if Some(pid) == audio_pid {
                append_pes_payload(&mut audio_es, &mut audio_started, pusi, payload, ES_CAP);
            }
            let v_done = video_pid.is_none() || video_es.len() >= ES_CAP;
            let a_done = audio_pid.is_none() || audio_es.len() >= ES_CAP;
            if v_done && a_done {
                break;
            }
        }
    }

    let video_codec = match video_stream {
        Some((0x1B, _)) => extract_h264_codec(&video_es),
        Some((0x24, _)) => Some("hvc1.1.6.L93.B0".to_string()),
        _ => None,
    };
    let audio_codec = match audio_stream {
        Some((0x0F, _)) => extract_adts_aac_codec(&audio_es).or_else(|| Some("mp4a.40.2".to_string())),
        _ => None,
    };

    (video_codec, audio_codec)
}

fn compute_bandwidth_bps(bytes: u64, duration_secs: f64) -> Option<u64> {
    if bytes == 0 || !duration_secs.is_finite() || duration_secs <= 0.0 {
        return None;
    }
    let bps = ((bytes as f64) * 8.0 / duration_secs).round();
    if bps.is_finite() && bps >= 1.0 {
        Some(bps as u64)
    } else {
        None
    }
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

fn build_upstream_request(target: &str, referrer: &str, timeout: Duration) -> ureq::Request {
    let mut req = crate::dns::stream_agent()
        .get(target)
        .set("User-Agent", UA)
        .set("Accept", "*/*")
        .timeout(timeout);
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
    req
}

fn fetch_upstream(target: &str, referrer: &str) -> Result<(String, Vec<u8>), String> {
    let resp = build_upstream_request(target, referrer, Duration::from_secs(30))
        .call()
        .map_err(|e| format!("upstream fetch: {e}"))?;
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

fn probe_track(playlist_url: &str, referrer: &str) -> Option<(u64, Option<String>, Option<String>)> {
    let base = Url::parse(playlist_url).ok()?;
    let pl_resp = build_upstream_request(playlist_url, referrer, PROBE_TIMEOUT)
        .call()
        .ok()?;
    let mut pl_bytes = Vec::new();
    pl_resp
        .into_reader()
        .take(PROBE_PLAYLIST_MAX_BYTES)
        .read_to_end(&mut pl_bytes)
        .ok()?;
    let pl_text = String::from_utf8_lossy(&pl_bytes);
    let first = parse_first_segment(&pl_text, &base)?;

    let mut seg_req = build_upstream_request(&first.url, referrer, PROBE_TIMEOUT);
    if let Some((len, off)) = first.byterange {
        let fetch_len = len.min(PROBE_SEGMENT_MAX_BYTES as u64);
        let end = off.saturating_add(fetch_len.saturating_sub(1));
        seg_req = seg_req.set("Range", &format!("bytes={off}-{end}"));
    }
    let seg_resp = seg_req.call().ok()?;
    let status = seg_resp.status();
    let content_length = seg_resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&n| n > 0);

    let known_size = first.byterange.map(|(len, _)| len).or(content_length);
    let mut reader = seg_resp.into_reader();
    let mut sample = Vec::new();
    if let Some((_, off)) = first.byterange {
        if status == 200 && off > 0 {
            let skipped = std::io::copy(&mut reader.by_ref().take(off), &mut std::io::sink()).ok()?;
            if skipped < off {
                return None;
            }
        }
    }
    let read_limit = if known_size.is_some() {
        PROBE_SEGMENT_MAX_BYTES as u64
    } else {
        PROBE_FALLBACK_MAX_BYTES
    };
    reader.take(read_limit).read_to_end(&mut sample).ok()?;

    if !is_mpeg_ts(&sample) {
        return None;
    }

    let size_bytes = known_size.unwrap_or(sample.len() as u64);
    let bps = compute_bandwidth_bps(size_bytes, first.duration)?;
    let (v_codec, a_codec) = parse_mpeg_ts_codecs(&sample);
    Some((bps, v_codec, a_codec))
}

fn probe_split_stream(video_url: &str, audio_url: &str, referrer: &str) -> Option<StreamMetadata> {
    let (video_res, audio_res) = thread::scope(|s| {
        let v = s.spawn(|| probe_track(video_url, referrer));
        let a = s.spawn(|| probe_track(audio_url, referrer));
        (v.join().ok().flatten(), a.join().ok().flatten())
    });

    let (v_bps, v_codec, _) = video_res?;
    let (a_bps, _, a_codec) = audio_res?;
    let bandwidth = v_bps.saturating_add(a_bps);
    if bandwidth == 0 {
        return None;
    }
    let codecs = match (v_codec, a_codec) {
        (Some(v), Some(a)) => Some(format!("{v},{a}")),
        _ => None,
    };
    Some(StreamMetadata { bandwidth, codecs })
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
fn reply(
    path: &str,
    token: &str,
    referrer: &str,
    base: &str,
    master_meta: Option<&StreamMetadata>,
) -> Reply {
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
                body: synth_master(&v, &a, &origin, master_meta).into_bytes(),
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

fn handle_one(
    request: tiny_http::Request,
    token: &str,
    referrer: &str,
    base: &str,
    master_meta: Option<&StreamMetadata>,
    stop: &AtomicBool,
) {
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

    respond(request, reply(&url_path, token, referrer, base, master_meta));
}

/// The current stream, served through the LAN server (server.rs) instead of
/// the loopback port. `path` is what followed the server's `/p` prefix.
pub fn lan_reply(path: &str, base: &str) -> Reply {
    let session = PROXY.lock().ok().and_then(|g| {
        g.as_ref()
            .map(|s| (s.token.clone(), s.referrer.clone(), s.master_meta.clone()))
    });
    match session {
        Some((token, referrer, master_meta)) => {
            reply(path, &token, &referrer, base, master_meta.as_ref())
        }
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

    let audio_url = audio_url
        .map(str::trim)
        .filter(|a| a.starts_with("http://") || a.starts_with("https://"));
    let master_meta = audio_url.and_then(|a| probe_split_stream(stream_url, a, &referrer));

    let stop = Arc::new(AtomicBool::new(false));
    let stop_t = Arc::clone(&stop);
    let referrer_t = referrer.clone();
    let token_t = token.clone();
    let master_meta_t = master_meta.clone();

    let join = thread::Builder::new()
        .name("toki-stream-proxy".into())
        .spawn(move || {
            // tiny_http recv blocks; check stop between requests.
            while !stop_t.load(Ordering::SeqCst) {
                // recv_timeout yields Ok(None) on timeout; errors are transient.
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(500)) {
                    handle_one(req, &token_t, &referrer_t, &base, master_meta_t.as_ref(), &stop_t);
                }
            }
        })
        .map_err(|e| format!("spawn proxy thread: {e}"))?;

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
        master_meta,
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
        let r = reply(&path, token, "", base, None);
        assert_eq!(r.status, 200);
        let body = String::from_utf8(r.body).unwrap();
        let audio = format!("URI=\"{base}/{token}{}\"", proxy_path_for("https://cdn.x/a.m3u8"));
        assert!(body.contains(&audio), "{body}");
        assert!(body.contains(&format!("{base}/{token}{}", proxy_path_for("https://cdn.x/v.m3u8"))));
        assert!(body.contains("BANDWIDTH=5000000,AUDIO=\"aud\""));
        assert!(!body.contains("CODECS="));
        assert_eq!(reply(&format!("/other{}", master_path_for("https://a/", "https://b/")), token, "", base, None).status, 404);
    }

    fn make_ts_packet(pid: u16, pusi: bool, adaptation_len: Option<usize>, payload: &[u8]) -> [u8; 188] {
        let mut pkt = [0xFFu8; 188];
        pkt[0] = 0x47;
        pkt[1] = (if pusi { 0x40 } else { 0x00 }) | (((pid >> 8) as u8) & 0x1F);
        pkt[2] = (pid & 0xFF) as u8;
        let payload_start = if let Some(af_len) = adaptation_len {
            pkt[3] = 0x30; // adaptation field + payload
            pkt[4] = af_len as u8;
            if af_len > 0 {
                pkt[5] = 0x00;
            }
            5 + af_len
        } else {
            pkt[3] = 0x10; // payload only
            4
        };
        let n = payload.len().min(188 - payload_start);
        pkt[payload_start..payload_start + n].copy_from_slice(&payload[..n]);
        pkt
    }

    fn make_pat_packet(pmt_pid: u16) -> [u8; 188] {
        // pointer=0, table_id=0x00, section_len=13 (5 header + 4 entry + 4 crc)
        let payload = [
            0x00, // pointer_field
            0x00, // table_id (PAT)
            0xB0, 0x0D, // section_syntax_indicator + section_length = 13
            0x00, 0x01, // transport_stream_id
            0xC1, 0x00, 0x00, // version/current_next, section_num, last_section_num
            0x00, 0x01, // program_number = 1
            0xE0 | (((pmt_pid >> 8) as u8) & 0x1F),
            (pmt_pid & 0xFF) as u8,
            0x00, 0x00, 0x00, 0x00, // dummy CRC32
        ];
        make_ts_packet(0x0000, true, None, &payload)
    }

    fn make_pmt_packet(pmt_pid: u16, streams: &[(u8, u16)]) -> [u8; 188] {
        let section_len = 9 + streams.len() * 5 + 4;
        let mut payload = vec![
            0x00, // pointer_field
            0x02, // table_id (PMT)
            0xB0 | (((section_len >> 8) as u8) & 0x0F),
            (section_len & 0xFF) as u8,
            0x00, 0x01, // program_number
            0xC1, 0x00, 0x00, // version, sec, last_sec
            0xE1, 0x00, // PCR_PID = 0x0100
            0xF0, 0x00, // program_info_length = 0
        ];
        for &(stream_type, es_pid) in streams {
            payload.push(stream_type);
            payload.push(0xE0 | (((es_pid >> 8) as u8) & 0x1F));
            payload.push((es_pid & 0xFF) as u8);
            payload.push(0xF0);
            payload.push(0x00); // es_info_length = 0
        }
        payload.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // dummy CRC32
        make_ts_packet(pmt_pid, true, None, &payload)
    }

    fn make_pes_packet(pid: u16, stream_id: u8, adaptation_len: Option<usize>, es: &[u8]) -> [u8; 188] {
        let mut payload = vec![
            0x00, 0x00, 0x01, stream_id, // PES start code + stream_id
            0x00, 0x00, // PES packet length (unbounded)
            0x80, 0x00, // flags
            0x00, // PES header_data_length = 0
        ];
        payload.extend_from_slice(es);
        make_ts_packet(pid, true, adaptation_len, &payload)
    }

    fn build_synthetic_ts(streams: &[(u8, u16)], es_packets: &[[u8; 188]], total_packets: usize) -> Vec<u8> {
        let pmt_pid = 0x1000;
        let mut out = Vec::with_capacity(total_packets.max(2 + es_packets.len()) * 188);
        out.extend_from_slice(&make_pat_packet(pmt_pid));
        out.extend_from_slice(&make_pmt_packet(pmt_pid, streams));
        for pkt in es_packets {
            out.extend_from_slice(pkt);
        }
        while out.len() < total_packets * 188 {
            out.extend_from_slice(&make_ts_packet(0x1FFF, false, None, &[])); // null padding packet
        }
        out
    }

    #[test]
    fn parse_first_segment_handles_extinf_and_byterange() {
        let base = Url::parse("https://cdn.example/vod/1080/index.m3u8").unwrap();

        let simple = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.5,title\nseg0.ts\n#EXTINF:4.5,\nseg1.ts\n";
        assert_eq!(
            parse_first_segment(simple, &base),
            Some(FirstSegment {
                url: "https://cdn.example/vod/1080/seg0.ts".into(),
                duration: 4.5,
                byterange: None,
            })
        );

        let byteranged = "#EXTM3U\n#EXTINF:6.006,\n#EXT-X-BYTERANGE:123456@789\nmedia.ts\n";
        assert_eq!(
            parse_first_segment(byteranged, &base),
            Some(FirstSegment {
                url: "https://cdn.example/vod/1080/media.ts".into(),
                duration: 6.006,
                byterange: Some((123_456, 789)),
            })
        );

        let br_no_offset = "#EXTM3U\n#EXT-X-BYTERANGE:50000\n#EXTINF:2,\nhttps://other.cdn/a.ts\n";
        assert_eq!(
            parse_first_segment(br_no_offset, &base),
            Some(FirstSegment {
                url: "https://other.cdn/a.ts".into(),
                duration: 2.0,
                byterange: Some((50_000, 0)),
            })
        );

        assert_eq!(parse_first_segment("#EXTM3U\n#EXTINF:0,\nseg0.ts\n", &base), None);
        assert_eq!(parse_first_segment("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nv.m3u8\n", &base), None);
    }

    #[test]
    fn mpeg_ts_parser_extracts_h264_hevc_and_aac_codecs() {
        // H.264 High@3.1 (4-byte start code, with adaptation field) + AAC-LC (ADTS profile=1 -> aot=2)
        let h264_sps_4b = [0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, 0xAC];
        let adts_aac_lc = [0xFF, 0xF1, 0x50, 0x80, 0x02, 0x1F, 0xFC]; // profile=1 (LC), sf_idx=4 (44.1kHz)
        let ts = build_synthetic_ts(
            &[(0x1B, 0x0100), (0x0F, 0x0101)],
            &[
                make_pes_packet(0x0100, 0xE0, Some(6), &h264_sps_4b),
                make_pes_packet(0x0101, 0xC0, None, &adts_aac_lc),
            ],
            4,
        );
        assert_eq!(
            parse_mpeg_ts_codecs(&ts),
            (Some("avc1.64001f".into()), Some("mp4a.40.2".into()))
        );

        // H.264 Main@3.0 (3-byte start code) + AAC-Main (ADTS profile=0 -> aot=1)
        let h264_sps_3b = [0x00, 0x00, 0x01, 0x67, 0x4D, 0x40, 0x1E];
        let adts_aac_main = [0xFF, 0xF1, 0x10, 0x80, 0x02, 0x1F, 0xFC]; // profile=0 (Main), sf_idx=4
        let ts2 = build_synthetic_ts(
            &[(0x1B, 0x0100), (0x0F, 0x0101)],
            &[
                make_pes_packet(0x0100, 0xE0, None, &h264_sps_3b),
                make_pes_packet(0x0101, 0xC0, None, &adts_aac_main),
            ],
            4,
        );
        assert_eq!(
            parse_mpeg_ts_codecs(&ts2),
            (Some("avc1.4d401e".into()), Some("mp4a.40.1".into()))
        );

        // HEVC (0x24) video only
        let ts_hevc = build_synthetic_ts(&[(0x24, 0x0100)], &[], 2);
        assert_eq!(
            parse_mpeg_ts_codecs(&ts_hevc),
            (Some("hvc1.1.6.L93.B0".into()), None)
        );

        // Non-MPEG-TS (fMP4 ftyp box)
        let fmp4 = b"\x00\x00\x00\x18ftypiso5\x00\x00\x00\x01iso5dash";
        assert_eq!(parse_mpeg_ts_codecs(fmp4), (None, None));
    }

    #[test]
    fn bandwidth_math_and_synth_master_metadata() {
        assert_eq!(compute_bandwidth_bps(500_000, 4.0), Some(1_000_000));
        assert_eq!(compute_bandwidth_bps(0, 4.0), None);
        assert_eq!(compute_bandwidth_bps(1000, 0.0), None);
        assert_eq!(compute_bandwidth_bps(1000, -1.0), None);

        let full = StreamMetadata {
            bandwidth: 2_345_678,
            codecs: Some("avc1.64001f,mp4a.40.2".into()),
        };
        let m_full = synth_master("https://cdn.x/v.m3u8", "https://cdn.x/a.m3u8", "http://127.0.0.1:9/tok", Some(&full));
        assert!(
            m_full.contains("#EXT-X-STREAM-INF:BANDWIDTH=2345678,CODECS=\"avc1.64001f,mp4a.40.2\",AUDIO=\"aud\""),
            "{m_full}"
        );

        let bw_only = StreamMetadata {
            bandwidth: 1_500_000,
            codecs: None,
        };
        let m_bw = synth_master("https://cdn.x/v.m3u8", "https://cdn.x/a.m3u8", "http://127.0.0.1:9/tok", Some(&bw_only));
        assert!(m_bw.contains("#EXT-X-STREAM-INF:BANDWIDTH=1500000,AUDIO=\"aud\""), "{m_bw}");
        assert!(!m_bw.contains("CODECS="));

        let m_fallback = synth_master("https://cdn.x/v.m3u8", "https://cdn.x/a.m3u8", "http://127.0.0.1:9/tok", None);
        assert!(m_fallback.contains("#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO=\"aud\""), "{m_fallback}");
        assert!(!m_fallback.contains("CODECS="));
    }

    fn spawn_mock_upstream(routes: Vec<(String, Vec<u8>)>) -> (String, Arc<AtomicBool>, JoinHandle<()>) {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Server::from_listener(listener, None).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_t = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !stop_t.load(Ordering::SeqCst) {
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(50)) {
                    let path = req.url().to_string();
                    if let Some((_, body)) = routes.iter().find(|(p, _)| *p == path) {
                        let _ = req.respond(Response::from_data(body.clone()).with_status_code(StatusCode(200)));
                    } else {
                        let _ = req.respond(Response::from_string("not found").with_status_code(StatusCode(404)));
                    }
                }
            }
        });
        (format!("http://127.0.0.1:{port}"), stop, handle)
    }

    #[test]
    fn start_proxy_probes_split_audio_metadata_via_mock_server() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());

        let h264_sps = [0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F];
        let adts_aac = [0xFF, 0xF1, 0x50, 0x80, 0x02, 0x1F, 0xFC];
        // 200 * 188 = 37,600 bytes over 4.0s => 75,200 bps
        let video_ts = build_synthetic_ts(&[(0x1B, 0x0100)], &[make_pes_packet(0x0100, 0xE0, None, &h264_sps)], 200);
        // 50 * 188 = 9,400 bytes over 4.0s => 18,800 bps
        let audio_ts = build_synthetic_ts(&[(0x0F, 0x0101)], &[make_pes_packet(0x0101, 0xC0, None, &adts_aac)], 50);

        let (upstream, stop, handle) = spawn_mock_upstream(vec![
            ("/video.m3u8".into(), b"#EXTM3U\n#EXTINF:4.0,\nvideo0.ts\n".to_vec()),
            ("/audio.m3u8".into(), b"#EXTM3U\n#EXTINF:4.0,\naudio0.ts\n".to_vec()),
            ("/video0.ts".into(), video_ts),
            ("/audio0.ts".into(), audio_ts),
        ]);

        let video_url = format!("{upstream}/video.m3u8");
        let audio_url = format!("{upstream}/audio.m3u8");
        let (playlist, _, port) = start_proxy(&video_url, Some(&audio_url), None, None).expect("start_proxy");

        let expected_inf = "#EXT-X-STREAM-INF:BANDWIDTH=94000,CODECS=\"avc1.64001f,mp4a.40.2\",AUDIO=\"aud\"";

        // Verify loopback proxy serves probed metadata
        let master = ureq::get(&playlist)
            .timeout(Duration::from_secs(5))
            .call()
            .expect("get master")
            .into_string()
            .unwrap();
        assert!(master.contains(expected_inf), "{master}");

        // Verify LAN reply reuses the same cached metadata
        let path = playlist.strip_prefix(&format!("http://127.0.0.1:{port}")).unwrap();
        let lan = lan_reply(path, "http://192.168.1.10:8080/p");
        assert_eq!(lan.status, 200);
        let lan_body = String::from_utf8(lan.body).unwrap();
        assert!(lan_body.contains(expected_inf), "{lan_body}");

        stop_proxy();
        stop.store(true, Ordering::SeqCst);
        let _ = handle.join();
    }

    #[test]
    fn start_proxy_falls_back_on_non_ts_and_omits_partial_codecs() {
        let _serial = TEST_STREAM.lock().unwrap_or_else(|e| e.into_inner());

        // Case 1: Non-MPEG-TS (fMP4) segments fall back to BANDWIDTH=5000000 without CODECS
        let fmp4 = vec![0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p', b'i', b's', b'o', b'5'];
        let (upstream1, stop1, handle1) = spawn_mock_upstream(vec![
            ("/v.m3u8".into(), b"#EXTM3U\n#EXTINF:4.0,\nv.m4s\n".to_vec()),
            ("/a.m3u8".into(), b"#EXTM3U\n#EXTINF:4.0,\na.m4s\n".to_vec()),
            ("/v.m4s".into(), fmp4.clone()),
            ("/a.m4s".into(), fmp4),
        ]);
        let (playlist1, _, _) =
            start_proxy(&format!("{upstream1}/v.m3u8"), Some(&format!("{upstream1}/a.m3u8")), None, None)
                .expect("start_proxy fmp4");
        let master1 = ureq::get(&playlist1).call().unwrap().into_string().unwrap();
        assert!(master1.contains("#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO=\"aud\""), "{master1}");
        assert!(!master1.contains("CODECS="), "{master1}");
        stop_proxy();
        stop1.store(true, Ordering::SeqCst);
        let _ = handle1.join();

        // Case 2: Video codec known (H.264), audio codec unknown (0x81) => computed BANDWIDTH, no CODECS
        let h264_sps = [0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F];
        let video_ts = build_synthetic_ts(&[(0x1B, 0x0100)], &[make_pes_packet(0x0100, 0xE0, None, &h264_sps)], 100);
        let audio_ts = build_synthetic_ts(&[(0x81, 0x0101)], &[], 50);
        let (upstream2, stop2, handle2) = spawn_mock_upstream(vec![
            ("/v.m3u8".into(), b"#EXTM3U\n#EXTINF:2.0,\nv.ts\n".to_vec()),
            ("/a.m3u8".into(), b"#EXTM3U\n#EXTINF:2.0,\na.ts\n".to_vec()),
            ("/v.ts".into(), video_ts),
            ("/a.ts".into(), audio_ts),
        ]);
        let (playlist2, _, _) =
            start_proxy(&format!("{upstream2}/v.m3u8"), Some(&format!("{upstream2}/a.m3u8")), None, None)
                .expect("start_proxy partial");
        let master2 = ureq::get(&playlist2).call().unwrap().into_string().unwrap();
        // (100 + 50) * 188 * 8 / 2.0 = 112,800 bps
        assert!(master2.contains("#EXT-X-STREAM-INF:BANDWIDTH=112800,AUDIO=\"aud\""), "{master2}");
        assert!(!master2.contains("CODECS="), "{master2}");
        stop_proxy();
        stop2.store(true, Ordering::SeqCst);
        let _ = handle2.join();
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
