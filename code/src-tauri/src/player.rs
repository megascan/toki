//! Player module — hybrid B:
//! - ani-cli resolves streams (scrapers stay outside Toki)
//! - mpv plays under Toki control via JSON IPC
//!
//! True pixel-embed of libmpv into the WebView is experimental on Linux;
//! IPC-controlled mpv is the reliable integrated path. See docs/player-ani-cli.md.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

// ─── Probe ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinStatus {
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerProbe {
    pub ani_cli: BinStatus,
    pub mpv: BinStatus,
    pub fzf: BinStatus,
    pub ani_skip: BinStatus,
    /// Ready when ani-cli, mpv, and fzf are all present (ani-skip is optional).
    pub ready: bool,
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn candidate_names(name: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        let mut names = vec![name.to_string()];
        let lower = name.to_ascii_lowercase();
        let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        for part in exts.split(';') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            if lower.ends_with(&part.to_ascii_lowercase()) {
                continue;
            }
            names.push(format!("{name}{part}"));
        }
        names
    }
    #[cfg(not(windows))]
    {
        vec![name.to_string()]
    }
}

/// Resolve `name` on PATH to an absolute path (no shell).
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let names = candidate_names(name);
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for n in &names {
            let candidate = dir.join(n);
            if is_executable(&candidate) {
                return candidate.canonicalize().ok().or(Some(candidate));
            }
        }
    }
    None
}

fn first_line(s: &str) -> Option<String> {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

fn run_version(bin: &Path, args: &[&str]) -> Option<String> {
    if args.is_empty() {
        return None;
    }
    let output = Command::new(bin).args(args).output().ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some(line) = first_line(&stdout) {
        return Some(line);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    first_line(&stderr)
}

fn probe_bin(name: &str, version_args: &[&str]) -> BinStatus {
    match find_on_path(name) {
        None => BinStatus {
            found: false,
            path: None,
            version: None,
        },
        Some(path) => {
            let version = run_version(&path, version_args);
            BinStatus {
                found: true,
                path: Some(path.display().to_string()),
                version,
            }
        }
    }
}

/// Probe system binaries used by the ani-cli player path.
pub fn probe() -> PlayerProbe {
    let ani_cli = probe_bin("ani-cli", &["-V"]);
    let mpv = probe_bin("mpv", &["--version"]);
    let fzf = probe_bin("fzf", &["--version"]);
    let ani_skip = probe_bin("ani-skip", &[]);
    let ready = ani_cli.found && mpv.found && fzf.found;
    PlayerProbe {
        ani_cli,
        mpv,
        fzf,
        ani_skip,
        ready,
    }
}

#[tauri::command]
pub fn player_probe() -> PlayerProbe {
    probe()
}

// ─── Resolve (ani-cli debug) ────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveArgs {
    pub query: String,
    pub episode: u32,
    pub quality: Option<String>,
    pub select_nth: Option<u32>,
    pub ani_cli_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveResult {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_url: Option<String>,
    /// CDN often requires the embed-site origin (ani-cli --referrer).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referrer: Option<String>,
    /// force-media-title from ani-cli (proves which listing matched).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_title: Option<String>,
    pub quality_label: Option<String>,
    pub ok: bool,
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // ESC[ ... letter
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(n) = chars.next() {
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        out.push(c);
    }
    out
}

fn classify_ani_cli_failure(combined: &str, episode: u32) -> String {
    let plain = strip_ansi(combined).to_lowercase();
    if plain.contains("invalid episode") {
        return format!(
            "Episode {episode} isn't on this stream listing (invalid episode)."
        );
    }
    if plain.contains("no sources found") {
        return "No streams found for this title/episode (try Match #, a different query, or quality).".into();
    }
    if plain.contains("no results") || plain.contains("no anime") {
        return "ani-cli found no matching title — open Match and fix the search query / Match #.".into();
    }
    if plain.contains("cloudflare") || plain.contains("blocked") {
        return "Stream source blocked (Cloudflare/WAF). Try again later.".into();
    }
    let tail: String = strip_ansi(combined)
        .chars()
        .rev()
        .take(240)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let tail = tail.trim();
    if tail.is_empty() {
        "ani-cli failed to resolve a stream.".into()
    } else {
        format!("ani-cli failed: {tail}")
    }
}

fn parse_debug_output(text: &str) -> Result<(String, Option<String>, Option<String>), String> {
    let text = strip_ansi(text);
    let mut selected: Option<String> = None;
    let mut subtitle: Option<String> = None;
    let mut quality_label: Option<String> = None;
    let mut after_selected = false;
    let mut after_subs = false;

    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if t.eq_ignore_ascii_case("Selected link:") {
            after_selected = true;
            after_subs = false;
            continue;
        }
        if t.eq_ignore_ascii_case("Subtitles:") {
            after_subs = true;
            after_selected = false;
            continue;
        }
        if after_selected && (t.starts_with("http://") || t.starts_with("https://")) {
            selected = Some(t.to_string());
            after_selected = false;
            continue;
        }
        if after_subs && (t.starts_with("http://") || t.starts_with("https://")) {
            subtitle = Some(t.to_string());
            after_subs = false;
            continue;
        }
        // "720 >https://..."
        if let Some((q, rest)) = t.split_once('>') {
            let url = rest.trim();
            if url.starts_with("http://") || url.starts_with("https://") {
                quality_label = Some(q.trim().to_string());
                if selected.is_none() {
                    selected = Some(url.to_string());
                }
            }
        }
    }

    let url = selected.ok_or_else(|| {
        String::from("ani-cli did not return a stream URL")
    })?;
    Ok((url, subtitle, quality_label))
}

/// Captured mpv argv from a fake player (name must contain "mpv" so ani-cli
/// uses the referrer branch).
#[derive(Debug, Clone, Default)]
struct CapturedPlayArgs {
    url: Option<String>,
    referrer: Option<String>,
    subtitle_url: Option<String>,
    matched_title: Option<String>,
}

fn parse_captured_mpv_args(text: &str) -> CapturedPlayArgs {
    let mut out = CapturedPlayArgs::default();
    let mut positionals: Vec<String> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            continue;
        }
        if let Some(v) = line.strip_prefix("--referrer=") {
            out.referrer = Some(v.to_string());
            continue;
        }
        if let Some(v) = line.strip_prefix("--sub-file=") {
            out.subtitle_url = Some(v.to_string());
            continue;
        }
        if let Some(v) = line
            .strip_prefix("--force-media-title=")
            .or_else(|| line.strip_prefix("--force-media-title "))
        {
            out.matched_title = Some(v.to_string());
            continue;
        }
        if line.starts_with('-') {
            continue;
        }
        if line.starts_with("http://") || line.starts_with("https://") {
            positionals.push(line.to_string());
        }
    }
    // Last http positional is the stream (title flags already handled).
    out.url = positionals.pop();
    out
}

fn write_capture_player(dir: &Path) -> Result<PathBuf, String> {
    let script = dir.join("toki-capture-mpv");
    let body = r#"#!/bin/sh
# Name contains "mpv" so ani-cli passes --referrer / --sub-file.
out="${TOKI_MPV_CAPTURE:?}"
: > "$out"
for a in "$@"; do
  printf '%s\n' "$a" >> "$out"
done
exit 0
"#;
    std::fs::write(&script, body).map_err(|e| format!("write capture player: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&script)
            .map_err(|e| format!("stat capture player: {e}"))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms)
            .map_err(|e| format!("chmod capture player: {e}"))?;
    }
    Ok(script)
}

fn run_ani_cli_capture(
    ani: &Path,
    query: &str,
    episode: u32,
    quality: &str,
    select_nth: Option<u32>,
) -> (String, CapturedPlayArgs) {
    let tmp = std::env::temp_dir().join(format!(
        "toki-ani-capture-{}-{}",
        std::process::id(),
        episode
    ));
    let _ = std::fs::create_dir_all(&tmp);
    let capture_file = tmp.join("args.txt");
    let player = match write_capture_player(&tmp) {
        Ok(p) => p,
        Err(e) => return (e, CapturedPlayArgs::default()),
    };

    let mut cmd = Command::new(ani);
    cmd.env("ANI_CLI_PLAYER", &player)
        .env("ANI_CLI_NO_DETACH", "1")
        .env("ANI_CLI_EXIT_AFTER_PLAY", "1")
        .env("TOKI_MPV_CAPTURE", &capture_file)
        // Keep a real TTY-ish TERM so ani-cli does not force dmenu/rofi.
        .env("TERM", "xterm-256color")
        .arg("--no-detach")
        .arg("--exit-after-play")
        .arg("-q")
        .arg(quality)
        .arg("-e")
        .arg(episode.to_string());
    if let Some(n) = select_nth {
        if n > 0 {
            cmd.arg("-S").arg(n.to_string());
        }
    }
    cmd.arg(query);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let combined = match cmd.output() {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            format!("{stdout}\n{stderr}")
        }
        Err(e) => format!("spawn failed: {e}"),
    };

    let captured = std::fs::read_to_string(&capture_file)
        .map(|s| parse_captured_mpv_args(&s))
        .unwrap_or_default();

    let _ = std::fs::remove_dir_all(&tmp);
    (combined, captured)
}

fn run_ani_cli_debug(
    ani: &Path,
    query: &str,
    episode: u32,
    quality: &str,
    select_nth: Option<u32>,
) -> String {
    let mut cmd = Command::new(ani);
    cmd.env("ANI_CLI_PLAYER", "debug")
        .env("TERM", "xterm-256color")
        .arg("-q")
        .arg(quality)
        .arg("-e")
        .arg(episode.to_string());
    if let Some(n) = select_nth {
        if n > 0 {
            cmd.arg("-S").arg(n.to_string());
        }
    }
    cmd.arg(query);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match cmd.output() {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            format!("{stdout}\n{stderr}")
        }
        Err(e) => format!("spawn failed: {e}"),
    }
}

fn episode_is_invalid(combined: &str) -> bool {
    strip_ansi(combined).to_lowercase().contains("invalid episode")
}

/// Binary-search highest episode the provider accepts for this title mapping.
fn find_max_provider_episode(
    ani: &Path,
    query: &str,
    quality: &str,
    select_nth: Option<u32>,
    hi_hint: u32,
) -> Option<u32> {
    let mut hi = hi_hint.clamp(1, 200);
    let c1 = run_ani_cli_debug(ani, query, 1, quality, select_nth);
    if parse_debug_output(&c1).is_err() {
        return None;
    }
    let ch = run_ani_cli_debug(ani, query, hi, quality, select_nth);
    if parse_debug_output(&ch).is_ok() {
        return Some(hi);
    }
    let mut lo = 1u32;
    let mut best = 1u32;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let cm = run_ani_cli_debug(ani, query, mid, quality, select_nth);
        if parse_debug_output(&cm).is_ok() {
            best = mid;
            lo = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            hi = mid - 1;
        }
    }
    Some(best)
}

#[tauri::command]
pub fn player_resolve(args: ResolveArgs) -> Result<ResolveResult, String> {
    let query = args.query.trim();
    if query.is_empty() {
        return Err("Empty search query".into());
    }
    if args.episode == 0 {
        return Err("Episode must be >= 1".into());
    }

    let ani = args
        .ani_cli_path
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| find_on_path("ani-cli"))
        .ok_or_else(|| "ani-cli not found on PATH".to_string())?;

    if find_on_path("fzf").is_none() {
        return Err("fzf not found — ani-cli requires it even for non-interactive resolve".into());
    }

    let quality = args.quality.as_deref().unwrap_or("best");

    // Primary: capture real mpv argv (includes --referrer the CDN needs).
    let (combined, captured) =
        run_ani_cli_capture(&ani, query, args.episode, quality, args.select_nth);

    if let Some(url) = captured.url.clone() {
        // Prefer quality label from debug-style lines if present in log.
        let quality_label = parse_debug_output(&combined)
            .ok()
            .and_then(|(_, _, q)| q);
        return Ok(ResolveResult {
            url,
            subtitle_url: captured.subtitle_url,
            referrer: captured.referrer,
            matched_title: captured.matched_title,
            quality_label,
            ok: true,
        });
    }

    // Fallback: debug player (URL only — no referrer).
    let debug_out = run_ani_cli_debug(&ani, query, args.episode, quality, args.select_nth);
    match parse_debug_output(&debug_out) {
        Ok((url, subtitle_url, quality_label)) => Ok(ResolveResult {
            url,
            subtitle_url,
            referrer: None,
            matched_title: None,
            quality_label,
            ok: true,
        }),
        Err(_) => {
            let merged = format!("{combined}\n{debug_out}");
            let mut msg = classify_ani_cli_failure(&merged, args.episode);
            if episode_is_invalid(&merged) {
                if let Some(max_ep) =
                    find_max_provider_episode(&ani, query, quality, args.select_nth, args.episode)
                {
                    msg = format!(
                        "Episode {} isn't on this stream listing. Provider only has episodes 1–{} for this title (AniList may list more — cour split or upload lag). Try ep {} or lower. [providerMax={}]",
                        args.episode, max_ep, max_ep, max_ep
                    );
                }
            }
            Err(msg)
        }
    }
}

// ─── Playback session (mpv + IPC) ───────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayArgs {
    pub url: String,
    pub subtitle_url: Option<String>,
    pub referrer: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaySession {
    pub ipc_path: String,
    pub pid: u32,
}

struct LiveSession {
    child: Child,
    ipc_path: PathBuf,
}

static SESSION: Mutex<Option<LiveSession>> = Mutex::new(None);

fn default_ipc_path() -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("toki-mpv-{}.sock", std::process::id()));
    p
}

fn kill_session_locked(slot: &mut Option<LiveSession>) {
    if let Some(mut s) = slot.take() {
        let _ = s.child.kill();
        let _ = s.child.wait();
        let _ = std::fs::remove_file(&s.ipc_path);
    }
}

#[tauri::command]
pub fn player_stop() -> Result<(), String> {
    crate::stream_proxy::stop_proxy();
    let mut slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
    kill_session_locked(&mut slot);
    Ok(())
}

#[tauri::command]
pub fn player_play(args: PlayArgs) -> Result<PlaySession, String> {
    let url = args.url.trim();
    if url.is_empty() || !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Invalid stream URL".into());
    }

    let mpv = find_on_path("mpv").ok_or_else(|| "mpv not found on PATH".to_string())?;
    let ipc = default_ipc_path();
    let _ = std::fs::remove_file(&ipc);

    let mut slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
    kill_session_locked(&mut slot);

    let mut cmd = Command::new(&mpv);
    cmd.arg(format!("--input-ipc-server={}", ipc.display()))
        .arg("--force-window=yes")
        .arg("--keep-open=yes")
        .arg("--no-terminal")
        .arg("--idle=once")
        // HLS CDNs often need a browser-like UA in addition to referrer.
        .arg("--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
    if let Some(title) = args.title.as_deref() {
        let t = title.replace('=', " ");
        cmd.arg(format!("--title=Toki — {t}"));
        cmd.arg(format!("--force-media-title={t}"));
    }
    if let Some(ref_url) = args.referrer.as_deref() {
        let r = ref_url.trim();
        if r.starts_with("http://") || r.starts_with("https://") {
            cmd.arg(format!("--referrer={r}"));
        }
    }
    if let Some(sub) = args.subtitle_url.as_deref() {
        if sub.starts_with("http://") || sub.starts_with("https://") {
            cmd.arg(format!("--sub-file={sub}"));
        }
    }
    cmd.arg("--").arg(url);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let child = cmd.spawn().map_err(|e| format!("failed to spawn mpv: {e}"))?;
    let pid = child.id();

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if ipc.exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if !ipc.exists() {
        let mut c = child;
        let _ = c.kill();
        let _ = c.wait();
        return Err("mpv started but IPC socket never appeared".into());
    }

    *slot = Some(LiveSession {
        child,
        ipc_path: ipc.clone(),
    });

    Ok(PlaySession {
        ipc_path: ipc.display().to_string(),
        pid,
    })
}


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedPlaySession {
    /// localhost HLS playlist (referrer injected by proxy)
    pub playlist_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_url: Option<String>,
    pub port: u16,
}

/// Play inside the WebView: start loopback proxy + return playlist URL for hls.js.
#[tauri::command]
pub fn player_play_embedded(args: PlayArgs) -> Result<EmbeddedPlaySession, String> {
    let url = args.url.trim();
    if url.is_empty() || !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Invalid stream URL".into());
    }

    // Stop any external mpv session — embedded takes over.
    {
        let mut slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
        kill_session_locked(&mut slot);
    }

    let (playlist_url, subtitle_url, port) = crate::stream_proxy::start_proxy(
        url,
        args.referrer.as_deref(),
        args.subtitle_url.as_deref(),
    )?;

    Ok(EmbeddedPlaySession {
        playlist_url,
        subtitle_url,
        port,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcArgs {
    pub command: Vec<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcResult {
    pub raw: serde_json::Value,
}

fn ipc_send(path: &Path, command: &[serde_json::Value]) -> Result<serde_json::Value, String> {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        let mut stream = UnixStream::connect(path).map_err(|e| format!("ipc connect: {e}"))?;
        stream.set_read_timeout(Some(Duration::from_secs(2))).ok();
        stream.set_write_timeout(Some(Duration::from_secs(2))).ok();
        let payload = serde_json::json!({ "command": command });
        let line = format!("{payload}\n");
        stream
            .write_all(line.as_bytes())
            .map_err(|e| format!("ipc write: {e}"))?;
        let mut reader = BufReader::new(stream);
        let mut response = String::new();
        reader
            .read_line(&mut response)
            .map_err(|e| format!("ipc read: {e}"))?;
        serde_json::from_str(response.trim()).map_err(|e| format!("ipc parse: {e} ({response})"))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, command);
        Err("mpv IPC on Windows is not wired yet".into())
    }
}

#[tauri::command]
pub fn player_ipc(args: IpcArgs) -> Result<IpcResult, String> {
    if args.command.is_empty() {
        return Err("empty IPC command".into());
    }
    let slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
    let path = slot
        .as_ref()
        .map(|s| s.ipc_path.clone())
        .ok_or_else(|| "no active mpv session".to_string())?;
    drop(slot);
    let raw = ipc_send(&path, &args.command)?;
    Ok(IpcResult { raw })
}

#[tauri::command]
pub fn player_session_active() -> bool {
    if crate::stream_proxy::proxy_active() {
        return true;
    }
    SESSION
        .lock()
        .ok()
        .and_then(|mut g| {
            if let Some(s) = g.as_mut() {
                match s.child.try_wait() {
                    Ok(Some(_)) => {
                        let path = s.ipc_path.clone();
                        let _ = std::fs::remove_file(path);
                        *g = None;
                        Some(false)
                    }
                    Ok(None) => Some(true),
                    Err(_) => Some(false),
                }
            } else {
                Some(false)
            }
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_bin_is_not_found() {
        let s = probe_bin("toki-definitely-missing-bin-xyz", &[]);
        assert!(!s.found);
        assert!(s.path.is_none());
    }

    #[test]
    fn parse_captured_mpv_argv() {
        let sample = r#"
--force-media-title=That Time I Got Reincarnated as a Slime Season 4 Episode 1
--no-terminal
--referrer=https://zokoanime.video/
--sub-file=https://example.com/a.vtt
https://hls.example/index.m3u8
"#;
        let c = parse_captured_mpv_args(sample);
        assert_eq!(c.url.as_deref(), Some("https://hls.example/index.m3u8"));
        assert_eq!(c.referrer.as_deref(), Some("https://zokoanime.video/"));
        assert_eq!(c.subtitle_url.as_deref(), Some("https://example.com/a.vtt"));
        assert!(c.matched_title.as_deref().unwrap().contains("Slime"));
    }

    #[test]
    fn parse_selected_link() {
        let sample = r#"
Checking dependencies...
All links:
720 >https://example.com/a.m3u8
Selected link:
https://example.com/a.m3u8
Subtitles:
https://example.com/a.vtt
"#;
        let (url, sub, q) = parse_debug_output(sample).unwrap();
        assert_eq!(url, "https://example.com/a.m3u8");
        assert_eq!(sub.as_deref(), Some("https://example.com/a.vtt"));
        assert_eq!(q.as_deref(), Some("720"));
    }

    #[test]
    fn probe_ready_matches_required_bins() {
        let p = probe();
        assert_eq!(p.ready, p.ani_cli.found && p.mpv.found && p.fzf.found);
        let json = serde_json::to_value(&p).expect("serialize");
        assert!(json.get("aniCli").is_some());
        assert!(json.get("aniSkip").is_some());
        assert!(json.get("ready").is_some());
    }
}
